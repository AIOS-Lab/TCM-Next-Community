"""Single-port community server entry point."""
import argparse
import os
from pathlib import Path
import socket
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


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=18000)
    parser.add_argument('--no-browser', action='store_true')
    parser.add_argument('--data-dir', type=Path)
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error('port must be between 1 and 65535')

    # If TCM-Next is already running on the target port, immediately open the browser and exit cleanly.
    if _is_tcm_healthy(args.host, args.port):
        if not args.no_browser:
            webbrowser.open(f'http://{args.host}:{args.port}')
        return 0

    # If the target port is occupied by another application, pick the next free port in range.
    port = args.port
    if not _port_is_free(args.host, port):
        for candidate in range(args.port + 1, min(args.port + 21, 65536)):
            if _is_tcm_healthy(args.host, candidate):
                if not args.no_browser:
                    webbrowser.open(f'http://{args.host}:{candidate}')
                return 0
            if _port_is_free(args.host, candidate):
                port = candidate
                break

    root = Path(sys.executable).resolve().parent if getattr(sys, 'frozen', False) else Path(__file__).resolve().parents[1]
    os.environ.setdefault('TCM_PROJECT_ROOT', str(root))
    if args.data_dir:
        os.environ['TCM_COMMUNITY_DATA_DIR'] = str(args.data_dir.resolve())
    else:
        os.environ.setdefault('TCM_COMMUNITY_DATA_DIR', str(root / 'data'))
    from app.core.config_manager import config_manager
    from app.main import app
    import uvicorn

    if not args.no_browser and config_manager.config.server.auto_open_browser:
        def open_browser():
            for _ in range(50):
                if _is_tcm_healthy(args.host, port, timeout=0.5):
                    webbrowser.open(f'http://{args.host}:{port}')
                    return
                time.sleep(0.3)
            webbrowser.open(f'http://{args.host}:{port}')
        threading.Thread(target=open_browser, daemon=True).start()
    uvicorn.run(app, host=args.host, port=port)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
