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


from .seats_intake import _whitelist_with_values
from .seats_reasoning import _normalize_candidate_units
def run_consult_agent(
    facts: Dict[str, Any],
    current_plan: Dict[str, Any],
    question: str,
    *,
    task_type: str = "first_visit",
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
    round_review: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """研析席：就地讨论当前待终审方案（ADR-007 D1 / 本工程SPEC §6.4）。

    与拟方是**同角色不同任务**：复用 reasoning_agent 的底座与模型席位，
    走 `consult` 动作，产物不含可执行处方字段，也不推进接诊状态机。
    """
    inv = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"
    effective_scenario = scenario or task_type
    if effective_scenario not in ("first_visit", "follow_up"):
        raise ValueError(
            f"研析不支持 scenario=[{effective_scenario}]；未知场景不得自动当作 first_visit"
        )
    if not (question or "").strip():
        raise ValueError("研析必须给出当前问题，缺失不得调用模型")
    from app.domain import fact_key_registry as _fkr

    _candidate_keys = sorted(_fkr.four_diagnosis_keys())
    current_plan = _normalize_candidate_units(current_plan, weights_and_measures, traditional_units)
    data = _rt("_run_agent_call", _run_agent_call)(
        weights_and_measures=weights_and_measures, traditional_units=traditional_units,
        role="reasoning_agent", scenario=effective_scenario, action="consult", attempt=1,
        schema_model=ConsultReply, schema_id="consult.v2", model_kind="reasoner",
        client=client, invocation_id=inv, run_id=run_id, channel=channel,
        facts=facts,
        current_message={"message_id": f"msg-{inv}", "text": question, "source": "operator_direct"},
        current_candidate=current_plan,
        collected_keys=collected_keys,
        negative_facts=negative_facts,
        unknown_facts=unknown_facts,
        unobserved_declarations=unobserved_declarations,
        allowed_fact_values=_whitelist_with_values(_candidate_keys) if round_review is None else None,
        evidence=evidence,
        **({"round_review": round_review, "turn_contract_extra": "仅解释本轮资料，不给新方、不修改方案、不提交候选事实。"}
           if round_review is not None else {}),
    )
    manifest = data["prompt_manifest"]
    data["model_ref"] = {"provider": manifest["provider"], "model": manifest["model"]}
    return data


def run_cpm_companion_agent(
    facts: Dict[str, Any],
    current_plan: Dict[str, Any],
    *,
    evidence: Optional[Dict[str, Any]] = None,
    task_type: str = "first_visit",
    invocation_id: Optional[str] = None,
    client: Optional[ILLMClient] = None,
    channel: str = "",
    scenario: Optional[str] = None,
    run_id: Optional[str] = None,
) -> Dict[str, Any]:
    """伴生 Agent：利用操作者阅读主方空窗，推导伴生成药平替建议（cpm_companion.v1）。"""
    inv = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"
    effective_scenario = scenario or task_type
    data = _rt("_run_agent_call", _run_agent_call)(
        role="reasoning_agent",
        scenario=effective_scenario,
        action="cpm_companion",
        attempt=1,
        schema_model=CpmCompanionReply,
        schema_id="cpm_companion.v1",
        model_kind="reasoner",
        client=client,
        invocation_id=inv,
        run_id=run_id,
        channel=channel,
        facts=facts,
        current_candidate=current_plan,
        evidence=evidence,
    )
    manifest = data["prompt_manifest"]
    data["model_ref"] = {"provider": manifest["provider"], "model": manifest["model"]}
    return data


def run_free_dialogue_reasoning(
    message: str,
    *,
    evidence_bundle: Optional[Any] = None,
    history: Optional[List[Dict[str, Any]]] = None,
    invocation_id: Optional[str] = None,
    client: Optional[ILLMClient] = None,
    channel: str = "chat",
    run_id: Optional[str] = None,
    provider_timeout_ms: Optional[int] = None,
) -> Dict[str, Any]:
    """自由对话深度推理席（重构大纲 §8.3 / §8.4）：

    角色: reasoning_agent, 场景: free_chat, 动作: free_dialogue.
    输入: 共同中医底座 + 自由对话场景 + 检索证据 + 当前消息 + 有序历史.
    输出: FreeDialogueReplyV1（结构化自然语言答复、核验证据引用、推导路径）.
    """
    import re
    from app.chatcore.schemas import FreeDialogueReplyV1

    inv = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"
    if not (message or "").strip():
        raise ValueError("自由对话必须给出非空消息，缺失不得调用模型")

    evidence_dict: Optional[Dict[str, Any]] = None
    valid_evidence_ids = set()
    if evidence_bundle is not None:
        if hasattr(evidence_bundle, "sources"):
            items = [
                s.model_dump() if hasattr(s, "model_dump") else dict(s)
                for s in evidence_bundle.sources
            ]
            evidence_dict = {
                "status": getattr(evidence_bundle, "retrieval_status", "ok"),
                "items": items,
            }
            valid_evidence_ids = {s.get("evidence_id") for s in items if s.get("evidence_id")}
        elif isinstance(evidence_bundle, dict):
            evidence_dict = evidence_bundle
            valid_evidence_ids = {
                s.get("evidence_id")
                for s in evidence_dict.get("items", [])
                if s.get("evidence_id")
            }

    data = _rt("_run_agent_call", _run_agent_call)(
        role="reasoning_agent",
        scenario="free_chat",
        action="free_dialogue",
        attempt=1,
        schema_model=FreeDialogueReplyV1,
        schema_id="free_dialogue_reply.v1",
        model_kind="reasoner",
        client=client,
        invocation_id=inv,
        run_id=run_id,
        channel=channel,
        facts={},
        current_message={"message_id": f"msg-{inv}", "text": message, "source": "operator_direct"},
        history=history,
        evidence=evidence_dict,
        provider_timeout_ms=provider_timeout_ms,
    )

    # 1. 服务端核验引用（大纲 §8.1 第 3 条）：剔除未经核验或不存在的 evidence_ref
    raw_refs = data.get("evidence_refs") or []
    filtered_refs = [r for r in raw_refs if r in valid_evidence_ids]
    if len(filtered_refs) != len(raw_refs):
        data["evidence_refs"] = filtered_refs
        if not filtered_refs and data.get("reasoning_path") == "cited":
            data["reasoning_path"] = "inferred"
            caveats = list(data.get("caveats") or [])
            caveats.append("本轮部分或全部引用未经服务端核验，已自动降级为推断路径")
            data["caveats"] = caveats

    # 2. Phase 1 服务端非处方发布闸（大纲 §8.4）：
    # 检查是否包含个体化可执行处方关键词（剂量、剂数、煎服法）
    answer_text = str(data.get("answer") or "")
    has_executable_dose = bool(re.search(r"\d+(?:\.\d+)?\s*(?:克|g|两|钱)", answer_text))
    has_executable_regimen = bool(re.search(r"(?:共\s*\d+\s*剂|每日\s*\d+\s*剂|先煎|后下|烊化|冲服)", answer_text))
    if has_executable_dose or has_executable_regimen:
        data["candidate_requires_review"] = True
        caveats = list(data.get("caveats") or [])
        notice = "【学术与调理探讨提示】本轮交流涉及具体方药剂量探讨，右栏正式方药卡需经后续审验后呈现，请勿直接照方抓药。"
        if notice not in caveats:
            caveats.append(notice)
        data["caveats"] = caveats

    manifest = data["prompt_manifest"]
    data["model_ref"] = {"provider": manifest["provider"], "model": manifest["model"]}
    return data
