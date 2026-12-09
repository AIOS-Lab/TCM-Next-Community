"""Command replay journal and session lifecycle."""

import json
import logging
import sys
from typing import TYPE_CHECKING, Any, Dict, Optional

from app.domain import CommandResponse, CommandStatus
from app.storage.openviking_client import OpenVikingError
from app.storage.profile_barrier import assert_profile_available, storage_exclusive
from app.storage.deletion_local import atomic_bytes

if TYPE_CHECKING:
    from .session_events import OrchestratorSession


logger = logging.getLogger("app.core.orchestrator")


def _wf(name, default):
    """Resolve facade patch seams without importing the facade."""
    return getattr(sys.modules.get("app.core.orchestrator"), name, default)


class JournalMixin:
    # 只落库「成功终局与可重放的已完成结果」（SPEC §6.1：不缓存可恢复失败为永久终局）。
    # 下列都是**可恢复失败**：写进重放索引等于把「可重试」固化成「已终局」——
    # 同一 command_id 重试会被幂等重放成旧失败，流程永不恢复。
    # - persistence_failed：存储不可用，重试即可继续；
    # - validation_failed / rejected：请求体本身不合法，修正后同键可重发；
    # - state_conflict：版本/状态瞬时判定，页面校正后同键可能合法；
    # - model_failed：席位故障，恢复后同键必须能重跑（不得重放旧失败）。
    _PERSISTABLE_RESULTS = frozenset({
        CommandStatus.ACCEPTED,
        CommandStatus.IDEMPOTENT_REPLAY,
    })

    def _persist_command(self, session: "OrchestratorSession", command_id: str, resp: CommandResponse) -> None:
        """记录并持久化已处理命令（可恢复失败不入重放索引）。"""
        if resp.result not in self._PERSISTABLE_RESULTS:
            return
        from app.storage import openviking_client, openviking_uri
        with storage_exclusive(openviking_client, openviking_uri.user_root):
            _wf("assert_profile_available", assert_profile_available)(session.profile_id)
            self._persisted_commands.clear(); self._command_owners.clear(); self._journal_values.clear()
            self._load_journal()
            self._command_owners[command_id] = session.profile_id
            session.processed_commands[command_id] = resp
            self._persisted_commands[command_id] = resp
            self._write_journal()

    def _write_journal(self) -> None:
        """把当前重放索引原子写入本地存根文件。"""
        try:
            self._journal_file.parent.mkdir(parents=True, exist_ok=True)
            # 序列化并写入本地存根文件
            serialized = {
                cid: ({"schema_version": "processed_command.v2", "profile_id": self._command_owners[cid],
                       "response": c_resp.model_dump(mode="json")} if cid in self._command_owners else self._journal_values.get(cid, c_resp.model_dump(mode="json")))
                for cid, c_resp in self._persisted_commands.items()
            }
            # 安全原子写入
            from app.storage import openviking_client, openviking_uri
            with storage_exclusive(openviking_client, openviking_uri.user_root):
                for pid in set(self._command_owners.values()):
                    _wf("assert_profile_available", assert_profile_available)(pid)
                atomic_bytes(self._journal_file, json.dumps(serialized, ensure_ascii=False, indent=2).encode("utf-8"))
                self._journal_values = serialized
        except Exception as e:  # noqa: BLE001 - 落盘失败不得中断主流程，但绝不静默
            # 合同 §4.4：journal 写入失败只记 warning。静默吞掉会让重启后的
            # legacy 重放无法定位根因（表现为无解释的 409）。
            logger.warning("processed_commands journal 写入失败: %s", e)

    def get_or_create_session(self, workflow_id: str, profile_id=None, episode_id=None) -> 'OrchestratorSession':
        from .session_events import OrchestratorSession

        _wf("assert_profile_available", assert_profile_available)(profile_id)
        if workflow_id not in self.sessions:
            self.sessions[workflow_id] = _wf("OrchestratorSession", OrchestratorSession)(workflow_id, profile_id, episode_id)
        return self.sessions[workflow_id]

    def _replay(self, session, req) -> Optional[CommandResponse]:
        _wf("assert_profile_available", assert_profile_available)(session.profile_id)
        owner = self._command_owners.get(req.command_id)
        if owner:
            _wf("assert_profile_available", assert_profile_available)(owner)
            if owner != session.profile_id:
                raise OpenVikingError("命令归属不同档案", code="command_conflict")
        prev = session.processed_commands.get(req.command_id)
        if prev is None:
            prev = self._persisted_commands.get(req.command_id)
            if prev is not None:
                session.processed_commands[req.command_id] = prev
        if prev is None:
            return None
        return prev.model_copy(update={
            "result": CommandStatus.IDEMPOTENT_REPLAY,
            "message": f"命令 [{req.command_id}] 已处理过，执行幂等重放",
        })

    def purge_deleted_profile(self, profile_id):
        """磁盘 journal 已由固定删除计划处理；这里只清内存，绝不重写计划文件。"""
        for wf, session in list(self.sessions.items()):
            if session.profile_id == profile_id:
                session.event_cache.clear()
                session.processed_commands.clear()
                self.sessions.pop(wf, None)
        for cid in list(self._persisted_commands):
            if self._command_owners.get(cid) == profile_id:
                self._persisted_commands.pop(cid, None)
                self._command_owners.pop(cid, None)
        self._persisted_commands.clear()
        self._command_owners.clear()
        self._journal_values.clear()
        self._load_journal()
