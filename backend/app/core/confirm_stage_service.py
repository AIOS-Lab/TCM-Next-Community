"""core.confirm_stage_service

P4 确认阶段凭证服务（《2026-11-13-P4接受归档字段级专项合同》C4.4 §2）。

职责：
- 把「接受归档」这一跨事件事务的进度落成可推进的读模型 `confirm_stage.v1`，
  使「确认已写、结案未写」「结案已写、后处理未做」等中断点可以**向前续办**，
  而不是靠重跑整条链；
- 提供请求摘要（`request_hash`）与整份凭证摘要（`record_sha256`）两个唯一口径，
  保证「同 command_id 异载荷」可被识别为冲突而不是被当成重放。

边界：
- 阶段凭证是**可 replace 的事务读模型**，不是不可变账本；业务事实仍在
  `ledger_writer` 写入的不可变事件里；
- 凭证损坏一律如实抛 `confirm_stage_corrupt`，**不做**自动重建：`request_hash`
  是单向摘要，无法由账本事件反推，强行重建只能伪造或跳过校验。
"""

import copy
import hashlib
import json
import re
import time
from typing import Any, Dict, Optional, Tuple

from app.domain import EncounterState
from app.domain.feedback import canonical_json_rfc8785
from app.storage import ResourceNotFound, openviking_client, openviking_uri
from app.write_lock import serialized_write

STAGE_SCHEMA_VERSION = "confirm_stage.v1"
PHASES: Tuple[str, ...] = ("prepared", "decision_recorded", "closure_recorded", "completed")

_HEX64 = "0123456789abcdef"


