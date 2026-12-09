"""Feedback session and frozen reference payloads."""

from typing import Annotated, Any, Dict, List, Literal, Optional

from pydantic import Field, model_validator

from app.domain.feedback import (
    ChiefComplaintBindingModel,
    CommandId,
    ExecutionModel,
    FeedbackContractModel,
    FeedbackSessionModel,
    Id,
    Time,
)


class FeedbackFrozenRefPayload(FeedbackContractModel):
    input_snapshot_id: Id
    confirmation_receipt_id: Id
    fact_envelope_hash: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


class FeedbackCommandPayload(FeedbackContractModel):
    command_id: CommandId
    expected_version: Time


class FeedbackRehydrateOriginPayload(FeedbackContractModel):
    source_session_id: Id
    source_identity_fingerprint: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
    source_snapshot_sha256: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
    source_snapshot: FeedbackSessionModel


class FeedbackCreatePayload(FeedbackCommandPayload):
    profile_id: Optional[Id]
    source_episode_id: Optional[Id]
    source_note_id: Optional[Id]
    rehydrate_origin: FeedbackRehydrateOriginPayload = None


class FeedbackMessagePayload(FeedbackCommandPayload):
    message_id: Id
    text: Annotated[str, Field(min_length=1)]
    # 兼容旧客户端字段；v2 连续分析不因消息写入自动触发追问。
    generate_surface: bool = False


class FeedbackExecutionPayload(FeedbackCommandPayload):
    summary_version: Time
    message_id: Id
    report: ExecutionModel


class FeedbackScopePayload(FeedbackCommandPayload):
    choice: Literal["continue", "new_episode"]
    target_episode_id: Id


class FeedbackCompletePayload(FeedbackCommandPayload):
    confirmed_message_ids: Annotated[List[Id], Field(min_length=1)]
    confirmation: Literal["SAVE-FEEDBACK-NOTE"]

    @model_validator(mode="after")
    def unique_messages(self):
        if len(set(self.confirmed_message_ids)) != len(self.confirmed_message_ids):
            raise ValueError("confirmed_message_ids 不得重复")
        return self


class FeedbackDiscardPayload(FeedbackCommandPayload):
    confirmation: Literal["DISCARD-LOCAL-FEEDBACK"]


class FeedbackHydratePayload(FeedbackCommandPayload):
    session: Optional[FeedbackSessionModel] = None


class FeedbackBaselinePayload(FeedbackCommandPayload):
    workflow_id: Id
    reference_hash: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
    confirmation: Literal["CONFIRM-FOLLOW-UP-BASELINE"]


class PriorExecutionTimePayload(FeedbackContractModel):
    value: Optional[str] = None
    occurred_at: Optional[Time] = None
    local_date: Optional[str] = None
    timezone_offset_minutes: Optional[int] = None
    precision: Literal["second", "day", "unknown"]
    source_text: Optional[str] = None


class FeedbackPriorExecutionPayload(FeedbackCommandPayload):
    workflow_id: Id
    medication_kind: Literal["main_formula", "cpm", "both", "other", "none", "unknown"]
    actual_product_name: Optional[str] = None
    adherence: Literal["as_prescribed", "partial", "not_as_prescribed", "unable_to_confirm"]
    started_at: Optional[PriorExecutionTimePayload] = None
    stopped_at: Optional[PriorExecutionTimePayload] = None
    doses_taken: Optional[str] = None
    frequency: Optional[str] = None
    administration_consistency: Literal["consistent", "deviated", "unknown"]
    deviation_detail: Optional[str] = None
    operator_text: Annotated[str, Field(min_length=1)]


class FeedbackTimeEventsPayload(FeedbackCommandPayload):
    events: List[Dict[str, Any]]


class FeedbackAnswerInput(FeedbackContractModel):
    question_id: Id
    option_ids: List[Id] = []
    text: Optional[Annotated[str, Field(min_length=1)]] = None


class FixedFactInput(FeedbackContractModel):
    fact_key: Annotated[str, Field(min_length=1)]
    value: Optional[Any] = None
    status: Literal["observed", "denied", "unknown", "unobserved"]


class FeedbackAnswersPayload(FeedbackCommandPayload):
    generation_id: Id
    answers: List[FeedbackAnswerInput]
    fixed_facts: Optional[List[FixedFactInput]] = None


class FeedbackAssemblePayload(FeedbackCommandPayload):
    surface_mode: Literal["collecting", "final_review"]


class FeedbackFinalizePayload(FeedbackCommandPayload):
    pass


class FeedbackDenialPayload(FeedbackContractModel):
    message_id: Id
    source_snippet: Annotated[str, Field(min_length=1)]
    operator_confirmed: Literal[True]

    @model_validator(mode="before")
    @classmethod
    def boolean_confirmation(cls, value):
        if isinstance(value, dict) and value.get("operator_confirmed") is not True:
            raise ValueError("operator_confirmed 必须为布尔值 true")
        return value


class FeedbackSelectedPayload(FeedbackContractModel):
    id: Id
    status: Literal["observed", "denied", "unknown"]
    value: Any
    denial_evidence: Optional[FeedbackDenialPayload]

    @model_validator(mode="after")
    def denial_binding(self):
        if (self.status == "denied") != (self.denial_evidence is not None):
            raise ValueError("仅 denied 必须提供 denial_evidence")
        return self


class FeedbackFreezePayload(FeedbackCommandPayload):
    summary_version: Time
    selected_candidates: List[FeedbackSelectedPayload]
    scope_choice: Literal["continue", "new_episode"]
    chief_complaint_binding: Optional[ChiefComplaintBindingModel]
    execution_report_confirmed: bool
    execution_report_version: Optional[Annotated[int, Field(strict=True, ge=1)]] = None
    reference_hash: Optional[Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]] = None
    source_revision: Optional[Dict[str, Any]] = None
    collection_version: Optional[Annotated[int, Field(strict=True, ge=0)]] = None
    final_review_version: Optional[Annotated[int, Field(strict=True, ge=0)]] = None

    temporal_override: Optional[Dict[str, Any]] = None
    safety_screen: Optional[Dict[str, Any]] = None
    quick_sensations: Optional[Dict[str, Any]] = None

    @model_validator(mode="after")
    def execution_binding(self):
        if self.execution_report_confirmed != (self.execution_report_version is not None):
            raise ValueError("执行确认必须绑定正整数报告版本，未确认时只能省略或 null")
        return self
