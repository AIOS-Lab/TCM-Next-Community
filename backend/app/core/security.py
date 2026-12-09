"""core.security

可信主体与会话认证上下文：
- 严格遵循 SPEC R1.7 §7.1.2 与实施计划 §17 (S2-1)。
- 服务端稳定 principal_id 注入：本机回环 + 显式会话令牌，拒绝用 OV 账户或 CORS 冒充。
- 无主体时通过 principal_id_reader 返回 None，上游安全 fail-closed 抛 503 dependency_unready。
- 支持 ContextVar 请求上下文注入与独立单元测试覆盖。
"""

import contextvars
import hashlib
import hmac
import os
import secrets
import time
from typing import Dict, Optional, Tuple

_current_principal_id: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "current_principal_id", default=None
)

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost", "testclient"})


def is_loopback_host(client_host: Optional[str]) -> bool:
    """严格判定是否为本机回环来源。

    `None` 表示 ASGI scope 未提供客户端地址（unix socket、异常代理等），
    不能证明是本机直连，必须按不可信处理——这正是原来被误当作回环的漏洞。
    """
    return isinstance(client_host, str) and client_host in _LOOPBACK_HOSTS



def get_current_principal_id() -> Optional[str]:
    """读取当前请求或执行上下文中的可信主体标识。

    作为 principal_id_reader 注入 FeedbackSessionManager 等核心模块。
    未绑定有效主体时返回 None，促使业务 fail-closed 阻断。
    """
    return _current_principal_id.get()


def set_current_principal_id(principal_id: Optional[str]) -> contextvars.Token:
    """在当前上下文中显式设置可信主体（用于中间件、测试或后台任务）。"""
    return _current_principal_id.set(principal_id)


def reset_current_principal_id(token: contextvars.Token) -> None:
    """重置上下文中的主体标识。"""
    _current_principal_id.reset(token)


class PrincipalService:
    """可信主体与会话令牌管理器（单例）"""

    def __init__(self):
        self._secret = secrets.token_bytes(32)
        # token_hash -> (principal_id, created_at, expires_at)
        # 令牌仅存活于本进程：进程重启后旧令牌自动失效，客户端必须重新申领。
        self._tokens: Dict[str, Tuple[str, int, int]] = {}

    def _hash_token(self, token: str) -> str:
        return hmac.new(self._secret, token.encode("utf-8"), hashlib.sha256).hexdigest()

    def issue_token(
        self,
        principal_id: str,
        ttl_seconds: int = 86400 * 30,
    ) -> str:
        """为指定主体签发显式会话令牌"""
        raw_token = f"tcm-token-{secrets.token_hex(24)}"
        now = int(time.time())
        token_hash = self._hash_token(raw_token)
        self._tokens[token_hash] = (principal_id, now, now + ttl_seconds)
        return raw_token

    def revoke_token(self, token: str) -> bool:
        """撤销指定令牌"""
        token_hash = self._hash_token(token)
        return self._tokens.pop(token_hash, None) is not None

    def validate_token(self, token: str) -> Optional[str]:
        """校验令牌有效性，返回绑定的 principal_id（无效或过期返回 None）"""
        if not token or not isinstance(token, str):
            return None
        token_hash = self._hash_token(token)
        record = self._tokens.get(token_hash)
        if not record:
            return None
        principal_id, _, expires_at = record
        if int(time.time()) > expires_at:
            self._tokens.pop(token_hash, None)
            return None
        return principal_id

    def resolve_principal_from_headers(
        self,
        headers: Dict[str, str],
        client_host: Optional[str] = None,
    ) -> Optional[str]:
        """从请求头与客户端来源解析可信主体。

        规则：
        1. 必须来自本机回环地址（127.0.0.1、::1、localhost、testclient）；
           地址缺失（None）一律视为不可信，不做猜测。
        2. 显式提供 X-TCM-Principal-Token 或 Authorization: Bearer <token> 且校验成功。
        3. 回环请求未提供令牌也不自动推测默认主体，严格返回 None（fail-closed）。
        """
        # 1. 回环检查（防止局域网、公网或缺失来源冒领本地主体）
        if not is_loopback_host(client_host):
            return None

        # 2. 提取并校验显式令牌
        token = headers.get("x-tcm-principal-token") or headers.get("X-TCM-Principal-Token")
        if not token:
            auth_header = headers.get("authorization") or headers.get("Authorization")
            if auth_header and auth_header.startswith("Bearer "):
                token = auth_header[7:].strip()

        if token:
            return self.validate_token(token)

        return None


principal_service = PrincipalService()
