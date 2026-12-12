import re
import threading
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from app.core.agent_gateway import ModelSeatFailure
from app.core.config_manager import ConfigValidationError
from app.core.context_assembler import ContextAssemblerError
from app.core.intake_capture import CaptureValidationError, build_capture_projection, validate_capture
from app.core.prompt_bundle import PromptBundleError
from app.core.workbench_preflight import IntakeSourceError
from app.domain import fact_key_registry as registry
from app.domain.feedback import canonical_json_rfc8785, sha256_hex


class SupplementError(ValueError):
    def __init__(self, code: str, message: str, status_code: int, retryable: bool = False):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.retryable = retryable


@dataclass(frozen=True)
class SupplementOutcome:
    status_code: int
    body: Dict[str, Any]


def _request_hash(payload: Dict[str, Any]) -> str:
    return sha256_hex(canonical_json_rfc8785(payload))


_FIXED_FIELDS = (
    ("望诊.舌象.舌质.颜色", "舌质颜色"), ("望诊.舌象.舌质.形态", "舌质形态（大小、齿痕、裂纹、瘀斑）"),
    ("望诊.舌象.舌苔.颜色", "舌苔颜色或无苔"), ("望诊.舌象.舌苔.质地", "舌苔厚薄、润燥、腻滑与剥落"),
    ("问诊.睡眠", "入睡、易醒、梦多与嗜睡"), ("问诊.睡眠.易醒时段", "固定醒来时段"),
    ("问诊.饮食", "胃口、饥饿、进食后胀、反胃与饮食偏好"), ("问诊.大便", "大便性状、颜色、频率与气味"),
    ("问诊.小便", "小便颜色、频率与是否通畅"), ("问诊.小便.夜尿频次", "每夜起夜次数"),
    ("问诊.口渴", "口渴、饮水多少与冷热偏好、伴随口干苦黏甜"), ("切诊.按诊.手足", "手脚温度与下肢冷感"),
    ("问诊.寒热", "全身冷热、怕风及寒热组合"), ("问诊.汗出", "出汗多少、时候、部位及质感"),
    ("问诊.体力精神", "体力、精神、注意力与情绪"), ("问诊.月经", "月经周期、经量、痛经、带下及生理阶段"),
    ("问诊.月经.痛经详情", "经期腹痛与血块表现"), ("问诊.男性生殖", "精力与生殖相关感受"),
    ("望诊.形体", "体型体态"), ("闻诊.语声", "声音气力、嘶哑、叹息与口气"),
    ("闻诊.呼吸", "呼吸、干咳或有痰、喘促与胸闷气短"), ("问诊.痰液", "咳痰颜色、质地、是否易咯与血丝"),
    ("切诊.脉象.左右对比", "双手脉象强弱对比"), ("切诊.脉象.整体脉势", "整体脉势、神气、浮沉、迟数、滑涩"),
    ("切诊.脉象.左寸", "左手寸部脉象"), ("切诊.脉象.左关", "左手关部脉象"), ("切诊.脉象.左尺", "左手尺部脉象"),
    ("切诊.脉象.右寸", "右手寸部脉象"), ("切诊.脉象.右关", "右手关部脉象"), ("切诊.脉象.右尺", "右手尺部脉象"),
    ("切诊.脉象.原话", "脉象文字补充"),
)
_FIXED_EQUIVALENTS = {
    "四诊.望诊.舌象.舌质.颜色": ["四诊.望诊.舌象.舌质", "四诊.望诊.舌象.原话"],
    "四诊.望诊.舌象.舌质.形态": ["四诊.望诊.舌象.舌质"],
    "四诊.望诊.舌象.舌苔.颜色": ["四诊.望诊.舌象.舌苔"],
    "四诊.望诊.舌象.舌苔.质地": ["四诊.望诊.舌象.舌苔", "四诊.望诊.舌象.舌苔.厚薄", "四诊.望诊.舌象.舌苔.润燥"],
    "四诊.问诊.大便": ["四诊.问诊.二便"],
    "四诊.问诊.小便": ["四诊.问诊.二便"],
    "四诊.问诊.寒热": ["四诊.问诊.寒热时序"],
    "四诊.问诊.体力精神": ["四诊.问诊.情志"],
    "四诊.闻诊.语声": ["四诊.闻诊.气味"],
    "四诊.闻诊.呼吸": ["四诊.闻诊.咳声", "四诊.问诊.咳嗽"],
    "四诊.问诊.痰液": ["四诊.问诊.咳嗽.痰质"],
    "四诊.切诊.脉象.整体脉势": ["四诊.切诊.脉象", "四诊.切诊.脉象.脉位", "四诊.切诊.脉象.脉速", "四诊.切诊.脉象.脉形"],
    "四诊.切诊.脉象.原话": ["四诊.切诊.脉象"],
}


