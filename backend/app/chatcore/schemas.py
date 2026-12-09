"""app.chatcore.schemas

自由对话核心契约模型（依据 2026-09-25 自由对话重构行动计划与施工规范）：
- 证据 Bundle 契约 (FreeDialogueEvidenceBundleV1)
- 推理回复契约 (FreeDialogueReplyV1)
- 会话实体、消息实体与命令日志实体
- 零旧链反向依赖，严格执行 Pydantic 校验
"""

from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, Field


# ---------------- 证据契约（大纲 §8.2） ----------------

RetrievalStatusType = Literal[
    "not_requested",
    "ok",
    "no_match",
    "unavailable",
    "verification_failed",
]

VerificationStatusType = Literal[
    "verified",
    "not_found",
    "unavailable",
    "mismatch",
]


class EvidenceItemV1(BaseModel):
    """单项客观证据条目（古籍原文片段或标准处方条目）。"""

    evidence_id: str = Field(..., description="本轮唯一证据标识，如 ev-0001")
    kind: Literal["classic", "formula"] = Field(..., description="证据类型：classic 古籍 | formula 处方")
    title: str = Field(..., description="古籍书名或方剂名")
    locator: str = Field(..., description="片段定位符，如 457-伤寒论.txt#offset=1200:1256 或 stable_id=...")
    source_ref: str = Field(..., description="逻辑来源引用，如 catalog://classic/... 或 catalog://formula/...")
    content: str = Field(..., description="与检索命中匹配并经服务端回读核验的正文片段")
    content_hash: str = Field(..., description="完整 64 位十六进制 SHA-256 哈希")
    provenance: Literal["local_fts5", "formula_catalog"] = Field(..., description="真实来源适配器标识")
    verification: VerificationStatusType = Field(default="verified", description="服务端回读核验状态")
    score: Optional[float] = Field(default=None, description="检索相关度得分")
    section: Optional[str] = Field(default=None, description="章节/篇名")


class FreeDialogueEvidenceBundleV1(BaseModel):
    """自由对话检索证据包（由应用层装配并输入推理席）。"""

    schema_version: Literal["free_dialogue_evidence.v1"] = "free_dialogue_evidence.v1"
    query: str = Field(..., description="检索问题")
    retrieval_status: RetrievalStatusType = Field(default="ok", description="整体检索状态")
    sources: List[EvidenceItemV1] = Field(default_factory=list, description="本轮已核验证据集合")
    excluded: List[Dict[str, Any]] = Field(default_factory=list, description="被排除或未核验的条目")
    failure_reason: Optional[str] = Field(default=None, description="检索不可用或失败的具体原因")


# ---------------- 推理输出契约（大纲 §8.4 / §9.2） ----------------

class FormulaMention(BaseModel):
    """答复中提及的方剂。"""

    name: str = Field(..., description="方剂名称")
    evidence_ref: Optional[str] = Field(default=None, description="关联的本轮证据标识")
    display_mode: Literal["discussion_reference", "candidate_for_review"] = Field(
        default="discussion_reference",
        description="讨论参考或待审候选",
    )


class FreeDialogueReplyV1(BaseModel):
    """自由对话推理席输出契约（大纲 §8.4）。"""

    schema_version: Literal["free_dialogue_reply.v1"] = "free_dialogue_reply.v1"
    answer: str = Field(..., description="面向操作者的自然语言答复")
    evidence_refs: List[str] = Field(default_factory=list, description="引用的本轮证据 ID 列表")
    reasoning_path: Literal["cited", "modified", "inferred"] = Field(
        default="inferred",
        description="cited (有据) | modified (化裁) | inferred (推断)",
    )
    formula_mentions: List[FormulaMention] = Field(default_factory=list, description="讨论中涉及的方剂")
    uncertainties: List[str] = Field(default_factory=list, description="认识限度或未知条件")
    caveats: List[str] = Field(default_factory=list, description="注意事项与免责说明")
    emergency_action: Literal["none", "refuse_realtime_emergency"] = Field(
        default="none",
        description="none 正常 | refuse_realtime_emergency 现实突发危重拒聊",
    )
    candidate_requires_review: bool = Field(default=False, description="是否包含需经 Review Agent 审验的具体方药")


# ---------------- 话题、会话与持久化契约（大纲 §8.5） ----------------

