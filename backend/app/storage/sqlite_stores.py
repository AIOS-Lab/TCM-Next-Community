"""SQLite implementations of the three community store interfaces.

Compatibility workflows reuse the local document adapters; authoritative profiles,
events and interaction assets live in their dedicated relational tables.
"""
import json
import sqlite3
import time

from app.domain.events import LedgerEvent, content_hash, strip_volatile
from app.storage.sqlite_db import get_default_db
from app.storage.local_document_store import (
    LocalSQLiteClient, local_uri, ResourceNotFound, ResourceAlreadyExists,
    StorageError, validate_id, timestamp,
)
from app.storage.profile_store import OperatorProfileStore as ProfileDocuments, ARCHIVE_STATES
from app.storage.fact_ledger_store import FactLedgerStore as LedgerDocuments, PersistenceFailureError
from app.storage.interaction_store import InteractionAssetStore as InteractionDocuments


def _database(db, client):
    return db if db is not None else (client.db if client is not None else None)


def _ensure_profile_row(conn, profile_id):
    if not profile_id:
        return
    now = timestamp()
    conn.execute(
        "INSERT OR IGNORE INTO profiles(profile_id, display_name, metadata_json, status, created_at, updated_at) VALUES (?, ?, ?, 'provisional', ?, ?)",
        (profile_id, '未归档分析', json.dumps({'profile_id': profile_id, 'provisional': True}, ensure_ascii=False), now, now),
    )


