"""Frozen input, promotion validation, and session termination."""

import copy
import hashlib
import inspect
import time
import uuid

from app.domain.feedback import (
    ChiefComplaintBindingModel, ConfirmationReceiptModel, FactEnvelopeModel, FeedbackFrozenInputModel,
    FeedbackNoteModel, FrozenExecutionBindingModel, canonical_json_rfc8785,
    compute_execution_binding_sha256, compute_scope_hash, compute_selected_hash, sha256_hex,
)
from app.storage.feedback_note_store import FeedbackNoteStore

from .facts import FeedbackSessionError, _canonical_fact_key, _command, _merge_fact_items


class FreezeMixin:
    def _manifest_ref(self, requested_ref=None):
        if self._runtime_manifest_reader is None:
            raise FeedbackSessionError("不可变运行清单读取能力未就绪", "config_snapshot_unavailable")
        try:
            reader = self._runtime_manifest_reader
            if requested_ref is not None and len(inspect.signature(reader).parameters) > 0:
                manifest = reader(requested_ref)
            else:
                manifest = reader()
            ref = manifest["runtime_revision"]
            if requested_ref is not None and ref != requested_ref:
                raise ValueError("原清单不存在或引用不匹配")
            uuid.UUID(ref)
            if not manifest["component_revisions"]["models"] or not manifest["component_revisions"]["openviking"]:
                raise ValueError("组件引用不完整")
            if not manifest.get("prompt_bundle_id") or not manifest.get("review_policy_sha256") or not manifest.get("knowledge_config_revision"):
                raise ValueError("Prompt/review/knowledge 引用不完整")
            return ref
        except Exception as exc:
            raise FeedbackSessionError("运行清单或组件无法解析", "config_snapshot_unavailable") from exc

    @_command("freeze")
    def freeze_session(self, session_id, command_id, summary_version, selected_candidates, scope_choice,
                       chief_complaint_binding, execution_report_confirmed=False, execution_report_version=None,
                       expected_version=None, profile_id=None, baseline_reference_hash=None,
                       reference_hash=None, source_revision=None,
                       collection_version=None, final_review_version=None, temporal_override=None,
                       safety_screen=None, quick_sensations=None):
        session = self._sessions[session_id]
        store = self._store()
        if store is not None:
            document = store.read(session_id)
            if document is not None and document.execution_edit_intent is not None:
                raise FeedbackSessionError("执行内容正在更新", "execution_edit_busy")
        self._temporary(session)
        if session.schema_version == "feedback_session.v2":
            if session.follow_up_stage != "final_review" or session.final_review is None or session.final_surface is None:
                raise FeedbackSessionError("请先完成本次核对", "final_review_required")
            current_revision = session.source_revision.model_dump(mode="json") if session.source_revision else None
            if source_revision is not None and source_revision != current_revision:
                raise FeedbackSessionError("来源病程版本不一致", "source_revision_conflict")
            if reference_hash is not None and (not reference_hash or session.baseline_reference is None or reference_hash != sha256_hex(canonical_json_rfc8785(session.baseline_reference))):
                raise FeedbackSessionError("来源参考已变化", "source_revision_conflict")
            if ((collection_version is not None and collection_version != session.collection_version)
                    or (final_review_version is not None and final_review_version != session.final_review_version)):
                raise FeedbackSessionError("采集或最终核对版本冲突", "version_conflict")
            if not execution_report_confirmed or execution_report_version != session.execution_report_version:
                raise FeedbackSessionError("执行报告版本冲突", "version_conflict")
            if chief_complaint_binding is None:
                raise FeedbackSessionError("请确认本次摘要", "final_review_required")
            if chief_complaint_binding != session.final_review.chief_complaint_binding:
                raise FeedbackSessionError("本次摘要与最终核对不一致", "version_conflict")
        operators = {m.message_id: m for m in session.messages if m.role == "operator" and m.text.strip()}
        if session.status == "open" or not operators or not session.profile_id or not session.target_episode_id:
            raise FeedbackSessionError("冻结需要本次非空原话及已确认归属", "invalid_transition")
        if summary_version != session.summary_version:
            raise FeedbackSessionError("摘要版本冲突", "version_conflict")
        if scope_choice != session.scope_choice:
            raise FeedbackSessionError("归属回显与会话冲突", "scope_conflict_confirmed")
        if scope_choice == "continue":
            if not session.source_episode_id or session.target_episode_id != session.source_episode_id:
                raise FeedbackSessionError("接续目标必须与明确选择的来源病程一致", "validation_failed", 422)
            self._read_scope("episode", session.profile_id, session.target_episode_id)
        elif scope_choice == "new_episode":
            try:
                uuid.UUID(session.target_episode_id)
            except (ValueError, TypeError) as exc:
                raise FeedbackSessionError("新病程预留 ID 必须为 UUID", "validation_failed", 422) from exc
            if self._new_episode_target_checker is None:
                raise FeedbackSessionError("无法核验预留病程是否已占用", "dependency_unready", 503)
            try:
                self._new_episode_target_checker(session.profile_id, session.target_episode_id)
            except FeedbackSessionError:
                raise
            except Exception as exc:
                code = getattr(exc, "code", None)
                if code in ("workflow_busy", "recovery_verification_required", "episode_id_conflict"):
                    raise FeedbackSessionError("预留病程占用状态不可证", code, 409) from exc
                raise FeedbackSessionError("预留病程占用状态不可证", "dependency_unready", 503) from exc
        else:
            raise FeedbackSessionError("归属选择非法", "validation_failed", 422)
        selected, ids, keys = [], set(), set()
        for item in selected_candidates:
            if set(item) != {"id", "status", "value", "denial_evidence"}:
                raise FeedbackSessionError("选项字段不完整或有未知字段", "validation_failed", 422)
            source = next((c for c in session.candidate_changes if c.candidate_id == item["id"]), None)
            if source is None or source.candidate_id in ids or source.fact_key in keys or source.status == "discarded":
                raise FeedbackSessionError("候选无效、已丢弃或重复", "validation_failed", 422)
            origin = operators.get(source.message_id)
            if not origin or not source.source_snippet.strip() or source.source_snippet not in origin.text:
                raise FeedbackSessionError("候选来源不是原文连续片段", "validation_failed", 422)
            ids.add(source.candidate_id)
            keys.add(source.fact_key)
            if item["status"] in ("observed", "denied") and item["value"] is None:
                raise FeedbackSessionError("空值仅允许 unknown 状态", "validation_failed", 422)
            denial = item["denial_evidence"]
            if item["status"] == "denied":
                if not isinstance(denial, dict) or set(denial) != {"message_id", "source_snippet", "operator_confirmed"}:
                    raise FeedbackSessionError("否定依据字段非法", "validation_failed", 422)
                denial_msg = operators.get(denial["message_id"])
                snippet = denial["source_snippet"]
                if not denial_msg or not isinstance(snippet, str) or not snippet.strip() or snippet not in denial_msg.text or denial["operator_confirmed"] is not True:
                    raise FeedbackSessionError("否定依据未确认或来源无效", "validation_failed", 422)
            elif item["status"] not in ("observed", "unknown") or denial is not None:
                raise FeedbackSessionError("候选状态或否定依据非法", "validation_failed", 422)
            selected.append({**copy.deepcopy(item), "fact_key": source.fact_key, "source_snippet": source.source_snippet})
        binding = None
        chief = ""
        if chief_complaint_binding is not None:
            binding = ChiefComplaintBindingModel.model_validate(chief_complaint_binding)
            origin = operators.get(binding.message_id)
            if not origin or not binding.source_snippet.strip() or binding.source_snippet not in origin.text:
                raise FeedbackSessionError("主诉绑定不是本次原话连续片段", "validation_failed", 422)
            chief = binding.source_snippet
        if scope_choice == "new_episode" and binding is None:
            raise FeedbackSessionError("新病程必须确认主诉绑定", "validation_failed", 422)
        execution = None
        if execution_report_confirmed:
            if session.execution_report is None or execution_report_version != session.execution_report_version:
                raise FeedbackSessionError("执行报告内容或版本不匹配", "frozen_input_mismatch")
            execution = FrozenExecutionBindingModel(report=session.execution_report.model_copy(deep=True),
                message_id=session.execution_report_message_id, version=session.execution_report_version,
                report_sha256=sha256_hex(canonical_json_rfc8785(session.execution_report.model_dump(exclude_unset=True))))
        elif execution_report_version is not None:
            raise FeedbackSessionError("未确认报告时版本须为空", "validation_failed", 422)
        if session.schema_version == "feedback_session.v2":
            from app.core.temporal_context import TemporalContextError, build_temporal_context, normalize_temporal_override
            from app.core.workbench_preflight import IntakeSourceError, missing_demographics, normalize_step_one

            profile = self._read_scope("profile", session.profile_id, session.profile_id)
            clinical_profile = {"gender": profile.get("gender"), "age": profile.get("age")}
            birth_year = profile.get("birth_year")
            if type(birth_year) is int:
                clinical_profile["age"] = time.localtime().tm_year - birth_year
            missing = missing_demographics(clinical_profile)
            if missing:
                raise FeedbackSessionError("请补齐辨证所需的性别与年龄", "missing_demographics", 422)
            frozen_context = {"profile_snapshot": clinical_profile}
            try:
                override = normalize_temporal_override(temporal_override)
                frozen_context.update(normalize_step_one({
                    key: value for key, value in {"safety_screen": safety_screen, "quick_sensations": quick_sensations}.items()
                    if value is not None
                }, self._principals[session_id]))
            except (IntakeSourceError, TemporalContextError) as exc:
                raise FeedbackSessionError(str(exc), exc.code, exc.status_code) from exc
            try:
                frozen_context["temporal_context"] = build_temporal_context(override)
            except TemporalContextError:
                frozen_context["temporal_context"] = None
            return self._freeze_v2(
                session=session, command_id=command_id, selected=selected, binding=binding, chief=chief,
                execution=execution, operators=operators, summary_version=summary_version,
                scope_choice=scope_choice, baseline_reference_hash=baseline_reference_hash,
                collection_version=collection_version, final_review_version=final_review_version,
                session_id=session_id, frozen_context=frozen_context,
            )
        manifest_ref = self._manifest_ref()
        now = int(time.time() * 1000)
        # 与复诊冻结同一套 aspect 规范化与冲突判定，避免首诊候选在基础键上互相覆盖。
        merged_facts, _merged_conflicts = _merge_fact_items(selected, [])
        facts = [fact for fact in merged_facts if fact.status != "conflicted"]
        envelope = FactEnvelopeModel(schema_version="sample_fact_envelope.v1", envelope_id=f"env_{uuid.uuid4().hex}",
            profile_id=session.profile_id, episode_id=session.target_episode_id, facts=facts, unobserved_keys=[],
            confirmed_at=now, confirmed_by=self._operators[session_id])
        envelope_hash = sha256_hex(canonical_json_rfc8785(envelope.model_dump()))
        receipt = ConfirmationReceiptModel(receipt_id=f"rcpt_{uuid.uuid4().hex}", command_id=command_id,
            session_version=session.version + 1, summary_version=session.summary_version,
            selected_hash=compute_selected_hash(selected), scope_hash=compute_scope_hash(
                session.identity_fingerprint, session_id, session.profile_id, session.source_episode_id,
                session.source_note_id, session.scope_choice, session.target_episode_id,
                session.source_revision.model_dump() if session.source_revision else None),
            source_revision=session.source_revision,
            execution_binding_sha256=compute_execution_binding_sha256(execution.model_dump(exclude_unset=True) if execution else None),
            confirmed_at=now)
        input_data = dict(schema_version="workbench_input.v3", workflow_id=session.workflow_id,
            profile_id=session.profile_id, episode_id=session.target_episode_id, profile_snapshot=None, anchor=None,
            chief_complaint=chief, facts=[f.model_dump() for f in facts], unobserved_declarations=[],
            confirmed_execution_report=execution.report.model_dump(exclude_unset=True) if execution else None,
            supplementary_qa=None, feedback_session_id=session_id, source_episode_id=session.source_episode_id,
            captured_at=now, captured_config_revision=manifest_ref)
        frozen = FeedbackFrozenInputModel(scope_choice=scope_choice, source_revision=session.source_revision, chief_complaint_binding=binding,
            identity_fingerprint=session.identity_fingerprint, workflow_id=session.workflow_id,
            input_snapshot_id=f"snap_{uuid.uuid4().hex}", session_id=session_id, profile_id=session.profile_id,
            episode_id=session.target_episode_id, input=input_data, fact_envelope=envelope, execution_binding=execution,
            receipt=receipt, runtime_manifest_ref=manifest_ref, fact_envelope_hash=envelope_hash, state="frozen")
        with self._lock:
            self._frozen_snapshots[frozen.input_snapshot_id] = frozen.model_copy(deep=True)
            self._frozen_selected[frozen.input_snapshot_id] = copy.deepcopy(selected)
            session.status = "frozen"
            session.version += 1
            session.frozen_snapshot_id = frozen.input_snapshot_id
            session.updated_at = now
        return dict(input_snapshot_id=frozen.input_snapshot_id, confirmation_receipt_id=receipt.receipt_id,
                    fact_envelope_hash=envelope_hash, input=input_data, fact_envelope=envelope.model_dump(),
                    config_revision=manifest_ref, version=session.version, frozen_input=frozen.model_dump(exclude_unset=True))

    def _freeze_v2(self, *, session, session_id, command_id, selected, binding, chief, execution, operators,
                   summary_version, scope_choice, baseline_reference_hash, collection_version,
                   final_review_version, frozen_context):
        from app.core.follow_up_time import TimeFactError, validate_time_events, project_execution_times
        from app.domain.feedback import WorkbenchInputV4Model, FollowUpSurfaceModel

        if session.follow_up_stage != "final_review" or session.final_review is None or session.final_surface is None:
            raise FeedbackSessionError("连续分析冻结必须先生成收口工作面", "final_review_required")
        if session.baseline_reference is None or session.baseline_confirmation is None:
            raise FeedbackSessionError("连续分析冻结缺少已确认基准", "invalid_transition")
        expected_reference_hash = sha256_hex(canonical_json_rfc8785(session.baseline_reference))
        if baseline_reference_hash is not None and baseline_reference_hash != expected_reference_hash:
            raise FeedbackSessionError("基准引用与当前会话不一致", "frozen_input_mismatch")
        if collection_version is None:
            collection_version = session.collection_version
        if final_review_version is None:
            final_review_version = session.final_review_version
        if collection_version != session.collection_version:
            raise FeedbackSessionError("采集版本冲突", "version_conflict")
        if final_review_version != session.final_review_version:
            raise FeedbackSessionError("最终核对版本冲突", "version_conflict")
        if not session.final_review.ready_for_freeze or session.final_review.blockers:
            raise FeedbackSessionError("最终核对仍有未解除阻塞", "final_review_required")
        if session.execution_report is None or execution is None:
            raise FeedbackSessionError("冻结需要已确认执行报告", "invalid_transition")
        try:
            validate_time_events(session, session.time_events, session.execution_report, int(time.time()))
        except TimeFactError as exc:
            raise FeedbackSessionError(str(exc), exc.code, exc.status_code) from exc
        self._temporary(session)
        now = int(time.time() * 1000)
        manifest_ref = self._manifest_ref()
        fact_items, conflicted_keys = _merge_fact_items(
            selected, session.collection_answers)
        unobserved = set()
        for answer in session.collection_answers:
            if answer.binding_kind == "unobserved" and answer.fact_key:
                unobserved.add(_canonical_fact_key(answer.fact_key, None))
        unobserved = {key for key in unobserved
                      if key not in {item.fact_key for item in fact_items}}
        envelope = FactEnvelopeModel(
            schema_version="sample_fact_envelope.v1", envelope_id=f"env_{uuid.uuid4().hex}",
            profile_id=session.profile_id, episode_id=session.target_episode_id, facts=fact_items,
            unobserved_keys=sorted(unobserved, key=lambda value: value.encode("utf-8")),
            confirmed_at=now, confirmed_by=self._operators[session_id] if session_id in self._operators else "operator",
        )
        envelope_hash = sha256_hex(canonical_json_rfc8785(envelope.model_dump()))
        time_events_payload = [event.model_dump(mode="json", exclude_unset=True) for event in session.time_events]
        answers_payload = [answer.model_dump(mode="json", exclude_unset=True) for answer in session.collection_answers]
        final_review_payload = session.final_review.model_dump(mode="json", exclude_unset=True)
        time_events_sha256 = sha256_hex(canonical_json_rfc8785(time_events_payload))
        collection_answers_sha256 = sha256_hex(canonical_json_rfc8785(answers_payload))
        final_review_sha256 = sha256_hex(canonical_json_rfc8785(final_review_payload))
        execution_binding_sha256 = compute_execution_binding_sha256(
            execution.model_dump(exclude_unset=True) if execution else None)
        source_revision_dump = session.source_revision.model_dump(mode="json") if session.source_revision else None
        intake_binding_sha256 = sha256_hex(canonical_json_rfc8785({
            "baseline_reference_hash": expected_reference_hash,
            "time_events_sha256": time_events_sha256,
            "collection_answers_sha256": collection_answers_sha256,
            "final_review_sha256": final_review_sha256,
            "execution_binding_sha256": execution_binding_sha256,
            "source_revision": source_revision_dump,
        }))
        receipt = ConfirmationReceiptModel(
            schema_version="confirmation_receipt.v2",
            receipt_id=f"rcpt_{uuid.uuid4().hex}", command_id=command_id,
            session_version=session.version + 1, summary_version=session.summary_version,
            selected_hash=compute_selected_hash(selected),
            scope_hash=compute_scope_hash(
                session.identity_fingerprint, session_id, session.profile_id, session.source_episode_id,
                session.source_note_id, session.scope_choice, session.target_episode_id,
                source_revision_dump),
            source_revision=session.source_revision,
            execution_binding_sha256=execution_binding_sha256,
            baseline_reference_hash=expected_reference_hash,
            time_events_sha256=time_events_sha256,
            collection_answers_sha256=collection_answers_sha256,
            final_review_sha256=final_review_sha256,
            intake_binding_sha256=intake_binding_sha256,
            confirmed_at=now,
        )
        input_data = WorkbenchInputV4Model(
            **frozen_context,
            schema_version="workbench_input.v4", workflow_id=session.workflow_id,
            profile_id=session.profile_id, episode_id=session.target_episode_id,
            anchor=None, chief_complaint=chief,
            # 冲突事实不进入推理信封：既不把任一方当既成事实，也不伪装成未采集。
            facts=[fact.model_dump() for fact in fact_items if fact.status != "conflicted"],
            unobserved_declarations=sorted(unobserved, key=lambda value: value.encode("utf-8")),
            confirmed_execution_report=execution.report.model_dump(exclude_unset=True),
            operator_time_events=[event.model_dump(mode="json", exclude_unset=True) for event in session.time_events],
            follow_up_reference=copy.deepcopy(session.baseline_reference),
            baseline_confirmation=session.baseline_confirmation.model_dump(mode="json", exclude_unset=True),
            collection_answers=[answer.model_dump(mode="json", exclude_unset=True) for answer in session.collection_answers],
            collection_version=session.collection_version,
            feedback_session_id=session_id, source_episode_id=session.source_episode_id,
            captured_at=now, captured_config_revision=manifest_ref,
        )
        frozen = FeedbackFrozenInputModel(
            scope_choice=scope_choice, source_revision=session.source_revision,
            chief_complaint_binding=binding, identity_fingerprint=session.identity_fingerprint,
            workflow_id=session.workflow_id, input_snapshot_id=f"snap_{uuid.uuid4().hex}",
            session_id=session_id, profile_id=session.profile_id, episode_id=session.target_episode_id,
            input=input_data, fact_envelope=envelope, execution_binding=execution,
            receipt=receipt, runtime_manifest_ref=manifest_ref, fact_envelope_hash=envelope_hash,
            state="frozen",
        )
        with self._lock:
            self._frozen_snapshots[frozen.input_snapshot_id] = frozen.model_copy(deep=True)
            self._frozen_selected[frozen.input_snapshot_id] = copy.deepcopy(selected)
            session.status = "frozen"
            session.follow_up_stage = "frozen"
            session.version += 1
            session.frozen_snapshot_id = frozen.input_snapshot_id
            session.updated_at = now
        return dict(input_snapshot_id=frozen.input_snapshot_id, confirmation_receipt_id=receipt.receipt_id,
                    fact_envelope_hash=envelope_hash, input=input_data.model_dump(mode="json", exclude_unset=True),
                    fact_envelope=envelope.model_dump(), config_revision=manifest_ref,
                    version=session.version, frozen_input=frozen.model_dump(exclude_unset=True),
                    # 可判定的同一 aspect 互斥留痕：前端据此提示复核，不静默丢弃也不假成功。
                    conflicted_facts=conflicted_keys)

    @_command("complete")
    def complete_session(self, session_id, command_id, confirmed_message_ids, store: FeedbackNoteStore,
                         expected_version=None, profile_id=None, confirmation=None):
        session = self._sessions[session_id]
        self._temporary(session)
        if session.status == "open" or not session.profile_id:
            raise FeedbackSessionError("未归属或无原话不可完成", "invalid_transition")
        if confirmation != "SAVE-FEEDBACK-NOTE":
            raise FeedbackSessionError("必须明确确认保存反馈", "validation_failed", 422)
        ids = set(confirmed_message_ids)
        if not ids or len(ids) != len(confirmed_message_ids) or ids - {m.message_id for m in session.messages}:
            raise FeedbackSessionError("勾选消息为空、重复或不属于本会话", "validation_failed", 422)
        # 真实 Adapter 当前会在此明确阻断；不得先写 note 再发现完整性不可证明。
        store.list_feedback_notes(session.profile_id)
        rec = self._command_records[(session_id, command_id)]
        durable = store.load_complete_command(command_id)
        if durable is not None:
            if durable["session_id"] != session_id:
                raise FeedbackSessionError("命令存根与当前会话不一致", "command_conflict")
            data = copy.deepcopy(durable["note_data"])
            rec["note_data"] = data
            rec["stage"] = "prepared_durable"
            if durable["response"] is not None:
                rec["stage"] = "committed_durable"
                response = copy.deepcopy(durable["response"])
                if response["feedback_id"] != data["feedback_id"]:
                    raise FeedbackSessionError("存根响应与注记不一致", "feedback_note_unavailable", 503)
                if session.version == response["version"] - 1:
                    session.status = "operator_completed"
                    session.version = response["version"]
                    session.updated_at = data["operator_completed_at"]
                elif session.version != response["version"]:
                    raise FeedbackSessionError("存根版本与当前会话不一致", "command_conflict")
                return response
        elif "note_data" not in rec:
            now = int(time.time() * 1000)
            feedback_id = "fb_" + hashlib.sha256(f"{session_id}:{command_id}".encode()).hexdigest()[:16]
            note = FeedbackNoteModel(schema_version="feedback_note.v1", feedback_id=feedback_id,
                profile_id=session.profile_id, source_episode_id=session.source_episode_id,
                target_episode_id=session.target_episode_id,
                messages=[m.model_copy(deep=True) for m in session.messages if m.message_id in ids],
                candidate_changes=[c.model_copy(deep=True) for c in session.candidate_changes
                                   if c.message_id in ids and c.status == "confirmed"],
                execution_report=None, operator_completed_at=now, supersedes_id=None)
            data = note.model_dump(exclude_unset=True)
            store.prepare_complete_command(command_id, session_id, rec["request_hash"], data)
            rec["note_data"] = data
            rec["stage"] = "prepared_durable"
        else:
            data = copy.deepcopy(rec["note_data"])
        result = store.create_feedback_note(data)
        rec["stage"] = "note_created"
        read_back = store.get_feedback_note(session.profile_id, data["feedback_id"])
        if read_back is None or canonical_json_rfc8785(read_back) != canonical_json_rfc8785(data):
            raise FeedbackSessionError("注记公开回读不一致", "feedback_note_unavailable", 503)
        expected_hash = sha256_hex(canonical_json_rfc8785(data))
        if result["note_sha256"] != expected_hash:
            raise FeedbackSessionError("注记 hash 不一致", "feedback_note_unavailable", 503)
        store.create_index_entry(profile_id=session.profile_id, feedback_id=data["feedback_id"],
            note_ref=result["uri"], note_sha256=expected_hash, operator_completed_at=data["operator_completed_at"])
        rec["stage"] = "index_created"
        if not store.index_entry_exists(session.profile_id, data["feedback_id"]):
            raise FeedbackSessionError("索引无法公开核验", "feedback_note_unavailable", 503)
        store.append_feedback_manifest(session.profile_id, data["feedback_id"], expected_hash,
            data["operator_completed_at"])
        rec["stage"] = "manifest_appended"
        listed = store.list_feedback_notes(session.profile_id)
        if data["feedback_id"] not in {n.get("feedback_id") for n in listed}:
            raise FeedbackSessionError("完成记录未进入完整列表", "feedback_note_unavailable", 503)
        response = {"result": "recorded", "feedback_id": data["feedback_id"], "version": session.version + 1}
        store.commit_complete_command(command_id, response)
        session.status = "operator_completed"
        session.version += 1
        session.updated_at = data["operator_completed_at"]
        rec["stage"] = "committed_durable"
        return copy.deepcopy(response)

    @_command("discard")
    def discard_session(self, session_id, command_id, expected_version=None, profile_id=None, confirmation=None):
        session = self._sessions[session_id]
        self._temporary(session)
        if confirmation != "DISCARD-LOCAL-FEEDBACK":
            raise FeedbackSessionError("必须明确确认丢弃", "validation_failed", 422)
        session.status = "discarded"
        session.version += 1
        session.updated_at = int(time.time() * 1000)
        return {"result": "discarded", "id": session_id, "version": session.version}

    def get_frozen_snapshot(self, snapshot_id):
        with self._lock:
            frozen = self._frozen_snapshots.get(snapshot_id)
            return FeedbackFrozenInputModel.model_validate(frozen.model_dump(mode="python", exclude_unset=True)) if frozen else None

    def validate_frozen_command(self, command):
        """只核验本实例冻结副本；成功不等于命令已受理或可调用模型。"""
        data = command.model_dump(mode="json", exclude_unset=True) if hasattr(command, "model_dump") else command
        ref = data.get("frozen_input_ref")
        if not isinstance(ref, dict) or set(ref) != {"input_snapshot_id", "confirmation_receipt_id", "fact_envelope_hash"}:
            raise FeedbackSessionError("缺少完整冻结引用", "validation_failed", 422)
        with self._lock:
            frozen = self._frozen_snapshots.get(ref["input_snapshot_id"])
            if frozen is None:
                store = self._store()
                if store is None:
                    raise FeedbackSessionError("旧冻结回执不可证明，须重新核对", "session_rehydrate_required")
                record = store.find_frozen(ref["input_snapshot_id"])
                if record is None:
                    raise FeedbackSessionError("旧冻结回执不可证明，须重新核对", "session_rehydrate_required")
                self._restore_session(record["session_id"])
                frozen = self._frozen_snapshots.get(ref["input_snapshot_id"])
            if frozen is None:
                raise FeedbackSessionError("旧冻结回执不可证明，须重新核对", "session_rehydrate_required")
            frozen = FeedbackFrozenInputModel.model_validate(frozen.model_dump(mode="python", exclude_unset=True))
            session = self._sessions[frozen.session_id]
            store = self._store()
            if store is not None:
                try:
                    document = store.read(frozen.session_id)
                except Exception as exc:
                    raise FeedbackSessionError("执行回改状态无法核验", "dependency_unready", 503) from exc
                if document is None:
                    raise FeedbackSessionError("冻结会话文档不可证明", "dependency_unready", 503)
                if document.execution_edit_intent is not None:
                    raise FeedbackSessionError("执行内容正在更新", "execution_edit_busy")
            conflict_code = "source_revision_conflict" if session.schema_version == "feedback_session.v2" else "scope_revision_changed"
            self._verify_session(session, data.get("profile_id"), source_conflict_code=conflict_code)
            if data.get("workflow_id") != frozen.workflow_id or data.get("episode_id") != frozen.episode_id:
                raise FeedbackSessionError("命令与冻结作用域不匹配", "scope_not_found", 404)
            if session.status != "frozen" or data.get("expected_version") != session.version:
                raise FeedbackSessionError("冻结会话状态或版本不匹配", "frozen_input_stale")
            if self._manifest_ref(frozen.runtime_manifest_ref) != frozen.runtime_manifest_ref:
                raise FeedbackSessionError("原运行清单无法按冻结引用解析", "config_snapshot_unavailable")
            expected_input = frozen.input.model_dump(mode="json", exclude_unset=True)
            # 冻结后事实权威只来自冻结副本：扁平 facts 是初诊兼容通道，
            # 复诊不得借它绕过冻结输入另塞事实。
            if data.get("facts") not in (None, {}):
                raise FeedbackSessionError("复诊不得在冻结输入之外另附事实", "frozen_input_ref_required_or_invalid", 422)
            frozen_complaint = frozen.input.chief_complaint or ""
            provided_complaint = data.get("chief_complaint")
            if provided_complaint not in (None, "", frozen_complaint):
                raise FeedbackSessionError("复诊主诉与冻结输入不一致", "frozen_input_mismatch", 422)
            if data.get("input") is not None:
                try:
                    same_input = canonical_json_rfc8785(data.get("input")) == canonical_json_rfc8785(expected_input)
                except (ValueError, TypeError) as exc:
                    raise FeedbackSessionError("冻结输入不是合法 JSON", "validation_failed", 422) from exc
                if not same_input:
                    raise FeedbackSessionError("提供的事实输入与已冻结输入不一致", "frozen_input_mismatch")
            envelope_hash = sha256_hex(canonical_json_rfc8785(frozen.fact_envelope.model_dump(mode="json", exclude_unset=True)))
            binding = frozen.execution_binding.model_dump(mode="json", exclude_unset=True) if frozen.execution_binding else None
            if (ref["confirmation_receipt_id"] != frozen.receipt.receipt_id
                    or ref["fact_envelope_hash"] != envelope_hash or envelope_hash != frozen.fact_envelope_hash
                    or frozen.receipt.session_version != session.version
                    or frozen.receipt.selected_hash != compute_selected_hash(self._frozen_selected[frozen.input_snapshot_id])
                    or frozen.receipt.execution_binding_sha256 != compute_execution_binding_sha256(binding)
                    or frozen.source_revision != session.source_revision
                    or frozen.receipt.source_revision != session.source_revision
                    or frozen.receipt.scope_hash != compute_scope_hash(session.identity_fingerprint, frozen.session_id,
                        session.profile_id, session.source_episode_id, session.source_note_id,
                        session.scope_choice, session.target_episode_id,
                        session.source_revision.model_dump() if session.source_revision else None)):
                raise FeedbackSessionError("完整冻结输入、回执或 hash 不匹配", "frozen_input_stale")
            return frozen.model_copy(deep=True)

    def mark_promoted(self, session_id, command_id, run_id):
        """冻结命令被分析器受理后，标记会话已进入分析态。

        只允许从 frozen 迁移一次；重复受理由上层命令存根幂等挡住。
        """
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None:
                # 重启后内存为空时，对账必须自足：先从持久文档恢复，
                # 不能要求调用方先 hydrate 预热，否则恢复链路会以 404 结束。
                session = self._restore_session(session_id)
            if session is None:
                raise FeedbackSessionError("会话不存在", "session_not_found", 404)
            if session.status == "promoted_to_analysis" and session.run_id == run_id:
                return session
            # v1 兼容会话没有 follow_up_stage；只要求 frozen，写回时也不新增 v2 字段。
            requires_stage = session.schema_version == "feedback_session.v2"
            if session.status != "frozen" or (requires_stage and session.follow_up_stage != "frozen"):
                raise FeedbackSessionError("冻结会话状态不允许进入分析", "invalid_transition")
            session.status = "promoted_to_analysis"
            if requires_stage:
                session.follow_up_stage = "promoted"
            session.run_id = run_id
            session.version += 1
            session.updated_at = int(time.time() * 1000)
            session.model_validate(session.model_dump(mode="python", exclude_unset=True))
            try:
                self._persist_session(session_id, command_id=command_id,
                                      request_hash=f"promote:{command_id}",
                                      response={"result": "promoted", "version": session.version})
            except Exception:
                # 内存状态已迁移但持久化失败：回滚内存，交回上层按恢复语义处理。
                session.status = "frozen"
                if requires_stage:
                    session.follow_up_stage = "frozen"
                session.run_id = None
                session.version -= 1
                raise
            return session
