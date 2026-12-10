import asyncio
import json
import time
import uuid
from copy import deepcopy
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, Dict, Optional

from app.core.agent_gateway import ModelSeatFailure, agent_gateway
from app.core.config_manager import config_manager
from app.core.intake_capture import CaptureValidationError, build_capture_projection, compute_intake_digest, validate_capture
from app.core.context_assembler import (
    FOUR_DIAGNOSIS_TASK_TYPES,
    context_assembler,
    normalize_negative_fact,
    normalize_unknown_fact,
)
from app.core.ledger_writer import ledger_writer
from app.core.preflight import CONTEXT_REALITY, preflight_gate
from app.core.workbench_navigation import MenuValidationError, load_navigation_assets, resolve_menu_path
from app.core.workbench_observability import record_call
from app.write_lock import serialized_write
from app.core.analysis_runs import analysis_runs, evidence_view, inference_view, review_view, now_ms
from hashlib import sha256
from app.domain import (
    ChannelType,
    CommandRequest,
    CommandStatus,
    ConfigVersions,
    Decision,
    EncounterState,
)
from app.domain.command import CommandResponse
from app.domain.facts import FactStatus, project_facts
from app.storage import knowledge_engine

from .run_events import _if_attr

def _enrich_formula_classic_evidence(evidence: Optional[Dict[str, Any]], inference: Dict[str, Any]) -> Dict[str, Any]:
    """推演产出经典方名后，按干净方名回查本地五部公版典籍库，补全「对症典籍参考」原文。"""
    import hashlib
    import re
    out = deepcopy(evidence) if isinstance(evidence, dict) else {"status": "no_match", "source_status": {}, "items": [], "excluded": [], "errors": []}
    derivation = inference.get("derivation") if isinstance(inference.get("derivation"), dict) else {}
    raw_names = [derivation.get("base_formula"), inference.get("prescription_name")]
    core_name = ""
    for raw in raw_names:
        if not isinstance(raw, str) or not raw.strip():
            continue
        cleaned = re.sub(r"《[^》]+》", "", raw)
        cleaned = re.split(r"[（(，,、：:\s]", cleaned)[0]
        cleaned = re.sub(r"(?:加减|化裁|合方|方)$", "", cleaned).strip()
        if len(cleaned) >= 2:
            core_name = cleaned
            break
    if not core_name:
        return out
    try:
        res = knowledge_engine.search_classics(core_name, limit=3)
    except Exception:
        return out
    if res.status != "ok" or not res.items:
        return out
    existing_items = list(out.get("items") or [])
    existing_ids = {str(it.get("id") or "") for it in existing_items if isinstance(it, dict)}
    added = []
    neg_pat = re.compile(rf"(?:不可|切忌|禁用|勿用|忌用)[^。；！？]{{0,8}}{re.escape(core_name)}")
    for item in res.items:
        text = str(item.get("original_text") or item.get("content") or "").strip()
        formula = str(item.get("formula_name") or "").strip()
        if not text or (core_name not in formula and core_name not in text):
            continue
        if formula != core_name and neg_pat.search(text):
            continue
        ev_id = f"ev-classic-{item.get('id') or hashlib.sha256(text.encode('utf-8')).hexdigest()[:10]}"
        if ev_id in existing_ids:
            continue
        existing_ids.add(ev_id)
        src = str(item.get("source") or "典籍").strip().strip("《》")
        chap = str(item.get("chapter") or "").strip()
        added.append({
            "id": ev_id,
            "source_type": "classic",
            "title": f"《{src}》· {formula or core_name}",
            "locator": f"《{src}》 / {chap}" if chap else f"《{src}》",
            "summary": text[:52] + ("…" if len(text) > 52 else ""),
            "excerpt": text,
            "content": text,
            "exact_read": True,
            "content_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        })
    if added:
        out["items"] = added + existing_items
        out["status"] = "ok"
        ss = dict(out.get("source_status") or {})
        ss["classic"] = "ok"
        out["source_status"] = ss
    return out


async def publish_reviewed_intake(session, cmd, continuation, review, review_record, *, kept=False):
    sm = session.state_machine
    run_key = continuation.run_key
    inference = deepcopy(continuation.inference)
    inference_record = continuation.inference_record
    authoritative_facts = continuation.authoritative_facts
    model_context = continuation.model_context
    evidence = _enrich_formula_classic_evidence(model_context['evidence'], inference)
    versions = continuation.versions
    operation_snapshot = continuation.operation_snapshot
    invocation_id = continuation.scope['invocation_id']
    encounter_scope = dict(profile_id=continuation.profile_id, episode_id=continuation.episode_id)
    is_low = kept or review["decision"] == Decision.LOW_CONFIDENCE.value
    awaiting = EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION if is_low else EncounterState.AWAITING_OPERATOR_CONFIRMATION
    # 每次产出新候选都分配新代次，供终审及研析判断迟到请求。
    generation_id = f"gen-{uuid.uuid4().hex[:12]}"
    from app.core.episode_history_service import candidate_reference
    inference["_ledger_ref"] = candidate_reference(generation_id, inference_record, review_record)

    final_pack: Dict[str, Any] = {
        "inference": inference,
        "cpm_alternatives": [],
        "review": review,
        # SPEC §5.4：证据包是持久化与传递的唯一落点，草稿与界面均取整包。
        "evidence": evidence,
        "fact_source": "dialogue_only" if (cmd.channel is ChannelType.CHAT and not cmd.profile_id) else "ledger",
        "awaiting_state": awaiting.value,
        "encounter_scope": encounter_scope,
        "generation_id": generation_id,
        "follow_up_questions": continuation.ui_result.get("follow_up_questions", []),
        "agent_mode": agent_gateway.mode,
        # R3-3 §4.5：三态事实层随最终结果一同下发。
        # 既是操作者核对依据，也是研析通道（R3-5）取「当前事实信封」的唯一来源，
        # 以及「真实链路信封确实携带未采集声明」的可核验证据。
        # 事实层与版本来源：不再依赖为取版本而额外装配的信封，改用本次调用
        # 实际使用的已投影层与运行时 manifest（本工程SPEC §6.2）。
        "fact_layers": {
            "observed": authoritative_facts,
            "denied": model_context["negative_facts"],
            "unknown": model_context["unknown_facts"],
            "unobserved": model_context["unobserved_declarations"],
            **({"intake_capture": model_context["fact_capture"]} if model_context["fact_capture"] is not None else {}),
        },
        **({"analysis_input": continuation.analysis_input} if continuation.analysis_input else {}),
        "context_envelope": {
            "substrate_version": versions.substrate_version,
            "role_prompt_version": versions.role_prompt_version,
            "task_prompt_version": versions.task_prompt_version,
            "output_schema_version": versions.output_schema_version,
            "fact_projection_version": versions.fact_projection_version,
            "invocation_id": invocation_id,
            "prompt_manifest": (inference or {}).get("prompt_manifest"),
            # SPEC §5.4：检索状态取整包的 status，不另设字段。
            "retrieval_status": (evidence or {}).get("status"),
        },
    }
    snapshot = analysis_runs.snapshot_for(run_key) if run_key else {}
    final_pack["timing"] = {
        "reasoning_duration_ms": snapshot.get("reasoning_duration_ms", (inference_record or {}).get("reasoning_duration_ms")),
        "review_duration_ms": snapshot.get("review_duration_ms", (review_record or {}).get("review_duration_ms")),
        "total_duration_ms": max(0, int(round((time.time() - continuation.start_time) * 1000))),
    }
    def publish():
        if run_key is not None:
            analysis_runs.begin_publish(run_key)
        _if_attr('_publish_intake_candidate')(session, cmd, awaiting, generation_id, final_pack)

    committed, _ = _if_attr('_run_write')(run_key, publish)
    if not committed:
        return _if_attr('_run_lost')(session, cmd, run_key)

    # 控制记录保持 publishing，直到原领域终态回执由外层编排确证。
    # 异步伴生成药推演：主方已广播（上屏0延误）、草稿已保存落盘后，启动后台线程拉起 Agent 推演成药
    try:
        from app.core.cpm_companion_service import trigger_async_cpm_companion

        trigger_async_cpm_companion(
            session=session,
            inference=inference,
            facts=authoritative_facts,
            generation_id=generation_id,
            operation_snapshot=operation_snapshot,
        )
    except Exception:
        pass

    from app.storage import PersistenceFailureError
    try:
        ledger_writer.rebuild_projection(session.profile_id, session.episode_id)
    except PersistenceFailureError:
        ledger_writer.mark_projection_pending(session.profile_id, session.episode_id, "投影更新失败，事件仍有效")

    record_call(
        seat="pipeline", action="full_pipeline",
        duration_ms=(time.time() - continuation.start_time) * 1000.0,
        command_id=cmd.command_id,
        generation_id=generation_id,
        **(operation_snapshot.public_metadata() if operation_snapshot else {}),
    )

    return CommandResponse(
        command_id=cmd.command_id, workflow_id=cmd.workflow_id, result=CommandStatus.ACCEPTED,
        current_state=sm.current_state, current_version=sm.version, invocation_id=invocation_id,
        message="推演与质控完成，等待操作者知情终审",
        data={**final_pack, 'analysis_run': analysis_runs.snapshot_for(run_key)} if run_key else final_pack,
    )


@serialized_write
def _publish_intake_candidate(session, cmd, awaiting, generation_id, final_pack):
    resume_record = getattr(session, "active_review_resume", None)
    if resume_record is not None:
        from app.core.review_resume_service import review_resume_service
        review_resume_service.verify_active(resume_record)
    sm = session.state_machine
    sm.transition_to(awaiting)
    review = final_pack["review"]
    session.last_decision = review["decision"]
    session.last_band = review.get("band")
    session.last_review_version = review.get("review_version", 1)
    session.generation_id = generation_id
    session.last_result = final_pack
    session.broadcast_event("final_prescription", final_pack)

    # 有效推演结果默认即为保留意图：自动建立待确认草稿。
    # 必须在主方广播后先完成草稿落盘，使草稿物理存在，再启动后台伴生 Agent，
    # 彻底杜绝后台伴生线程先于草稿保存执行导致读不到草稿的覆盖竞态（2026-10-23 P1-1 复核修正）。
    t_draft0 = time.time()
    try:
        from app.core.pending_draft_service import pending_draft_service
        auto_draft = pending_draft_service.save({
            "command_id": f"auto-draft-{cmd.command_id}",
            "workflow_id": cmd.workflow_id,
            "profile_id": session.profile_id,
            "episode_id": session.episode_id,
            "expected_state": awaiting.value,
            "expected_version": sm.version,
            "generation_id": generation_id,
            "current_result": final_pack,
        })
        final_pack["draft_persisted"] = auto_draft.result in ("accepted", "idempotent_replay")
        if final_pack["draft_persisted"]:
            final_pack["draft_id"] = auto_draft.body.get("draft_id")
            final_pack["draft_version"] = auto_draft.body.get("version")
        record_call(
            seat="pipeline", action="draft_auto_save",
            duration_ms=(time.time() - t_draft0) * 1000.0,
            command_id=cmd.command_id,
        )
    except Exception as exc:
        final_pack["draft_persisted"] = False
        final_pack["draft_persist_error"] = str(exc)
        record_call(
            seat="pipeline", action="draft_auto_save",
            duration_ms=(time.time() - t_draft0) * 1000.0,
            command_id=cmd.command_id, error_category=type(exc).__name__,
        )


def _check_prescription_safety(inference: Dict[str, Any]) -> list:
    return knowledge_engine.check_contraindications(_if_attr('_prescription_herb_names')(inference))


def _prescription_herb_names(inference: Dict[str, Any]) -> list[str]:
    raw_herbs = inference.get("herbs") or inference.get("composition") or []
    names = []
    for item in raw_herbs:
        if isinstance(item, str):
            names.append(item)
        elif isinstance(item, dict):
            name = item.get("name") or item.get("herb") or item.get("药味")
            if name:
                names.append(str(name))
    return names


def _hard_stop(session, cmd, scope, violations, *, stage: str, review: Optional[Dict[str, Any]] = None) -> CommandResponse:
    """硬拦截统一终结。

    严格执行编排器契约「只有持久化成功后才推进状态、才广播」：
    1. 先落账本 CASE_CLOSED——失败即抛 PersistenceFailureError，状态机不推进，
       由 orchestrator 返回 persistence_failed，流程保持可重试；
    2. 再经**安全急停通道**推进 EMERGENCY_STOP → CLOSED（任何非终态均可达，
       不带静默守卫，失败必须可见，绝不返回假成功）；
    3. 最后广播 security_gate，宣告终止。
    """
    sm = session.state_machine
    ledger_writer.record_case_closed(final_state=EncounterState.EMERGENCY_STOP.value, **scope)
    if sm.current_state is not EncounterState.EMERGENCY_STOP:
        sm.transition_to(EncounterState.EMERGENCY_STOP)
    sm.transition_to(EncounterState.CLOSED)
    # 硬停也必须交付完整审验意见：确定性规则不能只给一个不可解释的 gate 文案。
    # 若来自审核阶段，保留原 review；若来自前门/药味硬门，构造最小可审计 ReviewVerdict。
    hard_stop_review = dict(review or {})
    if not hard_stop_review:
        violation_text = "；".join(
            str(v.get("message") or v.get("rule_id") or v) if isinstance(v, dict) else str(v)
            for v in (violations or [])
        ) or "命中确定性安全硬门"
        hard_stop_review = {
            "decision": Decision.HARD_STOP.value,
            "raw_decision": Decision.HARD_STOP.value,
            "band": "red",
            "review_action": "hard_stop",
            "candidate_disposition": "hard_stop",
            "review_version": 1,
            "opinion": f"当前方案触发确定性安全硬门，禁止继续出方：{violation_text}"[:400],
            "classical_note": "该组合触发应用已配置的禁忌或危急情形规则，不能以辨证加减覆盖。",
            "modern_note": "依据本地确定性安全规则直接拦截；模型解释与操作者确认均不能覆盖。",
            "objections": [violation_text],
            "unresolved_conflicts": [],
            "issues": [{
                "id": "preflight-hard-stop",
                "issue_id": "preflight-hard-stop",
                "kind": "compatibility",
                "severity": "hard",
                "target": "preflight",
                "basis_refs": [str(v.get("rule_id")) for v in (violations or []) if isinstance(v, dict)],
                "description": violation_text,
                "candidate_disposition": "hard_stop",
            }],
            "challenge": None,
            "challenge_status": "not_applicable",
            "challenge_result": "not_applicable",
            "challenge_reply": None,
            "confidence_display": "硬拦截",
            "normalization_reason": "确定性安全硬规则命中，直接停止",
        }
    session.last_decision = Decision.HARD_STOP.value
    session.last_band = "red"
    session.last_review_version = int(hard_stop_review.get("review_version") or 1)
    session.broadcast_event("security_gate", {
        "decision": Decision.HARD_STOP.value, "violations": violations,
        "message": "触发安全硬拦截，系统终止出方",
        "review": hard_stop_review,
    })
    data: Dict[str, Any] = {
        "violations": violations, "stage": stage,
        "decision": Decision.HARD_STOP.value,
        "band": "red",
        "review": hard_stop_review,
        "awaiting_state": EncounterState.EMERGENCY_STOP.value,
    }
    return CommandResponse(
        command_id=cmd.command_id, workflow_id=cmd.workflow_id, result=CommandStatus.ACCEPTED,
        current_state=sm.current_state, current_version=sm.version, invocation_id=scope["invocation_id"],
        message="触发安全硬拦截，已终止出方", data=data,
    )


