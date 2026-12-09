"""Profile and episode routes, including profile deletion."""

import uuid
from typing import Any, Dict

from fastapi import APIRouter, Query, status
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from app.api.http_helpers import ep
from app.api.schemas.profile_payloads import (
    EpisodeCreatePayload,
    ProfileCreatePayload,
    ProfilePatchPayload,
)
from app.core.quota_gate import ProfileQuotaExceededError
from app.core.profile_command_service import ProfileCommandError, ProfileCommandService
from app.core.profile_deletion_service import preview_profile_deletion, profile_deletion_service
from app.domain.feedback import Id, canonical_json_rfc8785, sha256_hex
from app.storage import (
    StorageError,
    ResourceAlreadyExists,
    ResourceNotFound,
    operator_profile_store,
)


router = APIRouter()

@router.get("/profiles")
async def list_profiles():
    """档案简表：真实空列表返回 []；依赖不可读返回 503，不冒种子数据、不冒空。"""
    try:
        profiles = await run_in_threadpool(ep('operator_profile_store', operator_profile_store).list_profiles)
        return [{key: value for key, value in profile.items() if key != "phone"} for profile in profiles]
    except StorageError:
        return ep('_feedback_error', _feedback_error)(503, "dependency_unready", "档案列表读取依赖不可用")


@router.get("/profiles/{profile_id}/contact")
async def get_profile_contact(profile_id: str):
    from app.core.security import get_current_principal_id
    from app.storage.profile_barrier import assert_writable, storage_exclusive

    def read_contact():
        store = ep('operator_profile_store', operator_profile_store)
        with storage_exclusive(store.client, store.uri.user_root):
            assert_writable(store.client, store.uri.user_root, profile_id)
            profile = store.get_profile(profile_id)
            if profile is None or profile.get("profile_id") != profile_id:
                raise ResourceNotFound("profile not found")
            return {"profile_id": profile_id, "version": profile.get("version", 1), "phone": profile.get("phone")}

    if not get_current_principal_id():
        response = ep('_feedback_error', _feedback_error)(403, "principal_required", "读取联系方式需要可信操作者")
    else:
        try:
            response = JSONResponse(await run_in_threadpool(read_contact))
        except ResourceNotFound:
            response = ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案不存在")
        except StorageError as exc:
            if exc.code == "profile_deleted":
                response = ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案不存在")
            else:
                response = ep('_feedback_error', _feedback_error)(503, "dependency_unready", "联系方式暂不可读取")
        except ValueError:
            response = ep('_feedback_error', _feedback_error)(422, "validation_failed", "档案标识无效")
    response.headers["Cache-Control"] = "no-store"
    return response


@router.get("/profiles/{profile_id}/episodes")
async def list_episodes(profile_id: str):
    try:
        profile = await run_in_threadpool(ep('operator_profile_store', operator_profile_store).get_profile, profile_id)
        if profile is None:
            return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案不存在")
        return await run_in_threadpool(ep('operator_profile_store', operator_profile_store).list_episodes, profile_id)
    except ResourceNotFound:
        return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案不存在")
    except StorageError:
        return ep('_feedback_error', _feedback_error)(503, "dependency_unready", "病程列表读取依赖不可用")


@router.post("/profiles/{profile_id}/episodes")
async def create_episode(profile_id: str, payload: Dict[str, Any]):
    try:
        parsed = EpisodeCreatePayload.model_validate(payload)
        if parsed.expected_version != 0:
            return ep('_feedback_error', _feedback_error)(409, "version_conflict", "创建 expected_version 必须为 0")
        if not parsed.chief_complaint.strip():
            return ep('_feedback_error', _feedback_error)(422, "validation_failed", "chief_complaint 不得为空白")
        return await ep('_profile_command', _profile_command)("create_episode", payload, profile_id)
    except ValidationError:
        return ep('_feedback_error', _feedback_error)(422, "validation_failed", "病程创建请求不符合契约")
    except ResourceNotFound:
        return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案不存在")
    except StorageError:
        return ep('_feedback_error', _feedback_error)(503, "dependency_unready", "病程读取依赖不可用")


