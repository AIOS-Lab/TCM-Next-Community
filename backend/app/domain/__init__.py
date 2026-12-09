"""domain 模块公共导出

纯概念层：
- 导出核心枚举、事实模型、状态机控制器、命令契约、事件模型、上下文信封。
- 零外部系统依赖，纯 Pydantic 与 Python 标准库。
"""

from app.domain.enums import (
    EncounterState,
    Decision,
    ConfidenceDisplay,
    FactStatus,
    FactSource,
    EventType,
    CommandStatus,
    ChannelType,
    TriggerType,
    WriteOutcome,
)
from app.domain.facts import (
    FactItem,
    FactCollection,
)
from app.domain.state_machine import (
    EncounterStateMachine,
    StateTransitionError,
    ALLOWED_TRANSITIONS,
    ARCHIVE_STATES,
    TERMINAL_STATES,
    MAX_REASONING_ROUNDS,
)
from app.domain.command import (
    CommandRequest,
    CommandResponse,
    ConfirmRequest,
    StateConflictDetail,
)
from app.domain.events import (
    LedgerEvent,
    ConfigVersions,
    canonical_json,
    content_hash,
)
from app.domain.context_envelope import (
    ContextEnvelope,
)

__all__ = [
    "EncounterState",
    "Decision",
    "ConfidenceDisplay",
    "FactStatus",
    "FactSource",
    "EventType",
    "CommandStatus",
    "ChannelType",
    "TriggerType",
    "WriteOutcome",
    "FactItem",
    "FactCollection",
    "EncounterStateMachine",
    "StateTransitionError",
    "ALLOWED_TRANSITIONS",
    "ARCHIVE_STATES",
    "TERMINAL_STATES",
    "MAX_REASONING_ROUNDS",
    "CommandRequest",
    "CommandResponse",
    "ConfirmRequest",
    "StateConflictDetail",
    "LedgerEvent",
    "ConfigVersions",
    "canonical_json",
    "content_hash",
    "ContextEnvelope",
]
