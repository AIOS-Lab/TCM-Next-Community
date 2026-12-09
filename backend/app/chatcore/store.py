"""app.chatcore.store

自由对话会话存储、Command Journal 与单写序号协调器（大纲 §8.5）：
- 一消息一文件 create-only，服务端权威分配 ID 与单调递增 sequence_no
- 单 Sidecar 进程内每会话写锁，严格互斥执行，防 sequence 竞争与覆盖
- Command Journal 记录状态流转 (accepted -> processing -> completed | failed)
- 同 command_id 幂等重放，异 command_id 冲突拒绝 (409)
- OpenViking 公开 API 读写，严格通过 openviking_uri 构造器，杜绝直接拼写 URI
"""

import hashlib
import json
import threading
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

from app.chatcore.schemas import (
    ChatCoreCommand,
    ChatCoreMessage,
    ChatCoreSession,
    ChatCoreTopic,
)
from app.domain.events import content_hash
from app.storage.openviking_client import (
    OpenVikingError,
    ResourceAlreadyExists,
    ResourceNotFound,
    openviking_client,
)
from app.storage.openviking_uri import openviking_uri


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class SessionSingleWriterLock:
    """每会话单写锁协调器（大纲 §8.5 第 4、5 条）。使用 RLock 支持同线程内安全重入，对跨线程严格互斥。"""

    def __init__(self):
        self._global_lock = threading.Lock()
        self._locks: Dict[str, threading.RLock] = {}

    def get_lock(self, session_id: str) -> threading.RLock:
        with self._global_lock:
            if session_id not in self._locks:
                self._locks[session_id] = threading.RLock()
            return self._locks[session_id]