@router.get("/profiles/{profile_id}/episodes/{episode_id}/selection-reference")
async def get_episode_selection_reference(profile_id: str, episode_id: str):
    """按明确 ID 只读核验病程归属和发布状态。"""
    # AST-isolated callers supply stand-ins in the function globals.
    lookup = globals().get('ep', lambda _name, default: default)
    from app.core.security import get_current_principal_id
    from pydantic import TypeAdapter

    if not get_current_principal_id():
        return lookup('_feedback_error', _feedback_error)(503, "dependency_unready", "当前可信主体不可证明")
    try:
        TypeAdapter(Id).validate_python(profile_id)
        TypeAdapter(Id).validate_python(episode_id)
    except ValidationError:
        return lookup('_feedback_error', _feedback_error)(422, "validation_failed", "档案或病程 ID 不符合契约")
    try:
        profile = await run_in_threadpool(lookup('operator_profile_store', operator_profile_store).get_profile, profile_id)
        if profile is None:
            return lookup('_feedback_error', _feedback_error)(404, "scope_not_found", "档案或病程不存在")
        if not isinstance(profile, dict) or not isinstance(profile.get("profile_id"), str):
            return lookup('_feedback_error', _feedback_error)(503, "dependency_unready", "档案记录不可证明")
        if profile["profile_id"] != profile_id:
            return lookup('_feedback_error', _feedback_error)(404, "scope_not_found", "档案或病程不存在")
        episode = await run_in_threadpool(lookup('operator_profile_store', operator_profile_store).get_episode, profile_id, episode_id)
        if episode is None:
            return lookup('_feedback_error', _feedback_error)(404, "scope_not_found", "档案或病程不存在")
        if (not isinstance(episode, dict)
                or not isinstance(episode.get("profile_id"), str)
                or not isinstance(episode.get("episode_id"), str)):
            return lookup('_feedback_error', _feedback_error)(503, "dependency_unready", "病程记录不可证明")
        if episode["profile_id"] != profile_id or episode["episode_id"] != episode_id:
            return lookup('_feedback_error', _feedback_error)(404, "scope_not_found", "档案或病程不存在")
        if (not isinstance(episode.get("chief_complaint"), str)
                or episode.get("encounter_type") not in ("first_visit", "follow_up")):
            return lookup('_feedback_error', _feedback_error)(503, "dependency_unready", "病程记录不可证明")
        return {"schema_version": "episode_selection_reference.v1", "profile_id": profile_id,
                "episode_id": episode_id, "chief_complaint": episode["chief_complaint"],
                "encounter_type": episode["encounter_type"]}
    except ResourceNotFound:
        return lookup('_feedback_error', _feedback_error)(404, "scope_not_found", "档案或病程不存在")
    except StorageError as exc:
        if exc.code == "workflow_busy":
            return lookup('_feedback_error', _feedback_error)(409, "workflow_busy", "病程尚未完成发布")
        return lookup('_feedback_error', _feedback_error)(503, "dependency_unready", "病程读取或发布状态不可证明")
    except Exception:
        return lookup('_feedback_error', _feedback_error)(503, "dependency_unready", "病程读取或发布状态不可证明")


@router.get("/profiles/{profile_id}/episodes/{episode_id}/follow-up-reference")
async def get_follow_up_reference(profile_id: str, episode_id: str, workflow_id: str = Query(...)):
    """精确按 workflow_id 读取前次基准；不回落到其他分析。"""
    from app.core.follow_up_engine import follow_up_engine
    from app.core.security import get_current_principal_id
    from pydantic import TypeAdapter

    if not get_current_principal_id():
        return ep('_feedback_error', _feedback_error)(503, "dependency_unready", "当前可信主体不可证明")
    for value, name in ((profile_id, "profile_id"), (episode_id, "episode_id"), (workflow_id, "workflow_id")):
        try:
            TypeAdapter(Id).validate_python(value)
        except ValidationError:
            return ep('_feedback_error', _feedback_error)(422, "validation_failed", f"{name} 不符合契约")
    try:
        profile = await run_in_threadpool(ep('operator_profile_store', operator_profile_store).get_profile, profile_id)
        if profile is None or not isinstance(profile, dict) or profile.get("profile_id") != profile_id:
            return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案或病程不存在")
        episode = await run_in_threadpool(ep('operator_profile_store', operator_profile_store).get_episode, profile_id, episode_id)
        if episode is None or not isinstance(episode, dict) or episode.get("episode_id") != episode_id or episode.get("profile_id") != profile_id:
            return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案或病程不存在")
        reference = await run_in_threadpool(
            follow_up_engine.get_last_visit_context, profile_id, episode_id, workflow_id)
        reference_hash = sha256_hex(canonical_json_rfc8785(reference))
        return {"reference": reference, "reference_hash": reference_hash}
    except ResourceNotFound:
        return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案或病程不存在")
    except StorageError as exc:
        if exc.code == "workflow_busy":
            return ep('_feedback_error', _feedback_error)(409, "workflow_busy", "病程尚未完成发布")
        return ep('_feedback_error', _feedback_error)(503, "dependency_unready", "前次基准读取不可证明")
    except Exception:
        return ep('_feedback_error', _feedback_error)(503, "dependency_unready", "前次基准读取不可证明")


