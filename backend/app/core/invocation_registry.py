"""独立运行标识（invocation / run_id）的持久登记。

设计边界（ENG-OP-001）：

- `run_id` 是独立持久实体字段，必须是全局唯一 UUID 派生值，不得由
  `command_id` 末若干位派生；两个不同命令即使末位相同也不得碰撞。
- 一次已受理命令只登记一条记录；同命令重放复用原记录，不产生第二条。
- 只经公开 Adapter 写入与回读，不触碰 OpenViking 物理目录。
- 记录只承载运行身份与归属，不保存主诉、事实或模型输入。
"""

from typing import Any, Dict, Optional

from app.domain.feedback import canonical_json_rfc8785, sha256_hex
from app.storage.openviking_client import (
    OpenVikingError,
    OpenVikingUnavailable,
    ResourceAlreadyExists,
    ResourceNotFound,
)


class InvocationConflict(OpenVikingError):
    code = "invocation_conflict"


class InvocationStore:
    def __init__(self, client, uri):
        self.client = client
        self.uri = uri

    def _read(self, uri: str) -> Optional[Dict[str, Any]]:
        from app.storage.feedback_note_store import FeedbackNoteStore

        # 复用注记存储的严格 JSON 读取（重复键 / NaN / 非对象一律拒绝）。
        store = FeedbackNoteStore(self.client, self.uri)
        try:
            return store._read_object(uri)
        except ResourceNotFound:
            return None

    def read(self, run_id: str) -> Optional[Dict[str, Any]]:
        return self._read(self.uri.invocation(run_id))

    def find_by_command(self, command_id: str) -> Optional[Dict[str, Any]]:
        """按命令号回查唯一运行记录；用于重放对账，不用于新建。"""
        try:
            children = self.client.list_children_strict(self.uri.namespace("invocations"))
        except ResourceNotFound:
            return None
        except OpenVikingError as exc:
            raise OpenVikingUnavailable("运行记录目录无法枚举", code="dependency_unready") from exc
        matches: list[Dict[str, Any]] = []
        for item in children:
            uri = item.get("uri", "") if isinstance(item, dict) else ""
            if not uri.endswith(".json"):
                continue
            record = self._read(uri)
            if record is None:
                continue
            if record.get("command_id") == command_id:
                matches.append(record)
        if len(matches) > 1:
            raise InvocationConflict("同一命令存在多条运行记录", code="recovery_verification_required")
        return matches[0] if matches else None

    def record(self, *, run_id: str, command_id: str, session_id: Optional[str],
               workflow_id: str, profile_id: Optional[str], episode_id: Optional[str],
               encounter_type: str, created_at: int) -> Dict[str, Any]:
        """create-only 登记；同命令同 run_id 幂等，异载荷冲突。"""
        uri = self.uri.invocation(run_id)
        record = {
            "schema_version": "invocation.v1",
            "run_id": run_id,
            "command_id": command_id,
            "session_id": session_id,
            "workflow_id": workflow_id,
            "profile_id": profile_id,
            "episode_id": episode_id,
            "encounter_type": encounter_type,
            "created_at": created_at,
        }
        content = canonical_json_rfc8785(record)
        expected = sha256_hex(content)
        try:
            self.client.write_content(uri, content, mode="create", wait=False)
        except ResourceAlreadyExists:
            existing = self._read(uri)
            if existing is None:
                raise OpenVikingUnavailable("运行记录存在但不可读", code="dependency_unready", uri=uri)
            semantic = ["run_id", "command_id", "session_id", "workflow_id", "profile_id",
                        "episode_id", "encounter_type"]
            if any(existing.get(key) != record.get(key) for key in semantic):
                raise InvocationConflict("同一 run_id 已登记不同命令或归属", code="command_conflict")
            return existing
        verified = self._read(uri)
        if verified is None or sha256_hex(canonical_json_rfc8785(verified)) != expected:
            raise OpenVikingUnavailable("运行记录写入后公开回读不一致", code="dependency_unready", uri=uri)
        return verified


from app.storage.openviking_client import openviking_client  # noqa: E402
from app.storage.openviking_uri import openviking_uri  # noqa: E402

invocation_store = InvocationStore(openviking_client, openviking_uri)
