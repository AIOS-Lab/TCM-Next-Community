#!/usr/bin/env sh
set -eu
cd "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PYTHON=python3
if ! command -v "$PYTHON" >/dev/null 2>&1; then
  PYTHON=python
fi
if ! command -v "$PYTHON" >/dev/null 2>&1; then
  echo 'Python is missing. Install Python 3.12 and backend requirements first.' >&2
  exit 1
fi
if ! "$PYTHON" -c 'import uvicorn, fastapi, pydantic, httpx' >/dev/null 2>&1; then
  echo "Missing dependencies. Run: $PYTHON -m pip install -r backend/requirements.txt" >&2
  exit 1
fi
export PYTHONPATH="$PWD/backend"
exec "$PYTHON" backend/run_server.py --host 127.0.0.1 --port 18000 "$@"
