"""Diagnostics and maintenance routes."""

from typing import Any, Dict

from fastapi import APIRouter, status
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool

from app.api.http_helpers import ep
from app.core.diagnostics_service import DiagnosticsError, diagnostics_service
from app.core.maintenance_job_engine import MaintenanceJobError, maintenance_job_engine


router = APIRouter()


# ---------------- 系统诊断预览与导出 (SPEC R1.7 §11.1 / §13) ----------------

@router.get("/diagnostics/preview")
@router.get("/system/diagnostics/preview")
async def get_system_diagnostics_preview():
    """生成脱敏诊断预览及其内容摘要。"""
    return await run_in_threadpool(ep('diagnostics_service', diagnostics_service).create_preview)


@router.post("/diagnostics/export")
@router.post("/system/diagnostics/export")
async def post_system_diagnostics_export(payload: Dict[str, Any]):
    """确认并导出预览对应的脱敏报告。"""
    try:
        body, filename = await run_in_threadpool(ep('diagnostics_service', diagnostics_service).export, payload)
        return Response(content=body, media_type="application/json",
                        headers={"Content-Disposition": f'attachment; filename="{filename}"'})
    except DiagnosticsError as exc:
        return JSONResponse(status_code=exc.status_code,
                            content={"code": exc.code, "message": str(exc)})


# ---------------- 受控维护重启作业 (SPEC R1.7 §10 / §11.3: sample_job.v1) ----------------

@router.post("/system/maintenance/restart")
async def post_maintenance_restart(payload: Dict[str, Any]):
    """发起受控服务维护重启（必须携带 RESTART-OWNED-SERVICE 确认码）"""
    command_id = payload.get("command_id")
    target = payload.get("target")
    confirmation = payload.get("confirmation")

    if not command_id or not isinstance(command_id, str):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed", "message": "command_id 必须为非空字符串"},
        )
    if not target or target not in ("sidecar", "openviking"):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed", "message": "target 只能为 sidecar 或 openviking"},
        )
    if not confirmation or not isinstance(confirmation, str):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed", "message": "必须提供确认码 confirmation"},
        )

    try:
        from app.core.activity_registry import activity_registry

        job = ep('maintenance_job_engine', maintenance_job_engine).create_restart_job(
            command_id=command_id,
            target=target,  # type: ignore
            confirmation=confirmation,
            is_busy=activity_registry.is_busy(),
        )
        return JSONResponse(
            status_code=status.HTTP_202_ACCEPTED,
            content=job.model_dump(),
        )
    except MaintenanceJobError as exc:
        return JSONResponse(
            status_code=exc.status_code,
            content={"error_type": "maintenance_error", "code": exc.code, "message": str(exc)},
        )


@router.get("/system/maintenance/jobs/{job_id}")
async def get_maintenance_job(job_id: str):
    """查询受控维护作业状态"""
    job = ep('maintenance_job_engine', maintenance_job_engine).get_job_view(job_id)
    if not job:
        return JSONResponse(
            status_code=status.HTTP_404_NOT_FOUND,
            content={"error_type": "not_found", "code": "job_not_found", "message": f"未找到作业: {job_id}"},
        )
    return job.model_dump()
