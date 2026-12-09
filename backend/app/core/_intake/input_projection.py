import asyncio
import json
import time
import uuid
from copy import deepcopy
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, Dict, Optional

from app.core.agent_gateway import ModelSeatFailure, agent_gateway
from app.core.config_manager import config_manager
from app.core.intake_capture import CaptureValidationError, build_capture_projection, compute_intake_digest, validate_capture
from app.core.context_assembler import (
    FOUR_DIAGNOSIS_TASK_TYPES,
    context_assembler,
    normalize_negative_fact,
    normalize_unknown_fact,
)
from app.core.ledger_writer import ledger_writer
from app.core.preflight import CONTEXT_REALITY, preflight_gate
from app.core.workbench_navigation import MenuValidationError, load_navigation_assets, resolve_menu_path
from app.core.workbench_observability import record_call
from app.write_lock import serialized_write
from app.core.analysis_runs import analysis_runs, evidence_view, inference_view, review_view, now_ms
from hashlib import sha256
from app.domain import (
    ChannelType,
    CommandRequest,
    CommandStatus,
    ConfigVersions,
    Decision,
    EncounterState,
)
from app.domain.command import CommandResponse
from app.domain.facts import FactStatus, project_facts
from app.storage import knowledge_engine

from .run_events import _if_attr

def _ledger_fact_statuses(raw_facts: Dict[str, Any], projected_statuses: Dict[str, FactStatus]) -> Dict[str, FactStatus]:
    """补齐账本所用的原始事实键状态。

    三态投影会按 ADR-SUP-2026-11-20 把基础键拆成 aspect 键（如
    `四诊.问诊.咳嗽` + `夜间咳甚` → `四诊.问诊.咳嗽.时段`），而账本仍按原始
    载荷键写入。若只传投影后的键，`ledger_writer` 会因原始键缺少状态而拒绝
    合法 observed 事实。这里仅为原始键补上对应 canonical 键的状态，不改变
    投影结果本身，也不推测未登记的取值。
    """
    from app.domain.fact_key_registry import split_aspect_key

    statuses = dict(projected_statuses)
    for key, value in raw_facts.items():
        if key in statuses:
            continue
        canonical = split_aspect_key(key, value)
        if canonical in statuses:
            statuses[key] = statuses[canonical]
    return statuses


def _config_versions_from(envelope) -> ConfigVersions:
    """把上下文信封中的版本戳转为账本版本指纹。"""
    return ConfigVersions(
        substrate_version=envelope.substrate_version,
        role_prompt_version=envelope.role_prompt_version,
        task_prompt_version=envelope.task_prompt_version,
        output_schema_version=envelope.output_schema_version,
        fact_projection_version=envelope.fact_projection_version,
    )


def config_versions_from_bundle() -> ConfigVersions:
    """版本指纹直接取自配置与 bundle 快照，不再为取版本而重复装配一次上下文。

    修复本工程SPEC §2.2 已确认缺陷：旧实现先装配一次仅取版本戳，runtime 内
    再装配一次用于真实调用，两者可能来自不同装配产物，使账本记录的版本与
    实际送模型的模板脱节。现在装配只发生一次，版本来源即该次调用所用快照。
    """
    from app.core.prompt_bundle import load_bundle

    cfg = config_manager.config.prompts
    load_bundle()  # 模板不可用即在此显式失败，不静默沿用旧版本
    return ConfigVersions(
        substrate_version=cfg.substrate_version,
        role_prompt_version=cfg.role_prompt_version,
        task_prompt_version=cfg.task_prompt_version,
        output_schema_version=cfg.output_schema_version,
        fact_projection_version=cfg.fact_projection_version,
    )


_V2_INPUT_SCHEMA = "workbench_input.v2"


_V3_INPUT_SCHEMA = "workbench_input.v3"


_ALLOWED_INPUT_STATUSES = (
    FactStatus.OBSERVED,
    FactStatus.DENIED,
    FactStatus.UNKNOWN,
    FactStatus.UNOBSERVED,
)


_FOLLOW_UP_REFERENCE_SCHEMAS = ("follow_up_reference.v1", "follow_up_reference.v2")


_FOLLOW_UP_REFERENCE_MODEL_FIELDS = frozenset({
    "schema_version", "profile_id", "source_episode_id", "status", "reason",
    "workflow_id", "confirmation_event_id", "closure_event_id",
    "accepted_candidate_ref", "syndrome", "prescription_name", "herbs",
    "confirmed_doses", "review", "archived_with_risk",
    "risk_summary_version", "risk_ack", "risk_ack_text", "historical_facts",
    "prescription", "cpm_status", "cpm_recommendations", "recommendation_form",
    "recommendation_generated_at", "suggested_course_days", "suggested_doses_text", "suggested_frequency_text",
})


class _InputRejection(Exception):
    """v2 输入快照非法：确定性拒绝，字段位置可定位。"""

    def __init__(self, field: str, message: str):
        super().__init__(message)
        self.field = field
        self.message = message


