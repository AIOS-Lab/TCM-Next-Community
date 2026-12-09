"""Feedback fact helpers and the shared command envelope."""

import copy
import functools
import inspect
import logging
import uuid
from typing import Dict, Optional

from app.domain.feedback import FactItemModel, FeedbackSessionModel, canonical_json_rfc8785, sha256_hex

logger = logging.getLogger("app.core.feedback_session_manager")


class FeedbackSessionError(Exception):
    def __init__(self, message: str, code: str = "conflict", status_code: int = 409):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


def _is_third_state_option(option) -> bool:
    """「不确定 / 无法回答 / 未观察」第三态选项。

    判定只看选项自身的绑定语义，不看中文文案：
    - `binding_kind=unobserved`（明确未采集）恒为第三态；
    - `binding_kind=fact` 且 `fact_status=unknown` 为第三态。
    文本类与执行/目标类选项不是第三态。
    """
    if getattr(option, "binding_kind", None) == "unobserved":
        return True
    return (getattr(option, "binding_kind", None) == "fact"
            and getattr(option, "fact_status", None) == "unknown")


def _is_exclusive_option(option) -> bool:
    """多选问题中的排他选项：第三态，或唯一整体否定（「以上都没有」）。

    排他选项与任何具体选项互斥；问题模型已限制多选最多一个否定选项，
    因此「否定=整体否定」不会与「某个具体症状的否定」混淆。
    """
    if _is_third_state_option(option):
        return True
    return (getattr(option, "binding_kind", None) == "fact"
            and getattr(option, "fact_status", None) == "denied")


def _canonical_fact_key(fact_key: Optional[str], value) -> Optional[str]:
    """按 ADR-SUP-2026-11-20 §1.2 把基础键投影为 aspect 键（纯函数）。"""
    if not fact_key:
        return fact_key
    from app.domain import fact_key_registry as registry

    return registry.split_aspect_key(fact_key, value)


def _answer_from_option(question, option, generation_id: str, now: int, text):
    """把一个已选选项转换为一条答案记录。

    多选问题为每个选项各生成一条答案，从而每个 aspect 事实独立成键；
    单选问题沿用单条答案，保持既有账本形状。
    """
    from app.domain.feedback import FollowUpAnswerModel
    from app.domain import fact_key_registry as registry

    answer_id = f"ans_{uuid.uuid4().hex}"
    if option.binding_kind == "fact":
        fact_key = _canonical_fact_key(option.fact_key, option.fact_val)
        # 复诊自有事实键（如 `复诊.总体变化`）不受四诊目标树校验。
        if fact_key and fact_key.startswith("四诊."):
            registry.validate_follow_up_binding(fact_key, option.fact_val)
        return FollowUpAnswerModel(
            answer_id=answer_id, question_id=question.question_id,
            generation_id=generation_id, binding_kind="fact",
            fact_key=fact_key, fact_value=option.fact_val, fact_status=option.fact_status,
            option_ids=[option.option_id], answered_at=now, answered_by="operator")
    if option.binding_kind == "execution":
        return FollowUpAnswerModel(
            answer_id=answer_id, question_id=question.question_id,
            generation_id=generation_id, binding_kind="execution",
            execution_state=option.execution_state, option_ids=[option.option_id],
            answered_at=now, answered_by="operator")
    if option.binding_kind == "unobserved":
        return FollowUpAnswerModel(
            answer_id=answer_id, question_id=question.question_id,
            generation_id=generation_id, binding_kind="unobserved",
            option_ids=[option.option_id], answered_at=now, answered_by="operator")
    if option.goal == "other" and text is None:
        raise FeedbackSessionError("其他目标必须补充文本", "validation_failed", 422)
    return FollowUpAnswerModel(
        answer_id=answer_id, question_id=question.question_id,
        generation_id=generation_id, binding_kind="goal", goal=option.goal,
        text=text if option.goal == "other" else None, option_ids=[option.option_id],
        answered_at=now, answered_by="operator")