MentionKindType = Literal["session", "classic", "formula", "symptom", "draft"]


class ChatMentionRef(BaseModel):
    kind: MentionKindType
    target_id: str = Field(..., min_length=1, max_length=128)
    label: str = Field(..., min_length=1, max_length=80)
    subtitle: str = Field(default="", max_length=120)


class ChatCoreTopic(BaseModel):
    """自由对话手动话题容器（兼容现有 chat-spaces/space.json）。"""

    schema_version: str = "free_chat_topic.v1"
    topic_id: str
    title: str = "新话题"
    description: str = ""
    title_source: Literal["manual"] = "manual"
    status: Literal["active"] = "active"
    created_at: int
    updated_at: int
    revision: int = 1
    session_count: Optional[int] = None


class ChatCoreSession(BaseModel):
    """会话实体。"""

    schema_version: Literal["free_chat_session.v1"] = "free_chat_session.v1"
    session_id: str
    topic_id: Optional[str] = None
    title: str = Field(default="新对话", min_length=1, max_length=80)
    title_source: Literal["default", "auto", "manual"] = "default"
    status: Literal["active", "archived", "deleted"] = "active"
    created_at: int
    updated_at: int
    revision: int = 1
    message_count: int = 0
    turn_count: int = 0
    first_message_excerpt: str = ""
    last_focus_summary: str = ""


class ChatCoreMessage(BaseModel):
    """消息实体（create-only）。"""

    schema_version: Literal["free_chat_message.v1"] = "free_chat_message.v1"
    message_id: str
    session_id: str
    command_id: Optional[str] = None
    role: Literal["operator", "assistant", "system"]
    content: str
    sequence_no: int
    evidence_refs: List[str] = Field(default_factory=list)
    prompt_manifest_ref: Optional[str] = None
    created_at: int


class ChatCoreCommand(BaseModel):
    """命令日志实体（必须持久化，保证跨重启幂等与防重）。"""

    schema_version: Literal["free_chat_command.v1"] = "free_chat_command.v1"
    command_id: str
    request_hash: str
    session_id: str
    operator_message_id: Optional[str] = None
    assistant_message_id: Optional[str] = None
    invocation_id: Optional[str] = None
    status: Literal["accepted", "processing", "completed", "failed"] = "accepted"
    error_code: Optional[str] = None
    created_at: int
    updated_at: int


# ---------------- 右栏生成物卡片契约（大纲 §10.2 / §10.3） ----------------

class ClassicReferenceArtifactV1(BaseModel):
    """典籍原文卡契约（大纲 §10.2）。"""

    artifact_type: Literal["classic_reference"] = "classic_reference"
    artifact_id: str
    evidence_ref: str
    title: str
    locator: Dict[str, Any]
    source_ref: str
    content: str
    content_hash: str
    verification: VerificationStatusType = "verified"
    display: Literal["collapsed", "expanded"] = "collapsed"


class FormulaReferenceArtifactV1(BaseModel):
    """标准方剂资料参考卡契约（大纲 §10.3）。"""

    artifact_type: Literal["formula_reference"] = "formula_reference"
    artifact_id: str
    evidence_ref: str
    formula_name: str
    source_name: str
    composition_text: str
    indication_text: str = ""
    contraindication_text: str = ""
    preparation_text: str = ""
    source_dose_text: str = ""
    dose_verification_status: Literal["verified", "unverified"] = "unverified"
    dose_unit: Optional[str] = None
    dose_conversion_version: Optional[str] = None
    content_hash: str
    verification: VerificationStatusType = "verified"
    advisory: bool = True
    l3_write: bool = False


class PrescriptionCandidateArtifactV1(BaseModel):
    """含常规配伍警示与 Review Agent 审验结果的候选方药辨析卡。"""

    artifact_type: Literal["prescription_candidate"] = "prescription_candidate"
    artifact_id: str
    candidate: Dict[str, Any]
    evidence_refs: List[str] = Field(default_factory=list)
    deterministic_checks: Dict[str, List[Any]] = Field(
        default_factory=lambda: {
            "eighteen_incompatibilities": [],
            "nineteen_mutual_antagonisms": [],
        }
    )
    review: Dict[str, Any]
    review_id: Optional[str] = None
    display_status: Literal["reviewed", "with_warning", "blocked"] = "reviewed"
    advisory: bool = True
    l3_write: bool = False

