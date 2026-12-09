"""Local document primitives and canonical community resource identifiers."""
import json
import re
import sqlite3
from datetime import datetime, timezone
from contextlib import contextmanager
from urllib.parse import urlsplit

from app.storage.sqlite_db import get_default_db


class StorageError(Exception):
    def __init__(self, message='', *, code=None, uri=None, **kwargs):
        super().__init__(message)
        self.code = code or self.__class__.__name__
        self.uri = uri


class StorageInvalidRequest(StorageError): pass
class StoragePermissionDenied(StorageError): pass
class StorageUnavailable(StorageError): pass
class ResourceAlreadyExists(StorageError): pass
class ResourceNotFound(StorageError): pass
class InvalidIdentifierError(StorageInvalidRequest, ValueError): pass


def validate_id(value, field_name='identifier'):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}', value) or value in ('.', '..'):
        raise InvalidIdentifierError(f'Invalid {field_name}: {value!r}')
    return value


def timestamp():
    return datetime.now(timezone.utc).isoformat()


_user_roots = set()


class LocalURIBuilder:
    def __init__(self, user_namespace='local://user', shared_namespace='local://shared'):
        for root in (user_namespace, shared_namespace):
            if not isinstance(root, str) or not root.startswith('local://') or urlsplit(root).query or urlsplit(root).fragment:
                raise StorageInvalidRequest('Expected local resource namespace')
        self.user_root = user_namespace.rstrip('/')
        self.shared_root = shared_namespace.rstrip('/')
        _user_roots.add(self.user_root)

    def namespace(self, name): return f'{self.user_root}/{validate_id(name)}'
    def profile_dir(self, profile_id): return f'{self.user_root}/profiles/{validate_id(profile_id)}'
    def profile(self, profile_id): return self.profile_dir(profile_id) + '/profile.json'
    def episode_dir(self, profile_id, episode_id): return self.profile_dir(profile_id) + '/episodes/' + validate_id(episode_id)
    def episode(self, profile_id, episode_id): return self.episode_dir(profile_id, episode_id) + '/episode.json'
    def episode_events_dir(self, profile_id, episode_id): return self.episode_dir(profile_id, episode_id) + '/events'
    def event(self, profile_id, episode_id, event_id): return self.episode_events_dir(profile_id, episode_id) + '/' + validate_id(event_id) + '.json'
    def profile_preparation_dirs(self, profile_id): return [self.profile_dir(profile_id), self.profile_dir(profile_id) + '/episodes']
    def episode_preparation_dirs(self, profile_id, episode_id): return [self.episode_dir(profile_id, episode_id), self.episode_events_dir(profile_id, episode_id)]
    def episode_claim(self, profile_id, episode_id): return self.namespace('episode-claims') + '/' + validate_id(profile_id) + '/' + validate_id(episode_id) + '.json'
    def profile_deletion(self, kind, identifier): return self.namespace('profile-deletion') + '/' + validate_id(kind) + '/' + validate_id(identifier) + '.json'
    def feedback_notes_dir(self): return self.namespace('feedback-notes')
    def feedback_note_index_dir(self, profile_id): return self.namespace('feedback-note-index') + '/' + validate_id(profile_id)
    def feedback_note_index(self, profile_id, feedback_id): return self.feedback_note_index_dir(profile_id) + '/' + validate_id(feedback_id) + '.json'
    def feedback_note_manifest(self, profile_id): return self.namespace('feedback-note-manifests') + '/' + validate_id(profile_id) + '.json'
    def session_root(self): return self.namespace('sessions')
    def session_dir(self, session_id): return self.session_root() + '/' + validate_id(session_id)
    def session_json(self, session_id): return self.session_dir(session_id) + '/session.json'
    def session_messages_dir(self, session_id): return self.session_dir(session_id) + '/messages'
    def session_message(self, session_id, message_id): return self.session_messages_dir(session_id) + '/' + validate_id(message_id) + '.json'
    def session_artifacts_dir(self, session_id): return self.session_dir(session_id) + '/artifacts'
    def session_artifact(self, session_id, artifact_id): return self.session_artifacts_dir(session_id) + '/' + validate_id(artifact_id) + '.json'
    def session_command(self, session_id, command_id): return self.session_dir(session_id) + '/commands/' + validate_id(command_id) + '.json'
    def session_evidence(self, session_id, invocation_id): return self.session_dir(session_id) + '/evidence/' + validate_id(invocation_id) + '.json'
    def session_manifest(self, session_id, invocation_id): return self.session_dir(session_id) + '/manifests/' + validate_id(invocation_id) + '.json'
    def chat_space_root(self): return self.namespace('chat-spaces')
    def chat_space_json(self, topic_id): return self.chat_space_root() + '/' + validate_id(topic_id) + '.json'
    def knowledge_root(self): return self.shared_root + '/knowledge'
    def knowledge_fixture(self, fixture_id): return self.knowledge_root() + '/' + validate_id(fixture_id) + '.json'
    def is_citable_knowledge_uri(self, uri): return isinstance(uri, str) and uri.startswith(self.knowledge_root() + '/')
    def rule_asset_dir(self, disease_id): return self.shared_root + '/interaction-assets/' + validate_id(disease_id)
    def rule_asset(self, disease_id, version): return self.rule_asset_dir(disease_id) + '/v' + validate_id(version) + '.json'
    def is_test_scoped(self, profile_id): return profile_id.startswith('profile-test-')

    def projection(self, profile_id, episode_id): return self.episode_dir(profile_id, episode_id) + '/projection.json'
    def pending_draft(self, profile_id, episode_id): return self.episode_dir(profile_id, episode_id) + '/pending-draft.json'
    def round_index(self, profile_id, episode_id): return self.episode_dir(profile_id, episode_id) + '/round-index.json'
    def reasoning(self, profile_id, episode_id, run_id): return self.episode_dir(profile_id, episode_id) + '/reasoning/' + validate_id(run_id) + '.json'
    def review(self, profile_id, episode_id, review_id): return self.episode_dir(profile_id, episode_id) + '/reviews/' + validate_id(review_id) + '.json'
    def confirmation(self, profile_id, episode_id, confirmation_id): return self.episode_dir(profile_id, episode_id) + '/confirmations/' + validate_id(confirmation_id) + '.json'
    def confirm_stage(self, profile_id, episode_id, command_id): return self.episode_dir(profile_id, episode_id) + '/confirm-stages/' + validate_id(command_id) + '.json'
    def review_resume(self, profile_id, episode_id, command_id): return self.episode_dir(profile_id, episode_id) + '/review-resumes/' + validate_id(command_id) + '.json'
    def analysis_invalidation(self, profile_id, episode_id, input_snapshot_id): return self.episode_dir(profile_id, episode_id) + '/analysis-invalidations/' + validate_id(input_snapshot_id) + '.json'
    def profile_command(self, command_id): return self.namespace('profile-commands') + '/' + validate_id(command_id) + '.json'
    def follow_up_admission(self, command_id): return self.namespace('follow-up-admissions') + '/' + validate_id(command_id) + '.json'
    def follow_up_terminal(self, command_id): return self.namespace('follow-up-admissions') + '/' + validate_id(command_id) + '.terminal.json'
    def feedback_complete_command(self, command_id): return self.namespace('feedback-complete-commands') + '/' + validate_id(command_id) + '.json'
    def feedback_session(self, session_id): return self.namespace('feedback-sessions') + '/' + validate_id(session_id) + '.json'
    def feedback_note(self, feedback_id): return self.feedback_notes_dir() + '/' + validate_id(feedback_id) + '.json'
    def invocation(self, run_id): return self.namespace('invocations') + '/' + validate_id(run_id) + '.json'


