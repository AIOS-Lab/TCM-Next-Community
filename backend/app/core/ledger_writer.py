"""core.ledger_writer

不可变账本语义记录门面（A.1 A3 工作包）：
- 编排器只调用语义方法，不接触 URI、不拼接路径、不直接写事件。
- 负责生成完整事件序列：FACT_ASSERTED / PREFLIGHT_RESULT_LOGGED /
  INFERENCE_COMPLETED / REVIEW_VERDICT_LOGGED / OPERATOR_* / CASE_CLOSED。
- 负责事实投影构建与「待重建」标记（ADR-005 第五节.3/.4）。
"""

import json
import time
import uuid
from typing import Any, Dict, List, Optional

from app.domain.enums import EventType, FactSource, FactStatus
from app.domain.events import ConfigVersions, LedgerEvent, content_hash, now_millis
from app.storage import PersistenceFailureError, ResourceNotFound, fact_ledger_store, openviking_uri
from app.write_lock import serialized_write

PROJECTION_VERSION = 1


def _new_id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:10]}"


def deterministic_event_id(command_id: str, event_type: str, round_no: Optional[int] = None) -> str:
    """由业务键派生确定性 event_id。

    这是跨重启幂等的关键：若 event_id 用随机 uuid，同一命令在进程重启后再次
    执行会生成新 ID，从而绕过 create-only 幂等并产生重复归档。用
    (command_id, event_type, round) 派生后，重放必然命中同一 URI，
    再由内容哈希判定「幂等重放」或「事件冲突」。
    """
    seed = f"{command_id}|{event_type}|{round_no or 0}"
    return f"evt-{content_hash(seed)[:24]}"


