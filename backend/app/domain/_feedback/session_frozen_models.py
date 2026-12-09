import hashlib
import rfc8785
from typing import Annotated, Any, Dict, List, Literal, Optional, Union
from uuid import UUID
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, JsonValue, StrictInt, field_validator, model_validator

from .execution_models import CandidateModel, ExecutionModel, MessageModel, SourceEpisodeRevisionModel
from .note_admission_models import SummaryModel
from .primitives import CommandId, FeedbackContractModel, Id, NonEmptyString, Sha256, Time, Version, _unique_strings
from .time_surface_models import FollowUpAnswerModel, FollowUpBaselineConfirmationModel, FollowUpFinalReviewModel, FollowUpSurfaceModel, OperatorTimeEventModel

class FeedbackSessionDocumentModel(FeedbackContractModel):
    schema_version: Literal["feedback-session-document.v1"]
    owner_principal_id: NonEmptyString
    owner_identity_fingerprint: Sha256
    profile_id: Id
    session: "FeedbackSessionModel"
    last_command: Optional[Dict[str, Any]] = None
    frozen_snapshots: Dict[str, Dict[str, Any]] = {}
    execution_edit_intent: Optional[Dict[str, Any]] = None
    execution_edit_receipts: Dict[str, Any] = Field(default_factory=dict)
    create_command_id: Optional[str] = None
    create_request_hash: Optional[str] = None
    create_receipt: Optional[Dict[str, Any]] = None
    updated_at: Time


class LastFeedbackCommandModel(FeedbackContractModel):
    command_id: CommandId
    request_hash: Sha256
    response: Dict[str, Any]
    resulting_version: Version


