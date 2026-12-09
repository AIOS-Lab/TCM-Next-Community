import json

from app.storage.local_document_store import ResourceNotFound
from app.storage.local_document_store import validate_id
from app.storage.profile_barrier import assert_writable, storage_exclusive, strict_json


SCHEMA_VERSION = 'round_consult.v1'
SCOPE_FIELDS = ('principal_id', 'profile_id', 'episode_id', 'workflow_id', 'run_id', 'generation')
ITEM_FIELDS = {'command_id', 'message', 'reply', 'references', 'reasoning_version', 'review_version', 'created_at_ms'}


def _filename(workflow_id, run_id, generation):
    if type(generation) is not int or generation < 1:
        raise ValueError('无效讨论代次')
    name = f'{validate_id(workflow_id)}__{validate_id(run_id)}__g{generation}.json'
    return validate_id(name)


def validate_round_consult(record, profile_id, episode_id, name):
    if (not isinstance(record, dict) or set(record) != {'schema_version', 'items', *SCOPE_FIELDS}
            or record['schema_version'] != SCHEMA_VERSION or record['profile_id'] != profile_id
            or record['episode_id'] != episode_id or not isinstance(record['principal_id'], str)
            or not record['principal_id'] or not isinstance(record['items'], list)
            or name != _filename(record['workflow_id'], record['run_id'], record['generation'])):
        raise ValueError('讨论记录路径或结构不可核验')
    seen = set()
    for item in record['items']:
        if (not isinstance(item, dict) or set(item) != ITEM_FIELDS
                or any(not isinstance(item[k], str) or not item[k].strip() for k in ('message', 'reply'))
                or not isinstance(item['references'], list)
                or any(not isinstance(ref, str) for ref in item['references'])
                or any(type(item[k]) is not int or item[k] < 1 for k in ('reasoning_version', 'review_version', 'created_at_ms'))
                or validate_id(item['command_id']) in seen):
            raise ValueError('讨论条目不可核验')
        seen.add(item['command_id'])
    return record


class RoundConsultStore:
    def __init__(self, client=None, uri=None):
        from app.storage import local_document_client, local_uri

        self.client = client if client is not None else local_document_client
        self.uri = uri if uri is not None else local_uri

    def guard(self):
        return storage_exclusive(self.client, self.uri.user_root)

    def _directory(self, scope):
        return f"{self.uri.episode_dir(scope['profile_id'], scope['episode_id'])}/round-consults"

    def _read(self, path, scope):
        return validate_round_consult(strict_json(self.client.read_content(path)),
                                      scope['profile_id'], scope['episode_id'], path.rsplit('/', 1)[-1])

    def _target(self, scope):
        name = _filename(*(scope[k] for k in ('workflow_id', 'run_id', 'generation')))
        return f'{self._directory(scope)}/{name}'

    def _get(self, scope):
        path = self._target(scope)
        try:
            record = self._read(path, scope)
        except ResourceNotFound:
            return None
        if any(record[k] != scope[k] for k in SCOPE_FIELDS):
            raise ValueError('讨论记录作用域不一致')
        return record

    def items(self, scope):
        with self.guard():
            assert_writable(self.client, self.uri.user_root, scope['profile_id'])
            record = self._get(scope)
            return record['items'] if record is not None else []

    def find_command(self, scope, command_id):
        directory = self._directory(scope)
        with self.guard():
            assert_writable(self.client, self.uri.user_root, scope['profile_id'])
            current = self._get(scope)
            if current is not None:
                for item in current['items']:
                    if item['command_id'] == command_id:
                        return current['run_id'], current['generation'], item
            try:
                children = self.client.list_children_strict(directory)
            except ResourceNotFound:
                return None
            for child in children:
                path = child['uri']
                parent, _, name = path.rpartition('/')
                if parent != directory:
                    raise ValueError('讨论目录枚举范围不一致')
                if child['isDir'] or not name.startswith(scope['workflow_id'] + '__') or not name.endswith('.json'):
                    continue
                record = self._read(path, scope)
                if any(record[k] != scope[k] for k in ('principal_id', 'workflow_id')):
                    continue
                for item in record['items']:
                    if item['command_id'] == command_id:
                        return record['run_id'], record['generation'], item
        return None

    def append(self, scope, item):
        with self.guard():
            assert_writable(self.client, self.uri.user_root, scope['profile_id'])
            record = self._get(scope) or dict(scope, schema_version=SCHEMA_VERSION, items=[])
            previous = next((row for row in record['items'] if row['command_id'] == item['command_id']), None)
            if previous is not None:
                return previous
            record['items'].append(item)
            path = self._target(scope)
            validate_round_consult(record, scope['profile_id'], scope['episode_id'], path.rsplit('/', 1)[-1])
            self.client.upsert_content(path, json.dumps(record, ensure_ascii=False, allow_nan=False))
            if self._read(path, scope) != record:
                raise ValueError('讨论记录回读不一致')
            return item
