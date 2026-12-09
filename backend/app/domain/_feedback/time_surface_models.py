import hashlib
import rfc8785
from typing import Annotated, Any, Dict, List, Literal, Optional, Union
from uuid import UUID
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, JsonValue, StrictInt, field_validator, model_validator

from .execution_models import CandidateModel, SourceEpisodeRevisionModel
from .note_admission_models import SummaryModel
from .primitives import FeedbackContractModel, Id, NonEmptyString, Sha256, Time, Version, _DateText

class OperatorTimeEventModel(FeedbackContractModel):
    """操作者确认过的现实时间事实；AI 提议不得直接写入。"""

    event_id: Id
    proposal_id: Optional[Id] = None
    kind: Literal["execution_started", "execution_stopped", "execution_interrupted",
                  "symptom_occurred", "next_dose_planned"]
    occurred_at: Optional[Time] = None
    local_date: Optional[_DateText] = None
    timezone_offset_minutes: Optional[Annotated[int, Field(ge=-720, le=840)]] = None
    precision: Literal["second", "day", "unknown"]
    source_text: NonEmptyString
    source_message_id: Optional[Id] = None
    normalization: Literal["operator_exact", "operator_confirmed_relative"]
    # 第三步复诊入口区的实际执行确认不写操作者消息，来源为 prior_execution。
    origin: Literal["operator_message", "prior_execution"] = "operator_message"
    confirmed_by: Literal["operator"]
    confirmed_at: Time

    @model_validator(mode="after")
    def validate_precision(self):
        if self.precision == "second":
            if self.occurred_at is None or self.local_date is not None or self.timezone_offset_minutes is None:
                raise ValueError("second 精度必须给 occurred_at 与 timezone，且不得给 local_date")
        elif self.precision == "day":
            if self.local_date is None or self.occurred_at is not None or self.timezone_offset_minutes is None:
                raise ValueError("day 精度必须给 local_date 与 timezone，且不得给 occurred_at")
        elif self.occurred_at is not None or self.local_date is not None:
            raise ValueError("unknown 精度不得携带具体时间")
        if self.origin == "operator_message" and self.source_message_id is None:
            raise ValueError("操作者消息来源的时间事实必须绑定来源消息")
        return self


class OperatorTimeEventDraftModel(FeedbackContractModel):
    """操作者提交的时间事实草稿；confirmed_at 与 confirmed_by 由服务端注入。"""

    event_id: Id
    proposal_id: Optional[Id] = None
    kind: Literal["execution_started", "execution_stopped", "execution_interrupted",
                  "symptom_occurred", "next_dose_planned"]
    occurred_at: Optional[Time] = None
    local_date: Optional[_DateText] = None
    timezone_offset_minutes: Optional[Annotated[int, Field(ge=-720, le=840)]] = None
    precision: Literal["second", "day", "unknown"]
    source_text: NonEmptyString
    source_message_id: Id
    origin: Literal["operator_message"] = "operator_message"
    normalization: Literal["operator_exact", "operator_confirmed_relative"]

    @model_validator(mode="after")
    def validate_precision(self):
        if self.precision == "second":
            if self.occurred_at is None or self.local_date is not None or self.timezone_offset_minutes is None:
                raise ValueError("second 精度必须给 occurred_at 与 timezone，且不得给 local_date")
        elif self.precision == "day":
            if self.local_date is None or self.occurred_at is not None or self.timezone_offset_minutes is None:
                raise ValueError("day 精度必须给 local_date 与 timezone，且不得给 occurred_at")
        elif self.occurred_at is not None or self.local_date is not None:
            raise ValueError("unknown 精度不得携带具体时间")
        return self


