"""Shared configuration contracts and pure helpers."""

import copy
import uuid
from pathlib import Path
from typing import Any

CURRENT_POINTER_SCHEMA = "sample_current_pointer.v1"
RUNTIME_POINTER_SCHEMA = "sample_runtime_pointer.v1"
GENERATION_MANIFEST_SCHEMA = "sample_config_manifest.v1"
RUNTIME_MANIFEST_SCHEMA = "sample_runtime_manifest.v1"

# 可在 apply 时热切换的小节；其余（openviking/ov_service）需受控重启
_HOT_SECTIONS = ("providers", "agents")
_RESTART_SECTIONS = ("openviking", "ov_service")
_ALLOWED_PATCH_SECTIONS = {"providers", "agents", "openviking", "ov_service", "prompts", "prompt_pair_id", "weights_and_measures", "traditional_units"}

# 知识资产清单：用于推导真实 knowledge_config_revision（存在性、大小、mtime）
_KNOWLEDGE_ASSETS = (
    Path("03_资料区") / "古籍图谱" / "knowledge_fts.db",
    Path("03_资料区") / "处方库" / "prescription_formulas_normalized.jsonl",
    Path("03_资料区") / "中成药库" / "cpm_products_normalized.jsonl",
)


class ConfigGenerationError(Exception):
    def __init__(self, message: str, code: str = "configuration_error", status_code: int = 400):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


def _require_uuid(value: Any, field: str) -> str:
    if not isinstance(value, str):
        raise ConfigGenerationError(f"{field} 必须为 UUID 字符串", "config_corrupted", 503)
    try:
        uuid.UUID(value)
    except (ValueError, AttributeError) as exc:
        raise ConfigGenerationError(f"{field} 不是合法 UUID: {value!r}", "config_corrupted", 503) from exc
    return value


def _deep_patch(target: dict, patch: dict) -> None:
    for key, value in patch.items():
        if value is None and key in target:
            del target[key]
        elif isinstance(value, dict) and isinstance(target.get(key), dict):
            _deep_patch(target[key], value)
        else:
            target[key] = copy.deepcopy(value)


def _strip_secret_keys(value: Any) -> Any:
    """递归剔除敏感字段名，满足 ConfigView.config_public = NoSecretObject。"""
    if isinstance(value, dict):
        cleaned = {}
        for key, item in value.items():
            lowered = str(key).lower()
            if any(token in lowered for token in ("api_key", "apikey", "token", "authorization", "secret", "password")):
                continue
            cleaned[key] = _strip_secret_keys(item)
        return cleaned
    if isinstance(value, list):
        return [_strip_secret_keys(item) for item in value]
    return value

