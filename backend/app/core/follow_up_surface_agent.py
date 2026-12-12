"""连续分析 UI 席：按当前记录实时生成三步工作面内容。"""

from typing import Any, Dict, List, Optional

from pydantic import Field, field_validator
from app.core.config_manager import config_manager

from app.core.prompt_bundle import load_bundle
from app.domain.model_privacy import redact_model_contacts
from app.domain.feedback import (
    CandidateModel,
    FeedbackContractModel,
    FollowUpQuestionModel,
    TimeProposalModel,
    canonical_json_rfc8785,
)


class FollowUpSurfaceOutput(FeedbackContractModel):
    text: str
    questions: List[FollowUpQuestionModel]
    time_proposals: List[TimeProposalModel]
    candidate_changes: List[CandidateModel]
    summary: Optional[Dict[str, str]] = None
    surface_mode: str


class FollowUpSurfaceRawOutput(FeedbackContractModel):
    """Adapter 边界的宽松容器，保留模型原始结构交给管理器清洗。

    输出 JSON Schema 仍由 FollowUpSurfaceOutput 提供，保证模型收到完整合同；
    解析阶段不能提前使用同一严格模型，否则缺少单个 goal/fact 字段的题项会在
    管理器的逐项清洗器之前把整张工作面变成 503。
    """
    text: str
    questions: List[Any] = Field(default_factory=list)
    time_proposals: List[Any] = Field(default_factory=list)
    candidate_changes: List[Any] = Field(default_factory=list)
    summary: Optional[Any] = None
    surface_mode: str = ""

    @field_validator("questions", "time_proposals", "candidate_changes", mode="before")
    @classmethod
    def optional_items(cls, value):
        return [] if value is None else value


def output_json_schema() -> Dict:
    """模型输出 Schema：要求每个问题显式声明 question_type。

    领域模型保留 `question_type="single"` 默认值，以便历史会话缺字段仍可读；
    但发给模型的输出契约必须把该字段列为必填，否则模型常省略它，
    前端就无法收到可靠的题型声明（ADR-SUP-2026-11-20 §1.1）。
    """
    schema = FollowUpSurfaceOutput.model_json_schema()
    for name, definition in (schema.get("$defs") or {}).items():
        if not isinstance(definition, dict) or "question_type" not in (definition.get("properties") or {}):
            continue
        required = definition.setdefault("required", [])
        if "question_type" not in required:
            required.append("question_type")
    return schema


def run_follow_up_surface_agent(payload, *, invocation_id, client):
    snapshot = load_bundle()
    route = snapshot.route("ui_agent", "follow_up", "follow_up_surface")
    templates = snapshot.resolve_texts(route.template_keys)
    system_text = "\n\n".join(template.text for template in templates)
    user_text = canonical_json_rfc8785({
        "data": redact_model_contacts(payload),
        "output_schema": {"schema_id": route.schema_id, "json_schema": output_json_schema()},
    })
    result = client.complete(system_text, user_text, response_model=FollowUpSurfaceRawOutput,
                             model_kind="chat", invocation_id=invocation_id,
                             timeout=max(60.0, config_manager.config.agents.timeout_ms / 1000.0,
                                         float(getattr(client, "timeout_ms", None) or 0) / 1000.0))
    return FollowUpSurfaceRawOutput.model_validate(
        result.data.model_dump(mode="json", exclude_unset=True)).model_dump(mode="json", exclude_unset=True)