class FeedbackSessionModel(FeedbackContractModel):
    model_config = ConfigDict(extra="forbid", strict=True, revalidate_instances="always")

    identity_fingerprint: Sha256
    schema_version: Literal["feedback_session.v1", "feedback_session.v2"]
    feedback_session_id: Id
    round_index: Optional[Annotated[int, Field(strict=True, ge=1)]] = None
    workflow_id: Id
    profile_id: Optional[Id]
    source_episode_id: Optional[Id]
    source_revision: Optional[SourceEpisodeRevisionModel] = None
    target_episode_id: Optional[Id]
    source_note_id: Optional[Id]
    status: Literal["open", "collecting", "summary_ready", "frozen", "operator_completed", "promoted_to_analysis", "discarded"]
    version: Version
    summary_version: Time
    messages: List[MessageModel]
    candidate_changes: List[CandidateModel]
    execution_report: Optional[ExecutionModel]
    execution_report_message_id: Optional[Id]
    execution_report_version: Optional[Version]
    scope_choice: Optional[Literal["continue", "new_episode"]]
    frozen_snapshot_id: Optional[Id]
    run_id: Optional[Id]
    summary: Optional[SummaryModel] = None
    created_at: Time
    updated_at: Time
    follow_up_stage: Optional[Literal["baseline_review", "collecting", "final_review", "frozen", "promoted"]] = None
    baseline_confirmation: Optional[FollowUpBaselineConfirmationModel] = None
    baseline_reference: Optional[Dict[str, JsonValue]] = None
    time_events: List[OperatorTimeEventModel] = []
    collection_answers: List[FollowUpAnswerModel] = []
    collection_version: Time = 0
    last_surface: Optional[FollowUpSurfaceModel] = None
    final_surface: Optional[FollowUpSurfaceModel] = None
    final_review: Optional[FollowUpFinalReviewModel] = None
    final_review_version: Time = 0

    @model_validator(mode="after")
    def validate_session_invariants(self):
        if self.profile_id is None and (
            any(value is not None for value in (
                self.source_episode_id, self.source_note_id, self.target_episode_id, self.scope_choice
            )) or self.candidate_changes
        ):
            raise ValueError("未归属会话不得携带病程、注记、scope 或候选")
        if (self.scope_choice is None) != (self.target_episode_id is None):
            raise ValueError("scope_choice 与 target_episode_id 必须同时为空或非空")
        messages = {}
        for message in self.messages:
            if message.message_id in messages:
                raise ValueError("会话 message_id 不得重复")
            if message.role == "operator" and not message.text.strip():
                raise ValueError("操作者原话不得为空白")
            messages[message.message_id] = message
        operator_messages = {key: value for key, value in messages.items() if value.role == "operator"}
        prior_execution = (
            self.execution_report is not None
            and self.execution_report.execution_origin == "prior_execution"
        )
        if self.status == "open" and (
            self.messages or self.candidate_changes
            or (self.execution_report is not None and not prior_execution)
            or self.frozen_snapshot_id is not None or self.run_id is not None
        ):
            raise ValueError("open 会话不得含消息、候选、报告、冻结引用或 run")
        if self.status in ("collecting", "summary_ready") and (
            self.frozen_snapshot_id is not None or self.run_id is not None
        ):
            # 首轮结构化采集由 UI Agent 先生成，操作者确认摘要稍后写入；
            # 因此采集/摘要态允许暂时没有操作者原话，但绝不允许夹带冻结引用或 run。
            raise ValueError("采集或摘要会话不得含冻结引用或 run")
        if self.status == "frozen" and (self.frozen_snapshot_id is None or self.run_id is not None):
            raise ValueError("frozen 会话必须含冻结引用且不得含 run")
        if self.status == "promoted_to_analysis" and (self.frozen_snapshot_id is None or self.run_id is None):
            raise ValueError("已受理会话必须含冻结引用及 run")
        if self.status in ("operator_completed", "discarded") and (
            self.frozen_snapshot_id is not None or self.run_id is not None
        ):
            raise ValueError("已完成或丢弃会话不得含冻结引用或 run")
        report_values = (self.execution_report, self.execution_report_message_id, self.execution_report_version)
        if any(value is not None for value in report_values):
            if self.execution_report is not None and self.execution_report.execution_origin == "prior_execution":
                # 第三步入口区的实际执行确认不写操作者消息，来源是操作者同一次显式确认。
                if self.execution_report_message_id is not None:
                    raise ValueError("入口区执行报告不得绑定操作者消息")
                if self.execution_report_version is None:
                    raise ValueError("入口区执行报告必须带版本")
            else:
                if any(value is None for value in report_values):
                    raise ValueError("报告、来源消息与版本必须同时存在")
                if self.execution_report_message_id not in operator_messages:
                    raise ValueError("报告来源必须为本会话操作者原话")
            if self.execution_report_version is not None and self.execution_report_version > self.version:
                raise ValueError("报告版本不得超过会话版本")
        candidate_ids = set()
        for candidate in self.candidate_changes:
            if candidate.candidate_id in candidate_ids:
                raise ValueError("candidate_id 不得重复")
            candidate_ids.add(candidate.candidate_id)
            source = operator_messages.get(candidate.message_id)
            if source is None or not candidate.source_snippet.strip() or candidate.source_snippet not in source.text:
                raise ValueError("候选必须引用本会话操作者原话的非空精确片段")
        if self.schema_version == "feedback_session.v2":
            self._validate_v2_stage(operator_messages)
        elif any((self.follow_up_stage, self.baseline_confirmation, self.baseline_reference,
                  self.time_events, self.collection_answers, self.last_surface, self.final_surface,
                  self.final_review)) or self.collection_version or self.final_review_version:
            raise ValueError("v1 会话不得携带连续分析增量")
        return self

    def _validate_v2_stage(self, operator_messages: Dict[str, MessageModel]) -> None:
        if self.follow_up_stage is None:
            raise ValueError("v2 会话必须声明 follow_up_stage")
        discarded = self.status == "discarded"
        if self.follow_up_stage == "baseline_review":
            if self.status != "open" and not discarded:
                raise ValueError("段一只允许 open 状态")
            if self.baseline_confirmation is not None or self.baseline_reference is not None:
                raise ValueError("段一不得提前写入基准确认")
            if (self.time_events or self.collection_answers or self.last_surface
                    or self.final_surface or self.final_review):
                raise ValueError("段一不得携带采集内容")
        elif self.follow_up_stage == "collecting":
            if self.baseline_confirmation is None or self.baseline_reference is None:
                raise ValueError("段二必须有已确认基准")
            if self.status == "open":
                if operator_messages:
                    raise ValueError("段二 open 状态不得已有原话")
            elif self.status not in ("collecting", "summary_ready", "discarded"):
                raise ValueError("段二只允许 open/collecting/summary_ready")
        elif self.follow_up_stage == "final_review":
            if self.status != "summary_ready" and not discarded:
                raise ValueError("段三必须处于 summary_ready")
            if self.final_review is None:
                raise ValueError("段三必须有 final_review")
            if self.final_surface is None or self.final_surface.surface_mode != "final_review":
                raise ValueError("段三必须有 final_review surface")
        elif self.follow_up_stage == "frozen":
            if not discarded and (self.status != "frozen" or self.frozen_snapshot_id is None):
                raise ValueError("段三冻结阶段与会话状态不一致")
        elif self.follow_up_stage == "promoted":
            if self.status != "promoted_to_analysis":
                raise ValueError("已受理阶段与会话状态不一致")
        proposal_ids = [event.proposal_id for event in self.time_events if event.proposal_id]
        if len(proposal_ids) != len(set(proposal_ids)):
            raise ValueError("同一会话内 proposal_id 不得重复")
        event_ids = [event.event_id for event in self.time_events]
        if len(event_ids) != len(set(event_ids)):
            raise ValueError("同一会话内 event_id 不得重复")
        if len(self.collection_answers) != len({answer.answer_id for answer in self.collection_answers}):
            raise ValueError("answer_id 不得重复")
        # ADR-SUP-2026-11-20 §1.1：multi_select 的同一问题会产生多条答案
        # （每个选项一条，各自绑定独立 aspect 事实键）。唯一性改按
        # (question_id, option_ids) 判定：同一问题的同一选项仍不得重复。
        answer_slots = [(answer.question_id, tuple(answer.option_ids or ()))
                        for answer in self.collection_answers]
        if len(answer_slots) != len(set(answer_slots)):
            raise ValueError("同一 generation 内 question_id 与 option_id 组合不得重复")
        if self.final_review is not None and self.final_review.final_review_version != self.final_review_version:
            raise ValueError("final_review 版本与会话不一致")


