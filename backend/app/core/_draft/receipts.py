"""Draft receipt projection, hashing, and shared outcomes."""

import hashlib
import json
from typing import Any, Dict, List, Optional, Tuple

from app.domain import EncounterState


DRAFT_SCHEMA_VERSION = "pending_prescription_draft.v1"
DRAFT_STATUS = "awaiting_operator_confirmation"

# P3 新增响应体 Schema 标识（只用于 HTTP，不落盘、不进快照）
INSPECT_SCHEMA_VERSION = "draft_inspect.v1"
RESTORE_SCHEMA_VERSION = "draft_restore.v1"
RECEIPT_SCHEMA_VERSION = "draft_receipt.v1"


# 显式恢复请求的 7 个固定键（未知字段 422；hash 只覆盖这 7 个键）
_RESTORE_PAYLOAD_KEYS = (
    "command_id",
    "profile_id",
    "episode_id",
    "workflow_id",
    "expected_draft_id",
    "expected_state_version",
    "expected_generation_id",
)


def receipt_from_draft(
    draft: Dict[str, Any], profile_id: str, episode_id: str
) -> Dict[str, Any]:
    """由草稿对象投影回执（inspect / restore_explicit / save 三处共用，保证同构）。

    receipt 逐字段取自草稿对象，**不得**由会话状态推导；``scope.profile_id`` /
    ``scope.episode_id`` 取请求参数（已由 store 层核对与对象一致），
    ``scope.workflow_id`` 取草稿内记录（旧草稿可能缺失，故类型为 ``str | None``）。
    """
    return {
        "schema_version": RECEIPT_SCHEMA_VERSION,
        "draft_id": draft.get("draft_id") or "",
        "state_version": draft.get("state_version") if isinstance(draft.get("state_version"), int) else 0,
        "generation_id": draft.get("generation_id"),
        "saved_at": draft.get("saved_at") or 0,
        "recommendation_generated_at": draft.get("recommendation_generated_at"),
        "status": draft.get("status") or "",
        "awaiting_state": draft.get("awaiting_state") or "",
        "review_status": draft.get("review_status") or "pending",
        "scope": {
            "profile_id": profile_id,
            "episode_id": episode_id,
            "workflow_id": draft.get("workflow_id"),
        },
    }


def receipt_is_valid(receipt: Dict[str, Any]) -> bool:
    """回执有效性：缺 draft_id 或 state_version < 1 的旧草稿不可恢复（§3.2）。"""
    state_version = receipt.get("state_version")
    return bool(receipt.get("draft_id")) and isinstance(state_version, int) and state_version >= 1


def _draft_content_matches(left: Any, right: Any) -> bool:
    """逐层精确比较 JSON 内容，不能把 False/0 或整数/小数视为同一事实。"""
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(
            _draft_content_matches(value, right[key]) for key, value in left.items()
        )
    if isinstance(left, list):
        return len(left) == len(right) and all(
            _draft_content_matches(a, b) for a, b in zip(left, right)
        )
    return left == right


def _restore_payload_hash(payload: Dict[str, Any]) -> str:
    """只对 7 个固定键取稳定 hash，用于识别「同命令异载荷」。"""
    projection = {key: payload.get(key) for key in _RESTORE_PAYLOAD_KEYS}
    canonical = json.dumps(
        projection, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

# 允许保存草稿的状态集。
# 两类待终审态之外，审核进行中或审核失败（REVIEW_1 / REVIEW_2）同样允许保存：
# 已有有效分析仍是草稿，审核失败不取消草稿身份（2026-09-29 三态定案 §2.3）。
_AWAITING_STATES = {
    EncounterState.AWAITING_OPERATOR_CONFIRMATION,
    EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION,
    EncounterState.REVIEW_1,
    EncounterState.REVIEW_2,
}

# `restore_to` 出于安全只允许置位这两个待确认态（审核中间态不得静态置位，
# 否则等于伪造一段从未发生的审核流转）。保存成功后的版本同步据此分流。
_RESTORE_ALLOWED_STATES = {
    EncounterState.AWAITING_OPERATOR_CONFIRMATION,
    EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION,
}


class PendingDraftOutcome:
    """草稿操作结论：业务 result + 传输状态码 + 响应体。"""

    # result → HTTP 状态码（§4.3 失败分类）
    HTTP_STATUS = {
        "accepted": 200,
        "idempotent_replay": 200,
        "discarded": 200,
        "confirmed": 200,
        "restored": 200,
        "inspected": 200,
        "no_active_draft": 200,
        "state_conflict": 409,
        "command_conflict": 409,
        "not_found": 404,
        "validation_failed": 422,
        "persistence_failed": 503,
    }

    def __init__(self, result: str, body: Dict[str, Any], http_status: Optional[int] = None):
        self.result = result
        self.body = body
        self.http_status = http_status or self.HTTP_STATUS.get(result, 200)

    def to_response(self) -> Tuple[int, Dict[str, Any]]:
        payload = dict(self.body)
        payload["result"] = self.result
        return self.http_status, payload


def _derive_review_status(result: Dict[str, Any]) -> str:
    """由服务端当前结果推导审核状态（§2.2 / §2.3.7）。

    - 审核出现错误 → failed（已有分析仍是草稿，可补审核）；
    - 审核席判定硬门 → blocked（不是急停终态，但禁止接受归档）；
    - 已取得审核结论 → completed；
    - 其余 → pending（审核未完成）。
    """
    if result.get("review_error"):
        return "failed"
    review = result.get("review") or {}
    decision = review.get("decision") or result.get("decision")
    if review.get("review_action") == "hard_stop" or decision == "hard_stop":
        return "blocked"
    if review or decision:
        return "completed"
    return "pending"


def _validate_payload(payload: Dict[str, Any], *, require_version: bool) -> List[str]:
    """请求体校验：缺字段一律列出，绝不静默兜底。"""
    violations: List[str] = []
    for field in ("command_id", "workflow_id", "profile_id", "episode_id"):
        value = payload.get(field)
        if not value or not str(value).strip():
            violations.append(f"缺少 {field}（必填）")
    if require_version:
        if payload.get("expected_version") is None:
            violations.append("缺少 expected_version（防陈旧覆盖必填）")
        elif not isinstance(payload.get("expected_version"), int):
            violations.append("expected_version 必须是整数")
        if not payload.get("expected_state"):
            violations.append("缺少 expected_state（必填）")
    return violations


def sealed_round_outcome(profile_id: str, episode_id: str, workflow_id: str, store):
    from app.core.confirm_stage_service import ConfirmStageError, check_round_sealed

    try:
        if check_round_sealed(profile_id, episode_id, workflow_id, ledger=store):
            return PendingDraftOutcome("ENCOUNTER_ALREADY_SEALED", {
                "code": "ENCOUNTER_ALREADY_SEALED", "message": "本轮分析已归档，仅可查看",
            }, 409)
    except ConfirmStageError:
        return PendingDraftOutcome("persistence_failed", {
            "code": "confirm_stage_corrupt", "message": "暂时无法核对归档状态，请重试",
        }, 503)
    return None