class TimeProposalModel(FeedbackContractModel):
    proposal_id: Id
    kind: Literal["execution_started", "execution_stopped", "execution_interrupted",
                  "symptom_occurred", "next_dose_planned"]
    source_message_id: Id
    source_snippet: NonEmptyString
    proposed_precision: Literal["second", "day", "unknown"]
    proposed_occurred_at: Optional[Time] = None
    proposed_local_date: Optional[_DateText] = None
    proposed_timezone_offset_minutes: Optional[Annotated[int, Field(ge=-720, le=840)]] = None
    normalization: Literal["operator_confirmed_relative"]
    reason: NonEmptyString

    @model_validator(mode="after")
    def validate_precision(self):
        if self.proposed_precision == "second":
            if self.proposed_occurred_at is None or self.proposed_local_date is not None:
                raise ValueError("second 提议必须给 occurred_at 且不得给 local_date")
            if self.proposed_timezone_offset_minutes is None:
                raise ValueError("second 提议必须给 timezone")
        elif self.proposed_precision == "day":
            if self.proposed_local_date is None or self.proposed_occurred_at is not None:
                raise ValueError("day 提议必须给 local_date 且不得给 occurred_at")
            if self.proposed_timezone_offset_minutes is None:
                raise ValueError("day 提议必须给 timezone")
        elif self.proposed_occurred_at is not None or self.proposed_local_date is not None:
            raise ValueError("unknown 提议不得携带具体时间")
        return self


class FollowUpBaselineConfirmationModel(FeedbackContractModel):
    schema_version: Literal["follow_up_baseline_confirmation.v1"]
    source_episode_id: Id
    workflow_id: Id
    source_revision: SourceEpisodeRevisionModel
    reference_hash: Sha256
    confirmed_by: Literal["operator"]
    confirmed_at: Time
    confirmation: Literal["CONFIRM-FOLLOW-UP-BASELINE"]


class FollowUpOptionModel(FeedbackContractModel):
    option_id: Id
    label: NonEmptyString
    binding_kind: Literal["fact", "execution", "goal"]
    fact_key: Optional[NonEmptyString] = None
    fact_val: Optional[JsonValue] = None
    fact_status: Optional[Literal["observed", "denied", "unknown"]] = None
    execution_state: Optional[Literal["not_reported", "not_executed", "partially_executed",
                                     "executed", "changed", "unknown"]] = None
    goal: Optional[Literal["consolidate", "change", "new_issue", "other"]] = None
    allow_text: bool = False

    @model_validator(mode="before")
    @classmethod
    def normalize_unknown_value(cls, value):
        # unknown 表示“当前无法确认”，模型偶尔仍会填一个空串或占位词。
        # 该值不进入事实层，统一归一为空，避免一张工作面因措辞差异整张失败。
        if isinstance(value, dict) and value.get("fact_status") == "unknown":
            value = dict(value)
            value["fact_val"] = None
        # denied 表示明确否认，必须保留非空取值才能与「未采集」区分。
        # 模型常把「无 / 以上都没有」写成 null；这里归一为规范否定值「无」，
        # 不把否认降级为 unknown，也不凭空生成阳性事实。
        if (isinstance(value, dict) and value.get("fact_status") == "denied"
                and value.get("fact_val") is None):
            value = dict(value)
            value["fact_val"] = "无"
        return value

    @model_validator(mode="after")
    def validate_binding(self):
        if self.binding_kind == "fact":
            if (self.fact_key is None or self.fact_status is None
                    or self.execution_state is not None or self.goal is not None):
                raise ValueError("fact 选项必须且只能携带 fact_key/fact_status")
            if self.fact_status == "unknown" and self.fact_val is not None:
                raise ValueError("unknown 选项的事实值必须为空")
            if self.fact_status != "unknown" and self.fact_val is None:
                raise ValueError("非 unknown 选项的事实值不得为空")
        elif self.binding_kind == "execution":
            if (self.execution_state is None or self.fact_key is not None
                    or self.fact_val is not None or self.fact_status is not None or self.goal is not None):
                raise ValueError("execution 选项必须且只能携带 execution_state")
        elif self.binding_kind == "goal":
            if (self.goal is None or self.fact_key is not None or self.fact_val is not None
                    or self.fact_status is not None or self.execution_state is not None):
                raise ValueError("goal 选项必须且只能携带 goal")
        return self


