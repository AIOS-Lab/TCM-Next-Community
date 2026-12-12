"""Baseline confirmation, collection, and final review."""

import logging
import copy
import time
import uuid

from pydantic import ValidationError

from app.domain.feedback import CandidateModel, ExecutionModel, SummaryModel, canonical_json_rfc8785, sha256_hex

from .facts import (
    FeedbackSessionError, _answer_from_option, _canonical_fact_key, _command,
    _follow_up_fact_whitelist, _is_exclusive_option, _sanitize_follow_up_questions,
)


logger = logging.getLogger(__name__)


class CollectionMixin:
    @_command("baseline")
    def confirm_baseline(self, session_id, command_id, workflow_id, reference_hash, confirmation,
                         expected_version=None, profile_id=None):
        from app.core.follow_up_engine import follow_up_engine
        session = self._sessions[session_id]
        if session.schema_version != "feedback_session.v2" or session.follow_up_stage != "baseline_review":
            raise FeedbackSessionError("基准确认只能从段一发起", "invalid_transition")
        if confirmation != "CONFIRM-FOLLOW-UP-BASELINE":
            raise FeedbackSessionError("必须明确确认前次基准", "validation_failed", 422)
        if not session.profile_id or not session.source_episode_id:
            raise FeedbackSessionError("连续分析必须有来源病程", "validation_failed", 422)
        try:
            reference = follow_up_engine.get_last_visit_context(
                session.profile_id, session.source_episode_id, workflow_id=workflow_id)
        except Exception as exc:
            raise FeedbackSessionError("前次基准无法公开读取", "dependency_unready", 503) from exc
        if reference.get("status") != "verified":
            raise FeedbackSessionError("前次基准不可证明，禁止发起连续分析", "baseline_unavailable")
        if reference.get("workflow_id") != workflow_id:
            raise FeedbackSessionError("所选前次分析不是该病程的最新可证基准", "baseline_mismatch")
        try:
            computed_hash = sha256_hex(canonical_json_rfc8785(reference))
        except (ValueError, TypeError) as exc:
            raise FeedbackSessionError("前次基准无法规范化", "dependency_unready", 503) from exc
        if computed_hash != reference_hash:
            raise FeedbackSessionError("前次基准已变化，请重新核对", "baseline_mismatch")
        if session.baseline_confirmation is not None:
            if session.baseline_confirmation.reference_hash != reference_hash:
                raise FeedbackSessionError("同命令基准冲突", "command_conflict")
            raise FeedbackSessionError("基准已确认，禁止重复确认", "invalid_transition")
        from app.domain.feedback import FollowUpBaselineConfirmationModel
        now = int(time.time() * 1000)
        session.baseline_reference = reference
        session.baseline_confirmation = FollowUpBaselineConfirmationModel(
            schema_version="follow_up_baseline_confirmation.v1",
            source_episode_id=session.source_episode_id,
            workflow_id=workflow_id,
            source_revision=session.source_revision,
            reference_hash=reference_hash,
            confirmed_by="operator",
            confirmed_at=now,
            confirmation="CONFIRM-FOLLOW-UP-BASELINE",
        )
        session.follow_up_stage = "collecting"
        session.status = "open"
        session.version += 1
        session.updated_at = now
        return {**self._response(session, "baseline_confirmed"), "baseline_reference": reference}

    @_command("prior-execution")
    def confirm_prior_execution(self, session_id, command_id, workflow_id, payload,
                                expected_version=None, profile_id=None):
        """第三步复诊入口区确认上次建议的实际执行。

        该确认不写操作者消息，不抢占第四步首条主诉；执行报告与时间事件在同一命令内提交。
        """
        from app.domain.feedback import OperatorTimeEventModel
        session = self._sessions[session_id]
        if session.follow_up_stage not in ("baseline_review", "collecting", "final_review", "frozen", "promoted"):
            raise FeedbackSessionError("实际执行确认只能在复诊入口区提交", "invalid_transition")
        if session.baseline_confirmation is None:
            raise FeedbackSessionError("必须先确认前次基准", "invalid_transition")
        if session.baseline_confirmation.workflow_id != workflow_id:
            raise FeedbackSessionError("执行确认与前次基准不是同一次分析", "baseline_mismatch")
        data = payload if isinstance(payload, dict) else {}
        editing = bool(session.execution_report_version and session.execution_report_version >= 1)
        document = None
        candidate_payload = None
        if editing:
            from app.core.confirm_stage_service import is_round_archived, read_confirm_occupancy
            from app.core.orchestrator import orchestrator
            from app.domain.enums import EncounterState
            from app.storage import fact_ledger_store
            store = self._store()
            if store is None:
                raise FeedbackSessionError("执行回改持久化不可用", "dependency_unready", 503)
            try:
                document = store.read(session_id)
                if document is None:
                    raise ValueError("会话文档不存在")
                if document.session != session:
                    raise FeedbackSessionError("会话已变化，请刷新后重试", "version_conflict")
                intent = document.execution_edit_intent
                request_hash = self._command_records[(session_id, command_id)]["request_hash"]
                if intent is not None:
                    if intent.get("command_id") != command_id:
                        raise FeedbackSessionError("执行内容正在更新", "execution_edit_busy")
                    if intent.get("request_hash") != request_hash:
                        raise FeedbackSessionError("同命令载荷不一致", "command_conflict")
                episode_id = session.target_episode_id or session.source_episode_id
                wf_id = session.workflow_id
                active = orchestrator.sessions.get(wf_id)
                if active is not None and active.state_machine.current_state in {
                    EncounterState.PREFLIGHT_CHECK, EncounterState.REASONING_1, EncounterState.REVIEW_1,
                    EncounterState.REASONING_2, EncounterState.REVIEW_2,
                }:
                    raise FeedbackSessionError("分析正在进行", "execution_edit_busy")
                if is_round_archived(session.profile_id, episode_id, wf_id):
                    raise FeedbackSessionError("该轮分析已归档", "ENCOUNTER_ALREADY_SEALED")
                stages, commands = read_confirm_occupancy(session.profile_id, episode_id, wf_id)
                if stages or commands:
                    raise FeedbackSessionError("确认正在进行", "confirmation_in_progress")
                draft = fact_ledger_store.get_pending_draft(session.profile_id, episode_id)
                candidate = (active.last_result if active is not None and active.last_result else draft)
                if candidate:
                    if draft and candidate is draft and draft.get("workflow_id") != wf_id:
                        raise FeedbackSessionError("候选作用域不一致", "dependency_unready", 503)
                    ref = (candidate.get("inference") or {}).get("_ledger_ref") or {}
                    snapshot = (candidate.get("analysis_input") or {}).get("input_snapshot_id")
                    if not snapshot or not ref.get("reasoning_round") or not ref.get("review_version"):
                        raise FeedbackSessionError("候选作废标识不可证明", "dependency_unready", 503)
                    candidate_payload = {"command_id": f"inval-exec-{command_id}", "profile_id": session.profile_id,
                        "episode_id": episode_id, "workflow_id": wf_id, "input_snapshot_id": snapshot,
                        "target_reasoning_version": ref["reasoning_round"], "target_review_version": ref["review_version"]}
            except FeedbackSessionError:
                raise
            except Exception as exc:
                raise FeedbackSessionError("执行回改状态无法核验", "dependency_unready", 503) from exc
        modern = isinstance(data.get("execution"), dict)
        if modern:
            expected_hash = session.baseline_confirmation.reference_hash
            expected_revision = session.source_revision.model_dump(mode="json") if session.source_revision else None
            if data.get("reference_hash") != expected_hash or data.get("source_revision") != expected_revision:
                raise FeedbackSessionError("来源基准已变化", "source_revision_conflict")
            data = data["execution"]
        operator_text = str(data.get("operator_text") or data.get("regimen_note") or "").strip()
        if not operator_text and not modern:
            raise FeedbackSessionError("实际执行必须保留操作者原话", "validation_failed", 422)
        medication_kind = data.get("medication_kind")
        adherence = data.get("adherence")
        allowed_kinds = ("main_formula", "cpm", "both", "other", "none", "unknown")
        allowed_adherence = ("as_prescribed", "partial", "unused", "unknown", "not_as_prescribed", "unable_to_confirm")
        if medication_kind not in allowed_kinds or adherence not in allowed_adherence:
            raise FeedbackSessionError("实际执行的用药与依从选项非法", "validation_failed", 422)
        now = int(time.time() * 1000)
        now_seconds = now // 1000

        def event_for(kind, value):
            if not isinstance(value, dict):
                return None
            precision = value.get("precision")
            if precision not in ("second", "day", "unknown"):
                raise FeedbackSessionError("执行时间精度非法", "validation_failed", 422)
            try:
                return OperatorTimeEventModel(
                    event_id=f"evt_{uuid.uuid4().hex}", kind=kind,
                    occurred_at=value.get("occurred_at"), local_date=value.get("local_date"),
                    timezone_offset_minutes=value.get("timezone_offset_minutes"),
                    precision=precision, source_text=operator_text, source_message_id=None,
                    normalization="operator_exact", origin="prior_execution",
                    confirmed_by="operator", confirmed_at=now_seconds,
                )
            except ValidationError as exc:
                raise FeedbackSessionError("执行时间事实不完整", "validation_failed", 422) from exc

        started = event_for("execution_started", data.get("started_at"))
        stopped = event_for("execution_stopped", data.get("stopped_at"))
        events = [event for event in (started, stopped) if event is not None]
        if modern:
            try:
                events = [OperatorTimeEventModel.model_validate({**item, "origin": "prior_execution",
                    "source_message_id": None, "confirmed_by": "operator", "confirmed_at": now_seconds})
                    for item in data.get("time_events", [])]
            except (ValidationError, TypeError) as exc:
                raise FeedbackSessionError("执行时间事实不完整", "validation_failed", 422) from exc
            started = next((event for event in events if event.kind == "execution_started"), None)
            stopped = next((event for event in events if event.kind == "execution_stopped"), None)
        if medication_kind == "none":
            state = "not_executed"
        elif medication_kind == "unknown" or adherence in ("unable_to_confirm", "unknown"):
            state = "unknown"
        elif adherence == "partial":
            state = "partially_executed"
        elif adherence == "not_as_prescribed" or medication_kind == "other":
            state = "changed"
        else:
            state = "executed"
        # 时间一致性（ENG-OP-021）：保留操作者主张，但矛盾必须可见。
        # 不把操作者时间改写成系统时间，也不静默接受。
        coherence_warning = None
        baseline_generated_at = (session.baseline_reference or {}).get("recommendation_generated_at")
        if (started is not None and started.precision == "second" and started.occurred_at is not None
                and isinstance(baseline_generated_at, (int, float)) and not isinstance(baseline_generated_at, bool)
                and started.occurred_at < int(baseline_generated_at)):
            coherence_warning = "开始服用时间早于前次建议生成时间；已保留操作者时间事实，请核对是否符合实际。"
        report = ExecutionModel(
            recommendation_id=None, run_id=None, target_version=None, state=state,
            actual_description=operator_text, reported_at=now,
            started_at=(started.occurred_at * 1000) if started and started.precision == "second" else None,
            stopped_at=(stopped.occurred_at * 1000) if stopped and stopped.precision == "second" else None,
            execution_origin="prior_execution", medication_kind=medication_kind,
            actual_product_name=data.get("actual_product_name") or None,
            adherence=adherence, doses_taken=data.get("doses_taken") or None,
            frequency=data.get("frequency") or None,
            administration_consistency=data.get("administration_consistency") or None,
            deviation_detail=data.get("deviation_detail") or None,
            coherence_warning=coherence_warning,
            **({key: data.get(key) for key in ("actual_medications", "regimen_note", "medication_changes",
                "timing_consistency", "period_change", "period_change_detail", "interval_text")} if modern else {}),
        )
        try:
            from app.core.follow_up_time import TimeFactError, validate_time_events
            validate_time_events(session, events, report, now_seconds)
        except TimeFactError as exc:
            raise FeedbackSessionError(str(exc), exc.code, exc.status_code) from exc
        if editing:
            if document.execution_edit_intent is None:
                document.execution_edit_intent = {"command_id": command_id, "request_hash": request_hash, "state": "pending"}
                store.write(document)
                verified = store.read(session_id)
                if verified is None or verified.execution_edit_intent != document.execution_edit_intent:
                    raise FeedbackSessionError("执行回改意图无法回读", "dependency_unready", 503)
            if candidate_payload:
                from app.core.analysis_invalidation import analysis_invalidation_service
                try:
                    analysis_invalidation_service.invalidate(candidate_payload,
                        principal_id=self._principals[session_id], sessions=orchestrator.sessions)
                except Exception as exc:
                    raise FeedbackSessionError("候选作废未完成，请重试原命令", "dependency_unready", 503) from exc
        session.execution_report = report
        session.execution_report_message_id = None
        session.time_events = [event for event in session.time_events
                               if event.origin != "prior_execution"] + events
        session.final_review = None
        session.final_review_version = 0
        session.final_surface = None
        if editing:
            session.last_surface = None
            session.collection_answers = [answer for answer in session.collection_answers if answer.binding_kind != "execution"]
            session.frozen_snapshot_id = None
            session.run_id = None
            session.follow_up_stage = "collecting"
            session.status = "collecting" if any(m.role == "operator" for m in session.messages) else "open"
        session.version += 1
        session.execution_report_version = session.version
        session.updated_at = now
        response = {**self._response(session, "prior_execution_confirmed"),
                "execution_report": report.model_dump(mode="json", exclude_unset=True),
                "coherence_warning": coherence_warning,
                "time_events": [event.model_dump(mode="json", exclude_unset=True) for event in events]}
        if editing:
            document = store.read(session_id)
            if document is None or document.execution_edit_intent != {"command_id": command_id, "request_hash": request_hash, "state": "pending"}:
                raise FeedbackSessionError("执行回改意图无法核验", "dependency_unready", 503)
            document.session = session.model_copy(deep=True)
            document.execution_edit_intent = None
            document.execution_edit_receipts[command_id] = {"request_hash": request_hash, "response": copy.deepcopy(response)}
            document.last_command = {"command_id": command_id, "request_hash": request_hash,
                                     "response": copy.deepcopy(response), "resulting_version": session.version}
            store.write(document)
        return response

    @_command("time-events")
    def replace_time_events(self, session_id, command_id, events, expected_version=None, profile_id=None):
        from app.core.follow_up_time import TimeFactError, validate_time_events
        from app.domain.feedback import OperatorTimeEventModel
        session = self._sessions[session_id]
        if session.follow_up_stage != "collecting" or session.baseline_confirmation is None:
            raise FeedbackSessionError("时间事实只能在段二采集期提交", "invalid_transition")
        if session.status not in ("open", "collecting", "summary_ready"):
            raise FeedbackSessionError("当前状态不允许修改时间事实", "invalid_transition")
        now_seconds = int(time.time())
        built = [event.model_copy(deep=True) for event in session.time_events if event.origin == "prior_execution"]
        allowed_proposals = {p.proposal_id: p for p in (session.last_surface.time_proposals if session.last_surface else [])}
        for item in events:
            if not isinstance(item, dict):
                raise FeedbackSessionError("时间事件必须为对象", "validation_failed", 422)
            if "confirmed_at" in item or "confirmed_by" in item:
                raise FeedbackSessionError("客户端不得提交服务端确认时间", "validation_failed", 422)
            draft = OperatorTimeEventModel.model_validate({
                **item, "confirmed_by": "operator", "confirmed_at": now_seconds})
            if draft.proposal_id is not None:
                proposal = allowed_proposals.get(draft.proposal_id)
                if proposal is None or proposal.kind != draft.kind:
                    raise FeedbackSessionError("时间事件必须对应当前 surface 的同类提议", "generation_conflict")
                if proposal.source_message_id != draft.source_message_id:
                    raise FeedbackSessionError("时间提议的来源消息不一致", "generation_conflict")
            built.append(draft)
        try:
            validate_time_events(session, built, session.execution_report, now_seconds)
        except TimeFactError as exc:
            raise FeedbackSessionError(str(exc), exc.code, exc.status_code) from exc
        session.time_events = built
        session.collection_version += 1
        session.final_review = None
        session.final_review_version = 0
        session.final_surface = None
        if session.status == "summary_ready":
            session.status = "collecting"
        session.version += 1
        session.updated_at = int(time.time() * 1000)
        return {**self._response(session, "time_events_saved"),
                "time_events": [event.model_dump(mode="json", exclude_unset=True) for event in built]}

    @_command("answers")
    def replace_answers(self, session_id, command_id, generation_id, answers,
                        expected_version=None, profile_id=None, fixed_facts=None):
        from app.domain.feedback import FollowUpAnswerModel
        from app.domain import fact_key_registry as registry
        session = self._sessions[session_id]
        if session.follow_up_stage != "collecting" or session.baseline_confirmation is None:
            raise FeedbackSessionError("答案只能在段二采集期提交", "invalid_transition")
        surface = session.last_surface
        if surface is None or surface.surface_mode != "collecting" or surface.generation_id != generation_id:
            raise FeedbackSessionError("答案所属 surface 已失效，请按最新问题重新回答", "generation_conflict")
        questions = {question.question_id: question for question in surface.questions}
        question_ids = [item.get("question_id") for item in answers]
        if len(question_ids) != len(set(question_ids)):
            raise FeedbackSessionError("同一 generation 内 question_id 不得重复", "validation_failed", 422)
        now = int(time.time() * 1000)
        built = []
        for item in answers:
            question = questions.get(item.get("question_id"))
            if question is None:
                raise FeedbackSessionError("答案对应的问题不属于当前 surface", "generation_conflict")
            raw_ids = item.get("option_ids") or []
            if not isinstance(raw_ids, list):
                raise FeedbackSessionError("option_ids 必须是数组", "validation_failed", 422)
            # 去重且保持提交顺序（ADR-SUP-2026-11-20 §1.1）。
            selected_ids = list(dict.fromkeys(str(option_id) for option_id in raw_ids))
            question_type = getattr(question, "question_type", "single") or "single"
            if question_type != "multi_select" and len(selected_ids) > 1:
                raise FeedbackSessionError("单选问题只能选择一个选项", "validation_failed", 422)
            options = {option.option_id: option for option in question.options}
            if any(option_id not in options for option_id in selected_ids):
                raise FeedbackSessionError("选项不属于当前问题", "validation_failed", 422)
            text = item.get("text")
            if not selected_ids:
                if text is None:
                    if not question.allow_unknown:
                        raise FeedbackSessionError("该问题必须选择选项或明确无法回答", "validation_failed", 422)
                    if question.fact_key is None:
                        raise FeedbackSessionError("未知答案必须绑定事实键", "validation_failed", 422)
                    built.append(FollowUpAnswerModel(
                        answer_id=f"ans_{uuid.uuid4().hex}", question_id=question.question_id,
                        generation_id=generation_id, binding_kind="fact",
                        fact_key=question.fact_key, fact_value=None, fact_status="unknown",
                        answered_at=now, answered_by="operator"))
                    continue
                if not any(option.allow_text for option in question.options) and not question.allow_unknown:
                    raise FeedbackSessionError("该问题不允许自由文本", "validation_failed", 422)
                built.append(FollowUpAnswerModel(
                    answer_id=f"ans_{uuid.uuid4().hex}", question_id=question.question_id,
                    generation_id=generation_id, binding_kind="text", text=text,
                    answered_at=now, answered_by="operator"))
                continue
            selected = [options[option_id] for option_id in selected_ids]
            exclusive = [option for option in selected if _is_exclusive_option(option)]
            if exclusive and len(selected) > 1:
                # 「不确定 / 无法观察」与「以上都没有」都是排他选项：与具体选项互斥，
                # 否则同一问题会同时产出 unknown/denied 与 observed 两条互斥事实。
                raise FeedbackSessionError(
                    "“不确定 / 无法观察 / 以上都没有”与具体选项互斥，请只保留其中一种",
                    "validation_failed", 422)
            if question_type == "multi_select" and any(
                    option.binding_kind != "fact" for option in selected):
                raise FeedbackSessionError(
                    "多选问题只支持事实型选项；执行/目标类问题必须保持单选",
                    "validation_failed", 422)
            for option in selected:
                built.append(_answer_from_option(question, option, generation_id, now, text))
        seen_fixed = set()
        for fixed in (fixed_facts or []):
            raw_key = str(fixed.get("fact_key") or "").strip()
            status = fixed.get("status")
            value = fixed.get("value")
            if not raw_key or not raw_key.startswith("四诊.") or not registry.is_registered(raw_key):
                raise FeedbackSessionError(f"固定四诊事实键未登记：{raw_key}", "validation_failed", 422)
            canonical_key = _canonical_fact_key(raw_key, value)
            if canonical_key in seen_fixed:
                raise FeedbackSessionError(f"固定四诊事实键重复：{canonical_key}", "validation_failed", 422)
            seen_fixed.add(canonical_key)
            if status in ("unknown", "unobserved"):
                if value is not None:
                    raise FeedbackSessionError("不确定/未查事实值必须为空", "validation_failed", 422)
            elif status in ("observed", "denied"):
                if value is None or (isinstance(value, str) and not value.strip()) or (isinstance(value, list) and not value):
                    raise FeedbackSessionError("固定四诊已确认事实值不能为空", "validation_failed", 422)
                registry.validate_follow_up_binding(canonical_key, value)
            else:
                raise FeedbackSessionError("固定四诊事实状态非法", "validation_failed", 422)
            if status == "unobserved":
                built.append(FollowUpAnswerModel(
                    answer_id=f"ans_{uuid.uuid4().hex}", question_id=f"fixed.{canonical_key}",
                    generation_id=generation_id, binding_kind="unobserved",
                    fact_key=canonical_key, answered_at=now, answered_by="operator"))
            else:
                built.append(FollowUpAnswerModel(
                    answer_id=f"ans_{uuid.uuid4().hex}", question_id=f"fixed.{canonical_key}",
                    generation_id=generation_id, binding_kind="fact",
                    fact_key=canonical_key, fact_value=value, fact_status=status,
                    answered_at=now, answered_by="operator"))
        existing = [answer for answer in session.collection_answers
                    if answer.generation_id != generation_id
                    and (fixed_facts is None or not str(answer.question_id).startswith("fixed."))]
        session.collection_answers = existing + built
        session.collection_version += 1
        session.final_review = None
        session.final_review_version = 0
        session.final_surface = None
        session.version += 1
        session.updated_at = now
        return {**self._response(session, "answers_saved"),
                "answers": [answer.model_dump(mode="json", exclude_unset=True) for answer in built]}

    @_command("assemble")
    def assemble_surface(self, session_id, command_id, surface_mode, expected_version=None, profile_id=None):
        from app.core.agent_gateway import agent_gateway, ModelSeatFailure
        from app.core.follow_up_time import TimeFactError, validate_time_events
        from app.domain.feedback import FollowUpSurfaceModel, FollowUpFinalReviewModel
        session = self._sessions[session_id]
        if session.follow_up_stage != "collecting" or session.baseline_confirmation is None:
            raise FeedbackSessionError("工作面只能从段二生成", "invalid_transition")
        if surface_mode not in ("collecting", "final_review"):
            raise FeedbackSessionError("surface_mode 非法", "validation_failed", 422)
        if surface_mode == "final_review" and session.execution_report is None:
            raise FeedbackSessionError("收口前必须有操作者执行报告", "invalid_transition")
        now = int(time.time() * 1000)
        invocation_id = f"inv-{uuid.uuid4().hex[:12]}"
        rec = self._command_records[(session_id, command_id)]
        rec["invocation_id"] = invocation_id
        rec["model_phase"] = "invocation_intent_in_memory"
        operator_messages = [message for message in session.messages if message.role == "operator" and message.text.strip()]
        surface_phase = "initial" if not operator_messages and not session.collection_answers else "supplement"
        profile_snapshot = None
        if session.profile_id:
            try:
                from app.storage.profile_store import operator_profile_store
                profile = operator_profile_store.get_profile(session.profile_id)
                if isinstance(profile, dict):
                    profile_snapshot = {
                        key: profile.get(key) for key in ("name", "gender", "birth_year", "relationship_tag")
                        if profile.get(key) is not None
                    }
            except Exception:
                # 档案快照只是生成上下文，不可用时不阻断复诊采集。
                profile_snapshot = None
        payload = {
            "surface_mode": surface_mode,
            "surface_phase": surface_phase,
            "profile_snapshot": profile_snapshot,
            "session": session.model_dump(mode="json", exclude_unset=True),
            "baseline_reference": session.baseline_reference,
            "operator_time_events": [event.model_dump(mode="json", exclude_unset=True) for event in session.time_events],
            "collection_answers": [answer.model_dump(mode="json", exclude_unset=True) for answer in session.collection_answers],
            # ADR-SUP-2026-11-20 §1.2：四诊事实键白名单必须包含 aspect 细分键，
            # 否则模型无法把「痰质 / 时段」拆成独立问题，只能退回可覆盖的基础键。
            "fact_key_whitelist": _follow_up_fact_whitelist(),
        }
        try:
            output = agent_gateway.run_follow_up_surface(payload, invocation_id=invocation_id)
        except ModelSeatFailure as exc:
            logger.warning("Follow-up surface model failed invocation=%s: %s (%s)", invocation_id, exc, exc.category, exc_info=True)
            rec["model_phase"] = "failed" if exc.category in ("auth", "rate_limit", "malformed_response") else "outcome_unknown"
            raise FeedbackSessionError("工作面生成失败，原状态未被修改", "model_failed", 503) from exc
        except Exception as exc:
            logger.error("Follow-up surface dependency failed invocation=%s: %s", invocation_id, exc, exc_info=True)
            rec["model_phase"] = "outcome_unknown"
            raise FeedbackSessionError("工作面生成结果不可证，原状态未被修改", "dependency_unready", 503) from exc
        operators = {message.message_id: message.text for message in session.messages if message.role == "operator"}
        existing = {candidate.candidate_id for candidate in session.candidate_changes}
        try:
            candidates = []
            for item in output.get("candidate_changes") or []:
                try:
                    candidates.append(CandidateModel.model_validate(item))
                except (ValidationError, TypeError, ValueError) as exc:
                    logger.warning("Discarding invalid follow-up candidate: %s", type(exc).__name__)
            accepted_candidates = []
            for candidate in candidates:
                origin = operators.get(candidate.message_id)
                if (candidate.status != "candidate" or candidate.candidate_id in existing
                        or origin is None or not candidate.source_snippet.strip()
                        or candidate.source_snippet not in origin):
                    # 模型越界产出的候选不进入事实层；丢弃而不是让整张工作面失败。
                    continue
                accepted_candidates.append(candidate)
            candidates = accepted_candidates
            proposals = output.get("time_proposals") or []
            accepted_proposals = []
            for proposal in proposals:
                from app.domain.feedback import TimeProposalModel
                try:
                    proposal = TimeProposalModel.model_validate(proposal).model_dump(mode="json")
                except (ValidationError, TypeError, ValueError) as exc:
                    logger.warning("Discarding invalid follow-up time proposal: %s", type(exc).__name__)
                    continue
                origin = operators.get(proposal["source_message_id"])
                if origin is None or not proposal["source_snippet"] or proposal["source_snippet"] not in origin:
                    # 同理解释性时间提议不能凭空入库；保留操作者已确认的时间事实。
                    continue
                accepted_proposals.append(proposal)
            proposals = accepted_proposals
            # 模型输出的结构性瑕疵（如 goal 选项漏写 goal）只剔除该项，
            # 不让整张工作面 503；剔除原因写日志并在界面说明中可见。
            questions, sanitized_text = _sanitize_follow_up_questions(
                output.get("questions") or [], str(output.get("text") or ""))
            question_fact_keys = {q.get("fact_key") for q in questions if isinstance(q, dict) and q.get("fact_key")}
            # 同一事实键不得同时作为“待问”和“候选”出现；候选不进入事实层，丢弃即可。
            candidates = [c for c in candidates if c.fact_key not in question_fact_keys]
            if not sanitized_text.strip():
                raise ValueError("工作面说明不得为空")
            if surface_mode == "final_review" and output.get("summary") is None:
                raise ValueError("收口工作面必须给出摘要")
            raw_summary = output.get("summary") or {}
            if isinstance(raw_summary, dict):
                summary_text = raw_summary.get("text") or "；".join(
                    str(value).strip() for value in raw_summary.values() if str(value).strip())
            else:
                summary_text = str(raw_summary).strip()
            if surface_mode == "final_review" and not summary_text:
                raise ValueError("收口工作面摘要不得为空")
            summary_payload = {
                "text": summary_text or "已核对当前记录。",
                "summary_version": session.summary_version + 1,
                "generated_at": now,
            }
            surface_payload = {
                "schema_version": "follow_up_surface.v2",
                "generation_id": f"gen_{uuid.uuid4().hex}",
                "surface_mode": surface_mode,
                "session_version": session.version + 1,
                "questions": questions,
                "time_proposals": proposals,
                "candidate_changes": candidates,
                "summary": summary_payload if summary_text else None,
                "text": sanitized_text,
            }
            surface = FollowUpSurfaceModel.model_validate(surface_payload)
        except (ValueError, TypeError, KeyError, ValidationError) as exc:
            rec["model_phase"] = "invalid_output"
            logger.warning("Follow-up surface validation failed invocation=%s: %s", invocation_id, exc, exc_info=True)
            raise FeedbackSessionError("工作面输出不符合合同，原状态未被修改", "model_failed", 503) from exc
        if surface_mode == "final_review":
            try:
                validate_time_events(session, session.time_events, session.execution_report, now // 1000)
            except TimeFactError as exc:
                raise FeedbackSessionError(str(exc), exc.code, exc.status_code) from exc
        # 模型成功且结构通过后才提交状态；失败路径不触碰 session。
        session.last_surface = surface
        session.candidate_changes.extend(candidates)
        if session.summary is None or summary_text:
            session.summary_version += 1
            session.summary = SummaryModel(text=summary_payload["text"], summary_version=session.summary_version, generated_at=now)
        session.version += 1
        session.updated_at = now
        session.status = "summary_ready"
        if surface_mode == "final_review":
            session.final_surface = surface
            blockers = []
            if not session.target_episode_id or not session.scope_choice:
                blockers.append({"code": "scope_not_confirmed", "message": "尚未确认本次归属"})
            if session.execution_report is None:
                blockers.append({"code": "execution_not_reported", "message": "尚未报告执行情况"})
            unknown = [{"fact_key": answer.fact_key} for answer in session.collection_answers
                       if answer.binding_kind == "fact" and answer.fact_status == "unknown"]
            unobserved = sorted({answer.fact_key for answer in session.collection_answers
                                 if answer.binding_kind == "unobserved"}, key=lambda value: value.encode("utf-8"))
            time_source_ids = {event.source_message_id for event in session.time_events}
            complaint_messages = [message for message in operator_messages
                                  if message.message_id not in time_source_ids]
            review = FollowUpFinalReviewModel(
                schema_version="follow_up_final_review.v1",
                session_id=session_id,
                session_version=session.version,
                collection_version=session.collection_version,
                final_review_version=session.version,
                baseline=copy.deepcopy(session.baseline_reference or {}),
                execution=session.execution_report.model_dump(mode="json", exclude_unset=True) if session.execution_report else None,
                time_events=[event.model_copy(deep=True) for event in session.time_events],
                answers=[answer.model_copy(deep=True) for answer in session.collection_answers],
                fact_changes=[],
                unknown_facts=unknown,
                unobserved_declarations=unobserved,
                scope={"scope_choice": session.scope_choice, "target_episode_id": session.target_episode_id,
                       "source_episode_id": session.source_episode_id},
                chief_complaint_binding=(
                    {"message_id": complaint_messages[0].message_id,
                     "source_snippet": complaint_messages[0].text, "confirmed": True}
                    if complaint_messages else {}),
                blockers=blockers,
                warnings=[],
                ready_for_freeze=not blockers,
            )
            session.final_review = review
            session.final_review_version = session.version
            session.follow_up_stage = "final_review"
        rec["model_phase"] = "result_saved_in_memory"
        return {**self._response(session, "surface_ready"), "surface": surface.model_dump(mode="json", exclude_unset=True),
                "final_review": session.final_review.model_dump(mode="json", exclude_unset=True) if session.final_review else None}

    @_command("finalize")
    def finalize_review(self, session_id, command_id, expected_version=None, profile_id=None):
        session = self._sessions[session_id]
        if session.follow_up_stage not in ("final_review", "frozen", "promoted"):
            raise FeedbackSessionError("尚未生成收口工作面", "invalid_transition")
        if session.final_review is None or session.final_surface is None:
            raise FeedbackSessionError("收口证据不完整", "invalid_transition")
        return {**self._response(session, "final_review_ready"),
                "final_review": session.final_review.model_dump(mode="json", exclude_unset=True)}
