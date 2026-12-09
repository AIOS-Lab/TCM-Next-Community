"""core.ui_surface_assembler

UI Agent 联合装配器（第二轮修复 SPEC §4）。

职责边界（SPEC §4.12）：
- 本装配器**只负责 Step 1 → Step 2 的工作面准备**，不属于推演链路；
- 装配阶段不推进 `EncounterState`、不写 L3 账本、不产生权威事实；
- 装配的 `generation_id` 与推演的 `workflow_id` 是两套标识，不得混用；
- 装配端点的 `command_id` 幂等缓存与既有编排器缓存**互不相同名空间**，互不干扰。

安全门（SPEC §4.13）：
- 处理请求的第一步是前门守门；硬阻断与需澄清均**不调用 LLM、不返回工作面**。

失败语义（SPEC §4.9）：
- assembled 200 / rule_not_found 404 / validation_failed 400 /
  model_failed 503 / emergency_stop 200 / requires_clarification 200。
- 任何失败都**不伪造工作面**：stub 模式、模型输出全部被拒、规则资产缺失，一律显式失败。
"""

import hashlib
import json
import threading
import uuid
from typing import Any, Dict, List, Optional, Tuple

from app.agents.agent_runtime import ANCHOR_RELATIONS
from app.core.agent_gateway import ModelSeatFailure, agent_gateway
from app.core.clinical_runtime_config import clinical_runtime_config
from app.core.config_manager import config_manager
from app.core.preflight import preflight_gate
from app.core.rule_asset_service import rule_asset_service
from app.domain import fact_key_registry as registry
from app.domain import rule_asset_guard as guard
from app.domain.enums import ChannelType

# 结果枚举
RESULT_ASSEMBLED = "assembled"
RESULT_RULE_NOT_FOUND = "rule_not_found"
RESULT_VALIDATION_FAILED = "validation_failed"
RESULT_MODEL_FAILED = "model_failed"
RESULT_PERSISTENCE_FAILED = "persistence_failed"
RESULT_EMERGENCY_STOP = "emergency_stop"
RESULT_REQUIRES_CLARIFICATION = "requires_clarification"
RESULT_COMMAND_CONFLICT = "command_conflict"
RESULT_ASSEMBLY_IN_PROGRESS = "assembly_in_progress"

_HTTP_STATUS = {
    RESULT_ASSEMBLED: 200,
    RESULT_RULE_NOT_FOUND: 404,
    RESULT_VALIDATION_FAILED: 400,
    RESULT_MODEL_FAILED: 503,
    RESULT_PERSISTENCE_FAILED: 500,
    RESULT_EMERGENCY_STOP: 200,
    RESULT_REQUIRES_CLARIFICATION: 200,
    RESULT_COMMAND_CONFLICT: 409,
    RESULT_ASSEMBLY_IN_PROGRESS: 409,
}

PATH_STATIC = "A_STATIC_RULE"
PATH_JIT = "B_LLM_JIT"

# 方向提示必须携带的「待核验」语义标记（SPEC §4.4 硬约束 1）
_PENDING_MARKERS = ("待核验", "待确认", "待四诊", "待核查")

# 允许进入装配的档位（与规则资产 tier 集合一致，ZERO_UNCHECKED 为「未查」专用，不参与分流卡）
_ALLOWED_TIERS = ("S_ARCHETYPE", "A_MAIN", "B_OBJECTIVE", "C_DETAIL")
_ALLOWED_KINDS = ("single_choice", "multi_choice", "visual_choice", "text")
_ALLOWED_ROLES = ("fast_track", "differentiation", "four_diagnostic", "safety", "followup_outcome")
_ALLOWED_ROUTE_EFFECTS = ("verify", "verify_and_differentiate", "full")
_V2_REQUEST = "ui_assembly_request.v2"


class AssemblyOutcome:
    """装配结论：业务 result + 传输状态码 + 响应体。"""

    def __init__(self, result: str, body: Dict[str, Any], http_status: Optional[int] = None):
        self.result = result
        self.body = body
        self.http_status = http_status or _HTTP_STATUS.get(result, 200)

    def to_response(self) -> Tuple[int, Dict[str, Any]]:
        payload = dict(self.body)
        payload["result"] = self.result
        return self.http_status, payload