@router.get("/profiles/{profile_id}/episodes/{episode_id}/history-summary")
async def get_episode_history_summary(profile_id: str, episode_id: str):
    """只读获取已归档处方与病程历史摘要（SPEC §11.2 / sample_history_summary.v1）"""
    # AST-isolated callers supply stand-ins in the function globals.
    lookup = globals().get('ep', lambda _name, default: default)
    import logging
    from app.core.episode_history_service import episode_history_service
    from app.core.feedback_session_manager import feedback_session_manager

    log = logging.getLogger(__name__)
    try:
        from app.core.follow_up_engine import round_history_projection
        feedback_session_store = lookup('feedback_session_manager', feedback_session_manager)._store()
        summary = await run_in_threadpool(episode_history_service.get_history_summary, profile_id, episode_id)
        return await run_in_threadpool(round_history_projection, profile_id, episode_id, summary,
                                       lookup('operator_profile_store', operator_profile_store), feedback_session_store)
    except ResourceNotFound as exc:
        return lookup('_feedback_error', _feedback_error)(404, "scope_not_found", str(exc) or "档案或病程不存在")
    except StorageError as exc:
        if exc.code in ("workflow_busy", "recovery_verification_required", "history_projection_incomplete"):
            return lookup('_feedback_error', _feedback_error)(409, exc.code, str(exc))
        return lookup('_feedback_error', _feedback_error)(503, "history_unavailable", str(exc) or "历史账本服务依赖暂不可用")
    except Exception as exc:
        log.error(f"读取病程历史摘要异常: {exc}", exc_info=True)
        return lookup('_feedback_error', _feedback_error)(503, "history_unavailable", f"读取病程历史摘要失败: {exc}")


# ---------------- 档案管理端点 (SPEC R1.7 §4 / §11.2) ----------------

@router.post("/profiles", status_code=status.HTTP_201_CREATED)
async def post_profile(payload: Dict[str, Any]):
    try:
        parsed = ProfileCreatePayload.model_validate(payload)
        if parsed.expected_version != 0:
            return ep('_feedback_error', _feedback_error)(409, "version_conflict", "创建 expected_version 必须为 0")
        return await ep('_profile_command', _profile_command)("create_profile", payload)
    except ValidationError as exc:
        if any(error["loc"] == ("profile", "phone") for error in exc.errors(include_input=False)):
            return ep('_feedback_error', _feedback_error)(422, "validation_failed", "联系方式格式无效", "profile.phone")
        return ep('_feedback_error', _feedback_error)(422, "validation_failed", "档案创建请求不符合契约")


@router.patch("/profiles/{profile_id}")
async def patch_profile(profile_id: str, payload: Dict[str, Any]):
    try:
        parsed = ProfilePatchPayload.model_validate(payload)
        if parsed.expected_version < 1:
            return ep('_feedback_error', _feedback_error)(422, "validation_failed", "更新 expected_version 必须为正整数")
        return await ep('_profile_command', _profile_command)("patch_profile", payload, profile_id)
    except ValidationError as exc:
        if any(error["loc"] == ("profile", "phone") for error in exc.errors(include_input=False)):
            return ep('_feedback_error', _feedback_error)(422, "validation_failed", "联系方式格式无效", "profile.phone")
        return ep('_feedback_error', _feedback_error)(422, "validation_failed", "档案更新请求不符合契约")
    except ResourceNotFound:
        return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案不存在")
    except StorageError:
        return ep('_feedback_error', _feedback_error)(503, "dependency_unready", "档案读取依赖不可用")


# ---------------- 整档案删除（P6.5–P6.7） ----------------


@router.post("/profiles/batch-delete-preview")
async def post_batch_delete_preview(payload: Dict[str, Any]):
    if set(payload) != {'profile_ids', 'expected_versions'}:
        return JSONResponse(status_code=422, content={'error': {'code': 'validation_failed'}})
    outcome = await run_in_threadpool(ep('profile_deletion_service', profile_deletion_service).batch_preview, payload['profile_ids'], payload['expected_versions'])
    status, body = outcome.to_response()
    return JSONResponse(status_code=status, content=body)


