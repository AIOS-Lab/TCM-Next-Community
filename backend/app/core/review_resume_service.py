"""Persistence and evidence checks for first-visit review recovery."""

from copy import deepcopy
from hashlib import sha256
import uuid
import time

from app.domain.feedback import canonical_json_rfc8785
from app.storage.review_resume_store import ReviewResumeError, ReviewResumeStore
from app.write_lock import serialized_write


class ReviewResumeConflict(Exception):
    pass


class ReviewResumeService:
    def __init__(self, store=None, ledger=None, invalidations=None, gateway=None, profiles=None):
        from app.storage import fact_ledger_store
        from app.core.analysis_invalidation import analysis_invalidation_service
        from app.core.agent_gateway import agent_gateway
        from app.storage.profile_store import operator_profile_store
        self.store = store or ReviewResumeStore()
        self.ledger = ledger or fact_ledger_store
        self.invalidations = invalidations or analysis_invalidation_service
        self.gateway = gateway or agent_gateway
        self.profiles = profiles or operator_profile_store

    def fact_baseline(self, profile_id, episode_id, workflow_id):
        try:
            events = self.ledger.get_events(profile_id, episode_id)
            episode = self.profiles.get_episode_raw(profile_id, episode_id)
            if (not isinstance(episode, dict) or episode.get("profile_id") != profile_id
                    or episode.get("episode_id") != episode_id
                    or type(episode.get("version")) is not int or episode["version"] < 1):
                raise ValueError("病程元数据缺失或不可核验")
            if episode.get("status") == "ARCHIVED_READONLY":
                raise ReviewResumeConflict("病程已封存")
            projection = self.ledger.get_snapshot(profile_id, episode_id)
            if projection is not None and (not isinstance(projection, dict)
                    or projection.get("profile_id") != profile_id or projection.get("episode_id") != episode_id
                    or projection.get("rebuild_required") is not False or projection.get("status") != "ok"
                    or type(projection.get("event_count")) is not int
                    or not 0 <= projection["event_count"] <= len(events)
                    or (projection["event_count"] > 0 and projection.get("last_event_id") not in
                        {event.event_id for event in events})):
                raise ValueError("投影损坏或待重建")
            facts = [event.model_dump(mode="json") for event in events
                     if event.event_type.value == "FACT_ASSERTED"]
            facts.sort(key=lambda item: item["event_id"])
            binding_events = [event.model_dump(mode="json") for event in events
                              if event.event_type.value.startswith(("FACT_", "OPERATOR_"))
                              or event.event_type.value == "CASE_CLOSED"]
            binding_events.sort(key=lambda item: item["event_id"])
            from app.core.ledger_writer import ledger_writer
            fact_fields = ("confirmed_facts", "negative_facts", "unknown_facts", "unobserved_declarations")
            full_projection = ledger_writer.build_projection(profile_id, episode_id, events)
            stable_projection = {key: full_projection[key] for key in fact_fields}
            if projection is not None and all(key in projection for key in fact_fields):
                projected = ledger_writer.build_projection(profile_id, episode_id, events[:projection["event_count"]])
                if any(projection[key] != projected[key] for key in fact_fields):
                    raise ValueError("事实投影与事件不一致")
            baseline = {"facts": facts, "episode": episode, "projection": stable_projection,
                        "event_watermark": binding_events}
            return len(facts), sha256(canonical_json_rfc8785(baseline).encode("utf-8")).hexdigest()
        except ReviewResumeConflict:
            raise
        except Exception as exc:
            raise ReviewResumeError("事实事件不可核验") from exc

    @serialized_write
    def save_failure(self, record):
        scope = record["scope"]
        revision, fingerprint = self.fact_baseline(scope["profile_id"], scope["episode_id"], scope["workflow_id"])
        if scope["fact_revision"] != revision or record["candidate"].get("fact_fingerprint") != fingerprint:
            raise ReviewResumeConflict("事实已变化")
        return self.store.write(record)

    @serialized_write
    def advance_review(self, record, continuation):
        self.verify_active(record)
        updated = deepcopy(record)
        updated["pending_review"] = "REVIEW_2"
        updated["review_version"] = continuation.state_version
        updated["candidate"]["replay_origin"] = {"state": record["pending_review"], "version": record["review_version"]}
        updated["candidate"]["inference"] = deepcopy(continuation.inference)
        inference_record = deepcopy(continuation.inference_record)
        if hasattr(inference_record.get("event"), "model_dump"):
            inference_record["event"] = inference_record["event"].model_dump(mode="json")
        updated["candidate"]["inference_record"] = inference_record
        return self.store.write(updated, expected_state="reviewing")

    @serialized_write
    def save_continuation(self, continuation):
        c = continuation
        scope = c.scope
        pid, eid, workflow, command = (scope[k] for k in
            ("profile_id", "episode_id", "workflow_id", "command_id"))
        revision, fingerprint = self.fact_baseline(pid, eid, workflow)
        if c.admission_fact_baseline is None or tuple(c.admission_fact_baseline) != (revision, fingerprint):
            raise ReviewResumeConflict("受理后的事实已变化或无法核验")
        if c.analysis_input and c.analysis_input.get("input_snapshot_id"):
            try:
                invalidated = self.invalidations.read(c.analysis_input["input_snapshot_id"], pid, eid, workflow)
            except Exception as exc:
                raise ReviewResumeError("候选作废状态不可核验") from exc
            if invalidated is not None:
                raise ReviewResumeConflict("受理的输入已作废")
        existing = self.store.read(pid, eid, command)
        if existing is not None:
            record = deepcopy(existing)
            if (record["state"] != "reviewing" or record["scope"]["fact_revision"] != revision
                    or record["candidate"].get("fact_fingerprint") != fingerprint):
                raise ReviewResumeConflict("原审核恢复状态或事实已变化")
            record["pending_review"] = f"REVIEW_{c.round_no}"
            record["review_version"] = c.state_version
            record["state"] = "reason_retry"
            record["candidate"]["inference"] = deepcopy(c.inference)
            inference_record = deepcopy(c.inference_record)
            if hasattr(inference_record.get("event"), "model_dump"):
                inference_record["event"] = inference_record["event"].model_dump(mode="json")
            record["candidate"]["inference_record"] = inference_record
            return self.store.write(record, expected_state="reviewing")
        index = self.profiles.read_round_index(pid, eid)
        rows = (index or {}).get("rounds", [])
        matches = [row for row in rows if row.get("workflow_id") == workflow]
        if len(matches) > 1 or (index is not None and not matches):
            raise ReviewResumeError("分析轮次无法核验")
        episode = self.profiles.get_episode_raw(pid, eid)
        if not matches and (not isinstance(episode, dict) or episode.get("encounter_type") != "first_visit"):
            raise ReviewResumeError("初次分析轮次无法核验")
        round_index = matches[0]["round_index"] if matches else 0
        if round_index != 0 or episode.get("encounter_type") != "first_visit":
            raise ReviewResumeConflict("初次分析轮次或类型不匹配")
        def serial_record(value):
            value = deepcopy(value)
            if hasattr(value.get("event"), "model_dump"):
                value["event"] = value["event"].model_dump(mode="json")
            return value
        snapshot = c.operation_snapshot
        if self.gateway.is_provider_mode:
            if snapshot is None:
                raise ReviewResumeError("原操作配置不可用")
            ref = {"mode": "provider", "operation_id": snapshot.operation_id,
                   "runtime_revision": snapshot.runtime_revision, "prompt_pair_id": snapshot.prompt_pair_id}
        else:
            ref = {"mode": "stub", "operation_id": scope["invocation_id"],
                   "runtime_revision": "stub", "prompt_pair_id": "stub"}
        analysis = c.analysis_input or {}
        candidate = {"request_payload": c.request_payload, "fact_fingerprint": fingerprint,
                     "inference": deepcopy(c.inference), "inference_record": serial_record(c.inference_record),
                     "authoritative_facts": deepcopy(c.authoritative_facts), "model_context": deepcopy(c.model_context),
                     "follow_up_history": deepcopy(c.follow_up_history), "scope": deepcopy(c.scope),
                     "versions": c.versions.model_dump(mode="json"), "analysis_input": deepcopy(c.analysis_input),
                     "ui_result": deepcopy(c.ui_result)}
        record = {"schema": "review_resume.v1", "scope": {"profile_id": pid, "episode_id": eid,
                  "round_index": round_index, "workflow_id": workflow,
                  "fact_revision": revision, "invocation_id": scope["invocation_id"]},
                  "principal_id": c.principal_id, "command_id": command, "operation_id": ref["operation_id"],
                  "config_snapshot_ref": ref, "input_snapshot_id": analysis.get("input_snapshot_id") or str(uuid.uuid4()),
                  "input_digest": analysis.get("input_digest") or sha256(c.request_payload.encode("utf-8")).hexdigest(),
                  "candidate": candidate, "pending_review": f"REVIEW_{c.round_no}",
                  "state": "reason_retry", "review_version": c.state_version, "result": None}
        return self.store.write(record)

    @staticmethod
    def continuation(record, snapshot):
        from app.core.intake_flow import IntakeReviewContinuation
        from app.domain.events import ConfigVersions
        from app.domain.events import LedgerEvent
        c = deepcopy(record["candidate"])
        c.pop("fact_fingerprint")
        c.pop("replay_origin", None)
        c["versions"] = ConfigVersions.model_validate(c["versions"])
        c["inference_record"]["event"] = LedgerEvent.model_validate(c["inference_record"]["event"])
        c.update(principal_id=record["principal_id"], profile_id=record["scope"]["profile_id"],
                 episode_id=record["scope"]["episode_id"], state_version=record["review_version"],
                 round_no=int(record["pending_review"][-1]), operation_snapshot=snapshot, start_time=time.time(),
                 admission_fact_baseline=(record["scope"]["fact_revision"], record["candidate"]["fact_fingerprint"]))
        return IntakeReviewContinuation(**c)

    @serialized_write
    def verify_active(self, record):
        scope = record["scope"]
        current = self.store.read(scope["profile_id"], scope["episode_id"], record["command_id"])
        if current != record or current["state"] != "reviewing":
            raise ReviewResumeConflict("审核恢复状态已变化")
        revision, fingerprint = self.fact_baseline(scope["profile_id"], scope["episode_id"], scope["workflow_id"])
        if revision != scope["fact_revision"] or fingerprint != record["candidate"].get("fact_fingerprint"):
            raise ReviewResumeConflict("审核期间事实已变化")
        try:
            invalidated = self.invalidations.read(record["input_snapshot_id"], scope["profile_id"],
                                                   scope["episode_id"], scope["workflow_id"])
        except Exception as exc:
            raise ReviewResumeError("候选作废状态不可核验") from exc
        if invalidated is not None:
            raise ReviewResumeConflict("审核期间候选已作废")

    @serialized_write
    def finish(self, record, response):
        self.verify_active(record)
        updated = deepcopy(record)
        updated["state"] = "reviewed"
        updated["result"] = response.model_dump(mode="json")
        return self.store.write(updated, expected_state="reviewing")

    @serialized_write
    def invalidate_for_restart(self, profile_id, episode_id, command_id, principal_id):
        record = self.store.read(profile_id, episode_id, command_id)
        if record is None or record["principal_id"] != principal_id or record["state"] != "reason_retry":
            raise ReviewResumeConflict("原续审状态不可作废")
        record["state"] = "invalidated"
        self.store.write(record, expected_state="reason_retry")

    def verify_round(self, record):
        scope = record["scope"]
        if scope.get("round_index") != 0:
            raise ReviewResumeConflict("初次分析轮次不匹配")
        try:
            episode = self.profiles.get_episode_raw(scope["profile_id"], scope["episode_id"])
            if not isinstance(episode, dict):
                raise ValueError("病程不存在")
            if episode.get("encounter_type") != "first_visit":
                raise ReviewResumeConflict("分析类型不匹配")
            index = self.profiles.read_round_index(scope["profile_id"], scope["episode_id"])
            if index is not None:
                matches = [row for row in index["rounds"] if row.get("workflow_id") == scope["workflow_id"]]
                if len(matches) != 1 or matches[0].get("round_index") != 0:
                    raise ReviewResumeConflict("分析轮次索引不匹配")
        except ReviewResumeConflict:
            raise
        except Exception as exc:
            raise ReviewResumeError("分析轮次无法核验") from exc

    @serialized_write
    def reconcile(self, record):
        from app.domain import CommandResponse, CommandStatus, EncounterState
        scope = record["scope"]
        self.verify_active(record)
        try:
            draft = self.ledger.get_pending_draft(scope["profile_id"], scope["episode_id"])
            events = self.ledger.get_events(scope["profile_id"], scope["episode_id"])
            if not isinstance(draft, dict):
                raise ValueError("待确认草稿不存在")
            inference = draft.get("inference") or {}
            ref = inference.get("_ledger_ref") or {}
            verdicts = [event for event in events if event.event_type.value == "REVIEW_VERDICT_LOGGED"
                        and event.command_id == record["command_id"] and event.workflow_id == scope["workflow_id"]
                        and event.invocation_id == scope["invocation_id"]
                        and event.reasoning_round == int(record["pending_review"][-1])
                        and event.payload.get("record_uri") == ref.get("review_record_uri")]
            terminals = [event for event in events if event.workflow_id == scope["workflow_id"]
                         and event.event_type.value in {"OPERATOR_CONFIRMED", "OPERATOR_REJECTED", "CASE_CLOSED"}]
            candidate = record["candidate"]
            clean_inference = deepcopy(inference)
            clean_inference.pop("_ledger_ref", None)
            awaiting = draft.get("awaiting_state")
            from app.core.episode_history_service import EpisodeHistoryService
            resolved = EpisodeHistoryService(ledger_store=self.ledger).resolve_candidate(
                scope["profile_id"], scope["episode_id"], scope["workflow_id"], ref, events=events)
            if (terminals or len(verdicts) != 1 or draft.get("schema_version") != "pending_prescription_draft.v1"
                    or draft.get("workflow_id") != scope["workflow_id"]
                    or draft.get("profile_id") != scope["profile_id"] or draft.get("episode_id") != scope["episode_id"]
                    or draft.get("status") != "awaiting_operator_confirmation"
                    or draft.get("review_status") != "completed"
                    or awaiting not in {"AWAITING_OPERATOR_CONFIRMATION", "LOW_CONFIDENCE_AWAITING_CONFIRMATION"}
                    or type(draft.get("state_version")) is not int or not draft.get("draft_id")
                    or not draft.get("generation_id") or draft["generation_id"] != ref.get("generation_id")
                    or ref.get("reasoning_record_uri") != candidate["inference_record"]["record_uri"]
                    or clean_inference != candidate["inference"]
                    or not resolved or resolved[0] != clean_inference or resolved[1] != draft.get("review")
                    or verdicts[0].payload.get("decision") != (draft.get("review") or {}).get("decision")):
                raise ValueError("草稿与审核证据不一致")
            model = candidate["model_context"]
            versions = candidate["versions"]
            pack = {"inference": inference, "cpm_alternatives": draft.get("cpm_alternatives") or [],
                    "review": draft["review"], "evidence": model["evidence"], "fact_source": "ledger",
                    "awaiting_state": awaiting, "encounter_scope": {"profile_id": scope["profile_id"], "episode_id": scope["episode_id"]},
                    "generation_id": draft["generation_id"], "follow_up_questions": candidate["ui_result"].get("follow_up_questions", []),
                    "agent_mode": self.gateway.mode, "fact_layers": {"observed": candidate["authoritative_facts"],
                    "denied": model["negative_facts"], "unknown": model["unknown_facts"], "unobserved": model["unobserved_declarations"],
                    **({"intake_capture": model["fact_capture"]} if model.get("fact_capture") is not None else {})},
                    "context_envelope": {key: versions[key] for key in ("substrate_version", "role_prompt_version", "task_prompt_version", "output_schema_version", "fact_projection_version")},
                    "draft_persisted": True, "draft_id": draft["draft_id"], "draft_version": draft["state_version"]}
            pack["context_envelope"].update(invocation_id=scope["invocation_id"], prompt_manifest=inference.get("prompt_manifest"), retrieval_status=(model["evidence"] or {}).get("status"))
            if candidate.get("analysis_input"):
                pack["analysis_input"] = candidate["analysis_input"]
            response = CommandResponse(command_id=record["command_id"], workflow_id=scope["workflow_id"],
                result=CommandStatus.ACCEPTED, current_state=EncounterState(awaiting), current_version=draft["state_version"],
                invocation_id=scope["invocation_id"], message="推演与质控完成，等待操作者知情终审", data=pack)
        except Exception as exc:
            raise ReviewResumeError("审核结果无法从持久证据确认") from exc
        return self.finish(record, response), response

    @serialized_write
    def verify_and_begin(self, profile_id, episode_id, command_id, workflow_id, principal_id, request_payload,
                         expected_state=None, expected_version=None):
        record = self.store.read(profile_id, episode_id, command_id)
        if record is None:
            return None
        scope = record["scope"]
        origin = record["candidate"].get("replay_origin") or {}
        expected_matches = (expected_state == record["pending_review"] and expected_version == record["review_version"])
        if record["state"] in {"reviewing", "reviewed"}:
            expected_matches = expected_matches or (expected_state == origin.get("state") and expected_version == origin.get("version"))
        if (scope["workflow_id"] != workflow_id or record["principal_id"] != principal_id
                or record["candidate"].get("request_payload") != request_payload
                or not expected_matches):
            raise ReviewResumeConflict("恢复请求的身份或输入不匹配")
        self.verify_round(record)
        revision, fingerprint = self.fact_baseline(profile_id, episode_id, workflow_id)
        if revision != scope["fact_revision"] or fingerprint != record["candidate"].get("fact_fingerprint"):
            raise ReviewResumeConflict("事实已变化")
        try:
            invalidated = self.invalidations.read(record["input_snapshot_id"], profile_id, episode_id, workflow_id)
        except Exception as exc:
            raise ReviewResumeError("候选作废状态不可核验") from exc
        if invalidated is not None or record["state"] == "invalidated":
            raise ReviewResumeConflict("候选已作废")
        ref = record["config_snapshot_ref"]
        if (ref["mode"] == "provider") != self.gateway.is_provider_mode:
            raise ReviewResumeConflict("恢复记录的运行模式不匹配")
        if record["state"] == "reviewed":
            return record, None
        if record["state"] == "reviewing":
            reconciled, _ = self.reconcile(record)
            return reconciled, None
        if record["state"] != "reason_retry":
            raise ReviewResumeError("审核结果待核验")
        snapshot = None
        if ref["mode"] == "provider":
            try:
                snapshot = self.gateway.restore_operation_snapshot(**{k: ref[k] for k in
                    ("operation_id", "runtime_revision", "prompt_pair_id")})
            except Exception as exc:
                raise ReviewResumeError("原操作配置或提示词不可用") from exc
        updated = deepcopy(record)
        updated["state"] = "reviewing"
        self.store.write(updated, expected_state="reason_retry")
        return updated, snapshot


review_resume_service = ReviewResumeService()
