"""storage.profile_store

L4 受众档案与病程存储实现（A.1 纠偏版）：
- 全部经 OpenViking 公开 API 读写，禁止触碰其内部物理目录。
- Profile 与 Episode 元数据写入规范 user 命名空间。
"""

import json
import re
import time
import uuid
from typing import Any, Dict, List, Optional

from app.domain.events import content_hash
from app.domain.feedback import canonical_json_rfc8785, sha256_hex
from app.storage.interfaces import IOperatorProfileStore
from app.storage.openviking_client import (
    OpenVikingError,
    ResourceAlreadyExists,
    ResourceNotFound,
    openviking_client,
)
from app.storage.openviking_uri import openviking_uri

from app.write_lock import serialized_write
from app.storage.episode_publication import public_episode, read_object, seal, validate_command_record
from app.domain.events import LedgerEvent


ARCHIVE_STATE_UNFINISHED = "unfinished"
ARCHIVE_STATE_ARCHIVED = "archived"
ARCHIVE_STATES = {ARCHIVE_STATE_UNFINISHED, ARCHIVE_STATE_ARCHIVED}


def profile_timestamp_ms(timestamp: int) -> int:
    return timestamp * 1000 if 1_000_000_000 <= timestamp < 10_000_000_000 else timestamp


def validate_round_index(index: Dict[str, Any], profile_id: str, episode_id: str) -> None:
    """Reject corrupt or cross-scope round mappings before publishing or reading."""
    if (not isinstance(index, dict) or set(index) != {"schema_version", "profile_id", "episode_id", "rounds"}
            or index.get("schema_version") != "episode_round_index.v1"
            or index.get("profile_id") != profile_id or index.get("episode_id") != episode_id
            or not isinstance(index.get("rounds"), list)):
        raise ValueError("轮次索引结构或作用域非法")
    number_counts = {}
    workflow_counts = {}
    for row in index["rounds"]:
        if isinstance(row, dict):
            number = row.get("round_index")
            workflow = row.get("workflow_id")
            if type(number) is int:
                number_counts[number] = number_counts.get(number, 0) + 1
            if isinstance(workflow, str):
                workflow_counts[workflow] = workflow_counts.get(workflow, 0) + 1
    for row in index["rounds"]:
        if not isinstance(row, dict):
            raise ValueError("轮次索引条目非法")
        if (set(row) - {"workflow_id", "round_index", "created_at", "round_editable", "command_id", "session_id", "request_hash"}
                or not {"workflow_id", "round_index", "created_at", "round_editable"} <= set(row)
                or type(row["round_editable"]) is not bool):
            raise ValueError("轮次索引条目字段非法")
        workflow, number, created = row["workflow_id"], row["round_index"], row["created_at"]
        if workflow is not None and (not isinstance(workflow, str) or not workflow.strip()):
            raise ValueError("轮次工作流标识非法")
        if number is not None and (type(number) is not int or number < 0):
            raise ValueError("轮次编号非法")
        if created is not None and (type(created) is not int or created <= 0):
            raise ValueError("轮次创建时间非法")
        for key in ("command_id", "session_id", "request_hash"):
            if key in row and (not isinstance(row[key], str) or not row[key].strip()):
                raise ValueError("轮次分配身份非法")
        if row["round_editable"]:
            if (not workflow or number is None or created is None
                    or workflow_counts[workflow] != 1 or number_counts[number] != 1):
                raise ValueError("可编辑轮次身份不完整或冲突")


# 默认内置档案种子数据（首版单操作者家庭档案）
SEED_PROFILES = [
    {
        "profile_id": "prof-001",
        "name": "李秀兰",
        "relationship_tag": "母亲",
        "age": 62,
        "gender": "女",
        "constitution": "血虚受风体质",
        "chronic_notes": "易心悸、素有手足麻木，不耐骏汗",
    },
    {
        "profile_id": "prof-002",
        "name": "张建国",
        "relationship_tag": "父亲",
        "age": 65,
        "gender": "男",
        "constitution": "痰湿偏热体质",
        "chronic_notes": "大便秘结倾向，腹部胀满",
    },
    {
        "profile_id": "prof-003",
        "name": "本人",
        "relationship_tag": "本人",
        "age": 35,
        "gender": "男",
        "constitution": "气郁兼湿体质",
        "chronic_notes": "工作压力大，睡眠浅，易纳呆",
    },
]