class ChatCoreStore:
    """自由对话持久化资产存储（经由 OpenViking 公开 API）。"""

    _topology_lock = threading.RLock()

    def __init__(self, client=None, uri=None):
        self.client = client or openviking_client
        self.uri = uri or openviking_uri
        self._writer_locks = SessionSingleWriterLock()

    def get_session_lock(self, session_id: str) -> threading.Lock:
        return self._writer_locks.get_lock(session_id)

    # ---------------- 1. 话题与会话元数据 ----------------

    @staticmethod
    def _validate_title(title: str, kind: str) -> str:
        value = (title or "").strip()
        if not value or len(value) > 80:
            raise ValueError(f"invalid_{kind}_title")
        return value

    def _next_topic_id(self) -> str:
        return f"space-{uuid.uuid4().hex[:12]}"

    def create_topic(self, title: str = "新话题", topic_id: Optional[str] = None, description: str = "") -> ChatCoreTopic:
        tid = topic_id or self._next_topic_id()
        now = int(time.time())
        topic = ChatCoreTopic(topic_id=tid, title=self._validate_title(title, "topic"), description=description.strip(), created_at=now, updated_at=now)
        uri = self.uri.chat_space_json(tid)
        # 兼容既有专题实体字段：space_id/status/schema_version 必须保留。
        payload = {**topic.model_dump(), "space_id": tid, "schema_version": "1.1.0"}
        try:
            self.client.write_content(uri, json.dumps(payload, ensure_ascii=False, sort_keys=True), mode="create", wait=False)
        except ResourceAlreadyExists:
            existing = self.get_topic(tid)
            if existing:
                return existing
            raise
        except OpenVikingError as e:
            raise RuntimeError(f"创建话题失败 [{uri}]: {e}") from e
        return topic

    def get_topic(self, topic_id: str) -> Optional[ChatCoreTopic]:
        try:
            raw = self.client.read_content(self.uri.chat_space_json(topic_id))
            data = json.loads(raw)
            # 历史 space.json 的 schema/title/status 结构投影到 Topic v1
            data.setdefault("schema_version", "free_chat_topic.v1")
            data.setdefault("topic_id", data.get("space_id", topic_id))
            data.setdefault("title", data.get("title", "新话题"))
            data.setdefault("description", data.get("description", ""))
            data.setdefault("title_source", "manual")
            data.setdefault("status", "active")
            data.setdefault("created_at", int(time.time()))
            data.setdefault("updated_at", int(time.time()))
            data.setdefault("revision", 1)
            return ChatCoreTopic.model_validate(data)
        except ResourceNotFound:
            return None
        except (ValueError, TypeError) as e:
            raise RuntimeError(f"话题数据无效 [{topic_id}]: {e}") from e

    def list_topics(self, limit: int = 100) -> List[ChatCoreTopic]:
        from concurrent.futures import ThreadPoolExecutor

        items: List[ChatCoreTopic] = []
        try:
            children = self.client.list_children(self.uri.chat_space_root())
        except ResourceNotFound:
            return []
        except OpenVikingError as e:
            raise RuntimeError(f"列出话题失败: {e}") from e

        tids = []
        for child in children:
            if not child.get("isDir"):
                continue
            tid = child.get("name") or child.get("uri", "").split("/")[-1]
            if tid:
                tids.append(tid)

        if not tids:
            return []

        def _fetch_topic(t_id: str) -> Optional[ChatCoreTopic]:
            topic = self.get_topic(t_id)
            return topic if (topic and topic.status == "active") else None

        with ThreadPoolExecutor(max_workers=min(16, len(tids))) as executor:
            for t in executor.map(_fetch_topic, tids):
                if t:
                    items.append(t)

        items.sort(key=lambda x: (x.updated_at, x.created_at), reverse=True)
        return items[:limit]

    def rename_topic(self, topic_id: str, title: str, expected_revision: Optional[int] = None) -> Optional[ChatCoreTopic]:
        lock = self.get_session_lock(f"topic:{topic_id}")
        with lock:
            topic = self.get_topic(topic_id)
            if not topic:
                return None
            if expected_revision is not None and topic.revision != expected_revision:
                raise ValueError("topic_revision_conflict")
            updated = topic.model_copy(update={"title": self._validate_title(title, "topic"), "updated_at": int(time.time()), "revision": topic.revision + 1})
            payload = {**updated.model_dump(), "space_id": topic_id, "schema_version": "1.1.0"}
            self.client.upsert_content(self.uri.chat_space_json(topic_id), json.dumps(payload, ensure_ascii=False, sort_keys=True), wait=False)
            return updated

    def create_session(
        self,
        title: str = "新对话",
        session_id: Optional[str] = None,
        title_source: str = "default",
        topic_id: Optional[str] = None,
    ) -> ChatCoreSession:
        """创建新会话（create-only）；存储级拓扑锁串行化与 Topic 校验、写入。"""
        sid = session_id or f"session-{uuid.uuid4().hex[:12]}"
        with self._topology_lock:
            if topic_id and not self.get_topic(topic_id):
                raise ValueError("topic_not_found")
            now = int(time.time())
            session = ChatCoreSession(
                session_id=sid,
                topic_id=topic_id,
                title=self._validate_title(title or "新对话", "session"),
                title_source=title_source,  # type: ignore[arg-type]
                status="active",
                created_at=now,
                updated_at=now,
                revision=1,
            )
            uri = self.uri.session_json(sid)
            content = json.dumps(session.model_dump(), ensure_ascii=False, sort_keys=True)
            try:
                self.client.write_content(uri, content, mode="create", wait=False)
            except ResourceAlreadyExists:
                existing = self.get_session(sid)
                if existing and existing.topic_id == topic_id and existing.title == session.title and existing.title_source == session.title_source:
                    return existing
                raise ValueError("session_create_conflict")
            except OpenVikingError as e:
                raise RuntimeError(f"创建会话失败 [{uri}]: {e}") from e
            return session

    def get_session(self, session_id: str, populate_empty_summary: bool = False) -> Optional[ChatCoreSession]:
        """读取会话元数据。列表场景只读摘要，不扫描消息；详情或维护场景方可回填。"""
        uri = self.uri.session_json(session_id)
        try:
            raw = self.client.read_content(uri)
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError("session metadata must be object")
            session = ChatCoreSession.model_validate(data)
            if populate_empty_summary and session.message_count == 0:
                messages = self.get_messages(session_id, limit=0)
                if messages:
                    operators = [m for m in messages if m.role == "operator"]
                    compact = lambda text: " ".join((text or "").split())[:60]
                    session = session.model_copy(update={
                        "message_count": len(messages), "turn_count": len(operators),
                        "first_message_excerpt": compact(operators[0].content) if operators else "",
                        "last_focus_summary": compact(operators[-1].content if operators else messages[-1].content),
                    })
            return session
        except ResourceNotFound:
            return None
        except (ValueError, KeyError, TypeError, json.JSONDecodeError) as e:
            raise RuntimeError(f"session_summary_invalid [{session_id}]: {e}") from e

    def list_sessions(self, limit: int = 50) -> List[ChatCoreSession]:
        """列出操作者全部自由对话会话（按 updated_at 倒序）。列表场景只读摘要，不扫描消息。

        使用线程池并发读取摘要元数据，消除大量子目录产生的顺序 I/O 阻塞 (SPEC §6.1)。
        """
        from concurrent.futures import ThreadPoolExecutor

        sessions_dir = self.uri.session_root()
        items: List[ChatCoreSession] = []
        try:
            children = self.client.list_children(sessions_dir)
        except ResourceNotFound:
            return []
        except OpenVikingError as e:
            raise RuntimeError(f"列出会话失败: {e}") from e

        sids = []
        for ch in children:
            if not ch.get("isDir"):
                continue
            sid = ch.get("name") or ch.get("uri", "").split("/")[-1]
            if sid:
                sids.append(sid)

        if not sids:
            return []

        def _fetch_session(s_id: str) -> Optional[ChatCoreSession]:
            return self.get_session(s_id, populate_empty_summary=False)

        with ThreadPoolExecutor(max_workers=min(32, len(sids))) as executor:
            for s in executor.map(_fetch_session, sids):
                if s:
                    items.append(s)

        items.sort(key=lambda s: (s.updated_at, s.created_at), reverse=True)
        return items[:limit] if limit > 0 else items

    def rename_session(
        self,
        session_id: str,
        title: str,
        source: str = "manual",
        expected_revision: Optional[int] = None,
    ) -> Optional[ChatCoreSession]:
        """更新会话标题。若已有 manual 标题，自动标题 (auto) 绝不覆盖。"""
        lock = self.get_session_lock(session_id)
        with lock:
            sess = self.get_session(session_id)
            if not sess:
                return None

            if sess.title_source == "manual" and source == "auto":
                return sess
            if expected_revision is not None and sess.revision != expected_revision:
                raise ValueError("session_revision_conflict")

            updated = sess.model_copy(
                update={
                    "title": self._validate_title(title or "新对话", "session"),
                    "title_source": source,
                    "updated_at": int(time.time()),
                    "revision": sess.revision + 1,
                }
            )
            uri = self.uri.session_json(session_id)
            content = json.dumps(updated.model_dump(), ensure_ascii=False, sort_keys=True)
            try:
                self.client.upsert_content(uri, content, wait=False)
                return updated
            except OpenVikingError as e:
                raise RuntimeError(f"更新会话标题失败 [{uri}]: {e}") from e

    def update_session_topic(self, session_id: str, topic_id: Optional[str], expected_revision: Optional[int] = None) -> Optional[ChatCoreSession]:
        lock = self.get_session_lock(session_id)
        with lock:
            sess = self.get_session(session_id)
            if not sess:
                return None
            if expected_revision is not None and sess.revision != expected_revision:
                raise ValueError("session_revision_conflict")
            updated = sess.model_copy(update={"topic_id": topic_id, "updated_at": int(time.time()), "revision": sess.revision + 1})
            self.client.upsert_content(self.uri.session_json(session_id), json.dumps(updated.model_dump(), ensure_ascii=False, sort_keys=True), wait=False)
            return updated

    def update_session_status(self, session_id: str, status: str, expected_revision: Optional[int] = None) -> Optional[ChatCoreSession]:
        if status not in {"active", "archived", "deleted"}:
            raise ValueError("invalid_session_status")
        lock = self.get_session_lock(session_id)
        with lock:
            sess = self.get_session(session_id)
            if not sess:
                return None
            if expected_revision is not None and sess.revision != expected_revision:
                raise ValueError("session_revision_conflict")
            updated = sess.model_copy(update={"status": status, "updated_at": int(time.time()), "revision": sess.revision + 1})
            self.client.upsert_content(self.uri.session_json(session_id), json.dumps(updated.model_dump(), ensure_ascii=False, sort_keys=True), wait=False)
            return updated

    # ---------------- 2. 命令日志 (Command Journal) ----------------

    def get_command(self, session_id: str, command_id: str) -> Optional[ChatCoreCommand]:
        """回读命令日志。"""
        uri = self.uri.session_command(session_id, command_id)
        try:
            raw = self.client.read_content(uri)
            return ChatCoreCommand.model_validate_json(raw)
        except (ResourceNotFound, OpenVikingError, ValueError):
            return None

    def save_command(self, session_id: str, command: ChatCoreCommand) -> str:
        """保存或更新命令日志。"""
        uri = self.uri.session_command(session_id, command.command_id)
        content = json.dumps(command.model_dump(), ensure_ascii=False, sort_keys=True)
        try:
            self.client.upsert_content(uri, content, wait=False)
            return "saved"
        except OpenVikingError as e:
            raise RuntimeError(f"保存命令日志失败 [{uri}]: {e}") from e

    # ---------------- 3. 消息持久化与序号管理 (Messages & Sequence) ----------------

    def get_messages(self, session_id: str, limit: int = 100) -> List[ChatCoreMessage]:
        """按 (sequence_no, created_at, message_id) 升序回读消息列表。"""
        dir_uri = self.uri.session_messages_dir(session_id)
        items: List[ChatCoreMessage] = []
        try:
            children = self.client.list_children(dir_uri)
        except (ResourceNotFound, OpenVikingError):
            return []

        for ch in children:
            if ch.get("isDir") or not ch.get("uri", "").endswith(".json"):
                continue
            try:
                raw = self.client.read_content(ch["uri"])
                items.append(ChatCoreMessage.model_validate_json(raw))
            except Exception:
                continue

        # 严格按 (sequence_no, created_at, message_id) 升序排列
        items.sort(key=lambda m: (m.sequence_no, m.created_at, m.message_id))
        return items[-limit:] if limit > 0 else items

    def get_max_sequence_no(self, session_id: str) -> int:
        """从持久化消息中计算当前最大的 sequence_no。"""
        msgs = self.get_messages(session_id, limit=500)
        if not msgs:
            return 0
        return max(m.sequence_no for m in msgs)

    def append_message(self, session_id: str, message: ChatCoreMessage) -> str:
        """追加消息并同步会话摘要元数据（一消息一文件 create-only）。

        若旧会话摘要为零，执行一次性全量消息回填并纠正真实计数；
        若已有有效非零摘要，沿用 O(1) 增量更新，不扫描消息目录 (FIX-02)。
        """
        uri = self.uri.session_message(session_id, message.message_id)
        content = json.dumps(message.model_dump(), ensure_ascii=False, sort_keys=True)
        try:
            self.client.write_content(uri, content, mode="create", wait=False)
            session = self.get_session(session_id, populate_empty_summary=False)
            if session:
                compact = lambda text: " ".join((text or "").split())[:60]
                is_op = message.role == "operator"

                if session.message_count == 0:
                    # 旧零摘要一次性真实回填（含本次新消息）。
                    # OV 的 create 可能 wait=False，极短窗口内回读不到刚写入的消息；
                    # 若消息列表尚未出现本次消息，仍按“既有消息 + 本次消息”计数，
                    # 避免把已有历史会话错误写成 1 条。
                    all_msgs = self.get_messages(session_id, limit=0)
                    if all_msgs and not any(m.message_id == message.message_id for m in all_msgs):
                        all_msgs = [*all_msgs, message]
                    if all_msgs:
                        operators = [m for m in all_msgs if m.role == "operator"]
                        total_msgs = len(all_msgs)
                        total_turns = len(operators)
                        first_excerpt = compact(operators[0].content) if operators else ""
                        last_focus = compact(operators[-1].content if operators else all_msgs[-1].content)
                    else:
                        total_msgs = 1
                        total_turns = 1 if is_op else 0
                        first_excerpt = compact(message.content) if is_op else ""
                        last_focus = compact(message.content)
                else:
                    # 正常摘要：O(1) 增量步进，禁止全量扫描
                    total_msgs = session.message_count + 1
                    total_turns = session.turn_count + (1 if is_op else 0)
                    first_excerpt = session.first_message_excerpt or (compact(message.content) if is_op else "")
                    last_focus = compact(message.content) if is_op else (session.last_focus_summary or compact(message.content))

                updated = session.model_copy(update={
                    "message_count": total_msgs,
                    "turn_count": total_turns,
                    "first_message_excerpt": first_excerpt,
                    "last_focus_summary": last_focus,
                    "updated_at": int(time.time()),
                    "revision": session.revision + 1,
                })
                self.client.upsert_content(
                    self.uri.session_json(session_id),
                    json.dumps(updated.model_dump(), ensure_ascii=False, sort_keys=True),
                    wait=False,
                )
            return "created"
        except ResourceAlreadyExists:
            existing = self.client.read_content(uri)
            if content_hash(json.loads(existing)) == content_hash(message.model_dump()):
                return "idempotent_replay"
            raise ValueError(f"消息冲突：{uri} 已存在但内容不同")
        except OpenVikingError as e:
            raise RuntimeError(f"写入消息失败 [{uri}]: {e}") from e

    # ---------------- 4. 证据、Manifest 与 Artifact 快照 ----------------

    def save_evidence_snapshot(
        self,
        session_id: str,
        invocation_id: str,
        evidence: Dict[str, Any],
    ) -> str:
        """保存本轮检索证据快照（只读证据留底，大纲 §8.5 第 14 条）。"""
        uri = self.uri.session_evidence(session_id, invocation_id)
        content = json.dumps(evidence, ensure_ascii=False, sort_keys=True)
        try:
            self.client.upsert_content(uri, content, wait=False)
            return "saved"
        except OpenVikingError as e:
            raise RuntimeError(f"保存证据快照失败 [{uri}]: {e}") from e

    def get_evidence_snapshot(
        self,
        session_id: str,
        invocation_id: str,
    ) -> Optional[Dict[str, Any]]:
        uri = self.uri.session_evidence(session_id, invocation_id)
        try:
            raw = self.client.read_content(uri)
            return json.loads(raw)
        except Exception:
            return None

    def save_manifest(
        self,
        session_id: str,
        invocation_id: str,
        manifest: Dict[str, Any],
    ) -> str:
        """保存服务端受控 Prompt Manifest（大纲 §8.5 第 14 条）。"""
        uri = self.uri.session_manifest(session_id, invocation_id)
        content = json.dumps(manifest, ensure_ascii=False, sort_keys=True)
        try:
            self.client.upsert_content(uri, content, wait=False)
            return "saved"
        except OpenVikingError as e:
            raise RuntimeError(f"保存 Manifest 失败 [{uri}]: {e}") from e

    def get_manifest(
        self,
        session_id: str,
        invocation_id: str,
    ) -> Optional[Dict[str, Any]]:
        uri = self.uri.session_manifest(session_id, invocation_id)
        try:
            raw = self.client.read_content(uri)
            return json.loads(raw)
        except Exception:
            return None

    @staticmethod
    def _artifact_dedupe_key(artifact: Dict[str, Any]) -> Optional[Tuple[Any, ...]]:
        artifact_type = artifact.get("artifact_type")
        if artifact_type == "classic_reference":
            source_ref = str(artifact.get("source_ref") or "").strip()
            return (artifact_type, source_ref) if source_ref else None
        if artifact_type == "formula_reference":
            formula_name = str(artifact.get("formula_name") or "").strip()
            source_name = str(artifact.get("source_name") or "").strip()
            return (artifact_type, formula_name, source_name) if formula_name else None
        return None

    def save_artifact(
        self,
        session_id: str,
        artifact_id: str,
        artifact: Dict[str, Any],
    ) -> str:
        """保存右栏生成物；同会话同去重键不重复创建。"""
        dedupe_key = self._artifact_dedupe_key(artifact)
        if dedupe_key is not None:
            for existing in self.get_artifacts(session_id):
                if self._artifact_dedupe_key(existing) == dedupe_key:
                    return "deduplicated"
        uri = self.uri.session_artifact(session_id, artifact_id)
        content = json.dumps(artifact, ensure_ascii=False, sort_keys=True)
        try:
            self.client.upsert_content(uri, content, wait=False)
            return "saved"
        except OpenVikingError as e:
            raise RuntimeError(f"保存 Artifact 失败 [{uri}]: {e}") from e

    def get_artifacts(self, session_id: str) -> List[Dict[str, Any]]:
        """回读该会话全部右栏生成物。"""
        dir_uri = self.uri.session_artifacts_dir(session_id)
        items: List[Dict[str, Any]] = []
        try:
            children = self.client.list_children(dir_uri)
        except (ResourceNotFound, OpenVikingError):
            return []

        for ch in children:
            if ch.get("isDir") or not ch.get("uri", "").endswith(".json"):
                continue
            try:
                raw = self.client.read_content(ch["uri"])
                items.append(json.loads(raw))
            except Exception:
                continue
        return items


# 全局单例
chatcore_store = ChatCoreStore()
