import json
import re
import threading
import uuid
from datetime import date, datetime
from dataclasses import dataclass
from typing import Any, Callable, Dict, Optional

from app.core.config_manager import config_manager
from app.core.temporal_context import TemporalContextError, build_temporal_context, normalize_temporal_override
from app.domain.feedback import canonical_json_rfc8785, sha256_hex
from app.core.preflight import CONTEXT_REALITY, PreflightResult, preflight_gate
from app.core.workbench_navigation import MenuValidationError, ResolvedMenu, load_navigation_assets, resolve_menu_path


class IntakeSourceError(ValueError):
    def __init__(self, code: str, message: str, status_code: int = 422):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


@dataclass(frozen=True)
class PreflightResultOut:
    status_code: int
    body: Dict[str, Any]


@dataclass(frozen=True)
class IntakeReceipt:
    intake_ref: str
    principal_id: str
    encounter_id: str
    profile_id: Optional[str]
    intake_digest: str
    intake: Dict[str, Any]
    menu: ResolvedMenu
    supplement_response_deadline_ms: int
    supplement_timeout_ms: int
    temporal_context: Optional[Dict[str, Any]] = None
    temporal_error: Optional[str] = None


_PROFILE_FIELDS = {
    "gender", "age", "chronic_diseases", "allergies", "surgery_history",
    "surgery_detail", "menstrual_status", "pregnancy_status", "lactation_status",
}


def _canonical_digest(value: Any) -> str:
    return "sha256:" + sha256_hex(canonical_json_rfc8785(value))


def _validate_uuid(value: Any, field: str) -> str:
    if not isinstance(value, str):
        raise IntakeSourceError("invalid_request", f"{field} 必须为 UUID")
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        raise IntakeSourceError("invalid_request", f"{field} 必须为 UUID") from None
    if str(parsed) != value:
        raise IntakeSourceError("invalid_request", f"{field} 必须为规范 UUID")
    return value


def missing_demographics(profile: Dict[str, Any]) -> list[str]:
    missing = []
    if profile.get("gender") not in ("male", "female"):
        missing.append("gender")
    age = profile.get("age")
    if type(age) is not int or not 0 <= age <= 150:
        missing.append("age")
    return missing


def _normalize_intake(raw: Any, principal_id: str = "") -> Dict[str, Any]:
    if not isinstance(raw, dict) or set(raw) - {"chief_complaint", "menu_ids", "profile_context", "safety_screen", "time_process", "quick_sensations", "temporal_override"} or not {"chief_complaint", "menu_ids", "profile_context"}.issubset(raw):
        raise IntakeSourceError("invalid_request", "intake 字段结构非法")
    chief = raw.get("chief_complaint")
    if not isinstance(chief, str) or len(chief) > 16000:
        raise IntakeSourceError("invalid_request", "chief_complaint 必须为不超过 16000 的字符串")
    menu_ids = raw.get("menu_ids")
    if not isinstance(menu_ids, list) or len(menu_ids) > 2 or any(not isinstance(item, str) or not item.strip() for item in menu_ids):
        raise IntakeSourceError("invalid_request", "menu_ids 必须为 0–2 个非空字符串")
    profile = raw.get("profile_context")
    if not isinstance(profile, dict) or set(profile) - _PROFILE_FIELDS:
        raise IntakeSourceError("invalid_request", "profile_context 包含未授权字段")
    normalized_profile: Dict[str, Any] = {}
    for key, value in profile.items():
        if key in {"chronic_diseases", "allergies"}:
            if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
                raise IntakeSourceError("invalid_request", f"{key} 必须为字符串数组")
            normalized_profile[key] = list(value)
        elif key == "age":
            if value is not None and not isinstance(value, (int, float, str)):
                raise IntakeSourceError("invalid_request", "age 类型非法")
            normalized_profile[key] = value
        elif key in {"menstrual_status", "pregnancy_status", "lactation_status"}:
            if value not in (None, "yes", "no", "unknown"):
                raise IntakeSourceError("invalid_request", f"{key} 状态非法")
            normalized_profile[key] = value
        elif value is not None and not isinstance(value, str):
            raise IntakeSourceError("invalid_request", f"{key} 类型非法")
        else:
            normalized_profile[key] = value
    result = {
        "chief_complaint": chief,
        "menu_ids": list(menu_ids),
        "profile_context": normalized_profile,
    }
    result.update(normalize_step_one(raw, principal_id))
    if "safety_screen" not in result:
        result["safety_screen"] = legacy_safety_screen(normalized_profile)
    return result


