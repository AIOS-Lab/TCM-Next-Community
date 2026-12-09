from __future__ import annotations

from app.storage.deletion_local import read_bytes, sha, strict_json

import logging

from app.storage.openviking_client import OpenVikingError
from app.storage.openviking_uri import validate_id
from app.storage.profile_barrier import storage_exclusive, deleting, verified, read_optional
from .outcome import empty_timings, digest_matches, ProfileDeleteOutcome, failure

logger = logging.getLogger(__package__.rsplit(".", 1)[0] + ".profile_deletion_service")


class RecoveryMixin:
    def _blocker(self, pid):
        """只读说明当前阻塞删除的旧命令；任何不可核验都返回 None，绝不猜测。"""
        try:
            principal, _, instance = self._context()
            with storage_exclusive(self.client, self.uri.user_root):
                owner = self._load("owners", pid, pid, instance)
                if not owner or not isinstance(owner.get("command_id"), str):
                    return None
                cid = owner["command_id"]
                record = self._load("commands", cid, pid, instance)
                progress = self._load("progress", cid, pid, instance)
                if not record or not progress or record.get("subject") != principal:
                    return None
                terminal = {"ov": "absent_verified", "local_queue": "queue_verified", "local_journal": "journal_verified"}
                completed = sum(1 for item in progress["items"] if item["item_state"] == terminal[item["kind"]])
                return {"command_id": cid, "state": record["state"], "completed_count": completed,
                        "total_count": len(progress["items"]), "progress_revision": progress["revision"],
                        "can_release": record["state"] in {"prepared", "deleting", "partial"} and progress["revision"] == 0 and completed == 0,
                        "can_resume": record["state"] in {"prepared", "deleting", "partial", "verifying"}}
        except Exception:
            logger.exception('删除阻塞说明不可核验')
            return None

    def recover(self, pid, payload):
        """未完成删除命令的唯一出口：release 仅在证明零删除后释放；resume 只继续原冻结清单。"""
        request = dict(payload) if isinstance(payload, dict) else {}
        if request.get("action") == "reconcile_orphan":
            return self._recover_orphan(pid, request)
        if set(request) != {"command_id", "action", "confirm"}:
            return failure("validation_failed")
        try:
            pid, cid = validate_id(pid), validate_id(request["command_id"])
            action = request["action"]
            if action not in {"release", "resume"} or request["confirm"] is not True:
                return failure("validation_failed")
            principal, _, instance = self._context()
            if action == "release":
                return self._release(pid, cid, principal, instance)
            return self._resume(pid, cid, principal, instance)
        except OpenVikingError as exc:
            return failure(exc.code)
        except (ValueError, TypeError, KeyError):
            return failure("recovery_verification_required")
        except Exception:
            logger.exception('删除恢复操作失败')
            return failure("persistence_failed")

    def _recover_orphan(self, pid, request):
        if request.keys() - {"action", "confirm", "command_id"} or request.get("confirm") is not True:
            return failure("validation_failed")
        try:
            pid = validate_id(pid)
            cid = validate_id(request["command_id"]) if "command_id" in request else None
        except (ValueError, TypeError):
            return failure("validation_failed")
        try:
            principal, _, instance = self._context()
            scope = self.uri.user_root
            reconcile = self.client.reconcile_orphan_profile_deletion
            with storage_exclusive(self.client, scope):
                owner = self._load("owners", pid, pid, instance)
                if owner is not None:
                    owner_cid = validate_id(owner["command_id"])
                    if cid is not None and cid != owner_cid:
                        return failure("command_conflict")
                    cid = owner_cid
                probe = reconcile(scope, pid, cid, confirm=False)
                members = probe["members"] or ([{"profile_id": pid, "command_id": cid}] if cid else [])
                owners = {}
                for member in members:
                    target, command = member["profile_id"], member["command_id"]
                    current = self._load("owners", target, target, instance)
                    if current is not None and (current.get("command_id") != command or current.get("subject") != principal
                                                or current.get("state") != "prepared"):
                        return failure("command_conflict")
                    owners[target] = current
                    progress = self._load("progress", command, target, instance)
                    if progress is not None and (progress["revision"] != 0 or any(
                        item["item_state"] != "pending" or item["intent_at"] is not None or item["verified_at"] is not None
                        for item in progress["items"]
                    )):
                        return failure("progress_recorded")
                    if self._load("tombstones", target, target, instance) is not None:
                        return failure("progress_recorded")
                    record = self._load("commands", command, target, instance)
                    if record is not None and (record.get("subject") != principal or record.get("state") != "prepared"):
                        return failure("recovery_verification_required")
                batch_id = probe["batch_id"]
                if batch_id is not None:
                    batch = self._batch_load(batch_id, principal, instance)
                    if batch is not None and (batch.get("intent") is not None or batch.get("commit_receipt") is not None
                                              or batch.get("phase") != "freeze"
                                              or any(row["completed_items"] != 0 for row in batch["profiles"])):
                        return failure("progress_recorded")
                receipt = reconcile(scope, pid, probe["command_id"], confirm=True)
                expected = {**probe, "state": "abandoned" if probe["state"] == "prepared" else "not_frozen"}
                if receipt != expected:
                    return failure("recovery_verification_required")
                now = int(self._clock())
                for member in members:
                    target, command = member["profile_id"], member["command_id"]
                    current = owners[target]
                    with deleting(target, command):
                        uri = self.uri.profile_deletion("abandonments", command)
                        audit = read_optional(self.client, uri)
                        if audit is None:
                            self._save("abandonments", command, {
                                "schema_version": "profile_delete_abandonment.v1",
                                **member, "subject": principal, "storage_scope": scope,
                                "instance_fingerprint": instance, "batch_id": batch_id,
                                "request_hash": current.get("request_hash") if current else None,
                                "reason": "no_object_deleted", "action": "reconcile_orphan",
                                "released_at": now,
                            }, create=True)
                        else:
                            verified(audit)
                            if any(audit.get(k) != v for k, v in {**member, "subject": principal,
                                    "storage_scope": scope, "instance_fingerprint": instance}.items()):
                                return failure("recovery_verification_required")
                        if current is not None:
                            self._save("owners", target, {**current, "state": "released", "released_at": now,
                                                          "reason": "reconcile_orphan"})
                logger.info("reconcile_orphan profile=%s command=%s batch=%s state=%s", pid, receipt["command_id"],
                            batch_id, receipt["state"])
                return ProfileDeleteOutcome("released", {**receipt, "state": "released",
                    "storage_released": receipt["state"] == "abandoned", "released_at": now})
        except OpenVikingError as exc:
            return failure(exc.code)
        except (ValueError, TypeError, KeyError):
            return failure("recovery_verification_required")
        except Exception:
            logger.exception("孤儿冻结恢复失败")
            return failure("persistence_failed")

    def _verify_local_present(self, item):
        """证明待删本地行/命令仍在；不要求整文件字节一致（允许合法追加）。"""
        path = self._paths()[0 if item["kind"] == "local_queue" else 1]
        if not item["exists"]:
            return
        raw = read_bytes(path)
        if raw is None:
            raise ValueError("本地文件缺失")
        if item["kind"] == "local_queue":
            existing = {sha(line) for line in raw.splitlines(keepends=True)}
            if any(target["line_sha256"] not in existing for target in item["target_lines"]):
                raise ValueError("原队列行已缺失")
            return
        data = strict_json(raw)
        if not isinstance(data, dict):
            raise ValueError("journal 结构损坏")
        if any(cid not in data for cid in item["target_command_ids"]):
            raise ValueError("原命令记录已缺失")
        if any(cid not in data for cid in item.get("retained_unattributed_command_ids") or []):
            raise ValueError("不可归属历史命令被误删")

    def _release(self, pid, cid, principal, instance):
        with storage_exclusive(self.client, self.uri.user_root), deleting(pid, cid):
            owner_uri = self.uri.profile_deletion("owners", pid)
            raw_owner = read_optional(self.client, owner_uri)
            if raw_owner is not None:
                verified(raw_owner)
                if raw_owner.get("command_id") == cid and raw_owner.get("state") == "released":
                    return ProfileDeleteOutcome("released", {"profile_id": pid, "command_id": cid, "state": "released",
                        "completed_count": 0, "total_count": 0, "storage_released": True,
                        "released_at": raw_owner.get("released_at"), "replay": True})
            owner = self._load("owners", pid, pid, instance)
            record = self._load("commands", cid, pid, instance)
            inventory = self._load("inventories", cid, pid, instance)
            progress = self._load("progress", cid, pid, instance)
            if not owner or owner.get("command_id") != cid:
                return failure("command_conflict")
            if not record or not inventory or not progress or record.get("subject") != principal:
                return failure("recovery_verification_required")
            if record["state"] not in {"prepared", "deleting", "partial"}:
                return failure("command_conflict")
            if self._load("tombstones", pid, pid, instance) is not None:
                return failure("recovery_verification_required")
            selected = self._validate_bundle(record, inventory, owner, progress, check_indexes=False)
            if progress["revision"] != 0 or any(item["item_state"] != "pending" for item in progress["items"]):
                return failure("progress_recorded")
            # 放弃的前提是“确实一个对象都没删”：逐项证明待删对象仍在。
            # OV 对象要求内容未变；本地队列/日志允许合法追加，但目标行或命令必须仍在。
            # 任一项不满足都保留原命令，交给 resume，绝不把半删状态当未开始。
            for item in selected:
                if item["kind"] == "ov":
                    self._verify_item(item, deleted=False)
                else:
                    self._verify_local_present(item)
            released_storage = False
            if hasattr(self.client, "abandon_profile_deletion"):
                released_storage = bool(self.client.abandon_profile_deletion(self.uri.user_root, pid, cid))
            now = int(self._clock())
            audit_uri = self.uri.profile_deletion("abandonments", cid)
            existing = read_optional(self.client, audit_uri)
            if existing is not None:
                # 重试保持首次放弃事实；不因重放时间不同而改写审计记录。
                verified(existing)
                if existing.get("profile_id") != pid or existing.get("command_id") != cid:
                    return failure("recovery_verification_required")
                now = existing.get("released_at", now)
            else:
                self._save("abandonments", cid, {
                    "schema_version": "profile_delete_abandonment.v1",
                    "profile_id": pid, "command_id": cid, "subject": principal,
                    "storage_scope": self.uri.user_root, "instance_fingerprint": instance,
                    "request_hash": record["request_hash"], "inventory_digest": record["inventory_digest"],
                    "state_at_release": record["state"], "completed_count": 0, "total_count": len(selected),
                    "released_at": now, "reason": "no_object_deleted",
                }, create=True)
            # 控制记录的物理删除在存储侧按目录重算，实测可达分钟级；释放改用状态写入，
            # 屏障与后续命令都把它当作“不存在”，记录本身留作审计。
            self._save("owners", pid, {**owner, "state": "released", "released_at": now,
                                       "reason": "no_object_deleted"})
            released_owner = read_optional(self.client, owner_uri)
            verified(released_owner)
            if released_owner.get("state") != "released":
                raise OpenVikingError("删除屏障释放回读失败", code="persistence_failed")
            return ProfileDeleteOutcome("released", {"profile_id": pid, "command_id": cid, "state": "released",
                "completed_count": 0, "total_count": len(selected), "storage_released": released_storage,
                "released_at": now})

    def _resume(self, pid, cid, principal, instance):
        with storage_exclusive(self.client, self.uri.user_root), deleting(pid, cid):
            owner = self._load("owners", pid, pid, instance)
            record = self._load("commands", cid, pid, instance)
            if not owner or owner.get("command_id") != cid or not record or record.get("subject") != principal:
                return failure("command_conflict")
            inventory = self._load("inventories", cid, pid, instance)
            progress = self._load("progress", cid, pid, instance)
            if not inventory or not progress:
                return failure("recovery_verification_required")
            self._validate_bundle(record, inventory, owner, progress, check_indexes=False)
            if record["state"] == "deleted":
                return self._response(record, progress, "idempotent_replay")
            return self._execute(record, instance, replay=True)

    def status(self, pid, cid):
        try:
            validate_id(pid); validate_id(cid)
            principal, _, instance = self._context()
            with storage_exclusive(self.client, self.uri.user_root):
                record = self._load("commands", cid, pid, instance)
                if not record or record.get("subject") != principal:
                    return failure("scope_not_found")
                progress = self._load("progress", cid, pid, instance)
                if progress is None:
                    return failure("recovery_verification_required")
                owner = self._load('owners', pid, pid, instance)
                inventory = self._load('inventories', cid, pid, instance)
                if not owner or owner.get('command_id') != cid or not inventory or inventory.get('inventory_digest') != record['inventory_digest'] or not digest_matches(inventory['envelope'], record['inventory_digest']):
                    return failure('recovery_verification_required')
                self._validate_bundle(record, inventory, owner, progress)
                return self._response(record, progress, "status")
        except OpenVikingError as exc:
            if exc.code == 'forbidden':
                # 无主体令牌不是"结果未知"，用 409 冒充会让调用方误以为命令仍在进行。
                return failure('forbidden')
            logger.exception('删除命令状态不可核验')
            return failure("recovery_verification_required")
        except Exception:
            # 状态查询失败必须留下可诊断原因：否则"未完成"与"记录损坏"在外部
            # 完全同形，操作者只能反复重试而无法判断该续办还是该报障。
            logger.exception('删除命令状态不可核验')
            return failure("recovery_verification_required")

    @staticmethod
    def _response(record, progress, result):
        return ProfileDeleteOutcome(result, {"profile_id": record["profile_id"], "command_id": record["command_id"], "state": record["state"], "phase": record["phase"],
            "completed_count": sum(i['item_state'] == {'ov': 'absent_verified', 'local_queue': 'queue_verified', 'local_journal': 'journal_verified'}[i['kind']] for i in progress["items"]), "total_count": len(progress["items"]), "error_code": None, "timings_ms": record.get("timings_ms", empty_timings())})
