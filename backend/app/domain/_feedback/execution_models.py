import hashlib
import rfc8785
from typing import Annotated, Any, Dict, List, Literal, Optional, Union
from uuid import UUID
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, JsonValue, StrictInt, field_validator, model_validator

from .primitives import FeedbackContractModel, Id, NonEmptyString, Sha256, Time

class SourceEpisodeRevisionModel(FeedbackContractModel):
    schema_version: Literal["source_episode_revision.v1"]
    profile_id: Id
    episode_id: Id
    metadata_sha256: Sha256


class MessageModel(FeedbackContractModel):
    message_id: Id
    role: Literal["operator", "ui_agent"]
    text: NonEmptyString
    recorded_at: Time
    config_revision: Optional[Id] = None


class CandidateModel(FeedbackContractModel):
    candidate_id: Id
    fact_key: NonEmptyString
    value: JsonValue
    status: Literal["candidate", "confirmed", "discarded"]
    message_id: Id
    source_snippet: str
    # 省略合法，显式 null 不合法；未提交字段应以 exclude_unset=True 序列化。
    candidate_class: Literal["present", "resolved", "unclear"] = None


class ActualMedicationModel(FeedbackContractModel):
    name: Optional[str] = None
    kind: Literal["main_formula", "cpm", "other"]
    doses_taken: Optional[Annotated[Union[int, float], Field(ge=0)]] = None
    frequency: Optional[str] = None
    administration_consistency: Literal["consistent", "deviated", "unknown"]

    @model_validator(mode="after")
    def validate_other_name(self):
        if self.kind == "other" and not (self.name or "").strip():
            raise ValueError("other 用药必须提供名称")
        return self


class MedicationChangesModel(FeedbackContractModel):
    status: Literal["none", "changed", "unknown"]
    detail: Optional[str] = None


class ExecutionModel(FeedbackContractModel):
    recommendation_id: Optional[Id] = None
    run_id: Optional[Id] = None
    target_version: Optional[str] = None
    state: Literal["not_reported", "not_executed", "partially_executed", "executed", "changed", "unknown"]
    actual_description: str
    reported_at: Time
    started_at: Optional[Time]
    stopped_at: Optional[Time]
    # 复诊入口区在第三步确认“上次建议的实际执行”，不走操作者消息。
    execution_origin: Literal["operator_message", "prior_execution"] = "operator_message"
    medication_kind: Optional[Literal["main_formula", "cpm", "both", "other", "none", "unknown"]] = None
    actual_product_name: Optional[str] = None
    adherence: Optional[Literal["as_prescribed", "partial", "unused", "unknown", "not_as_prescribed", "unable_to_confirm"]] = None
    actual_medications: Optional[List[ActualMedicationModel]] = None
    regimen_note: Optional[str] = None
    medication_changes: Optional[MedicationChangesModel] = None
    timing_consistency: Optional[Literal["consistent", "deviated", "unknown"]] = None
    period_change: Optional[Literal["marked_improvement", "slight_improvement", "unchanged", "worse", "new_discomfort", "unknown"]] = None
    period_change_detail: Optional[str] = None
    interval_text: Optional[str] = None
    doses_taken: Optional[str] = None
    frequency: Optional[str] = None
    administration_consistency: Optional[Literal["consistent", "deviated", "unknown"]] = None
    deviation_detail: Optional[str] = None
    # 操作者时间事实与建议生成时间矛盾时的可见提示；保留操作者主张，不隐式改写时间。
    coherence_warning: Optional[str] = None

    @model_validator(mode="after")
    def validate_time_order(self):
        if self.adherence == "unused" and (self.medication_kind != "none" or self.actual_medications != []):
            raise ValueError("unused 必须对应 none 和空用药列表")
        if self.started_at is not None and self.stopped_at is not None and self.started_at > self.stopped_at:
            raise ValueError("started_at 不得晚于 stopped_at")
        return self


class FollowUpBaselineModel(FeedbackContractModel):
    workflow_id: Id
    reference_hash: Sha256
