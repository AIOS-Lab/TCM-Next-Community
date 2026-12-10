"""core.decision_normalizer

三链统一审验决定归一器（本工程SPEC §8.2 / §8.4 / ADR-007 D4, D4a, D4b, D5 / 2026-09-23 三色与反问 SPEC）。

三大业务链路（intake_flow、chat/pipeline、adjust_service）统一复用本归一器，
消除各链路散落 fallback 与默认 pass 初值。

核心铁律：
1. 终包对外 decision 仅 pass / low_confidence / hard_stop；
   retry 仅作为首轮内部过渡或 raw_decision 存在。
2. 标头 band（green / amber / red）受服务端真值表严格约束，模型候选标头不可覆盖权威计算。
3. pass 却含有未解决 correction/hard 属于契约失败，显式抛错，绝不拿 pass 兜底。
4. 绿标必须有非空 opinion；黄、红标必须同时有非空 classical_note 与 modern_note。
5. 仅红标允许 challenge，绿、黄的非空 challenge 必须被服务端丢弃并记录告警。
6. 归一规则受 `config/prompts/review-policy.json` 驱动。
"""

from __future__ import annotations

import re
import math
from typing import Any, Dict, Iterable, List, Mapping, Optional, Tuple

from app.core.prompt_bundle import load_bundle
from app.domain.enums import ConfidenceDisplay, Decision


class DecisionNormalizationError(Exception):
    """审验决定归一失败：违反输出契约或包含不可调和的矛盾。"""
    pass


def normalize_herb_item(herb: Mapping[str, Any], weights_and_measures: Mapping[str, Any],
                        traditional_units: Mapping[str, Any]) -> Dict[str, Any]:
    """按调用方冻结的配置计算单味药；不信任模型提供的折算结果。"""
    result = dict(herb)
    if not isinstance(result.get("name"), str) or not result["name"].strip():
        raise ValueError("药味名称不能为空")
    processing = result.get("processing")
    if processing is not None and (not isinstance(processing, str) or not processing.strip()):
        raise ValueError("炮制规格必须为非空文字或 null")
    original = result.get("dose_original")
    if original is None or (isinstance(original, Mapping) and original.get("value") is None and original.get("unit") is None and (result.get("conversion") or {}).get("status") == "legacy_unknown"):
        gram = result.get("dose_gram")
        if gram is not None and (isinstance(gram, bool) or not isinstance(gram, (int, float)) or not math.isfinite(gram) or gram <= 0):
            raise ValueError("克重必须为正有限数")
        result["dose_original"] = {"raw_quantity_text": (original or {}).get("raw_quantity_text") or result.pop("dose_han", None), "value": None, "unit": None}
        result["conversion"] = {"status": "legacy_unknown", "basis": None, "rule_version": None, "source": None}
        result.setdefault("processing", None)
        return result
    if not isinstance(original, Mapping):
        raise ValueError("原始数量格式错误")
    original = {k: original.get(k) for k in ("raw_quantity_text", "value", "unit")}
    value, unit = original["value"], original["unit"]
    if value is not None and (isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0):
        raise ValueError("原始数量必须为正有限数")
    result["dose_original"] = original
    result.setdefault("processing", None)
    result.pop("dose_han", None)
    version = traditional_units.get("version")
    conversion = {"status": "preserved_raw", "basis": "缺少适用规则", "rule_version": version, "source": None}
    gram = None
    if value is not None and unit in ("g", "克"):
        gram = float(value)
        conversion = {"status": "native_gram", "basis": None, "rule_version": None, "source": "原建议"}
    elif value is not None and unit in ("两", "钱"):
        key = "liang_to_gram" if unit == "两" else "qian_to_gram"
        factor = weights_and_measures.get(key)
        if isinstance(factor, bool) or not isinstance(factor, (int, float)) or not math.isfinite(factor) or factor <= 0 or not version:
            raise ValueError("生效计量配置无效")
        gram = value * factor
        conversion = {"status": "converted", "basis": f"项目一{unit}{factor:g}克", "rule_version": version, "source": f"weights_and_measures.{key}"}
    elif value is not None and unit:
        matches = []
        for rule in traditional_units.get("rules", []):
            applicability = rule.get("applicability") or {}
            if rule.get("enabled") is True and rule.get("unit") == unit and all(
                applicability.get(k) is None or applicability[k] == result.get("name" if k == "herb" else k)
                for k in ("herb", "form", "text_source")
            ):
                matches.append(rule)
        if len(matches) > 1:
            conversion["basis"] = "适用规则存在歧义"
        elif matches:
            rule = matches[0]
            factor = rule.get("grams_per_unit")
            if (isinstance(factor, bool) or not isinstance(factor, (int, float)) or not math.isfinite(factor) or factor <= 0
                    or not all(rule.get(k) for k in ("basis", "source", "rule_version"))):
                raise ValueError("适用计量规则无效")
            gram = value * factor
            conversion = {"status": "converted", "basis": rule["basis"], "rule_version": rule["rule_version"], "source": rule["source"]}
    if gram is not None and (not math.isfinite(gram) or gram <= 0):
        raise ValueError("折算克重必须为有限数")
    result["dose_gram"] = gram
    result["conversion"] = conversion
    return result


