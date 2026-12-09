import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from time import time_ns
from typing import Any

from app.storage.local_document_store import ResourceNotFound
from app.storage.local_document_store import validate_id
from app.storage.profile_barrier import assert_writable, storage_exclusive

RunSnapshot = dict[str, Any]


def now_ms():
    return time_ns() // 1_000_000


class AnalysisRunStore:
    def __init__(self, client=None, uri=None, *, root=None):
        from app.storage import local_document_client, local_uri
        self.client = client if client is not None else local_document_client
        self.uri = uri if uri is not None else local_uri
        self.root = Path(root) if root is not None else None

    def _directory(self, profile_id, episode_id):
        for value in (profile_id, episode_id):
            validate_id(value)
        if self.root is not None:
            return self.root / profile_id / episode_id / 'analysis-runs'
        return f'{self.uri.episode_dir(profile_id, episode_id)}/analysis-runs'

    def records(self, *, principal_id, profile_id, episode_id, workflow_id):
        directory = self._directory(profile_id, episode_id)
        if self.root is not None:
            rows = [json.loads(path.read_text(encoding='utf-8')) for path in directory.glob('*.json')]
        else:
            with storage_exclusive(self.client, self.uri.user_root):
                assert_writable(self.client, self.uri.user_root, profile_id)
                try:
                    children = self.client.list_children_strict(directory)
                except ResourceNotFound:
                    return []
                rows = [json.loads(self.client.read_content(row['uri'])) for row in children
                        if not row['isDir'] and row['uri'].endswith('.json')]
        return [row for row in rows if (row['principal_id'], row['profile_id'], row['episode_id'], row['workflow_id'])
                == (principal_id, profile_id, episode_id, workflow_id)]

    def get(self, *, run_id=None, command_id=None, **scope):
        rows = self.records(**scope)
        if run_id is not None or command_id is not None:
            return next((row for row in rows if (run_id is None or row['run_id'] == run_id)
                         and (command_id is None or row['command_id'] == command_id)), None)
        return max(rows, key=lambda row: row['control_version'], default=None)

    def write(self, record):
        directory = self._directory(record['profile_id'], record['episode_id'])
        run_id = validate_id(record['run_id'])
        name = f'{run_id}.json'
        text = json.dumps(record, ensure_ascii=False, allow_nan=False)
        if self.root is not None:
            directory.mkdir(parents=True, exist_ok=True)
            path = directory / name
            with NamedTemporaryFile(dir=directory, delete=False, mode='w', encoding='utf-8') as stream:
                temp = Path(stream.name)
                stream.write(text)
                stream.flush()
                os.fsync(stream.fileno())
            try:
                temp.replace(path)
            finally:
                temp.unlink(missing_ok=True)
            raw = path.read_text(encoding='utf-8')
        else:
            path = f'{directory}/{name}'
            with storage_exclusive(self.client, self.uri.user_root):
                assert_writable(self.client, self.uri.user_root, record['profile_id'])
                self.client.upsert_content(path, text)
                raw = self.client.read_content(path)
        if json.loads(raw) != record:
            raise RuntimeError('运行记录回读不一致')

    def replay(self, *, run_id, after_seq=None, last_event_id=None, **scope):
        record = self.get(run_id=run_id, **scope)
        if record is None:
            return []
        if last_event_id is not None:
            run, _, seq = last_event_id.rpartition(':')
            after_seq = int(seq) if run == run_id and seq.isascii() and seq.isdecimal() and len(seq) < 20 else None
        snapshot = {**record['snapshot'], 'server_now_ms': now_ms()}
        events = record['events']
        if (type(after_seq) is int and 0 <= after_seq <= snapshot['seq']
                and [event['seq'] for event in events if event['seq'] > after_seq]
                == list(range(after_seq + 1, snapshot['seq'] + 1))):
            return [event for event in events if event['seq'] > after_seq]
        return [{**events[-1], 'event': 'run_snapshot', 'payload': snapshot}]
