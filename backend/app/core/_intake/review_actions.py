from __future__ import annotations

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

def _review_state_changed(session, cmd: CommandRequest) -> CommandResponse:
    sm = session.state_machine
    return CommandResponse(
        command_id=cmd.command_id, workflow_id=cmd.workflow_id, result=CommandStatus.STATE_CONFLICT,
        current_state=sm.current_state, current_version=sm.version,
        message="接诊状态已变更，本次审核结果未采用",
        data={"error": {"code": "review_state_changed"}},
    )


async def continue_intake_review(session, cmd: CommandRequest, continuation: IntakeReviewContinuation) -> CommandResponse:
    """继续审核；仅审核模型调用明确失败时才重新保存续办点。"""
    sm = session.state_machine
    run_key = continuation.run_key
    round_no = continuation.round_no
    scope = continuation.scope  # 沿用原 command_id 与 invocation_id，保持账本记录成对。
    invocation_id = scope["invocation_id"]
    session.current_invocation_id = invocation_id
    versions = continuation.versions
    operation_snapshot = continuation.operation_snapshot
    inference = deepcopy(continuation.inference)
    inference_record = continuation.inference_record
    authoritative_facts = deepcopy(continuation.authoritative_facts)
    model_context = deepcopy(continuation.model_context)
    evidence = model_context["evidence"]
    task_type = model_context["scenario"]
    channel_value = model_context["channel"]
    follow_up_history = continuation.follow_up_history

    is_retry = getattr(session, "intake_review_retry", None) is continuation
    session.intake_review_retry = None
    session.last_result = {"review_status": "running"}
    if not is_retry:
        session.broadcast_event("intermediate_result", {"inference": deepcopy(inference), "evidence": deepcopy(evidence)})
    from app.core.decision_normalizer import DecisionNormalizationError, apply_compatibility_alerts, normalize_review_verdict

    compatibility_alerts = _if_attr('_check_prescription_safety')(inference)
    review_facts = deepcopy(authoritative_facts)
    if compatibility_alerts:
        review_facts["compatibility_alerts"] = compatibility_alerts
    if task_type == "follow_up":
        history = authoritative_facts.get("历史就诊基准") or {}
        previous = _if_attr('_prescription_herb_names')(history) or _if_attr('_prescription_herb_names')({"herbs": history.get("last_herbs")})
        current = _if_attr('_prescription_herb_names')(inference)
        if previous and current:
            review_facts["前后方药对照"] = {"上次药味": previous, "本次候选药味": current}

    encounter_scope = {"profile_id": continuation.profile_id, "episode_id": continuation.episode_id}
    if not _if_attr('_run_event')(session, run_key, 'review_started',
                      dict(attempt=1, max_attempts=2, deadline_ms=now_ms() + 75000, reasoning_version=round_no),
                      state='reviewing', stage='review'):
        return _if_attr('_run_lost')(session, cmd, run_key)
    review_t0 = time.perf_counter()
    try:
        raw_review = await asyncio.to_thread(
            agent_gateway.run_review,
            deepcopy(review_facts), deepcopy(inference), round_no=round_no,
            invocation_id=invocation_id, operation_snapshot=operation_snapshot, **deepcopy(model_context),
        )
        review_duration_ms = max(0, int(round((time.perf_counter() - review_t0) * 1000)))
        if run_key is not None and not analysis_runs.is_current(run_key):
            return _if_attr('_run_lost')(session, cmd, run_key)
        if not continuation.is_current(session):
            return _if_attr('_review_state_changed')(session, cmd)
        workbench_context = None
        if channel_value == ChannelType.WORKBENCH.value:
            rules = {}
            if operation_snapshot is not None and hasattr(operation_snapshot, 'traditional_units'):
                weights, units = agent_gateway.snapshot_unit_rules(operation_snapshot)
                rules = dict(weights_and_measures=weights, traditional_units=units)
            workbench_context = dict(candidate=inference, facts=review_facts, rules=rules, evidence=evidence,
                                     unknown_facts=model_context.get('unknown_facts') or {})
        review = normalize_review_verdict(raw_review, round_no=round_no, workbench_context=workbench_context)
    except (ModelSeatFailure, DecisionNormalizationError) as exc:
        if run_key is not None and not analysis_runs.is_current(run_key):
            return _if_attr('_run_lost')(session, cmd, run_key)
        if not continuation.is_current(session):
            return _if_attr('_review_state_changed')(session, cmd)
        # 冻结复诊的受理属于持久事务：不绕过原受理/核验流程进行模型重放。
        # 未建立并回读跨重启恢复记录前，不得承诺原键可以安全续审。
        retry_review = False
        session.intake_review_retry = None
        if task_type == "first_visit" and channel_value == ChannelType.WORKBENCH.value and cmd.frozen_input_ref is None:
            try:
                from app.core.review_resume_service import review_resume_service
                review_resume_service.save_continuation(continuation)
                retry_review = True
                session.intake_review_retry = continuation
            except Exception:
                import logging
                logging.getLogger(__name__).exception("审核恢复记录未能安全保存")
        session.last_result = {"review_status": "failed"}
        invalid_output = isinstance(exc, DecisionNormalizationError)
        data = {
            "error_type": "invalid_output" if invalid_output else "model_unavailable",
            "seat": "review_agent" if invalid_output else exc.seat,
            "category": "invalid_review_verdict" if invalid_output else exc.category,
            "review_status": "failed", "retry_review": retry_review, "review_round": round_no,
            "encounter_scope": encounter_scope,
        }
        if not retry_review and task_type == "first_visit" and channel_value == ChannelType.WORKBENCH.value:
            data["error"] = {"code": "review_recovery_verification_required"}
        _if_attr('_run_failure')(session, run_key, 'review', 'invalid_output' if invalid_output else 'dependency_unavailable',
                     'review' if retry_review or run_key in analysis_runs.execution_artifacts else 'none')
        failure = "审核结果未通过校验" if invalid_output else "审核席调用失败"
        message = f"{failure}，审核恢复状态待核验"
        session.broadcast_event("error", {**data, "message": message, "command_id": cmd.command_id})
        return CommandResponse(
            command_id=cmd.command_id, workflow_id=cmd.workflow_id, invocation_id=invocation_id,
            result=CommandStatus.MODEL_FAILED, current_state=sm.current_state, current_version=sm.version,
            message=message,
            data=data,
        )

    # Phase D: 首轮前后自洽性审核 (前后矛盾退回第 2 轮或争议)
    if round_no == 1 and task_type == "follow_up" and (
        follow_up_history.get("has_history")
        or (follow_up_history.get("schema_version") in _if_attr('_FOLLOW_UP_REFERENCE_SCHEMAS')
            and follow_up_history.get("status") == "verified")
    ):
        from app.core.follow_up_engine import follow_up_engine
        f_objections = follow_up_engine.verify_consistency(authoritative_facts, inference, follow_up_history)
        if f_objections:
            review["objections"] = (review.get("objections") or []) + f_objections
            if channel_value == ChannelType.WORKBENCH.value:
                review['unresolved_conflicts'] = (review.get('unresolved_conflicts') or []) + f_objections
                if review['decision'] == Decision.PASS.value:
                    review.update(decision=Decision.LOW_CONFIDENCE.value, band='amber', confidence_display='争议',
                                  review_action='none', candidate_disposition='accept')
            elif review["decision"] == Decision.PASS.value:
                review["decision"] = Decision.RETRY.value
                review["confidence_display"] = "争议"

    review = apply_compatibility_alerts(review, [*authoritative_facts.get("常规配伍警示", []), *compatibility_alerts])
    committed, review_record = _if_attr('_run_write')(run_key, lambda: ledger_writer.record_review(
        review_duration_ms=review_duration_ms, round_no=round_no, review=review, config_versions=versions, **scope))
    if not committed:
        return _if_attr('_run_lost')(session, cmd, run_key)
    session.broadcast_event("review_verdict", {
        "round": round_no,
        "review": review,
        "workflow_id": cmd.workflow_id,
        "command_id": cmd.command_id,
        "review_version": review.get("review_version", round_no),
    })

    # 4.1 红标一次受限反问（SPEC §5 / §6.2）
    # 触发门由服务端权威 review_action 决定：硬门与二轮均不会得到 challenge 动作。
    if (round_no == 1 and review.get("decision") not in {Decision.RETRY.value, Decision.HARD_STOP.value}
            and review.get("review_action") == "challenge" and review.get("challenge")):
        challenge_text = str(review["challenge"])
        session.broadcast_event("review_challenge_requested", {
            "command_id": cmd.command_id,
            "workflow_id": cmd.workflow_id,
            "review_version": review.get("review_version", 1),
            "challenge": challenge_text,
            "band": review.get("band", "red"),
            "review_action": "challenge",
        })
        ledger_writer.record_review_challenge_requested(
            review_version=review.get("review_version", 1),
            challenge=challenge_text,
            band=review.get("band", "red"),
            basis_refs=[i.get("basis_refs") for i in review.get("issues", []) if i.get("basis_refs")],
            config_versions=versions,
            **scope,
        )

        from app.core.decision_normalizer import evaluate_challenge_reply

        challenge_status = "unavailable"
        challenge_reply = None
        challenge_result = "unavailable"
        challenge_result_reason = "未收到反问答复或模型席位失败"
        reply_dict = None
        try:
            reply_dict = await asyncio.to_thread(
                agent_gateway.run_challenge,
                authoritative_facts,
                candidate=inference,
                challenge=challenge_text,
                objections=review.get("objections") or [],
                issues=review.get("issues") or [],
                task_type=task_type,
                invocation_id=invocation_id,
                channel=channel_value,
                scenario=task_type,
                operation_snapshot=operation_snapshot,
            )
        except Exception as exc:
            challenge_result_reason = f"反问席位调用失败: {type(exc).__name__}"

        if run_key is not None and not analysis_runs.is_current(run_key):
            return _if_attr('_run_lost')(session, cmd, run_key)
        if not continuation.is_current(session):
            return _if_attr('_review_state_changed')(session, cmd)
        if reply_dict:
            challenge_result, challenge_result_reason = evaluate_challenge_reply(
                reply_dict,
                declared_fact_keys=set(authoritative_facts.keys()),
                declared_evidence_refs=set(
                    str(r) for r in ((inference or {}).get("knowledge_refs") or [])
                ),
            )
            if challenge_result in ("supported", "insufficient"):
                challenge_status = "replied"
                challenge_reply = {
                    "stance": reply_dict.get("stance"),
                    "rationale": reply_dict.get("rationale"),
                    "proposed_changes": reply_dict.get("proposed_changes", []),
                    "fact_refs": reply_dict.get("fact_refs", []),
                    "evidence_refs": reply_dict.get("evidence_refs", []),
                }

        review["challenge_status"] = challenge_status
        review["challenge_reply"] = challenge_reply
        review["challenge_result"] = challenge_result
        review["challenge_result_reason"] = challenge_result_reason

        session.broadcast_event("review_challenge_replied", {
            "command_id": cmd.command_id,
            "workflow_id": cmd.workflow_id,
            "review_version": review.get("review_version", 1),
            "challenge": challenge_text,
            "band": review.get("band", "red"),
            "challenge_status": challenge_status,
            "challenge_reply": challenge_reply,
            "review_action": "challenge",
            "challenge_result": challenge_result,
            "challenge_result_reason": challenge_result_reason,
        })
        # 失败路径同样必须留下终态账本事件，不得只留 REQUESTED（SPEC §5.3 / §6.3）
        ledger_writer.record_review_challenge_replied(
            review_version=review.get("review_version", 1),
            challenge_reply=challenge_reply,
            challenge_status=challenge_status,
            challenge_result=challenge_result,
            challenge_result_reason=challenge_result_reason,
            config_versions=versions,
            **scope,
        )

    blocked = review['decision'] == Decision.HARD_STOP.value or review.get('candidate_disposition') == 'blocked'
    retry = not blocked and review['decision'] == Decision.RETRY.value
    outcome = 'blocked' if blocked else 'retry' if retry else 'warning' if review.get('band') in {'yellow', 'amber', 'red'} else 'clear'
    review_version = review.get('review_version', round_no)
    if retry:
        def unique(values):
            return list(dict.fromkeys(value.strip() for value in values if isinstance(value, str) and value.strip()))

        issues = review.get('issues') or []
        if workbench_context is not None:
            from app.core.decision_normalizer import _verified_workbench_correction
            issues = [issue for issue in issues if _verified_workbench_correction(issue, workbench_context)]
        objections = unique(issue.get('description') for issue in issues) if workbench_context is not None else unique(review.get('objections') or [])
        reasons = unique([issue.get('description') for issue in issues] + objections)
        request = dict(review_version=review_version, reasoning_version=round_no, retry_available=round_no == 1,
                       retry_reasons=reasons, objections=objections,
                       correction_requests=unique(issue.get('correction_request') for issue in issues))
        if not reasons:
            _if_attr('_run_failure')(session, run_key, 'review', 'invalid_output', 'none')
            return _if_attr('_review_state_changed')(session, cmd)
    projected = review_view(review)
    if not _if_attr('_run_event')(session, run_key, 'review_ready', dict(review=projected, reasoning_version=round_no,
                      review_version=review_version, outcome=outcome, review_duration_ms=review_duration_ms), review=projected,
                      state='blocked' if blocked else None):
        return _if_attr('_run_lost')(session, cmd, run_key)
    if (run_key is not None and not blocked and continuation.operation_snapshot is not None
            and {'negative_facts', 'unknown_facts', 'unobserved_declarations'} <= model_context.keys()):
        discussion = dict(
            facts=deepcopy(dict(observed=authoritative_facts, denied=model_context['negative_facts'],
                                unknown=model_context['unknown_facts'], unobserved=model_context['unobserved_declarations'])),
            inference=deepcopy(inference), review=deepcopy(review), evidence=deepcopy(evidence),
            scenario=model_context['scenario'], retry_requested=retry,
            operation_snapshot=continuation.operation_snapshot,
            reasoning_version=round_no, review_version=review_version,
        )
        accepted, _ = analysis_runs.commit_if_current(
            run_key, lambda: analysis_runs.discussion_artifacts.__setitem__(run_key, discussion),
        )
        if not accepted:
            return _if_attr('_run_lost')(session, cmd, run_key)
    if retry:
        if not _if_attr('_run_event')(session, run_key, 'review_retry_requested', request, state='retry_pending',
                          retry_request=request, retry_resolution='pending'):
            return _if_attr('_run_lost')(session, cmd, run_key)
        if run_key is not None:
            analysis_runs.execution_artifacts[run_key] = (session, cmd, continuation, (review, review_record, request))
        session.intake_review_retry_pending = continuation
        return CommandResponse(command_id=cmd.command_id, workflow_id=cmd.workflow_id, invocation_id=invocation_id,
                               current_state=sm.current_state, current_version=sm.version, result=CommandStatus.ACCEPTED,
                               data={'analysis_run': analysis_runs.snapshot_for(run_key) if run_key else None,
                                     'review_retry_requested': request})

    # 6. 审核硬拦截
    if blocked:
        session.last_decision = review["decision"]
        session.last_band = review.get("band")
        session.last_review_version = review.get("review_version", 1)
        session.broadcast_event("review_verdict", {"final_review": review, "review": review})
        return _if_attr('_hard_stop')(session, cmd, scope, [], stage="review", review=review)

    return await _if_attr('publish_reviewed_intake')(session, cmd, continuation, review, review_record)