CRITICAL_KIND_SYNONYMS: Dict[str, Tuple[str, ...]] = {
    "dose_unit": ("dose_unit", "剂量", "单位"),
    "compatibility": ("compatibility", "配伍", "反畏"),
    "toxicity": ("toxicity", "毒性", "有毒"),
    "missing_condition": ("missing_condition", "条件", "人群", "炮制", "禁忌"),
}

SUBSTITUTE_PRESCRIPTION_KEYWORDS = (
    "改用", "改服", "换用", "换为", "换成", "替代方", "重开", "拟改", "新方", "处方如下", "药味如下", "药用"
)
DOSE_UNIT_PATTERN = re.compile(r"\d+\s*(?:g|克|两|钱|升|分)", re.IGNORECASE)


def validate_challenge_reply(reply: Any) -> bool:
    """校验推理席红标反问答复的格式与越界（SPEC §6.1 / §12.1）。

    只允许阐述立场（maintain/narrow/unable）与收窄/补证说明；
    不得包含完整药味清单、剂量清单或可直接执行的替代处方。
    若包含上述越界内容，返回 False。

    注意：本函数只判「格式与越界是否合法」，不判「解释是否成立」。
    「解释是否成立」由 `evaluate_challenge_reply` 依事实与依据核验后判定。
    """
    return _challenge_reply_format_error(reply) is None


def _challenge_reply_format_error(reply: Any) -> Optional[str]:
    """返回答复的格式/越界错误说明；合法时返回 None。"""
    if not reply:
        return "反问答复为空"
    if hasattr(reply, "model_dump"):
        data = reply.model_dump()
    elif isinstance(reply, Mapping):
        data = dict(reply)
    else:
        return "反问答复结构非法，无法解析"

    stance = data.get("stance")
    if stance not in ("maintain", "narrow", "unable"):
        return f"反问答复立场非法: {stance}"

    rationale = str(data.get("rationale") or "").strip()
    if not rationale:
        return "反问答复缺少理由"

    proposed = data.get("proposed_changes") or []
    if not isinstance(proposed, list):
        return "proposed_changes 必须是列表"

    for item in proposed:
        text = str(item).strip()
        if any(kw in text for kw in SUBSTITUTE_PRESCRIPTION_KEYWORDS):
            return "反问答复越界：给出替代处方"
        if DOSE_UNIT_PATTERN.search(text):
            return "反问答复越界：给出剂量清单"
        if re.search(r"[^\n]{1,6}(?:汤|散|饮|丸)\s*(?:加减|加味|合方)", text):
            return "反问答复越界：给出方名化裁定义"
    return None


