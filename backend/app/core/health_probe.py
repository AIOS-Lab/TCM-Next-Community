"""Local SQLite and optional community asset health probes."""

import sqlite3
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, Optional

from app.core.config_manager import PROJECT_ROOT, config_manager
from app.core.prompt_bundle import load_bundle

_VERIFIED_SCOPE_ENUM = ("chat", "reasoner", "review_route")

# provider -> {"ok": bool, "scope": str, "models_revision": Optional[str]}
_PROBE_RECORDS: Dict[str, Dict[str, Any]] = {}


# SPEC §11.1 固定词表常量
REASON_CONFIG_MISSING = "config_missing"
REASON_CONFIG_INVALID = "config_invalid"
REASON_DEPENDENCY_UNREACHABLE = "dependency_unreachable"
REASON_DEPENDENCY_NOT_READY = "dependency_not_ready"
REASON_AUTH_INVALID = "auth_invalid"
REASON_AUTH_EXPIRED = "auth_expired"
REASON_ASSET_MISSING = "asset_missing"
REASON_PROBE_FAILED = "probe_failed"
REASON_MODEL_UNVERIFIED = "model_unverified"

ACTION_OPEN_SETTINGS = "open_settings"
ACTION_OPEN_DIAGNOSTICS = "open_diagnostics"
ACTION_RESTART_SERVICE = "restart_service"
ACTION_RELOAD_ASSETS = "reload_assets"
ACTION_NONE = "none"


def _component(status: str, reason_code: Optional[str] = None,
               repair_action: Optional[str] = None) -> Dict[str, Any]:
    return {"status": status, "reason_code": reason_code, "repair_action": repair_action}


def _file_component(path: Path) -> Dict[str, Any]:
    try:
        if not path.exists():
            return _component("missing", REASON_ASSET_MISSING, ACTION_RELOAD_ASSETS)
        if path.stat().st_size <= 0:
            return _component("unavailable", REASON_ASSET_MISSING, ACTION_RELOAD_ASSETS)
        return _component("ready")
    except OSError:
        return _component("failed", REASON_ASSET_MISSING, ACTION_RELOAD_ASSETS)


def _probe_fts() -> Dict[str, Any]:
    from app.chatcore.evidence import DEFAULT_FTS_DB_PATH

    path = Path(DEFAULT_FTS_DB_PATH)
    if not path.exists():
        return _component("missing", REASON_ASSET_MISSING, ACTION_RELOAD_ASSETS)
    try:
        conn = sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True, timeout=2.0)
        try:
            row = conn.execute(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            ).fetchone()
        finally:
            conn.close()
    except sqlite3.Error:
        return _component("failed", REASON_ASSET_MISSING, ACTION_RELOAD_ASSETS)
    if not row or int(row[0]) == 0:
        return _component("unavailable", REASON_ASSET_MISSING, ACTION_RELOAD_ASSETS)
    return _component("ready")


@lru_cache(maxsize=1)
def _safety_component() -> Dict[str, Any]:
    try:
        snapshot = load_bundle()
    except Exception:  # noqa: BLE001 - 安全资产不可用必须显式失败，不得默认通过
        return _component("failed", REASON_ASSET_MISSING, ACTION_RELOAD_ASSETS)
    if not snapshot.id or not snapshot.templates:
        return _component("unavailable", REASON_ASSET_MISSING, ACTION_RELOAD_ASSETS)
    return _component("ready")


def probe_sqlite() -> Dict[str, Any]:
    from app.storage.sqlite_db import get_default_db
    try:
        with get_default_db().transaction() as conn:
            connected = conn.execute("SELECT 1").fetchone()[0] == 1
            version = conn.execute("SELECT value FROM meta_info WHERE key='schema_version'").fetchone()
        return {"status": "connected" if connected else "disconnected", "connected": connected,
                "ready": connected and version is not None and version[0] == "1"}
    except (sqlite3.Error, OSError):
        return {"status": "disconnected", "connected": False, "ready": False}