def _sanitize_follow_up_questions(raw_questions, text: str):
    """清洗真实模型输出的题目：剔除结构不合法的选项/题目，保留其余可用内容。

    边界：只剔除**结构**不合法项（缺 goal、缺 fact_key 等），不改写医学语义、
    不补造事实、不把失败伪装为成功；被剔除项写入日志与返回说明，操作者可见。
    全部题目都被剔除时仍返回空题目集合，由前端显示「没有可用问题」。
    """
    from app.domain.feedback import FollowUpOptionModel, FollowUpQuestionModel
    from pydantic import ValidationError as PydanticValidationError

    kept = []
    demoted = []
    for raw in raw_questions or []:
        if not isinstance(raw, dict):
            demoted.append("非对象题目")
            continue
        options = []
        for raw_option in raw.get("options") or []:
            try:
                option = FollowUpOptionModel.model_validate(raw_option)
                options.append(option.model_dump(mode="json", exclude_unset=True))
            except (PydanticValidationError, ValueError, TypeError) as exc:
                demoted.append(f"选项 {raw_option.get('option_id') if isinstance(raw_option, dict) else '?'}: {exc}")
        if len(options) < 2:
            demoted.append(f"题目 {raw.get('question_id')}: 合法选项不足两个")
            continue
        candidate = {**raw, "options": options}
        try:
            FollowUpQuestionModel.model_validate(candidate)
        except (PydanticValidationError, ValueError, TypeError) as exc:
            demoted.append(f"题目 {raw.get('question_id')}: {exc}")
            continue
        kept.append(candidate)
    if demoted:
        logger.warning("[surface] 剔除 %d 条结构不合法题目/选项：%s", len(demoted), " | ".join(demoted[:8]))
        text = (text or "").rstrip() + (
            f"\n（系统说明：已剔除 {len(demoted)} 条结构不完整的选项或题目，其余内容可由操作者继续核对。）"
        )
    return kept, text


def _follow_up_fact_whitelist() -> Dict[str, list]:
    """复诊工作面生成可用的四诊事实键与取值（含 aspect 细分）。"""
    from app.domain import fact_key_registry as registry

    out: Dict[str, list] = {}
    for key in sorted(registry.writable_four_diagnosis_keys()):
        values = registry.allowed_values(key)
        if values:
            out[key] = list(values)
    return out


def _merge_fact_items(selected, answers):
    """把确认候选与采集答案合并为冻结事实项（ADR-SUP-2026-11-20 §1.2）。

    - 先按 aspect 规范化事实键：非互斥内容落到各自细分键，互不覆盖；
    - 同一 aspect 的两个互斥**具体**取值（observed/denied 且取值不同）→ `conflicted`，
      且不保留任何一方的取值；
    - `unknown` 与具体取值不构成矛盾：具体取值优先（unknown 只表示当时说不清）。
    返回 (按键排序的事实项, 冲突键列表)。
    """
    items: Dict[str, FactItemModel] = {}
    conflicted = set()

    def upsert(key, value, status, occurred_at, snippet):
        canonical = _canonical_fact_key(key, value)
        if not canonical:
            return
        existing = items.get(canonical)
        if existing is None:
            items[canonical] = FactItemModel(
                fact_key=canonical, value=value, status=status,
                source="operator_confirmed", occurred_at=occurred_at, source_snippet=snippet)
            return
        if existing.status == "conflicted" or status == "conflicted":
            return
        if existing.status == status and existing.value == value:
            return
        concrete = {"observed", "denied"}
        if existing.status in concrete and status in concrete:
            conflicted.add(canonical)
            items[canonical] = FactItemModel(
                fact_key=canonical, value=None, status="conflicted",
                source="operator_confirmed", occurred_at=None, source_snippet=snippet)
            return
        if status in concrete:
            items[canonical] = FactItemModel(
                fact_key=canonical, value=value, status=status,
                source="operator_confirmed", occurred_at=occurred_at, source_snippet=snippet)

    for item in sorted(selected, key=lambda value: str(value["fact_key"]).encode("utf-8")):
        upsert(item["fact_key"], item["value"], item["status"], None, item.get("source_snippet"))
    for answer in answers:
        if answer.binding_kind != "fact" or not answer.fact_key:
            continue
        status = answer.fact_status or "observed"
        if status == "conflicted":
            continue
        upsert(answer.fact_key, answer.fact_value, status, answer.answered_at,
               answer.text or answer.fact_key)
    ordered = sorted(items.values(), key=lambda item: item.fact_key.encode("utf-8"))
    return ordered, sorted(conflicted)


