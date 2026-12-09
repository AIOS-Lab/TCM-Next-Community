"""core.pending_draft_service

后端待确认方剂草稿服务（2026-09-21 工作台推演结果与待确认闭环 SPEC §4 / §3.3 / §3.4）。

职责与边界：
- 一个 ``episode_id`` 只保留一份活动待确认草稿；同一 episode 再次保存覆盖
  当前版本，不同 episode 互不覆盖（§3.4.1-3）。
- 草稿是**可 replace 的业务读模型**，经 ``fact_ledger_store``（OpenViking
  Adapter）读写，业务层不触碰 OpenViking 私有目录（ADR-005 受控写入）。
- 保存 / 弃用均携带 ``command_id``（幂等重放）与 ``expected_version`` /
  ``generation_id``（防陈旧覆盖，§4.4 / §8.2）。
- Sidecar 重启后，打开草稿时把会话**水合**回待终审态（状态机 ``restore_to``
  + ``last_result`` 重建），使继续终审、继续交流、弃用全部可用（§3.4.6）。
- 弃用只删除推理产物与草稿，**绝不删除**健康档案与已采集/已确认事实
  （§3.3.3；事实事件在不可变账本中，本服务不触碰事件）。

失败语义（§4.3，失败不假成功）：
- 409 state_conflict：版本 / 代次过期或状态已改变，绝不覆盖后端新版本；
- 404 not_found：档案、病程或当前推理不存在；
- 503 persistence_failed：后端未确认保存/删除成功；
- 422 validation_failed：请求结构不完整或作用域不一致。
"""

import copy
import hashlib
import json
import threading
import time
import uuid
from contextlib import contextmanager
from collections import OrderedDict
from typing import Any, Dict, List, Optional, Tuple

from app.domain import EncounterState, EncounterStateMachine
from app.domain.state_machine import StateTransitionError
from app.storage import PersistenceFailureError, fact_ledger_store
from app.write_lock import SIDECAR_WRITE_LOCK
from app.storage.fact_ledger_store import (
    DraftReadError,
    FactLedgerStore,
    draft_read_error_body,
)

from ._draft.hydration import DraftSessionMixin, _COMMAND_CACHE_CAP
from ._draft.operations import DraftOperationsMixin
from ._draft.ownership import (
    PendingDraftService as DraftOwnershipMixin,
    _facade_draft_lock,
    draft_lock,
)
from ._draft.receipts import (
    DRAFT_SCHEMA_VERSION,
    DRAFT_STATUS,
    INSPECT_SCHEMA_VERSION,
    RECEIPT_SCHEMA_VERSION,
    RESTORE_SCHEMA_VERSION,
    PendingDraftOutcome,
    _AWAITING_STATES,
    _RESTORE_ALLOWED_STATES,
    _RESTORE_PAYLOAD_KEYS,
    _derive_review_status,
    _draft_content_matches,
    _restore_payload_hash,
    _validate_payload,
    receipt_from_draft,
    receipt_is_valid,
    sealed_round_outcome,
)
from ._draft.replay_cache import (
    _RESTORE_CACHE_CAP,
    _RESTORE_CACHE_GUARD,
    _RESTORE_COMMAND_CACHE,
    _restore_cache_lookup,
    _restore_cache_store,
)


class PendingDraftService(DraftOperationsMixin, DraftSessionMixin, DraftOwnershipMixin):
    """待确认草稿服务（无状态；幂等缓存挂编排器会话）。"""

    def __init__(self, store: Optional[FactLedgerStore] = None):
        self.store = store or fact_ledger_store

    _draft_lock = staticmethod(_facade_draft_lock)

    # Kept here for the history candidate tests that extract these method bodies.
    @staticmethod
    def _is_pristine(session) -> bool:
        """会话是否处于可被水合的纯净初始态（唯一判定式，水合与显式恢复共用）。"""
        sm = session.state_machine
        return (
            sm.current_state is EncounterState.DRAFT
            and sm.version == 1
            and session.last_result is None
        )

    def _hydrate_session(self, session, draft: Dict[str, Any]) -> bool:
        """重启后把纯净会话水合回草稿记载的待终审态（§3.4.6）。

        只在会话处于纯净初始态（DRAFT / v1 / 无结果）时执行，绝不覆盖
        一个已经在活的会话。水合后 ``expected_version`` 以草稿
        ``state_version`` 为准，与前端 confirmMeta 口径一致。

        返回**是否真的水合成功**（合同 §3.4「成功判定式」）：非纯净、状态不符、
        或 ``restore_to`` 拒绝该目标态（例如草稿记录审核中 ``REVIEW_1``）都返回
        ``False``。调用方不得把 False 当作成功，更不得回 ``hydrated: true``。
        """
        sm = session.state_machine
        if not self._is_pristine(session):
            return False
        status = draft.get("status")
        if status != DRAFT_STATUS:
            return False
        try:
            state = EncounterState(
                draft.get("awaiting_state") or EncounterState.AWAITING_OPERATOR_CONFIRMATION.value
            )
        except ValueError:
            state = EncounterState.AWAITING_OPERATOR_CONFIRMATION
        if state not in _AWAITING_STATES:
            state = EncounterState.AWAITING_OPERATOR_CONFIRMATION
        try:
            sm.restore_to(state, int(draft.get("state_version") or 1))
        except StateTransitionError:
            # 目标态被状态机安全策略拒绝（例如草稿记录审核中 REVIEW_1/REVIEW_2）。
            # 绝不静默当成功：调用方必须据此如实失败，不得报 hydrated:true。
            return False
        session.last_result = {
            "inference": draft.get("inference") or {},
            "cpm_alternatives": draft.get("cpm_alternatives", (draft.get("inference") or {}).get("cpm_alternatives") or []),
            "cpm_status": draft.get("cpm_status") or (draft.get("inference") or {}).get("cpm_status"),
            "review": draft.get("review") or {},
            "fact_source": "ledger",
            "awaiting_state": state.value,
            "fact_layers": {
                "observed": (draft.get("facts") or {}).get("observed") or {},
                "denied": (draft.get("facts") or {}).get("denied") or {},
                "unknown": (draft.get("facts") or {}).get("unknown") or {},
                "unobserved": (draft.get("facts") or {}).get("unobserved") or [],
                **({"intake_capture": draft["intake_capture"]} if draft.get("intake_capture") else {}),
            },
            **({"analysis_input": draft["analysis_input"]} if draft.get("analysis_input") else {}),
            "context_envelope": draft.get("context_envelope") or {},
        }
        session.last_decision = draft.get("decision")
        session.generation_id = draft.get("generation_id")
        return True


pending_draft_service = PendingDraftService()
