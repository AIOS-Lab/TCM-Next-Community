"""Single-port community server entry point."""
import argparse
import os
from pathlib import Path
import sys
import threading
import time
import webbrowser


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=18000)
    parser.add_argument('--no-browser', action='store_true')
    parser.add_argument('--data-dir', type=Path)
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error('port must be between 1 and 65535')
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
            time.sleep(1.2)
            webbrowser.open(f'http://127.0.0.1:{args.port}')
        threading.Thread(target=open_browser, daemon=True).start()
    uvicorn.run(app, host=args.host, port=args.port)


if __name__ == '__main__':
    main()
