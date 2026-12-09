@echo off
setlocal
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  echo Python is missing. Install Python 3.12 and backend requirements first.
  pause
  exit /b 1
)
python -c "import uvicorn, fastapi, pydantic, httpx" >nul 2>nul
if errorlevel 1 (
  echo Missing dependencies. Run: python -m pip install -r backend/requirements.txt
  pause
  exit /b 1
)
set "PYTHONPATH=%CD%\backend"
python backend/run_server.py --host 127.0.0.1 --port 18000 %*
exit /b %errorlevel%
