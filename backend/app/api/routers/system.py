"""System health, session, authorization, preferences, and setup routes."""

from typing import Any, Dict

from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from app.api.http_helpers import ep
from app.core import health_probe
from app.core.authorization_service import authorization_service
from app.core.config_generation_engine import config_generation_engine
from app.core.feedback_session_manager import feedback_session_manager
from app.core.security import is_loopback_host, principal_service
from app.core.setup_service import SetupError, setup_service


router = APIRouter()


@router.get("/system/knowledge/summary")
async def get_knowledge_summary():
    """返回本地知识库版本、已装载典籍名录与当前提示词包版本。"""
    from app.storage.knowledge_engine import knowledge_engine
    from app.core.prompt_bundle import load_bundle

    kb = await run_in_threadpool(knowledge_engine.get_summary)
    prompt_info = {"id": "community-standard", "version": "0.1.0", "templates_count": 0, "routes_count": 0}
    try:
        snap = load_bundle()
        prompt_info = {
            "id": snap.id,
            "version": snap.version,
            "templates_count": len(snap.templates),
            "routes_count": len(snap.routes),
        }
    except Exception:
        pass
    return {"knowledge_base": kb, "prompt_pack": prompt_info}


@router.get("/system/health")
async def get_system_health():
    """系统健康探针（SPEC R1.7 §11.1 / §15：遵循 sample_health.v1 规范）。

    组件状态一律来自真实探针；健康页不承担“看起来正常”的装饰职责。
    """
    components = await run_in_threadpool(ep('health_probe', health_probe).probe_components)
    runtime_ptr = ep('config_generation_engine', config_generation_engine).get_runtime_pointer() or {}
    models_rev = (runtime_ptr.get("component_revisions") or {}).get("models")
    return ep('config_generation_engine', config_generation_engine).get_health_view(
        server_instance_id=ep('feedback_session_manager', feedback_session_manager).server_instance_id,
        components=components,
        provider_checks=ep('health_probe', health_probe).provider_checks(models_rev),
        data_revision=ep('health_probe', health_probe).current_data_revision(),
    )


@router.post("/system/session")
async def create_system_session(request: Request):
    """为本机回环操作者签发显式会话令牌（SPEC R1.7 §7.1.2 可信主体会话令牌）"""
    client_host = request.client.host if request.client else None
    if not ep('is_loopback_host', is_loopback_host)(client_host):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"error_type": "forbidden", "message": "仅允许本机回环请求签发会话令牌"},
        )
    token = ep('principal_service', principal_service).issue_token("operator_default")
    return {"status": "ok", "principal_id": "operator_default", "token": token}


@router.get("/system/feedback-write-capability")
async def get_feedback_write_capability():
    """仅报告当前进程实际门禁状态，不证明其他旧进程已退出。"""
    import os
    from app.core.security import get_current_principal_id
    principal = get_current_principal_id()
    if principal is None:
        return JSONResponse(status_code=401, content={"code": "authentication_required"})
    return {"feedback_write_capability": {
        "schema_version": "feedback_write_capability.v1", "protocol": 2,
        "enforced": os.environ.get("TCM_FEEDBACK_PROTOCOL_ENFORCED") == "2",
        "principal_id": principal,
        "server_instance_id": ep('feedback_session_manager', feedback_session_manager).server_instance_id,
    }}


# ---------------- 商业样品授权与四层能力门控 (SPEC R1.7 §6 / §11.1 / §15) ----------------

@router.get("/system/capabilities")
async def get_system_capabilities():
    """获取四层能力状态（遵循 sample_capabilities.v1）"""
    caps = ep('authorization_service', authorization_service).get_capabilities()
    return caps.model_dump()


@router.post("/system/authorization/test-fixture")
async def post_authorization_test_fixture(payload: Dict[str, Any]):
    """登记本地测试授权码"""
    code = payload.get("code")
    if not code or not isinstance(code, str):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed", "message": "授权码 code 必须为非空字符串"},
        )
    ok, caps = ep('authorization_service', authorization_service).register_test_fixture(code)
    if not ok:
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "authorization_code_invalid", "message": "无效或已过期的测试授权码"},
        )
    return {"result": "registered", "capabilities": caps.model_dump()}


@router.post("/system/authorization/clear")
async def post_authorization_clear():
    """清除测试授权码，恢复未配置态"""
    caps = ep('authorization_service', authorization_service).clear()
    return {"result": "cleared", "capabilities": caps.model_dump()}


@router.patch("/system/preferences")
async def patch_system_preferences(payload: Dict[str, Any]):
    """更新用户偏好设置（cpm_auto, show_diagnostics）"""
    prefs = payload.get("preferences")
    if not isinstance(prefs, dict):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed", "message": "preferences 必须为对象"},
        )
    caps = ep('authorization_service', authorization_service).update_preferences(prefs)
    return {"result": "updated", "capabilities": caps.model_dump()}


# ---------------- 首启向导状态机 (SPEC R1.7 §11.1 / §15: sample_setup.v1) ----------------

@router.get("/system/setup")
async def get_system_setup():
    """获取首启向导状态（遵循 sample_setup.v1 规范）"""
    view = ep('setup_service', setup_service).get_setup_view()
    return view.model_dump()


@router.patch("/system/setup")
async def patch_system_setup(payload: Dict[str, Any]):
    """更新首启向导步骤状态（complete, skip, reopen）"""
    command_id = payload.get("command_id")
    expected_version = payload.get("expected_version")
    step_id = payload.get("step_id")
    action = payload.get("action")

    if not command_id or not isinstance(command_id, str):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed", "message": "command_id 必须为非空字符串"},
        )
    if expected_version is None or not isinstance(expected_version, int) or expected_version < 1:
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed", "message": "expected_version 必须为正整数"},
        )
    if not step_id or not isinstance(step_id, str):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed", "message": "step_id 必须为非空字符串"},
        )
    if action not in ("complete", "skip", "reopen"):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed", "message": "action 只能为 complete, skip 或 reopen"},
        )

    try:
        updated = ep('setup_service', setup_service).update_step(
            command_id=command_id,
            expected_version=expected_version,
            step_id=step_id,  # type: ignore
            action=action,  # type: ignore
        )
        return updated.model_dump()
    except SetupError as exc:
        return JSONResponse(
            status_code=exc.status_code,
            content={"error_type": "setup_error", "code": exc.code, "message": str(exc)},
        )


# Optional cloud metadata; sync handlers run in FastAPI's worker pool.
from pydantic import BaseModel, StrictBool
from app.core.cloud_sync import cloud_sync_client


class CloudTelemetryPatch(BaseModel):
    telemetry_enabled: StrictBool


@router.get("/system/cloud/status")
def cloud_status():
    return cloud_sync_client.status()


@router.get("/system/cloud/manifest")
def cloud_manifest():
    return cloud_sync_client.read_nonblocking("manifest")


@router.get("/system/cloud/notices")
def cloud_notices():
    return cloud_sync_client.read_nonblocking("notices")


@router.get("/system/cloud/providers")
def cloud_providers():
    return cloud_sync_client.read_nonblocking("providers")


@router.post("/system/cloud/refresh")
def cloud_refresh():
    return cloud_sync_client.refresh()


@router.patch("/system/cloud/telemetry")
def cloud_telemetry(payload: CloudTelemetryPatch):
    return cloud_sync_client.set_telemetry(payload.telemetry_enabled)
