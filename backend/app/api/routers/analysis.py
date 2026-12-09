"""Analysis scope, history, run actions, and streaming routes."""

import json
import logging
from typing import Annotated, Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Header, Query
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app.api.http_helpers import _gate_model_call, ep
from app.core.consult_service import consult_service
from app.core.orchestrator import orchestrator
from app.storage import OpenVikingError


router = APIRouter()

logger = logging.getLogger('app.api.endpoints')


def _analysis_scope(profile_id, episode_id, workflow_id):
    from app.core.security import get_current_principal_id
    from app.storage.openviking_uri import validate_id

    principal_id = get_current_principal_id()
    if not principal_id:
        raise HTTPException(401, detail={'code': 'principal_required'})
    for value in (profile_id, episode_id, workflow_id):
        try:
            validate_id(value)
        except ValueError as exc:
            raise HTTPException(422, detail={'code': 'invalid_request'}) from exc
    return dict(principal_id=principal_id, profile_id=profile_id, episode_id=episode_id, workflow_id=workflow_id)


def _read_round_discussion_snapshot(target):
    from app.core.analysis_runs import analysis_runs

    record = ep('_read_round_discussion_record', _read_round_discussion_record)(target)
    if record is None:
        return None
    key = tuple(record[k] for k in ('principal_id', 'workflow_id', 'run_id', 'generation', 'owner_epoch'))
    artifacts = analysis_runs.discussion_artifacts.get(key)
    if artifacts is None:
        return None
    return {**target, **artifacts, 'principal_id': record['principal_id']}


def _read_round_discussion_record(target):
    from app.core.analysis_runs import analysis_runs
    from app.core.confirm_stage_service import ConfirmStageError, check_round_sealed

    scope = ep('_analysis_scope', _analysis_scope)(*(target[field] for field in ('profile_id', 'episode_id', 'workflow_id')))
    record = analysis_runs.store.get(**scope)
    if (record is None or record['run_id'] != target['run_id'] or record['generation'] != target['generation']
            or record['state'] not in {'ready', 'retry_pending'}):
        return None
    try:
        if check_round_sealed(scope['profile_id'], scope['episode_id'], scope['workflow_id']):
            return None
    except ConfirmStageError as exc:
        raise OpenVikingError('本轮归档状态不可核验', code='recovery_verification_required') from exc
    return record


@router.get('/workbench/consult/history')
def read_workbench_consult_history(profile_id: str, episode_id: str, workflow_id: str,
                                   run_id: Optional[str] = None, generation: Optional[int] = Query(None, ge=1)):
    from app.core.analysis_runs import analysis_runs
    from app.storage.openviking_uri import validate_id

    scope = ep('_analysis_scope', _analysis_scope)(profile_id, episode_id, workflow_id)
    if run_id is not None:
        try:
            validate_id(run_id)
        except ValueError as exc:
            raise HTTPException(422, detail={'code': 'invalid_request'}) from exc
    try:
        with ep('consult_service', consult_service).round_store.guard():
            records = analysis_runs.store.records(**scope)
            matches = [record for record in records if (run_id is None or record['run_id'] == run_id)
                       and (generation is None or record['generation'] == generation)]
            if not matches:
                raise HTTPException(404, detail={'code': 'run_not_found'})
            effective = [record for record in matches if record['state'] in {'ready', 'retry_pending'}]
            record = max((effective if run_id is None else []) or matches, key=lambda row: row['control_version'])
            items = ep('consult_service', consult_service).round_store.items({**scope, 'run_id': record['run_id'],
                                                        'generation': record['generation']})
    except (OpenVikingError, ValueError, KeyError, OSError) as exc:
        if isinstance(exc, OpenVikingError) and exc.code in {'profile_deleted', 'deleting'}:
            raise HTTPException(404, detail={'code': 'run_not_found'}) from exc
        raise HTTPException(503, detail={'code': 'recovery_verification_required'}) from exc
    return JSONResponse({'items': items}, headers={'Cache-Control': 'no-store'})


