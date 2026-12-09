"""复诊正式接诊的持久受理与病程唯一占用声明。

本模块只做两件事，且都在创建任何病程容器、调用任何模型之前完成：

1. 把已完整核验的冻结命令写成 create-only 的持久受理存根（同命令幂等，
   异载荷 409）；
2. 以 ``(profile_id, episode_id)`` 为键写入 create-only 的唯一占用声明，
   绑定 workflow / session / command；其他命令占用同一预留 ID 返回 409。

两者都经公开 Adapter 写入并公开回读核验，不保存临时原话，不生成模型输入。
"""

from typing import Any, Dict, Optional

from app.domain.feedback import (
    EpisodeClaimModel,
    FollowUpAdmissionModel,
    canonical_json_rfc8785,
    sha256_hex,
)
from app.storage.openviking_client import (
    OpenVikingError,
    OpenVikingUnavailable,
    ResourceAlreadyExists,
    ResourceNotFound,
)
from app.write_lock import serialized_write


class AdmissionConflict(OpenVikingError):
    """同一预留病程已被其他命令或工作流占用。"""


class FollowUpAdmissionStore:
    def __init__(self, client, uri):
        self.client = client
        self.uri = uri

    # ---------------- 内部 ----------------

    def _read(self, uri: str) -> Optional[Dict[str, Any]]:
        # 复用注记存储的严格 JSON 读取（重复键 / NaN / 非对象一律拒绝）。
        from app.storage.feedback_note_store import FeedbackNoteStore

        store = FeedbackNoteStore(self.client, self.uri)
        try:
            return store._read_object(uri)
        except ResourceNotFound:
            return None

    def _create_verified(self, uri: str, record: Dict[str, Any]) -> Dict[str, Any]:
        content = canonical_json_rfc8785(record)
        expected = sha256_hex(content)
        try:
            self.client.write_content(uri, content, mode="create", wait=False)
        except ResourceAlreadyExists:
            existing = self._read(uri)
            if existing is None:
                raise OpenVikingUnavailable(
                    "受理存根存在但不可读", code="dependency_unready", uri=uri
                )
            return {"result": "existing", "record": existing, "uri": uri}
        verified = self._read(uri)
        if verified is None or sha256_hex(canonical_json_rfc8785(verified)) != expected:
            raise OpenVikingUnavailable(
                "受理存根写入后公开回读不一致", code="dependency_unready", uri=uri
            )
        return {"result": "created", "record": verified, "uri": uri}

    # ---------------- 受理存根 ----------------

    @serialized_write
    def admit(self, command_id: str, session_id: str, profile_id: str, episode_id: str,
              workflow_id: str, frozen_ref: Dict[str, Any], request_hash: str,
              created_at: int, *, source_revision: Optional[Dict[str, Any]],
              recovery_binding: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        uri = self.uri.follow_up_admission(command_id)
        record = FollowUpAdmissionModel.model_validate({
            "schema_version": "follow_up_admission.v1",
            "command_id": command_id,
            "session_id": session_id,
            "profile_id": profile_id,
            "episode_id": episode_id,
            "workflow_id": workflow_id,
            "frozen_input_ref": frozen_ref,
            "source_revision": source_revision,
            "request_hash": request_hash,
            "created_at": created_at,
            "status": "admitted",
        }).model_dump(mode="json")
        if recovery_binding is not None:
            record["recovery_binding"] = recovery_binding
        outcome = self._create_verified(uri, record)
        if outcome["result"] == "existing":
            existing = outcome["record"]
            if "source_revision" not in existing:
                raise AdmissionConflict("旧受理记录缺少来源基准，须核验", code="recovery_verification_required", uri=uri)
            if existing.get("recovery_binding") != record.get("recovery_binding"):
                raise AdmissionConflict("同命令受理身份或完整冻结输入不一致", code="command_conflict", uri=uri)
            # 排除易变时间戳 created_at，仅比对业务语义字段，支持跨毫秒安全幂等重放 (消解 D07)
            sem_fields = ["command_id", "session_id", "profile_id", "episode_id", "workflow_id", "frozen_input_ref", "source_revision", "request_hash", "status"]
            if any(existing.get(k) != record.get(k) for k in sem_fields):
                raise AdmissionConflict("同命令已受理不同载荷", code="command_conflict", uri=uri)
            return {"result": "idempotent_replay", "record": existing, "uri": uri}
        return {"result": "admitted", "record": outcome["record"], "uri": uri}

    def read_admission(self, command_id: str) -> Optional[Dict[str, Any]]:
        """仅经公开 Adapter 读取，不创建或修补受理记录。"""
        return self._read(self.uri.follow_up_admission(command_id))

    def read_terminal(self, command_id: str) -> Optional[Dict[str, Any]]:
        current = self._read(self.uri.follow_up_terminal(command_id))
        if current is not None:
            return current
        # 兼容旧版复合后缀回执；严格读取，非精确 404 的错误继续抛出。
        return self._read(self.uri.follow_up_admission(command_id) + ".terminal")

    @serialized_write
    def save_terminal(self, command_id: str, admission: Dict[str, Any],
                      response_status: int, response_body: Dict[str, Any]) -> None:
        record = {"schema_version": "follow_up_terminal.v1", "command_id": command_id,
                  "admission_sha256": sha256_hex(canonical_json_rfc8785(admission)),
                  "response_status": response_status, "response_body": response_body,
                  "response_sha256": sha256_hex(canonical_json_rfc8785({
                      "status": response_status, "body": response_body}))}
        outcome = self._create_verified(self.uri.follow_up_terminal(command_id), record)
        if outcome["record"] != record:
            raise AdmissionConflict("完成响应与已固定结果冲突", code="command_conflict")

    # ---------------- 唯一占用 ----------------

    @serialized_write
    def claim_episode(self, profile_id: str, episode_id: str, workflow_id: str,
                      session_id: str, command_id: str, created_at: int) -> Dict[str, Any]:
        uri = self.uri.episode_claim(profile_id, episode_id)
        record = EpisodeClaimModel.model_validate({
            "schema_version": "episode_claim.v1",
            "profile_id": profile_id,
            "episode_id": episode_id,
            "workflow_id": workflow_id,
            "session_id": session_id,
            "command_id": command_id,
            "created_at": created_at,
        }).model_dump(mode="json")
        outcome = self._create_verified(uri, record)
        if outcome["result"] == "existing":
            existing = outcome["record"]
            if (existing.get("profile_id") != profile_id
                    or existing.get("episode_id") != episode_id):
                raise AdmissionConflict("病程占用声明作用域不一致", code="episode_id_conflict", uri=uri)
            if (existing.get("workflow_id") == workflow_id
                    and existing.get("session_id") == session_id
                    and existing.get("command_id") == command_id):
                return {"result": "idempotent_replay", "record": existing, "uri": uri}
            raise AdmissionConflict("预留病程已被其他工作流占用", code="episode_id_conflict", uri=uri)
        return {"result": "claimed", "record": outcome["record"], "uri": uri}


from app.storage.openviking_client import openviking_client
from app.storage.openviking_uri import openviking_uri

follow_up_admission_store = FollowUpAdmissionStore(openviking_client, openviking_uri)

