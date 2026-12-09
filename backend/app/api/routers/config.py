"""Runtime configuration and provider test routes."""

from typing import Any, Dict, Optional

from fastapi import APIRouter, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from app.agents.provider_adapter import test_provider_connection
from app.api.http_helpers import ep
from app.core import health_probe
from app.core.config_generation_engine import ConfigGenerationError, config_generation_engine
from app.core.config_manager import ConfigValidationError, config_manager
from app.domain.feedback import canonical_json_rfc8785, sha256_hex


router = APIRouter()


def _mask_config(data: Dict[str, Any]) -> Dict[str, Any]:
    """对输出的系统配置中的敏感凭据进行掩码脱敏，防止凭据泄露"""
    import copy
    res = copy.deepcopy(data)
    providers = res.get("providers", {})
    if isinstance(providers, dict):
        for _p_name, p_cfg in providers.items():
            if isinstance(p_cfg, dict) and "api_key" in p_cfg:
                k = str(p_cfg["api_key"])
                if k.startswith("sk-") and len(k) > 10:
                    p_cfg["api_key"] = f"{k[:7]}...{k[-4:]}"
                elif k and not k.startswith("REPLACE_"):
                    p_cfg["api_key"] = "******"
    return res


@router.get("/system/config")
async def get_system_config():
    """获取系统配置视图（SPEC R1.7 §11.1：遵循 sample_config_view.v1 规范）"""
    return ep('config_generation_engine', config_generation_engine).get_config_view()


@router.put("/system/config")
async def update_system_config(payload: Dict[str, Any]):
    """更新配置（SPEC R1.7 §11.1：旧裸配置 409 client_upgrade_required；支持 config_patch 与 credential_updates）"""
    if "config_patch" not in payload and "credential_updates" not in payload:
        return JSONResponse(
            status_code=status.HTTP_409_CONFLICT,
            content={
                "error_type": "client_upgrade_required",
                "code": "client_upgrade_required",
                "message": "旧版裸配置不具备客户端版本与幂等标识，请使用新版配置写接口",
            },
        )

    expected_rev = payload.get("expected_revision")

    patch = payload.get("config_patch", {})
    cred_updates = payload.get("credential_updates", {})
    if not isinstance(patch, dict) or not isinstance(cred_updates, dict):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed",
                     "message": "config_patch 与 credential_updates 必须为对象"},
        )
    command_id = payload.get("command_id")
    # 保存与应用严格分离：PUT 默认只写 saved 代，生效必须显式 apply=true 或调用 /config/apply
    apply_now = payload.get("apply", False)
    if not isinstance(apply_now, bool):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "validation_failed",
                     "message": "apply 必须为布尔值"},
        )

    try:
        # 校验前置：合并后的有效配置先通过 AppConfig 严格校验，再落盘；
        # 绝不出现“已保存新代但配置非法”或“报错却已推进 saved 指针”。
        try:
            request_hash = sha256_hex(canonical_json_rfc8785({
                "method": "PUT",
                "route": "/api/v1/system/config",
                "expected_revision": expected_rev,
                "config_patch": patch,
                "credential_updates": cred_updates,
                "apply": apply_now,
            }))
        except (ValueError, TypeError) as exc:
            return JSONResponse(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                content={"error_type": "validation_failed", "code": "validation_failed",
                         "message": f"配置载荷无法规范化: {exc}"},
            )

        if command_id:
            stored = ep('config_generation_engine', config_generation_engine).get_command_response(command_id, request_hash)
            if stored is not None:
                # 原响应快照回放：不从当前状态重建，保证重试拿到与首次一致的结果
                return JSONResponse(
                    status_code=int(stored.get("status_code", 200)),
                    headers={"Idempotent-Replay": "true"},
                    content=stored["body"],
                )

        # 乐观版本在写锁内核验，避免并发请求同时通过检查。
        new_rev, replayed = ep('config_generation_engine', config_generation_engine).save_config_command(
            config_patch=patch,
            credential_updates=cred_updates,
            command_id=command_id,
            request_hash=request_hash,
            validate=ep('config_manager', config_manager).validate_raw_dict,
            expected_revision=expected_rev,
        )

        if apply_now:
            runtime_ptr = ep('config_generation_engine', config_generation_engine).get_runtime_pointer() or {}
            if replayed and runtime_ptr.get("saved_revision") == new_rev:
                result = "idempotent_replay"
            else:
                # 首次应用，或上次 apply 失败/未执行：补做切换，不把失败当已完成
                result, _ = ep('config_generation_engine', config_generation_engine).apply_config(new_rev)
                from app.core.agent_gateway import agent_gateway
                agent_gateway.invalidate_clients()
        else:
            result = "idempotent_replay" if replayed else "saved"

        body = {
            "result": result,
            "config_state": ep('config_generation_engine', config_generation_engine).get_config_view(),
        }
        if command_id:
            ep('config_generation_engine', config_generation_engine).record_command_response(command_id, request_hash, 200, body)
        if replayed:
            return JSONResponse(
                status_code=status.HTTP_200_OK,
                headers={"Idempotent-Replay": "true"},
                content=body,
            )
        return body
    except ConfigValidationError as exc:
        return JSONResponse(status_code=status.HTTP_400_BAD_REQUEST, content=exc.to_dict())
    except ConfigGenerationError as exc:
        return JSONResponse(
            status_code=exc.status_code,
            content={"error_type": "configuration_error", "code": exc.code, "message": str(exc)},
        )