_QUICK_OPTIONS = {
    "triggers": ("受凉吹风", "熬夜劳累", "饮食生冷/油腻", "情绪压力", "换季/潮湿", "无明显诱因"),
    "sensations": ("怕冷/恶寒", "发热/烘热", "出汗异常", "头身困重/酸痛", "口干/口苦", "胃胀/纳差", "失眠多梦", "乏力气短"),
    "patterns": ("晨起明显", "午后加重", "夜间明显", "饭后加重", "持续存在", "阵发反复"),
}


def normalize_quick_sensations(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict) or set(raw) - _QUICK_OPTIONS.keys():
        raise IntakeSourceError("invalid_request", "Invalid quick sensations")
    result = {}
    for key, options in _QUICK_OPTIONS.items():
        values = raw.get(key, [])
        if not isinstance(values, list) or any(value not in options for value in values):
            raise IntakeSourceError("invalid_request", f"Invalid quick sensations: {key}")
        result[key] = [value for value in options if value in values]
    if len(result["triggers"]) > 1 and "无明显诱因" in result["triggers"]:
        raise IntakeSourceError("invalid_request", "Exclusive quick sensation trigger")
    return result


def legacy_safety_screen(profile: dict) -> dict:
    """Translate only explicit observations from the older profile context."""
    result = {}
    for field in ("chronic_diseases", "allergies", "surgery_history"):
        raw = profile.get(field)
        values = []
        original = None
        if isinstance(raw, list):
            values = list(dict.fromkeys(item.strip() for item in raw if isinstance(item, str) and item.strip()))
        elif field == "surgery_history" and raw in ("has", "有既往手术"):
            detail = profile.get("surgery_detail")
            original = detail.strip() if isinstance(detail, str) and detail.strip() else "有既往手术"
        if values or original:
            state = "present"
        elif raw in ("none", "无手术史"):
            state = "none"
        elif raw in ("unknown", "不清楚"):
            state = "unknown"
        else:
            state = "unconfirmed"
        result[field] = {"state": state, "values": values, "original_text": original, "confirmed_by": None}
    return result


def normalize_step_one(raw: Dict[str, Any], principal_id: str) -> Dict[str, Any]:
    """Validate and bind the shared Step 1 sections for preflight and formal intake."""
    result = {}
    if "temporal_override" in raw:
        try:
            result["temporal_override"] = normalize_temporal_override(raw["temporal_override"])
        except TemporalContextError as exc:
            raise IntakeSourceError(exc.code, str(exc), exc.status_code) from exc
    if "quick_sensations" in raw:
        result["quick_sensations"] = normalize_quick_sensations(raw["quick_sensations"])
    if "safety_screen" in raw:
        screen = raw["safety_screen"]
        if not isinstance(screen, dict) or set(screen) - {"chronic_diseases", "allergies", "surgery_history"}:
            raise IntakeSourceError("invalid_request", "安全排查结构非法")
        result["safety_screen"] = {}
        aliases = {"observed": "present", "denied": "none", "unobserved": "unconfirmed"}
        for key in ("chronic_diseases", "allergies", "surgery_history"):
            item = screen.get(key, {"state": "unconfirmed", "values": [], "original_text": None, "confirmed_by": None})
            if not isinstance(item, dict) or set(item) != {"state", "values", "original_text", "confirmed_by"}:
                raise IntakeSourceError("invalid_request", "安全排查内容非法")
            state, values, original = item["state"], item["values"], item["original_text"]
            if not isinstance(state, str):
                raise IntakeSourceError("invalid_request", "安全排查内容非法")
            state = aliases.get(state, state)
            if state not in ("present", "none", "unknown", "unconfirmed") or not isinstance(values, list) or any(not isinstance(value, str) or not value.strip() for value in values) or (original is not None and not isinstance(original, str)):
                raise IntakeSourceError("invalid_request", "安全排查内容非法")
            values = list(dict.fromkeys(value.strip() for value in values))
            original = (original or "").strip() or None
            if (state == "present") != bool(values or original):
                raise IntakeSourceError("invalid_request", "Safety state and observation disagree")
            result["safety_screen"][key] = {
                "state": state, "values": values, "original_text": original,
                "confirmed_by": None if state == "unconfirmed" else principal_id,
            }
    if "time_process" in raw:
        process = raw["time_process"]
        fields = {"onset_time", "time_interval_to_now", "time_precision", "time_source", "progression_trend", "past_treatments", "original_text", "confirmed_by", "described_at"}
        if not isinstance(process, dict) or set(process) != fields:
            raise IntakeSourceError("invalid_request", "时间过程结构非法")
        precision, onset = process["time_precision"], process["onset_time"]
        if precision not in ("instant", "day", "relative", "unknown") or process["time_source"] not in ("operator_stated", "operator_confirmed_relative", "unknown") or process["progression_trend"] not in ("worsening", "fluctuating", "improving", "sudden", "unchanged", "unknown"):
            raise IntakeSourceError("invalid_request", "时间过程枚举非法")
        for key in ("time_interval_to_now", "original_text", "described_at"):
            if process[key] is not None and not isinstance(process[key], str):
                raise IntakeSourceError("invalid_request", "时间过程文本非法")
        try:
            if precision == "unknown":
                if onset is not None: raise ValueError()
            elif not isinstance(onset, str) or not onset.strip():
                raise ValueError()
            elif precision == "day":
                if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", onset): raise ValueError()
                parsed_day = date.fromisoformat(onset)
            elif precision == "instant":
                parsed = datetime.fromisoformat(onset.replace("Z", "+00:00"))
                if parsed.tzinfo is None: raise ValueError()
            if process["described_at"] is not None:
                parsed = datetime.fromisoformat(process["described_at"].replace("Z", "+00:00"))
                if parsed.tzinfo is None: raise ValueError()
        except ValueError:
            raise IntakeSourceError("invalid_request", "时间精度与时间值不一致") from None
        treatments = process["past_treatments"]
        if not isinstance(treatments, dict) or set(treatments) != {"state", "items"} or treatments["state"] not in ("observed", "denied", "unknown", "unobserved") or not isinstance(treatments["items"], list):
            raise IntakeSourceError("invalid_request", "既往处置结构非法")
        if treatments["state"] != "observed" and treatments["items"]:
            raise IntakeSourceError("invalid_request", "既往处置状态与内容不一致")
        for item in treatments["items"]:
            if not isinstance(item, dict) or set(item) != {"description", "timing_text", "response_text"} or not isinstance(item["description"], str) or not item["description"].strip() or any(item[k] is not None and not isinstance(item[k], str) for k in ("timing_text", "response_text")):
                raise IntakeSourceError("invalid_request", "既往处置内容非法")
        result["time_process"] = {**process, "confirmed_by": principal_id}
    return result