def _fixed_coverage() -> List[Dict[str, Any]]:
    return [{"key": f"四诊.{key}", "label": label,
             "covers": [f"四诊.{key}", *_FIXED_EQUIVALENTS.get(f"四诊.{key}", [])]}
            for key, label in _FIXED_FIELDS]


def _known_intake(intake: Dict[str, Any], principal_id: str) -> Dict[str, Any]:
    structured = [{"key": key, "value": intake[key], "source": f"intake.{key}", "confirmed_by": principal_id}
                  for key in ("time_process", "quick_sensations", "safety_screen", "profile_context") if intake.get(key)]
    originals = []
    for source, text in (("intake.chief_complaint", intake.get("chief_complaint")),
                         ("intake.time_process.original_text", (intake.get("time_process") or {}).get("original_text"))):
        if text:
            originals.append({"text": text, "source": source, "provided_by": principal_id})
    return {"structured": structured, "original_statements": originals}


_SERVER_METADATA_KEYS = {"questions", "invocation_id", "prompt_manifest"}
_QUESTION_FIELDS = {"target_key", "topic", "question", "answer_mode", "choices", "depends_on_keys"}
_PUBLIC_CHOICE_WORDS = ("未查", "无法判断", "不清楚", "不确定", "不知道", "未采集", "未观察", "未填写", "说不清", "说不好", "跳过", "不能判断", "无法确定")
_HAN = re.compile(r"[\u3400-\u9fff]")
_INTERNAL_TEXT = re.compile(r"四诊[.．]|\b(?:observed|denied|unknown|unobserved|candidate|choice|text|multi_enum|follow_up)\b", re.IGNORECASE)
_UI_FORBIDDEN = ("患者", "病人", "就诊人", "接诊", "开诊", "处方")


def _visible_text(value: Any, minimum: int, maximum: int) -> bool:
    return (isinstance(value, str) and minimum <= len(value.strip()) <= len(value) <= maximum
            and not _INTERNAL_TEXT.search(value) and not any(word in value for word in _UI_FORBIDDEN))


def _validate_output(raw: Any, available_slots: List[str], confirmed_keys: List[str]) -> List[Dict[str, Any]]:
    if (
        not isinstance(raw, dict)
        or set(raw) != _SERVER_METADATA_KEYS
        or not isinstance(raw.get("questions"), list)
    ):
        raise SupplementError("invalid_output", "补问输出结构非法", 502)
    questions = raw["questions"]
    if len(questions) > 5:
        raise SupplementError("invalid_output", "补问超过 5 条", 502)
    seen = set()
    available = set(available_slots)
    confirmed = set(confirmed_keys)
    for item in questions:
        if not isinstance(item, dict) or set(item) != _QUESTION_FIELDS:
            raise SupplementError("invalid_output", "补问题字段非法", 502)
        target = item["target_key"]
        if not isinstance(target, str) or target not in available or target in seen:
            raise SupplementError("invalid_output", "补问目标非法或重复", 502)
        seen.add(target)
        depends = item["depends_on_keys"]
        if (not isinstance(depends, list) or any(not isinstance(key, str) or key not in confirmed for key in depends)
                or len(depends) != len(set(depends))):
            raise SupplementError("invalid_output", "补问依赖非法", 502)
        topic = item["topic"]
        if not _visible_text(topic, 2, 20) or not _HAN.search(topic) or re.search(r"[A-Za-z_]", topic):
            raise SupplementError("invalid_output", "补问主题非法", 502)
        question = item["question"]
        if not _visible_text(question, 1, 200) or not _HAN.search(question):
            raise SupplementError("invalid_output", "补问正文非法", 502)
        mode = item["answer_mode"]
        choices = item["choices"]
        if mode not in ("choice", "text") or not isinstance(choices, list):
            raise SupplementError("invalid_output", "补问模式非法", 502)
        if mode == "text":
            if choices:
                raise SupplementError("invalid_output", "文本补问不得带选项", 502)
        elif (not 2 <= len(choices) <= 5
              or any(not isinstance(choice, str) or not choice.strip() or _INTERNAL_TEXT.search(choice)
                     or any(word in choice for word in (*_PUBLIC_CHOICE_WORDS, *_UI_FORBIDDEN)) for choice in choices)
              or len(choices) != len({choice.strip() for choice in choices})):
            raise SupplementError("invalid_output", "补问选项非法", 502)
    return questions