@router.post("/system/config/validate")
async def post_config_validate(payload: Dict[str, Any]):
    """校验配置补丁（不写磁盘、不调用模型，SPEC §11.1）。

    必须与 PUT 使用同一合并与 Schema 校验路径，否则“预检通过、保存失败”会误导操作者。
    """
    patch = payload.get("config_patch", {})
    cred_updates = payload.get("credential_updates", {})
    restart = sorted(k for k in patch if k in ("openviking", "ov_service")) if isinstance(patch, dict) else []
    affected = ["analysis", "cpm"] if isinstance(patch, dict) and (
        "providers" in patch or "agents" in patch) else []

    if not isinstance(patch, dict) or not isinstance(cred_updates, dict):
        return {
            "valid": False,
            "errors": [{"field": None, "reason": "config_patch 与 credential_updates 必须为对象"}],
            "restart_fields": restart,
            "affected_features": affected,
        }

    try:
        effective = ep('config_generation_engine', config_generation_engine).preview_config(patch, cred_updates)
        ep('config_manager', config_manager).validate_raw_dict(effective, "config-validate")
    except ConfigValidationError as exc:
        return {
            "valid": False,
            "errors": [{"field": exc.field_name, "reason": exc.reason}],
            "restart_fields": restart,
            "affected_features": affected,
        }
    except ConfigGenerationError as exc:
        return {
            "valid": False,
            "errors": [{"field": None, "reason": str(exc)}],
            "restart_fields": restart,
            "affected_features": affected,
        }

    return {
        "valid": True,
        "errors": [],
        "restart_fields": restart,
        "affected_features": affected,
    }


@router.post("/system/config/apply")
async def post_config_apply(payload: Dict[str, Any]):
    """将指定代整轮应用为当前运行清单（SPEC §11.1）"""
    target = payload.get("target_revision")
    try:
        result, _ = ep('config_generation_engine', config_generation_engine).apply_config(target)
        from app.core.agent_gateway import agent_gateway
        agent_gateway.invalidate_clients()
        return {"result": result, "config_state": ep('config_generation_engine', config_generation_engine).get_config_view()}
    except ConfigGenerationError as exc:
        return JSONResponse(
            status_code=exc.status_code,
            content={"error_type": "configuration_error", "code": exc.code, "message": str(exc)},
        )


@router.post("/system/config/rollback")
async def post_config_rollback(payload: Dict[str, Any]):
    """将旧代以全新 revision 提交并应用，不原地篡改旧代文件（SPEC §11.1）"""
    target = payload.get("target_revision")
    if not target or not isinstance(target, str):
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error_type": "validation_failed", "code": "target_revision_invalid", "message": "必须提供有效 target_revision"},
        )
    try:
        new_rev, result = ep('config_generation_engine', config_generation_engine).rollback_config(target)
        from app.core.agent_gateway import agent_gateway
        agent_gateway.invalidate_clients()
        return {"result": result, "config_state": ep('config_generation_engine', config_generation_engine).get_config_view()}
    except ConfigGenerationError as exc:
        return JSONResponse(
            status_code=exc.status_code,
            content={"error_type": "configuration_error", "code": exc.code, "message": str(exc)},
        )