def _snapshot_facts(snapshot: Dict[str, Any]):
    """把 v2 冻结输入快照的事实层投影为 (扁平事实, 显式状态)。

    服务端按显式 `status` 投影，绝不凭取值字符串二次推测而丢失 unknown。
    显式 unknown 即使取值为 null 也保留原值与状态；其余 null 不作为已采集事实。
    """
    raw_items = snapshot.get("facts") or []
    if not isinstance(raw_items, list):
        raise _if_attr('_InputRejection')("input.facts", "input.facts 必须是数组")
    facts: Dict[str, Any] = {}
    statuses: Dict[str, Any] = {}
    for index, item in enumerate(raw_items):
        if not isinstance(item, dict):
            raise _if_attr('_InputRejection')("input.facts[i]", f"第 {index} 条快照事实必须是对象")
        key = item.get("fact_key")
        if not isinstance(key, str) or not key.strip():
            raise _if_attr('_InputRejection')("input.facts[i].fact_key", f"第 {index} 条快照事实 fact_key 必须是非空字符串")
        raw_status = item.get("status")
        try:
            status = FactStatus(raw_status)
        except ValueError:
            raise _if_attr('_InputRejection')(
                "input.facts[i].status", f"第 {index} 条快照事实 status 非法: {raw_status!r}"
            ) from None
        if status not in _if_attr('_ALLOWED_INPUT_STATUSES'):
            raise _if_attr('_InputRejection')(
                "input.facts[i].status", f"第 {index} 条快照事实 status 不允许: {raw_status!r}"
            )
        value = item.get("value")
        if value is None and status is not FactStatus.UNKNOWN:
            continue
        facts[key] = value
        statuses[key] = status
    return facts, statuses


def _rejected(cmd: CommandRequest, sm, invocation_id: str, field: str, message: str,
              code: str = "validation_failed") -> CommandResponse:
    """确定性拒绝：不推进状态机、不调用模型（SPEC §6.1：v2 校验失败统一 422）。"""
    return CommandResponse(
        command_id=cmd.command_id, workflow_id=cmd.workflow_id,
        result=CommandStatus.REJECTED,
        current_state=sm.current_state, current_version=sm.version,
        invocation_id=invocation_id,
        message=message,
        data={"error": {"code": code, "field": field}},
    )


def _review_request_payload(cmd: CommandRequest) -> str:
    """排除请求身份和乐观锁字段，严格比较同一次接诊的业务载荷。"""
    return json.dumps(cmd.model_dump(mode="json", exclude={
        "command_id", "expected_state", "expected_version", "occurred_at", "profile_id", "episode_id",
    }), sort_keys=True, ensure_ascii=False, separators=(",", ":"))


@dataclass(frozen=True)
class IntakeReviewContinuation:
    request_payload: str
    principal_id: Optional[str]
    profile_id: str
    episode_id: str
    state_version: int
    round_no: int
    inference: Dict[str, Any]
    inference_record: Dict[str, Any]
    authoritative_facts: Dict[str, Any]
    model_context: Dict[str, Any]
    operation_snapshot: Any
    follow_up_history: Dict[str, Any]
    scope: Dict[str, Any]
    versions: ConfigVersions
    analysis_input: Optional[Dict[str, Any]]
    ui_result: Dict[str, Any]
    start_time: float
    admission_fact_baseline: Any

    run_key: Optional[tuple] = None

    def is_current(self, session) -> bool:
        sm = session.state_machine
        return (
            (self.profile_id, self.episode_id) == (session.profile_id, session.episode_id)
            and sm.current_state is _if_attr('_REVIEW_STATES')[self.round_no]
            and sm.version == self.state_version
        )

    def authorizes(self, session, cmd: CommandRequest) -> bool:
        from app.core.security import get_current_principal_id

        return (
            self.principal_id == get_current_principal_id()
            and self.is_current(session)
            and cmd.expected_state is session.state_machine.current_state
            and cmd.expected_version == self.state_version
            and cmd.encounter_type == "first_visit"
            and cmd.channel is ChannelType.WORKBENCH
            and cmd.frozen_input_ref is None
        )

    def has_same_input(self, cmd: CommandRequest) -> bool:
        return self.request_payload == _if_attr('_review_request_payload')(cmd)


_REVIEW_STATES = {1: EncounterState.REVIEW_1, 2: EncounterState.REVIEW_2}


def _frozen_terms(complaint, facts, statuses, capture):
    import re

    terms = {'observed': [], 'denied': [], 'unknown': [], 'resolved': [], 'unobserved': []}
    for clause in re.split(r'[，,。；;\n]', complaint or ''):
        clause = clause.strip()
        if not clause:
            continue
        state = 'observed'
        markers = r'^(?:否认|没有|未见|无)|(?:已否认)$'
        if re.search(markers, clause):
            state = 'denied'
        elif re.search(r'未知|不详|不清楚|未查|未采集|未询问', clause):
            state = 'unknown'
        elif re.search(r'已退|已缓解|已消失|已愈', clause):
            state = 'resolved'
        value = re.sub(r'^(?:否认|没有|未见|无)|(?:已否认|未知|不详|不清楚|未查|未采集|未询问|已退|已缓解|已消失|已愈)$', '', clause)
        if value:
            terms[state].append(value)
    if capture is not None:
        for item in capture.current:
            if item['state'] in terms:
                terms[item['state']].append(item['value'])
        for item in capture.history:
            terms['resolved'].append(item['value'])
    else:
        projected = project_facts(facts, generate_unobserved=False, statuses=statuses)
        terms['observed'].extend(value for key, value in projected.authoritative_facts.items()
                                 if (statuses or {}).get(key, FactStatus.OBSERVED) == FactStatus.OBSERVED)
        terms['denied'].extend(projected.negative_facts.values())
        terms['unknown'].extend(projected.unknown_facts.values())
    blocked = [value for state in ('denied', 'unknown', 'resolved', 'unobserved')
               for value in terms[state] if isinstance(value, str) and value]
    terms['observed'] = [value for value in terms['observed'] if isinstance(value, str)
                         and not any(term in value for term in blocked)]
    return {state: list(dict.fromkeys(value for value in values if isinstance(value, str)))
            for state, values in terms.items()}


