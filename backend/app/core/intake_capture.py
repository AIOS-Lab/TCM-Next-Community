import copy
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from app.domain import fact_key_registry as registry
from app.domain.feedback import canonical_json_rfc8785, sha256_hex


class CaptureValidationError(ValueError):
    pass


@dataclass(frozen=True)
class CaptureProjection:
    current: List[Dict[str, Any]]
    history: List[Dict[str, Any]]
    legacy_facts: List[Dict[str, Any]]
    model_layers: Dict[str, List[Dict[str, Any]]]
    safety_facts: Dict[str, str]
    confirmed_fact_keys: List[str]
    answered_keys: List[str]
    has_formal_evidence: bool


def _uuid(value: Any, field: str) -> str:
    if not isinstance(value, str):
        raise CaptureValidationError(f"{field} 必须为 UUID")
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        raise CaptureValidationError(f"{field} 必须为 UUID") from None
    if str(parsed) != value:
        raise CaptureValidationError(f"{field} 必须为规范 UUID")
    return value


def _timestamp(value: Any) -> str:
    if value is None:
        return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    if not isinstance(value, str):
        raise CaptureValidationError("captured_at 必须为 RFC3339 字符串")
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise CaptureValidationError("captured_at 必须为 RFC3339 字符串") from None
    return value


def _normalize_record(raw: Any, principal_id: str) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        raise CaptureValidationError("事实记录必须为对象")
    required = {"fact_id", "key", "state", "value_kind", "value", "time_scope", "source", "captured_at", "fact_revision"}
    if not required.issubset(raw):
        raise CaptureValidationError("事实记录缺少必填字段")
    record = copy.deepcopy(raw)
    record["fact_id"] = _uuid(record["fact_id"], "fact_id")
    key = record["key"]
    if not isinstance(key, str) or not registry.is_registered(key):
        raise CaptureValidationError(f"事实键未登记: {key}")
    state = record["state"]
    if state not in {"observed", "denied", "unknown", "unobserved", "candidate"}:
        raise CaptureValidationError(f"事实状态非法: {state}")
    if key == "四诊.问诊.二便" and record["time_scope"] == "current" and record.get("source", {}).get("kind") != "legacy":
        raise CaptureValidationError("二便为历史兼容键，当前采集请分别记录大便和小便")
    if state == "candidate":
        raise CaptureValidationError("候选事实不得进入冻结")
    if record["time_scope"] not in {"current", "history"}:
        raise CaptureValidationError("time_scope 必须为 current/history")
    if type(record["fact_revision"]) is not int or record["fact_revision"] < 1:
        raise CaptureValidationError("fact_revision 必须为正整数")
    record["captured_at"] = _timestamp(record["captured_at"])
    source = record["source"]
    if not isinstance(source, dict) or source.get("kind") not in {"operator", "confirmed_candidate", "legacy"}:
        raise CaptureValidationError("source.kind 非法")
    if source["kind"] != "legacy":
        source["confirmed_by"] = principal_id
    value = record["value"]
    kind = record["value_kind"]
    if state in {"unknown", "unobserved"}:
        if kind != "none" or value is not None:
            raise CaptureValidationError("unknown/unobserved 必须为 none+null")
    elif state == "denied":
        if value is None:
            if kind != "none":
                raise CaptureValidationError("denied/null 必须为 value_kind=none")
        elif kind == "multi_enum" and key in registry.MULTI_ENUM_KEYS:
            if not isinstance(value, list) or not registry.is_negative_value(key, value) or value[0] not in (registry.allowed_values(key) or ()):
                raise CaptureValidationError("多选 denied 必须仅包含一个登记的阴性值")
        elif kind == "enum" and isinstance(value, str) and registry.is_negative_value(key, value):
            registry.validate(key, value)
        else:
            raise CaptureValidationError("denied 非空值必须是登记的阴性值")
    elif key in registry.TEXT_FACT_KEYS:
        if kind != "text" or not isinstance(value, str) or not 1 <= len(value.strip()) <= 500:
            raise CaptureValidationError("文本事实必须为 1–500 字符")
        record["value"] = value.strip()
        registry.validate(key, record["value"])
    elif key in registry.MULTI_ENUM_KEYS:
        if (kind == "enum" and isinstance(value, str)
                and value in registry.LEGACY_SINGLE_ENUM_VALUES.get(key, ())
                and not registry.is_negative_value(key, value)):
            registry.validate(key, value)
        else:
            if kind != "multi_enum" or not isinstance(value, list) or not value:
                raise CaptureValidationError("多选事实必须为非空数组")
            allowed = registry.allowed_values(key) or ()
            if any(not isinstance(item, str) or item not in allowed or item == "未查"
                   or registry.is_negative_value(key, item) for item in value):
                raise CaptureValidationError("多选观察事实含非法值或阴性值")
            record["value"] = [item for item in allowed if item in value]
    else:
        if kind != "enum" or not isinstance(value, str) or value == "未查":
            raise CaptureValidationError("枚举事实必须为登记的非未查值")
        registry.validate(key, value)
    original_text = record.get("original_text")
    if original_text is not None and (not isinstance(original_text, str) or not 1 <= len(original_text.strip()) <= 500):
        raise CaptureValidationError("original_text 必须为 1–500 字符")
    return record


