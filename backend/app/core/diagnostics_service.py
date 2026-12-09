"""core.diagnostics_service

脱敏系统诊断报告服务：
- 严格遵循 SPEC §9.3、§11.1、§15 的 `DiagnosticsPreviewResponse` 与 `DiagnosticsExportRequest`。
- 预览是有状态的：手动 preview → 核对 hash → 显式确认导出；不上传、不自动发送。
- 预览有效期取 `engineering_thresholds.diagnostics_preview_ttl_ms`（默认 600000ms）；
  有效期内同一 preview 可重复导出，导出不使其失效；内容变化 409 `preview_stale`；
  过期 409 `preview_expired`，两者都必须重新 preview。
- 默认剔除原始交流、患者身份、Key/token/认证头；嵌套结构与异常文本同样清洗。
- 已知契约缺口：`DiagnosticsPreviewResponse` 无内容字段，接口只返回字段清单与内容 hash；
  真实脱敏内容仅通过导出附件交付（已登记在实施计划复审账本，需 SPEC 明确是否增补）。
"""

import json
import platform
import sys
import time
import uuid
from typing import Any, Dict, Optional, Tuple

from app.core.authorization_service import authorization_service
from app.core.config_generation_engine import config_generation_engine
from app.core.config_manager import config_manager
from app.core.health_probe import current_data_revision, probe_components, provider_checks
from app.domain.feedback import canonical_json_rfc8785, sha256_hex

PREVIEW_SCHEMA = "sample_diagnostics_preview.v1"
EXPORT_SCHEMA = "sample_diagnostics_export.v1"
EXPORT_CONFIRMATION = "EXPORT-REDACTED-DIAGNOSTICS"

INCLUDED_FIELDS = [
    "environment",
    "health",
    "capabilities",
    "config_summary",
    "security_summary",
    "privacy_guarantee",
]
EXCLUDED_FIELDS = [
    "patient_identity",
    "clinical_free_text",
    "api_key",
    "authorization_header",
    "raw_config_text",
    "exception_message",
]


class DiagnosticsError(Exception):
    def __init__(self, message: str, code: str, status_code: int = 409):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


