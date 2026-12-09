"""Interpret dose metadata without altering the original inference snapshot."""
import re
from typing import Any, Mapping


def dose_is_placeholder(inference: Mapping[str, Any]) -> bool:
    return any(
        re.search(r"暂不实施|占位|暂未定剂数", str(inference.get(key) or ""))
        for key in ("prescription_name", "dose_rationale")
    )
