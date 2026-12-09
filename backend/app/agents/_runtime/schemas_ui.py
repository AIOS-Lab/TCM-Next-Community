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

class UIFollowUp(BaseModel):
    """接诊席结构化追问与事实归一化建议（绝不辨证 / 出方）。"""

    follow_up_questions: List[str] = Field(default_factory=list, description="追问问项")
    fact_normalization_suggestions: List[Dict[str, Any]] = Field(
        default_factory=list, description="事实归一化建议（含 fact_key 与建议取值）"
    )
    missing_required: List[str] = Field(default_factory=list, description="缺失必答项")


class FactCandidate(BaseModel):
    """交流中浮现、待操作者确认的候选四诊事实（2026-09-21 SPEC §6.3）。

    语义硬约束：候选事实**不是**已确认事实，一律以 `candidate` 状态承载，
    禁止进入推理事实信封、禁止写入账本；只有操作者确认后才转为
    observed / denied / unknown（由 fact_confirmation_service 落账）。
    """

    fact_key: str = Field(..., description="事实键，只能取已登记的四诊键白名单")
    fact_val: str = Field(..., description="事实取值，只能取该键的允许取值集合")
    basis: str = Field("", description="依据片段：患者或操作者原话，便于操作者核对")


# 剂型替代候选的证据状态（2026-10-23 SPEC §4.2）
DOSAGE_FORM_EVIDENCE_STATUSES = ("kb_verified", "formula_derived", "unverified")


class DosageFormOption(BaseModel):
    """剂型等效替代候选（2026-10-23 SPEC §4.2 / D-1）。

    语义硬约束：
    - 这是**同一治法**下的剂型实现，不是另立新方，不构成第二套辨证结论；
    - `usage_spec` 只能是说明书级规格（一次几支/几粒/毫升），**不得**出现饮片克重；
    - `evidence_status` 必须如实反映来源等级，无库内依据时填 unverified 并在正文说明。
    """

    product_name: str = Field(..., description="产品名或剂型名，如「川贝清肺糖浆」「中药配方颗粒」")
    form: str = Field(..., description="中成药 | 配方颗粒 | 代煎 | 丸散膏丹 | 自煎")
    efficacy_match: str = Field(..., description="与当前治法的对应关系，一句话说清契合点")
    priority: int = Field(1, description="排序，1 为首选；数值越小越优先")
    usage_spec: str = Field("", description="说明书级服用规格，如「一次 10~15 毫升，一日 3 次」；禁止饮片克重")
    overlap_with_current: List[str] = Field(
        default_factory=list,
        description="与当前待终审方重复的药味；非空时正文必须提示重复用药风险",
    )
    avoid_if: List[str] = Field(
        default_factory=list,
        description="避坑红线：出现哪些情况即不可用或须停用",
    )
    evidence_status: str = Field(
        "unverified", description="kb_verified | formula_derived | unverified"
    )


class ConsultReply(BaseModel):
    """研析对话回复（R3-5 §6.1 / 本工程SPEC §6.4；2026-10-23 扩剂型替代字段）。"""

    reply: str = Field(
        ...,
        description=(
            "研讨回复正文：必须首段给出结论性取向并承接操作者的现实约束；"
            "禁止新的汤剂方名与饮片克重煎服法，允许同治法剂型替代与说明书级规格"
        ),
    )
    condition_acknowledged: str = Field(
        "", description="一句话复述操作者提出的现实约束；未提出时留空"
    )
    dosage_form_options: List[DosageFormOption] = Field(
        default_factory=list,
        description="剂型等效替代候选，按 priority 升序；无可靠替代时留空并在正文说明原因",
    )
    references: List[str] = Field(default_factory=list, description="引用来源（仅限输入证据中的 ID/URI）")
    open_questions: List[str] = Field(default_factory=list, description="需操作者补充或核验的事项")
    caveats: List[str] = Field(default_factory=list, description="不确定性、争议与适用条件说明")
    fact_candidates: List[FactCandidate] = Field(
        default_factory=list,
        description="交流中浮现的新事实候选（待操作者确认；未确认不得进入推理信封）",
    )
    boundary_status: str = Field(
        default="discussion_only",
        description="discussion_only | rejected_executable_content",
    )

ConsultReplyV2 = ConsultReply


class CpmCompanionReply(BaseModel):
    """伴生中成药平替推演回复（schema_id: cpm_companion.v1）。"""

    condition_understood: str = Field(
        ...,
        description="对当前主方治法立意与急需中成药过渡场景的临床理解总结",
    )
    alternatives: List[DosageFormOption] = Field(
        default_factory=list,
        description="依据以法统方、君臣配伍推选出的 1~3 款国家标准中成药平替建议，按 priority 升序",
    )
    clinical_analysis: str = Field(
        "",
        description="整体临床配伍与轻重缓急辨析说明，提示主次矛盾与转归注意",
    )
    references: List[str] = Field(default_factory=list, description="引用来源证据 ID")


