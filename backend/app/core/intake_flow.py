"""core.intake_flow

工作台初诊主链路（从编排器抽出，控制单文件行数上限）：
- 前门守门 → 采集与事实确认 → 首轮推理 → 审核 →（至多一次重推）→ 待终审
- 只负责流程推进与语义记录，不处理幂等与异常收敛（由编排器统一负责）。

并发纪律（强制）：三席模型调用均为**同步阻塞**实现（`httpx.Client`，单次最长 60s）。
本模块是 `async def`，若直接调用会占死事件循环，使其他请求（健康探测、SSE 补发、
研析、装配）全部排队——外部表现即"某一操作进行中，界面其余部分整体无响应"。
因此所有 `agent_gateway.run_*` 一律经 `asyncio.to_thread` 投递线程池执行。
"""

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

from app.core._intake.input_projection import (
    _ledger_fact_statuses,
    _config_versions_from,
    config_versions_from_bundle,
    _InputRejection,
    _snapshot_facts,
    _rejected,
    _review_request_payload,
    _frozen_terms,
    IntakeReviewContinuation,
    _V2_INPUT_SCHEMA,
    _V3_INPUT_SCHEMA,
    _ALLOWED_INPUT_STATUSES,
    _FOLLOW_UP_REFERENCE_SCHEMAS,
    _FOLLOW_UP_REFERENCE_MODEL_FIELDS,
    _REVIEW_STATES,
)
from app.core._intake.run_events import (
    _run_event,
    _run_lost,
    _run_write,
    _run_failure,
)
from app.core._intake.review_actions import (
    _review_state_changed,
    continue_intake_review,
    execute_analysis_action,
)
from app.core._intake.publication import (
    publish_reviewed_intake,
    _publish_intake_candidate,
    _check_prescription_safety,
    _prescription_herb_names,
    _hard_stop,
)










# 复诊冻结快照为 v3；其 facts 条目形状与 v2 兼容（fact_key/value/status 及来源附加字段），
# 因此复用同一显式状态投影，绝不按取值字符串二次推测。

# v2 快照允许的事实状态（SPEC §3.2）：candidate 不得进入，未声明一律回落到投影默认。

# 四态一律按原值投影，不补造缺失值，不传旧兼容键。
























