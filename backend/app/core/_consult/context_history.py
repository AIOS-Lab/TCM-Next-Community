import sys
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

from app.domain import EncounterState
from app.storage import fact_ledger_store

# 待终审态集合：交流历史写回前必须复核会话仍处于其中（弃用后不得写回）
_AWAITING_STATES = {
    EncounterState.AWAITING_OPERATOR_CONFIRMATION,
    EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION,
}


def _facade():
    return sys.modules["app.core.consult_service"]


class ContextHistoryMixin:
    @staticmethod
    def _consult_cache(session) -> Dict[str, Dict[str, Any]]:
        """取会话级幂等缓存。挂在编排器会话上，避免引入第二个全局状态存储。"""
        cache = getattr(session, "consult_results", None)
        if cache is None:
            cache = {}
            session.consult_results = cache
        return cache

    @staticmethod
    def _validate_request(payload: Dict[str, Any]) -> List[str]:
        """请求体校验：缺字段一律列出，绝不静默兜底。"""
        violations: List[str] = []
        for field in ("command_id", "workflow_id", "message"):
            value = payload.get(field)
            if not value or not str(value).strip():
                violations.append(f"缺少 {field}（必填）")
        profile_id = payload.get("profile_id")
        if profile_id is not None and not isinstance(profile_id, str):
            violations.append("profile_id 必须是字符串或 null")
        episode_id = payload.get("episode_id")
        if episode_id is not None and not isinstance(episode_id, str):
            violations.append("episode_id 必须是字符串或 null")
        return violations

    # ---------------- 上下文装配（2026-09-21 SPEC §5.2） ----------------

    @staticmethod
    def _facts_envelope_from_layers(fact_layers: Dict[str, Any]) -> Dict[str, Any]:
        """把 fact_layers 规整为三态完整信封（observed/denied/unknown/unobserved）。"""
        return {
            "observed": dict(fact_layers.get("observed") or {}),
            "denied": dict(fact_layers.get("denied") or {}),
            "unknown": dict(fact_layers.get("unknown") or {}),
            "unobserved": list(fact_layers.get("unobserved") or []),
        }

    @staticmethod
    def _context_from_payload(payload: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        """从请求携带的「界面当前方案与事实层」构造研析上下文。

        存在意义（本工程SPEC §6.1 + ADR-007 D1）：工作台右栏研析的对象，就是操作者
        屏幕上正在看的那个待终审方案。当服务重启丢失进程内状态、操作者未手动保存草稿、
        或会话未携带有效 episode 时，界面仍持有该方案；由调用方随请求下传即可继续交流，
        不必让操作者重新推演。未携带或不含候选时返回 None，交由后续通路处理。
        """
        if not isinstance(payload, dict):
            return None
        candidate = payload.get("current_candidate")
        if not isinstance(candidate, dict) or not candidate:
            return None

        layers = payload.get("fact_layers")
        layers = layers if isinstance(layers, dict) else {}
        review = payload.get("current_review")
        return {
            "facts": _facade().ConsultService._facts_envelope_from_layers(layers),
            "inference": dict(candidate),
            "review": dict(review) if isinstance(review, dict) else {},
            "decision": payload.get("current_decision"),
            "generation_id": payload.get("generation_id"),
            "draft": None,
            "messages": [],
            "context_origin": "client_carried",
        }

    def _load_context(
        self, session, payload: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        """装配当前病程研析上下文。

        优先级（自上而下）：
        1. 持久化待确认草稿（服务端权威读模型）；
        2. 请求携带的界面当前方案与事实层——覆盖重启丢内存态、未保存草稿、
           会话未携带 episode 三类场景；
        3. 进程内 `last_result`（§5.2）。

        返回 dict 含 facts 信封、inference、review、decision、generation_id、
        draft（可为 None）、messages（草稿或会话内的交流历史）。
        """
        draft = None
        if (
            session.profile_id
            and session.episode_id
            and session.profile_id != "default_profile"
            and session.episode_id != "default_episode"
        ):
            draft = fact_ledger_store.get_pending_draft(session.profile_id, session.episode_id)

        if draft:
            facts_raw = draft.get("facts") or {}
            return {
                "facts": self._facts_envelope_from_layers(facts_raw),
                "inference": draft.get("inference") or {},
                "review": draft.get("review") or {},
                "decision": draft.get("decision"),
                "generation_id": draft.get("generation_id"),
                "draft": draft,
                "messages": list(((draft.get("consult_context") or {}).get("messages")) or []),
            }

        # 2. 请求携带的界面当前方案与事实层（优于可能已陈旧的进程内状态）
        carried = self._context_from_payload(payload)
        if carried is not None:
            return carried

        # 3. 进程内上次推演结果
        result = getattr(session, "last_result", None) or {}
        history = list(getattr(session, "consult_history", None) or [])
        return {
            "facts": self._facts_envelope_from_layers(result.get("fact_layers") or {}),
            "inference": result.get("inference") or {},
            "review": result.get("review") or {},
            "decision": getattr(session, "last_decision", None),
            "generation_id": getattr(session, "generation_id", None),
            "draft": None,
            "messages": history,
        }

    @staticmethod
    def _normalize_candidates(raw: Any, facts_envelope: Dict[str, Any]) -> Tuple[List[Dict[str, Any]], int]:
        """规整席位产出的候选事实（2026-09-21 SPEC §6.3）。

        硬规则：
        - `fact_key` 必须在已登记事实键中（自造键一律丢弃）；
        - `fact_val` 若该键有允许取值集合，必须落在集合内；
        - 与当前已确认事实（observed/denied）重复、或本轮重复的候选一律丢弃；
        - 产出统一带 `status="candidate"`：候选**不是**事实，禁止入信封与账本。

        丢弃数量如实回报（调用方写入 caveats），不做静默清洗。
        """
        from app.domain import fact_key_registry as registry

        known = {(k, str(v)) for k, v in (facts_envelope.get("observed") or {}).items()}
        known |= {(k, str(v)) for k, v in (facts_envelope.get("denied") or {}).items()}
        seen: set = set()
        out: List[Dict[str, Any]] = []
        dropped = 0
        for item in raw or []:
            if not isinstance(item, dict):
                dropped += 1
                continue
            key = str(item.get("fact_key") or "").strip()
            val = str(item.get("fact_val") or "").strip()
            basis = str(item.get("basis") or "").strip()
            if not key or not val or not registry.is_registered(key):
                dropped += 1
                continue
            allowed = registry.allowed_values(key)
            if allowed and val not in allowed:
                dropped += 1
                continue
            if (key, val) in known or (key, val) in seen:
                dropped += 1
                continue
            seen.add((key, val))
            out.append({"fact_key": key, "fact_val": val, "basis": basis, "status": "candidate"})
        return out, dropped

    @staticmethod
    def _persist_consult_history(
        session,
        context: Dict[str, Any],
        question: str,
        body: Dict[str, Any],
        candidates: Optional[List[Dict[str, Any]]] = None,
    ) -> bool:
        """把本轮交流写入草稿 `consult_context.messages`（有草稿时持久化）。

        返回是否成功持久化。失败**不阻断**本轮回复（模型回复本身有效），
        但必须让调用方把降级事实显式告知操作者（进入 `caveats`），
        不得静默吞掉——「失败不假成功」同样适用于副作用写入。

        **写回前必须重读草稿并复核前置条件**（2026-09-21 复核修复，HIGH）：
        交流是长模型调用（最长 60s），期间操作者可能已弃用本方或调整方剂。
        若直接用请求开始时的草稿快照写回，会把**已被删除的草稿重新创建**
        （弃用后草稿复活），或在旧代次上追加消息。因此写回前必须确认：
        1. 草稿当前仍存在（未被弃用删除）；
        2. 会话仍处于待终审态（未被弃用复位）；
        3. 草稿 generation 与本次回复所依据的 generation 一致（未被调整换代）。
        任一不满足即放弃持久化（降级为会话内存）并如实回报。
        """
        entry_op = {
            "message_id": f"m-{uuid.uuid4().hex[:10]}",
            "role": "operator",
            "text": question,
            "references": [],
            "created_at": int(time.time()),
        }
        entry_agent = {
            "message_id": str(body.get("consult_id") or f"m-{uuid.uuid4().hex[:10]}"),
            "role": "agent",
            "text": str(body.get("reply") or ""),
            "references": list(body.get("references") or []),
            "condition_acknowledged": str(body.get("condition_acknowledged") or ""),
            "dosage_form_options": list(body.get("dosage_form_options") or []),
            "created_at": int(time.time()),
        }

        def _degrade_to_memory() -> bool:
            history = list(getattr(session, "consult_history", None) or [])
            history.extend([entry_op, entry_agent])
            session.consult_history = history[-200:]
            return False

        stale_draft = context.get("draft")
        if not stale_draft:
            return _degrade_to_memory()
        if session.state_machine.current_state not in _AWAITING_STATES:
            # 弃用已生效：绝不重新创建草稿
            return _degrade_to_memory()

        # 与保存/弃用/事实确认共用草稿锁：把「重读→校验→合并消息/候选→写回」
        # 作为原子序列，防止交流写回用旧草稿覆盖刚确认的新事实。
        with _facade().draft_lock(session.profile_id, session.episode_id):
            fresh = fact_ledger_store.get_pending_draft(session.profile_id, session.episode_id)
            if not fresh:
                return _degrade_to_memory()
            replied_generation = context.get("generation_id")
            if replied_generation and fresh.get("generation_id") not in (None, replied_generation):
                # 期间方剂已换代（调整）：旧方案的回复不得写进新代次历史
                return _degrade_to_memory()

            consult_ctx = dict(fresh.get("consult_context") or {})
            messages = list(consult_ctx.get("messages") or [])
            messages.extend([entry_op, entry_agent])
            consult_ctx["messages"] = messages[-200:]
            consult_ctx["last_context_version"] = fresh.get("generation_id")
            fresh["consult_context"] = consult_ctx
            # 候选事实随草稿持久化（§6.3）：仅供操作者确认，绝不进入推理信封
            if candidates:
                existing_candidates = [
                    c for c in (fresh.get("candidate_facts") or []) if isinstance(c, dict)
                ]
                existing_keys = {(c.get("fact_key"), c.get("fact_val")) for c in existing_candidates}
                existing_candidates.extend(
                    c for c in candidates
                    if (c.get("fact_key"), c.get("fact_val")) not in existing_keys
                )
                fresh["candidate_facts"] = existing_candidates[-100:]
            fresh["saved_at"] = int(time.time())
            try:
                fact_ledger_store.save_pending_draft(session.profile_id, session.episode_id, fresh)
                return True
            except Exception:
                return _degrade_to_memory()