async def _post_analysis_action(run_id, payload, action):
    import asyncio
    from app.core.analysis_runs import analysis_runs
    from app.core.confirm_stage_service import ConfirmStageError, check_round_sealed
    from app.core.intake_flow import execute_analysis_action, _run_failure
    from app.storage.openviking_uri import validate_id

    required = {'profile_id', 'episode_id', 'workflow_id', 'command_id'}
    versions = {'generation', 'expected_seq'}
    if action != 'retry-reasoning':
        versions.add('reasoning_version')
    if action == 'review-decision':
        required.add('choice')
        versions.add('review_version')
    if (not required <= payload.keys() or payload.keys() - required - versions
            or any(type(payload[k]) is not int or payload[k] < 1 for k in versions & payload.keys())
            or (action == 'review-decision' and payload['choice'] not in ('regenerate', 'keep_current'))):
        raise HTTPException(422, detail={'code': 'invalid_request'})
    try:
        for value in (run_id, *(payload[k] for k in required - {'choice'})):
            if not isinstance(value, str):
                raise ValueError('invalid_request')
            validate_id(value)
    except ValueError as exc:
        raise HTTPException(422, detail={'code': 'invalid_request'}) from exc
    scope = ep('_analysis_scope', _analysis_scope)(*(payload[k] for k in ('profile_id', 'episode_id', 'workflow_id')))

    def validate(artifact, _action):
        if check_round_sealed(scope['profile_id'], scope['episode_id'], scope['workflow_id']):
            raise ValueError('stale_target')
        if not artifact or artifact[2].operation_snapshot is None:
            raise ValueError('recovery_verification_required')
        session, _, continuation, _ = artifact
        if session.state_machine.version != continuation.state_version:
            raise ValueError('stale_target')
        if _action != 'retry-reasoning' and not continuation.is_current(session):
            raise ValueError('stale_target')

    if payload.get('choice') != 'keep_current':
        gate = ep('_gate_model_call', _gate_model_call)('analysis')
        if gate is not None:
            return gate
    try:
        work, snapshot, replay = analysis_runs.admit_action(scope, run_id, action, payload, validate)
    except (OpenVikingError, ConfirmStageError) as exc:
        raise HTTPException(503, detail={'code': 'recovery_verification_required'}) from exc
    except ValueError as exc:
        code = str(exc)
        raise HTTPException({'run_not_found': 404, 'recovery_verification_required': 503}.get(code, 409),
                            detail={'code': code}) from exc
    kept = payload.get('choice') == 'keep_current'
    if work:
        key, artifact = work
        async def execute():
            try:
                await execute_analysis_action(key, artifact, action, payload)
            except Exception:
                logger.exception('Analysis action execution failed run=%s', key[2])
                if analysis_runs.is_current(key):
                    _run_failure(artifact[0], key, 'publish', 'recovery_verification_required', 'none')

        task = asyncio.create_task(execute())
        analysis_runs.tasks.add(task)
        task.add_done_callback(analysis_runs.tasks.discard)
        if kept:
            await asyncio.shield(task)
            snapshot = analysis_runs.snapshot_for(key)
            if snapshot['state'] != 'ready':
                raise HTTPException(503, detail={'code': 'recovery_verification_required'})
    return JSONResponse(status_code=200 if kept else 202, content={
        'result': 'idempotent_replay' if replay else 'kept' if kept else 'accepted', 'run': snapshot,
    })


@router.post('/workbench/analysis-runs/{run_id}/retry-reasoning')
async def post_analysis_retry_reasoning(run_id: str, payload: Dict[str, Any]):
    return await ep('_post_analysis_action', _post_analysis_action)(run_id, payload, 'retry-reasoning')


@router.post('/workbench/analysis-runs/{run_id}/retry-review')
async def post_analysis_retry_review(run_id: str, payload: Dict[str, Any]):
    return await ep('_post_analysis_action', _post_analysis_action)(run_id, payload, 'retry-review')


@router.post('/workbench/analysis-runs/{run_id}/review-decision')
async def post_analysis_review_decision(run_id: str, payload: Dict[str, Any]):
    return await ep('_post_analysis_action', _post_analysis_action)(run_id, payload, 'review-decision')


@router.get('/workbench/analysis-runs')
@router.get('/workbench/analysis-runs/{run_id}')
@router.get('/workbench/analysis/status')
async def read_analysis_run(profile_id: str, episode_id: str, workflow_id: str,
                            run_id: Optional[str] = None, command_id: Optional[str] = None,
                            after_seq: Optional[int] = Query(None, ge=0),
                            last_event_id: Optional[str] = Header(None, alias='Last-Event-ID')):
    from app.core.analysis_runs import analysis_runs

    if run_id is not None and command_id is not None:
        raise HTTPException(422, detail={'code': 'invalid_request'})
    scope = ep('_analysis_scope', _analysis_scope)(profile_id, episode_id, workflow_id)
    try:
        snapshot = await run_in_threadpool(analysis_runs.get_snapshot, **scope, run_id=run_id, command_id=command_id)
        if snapshot is None:
            raise HTTPException(404, detail={'code': 'run_not_found'})
        if after_seq is None and last_event_id is None:
            return JSONResponse(snapshot, headers={'Cache-Control': 'no-store'})
        events = await run_in_threadpool(analysis_runs.store.replay, **scope, run_id=snapshot['run_id'],
                                         after_seq=after_seq, last_event_id=last_event_id)
        return JSONResponse({'run': snapshot, 'events': events}, headers={'Cache-Control': 'no-store'})
    except OpenVikingError as exc:
        if exc.code == 'profile_deleted':
            raise HTTPException(404, detail={'code': 'run_not_found'}) from exc
        raise HTTPException(503, detail={'code': 'recovery_verification_required'}) from exc


