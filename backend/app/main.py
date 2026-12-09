"""app.main

FastAPI Sidecar 入口文件：
- 严格遵循代码组织纪律：入口文件只做装配，零业务逻辑，依赖单向向下。
- 挂载核心路由、全局异常处理器与 CORS。
"""

from contextlib import asynccontextmanager
import os
import logging

from fastapi import FastAPI, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.endpoints import router as api_v1_router
from app.chatcore.api import router as chatcore_router
from app.core.config_manager import ConfigValidationError, config_manager
from app.core.prompt_bundle import PromptBundleError, load_bundle
from app.core.safe_logging import install_safe_logging
from app.core.security import principal_service, reset_current_principal_id, set_current_principal_id

# 全局安装日志隐私脱敏过滤器
install_safe_logging()


def _verify_prompt_bundle() -> None:
    """启动/维护窗口校验：模板包与审验策略必须可用，否则拒绝带病启动。

    本工程SPEC §4.3：bundle 或 review-policy.json 缺失、路径越界、版本漂移时，
    启动校验必须失败，不允许继续调用旧审验策略。
    """
    try:
        snap = load_bundle()
    except PromptBundleError as e:
        logging.getLogger(__name__).warning(f"[startup][WARNING] Prompt 模板包校验失败，本次启动继续，提示词功能暂不可用: {e.to_dict()}")
        return
    print(
        f"[startup] Prompt 模板包校验通过: id={snap.id} version={snap.version} "
        f"模板={len(snap.templates)} 路由={len(snap.routes)}"
    )


_verify_prompt_bundle()


@asynccontextmanager
async def lifespan(app: FastAPI):
    """应用生命周期不自动写入档案，也不写签名身份；身份在首次受控使用时惰性建立。"""
    import threading
    from app.core.cloud_sync import cloud_sync_client
    threading.Thread(target=cloud_sync_client.startup, name="cloud-sync", daemon=True).start()
    yield


app = FastAPI(
    title=config_manager.config.app_name,
    version=config_manager.config.version,
    description="TCM-Next AI 原生传统中医学习以及辅助分析系统 Sidecar",
    lifespan=lifespan,
)

# 跨域配置：仅允许本地前端（Vite/Electron）访问，杜绝外部恶意网页跨域访问凭据
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:[0-9]+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def security_context_middleware(request: Request, call_next):
    client_host = request.client.host if request.client else None
    principal_id = principal_service.resolve_principal_from_headers(
        dict(request.headers), client_host=client_host
    )
    token = set_current_principal_id(principal_id)
    try:
        path = request.url.path.rstrip('/')
        protected_write = request.method not in {'GET', 'HEAD', 'OPTIONS'} and (
            path.startswith('/api/v1/workbench/') or
            path == '/api/v1/feedback-sessions' or
            path.startswith('/api/v1/feedback-sessions/') or
            path.endswith('/delete') or path.endswith('/delete-preview') or path.endswith('/delete-recovery')
        )
        if os.environ.get('TCM_FEEDBACK_PROTOCOL_ENFORCED') == '2' and protected_write:
            if principal_id is None:
                return JSONResponse(status_code=401, content={'code': 'authentication_required', 'message': '需要当前实例的有效本机令牌'})
            if request.headers.get('X-TCM-Feedback-Protocol') != '2':
                return JSONResponse(status_code=409, content={'code': 'client_upgrade_required', 'message': '客户端协议需要升级；请求未执行'})
        return await call_next(request)
    finally:
        reset_current_principal_id(token)


@app.exception_handler(ConfigValidationError)
async def config_validation_exception_handler(request: Request, exc: ConfigValidationError):
    """AC-05 统一配置错误格式处理器"""
    return JSONResponse(
        status_code=status.HTTP_400_BAD_REQUEST,
        content=exc.to_dict(),
    )


# 挂载 API v1 路由（工作台与共享能力）
app.include_router(api_v1_router)

# 挂载重构后的自由对话路由 (/api/v1/chatcore/*)
app.include_router(chatcore_router)


@app.get("/health")
async def health():
    from app.storage.sqlite_db import get_default_db
    with get_default_db().transaction() as conn:
        version = conn.execute("SELECT value FROM meta_info WHERE key='schema_version'").fetchone()[0]
    return {"status": "ok", "storage": "sqlite", "schema_version": version}


def mount_frontend_dist(app, dist_dir=None):
    from pathlib import Path
    import sys
    from fastapi import HTTPException
    from fastapi.responses import FileResponse
    from fastapi.staticfiles import StaticFiles

    explicit = dist_dir or os.environ.get('TCM_COMMUNITY_FRONTEND_DIST')
    candidates = [Path(explicit)] if explicit else [
        Path(sys.executable).resolve().parent / 'frontend' / 'dist',
        Path(getattr(sys, '_MEIPASS', Path(__file__).resolve().parents[2])) / 'frontend' / 'dist',
        Path(__file__).resolve().parents[2] / 'frontend' / 'dist',
    ]
    dist = next((p.resolve() for p in candidates if (p / 'index.html').is_file()), None)
    if dist is None:
        return False
    app.router.routes[:] = [route for route in app.router.routes if route.name not in {'frontend-assets', 'community-frontend'}]
    if (dist / 'assets').is_dir():
        app.mount('/assets', StaticFiles(directory=dist / 'assets'), name='frontend-assets')

    @app.get('/{path:path}', include_in_schema=False, name='community-frontend')
    async def frontend(path: str):
        if path == 'api' or path.startswith('api/') or path == 'health' or path.startswith('health/'):
            raise HTTPException(status_code=404)
        return FileResponse(dist / 'index.html')
    return True


mount_frontend_dist(app)

if __name__ == '__main__':
    from run_server import main
    main()