def _strict_json(raw: str) -> Any:
    def object_pairs(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("JSON 包含重复键")
            result[key] = value
        return result

    def invalid_constant(value):
        raise ValueError("JSON 包含非法数值")

    return json.loads(raw, object_pairs_hook=object_pairs, parse_constant=invalid_constant)


class ConfirmStageError(Exception):
    """阶段凭证不可读或不可写；调用方必须转成明确失败，不得当作「无凭证」。"""

    def __init__(self, code: str, message: str):
        self.code = code
        super().__init__(message)


def confirm_stage_error_body(exc: ConfirmStageError) -> Dict[str, Any]:
    """统一错误体；调用方须把返回值**整体**放入响应的 ``data["error"]``。"""
    return {"message": str(exc), "error": {"code": exc.code}}


# 参与请求摘要的 14 个字段（§2.2）。command_id / channel / trigger_type / occurred_at 不参与。
REQUEST_HASH_FIELDS: Tuple[str, ...] = (
    "action",
    "expected_state",
    "expected_version",
    "target_reasoning_version",
    "target_review_version",
    "is_low_confidence_ack",
    "risk_ack",
    "risk_ack_text",
    "risk_summary_version",
    "confirmed_doses",
    "operator_memo",
    "profile_id",
    "episode_id",
    "workflow_id",
)


def _normalize_value(key: str, value: Any) -> Any:
    if key == "expected_state":
        if value is None:
            return None
        return value.value if isinstance(value, EncounterState) else str(value)
    return value


def compute_request_hash(req: Any) -> str:
    """请求摘要：输入可以是 ConfirmRequest 或等值 dict（§2.2）。"""
    if hasattr(req, "model_dump"):
        data = req.model_dump()
    else:
        data = dict(req)
    projection = {key: _normalize_value(key, data.get(key)) for key in REQUEST_HASH_FIELDS}
    canonical = canonical_json_rfc8785(projection)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _is_hex64(value: Any) -> bool:
    return isinstance(value, str) and len(value) == 64 and all(c in _HEX64 for c in value)


def seal_stage(stage: Dict[str, Any]) -> Dict[str, Any]:
    """计算并写入 `record_sha256`（覆盖整份凭证除自身外全部键）。"""
    try:
        if not isinstance(stage, dict):
            raise TypeError("阶段凭证顶层不是对象")
        sealed = copy.deepcopy(stage)
        body = {k: v for k, v in sealed.items() if k != "record_sha256"}
        sealed["record_sha256"] = hashlib.sha256(
            canonical_json_rfc8785(body).encode("utf-8")
        ).hexdigest()
        return sealed
    except Exception as e:
        raise ConfirmStageError("confirm_stage_corrupt", f"阶段凭证无法封签: {e}") from e


def _validate_stage(stage: Any, command_id: str) -> Dict[str, Any]:
    """结构校验（顺序固定，§2.4）；任一不符抛 `confirm_stage_corrupt`。"""
    import re
    if not isinstance(stage, dict):
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证顶层不是对象")
    if stage.get("schema_version") != STAGE_SCHEMA_VERSION:
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 schema_version 不符")
    if stage.get("phase") not in PHASES:
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 phase 非法")
    required = {
        "schema_version", "command_id", "workflow_id", "profile_id", "episode_id",
        "phase", "action", "request_hash", "entry_version", "closed_version",
        "final_state", "archived_with_risk", "confirmation_id", "invocation_id",
        "decision_record", "decision_record_uri", "pending_cleanup",
        "projection_rebuild_required", "failure", "created_at", "updated_at",
        "record_sha256",
    }
    if not required.issubset(stage):
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证缺少必填字段")
    for key in ("command_id", "workflow_id", "profile_id", "episode_id"):
        if not isinstance(stage[key], str) or not stage[key].strip():
            raise ConfirmStageError("confirm_stage_corrupt", f"阶段凭证 {key} 非法")
    if stage["command_id"] != command_id:
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证内部 command_id 与请求不一致")
    if not _is_hex64(stage.get("request_hash")):
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 request_hash 格式非法")
    if not _is_hex64(stage.get("record_sha256")):
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 record_sha256 格式非法")
    entry_version = stage.get("entry_version")
    closed_version = stage.get("closed_version")
    if type(entry_version) is not int or entry_version < 1:
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 entry_version 非法")
    if type(closed_version) is not int or closed_version != entry_version + 1:
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 closed_version 与 entry_version 不自洽")
    action = stage["action"]
    final_state = stage["final_state"]
    if (action not in ("confirm", "reject")
            or (action == "confirm" and final_state not in ("ARCHIVED", "ARCHIVED_WITH_RISK"))
            or (action == "reject" and final_state != "REJECTED")):
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 action 与 final_state 不一致")
    for key in ("archived_with_risk", "pending_cleanup", "projection_rebuild_required"):
        if type(stage[key]) is not bool:
            raise ConfirmStageError("confirm_stage_corrupt", f"阶段凭证 {key} 必须为布尔值")
    if stage["archived_with_risk"] != (final_state == "ARCHIVED_WITH_RISK"):
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证风险标记不一致")
    invocation_id = stage["invocation_id"]
    if (stage["confirmation_id"] != "cfm-" + command_id[-10:]
            or not isinstance(invocation_id, str)
            or not (re.fullmatch(r"inv-[0-9a-f]{12}", invocation_id)
                    or invocation_id == "inv-" + command_id[-8:])):
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证派生 ID 不一致")
    if "channel" in stage and stage["channel"] not in ("workbench", "chat"):
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 channel 非法")
    if not isinstance(stage["decision_record"], dict):
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 decision_record 不是对象")
    record_uri = stage["decision_record_uri"]
    if (record_uri is not None and (not isinstance(record_uri, str) or not record_uri.strip())) or (
        stage["phase"] != "prepared" and record_uri is None
    ):
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 decision_record_uri 非法")
    for key in ("created_at", "updated_at"):
        if type(stage[key]) is not int:
            raise ConfirmStageError("confirm_stage_corrupt", f"阶段凭证 {key} 必须为整数秒")
    if stage["failure"] is not None:
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 failure 必须为 null")
    if seal_stage(stage)["record_sha256"] != stage["record_sha256"]:
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证摘要与内容不一致")
    return stage


def read_confirm_stage(
    profile_id: str, episode_id: str, command_id: str, *, client=None, uri_builder=None,
) -> Optional[Dict[str, Any]]:
    """严格读阶段凭证（§2.4）。

    - 精确 404 → ``None``（唯一「不存在」判据）；
    - 其余任何读取失败（权限/IO/超时/序列化）与结构/摘要不符 → `confirm_stage_corrupt`；
    - 不做 scope 比对（由调用方用请求比对）。
    """
    client = openviking_client if client is None else client
    uri_builder = openviking_uri if uri_builder is None else uri_builder
    try:
        uri = uri_builder.confirm_stage(profile_id, episode_id, command_id)
        try:
            raw = client.read_content(uri)
        except ResourceNotFound:
            return None
        stage = _strict_json(raw)
        return _validate_stage(stage, command_id)
    except ConfirmStageError:
        raise
    except Exception as e:
        raise ConfirmStageError("confirm_stage_corrupt", f"阶段凭证读取或解析失败: {e}") from e


def read_confirm_occupancy(profile_id: str, episode_id: str, workflow_id: str):
    """严格读取终审占用；任何不可核验结果均不得作为空集合放行。"""
    try:
        directory = f"{openviking_uri.episode_dir(profile_id, episode_id)}/confirm-stages"
        try:
            children = openviking_client.list_children_strict(directory)
        except ResourceNotFound:
            children = []
        if not isinstance(children, list):
            raise ValueError("阶段凭证枚举不是列表")
        stages = set()
        seen = set()
        for item in children:
            child = item.get("uri") if isinstance(item, dict) else None
            if not isinstance(child, str):
                raise ValueError("阶段凭证枚举缺少 URI")
            command = child.rsplit("/", 1)[-1].removesuffix(".json")
            if child != openviking_uri.confirm_stage(profile_id, episode_id, command) or child in seen:
                raise ValueError("阶段凭证 URI 不规范或重复")
            seen.add(child)
            stage = read_confirm_stage(profile_id, episode_id, command)
            if stage is None:
                raise ValueError("已枚举阶段凭证回读缺失")
            if stage["profile_id"] != profile_id or stage["episode_id"] != episode_id:
                raise ValueError("阶段凭证内容跨作用域")
            if stage["workflow_id"] == workflow_id:
                stages.add(command)
        from app.storage import fact_ledger_store

        events = fact_ledger_store.get_events(profile_id, episode_id)
        if not isinstance(events, list):
            raise ValueError("终审账本枚举不是列表")
        commands = set()
        for event in events:
            if event.profile_id != profile_id or event.episode_id != episode_id:
                raise ValueError("终审账本内容跨作用域")
            if (event.workflow_id == workflow_id and event.event_type.value in (
                    "OPERATOR_CONFIRMED", "OPERATOR_REJECTED", "CASE_CLOSED")):
                commands.add(event.command_id)
        return stages, commands
    except ConfirmStageError:
        raise
    except Exception as exc:
        raise ConfirmStageError("confirm_stage_corrupt", f"终审占用无法核验: {exc}") from exc


def is_round_archived(profile_id: str, episode_id: str, workflow_id: str, *, ledger=None) -> bool:
    """Use a completed stage, or verified legacy events when no stage exists for this round."""
    try:
        client = openviking_client if ledger is None else ledger.client
        uri_builder = openviking_uri if ledger is None else ledger.uri
        read_options = {} if ledger is None else {"client": client, "uri_builder": uri_builder}
        directory = f"{uri_builder.episode_dir(profile_id, episode_id)}/confirm-stages"
        try:
            children = client.list_children_strict(directory)
        except ResourceNotFound:
            children = []
        if not isinstance(children, list):
            raise ValueError("阶段凭证枚举不是列表")
        seen = set()
        has_stage = False
        for item in children:
            child = item.get("uri") if isinstance(item, dict) else None
            if not isinstance(child, str):
                raise ValueError("阶段凭证枚举缺少 URI")
            command = child.rsplit("/", 1)[-1].removesuffix(".json")
            if child != uri_builder.confirm_stage(profile_id, episode_id, command) or child in seen:
                raise ValueError("阶段凭证 URI 不规范或重复")
            seen.add(child)
            stage = read_confirm_stage(profile_id, episode_id, command, **read_options)
            if stage is None:
                raise ValueError("已枚举阶段凭证回读缺失")
            if stage["profile_id"] != profile_id or stage["episode_id"] != episode_id:
                raise ValueError("阶段凭证内容跨作用域")
            if stage["workflow_id"] != workflow_id:
                continue
            has_stage = True
            if stage["phase"] == "completed" and stage["action"] == "confirm":
                verify_options = {} if ledger is None else {"ledger": ledger}
                verify_stage_events(stage, **verify_options)
                return True
        if has_stage:
            return False
        return _legacy_round_archived(profile_id, episode_id, workflow_id, client, uri_builder)
    except ConfirmStageError:
        raise
    except Exception as exc:
        raise ConfirmStageError("confirm_stage_corrupt", f"归档状态无法核验: {exc}") from exc


def _legacy_round_archived(profile_id, episode_id, workflow_id, client, uri_builder) -> bool:
    from types import SimpleNamespace

    from app.core.episode_history_service import EpisodeHistoryService
    from app.domain.enums import EventType

    source = SimpleNamespace(client=client, uri=uri_builder)
    events = EpisodeHistoryService(ledger_store=source).get_events_strict(
        profile_id, episode_id, missing_directory_is_empty=True,
    )
    current = [event for event in events if event.workflow_id == workflow_id]
    confirms = [event for event in current if event.event_type == EventType.OPERATOR_CONFIRMED]
    closes = [event for event in current if event.event_type == EventType.CASE_CLOSED
              and event.payload.get("final_state") in ("ARCHIVED", "ARCHIVED_WITH_RISK")]
    if not confirms and not closes:
        return False
    if len(confirms) != 1 or len(closes) != 1:
        raise ValueError("该轮历史归档事件不完整或不唯一")
    confirm, close = confirms[0], closes[0]
    if (confirm.command_id != close.command_id or confirm.invocation_id != close.invocation_id
            or close.recorded_at < confirm.recorded_at):
        raise ValueError("该轮历史归档事件不匹配")
    return True


def check_round_sealed(profile_id: str, episode_id: str, workflow_id: str, *, ledger=None) -> bool:
    """Check a complete scope; isolated callers without a ledger client have no store."""
    if any(not isinstance(value, str) or not value.strip() for value in (profile_id, episode_id, workflow_id)):
        raise ValueError("封存核验需要完整作用域")
    from app.storage import fact_ledger_store

    if ledger is None:
        ledger = fact_ledger_store
    if getattr(ledger, "client", None) is None:
        return False
    if ledger is fact_ledger_store:
        return is_round_archived(profile_id, episode_id, workflow_id)
    return is_round_archived(profile_id, episode_id, workflow_id, ledger=ledger)


def verify_stage_events(stage: Dict[str, Any], *, ledger=None) -> None:
    """核验阶段所宣称的不可变事件与确认记录；不能证明时禁止续办。"""
    from app.core.ledger_writer import deterministic_event_id
    from app.domain.events import ConfigVersions, LedgerEvent, strip_volatile
    from app.storage import fact_ledger_store

    ledger = fact_ledger_store if ledger is None else ledger
    uri_builder = openviking_uri if ledger is fact_ledger_store else ledger.uri

    try:
        profile, episode, workflow, command = (stage[k] for k in
            ("profile_id", "episode_id", "workflow_id", "command_id"))
        decision_type = "OPERATOR_CONFIRMED" if stage["action"] == "confirm" else "OPERATOR_REJECTED"
        opposite_type = "OPERATOR_REJECTED" if stage["action"] == "confirm" else "OPERATOR_CONFIRMED"
        types = (decision_type, opposite_type, "CASE_CLOSED")
        found = {}
        for kind in types:
            event_id = deterministic_event_id(command, kind)
            uri = uri_builder.event(profile, episode, event_id)
            try:
                raw = ledger.client.read_content(uri)
            except ResourceNotFound:
                continue
            data = _strict_json(raw)
            if not isinstance(data, dict) or any(type(data.get(k)) is not int for k in
                                                   ("occurred_at", "recorded_at", "timestamp")):
                raise ValueError("终审事件时间非法")
            found[kind] = data
        events = ledger.get_events(profile, episode)
        relevant = [e for e in events if e.workflow_id == workflow and e.command_id == command
                    and e.event_type.value in types]
        if len(relevant) != len(found) or {e.event_id for e in relevant} != {
                deterministic_event_id(command, kind) for kind in found}:
            raise ValueError("终审事件枚举与精确回读不一致")
        if opposite_type in found:
            raise ValueError("终审事件动作相反")
        decision, closure = found.get(decision_type), found.get("CASE_CLOSED")
        phase = stage["phase"]
        if (phase != "prepared" and decision is None) or (
            phase in ("closure_recorded", "completed") and closure is None
        ) or (phase == "prepared" and closure is not None) or (closure is not None and decision is None):
            raise ValueError("终审事件与阶段不一致")
        channel = stage.get("channel")
        record_uri = uri_builder.confirmation(profile, episode, stage["confirmation_id"])
        try:
            record = _strict_json(ledger.client.read_content(record_uri))
            record_present = True
        except ResourceNotFound:
            record = None
            record_present = False
        if record_present and canonical_json_rfc8785(record) != canonical_json_rfc8785(stage["decision_record"]):
            raise ValueError("确认记录内容不一致")
        if decision:
            if channel is None:
                channel = decision.get("channel")
            if channel not in ("workbench", "chat"):
                raise ValueError("终审渠道不可核验")
            if stage["decision_record_uri"] is not None and stage["decision_record_uri"] != record_uri:
                raise ValueError("确认记录 URI 不一致")
            if not record_present:
                raise ValueError("确认记录缺失")
        for kind, data in found.items():
            is_decision = kind == decision_type
            payload = ({"action": stage["action"], "record_uri": record_uri,
                        "detail": stage["decision_record"]} if is_decision else
                       {"final_state": stage["final_state"], "archived_with_risk": stage["archived_with_risk"]})
            versions = data.get("config_versions")
            fields = ConfigVersions.model_fields
            if (not isinstance(versions, dict) or set(versions) != set(fields)
                    or any(not isinstance(value, str) or not value for value in versions.values())):
                raise ValueError("终审事件配置版本非法")
            expected = LedgerEvent(event_id=deterministic_event_id(command, kind), event_type=kind,
                workflow_id=workflow, profile_id=profile, episode_id=episode, command_id=command,
                invocation_id=stage["invocation_id"], channel=channel if is_decision else None,
                confirmed_by="operator" if is_decision and stage["action"] == "confirm" else None,
                payload=payload, config_versions=ConfigVersions(**versions),
                occurred_at=data["occurred_at"], recorded_at=data["recorded_at"],
                timestamp=data["timestamp"]).model_dump(mode="json")
            if canonical_json_rfc8785(strip_volatile(data)) != canonical_json_rfc8785(strip_volatile(expected)):
                raise ValueError("终审事件内容不一致")
    except Exception as exc:
        raise ConfirmStageError("confirm_stage_corrupt", "终审阶段账本无法核验") from exc


@serialized_write
def write_confirm_stage(stage: Dict[str, Any]) -> None:
    """写入阶段凭证（replace 语义）。

    入参必须已 `seal_stage`：函数内再校验一次摘要一致，防止调用方漏封或改字段后
    忘重封而写出「摘要与内容不符」的凭证。
    """
    try:
        stage = _validate_stage(stage, stage.get("command_id") if isinstance(stage, dict) else None)
        uri = openviking_uri.confirm_stage(stage["profile_id"], stage["episode_id"], stage["command_id"])
        openviking_client.upsert_content(uri, json.dumps(stage, ensure_ascii=False, sort_keys=True))
    except Exception as e:
        raise ConfirmStageError("confirm_stage_write_failed", f"阶段凭证写入失败: {e}") from e


def build_stage(
    *,
    command_id: str,
    workflow_id: str,
    profile_id: str,
    episode_id: str,
    action: str,
    request_hash: str,
    entry_version: int,
    final_state: str,
    archived_with_risk: bool,
    confirmation_id: str,
    invocation_id: str,
    decision_record: Dict[str, Any],
    now: Optional[int] = None,
) -> Dict[str, Any]:
    """构造 `prepared` 阶段凭证（E2 的唯一落点），已封签。"""
    stamp = now if now is not None else int(time.time())
    if type(entry_version) is not int:
        raise ConfirmStageError("confirm_stage_corrupt", "阶段凭证 entry_version 必须为整数")
    stage = seal_stage({
        "schema_version": STAGE_SCHEMA_VERSION,
        "command_id": command_id,
        "workflow_id": workflow_id,
        "profile_id": profile_id,
        "episode_id": episode_id,
        "phase": "prepared",
        "action": action,
        "request_hash": request_hash,
        "entry_version": entry_version,
        "closed_version": entry_version + 1,
        "final_state": final_state,
        "archived_with_risk": archived_with_risk,
        "confirmation_id": confirmation_id,
        "invocation_id": invocation_id,
        "decision_record": decision_record,
        "decision_record_uri": None,
        "pending_cleanup": False,
        "projection_rebuild_required": False,
        "failure": None,
        "created_at": stamp,
        "updated_at": stamp,
    })
    return _validate_stage(stage, command_id)
