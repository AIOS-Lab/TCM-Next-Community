"""core.fact_confirmation_service

候选事实确认服务（2026-09-21 SPEC §6.3，自动化落点）。

产品意图（Master 定案的"操作尽可能简单"原则）：
交流中浮现的新症状**由席位自动结构化**为候选事实（`candidate`），操作者只需在
交流面板上对每条候选做一次三态裁定（阳性 / 明确否认 / 无法判断，或忽略），
无需回四诊界面手工翻找选项；确认即落不可变账本，并自动组装一句可直接重推的
调整摘要，供"一步重推"按钮使用。

语义硬约束：
- 候选事实在确认前**不得**进入推理信封、不得写账本（`candidate` ≠ 事实）；
- 只有操作者的显式裁定才把候选转为 `observed` / `denied` / `unknown`；
- 确认事实**本身不触发**重新推理，也不改动当前方剂——当前方剂只能由既有的
  「根据交流调整方剂」路径（新候选经独立审核后由操作者采用）替换（§0.1.10 / §6.1）；
- 确认写入的是**追加**的事实断言事件（append-only 账本），不修改既有历史事件；
- 同一 `command_id` 幂等重放，重复提交不产生第二份事实事件。
"""

import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

from app.core.ledger_writer import ledger_writer
from app.core.orchestrator import orchestrator
from app.core.pending_draft_service import PendingDraftOutcome, draft_lock, sealed_round_outcome
from app.domain import EncounterState
from app.domain.enums import FactStatus
from app.storage import PersistenceFailureError, fact_ledger_store
from app.storage.fact_ledger_store import (
    DraftReadError,
    FactLedgerStore,
    draft_read_error_body,
)

RESULT_CONFIRMED = "confirmed"
RESULT_IDEMPOTENT_REPLAY = "idempotent_replay"
RESULT_VALIDATION_FAILED = "validation_failed"
RESULT_STATE_CONFLICT = "state_conflict"
RESULT_NOT_FOUND = "not_found"
RESULT_PERSISTENCE_FAILED = "persistence_failed"

# 三态裁定 → 领域事实状态（discard 表示"不采纳该候选"，不写账本）
_DECISION_TO_STATUS = {
    "observed": FactStatus.OBSERVED,
    "denied": FactStatus.DENIED,
    "unknown": FactStatus.UNKNOWN,
}
_ALLOWED_DECISIONS = set(_DECISION_TO_STATUS) | {"discard"}

_AWAITING_STATES = {
    EncounterState.AWAITING_OPERATOR_CONFIRMATION,
    EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION,
}

_DECISION_LABEL = {
    "observed": "阳性",
    "denied": "明确否认",
    "unknown": "无法判断",
}

_COMMAND_CACHE_CAP = 50