class DiagnosticsService:
    def __init__(self, auth_service=None, config_engine=None, ttl_ms: Optional[int] = None):
        self._auth_service = auth_service
        self._config_engine = config_engine
        self._ttl_override = ttl_ms
        self._previews: Dict[str, Dict[str, Any]] = {}
        self._commands: Dict[str, Dict[str, Any]] = {}

    @property
    def auth(self):
        return self._auth_service or authorization_service

    @property
    def config_engine(self):
        return self._config_engine or config_generation_engine

    def _ttl_ms(self) -> int:
        if self._ttl_override is not None:
            return self._ttl_override
        try:
            return int(config_manager.config.engineering_thresholds.get(
                "diagnostics_preview_ttl_ms", 600000))
        except Exception:  # noqa: BLE001
            return 600000

    # ---------------- 内容构建 ----------------

    def _build_content(self) -> Dict[str, Any]:
        components = probe_components()
        runtime_ptr = self.config_engine.get_runtime_pointer() or {}
        models_rev = (runtime_ptr.get("component_revisions") or {}).get("models")

        health_view = self.config_engine.get_health_view(
            server_instance_id="diagnostics",
            components=components,
            provider_checks=provider_checks(models_rev),
            data_revision=current_data_revision(),
        )
        caps = self.auth.get_capabilities(
            sidecar_online=components.get("sidecar", {}).get("status") == "ready",
            ov_ready=components.get("ov_ready", {}).get("status") == "ready",
            fts_ready=components.get("fts", {}).get("status") == "ready",
            cpm_ready=components.get("cpm", {}).get("status") == "ready",
            safety_loaded=components.get("safety", {}).get("status") == "ready",
        )
        config_view = self.config_engine.get_config_view()

        # 仅投影固定枚举，不能把来源不受控的 provider 名称、异常消息或状态文件内容带入导出。
        statuses = {"unknown", "checking", "ready", "missing", "unavailable", "failed"}
        component_ids = ("sidecar", "ov_health", "ov_ready", "fts", "formula", "cpm", "safety", "providers", "business")
        safe_components = {
            key: {"status": (components.get(key, {}).get("status")
                              if components.get(key, {}).get("status") in statuses else "unknown")}
            for key in component_ids
        }
        return {
            "environment": {
                "python_version": sys.version.split()[0],
                "platform": sys.platform,
            },
            "health": {"components": safe_components},
            "capabilities": {
                "authorization": {"state": caps.authorization.state, "source": caps.authorization.source},
                "features": [item.model_dump() for item in caps.features],
                "safety": caps.safety.model_dump(),
            },
            "config_summary": {
                "startup_mode": config_view["startup_mode"],
                "version": config_view["version"],
                "saved_revision": config_view["saved_revision"],
                "runtime_revision": config_view["runtime_revision"],
                "component_revisions": config_view["component_revisions"],
                "pending_restart": list(config_view["pending_restart"]),
                "configured_provider_count": sum(
                    1 for value in config_view["credentials"].values()
                    if value.get("configured") is True
                ),
                "error_count": len(config_view["errors"]),
            },
            "security_summary": {
                "authorization_active": caps.authorization.state == "test_loaded",
                "safety_invariants_mandatory": True,
            },
            "privacy_guarantee": (
                "诊断报告采用字段白名单，不主动收集患者身份、接诊原文或凭据；"
                "临床描述在被选模型服务侧仍可能可见，本机存储不等于零上传。"
            ),
        }

    def create_preview(self) -> Dict[str, Any]:
        content = self._build_content()
        digest = sha256_hex(canonical_json_rfc8785(content))
        preview_id = f"diag_{uuid.uuid4().hex[:16]}"
        self._previews[preview_id] = {
            "content": content,
            "sha256": digest,
            "created_at": int(time.time() * 1000),
        }
        self._sweep_expired()
        return {
            "preview_id": preview_id,
            "fields": list(INCLUDED_FIELDS),
            "excluded": list(EXCLUDED_FIELDS),
            "content_sha256": digest,
        }

    def _sweep_expired(self) -> None:
        now_ms = int(time.time() * 1000)
        ttl = self._ttl_ms()
        expired = [key for key, value in self._previews.items()
                   if now_ms - int(value["created_at"]) > ttl]
        for key in expired:
            self._previews.pop(key, None)

    def export(self, payload: Dict[str, Any]) -> Tuple[bytes, str]:
        command_id = payload.get("command_id")
        preview_id = payload.get("preview_id")
        expected_sha = payload.get("expected_sha256")
        confirmation = payload.get("confirmation")

        if not isinstance(command_id, str) or not command_id:
            raise DiagnosticsError("command_id 必须为非空字符串", "validation_failed", 422)
        try:
            uuid.UUID(command_id)
        except (ValueError, AttributeError) as exc:
            raise DiagnosticsError("command_id 必须为 UUID", "validation_failed", 422) from exc
        if confirmation != EXPORT_CONFIRMATION:
            raise DiagnosticsError(
                f"导出必须提供确认码 {EXPORT_CONFIRMATION}", "validation_failed", 422)

        request_hash = sha256_hex(canonical_json_rfc8785(payload))
        replay = self._commands.get(command_id)
        if replay is not None:
            if replay["request_hash"] != request_hash:
                raise DiagnosticsError("同一命令的请求内容不一致", "command_conflict", 409)
            return replay["body"], replay["filename"]

        preview = self._previews.get(str(preview_id))
        if preview is None:
            raise DiagnosticsError("诊断预览不存在或已过期，请重新预览", "preview_expired", 409)
        now_ms = int(time.time() * 1000)
        if now_ms - int(preview["created_at"]) > self._ttl_ms():
            self._previews.pop(str(preview_id), None)
            raise DiagnosticsError("诊断预览已过期，请重新预览", "preview_expired", 409)

        current_digest = sha256_hex(canonical_json_rfc8785(self._build_content()))
        if current_digest != preview["sha256"]:
            raise DiagnosticsError("诊断内容已变化，请重新预览后再导出", "preview_stale", 409)
        if not isinstance(expected_sha, str) or expected_sha != preview["sha256"]:
            raise DiagnosticsError("expected_sha256 与预览内容不一致", "preview_stale", 409)

        body = json.dumps({
            "schema_version": EXPORT_SCHEMA,
            "report_id": str(preview_id),
            "exported_at": now_ms,
            "sha256": preview["sha256"],
            "content": preview["content"],
        }, ensure_ascii=False, indent=2).encode("utf-8")
        filename = f"tcm-diagnostics-{now_ms}.json"
        self._commands[command_id] = {
            "body": body, "filename": filename, "sha256": preview["sha256"], "request_hash": request_hash,
            "recorded_at": now_ms,
        }
        return body, filename


diagnostics_service = DiagnosticsService()
