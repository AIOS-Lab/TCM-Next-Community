"""完整清单、持久屏障、逐项意图与原命令续办；只使用公开 Adapter。"""
from __future__ import annotations

from app.storage.deletion_local import strict_json

import logging
import time
from app.core.config_manager import config_manager
from app.core.security import get_current_principal_id
from app.core.activity_registry import activity_registry
from app.core import deletion_identity
from app.core.profile_delete_inventory import InventoryBuilder
from app.storage import openviking_client, openviking_uri
from app.storage.openviking_client import OpenVikingError, ResourceNotFound
from app.storage.openviking_uri import validate_id
from app.storage.profile_barrier import storage_exclusive, deleting, identity, digest, seal, verified, read_optional, assert_writable
from ._profile_deletion.records import RecordsMixin
from ._profile_deletion.batch import BatchMixin
from ._profile_deletion.execution import ExecutionMixin
from ._profile_deletion.recovery import RecoveryMixin
from ._profile_deletion.outcome import (
    TIMING_KEYS, empty_timings, CONFIRM_SUFFIX, digest_matches, deletion_digest,
    ProfileDeleteOutcome, failure,
)

logger = logging.getLogger(__name__)


class ProfileDeletionService(RecordsMixin, BatchMixin, ExecutionMixin, RecoveryMixin):
    _clock = staticmethod(lambda: time.time())

    def __init__(self, client=None, uri=None, *, queue_path=None, journal_path=None):
        self._client, self._uri = client, uri
        self._queue_path, self._journal_path = queue_path, journal_path

    @property
    def client(self):
        return self._client or openviking_client

    @property
    def uri(self):
        return self._uri or openviking_uri

    def _paths(self):
        from app.storage import fact_ledger_store
        from app.core.orchestrator import orchestrator
        return self._queue_path or fact_ledger_store.pending_file, self._journal_path or orchestrator._journal_file

    def _context(self):
        principal = get_current_principal_id()
        if not principal:
            raise OpenVikingError("删除需要可信主体", code="forbidden")
        keys = deletion_identity.initialize()
        instance = deletion_identity.fingerprint(self.client, self.uri.user_root, keys)
        return principal, keys, instance

    def _builder(self, instance):
        queue, journal = self._paths()
        thresholds = config_manager.config.engineering_thresholds
        return InventoryBuilder(self.client, self.uri, instance, queue, journal,
                                thresholds.get("profile_delete_max_objects", 16000), thresholds.get("profile_delete_max_bytes", 2097152))

    def preview(self, pid, version):
        preview_started = time.monotonic()
        try:
            validate_id(pid)
            if type(version) is not int or version < 1:
                return failure("validation_failed")
            principal, keys, instance = self._context()
            if getattr(self.client, 'supports_safe_empty_directory_delete', False) is not True:
                return failure('storage_directory_delete_unsupported')
            with storage_exclusive(self.client, self.uri.user_root):
                assert_writable(self.client, self.uri.user_root, pid)
                envelope, profile, _, command_ids = self._builder(instance).build(pid, version)
            now = int(time.time())
            payload = {"version": 1, "key_id": keys["key_id"], "subject": principal,
                       "instance_fingerprint": instance, "storage_scope": self.uri.user_root, "profile_id": pid,
                       "profile_version": version, "inventory_digest": deletion_digest(envelope), "issued_at": now, "expires_at": now + 600}
            preview_id = deletion_identity.token(payload, keys)
            snapshot_id = 'preview-' + digest({'preview_id': preview_id})
            snapshot = {'schema_version': 'profile_delete_preview.v1', 'profile_id': pid,
                        'command_id': snapshot_id, 'subject': principal,
                        'instance_fingerprint': instance, 'storage_scope': self.uri.user_root,
                        'payload': payload, 'envelope': envelope, 'profile': profile,
                        'command_ids': command_ids}
            # Candidate snapshots never create an owner or claim storage freeze.
            with storage_exclusive(self.client, self.uri.user_root), deleting(pid, snapshot_id):
                existing = self._load('inventories', snapshot_id, pid, instance)
                if existing is None:
                    self._save('inventories', snapshot_id, snapshot, create=True)
                elif existing != seal(snapshot):
                    return failure('inventory_changed')
            selected = [item for item in envelope["items"] if item["disposition"] == "delete"]
            episodes = sorted({i["episode_id"] for i in selected if i.get("episode_id")})
            return ProfileDeleteOutcome("preview", {"preview_id": deletion_identity.token(payload, keys),
                "timings_ms": {**empty_timings(), "preview_ms": max(0, (time.monotonic() - preview_started) * 1000)},
                "profile_id": pid, "profile_name": profile["name"], "profile_version": version,
                "instance_fingerprint": instance, "inventory_digest": payload["inventory_digest"], "generated_at": now,
                "items": [{"object_id": digest({"kind": i["kind"], "id": i["object_id"]}), "kind": i["kind"],
                           "owner_profile_id": pid, "episode_id": i.get("episode_id"), "content_digest": i.get("expected_digest", i.get("original_sha256")), "disposition": "delete"} for i in selected],
                "episode_count": len(episodes), "episode_ids": episodes, "total_count": len(selected),
                "deletes": ["档案、全部病程、草稿与归档记录", "反馈注记、关联受理和旧业务命令", "本档案应急队列及命令日志内容"],
                "rebuilds": ["受影响共享摘要及目录向量按剩余原始对象重建"] if any(i['disposition'] == 'rebuild' for i in envelope['items']) else [],
                "retains": envelope["exclusions"], "exclusions": envelope["exclusions"],
                "confirmation_hint": f"输入档案姓名 + 「{CONFIRM_SUFFIX}」以确认", "irreversible": True})
        except ResourceNotFound:
            return failure("scope_not_found")
        except OpenVikingError as exc:
            outcome = failure(exc.code)
            if exc.code == 'deleting':
                # 只读报告：让界面知道这条未完成命令是“从未删过任何对象”还是“已删了一部分”，
                # 从而给出唯一合法的下一步，而不是只留一个禁用的确认按钮。
                blocker = self._blocker(pid)
                if blocker is not None:
                    outcome.body['blocker'] = blocker
            return outcome
        except Exception:
            logger.exception('档案删除预览清单不可用')
            return failure("inventory_unavailable")

    def delete_profile(self, payload):
        request = dict(payload) if isinstance(payload, dict) else {}
        if set(request) != {"profile_id", "command_id", "expected_version", "preview_id", "inventory_digest", "confirmation"}:
            return failure("validation_failed")
        try:
            pid, cid = validate_id(request["profile_id"]), validate_id(request["command_id"])
            if type(request["expected_version"]) is not int or request["expected_version"] < 1 or not isinstance(request["confirmation"], str):
                return failure("validation_failed")
            principal, keys, instance = self._context()
            preview = deletion_identity.verify_token(request["preview_id"], keys, expiry=False)
            if (preview["subject"], preview["instance_fingerprint"], preview["storage_scope"], preview["profile_id"], preview["profile_version"], preview["inventory_digest"]) != (principal, instance, self.uri.user_root, pid, request["expected_version"], request["inventory_digest"]):
                return failure("command_conflict")
            request_hash = deletion_identity.mac({"subject": principal, "instance": instance, "scope": self.uri.user_root, "request": request}, keys, preview["key_id"])
            with storage_exclusive(self.client, self.uri.user_root), deleting(pid, cid):
                owner = self._load("owners", pid, pid, instance)
                record = self._load("commands", cid, pid, instance)
                if owner is not None and (owner.get("command_id") != cid or owner.get("request_hash") != request_hash):
                    return failure("deleting")
                if record is not None:
                    if owner is None or record.get("request_hash") != request_hash or record.get("subject") != principal:
                        return failure("command_conflict")
                    return self._execute(record, instance, replay=True)
                def reject(code):
                    outcome = failure(code)
                    if owner is None:
                        outcome.body.update(profile_id=pid, command_id=cid, no_deletion_intent=True)
                    return outcome
                if getattr(self.client, 'supports_safe_empty_directory_delete', False) is not True:
                    return reject('storage_directory_delete_unsupported')
                if activity_registry.is_busy():
                    return reject("workflow_busy")
                from app.core.feedback_session_manager import feedback_session_manager
                if feedback_session_manager._active_commands:
                    return reject("workflow_busy")
                if owner is None and preview["expires_at"] <= int(time.time()):
                    return reject("preview_expired")
                if owner is None:
                    assert_writable(self.client, self.uri.user_root, pid)
                try:
                    snapshot_id = 'preview-' + digest({'preview_id': request['preview_id']})
                    snapshot = self._load('inventories', snapshot_id, pid, instance)
                    if snapshot is not None and hasattr(self.client, 'prepare_profile_deletion'):
                        if snapshot.get('payload') != preview or snapshot.get('subject') != principal:
                            return reject('inventory_changed')
                        envelope, profile, command_ids = snapshot['envelope'], snapshot['profile'], snapshot['command_ids']
                        current = strict_json(self.client.read_content(self.uri.profile(pid)))
                        if type(current.get('version', 1)) is not int or current.get('version', 1) != request['expected_version']:
                            return reject('version_conflict')
                        if current != profile:
                            return reject('inventory_changed')
                        # OV prepare independently verifies the frozen OV closure.
                        # Local baselines have no trusted generation: check bytes.
                        for item in envelope['items']:
                            if item['kind'] != 'ov':
                                self._verify_item(item, deleted=False)
                    else:
                        # Legacy adapters cannot validate a frozen closure.
                        envelope, profile, _, command_ids = self._builder(instance).build(pid, request["expected_version"])
                except OpenVikingError as exc:
                    return reject(exc.code)
                except Exception:
                    logger.exception('删除执行前的清单重建不可用')
                    return reject('inventory_unavailable')
                if not digest_matches(envelope, preview["inventory_digest"]):
                    return reject("inventory_changed")
                if request["confirmation"] != profile["name"] + CONFIRM_SUFFIX:
                    return reject("validation_failed")
                common = {"profile_id": pid, "command_id": cid, "subject": principal, "storage_scope": self.uri.user_root,
                          "instance_fingerprint": instance, "storage_identity": identity(self.client, self.uri.user_root), "request_hash": request_hash}
                inventory = self._load("inventories", cid, pid, instance)
                expected = seal({**common, "schema_version": "profile_delete_inventory_record.v1", "inventory_digest": deletion_digest(envelope), "envelope": envelope, "command_ids": sorted(set(command_ids + [cid]))})
                expected_owner = {**common, "schema_version": "profile_delete_owner.v1", "state": "prepared"}
                if (inventory is not None and (owner is None or inventory != expected)) or (owner is not None and owner != seal(expected_owner)):
                    return failure("recovery_verification_required")
                if self._load("progress", cid, pid, instance) is not None:
                    return failure("recovery_verification_required")
                _, _, tombstone = self._validate_controls(common, expected)
                if tombstone is not None:
                    return failure("recovery_verification_required")
                # An owner/inventory-only crash is repaired only after all existing
                # credentials have been verified, before any new control write.
                if owner is None:
                    existing_owner = read_optional(self.client, self.uri.profile_deletion("owners", pid))
                    if existing_owner is None:
                        owner = self._save("owners", pid, expected_owner, create=True)
                    else:
                        verified(existing_owner)
                        if existing_owner.get("state") != "released":
                            return failure("deleting")
                        # 已释放的 owner 只是审计记录；新命令接管同一屏障槽位。
                        owner = self._save("owners", pid, expected_owner)
                if inventory is None:
                    self._save("inventories", cid, expected, create=True)
                now = int(time.time())
                record = self._save("commands", cid, {**common, "schema_version": "profile_delete_command.v2", "expected_version": request["expected_version"],
                    "inventory_digest": deletion_digest(envelope), "inventory_reference": self.uri.profile_deletion("inventories", cid),
                    "state": "prepared", "phase": "prepared", "created_at": now, "updated_at": now}, create=True)
                return self._execute(record, instance, replay=False)
        except OpenVikingError as exc:
            return failure(exc.code)
        except (ValueError, TypeError, KeyError):
            return failure("recovery_verification_required")
        except Exception:
            return failure("persistence_failed")


profile_deletion_service = ProfileDeletionService()


def preview_profile_deletion(profile_id, expected_version):
    return profile_deletion_service.preview(profile_id, expected_version)
