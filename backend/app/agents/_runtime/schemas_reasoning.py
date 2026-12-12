import json
import time
import uuid
from typing import Any, Dict, List, Literal, Optional, Type

from pydantic import BaseModel, Field, model_validator, field_validator

from app.agents.llm_client import ILLMClient
from app.agents.provider_adapter import ProviderAdapter
from app.core.context_assembler import context_assembler
from app.core.workbench_observability import record_call
from app.domain.enums import ConfidenceDisplay, Decision

# ---------- 结构化输出 Schema（严格校验，契约硬边界） ----------

class IntakeSupplementQuestion(BaseModel):
    model_config = {"extra": "forbid"}
    target_key: str
    topic: str = Field(min_length=2, max_length=20)
    depends_on_keys: List[str]
    question: str = Field(min_length=1, max_length=200)
    answer_mode: Literal["choice", "text"]
    choices: List[str] = Field(max_length=5)


class IntakeSupplementOutput(BaseModel):
    model_config = {"extra": "forbid"}
    questions: List[IntakeSupplementQuestion] = Field(max_length=5)


class DoseOriginal(BaseModel):
    raw_quantity_text: Optional[str] = None
    value: Optional[float] = Field(default=None, gt=0, allow_inf_nan=False)
    unit: Optional[str] = None


class HerbConversion(BaseModel):
    status: Literal["native_gram", "converted", "preserved_raw", "legacy_unknown"]
    basis: Optional[str] = None
    rule_version: Optional[str] = None
    source: Optional[str] = None


class HerbItem(BaseModel):
    """单味药及其剂量。"""

    name: str = Field(..., min_length=1, description="中药名称")
    processing: Optional[str] = Field(default=None, description="新生成候选逐味必填非空炮制规格（生用/炙/炒/煅等），区分生甘草与炙甘草；仅历史读取允许缺省")
    dose_gram: Optional[float] = Field(default=None, gt=0, allow_inf_nan=False)
    dose_original: DoseOriginal = Field(default_factory=DoseOriginal)
    conversion: HerbConversion = Field(default_factory=lambda: HerbConversion(status="legacy_unknown"))
    role: Optional[str] = None
    decoction_method: Optional[str] = None

    @field_validator("name", "processing")
    @classmethod
    def nonblank(cls, value):
        if value is not None and not value.strip():
            raise ValueError("药味名称和炮制规格不得为空白")
        return value

    @model_validator(mode="before")
    @classmethod
    def project_legacy(cls, value):
        if isinstance(value, dict) and "dose_original" not in value:
            value = dict(value)
            value["dose_original"] = {"raw_quantity_text": value.pop("dose_han", None), "value": None, "unit": None}
        return value


class GeneratedHerbItem(HerbItem):
    """Strict generation schema; historical HerbItem remains compatible."""

    processing: str = Field(default="生用", description="显式强化炮制规格：生/炙/炒/煅等")

    @model_validator(mode="before")
    @classmethod
    def default_processing(cls, value):
        if isinstance(value, dict) and not str(value.get("processing") or "").strip():
            value = {**value, "processing": "生用"}
        return value


class Derivation(BaseModel):
    """推导路径与证据说明（本工程SPEC §7.2）。"""

    path: Literal["cited", "modified", "inferred"] = Field(
        default="inferred",
        description="cited (有据) | modified (化裁) | inferred (理论推断)",
    )
    basis_refs: List[str] = Field(default_factory=list, description="支持该项声称的经典条文或证据标识")
    base_formula: Optional[str] = Field(default=None, description="化裁所依据的基础方剂名称（化裁路径需提供）")
    change_summary: List[str] = Field(default_factory=list, description="相对基础方的药味加减与剂量变化摘要")
    rationale: str = Field(default="基于已提供事实和中医理论自适应辨证拟方", description="简明作用说明")


