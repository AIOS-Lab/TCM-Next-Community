# -*- coding: utf-8 -*-
"""已归档历史的严格只读解析；所有读取均经既有 Store 的公开 client。"""

import copy
import json
from typing import Any, Dict, Optional

from app.core.dose_display import dose_is_placeholder
from app.domain.enums import EventType
from app.domain.events import LedgerEvent
from app.storage.fact_ledger_store import fact_ledger_store, FactLedgerStore
from app.storage.profile_store import operator_profile_store, OperatorProfileStore
from app.storage.openviking_client import ResourceNotFound, OpenVikingError
from app.storage.openviking_uri import validate_id


def candidate_reference(generation_id, inference_record, review_record):
    """只从成功写账的返回值构造当前候选关联，不采用模型自报的 ID。"""
    return {
        "generation_id": generation_id,
        "run_id": inference_record["run_id"],
        "reasoning_record_uri": inference_record["record_uri"],
        "review_record_uri": review_record["record_uri"],
        "reasoning_round": inference_record["event"].reasoning_round,
        "review_version": review_record["event"].payload["review_version"],
    }


def _unavailable(message):
    return OpenVikingError(message, code="history_unavailable")


def _cpm_view(items) -> list:
    """把伴生中成药候选归一成复诊可展示的统一字段；不伪造缺失值。"""
    result = []
    for item in (items or []):
        if not isinstance(item, dict):
            continue
        name = item.get("product_name") or item.get("name")
        if not name:
            continue
        result.append({
            "name": name,
            "specification": item.get("specification") or item.get("form"),
            "dosage": item.get("dosage") or item.get("usage_spec"),
            "frequency": item.get("frequency"),
            "course": item.get("course"),
            "relation": item.get("relation") or "alternative",
            "adoption_status": item.get("adoption_status"),
            "source_ref": item.get("source_ref") or item.get("source"),
        })
    return result