def validate_capture(current: Any, history: Any, principal_id: str) -> tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    if not isinstance(current, list) or not isinstance(history, list):
        raise CaptureValidationError("intake_capture.current/history 必须为数组")
    normalized_current = [_normalize_record(item, principal_id) for item in current]
    normalized_history = [_normalize_record(item, principal_id) for item in history]
    if any(item["time_scope"] != "current" for item in normalized_current) or any(item["time_scope"] != "history" for item in normalized_history):
        raise CaptureValidationError("事实时间范围与所在列表不一致")
    current_keys = [item["key"] for item in normalized_current]
    if len(current_keys) != len(set(current_keys)):
        raise CaptureValidationError("当前同 key 只能有一条记录")
    history_ids = [item["fact_id"] for item in normalized_history]
    if len(history_ids) != len(set(history_ids)):
        raise CaptureValidationError("历史 fact_id 不得重复")
    return normalized_current, normalized_history


def build_capture_projection(current: List[Dict[str, Any]], history: List[Dict[str, Any]]) -> CaptureProjection:
    layers = {
        "observed": [item for item in current if item["state"] == "observed"],
        "denied": [item for item in current if item["state"] == "denied"],
        "unknown": [item for item in current if item["state"] == "unknown"],
        "unobserved": [item for item in current if item["state"] == "unobserved"],
        "history": list(history),
    }
    legacy_facts = []
    safety_facts: Dict[str, str] = {}
    for index, item in enumerate(current):
        if item["time_scope"] != "current" or item["state"] == "candidate":
            continue
        key = item["key"]
        if item["value_kind"] != "multi_enum":
            legacy_facts.append({
                "fact_key": key,
                "status": item["state"],
                "source": "operator_confirmed" if item["source"]["kind"] == "confirmed_candidate" else "operator_stated",
                "declared": True,
                "value": item["value"],
            })
        if item["state"] in {"observed", "denied"} and item["value"] is not None:
            values = item["value"] if isinstance(item["value"], list) else [item["value"]]
            for value_index, value in enumerate(values):
                safety_facts[f"{key}[{value_index}]"] = str(value)
        if item.get("original_text") and item["source"]["kind"] in {"operator", "confirmed_candidate", "legacy"}:
            safety_facts[f"{key}.original_text"] = item["original_text"]
    confirmed_keys = sorted(item["key"] for item in current if item["state"] in {"observed", "denied"})
    return CaptureProjection(
        current=list(current), history=list(history), legacy_facts=legacy_facts,
        model_layers=layers, safety_facts=safety_facts,
        confirmed_fact_keys=confirmed_keys,
        answered_keys=sorted(item["key"] for item in current),
        has_formal_evidence=any(item["state"] in {"observed", "denied"} for item in current),
    )


def _digest_fact(item: Dict[str, Any]) -> Dict[str, Any]:
    value = item.get("value")
    if isinstance(value, list):
        value = sorted(set(value))
    return {
        "key": item["key"], "state": item["state"], "value": value,
        "value_kind": item["value_kind"], "time_scope": item["time_scope"],
        "original_text": item.get("original_text"),
        "time_text": item.get("time_text"),
        "time_precision": item.get("time_precision"),
    }


def _digest_profile(profile: Dict[str, Any]) -> Dict[str, Any]:
    allowed = {"gender", "age", "chronic_diseases", "allergies", "surgery_history", "surgery_detail", "menstrual_status"}
    result = {key: profile.get(key) for key in allowed}
    for key in ("chronic_diseases", "allergies"):
        if isinstance(result[key], list):
            result[key] = sorted(set(result[key]))
    return result


def _digest_intake_section(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _digest_intake_section(item) for key, item in value.items()
                if key not in {"confirmed_by", "captured_at", "fact_revision", "display_state"}}
    if isinstance(value, list):
        return [_digest_intake_section(item) for item in value]
    return value


def compute_intake_digest(
    scope: Dict[str, Any], chief_complaint: str, entry: Optional[Dict[str, Any]],
    profile_context: Dict[str, Any], current: List[Dict[str, Any]], history: List[Dict[str, Any]],
    *, safety_screen: Optional[Dict[str, Any]] = None, time_process: Optional[Dict[str, Any]] = None,
    quick_sensations: Optional[Dict[str, Any]] = None,
    temporal_context: Optional[Dict[str, Any]] = None,
) -> str:
    payload = {
        "schema": "tcm_intake_digest.v1",
        "scope": {key: scope.get(key) for key in ("profile_id", "episode_id", "workflow_id")},
        "chief_complaint": chief_complaint,
        "safety_screen": _digest_intake_section(safety_screen),
        "time_process": _digest_intake_section(time_process),
        "entry": {"disease_id": entry.get("disease_id")} if entry else None,
        "profile_context": _digest_profile(profile_context),
        "intake_capture": {
            "current": sorted((_digest_fact(item) for item in current), key=lambda item: item["key"]),
            "history": [_digest_fact(item) for item in sorted(history, key=lambda item: (item["key"], item["fact_id"]))],
        },
    }
    if temporal_context is not None or quick_sensations is not None or any(
        item.get("state") in {"none", "present", "unconfirmed"} for item in (safety_screen or {}).values()
    ):
        payload.update(schema="tcm_intake_digest.v2", quick_sensations=quick_sensations, temporal_context=temporal_context)
        payload["profile_context"].update({
            key: profile_context.get(key) for key in ("pregnancy_status", "lactation_status")
        })
    return "sha256:" + sha256_hex(canonical_json_rfc8785(payload))
