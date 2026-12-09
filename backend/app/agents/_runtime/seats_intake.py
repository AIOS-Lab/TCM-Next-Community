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


def run_intake_supplement_agent(
    payload: Dict[str, Any],
    *,
    client: Optional[ILLMClient] = None,
    invocation_id: Optional[str] = None,
    timeout_ms: Optional[int] = None,
) -> Dict[str, Any]:
    fact_capture = payload.get("fact_capture", {})
    facts = {
        state: {item["key"]: item["value"] for item in fact_capture.get(state, [])}
        for state in ("observed", "unknown")
    }
    facts["denied"] = {
        item["key"]: item["value"][0] if item["value_kind"] == "multi_enum" else item["value"]
        for item in fact_capture.get("denied", []) if item["value"] is not None
    }
    facts["unobserved"] = [item["key"] for item in fact_capture.get("unobserved", [])]
    return _rt("_run_agent_call", _run_agent_call)(
        role="ui_agent", scenario="first_visit", action="intake_supplement", attempt=1,
        schema_model=IntakeSupplementOutput, schema_id="intake_supplement.v2", model_kind="chat",
        client=client, invocation_id=invocation_id or payload.get("request_id"),
        channel="workbench", facts=facts, fact_capture=fact_capture,
        current_message={"message_id": payload.get("request_id"), "text": payload.get("chief_complaint", ""), "source": "operator_direct"},
        supplement_context={
            "menu_label": payload.get("menu_label", ""),
            "current_local_date": payload.get("current_local_date"),
            "current_season": payload.get("current_season"),
            "time_process": payload.get("time_process", {}),
            "safety_screen": payload.get("safety_screen", {}),
            "quick_sensations": payload.get("quick_sensations", {}),
            "temporal_context": payload.get("temporal_context"),
            "profile_context": payload.get("profile_context", {}),
            "unconfirmed_target_keys": payload.get("unconfirmed_target_keys", []),
            "confirmed_fact_keys": payload.get("confirmed_fact_keys", []),
            "available_dynamic_slots": payload.get("available_dynamic_slots", []),
            "fixed_coverage": payload.get("fixed_coverage", []),
            "known_intake": payload.get("known_intake", {}),
        },
        provider_timeout_ms=timeout_ms,
    )


def run_ui_agent(
    facts: Dict[str, Any],
    *,
    task_type: str = "first_visit",
    message: Optional[str] = None,
    invocation_id: Optional[str] = None,
    client: Optional[ILLMClient] = None,
    channel: str = "",
    scenario: Optional[str] = None,
    collected_keys: Optional[List[str]] = None,
    negative_facts: Optional[Dict[str, str]] = None,
    unknown_facts: Optional[Dict[str, Optional[str]]] = None,
    unobserved_declarations: Optional[List[str]] = None,
    fact_key_whitelist: Optional[List[str]] = None,
    run_id: Optional[str] = None,
) -> Dict[str, Any]:
    """UI Agent：仅追问与事实归一化。绝不辨证、出方或确认事实。"""
    effective_scenario = scenario or task_type
    if effective_scenario not in ("first_visit", "follow_up"):
        raise ValueError(
            f"UI 追问不支持 scenario=[{effective_scenario}]；未知场景不得自动当作 first_visit"
        )
    inv = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"

    from app.domain import fact_key_registry as _fkr
    whitelist = sorted(fact_key_whitelist or _fkr.four_diagnosis_keys())
    allowed = _whitelist_with_values(whitelist)

    data = _rt("_run_agent_call", _run_agent_call)(
        role="ui_agent", scenario=effective_scenario, action="intake_questions", attempt=1,
        schema_model=UIFollowUp, schema_id="ui_followup.v2", model_kind="chat",
        client=client, invocation_id=inv, run_id=run_id, channel=channel,
        facts=facts,
        current_message=(
            {"message_id": f"msg-{inv}", "text": message, "source": "operator_direct"}
            if message else None
        ),
        collected_keys=collected_keys,
        negative_facts=negative_facts,
        unknown_facts=unknown_facts,
        unobserved_declarations=unobserved_declarations,
        allowed_fact_values=allowed,
    )
    # 候选身份约束（本工程SPEC §2.3 #2 / §5.3）：
    # 事实归一化建议一律保持 candidate 身份，未经操作者确认绝不写入事实信封或账本
    for item in data.get("fact_normalization_suggestions") or []:
        if isinstance(item, dict):
            item["status"] = "candidate"
    return data


def run_ui_assembly_agent(
    *,
    chief_complaint: str,
    disease_label: str = "",
    patient_profile: Optional[Dict[str, Any]] = None,
    encounter_type: str = "first_visit",
    fact_key_whitelist: Optional[List[str]] = None,
    invocation_id: Optional[str] = None,
    client: Optional[ILLMClient] = None,
    channel: str = "",
    run_id: Optional[str] = None,
) -> Dict[str, Any]:
    """UI 席联合装配（路径 B · LLM JIT）。

    与 `run_ui_agent` 的区别：后者只做追问与归一化；本函数产出**四诊工作面装配结果**
    （分流型速决卡 + 工作语境 + 候选事实），仍不辨证、不出方、不确认事实。

    修复说明（本工程SPEC §2.2 / §5.2）：旧实现把 `encounter_type` 三元式两个分支
    都写成 first_visit，导致复诊装配恒取初诊模板。v2 路由按真实场景装配。
    """
    if encounter_type not in ("first_visit", "follow_up"):
        raise ValueError(
            f"工作面装配不支持 scenario=[{encounter_type}]；未知场景不得自动当作 first_visit"
        )
    inv = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"
    profile = patient_profile or {}
    facts = {
        "患者自述": chief_complaint,
        "菜单初步意图": disease_label or "（未选择）",
        "患者画像": profile,
        "就诊类型": encounter_type,
    }
    whitelist = sorted(fact_key_whitelist or [])
    data = _rt("_run_agent_call", _run_agent_call)(
        role="ui_agent", scenario=encounter_type, action="ui_assembly", attempt=1,
        schema_model=UIAssemblyResult, schema_id="ui_assembly.v2", model_kind="chat",
        client=client, invocation_id=inv, run_id=run_id, channel=channel,
        facts=facts,
        allowed_fact_values=_whitelist_with_values(whitelist),
    )
    manifest = data["prompt_manifest"]
    data["model_ref"] = {"provider": manifest["provider"], "model": manifest["model"]}
    return data


def _whitelist_with_values(keys: List[str]) -> Dict[str, List[str]]:
    """把白名单键展开为「键 → 允许取值」，供模型严格遵守。"""
    from app.domain import fact_key_registry as registry

    out: Dict[str, List[str]] = {}
    for key in keys:
        vals = registry.allowed_values(key)
        if vals:
            out[key] = list(vals)
    return out
