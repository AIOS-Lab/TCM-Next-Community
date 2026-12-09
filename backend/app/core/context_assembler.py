"""core.context_assembler

六层动态上下文装配器 (Context Assembler)：
- 严格落实 ADR-006 六层动态上下文装配标准与信任边界。
- 自动提取或注入五个版本戳与全局唯一 invocation_id。
- 缺失任一版本戳或 invocation_id 则拒绝装配 (SPEC AC-07 / AC-08)。
"""

import uuid
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from app.core.config_manager import config_manager, PROJECT_ROOT
from app.core.prompt_bundle import (
    PromptBundleError,
    PromptBundleSnapshot,
    RouteSpec,
    load_bundle,
)
from app.domain.context_envelope import ContextEnvelope
from app.domain.enums import ChannelType
from app.domain.fact_key_registry import is_negative_value
from app.domain.facts import project_facts

PROMPTS_ROOT = PROJECT_ROOT / "config" / "prompts"

# 会走四诊采集的接诊类型（R3-3 §4.5.3 第 3 条）：仅这些任务类型才生成未采集声明
FOUR_DIAGNOSIS_TASK_TYPES = ("first_visit", "follow_up")
_TONGUE_FINDING_LABELS = {
    "四诊.望诊.舌象.舌质.颜色": "舌质颜色",
    "四诊.望诊.舌象.舌质.形态": "舌质形态",
    "四诊.望诊.舌象.舌苔.颜色": "舌苔颜色",
    "四诊.望诊.舌象.舌苔.质地": "舌苔质地",
    "四诊.望诊.舌象.舌苔.厚薄": "舌苔厚薄",
    "四诊.望诊.舌象.舌苔.润燥": "舌苔润燥",
}

# v2 路由键映射：role / scenario / action → bundle.files 键
ROLE_FILE_KEY = {
    "ui_agent": "ui_agent_role",
    "reasoning_agent": "reasoning_role",
    "review_agent": "review_role",
}
SCENARIO_FILE_KEY = {
    "first_visit": "scenario_first_visit",
    "follow_up": "scenario_follow_up",
    "free_chat": "scenario_free_chat",
}
ACTION_FILE_KEY = {
    "intake_questions": "action_intake_questions",
    "intake_supplement": "action_intake_supplement",
    "ui_assembly": "action_ui_assembly",
    "reasoning": "action_reasoning",
    "retry_reasoning": "action_retry_reasoning",
    "challenge_reasoning": "action_challenge_reasoning",
    "adjustment": "action_adjustment",
    "consult": "action_consult",
    "cpm_companion": "action_cpm_companion",
    "free_dialogue": "action_free_dialogue",
    "review": "action_review",
}

# L6 允许产物说明（运行时实例参数，随动作变化；不写入 L3 静态模板）
ACTION_ALLOWED_PRODUCTS = {
    "intake_questions": "追问问题与事实归一化建议（一律为待确认候选）",
    "intake_supplement": "仅返回针对当前线索的动态补问题目，不输出事实、诊断或方剂",
    "ui_assembly": "四诊工作面装配结果：工作语境、分流型速决卡、候选事实",
    "reasoning": "一份结构化候选方案及其解释字段",
    "retry_reasoning": "修正后的候选方案，以及逐条对应问题的修正说明",
    "adjustment": "调整后的候选方案及变更摘要",
    "consult": "对当前方案的辨析与解释，不含任何可执行处方",
    "cpm_companion": "基于主方立意与国家标准中成药库推导出的中成药平替建议清单",
    "free_dialogue": "自由对话深度推理答复、可核验证据引用、推导路径与方剂提及列表（不含未经审验的可执行处方）",
    "review": "审验决定、可定位的具体问题与未核验项",
}


class ContextAssemblerError(Exception):
    """上下文装配失败异常"""
    pass


def _fact_text(value: Any) -> str:
    if isinstance(value, list):
        return "、".join(str(item) for item in value if item is not None)
    return str(value)


def normalize_negative_fact(value: Any) -> str:
    if value is None or (isinstance(value, list) and not value):
        return "明确否认"
    return _fact_text(value)


def normalize_unknown_fact(value: Any) -> Optional[str]:
    return None if value is None else _fact_text(value)