class LedgerWriter:
    """账本语义记录门面"""

    def __init__(self, store=None, uri=None):
        self.store = store or fact_ledger_store
        self.uri = uri or openviking_uri

    # ---------------- 事件创建 ----------------

    def _append(
        self,
        *,
        event_type: EventType,
        workflow_id: str,
        profile_id: Optional[str],
        episode_id: Optional[str],
        command_id: str,
        invocation_id: str,
        channel: Optional[str] = None,
        reasoning_round: Optional[int] = None,
        payload: Optional[Dict[str, Any]] = None,
        fact_key: Optional[str] = None,
        fact_status: Optional[FactStatus] = None,
        source: Optional[FactSource] = None,
        value: Any = None,
        conflict_refs: Optional[List[str]] = None,
        occurred_at: Optional[int] = None,
        confirmed_by: Optional[str] = None,
        config_versions: Optional[ConfigVersions] = None,
        confirm_stage_time: Optional[int] = None,
    ) -> LedgerEvent:
        if confirm_stage_time is not None:
            event_id = deterministic_event_id(command_id, event_type.value, reasoning_round)
            uri = self.uri.event(profile_id, episode_id, event_id)
            try:
                raw = self.store.client.read_content(uri)
                data = json.loads(raw)
                if not isinstance(data, dict) or type(data.get("occurred_at")) is not int:
                    raise ValueError("终审已有事件时间非法")
                versions = data.get("config_versions")
                if (not isinstance(versions, dict) or set(versions) != set(ConfigVersions.model_fields)
                        or any(not isinstance(value, str) or not value for value in versions.values())):
                    raise ValueError("终审已有事件配置版本非法")
                existing = LedgerEvent.model_validate(data)
                if (existing.event_id != event_id or existing.event_type != event_type
                        or existing.profile_id != profile_id or existing.episode_id != episode_id
                        or existing.workflow_id != workflow_id or existing.command_id != command_id):
                    raise ValueError("终审已有事件身份不一致")
            except ResourceNotFound:
                occurred_at = confirm_stage_time
            except Exception as exc:
                raise PersistenceFailureError("终审事件精确回读失败", queued=False) from exc
            else:
                occurred_at = existing.occurred_at
                config_versions = ConfigVersions(**versions)
                if occurred_at is None:
                    raise PersistenceFailureError("终审已有事件缺少发生时间", queued=False)
        event = LedgerEvent(
            event_id=deterministic_event_id(command_id, event_type.value, reasoning_round),
            event_type=event_type,
            workflow_id=workflow_id,
            profile_id=profile_id,
            episode_id=episode_id,
            channel=channel,
            command_id=command_id,
            invocation_id=invocation_id,
            reasoning_round=reasoning_round,
            fact_key=fact_key,
            fact_status=fact_status,
            source=source,
            value=value,
            conflict_refs=conflict_refs or [],
            occurred_at=occurred_at if occurred_at is not None else now_millis(),
            confirmed_by=confirmed_by,
            payload=payload or {},
            config_versions=config_versions or ConfigVersions(),
        )
        self.store.append_event(event)
        return event

    def record_fact_asserted(
        self, *, workflow_id, profile_id, episode_id, command_id, invocation_id, channel,
        facts: Dict[str, Any], chief_complaint: Optional[str] = None,
        fact_statuses: Optional[Dict[str, FactStatus]] = None,
        unobserved_declarations: Optional[List[str]] = None,
        capture_schema=None, step1_intake=None, capture_current=None, capture_history=None,
        encounter_type: Optional[str] = None,
    ) -> LedgerEvent:
        """记录操作者事实断言（四诊）。facts 为原生中文 fact_key 取值字典。

        R3-3 契约扩展（阴性入账，SPEC §4.10「阴性入账」判据）：
        事实断言事件按三态分层写入 payload，`facts` 字段**只承载 observed**，
        明确否认的取值进入 `negative_facts`，未采集的键进入 `unobserved_declarations`。

        分层的必要性：`payload["facts"]` 是既有读方（`follow_up_engine`、
        `build_projection`）的事实来源，若把「无寒热」这类阴性取值混在其中，
        复诊时会把它当作**阳性事实**回灌推理（假阴性红线）。而“禁止以空值或省略
        表达未采集”又要求未采集必须显式留痕，故以键列表形式声明。

        - `fact_statuses`：{事实键: 状态} 逐键真实状态，账本视角据此可查 denied；
        - 事件级 `fact_status` 退化为批次摘要（有 observed 即 observed，
          否则 denied），逐键真相以 `fact_statuses` 为准。
        """
        statuses = dict(fact_statuses or {})
        observed: Dict[str, Any] = {}
        negative: Dict[str, Any] = {}
        unknown: Dict[str, Any] = {}
        from app.domain import fact_key_registry as registry

        for key, value in facts.items():
            status = statuses.get(key)
            if status is None:
                if registry.is_registered(key):
                    # 注册表内的临床事实缺状态不得默认阳性，否则 unknown/denied 会污染真源。
                    raise ValueError(f"已登记事实 [{key}] 缺少 fact_statuses，拒绝写入账本")
                # 非注册的流程元事实（例如复诊链的「四诊.转归」）不是候选四诊采集键，
                # 沿用既有语义作为 observed 元数据记录，保持历史调用方兼容。
                status = FactStatus.OBSERVED
            if status == FactStatus.DENIED:
                negative[key] = value
            elif status == FactStatus.UNKNOWN:
                # unknown = 操作者已看过但明确无法判断：既不是阳性，也不是阴性。
                unknown[key] = value
            elif status == FactStatus.OBSERVED:
                observed[key] = value
            else:
                raise ValueError(f"事实 [{key}] 状态 [{status.value}] 不允许作为已确认事实写入")

        payload: Dict[str, Any] = {
            "facts": observed,
            "negative_facts": negative,
            "unknown_facts": unknown,
            "fact_statuses": {k: s.value for k, s in statuses.items()},
            "chief_complaint": chief_complaint,
        }
        if encounter_type in ("first_visit", "follow_up"):
            payload["encounter_type"] = encounter_type
        from copy import deepcopy
        for key, value in (("capture_schema", capture_schema), ("step1_intake", step1_intake),
                           ("capture_current", capture_current), ("capture_history", capture_history)):
            if value is not None:
                payload[key] = deepcopy(value)
        if unobserved_declarations:
            payload["unobserved_declarations"] = sorted(set(unobserved_declarations))

        event_summary_status = (
            FactStatus.OBSERVED if observed
            else FactStatus.DENIED if negative
            else FactStatus.UNKNOWN if unknown
            else FactStatus.UNOBSERVED
        )
        return self._append(
            event_type=EventType.FACT_ASSERTED,
            workflow_id=workflow_id, profile_id=profile_id, episode_id=episode_id,
            command_id=command_id, invocation_id=invocation_id, channel=channel,
            payload=payload,
            source=FactSource.OPERATOR_CONFIRMED,
            fact_status=event_summary_status,
        )

    def record_preflight_result(
        self, *, workflow_id, profile_id, episode_id, command_id, invocation_id,
        passed: bool, violations: List[Dict[str, Any]],
    ) -> LedgerEvent:
        """记录前门安全门结论（通过 / 拦截 + 违规项）。"""
        return self._append(
            event_type=EventType.PREFLIGHT_RESULT_LOGGED,
            workflow_id=workflow_id, profile_id=profile_id, episode_id=episode_id,
            command_id=command_id, invocation_id=invocation_id,
            payload={"passed": passed, "violations": violations},
        )

    def record_inference(
        self, *, workflow_id, profile_id, episode_id, command_id, invocation_id,
        round_no: int, inference: Dict[str, Any], config_versions: Optional[ConfigVersions] = None,
        reasoning_duration_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        """记录一轮推理，并落独立 reasoning 记录；事件只存摘要与记录 URI。"""
        run_id = _new_id("run")
        record = {"round": round_no, "inference": inference, "run_id": run_id}
        if reasoning_duration_ms is not None:
            record["reasoning_duration_ms"] = reasoning_duration_ms
        self.store.create_reasoning_record(profile_id, episode_id, run_id, record)
        record_uri = self.uri.reasoning(profile_id, episode_id, run_id)
        event = self._append(
            event_type=EventType.INFERENCE_COMPLETED,
            workflow_id=workflow_id, profile_id=profile_id, episode_id=episode_id,
            command_id=command_id, invocation_id=invocation_id, reasoning_round=round_no,
            payload={
                "round": round_no,
                **({"reasoning_duration_ms": reasoning_duration_ms} if reasoning_duration_ms is not None else {}),
                "syndrome": inference.get("syndrome"),
                "prescription_name": inference.get("prescription_name"),
                "suggested_doses": inference.get("suggested_doses"),
                "dose_rationale": inference.get("dose_rationale"),
                "record_uri": record_uri,
            },
            config_versions=config_versions,
        )
        return {**({"reasoning_duration_ms": reasoning_duration_ms} if reasoning_duration_ms is not None else {}), "event": event, "run_id": run_id, "record_uri": record_uri}

    def record_review(
        self, *, workflow_id, profile_id, episode_id, command_id, invocation_id,
        round_no: int, review: Dict[str, Any], config_versions: Optional[ConfigVersions] = None,
        review_duration_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        """记录一轮审核裁定，并落独立 review 记录。"""
        review_id = _new_id("rev")
        record = {"round": round_no, "review": review, "review_id": review_id}
        if review_duration_ms is not None:
            record["review_duration_ms"] = review_duration_ms
        self.store.create_review_record(profile_id, episode_id, review_id, record)
        record_uri = self.uri.review(profile_id, episode_id, review_id)
        event = self._append(
            event_type=EventType.REVIEW_VERDICT_LOGGED,
            workflow_id=workflow_id, profile_id=profile_id, episode_id=episode_id,
            command_id=command_id, invocation_id=invocation_id, reasoning_round=round_no,
            payload={
                "round": round_no,
                **({"review_duration_ms": review_duration_ms} if review_duration_ms is not None else {}),
                "decision": review.get("decision"),
                "band": review.get("band"),
                "opinion": review.get("opinion"),
                "classical_note": review.get("classical_note"),
                "modern_note": review.get("modern_note"),
                "review_version": review.get("review_version", round_no),
                "challenge": review.get("challenge"),
                "review_action": review.get("review_action", "none"),
                "challenge_result": review.get("challenge_result", "not_applicable"),
                "challenge_result_reason": review.get("challenge_result_reason"),
                "candidate_disposition": review.get("candidate_disposition", "accept"),
                "challenge_status": review.get("challenge_status"),
                "objections": review.get("objections", []),
                "unresolved_conflicts": review.get("unresolved_conflicts", []),
                "qc_id": review.get("qc_id"),
                "record_uri": record_uri,
            },
            config_versions=config_versions,
        )
        return {**({"review_duration_ms": review_duration_ms} if review_duration_ms is not None else {}), "event": event, "review_id": review_id, "record_uri": record_uri}

    def record_review_challenge_requested(
        self, *, workflow_id, profile_id, episode_id, command_id, invocation_id,
        review_version: int, challenge: str, band: str = "red",
        basis_refs: Optional[List[str]] = None,
        config_versions: Optional[ConfigVersions] = None,
    ) -> LedgerEvent:
        """记录红标反问发起事件（SPEC §6.2 / §6.3）。"""
        return self._append(
            event_type=EventType.REVIEW_CHALLENGE_REQUESTED,
            workflow_id=workflow_id, profile_id=profile_id, episode_id=episode_id,
            command_id=command_id, invocation_id=invocation_id,
            reasoning_round=review_version,
            payload={
                "review_version": review_version,
                "challenge": challenge,
                "band": band,
                "basis_refs": basis_refs or [],
                "review_action": "challenge",
            },
            config_versions=config_versions,
        )

    def record_review_challenge_replied(
        self, *, workflow_id, profile_id, episode_id, command_id, invocation_id,
        review_version: int, challenge_reply: Optional[Dict[str, Any]], challenge_status: str,
        challenge_result: str = "unavailable",
        challenge_result_reason: str = "",
        config_versions: Optional[ConfigVersions] = None,
    ) -> LedgerEvent:
        """记录红标反问答复终态事件（SPEC §6.2 / §6.3）。

        失败、超时、非法答复与越界答复同样必须落此终态事件，
        否则账本只留 REQUESTED 而无结论，恢复与审计都无法判定反问结局。
        """
        return self._append(
            event_type=EventType.REVIEW_CHALLENGE_REPLIED,
            workflow_id=workflow_id, profile_id=profile_id, episode_id=episode_id,
            command_id=command_id, invocation_id=invocation_id,
            reasoning_round=review_version,
            payload={
                "review_version": review_version,
                "challenge_reply": challenge_reply,
                "challenge_status": challenge_status,
                "challenge_result": challenge_result,
                "challenge_result_reason": challenge_result_reason,
                "review_action": "challenge",
            },
            config_versions=config_versions,
        )

    def record_operator_decision(
        self, *, workflow_id, profile_id, episode_id, command_id, invocation_id, channel,
        confirmed: bool, confirmation_id: str, record: Dict[str, Any],
        confirm_stage_time: Optional[int] = None,
    ) -> Dict[str, Any]:
        """记录操作者终审：确认或拒绝，并落独立 confirmation 记录。"""
        self.store.create_confirmation_record(profile_id, episode_id, confirmation_id, record)
        record_uri = self.uri.confirmation(profile_id, episode_id, confirmation_id)
        event = self._append(
            event_type=EventType.OPERATOR_CONFIRMED if confirmed else EventType.OPERATOR_REJECTED,
            workflow_id=workflow_id, profile_id=profile_id, episode_id=episode_id,
            command_id=command_id, invocation_id=invocation_id, channel=channel,
            payload={"action": "confirm" if confirmed else "reject", "record_uri": record_uri,
                     "detail": record},
            confirmed_by="operator" if confirmed else None,
            confirm_stage_time=confirm_stage_time,
        )
        return {"event": event, "record_uri": record_uri}

    def record_case_closed(
        self, *, workflow_id, profile_id, episode_id, command_id, invocation_id,
        final_state: str, archived_with_risk: bool = False,
        confirm_stage_time: Optional[int] = None,
    ) -> LedgerEvent:
        """记录结案（reject / hard_stop / 归档后关闭都必须记录）。"""
        return self._append(
            event_type=EventType.CASE_CLOSED,
            workflow_id=workflow_id, profile_id=profile_id, episode_id=episode_id,
            command_id=command_id, invocation_id=invocation_id,
            payload={"final_state": final_state, "archived_with_risk": archived_with_risk},
            confirm_stage_time=confirm_stage_time,
        )

    # ---------------- 投影（可重建读模型） ----------------

    @staticmethod
    def build_projection(profile_id: str, episode_id: str, events: List[LedgerEvent]) -> Dict[str, Any]:
        """由事件流重放构建投影。事件是权威，投影可随时重建。"""
        confirmed_facts: Dict[str, Any] = {}
        negative_facts: Dict[str, Any] = {}
        unknown_facts: Dict[str, Any] = {}
        unobserved_declarations: List[str] = []
        unresolved: List[Any] = []
        last_event_id = None
        latest_decision = None

        for evt in events:
            last_event_id = evt.event_id
            if evt.event_type is EventType.FACT_ASSERTED:
                facts = evt.payload.get("facts") or {}
                for key, val in facts.items():
                    confirmed_facts[key] = val
                if evt.fact_key:
                    confirmed_facts[evt.fact_key] = evt.value
                # R3-3：阴性 / 无法判断 / 未采集各自独立成层，绝不混入 confirmed_facts。
                # 否则复诊会把「无寒热」或「说不清」当作阳性症状回灌推理。
                for key, val in (evt.payload.get("negative_facts") or {}).items():
                    negative_facts[key] = val
                    confirmed_facts.pop(key, None)
                    unknown_facts.pop(key, None)
                for key, val in (evt.payload.get("unknown_facts") or {}).items():
                    unknown_facts[key] = val
                    confirmed_facts.pop(key, None)
                    negative_facts.pop(key, None)
                # 新 observed 事件应移除该键的旧 denied/unknown 状态（账本追加式，以最新事件为准）
                for key in facts:
                    negative_facts.pop(key, None)
                    unknown_facts.pop(key, None)
                # 任何已裁定状态（observed/denied/unknown）都意味着该键不再是 unobserved；
                # 账本按事件顺序重放，以最新事件为准。
                decided_now = set(facts)
                decided_now.update((evt.payload.get("negative_facts") or {}).keys())
                decided_now.update((evt.payload.get("unknown_facts") or {}).keys())
                if decided_now:
                    unobserved_declarations = [
                        key for key in unobserved_declarations if key not in decided_now
                    ]
                for key in evt.payload.get("unobserved_declarations") or []:
                    if key not in unobserved_declarations:
                        unobserved_declarations.append(key)
            elif evt.event_type is EventType.REVIEW_VERDICT_LOGGED:
                raw_dec = evt.payload.get("decision")
                # 旧历史 final retry 读时投影为需风险确认的争议记录（本工程SPEC §8.4）：
                # 若终态记录是 retry，读时投影为 low_confidence，保留原文，不重写不可变事件
                if raw_dec == "retry":
                    latest_decision = "low_confidence"
                else:
                    latest_decision = raw_dec
                unresolved = evt.payload.get("unresolved_conflicts") or []

        return {
            "profile_id": profile_id,
            "episode_id": episode_id,
            "projection_version": PROJECTION_VERSION,
            "last_event_id": last_event_id,
            "confirmed_facts": confirmed_facts,
            "negative_facts": negative_facts,
            "unknown_facts": unknown_facts,
            "unobserved_declarations": unobserved_declarations,
            "unresolved_conflicts": unresolved,
            "latest_decision": latest_decision,
            "event_count": len(events),
            "status": "ok",
            "rebuild_required": False,
            "rebuilt_at": int(time.time()),
        }

    @serialized_write
    def rebuild_projection(self, profile_id: str, episode_id: str) -> Dict[str, Any]:
        """从事件重建投影并落盘（允许 replace）。"""
        events = self.store.get_events(profile_id, episode_id)
        projection = self.build_projection(profile_id, episode_id, events)
        self.store.save_projection(profile_id, episode_id, projection)
        return projection

    @serialized_write
    def mark_projection_pending(self, profile_id: str, episode_id: str, reason: str) -> None:
        """事件已成功但投影更新失败：仅标记可信旧投影，不改动权威事件。"""
        try:
            snapshot = self.store.get_snapshot(profile_id, episode_id)
        except PersistenceFailureError:
            return None
        if snapshot is None:
            return None
        current = dict(snapshot)
        current.update({
            "status": "rebuild_required",
            "rebuild_required": True,
            "rebuild_reason": reason,
            "rebuilt_at": int(time.time()),
        })
        try:
            self.store.save_projection(profile_id, episode_id, current)
        except PersistenceFailureError:
            # 标记也失败时不掩盖：交由恢复波次处理
            pass


ledger_writer = LedgerWriter()