@dataclass
class _Inflight:
    request_id: str
    done: threading.Event
    expired: bool = False


class SupplementService:
    def __init__(self, gateway, preflight):
        self.gateway = gateway
        self.preflight = preflight
        self._lock = threading.Lock()
        self._inflight: Dict[tuple[str, str], _Inflight] = {}
        self._results: Dict[str, tuple[tuple[str, str], str, SupplementOutcome]] = {}
        self._closed_scopes: set[tuple[str, str]] = set()

    def open_scope(self, principal_id: str, encounter_id: str) -> None:
        scope_key = (principal_id, encounter_id)
        with self._lock:
            self._closed_scopes.discard(scope_key)
            for request_id, (scope, _hash, _outcome) in list(self._results.items()):
                if scope == scope_key:
                    self._results.pop(request_id, None)
            inflight = self._inflight.get(scope_key)
            if inflight is not None:
                inflight.expired = True

    def close_scope(self, principal_id: str, encounter_id: str) -> None:
        scope_key = (principal_id, encounter_id)
        with self._lock:
            self._closed_scopes.add(scope_key)
            for request_id, (scope, _hash, _outcome) in list(self._results.items()):
                if scope == scope_key:
                    self._results.pop(request_id, None)
            inflight = self._inflight.get(scope_key)
            if inflight is not None:
                inflight.expired = True

    def generate(self, payload: Dict[str, Any], *, principal_id: str) -> SupplementOutcome:
        if not isinstance(payload, dict) or set(payload) != {
            "request_id", "encounter_id", "profile_id", "intake_ref", "input_revision", "facts", "requested_target_keys",
        }:
            raise SupplementError("invalid_request", "补问请求结构非法", 422)
        request_id = payload.get("request_id")
        encounter_id = payload.get("encounter_id")
        if not isinstance(request_id, str) or not request_id or not isinstance(encounter_id, str) or not encounter_id:
            raise SupplementError("invalid_request", "request_id/encounter_id 非法", 422)
        if type(payload.get("input_revision")) is not int or payload["input_revision"] < 0:
            raise SupplementError("invalid_request", "input_revision 必须为非负整数", 422)
        try:
            receipt = self.preflight.get_receipt(
                payload.get("intake_ref"), encounter_id, payload.get("profile_id"), principal_id)
        except IntakeSourceError as exc:
            raise SupplementError(exc.code, exc.message, exc.status_code) from exc
        try:
            current, _history = validate_capture(payload.get("facts"), [], principal_id)
        except CaptureValidationError as exc:
            raise SupplementError("invalid_request", str(exc), 422) from exc
        projection = build_capture_projection(current, [])
        requested = payload.get("requested_target_keys")
        if not isinstance(requested, list) or any(not isinstance(key, str) for key in requested):
            raise SupplementError("invalid_request", "requested_target_keys 必须为字符串数组", 422)
        writable = registry.writable_four_diagnosis_keys()
        if any(key not in writable for key in requested):
            raise SupplementError("invalid_request", "requested_target_keys 包含未登记键", 422)
        answered = set(projection.answered_keys)
        available_slots = [key for key in dict.fromkeys(requested)
                           if key in registry.DYNAMIC_SUPPLEMENT_SLOTS and key not in answered]
        request_hash = _request_hash(payload)
        scope_key = (principal_id, encounter_id)
        with self._lock:
            if scope_key in self._closed_scopes:
                raise SupplementError("stale_context", "补问作用域已关闭", 409)
            previous = self._results.get(request_id)
            if previous is not None:
                previous_scope, previous_hash, outcome = previous
                if previous_scope != scope_key:
                    raise SupplementError("idempotency_conflict", "同请求 ID 已用于其他作用域", 409)
                if previous_hash != request_hash:
                    raise SupplementError("idempotency_conflict", "同请求 ID 的载荷已变化", 409)
                return outcome
            if scope_key in self._inflight:
                raise SupplementError("supplement_in_progress", "上一笔补问仍在处理", 409, retryable=True)
            if receipt.temporal_error:
                raise SupplementError(receipt.temporal_error, "节气或本机时间暂不可用", 503, retryable=True)
            if not available_slots:
                outcome = SupplementOutcome(200, {
                    "request_id": request_id, "encounter_id": encounter_id,
                    "input_revision": payload["input_revision"], "status": "ok", "questions": [],
                })
                self._results[request_id] = (scope_key, request_hash, outcome)
                return outcome
            temporal = receipt.temporal_context
            current_local_date = temporal["local_date"]
            current_season = temporal["season"]
            flight = _Inflight(request_id=request_id, done=threading.Event())
            self._inflight[scope_key] = flight
        gateway_payload = {
            **payload,
            "chief_complaint": receipt.intake["chief_complaint"],
            "current_local_date": current_local_date,
            "current_season": current_season,
            "temporal_context": temporal,
            "time_process": receipt.intake.get("time_process", {}),
            "safety_screen": receipt.intake.get("safety_screen", {}),
            "quick_sensations": receipt.intake.get("quick_sensations", {}),
            "profile_context": receipt.intake["profile_context"],
            "menu_label": receipt.menu.label,
            "available_dynamic_slots": available_slots,
            "unconfirmed_target_keys": available_slots,
            "confirmed_fact_keys": projection.confirmed_fact_keys,
            "fixed_coverage": _fixed_coverage(),
            "known_intake": _known_intake(receipt.intake, principal_id),
            "fact_capture": projection.model_layers,
        }
        slot: Dict[str, Any] = {}

        def fail(status_code: int, code: str, retryable: bool):
            slot["outcome"] = SupplementOutcome(status_code, {
                "request_id": request_id, "encounter_id": encounter_id,
                "status": "failed", "code": code, "retryable": retryable,
            })

        def invoke():
            try:
                snapshot = self.gateway.capture_operation_snapshot(request_id)
                raw = self.gateway.run_intake_supplement(
                    gateway_payload, operation_snapshot=snapshot,
                    timeout_ms=max(1, receipt.supplement_timeout_ms),
                )
                questions = _validate_output(raw, available_slots, projection.confirmed_fact_keys)
                slot["outcome"] = SupplementOutcome(200, {
                    "request_id": request_id, "encounter_id": encounter_id,
                    "input_revision": payload["input_revision"], "status": "ok", "questions": questions,
                })
            except SupplementError as exc:
                slot["error"] = exc
            except ModelSeatFailure as exc:
                if exc.category == "timeout":
                    fail(504, "supplement_timeout", True)
                elif exc.category in {"dependency_unready", "route_unavailable", "prompt_pair_unavailable"}:
                    fail(503, "route_unavailable", True)
                elif exc.category == "malformed_response":
                    fail(502, "invalid_output", False)
                else:
                    fail(502, "provider_error", True)
            except ConfigValidationError:
                fail(503, "route_unavailable", True)
            except PromptBundleError as exc:
                if exc.field == "routes":
                    fail(503, "route_unavailable", True)
                else:
                    fail(503, "template_missing", False)
            except ContextAssemblerError as exc:
                if isinstance(exc.__cause__, PromptBundleError):
                    fail(503, "template_missing", False)
                else:
                    fail(500, "internal_error", False)
            except Exception:
                fail(500, "internal_error", False)
            finally:
                with self._lock:
                    if not flight.expired and scope_key not in self._closed_scopes and "outcome" in slot:
                        self._results[request_id] = (scope_key, request_hash, slot["outcome"])
                    if self._inflight.get(scope_key) is flight:
                        self._inflight.pop(scope_key, None)
                flight.done.set()

        threading.Thread(target=invoke, name=f"intake-supplement-{request_id[:8]}", daemon=True).start()
        if not flight.done.wait(max(1, receipt.supplement_timeout_ms) / 1000.0):
            with self._lock:
                flight.expired = True
                if self._inflight.get(scope_key) is flight:
                    self._inflight.pop(scope_key, None)
            return SupplementOutcome(504, {"request_id": request_id, "encounter_id": encounter_id,
                "status": "failed", "code": "supplement_timeout", "retryable": True})
        with self._lock:
            if flight.expired or scope_key in self._closed_scopes:
                raise SupplementError("stale_context", "补问作用域已关闭", 409)
        if "error" in slot:
            raise slot["error"]
        return slot["outcome"]
