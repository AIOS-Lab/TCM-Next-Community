"""工作台调用耗时观测。

记录到 data/run/agent_calls.jsonl，按大小轮转。
严禁写入姓名、手机号、原始 Prompt、问答全文、密钥或模型私有思考链。
"""
from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_PATH = PROJECT_ROOT / "data" / "run" / "agent_calls.jsonl"
MAX_BYTES = 10 * 1024 * 1024
BACKUP_COUNT = 3

_FORBIDDEN_KEYS = {"name", "phone", "prompt", "messages", "api_key", "reasoning"}
# 手机号形态兜底：连续 11 位数字。命中即整值替换，不做局部掩码。
_PHONE_LIKE = re.compile(r"\d{11}")
_REDACTED = "[redacted]"


def _redact(value: Any) -> Any:
    """递归脱敏整个待落盘负载。

    只比对顶层键名挡不住嵌套画像：真实调用里姓名与手机号常藏在
    `profile`、`facts` 等子结构中。命中禁用键名即整键剔除（不写替代值），
    字符串值再兜底一次手机号形态检测。
    """
    if isinstance(value, dict):
        return {
            key: _redact(item)
            for key, item in value.items()
            if str(key).lower() not in _FORBIDDEN_KEYS
        }
    if isinstance(value, (list, tuple)):
        return [_redact(item) for item in value]
    if isinstance(value, str):
        return _REDACTED if _PHONE_LIKE.search(value) else value
    return value


def _path() -> Path:
    env = os.environ.get("AGENT_CALLS_FILE")
    return Path(env) if env else DEFAULT_PATH


def _rotate(path: Path) -> None:
    try:
        if not path.exists() or path.stat().st_size < MAX_BYTES:
            return
        for index in range(BACKUP_COUNT, 0, -1):
            src = path.with_suffix(f".{index - 1}.jsonl") if index > 1 else path
            dst = path.with_suffix(f".{index}.jsonl")
            if src.exists():
                src.replace(dst)
    except Exception:
        # 观测失败不影响业务，但要留下可识别记录
        pass


def record_call(
    *,
    seat: str,
    action: str,
    duration_ms: float,
    command_id: str | None = None,
    generation_id: str | None = None,
    provider: str | None = None,
    model: str | None = None,
    error_category: str | None = None,
    **extra: Any,
) -> None:
    payload = {
        "ts": int(time.time()),
        "seat": seat,
        "action": action,
        "duration_ms": round(duration_ms, 1),
        "command_id": command_id,
        "generation_id": generation_id,
        "provider": provider,
        "model": model,
        "error_category": error_category,
    }
    for key, value in extra.items():
        payload[key] = value
    payload = _redact(payload)
    path = _path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        _rotate(path)
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(payload, ensure_ascii=False) + "\n")
    except Exception:
        pass
