"""Workbench commands, invocation reads, and draft routes."""

import json
import logging
from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from app.api.follow_up_command_runtime import (
    _admit_follow_up_locked,
    _ensure_invocation_recorded,
    _fault_pause_after_terminal,
    _read_completed_follow_up_locked,
    _reconcile_promoted_from_admission,
    _record_invocation,
)
from app.api.http_helpers import (
    _gate_model_call,
    _mark_entitlement,
    _respond,
    _respond_consult,
    ep,
)
from app.api.routers.profiles import _feedback_error
from app.api.schemas.feedback_payloads import FeedbackFrozenRefPayload
from app.core.adjust_service import adjust_service
from app.core.consult_service import consult_service
from app.core.fact_confirmation_service import fact_confirmation_service
from app.core.feedback_session_manager import FeedbackSessionError, feedback_session_manager
from app.core.follow_up_admission import AdmissionConflict, follow_up_admission_store
from app.core.orchestrator import orchestrator
from app.core.pending_draft_service import pending_draft_service
from app.core.workbench_record_service import workbench_record_service
from app.domain import CommandRequest, CommandStatus, ConfirmRequest
from app.storage import StorageError


router = APIRouter()

logger = logging.getLogger('app.api.endpoints')

@router.get("/invocations/{run_id}")
async def read_invocation(run_id: str):
    """按独立 run_id 精确回读唯一运行记录；不触发模型或写入。"""
    from app.core.invocation_registry import invocation_store

    try:
        record = await run_in_threadpool(ep('invocation_store', invocation_store).read, run_id)
    except StorageError:
        return ep('_feedback_error', _feedback_error)(503, "dependency_unready", "运行记录无法公开读取")
    if record is None:
        return ep('_feedback_error', _feedback_error)(404, "resource_not_found", "运行记录不存在")
    return record


@router.post("/workbench/command-status")
async def read_workbench_command_status(cmd: CommandRequest):
    """只读核验完整持久终态；不会进入受理、会话水合或模型分支。"""
    if cmd.encounter_type != "follow_up":
        return ep('_feedback_error', _feedback_error)(422, "validation_failed", "仅支持复诊原命令终态核验")
    try:
        FeedbackFrozenRefPayload.model_validate(cmd.frozen_input_ref)
        response = await run_in_threadpool(ep('_read_completed_follow_up_locked', _read_completed_follow_up_locked), cmd)
        if response is None:
            return ep('_feedback_error', _feedback_error)(409, "recovery_verification_required", "原命令尚无可证明的完整终态，保留原命令，不重新计算")
        return response
    except ValidationError:
        return ep('_feedback_error', _feedback_error)(422, "validation_failed", "需要原命令完整冻结引用")
    except FeedbackSessionError as exc:
        return ep('_feedback_error', _feedback_error)(exc.status_code, exc.code, str(exc))
    except StorageError:
        return ep('_feedback_error', _feedback_error)(503, "dependency_unready", "持久终态无法公开读取，保留原命令")