class FactConfirmationService:
    """候选事实确认服务（无状态；幂等缓存挂编排器会话）。"""

    def __init__(self, store: Optional[FactLedgerStore] = None):
        self.store = store or fact_ledger_store

    # ---------------- 内部 ----------------

    @staticmethod
    def _validate(payload: Dict[str, Any]) -> List[str]:
        violations: List[str] = []
        for field in ("command_id", "workflow_id", "profile_id", "episode_id"):
            value = payload.get(field)
            if not value or not str(value).strip():
                violations.append(f"缺少 {field}（必填）")
        if not isinstance(payload.get("expected_version"), int):
            violations.append("expected_version 必须是整数（防陈旧页面覆盖必填）")
        decisions = payload.get("decisions")
        if not isinstance(decisions, list) or not decisions:
            violations.append("decisions 必须是非空数组（每条含 fact_key/fact_val/decision）")
        else:
            for idx, item in enumerate(decisions):
                if not isinstance(item, dict):
                    violations.append(f"decisions[{idx}] 必须是对象")
                    continue
                if not str(item.get("fact_key") or "").strip():
                    violations.append(f"decisions[{idx}] 缺少 fact_key")
                if not str(item.get("fact_val") or "").strip():
                    violations.append(f"decisions[{idx}] 缺少 fact_val")
                decision = str(item.get("decision") or "").strip()
                if decision not in _ALLOWED_DECISIONS:
                    violations.append(
                        f"decisions[{idx}] 的 decision 非法：{decision!r}"
                        "（只允许 observed / denied / unknown / discard）"
                    )
        return violations

    @staticmethod
    def _command_cache(session) -> Dict[str, Dict[str, Any]]:
        cache = getattr(session, "fact_confirm_results", None)
        if cache is None:
            cache = {}
            session.fact_confirm_results = cache
        return cache

    def _remember(self, session, command_id: str, result: str, body: Dict[str, Any]) -> PendingDraftOutcome:
        """记录命令结果供幂等重放。

        只缓存**终局结果**（成功 / 确定性的校验失败）：状态冲突与资源缺失是**瞬时**判定
        （刷新页面后同一条命令可能合法），缓存它们会让操作者修正后仍拿到旧的 409
        （2026-09-21 独立验证发现，低危）。
        """
        if result in (RESULT_CONFIRMED, RESULT_VALIDATION_FAILED):
            cache = self._command_cache(session)
            cache[command_id] = {"result": result, "body": dict(body)}
            if len(cache) > _COMMAND_CACHE_CAP:
                for stale_key in list(cache)[:-_COMMAND_CACHE_CAP]:
                    cache.pop(stale_key, None)
        return PendingDraftOutcome(result, body)

    @staticmethod
    def _validate_decisions_against_registry(
        decisions: List[Dict[str, Any]], layers: Dict[str, Any]
    ) -> Tuple[List[str], List[Dict[str, Any]]]:
        """逐条对事实键注册表做硬校验；返回（违规列表，覆盖申报列表）。

        （2026-09-21 独立验证发现并修复的阻断级缺陷）
        白名单校验此前只存在于「模型产出候选」路径（`consult_service._normalize_candidates`），
        而**操作者提交的确认请求**可绕过它直接落账——未登记键与越界取值会污染不可变账本
        并进入推理信封。确认入口因此必须自己再校验一次：账本是事实真源，入口即守门。

        语义：任一非法项即整体拒绝（422），**不做部分写入**——账本是追加式不可变事件，
        部分落账会让操作者无法判断哪几条真的生效。

        另外申报「同键改值」：既有 observed/denied 值与该键新值不同时，不静默覆盖，
        而是列入 `overrides` 供响应显式回报（账本追加式，最新事件为准＝临床修正的合法路径，
        但操作者必须知情）。`discard` 项不参与校验（不落账）。
        """
        from app.domain import fact_key_registry as registry

        violations: List[str] = []
        overrides: List[Dict[str, Any]] = []
        for idx, item in enumerate(decisions):
            if str(item.get("decision")) == "discard":
                continue
            key = str(item.get("fact_key") or "").strip()
            val = str(item.get("fact_val") or "").strip()
            if not registry.is_registered(key):
                violations.append(f"decisions[{idx}] 事实键未登记：{key!r}，拒绝写入账本")
                continue
            try:
                registry.validate(key, val)
            except Exception as e:  # noqa: BLE001
                violations.append(f"decisions[{idx}] 取值不合法（{key}={val!r}）：{e}")
                continue
            previous = None
            for bucket in ("observed", "denied", "unknown"):
                if key in (layers.get(bucket) or {}):
                    previous = (layers[bucket] or {})[key]
                    break
            if previous is not None and str(previous) != val:
                overrides.append({"fact_key": key, "from": str(previous), "to": val})
        return violations, overrides

    @staticmethod
    def _merge_layers(layers: Dict[str, Any], decisions: List[Dict[str, Any]]) -> Dict[str, Any]:
        """把确认结果并入事实三态层；已裁定的键从 unobserved 声明中移除。"""
        merged = {
            "observed": dict(layers.get("observed") or {}),
            "denied": dict(layers.get("denied") or {}),
            "unknown": dict(layers.get("unknown") or {}),
            "unobserved": list(layers.get("unobserved") or []),
        }
        decided_keys = set()
        for item in decisions:
            key = str(item["fact_key"]).strip()
            val = str(item["fact_val"]).strip()
            decision = str(item["decision"]).strip()
            if decision == "discard":
                # 「忽略」= 不采纳该候选，不改变任何事实状态；若该键原本未采集，
                # 必须继续留在 unobserved，不能因为忽略候选就伪装成“已采集”。
                continue
            decided_keys.add(key)
            merged[decision][key] = val
            for bucket in ("observed", "denied", "unknown"):
                if bucket != decision:
                    merged[bucket].pop(key, None)
        # aspect 细分键已裁定，则其基础维度不再算「未采集」，否则投影会同时出现
        # 「咳嗽.痰质=黄稠」与「咳嗽 未采集」两条自相矛盾的事实。
        for key in list(decided_keys):
            from app.domain import fact_key_registry as registry
            base = registry.aspect_base_key(key)
            if base:
                decided_keys.add(base)
        merged["unobserved"] = [k for k in merged["unobserved"] if k not in decided_keys]
        return merged

    @staticmethod
    def _build_adjust_summary(decisions: List[Dict[str, Any]]) -> str:
        """自动组装可直接提交的调整摘要（操作者一步重推，无需自己写理由）。"""
        parts: List[str] = []
        for item in decisions:
            decision = str(item["decision"]).strip()
            if decision == "discard":
                continue
            label = _DECISION_LABEL.get(decision, decision)
            parts.append(f"{item['fact_key']}={item['fact_val']}（{label}）")
        if not parts:
            return ""
        return (
            "补充四诊事实（经操作者逐条确认）："
            + "；".join(parts)
            + "。请据此重新辨证并给出新的候选方案。"
        )

    # ---------------- 主流程 ----------------

    def confirm(self, payload: Dict[str, Any]) -> PendingDraftOutcome:
        violations = self._validate(payload)
        if violations:
            return PendingDraftOutcome(RESULT_VALIDATION_FAILED, {"violations": violations})
        # 与草稿保存/弃用共用同一互斥锁：确认也是「读草稿→改 facts/candidates/version→写回」
        # 的读-改-写序列；不串行会导致同 episode 并发确认后写覆盖前写（账本不丢，草稿漏事实）。
        with draft_lock(str(payload["profile_id"]), str(payload["episode_id"])):
            return self._confirm_locked(payload)

    def _confirm_locked(self, payload: Dict[str, Any]) -> PendingDraftOutcome:
        command_id = str(payload["command_id"]).strip()
        profile_id = str(payload["profile_id"]).strip()
        episode_id = str(payload["episode_id"]).strip()
        if profile_id == "default_profile" or episode_id == "default_episode":
            return PendingDraftOutcome(
                RESULT_VALIDATION_FAILED,
                {"violations": ["profile_id 与 episode_id 必须为有效作用域，禁止默认占位"]},
            )

        workflow_id = str(payload["workflow_id"]).strip()
        sealed = sealed_round_outcome(profile_id, episode_id, workflow_id, self.store)
        if sealed is not None:
            return sealed

        session = orchestrator.get_or_create_session(
            str(payload["workflow_id"]), profile_id, episode_id
        )
        if session.profile_id != profile_id or session.episode_id != episode_id:
            return PendingDraftOutcome(RESULT_STATE_CONFLICT, {
                "error": {"code": "scope_conflict"},
                "message": "当前分析与所选健康档案或病程不一致",
            })
        cache = self._command_cache(session)
        previous = cache.get(command_id)
        if previous is not None:
            body = dict(previous["body"])
            body["message"] = "命令已处理过，执行幂等重放"
            return PendingDraftOutcome(RESULT_IDEMPOTENT_REPLAY, body)

        # P3 严格读：读失败不得当作「无草稿」进而触发客户端结果自愈补存
        try:
            draft = self.store.get_pending_draft(profile_id, episode_id)
        except DraftReadError as e:
            return PendingDraftOutcome(
                RESULT_PERSISTENCE_FAILED, draft_read_error_body(e)
            )
        if draft is not None and draft.get("workflow_id") != workflow_id:
            return PendingDraftOutcome(RESULT_STATE_CONFLICT, {
                "error": {"code": "draft_ownership_conflict"},
                "message": "该草稿属于其他轮次，请切回相应轮次后操作",
            })
        recovered_from_payload = False
        if draft is None and session.last_result is None:
            # 自愈机制：若请求携带了当前界面展示的推演结果，自动补存草稿以恢复上下文
            carried_cur = payload.get("current_result")
            if isinstance(carried_cur, dict) and carried_cur.get("inference"):
                from app.core.pending_draft_service import pending_draft_service
                from app.domain.state_machine import EncounterState
                carried_state = str(carried_cur.get("awaiting_state") or "awaiting_operator_confirmation")
                if carried_state not in ("awaiting_operator_confirmation", "low_confidence_awaiting_confirmation"):
                    carried_state = "awaiting_operator_confirmation"
                init_outcome = pending_draft_service.save({
                    "command_id": f"init-draft-{command_id}",
                    "workflow_id": payload["workflow_id"],
                    "profile_id": profile_id,
                    "episode_id": episode_id,
                    "expected_state": carried_state,
                    "expected_version": int(payload.get("expected_version") or 1),
                    "generation_id": payload.get("generation_id"),
                    "current_result": carried_cur,
                })
                if init_outcome.result in ("accepted", "idempotent_replay"):
                    try:
                        draft = self.store.get_pending_draft(profile_id, episode_id)
                    except DraftReadError as e:
                        return PendingDraftOutcome(
                            RESULT_PERSISTENCE_FAILED, draft_read_error_body(e)
                        )
                    recovered_from_payload = draft is not None

        if draft is None and session.last_result is None:
            return PendingDraftOutcome(
                RESULT_NOT_FOUND,
                {"message": "当前病程没有可确认候选事实的待确认方案"},
            )

        actual_version = int((draft or {}).get("state_version") or session.state_machine.version)
        if int(payload["expected_version"]) != actual_version:
            return self._remember(session, command_id, RESULT_STATE_CONFLICT, {
                "message": "页面版本已过期，事实确认被拒绝；请刷新当前方案后重试",
                "expected_version": int(payload["expected_version"]),
                "actual_version": actual_version,
            })

        if recovered_from_payload and session.state_machine.current_state not in _AWAITING_STATES:
            session.state_machine.restore_to(
                EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION
                if (draft or {}).get("awaiting_state") == "low_confidence_awaiting_confirmation"
                else EncounterState.AWAITING_OPERATOR_CONFIRMATION,
                int((draft or {}).get("state_version") or actual_version),
            )

        if session.state_machine.current_state not in _AWAITING_STATES:
            return self._remember(session, command_id, RESULT_STATE_CONFLICT, {
                "message": f"状态冲突：当前状态 [{session.state_machine.current_state.value}] "
                           "不是待终审态，事实确认被拒绝",
                "actual_state": session.state_machine.current_state.value,
            })

        # 代次守卫：携带旧代次的确认请求整体拒绝（§5.4 / §8.2）
        request_generation = payload.get("generation_id")
        current_generation = (draft or {}).get("generation_id") or getattr(
            session, "generation_id", None
        )
        if recovered_from_payload and not current_generation and request_generation:
            current_generation = request_generation
            session.generation_id = current_generation
        elif recovered_from_payload and not request_generation and current_generation:
            request_generation = current_generation

        if not request_generation or not current_generation:
            return self._remember(session, command_id, RESULT_STATE_CONFLICT, {
                "message": "缺少可核对的推演代次，事实确认被拒绝；请刷新当前方案后重试",
                "expected_generation": request_generation,
                "actual_generation": current_generation,
            })

        if request_generation != current_generation:
            return self._remember(session, command_id, RESULT_STATE_CONFLICT, {
                "message": "推演代次已变更，事实确认请求被拒绝",
                "expected_generation": request_generation,
                "actual_generation": current_generation,
            })

        decisions: List[Dict[str, Any]] = [
            {
                "fact_key": str(item["fact_key"]).strip(),
                "fact_val": str(item["fact_val"]).strip(),
                "decision": str(item["decision"]).strip(),
            }
            for item in payload["decisions"]
        ]

        # ADR-SUP-2026-11-20 §1.2：非互斥内容按 aspect 拆键。
        # 「咳吐清稀白痰」与「夜间咳甚」同属咳嗽但 aspect 不同，必须各自成键并存；
        # 同一 aspect 出现两个互斥确认值时整批拒绝（不得静默后者覆盖前者）。
        canonical_violations: List[str] = []
        canonical_decisions: List[Dict[str, Any]] = []
        seen_values: Dict[str, str] = {}
        for idx, item in enumerate(decisions):
            if item["decision"] == "discard":
                canonical_decisions.append(item)
                continue
            from app.domain import fact_key_registry as registry
            key = registry.split_aspect_key(item["fact_key"], item["fact_val"])
            if key in seen_values and seen_values[key] != item["fact_val"]:
                canonical_violations.append(
                    f"decisions[{idx}] 同一 aspect 出现互斥确认：{key} "
                    f"已有 {seen_values[key]!r}，又提交 {item['fact_val']!r}；请先复核再确认"
                )
                continue
            seen_values[key] = item["fact_val"]
            canonical_decisions.append({**item, "fact_key": key})
        if canonical_violations:
            return PendingDraftOutcome(
                RESULT_VALIDATION_FAILED,
                {"violations": canonical_violations,
                 "message": "同一 aspect 的互斥事实不能同批确认，整批未写入账本"},
            )
        decisions = canonical_decisions

        # 入口守门（阻断级修复）：账本是事实真源，未登记键/越界取值一律整体拒绝，
        # 绝不写入不可变账本，也绝不进入推理信封。
        current_layers = (session.last_result or {}).get("fact_layers") or {}
        violations, overrides = self._validate_decisions_against_registry(decisions, current_layers)
        if violations:
            return PendingDraftOutcome(
                RESULT_VALIDATION_FAILED,
                {"violations": violations,
                 "message": "存在未登记或取值非法的事实项，整批拒绝且未写入账本"},
            )

        confirmed = [d for d in decisions if d["decision"] != "discard"]

        # 1. 先落不可变账本（事实的唯一真源；追加事件，不改历史）
        if confirmed:
            facts = {d["fact_key"]: d["fact_val"] for d in confirmed}
            statuses = {d["fact_key"]: _DECISION_TO_STATUS[d["decision"]] for d in confirmed}
            # 独立运行标识（ENG-OP-001）：不得由 command_id 末位派生。
            invocation_id = f"inv-{uuid.uuid4().hex[:12]}"
            try:
                ledger_writer.record_fact_asserted(
                    workflow_id=str(payload["workflow_id"]), profile_id=profile_id,
                    episode_id=episode_id, command_id=command_id, invocation_id=invocation_id,
                    channel="workbench", facts=facts, chief_complaint=None,
                    fact_statuses=statuses,
                )
                # 事实事件是权威真源；投影是可重建读模型。确认后立即重建，保证档案/复诊
                # 读取到的不是旧快照。投影失败不回滚已落账事实，改为明确标记待重建。
                try:
                    ledger_writer.rebuild_projection(profile_id, episode_id)
                except PersistenceFailureError:
                    ledger_writer.mark_projection_pending(
                        profile_id, episode_id, "候选事实确认后投影重建失败，事件仍有效"
                    )
            except PersistenceFailureError as e:
                return PendingDraftOutcome(
                    RESULT_PERSISTENCE_FAILED,
                    {"message": f"事实确认未落账，未生效：{e}"},
                )

        # 2. 更新会话事实层（使后续调整/研析使用新事实；§6.3 确认后才入信封）
        result = session.last_result or {}
        layers = self._merge_layers(result.get("fact_layers") or {}, decisions)
        result["fact_layers"] = layers
        session.last_result = result
        # 事实修订纪元：调整方剂是长模型调用，提交新候选前会复核该值；
        # 若期间又确认了事实，旧事实集上算出的候选必须整体作废，不能覆盖新事实。
        session.fact_revision = int(getattr(session, "fact_revision", 0)) + 1

        # 3. 更新草稿（facts 同步 + 移除已裁定候选 + 版本推进）
        draft_persisted = True
        # 即使当前尚未保存后端草稿，也返回可用于后续终审的实际状态机版本，
        # 禁止 version=null 迫使客户端猜测；有草稿时再推进为新版本。
        draft_version: int = session.state_machine.version
        if draft is not None:
            draft = dict(draft)
            draft["facts"] = {
                "observed": layers["observed"],
                "denied": layers["denied"],
                "unknown": layers["unknown"],
                "unobserved": layers["unobserved"],
                "candidate": [],
            }
            decided_keys = {(d["fact_key"], d["fact_val"]) for d in decisions}
            draft["candidate_facts"] = [
                c for c in (draft.get("candidate_facts") or [])
                if isinstance(c, dict)
                and (c.get("fact_key"), c.get("fact_val")) not in decided_keys
            ]
            # expected_version 已在任何副作用前校验；单实例内按病程锁串行，
            # 不会出现“事实已落账但接口报冲突”的假失败。
            base_version = int(draft.get("state_version") or session.state_machine.version)
            draft_version = base_version + 1
            draft["state_version"] = draft_version
            draft["saved_at"] = int(time.time())
            try:
                self.store.save_pending_draft(profile_id, episode_id, draft)
            except Exception:  # noqa: BLE001
                # 事实已入账本（真源已生效），草稿读模型写入失败如实降级，不假成功
                draft_persisted = False
            else:
                session.state_machine.restore_to(session.state_machine.current_state, draft_version)

        session.broadcast_event("fact_candidates_confirmed", {
            "confirmed": [d for d in decisions if d["decision"] != "discard"],
            "discarded": [d for d in decisions if d["decision"] == "discard"],
        })

        body = {
            "confirmed_count": len(confirmed),
            "discarded_count": len(decisions) - len(confirmed),
            "facts": layers,
            "adjust_summary_suggestion": self._build_adjust_summary(decisions),
            # 同键改值显式回报：账本追加式（最新为准），但绝不静默覆盖既有事实
            "overrides": overrides,
            "draft_id": (draft or {}).get("draft_id"),
            "version": draft_version,
            "generation_id": current_generation,
            "draft_persisted": draft_persisted,
            "state": session.state_machine.current_state.value,
            "message": f"已确认 {len(confirmed)} 条事实"
                       + (f"，忽略 {len(decisions) - len(confirmed)} 条" if len(decisions) > len(confirmed) else "")
                       + (f"；其中 {len(overrides)} 条为同键改值（以本次为准）" if overrides else ""),
        }
        return self._remember(session, command_id, RESULT_CONFIRMED, body)


fact_confirmation_service = FactConfirmationService()
