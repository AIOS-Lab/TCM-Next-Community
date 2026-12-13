"""M4 static hosting and real subprocess release gate checks."""
from pathlib import Path
import subprocess
import sys
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[2]
AUDIT = ROOT / 'scripts/release_audit.py'


def run_audit(target=None):
    return subprocess.run([sys.executable, str(AUDIT)] + (['--target', str(target)] if target else []), capture_output=True, text=True, cwd=ROOT)


def test_repository_audit():
    result = run_audit()
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize('content,rule', [
    ('127.0.0.1:' + '3425', 'private-service-port'),
    ('127.0.0.1:' + '1933', 'private-service-port'),
    ('127.0.0.1:' + '8317', 'private-service-port'),
    ('sk' + '-' + 'aB1234567890' * 3, 'api-key'),
    ('Bearer' + ' ' + 'aB1234567890' * 3, 'bearer-token'),
    ('prescription_' + 'formulas_normalized.jsonl', 'commercial-asset'),
    ('cpm_' + 'products_normalized.jsonl', 'commercial-asset'),
    ('03_' + '资料区', 'commercial-asset'),
])
def test_audit_blocks(tmp_path, content, rule):
    (tmp_path / 'leak.txt').write_text(content, encoding='utf-8')
    result = run_audit(tmp_path)
    assert result.returncode == 1
    assert 'leak.txt:1:' in result.stdout
    assert rule in result.stdout


def test_audit_filename_and_exclusions(tmp_path):
    (tmp_path / ('cpm_' + 'products_normalized.jsonl')).touch()
    assert run_audit(tmp_path).returncode == 1
    for path in tmp_path.iterdir():
        path.unlink()
    (tmp_path / '.internal-docs').mkdir()
    (tmp_path / '.internal-docs' / 'ignored.txt').write_text('sk' + '-' + 'aB1234567890' * 3)
    (tmp_path / 'example.txt').write_text('sk' + '-YOUR_API_KEY_PLACEHOLDER')
    assert run_audit(tmp_path).returncode == 0


def test_single_port_hosting(tmp_path):
    from app.main import app, mount_frontend_dist
    from app.storage.sqlite_db import reset_default_db, get_default_db
    original_routes = list(app.router.routes)
    previous_db = get_default_db()
    dist = tmp_path / 'dist'
    (dist / 'assets').mkdir(parents=True)
    (dist / 'index.html').write_text('<!doctype html><html>M4 frontend</html>')
    (dist / 'assets/app.js').write_text('console.log(1)')
    reset_default_db(tmp_path / 'test.db')
    try:
        assert mount_frontend_dist(app, dist)
        with TestClient(app) as client:
            for url in ('/', '/profiles/abc'):
                response = client.get(url)
                assert response.status_code == 200
                assert 'text/html' in response.headers['content-type']
                assert 'M4 frontend' in response.text
            for url in ('/health', '/api/v1/profiles'):
                response = client.get(url)
                assert response.status_code == 200, response.text
                assert 'application/json' in response.headers['content-type']
            assert client.get('/assets/app.js').status_code == 200
            assert client.get('/api/v1/missing').status_code == 404
            assert client.get('/health/missing').status_code == 404
    finally:
        app.router.routes[:] = original_routes
        reset_default_db(previous_db.db_path)


def test_server_defaults_and_data_dir(tmp_path, monkeypatch):
    import run_server
    monkeypatch.setenv('TCM_COMMUNITY_DATA_DIR', '')
    monkeypatch.setenv('TCM_PROJECT_ROOT', str(ROOT))
    monkeypatch.setattr(run_server, '_is_tcm_healthy', lambda host, port: False)
    monkeypatch.setattr(run_server, '_port_is_free', lambda host, port: True)
    with patch('uvicorn.Server') as server, patch('run_server.threading.Thread') as thread:
        assert run_server.main(['--no-browser', '--data-dir', str(tmp_path)]) == 0
    config = server.call_args.args[0]
    assert (config.host, config.port) == ('127.0.0.1', 18000)
    server.return_value.run.assert_called_once_with()
    thread.assert_not_called()
    import os
    assert os.environ['TCM_COMMUNITY_DATA_DIR'] == str(tmp_path.resolve())


def test_fresh_data_dir_system_bootstrap(tmp_path, monkeypatch):
    from app.main import app
    from app.api import endpoints
    from app.core.config_generation_engine import ConfigGenerationEngine
    from app.storage.sqlite_db import reset_default_db, get_default_db

    monkeypatch.setenv('TCM_COMMUNITY_DATA_DIR', str(tmp_path))
    engine = ConfigGenerationEngine()
    assert engine.root_dir == tmp_path / 'config'
    monkeypatch.setattr(endpoints, 'config_generation_engine', engine)
    previous_db = get_default_db()
    reset_default_db(tmp_path / 'local.db')
    try:
        with TestClient(app) as client:
            response = client.get('/api/v1/system/config')
            assert response.status_code == 200, response.text
            config = response.json()
            assert config['runtime_revision'], config
            assert not any(error['code'] == 'bootstrap_failed' for error in config['errors'])
            assert config['active_prompt_pair_id']
            response = client.get('/api/v1/system/health')
            assert response.status_code == 200, response.text
            assert response.json()['startup_mode'] != 'repair'
            assert response.json()['repair_reasons'] == []
            response = client.get('/api/v1/system/setup')
            assert response.status_code == 200, response.text
            assert response.json()['repair_reasons'] == []
        restored = ConfigGenerationEngine()
        assert restored.get_config_view()['runtime_revision'] == config['runtime_revision']
        assert restored.get_config_view()['startup_mode'] == 'normal'
    finally:
        reset_default_db(previous_db.db_path)