def step_one_safety_facts(intake: Dict[str, Any]) -> Dict[str, str]:
    safety_facts = {}
    for key, item in intake.get("safety_screen", {}).items():
        if item["original_text"]:
            safety_facts[f"安全排查.{key}.原话"] = item["original_text"]
        for index, value in enumerate(item["values"]):
            safety_facts[f"安全排查.{key}.{index}"] = value
    process = intake.get("time_process", {})
    for key in ("onset_time", "time_interval_to_now", "original_text"):
        if process.get(key): safety_facts[f"时间过程.{key}"] = process[key]
    for index, item in enumerate(process.get("past_treatments", {}).get("items", [])):
        for key in ("description", "timing_text", "response_text"):
            if item[key]: safety_facts[f"处置.{index}.{key}"] = item[key]
    return safety_facts


def _has_profile_source(profile: Dict[str, Any]) -> bool:
    ignored = {"", None, "unknown", "uncollected", "未查", "未采集"}
    for key, value in profile.items():
        if key in {"chronic_diseases", "allergies"}:
            if any(str(item).strip().lower() not in ignored for item in value):
                return True
        elif str(value).strip().lower() not in ignored:
            return True
    return False


class PreflightService:
    def __init__(self, gate=None, profile_guard: Optional[Callable[[str], None]] = None, navigation=None):
        self.gate = gate or preflight_gate
        self.profile_guard = profile_guard
        self._navigation = navigation
        self._receipts: Dict[tuple[str, str], IntakeReceipt] = {}
        self._lock = threading.Lock()

    @property
    def navigation(self):
        if self._navigation is None:
            self._navigation = load_navigation_assets()
        return self._navigation

    def _guard_profile(self, profile_id: Optional[str]) -> None:
        if not profile_id:
            return
        guard = self.profile_guard
        if guard is None:
            from app.storage.profile_barrier import assert_profile_available
            guard = assert_profile_available
        guard(profile_id)

    def _timeout_ms(self) -> int:
        thresholds = config_manager.config.engineering_thresholds
        timeout = thresholds.get("intake_supplement_timeout_ms", 30000)
        routes = config_manager.config.agents.routes
        if routes is not None:
            timeout = min(timeout, routes["intake"].timeout_ms)
        return int(timeout)

    def _deadline_ms(self, timeout_ms: int) -> int:
        grace_ms = config_manager.config.engineering_thresholds.get("intake_supplement_response_grace_ms", 2000)
        return timeout_ms + int(grace_ms)

    def preflight(self, payload: Dict[str, Any], *, principal_id: str) -> PreflightResultOut:
        if not isinstance(payload, dict) or set(payload) != {"request_id", "encounter_id", "profile_id", "intake"}:
            raise IntakeSourceError("invalid_request", "预检请求字段结构非法")
        if not isinstance(principal_id, str) or not principal_id:
            raise IntakeSourceError("authentication_required", "可信主体不可证明", 401)
        request_id = _validate_uuid(payload.get("request_id"), "request_id")
        encounter_id = payload.get("encounter_id")
        if not isinstance(encounter_id, str) or not encounter_id.strip():
            raise IntakeSourceError("invalid_request", "encounter_id 必须为非空字符串")
        profile_id = payload.get("profile_id")
        if profile_id is not None and (not isinstance(profile_id, str) or not profile_id.strip()):
            raise IntakeSourceError("invalid_request", "profile_id 必须为 null 或非空字符串")
        intake = _normalize_intake(payload.get("intake"), principal_id)
        try:
            menu = resolve_menu_path(intake["menu_ids"], self.navigation)
        except MenuValidationError as exc:
            raise IntakeSourceError("invalid_menu_path", str(exc)) from exc
        has_chief = bool(intake["chief_complaint"].strip())
        has_menu = bool(menu.label)
        if not (has_chief or has_menu):
            raise IntakeSourceError("missing_intake_source", "请填写诉求或选择目录")
        self._guard_profile(profile_id)
        gate = self.gate.evaluate(
            chief_complaint=intake["chief_complaint"],
            facts={"菜单初步意图": menu.label, **step_one_safety_facts(intake)},
            context_hint=CONTEXT_REALITY,
        )
        if gate.is_hard_stop:
            return PreflightResultOut(200, {
                "request_id": request_id, "result": "emergency_stop",
                "reason": gate.message, "violations": gate.violations,
                "context_type": gate.context_type, "status": "blocked",
            })
        if gate.requires_clarification:
            return PreflightResultOut(200, {
                "request_id": request_id, "result": "requires_clarification",
                "reason": gate.message, "violations": gate.violations,
                "context_type": gate.context_type,
                "clarification_prompt": gate.clarification_prompt, "status": "blocked",
            })
        missing = missing_demographics(intake["profile_context"])
        if missing:
            return PreflightResultOut(422, {
                "code": "missing_demographics", "missing_fields": missing,
                "message": "请补齐辨证所需的性别与年龄",
            })
        digest = _canonical_digest(intake)
        temporal, temporal_error = None, None
        try:
            temporal = build_temporal_context(intake.get("temporal_override"))
        except TemporalContextError as exc:
            temporal_error = exc.code
        timeout_ms = self._timeout_ms()
        receipt = IntakeReceipt(
            intake_ref=str(uuid.uuid4()), principal_id=principal_id,
            encounter_id=encounter_id, profile_id=profile_id,
            intake_digest=digest, intake=intake, menu=menu,
            supplement_response_deadline_ms=self._deadline_ms(timeout_ms),
            supplement_timeout_ms=timeout_ms,
            temporal_context=temporal, temporal_error=temporal_error,
        )
        with self._lock:
            self._receipts[(principal_id, encounter_id)] = receipt
        return PreflightResultOut(200, {
            "request_id": request_id, "encounter_id": encounter_id,
            "status": "allow", "intake_ref": receipt.intake_ref,
            "temporal_context": temporal,
            **({"temporal_error": temporal_error} if temporal_error else {}),
            "supplement_response_deadline_ms": receipt.supplement_response_deadline_ms,
        })

    def get_receipt(
        self, intake_ref: str, encounter_id: str, profile_id: Optional[str], principal_id: str,
    ) -> IntakeReceipt:
        with self._lock:
            receipt = self._receipts.get((principal_id, encounter_id))
        if receipt is None or receipt.intake_ref != intake_ref or receipt.profile_id != profile_id:
            raise IntakeSourceError("stale_context", "前门回执已失效", 409)
        return receipt

    def validate_receipt(
        self, intake_ref: str, encounter_id: str, profile_id: Optional[str],
        principal_id: str, intake: Dict[str, Any],
    ) -> IntakeReceipt:
        normalized = _normalize_intake(intake, principal_id)
        with self._lock:
            receipt = self._receipts.get((principal_id, encounter_id))
        if receipt is None or receipt.intake_ref != intake_ref:
            raise IntakeSourceError("stale_context", "前门回执已失效", 409)
        if receipt.profile_id != profile_id or receipt.intake_digest != _canonical_digest(normalized):
            raise IntakeSourceError("stale_context", "前门输入已变化", 409)
        return receipt


workbench_preflight = PreflightService()
