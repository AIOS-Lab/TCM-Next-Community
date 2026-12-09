"""Draft ownership checks and the shared write lock."""

import copy
import sys
from contextlib import contextmanager
from typing import Any, Dict, Optional, Tuple

from app.storage.fact_ledger_store import DraftReadError, draft_read_error_body
from app.write_lock import SIDECAR_WRITE_LOCK

from .receipts import PendingDraftOutcome


# 草稿及终审共用同一可重入锁，避免全局写锁与病程锁的逆序死锁。
# 该锁只保护本 sidecar 进程，不能阻止其他进程或 OV 客户端并发写入。
@contextmanager
def draft_lock(profile_id: str, episode_id: str):
    from app.storage import local_document_client, local_uri
    from app.storage.profile_barrier import storage_exclusive, assert_writable
    with SIDECAR_WRITE_LOCK, storage_exclusive(local_document_client, local_uri.user_root):
        assert_writable(local_document_client, local_uri.user_root, profile_id)
        yield


def _facade_draft_lock(profile_id: str, episode_id: str):
    # Resolve the facade patch seam without importing the facade.
    facade = sys.modules.get("app.core.pending_draft_service")
    return getattr(facade, "draft_lock", draft_lock)(profile_id, episode_id)


# The ownership isolation test extracts this class by name.
class PendingDraftService:
    """Ownership mixin for the public PendingDraftService."""

    def _project_generation_time(self, draft: Dict[str, Any]) -> Dict[str, Any]:
        """仅从当前代次的同作用域推理完成事件投影时间，绝不信任旧投影。"""
        from app.core.episode_history_service import EpisodeHistoryService
        from app.domain.enums import EventType
        from app.storage.local_document_store import validate_id

        projected = copy.deepcopy(draft)
        projected["recommendation_generated_at"] = None
        inference = draft.get("inference")
        ref = inference.get("_ledger_ref") if isinstance(inference, dict) else None
        if not isinstance(ref, dict) or not draft.get("generation_id") or ref.get("generation_id") != draft.get("generation_id"):
            return projected
        try:
            profile, episode, workflow = (draft.get(k) for k in ("profile_id", "episode_id", "workflow_id"))
            for name, value in (("profile_id", profile), ("episode_id", episode), ("workflow_id", workflow),
                                ("generation_id", ref.get("generation_id")), ("run_id", ref.get("run_id"))):
                validate_id(value, name)
            if ref["generation_id"] == "gen-legacy" or ref.get("reasoning_record_uri") != self.store.uri.reasoning(profile, episode, ref["run_id"]):
                return projected
        except (ValueError, TypeError, KeyError):
            return projected
        events = EpisodeHistoryService(ledger_store=self.store).get_events_strict(profile, episode, missing_directory_is_empty=True)
        matches = [e for e in events if e.workflow_id == workflow and e.event_type == EventType.INFERENCE_COMPLETED
                   and e.payload.get("record_uri") == ref["reasoning_record_uri"]
                   and e.reasoning_round == ref.get("reasoning_round")
                   and e.payload.get("round") == ref.get("reasoning_round")]
        if len(matches) == 1:
            projected["recommendation_generated_at"] = int(matches[0].recorded_at // 1000)
        return projected

    def delete_owned(
        self, profile_id: str, episode_id: str, workflow_id: str,
        generation_id: Optional[str] = None, draft_id: Optional[str] = None,
    ) -> str:
        """锁内核验归属后删除；返回 deleted、absent 或 conflict。"""
        with getattr(self, "_draft_lock", draft_lock)(profile_id, episode_id):
            draft = self.store.get_pending_draft(profile_id, episode_id)
            if draft is None:
                return "absent"
            valid = lambda value: isinstance(value, str) and bool(value.strip())
            if (not valid(workflow_id) or draft.get("workflow_id") != workflow_id
                    or not (valid(generation_id) or valid(draft_id))
                    or (generation_id is not None and (not valid(generation_id) or draft.get("generation_id") != generation_id))
                    or (draft_id is not None and (not valid(draft_id) or draft.get("draft_id") != draft_id))):
                return "conflict"
            self.store.delete_pending_draft(profile_id, episode_id)
            return "deleted"

    def delete_for_confirm_stage(
        self, profile_id: str, episode_id: str, workflow_id: str,
        generation_id: Optional[str] = None, draft_id: Optional[str] = None,
    ) -> str:
        """E8 清理：拒绝归档没有 accepted_candidate_ref 时，从草稿本身取得归属证明。

        reject 场景阶段凭证不含候选引用，不能因此把草稿永久标为待清理，也不能
        退回无归属校验的按病程删除。草稿不存在视为已清理；归属不符、身份不明
        或身份不明一律 conflict；公开读取异常由调用方按持久化失败保留 pending_cleanup。
        """
        with getattr(self, "_draft_lock", draft_lock)(profile_id, episode_id):
            if not generation_id and not draft_id:
                draft = self.store.get_pending_draft(profile_id, episode_id)
                if draft is None:
                    return "absent"
                if draft.get("workflow_id") != workflow_id:
                    return "conflict"
                generation_id = draft.get("generation_id")
                draft_id = draft.get("draft_id")
            return self.delete_owned(profile_id, episode_id, workflow_id,
                                     generation_id, draft_id)

    def _read_draft(
        self, profile_id: str, episode_id: str
    ) -> Tuple[Optional[Dict[str, Any]], Optional[PendingDraftOutcome]]:
        """严格读取草稿：``None`` 才表示无草稿；读失败转成明确 503，不得当无草稿。"""
        try:
            return self.store.get_pending_draft(profile_id, episode_id), None
        except DraftReadError as e:
            return None, PendingDraftOutcome(
                "persistence_failed", draft_read_error_body(e)
            )
