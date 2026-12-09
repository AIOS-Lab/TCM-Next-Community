"""整病程显式删除。

只删除指定 episode 的草稿、病程元数据与事件目录。
不删除同 Profile 的其他病程，也不自动删除 Profile。

删除链路契约（本工程 SPEC §6.5 / §6.1，缺陷 C2 / C4 / C5 / D4 / D5）：
- 删除是**有持久副作用的命令**：必须带 ``command_id`` 与 ``expected_version``，
  缺字段 422、版本不符 409，不允许凭空删除。
- 先记录**不含健康内容**的删除命令状态（只有标识/目标/状态/时间戳，绝不含姓名、
  主诉、事实、推理），再执行删除：进程被中断后可据记录判定「删除中 / 已删除」，
  同 ``command_id`` 重放即续做，不重复删、也不假装没删过。
- 与草稿保存共用同一把作用域锁（``draft_lock``），删除与自动/手动保存互斥；
  删除未完成时同 scope 的其他删除命令返回 409 ``deleting``。
- Adapter 返回 falsy（不是抛异常）同样判失败：返回 503，绝不返回 ``deleted``。
- 删除成功后清除编排器中该 scope 的会话、事件缓存与命令重放索引，
  防止删除后被旧命令复活。
"""
from __future__ import annotations

import json
import time
from typing import Any, Dict, Optional

from app.core.pending_draft_service import draft_lock
from app.domain.command import WorkbenchDeleteRequest
from app.storage import fact_ledger_store, local_document_client, local_uri
from app.storage.fact_ledger_store import DraftReadError, draft_read_error_body
from app.storage.local_document_store import validate_id

CONFIRM_PHRASE = "DELETE-EPISODE"

DELETE_RECORD_TYPE = "episode_delete_command"
STATUS_DELETING = "deleting"
STATUS_PARTIAL = "partial"
STATUS_DELETED = "deleted"
# 未完成状态：同 scope 的其它删除命令据此返回 409 deleting（可从命令记录读出）
UNFINISHED_STATUSES = (STATUS_DELETING, STATUS_PARTIAL)

_IDENTIFIER_FIELDS = ("command_id", "workflow_id", "profile_id", "episode_id")


class DeleteOutcome:
    HTTP_STATUS = {
        "deleted": 200, "idempotent_replay": 200,
        "validation_failed": 422, "state_conflict": 409,
        "persistence_failed": 503, "deleting": 409,
    }

    def __init__(self, result: str, body: dict[str, Any]):
        self.result = result
        self.body = body

    def to_response(self) -> tuple[int, dict[str, Any]]:
        payload = dict(self.body)
        payload["result"] = self.result
        return self.HTTP_STATUS.get(self.result, 200), payload


def _command_dir(profile_id: str) -> str:
    """删除命令状态目录。

    位于 Profile 目录下而**不在** episode 目录内：episode 目录本身会被删除，
    命令记录必须保留用于幂等与中断恢复（SPEC §6.5：完成标识保留，健康内容不保留）。
    """
    return (
        f"{local_uri.user_root}/profiles/"
        f"{validate_id(profile_id, 'profile_id')}/delete-commands"
    )


def _command_uri(profile_id: str, command_id: str) -> str:
    return f"{_command_dir(profile_id)}/{validate_id(command_id, 'command_id')}.json"


def _write_delete_record(record: Dict[str, Any]) -> bool:
    """写入删除命令状态记录（公开 Adapter）。失败返回 False，绝不假成功。"""
    uri = _command_uri(record["profile_id"], record["command_id"])
    try:
        local_document_client.upsert_content(
            uri, json.dumps(record, ensure_ascii=False, sort_keys=True)
        )
        return True
    except Exception:  # noqa: BLE001 - 任何存储异常都算记录失败，删除不得继续
        return False


def _load_scope_records(profile_id: str, episode_id: str) -> Dict[str, Dict[str, Any]]:
    """按作用域回读全部删除命令状态；读不出即视为无记录（不假装正常）。"""
    records: Dict[str, Dict[str, Any]] = {}
    try:
        uris = local_document_client.list_child_uris(_command_dir(profile_id))
    except Exception:  # noqa: BLE001 - 目录不存在或存储不可用
        return records
    for uri in uris or []:
        if not str(uri).endswith(".json"):
            continue
        try:
            raw = local_document_client.read_content(uri)
            record = json.loads(raw)
        except Exception:  # noqa: BLE001
            continue
        if not isinstance(record, dict):
            continue
        if record.get("record_type") != DELETE_RECORD_TYPE:
            continue
        if str(record.get("episode_id")) != str(episode_id):
            continue
        records[str(record.get("command_id"))] = record
    return records