class OperatorProfileStore(IOperatorProfileStore):
    """受众画像与病程存储（OpenViking Adapter 实现）"""

    def __init__(self, client=None, uri=None):
        self.client = client or openviking_client
        self.uri = uri or openviking_uri

    def _assert_no_pending_profile_command(self, profile_id: str) -> None:
        """普通写入口不得越过服务已持久占用的未决命令。"""
        target_uri = self.uri.profile_command(f"target-{profile_id}")
        try:
            owner = json.loads(self.client.read_content(target_uri))
        except ResourceNotFound:
            return
        owner_fields = {"schema_version", "profile_id", "command_id", "request_hash", "storage_scope", "record_sha256"}
        owner_integrity = {key: value for key, value in owner.items() if key != "record_sha256"} if isinstance(owner, dict) else {}
        if not isinstance(owner, dict) or set(owner) != owner_fields or owner.get("schema_version") != "profile_command_target.v1" or owner.get("profile_id") != profile_id or owner.get("storage_scope") != self.uri.user_root or owner.get("record_sha256") != sha256_hex(canonical_json_rfc8785(owner_integrity)):
            raise OpenVikingError("档案命令目标归属损坏", code="persistence_failed", uri=target_uri)
        command_uri = self.uri.profile_command(owner["command_id"])
        try:
            command = json.loads(self.client.read_content(command_uri))
        except ResourceNotFound as error:
            raise OpenVikingError("档案命令目标缺少受理记录", code="persistence_failed", uri=command_uri) from error
        validate_command_record(command, owner["command_id"], self.uri.user_root, profile_id)
        if command["request_hash"] != owner["request_hash"]:
            raise OpenVikingError("档案命令记录归属损坏", code="persistence_failed", uri=command_uri)
        if command["state"] == "prepared":
            raise OpenVikingError("档案存在未完成命令，请先恢复原命令", code="workflow_busy", uri=command_uri)

    # ---------------- Profile ----------------

    @serialized_write
    def create_profile(self, profile_data: Dict[str, Any]) -> Dict[str, Any]:
        """按 SPEC R1.7 §4 / §11.2 创建受众档案。
        
        - 只建基础元数据；关系项默认 null，空白归一为 null，不写四诊/主诉等医疗字段；
        - create-only 写入，已存在抛出 ResourceAlreadyExists。
        """
        profile_data = profile_data.copy() if isinstance(profile_data, dict) else profile_data
        self._validate_profile_fields(profile_data, creating=True)
        pid = f"prof-{uuid.uuid4().hex[:8]}"
        self._assert_no_pending_profile_command(pid)
        name = profile_data.get("name")
        gender = profile_data["gender"]
        rel = profile_data.get("relationship_tag")
        if isinstance(rel, str) and not rel.strip():
            rel = None

        now_t = int(time.time() * 1000)
        record = {
            "schema_version": "sample_profile.v1",
            "profile_id": pid,
            "name": name,
            "gender": gender,
            "birth_year": profile_data.get("birth_year"),
            **{key: profile_data[key] for key in ("age", "phone") if key in profile_data},
            "relationship_tag": rel,
            "version": 1,
            "archive_state": ARCHIVE_STATE_UNFINISHED,
            "created_at": now_t,
            "updated_at": now_t,
        }

        uri = self.uri.profile(pid)
        self.client.write_content(uri, json.dumps(record, ensure_ascii=False, sort_keys=True), mode="create", wait=False)
        verified = json.loads(self.client.read_content(uri))
        if content_hash(verified) != content_hash(record):
            raise OpenVikingError("档案创建回读不一致", code="persistence_failed", uri=uri)
        return verified

    @staticmethod
    def _validate_profile_fields(data: Dict[str, Any], *, creating: bool = False) -> None:
        if not isinstance(data, dict) or not data:
            raise ValueError("档案字段必须为非空对象")
        unknown = set(data) - {"name", "gender", "birth_year", "age", "phone", "relationship_tag"}
        if unknown:
            raise ValueError(f"不支持档案字段: {sorted(unknown)}")
        if creating and "gender" not in data:
            raise ValueError("gender is required")
        if "name" in data and data["name"] is not None:
            if not isinstance(data["name"], str):
                raise ValueError("name must be a string or null")
            data["name"] = data["name"].strip() or None
        if data.get("age") is not None and (type(data["age"]) is not int or not 0 <= data["age"] <= 150):
            raise ValueError("age must be an integer from 0 to 150 or null")
        if data.get("phone") is not None:
            phone = data["phone"]
            if not isinstance(phone, str):
                raise ValueError("phone must be a string or null")
            phone = phone.strip()
            if phone and (len(phone) > 64 or not re.fullmatch(r"[0-9 +()\-]+", phone)):
                raise ValueError("invalid phone")
            data["phone"] = phone or None
        if "gender" in data and data["gender"] not in ("male", "female", "unknown"):
            raise ValueError("gender 只允许 male/female/unknown")
        if "birth_year" in data and data["birth_year"] is not None and type(data["birth_year"]) is not int:
            raise ValueError("birth_year 必须为整数或 null")
        if "relationship_tag" in data and data["relationship_tag"] is not None and not isinstance(data["relationship_tag"], str):
            raise ValueError("relationship_tag 必须为字符串或 null")

    @serialized_write
    def patch_profile(
        self,
        profile_id: str,
        patch_data: Dict[str, Any],
        expected_version: Optional[int] = None,
    ) -> Dict[str, Any]:
        """局部修改档案元数据（SPEC §11.2）。
        
        - 未提交字段保留原值；
        - birth_year 显式 null 清空；relationship_tag 显式 null 或空白清空；
        - 性别须使用支持的枚举值；
        - 期望版本冲突时抛出 ValueError/OpenVikingError (409)；
        - 跨档案或档案不存在抛出 ResourceNotFound (404)。
        """
        patch_data = patch_data.copy() if isinstance(patch_data, dict) else patch_data
        self._validate_profile_fields(patch_data)
        if type(expected_version) is not int or expected_version < 1:
            raise ValueError("expected_version 必须为正整数，不允许省略")
        self._assert_no_pending_profile_command(profile_id)
        uri = self.uri.profile(profile_id)
        try:
            original_content = self.client.read_content(uri)
        except ResourceNotFound:
            raise ResourceNotFound(f"档案 '{profile_id}' 不存在", uri=uri)
        curr = json.loads(original_content)
        if curr.get("profile_id") != profile_id:
            raise ResourceNotFound("档案归属不匹配", uri=uri)
        if curr.get("version", 1) != expected_version:
            raise OpenVikingError(f"档案版本冲突 (期望={expected_version}, 当前={curr.get('version', 1)})", code="version_conflict")

        updated = {**curr, **patch_data}

        if "relationship_tag" in patch_data:
            rel = patch_data["relationship_tag"]
            if rel is not None and isinstance(rel, str) and not rel.strip():
                rel = None
            updated["relationship_tag"] = rel

        updated["version"] = curr.get("version", 1) + 1
        updated["updated_at"] = int(time.time() * 1000)

        self.client.write_content(uri, json.dumps(updated, ensure_ascii=False, sort_keys=True), mode="replace", wait=False)
        verified = json.loads(self.client.read_content(uri))
        if content_hash(verified) != content_hash(updated):
            raise OpenVikingError("档案写入回读不一致", code="persistence_failed", uri=uri)
        return verified

    @serialized_write
    def apply_profile_command_record(
        self, action: str, profile_id: str, episode_id: Optional[str],
        expected_record: Optional[Dict[str, Any]], planned_record: Dict[str, Any],
    ) -> Dict[str, Any]:
        """应用服务已持久准备的固定记录；命令归属与恢复屏障由服务负责。"""
        if action not in {"create_profile", "patch_profile", "create_episode"}:
            raise ValueError("未知档案命令类型")
        if not isinstance(planned_record, dict) or planned_record.get("profile_id") != profile_id:
            raise ValueError("计划记录档案归属不匹配")
        is_episode = action == "create_episode"
        if is_episode:
            if planned_record.get("episode_id") != episode_id:
                raise ValueError("计划记录病程归属不匹配")
            parent = self.get_profile(profile_id)
            if parent is None or parent.get("profile_id") != profile_id:
                raise ResourceNotFound("档案不存在或归属不匹配", code="NOT_FOUND")
            uri = self.uri.episode(profile_id, episode_id)
        else:
            uri = self.uri.profile(profile_id)
        try:
            current = json.loads(self.client.read_content(uri))
        except ResourceNotFound:
            current = None
        if current == planned_record:
            return current
        conflict_code = "episode_id_conflict" if is_episode else "version_conflict"
        if current != expected_record or (action != "patch_profile" and current is not None):
            raise OpenVikingError("计划记录与当前资源冲突", code=conflict_code, uri=uri)
        if action == "patch_profile":
            if expected_record is None or planned_record.get("version") != expected_record.get("version", 1) + 1:
                raise ValueError("计划档案版本必须递增一")
            mode = "replace"
        else:
            if expected_record is not None:
                raise OpenVikingError("创建计划目标已存在", code=conflict_code, uri=uri)
            mode = "create"
        try:
            self.client.write_content(uri, json.dumps(planned_record, ensure_ascii=False, sort_keys=True, allow_nan=False), mode=mode, wait=False)
        except ResourceAlreadyExists as error:
            raise OpenVikingError("计划记录创建冲突", code=conflict_code, uri=uri) from error
        verified = json.loads(self.client.read_content(uri))
        if verified != planned_record:
            raise OpenVikingError("计划记录公开回读不一致", code="persistence_failed", uri=uri)
        return verified

    def get_profile(self, profile_id: str) -> Optional[Dict[str, Any]]:
        try:
            return json.loads(self.client.read_content(self.uri.profile(profile_id)))
        except ResourceNotFound:
            return None

    @serialized_write
    def save_profile(self, profile_id: str, profile_data: Dict[str, Any]) -> None:
        """写入档案；档案是可变画像，使用 upsert（create 优先，已存在则 replace）。"""
        self._assert_no_pending_profile_command(profile_id)
        uri = self.uri.profile(profile_id)
        self.client.upsert_content(uri, json.dumps(profile_data, ensure_ascii=False, sort_keys=True))

    def list_profiles(self, include_test_scopes: bool = False, limit: int = 100) -> List[Dict[str, Any]]:
        """枚举档案目录下的 profile.json，按更新时间、建立时间降序，最后按 profile_id 升序；不改写旧档。

        - 默认**排除测试隔离作用域**（profile-test-*）：测试数据不得出现在
          真实用户列表里，也避免把成百上千的遗留测试档案逐个回读拖垮接口。
        - 先读取全部候选并排序，再截断到 limit；不得先截断后排序。
        """
        root = f"{self.uri.user_root}/profiles"
        results: List[Dict[str, Any]] = []
        children = self.client.list_children(root)

        candidates: List[str] = []
        for child in children:
            if not child.get("isDir"):
                continue
            pid = child["uri"].rstrip("/").rsplit("/", 1)[-1]
            if not include_test_scopes and self.uri.is_test_scoped(pid):
                continue
            candidates.append(child["uri"].rstrip("/") + "/profile.json")

        for profile_uri in candidates:
            try:
                profile = json.loads(self.client.read_content(profile_uri))
            except ResourceNotFound:
                continue
            profile.setdefault("archive_state", ARCHIVE_STATE_UNFINISHED)
            profile.setdefault("version", 1)
            created = profile.get("created_at")
            updated = profile.get("updated_at")
            profile["created_at"] = profile_timestamp_ms(created) if type(created) is int else None
            profile["updated_at"] = profile_timestamp_ms(updated) if type(updated) is int else profile["created_at"]
            results.append(profile)

        def profile_sort_key(profile: Dict[str, Any]):
            return -(profile["updated_at"] or 0), -(profile["created_at"] or 0), str(profile.get("profile_id", ""))

        return sorted(results, key=profile_sort_key)[:limit]

    def set_archive_state(self, profile_id: str, state: str) -> Dict[str, Any]:
        """更新档案的已存档/未存档标记。

        该字段是档案生命周期状态，不属于用户可编辑画像字段；因此直接走公开
        content upsert，不经过 PATCH 字段白名单，也不递增画像版本。
        """
        if state not in ARCHIVE_STATES:
            raise ValueError(f"非法档案状态: {state}")
        uri = self.uri.profile(profile_id)
        current = self.get_profile(profile_id)
        if current is None:
            raise ResourceNotFound("档案不存在", code="NOT_FOUND", uri=uri)
        if current.get("archive_state") == state:
            return current
        updated = {
            **current,
            "archive_state": state,
            "updated_at": int(time.time() * 1000),
        }
        self.client.upsert_content(
            uri,
            json.dumps(updated, ensure_ascii=False, sort_keys=True),
        )
        return updated


    @serialized_write
    def purge_test_scopes(self) -> List[str]:
        """清理全部测试隔离作用域档案（只删 profile-test-* 前缀）。

        仅经 OpenViking 公开 API 删除，且删除前逐个校验前缀守卫。
        """
        root = f"{self.uri.user_root}/profiles"
        removed: List[str] = []
        for child in self.client.list_children(root):
            if not child.get("isDir"):
                continue
            pid = child["uri"].rstrip("/").rsplit("/", 1)[-1]
            if not self.uri.is_test_scoped(pid):
                continue
            self._assert_no_pending_profile_command(pid)
            try:
                self.client.delete_recursive(child["uri"].rstrip("/"))
                removed.append(pid)
            except OpenVikingError:
                continue
        return removed

    @serialized_write
    def ensure_seeds(self) -> List[str]:
        """把内置种子档案写入 OpenViking（仅当不存在时）。

        旧实现直接写本地 profile.json，导致档案从未真正进入 OpenViking；
        A.1 后必须经 API 落盘，否则创建病程会因档案不存在而失败。
        """
        created: List[str] = []
        for seed in SEED_PROFILES:
            pid = seed["profile_id"]
            if self.get_profile(pid) is None:
                self.save_profile(pid, seed)
                created.append(pid)
        return created

    # ---------------- Episode ----------------

    @serialized_write
    def create_episode(self, profile_id: str, episode_id: str, payload: Dict[str, Any], *, command_id: str) -> Dict[str, Any]:
        """创建病程元数据。档案必须存在，否则明确失败（不静默创建孤儿病程）。"""
        if not isinstance(payload, dict):
            raise ValueError("病程字段必须为对象")
        allowed = {"profile_id", "episode_id", "chief_complaint", "encounter_type", "version", "created_at", "source_episode_id"}
        if set(payload) - allowed:
            raise ValueError("病程包含未知字段")
        for key, value in (("profile_id", profile_id), ("episode_id", episode_id)):
            if not isinstance(value, str) or not value:
                raise ValueError(f"{key} 必须为非空字符串")
            if key in payload and payload[key] != value:
                raise ResourceNotFound("病程归属不匹配", code="NOT_FOUND")
        if not isinstance(payload.get("chief_complaint"), str):
            raise ValueError("chief_complaint 必须为字符串")
        if payload.get("encounter_type") not in ("first_visit", "follow_up"):
            raise ValueError("encounter_type 非法")
        if type(payload.get("version", 1)) is not int or payload.get("version", 1) < 1:
            raise ValueError("version 必须为正整数")
        if "created_at" in payload and (type(payload["created_at"]) is not int or payload["created_at"] < 0):
            raise ValueError("created_at 必须为非负整数")
        if "source_episode_id" in payload and payload["source_episode_id"] is not None and (not isinstance(payload["source_episode_id"], str) or not payload["source_episode_id"]):
            raise ValueError("source_episode_id 必须为非空字符串或 null")
        profile = self.get_profile(profile_id)
        if profile is None or profile.get("profile_id") != profile_id:
            raise ResourceNotFound(f"档案不存在：{profile_id}", code="NOT_FOUND")

        from app.core.profile_command_service import ProfileCommandService
        stable = {"command_id": command_id, "expected_version": 0, "episode_id": episode_id,
                  "chief_complaint": payload["chief_complaint"], "encounter_type": payload["encounter_type"]}
        if "source_episode_id" in payload:
            stable["source_episode_id"] = payload["source_episode_id"]
        return ProfileCommandService(self).execute("create_episode", stable, profile_id)[1]["episode"]

    @serialized_write
    def read_round_index(self, profile_id: str, episode_id: str) -> Optional[Dict[str, Any]]:
        uri = self.uri.round_index(profile_id, episode_id)
        try:
            index = read_object(self.client, uri)
        except ResourceNotFound:
            return None
        try:
            validate_round_index(index, profile_id, episode_id)
        except (ValueError, TypeError) as exc:
            raise OpenVikingError("轮次索引损坏或作用域不匹配", code="dependency_unready", uri=uri) from exc
        return index

    @serialized_write
    def write_round_index(self, profile_id: str, episode_id: str, rounds: List[Dict[str, Any]]) -> Dict[str, Any]:
        if self.get_episode(profile_id, episode_id) is None:
            raise ResourceNotFound("病程不存在")
        uri = self.uri.round_index(profile_id, episode_id)
        record = {"schema_version": "episode_round_index.v1", "profile_id": profile_id,
                  "episode_id": episode_id, "rounds": rounds}
        validate_round_index(record, profile_id, episode_id)
        content = canonical_json_rfc8785(record)
        previous = self.read_round_index(profile_id, episode_id)
        self.client.write_content(uri, content, mode="create" if previous is None else "replace", wait=False)
        actual = self.read_round_index(profile_id, episode_id)
        if actual is None or canonical_json_rfc8785(actual) != content:
            raise OpenVikingError("轮次索引公开回读不一致", code="dependency_unready", uri=uri)
        return actual

    @serialized_write
    def allocate_round_index(self, profile_id: str, episode_id: str, *, command_id: str,
                             request_hash: str, workflow_id: str, session_id: str,
                             created_at: int, legacy_rounds: List[Dict[str, Any]]) -> Dict[str, Any]:
        index = self.read_round_index(profile_id, episode_id)
        if index is None:
            index = {"rounds": list(legacy_rounds)}
        rounds = list(index["rounds"])
        matches = [row for row in rounds if row.get("command_id") == command_id]
        if len(matches) > 1:
            raise OpenVikingError("轮次命令重复", code="dependency_unready")
        if matches:
            if matches[0].get("request_hash") != request_hash:
                raise OpenVikingError("轮次命令载荷冲突", code="command_conflict")
            return matches[0]
        if any(row.get("workflow_id") == workflow_id or row.get("session_id") == session_id for row in rounds):
            raise OpenVikingError("轮次身份重复", code="command_conflict")
        assigned = [row["round_index"] for row in rounds if type(row.get("round_index")) is int]
        row = {"workflow_id": workflow_id, "round_index": max(assigned, default=0) + 1,
               "created_at": created_at, "round_editable": True, "command_id": command_id,
               "request_hash": request_hash, "session_id": session_id}
        rounds.append(row)
        self.write_round_index(profile_id, episode_id, rounds)
        return row

    def get_episode_raw(self, profile_id: str, episode_id: str) -> Optional[Dict[str, Any]]:
        try:
            record = read_object(self.client, self.uri.episode(profile_id, episode_id))
            if not isinstance(record, dict) or record.get("profile_id") != profile_id or record.get("episode_id") != episode_id:
                raise ValueError("病程作用域不匹配")
            return record
        except ResourceNotFound:
            return None
        except (ValueError, TypeError) as exc:
            raise OpenVikingError("病程元数据不可解析", code="persistence_failed") from exc

    def _target_episode_command(self, profile_id, episode_id):
        try:
            owner = read_object(self.client, self.uri.profile_command(f"target-{profile_id}"))
        except ResourceNotFound:
            return None
        fields = {"schema_version", "profile_id", "command_id", "request_hash", "storage_scope", "record_sha256"}
        if not isinstance(owner, dict) or set(owner) != fields or owner.get("schema_version") != "profile_command_target.v1" or owner.get("profile_id") != profile_id or owner.get("storage_scope") != self.uri.user_root or owner != seal(owner):
            raise OpenVikingError("发布目标链损坏", code="persistence_failed")
        try:
            command = read_object(self.client, self.uri.profile_command(owner["command_id"]))
        except ResourceNotFound as exc:
            raise OpenVikingError("发布目标缺少命令凭证", code="persistence_failed") from exc
        validate_command_record(command, owner["command_id"], self.uri.user_root, profile_id)
        if command["request_hash"] != owner["request_hash"]:
            raise OpenVikingError("发布目标摘要不匹配", code="persistence_failed")
        return command if command["action"] == "create_episode" and command["episode_id"] == episode_id else None

    def verify_episode_events(self, profile_id, episode_id):
        try:
            seen = set()
            children = self.client.list_children_strict(self.uri.episode_events_dir(profile_id, episode_id))
            if not isinstance(children, list):
                raise ValueError("事件枚举不是列表")
            for child in children:
                if not isinstance(child, dict) or not isinstance(child.get("uri"), str):
                    raise ValueError("事件条目错误")
                target = child["uri"]
                event_id = target.rsplit("/", 1)[-1].removesuffix(".json")
                if target != self.uri.event(profile_id, episode_id, event_id):
                    raise ValueError("事件路径不匹配")
                event = LedgerEvent.model_validate_json(self.client.read_content(target))
                if event.profile_id != profile_id or event.episode_id != episode_id or not event.workflow_id or event.event_id != event_id or event_id in seen:
                    raise ValueError("事件作用域或唯一性错误")
                seen.add(event_id)
        except (OpenVikingError, ValueError, TypeError) as exc:
            raise OpenVikingError("病程事件当前不可严格读取", code="history_unavailable") from exc

    def assert_new_episode_target(self, profile_id, episode_id, command_id):
        target = self.uri.episode_dir(profile_id, episode_id)
        try:
            status = self.client.stat_strict(target)
        except ResourceNotFound:
            return
        if status.get("isDir") is not True:
            raise OpenVikingError("病程目标非目录", code="recovery_verification_required")
        children = self.client.list_children_strict(target)
        events_dir = self.uri.episode_events_dir(profile_id, episode_id)
        if len(children) != 1 or children[0].get("uri") != events_dir or children[0].get("isDir") is not True:
            raise OpenVikingError("既有目录不能证明首次发布", code="recovery_verification_required")
        events = self.client.list_children_strict(events_dir)
        if not events:
            raise OpenVikingError("空目录不证明从未发布", code="recovery_verification_required")
        self.verify_episode_events(profile_id, episode_id)
        for child in events:
            event = LedgerEvent.model_validate_json(self.client.read_content(child["uri"]))
            if event.command_id != command_id or event.event_type.value != "PREFLIGHT_RESULT_LOGGED":
                raise OpenVikingError("已有事件不属于本命令前门", code="recovery_verification_required")

    def prepare_profile_directories(self, profile_id):
        self._prepare_directories(self.uri.profile_preparation_dirs(profile_id))

    def prepare_episode_directories(self, profile_id, episode_id):
        self._prepare_directories(self.uri.episode_preparation_dirs(profile_id, episode_id))
        self.verify_episode_events(profile_id, episode_id)

    def _prepare_directories(self, targets):
        for target in targets:
            try:
                status = self.client.stat_strict(target)
            except ResourceNotFound:
                try:
                    self.client.create_directory(target)
                except ResourceAlreadyExists:
                    pass
                status = self.client.stat_strict(target)
            if status.get("isDir") is not True:
                raise OpenVikingError("准备目标不是目录", code="persistence_failed")
            self.client.list_children_strict(target)

    @serialized_write
    def get_episode(self, profile_id: str, episode_id: str) -> Optional[Dict[str, Any]]:
        record = self.get_episode_raw(profile_id, episode_id)
        if record is None:
            command = self._target_episode_command(profile_id, episode_id)
            if command and (command.get("state") == "committed" or command.get("schema_version") == "profile_command.v2" and command.get("publication_phase") != "preparing"):
                code = "recovery_verification_required" if command["state"] == "prepared" else "persistence_failed"
                raise OpenVikingError("发布目标缺失，禁止重建", code=code)
            return None
        cid = record.get("publication_command_id")
        if cid is not None:
            try:
                command = read_object(self.client, self.uri.profile_command(cid))
            except (ResourceNotFound, ValueError, TypeError) as exc:
                raise OpenVikingError("病程创建凭证不可读取", code="persistence_failed") from exc
            validate_command_record(command, cid, self.uri.user_root, profile_id)
            if command["action"] != "create_episode" or command["episode_id"] != episode_id or command["planned_record"] != record or command["expected_record"] is not None:
                raise OpenVikingError("病程创建凭证不匹配", code="persistence_failed")
            if command["state"] != "committed":
                code = "persistence_failed" if command.get("publication_phase") == "preparing" else "workflow_busy"
                raise OpenVikingError("病程尚未完成发布", code=code)
        self.verify_episode_events(profile_id, episode_id)
        return public_episode(record)

    @serialized_write
    def list_episodes(self, profile_id: str) -> List[Dict[str, Any]]:
        profile = self.get_profile(profile_id)
        if profile is None or profile.get("profile_id") != profile_id:
            raise ResourceNotFound("档案不存在或归属不匹配", code="NOT_FOUND")
        root = f"{self.uri.user_root}/profiles/{profile_id}/episodes"
        results: List[Dict[str, Any]] = []
        try:
            children = self.client.list_children_strict(root)
        except ResourceNotFound as exc:
            raise OpenVikingError("病程根目录缺失，不能证明为空", code="persistence_failed") from exc
        for child in children:
            if not isinstance(child, dict) or not child.get("isDir"):
                raise OpenVikingError("病程列表条目损坏", code="persistence_failed")
            eid = child["uri"].rstrip("/").rsplit("/", 1)[-1]
            if child["uri"].rstrip("/") != self.uri.episode_dir(profile_id, eid):
                raise OpenVikingError("病程目录跨作用域", code="persistence_failed")
            try:
                episode = self.get_episode(profile_id, eid)
            except OpenVikingError as exc:
                if exc.code == "workflow_busy":
                    continue
                raise
            if episode is None:
                command = self._target_episode_command(profile_id, eid)
                if command and command.get("schema_version") == "profile_command.v2" and command.get("publication_phase") == "preparing" and command["expected_record"] is None:
                    continue
                raise OpenVikingError("孤儿病程目录缺少发布证据", code="persistence_failed")
            results.append(episode)
        return sorted(results, key=lambda e: e.get("episode_id", ""))


# 全局画像实例
operator_profile_store = OperatorProfileStore()
