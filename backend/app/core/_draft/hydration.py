"""Draft session matching and session-scoped helpers."""

from typing import Any, Dict, Optional

from .receipts import PendingDraftOutcome, _RESTORE_ALLOWED_STATES, _draft_content_matches


# 幂等缓存上限（会话内）
_COMMAND_CACHE_CAP = 50


class DraftSessionMixin:
    @staticmethod
    def _command_cache(session) -> Dict[str, Dict[str, Any]]:
        cache = getattr(session, "draft_command_results", None)
        if cache is None:
            cache = {}
            session.draft_command_results = cache
        return cache

    def _remember(self, session, command_id: str, result: str, body: Dict[str, Any]) -> PendingDraftOutcome:
        """记录命令结果供幂等重放。

        只缓存**终局结果**：409 状态冲突 / 404 资源缺失是**瞬时**判定（页面刷新、
        版本校正后同一条命令可能合法），一旦缓存就会让操作者修正后仍拿到旧结论
        （2026-09-21 独立验证发现，低危）。
        """
        if result in ("accepted", "discarded", "validation_failed"):
            cache = self._command_cache(session)
            cache[command_id] = {"result": result, "body": dict(body)}
            if len(cache) > _COMMAND_CACHE_CAP:
                for stale_key in list(cache)[:-_COMMAND_CACHE_CAP]:
                    cache.pop(stale_key, None)
        return PendingDraftOutcome(result, body)

    @staticmethod
    def _session_matches_draft(session, draft: Dict[str, Any]) -> bool:
        """只比较保存/水合共用的业务投影，保留现场额外字段，不裁剪候选引用。"""
        sm = session.state_machine
        result = session.last_result
        if (
            not isinstance(result, dict)
            or any(getattr(session, key, None) != draft.get(key)
                   for key in ("workflow_id", "profile_id", "episode_id"))
            or sm.current_state not in _RESTORE_ALLOWED_STATES
            or sm.current_state.value != draft.get("awaiting_state")
            or sm.version != draft.get("state_version")
            or getattr(session, "generation_id", None) != draft.get("generation_id")
            or session.last_decision != draft.get("decision")
        ):
            return False
        # _ledger_ref 在 inference 内，必须连同未知候选/审核字段整包比较。
        inference = result.get("inference") or {}
        draft_inference = draft.get("inference") or {}
        if not isinstance(inference, dict) or not isinstance(draft_inference, dict):
            return False
        if (not _draft_content_matches(inference, draft_inference)
                or not _draft_content_matches(result.get("review") or {}, draft.get("review") or {})
                or not _draft_content_matches(
                    result.get("cpm_alternatives") or inference.get("cpm_alternatives") or [],
                    draft.get("cpm_alternatives") or draft_inference.get("cpm_alternatives") or [])
                or not _draft_content_matches(
                    result.get("context_envelope") or {}, draft.get("context_envelope") or {})):
            return False
        layers = result.get("fact_layers") or {}
        facts = draft.get("facts") or {}
        # 与 _build_draft 对齐：采集元数据不在 facts，candidate 固定为空，不比较未确认候选。
        defaults = {"observed": {}, "denied": {}, "unknown": {}, "unobserved": [], "candidate": []}
        if (not isinstance(layers, dict) or not isinstance(facts, dict)
                or set(facts) - set(defaults)
                or any(not _draft_content_matches(layers.get(key) or default, facts.get(key) or default)
                       for key, default in defaults.items() if key != "candidate")):
            return False
        # 原现场有这些字段时精确复核；旧水合形态未承载的字段不猜造。
        return all(_draft_content_matches(result[key], draft.get(key)) for key in (
            "generation_id", "awaiting_state", "review_status", "review_round", "decision"
        ) if key in result)

    def _scope_ready(self, session) -> bool:
        """作用域必须明确：默认占位 scope 不允许承载草稿（§8.3）。"""
        return (
            session.profile_id
            and session.episode_id
            and session.profile_id != "default_profile"
            and session.episode_id != "default_episode"
        )

    @staticmethod
    def _has_pending_result(
        session,
        existing: Optional[Dict[str, Any]],
        payload: Optional[Dict[str, Any]] = None,
    ) -> bool:
        result = getattr(session, "last_result", None) or {}
        if result.get("inference"):
            return True
        if bool((existing or {}).get("inference")):
            return True
        if payload:
            cur = payload.get("current_result") or {}
            if isinstance(cur, dict) and cur.get("inference"):
                return True
        return False

    @staticmethod
    def _scope_conflict(session, payload: Dict[str, Any]) -> Optional[PendingDraftOutcome]:
        """统一作用域守卫（SPEC §6.6）：save / restore / discard / delete 共用。

        延迟导入 orchestrator：``orchestrator`` 模块在初始化时会拉起 intake 链，
        pending_draft_service 又被 intake 链反向调用，顶层导入会形成循环。
        """
        from app.core.orchestrator import orchestrator

        conflict = orchestrator.check_scope(
            session,
            payload.get("profile_id"),
            payload.get("episode_id"),
            str(payload.get("command_id") or ""),
            str(payload.get("workflow_id") or ""),
        )
        if conflict is None:
            return None
        return PendingDraftOutcome(
            "state_conflict",
            {"message": conflict.message, "error": {"code": "scope_conflict"}},
        )

    def _session_of(self, payload: Dict[str, Any]):
        """按请求作用域取会话；默认占位 scope 一律拒绝（§8.3）。"""
        from app.core.orchestrator import orchestrator

        profile_id = payload.get("profile_id")
        episode_id = payload.get("episode_id")
        if (
            not profile_id
            or not episode_id
            or profile_id == "default_profile"
            or episode_id == "default_episode"
        ):
            return None
        return orchestrator.get_or_create_session(
            str(payload["workflow_id"]), profile_id, episode_id
        )