def episode_delete_status(profile_id: str, episode_id: str) -> Optional[str]:
    """供恢复/查询判定该作用域的删除状态：deleting / partial / deleted / None。"""
    records = _load_scope_records(profile_id, episode_id)
    if not records:
        return None
    if any(rec.get("status") in UNFINISHED_STATUSES for rec in records.values()):
        return STATUS_DELETING
    if any(rec.get("status") == STATUS_DELETED for rec in records.values()):
        return STATUS_DELETED
    return None


class WorkbenchRecordService:
    """整病程删除。删除动作本身带确认短语，失败不假成功。"""

    def __init__(self):
        # 进程内快路径：并发（不同命令）删除的即时拒绝。
        # 重启后判定只认命令记录（`_load_scope_records`），不靠这个集合。
        self._inflight: dict[tuple[str, str], str] = {}

    # ---------------- 校验 ----------------

    @staticmethod
    def _validate(payload: Any) -> tuple[Optional[WorkbenchDeleteRequest], Optional[DeleteOutcome]]:
        raw = payload.model_dump() if isinstance(payload, WorkbenchDeleteRequest) else dict(payload or {})
        violations = []
        for field in _IDENTIFIER_FIELDS:
            if not str(raw.get(field) or "").strip():
                violations.append(f"缺少 {field}（必填）")
        if raw.get("expected_version") is None:
            violations.append("缺少 expected_version（防陈旧删除必填）")
        elif not isinstance(raw.get("expected_version"), int) or isinstance(raw.get("expected_version"), bool):
            violations.append("expected_version 必须是整数")
        if violations:
            return None, DeleteOutcome("validation_failed", {"violations": violations})
        try:
            request = WorkbenchDeleteRequest(**{
                field: raw[field] for field in _IDENTIFIER_FIELDS
            } | {
                "expected_version": raw["expected_version"],
                "target": raw.get("target") or "episode",
                "confirmation": raw.get("confirmation") or "",
            })
        except Exception as exc:  # noqa: BLE001 - pydantic 校验失败一律 422
            return None, DeleteOutcome("validation_failed", {"violations": [str(exc)]})

        if request.target != "episode":
            return None, DeleteOutcome("validation_failed", {"violations": ["target 只支持 episode"]})
        if request.confirmation != CONFIRM_PHRASE:
            return None, DeleteOutcome("validation_failed", {
                "violations": [f"缺少确认短语 {CONFIRM_PHRASE}"]
            })
        return request, None

    # ---------------- 删除 ----------------

    def delete_episode(self, payload: dict[str, Any]) -> DeleteOutcome:
        request, failure = self._validate(payload)
        if failure is not None:
            return failure
        assert request is not None  # noqa: S101 - 校验通过必有请求体
        # D5：与草稿保存/弃用共用同一把作用域锁，删除与保存互斥
        with draft_lock(request.profile_id, request.episode_id):
            return self._delete_locked(request)

    def _delete_locked(self, request: WorkbenchDeleteRequest) -> DeleteOutcome:
        from app.core.orchestrator import orchestrator

        profile_id = request.profile_id
        episode_id = request.episode_id

        # §6.6：删除入口同样过统一作用域守卫，禁止凭别的作用域删这一份记录
        session_existed = request.workflow_id in orchestrator.sessions
        session = orchestrator.get_or_create_session(
            request.workflow_id, profile_id, episode_id
        )
        conflict = orchestrator.check_scope(
            session, profile_id, episode_id, request.command_id, request.workflow_id
        )
        if conflict is not None:
            return DeleteOutcome("state_conflict", {
                "message": conflict.message,
                "error": {"code": "scope_conflict"},
            })

        # 版本判据：会话已存在以状态机版本为准；重启后无会话则以服务端草稿版本为准，
        # 两者都不可得时不臆造基准（无法判定就不制造冲突）。
        # P3 严格读：读失败必须 503，不得令 base_version=None 跳过版本判据。
        try:
            draft = fact_ledger_store.get_pending_draft(profile_id, episode_id)
        except DraftReadError as e:
            return DeleteOutcome("persistence_failed", draft_read_error_body(e))
        if session_existed:
            base_version: Optional[int] = session.state_machine.version
        else:
            base_version = (draft or {}).get("state_version")
        if base_version is not None and request.expected_version != base_version:
            return DeleteOutcome("state_conflict", {
                "message": "页面版本已过期，删除被拒绝",
                "error": {"code": "version_conflict"},
                "expected_version": request.expected_version,
                "actual_version": base_version,
            })

        key = (str(profile_id), str(episode_id))
        inflight_command = self._inflight.get(key)
        if inflight_command and inflight_command != request.command_id:
            return DeleteOutcome("deleting", {
                "message": "该作用域删除进行中，请稍后查询",
                "error": {"code": "deleting"},
            })

        records = _load_scope_records(profile_id, episode_id)
        own = records.get(request.command_id)
        if own is not None:
            if own.get("status") == STATUS_DELETED:
                return DeleteOutcome("idempotent_replay", {
                    "profile_id": profile_id, "episode_id": episode_id,
                    "command_id": request.command_id,
                    "message": f"命令 [{request.command_id}] 已删除过，执行幂等重放",
                })
            if own.get("target") != request.target or str(own.get("episode_id")) != episode_id:
                return DeleteOutcome("state_conflict", {
                    "message": "同一 command_id 不得用于删除不同目标",
                    "error": {"code": "command_conflict"},
                })
        # 同 scope 已有其它删除命令未完成（含半删）→ 409 deleting，不假装正常
        unfinished = [
            command_id for command_id, rec in records.items()
            if command_id != request.command_id and rec.get("status") in UNFINISHED_STATUSES
        ]
        if unfinished:
            return DeleteOutcome("deleting", {
                "message": "该作用域删除进行中（可重放原 command_id 继续删除）",
                "error": {"code": "deleting"},
                "unfinished_commands": unfinished,
            })

        record = self._new_record(request, STATUS_DELETING)
        # 先记录后删除：记录写不进去就不许开始删（否则中断后无从判定）
        if not _write_delete_record(record):
            return DeleteOutcome("persistence_failed", {
                "message": "删除命令状态未记录成功，删除未执行",
                "error": {"code": "persistence_failed"},
            })

        self._inflight[key] = request.command_id
        try:
            fact_ledger_store.delete_pending_draft(profile_id, episode_id)
            result = local_document_client.delete_recursive(
                local_uri.episode_dir(profile_id, episode_id)
            )
        except Exception as exc:  # noqa: BLE001 - 删除失败必须留下可判定状态
            self._mark_partial(record, str(exc))
            return DeleteOutcome("persistence_failed", {
                "message": f"删除未完成，记录保留：{exc}",
                "error": {"code": "persistence_failed"},
                "status": STATUS_PARTIAL,
                "command_id": request.command_id,
            })
        finally:
            self._inflight.pop(key, None)

        # Adapter 返回 falsy（未抛异常）同样是未完成，绝不当成 deleted
        if not result:
            self._mark_partial(record, "Adapter 未确认删除完成（返回空结果）")
            return DeleteOutcome("persistence_failed", {
                "message": "删除未确认完成，记录保留；可用同一 command_id 重放继续删除",
                "error": {"code": "persistence_failed"},
                "status": STATUS_PARTIAL,
                "command_id": request.command_id,
            })

        # C5：删除成功后清除该 scope 的会话、事件缓存与命令重放索引，
        # 防止旧 command_id 把已删除的结果重放回来。
        orchestrator.purge_scope(request.workflow_id, profile_id, episode_id)

        record["status"] = STATUS_DELETED
        record["updated_at"] = int(time.time())
        if not _write_delete_record(record):
            return DeleteOutcome("persistence_failed", {
                "message": "病程已删除，但删除命令完成标识未写入；重放同一 command_id 可继续确认",
                "error": {"code": "persistence_failed"},
                "command_id": request.command_id,
            })
        return DeleteOutcome("deleted", {
            "profile_id": profile_id, "episode_id": episode_id,
            "command_id": request.command_id, "workflow_id": request.workflow_id,
        })

    # ---------------- 内部工具 ----------------

    @staticmethod
    def _new_record(request: WorkbenchDeleteRequest, status: str) -> Dict[str, Any]:
        """删除命令状态记录：**只含标识与状态**，绝不含任何健康内容。"""
        now = int(time.time())
        return {
            "record_type": DELETE_RECORD_TYPE,
            "command_id": request.command_id,
            "workflow_id": request.workflow_id,
            "profile_id": request.profile_id,
            "episode_id": request.episode_id,
            "target": request.target,
            "status": status,
            "requested_at": now,
            "updated_at": now,
        }

    @staticmethod
    def _mark_partial(record: Dict[str, Any], reason: str) -> None:
        """半删留痕：草稿可能已删而病程未删，必须留下可判定状态。"""
        record["status"] = STATUS_PARTIAL
        record["updated_at"] = int(time.time())
        record["failure_reason"] = reason
        _write_delete_record(record)


workbench_record_service = WorkbenchRecordService()
