"""domain.enums

领域核心枚举定义：
- 状态枚举以《三Agent协同状态机与交接契约》第 2 节与 API 契约为唯一真源（A0 工作包归一）。
- 严格落实 ADR-004、ADR-005、ADR-006 与 Phase A/A.1 SPEC 契约。
- 零 emoji，强类型约束。
"""

from enum import Enum


class EncounterState(str, Enum):
    """接诊会话状态机生命周期枚举（A0 归一后的唯一真源）

    取值严格对齐机制基线文档《三Agent协同状态机与交接契约》第 2 节：
    DRAFT → PREFLIGHT_CHECK → EMERGENCY_STOP | INTAKE_ACTIVE → FACT_CONFIRMATION
    → READY_FOR_REASONING → REASONING_1 → REVIEW_1
    → AWAITING_OPERATOR_CONFIRMATION | REASONING_2 → REVIEW_2
    → AWAITING_OPERATOR_CONFIRMATION | LOW_CONFIDENCE_AWAITING_CONFIRMATION
    → ARCHIVED | ARCHIVED_WITH_RISK | REJECTED → CLOSED

    说明：机制基线显式列出 ARCHIVED_WITH_RISK（低置信度知情归档），
    故普通知情确认归档对称地取 ARCHIVED；不保留中间态 CONFIRMED，
    操作者确认后直接进入归档态，避免出现无对应业务含义的过渡状态。
    """

    DRAFT = "DRAFT"                                              # 初始草稿，四诊采集未就绪
    PREFLIGHT_CHECK = "PREFLIGHT_CHECK"                          # 前门并联守门中（急症/配伍反畏）
    EMERGENCY_STOP = "EMERGENCY_STOP"                            # 现实急症红旗命中，终止个体化方药分析
    INTAKE_ACTIVE = "INTAKE_ACTIVE"                              # 四诊采集进行中（预置问项 + 动态追问）
    FACT_CONFIRMATION = "FACT_CONFIRMATION"                      # 事实归一结果待操作者回显确认
    READY_FOR_REASONING = "READY_FOR_REASONING"                  # 必答项完成、事实已确认，可下发推演
    REASONING_1 = "REASONING_1"                                   # 推理辨证席第一轮推演
    REVIEW_1 = "REVIEW_1"                                         # 审核质控席第一轮反向证伪
    REASONING_2 = "REASONING_2"                                   # 审核提出异议后的第二轮修正推演（限一次）
    REVIEW_2 = "REVIEW_2"                                         # 审核质控席第二轮复核
    AWAITING_OPERATOR_CONFIRMATION = "AWAITING_OPERATOR_CONFIRMATION"      # 待操作者知情终审
    LOW_CONFIDENCE_AWAITING_CONFIRMATION = "LOW_CONFIDENCE_AWAITING_CONFIRMATION"  # 二轮仍未达标，低置信待裁决
    ARCHIVED = "ARCHIVED"                                        # 操作者确认后归档至不可变事实账本
    ARCHIVED_WITH_RISK = "ARCHIVED_WITH_RISK"                    # 低置信度知情确认归档，永久保留异议与未解矛盾
    REJECTED = "REJECTED"                                        # 操作者明确否决
    CLOSED = "CLOSED"                                            # 会话结案关闭（终态）


class Decision(str, Enum):
    """审核质控席判定四态枚举 (ADR-004 / 状态机第 3.3 节)"""
    PASS = "pass"                        # 审核通过，病机无矛盾，无禁忌
    RETRY = "retry"                      # 存在病机疑问，退回推理席进行第 2 轮修正推演 (限 1 轮)
    LOW_CONFIDENCE = "low_confidence"    # 2 轮重推后仍存争议，不阻断出方，标记低置信待操作者裁决
    HARD_STOP = "hard_stop"              # 触发绝对禁忌或危急重症红线，强制硬拦截不出方


class ConfidenceDisplay(str, Enum):
    """置信度离散档位呈现 (严禁伪精确百分比)"""
    PASS = "通过"
    CONTROVERSIAL = "存在争议"
    LOW_CONFIDENCE = "低置信度待裁决"
    HARD_STOP = "硬拦截"


