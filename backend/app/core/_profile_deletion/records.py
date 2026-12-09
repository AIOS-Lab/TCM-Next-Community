from __future__ import annotations

from app.storage.deletion_local import strict_json

import json
from app.storage.openviking_client import OpenVikingError
from app.storage.profile_barrier import seal, verified, read_optional, content_profiles
from .outcome import TIMING_KEYS, digest_matches


class RecordsMixin:
    def _save(self, kind, identifier, record, *, create=False):
        uri = self.uri.profile_deletion(kind, identifier)
        record = seal(record)
        raw = json.dumps(record, ensure_ascii=False, sort_keys=True, allow_nan=False)
        if hasattr(self.client, 'write_deletion_control'):
            self.client.write_deletion_control(uri, raw, mode='create' if create else 'replace')
        else:
            self.client.write_content(uri, raw, mode="create" if create else "replace", wait=False)
        if read_optional(self.client, uri) != record:
            raise OpenVikingError("删除凭证公开回读不一致", code="persistence_failed")
        return record

    def _load(self, kind, identifier, pid, instance):
        record = read_optional(self.client, self.uri.profile_deletion(kind, identifier))
        if record is not None:
            verified(record)
            if kind == 'progress':
                if set(record) != {'schema_version', 'command_id', 'inventory_digest', 'revision', 'items', 'record_sha256'} or record.get('command_id') != identifier or type(record.get('revision')) is not int:
                    raise ValueError('进度字段不完整')
                return record
            if record.get("profile_id") != pid or record.get("instance_fingerprint") != instance or record.get("storage_scope") != self.uri.user_root:
                raise OpenVikingError("删除凭证作用域不一致", code="command_conflict")
            # 已释放的 owner 不再是活动命令：对后续删除等同于不存在，但记录保留作审计。
            if kind == 'owners' and record.get('state') == 'released':
                return None
        return record

    def _validate_inventory(self, record, inventory, owner):
        """The digest authenticates bytes; validate the frozen protocol before writes."""
        common_keys = ('profile_id', 'command_id', 'subject', 'storage_scope', 'instance_fingerprint', 'storage_identity', 'request_hash')
        common = {k: record[k] for k in common_keys}
        fields = set(common_keys) | {'schema_version', 'expected_version', 'inventory_digest', 'inventory_reference', 'state', 'phase', 'created_at', 'updated_at', 'record_sha256'}
        if 'timings_ms' in record:
            fields.add('timings_ms')
            if set(record['timings_ms']) != set(TIMING_KEYS) or any(v is not None and (type(v) not in (int, float) or v < 0) for v in record['timings_ms'].values()):
                raise ValueError('阶段计时不可核验')
        if set(record) != fields or record['schema_version'] != 'profile_delete_command.v2' or record['state'] not in {'prepared', 'deleting', 'partial', 'verifying', 'deleted'} or record['phase'] != record['state']:
            raise ValueError('命令字段或阶段不可核验')
        if any(type(record[k]) is not int or record[k] < (1 if k == 'expected_version' else 0) for k in ('expected_version', 'created_at', 'updated_at')):
            raise ValueError('命令数值字段不可核验')
        if not inventory or not owner or any(value.get(k) != v for value in (inventory, owner) for k, v in common.items()):
            raise ValueError('清单、owner和命令绑定不一致')
        if (set(owner) != set(common_keys) | {'schema_version', 'state', 'record_sha256'} or
                set(inventory) != set(common_keys) | {'schema_version', 'inventory_digest', 'envelope', 'command_ids', 'record_sha256'} or
                owner.get('schema_version') != 'profile_delete_owner.v1' or owner.get('state') not in {'prepared', 'committed'} or inventory.get('schema_version') != 'profile_delete_inventory_record.v1'):
            raise ValueError('owner或清单schema不一致')
        commands = inventory.get('command_ids')
        if not isinstance(commands, list) or any(not isinstance(c, str) or not c for c in commands) or commands != sorted(set(commands)) or record['command_id'] not in commands:
            raise ValueError('持久去重索引清单不可核验')
        envelope = inventory['envelope']
        if (set(envelope) != {'schema_version', 'instance_fingerprint', 'storage_scope', 'profile_id', 'expected_version', 'items', 'exclusions'} or envelope['schema_version'] != 'profile_delete_inventory.v1'
                or any(envelope[k] != record[k] for k in ('instance_fingerprint', 'storage_scope', 'profile_id', 'expected_version'))
                or inventory['inventory_digest'] != record['inventory_digest'] or not digest_matches(envelope, record['inventory_digest'])
                or record['inventory_reference'] != self.uri.profile_deletion('inventories', record['command_id'])):
            raise ValueError('清单摘要或身份不一致')
        import re
        rows = envelope['items']
        if not isinstance(rows, list) or not rows or [(i['kind'], i['object_id']) for i in rows] != sorted({(i['kind'], i['object_id']) for i in rows}):
            raise ValueError('清单项顺序或唯一性不可核验')
        for item in rows:
            kind, disposition = item['kind'], item['disposition']
            if disposition not in {'delete', 'retain', 'rebuild'} or kind not in {'ov', 'local_queue', 'local_journal'}:
                raise ValueError('清单kind或处置未知')
            if kind == 'ov':
                fields = {'kind', 'object_id', 'logical_uri', 'storage_identity', 'object_version', 'is_directory', 'owner_profile_id', 'episode_id', 'expected_digest', 'disposition'}
                if set(item) != fields or type(item['is_directory']) is not bool or item['logical_uri'] != item['object_id'] or not item['logical_uri'].startswith(record['storage_scope'] + '/') or item['storage_identity'] != record['instance_fingerprint']:
                    raise ValueError('OV清单字段或身份错误')
                digest_invalid = item['expected_digest'] is not None if item['is_directory'] else not isinstance(item['expected_digest'], str) or not re.fullmatch(r'[a-f0-9]{64}', item['expected_digest'])
                if digest_invalid:
                    raise ValueError('OV清单摘要类型错误')
                if disposition == 'delete' and item['owner_profile_id'] != record['profile_id']:
                    raise ValueError('删除项不属于目标')
                if disposition == 'rebuild' and (item['is_directory'] or item['logical_uri'].rsplit('/', 1)[-1] not in {'.abstract.md', '.overview.md'}):
                    raise ValueError('非法重建项')
            else:
                key = 'target_lines' if kind == 'local_queue' else 'target_command_ids'
                fields = {'kind', 'object_id', 'owner_profile_id', 'disposition', 'exists', 'original_sha256', 'original_length', 'planned_sha256', 'planned_length', key}
                if kind == 'local_journal':
                    fields = fields | {'retained_unattributed_command_ids'}
                if set(item) != fields or type(item['exists']) is not bool or item['owner_profile_id'] != record['profile_id'] or disposition == 'rebuild' or not isinstance(item[key], list):
                    raise ValueError('本地清单字段错误')
                for prefix in ('original', 'planned'):
                    h, n = item[prefix + '_sha256'], item[prefix + '_length']
                    invalid = (not isinstance(h, str) or not re.fullmatch(r'[a-f0-9]{64}', h) or type(n) is not int or n < 0) if item['exists'] else h is not None or n is not None
                    if invalid:
                        raise ValueError('本地清单哈希或长度错误')
                if bool(item[key]) != (disposition == 'delete'):
                    raise ValueError('本地处置与目标集合错误')
                if kind == 'local_journal':
                    retained = item['retained_unattributed_command_ids']
                    if (not isinstance(retained, list) or retained != sorted(set(retained))
                            or any(not isinstance(c, str) or not c for c in retained) or set(retained) & set(item[key])):
                        raise ValueError('历史不可归属命令登记错误')
        selected = [i for i in rows if i['disposition'] == 'delete']
        if not any(i['kind'] == 'ov' and i['logical_uri'] == self.uri.profile(record['profile_id']) and not i['is_directory'] for i in selected):
            raise ValueError('清单缺少目标档案元数据')
        return common, selected

    def _abandoned_predecessor(self, previous, common):
        """旧去重索引若绑定到一条“证明零删除后已释放”的命令，可由新命令接管。

        只能接管：同一档案/实例、同一 request_hash、且存在对应放弃审计。
        其余任何不一致仍按持久绑定冲突拒绝。
        """
        try:
            if not isinstance(previous, dict) or previous.get('schema_version') != 'profile_deleted_command_index.v1':
                return False
            if any(previous.get(key) != common.get(key) for key in ('profile_id', 'storage_scope', 'instance_fingerprint', 'storage_identity')):
                return False
            cid = previous.get('command_id')
            if not isinstance(cid, str) or not cid or not isinstance(previous.get('request_hash'), str):
                return False
            audit = read_optional(self.client, self.uri.profile_deletion('abandonments', cid))
            if audit is None:
                return False
            verified(audit)
            return (audit.get('schema_version') == 'profile_delete_abandonment.v1'
                    and audit.get('profile_id') == common['profile_id']
                    and audit.get('command_id') == cid
                    and audit.get('request_hash') == previous.get('request_hash')
                    and audit.get('reason') == 'no_object_deleted')
        except Exception:
            return False

    def _validate_controls(self, common, inventory, *, require_indexes=False, require_tombstone=False):
        """Read every existing index/tombstone before publishing or repairing control."""
        missing, stale = [], []
        for old_cid in inventory['command_ids']:
            expected = {**common, 'schema_version': 'profile_deleted_command_index.v1', 'original_command_id': old_cid}
            previous = read_optional(self.client, self.uri.profile_deletion('command-index', old_cid))
            if previous is None:
                missing.append((old_cid, expected))
            elif previous != seal(expected):
                if not self._abandoned_predecessor(previous, common):
                    raise ValueError('旧命令持久去重绑定不一致')
                stale.append((old_cid, expected))
        tombstone = self._load('tombstones', common['profile_id'], common['profile_id'], common['instance_fingerprint'])
        expected = seal({**common, 'schema_version': 'profile_deleted_tombstone.v1', 'inventory_digest': inventory['inventory_digest'], 'state': 'deleted'})
        if tombstone is not None and tombstone != expected:
            raise ValueError('既存墓碑绑定不一致')
        if (require_indexes and missing) or (require_tombstone and tombstone is None):
            raise ValueError('完成凭证缺失，不补铸假完成')
        return missing, stale, tombstone

    def _validate_bundle(self, record, inventory, owner, progress, *, check_indexes=True):
        common, selected = self._validate_inventory(record, inventory, owner)
        identities = [(i['kind'], i['object_id']) for i in selected]
        if (not progress or progress.get('schema_version') != 'profile_delete_progress.v1' or progress.get('inventory_digest') != record['inventory_digest']
                or progress.get('command_id') != record['command_id'] or type(progress.get('revision')) is not int or progress['revision'] < 0
                or [(i['kind'], i['object_id']) for i in progress['items']] != identities):
            raise ValueError('进度清单、命令或revision不一致')
        terminal = {'ov': 'absent_verified', 'local_queue': 'queue_verified', 'local_journal': 'journal_verified'}
        revision = 0
        for item in progress['items']:
            state = item['item_state']
            if set(item) != {'kind', 'object_id', 'item_state', 'intent_at', 'verified_at'} or state not in {'pending', 'intent_recorded', terminal[item['kind']]}:
                raise ValueError('进度项字段或kind终态错误')
            rank = 0 if state == 'pending' else 1 if state == 'intent_recorded' else 2
            revision += rank
            for key, present in (('intent_at', rank >= 1), ('verified_at', rank == 2)):
                invalid = (type(item[key]) is not int or item[key] < 0) if present else item[key] is not None
                if invalid:
                    raise ValueError('进度项时间与状态错误')
        if revision != progress['revision']:
            raise ValueError('进度revision与单调转换次数不一致')
        self._validate_controls(common, inventory, require_indexes=check_indexes, require_tombstone=record['state'] == 'deleted')
        if record['state'] == 'deleted':
            if owner['state'] != 'committed' or any(i['item_state'] != terminal[i['kind']] for i in progress['items']):
                raise ValueError('完成进度、owner或墓碑绑定不一致')
        return selected

    @staticmethod
    def _validate_commit_receipt(receipt, items, cid):
        rebuilding = {i['logical_uri'] for i in items if i['kind'] == 'ov' and i['disposition'] == 'rebuild'}
        rows = receipt.get('rebuilt', [])
        if receipt.get('command_id') != cid or receipt.get('state') != 'committed' or not set(receipt) <= {'command_id', 'state', 'rebuilt', 'timings_ms'} or {r['uri'] for r in rows} != rebuilding or len(rows) != len(rebuilding):
            raise ValueError('持久重建回执清单不一致')
        import re
        for row in rows:
            if set(row) != {'uri', 'source_digest', 'sha256'} or any(not isinstance(row.get(k), str) or not re.fullmatch(r'[a-f0-9]{64}', row[k]) for k in ('source_digest', 'sha256')):
                raise ValueError('持久重建回执格式不一致')

    def _verify_committed_targets(self, selected, progress):
        terminal = {'ov': 'absent_verified', 'local_queue': 'queue_verified', 'local_journal': 'journal_verified'}
        if any(i['item_state'] != terminal[i['kind']] for i in progress['items']):
            raise ValueError('存储已提交但项目进度未完整，须核验')
        from app.storage.deletion_local import read_bytes, plan_queue
        for item in selected:
            if item['kind'] == 'ov':
                self._verify_item(item, deleted=True, settled=True)
            else:
                raw = read_bytes(self._paths()[0 if item['kind'] == 'local_queue' else 1])
                if raw is None:
                    raise ValueError('提交后的本地文件缺失')
                if item['kind'] == 'local_queue':
                    if plan_queue(raw, item['owner_profile_id'], self.uri.user_root)[1]:
                        raise ValueError('已删目标仍有队列行')
                else:
                    data = strict_json(raw)
                    if not isinstance(data, dict) or any(cid in data for cid in item['target_command_ids']) or item['owner_profile_id'] in content_profiles(data):
                        raise ValueError('已删目标仍有journal内容')
                    if any(cid not in data for cid in item['retained_unattributed_command_ids']):
                        raise ValueError('历史不可归属记录被误删')