def _command(action):
    """身份先于重放，完整请求 hash 先于版本；仅提供同实例单飞。"""
    def decorate(fn):
        signature = inspect.signature(fn)

        @functools.wraps(fn)
        def run(self, *args, **kwargs):
            validated_request_body = kwargs.pop("validated_request_body", None)
            bound = signature.bind(self, *args, **kwargs)
            supplied = dict(bound.arguments)
            bound.apply_defaults()
            values = bound.arguments
            sid = values.get("session_id", "")
            cid = values["command_id"]
            with self._condition:
                session = self._sessions.get(sid) if sid else None
                if sid and session is None:
                    session = self._restore_session(sid)
                    if session is None:
                        raise FeedbackSessionError("会话不存在或已失效", "resource_not_found", 404)
                if sid:
                    self._verify_session(session, values.get("profile_id"))
                body = {k: v for k, v in supplied.items()
                        if k not in {"self", "session_id", "store", "request_hash", "profile_id"}}
                if not sid:
                    body["profile_id"] = values.get("profile_id")
                if "report_data" in body:
                    body["report"] = body.pop("report_data")
                if validated_request_body is not None:
                    if not isinstance(validated_request_body, dict):
                        raise FeedbackSessionError("原始请求体必须为对象", "validation_failed", 422)
                    normalized_values = {("report" if k == "report_data" else k): v for k, v in values.items()}
                    allowed = set(signature.parameters) - {"self", "session_id", "store", "request_hash", "profile_id", "recorded_at", "role"}
                    allowed.discard("report_data")
                    allowed.discard("follow_up_mode")
                    allowed.add("report")
                    if not sid:
                        allowed.add("profile_id")
                    if set(validated_request_body) - allowed:
                        raise FeedbackSessionError("原始请求含未知字段", "validation_failed", 422)
                    for field, value in validated_request_body.items():
                        if value != normalized_values.get(field):
                            raise FeedbackSessionError("原始请求与已解析参数不一致", "validation_failed", 422)
                    required = {"command_id", "expected_version"} | {
                        "create": {"profile_id", "source_episode_id", "source_note_id"},
                        "baseline": {"workflow_id", "reference_hash", "confirmation"},
                        "prior-execution": {"workflow_id", "payload"},
                        "messages": {"message_id", "text", "generate_surface"},
                        "answers": {"generation_id", "answers"},
                        "time-events": {"events"},
                        "assemble": {"surface_mode"},
                        "finalize": set(),
                        "execution-report": {"summary_version", "message_id", "report"},
                        "scope": {"choice", "target_episode_id"},
                        "freeze": {"summary_version", "selected_candidates", "scope_choice", "chief_complaint_binding", "execution_report_confirmed"},
                        "complete": {"confirmed_message_ids", "confirmation"},
                        "discard": {"confirmation"},
                    }[action]
                    for name, parameter in signature.parameters.items():
                        field = "report" if name == "report_data" else name
                        if field not in allowed:
                            continue
                        if parameter.default is inspect.Parameter.empty or values.get(name) != parameter.default:
                            required.add(field)
                    if required - set(validated_request_body):
                        raise FeedbackSessionError("原始请求缺少已解析业务字段", "validation_failed", 422)
                    body = copy.deepcopy(validated_request_body)
                scope = self._scope(session, cid)
                try:
                    request_hash = sha256_hex(canonical_json_rfc8785({
                        "method": "POST", "route": f"/api/v1/feedback-sessions/{sid}/{action}" if sid else "/api/v1/feedback-sessions",
                        "scope": scope, "body": body,
                    }))
                except (ValueError, TypeError) as exc:
                    raise FeedbackSessionError("请求无法规范化为合法 JSON", "validation_failed", 422) from exc
                key = (sid, cid)
                if action == "prior-execution" and sid and self._store() is not None:
                    document = self._store().read(sid)
                    receipt = document.execution_edit_receipts.get(cid) if document else None
                    if receipt is not None:
                        if receipt.get("request_hash") != request_hash:
                            raise FeedbackSessionError("同 command_id 请求内容不一致", "command_conflict")
                        self._restore_session(sid)
                        return copy.deepcopy(receipt["response"])
                while True:
                    rec = self._command_records.get(key)
                    if rec:
                        target_sid = sid or (rec.get("response_body") or {}).get("session", {}).get("feedback_session_id")
                        if target_sid and self._principals.get(target_sid) != scope["principal_id"]:
                            raise FeedbackSessionError("认证主体已切换，原会话命令禁止跨主体重放", "scope_revision_changed", 409)
                        if rec["request_hash"] != request_hash:
                            raise FeedbackSessionError("同 command_id 请求内容不一致", "command_conflict")
                    if rec and rec.get("response_body") is not None:
                        if not sid:
                            original_id = rec["response_body"]["session"]["feedback_session_id"]
                            original = self._sessions.get(original_id)
                            if original is None:
                                raise FeedbackSessionError("原会话来源不可证明", "session_rehydrate_required")
                            current_principal = self._scope(None)["principal_id"]
                            if self._principals.get(original_id) != current_principal:
                                raise FeedbackSessionError("认证主体已切换，原会话命令禁止跨主体重放", "scope_revision_changed", 409)
                            self._verify_session(original, values.get("profile_id"), cid)
                        return copy.deepcopy(rec["response_body"])
                    active = self._active_commands.get(sid)
                    if active is None:
                        break
                    if active != cid:
                        raise FeedbackSessionError("会话已有在途命令", "workflow_busy")
                    self._condition.wait()
                    if session:
                        self._verify_session(session, values.get("profile_id"))
                if session:
                    expected = values.get("expected_version")
                    if expected is None:
                        raise FeedbackSessionError("缺少 expected_version", "validation_failed", 422)
                    if expected != session.version:
                        raise FeedbackSessionError("并发版本冲突", "version_conflict")
                    pending = [r for (s, c), r in self._command_records.items()
                               if s == sid and c != cid and r.get("note_data") and r.get("response_body") is None]
                    if pending:
                        raise FeedbackSessionError("完成命令部分提交，须先恢复原命令", "workflow_busy")
                self._command_records.setdefault(key, {"request_hash": request_hash, "response_body": None})
                self._active_commands[sid] = cid
            original_session = session.model_copy(deep=True) if session is not None else None
            initial_sid = sid
            if session is not None:
                self._sessions[sid] = session.model_copy(deep=True)
            try:
                result = fn(self, *args, **kwargs)
                if sid:
                    FeedbackSessionModel.model_validate(self._sessions[sid].model_dump(mode="python", exclude_unset=True))
                else:
                    # 创建命令的会话由返回值给出；先以公开文档提交，再登记回执。
                    sid = (result or {}).get("session", {}).get("feedback_session_id")
                if sid:
                    self._persist_session(sid, command_id=cid, request_hash=request_hash, response=result)
                with self._condition:
                    self._command_records[key].update(
                        response_status=201 if not values.get("session_id") else 200,
                        response_body=copy.deepcopy(result))
                    if values.get("session_id") is None and sid:
                        # 创建命令按创建前的空会话键保留，同时登记会话键供后续只读命中。
                        self._command_records[(sid, cid)] = self._command_records[key]
                return copy.deepcopy(result)
            except Exception:
                if original_session is not None:
                    self._sessions[sid] = original_session
                elif not initial_sid and sid:
                    self._sessions.pop(sid, None)
                    self._principals.pop(sid, None)
                    self._operators.pop(sid, None)
                raise
            finally:
                with self._condition:
                    self._active_commands.pop(initial_sid, None)
                    self._condition.notify_all()
        return run
    return decorate
