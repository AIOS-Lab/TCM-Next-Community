from __future__ import annotations

from app.storage.deletion_local import execute_local, sha, strict_json, verify_local, verify_local_settled

import logging
import json
import time
from app.core.profile_delete_inventory import raw_digest
from app.storage.openviking_client import OpenVikingError, ResourceNotFound
from app.storage.profile_barrier import identity, digest, seal, read_optional, content_profiles
from .outcome import empty_timings, digest_matches, ProfileDeleteOutcome, failure

logger = logging.getLogger(__package__.rsplit(".", 1)[0] + ".profile_deletion_service")


class ExecutionMixin:
    def _execute(self, record, instance, replay):
        import uuid
        from app.storage import profile_barrier
        scope = digest({'identity': identity(self.client, self.uri.user_root), 'scope': self.uri.user_root})
        worker = str(uuid.uuid4())
        args = None
        try:
            lease = profile_barrier.acquire_execution_lease(scope, record['command_id'], worker)
            args = (scope, record['command_id'], worker, lease['fencing_token'])
            if lease['state'] == 'fencing':
                pid, cid = record['profile_id'], record['command_id']
                inventory = self._load('inventories', cid, pid, instance)
                owner = self._load('owners', pid, pid, instance)
                self._validate_inventory(record, inventory, owner)
                progress = self._load('progress', cid, pid, instance)
                if progress is not None:
                    self._validate_bundle(record, inventory, owner, progress)
                elif record['state'] != 'prepared':
                    return failure('recovery_verification_required')
                if not hasattr(self.client, 'prepare_profile_deletion'):
                    return failure('recovery_verification_required')
                receipt = self.client.prepare_profile_deletion(inventory['envelope'], cid)
                if not receipt or receipt.get('command_id') != cid or receipt.get('state') not in {'prepared', 'committed'}:
                    return failure('recovery_verification_required')
                profile_barrier.confirm_execution_lease_fencing(*args, isolation_verified=True)
            profile_barrier.renew_execution_lease(*args)
            return self._execute_leased(record, instance, replay)
        except (ValueError, profile_barrier.ExecutionLeaseError):
            return failure('recovery_verification_required')
        finally:
            if args is not None:
                try:
                    profile_barrier.release_execution_lease(*args)
                except profile_barrier.ExecutionLeaseError:
                    pass

    def _execute_leased(self, record, instance, replay):
        pid, cid = record["profile_id"], record["command_id"]
        started = self._clock()
        inventory = self._load("inventories", cid, pid, instance)
        owner = self._load("owners", pid, pid, instance)
        if not inventory or not owner or owner.get("command_id") != cid or inventory.get("request_hash") != record["request_hash"] or inventory.get("inventory_digest") != record["inventory_digest"] or not digest_matches(inventory["envelope"], record["inventory_digest"]):
            return failure("recovery_verification_required")
        self._validate_inventory(record, inventory, owner)
        items = inventory["envelope"]["items"]
        selected = [i for i in items if i["disposition"] == "delete"]
        selected.sort(key=lambda i: (i['kind'], i['object_id']))
        execution = sorted(range(len(selected)), key=lambda n: (2 if selected[n]['kind'] == 'ov' and selected[n]['is_directory'] else 1 if selected[n]['kind'] == 'ov' else 0, -selected[n]['object_id'].count('/'), selected[n]['object_id']))
        progress = self._load("progress", cid, pid, instance)
        if progress is not None:
            self._validate_bundle(record, inventory, owner, progress, check_indexes=record['state'] == 'deleted')
        elif record['state'] != 'prepared':
            return failure('recovery_verification_required')
        common = {k: record[k] for k in ("profile_id", "command_id", "subject", "storage_scope", "instance_fingerprint", "storage_identity", "request_hash")}
        missing_indexes, stale_indexes, _ = self._validate_controls(common, inventory)
        for old_cid, expected_index in missing_indexes:
            self._save('command-index', old_cid, expected_index, create=True)
        # 旧索引绑定的是“已释放且零删除”的命令：用新命令的绑定覆盖，
        # 这条业务命令从未真正被删除，接管是唯一的正确归属。
        for old_cid, expected_index in stale_indexes:
            self._save('command-index', old_cid, expected_index)
        if progress is None:
            if record["state"] != "prepared":
                return failure("recovery_verification_required")
            progress = self._save("progress", cid, {"command_id": cid, "schema_version": "profile_delete_progress.v1", "inventory_digest": record["inventory_digest"], "revision": 0,
                "items": [{"kind": i["kind"], "object_id": i["object_id"], "item_state": "pending", "intent_at": None, "verified_at": None} for i in selected]}, create=True)
        if progress.get("inventory_digest") != record["inventory_digest"] or [(i["kind"], i["object_id"]) for i in progress["items"]] != [(i["kind"], i["object_id"]) for i in selected]:
            return failure("recovery_verification_required")
        self._validate_bundle(record, inventory, owner, progress)
        timings = empty_timings()
        stage, stage_started = "freeze_ms", time.monotonic()
        def finish_stage():
            timings[stage] = max(0, (time.monotonic() - stage_started) * 1000)
        try:
            if record["state"] == "deleted":
                return self._response(record, progress, "idempotent_replay")
            storage_state = 'prepared'
            if hasattr(self.client, 'prepare_profile_deletion'):
                prepared = self.client.prepare_profile_deletion(inventory['envelope'], cid)
                if prepared is not None:
                    if prepared.get('command_id') != cid or prepared.get('state') not in {'prepared', 'committed'}:
                        raise ValueError('原存储命令状态不可核验')
                    storage_state = prepared['state']
            finish_stage()
            if storage_state == 'committed':
                stage, stage_started = 'commit_rebuild_ms', time.monotonic()
                # OV's durable original receipt proves pre-commit preservation.
                # Legal subsequent writes cannot be compared to its old snapshot.
                self._verify_committed_targets(selected, progress)
                receipt = self.client.commit_profile_deletion(self.uri.user_root, pid, cid)
                self._validate_commit_receipt(receipt, items, cid)
                record = self._advance(record, 'verifying')
            else:
                stage, stage_started = "item_ms", time.monotonic()
                record = self._advance(record, "deleting")
                for index in execution:
                    item = selected[index]
                    current = progress["items"][index]
                    if current["item_state"] == "pending":
                        self._verify_item(item, deleted=False)
                        progress = self._step(progress, index, "intent_recorded")
                        current = progress["items"][index]
                    terminal = {"ov": "absent_verified", "local_queue": "queue_verified", "local_journal": "journal_verified"}[item["kind"]]
                    already_done = current["item_state"] == terminal
                    if current["item_state"] == "intent_recorded":
                        self._delete_item(item, record)
                        progress = self._step(progress, index, terminal)
                    # 本轮刚删的项走严格字节回读；续办中已终态的项只作语义核验，
                    # 否则删除后的合法追加会被误判成版本变化（§10.7 R3）。
                    # _delete_item already performed the independent OV readback
                    # before absent_verified was persisted. Recovery still rechecks
                    # old terminal evidence; local verification is unchanged.
                    if already_done or item['kind'] != 'ov':
                        self._verify_item(item, deleted=True, settled=already_done)
                finish_stage()
                stage, stage_started = "commit_rebuild_ms", time.monotonic()
                record = self._advance(record, "verifying")
                # The extension commits under its write gate and verifies the
                # complete frozen closure itself. Repeating a full HTTP crawl
                # here adds no authority; legacy adapters still need it.
                if not hasattr(self.client, 'commit_profile_deletion'):
                    self._verify_all(items, progress)
                if hasattr(self.client, 'commit_profile_deletion'):
                    receipt = self.client.commit_profile_deletion(self.uri.user_root, pid, cid)
                    self._validate_commit_receipt(receipt, items, cid)
            self._purge_memory(pid)
            tombstone = self._load("tombstones", pid, pid, instance)
            expected = {**common, "schema_version": "profile_deleted_tombstone.v1", "inventory_digest": record["inventory_digest"], "state": "deleted"}
            if tombstone is None:
                self._save("tombstones", pid, expected, create=True)
            elif tombstone != seal(expected):
                return failure("recovery_verification_required")
            self._save("owners", pid, {**owner, "state": "committed"})
            finish_stage()
            record = self._advance({**record, "timings_ms": timings}, "deleted")
            logger.info('档案删除完成 profile=%s command=%s 项=%d 用时=%.1fs',
                        pid, cid, len(progress["items"]), self._clock() - started)
            return self._response(record, progress, "deleted")
        except Exception as exc:
            logger.warning('档案删除中断: %s (%s)', type(exc).__name__, getattr(exc, 'code', 'verification_failed'), exc_info=True)
            try:
                finish_stage()
                self._advance({**record, "timings_ms": timings}, "partial")
            except Exception:
                pass
            return ProfileDeleteOutcome("persistence_failed", {"profile_id": pid, "command_id": cid, "state": "partial", "phase": record["phase"], "timings_ms": timings,
                "error": {"code": exc.code if isinstance(exc, OpenVikingError) else "recovery_verification_required"}, "message": "删除未完成；保留原命令，核验后续办"})

    def _advance(self, record, state):
        return self._save("commands", record["command_id"], {**record, "state": state, "phase": state, "updated_at": int(self._clock())})

    def _step(self, progress, index, state):
        if read_optional(self.client, self.uri.profile_deletion("progress", progress["command_id"])) != progress:
            raise ValueError("进度 CAS 版本变化")
        states = {"pending": {"intent_recorded"}, "intent_recorded": {"absent_verified", "queue_verified", "journal_verified"}}
        if state not in states.get(progress["items"][index]["item_state"], set()):
            raise ValueError("非法进度跳转")
        items = [dict(i) for i in progress["items"]]
        items[index].update(item_state=state, **{("intent_at" if state == "intent_recorded" else "verified_at"): int(self._clock())})
        return self._save("progress", progress["command_id"], {**progress, "items": items, "revision": progress["revision"] + 1})

    def _verify_item(self, item, deleted, *, settled=False):
        if item["kind"] == "ov":
            try:
                stat = self.client.stat_strict(item["logical_uri"])
            except ResourceNotFound:
                if deleted:
                    return
                raise ValueError("意图前对象缺失")
            if deleted:
                raise ValueError("目标对象仍存在")
            if stat.get("isDir") != item["is_directory"]:
                raise ValueError("对象类型变化")
            if not item["is_directory"] and raw_digest(self.client.read_content(item["logical_uri"])) != item["expected_digest"]:
                raise ValueError("对象内容已变化")
        else:
            path = self._paths()[0 if item["kind"] == "local_queue" else 1]
            if settled:
                # 续办终态：进度已证明该项完成（或本就无需删除），只作语义核验，
                # 容忍删除提交后的合法追加。执行当下仍走 verify_local 严格字节回读。
                verify_local_settled(item, path, deleted=deleted)
            else:
                verify_local(item, path, planned=deleted)

    def _delete_item(self, item, record=None):
        if item["kind"] != "ov":
            path = self._paths()[0 if item["kind"] == "local_queue" else 1]
            def planner(raw):
                if item["kind"] == "local_queue":
                    lines = raw.splitlines(keepends=True)
                    targets = item["target_lines"]
                    removed = {i["ordinal"] for i in targets}
                    if any(i["ordinal"] >= len(lines) or sha(lines[i["ordinal"]]) != i["line_sha256"] for i in targets):
                        raise ValueError("队列原行不一致")
                    return b"".join(line for n, line in enumerate(lines) if n not in removed), targets
                data = strict_json(raw)
                targets = item["target_command_ids"]
                if any(cid not in data for cid in targets):
                    raise ValueError("journal 原命令缺失")
                return json.dumps({k: v for k, v in data.items() if k not in targets}, ensure_ascii=False, sort_keys=True, allow_nan=False).encode("utf-8"), targets
            execute_local(item, path, planner)
            return
        uri = item["logical_uri"]
        if hasattr(self.client, 'delete_profile_item'):
            receipt = self.client.delete_profile_item(self.uri.user_root, record['profile_id'], record['command_id'], uri)
            if not isinstance(receipt, dict) or receipt.get('command_id') != record['command_id'] or receipt.get('uri') != uri or receipt.get('state') != 'absent':
                raise OpenVikingError('逐项回执绑定不一致', code='recovery_verification_required')
            self._verify_item(item, deleted=True)
            return
        try:
            self.client.stat_strict(uri)
        except ResourceNotFound:
            return
        self._verify_item(item, deleted=False)
        if item["is_directory"] and self.client.list_children_strict(uri):
            raise ValueError("目录不为空，拒绝扩大范围")
        if self.client.delete_content(uri, wait=True) is not True:
            raise ValueError("删除返回值未确认")
        self._verify_item(item, deleted=True)

    def _verify_all(self, items, progress):
        for item in items:
            if item['disposition'] != 'rebuild':
                # 终态复核允许删除后追加的合法写，但仍逐语义核对目标与保留项。
                self._verify_item(item, deleted=item["disposition"] == "delete", settled=True)
        terminal = {"ov": "absent_verified", "local_queue": "queue_verified", "local_journal": "journal_verified"}
        if any(p["item_state"] != terminal[p["kind"]] for p in progress["items"]):
            raise ValueError("仍有未决对象")
        # 再枚举同一闭包，不能仅验证旧清单中已知对象而漏掉迟到新增。
        builder = self._builder('verification')
        builder.discover_scope()
        retained = {i['logical_uri'] for i in items if i['kind'] == 'ov' and i['disposition'] in {'retain', 'rebuild'}}
        if set(builder.nodes) != retained:
            raise ValueError('最终枚举与冻结保留清单不一致')

    @staticmethod
    def _purge_memory(pid):
        from app.core.orchestrator import orchestrator
        from app.core.feedback_session_manager import feedback_session_manager as manager
        orchestrator.purge_deleted_profile(pid)
        ids = {sid for sid, s in manager._sessions.items() if s.profile_id == pid}
        if any(sid in manager._active_commands for sid in ids):
            raise ValueError("反馈活动尚未结束")
        for sid in ids:
            manager._sessions.pop(sid, None)
            manager._principals.pop(sid, None)
        for key in list(manager._command_records):
            if key[0] in ids or pid in content_profiles(manager._command_records[key]):
                manager._command_records.pop(key, None)
        for key, value in list(manager._frozen_snapshots.items()):
            if hasattr(value, "model_dump"):
                value = value.model_dump(mode="json")
            if pid in content_profiles(value):
                manager._frozen_snapshots.pop(key, None)
                manager._frozen_selected.pop(key, None)
        for key in list(manager._episode_reservations):
            if key[0] == pid:
                manager._episode_reservations.pop(key, None)
