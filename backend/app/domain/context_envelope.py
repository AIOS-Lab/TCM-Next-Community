"""domain.context_envelope

ADR-006 六层动态上下文装配信封：
- 严格对齐 ADR-006 第三节定案之六层标准体系，并按 ADR-007 D2 拆分为角色层与任务层
  （场景 ＋ 动作），不新增第七层。
- 必须携带五个版本戳与 invocation_id。
- 严格声明信任边界：典籍引用为不可变权威事实，即时输入需经前门安全检验。
- 唯一完整渲染入口为 `render_messages()`；`render_system_prompt()` 仅作兼容包装。
"""

import json
from typing import Any, Dict, List, Optional, Tuple
from pydantic import BaseModel, Field, model_validator

from app.domain.model_privacy import redact_model_contacts


class ContextEnvelope(BaseModel):
    """六层动态上下文装配信封容器 (ADR-006 / SPEC AC-07 / AC-08)"""

    # --- 1. 版本与追踪元数据 (五个版本戳 + invocation_id，全必填) ---
    substrate_version: str = Field(..., description="通用中医认知底座版本号")
    role_prompt_version: str = Field(..., description="席位角色覆盖 Prompt 版本号")
    task_prompt_version: str = Field(..., description="任务协议 Prompt 版本号")
    output_schema_version: str = Field(..., description="结构化输出 Schema 版本号")
    fact_projection_version: str = Field(..., description="事实投影版本号")
    invocation_id: str = Field(..., description="本次 Agent 调用的全局唯一调用标识")

    # --- 2. 检索证据与安全过滤 ---
    retrieved_evidence: List[Dict[str, Any]] = Field(default_factory=list, description="检索到的典籍条文、方解或规则证据清单")
    excluded_context: List[str] = Field(default_factory=list, description="为保护聚焦度或安全护栏而被显式剔除的上下文原因")

    # --- 3. 六层具体 Prompt 容器 ---
    stable_substrate: str = Field(..., description="Layer 1: 通用中医认知底座通识文本")
    role_overlay: str = Field(..., description="Layer 2: 席位专属职责与操作边界文本")
    task_protocol: str = Field(..., description="Layer 3: 任务类型协议文本 (初诊/复诊/质控/自由对话)")
    retrieved_context: str = Field(default="", description="Layer 4: 知识引擎与相似医案证据切片")
    authoritative_facts: Dict[str, Any] = Field(default_factory=dict, description="Layer 5: 不可变事实账本切片 (原生中文事实键值)")
    negative_facts: Dict[str, str] = Field(
        default_factory=dict,
        description="明确否认的事实键值（status=denied，R3-3 §4.5.1）。"
                    "与 authoritative_facts 严格互斥：同一键不得同时出现在两层。",
    )
    unknown_facts: Dict[str, Optional[str]] = Field(
        default_factory=dict,
        description="已询问但操作者明确无法判断的事实键值（status=unknown），无具体值时保留 null。"
                    "既不是阳性/阴性，也不是未采集；下游只能作为不确定性处理。",
    )
    unobserved_declarations: List[str] = Field(
        default_factory=list,
        description="本次采集范围内未点选的键（status=unobserved，R3-3 §4.5.1）。"
                    "禁止静默省略；下游不得将其推断为正常、阴性或平脉。",
    )
    turn_contract: str = Field(default="", description="Layer 6: 本轮交互边界约束与格式要求")

    # --- 4. v2 任务层拆分与渲染负载（ADR-007 D2 / 本工程SPEC §4.1） ---
    scenario_overlay: str = Field(
        default="",
        description="Layer 3a: 场景模板正文（first_visit / follow_up / free_chat），"
                    "只描述背景、已知来源与病程关系，不含动作指令",
    )
    action_protocol: str = Field(
        default="",
        description="Layer 3b: 动作协议模板正文（intake_questions / ui_assembly / reasoning / "
                    "retry_reasoning / adjustment / consult / free_dialogue / review）",
    )
    data_boundary: str = Field(
        default="",
        description="输入信任边界契约正文：原话、候选、历史、事实与证据的可信度关系",
    )
    json_output_contract: str = Field(
        default="", description="结构化输出规则契约正文，不固定任何业务 Schema 正文"
    )
    dynamic_payload: Dict[str, Any] = Field(
        default_factory=dict,
        description="Layer 4/5 及动态数据的合并负载，序列化后作为 user 消息唯一正文",
    )
    output_schema: Dict[str, Any] = Field(
        default_factory=dict,
        description="本次调用的唯一输出 Schema 说明；只出现在 user 数据块中一次",
    )

    @model_validator(mode="after")
    def validate_all_versions_present(self) -> "ContextEnvelope":
        """AC-08: 校验五个版本戳与 invocation_id 是否齐全有效"""
        required_versions = {
            "substrate_version": self.substrate_version,
            "role_prompt_version": self.role_prompt_version,
            "task_prompt_version": self.task_prompt_version,
            "output_schema_version": self.output_schema_version,
            "fact_projection_version": self.fact_projection_version,
            "invocation_id": self.invocation_id,
        }
        for name, val in required_versions.items():
            if not val or not str(val).strip():
                raise ValueError(f"上下文装配信封缺少必须字段或版本戳: [{name}]")
        return self

    @model_validator(mode="after")
    def validate_three_state_disjoint(self) -> "ContextEnvelope":
        """R3-3 §4.3（2026-09-21 扩展为四层）：observed / denied / unknown /
        unobserved 必须两两互斥。"""
        observed_keys = set(self.authoritative_facts)
        negative_keys = set(self.negative_facts)
        unknown_keys = set(self.unknown_facts)
        unobserved_keys = set(self.unobserved_declarations)

        overlaps = {
            "observed/denied": observed_keys & negative_keys,
            "observed/unknown": observed_keys & unknown_keys,
            "denied/unknown": negative_keys & unknown_keys,
        }
        for name, keys in overlaps.items():
            if keys:
                raise ValueError(f"事实键同时出现在 {name} 两层：{', '.join(sorted(keys))}")

        declared_uncollected = sorted(
            unobserved_keys & (observed_keys | negative_keys | unknown_keys)
        )
        if declared_uncollected:
            raise ValueError(
                f"事实键已采集（observed/denied/unknown）却被声明为未采集：{', '.join(declared_uncollected)}"
            )

        duplicated = len(self.unobserved_declarations) != len(unobserved_keys)
        if duplicated:
            raise ValueError("unobserved_declarations 存在重复键，禁止以重复项掩盖实际采集情况")
        return self

    def render_messages(self) -> Tuple[str, str]:
        """唯一完整渲染入口：返回实际送模型的 (system, user)。

        分层与承载（本工程SPEC §4.1，ADR-007 D2）：
        - system 依次承载 L1 底座、L2 角色、L3 场景、L3 动作、L6 本轮契约、
          输入信任规则与输出契约；
        - user 以 JSON 序列化承载 L4 证据、L5 事实及消息/历史/候选/意见/异议等
          动态数据，并附唯一输出 Schema。

        硬性校验（不静默回退）：
        - 场景、动作、本轮契约三者必须非空，缺一则视为模板渲染失败；
        - 输出 Schema 必须存在且只出现在 user 数据块中一次。
        """
        missing = [
            name for name, val in (
                ("scenario_overlay", self.scenario_overlay),
                ("action_protocol", self.action_protocol),
                ("turn_contract", self.turn_contract),
            )
            if not (val or "").strip()
        ]
        if missing:
            raise ValueError(
                "上下文渲染失败：以下层缺失正文，不得静默回退旧指令: " + ", ".join(missing)
            )
        if not self.output_schema:
            raise ValueError("上下文渲染失败：output_schema 缺失，无法生成唯一输出契约")

        system_parts = [
            f"# 1. 中医底座 (Substrate v{self.substrate_version})\n{self.stable_substrate.strip()}",
            f"# 2. 席位指令 (Role Overlay v{self.role_prompt_version})\n{self.role_overlay.strip()}",
            f"# 3. 场景 (Scenario v{self.task_prompt_version})\n{self.scenario_overlay.strip()}",
            f"# 4. 动作协议 (Action Protocol)\n{self.action_protocol.strip()}",
            f"# 5. 本轮契约 (Turn Contract / Layer 6)\n{self.turn_contract.strip()}",
        ]
        if (self.data_boundary or "").strip():
            system_parts.append(
                f"# 6. 输入信任边界 (Data Boundary)\n{self.data_boundary.strip()}"
            )
        if (self.json_output_contract or "").strip():
            system_parts.append(
                f"# 7. 输出契约 (JSON Output Rules)\n{self.json_output_contract.strip()}"
            )
        system_text = "\n\n---\n\n".join(system_parts)

        payload: Dict[str, Any] = redact_model_contacts(self.dynamic_payload)
        payload["output_contract"] = self.output_schema
        user_text = json.dumps(payload, ensure_ascii=False, indent=2)
        return system_text, user_text

    def render_system_prompt(self) -> str:
        """兼容包装：返回 `render_messages()` 的 system 部分。

        业务 runtime 一律使用 `render_messages()`；本方法只为旧调用点保留，
        同样执行完整校验，不会因缺层而静默产出旧指令。
        """
        system_text, _ = self.render_messages()
        return system_text