@router.post("/workbench/command")
async def post_workbench_command(cmd: CommandRequest):
    """下发工作台命令。幂等 / 状态冲突 / 持久化失败由编排器结构化返回。"""
    # AST-isolated callers supply stand-ins in the function globals.
    lookup = globals().get('ep', lambda _name, default: default)
    if cmd.encounter_type == "follow_up":
        try:
            FeedbackFrozenRefPayload.model_validate(cmd.frozen_input_ref)
            replay = await run_in_threadpool(lookup('_read_completed_follow_up_locked', _read_completed_follow_up_locked), cmd)
            if replay is not None:
                try:
                    await run_in_threadpool(lookup('_reconcile_promoted_from_admission', _reconcile_promoted_from_admission), cmd)
                    await run_in_threadpool(lookup('_ensure_invocation_recorded', _ensure_invocation_recorded), cmd)
                except FeedbackSessionError as exc:
                    return lookup('_feedback_error', _feedback_error)(exc.status_code, exc.code, str(exc))
                except StorageError:
                    return lookup('_feedback_error', _feedback_error)(503, "dependency_unready", "运行标识无法公开回读，禁止重新计算")
                return replay
        except ValidationError:
            return lookup('_feedback_error', _feedback_error)(422, "frozen_input_ref_required_or_invalid", "请先重新核对并确认本轮复诊信息，再开始分析")
        except FeedbackSessionError as exc:
            return lookup('_feedback_error', _feedback_error)(exc.status_code, exc.code, str(exc))
        except StorageError:
            return lookup('_feedback_error', _feedback_error)(503, "dependency_unready", "受理记录无法公开读取，禁止重新计算")
    gate = lookup('_gate_model_call', _gate_model_call)("analysis")
    if gate is not None:
        return gate
    if cmd.encounter_type == "follow_up":
        try:
            FeedbackFrozenRefPayload.model_validate(cmd.frozen_input_ref)
        except ValidationError:
            return lookup('_feedback_error', _feedback_error)(422, "frozen_input_ref_required_or_invalid", "请先重新核对并确认本轮复诊信息，再开始分析")
        try:
            prepared = await run_in_threadpool(lookup('_admit_follow_up_locked', _admit_follow_up_locked), cmd)
            if isinstance(prepared, JSONResponse):
                return prepared
            frozen, admission = prepared
        except FeedbackSessionError as exc:
            return lookup('_feedback_error', _feedback_error)(exc.status_code, exc.code, str(exc))
        except AdmissionConflict as exc:
            return lookup('_feedback_error', _feedback_error)(409, exc.code, str(exc))
        except StorageError as exc:
            if exc.code in ("workflow_busy", "recovery_verification_required", "episode_id_conflict"):
                return lookup('_feedback_error', _feedback_error)(409, exc.code, str(exc))
            return lookup('_feedback_error', _feedback_error)(503, "dependency_unready", "受理状态无法公开核验，禁止重新计算，须核验")
        # 冻结快照是本次接诊的权威载荷：主诉进前门急症判定，v3 事实层进推理，
        # 不得因客户端未在顶层重复填写而让前门看到空主诉。
        cmd = cmd.model_copy(update={
            "chief_complaint": frozen.input.chief_complaint or "",
            "input": frozen.input.model_dump(mode="json", exclude_unset=True),
            # 外层 expected_version 属反馈冻结回执，不能拿它比较新建工作流的版本 1。
            "expected_version": 1,
        })
        from app.core.activity_registry import activity_registry

        with activity_registry.track("workbench_command"):
            resp = await lookup('orchestrator', orchestrator).handle_command(cmd)
            response = lookup('_respond', _respond)(resp)
            if resp.result == CommandStatus.ACCEPTED:
                try:
                    await run_in_threadpool(
                        lookup('follow_up_admission_store', follow_up_admission_store).save_terminal, cmd.command_id,
                        admission["record"], response.status_code, json.loads(response.body),
                    )
                    # 真实进程终止注入窗口：终态已固定、运行标识与会话推进尚未落库。
                    await run_in_threadpool(lookup('_fault_pause_after_terminal', _fault_pause_after_terminal))
                    body_data = json.loads(response.body)
                    await run_in_threadpool(lookup('_record_invocation', _record_invocation), cmd, body_data, frozen.session_id)
                    payload_data = body_data.get("data") or {}
                    run_id = (body_data.get("run_id") or payload_data.get("run_id")
                              or body_data.get("invocation_id") or payload_data.get("invocation_id"))
                    if not run_id:
                        raise FeedbackSessionError(
                            "分析已受理但缺少可证明的运行标识，须核验；禁止重新计算",
                            "recovery_verification_required",
                        )
                    await run_in_threadpool(
                        lookup('feedback_session_manager', feedback_session_manager).mark_promoted,
                        frozen.session_id, cmd.command_id, run_id,
                    )
                    if (resp.data or {}).get('analysis_run', {}).get('state') == 'publishing':
                        lookup('orchestrator', orchestrator)._complete_analysis_publish(
                            lookup('orchestrator', orchestrator).sessions[cmd.workflow_id], resp, follow_up_receipt_verified=True,
                        )
                        response = lookup('_respond', _respond)(resp)
                except (StorageError, FeedbackSessionError) as exc:
                    logger.exception("[follow-up] 终态已产生但运行标识/会话推进未固定 command=%s", cmd.command_id)
                    return lookup('_feedback_error', _feedback_error)(503, "recovery_verification_required", "分析结果已产生但原响应未固定，禁止重新计算，须核验")
            return lookup('_mark_entitlement', _mark_entitlement)(response)
    from app.core.activity_registry import activity_registry
    if cmd.profile_id:
        from app.storage.sqlite_stores import operator_profile_store
        await run_in_threadpool(operator_profile_store.ensure_provisional_profile, cmd.profile_id)

    with activity_registry.track("workbench_command"):
        resp = await lookup('orchestrator', orchestrator).handle_command(cmd)
        response = lookup('_respond', _respond)(resp)
        if resp.result == CommandStatus.ACCEPTED:
            if cmd.encounter_type == "first_visit":
                from app.core.security import get_current_principal_id
                lookup('intake_supplement', None).close_scope(get_current_principal_id(), cmd.workflow_id)
            # 首诊运行标识同样落独立实体；此处失败不回滚已受理结果，
            # 但必须留 ERROR 供对账，不能静默当作已登记。
            try:
                await run_in_threadpool(lookup('_record_invocation', _record_invocation), cmd, json.loads(response.body), None)
            except (StorageError, FeedbackSessionError) as exc:
                logger.error("[invocation] 首诊运行标识登记失败 command=%s error=%s", cmd.command_id, exc)
        return lookup('_mark_entitlement', _mark_entitlement)(response)