class SQLiteOperatorProfileStore(ProfileDocuments):
    def __init__(self, db=None, client=None, uri=None):
        self._db = _database(db, client)
        super().__init__(client or LocalSQLiteClient(self._db), uri or local_uri)

    @property
    def db(self): return self._db if self._db is not None else get_default_db()

    def ensure_provisional_profile(self, profile_id):
        if not profile_id:
            return
        validate_id(profile_id, 'profile_id')
        with self.db.transaction() as conn:
            _ensure_profile_row(conn, profile_id)

    def get_profile(self, profile_id):
        validate_id(profile_id, 'profile_id')
        with self.db.transaction() as conn:
            row = conn.execute("SELECT metadata_json FROM profiles WHERE profile_id=? AND status != 'provisional'", (profile_id,)).fetchone()
            return json.loads(row[0]) if row else None

    def save_profile(self, profile_id, profile_data):
        validate_id(profile_id, 'profile_id')
        if not isinstance(profile_data, dict): raise ValueError('Profile must be an object')
        if profile_data.get('profile_id', profile_id) != profile_id: raise ValueError('Profile scope mismatch')
        with self.db.transaction():
            self._assert_no_pending_profile_command(profile_id)
            self.client.upsert_content(self.uri.profile(profile_id), json.dumps({**profile_data, 'profile_id': profile_id}, ensure_ascii=False))
            self.prepare_profile_directories(profile_id)

    def create_profile(self, profile_data):
        with self.db.transaction():
            record = super().create_profile(profile_data)
            self.prepare_profile_directories(record['profile_id'])
            return record

    def patch_profile(self, profile_id, patch_data, expected_version=None):
        with self.db.transaction():
            return super().patch_profile(profile_id, patch_data, expected_version)

    def list_profiles(self, include_test_scopes=False, limit=100):
        with self.db.transaction() as conn:
            records = [json.loads(row[0]) for row in conn.execute("SELECT metadata_json FROM profiles WHERE status != 'provisional'")]
        records = [p for p in records if include_test_scopes or not self.uri.is_test_scoped(p['profile_id'])]
        for record in records:
            record.setdefault('archive_state', 'unfinished')
            record.setdefault('version', 1)
        def millis(value):
            if type(value) is not int: return 0
            return value * 1000 if 1_000_000_000 <= value < 10_000_000_000 else value
        records.sort(key=lambda p: (-millis(p.get('updated_at')), -millis(p.get('created_at')), p['profile_id']))
        return records[:max(0, limit)]

    def count_active_profiles(self):
        with self.db.transaction() as conn:
            return conn.execute("SELECT count(*) FROM profiles WHERE status='active'").fetchone()[0]

    def set_archive_state(self, profile_id, state):
        if state not in ARCHIVE_STATES: raise ValueError('Invalid archive state')
        with self.db.transaction():
            return super().set_archive_state(profile_id, state)

    def create_episode(self, profile_id, episode_id, payload, *, command_id):
        validate_id(command_id, 'command_id')
        validate_id(episode_id, 'episode_id')
        if not isinstance(payload, dict): raise ValueError('Episode must be an object')
        allowed = {'profile_id', 'episode_id', 'chief_complaint', 'encounter_type', 'version', 'created_at', 'source_episode_id'}
        if set(payload) - allowed: raise ValueError('Unknown episode fields')
        if not isinstance(payload.get('chief_complaint'), str) or payload.get('encounter_type') not in ('first_visit', 'follow_up'):
            raise ValueError('Invalid episode fields')
        for key, expected in (('profile_id', profile_id), ('episode_id', episode_id)):
            if payload.get(key, expected) != expected: raise ValueError('Episode scope mismatch')
        if type(payload.get('version', 1)) is not int or payload.get('version', 1) < 1: raise ValueError('Invalid version')
        if 'created_at' in payload and (type(payload['created_at']) is not int or payload['created_at'] < 0): raise ValueError('Invalid timestamp')
        if payload.get('source_episode_id') is not None: validate_id(payload['source_episode_id'])
        with self.db.transaction():
            if self.get_profile(profile_id) is None: raise ResourceNotFound('Profile not found')
            self._assert_no_pending_profile_command(profile_id)
            target = self.uri.episode(profile_id, episode_id)
            existing = self.get_episode_raw(profile_id, episode_id)
            claim = self.uri.episode_claim(profile_id, episode_id)
            stable = {'command_id': command_id, 'profile_id': profile_id, 'episode_id': episode_id, 'payload': payload}
            if existing is not None:
                try: previous = json.loads(self.client.read_content(claim))
                except ResourceNotFound: raise ResourceAlreadyExists('Episode exists', uri=target)
                if previous != stable: raise StorageError('Episode command conflict', code='command_conflict')
                return self.get_episode(profile_id, episode_id)
            self.assert_new_episode_target(profile_id, episode_id, command_id)
            self.prepare_episode_directories(profile_id, episode_id)
            record = {**payload, 'profile_id': profile_id, 'episode_id': episode_id, 'version': payload.get('version', 1), 'created_at': payload.get('created_at', int(time.time() * 1000))}
            self.client.write_content(claim, json.dumps(stable, ensure_ascii=False))
            self.client.write_content(target, json.dumps(record, ensure_ascii=False))
            return self.get_episode(profile_id, episode_id)

    def allocate_round_index(self, *args, **kwargs):
        with self.db.transaction(): return super().allocate_round_index(*args, **kwargs)

    def apply_profile_command_record(self, *args, **kwargs):
        with self.db.transaction(): return super().apply_profile_command_record(*args, **kwargs)

    def purge_test_scopes(self):
        with self.db.transaction():
            removed = []
            for record in self.list_profiles(include_test_scopes=True, limit=2**31 - 1):
                pid = record['profile_id']
                if self.uri.is_test_scoped(pid):
                    self._assert_no_pending_profile_command(pid)
                    self.client.delete_recursive(self.uri.profile_dir(pid))
                    removed.append(pid)
            return removed


class SQLiteFactLedgerStore(LedgerDocuments):
    def __init__(self, db=None, client=None, uri=None, **kwargs):
        self._db = _database(db, client)
        super().__init__(client=client or LocalSQLiteClient(self._db), uri=uri or local_uri, **kwargs)

    @property
    def db(self): return self._db if self._db is not None else get_default_db()

    def _write_pending(self, target_uri, mode, content, failure_code):
        # SQLite failures roll back; never create an additional file outside the database.
        raise PersistenceFailureError(f'Local database write failed: {failure_code}', queued=False)

    def append_event(self, event):
        validate_id(event.profile_id)
        validate_id(event.episode_id)
        validate_id(event.event_id)
        uri = self.uri.event(event.profile_id, event.episode_id, event.event_id)
        content = event.model_dump_json()
        try:
            with self.db.transaction() as conn:
                from app.storage.profile_barrier import guard_mutation
                guard_mutation(self.client, self.uri.user_root, uri, content)
                existing = conn.execute('SELECT payload_json FROM fact_ledger WHERE entry_id=?', (event.event_id,)).fetchone()
                if existing:
                    if content_hash(strip_volatile(json.loads(existing[0]))) == content_hash(strip_volatile(json.loads(content))): return 'idempotent_replay'
                    raise PersistenceFailureError('event_conflict: immutable event already exists', queued=False)
                conn.execute('INSERT INTO fact_ledger VALUES (?, ?, ?, ?, ?, ?)', (event.event_id, event.profile_id, getattr(event, 'session_id', None) or event.episode_id, getattr(event.event_type, 'value', event.event_type), content, str(event.timestamp)))
                # A same-transaction document view preserves existing publication verifiers.
                self.client.write_content(uri, content)
                return 'created'
        except sqlite3.Error as exc:
            raise PersistenceFailureError(f'Event write failed: {exc}', queued=False) from exc

    def get_events(self, profile_id, episode_id):
        validate_id(profile_id)
        validate_id(episode_id)
        with self.db.transaction() as conn:
            rows = conn.execute('SELECT payload_json FROM fact_ledger WHERE profile_id=?', (profile_id,)).fetchall()
            try:
                events = [LedgerEvent.model_validate_json(row[0]) for row in rows]
                return sorted([event for event in events if event.episode_id == episode_id], key=lambda e: (e.timestamp, e.event_id))
            except (ValueError, TypeError) as exc:
                raise PersistenceFailureError('Corrupt event payload', queued=False) from exc


