"""Single-port community server entry point."""
import argparse
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser


def _is_tcm_healthy(host: str, port: int, timeout: float = 0.8) -> bool:
    try:
        with urllib.request.urlopen(f'http://{host}:{port}/api/v1/system/health', timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def _port_is_free(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((host, port))
            return True
        except OSError:
            return False


def _find_app_browser() -> str | None:
    if sys.platform == 'win32':
        candidates = [
            shutil.which('msedge'),
            shutil.which('msedge.exe'),
            r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
            r'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
            shutil.which('chrome'),
            shutil.which('chrome.exe'),
            r'C:\Program Files\Google\Chrome\Application\chrome.exe',
            r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
        ]
        for cand in candidates:
            if cand and Path(cand).is_file():
                return str(cand)
    return None


def _open_app_window(url: str, data_dir: Path) -> subprocess.Popen | None:
    browser = _find_app_browser()
    if not browser:
        webbrowser.open(url)
        return None
    profile_dir = data_dir / 'app_window_profile'
    profile_dir.mkdir(parents=True, exist_ok=True)
    cmd = [
        browser,
        f'--app={url}',
        f'--user-data-dir={profile_dir}',
        '--window-size=1440,900',
        '--no-first-run',
        '--no-default-browser-check',
    ]
    return subprocess.Popen(cmd)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=18000)
    parser.add_argument('--no-browser', action='store_true')
    parser.add_argument('--app-window', action='store_true', help='Open in standalone Edge/Chrome --app window and exit server when closed')
    parser.add_argument('--data-dir', type=Path)
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error('port must be between 1 and 65535')

    root = Path(sys.executable).resolve().parent if getattr(sys, 'frozen', False) else Path(__file__).resolve().parents[1]
    data_dir = args.data_dir.resolve() if args.data_dir else (root / 'data')

    def _open_existing(existing_port: int) -> int:
        if not args.no_browser:
            url = f'http://{args.host}:{existing_port}'
            if args.app_window:
                _open_app_window(url, data_dir)
            else:
                webbrowser.open(url)
        return 0

    # If TCM-Next is already running on the target port, immediately open the window/browser and exit cleanly.
    if _is_tcm_healthy(args.host, args.port):
        return _open_existing(args.port)

    # If the target port is occupied by another application, pick the next free port in range.
    port = args.port
    if not _port_is_free(args.host, port):
        for candidate in range(args.port + 1, min(args.port + 21, 65536)):
            if _is_tcm_healthy(args.host, candidate):
                return _open_existing(candidate)
            if _port_is_free(args.host, candidate):
                port = candidate
                break

    os.environ.setdefault('TCM_PROJECT_ROOT', str(root))
    os.environ['TCM_COMMUNITY_DATA_DIR'] = str(data_dir)
    from app.core.config_manager import config_manager
    from app.main import app
    import uvicorn

    server_config = uvicorn.Config(app, host=args.host, port=port)
    server = uvicorn.Server(server_config)

    if not args.no_browser and (args.app_window or config_manager.config.server.auto_open_browser):
        def open_ui():
            url = f'http://{args.host}:{port}'
            for _ in range(50):
                if _is_tcm_healthy(args.host, port, timeout=0.5):
                    break
                time.sleep(0.3)
            if args.app_window:
                proc = _open_app_window(url, data_dir)
                if proc is not None:
                    # Wait until the standalone desktop window closes, then gracefully stop the local server.
                    proc.wait()
                    server.should_exit = True
            else:
                webbrowser.open(url)
        threading.Thread(target=open_ui, daemon=True).start()

    server.run()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
