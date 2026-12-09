"""storage.fact_ledger_store

L3 不可变事实账本存储实现（A.1 纠偏版）：
- 全部读写经 OpenViking 1934 公开 API，禁止触碰其内部物理目录。
- 一事件一文件 create-only；重复 event_id 按规范内容 hash 判定幂等或冲突。
- projection 为可重建读模型，允许 replace；推理/审核/确认各自独立记录。
- 写入失败进入本地待重放队列并抛错，绝不宣称已归档（ADR-005 第八节）。
"""

import json
import os
from pathlib import Path
from typing import Any, Dict, List, Optional

from app.core.config_manager import PROJECT_ROOT
from app.domain.events import LedgerEvent, content_hash, now_millis, strip_volatile
from app.storage.interfaces import IFactLedgerStore
from app.storage.openviking_client import (
    OpenVikingError,
    ResourceAlreadyExists,
    ResourceNotFound,
    openviking_client,
)
from app.storage.openviking_uri import openviking_uri
from app.write_lock import serialized_write

# 本地应急 spool：仅暂存待重放记录，不是业务账本
PENDING_EVENTS_FILE = PROJECT_ROOT / "data" / "pending_events.jsonl"


class PersistenceFailureError(Exception):
    """持久化失败异常：调用方必须据此返回 persistence_failed，不得宣称已归档。"""

    def __init__(self, message: str, queued: bool = True):
        self.queued = queued
        super().__init__(message)


class DraftReadError(PersistenceFailureError):
    """草稿读取不能证明「不存在」时抛出；调用方必须转成明确失败，不得当作无草稿。

    P3 严格读取合同（《2026-11-13-P3草稿生命周期字段级专项合同》§2.1）：只有精确
    404 才是「不存在」的唯一判据；依赖不可用、坏 JSON、顶层非对象、跨 scope 一律
    抛出本异常，由调用方转成 503 persistence_failed 并携带 ``error.code``。
    """

    def __init__(self, code: str, message: str):
        self.code = code
        super().__init__(message, queued=False)  # 读失败不写应急 spool


def draft_read_error_body(exc: DraftReadError) -> Dict[str, Any]:
    """把草稿严格读失败转成统一响应体（5 个服务共用，保证同构）。"""
    return {"message": str(exc), "error": {"code": exc.code}}


def _sorted_events(events: List[LedgerEvent]) -> List[LedgerEvent]:
    """按 timestamp + event_id 稳定排序，保证重放顺序确定。"""
    return sorted(events, key=lambda e: (e.timestamp, e.event_id))


