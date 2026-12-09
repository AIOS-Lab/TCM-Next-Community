from __future__ import annotations

import time
from app.core.activity_registry import activity_registry
from app.core import deletion_identity
from app.storage.openviking_client import OpenVikingError, ResourceNotFound
from app.storage.openviking_uri import validate_id
from app.storage.profile_barrier import storage_exclusive, deleting_batch, identity, digest, verified, read_optional, assert_writable
from .outcome import empty_timings, deletion_digest, ProfileDeleteOutcome, failure


class BatchMixin:
    @staticmethod
    def _batch_targets(ids, versions):
        if not isinstance(ids, list) or not 1 <= len(ids) <= 20:
            raise ValueError('batch size')
        ids = sorted(validate_id(pid) for pid in ids)
        if len(set(ids)) != len(ids) or not isinstance(versions, dict) or set(versions) != set(ids):
            raise ValueError('batch targets')
        if any(type(v) is not int or v < 1 for v in versions.values()):
            raise ValueError('batch versions')
        return ids

    def _batch_load(self, bid, subject, instance):
        record = read_optional(self.client, self.uri.profile_deletion('commands', bid))
        if record is not None:
            verified(record)
            if any(record.get(k) != v for k, v in {'schema_version': 'profile_delete_batch.v1',
                'subject': subject, 'instance_fingerprint': instance, 'storage_scope': self.uri.user_root}.items()):
                raise OpenVikingError('batch not visible', code='scope_not_found')
        return record

    @staticmethod
    def _batch_projection(record):
        return {k: record[k] for k in ('batch_id', 'state', 'phase', 'profiles', 'timings_ms')}

    def batch_preview(self, profile_ids, expected_versions, actor=None):
        started = time.monotonic()
        try:
            ids = self._batch_targets(profile_ids, expected_versions)
            subject, keys, instance = self._context()
            if actor is not None and actor != subject:
                return failure('forbidden')
            summaries, hashes = [], {}
            with storage_exclusive(self.client, self.uri.user_root):
                for pid in ids:
                    assert_writable(self.client, self.uri.user_root, pid)
                    env, profile, _, _ = self._builder(instance).build(pid, expected_versions[pid])
                    hashes[pid] = deletion_digest(env)
                    summaries.append({'profile_id': pid, 'profile_name': profile['name'], 'irreversible': True,
                        'total_items': sum(i['disposition']=='delete' for i in env['items']),
                        'deletes': ['档案及其独占关联对象永久删除'], 'retains': env['exclusions']})
            now = int(self._clock())
            payload = {'version': 1, 'key_id': keys['key_id'], 'subject': subject,
                'instance_fingerprint': instance, 'storage_scope': self.uri.user_root, 'profile_ids': ids,
                'expected_versions': expected_versions, 'inventories': hashes, 'closure_digest': digest(hashes),
                'issued_at': now, 'expires_at': now + 600}
            return ProfileDeleteOutcome('preview', {'profiles': summaries,
                'confirmation_token': deletion_identity.token(payload, keys), 'expires_at': now + 600,
                'timings_ms': {**empty_timings(), 'preview_ms': (time.monotonic()-started)*1000}})
        except (ValueError, TypeError, KeyError):
            return failure('validation_failed')
        except ResourceNotFound:
            return failure('scope_not_found')
        except OpenVikingError as exc:
            return failure(exc.code)

    def get_batch_status(self, batch_id, actor=None):
        try:
            validate_id(batch_id)
            subject, _, instance = self._context()
            if actor is not None and actor != subject:
                return failure('scope_not_found')
            record = self._batch_load(batch_id, subject, instance)
            return ProfileDeleteOutcome('status', self._batch_projection(record)) if record else failure('scope_not_found')
        except (ValueError, TypeError):
            return failure('validation_failed')
        except OpenVikingError as exc:
            return failure(exc.code)

    def batch_delete(self, profile_ids, expected_versions, confirmation_token, batch_command_id, actor=None):
        import uuid
        from contextlib import ExitStack
        try:
            ids = self._batch_targets(profile_ids, expected_versions)
            bid = str(uuid.UUID(batch_command_id))
            if bid != batch_command_id:
                return failure('validation_failed')
            subject, keys, instance = self._context()
            if actor is not None and actor != subject:
                return failure('forbidden')
            request_hash = digest({'subject': subject, 'ids': ids, 'versions': expected_versions, 'token': confirmation_token})
            with storage_exclusive(self.client, self.uri.user_root), ExitStack() as stack:
                record = self._batch_load(bid, subject, instance)
                if record:
                    if record['request_hash'] != request_hash:
                        return failure('command_conflict')
                    return ProfileDeleteOutcome('status' if record['state']=='deleted' else 'accepted', self._batch_projection(record))
                token = deletion_identity.verify_token(confirmation_token, keys, expiry=False)
                if any(token.get(k) != v for k, v in {'subject': subject, 'instance_fingerprint': instance,
                    'storage_scope': self.uri.user_root, 'profile_ids': ids, 'expected_versions': expected_versions}.items()):
                    return failure('command_conflict')
                if token['expires_at'] <= int(self._clock()):
                    return failure('preview_expired')
                if activity_registry.is_busy():
                    return failure('workflow_busy')
                profiles, plans, inventories, member_map = [], [], {}, {}
                for pid in ids:
                    assert_writable(self.client, self.uri.user_root, pid)
                    env, _, _, _ = self._builder(instance).build(pid, expected_versions[pid])
                    if deletion_digest(env) != token['inventories'][pid]:
                        return failure('inventory_changed')
                    # Never apply two stale replacements to the same shared local baseline.
                    if len(ids)>1 and any(i['kind']!='ov' and i['disposition']=='delete' for i in env['items']):
                        return failure('recovery_verification_required')
                    cid = str(uuid.uuid5(uuid.UUID(bid), pid))
                    member_map[pid] = cid
                    inventories[pid] = env
                    profiles.append({'profile_id': pid, 'command_id': cid, 'state': 'accepted', 'completed_items': 0,
                        'total_items': sum(i['disposition']=='delete' for i in env['items']), 'error_code': None})
                    plans.append({'profile_id': pid, 'command_id': cid, 'inventory_digest': digest(env),
                        'objects': [{'uri': i['logical_uri'], 'is_directory': i['is_directory'], 'sha256': i['expected_digest'],
                            'delete': i['disposition']=='delete', **({'rebuild': True} if i['disposition']=='rebuild' else {})}
                            for i in env['items'] if i['kind']=='ov']})
                stack.enter_context(deleting_batch(bid, member_map))
                record = {'schema_version': 'profile_delete_batch.v1', 'batch_id': bid, 'subject': subject,
                    'instance_fingerprint': instance, 'storage_scope': self.uri.user_root, 'request_hash': request_hash,
                    'state': 'accepted', 'phase': 'freeze', 'profiles': profiles, 'inventories': inventories,
                    'timings_ms': empty_timings()}
                self._save('commands', bid, record, create=True)
                stage, started = 'freeze_ms', time.monotonic()
                try:
                    for row in profiles:
                        pid, cid = row['profile_id'], row['command_id']
                        common = {'profile_id': pid, 'command_id': cid, 'subject': subject, 'storage_scope': self.uri.user_root,
                            'instance_fingerprint': instance, 'storage_identity': identity(self.client, self.uri.user_root),
                            'request_hash': request_hash}
                        self._save('inventories', cid, {**common, 'schema_version': 'profile_delete_inventory_record.v1',
                            'inventory_digest': deletion_digest(inventories[pid]), 'envelope': inventories[pid], 'command_ids': [cid]}, create=True)
                        self._save('owners', pid, {**common, 'schema_version': 'profile_delete_owner.v1', 'state': 'prepared'})
                    record['prepare_receipt'] = self.client.prepare_batch_profile_deletion(self.uri.user_root, bid, plans)
                    record['timings_ms'][stage] = (time.monotonic()-started)*1000
                    record.update(state='running', phase='items')
                    stage, started = 'item_ms', time.monotonic()
                    for row in profiles:
                        items = [i for i in inventories[row['profile_id']]['items'] if i['disposition']=='delete']
                        items.sort(key=lambda i: (-i.get('logical_uri', '').count('/'), i['object_id']))
                        for index, item in enumerate(items):
                            record['intent'] = {'profile_id': row['profile_id'], 'index': index, 'state': 'intent_recorded'}
                            self._save('commands', bid, record)
                            self._delete_item(item, row)
                            if item['kind']!='ov':
                                self._verify_item(item, deleted=True)
                            row['completed_items'] += 1
                            record['intent']['state'] = 'absent_verified'
                            self._save('commands', bid, record)
                    record['timings_ms'][stage] = (time.monotonic()-started)*1000
                    stage, started = 'commit_rebuild_ms', time.monotonic()
                    record['phase'] = 'commit'
                    self._save('commands', bid, record)
                    record['commit_receipt'] = self.client.commit_batch_profile_deletion(self.uri.user_root, bid)
                    self._save('commands', bid, record)
                    for row in profiles:
                        pid, cid = row['profile_id'], row['command_id']
                        owner = self._load('owners', pid, pid, instance)
                        self._purge_memory(pid)
                        self._save('tombstones', pid, {**owner, 'schema_version': 'profile_deleted_tombstone.v1',
                            'inventory_digest': deletion_digest(inventories[pid]), 'state': 'deleted'}, create=True)
                        self._save('owners', pid, {**owner, 'state': 'committed'})
                        row['state'] = 'deleted'
                        self._save('commands', cid, {**owner, 'state': 'deleted', 'phase': 'deleted'}, create=True)
                    record.update(state='deleted', phase='deleted')
                except Exception as exc:
                    record['state'] = 'recovery_verification_required'
                    for row in profiles:
                        if row['state']!='deleted':
                            row['error_code'] = getattr(exc, 'code', 'recovery_verification_required')
                record['timings_ms'][stage] = (time.monotonic()-started)*1000
                self._save('commands', bid, record)
                return ProfileDeleteOutcome('accepted', self._batch_projection(record))
        except ResourceNotFound:
            return failure('scope_not_found')
        except OpenVikingError as exc:
            return failure(exc.code)
        except (ValueError, TypeError, KeyError):
            return failure('validation_failed')
