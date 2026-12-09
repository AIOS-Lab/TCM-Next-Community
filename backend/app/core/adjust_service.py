"""core.adjust_service

根据交流调整方剂服务（2026-09-21 SPEC §6）。

业务语义硬约束：
- 交流本身不修改当前方剂；只有操作者明确提交「调整摘要」后才触发新推理（§6.1）；
- 新候选与原方剂并存：**先完成新推理 + 独立审核，成功后才切换当前结果**；
  新推理或审核失败时，原方剂原地保留、状态机不动、仍可确认或保存（§6.4）；
- 新候选默认仍为待确认，不自动归档（§6.4.3）；
- 交流中出现的新事实**不进入**本轮推理信封：本服务只接收操作者已确认的
  调整摘要文本；未确认的新症状必须回四诊事实界面确认（§6.3）；
- 调整摘要须过 `preflight_gate`：禁止把交流当作绕过守门的旁路；
- 同一 episode 只保留一份活动草稿：调整成功后更新（或创建）该草稿，
  交流历史随代次切换保留在草稿中（§5.4 / §6.4.4）；
- 差异展示（§6.5）：辨证结论、治法、药味增删、剂量变化、审核结论变化。

失败语义：模型席位失败返回 model_failed（503），原方完整保留；
持久化失败如实返回但**不回滚**状态（推理/审核记录已入账本），
并在响应中显式标记草稿未持久化。
"""

import json
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

from app.core.agent_gateway import ModelSeatFailure, agent_gateway
from app.core.consult_service import assert_no_prescription_fields
from app.core.ledger_writer import ledger_writer
from app.core.orchestrator import orchestrator
from app.core.pending_draft_service import (
    DRAFT_SCHEMA_VERSION,
    DRAFT_STATUS,
    PendingDraftOutcome,
    draft_lock,
)
from app.core.preflight import preflight_gate
from app.domain import EncounterState
from app.domain.enums import ChannelType
from app.storage import fact_ledger_store
from app.storage.fact_ledger_store import DraftReadError, draft_read_error_body

RESULT_ADJUSTED = "adjusted"
RESULT_IDEMPOTENT_REPLAY = "idempotent_replay"
RESULT_VALIDATION_FAILED = "validation_failed"
RESULT_MODEL_FAILED = "model_failed"
RESULT_EMERGENCY_STOP = "emergency_stop"
RESULT_STATE_CONFLICT = "state_conflict"
RESULT_NOT_FOUND = "not_found"

# PendingDraftOutcome 的 HTTP 映射未覆盖调整专属 result，这里补齐
_ADJUST_HTTP = {
    RESULT_ADJUSTED: 200,
    RESULT_IDEMPOTENT_REPLAY: 200,
    RESULT_VALIDATION_FAILED: 422,
    RESULT_MODEL_FAILED: 503,
    RESULT_EMERGENCY_STOP: 200,
    RESULT_STATE_CONFLICT: 409,
    RESULT_NOT_FOUND: 404,
}

_COMMAND_CACHE_CAP = 50

# 调整链允许的白名单状态游走（AWAITING → DRAFT → ... → AWAITING）
_ADJUST_WALK = [
    EncounterState.DRAFT,
    EncounterState.PREFLIGHT_CHECK,
    EncounterState.INTAKE_ACTIVE,
    EncounterState.FACT_CONFIRMATION,
    EncounterState.READY_FOR_REASONING,
    EncounterState.REASONING_1,
    EncounterState.REVIEW_1,
]


def _herb_name(item: Any) -> str:
    if isinstance(item, str):
        return item
    if isinstance(item, dict):
        return str(item.get("name") or item.get("herb") or item.get("药味") or "")
    return ""


def _herb_dose(item: Any) -> Optional[str]:
    if isinstance(item, dict):
        for key in ("dose_gram", "dose", "剂量", "dose_han"):
            if item.get(key) is not None:
                return str(item[key])
    return None