class SQLiteInteractionAssetStore(InteractionDocuments):
    def __init__(self, db=None, client=None, uri=None):
        self._db = _database(db, client)
        super().__init__(client or LocalSQLiteClient(self._db), uri or local_uri)

    @property
    def db(self): return self._db if self._db is not None else get_default_db()

    def append_message(self, session_id, message):
        validate_id(session_id)
        message_id = validate_id(message.get('message_id'), 'message_id')
        asset_id = self.uri.session_message(session_id, message_id)
        pid = message.get('profile_id')
        if pid is not None: validate_id(pid, 'profile_id')
        content = json.dumps(message, ensure_ascii=False, sort_keys=True)
        with self.db.transaction() as conn:
            from app.storage.profile_barrier import guard_mutation
            guard_mutation(self.client, self.uri.user_root, asset_id, content)
            row = conn.execute('SELECT content_json FROM interaction_assets WHERE asset_id=?', (asset_id,)).fetchone()
            if row:
                if content_hash(json.loads(row[0])) == content_hash(message): return 'idempotent_replay'
                raise ValueError('Message conflict')
            conn.execute('INSERT INTO interaction_assets VALUES (?, ?, ?, ?, ?, ?)', (asset_id, pid, session_id, 'message', content, str(message.get('created_at', timestamp()))))
            return 'created'

    def get_messages(self, session_id, limit=100):
        validate_id(session_id)
        if limit <= 0: return []
        with self.db.transaction() as conn:
            records = [json.loads(row[0]) for row in conn.execute("SELECT content_json FROM interaction_assets WHERE session_id=? AND asset_type='message'", (session_id,))]
        records.sort(key=lambda m: (m.get('created_at', 0), str(m['message_id'])))
        return records[-min(limit, self.MAX_MESSAGES):]

    def save_rule_asset(self, disease_id, version, asset):
        asset_id = self.uri.rule_asset(disease_id, version)
        with self.db.transaction() as conn:
            conn.execute('INSERT INTO interaction_assets VALUES (?, NULL, ?, ?, ?, ?) ON CONFLICT(asset_id) DO UPDATE SET content_json=excluded.content_json', (asset_id, disease_id, 'rule_asset', json.dumps(asset, ensure_ascii=False, sort_keys=True), timestamp()))
        return 'saved'

    def get_rule_asset(self, disease_id, version):
        with self.db.transaction() as conn:
            row = conn.execute("SELECT content_json FROM interaction_assets WHERE asset_id=? AND asset_type='rule_asset'", (self.uri.rule_asset(disease_id, version),)).fetchone()
            return json.loads(row[0]) if row else None

    def list_rule_asset_versions(self, disease_id):
        directory = self.uri.rule_asset_dir(disease_id) + '/'
        with self.db.transaction() as conn:
            rows = conn.execute("SELECT asset_id FROM interaction_assets WHERE session_id=? AND asset_type='rule_asset' ORDER BY asset_id", (disease_id,)).fetchall()
            return sorted(row[0][len(directory) + 1:-5] for row in rows if row[0].startswith(directory + 'v'))


operator_profile_store = SQLiteOperatorProfileStore()
fact_ledger_store = SQLiteFactLedgerStore()
interaction_asset_store = SQLiteInteractionAssetStore()