class ChiefComplaintBindingModel(FeedbackContractModel):
    message_id: Id
    source_snippet: NonEmptyString
    confirmed: Literal[True]

    @field_validator("confirmed", mode="before")
    @classmethod
    def validate_confirmation(cls, value):
        if value is not True:
            raise ValueError("confirmed 必须是布尔值 true")
        return value


class FactItemModel(FeedbackContractModel):
    fact_key: NonEmptyString
    value: JsonValue
    # conflicted 仅用于「同一 aspect 出现两个互斥已确认取值」（ADR-SUP-2026-11-20 §1.2）；
    # 它不进入模型信封，只作为可判定的冲突留痕。
    status: Literal["observed", "denied", "unknown", "conflicted"]
    source: Literal["operator_stated", "operator_confirmed", "ledger"]
    occurred_at: Optional[Time] = None
    source_snippet: Optional[str] = None

    @model_validator(mode="after")
    def validate_fact_value(self):
        if self.status in ("unknown", "conflicted"):
            if self.value is not None:
                raise ValueError("unknown / conflicted 事实不允许携带取值")
        elif self.value is None:
            raise ValueError("只有 unknown / conflicted 事实允许空值")
        return self


class FactEnvelopeModel(FeedbackContractModel):
    schema_version: Literal["sample_fact_envelope.v1"]
    envelope_id: Id
    profile_id: Id
    episode_id: Id
    facts: List[FactItemModel]
    unobserved_keys: Annotated[List[str], AfterValidator(_unique_strings)]
    confirmed_at: Time
    confirmed_by: NonEmptyString


class ConfirmationReceiptModel(FeedbackContractModel):
    receipt_id: Id
    command_id: CommandId
    session_version: Version
    summary_version: Time
    selected_hash: Sha256
    scope_hash: Sha256
    source_revision: Optional[SourceEpisodeRevisionModel] = None
    execution_binding_sha256: Sha256
    confirmed_at: Time
    schema_version: Literal["confirmation_receipt.v1", "confirmation_receipt.v2"] = "confirmation_receipt.v1"
    baseline_reference_hash: Optional[Sha256] = None
    time_events_sha256: Optional[Sha256] = None
    collection_answers_sha256: Optional[Sha256] = None
    final_review_sha256: Optional[Sha256] = None
    intake_binding_sha256: Optional[Sha256] = None

    @model_validator(mode="after")
    def validate_v2(self):
        if self.schema_version == "confirmation_receipt.v2":
            required = (self.baseline_reference_hash, self.time_events_sha256,
                        self.collection_answers_sha256, self.final_review_sha256,
                        self.intake_binding_sha256)
            if any(value is None for value in required):
                raise ValueError("v2 回执必须包含五项连续分析哈希")
        return self


