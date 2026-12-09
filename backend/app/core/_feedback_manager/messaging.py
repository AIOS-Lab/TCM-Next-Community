"""Feedback dialogue, execution reports, and scope updates."""

import copy
import time
import uuid

from app.domain.feedback import (
    CandidateModel, ExecutionModel, FeedbackSessionModel, MessageModel, SummaryModel, canonical_json_rfc8785,
)

from .facts import FeedbackSessionError, _command


class MessagingMixin:
    def _classify_message_result(self, session, text, now_t):
        try:
            from app.core.preflight import PreflightGate, DECISION_HARD_STOP
            verdict = PreflightGate().evaluate(chief_complaint=text)
            if verdict.decision == DECISION_HARD_STOP:
                return "message_saved_safety_preempted"
        except Exception as exc:
            raise FeedbackSessionError("独立安全分流不可用，原话尚未受理", "dependency_unready", 503) from exc
        if self._analysis_entitlement_reader is not None:
            try:
                entitled = self._analysis_entitlement_reader()
            except Exception:
                return "message_saved_dependency_unready"
            if entitled is False:
                return "message_saved_no_analysis"
            if entitled is not True:
                return "message_saved_dependency_unready"
        if session.profile_id is None:
            return "message_saved_unassigned"
        if self._analysis_entitlement_reader is None:
            return "message_saved_dependency_unready"
        if any(record.get("model_phase") == "outcome_unknown"
               for (sid, _), record in self._command_records.items() if sid == session.feedback_session_id):
            return "message_saved_model_outcome_unknown"
        from app.core.agent_gateway import agent_gateway
        if not agent_gateway.is_provider_mode or not callable(getattr(agent_gateway, "run_feedback_ui", None)):
            return "message_saved_dependency_unready"
        return "ui_ready"

    @staticmethod
    def _response(session, result):
        session = FeedbackSessionModel.model_validate(session.model_dump(mode="python", exclude_unset=True))
        return {"result": result, "session": session.model_dump(exclude_unset=True), "version": session.version,
                "summary_version": session.summary_version}

    @_command("messages")
    def add_message(self, session_id, command_id, request_hash, message_id, text,
                    recorded_at=None, role="operator", expected_version=None, profile_id=None,
                    generate_surface=False):
        session = self._sessions[session_id]
        self._temporary(session)
        if not isinstance(text, str) or not text.strip():
            raise FeedbackSessionError("操作者原话不得为空白", "validation_failed", 422)
        if role != "operator":
            raise FeedbackSessionError("客户端不得提交 UI Agent 消息", "validation_failed", 422)
        if any(m.message_id == message_id for m in session.messages):
            raise FeedbackSessionError("message_id 已存在", "command_conflict")
        now = int(time.time() * 1000)
        message = MessageModel(message_id=message_id, role=role, text=text, recorded_at=now)
        result = self._classify_message_result(session, text, now)
        session.messages.append(message)
        session.status = "collecting"
        session.summary = None
        session.version += 1
        session.updated_at = now
        questions, changes = [], []
        if session.schema_version == "feedback_session.v2":
            # 连续分析的原话只作为时间事实来源；追问由操作者显式 assemble 生成，
            # 不在消息写入时自动触发模型。
            return {**self._response(session, "message_saved"), "questions": questions, "candidate_changes": changes}
        if result == "ui_ready":
            result, questions, changes = self._run_feedback_ui(session, command_id)
        return {**self._response(session, result), "questions": questions, "candidate_changes": changes}

    def _run_feedback_ui(self, session, command_id):
        from app.core.agent_gateway import agent_gateway, ModelSeatFailure
        invocation_id = f"inv-{uuid.uuid4().hex[:12]}"
        rec = self._command_records[(session.feedback_session_id, command_id)]
        rec["invocation_id"] = invocation_id
        rec["model_phase"] = "invocation_intent_in_memory"
        try:
            if self._history_reader is None:
                return "message_saved_dependency_unready", [], []
            history = self._history_reader(session.profile_id, 20)
        except Exception:
            return "message_saved_dependency_unready", [], []
        try:
            output = agent_gateway.run_feedback_ui(
                {"session": session.model_dump(mode="json", exclude_unset=True), "history_refs": history},
                invocation_id=invocation_id)
        except ModelSeatFailure as exc:
            rec["model_phase"] = "failed" if exc.category in ("auth", "rate_limit", "malformed_response") else "outcome_unknown"
            tag = "message_saved_model_outcome_unknown" if rec["model_phase"] == "outcome_unknown" else "message_saved_model_failed"
            return tag, [], []
        except Exception:
            rec["model_phase"] = "outcome_unknown"
            return "message_saved_model_outcome_unknown", [], []
        try:
            questions = output["questions"]
            if not isinstance(questions, list):
                raise ValueError("问题不是数组")
            question_ids = set()
            for question in questions:
                if (not isinstance(question, dict) or set(question) != {"question_id", "text", "reason"}
                        or any(not isinstance(question[k], str) or not question[k].strip() for k in question)
                        or question["question_id"] in question_ids):
                    raise ValueError("问题结构不完整或重复")
                question_ids.add(question["question_id"])
            candidates = [CandidateModel.model_validate(item) for item in output["candidate_changes"]]
            ids = {c.candidate_id for c in session.candidate_changes}
            operators = {m.message_id: m.text for m in session.messages if m.role == "operator"}
            for candidate in candidates:
                if (candidate.status != "candidate" or candidate.candidate_id in ids
                        or candidate.message_id not in operators or not candidate.source_snippet.strip()
                        or candidate.source_snippet not in operators[candidate.message_id]):
                    raise ValueError("候选来源或身份不合法")
                ids.add(candidate.candidate_id)
            summary_text = output["summary"]["text"]
            ui_text = output["text"]
            if not isinstance(summary_text, str) or not isinstance(ui_text, str) or not ui_text.strip():
                raise ValueError("摘要或回复不合法")
            canonical_json_rfc8785(output)
            now = int(time.time() * 1000)
            summary = SummaryModel(text=summary_text, summary_version=session.summary_version + 1, generated_at=now)
            reply = MessageModel(message_id=f"ui_{uuid.uuid4().hex}", role="ui_agent", text=ui_text, recorded_at=now)
        except (ValueError, TypeError, KeyError):
            rec["model_phase"] = "invalid_output"
            return "message_saved_model_failed", [], []
        session.messages.append(reply)
        session.candidate_changes.extend(candidates)
        session.summary_version += 1
        session.version += 1
        session.summary = summary
        session.status = "summary_ready"
        session.updated_at = now
        rec["model_phase"] = "result_saved_in_memory"
        return "summary_ready", copy.deepcopy(questions), [c.model_dump(mode="json", exclude_unset=True) for c in candidates]

    @_command("execution-report")
    def record_execution_report(self, session_id, command_id, expected_version, summary_version,
                                message_id, report_data, profile_id=None):
        session = self._sessions[session_id]
        self._temporary(session)
        if summary_version != session.summary_version:
            raise FeedbackSessionError("摘要版本冲突", "version_conflict")
        if not any(m.message_id == message_id and m.role == "operator" for m in session.messages):
            raise FeedbackSessionError("报告来源不是本次操作者原话", "validation_failed", 422)
        report = ExecutionModel.model_validate(report_data)
        session.execution_report = report
        session.execution_report_message_id = message_id
        session.version += 1
        session.execution_report_version = session.version
        session.summary = None
        session.updated_at = int(time.time() * 1000)
        return self._response(session, "execution_report_saved")

    @_command("scope")
    def update_scope(self, session_id, command_id, choice, target_episode_id, expected_version=None, profile_id=None):
        session = self._sessions[session_id]
        self._temporary(session)
        if not session.profile_id:
            raise FeedbackSessionError("未归属绑定接口尚未闭合", "invalid_transition")
        if choice not in ("continue", "new_episode"):
            raise FeedbackSessionError("归属选择非法", "validation_failed", 422)
        if choice == "continue":
            if not session.source_episode_id or target_episode_id != session.source_episode_id:
                raise FeedbackSessionError("接续目标必须与明确选择的来源病程一致", "validation_failed", 422)
            self._read_scope("episode", session.profile_id, target_episode_id)
        else:
            try:
                uuid.UUID(target_episode_id)
            except (ValueError, TypeError) as exc:
                raise FeedbackSessionError("新病程预留 ID 必须为 UUID", "validation_failed", 422) from exc
        session.scope_choice = choice
        session.target_episode_id = target_episode_id
        session.version += 1
        session.summary = None
        for candidate in session.candidate_changes:
            if candidate.status == "confirmed":
                candidate.status = "candidate"
        session.updated_at = int(time.time() * 1000)
        return self._response(session, "scoped")