def _build_turn_contract(route: "RouteSpec", attempt: int, extra: str = "") -> str:
    """生成 Layer 6 本轮契约。

    L6 是运行时实例参数：当前动作、允许产物、轮次、Schema ID 与纠错要求。
    它不得重写 L3 动作协议的稳定职责与方法；L3 也不得重复注入 attempt、
    具体 Schema ID 或当前 issue（本工程SPEC §5.1）。
    """
    lines = [
        f"当前动作 (action): {route.action}",
        f"角色 (role): {route.role}；场景 (scenario): {route.scenario}",
        f"本轮 attempt: {int(attempt)}",
        f"输出 schema_id: {route.schema_id}；严格按 user 数据块中 output_contract 的结构输出。",
        f"允许产物: {ACTION_ALLOWED_PRODUCTS.get(route.action, '按动作协议产出')}",
    ]
    if route.action == "retry_reasoning":
        lines.append(
            "纠错要求: 逐条处理 review_feedback.issues，每条给出 "
            "corrected / retained_with_basis / unresolved 之一；"
            "保留原内容必须说明具体依据，不得忽略。"
        )
    if route.action == "review":
        lines.append(
            "问题要求: 每条 issue 必须定位到候选具体字段，并给出本次输入内的依据；"
            "无法定位或仅表达观点不同的记为一般提示或 unchecked，不得作为要求修正的问题。"
        )
    if extra:
        lines.append(extra)
    return "\n".join(lines)


