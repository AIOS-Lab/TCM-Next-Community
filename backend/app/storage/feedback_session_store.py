"""连续分析会话的持久 Adapter。

会话文档是 B 段服务重启恢复的唯一权威；内存快照只是缓存。
所有读写均经 OpenViking 公开内容接口，不触碰其物理目录。
"""

import hashlib
import json
from typing import Any, Dict, List, Optional

from app.domain.feedback import (
    FeedbackSessionDocumentModel,
    FeedbackSessionModel,
    canonical_json_rfc8785,
    sha256_hex,
)
from app.storage.openviking_client import (
    OpenVikingError,
    ResourceAlreadyExists,
    ResourceNotFound,
)


class SessionDocumentConflict(OpenVikingError):
    code = "session_document_conflict"


class FeedbackSessionStore:
    def __init__(self, client, uri):
        self.client = client
        self.uri = uri

    # ---------------- 严格读取 ----------------

    def _read_object(self, uri: str) -> Dict[str, Any]:
        raw = self.client.read_content(uri)
        try:
            value = json.loads(raw)
        except (TypeError, ValueError) as exc:
            raise OpenVikingError("会话文档不是合法 JSON", code="dependency_unready", uri=uri) from exc
        if not isinstance(value, dict):
            raise OpenVikingError("会话文档必须为对象", code="dependency_unready", uri=uri)
        return value

    def read(self, session_id: str) -> Optional[FeedbackSessionDocumentModel]:
        uri = self.uri.feedback_session(session_id)
        try:
            record = self._read_object(uri)
        except ResourceNotFound:
            return None
        try:
            document = FeedbackSessionDocumentModel.model_validate(record)
        except Exception as exc:
            raise OpenVikingError("会话文档不符合持久合同", code="dependency_unready", uri=uri) from exc
        if document.session.feedback_session_id != session_id:
            raise OpenVikingError("会话文档 ID 与路径不一致", code="dependency_unready", uri=uri)
        return document

    # ---------------- 写入与公开回读 ----------------

    def write(self, document: FeedbackSessionDocumentModel) -> FeedbackSessionDocumentModel:
        session_id = document.session.feedback_session_id
        uri = self.uri.feedback_session(session_id)
        content = canonical_json_rfc8785(document.model_dump(mode="json", exclude_unset=True))
        expected = sha256_hex(content)
        try:
            self.client.write_content(uri, content, mode="create", wait=False)
        except ResourceAlreadyExists:
            self.client.write_content(uri, content, mode="replace", wait=False)
        except ResourceNotFound as exc:
            raise OpenVikingError("会话文档写入目标不可用", code="dependency_unready", uri=uri) from exc
        try:
            read_back = self._read_object(uri)
        except OpenVikingError as exc:
            raise OpenVikingError("会话文档写入后无法公开回读", code="dependency_unready", uri=uri) from exc
        if sha256_hex(canonical_json_rfc8785(read_back)) != expected:
            raise OpenVikingError("会话文档写入后公开回读不一致", code="dependency_unready", uri=uri)
        try:
            verified = FeedbackSessionDocumentModel.model_validate(read_back)
        except Exception as exc:
            raise OpenVikingError("回读文档不符合持久合同", code="dependency_unready", uri=uri) from exc
        if verified.session.feedback_session_id != session_id:
            raise OpenVikingError("回读会话 ID 不一致", code="dependency_unready", uri=uri)
        return verified

    # ---------------- 档案归属枚举 ----------------

    def _children(self) -> List[str]:
        try:
            items = self.client.list_children_strict(self.uri.namespace("feedback-sessions"))
        except ResourceNotFound:
            return []
        except OpenVikingError as exc:
            raise OpenVikingError("会话文档目录无法枚举", code="dependency_unready") from exc
        return [item.get("uri", "") for item in items if isinstance(item, dict) and item.get("uri")]

    def list_by_profile(self, profile_id: str) -> List[FeedbackSessionDocumentModel]:
        documents: List[FeedbackSessionDocumentModel] = []
        for child in self._children():
            if not child.endswith(".json"):
                continue
            session_id = child.rsplit("/", 1)[-1].removesuffix(".json")
            if child != self.uri.feedback_session(session_id):
                raise OpenVikingError("会话文档路径不规范", code="dependency_unready", uri=child)
            document = self.read(session_id)
            if document is None:
                raise OpenVikingError("会话文档在枚举后消失", code="dependency_unready", uri=child)
            if document.profile_id != document.session.profile_id:
                raise OpenVikingError("会话文档档案归属不一致", code="dependency_unready", uri=child)
            if document.profile_id == profile_id:
                documents.append(document)
        return documents

    def find_frozen(self, snapshot_id: str) -> Optional[Dict[str, Any]]:
        """按冻结快照 ID 找到唯一会话文档中的冻结记录。

        正常路径由内存命中；服务重启后为工作台命令恢复提供只读定位。
        """
        try:
            children = self._children()
        except OpenVikingError:
            raise
        matches: List[Dict[str, Any]] = []
        for child in children:
            if not child.endswith(".json"):
                continue
            session_id = child.rsplit("/", 1)[-1].removesuffix(".json")
            if child != self.uri.feedback_session(session_id):
                raise OpenVikingError("会话文档路径不规范", code="dependency_unready", uri=child)
            document = self.read(session_id)
            if document is None:
                continue
            record = document.frozen_snapshots.get(snapshot_id)
            if record is not None:
                matches.append({"session_id": session_id, "document": document, "record": record})
        if len(matches) > 1:
            raise OpenVikingError("冻结快照在多份会话文档中重复", code="dependency_unready")
        return matches[0] if matches else None

    def list_session_ids(self) -> List[str]:
        children = self._children()
        ids = []
        for child in children:
            if not child.endswith(".json"):
                continue
            session_id = child.rsplit("/", 1)[-1].removesuffix(".json")
            if child != self.uri.feedback_session(session_id):
                raise OpenVikingError("会话文档路径不规范", code="dependency_unready", uri=child)
            ids.append(session_id)
        return ids


from app.storage.openviking_client import openviking_client
from app.storage.openviking_uri import openviking_uri

feedback_session_store = FeedbackSessionStore(openviking_client, openviking_uri)