def evaluate_challenge_reply(
    reply: Any,
    *,
    declared_fact_keys: Optional[Iterable[str]] = None,
    declared_evidence_refs: Optional[Iterable[str]] = None,
) -> Tuple[str, str]:
    """判定反问答复结果，返回 `(challenge_result, 判定理由)`（SPEC §5.3 / §12.1）。

    铁律：反问答复只是待核验的解释，不得仅凭「有答复」判为成立。
    判定顺序（先严后宽）：

    1. `unavailable`：模型失败、超时或没有任何答复；
    2. `invalid`：格式非法、越界给出替代方，或引用了不存在的患者事实/依据（幻觉）；
    3. `insufficient`：形式合法但未给出任何可核验引用，或收窄立场未说明收窄条件，
       或推理席自述无法维持当前候选（当前候选因此失去依据）；
    4. `supported`：形式合法、全部引用均可核验，且至少一项引用可核验。
    """
    if not reply:
        return "unavailable", "未收到反问答复或模型席位失败"

    format_error = _challenge_reply_format_error(reply)
    if format_error:
        return "invalid", format_error

    data = reply.model_dump() if hasattr(reply, "model_dump") else dict(reply)
    stance = str(data.get("stance") or "")
    fact_refs = [str(x).strip() for x in (data.get("fact_refs") or []) if str(x).strip()]
    evidence_refs = [str(x).strip() for x in (data.get("evidence_refs") or []) if str(x).strip()]

    # 引用不存在的患者事实属幻觉，直接判无效，绝不作为解释成立
    if fact_refs:
        if declared_fact_keys is None:
            return "insufficient", "无法核验答复所引用的患者事实：调用方未提供已确认事实基准"
        known_facts = set(declared_fact_keys)
        unknown_refs = [r for r in fact_refs if r not in known_facts]
        if unknown_refs:
            return "invalid", f"反问答复引用了不存在的患者事实: {', '.join(unknown_refs[:3])}"

    if evidence_refs:
        if declared_evidence_refs is None:
            return "insufficient", "无法核验答复所引用的依据：调用方未提供可用依据基准"
        known_evidence = set(declared_evidence_refs)
        unknown_ev = [r for r in evidence_refs if r not in known_evidence]
        if unknown_ev:
            return "invalid", f"反问答复引用了不可核验的依据: {', '.join(unknown_ev[:3])}"

    if stance == "unable":
        return "insufficient", "推理席自述无法维持当前候选，当前候选失去依据"

    proposed = [str(x).strip() for x in (data.get("proposed_changes") or []) if str(x).strip()]
    if stance == "narrow" and not proposed:
        return "insufficient", "收窄立场未说明收窄条件或需补证事实"

    if not fact_refs and not evidence_refs:
        return "insufficient", "答复未给出任何可核验的患者事实或依据引用"

    return "supported", "答复引用的患者事实与依据均可核验"


def _resolve_review_pointer(document, pointer):
    if not isinstance(pointer, str) or not pointer.startswith('/'):
        raise ValueError('引用必须为 JSON Pointer')
    current = document
    for token in pointer[1:].split('/'):
        if isinstance(current, Mapping) and current.get('state', current.get('status')) in (
                'unknown', 'unconfirmed', 'unobserved', 'candidate'):
            raise ValueError('引用所属资料尚未确认')
        if re.search(r'~(?![01])', token):
            raise ValueError('引用转义非法')
        token = token.replace('~1', '/').replace('~0', '~')
        if isinstance(current, list):
            if not re.fullmatch(r'0|[1-9][0-9]*', token):
                raise ValueError('数组位置非法')
            current = current[int(token)]
        else:
            current = current[token]
    return current


def _review_basis_value(ref, context):
    if not isinstance(ref, str):
        raise ValueError('依据引用非法')
    source, separator, pointer = ref.partition(':')
    if separator and source in ('facts', 'candidate', 'rules'):
        value = _resolve_review_pointer(context.get(source, {}), pointer)
    elif ref in context.get('facts', {}):
        value = context['facts'][ref]
    else:
        items = (context.get('evidence') or {}).get('items') or []
        value = next((item for item in items if (item.get('evidence_id') or item.get('id')) == ref
                      and (item.get('verification') == 'verified' or item.get('exact_read') is True)
                      and item.get('content')), None)
    if value is None or value == '' or value == []:
        raise ValueError('依据不可回读')
    if isinstance(value, dict) and value.get('state', value.get('status')) in (
            'unknown', 'unconfirmed', 'unobserved', 'candidate'):
        raise ValueError('依据尚未确认')
    return value


