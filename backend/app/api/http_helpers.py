"""Shared HTTP responses, entitlement enforcement, and facade lookup."""

import json
import sys
from typing import Any, Optional

from fastapi import status
from fastapi.responses import JSONResponse

from app.core.authorization_service import authorization_service
from app.core.config_manager import config_manager
from app.domain import CommandResponse, CommandStatus


def ep(name: str, default: Any) -> Any:
    """Resolve facade overrides at call time without importing the facade."""
    mod = sys.modules.get("app.api.endpoints")
    return getattr(mod, name, default) if mod is not None else default


# 契约要求的传输层状态码映射
_HTTP_STATUS = {
    CommandStatus.ACCEPTED: status.HTTP_202_ACCEPTED,
    CommandStatus.IDEMPOTENT_REPLAY: status.HTTP_200_OK,
    CommandStatus.STATE_CONFLICT: status.HTTP_409_CONFLICT,
    CommandStatus.COMMAND_CONFLICT: status.HTTP_409_CONFLICT,
    # v2 契约：输入校验失败统一 422（SPEC §6.1）。既有 VALIDATION_FAILED 保持 400，
    # 其映射被旧契约测试依赖，不得一并改动。
    CommandStatus.REJECTED: status.HTTP_422_UNPROCESSABLE_ENTITY,
    CommandStatus.VALIDATION_FAILED: status.HTTP_400_BAD_REQUEST,
    CommandStatus.PERSISTENCE_FAILED: status.HTTP_500_INTERNAL_SERVER_ERROR,
    # Phase B 新增：模型席位故障与持久化故障责任方不同，须可区分（SPEC 差异门禁已登记）
    CommandStatus.MODEL_FAILED: status.HTTP_503_SERVICE_UNAVAILABLE,
}


def _respond(resp: CommandResponse) -> JSONResponse:
    """按契约映射传输层状态码，响应体保留业务 result 字段。"""
    return JSONResponse(
        status_code=ep('_HTTP_STATUS', _HTTP_STATUS).get(resp.result, status.HTTP_200_OK),
        content=json.loads(resp.model_dump_json()),
    )


def _respond_assembly(outcome) -> JSONResponse:
    """装配端点响应：业务 result 与传输状态码双表达（SPEC §4.9）。"""
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)


def _respond_consult(outcome) -> JSONResponse:
    """研析端点响应：业务 result 与传输状态码双表达（SPEC §6.3）。"""
    status_code, body = outcome.to_response()
    return JSONResponse(status_code=status_code, content=body)


# ---------------- 权益门控接线（S2-2 能力在模型调用前的落点） ----------------

ENTITLEMENT_POLICY_KEY = "entitlement_enforcement"
_ENTITLEMENT_POLICIES = ("off", "warn", "enforce")


def _entitlement_policy() -> str:
    """门控策略取值 off/warn/enforce。

    来源为工程参数 `engineering_thresholds.entitlement_enforcement`，
    属维护项：只能改文件后重启，不经 `PUT /system/config` 热改，避免把商业门控
    混进可热编辑的配置事务里。
    默认 `warn`：样品当前可用性不变，但响应头显式标注未授权；
    S3 授权入口就绪后改为 `enforce`，即 403 `feature_not_entitled` 且零模型调用。
    """
    try:
        raw = ep('config_manager', config_manager).config.engineering_thresholds.get(ep('ENTITLEMENT_POLICY_KEY', ENTITLEMENT_POLICY_KEY), "warn")
    except Exception:  # noqa: BLE001 - 配置不可读时按最保守的可用策略处理
        return "warn"
    return raw if raw in ep('_ENTITLEMENT_POLICIES', _ENTITLEMENT_POLICIES) else "warn"


def _gate_model_call(feature: str) -> Optional[JSONResponse]:
    """模型调用前门控：返回非 None 即拦截，调用方必须直接返回它。"""
    policy = ep('_entitlement_policy', _entitlement_policy)()
    if policy == "off":
        return None
    try:
        verdict = ep('authorization_service', authorization_service).check_feature_access(feature)
    except Exception:  # noqa: BLE001 - 权益读取故障不得默认放行
        verdict = (503, "feature_dependency_unready", "授权状态读取失败")
    if verdict is None:
        return None
    status_code, code, message = verdict
    if policy == "enforce":
        return JSONResponse(
            status_code=status_code,
            content={"error_type": "feature_gate", "code": code, "message": message},
        )
    return None


def _mark_entitlement(response: JSONResponse, feature: str = "analysis") -> JSONResponse:
    """warn 策略下放行但显式标注，避免界面把未授权样品当成已授权。"""
    if ep('_entitlement_policy', _entitlement_policy)() != "warn":
        return response
    try:
        entitled = ep('authorization_service', authorization_service).is_feature_entitled(feature)
    except Exception:  # noqa: BLE001
        entitled = False
    if not entitled:
        response.headers["X-TCM-Entitlement"] = "unlicensed-demo"
    return response
