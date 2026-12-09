"""domain.command

编排器运行契约请求与响应模型：
- 严格锁定 SPEC 5.1 与《API契约与数据Schema规范》1.2 / 2.3。
- 所有推进命令必须携带 command_id、workflow_id、expected_state 等。
- 响应字段使用契约定义的 `result`（A.1 纠偏：不再使用 `status`）。
"""

import time
from typing import Any, Dict, Optional

from pydantic import BaseModel, Field

from app.domain.enums import (
    ChannelType,
    CommandStatus,
    EncounterState,
    TriggerType,
)


class CommandRequest(BaseModel):
    """编排器命令统一请求载体 (SPEC 5.1 必带字段)"""

    command_id: str = Field(..., description="客户端生成的幂等唯一命令ID")
    workflow_id: str = Field(..., description="业务工作流追踪ID")
    profile_id: Optional[str] = Field(default=None, description="受众健康档案ID")
    episode_id: Optional[str] = Field(default=None, description="当前就诊病程ID")
    channel: ChannelType = Field(default=ChannelType.WORKBENCH, description="通道类型：workbench 或 chat")
    expected_state: Optional[EncounterState] = Field(default=None, description="客户端预期的当前状态机状态")
    expected_version: Optional[int] = Field(default=None, ge=1, description="客户端预期的版本号")
    trigger_type: TriggerType = Field(default=TriggerType.OPERATOR_COMMAND, description="触发来源类型")
    occurred_at: int = Field(default_factory=lambda: int(time.time()), description="触发发生秒级时间戳")

    # 业务载荷
    encounter_type: Optional[str] = Field(default="first_visit", description="接诊类型")
    chief_complaint: Optional[str] = Field(default=None, description="操作者主诉文本")
    facts: Optional[Dict[str, Any]] = Field(default=None, description="四诊或病机事实键值字典")
    input: Optional[Dict[str, Any]] = Field(default=None, description="工作台冻结输入快照 v2")
    context_hint: Optional[str] = Field(
        default=None,
        description="语境澄清答案：reality（现实求助）或 academic（学术讨论）；"
                    "前门判定为语境不明时，操作者以此字段回答澄清问询。"
    )
    message: Optional[str] = Field(default=None, description="自由对话消息文本")
    archive_opt_in: bool = Field(default=False, description="chat 通道是否显式授权归档入库")
    payload_ref: Optional[str] = Field(default=None, description="大型载荷引用的 URI")
    frozen_input_ref: Optional[Dict[str, Any]] = Field(
        default=None,
        description="复诊冻结输入引用 (SPEC §11.2 / §15.2.1 / §15.3)"
    )


class ConfirmRequest(BaseModel):
    """操作者知情终审命令（API 契约 2.3 第 3 条）

    与 CommandRequest 共用编排器运行契约字段；confirm 自身 command_id 幂等。
    """

    command_id: str = Field(..., description="确认命令的幂等唯一ID")
    workflow_id: str = Field(..., description="业务工作流追踪ID")
    profile_id: Optional[str] = Field(default=None, description="受众健康档案ID")
    episode_id: Optional[str] = Field(default=None, description="就诊病程ID")
    channel: ChannelType = Field(default=ChannelType.WORKBENCH, description="通道类型")
    expected_state: Optional[EncounterState] = Field(default=None, description="客户端预期状态")
    expected_version: Optional[int] = Field(default=None, ge=1, description="客户端预期版本")
    trigger_type: TriggerType = Field(default=TriggerType.OPERATOR_COMMAND, description="触发来源类型")
    occurred_at: int = Field(default_factory=lambda: int(time.time()), description="触发发生秒级时间戳")

    action: str = Field(default="confirm", description="confirm | reject")
    target_reasoning_version: Optional[int] = Field(default=None, description="被确认的推理记录版本")
    target_review_version: Optional[int] = Field(default=None, description="被确认的审核记录版本")
    input_snapshot_id: Optional[str] = None
    input_digest: Optional[str] = None
    is_low_confidence_ack: bool = Field(default=False, description="是否为低置信度知情确认")
    risk_ack: bool = Field(default=False, description="黄标或红标显式知情确认（SPEC §9）")
    risk_ack_text: Optional[str] = Field(default=None, description="知情确认声明文本（SPEC §9）")
    risk_summary_version: Optional[str] = Field(default=None, description="展示给操作者的风险摘要版本")
    confirmed_doses: Optional[int] = Field(default=None, ge=1, description="操作者最终确认的剂数")
    operator_memo: str = Field(default="", description="操作者备注")


class WorkbenchDeleteRequest(BaseModel):
    """整病程显式删除请求（SPEC §6.5 表格：通用标识 + expected_version + target）。

    删除是有持久副作用的命令，必须有 ``command_id`` 才能记录删除命令状态
    （先记录、后删除，用于中断恢复与幂等），必须有 ``expected_version`` 才能
    拒绝陈旧页面发起的删除。``confirmation`` 是显式确认短语，不是普通参数。
    """

    command_id: str = Field(..., description="删除命令的幂等唯一ID（中断恢复与续做依据）")
    workflow_id: str = Field(..., description="业务工作流追踪ID")
    profile_id: str = Field(..., description="受众健康档案ID")
    episode_id: str = Field(..., description="待删除的就诊病程ID")
    expected_version: int = Field(..., ge=1, description="客户端预期的版本号，防陈旧删除")
    target: str = Field(default="episode", description="删除目标；当前只支持 episode")
    confirmation: str = Field(default="", description="显式确认短语 DELETE-EPISODE")


class StateConflictDetail(BaseModel):
    """状态冲突详情模型"""
    expected_state: Optional[EncounterState] = None
    actual_state: EncounterState
    expected_version: Optional[int] = None
    actual_version: int
    reason: str


class CommandResponse(BaseModel):
    """编排器统一返回载体（字段名对齐契约：result）"""

    command_id: str = Field(..., description="对应请求的 command_id")
    workflow_id: str = Field(..., description="对应请求的 workflow_id")
    result: CommandStatus = Field(..., description="执行结果状态码枚举")
    current_state: EncounterState = Field(..., description="状态机当前实际状态")
    current_version: int = Field(..., description="状态机当前实际版本号")
    invocation_id: Optional[str] = Field(default=None, description="本次推进的调用追踪ID")
    message: str = Field(default="", description="结果描述信息")
    conflict: Optional[StateConflictDetail] = Field(default=None, description="state_conflict 对比详情")
    data: Optional[Dict[str, Any]] = Field(default=None, description="附加业务数据包")
    timestamp: int = Field(default_factory=lambda: int(time.time()), description="响应产生时间戳")
