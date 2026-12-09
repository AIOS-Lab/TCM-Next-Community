"""Feedback session lifecycle and feedback note routes."""

import logging
from functools import wraps
from typing import Any, Dict, Optional

from fastapi import APIRouter, Query, status
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from app.api.http_helpers import ep
from app.api.routers.profiles import _feedback_error
from app.api.schemas.feedback_payloads import (
    FeedbackAnswersPayload,
    FeedbackAssemblePayload,
    FeedbackBaselinePayload,
    FeedbackCommandPayload,
    FeedbackCompletePayload,
    FeedbackCreatePayload,
    FeedbackDiscardPayload,
    FeedbackExecutionPayload,
    FeedbackFinalizePayload,
    FeedbackFreezePayload,
    FeedbackHydratePayload,
    FeedbackMessagePayload,
    FeedbackPriorExecutionPayload,
    FeedbackScopePayload,
    FeedbackTimeEventsPayload,
)
from app.core.feedback_session_manager import FeedbackSessionError, feedback_session_manager
from app.domain.feedback import FeedbackSessionModel, OperatorTimeEventDraftModel
from app.storage import (
    ContentConflictError,
    NoteLimitExceededError,
    OpenVikingError,
    ResourceAlreadyExists,
    ResourceNotFound,
    operator_profile_store,
)


router = APIRouter()

logger = logging.getLogger('app.api.endpoints')


def _feedback_endpoint(func):
    @wraps(func)
    async def wrapped(*args, **kwargs):
        try:
            return await func(*args, **kwargs)
        except ValidationError as exc:
            logger.warning("[feedback] 请求契约校验失败 path=%s error=%s", getattr(func, "__name__", "?"), exc)
            return ep('_feedback_error', _feedback_error)(422, "validation_failed", "请求字段不符合反馈契约")
        except FeedbackSessionError as exc:
            return ep('_feedback_error', _feedback_error)(exc.status_code, exc.code, str(exc))
        except ResourceNotFound:
            return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "资源不存在或作用域不匹配")
        except (ContentConflictError, ResourceAlreadyExists):
            return ep('_feedback_error', _feedback_error)(409, "command_conflict", "命令或资源内容冲突")
        except (OpenVikingError, NoteLimitExceededError):
            return ep('_feedback_error', _feedback_error)(503, "feedback_note_unavailable", "反馈存储依赖暂不可用")
    return wrapped


def _verified_feedback_session(session_id):
    reader = getattr(ep('feedback_session_manager', feedback_session_manager), "get_verified_session", None)
    if reader is None:
        raise FeedbackSessionError("可信会话作用域读取接口未就绪", "dependency_unready", 503)
    return reader(session_id)


def _feedback_response(session_id, command_id, invoke, status_code=200):
    replay = ep('feedback_session_manager', feedback_session_manager).is_command_known(session_id, command_id)
    body = invoke()
    return JSONResponse(status_code=status_code, content=body,
                        headers={"Idempotent-Replay": "true"} if replay else {})


@router.post("/feedback-sessions", status_code=status.HTTP_201_CREATED)
@_feedback_endpoint
async def post_feedback_sessions(payload: Dict[str, Any]):
    parsed = FeedbackCreatePayload.model_validate(payload)
    if parsed.rehydrate_origin is not None:
        return ep('_feedback_error', _feedback_error)(409, "session_rehydrate_required", "原会话可信来源尚未建立，禁止凭客户端快照重建")
    return ep('_feedback_response', _feedback_response)("", parsed.command_id, lambda: ep('feedback_session_manager', feedback_session_manager).create_session(
        command_id=parsed.command_id, expected_version=parsed.expected_version,
        profile_id=parsed.profile_id, source_episode_id=parsed.source_episode_id,
        source_note_id=parsed.source_note_id, follow_up_mode=True, validated_request_body=payload,
    ), 201)