def compute_prescription_diff(old: Dict[str, Any], new: Dict[str, Any]) -> Dict[str, Any]:
    """计算新旧候选差异（§6.5，纯函数，供单元测试）。"""
    old_herbs = list(old.get("herbs") or [])
    new_herbs = list(new.get("herbs") or [])
    old_map = {_herb_name(h): _herb_dose(h) for h in old_herbs}
    new_map = {_herb_name(h): _herb_dose(h) for h in new_herbs}

    added = [n for n in new_map if n and n not in old_map]
    removed = [n for n in old_map if n and n not in new_map]
    dose_changes = [
        {"herb": n, "old": old_map[n], "new": new_map[n]}
        for n in new_map
        if n and n in old_map and old_map[n] != new_map[n] and new_map[n] is not None
    ]

    old_review = old.get("review") or {}
    new_review = new.get("review") or {}
    return {
        "syndrome_changed": {
            "old": old.get("syndrome"),
            "new": new.get("syndrome"),
        },
        "treatment_changed": {
            "old": old.get("治法"),
            "new": new.get("治法"),
        },
        "herbs_added": added,
        "herbs_removed": removed,
        "dose_changes": dose_changes,
        "suggested_doses_changed": {
            "old": old.get("suggested_doses"),
            "new": new.get("suggested_doses"),
        },
        "review_decision_changed": {
            "old": old_review.get("decision"),
            "new": new_review.get("decision"),
        },
        "unadopted_notes": [],
    }


def _session_scenario(session) -> str:
    """取当前接诊真实场景。

    优先级：会话属性 -> 待确认草稿 -> 初诊兜底。
    """
    if getattr(session, "encounter_type", None):
        return session.encounter_type
    try:
        from app.storage.fact_ledger_store import fact_ledger_store
        draft = fact_ledger_store.get_pending_draft(session.profile_id, session.episode_id)
        if draft and draft.get("encounter_type"):
            return draft["encounter_type"]
    except DraftReadError:
        # 严格读失败不得降级为「初诊」兜底：向上穿透，由 adjust() 统一转 503（P3 §2.4）
        raise
    except Exception:
        pass
    return "first_visit"