def _probe_providers() -> tuple[Dict[str, Any], int]:
    configured = 0
    try:
        providers = config_manager.config.providers
    except Exception:  # noqa: BLE001
        return _component("failed", REASON_CONFIG_INVALID, ACTION_OPEN_SETTINGS), 0
    for _name, cfg in providers.items():
        key = getattr(cfg, "api_key", "") or ""
        if key and not str(key).startswith("REPLACE_"):
            configured += 1
    if configured == 0:
        return _component("missing", REASON_CONFIG_MISSING, ACTION_OPEN_SETTINGS), 0
    return _component("ready"), configured


def probe_components() -> Dict[str, Dict[str, Any]]:
    """执行全部真实探针。任何单项异常都降级为该组件失败，不影响其余组件。"""
    from app.chatcore.catalog import DEFAULT_JSONL_PATH as FORMULA_PATH
    from app.chatcore.cpm_catalog import DEFAULT_CPM_PATH
    storage = probe_sqlite()
    storage_health = _component("ready" if storage["connected"] else "unavailable")
    storage_ready = _component("ready" if storage["ready"] else "unavailable")
    providers_component, _configured = _probe_providers()

    components: Dict[str, Dict[str, Any]] = {
        "sidecar": _component("ready"),
        "storage_health": storage_health,
        "ov_health": storage_health,
        "storage_ready": storage_ready,
        "ov_ready": storage_ready,
        "fts": _probe_fts(),
        "formula": _file_component(Path(FORMULA_PATH)),
        "cpm": _file_component(Path(DEFAULT_CPM_PATH)),
        "safety": _safety_component(),
        "providers": providers_component,
        "business": _component("ready") if storage["ready"] else _component(
            "unavailable", REASON_DEPENDENCY_NOT_READY, ACTION_RESTART_SERVICE),
    }
    return components


def record_provider_probe(provider_name: str, *, ok: bool, scope: str,
                          models_revision: Optional[str]) -> None:
    if scope not in _VERIFIED_SCOPE_ENUM:
        raise ValueError(f"未知验证范围: {scope}")
    _PROBE_RECORDS[provider_name] = {
        "ok": bool(ok),
        "scope": scope,
        "models_revision": models_revision,
    }


def provider_checks(models_revision: Optional[str]) -> Dict[str, Dict[str, Any]]:
    """按 provider 输出 configured / verified_scope / last_edit_version。

    verified_scope 只在“探针成功且运行代未变”时非空；换代后旧验证不得继续宣称有效。
    """
    checks: Dict[str, Dict[str, Any]] = {}
    try:
        providers = config_manager.config.providers
    except Exception:  # noqa: BLE001
        return checks
    for name, cfg in providers.items():
        key = getattr(cfg, "api_key", "") or ""
        configured = bool(key) and not str(key).startswith("REPLACE_")
        record = _PROBE_RECORDS.get(name)
        verified: list[str] = []
        last_edit_version: Optional[str] = None
        if record and record.get("ok") and record.get("models_revision") == models_revision:
            verified = [record["scope"]]
            last_edit_version = models_revision
        checks[name] = {
            "configured": configured,
            "verified_scope": verified,
            "last_edit_version": last_edit_version,
        }
    return checks


def current_data_revision() -> int:
    """当前数据版本号。数据版本持久化随备份/导入链（§11.3）落地，本阶段如实为 0。"""
    return 0


def knowledge_asset_paths() -> tuple[Path, ...]:
    """知识资产路径（供诊断与测试核对，不做存在性断言）。"""
    return (
        PROJECT_ROOT / "03_资料区" / "古籍图谱" / "knowledge_fts.db",
        PROJECT_ROOT / "03_资料区" / "处方库" / "prescription_formulas_normalized.jsonl",
        PROJECT_ROOT / "03_资料区" / "中成药库" / "cpm_products_normalized.jsonl",
    )