async def execute_analysis_action(key, artifact, action, payload):
    from dataclasses import replace
    from app.core.orchestrator import orchestrator

    session, original, previous, verdict = artifact
    cmd = original.model_copy(update={'command_id': payload['command_id']})
    continuation = replace(previous, run_key=key)
    choice = payload.get('choice')
    analysis_runs.execution_artifacts[key] = (session, cmd, continuation, verdict)
    if choice == 'keep_current':
        response = await _if_attr('publish_reviewed_intake')(session, cmd, continuation, *verdict[:2], kept=True)
    elif action == 'retry-review':
        response = await _if_attr('continue_intake_review')(session, cmd, continuation)
    else:
        sm = session.state_machine
        context = deepcopy(continuation.model_context)
        scenario = context['scenario']
        round_no = 2 if choice == 'regenerate' else continuation.round_no
        feedback = None
        if round_no == 2:
            review, review_record, request = verdict
            feedback = dict(review_id=(review_record or {}).get('event_id'), raw_decision=review['decision'],
                            issues=review.get('issues') or [], **{k: request[k] for k in
                            ('retry_reasons', 'objections', 'correction_requests')})
            if choice == 'regenerate':
                current, _ = _if_attr('_run_write')(key, lambda: sm.transition_to(EncounterState.REASONING_2))
                if not current:
                    return
        continuation = replace(continuation, round_no=round_no, state_version=sm.version)
        analysis_runs.execution_artifacts[key] = (session, cmd, continuation, verdict)
        if context.get('evidence') is not None:
            projected = evidence_view(context['evidence'])
            if not _if_attr('_run_event')(session, key, 'evidence_ready', dict(evidence=projected, reused=True), evidence=projected):
                return
        if not _if_attr('_run_event')(session, key, 'reasoning_started',
                          dict(attempt=1, max_attempts=2, deadline_ms=now_ms() + 90000),
                          state='reasoning', stage='reasoning'):
            return
        reasoning_t0 = time.perf_counter()
        try:
            inference = await asyncio.to_thread(agent_gateway.run_reasoning, deepcopy(continuation.authoritative_facts),
                task_type=scenario, round_no=round_no, invocation_id=continuation.scope['invocation_id'],
                operation_snapshot=continuation.operation_snapshot, review_feedback=feedback,
                action='retry_reasoning' if round_no == 2 else 'reasoning',
                previous_candidate=continuation.inference if round_no == 2 else None, **context)
        except Exception:
            _if_attr('_run_failure')(session, key, 'reasoning', 'dependency_unavailable', 'reasoning')
            return
        reasoning_duration_ms = max(0, int(round((time.perf_counter() - reasoning_t0) * 1000)))
        def register_inference():
            record = ledger_writer.record_inference(round_no=round_no, inference=inference,
                                                    reasoning_duration_ms=reasoning_duration_ms,
                                                   config_versions=continuation.versions, **continuation.scope)
            sm.transition_to(_if_attr('_REVIEW_STATES')[round_no])
            return record
        committed, inference_record = _if_attr('_run_write')(key, register_inference)
        if not committed:
            return
        preview = dict(inference=inference_view(inference, scenario), reasoning_version=round_no,
                       reasoning_duration_ms=reasoning_duration_ms)
        if not _if_attr('_run_event')(session, key, 'reasoning_ready', preview, state='reasoning_visible', reasoning=preview):
            return
        continuation = replace(continuation, state_version=sm.version, inference=inference, inference_record=inference_record)
        analysis_runs.execution_artifacts[key] = (session, cmd, continuation, None)
        response = await _if_attr('continue_intake_review')(session, cmd, continuation)
    if (response.data or {}).get('analysis_run', {}).get('state') != 'cancelled':
        orchestrator._persist_command(session, cmd.command_id, response)
        orchestrator._complete_analysis_publish(session, response)