@router.post("/profiles/batch-delete")
async def post_batch_delete(payload: Dict[str, Any]):
    if set(payload) != {'profile_ids', 'expected_versions', 'confirmation_token', 'batch_command_id'}:
        return JSONResponse(status_code=422, content={'error': {'code': 'validation_failed'}})
    outcome = await run_in_threadpool(ep('profile_deletion_service', profile_deletion_service).batch_delete, **payload)
    status, body = outcome.to_response()
    return JSONResponse(status_code=status, content=body)


@router.get("/profiles/batch-delete-commands/{batch_id}")
async def get_batch_delete_status(batch_id: str):
    outcome = await run_in_threadpool(ep('profile_deletion_service', profile_deletion_service).get_batch_status, batch_id)
    status, body = outcome.to_response()
    return JSONResponse(status_code=status, content=body)


@router.post("/profiles/{profile_id}/delete-preview")
async def post_profile_delete_preview(profile_id: str, payload: Dict[str, Any]):
    """只读影响预览：列出将删除与保留的对象，零副作用。"""
    outcome = await run_in_threadpool(
        ep('preview_profile_deletion', preview_profile_deletion), profile_id, payload.get("expected_version")
    )
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)


@router.post("/profiles/{profile_id}/delete")
async def post_profile_delete(profile_id: str, payload: Dict[str, Any]):
    """整档案显式删除：确认短语为「档案姓名 + 删除档案」，先记录后删除，可重放续办。"""
    outcome = await run_in_threadpool(
        ep('profile_deletion_service', profile_deletion_service).delete_profile, {**payload, "profile_id": profile_id}
    )
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)


@router.get("/profiles/{profile_id}/delete-commands/{command_id}")
async def get_profile_delete_status(profile_id: str, command_id: str):
    outcome = await run_in_threadpool(ep('profile_deletion_service', profile_deletion_service).status, profile_id, command_id)
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)


@router.post("/profiles/{profile_id}/delete-recovery")
async def post_profile_delete_recovery(profile_id: str, payload: Dict[str, Any]):
    """显式删档恢复；仅 reconcile_orphan 支持省略 command_id。"""
    outcome = await run_in_threadpool(ep('profile_deletion_service', profile_deletion_service).recover, profile_id, payload)
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)


def _feedback_error(status_code, code, message, field=None):
    category = {404: "not_found", 409: "conflict", 422: "validation_failed", 403: "entitlement"}.get(status_code, "dependency")
    return JSONResponse(status_code=status_code, content={
        "error_type": category, "code": code, "message": message,
        "field": field, "retryable": status_code in (503, 504),
        "request_id": str(uuid.uuid4()), "details": {},
    })


async def _profile_command(action, payload, profile_id=None):
    from app.core.security import get_current_principal_id

    if "phone" in payload.get("profile", {}) and not get_current_principal_id():
        return ep('_feedback_error', _feedback_error)(403, "principal_required", "保存联系方式需要可信操作者")
    try:
        http_status, body, replay = await run_in_threadpool(
            ProfileCommandService(ep('operator_profile_store', operator_profile_store)).execute, action, payload, profile_id)
        if "profile" in body:
            body["profile"].pop("phone", None)
        return JSONResponse(status_code=http_status, content=body,
                            headers={"Idempotent-Replay": "true"} if replay else {})
    except ProfileQuotaExceededError as exc:
        return JSONResponse(status_code=409, content=exc.to_dict())
    except ProfileCommandError as exc:
        return ep('_feedback_error', _feedback_error)(exc.status_code, exc.code, str(exc))
    except ResourceNotFound:
        return ep('_feedback_error', _feedback_error)(404, "scope_not_found", "档案或病程不存在")
    except ResourceAlreadyExists as exc:
        code = "episode_id_conflict" if exc.code == "episode_id_conflict" else "command_conflict"
        return ep('_feedback_error', _feedback_error)(409, code, "资源内容冲突")
    except StorageError as exc:
        if exc.code in ("version_conflict", "episode_id_conflict", "command_conflict", "workflow_busy", "recovery_verification_required"):
            return ep('_feedback_error', _feedback_error)(409, exc.code, "命令或业务版本冲突")
        return ep('_feedback_error', _feedback_error)(503, "dependency_unready", "持久命令写入或公开回读失败，须重试原命令")
    except ValueError as exc:
        if str(exc) in ("invalid phone", "phone must be a string or null"):
            return ep('_feedback_error', _feedback_error)(422, "validation_failed", "联系方式格式无效", "profile.phone")
        return ep('_feedback_error', _feedback_error)(422, "validation_failed", "请求字段无法规范化或不符合档案契约")
