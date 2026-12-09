"""Clinical intake, GenUI preparation, and warmup routes."""

from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from app.api.http_helpers import _gate_model_call, _mark_entitlement, _respond_assembly, ep
from app.chatcore.cpm_catalog import cpm_catalog_adapter
from app.core.clinical_runtime_config import ClinicalConfigError, clinical_runtime_config
from app.core.intake_supplement import SupplementError
from app.core.ui_surface_assembler import ui_surface_assembler
from app.core.workbench_preflight import IntakeSourceError, workbench_preflight
from app.storage import OpenVikingError


router = APIRouter()


@router.get("/system/clinical-runtime")
async def get_clinical_runtime():
    """临床与布局运行时参数（唯一事实源：config/clinical/genui-runtime.json）。

    前端中栏最小宽度、拖拽上下限、手柄宽度等一律从此取，不得在前端另抄一份数字。
    """
    try:
        data = ep('clinical_runtime_config', clinical_runtime_config).load()
    except ClinicalConfigError as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail={"error_type": "configuration_error", "file": e.file_path, "reason": e.reason},
        )
    return data


@router.get("/cpm/detail")
def get_cpm_detail(product_id: Optional[str] = None, product_name: Optional[str] = None):
    if not (product_id or "").strip() and not (product_name or "").strip():
        raise HTTPException(status_code=400, detail="请提供中成药编号或品名")
    record = ep('cpm_catalog_adapter', cpm_catalog_adapter).get_detail(product_id=product_id, product_name=product_name)
    if record is None:
        raise HTTPException(status_code=404, detail="标准库未找到对应中成药")
    item = {
        key: record.get(key) or ""
        for key in (
            "product_id", "product_name", "form", "source", "composition_text", "efficacy",
            "usage_spec", "contraindications", "precautions", "adverse_reactions",
        )
    }
    return {"ok": True, "item": {
        **item,
        "composition_herbs": record.get("composition_herbs") or [],
        "has_usage_spec": bool(item["usage_spec"].strip()),
    }}


@router.get("/workbench/temporal-context")
async def get_temporal_context():
    from app.core.temporal_context import TemporalContextError, build_temporal_context

    try:
        temporal = await run_in_threadpool(build_temporal_context)
        return JSONResponse({"temporal_context": temporal}, headers={"Cache-Control": "no-store"})
    except TemporalContextError as exc:
        return JSONResponse({"code": exc.code, "message": str(exc)}, status_code=exc.status_code,
                            headers={"Cache-Control": "no-store"})


@router.post("/workbench/genui/preflight")
async def post_genui_preflight(payload: Dict[str, Any], request: Request):
    from app.core.security import get_current_principal_id

    if request.headers.get("X-TCM-Feedback-Protocol") != "2":
        return JSONResponse(status_code=409, content={"code": "client_upgrade_required", "message": "客户端协议需要升级；请求未执行"})
    if not request.headers.get("X-TCM-Principal-Token") or not get_current_principal_id():
        return JSONResponse(status_code=401, content={"code": "authentication_required", "message": "当前操作者身份未通过验证，请重新打开工作台后重试"})

    gate = ep('_gate_model_call', _gate_model_call)("analysis")
    if gate is not None:
        return gate
    principal_id = get_current_principal_id()
    try:
        outcome = await run_in_threadpool(ep('workbench_preflight', workbench_preflight).preflight, payload, principal_id=principal_id)
    except IntakeSourceError as exc:
        return JSONResponse(status_code=exc.status_code, content={
            "error_type": "validation_failed", "code": exc.code, "message": exc.message,
        })
    except OpenVikingError:
        return JSONResponse(status_code=503, content={
            "error_type": "dependency_unavailable", "code": "profile_state_unavailable",
            "message": "档案删除屏障状态不可核验",
        })
    if outcome.status_code == 200 and outcome.body.get("status") == "allow":
        ep('intake_supplement', None).open_scope(principal_id, payload["encounter_id"])
    response = JSONResponse(status_code=outcome.status_code, content=outcome.body)
    return ep('_mark_entitlement', _mark_entitlement)(response)


@router.post("/workbench/genui/supplement")
async def post_genui_supplement(payload: Dict[str, Any], request: Request):
    from app.core.security import get_current_principal_id

    if request.headers.get("X-TCM-Feedback-Protocol") != "2":
        return JSONResponse(status_code=409, content={"code": "client_upgrade_required", "message": "客户端协议需要升级；请求未执行"})
    if not request.headers.get("X-TCM-Principal-Token") or not get_current_principal_id():
        return JSONResponse(status_code=401, content={"code": "authentication_required", "message": "当前操作者身份未通过验证，请重新打开工作台后重试"})

    gate = ep('_gate_model_call', _gate_model_call)("analysis")
    if gate is not None:
        return gate
    try:
        outcome = await run_in_threadpool(
            ep('intake_supplement', None).generate, payload, principal_id=get_current_principal_id(),
        )
    except SupplementError as exc:
        return JSONResponse(status_code=exc.status_code, content={
            "error_type": "supplement_error", "code": exc.code,
            "message": exc.message, "retryable": exc.retryable,
            "request_id": payload.get("request_id") if isinstance(payload, dict) else None,
            "encounter_id": payload.get("encounter_id") if isinstance(payload, dict) else None,
            "status": "failed",
        })
    response = JSONResponse(status_code=outcome.status_code, content=outcome.body)
    return ep('_mark_entitlement', _mark_entitlement)(response)


@router.post("/workbench/genui/assemble")
async def post_genui_assemble(payload: Dict[str, Any]):
    """UI Agent 联合装配 Step 2 四诊工作面（第二轮修复 SPEC §4.9）。

    只做工作面准备：不推进 EncounterState、不写 L3 账本、不产生权威事实。
    前门硬阻断与需澄清均不调用模型；任何失败都不返回伪造工作面。

    `assemble` 内部含同步阻塞的模型 JIT 调用（httpx.Client，最长 60s），
    必须投递到线程池执行，否则会占死事件循环导致整机假死（见本文件 design note）。
    """
    gate = ep('_gate_model_call', _gate_model_call)("analysis")
    if gate is not None:
        return gate
    from app.core.activity_registry import activity_registry

    with activity_registry.track("genui_assemble"):
        return ep('_mark_entitlement', _mark_entitlement)(ep('_respond_assembly', _respond_assembly)(await run_in_threadpool(ep('ui_surface_assembler', ui_surface_assembler).assemble, payload)))


@router.post("/workbench/warmup")
async def post_workbench_warmup(payload: Optional[Dict[str, Any]] = None):
    """后台静默预热推理席与复核席 Prompt Cache（max_tokens=16），立即返回不阻塞。"""
    import asyncio
    from app.core.agent_gateway import agent_gateway

    scenario = str((payload or {}).get("scenario") or "first_visit")
    asyncio.create_task(asyncio.to_thread(agent_gateway.warmup_workbench_prefixes, scenario))
    return {"accepted": True, "scenario": "follow_up" if scenario == "follow_up" else "first_visit"}
