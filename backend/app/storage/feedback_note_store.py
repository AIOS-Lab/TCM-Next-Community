"""通过 OpenViking 公开接口保存及回读独立 L2 反馈注记。

列表完整性尚无独立权威水位与一致视图证据，不以目录扫描冒充完整集合。
"""

import json
from typing import Any, Dict, List, Optional

from app.domain.feedback import FeedbackNoteIndexEntryModel, FeedbackNoteModel, canonical_json_rfc8785, sha256_hex
from app.write_lock import serialized_write
from app.storage.openviking_client import (
    OpenVikingError,
    OpenVikingUnavailable,
    ResourceAlreadyExists,
    ResourceNotFound,
    openviking_client,
)
from app.storage.openviking_uri import openviking_uri, validate_id


class ContentConflictError(OpenVikingError):
    """同 ID 的不可变对象与请求内容不同。"""


class NoteLimitExceededError(OpenVikingError):
    """完整集合超过上限，不允许截断。"""


class FeedbackNoteStore:
    def __init__(self, client=None, uri=None):
        self.client = client or openviking_client
        self.uri = uri or openviking_uri

    def _read_object(self, uri: str) -> Dict[str, Any]:
        content = self.client.read_content(uri)
        try:
            def unique_keys(pairs):
                result = {}
                for key, value in pairs:
                    if key in result:
                        raise ValueError("JSON 对象包含重复键")
                    result[key] = value
                return result

            def reject_constant(value):
                raise ValueError(f"非法 JSON 数值: {value}")

            data = json.loads(content, object_pairs_hook=unique_keys, parse_constant=reject_constant)
            if not isinstance(data, dict):
                raise ValueError("资源不是 JSON 对象")
            canonical_json_rfc8785(data)
            return data
        except (ValueError, TypeError, OverflowError) as exc:
            raise OpenVikingUnavailable(
                "反馈资源内容无法验证", code="feedback_note_unavailable", uri=uri
            ) from exc

    def _create_verified(self, uri: str, data: Dict[str, Any]) -> Dict[str, Any]:
        content = canonical_json_rfc8785(data)
        expected_hash = sha256_hex(content)
        try:
            self.client.write_content(uri, content, mode="create", wait=False)
            result = "created"
        except ResourceAlreadyExists:
            existing = self._read_object(uri)
            if sha256_hex(canonical_json_rfc8785(existing)) != expected_hash:
                raise ContentConflictError(
                    "同 ID 反馈资源已存在且内容不同", code="conflict", uri=uri
                )
            result = "idempotent_replay"
        verified = self._read_object(uri)
        if sha256_hex(canonical_json_rfc8785(verified)) != expected_hash:
            raise OpenVikingUnavailable(
                "反馈资源写入后公开回读 hash 不一致",
                code="feedback_note_unavailable", uri=uri,
            )
        return {"result": result, "uri": uri, "data": verified, "sha256": expected_hash}

    def _validate_note(self, note: Dict[str, Any], uri: str) -> None:
        try:
            FeedbackNoteModel.model_validate(note)
            validate_id(note["feedback_id"])
            validate_id(note["profile_id"])
            if uri != self.uri.feedback_note(note["feedback_id"]):
                raise ValueError("注记 ID 与精确路径不一致")
        except (ValueError, TypeError, KeyError) as exc:
            raise OpenVikingUnavailable(
                "反馈注记结构或路径无法验证", code="feedback_note_unavailable", uri=uri
            ) from exc

    def create_feedback_note(self, note_data: Dict[str, Any]) -> Dict[str, Any]:
        feedback_id = note_data.get("feedback_id")
        profile_id = note_data.get("profile_id")
        if not feedback_id or not profile_id:
            raise ValueError("feedback_note 必须包含 feedback_id 与 profile_id")
        uri = self.uri.feedback_note(feedback_id)
        self._validate_note(note_data, uri)
        verified = self._create_verified(uri, note_data)
        return {
            "result": verified["result"], "feedback_id": feedback_id,
            "note": verified["data"], "note_sha256": verified["sha256"], "uri": uri,
        }

    def create_index_entry(
        self, profile_id: str, feedback_id: str, note_ref: str,
        note_sha256: str, operator_completed_at: int,
    ) -> Dict[str, Any]:
        entry = FeedbackNoteIndexEntryModel.model_validate({
            "schema_version": "feedback_note_index_entry.v1",
            "profile_id": profile_id, "feedback_id": feedback_id,
            "note_ref": note_ref, "note_sha256": note_sha256,
            "operator_completed_at": operator_completed_at,
        }).model_dump(mode="json")
        expected_ref = self.uri.feedback_note(entry["feedback_id"])
        note = self.get_feedback_note(entry["profile_id"], entry["feedback_id"])
        if note is None:
            raise OpenVikingUnavailable(
                "索引对应注记不存在或不属于该档案", code="feedback_note_unavailable", uri=expected_ref
            )
        if (entry["note_ref"] != expected_ref
                or sha256_hex(canonical_json_rfc8785(note)) != entry["note_sha256"]
                or note.get("operator_completed_at") != entry["operator_completed_at"]):
            raise ContentConflictError(
                "索引引用、时间或 hash 与公开回读注记不一致", code="conflict", uri=expected_ref
            )
        verified = self._create_verified(
            self.uri.feedback_note_index(entry["profile_id"], entry["feedback_id"]), entry
        )
        return {"result": verified["result"], "uri": verified["uri"], "entry": verified["data"]}

    def index_entry_exists(self, profile_id: str, feedback_id: str) -> bool:
        """兼容调用方，但成功意味着完整公开回读核验，不是 exists 探测。"""
        index_uri = self.uri.feedback_note_index(profile_id, feedback_id)
        try:
            entry = self._read_object(index_uri)
        except ResourceNotFound:
            return False
        # 必须在规范化比较之前校验原始 JSON 类型；RFC8785 会把 1.0
        # 序列化为 1，不能让损坏索引通过数值归一化绕过 StrictInt。
        try:
            FeedbackNoteIndexEntryModel.model_validate(entry)
        except (ValueError, TypeError) as exc:
            raise OpenVikingUnavailable(
                "反馈索引结构无法验证", code="feedback_note_unavailable", uri=index_uri
            ) from exc
        note = self.get_feedback_note(profile_id, feedback_id)
        expected = {
            "schema_version": "feedback_note_index_entry.v1",
            "profile_id": profile_id, "feedback_id": feedback_id,
            "note_ref": self.uri.feedback_note(feedback_id),
            "note_sha256": sha256_hex(canonical_json_rfc8785(note)) if note else None,
            "operator_completed_at": note.get("operator_completed_at") if note else None,
        }
        if note is None or canonical_json_rfc8785(entry) != canonical_json_rfc8785(expected):
            raise OpenVikingUnavailable(
                "反馈索引与注记回读核验不一致", code="feedback_note_unavailable", uri=index_uri
            )
        return True

    def get_feedback_note(self, profile_id: str, feedback_id: str) -> Optional[Dict[str, Any]]:
        validate_id(profile_id)
        uri = self.uri.feedback_note(feedback_id)
        try:
            data = self._read_object(uri)
        except ResourceNotFound:
            return None
        self._validate_note(data, uri)
        if data["profile_id"] != profile_id:
            return None
        return data

    def _validate_manifest(self, data: Dict[str, Any], profile_id: str, uri: str) -> Dict[str, Any]:
        try:
            if set(data) != {"schema_version", "profile_id", "entries"}:
                raise ValueError("清单字段集合非法")
            if data["schema_version"] != "feedback_note_manifest.v1" or data["profile_id"] != profile_id:
                raise ValueError("清单版本或档案不匹配")
            entries = data["entries"]
            if not isinstance(entries, list):
                raise ValueError("清单 entries 非法")
            seen = set()
            for entry in entries:
                if set(entry) != {"feedback_id", "note_sha256", "operator_completed_at"}:
                    raise ValueError("清单条目字段集合非法")
                validate_id(entry["feedback_id"], "feedback_id")
                digest = entry["note_sha256"]
                if not isinstance(digest, str) or len(digest) != 64 or digest.lower() != digest:
                    raise ValueError("清单 hash 非法")
                int(digest, 16)
                stamp = entry["operator_completed_at"]
                if isinstance(stamp, bool) or not isinstance(stamp, int) or stamp < 1:
                    raise ValueError("清单时间非法")
                if entry["feedback_id"] in seen:
                    raise ValueError("清单条目重复")
                seen.add(entry["feedback_id"])
            return data
        except (KeyError, TypeError, ValueError) as exc:
            raise OpenVikingUnavailable(
                "反馈完成清单结构无法验证", code="feedback_note_unavailable", uri=uri
            ) from exc

    def load_feedback_manifest(self, profile_id: str) -> Optional[Dict[str, Any]]:
        """读取权威完成清单；不存在返回 None，损坏或不可读抛 503。"""
        validate_id(profile_id)
        uri = self.uri.feedback_note_manifest(profile_id)
        try:
            data = self._read_object(uri)
        except ResourceNotFound:
            return None
        return self._validate_manifest(data, profile_id, uri)

    @serialized_write
    def append_feedback_manifest(self, profile_id: str, feedback_id: str,
                                 note_sha256: str, operator_completed_at: int) -> Dict[str, Any]:
        """在全局写锁内追加一条完成记录并公开回读核验。

        这是列表完整性的权威水位：注记与索引写入成功后才可追加；同一
        feedback_id 同 hash 为幂等重放，异 hash 为冲突而非覆盖。
        """
        validate_id(profile_id)
        validate_id(feedback_id, "feedback_id")
        uri = self.uri.feedback_note_manifest(profile_id)
        current = self.load_feedback_manifest(profile_id)
        entries = [] if current is None else [dict(e) for e in current["entries"]]
        target = {"feedback_id": feedback_id, "note_sha256": note_sha256,
                  "operator_completed_at": operator_completed_at}
        for entry in entries:
            if entry["feedback_id"] == feedback_id:
                if entry != target:
                    raise ContentConflictError(
                        "同 ID 完成记录内容不同", code="conflict", uri=uri
                    )
                return {"result": "idempotent_replay", "manifest": current, "uri": uri}
        entries.append(target)
        entries.sort(key=lambda e: (e["operator_completed_at"], e["feedback_id"]))
        manifest = {"schema_version": "feedback_note_manifest.v1",
                    "profile_id": profile_id, "entries": entries}
        content = canonical_json_rfc8785(manifest)
        expected_hash = sha256_hex(content)
        mode = "create" if current is None else "replace"
        self.client.write_content(uri, content, mode=mode, wait=False)
        verified = self._read_object(uri)
        if sha256_hex(canonical_json_rfc8785(verified)) != expected_hash:
            raise OpenVikingUnavailable(
                "完成清单写入后公开回读 hash 不一致", code="feedback_note_unavailable", uri=uri
            )
        self._validate_manifest(verified, profile_id, uri)
        return {"result": "appended", "manifest": verified, "uri": uri}

    # ---------------- 完成反馈的持久命令存根 ----------------

    def _validate_complete_command(self, data: Dict[str, Any], command_id: str, uri: str) -> Dict[str, Any]:
        try:
            if set(data) != {"schema_version", "command_id", "session_id", "request_hash", "note_data", "response"}:
                raise ValueError("命令存根字段集合非法")
            if data["schema_version"] != "feedback_complete_command.v1" or data["command_id"] != command_id:
                raise ValueError("命令存根版本或命令不一致")
            validate_id(data["session_id"], "feedback_session_id")
            digest = data["request_hash"]
            if not isinstance(digest, str) or len(digest) != 64 or digest.lower() != digest:
                raise ValueError("命令存根 hash 非法")
            int(digest, 16)
            FeedbackNoteModel.model_validate(data["note_data"])
            response = data["response"]
            if response is not None:
                if set(response) != {"result", "feedback_id", "version"}:
                    raise ValueError("命令存根响应字段集合非法")
                if response["feedback_id"] != data["note_data"]["feedback_id"]:
                    raise ValueError("命令存根响应与注记不一致")
            return data
        except (KeyError, TypeError, ValueError) as exc:
            raise OpenVikingUnavailable(
                "完成反馈命令存根无法验证", code="feedback_note_unavailable", uri=uri
            ) from exc

    def load_complete_command(self, command_id: str) -> Optional[Dict[str, Any]]:
        uri = self.uri.feedback_complete_command(command_id)
        try:
            data = self._read_object(uri)
        except ResourceNotFound:
            return None
        return self._validate_complete_command(data, command_id, uri)

    @serialized_write
    def prepare_complete_command(self, command_id: str, session_id: str, request_hash: str,
                                 note_data: Dict[str, Any]) -> Dict[str, Any]:
        """create-only 记录固定注记内容，使重试不再生成新时间或新 ID。"""
        uri = self.uri.feedback_complete_command(command_id)
        record = {"schema_version": "feedback_complete_command.v1", "command_id": command_id,
                  "session_id": session_id, "request_hash": request_hash,
                  "note_data": note_data, "response": None}
        self._validate_complete_command(record, command_id, uri)
        try:
            content = canonical_json_rfc8785(record)
            self.client.write_content(uri, content, mode="create", wait=False)
        except ResourceAlreadyExists:
            existing = self.load_complete_command(command_id)
            if existing is None:
                raise OpenVikingUnavailable(
                    "命令存根存在但无法读取", code="feedback_note_unavailable", uri=uri
                )
            if (existing["session_id"] != session_id
                    or existing["request_hash"] != request_hash
                    or canonical_json_rfc8785(existing["note_data"]) != canonical_json_rfc8785(note_data)):
                raise ContentConflictError("同命令已完成不同载荷", code="command_conflict", uri=uri)
            return {"result": "idempotent_replay", "record": existing, "uri": uri}
        verified = self._read_object(uri)
        if canonical_json_rfc8785(verified) != canonical_json_rfc8785(record):
            raise OpenVikingUnavailable(
                "命令存根写入后公开回读不一致", code="feedback_note_unavailable", uri=uri
            )
        return {"result": "prepared", "record": verified, "uri": uri}

    @serialized_write
    def commit_complete_command(self, command_id: str, response: Dict[str, Any]) -> Dict[str, Any]:
        uri = self.uri.feedback_complete_command(command_id)
        existing = self.load_complete_command(command_id)
        if existing is None:
            raise OpenVikingUnavailable(
                "命令存根未准备，禁止先写业务后补存根", code="feedback_note_unavailable", uri=uri
            )
        updated = {**existing, "response": response}
        self._validate_complete_command(updated, command_id, uri)
        content = canonical_json_rfc8785(updated)
        self.client.write_content(uri, content, mode="replace", wait=False)
        verified = self._read_object(uri)
        if canonical_json_rfc8785(verified) != content:
            raise OpenVikingUnavailable(
                "命令存根提交后公开回读不一致", code="feedback_note_unavailable", uri=uri
            )
        return {"result": "committed", "record": verified, "uri": uri}

    @serialized_write
    def list_feedback_notes(self, profile_id: str, history_refs_max: int = 20) -> List[Dict[str, Any]]:
        """以权威完成清单逐条公开回读核验的完整列表。

        完整性证据 = 权威清单 + 逐条 note 与索引的公开 read/hash/scope 核验
        + 索引目录不得存在清单之外的条目。任一条件不满足返回 503，绝不
        以空列表、截断或目录扫描冒充完整。
        """
        validate_id(profile_id)
        index_dir = self.uri.feedback_note_index_dir(profile_id)
        listing = self.client.list_children(index_dir)
        listed_ids = set()
        for item in listing:
            item_uri = item.get("uri") or ""
            name = item_uri.rsplit("/", 1)[-1]
            if not item.get("isDir") and name.endswith(".json"):
                listed_ids.add(name[: -len(".json")])

        manifest = self.load_feedback_manifest(profile_id)
        if manifest is None:
            if listed_ids:
                raise OpenVikingUnavailable(
                    "存在索引条目但没有权威完成清单，无法证明完整",
                    code="feedback_note_unavailable", uri=index_dir,
                )
            return []

        entries = manifest["entries"]
        if len(entries) > history_refs_max:
            raise NoteLimitExceededError(
                f"档案 '{profile_id}' 的反馈记录数 ({len(entries)}) 超过上限 {history_refs_max}，禁止截断",
                code="feedback_note_unavailable", uri=index_dir,
            )
        if {e["feedback_id"] for e in entries} != listed_ids:
            raise OpenVikingUnavailable(
                "权威清单与索引集合不一致，无法证明完整",
                code="feedback_note_unavailable", uri=index_dir,
            )

        notes: List[Dict[str, Any]] = []
        for entry in entries:
            feedback_id = entry["feedback_id"]
            note = self.get_feedback_note(profile_id, feedback_id)
            if note is None:
                raise OpenVikingUnavailable(
                    "权威清单条目对应注记不可读，无法证明完整",
                    code="feedback_note_unavailable", uri=self.uri.feedback_note(feedback_id),
                )
            if sha256_hex(canonical_json_rfc8785(note)) != entry["note_sha256"]:
                raise OpenVikingUnavailable(
                    "注记内容与权威清单 hash 不一致",
                    code="feedback_note_unavailable", uri=self.uri.feedback_note(feedback_id),
                )
            index_uri = self.uri.feedback_note_index(profile_id, feedback_id)
            index_entry = self._read_object(index_uri)
            try:
                FeedbackNoteIndexEntryModel.model_validate(index_entry)
            except (ValueError, TypeError) as exc:
                raise OpenVikingUnavailable(
                    "索引条目结构无法验证", code="feedback_note_unavailable", uri=index_uri
                ) from exc
            if (index_entry["profile_id"] != profile_id
                    or index_entry["feedback_id"] != feedback_id
                    or index_entry["note_ref"] != self.uri.feedback_note(feedback_id)
                    or index_entry["note_sha256"] != entry["note_sha256"]
                    or index_entry["operator_completed_at"] != entry["operator_completed_at"]):
                raise OpenVikingUnavailable(
                    "索引条目与权威清单或注记不一致",
                    code="feedback_note_unavailable", uri=index_uri,
                )
            notes.append(note)

        notes.sort(key=lambda x: x.get("operator_completed_at", 0), reverse=True)
        return notes