class FactLedgerStore(IFactLedgerStore):
    """不可变事实账本适配器（OpenViking Adapter 实现）"""

    def __init__(self, client=None, uri=None, pending_file: Path = PENDING_EVENTS_FILE):
        self.client = client or openviking_client
        self.uri = uri or openviking_uri
        self.pending_file = pending_file

    # ---------------- 内部工具 ----------------

    @serialized_write
    def _write_pending(self, target_uri: str, mode: str, content: str, failure_code: str) -> None:
        """把失败写入记录进本地应急 spool（含完整重放所需信息）。"""
        from app.storage.profile_barrier import storage_exclusive, guard_mutation
        with storage_exclusive(self.client, self.uri.user_root):
            guard_mutation(self.client, self.uri.user_root, target_uri, content)
            self._append_pending(target_uri, mode, content, failure_code)

    def _append_pending(self, target_uri, mode, content, failure_code):
        self.pending_file.parent.mkdir(parents=True, exist_ok=True)
        record = {
            "target_uri": target_uri,
            "mode": mode,
            "canonical_content": content,
            "content_hash": content_hash(strip_volatile(json.loads(content))),
            "queued_at": now_millis(),
            "failure_code": failure_code,
            "retry_count": 0,
        }
        with open(self.pending_file, "a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")
            f.flush()
            os.fsync(f.fileno())

    # ---------------- 事件写入（create-only + 幂等 hash 判定） ----------------

    @serialized_write
    def append_event(self, event: LedgerEvent) -> str:
        """创建不可变事件。

        返回：created / idempotent_replay。
        同 event_id 但内容 hash 不一致时抛错（event_conflict），绝不覆盖既有事件。
        """
        uri = self.uri.event(event.profile_id, event.episode_id, event.event_id)
        content = event.model_dump_json()
        try:
            self.client.write_content(uri, content, mode="create", wait=False)
            return "created"
        except ResourceAlreadyExists:
            return self._resolve_existing(uri, content)
        except OpenVikingError as e:
            self._write_pending(uri, "create", content, e.code)
            raise PersistenceFailureError(
                f"OpenViking 写入失败，事件 [{event.event_id}] 已转入待重放队列，不可视为已归档: {e}"
            ) from e

    def _resolve_existing(self, uri: str, content: str) -> str:
        """create 遇 ALREADY_EXISTS：精确回读并按稳定内容视图比较哈希。

        比较前必须剔除易变时间字段，否则重放会被误判为冲突，
        导致跨重启幂等失效。
        """
        existing = self.client.read_content(uri)
        try:
            same = content_hash(strip_volatile(json.loads(existing))) == content_hash(
                strip_volatile(json.loads(content))
            )
        except Exception:
            same = existing.strip() == content.strip()
        if same:
            return "idempotent_replay"
        raise PersistenceFailureError(
            f"事件冲突：{uri} 已存在且内容不同，拒绝覆盖（event_conflict）", queued=False
        )

    def get_events(self, profile_id: str, episode_id: str) -> List[LedgerEvent]:
        """严格核验当前枚举及精确回读；成功空列表不证明历史从未存在。

        当前公开 ls 无可用分页或总数，返回值不构成完整账本证明。
        任一已枚举事件缺失或损坏均失败，禁止据此空覆盖投影。
        """
        try:
            events_dir = self.uri.episode_events_dir(profile_id, episode_id)
            children = self.client.list_children_strict(events_dir)
            if not isinstance(children, list):
                raise ValueError("事件枚举结果不是列表")
            events: List[LedgerEvent] = []
            seen = set()
            for item in children:
                if not isinstance(item, dict) or not isinstance(item.get("uri"), str):
                    raise ValueError("事件枚举缺少 URI")
                child = item["uri"]
                event_id = child.rsplit("/", 1)[-1].removesuffix(".json")
                if child != self.uri.event(profile_id, episode_id, event_id):
                    raise ValueError("事件枚举 URI 跨作用域或不规范")
                event = LedgerEvent.model_validate_json(self.client.read_content(child))
                if (event.profile_id != profile_id or event.episode_id != episode_id
                        or not event.workflow_id
                        or child != self.uri.event(profile_id, episode_id, event.event_id)
                        or event.event_id in seen):
                    raise ValueError("事件 URI、内容或作用域不一致")
                seen.add(event.event_id)
                events.append(event)
            return _sorted_events(events)
        except (OpenVikingError, ValueError, TypeError) as error:
            raise PersistenceFailureError(
                f"事件枚举或回读核验失败，不得覆盖投影: {error}", queued=False
            ) from error

    # ---------------- 投影（可重建读模型，允许 replace） ----------------

    @serialized_write
    def save_projection(self, profile_id: str, episode_id: str, snapshot: Dict[str, Any]) -> None:
        """写入可重建投影（upsert：首次 create，其后 replace）。"""
        uri = self.uri.projection(profile_id, episode_id)
        content = json.dumps(snapshot, ensure_ascii=False, sort_keys=True)
        try:
            self.client.upsert_content(uri, content)
        except OpenVikingError as e:
            self._write_pending(uri, "replace", content, e.code)
            raise PersistenceFailureError(f"投影写入失败，已进入待重建: {e}") from e

    def get_snapshot(self, profile_id: str, episode_id: str) -> Optional[Dict[str, Any]]:
        uri = self.uri.projection(profile_id, episode_id)
        try:
            snapshot = json.loads(self.client.read_content(uri))
            if (not isinstance(snapshot, dict)
                    or snapshot.get("profile_id") != profile_id
                    or snapshot.get("episode_id") != episode_id):
                raise ValueError("投影内容不是对象或作用域不一致")
            return snapshot
        except ResourceNotFound:
            return None
        except (OpenVikingError, ValueError, TypeError) as error:
            raise PersistenceFailureError(
                f"投影回读核验失败，不得覆盖投影: {error}", queued=False
            ) from error

    # ---------------- 独立记录：推理 / 审核 / 确认 ----------------

    def create_reasoning_record(self, profile_id: str, episode_id: str, run_id: str, record: Dict[str, Any]) -> str:
        return self._create_record(self.uri.reasoning(profile_id, episode_id, run_id), record)

    def create_review_record(self, profile_id: str, episode_id: str, review_id: str, record: Dict[str, Any]) -> str:
        return self._create_record(self.uri.review(profile_id, episode_id, review_id), record)

    def create_confirmation_record(
        self, profile_id: str, episode_id: str, confirmation_id: str, record: Dict[str, Any]
    ) -> str:
        return self._create_record(self.uri.confirmation(profile_id, episode_id, confirmation_id), record)

    @serialized_write
    def _create_record(self, uri: str, record: Dict[str, Any]) -> str:
        content = json.dumps(record, ensure_ascii=False, sort_keys=True)
        try:
            self.client.write_content(uri, content, mode="create", wait=False)
            return "created"
        except ResourceAlreadyExists:
            existing = self.client.read_content(uri)
            if content_hash(strip_volatile(json.loads(existing))) == content_hash(strip_volatile(record)):
                return "idempotent_replay"
            raise PersistenceFailureError(f"记录冲突：{uri} 已存在且内容不同", queued=False)
        except OpenVikingError as e:
            self._write_pending(uri, "create", content, e.code)
            raise PersistenceFailureError(f"记录写入失败并已进入待重放队列: {e}") from e

    def get_record(self, uri: str) -> Optional[Dict[str, Any]]:
        try:
            return json.loads(self.client.read_content(uri))
        except ResourceNotFound:
            return None
        except OpenVikingError:
            return None

    # ---------------- 待确认方剂草稿（2026-09-21 SPEC §4，可 replace 读模型） ----------------

    @serialized_write
    def save_pending_draft(self, profile_id: str, episode_id: str, draft: Dict[str, Any]) -> None:
        """写入 episode 内唯一活动待确认草稿（upsert：首次 create，其后 replace）。

        失败必须抛 PersistenceFailureError：调用方据此返回 persistence_failed，
        绝不向前端宣称「已保存」。
        """
        uri = self.uri.pending_draft(profile_id, episode_id)
        content = json.dumps(draft, ensure_ascii=False, sort_keys=True)
        try:
            self.client.upsert_content(uri, content)
        except OpenVikingError as e:
            self._write_pending(uri, "replace", content, e.code)
            raise PersistenceFailureError(f"待确认草稿写入失败，不得视为已保存: {e}") from e

    def get_pending_draft(self, profile_id: str, episode_id: str) -> Optional[Dict[str, Any]]:
        """读取当前 episode 的活动待确认草稿（P3 严格读取，唯一实现，无旁路）。

        求值顺序固定（合同 §2.2）：
          ① 精确 404 → None，这是「不存在」的唯一判据；
          ② 其它 OpenVikingError → DraftReadError("draft_read_failed")；
          ③ JSON 无法解析 → DraftReadError("draft_corrupt")；
          ④ 顶层非对象 → DraftReadError("draft_shape_invalid")；
          ⑤ 对象内 scope 与 URI 不一致 → DraftReadError("draft_scope_mismatch")；
          ⑥ 原样返回，不校验 schema_version、不补全字段、不创建空草稿。

        本方法**不写任何内容**，包括不写 pending_events.jsonl。
        """
        uri = self.uri.pending_draft(profile_id, episode_id)
        try:
            raw = self.client.read_content(uri)
        except ResourceNotFound:
            return None
        except OpenVikingError as e:
            raise DraftReadError("draft_read_failed", f"草稿读取依赖不可用: {e}") from e
        try:
            obj = json.loads(raw)
        except (ValueError, TypeError) as e:
            raise DraftReadError("draft_corrupt", f"草稿对象无法解析: {e}") from e
        if not isinstance(obj, dict):
            raise DraftReadError("draft_shape_invalid", "草稿顶层不是对象")
        for key, expected in (("profile_id", profile_id), ("episode_id", episode_id)):
            actual = obj.get(key)
            if actual is not None and str(actual) != str(expected):
                raise DraftReadError("draft_scope_mismatch", f"{key} 与请求作用域不符")
        return obj

    @serialized_write
    def delete_pending_draft(self, profile_id: str, episode_id: str) -> bool:
        """删除当前 episode 的活动待确认草稿（弃用/归档后清理）。

        返回是否确实删除了资源；不存在按幂等成功返回 False。
        删除失败（服务不可达等）必须抛 PersistenceFailureError，不得静默假成功。
        """
        uri = self.uri.pending_draft(profile_id, episode_id)
        try:
            return self.client.delete_content(uri)
        except OpenVikingError as e:
            raise PersistenceFailureError(f"待确认草稿删除失败，不得视为已弃用: {e}") from e


# 全局账本实例
fact_ledger_store = FactLedgerStore()