def extract_profile_id(uri):
    if not isinstance(uri, str):
        return None
    parsed = urlsplit(uri)
    if parsed.scheme != 'local' or parsed.query or parsed.fragment:
        return None
    roots = [root for root in _user_roots if uri.startswith(root + '/')]
    if not roots:
        return None
    root = max(roots, key=len)
    parts = uri[len(root) + 1:].split('/')
    if len(parts) >= 2 and parts[0] in ('profiles', 'feedback-note-index', 'episode-claims'):
        return validate_id(parts[1], 'profile_id')
    if len(parts) == 2 and parts[0] == 'feedback-note-manifests' and parts[1].endswith('.json'):
        return validate_id(parts[1][:-5], 'profile_id')
    return None


local_uri = LocalURIBuilder()


class LocalSQLiteClient:
    supports_safe_empty_directory_delete = True
    account = 'local'
    user = 'community'

    def __init__(self, db=None):
        self._db = db

    @property
    def db(self): return self._db if self._db is not None else get_default_db()
    @property
    def base_url(self): return 'local://' + str(self.db.db_path.resolve())

    @contextmanager
    def _transaction(self):
        try:
            with self.db.transaction() as conn:
                yield conn
        except sqlite3.Error as exc:
            raise StorageUnavailable(str(exc)) from exc

    @staticmethod
    def _uri(uri):
        if not isinstance(uri, str) or not uri.startswith('local://') or any(p in ('.', '..', '') for p in urlsplit(uri).path.strip('/').split('/') if urlsplit(uri).path):
            raise StorageInvalidRequest('Invalid local URI', uri=uri)
        if urlsplit(uri).query or urlsplit(uri).fragment:
            raise StorageInvalidRequest('Invalid local URI', uri=uri)
        return uri.rstrip('/')

    def read_content(self, uri):
        uri = self._uri(uri)
        with self._transaction() as conn:
            row = conn.execute('SELECT * FROM kv_documents WHERE uri=?', (uri,)).fetchone()
            if row is None: raise ResourceNotFound('Document not found', uri=uri)
            if row['is_dir']: raise StorageInvalidRequest('Directory is not readable', uri=uri)
            return row['content_text']

    def _put(self, uri, content, mode, is_dir=False):
        uri = self._uri(uri)
        if not isinstance(content, str): raise StorageInvalidRequest('Content must be text', uri=uri)
        pid = extract_profile_id(uri)
        if pid is None:
            try:
                value = json.loads(content)
                if isinstance(value, dict) and value.get('profile_id'):
                    pid = validate_id(value['profile_id'], 'profile_id')
            except (ValueError, TypeError): pass
        now = timestamp()
        try:
            with self._transaction() as conn:
                from app.storage.profile_barrier import guard_mutation
                guard_mutation(self, local_uri.user_root, uri, content if not is_dir else None)
                old = conn.execute('SELECT is_dir FROM kv_documents WHERE uri=?', (uri,)).fetchone()
                if old and mode == 'create': raise ResourceAlreadyExists('Resource exists', uri=uri)
                if mode == 'replace' and old is None: raise ResourceNotFound('Document not found', uri=uri)
                if old and bool(old['is_dir']) != is_dir: raise StorageInvalidRequest('Resource type mismatch', uri=uri)
                if pid and uri.endswith('/profiles/' + pid + '/profile.json'):
                    value = json.loads(content)
                    if not isinstance(value, dict) or value.get('profile_id') != pid:
                        raise StorageInvalidRequest('Profile scope mismatch', uri=uri)
                    conn.execute('INSERT INTO profiles VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(profile_id) DO UPDATE SET display_name=excluded.display_name, metadata_json=excluded.metadata_json, status=excluded.status, updated_at=excluded.updated_at', (pid, value.get('display_name') or value.get('name') or '', content, value.get('status', 'active'), str(value.get('created_at', now)), str(value.get('updated_at', now))))
                # Persist ancestors so strict enumeration can distinguish missing and empty directories.
                parsed = urlsplit(uri)
                parts = parsed.path.strip('/').split('/')
                for i in range(len(parts)):
                    parent = f'local://{parsed.netloc}' + ('/' + '/'.join(parts[:i]) if i else '')
                    ancestor = conn.execute('SELECT is_dir FROM kv_documents WHERE uri=?', (parent,)).fetchone()
                    if ancestor and not ancestor['is_dir']: raise StorageInvalidRequest('Parent is a file', uri=parent)
                    conn.execute('INSERT OR IGNORE INTO kv_documents VALUES (?, ?, 1, ?, ?, ?)', (parent, extract_profile_id(parent), '', now, now))
                conn.execute('INSERT INTO kv_documents VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(uri) DO UPDATE SET profile_id=excluded.profile_id, content_text=excluded.content_text, updated_at=excluded.updated_at', (uri, pid, int(is_dir), content, now, now))
        except sqlite3.Error as exc:
            raise StorageUnavailable(str(exc), uri=uri) from exc

    def write_content(self, uri, content, *, mode='create', wait=False):
        if mode not in ('create', 'replace'): raise StorageInvalidRequest('Invalid write mode')
        self._put(uri, content, mode)

    def upsert_content(self, uri, content, *, wait=False): self._put(uri, content, 'upsert')
    def create_directory(self, uri, **kwargs): self._put(uri, '', 'create', True)

    def delete_content(self, uri, **kwargs):
        uri = self._uri(uri)
        with self._transaction() as conn:
            from app.storage.profile_barrier import guard_mutation
            guard_mutation(self, local_uri.user_root, uri, read_existing=True)
            row = conn.execute('SELECT is_dir FROM kv_documents WHERE uri=?', (uri,)).fetchone()
            if row and row['is_dir'] and self.list_children_strict(uri): raise StorageInvalidRequest('Directory is not empty', uri=uri)
            return bool(conn.execute('DELETE FROM kv_documents WHERE uri=?', (uri,)).rowcount)

    def delete_recursive(self, uri, **kwargs):
        uri = self._uri(uri)
        with self._transaction() as conn:
            from app.storage.profile_barrier import guard_mutation
            guard_mutation(self, local_uri.user_root, uri, read_existing=True)
            pid = extract_profile_id(uri)
            if pid and uri.endswith('/profiles/' + pid):
                conn.execute('DELETE FROM kv_documents WHERE profile_id=?', (pid,))
                deleted = conn.execute('DELETE FROM profiles WHERE profile_id=?', (pid,)).rowcount
            else:
                deleted = 0
            return bool(conn.execute('DELETE FROM kv_documents WHERE uri=? OR substr(uri,1,?)=?', (uri, len(uri) + 1, uri + '/')).rowcount or deleted)

    def stat_strict(self, uri):
        uri = self._uri(uri)
        with self._transaction() as conn:
            row = conn.execute('SELECT * FROM kv_documents WHERE uri=?', (uri,)).fetchone()
            if row is None: raise ResourceNotFound('Resource not found', uri=uri)
            return {'uri': uri, 'name': uri.rsplit('/', 1)[-1], 'isDir': bool(row['is_dir']), 'size': len(row['content_text'].encode('utf-8'))}

    def list_children_strict(self, uri):
        uri = self._uri(uri)
        if not self.stat_strict(uri)['isDir']: raise StorageInvalidRequest('Resource is not a directory', uri=uri)
        prefix = uri + '/'
        with self._transaction() as conn:
            rows = conn.execute('SELECT uri, is_dir FROM kv_documents WHERE substr(uri,1,?)=? ORDER BY uri', (len(prefix), prefix)).fetchall()
            return [{'uri': row['uri'], 'name': row['uri'][len(prefix):], 'isDir': bool(row['is_dir'])} for row in rows if '/' not in row['uri'][len(prefix):]]

    def list_children(self, uri):
        try: return self.list_children_strict(uri)
        except ResourceNotFound: return []

    def list_child_uris(self, uri): return [row['uri'] for row in self.list_children(uri)]

    def search(self, query, target_uri=None, limit=5, **kwargs):
        root = self._uri(target_uri or local_uri.knowledge_root())
        with self._transaction() as conn:
            rows = conn.execute('SELECT uri, content_text FROM kv_documents WHERE is_dir=0 AND (uri=? OR substr(uri,1,?)=?) AND instr(lower(content_text), lower(?))>0 ORDER BY uri LIMIT ?', (root, len(root) + 1, root + '/', query, max(0, limit))).fetchall()
            return [{'uri': row['uri'], 'content': row['content_text'], 'score': 1.0} for row in rows]

    def check_health(self):
        with self._transaction() as conn:
            return {'status': 'ok' if conn.execute('PRAGMA quick_check').fetchone()[0] == 'ok' else 'error'}

    def check_ready(self): return self.check_health()['status'] == 'ok'


local_document_client = LocalSQLiteClient()
