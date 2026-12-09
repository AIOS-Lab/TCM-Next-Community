"""Cloud contracts, offline HTTP fallbacks and anonymous opt-out."""
import json
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.cloud_sync import CloudSyncClient, PROJECT_ROOT
from app.core.config_manager import CloudConfig
from app.storage.sqlite_db import SQLiteDatabase


@pytest.fixture
def cloud(tmp_path):
    return CloudSyncClient(CloudConfig(cache_dir=str(tmp_path / 'cache'), retry_backoff_ms=0),
                           SQLiteDatabase(tmp_path / 'local.db'))


def api(cloud, monkeypatch):
    from app.api.routers import system
    monkeypatch.setattr(system, 'cloud_sync_client', cloud)
    app = FastAPI()
    app.include_router(system.router, prefix='/api/v1')
    return TestClient(app)


def test_random_uuid_persistence(cloud):
    with ThreadPoolExecutor(max_workers=4) as pool:
        ids = list(pool.map(lambda _: cloud.client_id, range(8)))
    assert len(set(ids)) == 1
    assert uuid.UUID(ids[0]).version == 4
    assert CloudSyncClient(db=cloud.db).client_id == ids[0]


def test_install_launch_and_opt_out(cloud, monkeypatch):
    sent = []
    def handler(request):
        sent.append(json.loads(request.content))
        return httpx.Response(202)
    cloud.transport = httpx.MockTransport(handler)
    cloud.ping(); cloud.ping()
    assert [p['event'] for p in sent] == ['install']
    assert set(sent[0]) == {'schema_version', 'client_id', 'event', 'app_version', 'edition', 'os', 'arch', 'runtime'}
    assert len(json.dumps(sent[0]).encode()) < 1024
    cloud.set_meta('client_last_ping_date', '2000-01-01')
    cloud.ping(); cloud.ping()
    assert [p['event'] for p in sent] == ['install', 'launch']
    client = api(cloud, monkeypatch)
    assert client.patch('/api/v1/system/cloud/telemetry', json={'telemetry_enabled': False}).status_code == 200
    cloud.set_meta('client_last_ping_date', '2000-01-01')
    cloud.ping()
    assert len(sent) == 2
    assert not CloudSyncClient(db=cloud.db).telemetry_enabled
    client.patch('/api/v1/system/cloud/telemetry', json={'telemetry_enabled': True})
    cloud.ping()
    assert len(sent) == 3


@pytest.mark.parametrize('failure', ['timeout', 'dns', '503', 'json', 'disabled'])
def test_http_fallbacks(cloud, monkeypatch, failure):
    calls = []
    def handler(request):
        calls.append(request)
        if failure == 'timeout':
            raise httpx.ReadTimeout('timeout')
        if failure == 'dns':
            raise httpx.ConnectError('DNS unavailable')
        return httpx.Response(503 if failure == '503' else 200, content=b'{broken')
    cloud.transport = httpx.MockTransport(handler)
    cloud.config.enabled = failure != 'disabled'
    client = api(cloud, monkeypatch)
    for name in ('manifest', 'notices', 'providers'):
        response = client.get('/api/v1/system/cloud/' + name)
        assert response.status_code == 200
        assert response.json()['source'] == 'builtin'
    assert client.get('/api/v1/system/cloud/status').status_code == 200
    assert client.post('/api/v1/system/cloud/refresh').status_code == 200
    cloud.ping()
    if failure == 'disabled':
        assert calls == []


