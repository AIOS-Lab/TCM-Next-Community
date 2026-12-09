"""档案修改的持久命令受理；仅承诺单 Sidecar 全局写锁边界。

顺序固定为持久 target 屏障公开回读、prepared 存根公开回读、固定业务
记录写入及回读、committed 存根公开回读。prepared 固定目标、完整前后像、
原 HTTP 响应与存储作用域；阶段状态也参与摘要。业务已写而回执失败时先验证
owner→command→planned 连续链，再精确回读，不二次修改。其他命令不能越过
未提交 owner；旧格式或损坏记录不可证明时明确失败，不猜测升级。
"""
import copy
import json
import time
import uuid

from app.domain.feedback import canonical_json_rfc8785, sha256_hex
from app.storage.local_document_store import StorageError, ResourceNotFound
from app.write_lock import SIDECAR_WRITE_LOCK
from app.storage.episode_publication import public_episode, read_object, validate_command_record
from app.storage.profile_store import ARCHIVE_STATE_UNFINISHED


class ProfileCommandError(Exception):
    def __init__(self, code, message, status_code=409):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


class ProfileCommandService:
    def __init__(self, store):
        self.store = store

    def _read(self, uri):
        try:
            return read_object(self.store.client, uri)
        except ResourceNotFound:
            return None
        except (ValueError, TypeError) as exc:
            raise StorageError("命令存根不可解析", code="persistence_failed", uri=uri) from exc

    def _save(self, uri, record, mode):
        content = json.dumps(record, ensure_ascii=False, sort_keys=True, allow_nan=False)
        self.store.client.write_content(uri, content, mode=mode, wait=False)
        if self._read(uri) != record:
            raise StorageError("命令存根公开回读不一致", code="persistence_failed", uri=uri)

    @staticmethod
    def _seal(record):
        data = {k: v for k, v in record.items() if k != "record_sha256"}
        return {**data, "record_sha256": sha256_hex(canonical_json_rfc8785(data))}

    def _validate_record(self, record, cid, profile_id=None):
        return validate_command_record(record, cid, self.store.uri.user_root, profile_id)

    def execute(self, action, payload, profile_id=None):
        """返回 (原 HTTP 状态, 原响应体, 是否重放)，调用者须先完成 HTTP schema 校验。"""
        route = {"create_profile": "/api/v1/profiles", "patch_profile": f"/api/v1/profiles/{profile_id}",
                 "create_episode": f"/api/v1/profiles/{profile_id}/episodes"}[action]
        method = "PATCH" if action == "patch_profile" else "POST"
        if type(payload.get("expected_version")) is not int or payload["expected_version"] < (1 if action == "patch_profile" else 0):
            raise ProfileCommandError("validation_failed", "expected_version 非法", 422)
        request_hash = sha256_hex(canonical_json_rfc8785({"method": method, "route": route,
            "scope": {"user_root": self.store.uri.user_root, "profile_id": profile_id}, "body": payload}))
        cid = payload["command_id"]
        uri = self.store.uri.profile_command(cid)
        with SIDECAR_WRITE_LOCK:
            from app.storage.profile_barrier import assert_writable, assert_command_available
            assert_command_available(self.store.client, self.store.uri.user_root, cid)
            target_pid = profile_id or f"prof-{uuid.uuid5(uuid.NAMESPACE_URL, self.store.uri.user_root + ':' + cid).hex}"
            assert_writable(self.store.client, self.store.uri.user_root, target_pid)
            record = self._read(uri)
            replay = record is not None
            if record is not None:
                self._validate_record(record, cid, profile_id)
                if record.get("request_hash") != request_hash:
                    raise ProfileCommandError("command_conflict", "同命令请求内容不一致")
                if record["action"] == "create_episode":
                    self._acquire_target(record, check_only=record["state"] == "committed")
                    return self._execute_episode(record, uri, True)
                if record.get("state") == "committed":
                    self._acquire_target(record, check_only=True)
                    current = (self.store.get_episode(record["profile_id"], record["episode_id"])
                               if record["action"] == "create_episode" else self.store.get_profile(record["profile_id"]))
                    owner = self._read(self.store.uri.profile_command(f"target-{record['profile_id']}"))
                    if current is None or current.get("profile_id") != record["profile_id"] or owner is None or (owner["command_id"] == cid and current != record["planned_record"]):
                        raise StorageError("已提交命令业务归属不可证明", code="persistence_failed")
                    return record["http_status"], copy.deepcopy(record["response_body"]), True
                if record.get("state") != "prepared":
                    raise StorageError("命令存根状态不可恢复", code="persistence_failed")
            else:
                # owner 只绑定原请求摘要。尚无 prepared 时业务必未写、也未返回成功，
                # 可重建时间；一旦 prepared 存在，必须复用其完整计划与时间，不能重造。
                record = self._prepare(action, payload, profile_id, request_hash)
                if action == "create_profile":
                    from app.core.quota_gate import ProfileQuotaGate
                    ProfileQuotaGate().check_can_create(self.store)
                record = self._seal(record)
                self._validate_record(record, cid, profile_id)
                self._acquire_target(record, allow_missing_current=True)
                self._save(uri, record, "create")
            self._acquire_target(record)
            self._validate_record(record, cid, profile_id)
            if record["action"] == "create_episode":
                return self._execute_episode(record, uri, replay)
            if record["action"] == "create_profile" and self.store.get_profile(record["profile_id"]) is None:
                if replay:
                    raise ProfileCommandError("recovery_verification_required", "旧准备档案无法证明首次创建")
                self.store.prepare_profile_directories(record["profile_id"])
            self.store.apply_profile_command_record(record["action"], record["profile_id"],
                record["episode_id"], record["expected_record"], record["planned_record"])
            committed = self._seal({**record, "state": "committed"})
            self._save(uri, committed, "replace")
            return committed["http_status"], copy.deepcopy(committed["response_body"]), replay

    def _execute_episode(self, record, uri, replay):
        pid, eid = record["profile_id"], record["episode_id"]
        current = self.store.get_episode_raw(pid, eid)
        planned = record["planned_record"]
        v2 = record["schema_version"] == "profile_command.v2"
        if record["state"] == "committed":
            if current != planned:
                raise StorageError("已发布病程元数据缺失或不匹配", code="persistence_failed")
            self.store.get_episode(pid, eid)
            self.store.set_archive_state(pid, ARCHIVE_STATE_UNFINISHED)
            return record["http_status"], copy.deepcopy(record["response_body"]), True
        if not v2:
            if current is None:
                raise ProfileCommandError("recovery_verification_required", "旧准备命令无法证明尚未发布")
            if current != planned:
                raise ProfileCommandError("episode_id_conflict", "旧命令目标不匹配")
            self.store.verify_episode_events(pid, eid)
        elif record["expected_record"] is not None:
            if current != planned:
                raise ProfileCommandError("episode_id_conflict", "既有病程已变化")
            self.store.get_episode(pid, eid)
        else:
            just_crossed = False
            if record["publication_phase"] == "preparing":
                if current is not None:
                    raise StorageError("准备阶段出现未授权元数据", code="persistence_failed")
                self.store.prepare_episode_directories(pid, eid)
                record = self._seal({**record, "publication_phase": "publishing"})
                self._save(uri, record, "replace")
                just_crossed = True
            if current is None:
                if not just_crossed:
                    raise ProfileCommandError("recovery_verification_required", "发布阶段目标缺失，禁止自动重建")
                self.store.apply_profile_command_record("create_episode", pid, eid, None, planned)
                current = self.store.get_episode_raw(pid, eid)
            if current != planned:
                raise ProfileCommandError("episode_id_conflict", "发布目标不匹配")
            self.store.verify_episode_events(pid, eid)
        self.store.set_archive_state(pid, ARCHIVE_STATE_UNFINISHED)
        committed = {**record, "state": "committed"}
        if v2:
            committed["publication_phase"] = "published"
        committed = self._seal(committed)
        self._save(uri, committed, "replace")
        return committed["http_status"], copy.deepcopy(committed["response_body"]), replay

    def _acquire_target(self, record, check_only=False, allow_missing_current=False):
        # 持久目标屏障：不依赖目录枚举或进程内缓存发现未完成命令。
        target = self.store.uri.profile_command(f"target-{record['profile_id']}")
        owner = self._read(target)
        cid = record["command_id"]
        if check_only and owner is None:
            raise StorageError("已提交命令缺少目标链", code="persistence_failed")
        if owner is not None:
            fields = {"schema_version", "profile_id", "command_id", "request_hash", "storage_scope", "record_sha256"}
            if not isinstance(owner, dict) or set(owner) != fields or owner.get("schema_version") != "profile_command_target.v1" or owner.get("profile_id") != record["profile_id"] or owner.get("storage_scope") != self.store.uri.user_root or not isinstance(owner.get("command_id"), str) or owner != self._seal(owner):
                raise StorageError("持久目标屏障损坏", code="persistence_failed")
            previous = self._read(self.store.uri.profile_command(owner["command_id"]))
            if previous is None and allow_missing_current and owner["command_id"] == cid and owner["request_hash"] == record["request_hash"]:
                return
            self._validate_record(previous, owner["command_id"], record["profile_id"])
            if previous["request_hash"] != owner["request_hash"]:
                raise StorageError("持久目标与命令摘要不一致", code="persistence_failed")
            if owner["command_id"] != cid and previous["state"] != "committed":
                raise ProfileCommandError("workflow_busy", "该档案存在未完成持久命令，请先恢复原命令")
            if owner["command_id"] == cid and owner["request_hash"] != record["request_hash"]:
                raise StorageError("当前命令屏障摘要不一致", code="persistence_failed")
        if not check_only and (owner is None or owner["command_id"] != cid):
            self._save(target, self._seal({"schema_version": "profile_command_target.v1",
                "profile_id": record["profile_id"], "command_id": cid,
                "request_hash": record["request_hash"], "storage_scope": self.store.uri.user_root}), "create" if owner is None else "replace")

    def _prepare(self, action, payload, profile_id, request_hash):
        now = int(time.time() * 1000)
        expected = None
        episode_id = payload.get("episode_id")
        status_code = 200
        if action == "create_profile":
            if payload["expected_version"] != 0:
                raise ProfileCommandError("version_conflict", "创建 expected_version 必须为 0")
            profile_id = f"prof-{uuid.uuid5(uuid.NAMESPACE_URL, self.store.uri.user_root + ':' + payload['command_id']).hex}"
            fields = dict(payload["profile"])
            self.store._validate_profile_fields(fields, creating=True)
            planned = {"schema_version": "sample_profile.v1", "profile_id": profile_id,
                "name": fields.get("name"), "gender": fields["gender"], "birth_year": fields.get("birth_year"),
                **{key: fields[key] for key in ("age", "phone") if key in fields},
                "relationship_tag": fields.get("relationship_tag"), "version": 1,
                "archive_state": "unfinished",
                "created_at": now, "updated_at": now}
            status_code, result, key = 201, "created", "profile"
        else:
            profile = self.store.get_profile(profile_id)
            if profile is None or profile.get("profile_id") != profile_id:
                raise ProfileCommandError("scope_not_found", "档案不存在或作用域不匹配", 404)
            if action == "patch_profile":
                fields = dict(payload["profile"])
                self.store._validate_profile_fields(fields)
                if payload["expected_version"] != profile.get("version", 1):
                    raise ProfileCommandError("version_conflict", "档案版本已变化")
                expected = profile
                planned = {**profile, **fields, "version": profile.get("version", 1) + 1, "updated_at": now}
                result, key = "updated", "profile"
            else:
                if payload["expected_version"] != 0:
                    raise ProfileCommandError("version_conflict", "创建 expected_version 必须为 0")
                expected = self.store.get_episode_raw(profile_id, episode_id)
                if expected is not None:
                    self.store.get_episode(profile_id, episode_id)
                else:
                    owner = self._read(self.store.uri.profile_command(f"target-{profile_id}"))
                    if owner is None or owner.get("command_id") != payload["command_id"] or owner.get("request_hash") != request_hash:
                        self.store.get_episode(profile_id, episode_id)
                    self.store.assert_new_episode_target(profile_id, episode_id, payload["command_id"])
                planned = {"profile_id": profile_id, "episode_id": episode_id,
                    "chief_complaint": payload["chief_complaint"], "encounter_type": payload["encounter_type"], "version": 1,
                    "publication_command_id": payload["command_id"]}
                if "source_episode_id" in payload:
                    planned["source_episode_id"] = payload["source_episode_id"]
                result, key, status_code = "created", "episode", 201
                if expected is not None:
                    if any(expected.get(k) != planned.get(k) for k in ("profile_id", "episode_id", "chief_complaint", "encounter_type")):
                        raise ProfileCommandError("episode_id_conflict", "病程 ID 元数据冲突")
                    planned = expected
                    result, status_code = "existing", 200
        if "relationship_tag" in planned and isinstance(planned["relationship_tag"], str) and not planned["relationship_tag"].strip():
            planned["relationship_tag"] = None
        body = {"result": result, key: public_episode(planned) if action == "create_episode" else planned, "version": planned.get("version", 1)}
        publication = {"publication_phase": "preparing"} if action == "create_episode" else {}
        return {**publication, "schema_version": "profile_command.v2" if action == "create_episode" else "profile_command.v1", "command_id": payload["command_id"],
            "request_hash": request_hash, "action": action, "profile_id": profile_id, "episode_id": episode_id,
            "state": "prepared", "http_status": status_code, "response_body": body,
            "expected_record": expected, "planned_record": planned, "storage_scope": self.store.uri.user_root}