class AdjustService:
    """根据交流调整方剂服务。"""

    def __init__(self, gateway=None):
        self.gateway = gateway or agent_gateway

    # ---------------- 内部 ----------------

    @staticmethod
    def _validate(payload: Dict[str, Any]) -> List[str]:
        violations: List[str] = []
        for field in ("command_id", "workflow_id", "profile_id", "episode_id", "adjust_summary"):
            value = payload.get(field)
            if not value or not str(value).strip():
                violations.append(f"缺少 {field}（必填）")
        return violations

    @staticmethod
    def _command_cache(session) -> Dict[str, Dict[str, Any]]:
        cache = getattr(session, "adjust_command_results", None)
        if cache is None:
            cache = {}
            session.adjust_command_results = cache
        return cache

    def _remember(self, session, command_id: str, result: str, body: Dict[str, Any]) -> PendingDraftOutcome:
        """记录命令结果供幂等重放；只缓存终局结果（成功 / 确定性校验失败）。

        瞬时判定（409 状态冲突、404 无方案、503 席位故障）不缓存：缓存会让操作者
        刷新或修正后重试同一条命令时仍拿到旧结论（2026-09-21 独立验证发现，低危）。
        """
        if result in (RESULT_ADJUSTED, RESULT_VALIDATION_FAILED):
            cache = self._command_cache(session)
            cache[command_id] = {"result": result, "body": dict(body)}
            if len(cache) > _COMMAND_CACHE_CAP:
                for stale_key in list(cache)[:-_COMMAND_CACHE_CAP]:
                    cache.pop(stale_key, None)
        return PendingDraftOutcome(result, body, _ADJUST_HTTP.get(result, 200))

    def _load_current(self, session) -> Optional[Dict[str, Any]]:
        """取当前方剂上下文：草稿优先，其次会话结果。"""
        draft = None
        if (
            session.profile_id
            and session.episode_id
            and session.profile_id != "default_profile"
            and session.episode_id != "default_episode"
        ):
            draft = fact_ledger_store.get_pending_draft(session.profile_id, session.episode_id)
        if draft and draft.get("inference"):
            fact_layers = {
                "observed": (draft.get("facts") or {}).get("observed") or {},
                "denied": (draft.get("facts") or {}).get("denied") or {},
                "unknown": (draft.get("facts") or {}).get("unknown") or {},
                "unobserved": (draft.get("facts") or {}).get("unobserved") or [],
            }
            return {
                "draft": draft,
                "inference": draft.get("inference") or {},
                "review": draft.get("review") or {},
                "fact_layers": fact_layers,
                "context_envelope": draft.get("context_envelope") or {},
                "generation_id": draft.get("generation_id")
                or getattr(session, "generation_id", None),
                "consult_messages": list(
                    ((draft.get("consult_context") or {}).get("messages")) or []
                ),
            }
        result = getattr(session, "last_result", None) or {}
        if not result.get("inference"):
            return None
        return {
            "draft": draft,
            "inference": result.get("inference") or {},
            "review": result.get("review") or {},
            "fact_layers": result.get("fact_layers") or {},
            "context_envelope": result.get("context_envelope") or {},
            "generation_id": getattr(session, "generation_id", None),
            "consult_messages": list(getattr(session, "consult_history", None) or []),
        }

    # ---------------- 主流程 ----------------

    def adjust(self, payload: Dict[str, Any]) -> PendingDraftOutcome:
        """P3 严格读：草稿读取失败必须 503，不得回退 session.last_result 假装无草稿。"""
        try:
            return self._adjust_impl(payload)
        except DraftReadError as e:
            return PendingDraftOutcome(
                "persistence_failed", draft_read_error_body(e), 503
            )

    def _adjust_impl(self, payload: Dict[str, Any]) -> PendingDraftOutcome:
        violations = self._validate(payload)
        if violations:
            return PendingDraftOutcome(
                RESULT_VALIDATION_FAILED, {"violations": violations}, _ADJUST_HTTP[RESULT_VALIDATION_FAILED]
            )

        from app.core.confirm_stage_service import ConfirmStageError, check_round_sealed

        workflow = str(payload["workflow_id"]).strip()
        existing_session = orchestrator.sessions.get(workflow)
        profile = payload.get("profile_id") or getattr(existing_session, "profile_id", None)
        episode = payload.get("episode_id") or getattr(existing_session, "episode_id", None)
        if existing_session and ((payload.get("profile_id") and payload["profile_id"] != existing_session.profile_id)
                                 or (payload.get("episode_id") and payload["episode_id"] != existing_session.episode_id)):
            return PendingDraftOutcome("state_conflict", {"message": "分析作用域不匹配"}, 409)
        if profile and episode:
            try:
                if check_round_sealed(profile, episode, workflow, ledger=fact_ledger_store):
                    return PendingDraftOutcome("ENCOUNTER_ALREADY_SEALED", {"code": "ENCOUNTER_ALREADY_SEALED", "message": "该分析已归档，无法修改"}, 409)
            except ConfirmStageError:
                return PendingDraftOutcome("persistence_failed", {"code": "confirm_stage_corrupt", "message": "归档状态无法核验"}, 503)

        command_id = str(payload["command_id"]).strip()
        adjust_summary = str(payload["adjust_summary"]).strip()
        session = orchestrator.get_or_create_session(
            str(payload["workflow_id"]), payload.get("profile_id"), payload.get("episode_id")
        )

        cache = self._command_cache(session)
        previous = cache.get(command_id)
        if previous is not None:
            body = dict(previous["body"])
            body["message"] = "命令已处理过，执行幂等重放"
            return PendingDraftOutcome(
                RESULT_IDEMPOTENT_REPLAY, body, _ADJUST_HTTP[RESULT_IDEMPOTENT_REPLAY]
            )

        current = self._load_current(session)
        # 长模型调用前记录事实修订纪元与草稿版本；模型完成后提交前必须复核，
        # 防止“推理在途期间又确认新事实”时用旧事实候选覆盖新事实。
        starting_fact_revision = int(getattr(session, "fact_revision", 0))
        starting_draft_version = int(((current or {}).get("draft") or {}).get("state_version") or 0)
        if current is None:
            return PendingDraftOutcome(
                RESULT_NOT_FOUND,
                {"message": "当前病程没有可调整的待确认方剂"},
                _ADJUST_HTTP[RESULT_NOT_FOUND],
            )

        # 代次守卫：携带旧 generation 的调整请求整体拒绝（§5.4 / §8.2）
        request_generation = payload.get("generation_id")
        current_generation = current.get("generation_id")
        if (
            request_generation
            and current_generation
            and request_generation != current_generation
        ):
            return self._remember(session, command_id, RESULT_STATE_CONFLICT, {
                "message": "推演代次已变更，调整请求被拒绝",
                "expected_generation": request_generation,
                "actual_generation": current_generation,
            })

        observed = dict(current["fact_layers"].get("observed") or {})
        negative = dict(current["fact_layers"].get("denied") or {})
        unknown = dict(current["fact_layers"].get("unknown") or {})
        unobserved = list(current["fact_layers"].get("unobserved") or [])

        # 前门守门：调整摘要同样必须过守门（§6.8 旁路禁令）
        gate = preflight_gate.evaluate(
            chief_complaint=adjust_summary, facts=observed, context_hint=None
        )
        if gate.is_hard_stop:
            return PendingDraftOutcome(
                RESULT_EMERGENCY_STOP,
                {"message": gate.message, "violations": gate.violations, "model_called": False},
                _ADJUST_HTTP[RESULT_EMERGENCY_STOP],
            )

        invocation_id = f"inv-{uuid.uuid4().hex[:12]}"
        capture_snapshot = getattr(self.gateway, "capture_operation_snapshot", None)
        operation_snapshot = capture_snapshot(invocation_id) if callable(capture_snapshot) else None
        channel = ChannelType.WORKBENCH.value
        original_inference = dict(current["inference"])

        # 推理事实源：已确认三态事实（原生事实键）。
        # 原方剂作为独立参数 current_candidate 传入，操作者调整意见作为独立参数
        # operator_instruction 传入；严禁将意见或原方剂塞入 facts 包装（本工程SPEC §6.2 / ADR-007 D2）。
        adjust_facts = dict(observed)
        effective_scenario = _session_scenario(session)

        sm = session.state_machine
        pending_review = dict(current["review"]) if current["review"] else {}
        pending_review["decision"] = "pass"
        pending_inference = dict(original_inference)
        review_decision = "pass"
        round_no = 1

        try:
            # 首轮调整推理（§6.1：基于事实 + 原方剂 + 已确认调整意见）
            pending_inference = self.gateway.run_reasoning(
                adjust_facts, task_type=effective_scenario, round_no=1,
                invocation_id=invocation_id, channel=channel,
                scenario=effective_scenario,
                action="adjustment",
                current_candidate=original_inference,
                operator_instruction=adjust_summary,
                negative_facts=negative, unknown_facts=unknown,
                unobserved_declarations=unobserved,
                operation_snapshot=operation_snapshot,
            )
            from app.core.intake_flow import _check_prescription_safety
            compatibility_alerts = _check_prescription_safety(pending_inference)
            inference_record = ledger_writer.record_inference(
                round_no=1, inference=pending_inference, config_versions=None,
                workflow_id=session.workflow_id, profile_id=session.profile_id,
                episode_id=session.episode_id, command_id=command_id, invocation_id=invocation_id,
            )

            # 独立审核（§6.1：审核 Agent 独立审核新候选，并经统一决定归一器归一）
            raw_review = self.gateway.run_review(
                {**adjust_facts, "compatibility_alerts": compatibility_alerts} if compatibility_alerts else adjust_facts,
                pending_inference, round_no=1,
                invocation_id=invocation_id, channel=channel,
                scenario=effective_scenario,
                negative_facts=negative, unknown_facts=unknown,
                unobserved_declarations=unobserved,
                operation_snapshot=operation_snapshot,
            )
            from app.core.decision_normalizer import apply_compatibility_alerts, normalize_review_verdict
            pending_review = apply_compatibility_alerts(
                normalize_review_verdict(raw_review, round_no=1),
                [*adjust_facts.get("常规配伍警示", []), *compatibility_alerts],
            )
            review_record = ledger_writer.record_review(
                round_no=1, review=pending_review, config_versions=None,
                workflow_id=session.workflow_id, profile_id=session.profile_id,
                episode_id=session.episode_id, command_id=command_id, invocation_id=invocation_id,
            )
            review_decision = pending_review["decision"]

            # 审核争议 → 至多一轮修正重推。此阶段原方状态机仍停在待终审态（为了
            # 新候选失败时原方可继续确认），因此不能用 sm.can_transition_to(REASONING_2)
            # 判断——从 AWAITING 正常只允许回 DRAFT，会使 retry 分支永远不可达。
            # 调整链自身只执行这一个显式 round_no=2 分支，即构成硬上限一次。
            # 首轮审验 retry 时，传入同一原候选、具体 issues 及其来源（本工程SPEC §6.2）。
            if review_decision == "retry":
                round_no = 2
                pending_inference = self.gateway.run_reasoning(
                    adjust_facts, task_type=effective_scenario, round_no=2,
                    invocation_id=invocation_id, channel=channel,
                    scenario=effective_scenario,
                    action="retry_reasoning",
                    previous_candidate=pending_inference,
                    review_feedback={
                        "review_id": pending_review.get("qc_id") or f"QC-{invocation_id}",
                        "raw_decision": pending_review.get("decision"),
                        "issues": pending_review.get("issues") or [],
                    },
                    negative_facts=negative, unknown_facts=unknown,
                    unobserved_declarations=unobserved,
                    operation_snapshot=operation_snapshot,
                )
                compatibility_alerts = _check_prescription_safety(pending_inference)
                inference_record = ledger_writer.record_inference(
                    round_no=2, inference=pending_inference, config_versions=None,
                    workflow_id=session.workflow_id, profile_id=session.profile_id,
                    episode_id=session.episode_id, command_id=command_id, invocation_id=invocation_id,
                )
                raw_review2 = self.gateway.run_review(
                    {**adjust_facts, "compatibility_alerts": compatibility_alerts} if compatibility_alerts else adjust_facts,
                    pending_inference, round_no=2,
                    invocation_id=invocation_id, channel=channel,
                    scenario=effective_scenario,
                    negative_facts=negative, unknown_facts=unknown,
                    unobserved_declarations=unobserved,
                    operation_snapshot=operation_snapshot,
                )
                pending_review = apply_compatibility_alerts(
                    normalize_review_verdict(raw_review2, round_no=2),
                    [*adjust_facts.get("常规配伍警示", []), *compatibility_alerts],
                )
                review_record = ledger_writer.record_review(
                    round_no=2, review=pending_review, config_versions=None,
                    workflow_id=session.workflow_id, profile_id=session.profile_id, episode_id=session.episode_id,
                    command_id=command_id, invocation_id=invocation_id,
                )
                review_decision = pending_review["decision"]

            if review_decision == "hard_stop":
                return PendingDraftOutcome(
                    RESULT_EMERGENCY_STOP,
                    {"message": "审核席硬拦截调整候选，原方剂保留不变", "review": pending_review,
                     "model_called": True},
                    _ADJUST_HTTP[RESULT_EMERGENCY_STOP],
                )
        except ModelSeatFailure as e:
            # §6.4.2：新推理或审核失败时，原方剂仍可继续确认或保存——状态机不动
            return PendingDraftOutcome(
                RESULT_MODEL_FAILED,
                {"seat": e.seat, "category": e.category, "reason": e.reason,
                 "message": "调整候选生成失败，原方剂保留不变，可重试或直接终审原方"},
                _ADJUST_HTTP[RESULT_MODEL_FAILED],
            )

        # 模型调用结束后，只在提交阶段持有按病程锁：复核事实版本、推进状态、
        # 切换会话结果并写草稿成为一个原子提交；模型调用本身不占锁。
        with draft_lock(session.profile_id, session.episode_id):
            # ---- 新候选成立：提交前复核事实未在模型调用期间被修订 ----
            latest_draft = None
            if current.get("draft") is not None:
                latest_draft = fact_ledger_store.get_pending_draft(
                    session.profile_id, session.episode_id
                )
            latest_version = int((latest_draft or {}).get("state_version") or 0)
            if (
                int(getattr(session, "fact_revision", 0)) != starting_fact_revision
                or (starting_draft_version and latest_version != starting_draft_version)
            ):
                return PendingDraftOutcome(
                    RESULT_STATE_CONFLICT,
                    {
                        "message": "推理期间四诊事实已更新，本次旧事实候选已作废；请按最新事实重新推演",
                        "reason": "facts_changed_during_adjustment",
                        "expected_draft_version": starting_draft_version,
                        "actual_draft_version": latest_version,
                    },
                    _ADJUST_HTTP[RESULT_STATE_CONFLICT],
                )

            # ---- 新候选成立：执行状态游走并切换当前结果（§6.4） ----
            try:
                for target in _ADJUST_WALK:
                    sm.transition_to(target)
                is_low = review_decision == "low_confidence"
                if round_no == 2 or is_low:
                    sm.transition_to(EncounterState.REASONING_2)
                    sm.transition_to(EncounterState.REVIEW_2)
                awaiting = (
                    EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION
                    if is_low
                    else EncounterState.AWAITING_OPERATOR_CONFIRMATION
                )
                sm.transition_to(awaiting)
            except Exception as e:  # noqa: BLE001
                return PendingDraftOutcome(
                    RESULT_STATE_CONFLICT,
                    {"message": f"调整后状态推进失败，原方剂以进程内最后有效结果为准：{e}"},
                    _ADJUST_HTTP[RESULT_STATE_CONFLICT],
                )

            new_generation = f"gen-{uuid.uuid4().hex[:12]}"
            from app.core.episode_history_service import candidate_reference
            pending_inference["_ledger_ref"] = candidate_reference(new_generation, inference_record, review_record)
            diff = compute_prescription_diff(original_inference, pending_inference)
            fact_layers = {
                "observed": observed,
                "denied": negative,
                "unknown": current["fact_layers"].get("unknown") or {},
                "unobserved": unobserved,
            }

            final_pack: Dict[str, Any] = {
                "inference": pending_inference,
                "cpm_alternatives": [],
                "review": pending_review,
                "fact_source": "ledger",
                "awaiting_state": awaiting.value,
                "agent_mode": self.gateway.mode,
                "fact_layers": fact_layers,
                "context_envelope": current.get("context_envelope") or {},
                "previous_inference": original_inference,
                "adjust_summary": adjust_summary,
                "adjust_diff": diff,
                # 同一调整操作经 SSE 与 HTTP 双通道返回时，用这两个字段幂等归并。
                "command_id": command_id,
                "generation_id": new_generation,
                "operation_kind": "adjustment",
            }
            session.last_result = final_pack
            session.last_decision = review_decision
            # 调整后的候选可能比原接诊更严（黄/红），必须同步刷新归档门禁依据；
            # 否则终审仍按上一轮旧标头判定，知情确认守门会被静默绕过（SPEC §9）。
            session.last_band = pending_review.get("band")
            session.last_review_version = pending_review.get("review_version", round_no)
            session.generation_id = new_generation

            # 更新（或创建）同一 episode 的唯一活动草稿（§6.4.4）
            draft_persisted = True
            draft = current.get("draft")
            existing_version = (draft or {}).get("state_version") or sm.version
            consult_messages = list(current.get("consult_messages") or [])
            consult_messages.append({
                "message_id": f"m-{uuid.uuid4().hex[:10]}",
                "role": "operator",
                "text": f"【根据交流调整方剂】{adjust_summary}",
                "references": [],
                "created_at": int(time.time()),
            })
            if draft is None:
                draft = {
                    "schema_version": DRAFT_SCHEMA_VERSION,
                    "draft_id": f"draft-{uuid.uuid4().hex[:10]}",
                    "profile_id": session.profile_id,
                    "episode_id": session.episode_id,
                    "workflow_id": session.workflow_id,
                    "status": DRAFT_STATUS,
                }
            draft.update({
                "state_version": int(existing_version) + 1,
                "awaiting_state": awaiting.value,
                "generation_id": new_generation,
                "saved_at": int(time.time()),
                "facts": {
                    "observed": observed,
                    "denied": negative,
                    "unknown": fact_layers.get("unknown") or {},
                    "unobserved": unobserved,
                    "candidate": [],
                },
                "cpm_alternatives": [],
                "inference": pending_inference,
                "review": pending_review,
                "decision": review_decision,
                "encounter_type": effective_scenario,
                "context_envelope": current.get("context_envelope") or {},
                "consult_context": {
                    "messages": consult_messages[-200:],
                    "last_context_version": new_generation,
                },
            })
            try:
                fact_ledger_store.save_pending_draft(session.profile_id, session.episode_id, draft)
            except Exception:
                # 调整本身已成立（账本已记录），草稿持久化失败如实降级，不假成功
                draft_persisted = False

            # 草稿版本即新的终审版本口径：同步状态机版本，保持 confirm/discard 校验一致
            sm.restore_to(awaiting, draft["state_version"])
            # SSE 与 HTTP 必须共享完整结果元数据，前端才能按 command_id 幂等归并。
            final_pack.update({
                "draft_id": draft.get("draft_id"),
                "version": draft["state_version"],
                "draft_persisted": draft_persisted,
            })

            session.broadcast_event("final_prescription", final_pack)

            # 异步伴生成药推演：调整后新主方立即上屏，后台拉起 Agent 根据新主方推演成药
            try:
                from app.core.cpm_companion_service import trigger_async_cpm_companion

                trigger_async_cpm_companion(
                    session=session,
                    inference=pending_inference,
                    facts=observed,
                    generation_id=new_generation,
                    operation_snapshot=operation_snapshot,
                )
            except Exception:
                pass

            adjust_msg = (
                "已根据交流意见生成新候选，审验已结束，存在待确认问题，请知情裁决"
                if is_low
                else "已根据交流意见生成新候选并通过审验，仍为待确认状态"
            )
            body: Dict[str, Any] = {
                "command_id": command_id,
                "operation_kind": "adjustment",
                "draft_id": draft.get("draft_id"),
                "generation_id": new_generation,
                "state": awaiting.value,
                "version": draft["state_version"],
                "diff": diff,
                "draft_persisted": draft_persisted,
                "final_pack": final_pack,
                "message": adjust_msg,
            }
            return self._remember(session, command_id, RESULT_ADJUSTED, body)


adjust_service = AdjustService()