@router.get("/feedback-sessions/{session_id}")
@_feedback_endpoint
async def get_feedback_session(session_id: str, profile_id: Optional[str] = Query(None)):
    session = ep('feedback_session_manager', feedback_session_manager).get_session(session_id, profile_id)
    if not session:
        return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "会话不存在或跨档案不可见")
    return {"session": FeedbackSessionModel.model_validate(session.model_dump(mode="json", exclude_unset=True)).model_dump(mode="json", exclude_unset=True), "version": session.version}


@router.post("/feedback-sessions/{session_id}/hydrate")
@_feedback_endpoint
async def post_feedback_session_hydrate(session_id: str, payload: Dict[str, Any]):
    FeedbackHydratePayload.model_validate(payload)
    # B v2 起，服务端持久文档是唯一权威；客户端随附快照只作兼容占位，不参与恢复。
    return ep('feedback_session_manager', feedback_session_manager).hydrate(session_id)


@router.post("/feedback-sessions/{session_id}/baseline")
@_feedback_endpoint
async def post_feedback_baseline(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackBaselinePayload.model_validate(payload)
    session = ep('_verified_feedback_session', _verified_feedback_session)(session_id)
    return ep('_feedback_response', _feedback_response)(session_id, parsed.command_id,
                              lambda: ep('feedback_session_manager', feedback_session_manager).confirm_baseline(
        session_id=session_id, command_id=parsed.command_id,
        workflow_id=parsed.workflow_id, reference_hash=parsed.reference_hash,
        confirmation=parsed.confirmation, expected_version=parsed.expected_version,
        profile_id=session.profile_id, validated_request_body=payload))


@router.post("/feedback-sessions/{session_id}/prior-execution")
@_feedback_endpoint
async def post_feedback_prior_execution(session_id: str, payload: Dict[str, Any]):
    if "execution" in payload:
        parsed = FeedbackCommandPayload.model_validate({key: payload[key] for key in ("command_id", "expected_version") if key in payload})
        session = ep('_verified_feedback_session', _verified_feedback_session)(session_id)
        if set(payload) != {"command_id", "expected_version", "reference_hash", "source_revision", "execution"}:
            return ep('_feedback_error', _feedback_error)(422, "validation_failed", "执行请求字段不完整")
        if session.baseline_confirmation is None:
            return ep('_feedback_error', _feedback_error)(409, "invalid_transition", "必须先确认前次基准")
        return ep('_feedback_response', _feedback_response)(session_id, parsed.command_id,
            lambda: ep('feedback_session_manager', feedback_session_manager).confirm_prior_execution(
                session_id=session_id, command_id=parsed.command_id,
                workflow_id=session.baseline_confirmation.workflow_id, payload=payload,
                expected_version=parsed.expected_version, profile_id=session.profile_id))
    parsed = FeedbackPriorExecutionPayload.model_validate(payload)
    session = ep('_verified_feedback_session', _verified_feedback_session)(session_id)
    body = parsed.model_dump(mode="json", exclude_unset=True)
    return ep('_feedback_response', _feedback_response)(session_id, parsed.command_id,
                              lambda: ep('feedback_session_manager', feedback_session_manager).confirm_prior_execution(
        session_id=session_id, command_id=parsed.command_id,
        workflow_id=parsed.workflow_id, payload=body,
        expected_version=parsed.expected_version, profile_id=session.profile_id))


@router.post("/feedback-sessions/{session_id}/time-events")
@_feedback_endpoint
async def post_feedback_time_events(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackTimeEventsPayload.model_validate(payload)
    session = ep('_verified_feedback_session', _verified_feedback_session)(session_id)
    return ep('_feedback_response', _feedback_response)(session_id, parsed.command_id,
                              lambda: ep('feedback_session_manager', feedback_session_manager).replace_time_events(
        session_id=session_id, command_id=parsed.command_id,
        events=[item.model_dump(mode="json", exclude_unset=True) for item in
                (OperatorTimeEventDraftModel.model_validate(value) for value in parsed.events)],
        expected_version=parsed.expected_version, profile_id=session.profile_id,
        validated_request_body=payload))


@router.post("/feedback-sessions/{session_id}/answers")
@_feedback_endpoint
async def post_feedback_answers(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackAnswersPayload.model_validate(payload)
    session = ep('_verified_feedback_session', _verified_feedback_session)(session_id)
    return ep('_feedback_response', _feedback_response)(session_id, parsed.command_id,
                              lambda: ep('feedback_session_manager', feedback_session_manager).replace_answers(
        session_id=session_id, command_id=parsed.command_id,
        generation_id=parsed.generation_id,
        answers=[item.model_dump(mode="json", exclude_unset=True) for item in parsed.answers],
        expected_version=parsed.expected_version, profile_id=session.profile_id,
        fixed_facts=[item.model_dump(mode="json", exclude_unset=True) for item in parsed.fixed_facts]
        if parsed.fixed_facts is not None else None,
        validated_request_body=payload))


@router.post("/feedback-sessions/{session_id}/assemble")
@_feedback_endpoint
async def post_feedback_assemble(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackAssemblePayload.model_validate(payload)
    return await run_in_threadpool(ep('_feedback_response', _feedback_response), session_id, parsed.command_id, lambda: ep('feedback_session_manager', feedback_session_manager).assemble_surface(
        session_id=session_id, command_id=parsed.command_id, surface_mode=parsed.surface_mode,
        expected_version=parsed.expected_version, profile_id=ep('_verified_feedback_session', _verified_feedback_session)(session_id).profile_id,
        validated_request_body=payload,
    ))


@router.post("/feedback-sessions/{session_id}/finalize")
@_feedback_endpoint
async def post_feedback_finalize(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackFinalizePayload.model_validate(payload)
    return await run_in_threadpool(ep('_feedback_response', _feedback_response), session_id, parsed.command_id, lambda: ep('feedback_session_manager', feedback_session_manager).finalize_review(
        session_id=session_id, command_id=parsed.command_id, expected_version=parsed.expected_version,
        profile_id=ep('_verified_feedback_session', _verified_feedback_session)(session_id).profile_id, validated_request_body=payload,
    ))


@router.post("/feedback-sessions/{session_id}/messages")
@_feedback_endpoint
async def post_feedback_session_messages(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackMessagePayload.model_validate(payload)
    session = ep('_verified_feedback_session', _verified_feedback_session)(session_id)
    # 管理器以可信主体、已验证作用域和完整原请求统一计算权威哈希。
    # 端点不再维护另一份字段不同、最终又被忽略的哈希。
    return ep('_feedback_response', _feedback_response)(session_id, parsed.command_id, lambda: ep('feedback_session_manager', feedback_session_manager).add_message(
        session_id=session_id, command_id=parsed.command_id, request_hash=None,
        message_id=parsed.message_id, text=parsed.text, expected_version=parsed.expected_version,
        profile_id=session.profile_id, validated_request_body=payload,
        generate_surface=parsed.generate_surface,
    ))


@router.post("/feedback-sessions/{session_id}/execution-report")
@_feedback_endpoint
async def post_feedback_execution_report(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackExecutionPayload.model_validate(payload)
    return ep('_feedback_response', _feedback_response)(session_id, parsed.command_id, lambda: ep('feedback_session_manager', feedback_session_manager).record_execution_report(
        session_id=session_id, command_id=parsed.command_id,
        expected_version=parsed.expected_version, summary_version=parsed.summary_version,
        message_id=parsed.message_id, report_data=parsed.report.model_dump(mode="json", exclude_unset=True),
        profile_id=ep('_verified_feedback_session', _verified_feedback_session)(session_id).profile_id, validated_request_body=payload,
    ))


@router.post("/feedback-sessions/{session_id}/scope")
@_feedback_endpoint
async def post_feedback_scope(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackScopePayload.model_validate(payload)
    return ep('_feedback_response', _feedback_response)(session_id, parsed.command_id, lambda: ep('feedback_session_manager', feedback_session_manager).update_scope(
        session_id=session_id, command_id=parsed.command_id, choice=parsed.choice,
        target_episode_id=parsed.target_episode_id, expected_version=parsed.expected_version,
        profile_id=ep('_verified_feedback_session', _verified_feedback_session)(session_id).profile_id, validated_request_body=payload,
    ))


@router.post("/feedback-sessions/{session_id}/freeze")
@_feedback_endpoint
async def post_feedback_freeze(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackFreezePayload.model_validate(payload)
    session = ep('_verified_feedback_session', _verified_feedback_session)(session_id)
    if session.schema_version == "feedback_session.v2" and (not parsed.source_revision or not parsed.reference_hash):
        raise FeedbackSessionError("来源版本与参考不能为空", "source_revision_conflict", 409)
    if session.schema_version == "feedback_session.v2" and (parsed.collection_version is None or parsed.final_review_version is None):
        raise FeedbackSessionError("采集或最终核对版本不能为空", "version_conflict", 409)
    data = parsed.model_dump(mode="json", exclude_unset=True)
    return ep('_feedback_response', _feedback_response)(session_id, parsed.command_id, lambda: ep('feedback_session_manager', feedback_session_manager).freeze_session(
        session_id=session_id, profile_id=session.profile_id,
        validated_request_body=payload, **data,
    ))


@router.post("/feedback-sessions/{session_id}/complete")
@_feedback_endpoint
async def post_feedback_complete(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackCompletePayload.model_validate(payload)
    return await run_in_threadpool(ep('_feedback_response', _feedback_response), session_id, parsed.command_id, lambda: ep('feedback_session_manager', feedback_session_manager).complete_session(
        session_id=session_id, command_id=parsed.command_id,
        expected_version=parsed.expected_version, confirmed_message_ids=parsed.confirmed_message_ids,
        store=ep('feedback_note_store', None), confirmation=parsed.confirmation,
        profile_id=ep('_verified_feedback_session', _verified_feedback_session)(session_id).profile_id, validated_request_body=payload,
    ))


@router.post("/feedback-sessions/{session_id}/discard")
@_feedback_endpoint
async def post_feedback_discard(session_id: str, payload: Dict[str, Any]):
    parsed = FeedbackDiscardPayload.model_validate(payload)
    return ep('_feedback_response', _feedback_response)(session_id, parsed.command_id, lambda: ep('feedback_session_manager', feedback_session_manager).discard_session(
        session_id=session_id, command_id=parsed.command_id, expected_version=parsed.expected_version,
        confirmation=parsed.confirmation,
        profile_id=ep('_verified_feedback_session', _verified_feedback_session)(session_id).profile_id, validated_request_body=payload,
    ))


# ---------------- L2 反馈注记与回看端点 (SPEC R1.7 §11.2) ----------------

@router.get("/profiles/{profile_id}/feedback-notes")
@_feedback_endpoint
async def list_feedback_notes(profile_id: str):
    # 不存在的档案必须 404，不能以空列表冒充“没有反馈记录”。
    profile = await run_in_threadpool(ep('operator_profile_store', operator_profile_store).get_profile, profile_id)
    if not profile:
        return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案不存在")
    notes = await run_in_threadpool(ep('feedback_note_store', None).list_feedback_notes, profile_id)
    return {"notes": notes}


@router.get("/profiles/{profile_id}/feedback-notes/{feedback_id}")
@_feedback_endpoint
async def get_feedback_note(profile_id: str, feedback_id: str):
    note = await run_in_threadpool(ep('feedback_note_store', None).get_feedback_note, profile_id, feedback_id)
    if not note:
        return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "注记不存在或跨档案不可见")
    return {"note": note}
