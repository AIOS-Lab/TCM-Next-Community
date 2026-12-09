"""domain.state_machine

确定性状态机转移引擎（A0 归一版）：
- 严格落实《三Agent协同状态机与交接契约》第 2 节状态图与第 4 节转换规则。
- 严禁未经授权的跳步或状态跃迁。
- 状态冲突时抛出 StateTransitionError，带期望值与实际值。
"""

from typing import Dict, List, Optional, Set

from app.domain.enums import EncounterState


class StateTransitionError(Exception):
    """状态转移非法或冲突异常"""

    def __init__(
        self,
        expected_state: EncounterState,
        actual_state: EncounterState,
        message: str = "",
    ):
        self.expected_state = expected_state
        self.actual_state = actual_state
        msg = message or (
            f"状态冲突：期望处于 [{expected_state.value}]，但实际处于 [{actual_state.value}]"
        )
        super().__init__(msg)


# 严格白名单：当前状态 -> 允许流向的目标状态集合
ALLOWED_TRANSITIONS: Dict[EncounterState, Set[EncounterState]] = {
    EncounterState.DRAFT: {
        EncounterState.PREFLIGHT_CHECK,   # 提交主诉，并联进入前门守门
        EncounterState.CLOSED,            # 放弃本次会话
    },
    EncounterState.PREFLIGHT_CHECK: {
        EncounterState.INTAKE_ACTIVE,     # 前门通过
        EncounterState.EMERGENCY_STOP,    # 现实急症红旗命中
        EncounterState.CLOSED,            # 硬拦截后终结
    },
    EncounterState.EMERGENCY_STOP: {
        EncounterState.CLOSED,            # 急症路径终结，不进入个体化推理
    },
    EncounterState.INTAKE_ACTIVE: {
        EncounterState.FACT_CONFIRMATION,  # 必答项完成，提交事实确认
        EncounterState.DRAFT,              # 退回重新编辑
        EncounterState.EMERGENCY_STOP,     # 采集过程中新发现红旗
        EncounterState.CLOSED,
    },
    EncounterState.FACT_CONFIRMATION: {
        EncounterState.READY_FOR_REASONING,  # 操作者回显确认事实
        EncounterState.INTAKE_ACTIVE,        # 需继续补充采集
        EncounterState.CLOSED,
    },
    EncounterState.READY_FOR_REASONING: {
        EncounterState.REASONING_1,       # 下发首轮推演
        EncounterState.DRAFT,             # 异常退回
    },
    EncounterState.REASONING_1: {
        EncounterState.REVIEW_1,          # 首轮出方完成，提交质控
        EncounterState.DRAFT,             # 异常退回
        EncounterState.EMERGENCY_STOP,    # 配伍禁忌/急症硬拦截（亦受安全急停通道保护）
        EncounterState.CLOSED,            # 硬拦截后结案
    },
    EncounterState.REVIEW_1: {
        EncounterState.AWAITING_OPERATOR_CONFIRMATION,          # 审核 pass
        EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION,    # 首轮无法纠正的争议，必须知情确认
        EncounterState.REASONING_2,                              # 审核 retry，触发唯一一次第二轮
        EncounterState.EMERGENCY_STOP,                           # 审核 hard_stop
        EncounterState.CLOSED,                                   # hard_stop 终结
    },
    EncounterState.REASONING_2: {
        EncounterState.REVIEW_2,          # 重推完成，再次提交复核
        EncounterState.DRAFT,             # 异常退回
        EncounterState.EMERGENCY_STOP,     # 二轮配伍禁忌/急症硬拦截
        EncounterState.CLOSED,            # 硬拦截后结案
    },
    EncounterState.REVIEW_2: {
        EncounterState.AWAITING_OPERATOR_CONFIRMATION,          # 二轮 pass
        EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION,    # 二轮仍有争议，低置信待裁决
        EncounterState.EMERGENCY_STOP,                          # 二轮 hard_stop
        EncounterState.CLOSED,                                  # hard_stop 终结
    },
    EncounterState.AWAITING_OPERATOR_CONFIRMATION: {
        EncounterState.ARCHIVED,          # 操作者知情确认，归档
        EncounterState.REJECTED,          # 操作者明确否决
        EncounterState.DRAFT,             # 操作者选择修改四诊重算
    },
    EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION: {
        EncounterState.ARCHIVED_WITH_RISK,  # 低置信度知情确认归档，异议永久保留
        EncounterState.REJECTED,            # 操作者否决不归档
        EncounterState.DRAFT,               # 退回修改重来
    },
    EncounterState.ARCHIVED: {
        EncounterState.CLOSED,            # 归档后结案
    },
    EncounterState.ARCHIVED_WITH_RISK: {
        EncounterState.CLOSED,            # 带风险归档后结案
    },
    EncounterState.REJECTED: {
        EncounterState.CLOSED,            # 否决记录归档后结案
        EncounterState.DRAFT,             # 重回录入态
    },
    EncounterState.CLOSED: set(),         # 终态，无后续状态
}