def test_cache_update_etag_and_stale_fallback(cloud):
    catalog = cloud.builtin('providers')
    catalog['providers'][0]['badge'] = '云端更新'
    notices = dict(schema_version='tcm_notices.v1', notices=[])
    docs = {'manifest.json': dict(schema_version='tcm_manifest.v1', latest_version='0.2.0'),
            'providers.json': catalog, 'notices.json': notices}
    seen = []
    def handler(request):
        seen.append(request)
        if request.headers.get('if-none-match') == '"v2"':
            return httpx.Response(304)
        return httpx.Response(200, json=docs[request.url.path.split('/')[-1]], headers={'ETag': '"v2"'})
    cloud.transport = httpx.MockTransport(handler)
    results = cloud.refresh()
    assert results['manifest']['has_update'] is True
    assert results['providers']['providers'][0]['badge'] == '云端更新'
    for name in cloud.paths:
        assert cloud.cache_path(name).exists()
        assert cloud.cache_path(name).with_suffix('.meta.json').exists()
    assert len(list(cloud.cache_path('manifest').parent.iterdir())) == 6
    assert cloud.refresh()['manifest']['source'] == 'cache'
    assert seen[-1].headers['if-none-match'] == '"v2"'
    cloud.transport = httpx.MockTransport(lambda _: httpx.Response(200, content=b'{broken'))
    assert cloud.refresh()['manifest']['has_update'] is True
    cloud.config.enabled = False
    assert cloud.fetch('manifest')['source'] == 'cache'


def test_backoff_and_timeout(cloud):
    delays = []
    calls = []
    cloud.config.retry_backoff_ms = 1500
    cloud.sleep = delays.append
    def handler(request):
        calls.append(request)
        assert request.extensions['timeout']['read'] == 10
        return httpx.Response(503)
    cloud.transport = httpx.MockTransport(handler)
    assert cloud.fetch('manifest')['source'] == 'builtin'
    assert delays == [1.5, 3.0]
    assert len(calls) == 3


def test_disabled_telemetry_never_sends(cloud):
    cloud.config.telemetry_enabled = False
    cloud.transport = httpx.MockTransport(lambda _: pytest.fail('telemetry sent'))
    cloud.ping()
    assert cloud.meta('client_install_reported') is None


def test_environment(monkeypatch):
    monkeypatch.setenv('TCM_COMMUNITY_CLOUD_BASE_URL', 'http://127.0.0.1:9/api/v1')
    monkeypatch.setenv('TCM_COMMUNITY_CLOUD_ENABLED', 'false')
    config = CloudConfig()
    assert config.enabled is False
    assert config.base_url == 'http://127.0.0.1:9/api/v1'


def test_notices_filter(cloud):
    def notice(identifier, minimum, maximum, expiry):
        return dict(id=identifier, level='info', category='notice', title='通知', body='内容', min_version=minimum, max_version=maximum, expires_at=expiry)
    rows = [notice('active', '0.1.0', '0.1.99', '2099-01-01T00:00:00Z'),
            notice('future', '0.2.0', '0.3.0', '2099-01-01T00:00:00Z'),
            notice('expired', '0.1.0', '0.1.99', '2000-01-01T00:00:00Z')]
    cloud.transport = httpx.MockTransport(lambda _: httpx.Response(200, json=dict(schema_version='tcm_notices.v1', notices=rows)))
    assert [n['id'] for n in cloud.fetch('notices')['notices']] == ['active']


@pytest.mark.parametrize('failure', ['timeout', 'dns', '503'])
def test_failed_ping_is_not_reported(cloud, failure):
    def handler(_):
        if failure == 'timeout':
            raise httpx.ReadTimeout('timeout')
        if failure == 'dns':
            raise httpx.ConnectError('dns')
        return httpx.Response(503)
    cloud.transport = httpx.MockTransport(handler)
    cloud.ping()
    assert cloud.meta('client_install_reported') is None
    assert cloud.meta('client_last_ping_date') is None


def test_atomic_write_interruption(cloud, monkeypatch):
    from app.core import cloud_sync
    path = cloud.cache_path('manifest')
    old = dict(schema_version='tcm_manifest.v1', latest_version='0.1.0')
    cloud.atomic_write(path, old)
    def fail(*_):
        raise OSError('simulated replace interruption')
    monkeypatch.setattr(cloud_sync.os, 'replace', fail)
    with pytest.raises(OSError):
        cloud.atomic_write(path, dict(latest_version='0.2.0'))
    assert json.loads(path.read_text(encoding='utf-8')) == old
    assert list(path.parent.iterdir()) == [path]