class FrozenExecutionBindingModel(FeedbackContractModel):
    report: ExecutionModel
    message_id: Optional[Id] = None
    version: Version
    report_sha256: Sha256

    @model_validator(mode="after")
    def validate_source_message(self):
        if self.report.execution_origin == "prior_execution":
            if self.message_id is not None:
                raise ValueError("入口区执行绑定不得引用操作者消息")
        elif self.message_id is None:
            raise ValueError("执行绑定必须引用操作者消息")
        return self


class WorkbenchInputModel(FeedbackContractModel):
    schema_version: Literal["workbench_input.v2", "workbench_input.v3"]
    workflow_id: Id
    profile_id: Optional[Id]
    episode_id: Optional[Id]
    profile_snapshot: Optional[Dict[str, JsonValue]] = None
    anchor: Optional[Dict[str, JsonValue]] = None
    chief_complaint: str = None
    facts: List[FactItemModel]
    unobserved_declarations: Annotated[List[NonEmptyString], AfterValidator(_unique_strings)] = None
    confirmed_execution_report: Optional[ExecutionModel] = None
    supplementary_qa: Optional[List[JsonValue] | Dict[str, JsonValue]] = None
    feedback_session_id: Optional[Id] = None
    source_episode_id: Optional[Id] = None
    captured_at: Time
    captured_config_revision: Id

    @model_validator(mode="before")
    @classmethod
    def require_v2_shape(cls, value):
        # v2 与 v3 共享外层字段；仅版本字面不同，由 schema_version 决定。
        return value


class WorkbenchInputV4Model(FeedbackContractModel):
    """连续分析专用冻结输入。初诊不得写 v4。"""

    schema_version: Literal["workbench_input.v4"]
    workflow_id: Id
    profile_id: Optional[Id]
    episode_id: Optional[Id]
    profile_snapshot: Optional[Dict[str, JsonValue]] = None
    temporal_context: Optional[Dict[str, JsonValue]] = None
    safety_screen: Optional[Dict[str, JsonValue]] = None
    quick_sensations: Optional[Dict[str, JsonValue]] = None
    time_process: Optional[Dict[str, JsonValue]] = None
    anchor: Optional[Dict[str, JsonValue]] = None
    chief_complaint: str = None
    facts: List[FactItemModel]
    unobserved_declarations: Annotated[List[NonEmptyString], AfterValidator(_unique_strings)] = None
    confirmed_execution_report: Optional[ExecutionModel] = None
    operator_time_events: List["OperatorTimeEventModel"]
    follow_up_reference: Dict[str, JsonValue]
    baseline_confirmation: Dict[str, JsonValue]
    collection_answers: List["FollowUpAnswerModel"]
    collection_version: Time
    feedback_session_id: Optional[Id] = None
    source_episode_id: Optional[Id] = None
    captured_at: Time
    captured_config_revision: Id

    @model_validator(mode="after")
    def forbid_supplementary(self):
        # 旧独立补问通道已在 A 段删除；v4 不得重新长回来。
        if "supplementary_qa" in self.__dict__:
            raise ValueError("v4 不得携带 supplementary_qa")
        return self


class FeedbackFrozenInputModel(FeedbackContractModel):
    scope_choice: Literal["continue", "new_episode"]
    source_revision: Optional[SourceEpisodeRevisionModel] = None
    chief_complaint_binding: Optional[ChiefComplaintBindingModel]
    identity_fingerprint: Sha256
    workflow_id: Id
    input_snapshot_id: Id
    session_id: Id
    profile_id: Id
    episode_id: Id
    input: Union[WorkbenchInputModel, WorkbenchInputV4Model]
    fact_envelope: FactEnvelopeModel
    execution_binding: Optional[FrozenExecutionBindingModel]
    receipt: ConfirmationReceiptModel
    runtime_manifest_ref: Id
    fact_envelope_hash: Sha256
    state: Literal["frozen"]
FeedbackSessionDocumentModel.model_rebuild()