@router.post("/workbench/analysis/invalidate")
async def post_workbench_analysis_invalidate(payload: Dict[str, Any]):
    from app.core.analysis_invalidation import InvalidationError, analysis_invalidation_service
    from app.core.security import get_current_principal_id

    principal_id = get_current_principal_id()
    if not principal_id:
        return JSONResponse(status_code=401, content={"code": "authentication_required"})
    try:
        result = await run_in_threadpool(
            analysis_invalidation_service.invalidate, payload, principal_id=principal_id, sessions=ep('orchestrator', orchestrator).sessions,
        )
        return JSONResponse(status_code=200, content=result)
    except InvalidationError as exc:
        return JSONResponse(status_code=exc.status_code, content={"code": exc.code, "message": exc.message})
    except StorageError:
        return JSONResponse(status_code=503, content={"code": "invalidation_verification_required"})


class AnalysisConfirmRequest(ConfirmRequest):
    run_id: Optional[str] = None
    generation: Optional[int] = None
    generation_id: Optional[str] = None


@router.post("/workbench/confirm")
async def post_workbench_confirm(req: AnalysisConfirmRequest):
    """操作者知情终审（confirm / reject）。confirm 自身 command_id 幂等。"""
    if req.action not in ("confirm", "reject"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={"error_type": "validation_failed", "field": "action",
                    "reason": "action 只允许 confirm 或 reject"},
        )
    resp = await ep('orchestrator', orchestrator).handle_confirm(req)
    response = ep('_respond', _respond)(resp)
    # P4：确认事务依赖失败为可续办的 503，不改变其它命令的既有映射。
    if resp.result is CommandStatus.PERSISTENCE_FAILED:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return response


@router.post("/workbench/consult")
async def post_workbench_consult(payload: Dict[str, Any]):
    """右栏就地研析（R3-5 §6.3；2026-09-21 SPEC §5 升级上下文来源）。

    只做就地辨析：**不推进 EncounterState、不写 L3 账本、不产生独立处方**
    （响应结构内无任何处方字段）；研讨文本须过前门守门，命中急症红旗
    硬阻断且不调用模型；同一 `command_id` 幂等重放，不产生第二次模型调用；
    携带过期 generation_id 的请求返回 409（迟到响应服务端双保险）。
    任何失败都如实返回，不伪造回复。

    `discuss` 内部含同步阻塞的模型调用（httpx.Client，最长 60s），
    必须投递到线程池执行，否则研析期间事件循环被占死，其他请求（含健康探测、
    SSE 补发、装配）全部排队，表现为"第二轮研析永久卡住"。
    """
    gate = ep('_gate_model_call', _gate_model_call)("analysis")
    if gate is not None:
        return gate
    from app.core.activity_registry import activity_registry

    with activity_registry.track("consult"):
        return ep('_mark_entitlement', _mark_entitlement)(
            ep('_respond_consult', _respond_consult)(await run_in_threadpool(ep('consult_service', consult_service).discuss, payload)))


# ---------------- 待确认草稿（2026-09-21 SPEC §4）与调整（§6） ----------------

@router.post("/workbench/records/delete")
async def post_workbench_records_delete(payload: Dict[str, Any]):
    """整病程显式删除。

    只删除指定 episode 的草稿、病程元数据与事件目录；
    不删同 Profile 的其他病程，也不自动删除 Profile。需要确认短语。
    """
    outcome = await run_in_threadpool(ep('workbench_record_service', workbench_record_service).delete_episode, payload)
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)


@router.post("/workbench/draft/save")
async def post_workbench_draft_save(payload: Dict[str, Any]):
    """保存待确认方剂草稿：episode 内唯一活动草稿，expected_version 防陈旧覆盖。"""
    outcome = await run_in_threadpool(ep('pending_draft_service', pending_draft_service).save, payload)
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)