class ContextAssembler:
    """确定性六层上下文装配器"""

    def __init__(self, prompts_dir: Path = PROMPTS_ROOT):
        self.prompts_dir = prompts_dir

    def _templates(self) -> "PromptBundleSnapshot":
        """模板的唯一来源：bundle 快照。不再拼接任何固定路径。"""
        return load_bundle()

    def assemble(
        self,
        role: str,
        task_type: str,
        authoritative_facts: Dict[str, Any],
        retrieved_evidence: Optional[List[Dict[str, Any]]] = None,
        retrieved_context_text: str = "",
        turn_contract_text: str = "",
        excluded_context: Optional[List[str]] = None,
        invocation_id: Optional[str] = None,
        custom_versions: Optional[Dict[str, str]] = None,
        channel: Optional[str] = None,
        collected_keys: Optional[Iterable[str]] = None,
        negative_facts: Optional[Dict[str, str]] = None,
        unknown_facts: Optional[Dict[str, Optional[str]]] = None,
        unobserved_declarations: Optional[Iterable[str]] = None,
    ) -> ContextEnvelope:
        """执行六层动态上下文装配。

        三态完备化（R3-3 §4.5.2）：三态分流与未采集补全在**本方法内部**执行。
        本方法是全部调用方（工作台推演、自由对话、UI 装配）的唯一装配入口，
        置于此处可杜绝任何调用方绕过补全。

        作用域限制（§4.5.3 第 3 条）：仅当 `channel` 为工作台且 `task_type` 为
        初诊 / 复诊时生成 `unobserved_declarations`；自由对话通道未走四诊采集，
        强行补全 33 个四诊键会污染上下文，故一律不生成（返回空列表）。

        **已投影结果的显式传入（`negative_facts` / `unobserved_declarations`）**：
        当调用方已经持有三态投影（例如推演链路先为账本算过一次投影）时，必须把
        阴性层与未采集声明传入，否则会触发**二次投影丢失**——调用方传入的是
        已剔除阴性键的 observed 层，内部再投影时该键既不在输入里，就会被补成
        「未采集」，把「已明确否认」静默改写成「尚未采集」（§4.6 反例），
        且下游 `_build_user_prompt` 的 denied 层恒为空。二者均为 `None` 时按
        内部投影结果填充，保持单入口语义不变。
        """
        cfg = config_manager.config.prompts

        # 0. 三态分流与未采集补全（唯一门禁）
        generate_unobserved = (
            str(channel or "") == ChannelType.WORKBENCH.value
            and task_type in FOUR_DIAGNOSIS_TASK_TYPES
        )
        projection = project_facts(
            authoritative_facts,
            scope_keys=collected_keys,
            generate_unobserved=generate_unobserved,
        )
        # 调用方已投影时以其为权威，避免二次投影丢失阴性语义
        effective_negative = (
            dict(negative_facts) if negative_facts is not None else projection.negative_facts
        )
        effective_unknown = dict(unknown_facts or {})
        effective_unobserved = (
            sorted(set(str(k) for k in unobserved_declarations))
            if unobserved_declarations is not None
            else [
                k for k in projection.unobserved_declarations
                if k not in effective_negative and k not in effective_unknown
            ]
        )

        # 1. 确定 invocation_id
        actual_invocation_id = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"

        # 2. 读取 Layer 1 ~ Layer 3 文本：一律取自 bundle，不再读旧 tasks/*.md
        snap = self._templates()
        substrate_text = snap.template("substrate").text
        role_text = snap.template(ROLE_FILE_KEY[role]).text
        # 旧 tasks/{task_type}.md 已按本工程SPEC §5.1 迁移为「场景 ＋ 动作」。
        # 本兼容路径只填场景模板；具体动作协议由 `assemble_v2` 装配。
        scenario_key = SCENARIO_FILE_KEY.get(task_type) or SCENARIO_FILE_KEY["first_visit"]
        task_text = snap.template(scenario_key).text

        # 3. 收集五个版本戳
        versions = custom_versions or {}
        v_sub = versions.get("substrate_version", cfg.substrate_version)
        v_role = versions.get("role_prompt_version", cfg.role_prompt_version)
        v_task = versions.get("task_prompt_version", cfg.task_prompt_version)
        v_schema = versions.get("output_schema_version", cfg.output_schema_version)
        v_fact = versions.get("fact_projection_version", cfg.fact_projection_version)

        # 4. 组装信封（Pydantic 将触发 AC-08 强力自校验）
        try:
            envelope = ContextEnvelope(
                substrate_version=v_sub,
                role_prompt_version=v_role,
                task_prompt_version=v_task,
                output_schema_version=v_schema,
                fact_projection_version=v_fact,
                invocation_id=actual_invocation_id,
                retrieved_evidence=retrieved_evidence or [],
                excluded_context=excluded_context or [],
                stable_substrate=substrate_text,
                role_overlay=role_text,
                task_protocol=task_text,
                retrieved_context=retrieved_context_text,
                authoritative_facts=projection.authoritative_facts,
                negative_facts=effective_negative,
                unknown_facts=effective_unknown,
                unobserved_declarations=effective_unobserved,
                turn_contract=turn_contract_text,
            )
            return envelope
        except Exception as e:
            raise ContextAssemblerError(f"上下文装配信封构建失败: {str(e)}") from e


    def assemble_v2(
        self,
        *,
        role: str,
        scenario: str,
        action: str,
        attempt: int = 1,
        facts: Optional[Dict[str, Any]] = None,
        fact_capture: Optional[Dict[str, Any]] = None,
        supplement_context: Optional[Dict[str, Any]] = None,
        negative_facts: Optional[Dict[str, Any]] = None,
        unknown_facts: Optional[Dict[str, Any]] = None,
        unobserved_declarations: Optional[Iterable[str]] = None,
        current_message: Optional[Dict[str, Any]] = None,
        history: Optional[List[Dict[str, Any]]] = None,
        previous_candidate: Optional[Dict[str, Any]] = None,
        current_candidate: Optional[Dict[str, Any]] = None,
        operator_instruction: Optional[str] = None,
        review_feedback: Optional[Dict[str, Any]] = None,
        round_review: Optional[Dict[str, Any]] = None,
        clinical_history: Optional[Dict[str, Any]] = None,
        evidence: Optional[Dict[str, Any]] = None,
        excluded_context: Optional[List[str]] = None,
        allowed_fact_values: Optional[Dict[str, Any]] = None,
        invocation_id: Optional[str] = None,
        channel: Optional[str] = None,
        collected_keys: Optional[Iterable[str]] = None,
        turn_contract_extra: str = "",
        output_schema: Optional[Dict[str, Any]] = None,
        bundle: Optional["PromptBundleSnapshot"] = None,
        custom_versions: Optional[Dict[str, str]] = None,
        weights_and_measures: Optional[Dict[str, Any]] = None,
        traditional_units: Optional[Dict[str, Any]] = None,
    ) -> Tuple[ContextEnvelope, "RouteSpec"]:
        """v2 装配入口：由 bundle 声明驱动，产出可完整渲染的六层信封。

        与 v1 `assemble` 的区别：
        - 模板路径来自 bundle 声明，不再由代码拼接固定路径；
        - L3 拆分为场景与动作两份模板，L6 本轮契约实际渲染；
        - 缺失必需输入按路由 `requires` 拒绝调用，不补默认空对象；
        - 返回路由对象，供 manifest 记录 schema_id 与 template_refs。

        失败语义：路由未声明、模板不可用、必需输入缺失、必需渲染层为空，
        全部显式抛错，不静默回退。
        """
        snap = bundle if bundle is not None else load_bundle()
        route = snap.route(role, scenario, action)

        provided = {
            # 判定口径统一为「非空」：空对象/空串一律视为未提供，
            # 避免 facts 用 bool 而 current_candidate 用 is not None 的不对称
            # 让空候选被当作有效输入放行（本工程SPEC §6.1「不给默认空对象蒙混」）。
            "facts": bool(facts) or fact_capture is not None,
            # 空壳消息不算「有当前消息」：必须带非空文本，否则按缺失拒绝
            "current_message": bool(
                current_message and str(current_message.get("text") or "").strip()
            ),
            "current_candidate": bool(current_candidate),
            "previous_candidate": bool(previous_candidate),
            "review_feedback": bool(review_feedback),
            "operator_instruction": bool(
                operator_instruction and str(operator_instruction).strip()
            ),
        }
        missing = route.missing_requirements(provided)
        if missing:
            raise ContextAssemblerError(
                f"调用 {role}/{scenario}/{action} 缺少必需输入: {', '.join(missing)}；"
                f"不得以空对象蒙混"
            )

        # 三态投影：调用方已投影时以其为权威，避免二次投影丢失阴性语义
        observed = dict(facts or {})
        if any(k in observed for k in ("observed", "denied", "unknown", "unobserved")):
            layered = {
                "observed": dict(observed.get("observed") or {}),
                "denied": dict(observed.get("denied") or {}),
                "unknown": dict(observed.get("unknown") or {}),
                "unobserved": list(observed.get("unobserved") or []),
            }
            raw_negative = layered["denied"]
            raw_unknown = layered["unknown"]
            effective_unobserved = sorted(set(str(k) for k in layered["unobserved"]))
            projection_input = dict(layered["observed"])
        else:
            generate_unobserved = (
                str(channel or "") == ChannelType.WORKBENCH.value
                and scenario in FOUR_DIAGNOSIS_TASK_TYPES
            )
            projection = project_facts(
                observed,
                scope_keys=collected_keys,
                generate_unobserved=generate_unobserved,
            )
            projection_input = dict(projection.authoritative_facts)
            raw_negative = negative_facts if negative_facts is not None else projection.negative_facts
            raw_unknown = unknown_facts or {}
            effective_unobserved = (
                sorted(set(str(k) for k in unobserved_declarations))
                if unobserved_declarations is not None
                else [
                    k for k in projection.unobserved_declarations
                    if k not in raw_negative and k not in raw_unknown
                ]
            )

        effective_negative = {key: normalize_negative_fact(value) for key, value in raw_negative.items()}
        effective_unknown = {key: normalize_unknown_fact(value) for key, value in raw_unknown.items()}

        # 模板正文：全部来自 bundle，缺失即失败
        def _t(key: str) -> str:
            return snap.template(key).text

        role_key = ROLE_FILE_KEY.get(role)
        scenario_key = SCENARIO_FILE_KEY.get(scenario)
        action_key = ACTION_FILE_KEY.get(action)
        if not (role_key and scenario_key and action_key):
            raise ContextAssemblerError(
                f"无法映射 bundle 模板键: role={role} scenario={scenario} action={action}"
            )

        cfg = config_manager.config.prompts
        versions = custom_versions or {}
        actual_invocation_id = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"

        # Layer 4/5 与动态数据：一律进入 user 数据块，视为资料而非指令
        payload: Dict[str, Any] = {
            "layer4_evidence": {
                "status": (evidence or {}).get("status", "not_requested"),
                "items": list((evidence or {}).get("items") or []),
            },
            "layer5_facts": {
                "observed": projection_input,
                "denied": effective_negative,
                "unknown": effective_unknown,
                "unobserved": effective_unobserved,
                **({"intake_capture": fact_capture} if fact_capture is not None else {}),
                **({"intake_supplement": supplement_context} if supplement_context is not None else {}),
            },
        }
        if (role == "reasoning_agent" and action in ("reasoning", "retry_reasoning", "adjustment")) or (
            role == "review_agent" and action == "review"
        ):
            tongue_findings = {}
            for key, label in _TONGUE_FINDING_LABELS.items():
                value = projection_input.get(key)
                if value is None and is_negative_value(key, raw_negative.get(key)):
                    value = raw_negative[key]
                if value is not None:
                    tongue_findings[label] = _fact_text(value)
            if tongue_findings:
                payload["layer5_facts"] = {"舌象已采集所见": tongue_findings, **payload["layer5_facts"]}
        if action == "intake_supplement" and supplement_context is not None:
            payload["layer5_facts"]["intake_supplement"] = {
                **supplement_context,
                "fixed_coverage": list(supplement_context.get("fixed_coverage") or []),
                "known_intake": dict(supplement_context.get("known_intake") or {}),
            }
        if weights_and_measures is not None and traditional_units is not None:
            payload["unit_rules"] = {
                "weights_and_measures": weights_and_measures,
                "traditional_units": traditional_units,
                "instruction": "只依据适用且可核验的规则折算；无唯一规则时保留原始单位，不推测克重。",
            }
        payload["fact_boundaries"] = {
            "current": "layer5_facts 为本次已提供事实，按 observed、denied、unknown、unobserved 区分。",
            "history": "history 和 clinical_history 仅为调用方提供的历史资料，不自动视为本次事实；不得跨档案或分析过程补造事实。",
            "review_evidence": "仅依据当前候选、已提供事实、证据及适用规则审验，问题精确定位字段；缺少依据标记未核验。",
        }
        if "舌象已采集所见" in payload["layer5_facts"]:
            payload["fact_boundaries"]["tongue"] = (
                "舌象已采集所见是本次舌象的可读投影。标为正常的条目是操作者在四诊中明确勾选确认的正常生理所见；"
                "结构化状态 denied 表示该维度未见异常，是正常编码规则，与可读所见完全一致而非冲突，"
                "推理、方解与审核请直接采信为已观察到的正常事实。不得将其视为未采集或异常证据，也不得推定未列出的维度。"
            )
        for key, value in (
            ("current_message", current_message),
            ("history", history),
            ("previous_candidate", previous_candidate),
            ("current_candidate", current_candidate),
            ("operator_instruction", operator_instruction),
            ("review_feedback", review_feedback),
            ("round_review", round_review),
            ("clinical_history", clinical_history),
            ("allowed_fact_values", allowed_fact_values),
        ):
            if value not in (None, [], {}):
                payload[key] = value

        if not output_schema:
            raise ContextAssemblerError(
                "v2 装配必须提供 output_schema；输出契约须在 user 数据块中恰好出现一次"
            )

        try:
            envelope = ContextEnvelope(
                substrate_version=versions.get("substrate_version", cfg.substrate_version),
                role_prompt_version=versions.get("role_prompt_version", cfg.role_prompt_version),
                task_prompt_version=versions.get("task_prompt_version", cfg.task_prompt_version),
                output_schema_version=versions.get("output_schema_version", cfg.output_schema_version),
                fact_projection_version=versions.get("fact_projection_version", cfg.fact_projection_version),
                invocation_id=actual_invocation_id,
                retrieved_evidence=list((evidence or {}).get("items") or []),
                excluded_context=list(excluded_context or []),
                stable_substrate=_t("substrate"),
                role_overlay=_t(role_key),
                task_protocol="",
                retrieved_context="",
                authoritative_facts=projection_input,
                negative_facts=effective_negative,
                unknown_facts=effective_unknown,
                unobserved_declarations=effective_unobserved,
                turn_contract=_build_turn_contract(route, attempt, turn_contract_extra),
                scenario_overlay=_t(scenario_key),
                action_protocol=_t(action_key),
                data_boundary=_t("contract_data_boundary"),
                json_output_contract=_t("contract_json_output"),
                dynamic_payload=payload,
                output_schema=output_schema,
            )
        except Exception as e:
            raise ContextAssemblerError(f"v2 上下文装配信封构建失败: {str(e)}") from e

        return envelope, route


# 全局装配器单例
context_assembler = ContextAssembler()