class _ReasoningCandidateBase(BaseModel):
    """推理辨证席结构化候选结论（v2 标准结构，SPEC §7.2）。"""

    reasoning_summary: str = Field(..., description="辨证摘要")
    syndrome: str = Field(..., description="证型名称")
    pathogenesis: str = Field(..., description="病机")
    treatment_principle: str = Field(..., description="治法")
    prescription_name: str = Field(..., description="候选方名")
    herbs: List[HerbItem] = Field(default_factory=list, description="药味及克重")
    suggested_doses: int = Field(default=0, ge=0, description="建议剂数（模型自适应推导，不得套固定区间）")
    dose_rationale: str = Field(default_factory=str, description="剂数推导依据 rationale")
    decoction_instructions: str = Field(default_factory=str, description="完整煎服法：浸泡时长、具体加水量(ml)、火候与煎煮时长、煎取水量(ml)、每日分服次数与温服/饭前饭后时机、与单味decoction_method一致的特殊煎法顺序、服后调护与停服指征")
    supporting_facts: List[str] = Field(default_factory=list, description="支持事实")
    unknowns: List[str] = Field(default_factory=list, description="未知项")
    knowledge_refs: List[str] = Field(default_factory=list, description="知识引用")
    derivation: Derivation = Field(
        default_factory=lambda: Derivation(path="inferred", rationale="基于已提供事实自适应推导"),
        description="三路径推导依据与来源",
    )
    key_differentials: List[str] = Field(default_factory=list, description="关键鉴别要点")
    limits: List[str] = Field(default_factory=list, description="认识限度与不确定性")
    correction_summary: List[Dict[str, Any]] = Field(
        default_factory=list,
        description="针对审验 issue 的纠错说明：[{issue_id, action, explanation}]",
    )

class ReasoningCandidate(_ReasoningCandidateBase):
    follow_up_branch: Optional[str] = None
    branch_rationale: Optional[str] = None


ReasoningCandidateV2 = ReasoningCandidate


class InitialReasoningCandidate(_ReasoningCandidateBase):
    herbs: List[GeneratedHerbItem] = Field(default_factory=list)
    model_config = {"extra": "forbid"}

    differentiation_narrative: str = Field(..., min_length=1, description="完整的自然语言辨证论述")

    @model_validator(mode="after")
    def require_narrative(self):
        if not self.differentiation_narrative.strip():
            raise ValueError("缺少完整辨证论述")
        return self


class FollowUpReasoningCandidate(InitialReasoningCandidate):
    herbs: List[GeneratedHerbItem]
    suggested_doses: Optional[int] = Field(..., ge=1)
    follow_up_branch: Literal["maintain", "adjust", "change", "restart"]
    branch_rationale: str = Field(..., min_length=1)
    plan_action: Literal["new_or_adjusted", "maintain_or_no_new"]

    @model_validator(mode="after")
    def require_consistent_plan(self):
        if not self.branch_rationale.strip():
            raise ValueError("缺少复诊分支理由")
        if self.plan_action == "new_or_adjusted":
            if not self.herbs or self.suggested_doses is None:
                raise ValueError("拟新方或调方需要药味和正剂数")
        elif self.herbs or self.suggested_doses is not None:
            raise ValueError("守方或暂不拟新方不得填药味和剂数")
        return self


class ReviewIssue(BaseModel):
    """具体明显问题定位与依据（本工程SPEC §8.1）。"""

    id: str = Field(..., description="本次唯一问题标识")
    issue_id: Optional[str] = Field(default=None, description="稳定问题标识（兼容 id）")
    kind: Literal[
        "fact_conflict", "internal_conflict", "dose_unit",
        "compatibility", "toxicity", "citation", "missing_condition"
    ] = Field(..., description="问题类型")
    severity: Literal["warning", "correction", "hard"] = Field(..., description="严重级别")
    target: str = Field(..., description="JSON Pointer 定位，如 /herbs/0/dose_gram")
    basis_refs: List[str] = Field(default_factory=list, description="输入事实/证据/规则标识")
    description: str = Field(..., description="具体错误及关联说明")
    correction_request: Optional[str] = Field(default=None, description="需要修正什么，不给替代处方")
    candidate_disposition: Literal["accept", "retry", "hard_stop"] = Field(default="accept", description="候选处置")


class UncheckedItem(BaseModel):
    """未核验维度及原因（本工程SPEC §8.1）。"""

    dimension: str = Field(..., description="未能核验的维度")
    reason: str = Field(..., description="未能核验的原因")