@router.post("/workbench/facts/confirm")
async def post_workbench_facts_confirm(payload: Dict[str, Any]):
    """确认交流中浮现的候选事实（2026-09-21 SPEC §6.3）。

    操作者对每条候选做一次三态裁定（observed / denied / unknown / discard）：
    确认即追加写入不可变事实账本，并同步会话与草稿事实层；**不**触发重新推理、
    **不**改动当前方剂（方剂替换仍须走「根据交流调整方剂」并由操作者采用）。
    响应附带一句可直接提交的调整摘要，供前端一步重推。
    """
    outcome = await run_in_threadpool(ep('fact_confirmation_service', fact_confirmation_service).confirm, payload)
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)


def _attach_feedback_session(body: Dict[str, Any]) -> Dict[str, Any]:
    """为复诊草稿补上可核验的 feedback_session_id（ENG-OP-007）。

    会话文档的 `session.workflow_id` 与复诊分析 workflow 一致，因此可按
    profile + workflow 唯一定位。找不到或存在歧义时显式写 null，由前端按
    只读结果页边界处理，不得伪造句柄。
    """
    draft = body.get("draft")
    if not isinstance(draft, dict) or draft.get("encounter_type") != "follow_up":
        return body
    profile_id = draft.get("profile_id")
    workflow_id = draft.get("workflow_id")
    if not isinstance(profile_id, str) or not profile_id or not isinstance(workflow_id, str) or not workflow_id:
        draft["feedback_session_id"] = None
        return body
    try:
        from app.storage.feedback_session_store import feedback_session_store
        documents = ep('feedback_session_store', feedback_session_store).list_by_profile(profile_id)
        matches = [doc.session for doc in documents
                   if doc.session.workflow_id == workflow_id and doc.session.follow_up_stage]
        if len(matches) == 1:
            draft["feedback_session_id"] = matches[0].feedback_session_id
        else:
            draft["feedback_session_id"] = None
            if len(matches) > 1:
                logger.error("[draft] 同一 workflow 存在多个复诊会话 workflow=%s", workflow_id)
    except StorageError as exc:
        logger.warning("[draft] 复诊会话句柄解析失败 workflow=%s error=%s", workflow_id, exc)
        draft["feedback_session_id"] = None
    return body


@router.get("/workbench/draft/inspect")
async def get_workbench_draft_inspect(
    request: Request,
    profile_id: Optional[str] = Query(None),
    episode_id: Optional[str] = Query(None),
):
    """草稿纯读（P3 §3.2）：零副作用，不建会话、不水合、不写存储、不取锁。

    准确 404 → status="absent"；依赖不可用/坏 JSON/非对象/跨 scope → 503 并带
    error.code，绝不冒 absent。不接受 workflow_id（出现即 422）。
    """
    allowed = {"profile_id", "episode_id"}
    extra = sorted(set(request.query_params.keys()) - allowed)
    if extra:
        return JSONResponse(
            status_code=422,
            content={
                "result": "validation_failed",
                "violations": [f"不允许的查询参数：{', '.join(extra)}"],
            },
        )
    outcome = await run_in_threadpool(
        ep('pending_draft_service', pending_draft_service).inspect, profile_id or "", episode_id or ""
    )
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=ep('_attach_feedback_session', _attach_feedback_session)(body))


@router.post("/workbench/draft/restore")
async def post_workbench_draft_restore(payload: Dict[str, Any]):
    """草稿显式恢复（P3 §3.3）：唯一水合入口，必须持回执三元组。

    同 scope 经 draft_lock 串行；幂等缓存为模块级（恢复成功前不创建会话）；
    不写草稿、不推进 state_version、不调用模型。
    """
    outcome = await run_in_threadpool(ep('pending_draft_service', pending_draft_service).restore_explicit, payload)
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=ep('_attach_feedback_session', _attach_feedback_session)(body))


@router.post("/workbench/discard")
async def post_workbench_discard(payload: Dict[str, Any]):
    """弃用本方：删除推理产物与草稿，保留档案与事实，状态回到 DRAFT（§3.3）。"""
    outcome = await run_in_threadpool(ep('pending_draft_service', pending_draft_service).discard, payload)
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)


@router.post("/workbench/adjust")
async def post_workbench_adjust(payload: Dict[str, Any]):
    """根据交流调整方剂（2026-09-21 SPEC §6）。

    操作者明确提交调整摘要后才触发；新候选完成独立审核后才切换当前结果，
    失败时原方剂原地保留（§6.4）。模型调用含同步阻塞（最长 2 次推理 +
    2 次审核），必须投递线程池，不占死事件循环。
    """
    outcome = await run_in_threadpool(ep('adjust_service', adjust_service).adjust, payload)
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)