class FollowUpQuestionModel(FeedbackContractModel):
    question_id: Id
    kind: Literal["single_choice"] = "single_choice"
    # ADR-SUP-2026-11-20 §1.1：问题级题型；旧问题缺省即按 single 兼容。
    question_type: Literal["single", "multi_select"] = "single"
    role: Literal["execution", "current_goal", "followup_outcome", "differentiation", "safety"]
    tier: Literal["FOLLOW_UP"] = "FOLLOW_UP"
    text: NonEmptyString
    reason: NonEmptyString
    weight: Literal[0] = 0
    route_effect: Literal["verify"] = "verify"
    evidence_ref: Optional[NonEmptyString] = None
    fact_key: Optional[NonEmptyString] = None
    options: List[FollowUpOptionModel]
    allow_unknown: bool = True
    allow_unobserved: bool = False
    required: Literal[False] = False
    visible_when: Optional[Dict[str, Any]] = None

    @model_validator(mode="after")
    def validate_question(self):
        if len(self.options) < 2:
            raise ValueError("每个问题至少需要两个选项")
        option_ids = [option.option_id for option in self.options]
        if len(option_ids) != len(set(option_ids)):
            raise ValueError("option_id 在问题内必须唯一")
        fact_options = [option for option in self.options
                        if option.binding_kind == "fact" and option.fact_key is not None]
        fact_keys = {option.fact_key for option in fact_options}
        if self.question_type == "multi_select":
            # 多选问题的每个具体选项各自承载一个事实（通常是同一主题的不同 aspect），
            # 因此要求逐选项显式声明 fact_key，且问题级 fact_key 不再代表单一事实。
            if self.fact_key is not None:
                raise ValueError("multi_select 问题不得携带问题级 fact_key，请给每个选项独立事实键")
            missing = [option.option_id for option in self.options
                       if option.binding_kind == "fact" and option.fact_key is None]
            if missing:
                raise ValueError(f"multi_select 的事实选项必须各自声明 fact_key：{', '.join(missing)}")
            # 否定选项在同一多选里只能有一个，语义固定为「以上都没有」；
            # 多个否定项会让「否定与阳性互斥」无法判定。
            denied = [option.option_id for option in self.options
                      if option.binding_kind == "fact" and option.fact_status == "denied"]
            if len(denied) > 1:
                raise ValueError(f"multi_select 只允许一个整体否定选项：{', '.join(denied)}")
        else:
            if len(fact_keys) > 1:
                raise ValueError("同一问题的事实选项必须绑定同一个 fact_key")
            if self.fact_key is None and len(fact_keys) == 1:
                # 首轮结构化采集允许模型只在选项上写事实键；问题级键由唯一事实键派生，
                # 避免把“问答绑定同一条事实”的机械冗余变成整张工作面失败。
                self.fact_key = next(iter(fact_keys))
                self.__pydantic_fields_set__.add("fact_key")
            if fact_keys and self.fact_key not in fact_keys:
                raise ValueError("问题 fact_key 与事实选项目标不一致")
        for option in fact_options:
            self._validate_fact_binding(option)
        if self.visible_when is not None:
            if set(self.visible_when) != {"question_id", "option_ids"}:
                raise ValueError("visible_when 只允许 question_id 与 option_ids")
        if self.required is not False:
            raise ValueError("required 固定 false")
        return self

    @staticmethod
    def _validate_fact_binding(option: FollowUpOptionModel) -> None:
        """四诊事实键必须是已登记键（含 aspect 细分），且取值与 aspect 一致。

        复诊自有事实键（`复诊.*` 等）不受此限：它们不属于四诊目标树，
        由复诊快照与账本按会话作用域承载。
        """
        from app.domain import fact_key_registry as registry

        key = (option.fact_key or "").strip()
        if not key.startswith("四诊."):
            return
        try:
            registry.validate_follow_up_binding(key, option.fact_val)
        except registry.FactKeyViolation as exc:
            raise ValueError(str(exc)) from exc