async def run_intake_chain(session, cmd: CommandRequest) -> CommandResponse:
    """执行完整初诊链并返回编排器响应。"""
    from app.core.security import get_current_principal_id

    t_pipe_start = time.time()
    sm = session.state_machine
    # 不与调用方共享可变输入；审核续办只验证同一载荷，不按重试请求重装事实。
    cmd = cmd.model_copy(deep=True)
    facts = cmd.facts or {}
    # v2 快照事实层：存在即按显式 status 投影，不存在保持旧扁平通道语义。
    fact_statuses: Optional[Dict[str, Any]] = None
    # 独立运行标识（ENG-OP-001）：不得由 command_id 末位派生，
    # 否则两个末位相同的命令会在推理/审核记录与运行登记中碰撞。
    invocation_id = f"inv-{uuid.uuid4().hex[:12]}"
    session.current_invocation_id = invocation_id
    if cmd.encounter_type not in ("first_visit", "follow_up"):
        return CommandResponse(
            command_id=cmd.command_id, workflow_id=cmd.workflow_id,
            result=CommandStatus.REJECTED,
            current_state=sm.current_state, current_version=sm.version,
            invocation_id=invocation_id,
            message="encounter_type 只允许 first_visit 或 follow_up",
            data={"error": {"code": "validation_failed", "field": "encounter_type"}},
        )
    operation_snapshot = (
        agent_gateway.capture_operation_snapshot(invocation_id)
        if agent_gateway.is_provider_mode else None
    )
    operation_metadata = operation_snapshot.public_metadata() if operation_snapshot else {}
    task_type = cmd.encounter_type
    # 记录到会话，供调整/研析等后续动作取用真实场景（不再一律退回初诊）
    session.encounter_type = task_type

    snapshot = cmd.input if isinstance(cmd.input, dict) else None
    capture_projection = None
    menu = None
    menu_tcm_label = ""
    safety_input = facts
    step_one = {}
    temporal = None
    has_capture = snapshot is not None and ("capture_schema" in snapshot or "intake_capture" in snapshot)
    # 重试身份按原请求比较；新采集主诉随后归一成前门、账本和模型的共同输入。
    request_payload = _review_request_payload(cmd)
    if has_capture and (task_type != "first_visit" or snapshot.get("schema_version") != _V2_INPUT_SCHEMA
                        or snapshot.get("capture_schema") != "tcm_intake_capture.v1"):
        return _rejected(cmd, sm, invocation_id, "input.capture_schema", "新采集结构仅用于 v2 初次分析")
    if snapshot and snapshot.get("schema_version") in (_V2_INPUT_SCHEMA, _V3_INPUT_SCHEMA, "workbench_input.v4"):
        if has_capture:
            if "chief_complaint" in snapshot:
                complaint = snapshot["chief_complaint"]
                if not isinstance(complaint, str):
                    return _rejected(cmd, sm, invocation_id, "input.chief_complaint", "采集快照主诉必须为文本")
                if (cmd.chief_complaint or "").strip() and cmd.chief_complaint.strip() != complaint.strip():
                    return _rejected(cmd, sm, invocation_id, "chief_complaint", "顶层主诉与采集快照主诉不一致")
                cmd.chief_complaint = complaint.strip()
            else:
                cmd.chief_complaint = (cmd.chief_complaint or "").strip()
            capture = snapshot.get("intake_capture")
            if not isinstance(capture, dict) or set(capture) != {"current", "history"}:
                return _rejected(cmd, sm, invocation_id, "input.intake_capture", "新采集结构须包含 current 和 history")
            try:
                current, history = validate_capture(capture["current"], capture["history"], get_current_principal_id() or "operator")
            except CaptureValidationError as exc:
                return _rejected(cmd, sm, invocation_id, "input.intake_capture", str(exc))
            if any(item["time_scope"] != "current" for item in current) or any(item["time_scope"] != "history" for item in history):
                return _rejected(cmd, sm, invocation_id, "input.intake_capture", "事实时间范围与所属分区不一致")
            capture_projection = build_capture_projection(current, history)
            expected = {item["fact_key"]: item["value"] for item in capture_projection.legacy_facts}
            supplied = cmd.facts or {}
            # 保留原用药核对入口；不得把临床采集投影中的普通四诊项当作药味。
            medication = {key: value for key, value in supplied.items()
                          if not key.startswith("四诊.") and "药" in key and isinstance(value, str)}
            supplied_capture = {key: value for key, value in supplied.items() if key not in medication}
            supplied_snapshot = snapshot.get("facts", [])
            if ((supplied_capture and supplied_capture != expected)
                    or (supplied_snapshot != [] and supplied_snapshot != capture_projection.legacy_facts)):
                return _rejected(cmd, sm, invocation_id, "input.facts", "客户端 facts 与服务端投影不一致",
                                 code="fact_projection_mismatch")
            entry = snapshot.get("entry")
            try:
                if entry is None:
                    menu_ids = []
                elif isinstance(entry, dict):
                    menu_ids = [entry[key] for key in ("group_id", "disease_id") if entry.get(key) is not None]
                    if not menu_ids:
                        raise MenuValidationError("冻结入口需要已登记菜单 ID")
                else:
                    raise MenuValidationError("冻结入口结构非法")
                assets = load_navigation_assets()
                menu = resolve_menu_path(menu_ids, assets)
                if menu.disease_id:
                    registered = assets.traditional.entries.get(menu.disease_id) or assets.lifestyle.entries[menu.disease_id]
                    menu_tcm_label = registered.get("tcmLabel") or ""
            except MenuValidationError as exc:
                return _rejected(cmd, sm, invocation_id, "input.entry", str(exc), code="invalid_menu_path")
            facts = medication
            safety_input = {"菜单初步意图": menu.label, **medication, **dict(sorted(capture_projection.safety_facts.items()))}
            from app.core.workbench_preflight import IntakeSourceError, legacy_safety_screen, normalize_step_one, step_one_safety_facts

            try:
                step_one = normalize_step_one(snapshot, get_current_principal_id() or "operator")
                if "safety_screen" not in step_one:
                    raw_profile = snapshot.get("profile_snapshot")
                    step_one["safety_screen"] = legacy_safety_screen(raw_profile if isinstance(raw_profile, dict) else {})
            except IntakeSourceError as exc:
                return _rejected(cmd, sm, invocation_id, "input", str(exc))
            safety_input.update(step_one_safety_facts(step_one))
        else:
            try:
                v2_facts, fact_statuses = _snapshot_facts(snapshot)
            except _InputRejection as rejection:
                return _rejected(cmd, sm, invocation_id, rejection.field, rejection.message)
            facts = dict(facts)
            facts.update(v2_facts)
            safety_input = facts
    if task_type == "follow_up" and cmd.frozen_input_ref and snapshot:
        step_one = {key: snapshot[key] for key in ("safety_screen", "quick_sensations") if isinstance(snapshot.get(key), dict)}
        temporal = snapshot.get("temporal_context")
        if step_one:
            from app.core.workbench_preflight import step_one_safety_facts
            safety_input = {**safety_input, **step_one_safety_facts(step_one)}
        if isinstance(snapshot.get("time_process"), dict):
            step_one["time_process"] = snapshot["time_process"]
    scope = dict(
        workflow_id=cmd.workflow_id, profile_id=session.profile_id,
        episode_id=session.episode_id, command_id=cmd.command_id, invocation_id=invocation_id,
    )
    run_key = None
    # 1. 前门并联守门（确定性规则优先，不在前门调用 LLM）
    session.broadcast_event("security_gate", {"status": "checking", "message": "正在执行前门急症与配伍禁忌排查"})

    # 工作台是现实就诊通道（SPEC §6.2：v2 请求体带 context_hint:"reality"）：
    # 未显式声明语境时按现实语境送前门，避免普通主诉被判「语境不明」而整条辨证链
    # 卡死在澄清态。自由对话（chat）通道不推定，保留原有澄清机制。
    context_hint = CONTEXT_REALITY if capture_projection is not None else cmd.context_hint
    if cmd.channel is ChannelType.WORKBENCH and not context_hint:
        context_hint = CONTEXT_REALITY
    t_gate0 = time.time()
    gate = preflight_gate.evaluate(
        chief_complaint=cmd.chief_complaint or "",
        facts=safety_input,
        context_hint=context_hint,
    )
    record_call(
        seat="pipeline", action="preflight_check",
        duration_ms=(time.time() - t_gate0) * 1000.0,
        command_id=cmd.command_id,
        **operation_metadata,
    )
    ledger_writer.record_preflight_result(passed=not gate.is_hard_stop, violations=gate.violations, **scope)

    # 语境不明：必须先澄清，未澄清不得出方（也不误判为急症）
    if gate.requires_clarification:
        sm.transition_to(EncounterState.PREFLIGHT_CHECK)
        session.broadcast_event("security_gate", {
            "decision": "clarify", "context_type": gate.context_type,
            "message": gate.message, "options": (gate.clarification_prompt or {}).get("options"),
        })
        return CommandResponse(
            command_id=cmd.command_id, workflow_id=cmd.workflow_id,
            result=CommandStatus.ACCEPTED,
            current_state=sm.current_state, current_version=sm.version, invocation_id=invocation_id,
            message=gate.message,
            data={
                "requires_clarification": True,
                "context_type": gate.context_type,
                "clarification": gate.clarification_prompt,
                "matched_rules": [v["rule_id"] for v in gate.violations],
                "awaiting_state": EncounterState.PREFLIGHT_CHECK.value,
            },
        )

    # 现实急症红旗：硬停止，不进入个体化方药推理
    if gate.is_hard_stop:
        sm.transition_to(EncounterState.PREFLIGHT_CHECK)
        return _hard_stop(session, cmd, scope, gate.violations, stage="preflight")

    herb_input = [v for k, v in facts.items() if isinstance(v, str) and "药" in str(k)]
    preflight_compatibility_alerts = knowledge_engine.check_contraindications(herb_input) if herb_input else []
    if preflight_compatibility_alerts:
        session.broadcast_event("security_gate", {
            "status": "warning", "message": "已记录在用方药的常规配伍警示，将在辨析与审核中核对。",
        })

    if capture_projection is not None and not capture_projection.has_formal_evidence:
        return _rejected(
            cmd, sm, invocation_id, "input.intake_capture",
            "至少需要一条当前已确认四诊 observed 或 denied",
            code="insufficient_confirmed_facts",
        )

    if has_capture:
        from app.core.workbench_preflight import missing_demographics

        profile = snapshot.get("profile_snapshot")
        missing = missing_demographics(profile if isinstance(profile, dict) else {})
        if missing:
            rejected = _rejected(cmd, sm, invocation_id, f"input.profile_snapshot.{missing[0]}",
                                 "请补齐辨证所需的性别与年龄", code="missing_demographics")
            rejected.data["error"]["missing_fields"] = missing
            return rejected

    if has_capture:
        from app.core.temporal_context import TemporalContextError, build_temporal_context
        from app.core.workbench_preflight import workbench_preflight
        from app.core.workbench_scope import is_placeholder_profile

        intake_ref = snapshot.get("intake_ref")
        if intake_ref is not None:
            is_unarchived_placeholder = is_placeholder_profile(session.profile_id) or (
                isinstance(session.profile_id, str)
                and bool(cmd.workflow_id)
                and session.profile_id == f"prof-{cmd.workflow_id}"
            )
            try:
                receipt = workbench_preflight.get_receipt(
                    intake_ref, cmd.workflow_id, None if is_unarchived_placeholder else session.profile_id,
                    get_current_principal_id()
                )
            except IntakeSourceError as exc:
                return _rejected(cmd, sm, invocation_id, "input.intake_ref", str(exc), code=exc.code)
            relevant_profile = {key: profile.get(key) for key in ("age", "gender", "menstrual_status", "pregnancy_status", "lactation_status")}
            if (receipt.menu != menu
                    or receipt.intake["chief_complaint"].strip() != (cmd.chief_complaint or "").strip()
                    or any(receipt.intake.get(key) != step_one.get(key)
                           for key in ("safety_screen", "quick_sensations", "temporal_override", "time_process"))
                    or any(receipt.intake["profile_context"].get(key) != value
                           for key, value in relevant_profile.items())):
                return _rejected(cmd, sm, invocation_id, "input.intake_ref",
                                 "首步资料已变化，请重新预检", code="stale_context")
            temporal = receipt.temporal_context
        else:
            try:
                temporal = build_temporal_context(step_one.get("temporal_override"))
            except TemporalContextError:
                # Fixed collection remains usable when the local clock cannot supply background.
                pass

    sm.transition_to(EncounterState.PREFLIGHT_CHECK)
    # 前门通过后才建立档案容器。容器不是正式健康档案。
    from app.core.workbench_scope import ensure_scope_container

    t_scope0 = time.time()
    try:
        ensure_scope_container(session, cmd)
        record_call(
            seat="pipeline", action="scope_container",
            duration_ms=(time.time() - t_scope0) * 1000.0,
            command_id=cmd.command_id,
        )
    except Exception as exc:
        record_call(
            seat="pipeline", action="scope_container",
            duration_ms=(time.time() - t_scope0) * 1000.0,
            command_id=cmd.command_id, error_category=type(exc).__name__,
        )
        return CommandResponse(
            command_id=cmd.command_id, workflow_id=cmd.workflow_id,
            result=CommandStatus.STATE_CONFLICT if getattr(exc, "code", None) in ("workflow_busy", "recovery_verification_required") else CommandStatus.PERSISTENCE_FAILED,
            current_state=sm.current_state, current_version=sm.version,
            invocation_id=invocation_id,
            message=f"档案容器未建立，未调用模型：{exc}",
            data={"error": {"code": getattr(exc, "code", None) or "persistence_failed"}},
        )

    # 容器可能刚把占位 ID 铸造成真实作用域；后续记录和冻结摘要使用真实 ID。
    scope.update(profile_id=session.profile_id, episode_id=session.episode_id)
    analysis_input = None
    if capture_projection is not None:
        analysis_input = {
            "input_snapshot_id": str(uuid.uuid4()),
            "input_digest": compute_intake_digest(
                scope, cmd.chief_complaint or "", snapshot.get("entry"),
                snapshot.get("profile_snapshot") or {},
                capture_projection.current, capture_projection.history,
                safety_screen=step_one.get("safety_screen"),
                time_process=step_one.get("time_process"),
                quick_sensations=step_one.get("quick_sensations"),
                temporal_context=temporal,
            ),
            **{key: step_one[key] for key in ("quick_sensations", "safety_screen") if key in step_one},
            **({"temporal_context": temporal} if temporal is not None else {}),
        }

    from app.core.workbench_evidence import collect_evidence

    run_key = None
    principal = get_current_principal_id()
    if cmd.channel is ChannelType.WORKBENCH and principal and session.profile_id and session.episode_id:
        run_key = analysis_runs.create(
            principal_id=principal, profile_id=session.profile_id, episode_id=session.episode_id,
            workflow_id=cmd.workflow_id, command_id=cmd.command_id,
            kind='follow_up' if task_type == 'follow_up' else 'initial',
            metadata=dict(original_command_id=cmd.command_id, invocation_id=invocation_id,
                          request_hash=sha256(request_payload.encode()).hexdigest(),
                          input_snapshot_id=(analysis_input or {}).get('input_snapshot_id'),
                          input_digest=(analysis_input or {}).get('input_digest')),
        )
        event = analysis_runs.store.replay(**analysis_runs.scopes[run_key], run_id=run_key[2], after_seq=0)[0]
        session.broadcast_event('run_started', event)
    t_ev0 = time.time()
    query = cmd.chief_complaint or ""
    if not _run_event(session, run_key, 'retrieval_started', {'stage_started_at_ms': now_ms()},
                      state='retrieval', stage='retrieval'):
        return _run_lost(session, cmd, run_key)
    if run_key is None:
        evidence = collect_evidence(query)
    else:
        evidence_profile = {key: value for key, value in
                            ((snapshot or {}).get('profile_snapshot') or {}).items()
                            if key in ('age', 'gender', 'menstrual_status', 'pregnancy_status')}
        if isinstance(temporal, dict) and temporal.get('season'):
            evidence_profile['season'] = temporal['season']
        evidence = await asyncio.to_thread(collect_evidence, query, limit=5,
                                           frozen_terms=_frozen_terms(query, facts, fact_statuses, capture_projection),
                                           profile_context=evidence_profile)
        projected = evidence_view(evidence)
        if not _run_event(session, run_key, 'evidence_ready', {'evidence': projected, 'reused': False}, evidence=projected):
            return _run_lost(session, cmd, run_key)
    record_call(
        seat="pipeline", action="evidence_retrieval",
        duration_ms=(time.time() - t_ev0) * 1000.0,
        command_id=cmd.command_id,
    )
    session.last_evidence = evidence

    # 2. 采集与事实确认
    sm.transition_to(EncounterState.INTAKE_ACTIVE)

    # R3-3 三态投影：在写入账本与调用任何模型之前，先把扁平提交载荷投影为
    # 阳性 / 阴性 / 未采集三态。此投影同时承载候选隔离硬门禁（§4.7）：
    # `project_facts()` 内部真实调用 `assert_no_candidate_in_envelope()`，
    # 候选事实（Agent 生成、待操作者确认）一旦混入即在此显式中断，
    # 绝不进入推演、绝不写账本。复用既有 FactItem / FactStatus / FactCollection，
    # 不新建平行模型。
    channel_value = cmd.channel.value
    coverage_task_type = "first_visit" if cmd.encounter_type == "first_visit" else "follow_up"
    generate_unobserved = (
        channel_value == ChannelType.WORKBENCH.value
        and coverage_task_type in FOUR_DIAGNOSIS_TASK_TYPES
    )
    if capture_projection is not None:
        observed_facts = {
            item["key"]: item["value"] for item in capture_projection.current
            if item["state"] == "observed"
        }
        assembly_negative = {
            item["key"]: normalize_negative_fact(item["value"]) for item in capture_projection.current
            if item["state"] == "denied"
        }
        assembly_unknown = {
            item["key"]: normalize_unknown_fact(item["value"]) for item in capture_projection.current
            if item["state"] == "unknown"
        }
        assembly_unobserved = [
            item["key"] for item in capture_projection.current
            if item["state"] == "unobserved"
        ]
        projected_statuses = {
            item["key"]: FactStatus(item["state"]) for item in capture_projection.current
        }
        ledger_statuses = _ledger_fact_statuses(facts, projected_statuses)
        ledger_facts = dict(facts)
        for item in capture_projection.current:
            if item["state"] != "unobserved" and item["value"] is not None:
                ledger_facts[item["key"]] = item["value"]
        fact_projection = SimpleNamespace(
            negative_facts=assembly_negative,
            unknown_facts=assembly_unknown,
            unobserved_declarations=assembly_unobserved,
            authoritative_facts={**facts, **observed_facts},
        )
    else:
        fact_projection = project_facts(
            facts, generate_unobserved=generate_unobserved, statuses=fact_statuses
        )
        assembly_negative = dict(fact_projection.negative_facts)
        assembly_unknown = dict(fact_projection.unknown_facts)
        for key, explicit_status in (fact_statuses or {}).items():
            if not key.startswith("四诊.") and explicit_status in (FactStatus.DENIED, FactStatus.UNKNOWN):
                fact_projection.authoritative_facts.pop(key, None)
                if explicit_status is FactStatus.DENIED:
                    assembly_negative[key] = normalize_negative_fact(facts[key])
                else:
                    assembly_unknown[key] = normalize_unknown_fact(facts[key])
                    fact_projection.unknown_facts[key] = assembly_unknown[key]
        assembly_unobserved = (
            list(fact_projection.unobserved_declarations) if generate_unobserved else []
        )
        projected_statuses = {**(fact_statuses or {}), **{k: item.status for k, item in fact_projection.collection.facts.items()}}
        ledger_statuses = _ledger_fact_statuses(facts, projected_statuses)
        ledger_facts = {
            k: v for k, v in facts.items()
            if ledger_statuses.get(k, FactStatus.OBSERVED) is not FactStatus.UNOBSERVED
        }

    admission_fact_baseline = _record_facts_and_freeze_baseline(
        should_freeze=task_type == "first_visit" and channel_value == ChannelType.WORKBENCH.value,
        channel=channel_value, facts=ledger_facts, chief_complaint=cmd.chief_complaint,
        encounter_type=task_type,
        **({"capture_schema": "tcm_intake_capture.v1",
            "step1_intake": {"profile_snapshot": {key: value for key, value in (snapshot.get("profile_snapshot") or {}).items() if key != "phone"},
                             "entry": snapshot.get("entry"), "chief_complaint": cmd.chief_complaint or "",
                             "safety_screen": step_one.get("safety_screen") or {},
                             "time_process": step_one.get("time_process"),
                             **{key: step_one[key] for key in ("quick_sensations",) if key in step_one},
                             "temporal_context": temporal},
            "capture_current": capture_projection.current,
            "capture_history": capture_projection.history} if capture_projection is not None else
           {"step1_intake": {**step_one, "temporal_context": temporal}}
           if task_type == "follow_up" and cmd.frozen_input_ref and (step_one or temporal) else {}),
        fact_statuses=ledger_statuses,
        unobserved_declarations=(
            fact_projection.unobserved_declarations if generate_unobserved else None
        ),
        **scope,
    )

    # UI 席追问：仅在初诊且非 v2/v3 快照（未在推理前完成补问）时调用。
    # 复诊 (follow_up) 或已提交 v2/v3 快照时，UI Agent 在该次推理链中退场（SPEC §4.2 / T03）。
    ui_result: Dict[str, Any] = {}
    if task_type != "follow_up" and not (
        snapshot and snapshot.get("schema_version") in (_V2_INPUT_SCHEMA, _V3_INPUT_SCHEMA, "workbench_input.v4")
    ):
        ui_result = await asyncio.to_thread(
            agent_gateway.run_ui,
            facts, task_type=task_type, invocation_id=invocation_id,
            chief_complaint=cmd.chief_complaint or "",
            channel=channel_value, scenario=task_type,
            negative_facts=assembly_negative,
            unknown_facts=fact_projection.unknown_facts,
            unobserved_declarations=assembly_unobserved,
            operation_snapshot=operation_snapshot,
        )
        if run_key is not None and not analysis_runs.is_current(run_key):
            return _run_lost(session, cmd, run_key)
        if ui_result.get("follow_up_questions"):
            session.broadcast_event("intake_question", {
                "questions": ui_result["follow_up_questions"],
                "anchor": ui_result.get("anchor"),
            })

    sm.transition_to(EncounterState.FACT_CONFIRMATION)
    sm.transition_to(EncounterState.READY_FOR_REASONING)

    # 3. 六层上下文装配（真实检索证据）
    sm.transition_to(EncounterState.REASONING_1)
    
    # Phase D: 若为复诊 (follow_up)，从真实 OpenViking 回读前次处方及已确认历史事实
    # R3-3：以投影后的 observed 层为推演事实源，阴性取值不再以「阳性」身份下传。
    authoritative_facts = dict(fact_projection.authoritative_facts)

    # 模型输入白名单（SPEC §3.2 / §6.2 / T05）：
    # 年龄、性别、既往慢病、过敏史、手术史、生理情况、病症入口、自述、事实、补问问答进入模型；
    # 姓名与手机号绝对不进入任何模型调用。
    complaint_text = (cmd.chief_complaint or (snapshot.get("chief_complaint") if snapshot else "") or "").strip()
    if complaint_text:
        authoritative_facts["患者主诉"] = complaint_text

    if step_one.get("time_process"):
        authoritative_facts["time_process"] = {
            key: value for key, value in step_one["time_process"].items() if key != "confirmed_by"
        }
    if preflight_compatibility_alerts:
        authoritative_facts["常规配伍警示"] = preflight_compatibility_alerts
    if temporal is not None:
        authoritative_facts["temporal_context"] = temporal
    if "quick_sensations" in step_one:
        authoritative_facts["quick_sensations"] = step_one["quick_sensations"]
    safety_screen = step_one.get("safety_screen")
    if safety_screen is not None:
        authoritative_facts["safety_screen"] = {
            key: {field: observation[field] for field in ("state", "values", "original_text")}
            for key, observation in safety_screen.items()
        }

    if snapshot and isinstance(snapshot.get("profile_snapshot"), dict):
        prof = snapshot["profile_snapshot"]
        model_profile: Dict[str, Any] = {}
        raw_gender = prof.get("gender")
        if raw_gender in ("male", "female", "男", "女"):
            model_profile["性别"] = "女" if raw_gender in ("female", "女") else "男"
        if prof.get("age") is not None and str(prof.get("age")).strip():
            model_profile["年龄"] = f"{prof['age']}岁"
        if safety_screen is None and prof.get("chronic_diseases"):
            model_profile["既往慢病"] = prof["chronic_diseases"]
        if safety_screen is None and prof.get("allergies"):
            model_profile["过敏史"] = prof["allergies"]
        if safety_screen is None and prof.get("surgery_history") in ("none", "has", "无手术史", "有既往手术"):
            model_profile["手术史"] = "有既往手术" if prof["surgery_history"] in ("has", "有既往手术") else "无手术史"
            if prof.get("surgery_detail"):
                model_profile["手术详情"] = prof["surgery_detail"]
        for key, label in (
            ("menstrual_status", "生理情况"), ("pregnancy_status", "妊娠状态"), ("lactation_status", "哺乳状态"),
        ):
            if prof.get(key) is not None:
                model_profile[label] = prof[key]
        if model_profile:
            authoritative_facts["患者画像"] = model_profile

    if menu is not None:
        if menu.label:
            authoritative_facts["病症入口"] = {"导诊主标": menu.label, "中医病名": menu_tcm_label}
    elif snapshot and isinstance(snapshot.get("entry"), dict):
        entry = snapshot["entry"]
        if entry.get("plain_label") or entry.get("disease_name"):
            authoritative_facts["病症入口"] = {
                "导诊主标": entry.get("plain_label") or "",
                "中医病名": entry.get("disease_name") or "",
            }

    follow_up_history = {}
    if task_type == "follow_up":
        from app.core.follow_up_engine import follow_up_engine
        source_ep = getattr(session, "source_episode_id", None) or (snapshot or {}).get("source_episode_id")
        exec_report = snapshot.get("confirmed_execution_report") if snapshot else None
        execution_source = None
        baseline_workflow = None
        if cmd.frozen_input_ref:
            from app.core.feedback_session_manager import feedback_session_manager

            frozen = feedback_session_manager.get_frozen_snapshot(cmd.frozen_input_ref["input_snapshot_id"])
            if frozen is None:
                raise ValueError("复诊冻结副本不可用，禁止调用模型")
            frozen_input = frozen.input
            follow_up_history = getattr(frozen_input, "follow_up_reference", None) or {}
            confirmation = getattr(frozen_input, "baseline_confirmation", None) or {}
            baseline_workflow = confirmation.get("workflow_id")
            source_ep = confirmation.get("source_episode_id") or getattr(frozen_input, "source_episode_id", None) or source_ep
            binding = frozen.execution_binding
            exec_report = None
            if binding is not None:
                binding_data = binding.model_dump(mode="json", exclude_unset=True)
                exec_report = binding_data["report"]
                execution_source = {
                    key: binding_data[key] for key in ("message_id", "version", "report_sha256")
                }
                execution_source["execution_binding_sha256"] = frozen.receipt.execution_binding_sha256
        if not follow_up_history:
            follow_up_history = follow_up_engine.get_last_visit_context(
                session.profile_id, source_ep, **({"workflow_id": baseline_workflow} if baseline_workflow else {}),
            )
        if follow_up_history.get("schema_version") in _FOLLOW_UP_REFERENCE_SCHEMAS:
            authoritative_facts["历史就诊基准"] = {
                key: value for key, value in follow_up_history.items()
                if key in _FOLLOW_UP_REFERENCE_MODEL_FIELDS
            }
        elif follow_up_history.get("has_history"):
            authoritative_facts["历史就诊基准"] = follow_up_history

        authoritative_facts["实际服药执行"] = (
            {key: exec_report.get(key) for key in (
                "recommendation_id", "run_id", "target_version", "state", "actual_description",
                "reported_at", "started_at", "stopped_at",
            )} if isinstance(exec_report, dict) else None
        )
        authoritative_facts["执行报告绑定来源"] = execution_source

    # 版本指纹取自配置与 bundle 快照：装配只在 runtime 内发生一次，
    # 不再为取版本预先装配（本工程SPEC §2.2 / §6.2）。
    versions = config_versions_from_bundle()

    if run_key is not None:
        analysis_runs.execution_artifacts[run_key] = (session, cmd, IntakeReviewContinuation(
            request_payload=request_payload, principal_id=get_current_principal_id(),
            profile_id=session.profile_id, episode_id=session.episode_id, state_version=sm.version,
            round_no=1, inference={}, inference_record={}, authoritative_facts=deepcopy(authoritative_facts),
            model_context=deepcopy(dict(channel=channel_value, scenario=task_type, evidence=evidence,
                negative_facts=assembly_negative, unknown_facts=assembly_unknown,
                unobserved_declarations=assembly_unobserved,
                fact_capture=capture_projection.model_layers if capture_projection else None)),
            operation_snapshot=operation_snapshot, follow_up_history=deepcopy(follow_up_history),
            scope=scope, versions=versions, analysis_input=analysis_input, ui_result=ui_result,
            start_time=t_pipe_start, admission_fact_baseline=admission_fact_baseline, run_key=run_key,
        ), None)

    # 4. 首轮推理 + 首轮审核
    session.broadcast_event("thinking_token", {"message": "推理辨证席正在多维辨证推演..."})
    if not _run_event(session, run_key, 'reasoning_started',
                      dict(attempt=1, max_attempts=2, deadline_ms=now_ms() + 90000),
                      state='reasoning', stage='reasoning'):
        return _run_lost(session, cmd, run_key)
    reasoning_t0 = time.perf_counter()
    try:
        inference = await asyncio.to_thread(
            agent_gateway.run_reasoning,
            authoritative_facts, task_type=task_type, round_no=1,
            invocation_id=invocation_id, channel=channel_value,
            negative_facts=assembly_negative, unknown_facts=assembly_unknown,
            unobserved_declarations=assembly_unobserved,
            scenario=task_type, evidence=evidence,
            operation_snapshot=operation_snapshot,
            fact_capture=capture_projection.model_layers if capture_projection else None,
        )
    except Exception:
        if run_key is not None and not analysis_runs.is_current(run_key):
            return _run_lost(session, cmd, run_key)
        _run_failure(session, run_key, 'reasoning', 'dependency_unavailable', 'reasoning')
        raise
    reasoning_duration_ms = max(0, int(round((time.perf_counter() - reasoning_t0) * 1000)))
    committed, inference_record = _run_write(run_key, lambda: ledger_writer.record_inference(
        reasoning_duration_ms=reasoning_duration_ms, round_no=1, inference=inference, config_versions=versions, **scope))
    if not committed:
        return _run_lost(session, cmd, run_key)
    if run_key is not None:
        preview = dict(inference=inference_view(inference, task_type), reasoning_version=1,
                       reasoning_duration_ms=reasoning_duration_ms)
        if not _run_event(session, run_key, 'reasoning_ready', preview, state='reasoning_visible', reasoning=preview):
            return _run_lost(session, cmd, run_key)

    sm.transition_to(EncounterState.REVIEW_1)
    continuation = IntakeReviewContinuation(
        request_payload=request_payload, principal_id=get_current_principal_id(),
        profile_id=session.profile_id, episode_id=session.episode_id,
        state_version=sm.version, round_no=1, inference=deepcopy(inference),
        inference_record=inference_record, authoritative_facts=deepcopy(authoritative_facts),
        model_context=deepcopy(dict(
            channel=channel_value, scenario=task_type, evidence=evidence,
            negative_facts=assembly_negative, unknown_facts=assembly_unknown,
            unobserved_declarations=assembly_unobserved,
            fact_capture=capture_projection.model_layers if capture_projection else None,
        )),
        operation_snapshot=operation_snapshot, follow_up_history=deepcopy(follow_up_history),
        scope=scope, versions=versions, analysis_input=analysis_input, ui_result=ui_result,
        start_time=t_pipe_start, admission_fact_baseline=admission_fact_baseline, run_key=run_key,
    )
    if run_key is not None:
        analysis_runs.execution_artifacts[run_key] = (session, cmd, continuation, None)
    return await continue_intake_review(session, cmd, continuation)


@serialized_write
def _record_facts_and_freeze_baseline(*, should_freeze, **kwargs):
    ledger_writer.record_fact_asserted(**kwargs)
    if should_freeze:
        try:
            from app.core.review_resume_service import review_resume_service
            return review_resume_service.fact_baseline(kwargs["profile_id"], kwargs["episode_id"], kwargs["workflow_id"])
        except Exception:
            import logging
            logging.getLogger(__name__).exception("受理时事实基线不可核验，失败后将禁止续审")
    return None
