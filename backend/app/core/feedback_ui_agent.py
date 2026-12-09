"""复诊临时 UI 席：复用真实席位与模板包，不落原话、manifest 或调用遥测。"""
from typing import Literal

from pydantic import Field, field_validator

from app.domain.feedback import CandidateModel, FeedbackContractModel, FeedbackSessionModel, Id
from app.domain.feedback import canonical_json_rfc8785
from app.core.prompt_bundle import load_bundle
from app.domain.model_privacy import redact_model_contacts


class FeedbackQuestion(FeedbackContractModel):
    question_id: Id
    text: str = Field(min_length=1)
    reason: str = Field(min_length=1)

    @field_validator("text", "reason")
    @classmethod
    def non_blank(cls, value):
        if not value.strip():
            raise ValueError("问题文本及依据不得为空白")
        return value


class FeedbackSummary(FeedbackContractModel):
    text: str


class FeedbackCandidate(CandidateModel):
    status: Literal["candidate"]


class FeedbackUIOutput(FeedbackContractModel):
    text: str = Field(min_length=1)
    questions: list[FeedbackQuestion]
    candidate_changes: list[FeedbackCandidate]
    summary: FeedbackSummary

    @field_validator("questions", "candidate_changes")
    @classmethod
    def unique_ids(cls, items):
        ids = [getattr(item, "question_id", None) or getattr(item, "candidate_id", None) for item in items]
        if len(ids) != len(set(ids)):
            raise ValueError("输出 ID 不得重复")
        return items


def run_feedback_ui_agent(payload, *, invocation_id, client):
    session = FeedbackSessionModel.model_validate(payload["session"])
    if session.profile_id is None or session.status != "collecting":
        raise ValueError("复诊 UI 席只接收已归属且完成安全门的临时会话")
    if not any(message.role == "operator" and message.text.strip() for message in session.messages):
        raise ValueError("复诊 UI 席需要本次操作者非空原话")
    snapshot = load_bundle()
    route = snapshot.route("ui_agent", "follow_up", "feedback_intake")
    templates = snapshot.resolve_texts(route.template_keys)
    # 按已注册六层模板装配；数据仅置于 user block，不注入 system 指令。
    system_text = "\n\n".join(template.text for template in templates)
    user_text = canonical_json_rfc8785({
        "data": redact_model_contacts(payload),
        "output_schema": {"schema_id": route.schema_id, "json_schema": FeedbackUIOutput.model_json_schema()},
    })
    result = client.complete(system_text, user_text, response_model=FeedbackUIOutput,
                             model_kind="chat", invocation_id=invocation_id)
    output = FeedbackUIOutput.model_validate(result.data.model_dump(mode="json", exclude_unset=True))
    operators = {message.message_id: message.text for message in session.messages if message.role == "operator"}
    existing_ids = {candidate.candidate_id for candidate in session.candidate_changes}
    for candidate in output.candidate_changes:
        origin = operators.get(candidate.message_id)
        if (candidate.candidate_id in existing_ids or origin is None or not candidate.source_snippet.strip()
                or candidate.source_snippet not in origin):
            raise ValueError("候选必须关联本次操作者原话的连续片段和唯一 ID")
    return output.model_dump(mode="json", exclude_unset=True)