# 归档类状态集合：只有操作者确认后才能进入
ARCHIVE_STATES: Set[EncounterState] = {
    EncounterState.ARCHIVED,
    EncounterState.ARCHIVED_WITH_RISK,
}

# 终态集合
TERMINAL_STATES: Set[EncounterState] = {EncounterState.CLOSED}

# 第二轮重推的硬上限
MAX_REASONING_ROUNDS = 2


class EncounterStateMachine:
    """接诊会话确定性状态机控制器"""

    def __init__(self, initial_state: EncounterState = EncounterState.DRAFT):
        self._current_state = initial_state
        self._version = 1
        self._retry_count = 0  # 追踪重推轮次，硬上限 1 轮（即最多 REASONING_2）

    @property
    def current_state(self) -> EncounterState:
        return self._current_state

    @property
    def version(self) -> int:
        return self._version

    @property
    def retry_count(self) -> int:
        return self._retry_count

    @property
    def is_terminal(self) -> bool:
        return self._current_state in TERMINAL_STATES

    def allowed_targets(self) -> List[EncounterState]:
        """返回当前状态允许流向的目标状态列表（供前端与测试机检）。"""
        return sorted(ALLOWED_TRANSITIONS.get(self._current_state, set()), key=lambda s: s.value)

    def validate_expected_state(
        self, expected_state: Optional[EncounterState], expected_version: Optional[int] = None
    ) -> None:
        """校验客户端下发的期望状态与版本，不符则抛出异常。"""
        if expected_state is not None and self._current_state != expected_state:
            raise StateTransitionError(
                expected_state=expected_state,
                actual_state=self._current_state,
                message=(
                    f"状态机冲突：命令期望状态 [{expected_state.value}] "
                    f"与实际状态 [{self._current_state.value}] 不一致"
                ),
            )
        if expected_version is not None and self._version != expected_version:
            raise StateTransitionError(
                expected_state=expected_state or self._current_state,
                actual_state=self._current_state,
                message=(
                    f"版本冲突：命令期望版本 [{expected_version}] "
                    f"与实际版本 [{self._version}] 不一致"
                ),
            )

    def can_transition_to(self, target_state: EncounterState) -> bool:
        """判断是否允许流转到目标状态。

        **安全急停通道（Safety Escape Hatch）**：任何非终态均可直达
        `EMERGENCY_STOP`（再经白名单结案 `CLOSED`）。该通道独立于正常流程白名单。
        理由：安全兜底不得因白名单缺边而失效——历史缺陷为 REASONING_1/REASONING_2
        触发硬拦截时抛 StateTransitionError，把安全急停降级成 409/500。
        此系对《三Agent协同状态机与交接契约》第 4 节的**有意补充**，须登记进
        当前阶段 SPEC 的 ADR 追踪矩阵；不得用正常流程边替代本通道。
        """
        if target_state is EncounterState.EMERGENCY_STOP:
            return (
                self._current_state not in TERMINAL_STATES
                and self._current_state is not EncounterState.EMERGENCY_STOP
            )
        if target_state not in ALLOWED_TRANSITIONS.get(self._current_state, set()):
            return False
        # 重推硬限制：REASONING_2 最多允许 1 轮
        if target_state is EncounterState.REASONING_2 and self._retry_count >= 1:
            return False
        # 归档类状态只能由两类待确认态进入（防跳步归档）
        if target_state in ARCHIVE_STATES:
            return self._current_state in {
                EncounterState.AWAITING_OPERATOR_CONFIRMATION,
                EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION,
            }
        return True

    def transition_to(self, target_state: EncounterState) -> EncounterState:
        """执行状态转移，非法则抛出 StateTransitionError。"""
        if not self.can_transition_to(target_state):
            raise StateTransitionError(
                expected_state=target_state,
                actual_state=self._current_state,
                message=(
                    f"非法状态转移：禁止从 [{self._current_state.value}] "
                    f"直接转移到 [{target_state.value}]"
                ),
            )

        if target_state is EncounterState.REASONING_2:
            self._retry_count += 1

        self._current_state = target_state
        self._version += 1
        return self._current_state

    def restart_failed_review(self) -> None:
        """调用方核验审核失败及原作用域后退回草稿，版本不回退。"""
        if self._current_state not in {EncounterState.REVIEW_1, EncounterState.REVIEW_2}:
            raise StateTransitionError(
                expected_state=EncounterState.REVIEW_1, actual_state=self._current_state,
                message="只能重新分析仍处审核态的失败接诊",
            )
        self._current_state = EncounterState.DRAFT
        self._version += 1
        self._retry_count = 0

    def restore_to(self, state: EncounterState, version: int) -> None:
        """由持久化待确认草稿直接恢复会话状态（2026-09-21 SPEC §4.5）。

        **只允许**被「待确认草稿恢复」路径调用：Sidecar 重启后会话为纯净
        DRAFT/v1，而草稿记录着重启前的待终审状态与版本；逐状态重放会伪造
        一段从未发生的流转历史，因此此处按草稿记载直接置位。版本取草稿的
        `state_version`，使保存 / 终审 / 弃用的 `expected_version` 校验跨重启
        保持一致。
        """
        if state not in {
            EncounterState.AWAITING_OPERATOR_CONFIRMATION,
            EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION,
        }:
            raise StateTransitionError(
                expected_state=state,
                actual_state=self._current_state,
                message=f"草稿恢复只允许恢复到待确认态，拒绝恢复到 [{state.value}]",
            )
        self._current_state = state
        self._version = max(1, int(version))

    def bump_version(self, version: int) -> None:
        """仅推进版本号，不改变当前状态（P3 草稿保存专用）。

        ``restore_to`` 出于安全只允许置位两个待确认态；但审核进行中
        （``REVIEW_1``/``REVIEW_2``）同样允许保存草稿，此时保存成功后只需把
        版本对齐到草稿的 ``state_version``，**不得**改变状态、更不得伪造审核流转。
        """
        self._version = max(1, int(version))

    def restore_closed(self, state: EncounterState, version: int) -> None:
        """结案恢复：直接置为终态，不做流转校验（P4 §4.2）。

        只允许 ``ARCHIVED`` / ``ARCHIVED_WITH_RISK`` / ``REJECTED`` / ``CLOSED``；
        其它目标态抛 ``StateTransitionError``。仅供确认阶段凭证的首次执行与续办调用：
        审核门已在首次执行时通过并留证于账本，此处是「按已发生的事实复位内存态」，
        不是一次新的流转，因此不重放历史、也不产生任何事件。

        幂等：同 ``state`` 且同 ``version`` 重复调用不改变任何字段。
        """
        allowed = {
            EncounterState.ARCHIVED,
            EncounterState.ARCHIVED_WITH_RISK,
            EncounterState.REJECTED,
            EncounterState.CLOSED,
        }
        if state not in allowed:
            raise StateTransitionError(
                expected_state=state,
                actual_state=self._current_state,
                message=f"结案恢复只允许置为终态，拒绝置为 [{state.value}]",
            )
        self._current_state = state
        self._version = max(1, int(version))