class ChallengeReply(BaseModel):
    """红标反问的推理席答复。只允许立场与收窄说明，不允许完整替代方。

    `fact_refs` 与 `evidence_refs` 是服务端判断「解释是否成立」的必要输入：
    答复只能作为待核验解释，引用不存在的事实或依据即判为无效，不得仅凭有答复即视为成立。
    """

    stance: Literal["maintain", "narrow", "unable"] = Field(..., description="维持 | 收窄 | 无法维持")
    rationale: str = Field(..., min_length=1, max_length=500, description="简明理由，不含思维链")
    proposed_changes: List[str] = Field(
        default_factory=list,
        description="只描述收窄或需补证；完整药味/剂量/可执行替代方由服务端判为无效答复",
    )
    fact_refs: List[str] = Field(
        default_factory=list,
        description="答复所依据的已确认患者事实键；引用不存在的事实判为无效答复",
    )
    evidence_refs: List[str] = Field(
        default_factory=list,
        description="答复所依据的方源或知识证据标识；引用不可核验依据判为无效答复",
    )


class ReviewVerdict(BaseModel):
    """审验席结构化裁决（兼容 v1 历史与 v2 规范，SPEC §8.1）。

    三色字段为增量：模型输出可缺省，由 normalize_review_verdict 填权威值。
    长度与「黄红必须两层非空」在归一器校验，不在本模型强制，以免旧载荷无法反序列化。
    """

    decision: Decision = Field(..., description="pass | retry | low_confidence | hard_stop")
    issues: List[ReviewIssue] = Field(default_factory=list, description="发现的具体可定位问题")
    unchecked: List[UncheckedItem] = Field(default_factory=list, description="未能检查的维度及原因")
    objections: List[str] = Field(default_factory=list, description="结构化异议清单（兼容投影）")
    unresolved_conflicts: List[str] = Field(default_factory=list, description="未解矛盾（兼容投影）")
    confidence_display: ConfidenceDisplay = Field(
        default=ConfidenceDisplay.PASS, description="离散置信度档位（兼容投影）"
    )
    band: Optional[Literal["green", "amber", "red"]] = Field(
        default=None, description="模型候选标头；服务端可覆盖"
    )
    opinion: str = Field(default="", description="面向操作者的方剂意见；归一后 1..400")
    classical_note: str = Field(default="", description="经方层；黄/红必须非空")
    modern_note: str = Field(default="", description="现代层；黄/红必须非空")
    challenge: Optional[str] = Field(default=None, description="仅红标；绿黄由服务端丢弃")
    review_version: int = Field(default=1, ge=1, description="当前审核版本")
    challenge_status: Literal["not_applicable", "pending", "replied", "unavailable"] = Field(
        default="not_applicable"
    )
    challenge_reply: Optional[ChallengeReply] = Field(default=None)
    review_action: Literal["none", "challenge", "retry", "hard_stop"] = Field(default="none")
    challenge_result: Literal[
        "not_applicable", "supported", "insufficient", "invalid", "unavailable"
    ] = Field(
        default="not_applicable",
        description="反问结果；未反问一律 not_applicable，禁止把「没反问」写成「反问失败」",
    )

    @model_validator(mode="after")
    def project_legacy_and_display(self) -> "ReviewVerdict":
        """若模型仅输出 v2 核心字段，服务端自动投影兼容字段，避免模型填写矛盾文案。"""
        if self.issues and not self.objections:
            self.objections = [
                f"[{i.kind}] {i.description}" for i in self.issues if i.severity in ("correction", "hard")
            ]
        if self.issues and not self.unresolved_conflicts:
            self.unresolved_conflicts = [
                f"[{i.kind}] {i.description}" for i in self.issues if i.severity == "warning"
            ]
        # 置信度映射
        if self.decision in (Decision.RETRY, Decision.LOW_CONFIDENCE):
            self.confidence_display = ConfidenceDisplay.CONTROVERSIAL
        elif self.decision is Decision.HARD_STOP:
            self.confidence_display = ConfidenceDisplay.HARD_STOP
        elif self.decision is Decision.PASS:
            self.confidence_display = (
                ConfidenceDisplay.CONTROVERSIAL if self.unresolved_conflicts else ConfidenceDisplay.PASS
            )
        return self

ReviewVerdictV2 = ReviewVerdict

