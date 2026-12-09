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
    monkeypatch.delenv('TCM_COMMUNITY_DATA_DIR', raising=False)
    with patch('uvicorn.run') as serve, patch('webbrowser.open') as browser:
        run_server.main(['--no-browser', '--data-dir', str(tmp_path)])
    assert serve.call_args.kwargs == {'host': '127.0.0.1', 'port': 18000}
    assert not browser.called
    import os
    assert os.environ['TCM_COMMUNITY_DATA_DIR'] == str(tmp_path.resolve())
