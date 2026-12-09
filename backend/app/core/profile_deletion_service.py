"""Community profile deletion: preview and deletion share one SQLite database."""
import json
import sqlite3
import time

from app.core import deletion_identity
from app.core.security import get_current_principal_id
from app.storage.local_document_store import (
    local_document_client, local_uri, validate_id, StorageError, ResourceNotFound,
)
from app.storage.profile_barrier import digest
from ._profile_deletion.batch import BatchMixin
from ._profile_deletion.outcome import ProfileDeleteOutcome, failure, CONFIRM_SUFFIX


class ProfileDeletionService(BatchMixin):
    _clock = staticmethod(time.time)

    def __init__(self, client=None, uri=None, *, db=None, queue_path=None, journal_path=None):
        self.client = client or local_document_client
        self.uri = uri or local_uri
        self._db = db

    @property
    def db(self):
        return self._db if self._db is not None else self.client.db

    def _context(self):
        subject = get_current_principal_id()
        if not subject:
            raise StorageError('删除需要可信主体', code='forbidden')
        keys = deletion_identity.initialize()
        instance = deletion_identity.fingerprint(self.client, self.uri.user_root, keys)
        return subject, keys, instance

    def _snapshot(self, conn, pid, version):
        row = conn.execute('SELECT metadata_json, display_name FROM profiles WHERE profile_id=?', (pid,)).fetchone()
        if row is None:
            raise ResourceNotFound('档案未找到', code='scope_not_found')
        profile = json.loads(row['metadata_json'])
        if type(version) is not int or version < 1:
            raise StorageError('档案版本无效', code='validation_failed')
        if profile.get('version', 1) != version:
            raise StorageError('档案版本已变化', code='version_conflict')
        counts = {table: conn.execute(f'SELECT count(*) FROM {table} WHERE profile_id=?', (pid,)).fetchone()[0]
                  for table in ('fact_ledger', 'interaction_assets', 'kv_documents')}
        # Bind the preview to the actual rows, including changes with equal counts.
        rows = {table: [dict(r) for r in conn.execute(f'SELECT * FROM {table} WHERE profile_id=? ORDER BY 1', (pid,))]
                for table in counts}
        fingerprint = digest({'profile': profile, 'rows': rows})
        return profile, row['display_name'], counts, fingerprint

    def preview(self, pid, version):
        try:
            validate_id(pid)
            subject, keys, instance = self._context()
            with self.db.transaction() as conn:
                profile, name, counts, fingerprint = self._snapshot(conn, pid, version)
            now = int(time.time())
            payload = dict(version=1, key_id=keys['key_id'], subject=subject,
                           instance_fingerprint=instance, storage_scope=self.uri.user_root,
                           profile_id=pid, profile_version=version, inventory_digest=fingerprint,
                           issued_at=now, expires_at=now + 600)
            episodes = profile.get('episodes', [])
            episode_ids = [e['episode_id'] if isinstance(e, dict) else e for e in episodes]
            return ProfileDeleteOutcome('preview', dict(
                preview_id=deletion_identity.token(payload, keys), profile_id=pid,
                profile_name=name, profile_version=version, inventory_digest=fingerprint,
                instance_fingerprint=instance, generated_at=now, counts=counts,
                total_count=1 + sum(counts.values()), items=[], episode_ids=episode_ids,
                episode_count=len(episode_ids), deletes=['档案及全部关联 SQLite 记录'],
                rebuilds=[], retains=[], exclusions=[], irreversible=True,
                confirmation_hint=f'输入档案姓名 + 「{CONFIRM_SUFFIX}」以确认'))
        except StorageError as exc:
            return failure(exc.code)
        except (ValueError, TypeError, KeyError):
            return failure('validation_failed')
        except sqlite3.Error:
            return failure('persistence_failed')

    def _record_uri(self, cid):
        return self.uri.profile_deletion('commands', validate_id(cid))

    def _read_record(self, conn, cid):
        row = conn.execute('SELECT content_text FROM kv_documents WHERE uri=?', (self._record_uri(cid),)).fetchone()
        return json.loads(row[0]) if row else None

    def _write_record(self, conn, cid, record):
        now = str(time.time())
        conn.execute('INSERT INTO kv_documents(uri, profile_id, content_text, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)',
                     (self._record_uri(cid), json.dumps(record, ensure_ascii=False), now, now))

    def delete_profile(self, payload):
        try:
            if not isinstance(payload, dict) or set(payload) != {'profile_id', 'command_id', 'expected_version', 'preview_id', 'inventory_digest', 'confirmation'}:
                return failure('validation_failed')
            pid, cid = validate_id(payload['profile_id']), validate_id(payload['command_id'])
            subject, keys, instance = self._context()
            request_hash = digest(payload)
            with self.db.transaction() as conn:
                previous = self._read_record(conn, cid)
                if previous:
                    if previous.get('subject') != subject or previous.get('request_hash') != request_hash:
                        return failure('command_conflict')
                    return ProfileDeleteOutcome('idempotent_replay', previous['body'])
                token = deletion_identity.verify_token(payload['preview_id'], keys, expiry=False)
                expected = dict(subject=subject, instance_fingerprint=instance, storage_scope=self.uri.user_root,
                                profile_id=pid, profile_version=payload['expected_version'], inventory_digest=payload['inventory_digest'])
                if any(token.get(k) != v for k, v in expected.items()):
                    return failure('command_conflict')
                if token['expires_at'] <= int(time.time()):
                    return failure('preview_expired')
                _, name, counts, fingerprint = self._snapshot(conn, pid, payload['expected_version'])
                if fingerprint != payload['inventory_digest']:
                    return failure('inventory_changed')
                if payload['confirmation'] != name + CONFIRM_SUFFIX:
                    return failure('validation_failed')
                conn.execute('DELETE FROM kv_documents WHERE profile_id=?', (pid,))
                cursor = conn.execute('DELETE FROM profiles WHERE profile_id=?', (pid,))
                if cursor.rowcount != 1:
                    raise ResourceNotFound('档案未找到，删除已回滚', code='scope_not_found')
                body = dict(profile_id=pid, command_id=cid, state='deleted', phase='completed', counts=counts)
                self._write_record(conn, cid, dict(subject=subject, request_hash=request_hash, profile_id=pid, body=body))
            return ProfileDeleteOutcome('deleted', body)
        except StorageError as exc:
            return failure(exc.code)
        except (ValueError, TypeError, KeyError):
            return failure('validation_failed')
        except sqlite3.Error:
            return failure('persistence_failed')

    def status(self, pid, cid):
        try:
            validate_id(pid)
            subject, _, _ = self._context()
            with self.db.transaction() as conn:
                record = self._read_record(conn, cid)
            if record is None or record.get('subject') != subject or record.get('profile_id') != pid:
                return failure('scope_not_found')
            return ProfileDeleteOutcome('status', record['body'])
        except StorageError as exc:
            return failure(exc.code)
        except (ValueError, TypeError):
            return failure('validation_failed')

    def recover(self, pid, payload):
        return self.status(pid, payload.get('command_id', ''))

    def batch_preview(self, profile_ids, expected_versions, actor=None):
        try:
            ids = self._batch_targets(profile_ids, expected_versions)
            subject, keys, instance = self._context()
            if actor is not None and actor != subject:
                return failure('forbidden')
            summaries, hashes = [], {}
            with self.db.transaction():
                for pid in ids:
                    outcome = self.preview(pid, expected_versions[pid])
                    if outcome.result != 'preview':
                        return outcome
                    item = outcome.body
                    hashes[pid] = item['inventory_digest']
                    summaries.append({**item, 'total_items': item['total_count']})
            now = int(time.time())
            token = dict(version=1, key_id=keys['key_id'], subject=subject, instance_fingerprint=instance,
                         storage_scope=self.uri.user_root, profile_ids=ids, expected_versions=expected_versions,
                         inventories=hashes, closure_digest=digest(hashes), issued_at=now, expires_at=now + 600)
            return ProfileDeleteOutcome('preview', dict(profiles=summaries, confirmation_token=deletion_identity.token(token, keys), expires_at=now + 600))
        except StorageError as exc:
            return failure(exc.code)
        except (ValueError, TypeError, KeyError):
            return failure('validation_failed')

    def batch_delete(self, profile_ids, expected_versions, confirmation_token, batch_command_id, actor=None):
        try:
            ids = self._batch_targets(profile_ids, expected_versions)
            subject, keys, instance = self._context()
            bid = validate_id(batch_command_id)
            if actor is not None and actor != subject:
                return failure('forbidden')
            request_hash = digest(dict(ids=ids, versions=expected_versions, token=confirmation_token))
            with self.db.transaction() as conn:
                previous = self._read_record(conn, bid)
                if previous:
                    if previous.get('subject') != subject or previous.get('request_hash') != request_hash:
                        return failure('command_conflict')
                    return ProfileDeleteOutcome('status', previous['body'])
                token = deletion_identity.verify_token(confirmation_token, keys)
                expected = dict(subject=subject, instance_fingerprint=instance, storage_scope=self.uri.user_root,
                                profile_ids=ids, expected_versions=expected_versions)
                if any(token.get(k) != v for k, v in expected.items()):
                    return failure('command_conflict')
                for pid in ids:
                    _, _, _, fingerprint = self._snapshot(conn, pid, expected_versions[pid])
                    if fingerprint != token['inventories'][pid]:
                        return failure('inventory_changed')
                for pid in ids:
                    conn.execute('DELETE FROM kv_documents WHERE profile_id=?', (pid,))
                    cursor = conn.execute('DELETE FROM profiles WHERE profile_id=?', (pid,))
                    if cursor.rowcount != 1:
                        raise ResourceNotFound('档案未找到，批量删除已回滚', code='scope_not_found')
                body = dict(batch_id=bid, state='deleted', phase='completed', profiles=[dict(profile_id=pid, state='deleted') for pid in ids])
                self._write_record(conn, bid, dict(subject=subject, request_hash=request_hash, body=body))
            return ProfileDeleteOutcome('deleted', body)
        except StorageError as exc:
            return failure(exc.code)
        except (ValueError, TypeError, KeyError):
            return failure('validation_failed')
        except sqlite3.Error:
            return failure('persistence_failed')

    def get_batch_status(self, batch_id, actor=None):
        try:
            subject, _, _ = self._context()
            with self.db.transaction() as conn:
                record = self._read_record(conn, batch_id)
            if record is None or record.get('subject') != subject or (actor is not None and actor != subject) or 'batch_id' not in record['body']:
                return failure('scope_not_found')
            return ProfileDeleteOutcome('status', record['body'])
        except StorageError as exc:
            return failure(exc.code)
        except (ValueError, TypeError):
            return failure('validation_failed')


profile_deletion_service = ProfileDeletionService()


def preview_profile_deletion(profile_id, expected_version):
    return profile_deletion_service.preview(profile_id, expected_version)