class FactStatus(str, Enum):
    """客观事实状态 (硬约束：绝不可将 unknown/unobserved 默认为 denied)

    2026-09-20 契约扩展（依《API契约与数据Schema规范》§4.3 与
    《2026-09-20-工作台UI与动态四诊交互SPEC》§8.1）：

    - 原 `unknown` 一词兼表「未采集」与「无法判断」两种语义，导致留空与
      明确宣告无法区分，下游易把留空读作正常（假阴性）。本次拆分：
      * `unobserved` = 尚未采集（从未问及 / 未点选 / 默默留空）
      * `unknown`    = 操作者已看过但明确无法判断（语义收窄）
    - 新增 `candidate` = Agent 生成、待操作者确认；禁止进入事实信封与账本。

    硬约束（cutover 守卫）：
    - 新采集默认状态为 `unobserved`，不再是 `unknown`；
    - `candidate` 不得序列化进事实信封；
    - `unobserved` 若需下传必须以显式元事实形式下传，不得省略字段或填空值。
    """
    OBSERVED = "observed"        # 阳性观察/已确认存在
    DENIED = "denied"            # 明确否定/确认无此症状
    UNKNOWN = "unknown"          # 已看过但操作者明确无法判断（语义已收窄）
    UNOBSERVED = "unobserved"    # 尚未采集（从未问及/未点选）
    CANDIDATE = "candidate"      # Agent 生成，待操作者确认（禁止入信封/账本）
    CONFLICTED = "conflicted"    # 两条已确认事实互斥点亮

    @classmethod
    def envelope_admitted(cls) -> frozenset:
        """可进入事实信封的状态集合"""
        return frozenset({cls.OBSERVED, cls.DENIED, cls.UNKNOWN})

    @classmethod
    def ledger_admitted(cls) -> frozenset:
        """可作为事实写入不可变账本的状态集合

        说明：`unobserved` 仅允许作为「已声明未采集」的元事实留痕，
        用于杜绝留空被读作正常；`candidate` 一律禁止。
        """
        return frozenset({cls.OBSERVED, cls.DENIED, cls.UNKNOWN, cls.UNOBSERVED})


class FactSource(str, Enum):
    """事实来源标注 (ADR-005 第 4 节 / API 契约 2.4)"""
    OPERATOR_STATED = "operator_stated"      # 操作者原话或直接选择
    OPERATOR_CONFIRMED = "operator_confirmed"  # Agent 归一后经操作者回显确认
    DIALOGUE_ONLY = "dialogue_only"          # 自由对话通道，仅依据对话陈述
    LEDGER = "ledger"                        # 已绑定档案，依据不可变事实账本
    AGENT_INFERRED = "agent_inferred"        # Agent 推断（不得自动升格为权威事实）


class EventType(str, Enum):
    """不可变事实账本事件类型枚举 (ADR-005 / SPEC 6.1 / 2026-09-23 三色与反问 SPEC 6.3)"""
    FACT_ASSERTED = "FACT_ASSERTED"                      # 事实断言写入（四诊采集）
    PREFLIGHT_RESULT_LOGGED = "PREFLIGHT_RESULT_LOGGED"  # 前门安全规则检查结果记录
    INFERENCE_COMPLETED = "INFERENCE_COMPLETED"          # 推理辨证出方完成（含 Reflexion 历史）
    REVIEW_VERDICT_LOGGED = "REVIEW_VERDICT_LOGGED"      # 审核质控决定记录（含异议、未解矛盾、三色意见）
    REVIEW_CHALLENGE_REQUESTED = "REVIEW_CHALLENGE_REQUESTED"  # 红标反问发起记录
    REVIEW_CHALLENGE_REPLIED = "REVIEW_CHALLENGE_REPLIED"      # 红标反问答复记录
    OPERATOR_CONFIRMED = "OPERATOR_CONFIRMED"            # 操作者知情终审确认
    OPERATOR_REJECTED = "OPERATOR_REJECTED"              # 操作者明确拒绝/退回
    CASE_CLOSED = "CASE_CLOSED"                          # 病程归档结案


class CommandStatus(str, Enum):
    """确定性编排器命令执行返回码 (SPEC 5.1 / API 契约 1.2)

    注：`model_failed` 为 Phase B 新增（SPEC 差异门禁已登记），
    用于区分「模型席位故障」与「持久化故障」——两者责任方与重试策略不同，
    不得混用同一状态码。
    """

    ACCEPTED = "accepted"                      # 命令已接受并推进状态机
    IDEMPOTENT_REPLAY = "idempotent_replay"    # 相同 command_id 幂等重放
    STATE_CONFLICT = "state_conflict"          # expected_state 与系统当前实际状态不符
    COMMAND_CONFLICT = "command_conflict"      # 同 command_id 但请求载荷不同（P4 阶段凭证）
    REJECTED = "rejected"                      # 确定性拒绝：非冲突非故障，请求体本身不合法（v2 契约校验失败统一 422）
    VALIDATION_FAILED = "validation_failed"    # 请求体格式或必需字段校验失败
    PERSISTENCE_FAILED = "persistence_failed"  # 持久化或待重放队列写入失败
    MODEL_FAILED = "model_failed"              # 模型席位调用失败（连接/超时/认证/限流/格式非法）


class ChannelType(str, Enum):
    """业务通信通道枚举"""
    WORKBENCH = "workbench"  # 核心工作台端点（绑定档案与病程）
    CHAT = "chat"            # 自由对话端点（默认不读写档案，涉方药必审核，允许出方）


class TriggerType(str, Enum):
    """触发类型"""
    OPERATOR_COMMAND = "operator_command"  # 操作者显式下发
    SYSTEM_INTERNAL = "system_internal"    # 系统内部状态流转
    RETRY_TRIGGER = "retry_trigger"        # 重试触发


class WriteOutcome(str, Enum):
    """OpenViking create-only 写入结果（A0/A2 幂等语义）"""
    CREATED = "created"                  # 首次创建成功
    IDEMPOTENT_REPLAY = "idempotent_replay"  # 同 event_id 且内容 hash 一致
    EVENT_CONFLICT = "event_conflict"    # 同 event_id 但内容 hash 不一致，拒绝覆盖
