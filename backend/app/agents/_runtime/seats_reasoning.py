import json
import time
import uuid
from typing import Any, Dict, List, Literal, Optional, Type

from pydantic import BaseModel, Field, model_validator, field_validator

from app.agents.llm_client import ILLMClient
from app.agents.provider_adapter import ProviderAdapter
from app.core.context_assembler import context_assembler
from app.core.workbench_observability import record_call
from app.domain.enums import ConfidenceDisplay, Decision

from .schemas_reasoning import *
from .schemas_ui import *
from .invocation import _rt, _run_agent_call


def _normalize_candidate_units(candidate, weights_and_measures, traditional_units):
    """Recalculate supplied candidate herbs using the operation's admitted rules."""
    if candidate is None or weights_and_measures is None or traditional_units is None:
        return candidate
    from app.core.decision_normalizer import normalize_herb_item
    result = dict(candidate)
    if "herbs" in result:
        result["herbs"] = [normalize_herb_item(item, weights_and_measures, traditional_units)
                           for item in result["herbs"]]
    return result


def run_reasoning_agent(
    facts: Dict[str, Any],
    fact_capture: Optional[Dict[str, Any]] = None,
    *,
    task_type: str = "first_visit",
    round_no: int = 1,
    invocation_id: Optional[str] = None,
    client: Optional[ILLMClient] = None,
    channel: str = "",
    collected_keys: Optional[List[str]] = None,
    negative_facts: Optional[Dict[str, str]] = None,
    unknown_facts: Optional[Dict[str, Optional[str]]] = None,
    unobserved_declarations: Optional[List[str]] = None,
    scenario: Optional[str] = None,
    run_id: Optional[str] = None,
    previous_candidate: Optional[Dict[str, Any]] = None,
    current_candidate: Optional[Dict[str, Any]] = None,
    operator_instruction: Optional[str] = None,
    review_feedback: Optional[Dict[str, Any]] = None,
    action: str = "reasoning",
    current_message: Optional[Dict[str, Any]] = None,
    history: Optional[List[Dict[str, Any]]] = None,
    evidence: Optional[Dict[str, Any]] = None,
    weights_and_measures: Optional[Dict[str, Any]] = None,
    traditional_units: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Reasoning Agent：产出候选方案（支持 reasoning、retry_reasoning、adjustment 动作）。

    剂数由模型自适应推导并给出 rationale，严禁硬编码剂数区间。
    返回字典为 stub_llm_client.run_inference 的超集，可被编排链路直接替换。

    - `action="reasoning"`: 常规拟方候选生成。
    - `action="retry_reasoning"`: 定向纠错，必须传入 `previous_candidate` 与 `review_feedback`。
    - `action="adjustment"`: 按操作者确认意见调整，必须传入 `current_candidate` 与 `operator_instruction`。
    """
    inv = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"
    effective_scenario = scenario or task_type
    if effective_scenario not in ("first_visit", "follow_up"):
        raise ValueError(
            f"工作台推理席不支持 scenario=[{effective_scenario}]；自由对话必须调用 run_free_dialogue_reasoning"
        )
    if action not in ("reasoning", "retry_reasoning", "adjustment"):
        raise ValueError(f"推理席不支持 action=[{action}]")
    if effective_scenario == "follow_up":
        schema_model, schema_id = FollowUpReasoningCandidate, "reasoning.follow_up.v1"
    else:
        schema_model, schema_id = InitialReasoningCandidate, "reasoning.first_visit.v1"
    previous_candidate = _normalize_candidate_units(previous_candidate, weights_and_measures, traditional_units)
    current_candidate = _normalize_candidate_units(current_candidate, weights_and_measures, traditional_units)
    data = _rt("_run_agent_call", _run_agent_call)(
        weights_and_measures=weights_and_measures, traditional_units=traditional_units,
        role="reasoning_agent", scenario=effective_scenario, action=action,
        attempt=int(round_no),
        schema_model=schema_model, schema_id=schema_id, model_kind="reasoner",
        client=client, invocation_id=inv, run_id=run_id, channel=channel,
        facts=facts,
        fact_capture=fact_capture,
        collected_keys=collected_keys,
        negative_facts=negative_facts,
        unknown_facts=unknown_facts,
        unobserved_declarations=unobserved_declarations,
        previous_candidate=previous_candidate,
        current_candidate=current_candidate,
        operator_instruction=operator_instruction,
        review_feedback=review_feedback,
        current_message=current_message,
        history=history,
        evidence=evidence,
    )
    data = _normalize_candidate_units(data, weights_and_measures, traditional_units)
    data["round"] = round_no
    return data


def run_review_agent(
    facts: Dict[str, Any],
    candidate: Dict[str, Any],
    fact_capture: Optional[Dict[str, Any]] = None,
    *,
    round_no: int = 1,
    invocation_id: Optional[str] = None,
    client: Optional[ILLMClient] = None,
    channel: str = "",
    collected_keys: Optional[List[str]] = None,
    negative_facts: Optional[Dict[str, str]] = None,
    unknown_facts: Optional[Dict[str, Optional[str]]] = None,
    unobserved_declarations: Optional[List[str]] = None,
    scenario: Optional[str] = None,
    run_id: Optional[str] = None,
    evidence: Optional[Dict[str, Any]] = None,
    weights_and_measures: Optional[Dict[str, Any]] = None,
    traditional_units: Optional[Dict[str, Any]] = None,
    prompt_bundle: Any = None,
) -> Dict[str, Any]:
    """Review Agent：非对抗审验席，对结构化候选作有限核对。

    审验只检查给定材料中可具体定位的明显问题；不重新辨证、不提替代方
    （本工程SPEC §5.3 / §8）。`scenario` 必须显式给出，不得默认初诊。
    """
    inv = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"
    if scenario not in ("first_visit", "follow_up", "free_chat"):
        raise ValueError(
            f"审验席必须显式给出有效场景（当前为 [{scenario}]）；未知场景不得自动当作 first_visit"
        )
    candidate = _normalize_candidate_units(candidate, weights_and_measures, traditional_units)
    schema_model = ReviewVerdict
    candidate_action = (candidate.get('prompt_manifest') or {}).get('action')
    if channel == 'workbench' and scenario in ('first_visit', 'follow_up') and candidate_action != 'adjustment':
        class MaterialImpact(BaseModel):
            field: str
            kind: Literal['formula_choice', 'dose', 'safety_condition']
            reason: str

        class WorkbenchReviewIssue(ReviewIssue):
            basis_refs: List[str]
            correction_request: str
            material_impact: Optional[MaterialImpact]

        class WorkbenchReviewVerdict(ReviewVerdict):
            issues: List[WorkbenchReviewIssue]
            unchecked: List[UncheckedItem]
            opinion: str = Field(..., min_length=1, max_length=400)

        schema_model = WorkbenchReviewVerdict
    data = _rt("_run_agent_call", _run_agent_call)(
        prompt_bundle=prompt_bundle,
        weights_and_measures=weights_and_measures, traditional_units=traditional_units,
        role="review_agent", scenario=scenario, action="review", attempt=int(round_no),
        schema_model=schema_model, schema_id="review.v2", model_kind="chat",
        client=client, invocation_id=inv, run_id=run_id, channel=channel,
        facts=facts,
        fact_capture=fact_capture,
        current_candidate=candidate,
        collected_keys=collected_keys,
        negative_facts=negative_facts,
        unknown_facts=unknown_facts,
        unobserved_declarations=unobserved_declarations,
        evidence=evidence,
    )
    opinion = data.get("opinion") or ""
    classical_note = data.get("classical_note") or ""
    modern_note = data.get("modern_note") or ""
    band = data.get("band")
    if scenario != "free_chat":
        import re

        labels = r"fact_conflict|internal_conflict|dose_unit|compatibility|toxicity|citation|missing_condition"

        def readable_fields(value):
            text = (value or '').replace('`', '')
            text = re.sub(r'炮制规格\s*(?:为|是|[:：])\s*(?:null|None|undefined)\b', '未写明炮制规格', text, flags=re.IGNORECASE)
            text = re.sub(r'\bprocessing\b\s*(?:字段)?', '炮制说明', text, flags=re.IGNORECASE)
            text = re.sub(r'\b(?:dosage|dose_original|dose_gram|dose_han)\b\s*(?:字段)?', '剂量说明', text, flags=re.IGNORECASE)
            return re.sub(r'\b(?:null|None|undefined)\b', '未明确', text, flags=re.IGNORECASE).strip()

        def readable(value):
            return readable_fields(re.sub(rf"\[\s*(?:{labels})\s*\]|\b(?:{labels})\b", "", value or ""))

        opinion, classical_note, modern_note = map(readable, (opinion, classical_note, modern_note))
        for field in ("objections", "unresolved_conflicts"):
            data[field] = list(filter(None, map(readable, data.get(field) or [])))
        data["issues"] = [
            {**issue, "description": readable(issue.get("description")),
             "correction_request": readable(issue.get("correction_request")) or None}
            for issue in data.get("issues") or []
        ]
        def readable_unchecked(value):
            text = re.sub(r'/herbs/\d+/processing\b', '部分药味炮制规格', value or '')
            text = re.sub(r'/(?:suggested_doses|herbs/\d+/(?:dose_han|dose_gram|dose_original))\b', '剂量或剂数', text)
            text = re.sub(r'/(?:[A-Za-z0-9_~.-]+/)*[A-Za-z_][A-Za-z0-9_~.-]*', '相关资料', text)
            text = re.sub(r'\b(?:null|undefined|None)\b', '未明确', text, flags=re.IGNORECASE)
            translations = dict(dose_unit='剂量单位', compatibility='配伍', toxicity='毒性',
                                missing_condition='适用条件', fact_conflict='事实冲突',
                                internal_conflict='内容不一致', citation='引用依据')
            return readable_fields(re.sub(rf'\b(?:{labels})\b', lambda match: translations[match.group()], text))

        data['unchecked'] = [
            {**item, 'dimension': readable_unchecked(item['dimension']) or '相关资料',
             'reason': readable_unchecked(item['reason']) or '未能核验'}
            for item in data.get('unchecked') or []
        ]
        if band in ("amber", "red") or data["decision"] in ("retry", "low_confidence"):
            if not all((opinion, classical_note, modern_note)):
                raise ValueError("复核缺少意见或核查说明")
            if data["decision"] == "retry" and not data["issues"]:
                raise ValueError("复核未提供具体打回理由")
            if any(not issue["description"] or not issue["correction_request"] for issue in data["issues"]):
                raise ValueError("复核缺少问题说明或核对方向")

    return {
        "decision": data["decision"],
        "issues": data.get("issues") or [],
        "unchecked": data.get("unchecked") or [],
        "objections": data["objections"],
        "unresolved_conflicts": data["unresolved_conflicts"],
        "confidence_display": data["confidence_display"],
        "band": band,
        "opinion": opinion,
        "classical_note": classical_note,
        "modern_note": modern_note,
        "challenge": data.get("challenge"),
        "review_version": data.get("review_version") or int(round_no),
        "challenge_status": data.get("challenge_status") or "not_applicable",
        "challenge_reply": data.get("challenge_reply"),
        "qc_id": f"QC-{inv}",
        "invocation_id": inv,
        "round": round_no,
        "prompt_manifest": data["prompt_manifest"],
    }


def run_challenge_reasoning_agent(
    facts: Dict[str, Any],
    candidate: Dict[str, Any],
    challenge: str,
    *,
    objections: Optional[List[str]] = None,
    issues: Optional[List[Dict[str, Any]]] = None,
    task_type: str = "first_visit",
    invocation_id: Optional[str] = None,
    client: Optional[ILLMClient] = None,
    channel: str = "",
    scenario: Optional[str] = None,
    run_id: Optional[str] = None,
    current_message: Optional[Dict[str, Any]] = None,
    weights_and_measures: Optional[Dict[str, Any]] = None,
    traditional_units: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """推理席红标反问答复（仅限立场与收窄说明，严禁替代处方）。"""
    inv = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"
    scen = scenario or task_type or "first_visit"
    review_feedback = {
        "challenge": challenge,
        "objections": objections or [],
        "issues": issues or [],
    }
    candidate = _normalize_candidate_units(candidate, weights_and_measures, traditional_units)
    data = _rt("_run_agent_call", _run_agent_call)(
        weights_and_measures=weights_and_measures, traditional_units=traditional_units,
        role="reasoning_agent",
        scenario=scen,
        action="challenge_reasoning",
        attempt=1,
        schema_model=ChallengeReply,
        schema_id="challenge_reply.v2",
        model_kind="chat",
        client=client,
        invocation_id=inv,
        run_id=run_id,
        channel=channel,
        facts=facts,
        current_candidate=candidate,
        review_feedback=review_feedback,
        current_message=current_message,
    )
    return {
        "stance": data["stance"],
        "rationale": data["rationale"],
        "proposed_changes": data.get("proposed_changes") or [],
        "fact_refs": data.get("fact_refs") or [],
        "evidence_refs": data.get("evidence_refs") or [],
        "invocation_id": inv,
        "prompt_manifest": data.get("prompt_manifest"),
    }