class AnalysisCancelPayload(BaseModel, extra='forbid'):
    profile_id: str
    episode_id: str
    workflow_id: str
    command_id: Annotated[str, Field(min_length=1)]
    generation: Annotated[int, Field(strict=True, gt=0)]
    expected_seq: Annotated[int, Field(strict=True, gt=0)]


@router.post('/workbench/analysis-runs/{run_id}/cancel')
async def cancel_analysis_run(run_id: str, payload: AnalysisCancelPayload):
    from app.core.analysis_runs import analysis_runs

    scope = ep('_analysis_scope', _analysis_scope)(payload.profile_id, payload.episode_id, payload.workflow_id)
    try:
        snapshot, replayed = await run_in_threadpool(
            analysis_runs.cancel_scoped, scope, run_id, payload.generation,
            payload.command_id, expected_seq=payload.expected_seq,
        )
    except ValueError as exc:
        code = str(exc)
        raise HTTPException(404 if code == 'run_not_found' else 409, detail={'code': code}) from exc
    except OpenVikingError as exc:
        if exc.code == 'profile_deleted':
            raise HTTPException(404, detail={'code': 'run_not_found'}) from exc
        raise HTTPException(503, detail={'code': 'recovery_verification_required'}) from exc
    return JSONResponse({'result': 'idempotent_replay' if replayed else 'cancelled', 'run': snapshot})


@router.get("/workbench/stream")
async def get_workbench_stream(
    workflow_id: str = Query(...),
    last_event_id: Optional[str] = Query(None),
    header_last_event_id: Optional[str] = Header(None, alias="Last-Event-ID"),
    replay_only: bool = Query(False, description="仅补发历史事件后结束流"),
    run_id: Optional[str] = None,
    profile_id: Optional[str] = None,
    episode_id: Optional[str] = None,
):
    """SSE 事件流（Last-Event-ID 重连补发原事件，不重新调用模型）。"""
    if run_id is not None:
        from app.core.analysis_runs import analysis_runs

        scope = ep('_analysis_scope', _analysis_scope)(profile_id, episode_id, workflow_id)
        cursor = header_last_event_id or last_event_id
        try:
            initial = await run_in_threadpool(analysis_runs.store.replay, **scope, run_id=run_id, last_event_id=cursor)
            if not initial and not await run_in_threadpool(analysis_runs.get_snapshot, **scope, run_id=run_id):
                raise HTTPException(404, detail={'code': 'run_not_found'})
        except OpenVikingError as exc:
            if exc.code == 'profile_deleted':
                raise HTTPException(404, detail={'code': 'run_not_found'}) from exc
            raise HTTPException(503, detail={'code': 'recovery_verification_required'}) from exc

        async def events():
            import asyncio
            from time import monotonic

            batch = initial
            last_id = cursor
            heart = monotonic()
            while True:
                for envelope in batch:
                    last_id = f"{run_id}:{envelope['seq']}"
                    yield f"id: {last_id}\nevent: {envelope['event']}\ndata: {json.dumps(envelope, ensure_ascii=False)}\n\n"
                if replay_only:
                    return
                if monotonic() - heart >= 15:
                    yield ': ping\n\n'
                    heart = monotonic()
                await asyncio.sleep(0.75)
                try:
                    batch = await run_in_threadpool(analysis_runs.store.replay, **scope, run_id=run_id, last_event_id=last_id)
                except OpenVikingError:
                    return

        return StreamingResponse(events(), media_type='text/event-stream',
                                 headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})
    session = ep('orchestrator', orchestrator).get_or_create_session(workflow_id)
    effective_last_id = header_last_event_id or last_event_id
    return StreamingResponse(
        ep('orchestrator', orchestrator).stream(session, effective_last_id, replay_only),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