class ProviderTestPayload(BaseModel):
    provider_name: str = "cpa"
    override_config: Optional[Dict[str, Any]] = None
    model_id: Optional[str] = None
    scope: Optional[str] = "chat"
    edit_version: Optional[int] = 1


@router.post("/system/test-provider")
async def post_test_provider(payload: ProviderTestPayload):
    """测试供应商连通性，结果绑定实际运行代 (SPEC §11.1 TestResult)。

    只报告真实探针结果：`ok` 缺失按失败处理，`latency_ms` 不做默认值填充，
    `verified_scope` 仅包含本次真正探测过的范围。
    """
    runtime_ptr = ep('config_generation_engine', config_generation_engine).get_runtime_pointer() or {}
    runtime_rev = runtime_ptr.get("runtime_revision")
    effective = ep('config_generation_engine', config_generation_engine).get_effective_config_dict(runtime_ptr.get("saved_revision"))
    if not effective:
        effective = ep('config_manager', config_manager).config.model_dump(mode="python")
    if payload.override_config:
        providers = effective.setdefault("providers", {})
        provider_patch = providers.setdefault(payload.provider_name, {})
        provider_patch.update(payload.override_config)
    try:
        probe_config = ep('config_manager', config_manager).validate_raw_dict(effective, "provider-probe")
    except ConfigValidationError as exc:
        return JSONResponse(status_code=422, content={
            "error_type": "configuration_validation_failed",
            "code": "invalid_probe_model",
            "field": exc.field_name,
            "message": exc.reason,
        })
    provider = probe_config.providers.get(payload.provider_name)
    if provider is None or not provider.enabled:
        return JSONResponse(status_code=422, content={
            "error_type": "validation_failed", "code": "invalid_probe_model",
            "message": "连接不存在或已禁用",
        })
    override = provider.model_dump(mode="python")
    if probe_config.agents.routes is not None:
        if not payload.model_id or payload.model_id not in provider.models:
            return JSONResponse(status_code=422, content={
                "error_type": "validation_failed", "code": "invalid_probe_model",
                "message": "显式路由配置必须指定有效的 model_id",
            })
        model = provider.models[payload.model_id]
        override["model_name"] = model.name
        override["reasoning_effort"] = model.reasoning_effort

    outcome = await run_in_threadpool(
        ep('test_provider_connection', test_provider_connection),
        provider_name=payload.provider_name,
        override_config=override,
    )
    scope = payload.scope if payload.scope in ("chat", "reasoner", "review_route") else "chat"

    if isinstance(outcome, dict):
        ok = outcome.get("ok") is True
        latency_ms = outcome.get("latency_ms")
        model = outcome.get("model", "")
        usage = outcome.get("usage", {})
        reason = outcome.get("reason")
        error_category = outcome.get("error_category")
    else:
        ok = False
        latency_ms = None
        model = ""
        usage = {}
        reason = "探针返回结构非法"
        error_category = "unknown"

    runtime_ptr = ep('config_generation_engine', config_generation_engine).get_runtime_pointer() or {}
    runtime_rev = runtime_ptr.get("runtime_revision")
    models_rev = (runtime_ptr.get("component_revisions") or {}).get("models")

    ep('health_probe', health_probe).record_provider_probe(
        payload.provider_name, ok=ok, scope=scope, models_revision=models_rev
    )

    return {
        "ok": ok,
        "provider": payload.provider_name,
        "scope": scope,
        "edit_version": payload.edit_version if payload.edit_version is not None else 1,
        "model": model,
        "latency_ms": latency_ms,
        "usage": usage,
        "reason": reason,
        "error_category": error_category,
        "runtime_revision": runtime_rev,
        "verified_scope": [scope] if ok else [],
    }