def _validate_request(payload: Dict[str, Any]) -> List[str]:
    """请求体校验：缺字段或类型错误一律列出，绝不静默兜底。"""
    violations: List[str] = []

    command_id = payload.get("command_id")
    if not command_id or not str(command_id).strip():
        violations.append("缺少 command_id（幂等键，必填）")

    workflow_id = payload.get("workflow_id")
    if not workflow_id or not str(workflow_id).strip():
        violations.append("缺少 workflow_id")

    channel = payload.get("channel", "workbench")
    if channel != "workbench":
        violations.append(f"channel 只允许 workbench，实际为 {channel}")

    if "chief_complaint" not in payload:
        violations.append("缺少 chief_complaint（无自述时传空字符串）")

    profile = payload.get("patient_profile")
    if profile is not None and not isinstance(profile, dict):
        violations.append("patient_profile 必须是对象或 null")

    schema_version = payload.get("schema_version")
    if schema_version not in (None, "ui_assembly_request.v1", _V2_REQUEST):
        violations.append(f"schema_version 非法：{schema_version}")
    if schema_version == _V2_REQUEST:
        revision = payload.get("input_revision")
        if not isinstance(revision, int) or revision < 1:
            violations.append("v2 请求 input_revision 必须是正整数")
        mode = payload.get("assembly_mode")
        if mode not in ("initial", "deepen"):
            violations.append("v2 请求 assembly_mode 只允许 initial | deepen")
        if mode == "deepen" and not payload.get("base_generation_id"):
            violations.append("deepen 必须提供 base_generation_id")
    return violations


