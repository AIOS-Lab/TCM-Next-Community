import re
import uuid
from typing import Any, Dict, Optional

from app.domain.enums import EncounterState
from app.domain.feedback import canonical_json_rfc8785, sha256_hex
from app.storage.local_document_store import StorageError, ResourceAlreadyExists, ResourceNotFound
from app.storage.local_document_store import InvalidIdentifierError, validate_id
from app.storage.profile_barrier import strict_json
from app.write_lock import serialized_write


class InvalidationError(ValueError):
    def __init__(self, code: str, message: str, status_code: int = 409):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def _request_hash(payload: Dict[str, Any]) -> str:
    return sha256_hex(canonical_json_rfc8785({key: value for key, value in payload.items() if key != "command_id"}))


class AnalysisInvalidationService:
    def __init__(self, client=None, uri=None):
        from app.storage.local_document_store import local_document_client
        from app.storage.local_document_store import local_uri
        self.client = client or local_document_client
        self.uri = uri or local_uri

    def _scope(self, payload: Dict[str, Any]) -> Dict[str, str]:
        return {key: str(payload[key]) for key in ("profile_id", "episode_id", "workflow_id")}

    def _validate(self, payload: Dict[str, Any]) -> None:
        required = {"command_id", "workflow_id", "profile_id", "episode_id", "target_reasoning_version", "target_review_version", "input_snapshot_id"}
        if not isinstance(payload, dict) or set(payload) != required:
            raise InvalidationError("invalid_request", "作废请求字段结构非法", 422)
        if any(not isinstance(payload[key], str) or not payload[key].strip() for key in ("command_id", "workflow_id", "profile_id", "episode_id", "input_snapshot_id")):
            raise InvalidationError("invalid_request", "作废请求标识非法", 422)
        try:
            parsed = uuid.UUID(payload["input_snapshot_id"])
        except (ValueError, AttributeError):
            raise InvalidationError("invalid_request", "input_snapshot_id 必须为 UUID", 422) from None
        if str(parsed) != payload["input_snapshot_id"]:
            raise InvalidationError("invalid_request", "input_snapshot_id 必须为规范 UUID", 422)
        try:
            for key in ("command_id", "workflow_id", "profile_id", "episode_id"):
                validate_id(payload[key], key)
        except InvalidIdentifierError as exc:
            raise InvalidationError("invalid_request", "作废请求标识非法", 422) from exc
        if payload["profile_id"] == "default_profile" or payload["episode_id"] == "default_episode":
            raise InvalidationError("invalid_request", "作废请求必须指向实际接诊作用域", 422)
        if any(type(payload[key]) is not int or payload[key] < 1
               for key in ("target_reasoning_version", "target_review_version")):
            raise InvalidationError("invalid_request", "目标版本必须为正整数", 422)

    def _record(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "schema_version": "analysis_invalidation.v1",
            "scope": self._scope(payload),
            "input_snapshot_id": payload["input_snapshot_id"],
            "reasoning_version": payload["target_reasoning_version"],
            "review_version": payload["target_review_version"],
            "command_id": payload["command_id"],
            "request_hash": _request_hash(payload),
            "state": "invalidated",
        }

    def _read_uri(self, uri: str) -> Optional[Dict[str, Any]]:
        try:
            raw = self.client.read_content(uri)
        except ResourceNotFound:
            return None
        except StorageError as exc:
            raise InvalidationError("invalidation_verification_required", "作废状态不可核验", 503) from exc
        try:
            record = strict_json(raw)
            fields = {"schema_version", "scope", "input_snapshot_id", "reasoning_version", "review_version",
                      "command_id", "request_hash", "state"}
            if (not isinstance(record, dict) or set(record) != fields
                    or record["schema_version"] != "analysis_invalidation.v1" or record["state"] != "invalidated"
                    or not isinstance(record["scope"], dict)
                    or set(record["scope"]) != {"profile_id", "episode_id", "workflow_id"}):
                raise ValueError("作废记录结构非法")
            payload = {**record["scope"], "command_id": record["command_id"],
                       "input_snapshot_id": record["input_snapshot_id"],
                       "target_reasoning_version": record["reasoning_version"],
                       "target_review_version": record["review_version"]}
            self._validate(payload)
            if (record["request_hash"] != _request_hash(payload)
                    or uri != self.uri.analysis_invalidation(payload["profile_id"], payload["episode_id"],
                                                             payload["input_snapshot_id"])):
                raise ValueError("作废记录摘要或路径不匹配")
        except (ValueError, TypeError) as exc:
            raise InvalidationError("invalidation_verification_required", "作废记录损坏或不一致", 503) from exc
        return record

    def read(self, input_snapshot_id: str, profile_id: str, episode_id: str, workflow_id: str) -> Optional[Dict[str, Any]]:
        uri = self.uri.analysis_invalidation(profile_id, episode_id, input_snapshot_id)
        record = self._read_uri(uri)
        if record is not None and record.get("scope") != {"profile_id": profile_id, "episode_id": episode_id, "workflow_id": workflow_id}:
            raise InvalidationError("invalidation_verification_required", "作废记录作用域不一致", 503)
        return record

    @serialized_write
    def invalidate(self, payload: Dict[str, Any], *, principal_id: str, sessions) -> Dict[str, str]:
        from app.core.confirm_stage_service import ConfirmStageError, read_confirm_occupancy, check_round_sealed
        from app.storage.fact_ledger_store import DraftReadError
        from app.storage.profile_barrier import assert_profile_available

        if not principal_id:
            raise InvalidationError("authentication_required", "可信主体不可证明", 401)
        self._validate(payload)
        scope = self._scope(payload)
        session = sessions.get(scope["workflow_id"])
        if session is not None:
            if any(getattr(session, key) != value for key, value in scope.items()):
                raise InvalidationError("stale_analysis_input", "当前会话作用域不匹配")
            if getattr(session, "principal_id", principal_id) != principal_id:
                raise InvalidationError("forbidden", "当前主体无权修改该接诊", 403)
        try:
            if check_round_sealed(**scope):
                raise InvalidationError("ENCOUNTER_ALREADY_SEALED", "该分析已归档，无法修改", 409)
            assert_profile_available(scope["profile_id"])
            existing = self.read(payload["input_snapshot_id"], **scope)
            record = self._record(payload)
            if existing is not None:
                if existing == record:
                    return {"result": "invalidated", "input_snapshot_id": payload["input_snapshot_id"]}
                raise InvalidationError("idempotency_conflict", "同一冻结输入已有不同作废命令")
            stage_commands, event_commands = read_confirm_occupancy(**scope)
            if stage_commands or event_commands:
                raise InvalidationError("stale_analysis_input", "终审已占用")
            self._verify_candidate(session, scope, payload)
        except (ConfirmStageError, DraftReadError) as exc:
            raise InvalidationError("invalidation_verification_required", "终审占用或候选草稿不可核验", 503) from exc
        except StorageError as exc:
            if exc.code in {"profile_deleted", "deleting"}:
                raise InvalidationError("stale_analysis_input", "档案已删除或正在删除") from exc
            raise InvalidationError("invalidation_verification_required", "终审占用或候选状态不可核验", 503) from exc
        return self._create(record)

    def _create(self, record: Dict[str, Any]) -> Dict[str, str]:
        input_snapshot_id = record["input_snapshot_id"]
        scope = record["scope"]
        uri = self.uri.analysis_invalidation(scope["profile_id"], scope["episode_id"], input_snapshot_id)
        try:
            self.client.write_content(uri, canonical_json_rfc8785(record), mode="create", wait=False)
        except ResourceAlreadyExists:
            existing = self.read(input_snapshot_id, **scope)
            if existing is None:
                raise InvalidationError("invalidation_verification_required", "已存在的作废记录无法回读", 503)
            if existing == record:
                return {"result": "invalidated", "input_snapshot_id": input_snapshot_id}
            raise InvalidationError("idempotency_conflict", "同一冻结输入已有不同作废命令")
        except StorageError as exc:
            raise InvalidationError("invalidation_verification_required", "作废写入未确认", 503) from exc
        verified = self._read_uri(uri)
        if verified != record:
            raise InvalidationError("invalidation_verification_required", "作废写入回读不一致", 503)
        return {"result": "invalidated", "input_snapshot_id": input_snapshot_id}

    def _verify_candidate(self, session, scope, payload):
        from app.core.episode_history_service import episode_history_service
        from app.core.pending_draft_service import DRAFT_SCHEMA_VERSION, DRAFT_STATUS
        from app.storage import fact_ledger_store

        awaiting = {EncounterState.AWAITING_OPERATOR_CONFIRMATION, EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION}
        if session is not None and session.state_machine.current_state in awaiting:
            candidate = session.last_result or {}
            generation_id = session.generation_id
        elif session is None or session.state_machine.current_state is EncounterState.DRAFT:
            candidate = fact_ledger_store.get_pending_draft(scope["profile_id"], scope["episode_id"])
            if not candidate or any(candidate.get(key) != value for key, value in scope.items()):
                raise InvalidationError("stale_analysis_input", "候选目标不匹配")
            if (candidate.get("schema_version") != DRAFT_SCHEMA_VERSION or candidate.get("status") != DRAFT_STATUS
                    or candidate.get("awaiting_state") not in {state.value for state in awaiting}):
                raise InvalidationError("invalidation_verification_required", "候选草稿不可核验", 503)
            generation_id = candidate.get("generation_id")
        else:
            # 运行中、已结案等均不得回退到旧持久草稿。
            raise InvalidationError("stale_analysis_input", "当前接诊不具备可作废候选")

        candidate_input = candidate.get("analysis_input")
        if not isinstance(candidate_input, dict) or candidate_input.get("input_snapshot_id") != payload["input_snapshot_id"]:
            raise InvalidationError("stale_analysis_input", "候选冻结输入不匹配")
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", str(candidate_input.get("input_digest", ""))):
            raise InvalidationError("invalidation_verification_required", "候选冻结摘要不可核验", 503)
        inference = candidate.get("inference") or {}
        ref = inference.get("_ledger_ref") if isinstance(inference, dict) else None
        if not isinstance(ref, dict) or not generation_id or ref.get("generation_id") != generation_id:
            raise InvalidationError("invalidation_verification_required", "候选归档关联不可核验", 503)
        if (ref.get("reasoning_round") != payload["target_reasoning_version"]
                or ref.get("review_version") != payload["target_review_version"]):
            raise InvalidationError("stale_analysis_input", "候选推理或审核版本不匹配")
        resolved = episode_history_service.resolve_candidate(**scope, ref=ref)
        if (not resolved or candidate.get("review") != resolved[1]
                or {key: value for key, value in inference.items()
                    if key not in {"_ledger_ref", "cpm_alternatives", "cpm_status", "cpm_blocked_reason"}} != resolved[0]):
            raise InvalidationError("invalidation_verification_required", "候选内容与归档关联不一致", 503)

    def find_for_candidate(self, scope: Dict[str, str], reasoning_version: int, review_version: int) -> Optional[Dict[str, Any]]:
        directory = f"{self.uri.episode_dir(scope['profile_id'], scope['episode_id'])}/analysis-invalidations"
        try:
            children = self.client.list_children_strict(directory)
        except ResourceNotFound:
            return None
        except StorageError as exc:
            raise InvalidationError("invalidation_verification_required", "作废记录枚举失败", 503) from exc
        for child in children:
            uri = child.get("uri") if isinstance(child, dict) else None
            if not isinstance(uri, str):
                raise InvalidationError("invalidation_verification_required", "作废目录条目非法", 503)
            record = self._read_uri(uri)
            if record and record.get("scope") == scope and record.get("reasoning_version") == reasoning_version and record.get("review_version") == review_version:
                return record
        return None


analysis_invalidation_service = AnalysisInvalidationService()