def _verified_workbench_correction(issue, context):
    if issue.get('severity') != 'correction':
        return False
    impact = issue.get('material_impact')
    if not isinstance(impact, Mapping):
        return False
    reason = str(impact.get('reason') or '').strip()
    if not reason or not re.search(r'方|药|剂量|克数|克重|折算|安全|禁忌|过敏|炮制|煎服|毒性', reason):
        return False
    if not isinstance(issue.get('correction_request'), str) or not issue['correction_request'].strip():
        return False
    field, kind = impact.get('field'), impact.get('kind')
    patterns = {
        'formula_choice': r'/(?:prescription_name|herbs(?:/\d+(?:/name)?)?|treatment_principle|follow_up_branch|plan_action)',
        'dose': r'/(?:suggested_doses|herbs/\d+/(?:dose_gram|dose_original(?:/\w+)?))',
        'safety_condition': r'/(?:decoction_instructions|herbs/\d+/(?:name|processing|decoction_method)|contraindications|safety_conditions(?:/\w+)?)',
    }
    if kind not in patterns or not isinstance(field, str) or not re.fullmatch(patterns[kind], field):
        return False
    refs = issue.get('basis_refs')
    if not isinstance(refs, list) or not refs:
        return False
    if all(isinstance(ref, str) and ref.startswith('candidate:') for ref in refs):
        locations = {ref.partition(':')[2] for ref in refs}
        if issue.get('kind') != 'internal_conflict' or len(locations) < 2:
            return False
    try:
        _resolve_review_pointer(context['candidate'], issue.get('target'))
        _resolve_review_pointer(context['candidate'], field)
        for ref in refs:
            _review_basis_value(ref, context)
    except (KeyError, IndexError, TypeError, ValueError):
        return False
    return True


