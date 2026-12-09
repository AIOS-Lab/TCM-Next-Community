"""Optional cloud metadata and strictly minimal anonymous telemetry."""
import json
import os
import platform
import re
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import httpx

from app.core.config_manager import PROJECT_ROOT, config_manager
from app.storage.sqlite_db import get_default_db


def version(value):
    match = re.fullmatch(r'(\d+)\.(\d+)\.(\d+)', value)
    if not match:
        raise ValueError('invalid version')
    return tuple(map(int, match.groups()))


class CloudSyncClient:
    paths = {'manifest': 'manifest.json', 'notices': 'notices.json', 'providers': 'catalog/providers.json'}
    schemas = {'manifest': 'tcm_manifest.v1', 'notices': 'tcm_notices.v1', 'providers': 'provider_catalog.v1'}

    def __init__(self, config=None, db=None, transport=None, root=PROJECT_ROOT, sleep=time.sleep):
        self._config = config
        self._db = db
        self.transport = transport
        self.root = Path(root)
        self.sleep = sleep
        self.lock = threading.RLock()
        self.sources = {name: 'builtin' for name in self.paths}

    @property
    def config(self):
        return self._config or config_manager.config.cloud

    @property
    def db(self):
        return self._db or get_default_db()

    def meta(self, key, default=None):
        with self.db.transaction() as conn:
            row = conn.execute('SELECT value FROM meta_info WHERE key=?', (key,)).fetchone()
            return row[0] if row else default

    def set_meta(self, key, value):
        with self.db.transaction() as conn:
            conn.execute('INSERT OR REPLACE INTO meta_info(key,value) VALUES (?,?)', (key, value))

    @property
    def client_id(self):
        with self.db.transaction() as conn:
            conn.execute('INSERT OR IGNORE INTO meta_info(key,value) VALUES (?,?)', ('client_install_id', str(uuid.uuid4())))
            return conn.execute("SELECT value FROM meta_info WHERE key='client_install_id'").fetchone()[0]

    @property
    def telemetry_enabled(self):
        value = self.meta('cloud_telemetry_enabled')
        return self.config.telemetry_enabled if value is None else value == 'true'

    def set_telemetry(self, enabled):
        with self.lock:
            self.set_meta('cloud_telemetry_enabled', 'true' if enabled else 'false')
        return self.status()

    def status(self):
        return dict(client_id=self.client_id, cloud_enabled=self.config.enabled,
                    telemetry_enabled=self.telemetry_enabled, base_url=self.config.base_url,
                    sources=dict(self.sources))

    def ping(self):
        try:
            with self.lock:
                if not self.config.enabled or not self.telemetry_enabled:
                    return
                today = datetime.now(timezone.utc).date().isoformat()
                reported = self.meta('client_install_reported') == 'true'
                if reported and self.meta('client_last_ping_date') == today:
                    return
                payload = dict(schema_version='tcm_telemetry.v1', client_id=self.client_id,
                               event='launch' if reported else 'install', app_version='0.1.0',
                               edition='community', os={'win32': 'windows', 'darwin': 'darwin'}.get(sys.platform, 'linux'),
                               arch=platform.machine().lower(), runtime='portable' if getattr(sys, 'frozen', False) else 'source')
                with httpx.Client(transport=self.transport, timeout=self.config.timeout_ms / 1000) as client:
                    response = client.post(self.config.base_url + '/telemetry/ping', json=payload)
                if 200 <= response.status_code < 300:
                    with self.db.transaction():
                        self.set_meta('client_install_reported', 'true')
                        self.set_meta('client_last_ping_date', today)
        except Exception:
            pass

    def validate(self, name, data):
        if not isinstance(data, dict) or data.get('schema_version') != self.schemas[name]:
            raise ValueError('invalid schema')
        if name == 'manifest':
            version(data['latest_version'])
        elif name == 'notices':
            if not isinstance(data['notices'], list):
                raise ValueError('invalid notices')
            for notice in data['notices']:
                version(notice['min_version']); version(notice['max_version'])
                datetime.fromisoformat(notice['expires_at'].replace('Z', '+00:00'))
                if notice['level'] not in {'info', 'warning'} or notice['category'] not in {'update', 'rule', 'notice'}:
                    raise ValueError('invalid notice')
        else:
            if not isinstance(data['providers'], list) or not 3 <= len(data['providers']) <= 8:
                raise ValueError('invalid providers')
            for item in data['providers']:
                if not re.fullmatch('[a-z0-9_]+', item['id']):
                    raise ValueError('invalid provider id')
                for key in ('register_url', 'api_key_guide_url', 'api_base'):
                    if not item[key].startswith('https://'):
                        raise ValueError('invalid provider URL')
                for key in ('name', 'badge', 'description', 'default_chat_model', 'default_reasoner_model'):
                    if not isinstance(item[key], str) or not item[key].strip():
                        raise ValueError('invalid provider field')
                steps = item['api_key_steps']
                if not 2 <= len(steps) <= 5 or any(not isinstance(s, str) or not re.search('[\u4e00-\u9fff]', s) for s in steps):
                    raise ValueError('invalid steps')
                if type(item['is_referral']) is not bool:
                    raise ValueError('invalid disclosure')
            serialized = json.dumps(data)
            if 'sk-' in serialized or 'REPLACE_ME' in serialized:
                raise ValueError('invalid catalog content')
        return data

    def builtin(self, name):
        if name == 'providers':
            return self.validate(name, json.loads((self.root / 'config/ui/provider-catalog.json').read_text(encoding='utf-8')))
        if name == 'notices':
            return dict(schema_version=self.schemas[name], notices=[])
        return dict(schema_version=self.schemas[name], latest_version='0.1.0', min_supported_version='0.1.0', channel='community', downloads={}, recalled_versions=[], release_notes_md='')

    def cache_path(self, name):
        directory = Path(self.config.cache_dir)
        if not directory.is_absolute():
            data_dir = os.environ.get('TCM_COMMUNITY_DATA_DIR')
            if data_dir and directory == Path('./data/cloud_cache'):
                return Path(data_dir) / 'cloud_cache' / (name + '.json')
            return (self.root / directory) / (name + '.json')
        return directory / (name + '.json')

    @staticmethod
    def atomic_write(path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as stream:
                temporary = stream.name
                json.dump(data, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            if temporary and os.path.exists(temporary):
                os.unlink(temporary)

    def _format_response(self, name, data, source):
        self.sources[name] = source
        result = dict(data, source=source)
        if name == 'manifest':
            result['has_update'] = version(data['latest_version']) > version('0.1.0')
        elif name == 'notices':
            now = datetime.now(timezone.utc)
            result['notices'] = [
                n for n in data['notices']
                if version(n['min_version']) <= version('0.1.0') <= version(n['max_version'])
                and datetime.fromisoformat(n['expires_at'].replace('Z', '+00:00')).replace(tzinfo=timezone.utc) > now
            ]
        elif name == 'providers':
            merged = {p['id']: p for p in self.builtin(name)['providers']}
            merged.update({p['id']: p for p in data['providers']})
            result['providers'] = list(merged.values())
        return result

    def _read_disk_cache(self, name):
        cached, meta = None, {}
        path = self.cache_path(name)
        try:
            cached = self.validate(name, json.loads(path.read_text(encoding='utf-8')))
            candidate = json.loads(path.with_suffix('.meta.json').read_text(encoding='utf-8'))
            if isinstance(candidate, dict) and isinstance(candidate.get('checked_at', 0), (int, float)):
                meta = candidate
        except Exception:
            pass
        return cached, meta

    def read_nonblocking(self, name):
        """Return cached or builtin payload immediately; refresh in background when live."""
        if self.transport is not None:
            return self.fetch(name)
        cached, meta = self._read_disk_cache(name)
        stale = (not cached) or (time.time() - meta.get('checked_at', 0) >= self.config.cache_ttl_seconds)
        if self.config.enabled and stale:
            inflight = getattr(self, '_inflight', None)
            if inflight is None:
                inflight = set()
                self._inflight = inflight
            if name not in inflight:
                inflight.add(name)
                def _bg():
                    try:
                        self.fetch(name)
                    finally:
                        inflight.discard(name)
                threading.Thread(target=_bg, name=f'cloud-bg-{name}', daemon=True).start()
        if cached is not None:
            return self._format_response(name, cached, 'cache')
        return self._format_response(name, self.builtin(name), 'builtin')

    def fetch(self, name, force=False):
        cached, meta = self._read_disk_cache(name)
        path = self.cache_path(name)
        data, source = cached, 'cache'
        if self.config.enabled and (force or not cached or time.time() - meta.get('checked_at', 0) >= self.config.cache_ttl_seconds):
            for attempt in range(self.config.max_retries + 1):
                try:
                    with httpx.Client(transport=self.transport, timeout=self.config.timeout_ms / 1000) as client:
                        response = client.get(self.config.base_url + '/' + self.paths[name], headers={'If-None-Match': meta['etag']} if cached and meta.get('etag') else {})
                    if response.status_code >= 500:
                        raise httpx.RequestError('temporary server error')
                    if response.status_code == 304 and cached:
                        data, source = cached, 'cache'
                    else:
                        response.raise_for_status()
                        data = self.validate(name, response.json())
                        source = 'cloud'
                        with self.lock:
                            self.atomic_write(path, data)
                    with self.lock:
                        self.atomic_write(path.with_suffix('.meta.json'), dict(etag=response.headers.get('etag', meta.get('etag')), checked_at=time.time()))
                    break
                except (httpx.TimeoutException, httpx.RequestError):
                    if attempt < self.config.max_retries:
                        self.sleep(self.config.retry_backoff_ms / 1000 * 2 ** attempt)
                except Exception:
                    break
        if data is None:
            data, source = self.builtin(name), 'builtin'
        return self._format_response(name, data, source)

    def refresh(self):
        return {name: self.fetch(name, force=True) for name in self.paths}

    def startup(self):
        try:
            _ = self.client_id
            self.refresh()
            self.ping()
        except Exception:
            pass


cloud_sync_client = CloudSyncClient()