def _request_hash(payload: Dict[str, Any]) -> str:
    """规范化请求哈希：排除 command_id，其余载荷逐字节稳定排序。"""
    canonical = {k: v for k, v in payload.items() if k != "command_id"}
    encoded = json.dumps(canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _clean_question(
    raw: Dict[str, Any], rejected: List[str], demoted: List[str],
) -> Optional[Dict[str, Any]]:
    qid = str(raw.get("question_id") or "").strip()
    text = str(raw.get("text") or "").strip()
    kind = str(raw.get("kind") or "").strip()
    role = str(raw.get("role") or "").strip()
    tier = str(raw.get("tier") or "A_MAIN").strip()
    route_effect = str(raw.get("route_effect") or "full").strip()
    if not qid or not text:
        rejected.append(f"问题缺少 question_id 或正文，已拒绝：{qid or '空'}")
        return None
    if kind not in _ALLOWED_KINDS:
        rejected.append(f"问题 kind 非法，已拒绝：{qid}（{kind}）")
        return None
    if role not in _ALLOWED_ROLES:
        rejected.append(f"问题 role 非法，已拒绝：{qid}（{role}）")
        return None
    if tier not in _ALLOWED_TIERS:
        rejected.append(f"问题 tier 非法，已拒绝：{qid}（{tier}）")
        return None
    if route_effect not in _ALLOWED_ROUTE_EFFECTS:
        route_effect = "full"
        demoted.append(f"route_effect 非法，已置 full：{qid}")
    if role != "fast_track":
        route_effect = "full"

    options: List[Dict[str, Any]] = []
    seen_options: set[str] = set()
    for opt in raw.get("options") or []:
        if not isinstance(opt, dict):
            rejected.append(f"问题选项不是对象，已拒绝：{qid}")
            continue
        oid = str(opt.get("option_id") or "").strip()
        label = str(opt.get("label") or "").strip()
        if not oid or not label or oid in seen_options:
            rejected.append(f"问题选项缺失或重复，已拒绝：{qid}/{oid or '空'}")
            continue
        if kind == "text":
            rejected.append(f"text 题不应包含选项，已拒绝：{qid}/{oid}")
            continue
        fk = str(opt.get("fact_key") or "").strip()
        fv = str(opt.get("fact_val") or "").strip()
        if not _fact_is_legal(fk, fv):
            rejected.append(f"问题选项未登记或取值越界，已拒绝：{fk} = {fv}")
            continue
        seen_options.add(oid)
        options.append({"option_id": oid, "label": label, "fact_key": fk, "fact_val": fv})

    if kind != "text" and not options:
        rejected.append(f"问题没有任何合法选项，已拒绝：{qid}")
        return None
    if role == "fast_track" and len(options) < 2:
        rejected.append(f"fast_track 有效选项少于 2 个，已拒绝：{qid}")
        return None

    visible = raw.get("visible_when")
    visible_when = None
    if visible is not None:
        if role == "safety":
            demoted.append(f"safety 问题不得被隐藏，已移除 visible_when：{qid}")
        elif isinstance(visible, dict) and str(visible.get("question_id") or "").strip() and isinstance(visible.get("option_ids"), list):
            visible_when = {
                "question_id": str(visible["question_id"]).strip(),
                "option_ids": [str(x) for x in visible["option_ids"] if str(x).strip()],
            }
            if not visible_when["option_ids"]:
                visible_when = None
                demoted.append(f"visible_when 缺少 option_ids，已移除：{qid}")
        else:
            demoted.append(f"visible_when 形状非法，已移除：{qid}")

    required = bool(raw.get("required", False))
    if required and role != "safety":
        required = False
        demoted.append(f"医学问题不得强制回答，已置 required=false：{qid}")

    weight = raw.get("weight", 50)
    try:
        weight = int(weight)
    except (TypeError, ValueError):
        weight = 50
        demoted.append(f"weight 非法，已置 50：{qid}")

    return {
        "question_id": qid,
        "kind": kind,
        "role": role,
        "tier": tier,
        "text": text,
        "reason": str(raw.get("reason") or "").strip(),
        "weight": weight,
        "route_effect": route_effect,
        "evidence_ref": raw.get("evidence_ref"),
        "options": options,
        "allow_unknown": bool(raw.get("allow_unknown", True)),
        "allow_unobserved": bool(raw.get("allow_unobserved", True)),
        "required": required,
        "visible_when": visible_when,
    }


def _questions_from_cards(cards: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for card in cards:
        out.append({
            "question_id": f"ft:{card.get('archetype_id') or 'card'}",
            "kind": "single_choice",
            "role": "fast_track",
            "tier": card.get("tier") or "A_MAIN",
            "text": card.get("question") or "当前更接近哪一种？",
            "reason": "用于选择后续采集路径，不代表最终辨证",
            "weight": card.get("weight") or 50,
            "route_effect": "verify",
            "evidence_ref": card.get("evidence_ref"),
            "options": card.get("options") or [],
            "allow_unknown": True,
            "allow_unobserved": True,
            "required": False,
            "visible_when": None,
        })
    return out


def _sanitize_questions(
    raw: Dict[str, Any], cards: List[Dict[str, Any]], rejected: List[str], demoted: List[str],
) -> List[Dict[str, Any]]:
    """统一问集净化：模型问题优先，速决卡仅补充缺失的 fast_track。"""
    items = raw.get("questions")
    source = items if isinstance(items, list) else []
    clean: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for item in source:
        if not isinstance(item, dict):
            rejected.append("questions 条目不是对象，已拒绝")
            continue
        q = _clean_question(item, rejected, demoted)
        if q is None:
            continue
        if q["question_id"] in seen:
            rejected.append(f"question_id 重复，已拒绝：{q['question_id']}")
            continue
        seen.add(q["question_id"])
        clean.append(q)

    # 速决卡兼容投影：仅当 questions 的 fast_track 不足两张时补充，且按内容去重，
    # 避免模型同时输出 questions 与 archetypes 时出现同一问题两遍。
    existing_fast = [q for q in clean if q["role"] == "fast_track"]
    signatures = {
        (q["text"].strip(), tuple(sorted((o["fact_key"], o["fact_val"]) for o in q["options"])))
        for q in clean
    }
    for q in _questions_from_cards(cards):
        if len(existing_fast) >= 2:
            break
        sig = (q["text"].strip(), tuple(sorted((o["fact_key"], o["fact_val"]) for o in q["options"])))
        if q["question_id"] in seen or sig in signatures:
            continue
        clean.append(q)
        seen.add(q["question_id"])
        signatures.add(sig)
        existing_fast.append(q)

    by_id = {q["question_id"]: q for q in clean}
    for q in clean:
        vw = q.get("visible_when")
        if not vw:
            continue
        parent = by_id.get(vw["question_id"])
        if parent is None:
            demoted.append(f"visible_when 父问题不存在，已移除：{q['question_id']}")
            q["visible_when"] = None
            continue
        legal_ids = {o["option_id"] for o in parent.get("options") or []}
        if not set(vw["option_ids"]).issubset(legal_ids):
            demoted.append(f"visible_when 引用不存在选项，已移除：{q['question_id']}")
            q["visible_when"] = None

    # 循环检测（visible_when 图必须无环）
    for start in by_id:
        seen_chain: set[str] = set()
        cur = start
        while cur in by_id:
            if cur in seen_chain:
                demoted.append(f"visible_when 存在循环，已断开：{start}")
                by_id[start]["visible_when"] = None
                break
            seen_chain.add(cur)
            vw = by_id[cur].get("visible_when")
            cur = vw["question_id"] if vw else None
    return clean


def _version_stamps() -> Dict[str, str]:
    """六层上下文的版本戳（ADR-006 追踪用）。"""
    cfg = config_manager.config.prompts
    return {
        "substrate_version": cfg.substrate_version,
        "role_prompt_version": cfg.role_prompt_version,
        "task_prompt_version": cfg.task_prompt_version,
        "output_schema_version": cfg.output_schema_version,
        "fact_projection_version": cfg.fact_projection_version,
    }


def _fact_is_legal(fact_key: str, fact_val: str) -> bool:
    """事实键必须已登记，且取值落在允许集合内。"""
    if not registry.is_registered(fact_key):
        return False
    try:
        registry.validate(fact_key, fact_val)
    except Exception:  # noqa: BLE001 - FactKeyViolation 及其子类
        return False
    return True


def _sanitize_assembly(raw: Dict[str, Any]) -> Tuple[Dict[str, Any], List[str], List[str]]:
    """对 LLM 输出执行五项校验的后处理，返回（净化结果 / 被拒项 / 被降级项）。

    硬约束（SPEC §4.4）：
    1. 方向提示必须携带待核验语义 —— 缺失则**补标记**（确定性护栏，非篡改结论）；
    2. `resolved` 无患者原话佐证 → 降级为 `unclear`（不得由模型推断「未提及即已消失」）；
    3. 未登记 fact_key 或越界取值 → **拒绝**该项并如实登记；
    4. tier 非法 → 拒绝该卡并如实登记；
    5. 患者字段双重断言（结构 + 实体 + 可执行串）→ 任一命中即整体拒绝。
    """
    rejected: List[str] = []
    demoted: List[str] = []

    # 关系判定必须是契约枚举；模型自造值一律降级为 insufficient（不得静默采用）
    relation = str(raw.get("anchor_relation") or "").strip()
    if relation not in ANCHOR_RELATIONS:
        demoted.append(f"anchor_relation 非法（{relation or '空'}），已降级为 insufficient")
        raw["anchor_relation"] = "insufficient"

    context = dict(raw.get("current_clinical_context") or {})
    hint = str(context.get("clinical_direction_hint") or "").strip()
    if hint and not any(m in hint for m in _PENDING_MARKERS):
        context["clinical_direction_hint"] = f"{hint}（待四诊核验）"
        demoted.append(f"方向提示缺少待核验语义，已补标记：{hint}")
    elif not hint:
        context["clinical_direction_hint"] = "方向待四诊核验"
        demoted.append("方向提示为空，已置为「方向待四诊核验」")
    raw["current_clinical_context"] = context

    # --- 候选事实净化 ---
    clean_facts: List[Dict[str, Any]] = []
    for item in raw.get("candidate_facts") or []:
        fk = str(item.get("fact_key") or "").strip()
        fv = str(item.get("fact_val") or "").strip()
        cls = str(item.get("candidate_class") or "").strip()
        snippet = str(item.get("evidence_snippet") or "").strip()
        if not _fact_is_legal(fk, fv):
            rejected.append(f"候选事实未登记或取值越界，已拒绝：{fk} = {fv}")
            continue
        if cls not in ("present", "resolved", "unclear"):
            rejected.append(f"候选事实类别非法，已拒绝：{fk}（{cls}）")
            continue
        if cls == "resolved" and not snippet:
            cls = "unclear"
            demoted.append(f"resolved 类无患者原话佐证，已降级为 unclear：{fk} = {fv}")
        clean_facts.append({
            "fact_key": fk, "fact_val": fv, "candidate_class": cls, "evidence_snippet": snippet,
        })
    raw["candidate_facts"] = clean_facts

    # --- 速决卡净化 ---
    clean_cards: List[Dict[str, Any]] = []
    for card in raw.get("archetypes") or []:
        tier = str(card.get("tier") or "").strip()
        if tier not in _ALLOWED_TIERS:
            rejected.append(f"速决卡 tier 非法，已拒绝整卡：{card.get('archetype_id')}（{tier}）")
            continue
        clean_options: List[Dict[str, Any]] = []
        for opt in card.get("options") or []:
            fk = str(opt.get("fact_key") or "").strip()
            fv = str(opt.get("fact_val") or "").strip()
            if not _fact_is_legal(fk, fv):
                rejected.append(f"速决卡选项未登记或取值越界，已拒绝：{fk} = {fv}")
                continue
            clean_options.append({
                "option_id": str(opt.get("option_id") or "").strip(),
                "label": str(opt.get("label") or "").strip(),
                "fact_key": fk,
                "fact_val": fv,
            })
        if len(clean_options) < 2:
            rejected.append(
                f"速决卡有效选项少于 2 个（无法构成有效分流），已拒绝整卡：{card.get('archetype_id')}"
            )
            continue
        clean_cards.append({
            "archetype_id": str(card.get("archetype_id") or "").strip(),
            "question": str(card.get("question") or "").strip(),
            "options": clean_options,
            "tier": tier,
            "weight": int(card.get("weight") or 50),
            "evidence_ref": card.get("evidence_ref"),
        })
    raw["archetypes"] = clean_cards
    raw["questions"] = _sanitize_questions(raw, clean_cards, rejected, demoted)

    return raw, rejected, demoted


def _from_static_asset(asset: Dict[str, Any]) -> Dict[str, Any]:
    """把版本化规则资产投影为 UIAssemblyResult 形状（路径 A，不调用 LLM）。"""
    cards: List[Dict[str, Any]] = []
    for arch in asset.get("archetypes") or []:
        options = []
        for cf in arch.get("candidate_facts") or []:
            fk = str(cf.get("fact_key") or "").strip()
            fv = str(cf.get("fact_val") or "").strip()
            if not _fact_is_legal(fk, fv):
                continue
            options.append({"option_id": f"{arch.get('archetype_id')}_{fk}", "label": fv,
                            "fact_key": fk, "fact_val": fv})
        if len(options) < 2:
            continue
        cards.append({
            "archetype_id": arch.get("archetype_id"),
            "question": arch.get("plain_label") or "当前更接近哪一种？",
            "options": options,
            "tier": arch.get("tier") if arch.get("tier") in _ALLOWED_TIERS else "A_MAIN",
            "weight": int(arch.get("weight") or 50),
            "evidence_ref": arch.get("evidence_ref"),
        })

    return {
        "anchor_relation": "consistent",
        "relation_note": "依据已审校的静态规则资产品装配工作面（未调用模型）。",
        "current_clinical_context": {
            "stage_label": asset.get("stage_label") or "按病症标准工作面",
            "primary_focus": asset.get("disease_id") or "",
            "focus_dimensions": [g.get("dimension") for g in asset.get("option_groups") or [] if g.get("dimension")],
            "pruned_dimensions": [],
            "clinical_direction_hint": "方向待四诊核验",
        },
        "archetypes": cards,
        "questions": _questions_from_cards(cards),
        "candidate_facts": [],
        "rule_version": str(asset.get("version")),
        "model_ref": {},
    }


class UISurfaceAssembler:
    """Step 1 → Step 2 工作面装配器。"""

    def __init__(self, gateway=None, rules=None, gate=None, config=None):
        self.gateway = gateway or agent_gateway
        self.rules = rules or rule_asset_service
        self.gate = gate or preflight_gate
        self.config = config or clinical_runtime_config
        # 装配幂等缓存：与编排器 `processed_commands` 分属不同名空间（SPEC §4.12）
        self._idem: Dict[str, Tuple[str, int, Dict[str, Any]]] = {}
        self._inflight: set[str] = set()
        self._flight_lock = threading.Lock()

    # ---------------- 主入口 ----------------

    def assemble(self, payload: Dict[str, Any]) -> AssemblyOutcome:
        violations = _validate_request(payload)
        if violations:
            return AssemblyOutcome(
                RESULT_VALIDATION_FAILED,
                {"reason": "请求参数校验失败", "violations": violations, "assembled": False},
            )

        command_id = str(payload["command_id"])
        request_hash = _request_hash(payload)
        cached = self._idem.get(command_id)
        if cached is not None:
            cached_hash, status, body = cached
            if cached_hash != request_hash:
                return AssemblyOutcome(
                    RESULT_COMMAND_CONFLICT,
                    {"reason": "同一 command_id 的请求载荷已变化，拒绝返回旧结果",
                     "expected_hash": cached_hash, "actual_hash": request_hash, "assembled": False},
                )
            return AssemblyOutcome(body.get("result", RESULT_ASSEMBLED), body, status)

        if not self._claim(command_id):
            return AssemblyOutcome(
                RESULT_ASSEMBLY_IN_PROGRESS,
                {"reason": "同一 command_id 装配正在进行，禁止并发触发第二次模型调用", "assembled": False},
            )
        try:
            return self._assemble_after_validation(payload, command_id, request_hash)
        finally:
            self._release(command_id)

    def _assemble_after_validation(
        self, payload: Dict[str, Any], command_id: str, request_hash: str,
    ) -> AssemblyOutcome:
        chief = str(payload.get("chief_complaint") or "").strip()
        disease_id = payload.get("disease_id")
        disease_id = str(disease_id).strip() if disease_id else None
        disease_label = str(payload.get("disease_label") or "").strip()

        # ---- 第一步：前门守门（SPEC §4.13）----
        gate = self.gate.evaluate(chief_complaint=chief, facts={"菜单初步意图": disease_label or ""},
                                  context_hint="reality")
        if gate.is_hard_stop:
            return self._remember(command_id, request_hash, AssemblyOutcome(
                RESULT_EMERGENCY_STOP,
                {"reason": gate.message, "violations": gate.violations,
                 "context_type": gate.context_type, "assembled": False},
            ))
        if gate.requires_clarification:
            return self._remember(command_id, request_hash, AssemblyOutcome(
                RESULT_REQUIRES_CLARIFICATION,
                {"reason": gate.message, "violations": gate.violations,
                 "context_type": gate.context_type,
                 "clarification_prompt": gate.clarification_prompt, "assembled": False},
            ))

        # ---- 第二步：路径判定（SPEC §4.3）----
        if not chief and not disease_id:
            return AssemblyOutcome(
                RESULT_VALIDATION_FAILED,
                {"reason": "菜单锚点与患者自述至少需要提供其一", "violations": ["disease_id 与 chief_complaint 同时为空"]},
            )

        generation_id = str(uuid.uuid4())
        stamps = _version_stamps()

        if chief:
            # 路径 B：LLM 联合装配（有自述即走 B，不以菜单命中截断）
            outcome = self._assemble_jit(chief, disease_label, payload, generation_id, stamps)
        else:
            # 路径 A：静态规则资产
            outcome = self._assemble_static(disease_id, generation_id, stamps)

        return self._remember(command_id, request_hash, outcome)

    # ---------------- 路径 A ----------------

    def _assemble_static(self, disease_id: str, generation_id: str, stamps: Dict[str, str]) -> AssemblyOutcome:
        try:
            asset = self.rules.get_active_rule_asset(disease_id)
        except Exception as e:  # noqa: BLE001 - 依赖不可达必须显式失败，不得当「未命中」
            return AssemblyOutcome(
                RESULT_PERSISTENCE_FAILED,
                {"reason": f"规则资产存储不可达，拒绝按未命中处理：{e}",
                 "disease_id": disease_id, "assembled": False},
            )
        if asset is None:
            return AssemblyOutcome(
                RESULT_RULE_NOT_FOUND,
                {
                    "reason": f"病症 [{disease_id}] 暂无已审校（active）的静态规则资产；"
                              f"批量蒸馏静态规则资产为独立工作包，禁止以硬编码卡冒充命中",
                    "disease_id": disease_id,
                    "fallback": "standard_four_diagnostics",
                    "assembled": False,
                },
            )
        assembly = _from_static_asset(asset)
        guard_violations = guard.scan(assembly)
        if guard_violations:
            return AssemblyOutcome(
                RESULT_MODEL_FAILED,
                {"reason": "规则资产未通过患者字段双重断言，拒绝返回", "violations": guard_violations},
            )
        return AssemblyOutcome(RESULT_ASSEMBLED, {
            "generation_id": generation_id,
            "path": PATH_STATIC,
            "assembly": assembly,
            "rejected": [],
            "demoted": [],
            "config_versions": stamps,
            "assembled": True,
        })

    # ---------------- 路径 B ----------------

    def _assemble_jit(self, chief: str, disease_label: str, payload: Dict[str, Any],
                      generation_id: str, stamps: Dict[str, str]) -> AssemblyOutcome:
        whitelist = sorted(registry.four_diagnosis_keys())
        try:
            raw = self.gateway.run_ui_assembly(
                chief_complaint=chief,
                disease_label=disease_label,
                patient_profile=payload.get("patient_profile") or {},
                encounter_type=str(payload.get("encounter_type") or "first_visit"),
                fact_key_whitelist=whitelist,
                invocation_id=f"asm-{generation_id}",
                channel=ChannelType.WORKBENCH.value,
            )
        except ModelSeatFailure as e:
            return AssemblyOutcome(
                RESULT_MODEL_FAILED,
                {"seat": e.seat, "category": e.category, "reason": e.reason, "assembled": False},
            )

        raw = dict(raw)
        raw.setdefault("rule_version", f"jit:{stamps['output_schema_version']}")
        assembly, rejected, demoted = _sanitize_assembly(raw)

        guard_violations = guard.scan(assembly)
        if guard_violations:
            return AssemblyOutcome(
                RESULT_MODEL_FAILED,
                {"seat": "ui_agent", "category": "guard_violation",
                 "reason": "装配结果未通过患者字段双重断言，拒绝返回",
                 "violations": guard_violations, "assembled": False},
            )

        if not assembly.get("questions") and not assembly.get("archetypes"):
            return AssemblyOutcome(
                RESULT_MODEL_FAILED,
                {"seat": "ui_agent", "category": "empty_surface",
                 "reason": "模型未产出任何合法问集，拒绝返回空工作面（不伪造速决卡）",
                 "rejected": rejected, "assembled": False},
            )

        return AssemblyOutcome(RESULT_ASSEMBLED, {
            "generation_id": generation_id,
            "path": PATH_JIT,
            "assembly": assembly,
            "rejected": rejected,
            "demoted": demoted,
            "config_versions": stamps,
            "invocation_id": assembly.pop("invocation_id", None) or raw.get("invocation_id"),
            "assembled": True,
        })

    # ---------------- 幂等 ----------------

    def _remember(self, command_id: str, request_hash: str, outcome: AssemblyOutcome) -> AssemblyOutcome:
        body = dict(outcome.body)
        body["schema_version"] = "ui_assembly.v2"
        body["request_hash"] = request_hash
        outcome.body = body
        status, response_body = outcome.to_response()
        self._idem[command_id] = (request_hash, status, response_body)
        return outcome

    def _claim(self, command_id: str) -> bool:
        with self._flight_lock:
            if command_id in self._inflight:
                return False
            self._inflight.add(command_id)
            return True

    def _release(self, command_id: str) -> None:
        with self._flight_lock:
            self._inflight.discard(command_id)


ui_surface_assembler = UISurfaceAssembler()