def normalize_review_verdict(
    review: Mapping[str, Any],
    *,
    round_no: int = 1,
    hard_rule_hit: bool = False,
    hard_rule_reason: str = "",
    workbench_context: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    """对原始审验结果进行规范化归一，计算有效决定 effective decision 与标头 band。"""
    if workbench_context is not None:
        for field in ('decision', 'opinion', 'issues', 'unchecked'):
            if field not in review or (field in ('decision', 'opinion') and not str(review[field] or '').strip()):
                raise DecisionNormalizationError(f'工作台审核缺少必要产物: {field}')
        if not isinstance(review['issues'], list) or not isinstance(review['unchecked'], list):
            raise DecisionNormalizationError('工作台审核问题及未核验项必须为列表')
    raw_dec = review.get("decision")
    if hasattr(raw_dec, "value"):
        raw_decision_str = str(raw_dec.value).lower().strip()
    else:
        raw_decision_str = str(raw_dec or "").lower().strip()

    if not raw_decision_str:
        raise DecisionNormalizationError("审验结果缺少 decision 字段，严禁静默兜底为 pass")

    # 加载审验策略配置（若不可用则用默认门禁）
    try:
        policy = load_bundle().review_policy
    except Exception:
        policy = {
            "max_corrections": 1,
            "critical_unchecked_kinds": ["dose_unit", "compatibility", "toxicity", "missing_condition"],
        }
    critical_kinds = tuple(policy.get("critical_unchecked_kinds") or [])

    issues_raw = list(review.get("issues") or [])
    unchecked_raw = list(review.get("unchecked") or [])

    # 分离不同严重级别
    correction_issues: List[Dict[str, Any]] = []
    hard_issues: List[Dict[str, Any]] = []
    warning_issues: List[Dict[str, Any]] = []

    for item in issues_raw:
        d = item if isinstance(item, dict) else (item.model_dump() if hasattr(item, "model_dump") else {})
        sev = str(d.get("severity") or "").lower()
        if sev == "hard":
            hard_issues.append(d)
        elif sev == "correction":
            correction_issues.append(d)
        else:
            warning_issues.append(d)

    if workbench_context is not None:
        rejected = [issue for issue in correction_issues
                    if not _verified_workbench_correction(issue, workbench_context)]
        correction_issues = [issue for issue in correction_issues if issue not in rejected]
        warning_issues.extend(rejected)
        for issue in rejected:
            for ref in issue.get('basis_refs') or []:
                try:
                    _review_basis_value(ref, workbench_context)
                except (KeyError, IndexError, TypeError, ValueError):
                    unchecked_raw.append({'dimension': issue.get('kind') or 'missing_condition',
                                          'reason': '未核验：纠正主张的依据不可回读或资料尚未确认，请核对后保留风险。'})
                    break
        verified_hard = []
        for issue in hard_issues:
            try:
                if issue.get('kind') == 'compatibility':
                    raise ValueError('常规反畏不构成硬门')
                has_concrete_candidate_hazard = (
                    issue.get('kind') in ('dose_unit', 'toxicity', 'internal_conflict')
                    and bool(str(issue.get('target') or '').strip())
                    and bool(str(issue.get('description') or '').strip())
                )
                if issue.get('basis_refs'):
                    for ref in issue['basis_refs']:
                        _review_basis_value(ref, workbench_context)
                    verified_hard.append(issue)
                elif has_concrete_candidate_hazard:
                    # 社区版允许审核席针对候选本身明确可定位的剂量超量、毒性或内部冲突行使硬拦截，
                    # 不因缺少外部知识库条文 ID 而吞掉审核裁决。
                    verified_hard.append(issue)
                else:
                    raise ValueError('缺少可核验硬依据')
            except (KeyError, IndexError, TypeError, ValueError):
                warning_issues.append(issue)
        hard_issues = verified_hard
        if raw_decision_str == Decision.PASS.value and any(
                str((item if isinstance(item, dict) else item.model_dump()).get('severity'))
                in ('correction', 'hard') for item in issues_raw):
            raise DecisionNormalizationError('审验输出契约失败：pass 包含 correction/hard，严禁用 pass 兜底')

    # 识别关键未核验维度（支持枚举键与其常见中文领域同义词）
    critical_unchecked: List[Dict[str, Any]] = []
    for item in unchecked_raw:
        d = item if isinstance(item, dict) else (item.model_dump() if hasattr(item, "model_dump") else {})
        dim = str(d.get("dimension") or "")
        reason = str(d.get("reason") or "")
        match_any = False
        for k in critical_kinds:
            synonyms = CRITICAL_KIND_SYNONYMS.get(k, (k,))
            if any(syn in dim or syn in reason for syn in synonyms):
                match_any = True
                break
        if match_any:
            critical_unchecked.append(d)

    effective_decision: str
    normalization_reason: str

    # 1. 确定性硬规则命中（最高优先）
    if hard_rule_hit:
        effective_decision = Decision.HARD_STOP.value
        normalization_reason = f"确定性安全硬规则命中: {hard_rule_reason}"

    # 2. 模型主张 hard_stop
    elif raw_decision_str == Decision.HARD_STOP.value:
        has_hard_with_basis = any(
            bool(i.get("basis_refs"))
            or (
                i.get("kind") in ("dose_unit", "toxicity", "internal_conflict")
                and bool(str(i.get("target") or "").strip())
                and bool(str(i.get("description") or "").strip())
            )
            for i in hard_issues
        )
        if has_hard_with_basis or hard_rule_hit:
            effective_decision = Decision.HARD_STOP.value
            normalization_reason = "模型主张硬停止且具备明确硬风险依据"
        else:
            effective_decision = Decision.LOW_CONFIDENCE.value
            normalization_reason = "模型主张硬停止但未提供可核验硬依据，降级为低置信度"

    # 3. retry 逻辑
    elif raw_decision_str == Decision.RETRY.value:
        # 兼容性：若为 v1 遗留调用（未提供 issues 字段但提供了 objections 异议清单），
        # 仍视为有具体异议（SPEC §8.1 兼容条款）
        has_correction = bool(correction_issues or (workbench_context is None and not issues_raw and review.get("objections")))
        if round_no == 1:
            if has_correction:
                effective_decision = Decision.RETRY.value
                normalization_reason = "首轮存在具体可纠正问题，触发唯一一次定向纠错"
            else:
                effective_decision = Decision.LOW_CONFIDENCE.value
                normalization_reason = "首轮审验无具体可纠正问题，不重新辨证，降为低置信度"
        else:
            effective_decision = Decision.LOW_CONFIDENCE.value
            normalization_reason = "第二轮审验后仍有异议，已用尽修正机会，以低置信度保留争议"

    # 4. pass 逻辑
    elif raw_decision_str == Decision.PASS.value:
        if correction_issues or hard_issues:
            raise DecisionNormalizationError(
                f"审验输出契约失败：decision 声明为 pass 却包含未解决的 correction/hard 问题 "
                f"({len(correction_issues) + len(hard_issues)} 项)，严禁用 pass 兜底"
            )
        if critical_unchecked:
            effective_decision = Decision.LOW_CONFIDENCE.value
            normalization_reason = "审验虽无明确冲突，但存在个体用药必需之关键未核验维度"
        else:
            effective_decision = Decision.PASS.value
            normalization_reason = "职责范围内未发现明显问题通过"

    # 5. low_confidence 逻辑
    elif raw_decision_str == Decision.LOW_CONFIDENCE.value:
        effective_decision = Decision.LOW_CONFIDENCE.value
        normalization_reason = "审验判定为低置信度待裁决"

    else:
        raise DecisionNormalizationError(
            f"未知的原始 decision: [{raw_decision_str}]，严禁静默兜底为 pass"
        )

    # ---------------- 标头计算（SPEC §4.2 权威真值表） ----------------
    hard_issues_with_basis = [
        i for i in hard_issues
        if i.get("basis_refs")
        or (
            i.get("kind") in ("dose_unit", "toxicity", "internal_conflict")
            and bool(str(i.get("target") or "").strip())
            and bool(str(i.get("description") or "").strip())
        )
    ]
    raw_band_candidate = str(review.get("band") or "").lower().strip()

    if hard_rule_hit:
        computed_band = "red"
    elif hard_issues_with_basis:
        computed_band = "red"
    elif raw_decision_str == Decision.HARD_STOP.value:
        computed_band = "amber"
    elif correction_issues or critical_unchecked or (not issues_raw and review.get("objections")):
        computed_band = "amber"
    elif warning_issues or bool(review.get("unresolved_conflicts")) or effective_decision in (Decision.RETRY.value, Decision.LOW_CONFIDENCE.value):
        computed_band = "amber"
    elif raw_band_candidate in ("amber", "red"):
        # 无 issue 但模型给出了限制说明或警示标头候选 -> amber（SPEC §4.2 规则 5）
        computed_band = "amber"
    else:
        computed_band = "green"

    # 真值表组合校验与归一化（SPEC §4.2 允许组合）
    # hard_stop 必须 red；retry / low_confidence 禁止 green；pass 禁止 red（除非本地硬门已命中）
    final_band = computed_band
    if effective_decision == Decision.HARD_STOP.value:
        final_band = "red"
    elif effective_decision in (Decision.RETRY.value, Decision.LOW_CONFIDENCE.value):
        if final_band == "green":
            final_band = "amber"
    elif effective_decision == Decision.PASS.value:
        if final_band == "red" and not hard_rule_hit:
            final_band = "amber"

    # ---------------- 意见与双层说明校验（SPEC §3 / §10 兼容策略） ----------------
    raw_opinion = str(review.get("opinion") or "").strip()
    raw_classical_note = str(review.get("classical_note") or "").strip()
    raw_modern_note = str(review.get("modern_note") or "").strip()

    if not raw_opinion:
        raise DecisionNormalizationError("审验结果缺少或方剂意见 (opinion) 为空，严禁静默通过")
    if len(raw_opinion) > 400:
        raw_opinion = raw_opinion[:400]

    if final_band in ("amber", "red"):
        if not raw_classical_note or not raw_modern_note:
            raise DecisionNormalizationError(
                f"审验判定为 [{final_band}] 标，必须同时提供非空的经方层说明 (classical_note) 与现代层约束 (modern_note)"
            )

    # ---------------- 审验动作与候选处置（业务语义权威） ----------------
    # 三类动作的责任边界互斥：
    #   hard_stop：已命中确定性硬风险（本地硬门，或带依据的 hard 问题）——直接停止，不讨论；
    #   retry    ：已确认候选本身明确不合理且可具体定位修正——驳回并要求重新生成；
    #   challenge：候选未被判定违规，但异常超出常识或依据未闭合，需要推理席补充依据——只解释，不改方。
    # issue 级 candidate_disposition 是权威输入之一（SPEC §6.1）：模型可明确表达
    # 「该问题只需提醒」还是「该候选必须重生成」，不再由服务端单方面反推。
    issue_dispositions = [
        str(i.get("candidate_disposition") or "accept")
        for i in correction_issues + hard_issues
    ]
    has_hard_risk = bool(hard_rule_hit or hard_issues_with_basis)
    issue_demands_retry = "retry" in issue_dispositions
    issue_demands_stop = "hard_stop" in issue_dispositions
    raw_challenge = review.get("challenge")

    if has_hard_risk or issue_demands_stop:
        candidate_disposition = "hard_stop"
        review_action = "hard_stop"
        if has_hard_risk:
            effective_decision = Decision.HARD_STOP.value
            final_band = "red"
    elif effective_decision == Decision.HARD_STOP.value:
        # 无硬依据的模型硬停已在上方降级为 low_confidence，此处不再按硬停处置
        candidate_disposition = "accept"
        review_action = "none"
    elif (effective_decision == Decision.RETRY.value and correction_issues) or (
        issue_demands_retry and correction_issues
    ):
        candidate_disposition = "retry"
        review_action = "retry"
    elif (
        raw_challenge
        and str(raw_challenge).strip()
        and not correction_issues
        and (warning_issues or critical_unchecked or review.get("unresolved_conflicts"))
    ):
        # 有异常/提醒或依据未闭合，但未构成硬风险、也没有可具体修正的违规：
        # 由系统代替操作者追问依据，只解释不改方。
        candidate_disposition = "accept"
        review_action = "challenge"
    else:
        candidate_disposition = "accept"
        review_action = "none"
    if workbench_context is not None:
        if not hard_rule_hit and not hard_issues_with_basis:
            if correction_issues and round_no == 1 and raw_decision_str in ('retry', 'low_confidence'):
                effective_decision = 'retry'
                review_action = candidate_disposition = 'retry'
            elif review_action in ('retry', 'hard_stop'):
                review_action, candidate_disposition = 'none', 'accept'
        if round_no != 1 and review_action == 'retry':
            review_action, candidate_disposition = 'none', 'accept'
    if review_action == "retry" and not correction_issues:
        raise DecisionNormalizationError("retry 必须携带至少一个结构化 correction issue")

    # ---------------- 反问保留与答复校验 ----------------
    final_challenge: Optional[str] = None
    challenge_status = str(review.get("challenge_status") or "not_applicable")

    if review_action == "challenge":
        # 反问最多一次，且只有首轮可发起；二轮不得再置 pending 造成界面永久等待（SPEC §5.2）
        if round_no != 1:
            review_action = "none"
            final_challenge = None
            challenge_status = "not_applicable"
            normalization_reason += "；非首轮审核不允许反问，challenge 已由服务端丢弃"
        else:
            final_challenge = str(raw_challenge).strip()[:240]
            if challenge_status == "not_applicable":
                challenge_status = "pending"
    else:
        if raw_challenge and str(raw_challenge).strip():
            if has_hard_risk:
                normalization_reason += "；已命中硬风险，反问被服务端抑制（硬门不得发起反问）"
            elif review_action == "retry":
                normalization_reason += "；已判定明确驳回并重生成，反问被抑制（两类动作互斥）"
            else:
                normalization_reason += "；无异常与提醒事项，challenge 已由服务端丢弃"
        challenge_status = "not_applicable"

    # challenge_reply 校验：格式非法不再抛错中断本次审核，而是判为无效答复并保留原风险。
    # （SPEC §6.1：存在时服务端将其标记为无效答复并按失败处理，不静默通过、也不破坏本次交付。）
    raw_reply = review.get("challenge_reply")
    if raw_reply is not None:
        if not validate_challenge_reply(raw_reply):
            challenge_status = "unavailable"
            raw_reply = None

    # challenge_result 只能由服务端依事实与依据核验后写入；未反问一律为 not_applicable。
    if review_action != "challenge":
        challenge_result = "not_applicable"
    else:
        challenge_result = str(review.get("challenge_result") or "").strip()
        if challenge_result not in ("supported", "insufficient", "invalid", "unavailable"):
            # 反问已发起但尚无答复结论：保持与 challenge_status 一致的待回应语义
            challenge_result = "unavailable" if challenge_status != "replied" else "insufficient"

    # 投影结构化文本
    objections = list(review.get("objections") or [])
    if not objections and (correction_issues or hard_issues):
        objections = [
            f"[{i.get('kind', 'issue')}] {i.get('description', '')}"
            for i in (hard_issues + correction_issues)
        ]

    unresolved = list(review.get("unresolved_conflicts") or [])
    if not unresolved and warning_issues:
        unresolved = [
            f"[{i.get('kind', 'warning')}] {i.get('description', '')}"
            for i in warning_issues
        ]

    # 置信度档位呈现
    if effective_decision == Decision.HARD_STOP.value:
        conf_display = ConfidenceDisplay.HARD_STOP.value
    elif effective_decision in (Decision.RETRY.value, Decision.LOW_CONFIDENCE.value):
        conf_display = ConfidenceDisplay.CONTROVERSIAL.value
    else:  # pass
        conf_display = (
            ConfidenceDisplay.CONTROVERSIAL.value if unresolved else ConfidenceDisplay.PASS.value
        )

    out = dict(review)
    out.update({
        "raw_decision": raw_decision_str,
        "decision": effective_decision,
        "band": final_band,
        "opinion": raw_opinion,
        "classical_note": raw_classical_note,
        "modern_note": raw_modern_note,
        "challenge": final_challenge,
        "review_version": int(review.get("review_version") or round_no or 1),
        "challenge_status": challenge_status,
        "challenge_reply": raw_reply if (challenge_status == "replied" and raw_reply) else None,
        "review_action": review_action,
        "challenge_result": challenge_result,
        "candidate_disposition": candidate_disposition,
        "normalization_reason": normalization_reason,
        "objections": objections,
        "unresolved_conflicts": unresolved,
        "confidence_display": conf_display,
        "issues": [i if isinstance(i, dict) else i.model_dump() for i in issues_raw],
        "unchecked": [u if isinstance(u, dict) else u.model_dump() for u in unchecked_raw],
    })
    return out


def apply_compatibility_alerts(review: Dict[str, Any], alerts: List[Dict[str, Any]]) -> Dict[str, Any]:
    if not alerts:
        return review
    warning = "常规配伍警示：" + "；".join(alert["conflict"] for alert in alerts)
    result = {
        **review,
        "compatibility_alerts": alerts,
        "unresolved_conflicts": [*(review.get("unresolved_conflicts") or []), warning],
    }
    if result.get("decision") == Decision.PASS.value:
        result.update(
            decision=Decision.LOW_CONFIDENCE.value,
            band="amber",
            confidence_display=ConfidenceDisplay.CONTROVERSIAL.value,
            classical_note=result.get("classical_note") or "常规反畏对照命中，需结合本次辨析理法核对。",
            modern_note=result.get("modern_note") or warning,
            normalization_reason="常规配伍警示需知情确认，不构成硬停止",
        )
    return result
