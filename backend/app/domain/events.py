"""domain.events

不可变事实账本事件模型：
- 严格落实 ADR-005 第五节与 SPEC 6.1 Event Schema。
- 一事件一文件 create-only；更正通过追加 superseding 事件完成，历史保留。
- 每个事件携带完整 config_versions 版本指纹与规范 JSON 内容哈希（幂等判定依据）。
"""

import hashlib
import json
import time
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field

from app.domain.enums import EventType, FactSource, FactStatus


def canonical_json(payload: Any) -> str:
    """规范 JSON 序列化：UTF-8、键排序、紧凑分隔符、不转义中文。

    用于 create-only 幂等判定的内容哈希输入。不得改用其他序列化方式，
    否则同内容会被判为冲突。
    """
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def content_hash(payload: Any) -> str:
    """对规范 JSON 计算 SHA-256，作为事件内容指纹。"""
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()


# 不参与内容指纹的易变字段：它们随写入时刻变化，若纳入会让重放被误判为冲突
VOLATILE_FIELDS = ("recorded_at", "timestamp")


def strip_volatile(payload: Dict[str, Any]) -> Dict[str, Any]:
    """剔除易变时间字段，得到可用于幂等/冲突判定的稳定内容视图。"""
    return {k: v for k, v in payload.items() if k not in VOLATILE_FIELDS}


def now_millis() -> int:
    """毫秒级时间戳。

    事件顺序依赖它：若只用秒级精度，同一秒内写入的多条事件会退化为
    按 event_id 随机排序，从而破坏「为什么改方」的因果链。
    """
    return int(time.time() * 1000)


class ConfigVersions(BaseModel):
    """配置与装配版本指纹 (SPEC 6.1)"""
    substrate_version: str = Field(default="1.0.0", description="通用中医认知底座版本")
    role_prompt_version: str = Field(default="1.0.0", description="席位角色 Prompt 版本")
    task_prompt_version: str = Field(default="1.0.0", description="任务协议 Prompt 版本")
    output_schema_version: str = Field(default="1.0.0", description="输出结构 Schema 版本")
    fact_projection_version: str = Field(default="1.0.0", description="事实账本投影规则版本")
    model_name: str = Field(default="deepseek-chat", description="执行本次推演的模型名称")


class LedgerEvent(BaseModel):
    """不可变事实账本单条事件模型

    持久化为 `events/{event_id}.json`（一事件一文件，create-only）。
    ADR-005 第五节要求事实类事件必须自描述，故 fact_* 字段在
    event_type == FACT_ASSERTED 时必填，其余事件类型允许为空。
    """

    schema_version: str = Field(default="1.0.0", description="事件 Schema 版本")

    event_id: str = Field(..., description="事件唯一全局ID，同时作为 create-only 幂等键")
    event_type: EventType = Field(..., description="事件类型枚举")
    workflow_id: str = Field(..., description="业务工作流追踪ID")
    profile_id: Optional[str] = Field(default=None, description="受众健康档案ID")
    episode_id: Optional[str] = Field(default=None, description="就诊病程ID")
    channel: Optional[str] = Field(default=None, description="通道：workbench / chat")
    command_id: str = Field(..., description="触发本次事件的 command_id 幂等键")
    invocation_id: str = Field(..., description="单次 Agent 或流程执行唯一追踪ID")

    reasoning_round: Optional[int] = Field(
        default=None, ge=1, le=2, description="推演轮次，仅推理/审核类事件使用，硬上限 2"
    )

    # ---- 事实级自描述字段（ADR-005 第五节.2）----
    fact_key: Optional[str] = Field(default=None, description="原生中文事实键，如「四诊.问诊.寒热」")
    fact_status: Optional[FactStatus] = Field(default=None, description="事实状态：observed/denied/unknown/conflicted")
    source: Optional[FactSource] = Field(default=None, description="事实来源标注")
    value: Optional[Any] = Field(default=None, description="事实取值")
    conflict_refs: List[str] = Field(default_factory=list, description="与之冲突的其他 event_id 列表")
    occurred_at: Optional[int] = Field(default=None, description="事实实际发生时间（操作者陈述，毫秒）")
    recorded_at: int = Field(default_factory=now_millis, description="事件记录时间（毫秒，事件排序依据）")
    confirmed_by: Optional[str] = Field(default=None, description="确认该事实的操作者标识")

    payload: Dict[str, Any] = Field(default_factory=dict, description="事件结构化载荷（含记录 URI 引用）")
    config_versions: ConfigVersions = Field(default_factory=ConfigVersions, description="关联配置版本指纹")
    timestamp: int = Field(default_factory=now_millis, description="事件落盘时间戳（毫秒）")

    def canonical_dict(self) -> Dict[str, Any]:
        """返回用于哈希的规范字典。

        必须排除易变的时间字段（recorded_at / timestamp）：否则同一逻辑事件
        在重放时因时间不同而 hash 不同，会被误判为「事件冲突」，
        从而使跨重启幂等失效。
        """
        data = self.model_dump(mode="json")
        for volatile in ("recorded_at", "timestamp"):
            data.pop(volatile, None)
        return data

    def content_hash(self) -> str:
        """本事件内容的规范哈希，用于 create-only 幂等与冲突判定。"""
        return content_hash(self.canonical_dict())