class FollowUpSurfaceModel(FeedbackContractModel):
    schema_version: Literal["follow_up_surface.v2"]
    generation_id: Id
    surface_mode: Literal["collecting", "final_review"]
    session_version: Version
    questions: List[FollowUpQuestionModel]
    time_proposals: List[TimeProposalModel]
    candidate_changes: List[CandidateModel]
    summary: Optional[SummaryModel] = None
    text: NonEmptyString

    @model_validator(mode="after")
    def validate_mode_and_ids(self):
        ids = [question.question_id for question in self.questions]
        if len(ids) != len(set(ids)):
            raise ValueError("question_id 必须唯一")
        proposal_ids = [proposal.proposal_id for proposal in self.time_proposals]
        if len(proposal_ids) != len(set(proposal_ids)):
            raise ValueError("proposal_id 必须唯一")
        candidate_ids = [candidate.candidate_id for candidate in self.candidate_changes]
        if len(candidate_ids) != len(set(candidate_ids)):
            raise ValueError("candidate_id 必须唯一")
        fact_keys = {question.fact_key for question in self.questions if question.fact_key}
        candidate_keys = {candidate.fact_key for candidate in self.candidate_changes}
        if fact_keys & candidate_keys:
            raise ValueError("候选事实键不得与问题事实键重复")
        if self.surface_mode == "final_review" and (
                self.questions or self.time_proposals or self.candidate_changes):
            raise ValueError("final_review surface 不得携带问题、时间提议或候选")
        return self


class FollowUpAnswerModel(FeedbackContractModel):
    answer_id: Id
    question_id: Id
    generation_id: Id
    binding_kind: Literal["fact", "execution", "goal", "unobserved", "text"]
    option_ids: List[Id] = []
    execution_state: Optional[Literal["not_reported", "not_executed", "partially_executed",
                                     "executed", "changed", "unknown"]] = None
    fact_key: Optional[NonEmptyString] = None
    fact_value: Optional[JsonValue] = None
    fact_status: Optional[Literal["observed", "denied", "unknown"]] = None
    goal: Optional[Literal["consolidate", "change", "new_issue", "other"]] = None
    text: Optional[NonEmptyString] = None
    answered_at: Time
    answered_by: Literal["operator"] = "operator"

    @model_validator(mode="after")
    def validate_answer(self):
        if self.binding_kind == "fact":
            if self.fact_key is None or self.fact_status is None:
                raise ValueError("fact 答案必须给 fact_key 与 fact_status")
            if self.fact_status == "unknown":
                if self.fact_value is not None:
                    raise ValueError("unknown 事实值必须为 null")
            elif self.fact_value is None:
                raise ValueError("非 unknown 事实值不得为空")
            if self.execution_state is not None or self.goal is not None:
                raise ValueError("fact 答案不得携带执行或目标绑定")
        elif self.binding_kind == "execution":
            if self.execution_state is None:
                raise ValueError("execution 答案必须给 execution_state")
        elif self.binding_kind == "goal":
            if self.goal is None:
                raise ValueError("goal 答案必须给 goal")
            if self.goal == "other" and not (self.text and self.text.strip()):
                raise ValueError("other 目标必须给文本")
        elif self.binding_kind == "unobserved":
            if self.fact_key is None:
                raise ValueError("unobserved 答案必须给 fact_key")
        elif not (self.text and self.text.strip()):
            raise ValueError("text 答案必须给非空文本")
        return self


class FollowUpFinalReviewModel(FeedbackContractModel):
    schema_version: Literal["follow_up_final_review.v1"]
    session_id: Id
    session_version: Version
    collection_version: Time
    final_review_version: Version
    baseline: Dict[str, Any]
    execution: Optional[Dict[str, Any]] = None
    time_events: List[OperatorTimeEventModel]
    answers: List[FollowUpAnswerModel]
    fact_changes: List[Dict[str, Any]]
    unknown_facts: List[Dict[str, Any]]
    unobserved_declarations: List[NonEmptyString]
    scope: Dict[str, Any]
    chief_complaint_binding: Dict[str, Any]
    blockers: List[Dict[str, Any]]
    warnings: List[Dict[str, Any]]
    ready_for_freeze: bool