# ---------- UI Agent 联合装配 Schema（第二轮修复 SPEC §4.4） ----------

ANCHOR_RELATIONS = ("consistent", "supplementary", "stage_changed", "divergent", "insufficient")
CANDIDATE_CLASSES = ("present", "resolved", "unclear")
ASSEMBLY_TIERS = ("S_ARCHETYPE", "A_MAIN", "B_OBJECTIVE", "C_DETAIL")


class ClinicalContext(BaseModel):
    """当前工作语境：以**自述识别的现实病程**为准，不是菜单标签。"""

    stage_label: str = Field(..., description="当前病程阶段标签，如 病后余咳阶段")
    primary_focus: str = Field(..., description="当前主要聚焦症状")
    focus_dimensions: List[str] = Field(default_factory=list, description="本阶段需优先采集的维度")
    pruned_dimensions: List[str] = Field(default_factory=list, description="已过时、需剪枝的维度")
    clinical_direction_hint: str = Field(..., description="方向提示，必须携带待核验语义，不得给最终证型")


class AssemblyOption(BaseModel):
    option_id: str = Field(..., description="选项标识")
    label: str = Field(..., description="给操作者看的选项文案")
    fact_key: str = Field(..., description="目标树内已登记的事实键")
    fact_val: str = Field(..., description="该事实键取值集合内的合法取值")


class AssemblyArchetype(BaseModel):
    """分流型速决卡：一张卡必须能改变后续四诊采集方向，否则不构成有效速决卡。"""

    archetype_id: str = Field(..., description="速决卡标识")
    question: str = Field(..., description="高鉴别价值的分流问题")
    options: List[AssemblyOption] = Field(..., min_length=2, description="至少两个互斥选项")
    tier: str = Field(..., description="S_ARCHETYPE | A_MAIN | B_OBJECTIVE | C_DETAIL")
    weight: int = Field(..., ge=1, le=100, description="权重")
    evidence_ref: Optional[str] = Field(default=None, description="可选：经方或条文出处")


class VisibleWhen(BaseModel):
    """可见性谓词：只允许父问题已选任一指定选项。"""

    question_id: str = Field(..., description="父问题标识")
    option_ids: List[str] = Field(..., min_length=1, description="父问题已选的任一选项")


class AssemblyQuestion(BaseModel):
    """统一问题 Schema：静态与 JIT 共用的唯一问集条目。"""

    question_id: str = Field(..., description="问题唯一标识")
    kind: str = Field(..., description="single_choice | multi_choice | visual_choice | text")
    role: str = Field(..., description="fast_track | differentiation | four_diagnostic | safety | followup_outcome")
    tier: str = Field(default="A_MAIN", description="S_ARCHETYPE | A_MAIN | B_OBJECTIVE | C_DETAIL")
    text: str = Field(..., description="给操作者看的问题文案")
    reason: str = Field(default="", description="为什么问，不代表结论")
    weight: int = Field(default=50, description="采集完整度贡献，不是命中率或置信度")
    route_effect: str = Field(default="full", description="verify | verify_and_differentiate | full")
    evidence_ref: Optional[str] = Field(default=None, description="可选：经方或条文出处")
    options: List[AssemblyOption] = Field(default_factory=list, description="选择题选项；text 题可为空")
    allow_unknown: bool = Field(default=True, description="是否允许无法判断")
    allow_unobserved: bool = Field(default=True, description="是否允许未查/未采集")
    required: bool = Field(default=False, description="是否必答；医学问题禁止强制")
    visible_when: Optional[VisibleWhen] = Field(default=None, description="仅父问题选项满足时显示")


class CandidateFactOut(BaseModel):
    fact_key: str = Field(..., description="目标树内已登记的事实键")
    fact_val: str = Field(..., description="该事实键取值集合内的合法取值")
    candidate_class: str = Field(..., description="present | resolved | unclear")
    evidence_snippet: str = Field(default="", description="患者自述原文片段；resolved 类必须提供")


class UIAssemblyResult(BaseModel):
    """UI Agent 联合装配结果（一次调用，同一 generationId）。"""

    anchor_relation: str = Field(..., description="菜单意图与自述的关系判定")
    relation_note: str = Field(..., description="给操作者看的关系说明")
    current_clinical_context: ClinicalContext = Field(..., description="当前工作语境")
    archetypes: List[AssemblyArchetype] = Field(default_factory=list, description="兼容投影：仅 fast_track 速决卡")
    questions: List[AssemblyQuestion] = Field(default_factory=list, description="唯一完整问集；静态与 JIT 共用")
    candidate_facts: List[CandidateFactOut] = Field(default_factory=list, description="候选事实")
    rule_version: str = Field(..., description="规则/模式版本戳")
    model_ref: Dict[str, str] = Field(default_factory=dict, description="模型席位与模型名")