class EpisodeHistoryService:
    def __init__(self, ledger_store: Optional[FactLedgerStore] = None,
                 profile_store: Optional[OperatorProfileStore] = None,
                 history_refs_max: int = 20):
        self.ledger_store = ledger_store or fact_ledger_store
        self.profile_store = profile_store or operator_profile_store
        self.history_refs_max = history_refs_max

    @staticmethod
    def _read(store, uri, *, scope=False):
        try:
            record = json.loads(store.client.read_content(uri))
            if not isinstance(record, dict):
                raise ValueError("记录必须为对象")
            return record
        except ResourceNotFound as error:
            if scope:
                raise ResourceNotFound("作用域不存在", code="scope_not_found", uri=uri) from error
            raise _unavailable("历史引用记录缺失") from error
        except (OpenVikingError, ValueError, TypeError) as error:
            raise _unavailable("历史记录不可读取或损坏") from error

    def get_events_strict(self, profile_id, episode_id, *, missing_directory_is_empty=False):
        store = self.ledger_store
        try:
            try:
                children = store.client.list_children_strict(store.uri.episode_events_dir(profile_id, episode_id))
            except ResourceNotFound:
                if missing_directory_is_empty:
                    return []
                raise
            if not isinstance(children, list):
                raise ValueError("事件枚举结果不是列表")
            events = []
            seen = set()
            for item in children:
                if not isinstance(item, dict) or not isinstance(item.get("uri"), str):
                    raise ValueError("事件枚举缺少 URI")
                child = item["uri"]
                event_id = child.rsplit("/", 1)[-1].removesuffix(".json")
                if child != store.uri.event(profile_id, episode_id, event_id):
                    raise ValueError("事件枚举 URI 跨作用域或不规范")
                event = LedgerEvent.model_validate(self._read(store, child))
                if (event.profile_id != profile_id or event.episode_id != episode_id
                        or not event.workflow_id
                        or child != store.uri.event(profile_id, episode_id, event.event_id)
                        or event.event_id in seen):
                    raise ValueError("事件 URI、内容或作用域不一致")
                seen.add(event.event_id)
                events.append(event)
            return sorted(events, key=lambda e: (e.timestamp, e.event_id))
        except (OpenVikingError, ValueError, TypeError) as error:
            raise _unavailable("历史事件枚举或完整性核验失败") from error

    def resolve_candidate(self, profile_id, episode_id, workflow_id, ref, events=None):
        """缺关联不猜；存在关联则必须精确匹配事件、独立记录及作用域。"""
        required = {"generation_id", "run_id", "reasoning_record_uri", "review_record_uri",
                    "reasoning_round", "review_version"}
        if ref is None:
            return None
        if not isinstance(ref, dict):
            raise _unavailable("候选关联格式损坏")
        if not required <= ref.keys() or any(ref[key] is None or ref[key] == "" for key in required):
            return None
        store = self.ledger_store
        try:
            validate_id(ref["generation_id"], "generation_id")
            if ref["generation_id"] == "gen-legacy":
                raise ValueError("占位代次不能证明候选")
            if (type(ref["reasoning_round"]) is not int or ref["reasoning_round"] not in (1, 2)
                    or type(ref["review_version"]) is not int or ref["review_version"] < 1):
                raise ValueError("候选版本非法")
            reasoning_uri = store.uri.reasoning(profile_id, episode_id, ref["run_id"])
            review_uri = ref["review_record_uri"]
            review_id = review_uri.rsplit("/", 1)[-1].removesuffix(".json")
            if (ref["reasoning_record_uri"] != reasoning_uri
                    or review_uri != store.uri.review(profile_id, episode_id, review_id)):
                raise ValueError("候选 URI 跨作用域或非规范路径")
            if events is None:
                events = self.get_events_strict(profile_id, episode_id)
            matches = []
            for event_type, uri in ((EventType.INFERENCE_COMPLETED, reasoning_uri),
                                    (EventType.REVIEW_VERDICT_LOGGED, review_uri)):
                found = [e for e in events if e.workflow_id == workflow_id
                         and e.event_type == event_type and e.payload.get("record_uri") == uri]
                if len(found) != 1:
                    raise ValueError("候选事件引用不唯一或不存在")
                matches.append(found[0])
            inf_event, rev_event = matches
            if (inf_event.command_id != rev_event.command_id
                    or inf_event.invocation_id != rev_event.invocation_id
                    or inf_event.reasoning_round != ref["reasoning_round"]
                    or rev_event.reasoning_round != ref["reasoning_round"]
                    or inf_event.payload.get("round") != ref["reasoning_round"]
                    or rev_event.payload.get("round") != ref["reasoning_round"]
                    or rev_event.payload.get("review_version") != ref["review_version"]):
                raise ValueError("推理与审核不属于同一候选")
            reasoning = self._read(store, reasoning_uri)
            review = self._read(store, review_uri)
            if (reasoning.get("run_id") != ref["run_id"]
                    or reasoning.get("round") != ref["reasoning_round"]
                    or review.get("review_id") != review_id
                    or review.get("round") != ref["reasoning_round"]
                    or not isinstance(reasoning.get("inference"), dict)
                    or not isinstance(review.get("review"), dict)):
                raise ValueError("独立记录与关联不一致")
            inference, verdict = reasoning["inference"], review["review"]
            if any(inf_event.payload.get(key) != inference.get(key) for key in
                   ("syndrome", "prescription_name", "suggested_doses", "dose_rationale")):
                raise ValueError("推理摘要与独立记录不一致")
            if (verdict.get("review_version", ref["reasoning_round"]) != ref["review_version"]
                    or any(rev_event.payload.get(key) != verdict.get(key) for key in ("decision", "band"))):
                raise ValueError("审核摘要与独立记录不一致")
            replies = [e for e in events if e.workflow_id == workflow_id
                       and e.event_type == EventType.REVIEW_CHALLENGE_REPLIED
                       and e.command_id == rev_event.command_id
                       and e.invocation_id == rev_event.invocation_id
                       and e.payload.get("review_version") == ref["review_version"]]
            if len(replies) > 1:
                raise ValueError("审验反问终态不唯一")
            if replies:
                verdict = dict(verdict)
                for key in ("challenge_status", "challenge_reply", "challenge_result", "challenge_result_reason"):
                    verdict[key] = replies[0].payload.get(key)
            inference, verdict = copy.deepcopy(inference), copy.deepcopy(verdict)
            for record, target, field in ((reasoning, inference, "reasoning_duration_ms"),
                                          (review, verdict, "review_duration_ms")):
                if record.get(field) is not None:
                    target[field] = record[field]
            return inference, verdict
        except (OpenVikingError, ValueError, TypeError, AttributeError) as error:
            raise _unavailable("候选引用完整性核验失败") from error

    def _can_publish_round(self, profile_id, episode_id, confirm) -> bool:
        from app.core.confirm_stage_service import ConfirmStageError, read_confirm_stage

        try:
            stage = read_confirm_stage(profile_id, episode_id, confirm.command_id,
                                       client=self.ledger_store.client, uri_builder=self.ledger_store.uri)
        except ConfirmStageError as error:
            raise _unavailable("归档凭证不可核验") from error
        if stage is None:
            return True
        if (stage["profile_id"], stage["episode_id"], stage["workflow_id"], stage["invocation_id"], stage["action"]) != (
            profile_id, episode_id, confirm.workflow_id, confirm.invocation_id, "confirm",
        ):
            raise _unavailable("归档凭证与历史轮次不一致")
        return stage["phase"] == "completed"

    def get_history_summary(self, profile_id: str, episode_id: str) -> Dict[str, Any]:
        return self._get_history_summary(profile_id, episode_id, internal=False)

    def get_follow_up_history(self, profile_id: str, episode_id: str) -> Dict[str, Any]:
        return self._get_history_summary(profile_id, episode_id, internal=True)

    def _get_history_summary(self, profile_id: str, episode_id: str, *, internal: bool) -> Dict[str, Any]:
        store = self.profile_store
        prof = self._read(store, store.uri.profile(profile_id), scope=True)
        ep = store.get_episode(profile_id, episode_id)
        if ep is None:
            raise ResourceNotFound("病程不存在", code="scope_not_found")
        if (prof.get("profile_id") != profile_id or ep.get("profile_id") != profile_id
                or ep.get("episode_id") != episode_id):
            raise _unavailable("档案或病程内容与作用域不一致")
        events = self.get_events_strict(profile_id, episode_id)
        by_workflow = {}
        for event in events:
            by_workflow.setdefault(event.workflow_id, []).append(event)
        entries = []
        for wf_id, wf_events in by_workflow.items():
            confirms = [e for e in wf_events if e.event_type == EventType.OPERATOR_CONFIRMED]
            closes = [e for e in wf_events if e.event_type == EventType.CASE_CLOSED
                      and e.payload.get("final_state") in ("ARCHIVED", "ARCHIVED_WITH_RISK")]
            if not confirms or not closes:
                continue
            if len(confirms) != 1 or len(closes) != 1:
                raise _unavailable("归档确认与结案关联不唯一")
            confirm, close = confirms[0], closes[0]
            if (confirm.command_id != close.command_id or confirm.invocation_id != close.invocation_id
                    or close.recorded_at < confirm.recorded_at):
                raise _unavailable("确认与结案不闭合")
            if not self._can_publish_round(profile_id, episode_id, confirm):
                continue
            detail = confirm.payload.get("detail") or {}
            if not isinstance(detail, dict):
                raise _unavailable("确认详情损坏")
            ref = detail.get("accepted_candidate_ref")
            resolved = self.resolve_candidate(profile_id, episode_id, wf_id, ref, events)
            reasoning_event = next(
                (e for e in wf_events
                 if isinstance(ref, dict) and e.payload.get("record_uri") == ref.get("reasoning_record_uri")),
                None,
            )
            generated_at = int(reasoning_event.recorded_at // 1000) if reasoning_event and resolved else None
            if resolved:
                if (any(detail.get(key) is not None and detail[key] != ref[ref_key] for key, ref_key in
                        (("target_reasoning_version", "reasoning_round"), ("target_review_version", "review_version")))
                        or any(e.recorded_at > confirm.recorded_at for e in wf_events
                               if e.payload.get("record_uri") in (ref["reasoning_record_uri"], ref["review_record_uri"]))):
                    raise _unavailable("确认版本或时间与候选关联不一致")
            timing = None
            if resolved:
                r = resolved[0].get("reasoning_duration_ms")
                v = resolved[1].get("review_duration_ms")
                if r is not None or v is not None:
                    timing = {"reasoning_duration_ms": r, "review_duration_ms": v,
                              "total_duration_ms": r + v if r is not None and v is not None else None}
            data = None
            reason = "unproven_link"
            if resolved:
                inference, verdict = resolved
                herbs = inference.get("herbs")
                cpm_items = (
                    detail.get("cpm_alternatives")
                    if "cpm_alternatives" in detail
                    else inference.get("cpm_alternatives")
                )
                cpm_recommendations = _cpm_view(cpm_items)
                has_formula = bool(
                    inference.get("prescription_name") and isinstance(herbs, list) and herbs
                    and all(isinstance(h, dict) and (h.get("name") or h.get("herb")) for h in herbs)
                )
                if has_formula or cpm_recommendations:
                    placeholder = dose_is_placeholder(inference)
                    data = {
                        "prescription_name": inference.get("prescription_name"),
                        "herbs": [
                            {"name": h.get("name") or h["herb"], "dose_gram": h.get("dose_gram"),
                             "role": h.get("role") or None,
                             **{key: copy.deepcopy(h[key]) for key in ("processing", "decoction_method", "dose_original", "conversion") if key in h}}
                            for h in (herbs or []) if isinstance(h, dict) and (h.get("name") or h.get("herb"))
                        ] if has_formula else [],
                        "confirmed_doses": None if placeholder else detail.get("confirmed_doses"),
                        "review_band": verdict.get("band"),
                        "accepted_candidate_ref": ref,
                    }
                    if timing is not None:
                        data["timing"] = copy.deepcopy(timing)
                    if internal:
                        data.update({
                            "syndrome": inference.get("syndrome"),
                            "review": {"band": verdict.get("band"),
                                       "decision": verdict.get("decision"),
                                       "raw_decision": None},
                            "archived_with_risk": close.payload.get("archived_with_risk"),
                            "risk_summary_version": detail.get("risk_summary_version"),
                            "risk_ack": detail.get("risk_ack"),
                            "recommendation_generated_at": generated_at,
                            "suggested_doses": None if placeholder else inference.get("suggested_doses"),
                            "dose_rationale": inference.get("dose_rationale"),
                            "decoction_instructions": inference.get("decoction_instructions"),
                            "cpm_status": detail.get("cpm_status") or inference.get("cpm_status")
                            or ("available" if cpm_recommendations else "unavailable"),
                            "cpm_alternatives": cpm_items or [],
                            "cpm_recommendations": cpm_recommendations,
                            "recommendation_form": (
                                "both" if cpm_recommendations and has_formula
                                else "cpm" if cpm_recommendations else "formula"
                            ),
                        })
                    reason = "none"
                else:
                    reason = "legacy_record_incomplete"
            kinds = {event.payload.get("encounter_type") for event in wf_events
                     if event.payload.get("encounter_type") in ("first_visit", "follow_up")}
            encounter_type = next(iter(kinds)) if len(kinds) == 1 else None
            first_visit_snapshot = None
            if encounter_type == "first_visit":
                assertions = [e.payload for e in wf_events if e.event_type == EventType.FACT_ASSERTED]
                declared = any(p.get("capture_schema") == "tcm_intake_capture.v1" for p in assertions)
                primary = next((p for p in assertions if "step1_intake" in p or "capture_current" in p), None)
                if declared:
                    step1 = primary.get("step1_intake") if primary else None
                    current = primary.get("capture_current") if primary else None
                    if (not isinstance(step1, dict)
                            or not {"profile_snapshot", "entry", "chief_complaint", "safety_screen", "time_process"} <= step1.keys()
                            or not isinstance(step1.get("profile_snapshot"), dict)
                            or not isinstance(step1.get("safety_screen"), dict)
                            or not isinstance(current, list) or not current
                            or not isinstance(primary.get("capture_history"), list)
                            or any(not isinstance(item, dict) or not isinstance(item.get("key"), str)
                                   or item.get("state") not in ("observed", "denied", "unknown", "unobserved")
                                   for item in current + primary["capture_history"])):
                        raise OpenVikingError("新合同历史投影缺少必需第一步或四诊快照", code="history_projection_incomplete")
                if primary and isinstance(primary.get("step1_intake"), dict) and isinstance(primary.get("capture_current"), list):
                    current = copy.deepcopy(primary["capture_current"])
                    by_key = {item["key"]: i for i, item in enumerate(current)}
                    for addition in assertions[assertions.index(primary) + 1:]:
                        updates = copy.deepcopy(addition.get("capture_current") or [])
                        for field, state in (("facts", "observed"), ("negative_facts", "denied"), ("unknown_facts", "unknown")):
                            for key, value in (addition.get(field) or {}).items():
                                if not any(item.get("key") == key for item in updates):
                                    original = current[by_key[key]] if key in by_key else {
                                        "key": key, "time_scope": "current", "source": {"kind": "operator"}}
                                    updates.append({**original, "state": state, "value": value})
                        for item in updates:
                            key = item["key"]
                            if key in by_key:
                                current[by_key[key]] = item
                            else:
                                by_key[key] = len(current)
                                current.append(item)
                    first_visit_snapshot = {"step1_intake": copy.deepcopy(primary["step1_intake"]),
                                            "intake_capture": {"current": current, "history": copy.deepcopy(primary.get("capture_history") or [])}}
            if first_visit_snapshot is not None:
                profile = first_visit_snapshot["step1_intake"].get("profile_snapshot")
                if isinstance(profile, dict):
                    profile.pop("phone", None)
            follow_up_snapshot = None
            if encounter_type == "follow_up":
                for event in wf_events:
                    step1 = event.payload.get("step1_intake")
                    if event.event_type == EventType.FACT_ASSERTED and isinstance(step1, dict):
                        follow_up_snapshot = {
                            key: copy.deepcopy(step1[key])
                            for key in ("safety_screen", "quick_sensations", "temporal_context") if key in step1
                        }
                        break
            full_inference = copy.deepcopy(resolved[0]) if resolved else None
            if full_inference is not None:
                if timing is not None:
                    full_inference["timing"] = copy.deepcopy(timing)
                for key in ("cpm_status", "cpm_alternatives"):
                    if key in detail:
                        full_inference[key] = copy.deepcopy(detail[key])
            entries.append({
                **({"timing": copy.deepcopy(timing)} if timing is not None else {}),
                "workflow_id": wf_id, "recorded_at": int(confirm.recorded_at),
                "created_at": min(event.recorded_at for event in wf_events),
                "encounter_type": encounter_type,
                "first_visit_snapshot": first_visit_snapshot, "follow_up_snapshot": follow_up_snapshot,
                "full_inference": full_inference,
                "full_review": ({k: copy.deepcopy(v) for k, v in resolved[1].items() if k != "raw_decision"}
                                if resolved and (not internal) else copy.deepcopy(resolved[1]) if resolved else None),
                "confirmation_event_id": str(confirm.event_id), "closure_event_id": str(close.event_id),
                "archived_with_risk": bool(close.payload.get("archived_with_risk", False)),
                "prescription": {"status": "verified" if data else "unavailable", "reason": reason, "data": data},
            })
        entries.sort(key=lambda item: (item["recorded_at"], item["confirmation_event_id"]), reverse=True)
        return {
            "schema_version": "episode_history_summary.v2", "profile_id": profile_id, "episode_id": episode_id,
            "chief_complaint": str(ep.get("chief_complaint") or ""),
            "reference_status": "archived" if entries else "unarchived",
            "truncated": False, "entries": entries,
        }


episode_history_service = EpisodeHistoryService()
