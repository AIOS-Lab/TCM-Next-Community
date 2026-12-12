"""agents.provider_adapter

真实 Provider 适配器 (ProviderAdapter)：
- 从 config_manager 读取供应商配置（api_base / api_key / model_chat / model_reasoner），绝不硬编码。
- 实现 OpenAI 兼容的 chat completions 调用（DeepSeek 兼容 OpenAI 协议）。
- 模型输出 JSON 经 Pydantic 严格校验后返回；校验失败即报错，绝不放行自由文本。
- 绝不把模型私有思考链（chain-of-thought）写入持久化字段或日志。
- 日志 / 排障信息中绝不输出完整 API key（仅保留掩码）。
- 不新增第三方 SDK 依赖，使用项目已有的 httpx。
"""

import json
import uuid
from typing import Any, Dict, Optional, Type

import httpx
from pydantic import BaseModel, ValidationError

from app.agents.llm_client import (
    ILLMClient,
    LLMProviderError,
    LLMResult,
    ProviderErrorCategory,
)
from app.core.config_manager import config_manager
from app.agents.resilience import AgentCancelledError, check_cancelled, retry_limit, RETRYABLE


def _mask_key(api_key: str) -> str:
    """日志安全：仅保留前缀与末 4 位，绝不输出完整密钥。"""
    if not api_key:
        return "<empty>"
    if len(api_key) <= 8:
        return "<redacted>"
    return f"{api_key[:4]}...{api_key[-4:]}"


def _extract_json(content: str) -> str:
    """从模型文本中稳妥提取 JSON 主体。

    去除可能的 markdown 代码围栏；截取首个 { 到末个 }。绝不触碰思考链，
    因调用方传入的 content 仅为模型最终答复内容。
    """
    text = (content or "").strip()
    if text.startswith("```"):
        parts = text.split("```", 2)
        if len(parts) >= 2:
            text = parts[1]
        if text.lower().startswith("json"):
            text = text[4:]
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end != -1 and end > start:
        text = text[start:end + 1]
    return text.strip()


class _PingModel(BaseModel):
    """连接探测用最小结构化模型。"""

    pong: bool = True


class ProviderAdapter(ILLMClient):
    """OpenAI 兼容 Provider 适配器（默认对接 DeepSeek）。"""

    def __init__(
        self,
        provider_name: str = "deepseek",
        transport=None,
        override_cfg: Optional[Dict[str, Any]] = None,
    ):
        if override_cfg:
            self.provider_name = provider_name
            self.api_base = str(override_cfg.get("api_base", "")).rstrip("/")
            self.api_key = str(override_cfg.get("api_key", ""))
            self.model_chat = str(override_cfg.get("model_chat", ""))
            self.model_reasoner = str(override_cfg.get("model_reasoner", self.model_chat))
            self.model_name = override_cfg.get("model_name")
            self.reasoning_effort = override_cfg.get("reasoning_effort")
            self.timeout_ms = override_cfg.get("timeout_ms")
            self._transport = transport
            self._masked_key = _mask_key(self.api_key)
        else:
            cfg = config_manager.config.providers.get(provider_name)
            if cfg is None:
                raise LLMProviderError(
                    f"未配置供应商 [{provider_name}]", ProviderErrorCategory.UNKNOWN, provider=provider_name
                )
            self.provider_name = provider_name
            self.api_base = cfg.api_base.rstrip("/")
            self.api_key = cfg.api_key
            self.model_chat = cfg.model_chat
            self.model_reasoner = cfg.model_reasoner
            self.model_name = None
            self.timeout_ms = None
            # 推理档位由配置驱动（缺省 None = 不发送该字段，保持旧请求体形状不变）
            self.reasoning_effort = getattr(cfg, "reasoning_effort", None)
            self._transport = transport
            self._masked_key = _mask_key(cfg.api_key)

    def _model_for(self, model_kind: str) -> str:
        if self.model_name:
            return str(self.model_name)
        if model_kind == "reasoner":
            return self.model_reasoner
        return self.model_chat

    def _default_timeout_s(self) -> float:
        ms = self.timeout_ms or getattr(config_manager.config.agents, "timeout_ms", 60000)
        return float(ms) / 1000.0

    @property
    def max_retries(self):
        return retry_limit()

    def complete(self, system_prompt, user_prompt, *, cancel_event=None,
                 is_cancelled=None, **kwargs):
        cancel_event = cancel_event if cancel_event is not None else getattr(self, "cancel_event", None)
        is_cancelled = is_cancelled if is_cancelled is not None else getattr(self, "is_cancelled", None)
        malformed_retries = 0
        retry_prompt = user_prompt
        for attempt in range(self.max_retries + 1):
            check_cancelled(cancel_event, is_cancelled)
            try:
                result = self._complete_once(system_prompt, retry_prompt, **kwargs)
            except LLMProviderError as exc:
                check_cancelled(cancel_event, is_cancelled)
                if exc.category not in RETRYABLE or attempt >= self.max_retries:
                    raise
                if exc.category == ProviderErrorCategory.MALFORMED_RESPONSE:
                    if malformed_retries >= retry_limit(exc.category):
                        raise
                    malformed_retries += 1
                    cause = exc.__cause__
                    summary = "Return a valid JSON object matching the output schema."
                    if isinstance(cause, ValidationError):
                        summary = "; ".join(
                            f"{'.'.join(map(str, error['loc'])) or '$'}: {error['type']}"
                            for error in cause.errors(include_input=False, include_url=False)[:8]
                        )[:1000]
                    retry_prompt = user_prompt + "\n\nCorrect the previous response's schema errors and return the complete JSON object:\n" + summary
            else:
                check_cancelled(cancel_event, is_cancelled)
                return result

    def _client(self, timeout: float) -> httpx.Client:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        if self._transport is not None:
            return httpx.Client(timeout=timeout, headers=headers, transport=self._transport)
        return httpx.Client(timeout=timeout, headers=headers)

    def _complete_once(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        response_model: Type[BaseModel],
        model_kind: str = "chat",
        invocation_id: Optional[str] = None,
        timeout: Optional[float] = None,
        temperature: float = 0.0,
    ) -> LLMResult:
        model = self._model_for(model_kind)
        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ]
        # reasoner 模型不支持 response_format 与 temperature，按协议条件省略
        payload: Dict[str, Any] = {"model": model, "messages": messages}
        if model_kind != "reasoner":
            payload["response_format"] = {"type": "json_object"}
            payload["temperature"] = temperature
        # 推理档位透传（配置驱动）；未配置则完全不出现该键
        if self.reasoning_effort:
            payload["reasoning_effort"] = self.reasoning_effort

        url = f"{self.api_base}/chat/completions"
        try:
            with self._client(timeout if timeout is not None else self._default_timeout_s()) as client:
                res = client.post(url, json=payload)
        except httpx.TimeoutException as e:
            raise LLMProviderError(
                f"请求超时: {e}", ProviderErrorCategory.TIMEOUT, provider=self.provider_name
            ) from e
        except httpx.ConnectError as e:
            raise LLMProviderError(
                f"连接被拒绝: {e}", ProviderErrorCategory.CONNECTION, provider=self.provider_name
            ) from e
        except httpx.TransportError as e:
            raise LLMProviderError(
                f"传输错误: {e}", ProviderErrorCategory.CONNECTION, provider=self.provider_name
            ) from e
        except Exception as e:
            raise LLMProviderError(
                f"未知调用错误: {e}", ProviderErrorCategory.UNKNOWN, provider=self.provider_name
            ) from e

        self._raise_for_status(res)

        try:
            body = res.json()
        except Exception:
            raise LLMProviderError(
                "响应体非合法 JSON", ProviderErrorCategory.MALFORMED_RESPONSE,
                provider=self.provider_name, status_code=res.status_code,
            )

        # 仅提取最终内容；reasoning_content（私有思考链）一律丢弃，不落库不日志
        content: Optional[str] = None
        usage: Dict[str, int] = {}
        try:
            message = body["choices"][0]["message"]
            content = message.get("content")
            usage = body.get("usage", {}) or {}
        except (KeyError, IndexError, TypeError) as e:
            raise LLMProviderError(
                f"响应结构缺失关键字段: {e}", ProviderErrorCategory.MALFORMED_RESPONSE,
                provider=self.provider_name, status_code=res.status_code,
            )

        if not content or not content.strip():
            raise LLMProviderError(
                "模型返回为空内容", ProviderErrorCategory.MALFORMED_RESPONSE,
                provider=self.provider_name, status_code=res.status_code,
            )

        # Pydantic 严格校验：失败即抛错，绝不放行自由文本
        try:
            parsed = response_model.model_validate_json(_extract_json(content))
        except ValidationError as e:
            raise LLMProviderError(
                "模型输出未通过结构化校验", ProviderErrorCategory.MALFORMED_RESPONSE,
                provider=self.provider_name, status_code=res.status_code,
            ) from e

        return LLMResult(
            data=parsed, model=model, invocation_id=invocation_id or "",
            usage=usage, raw_content=content,
        )

    def warmup_prefix(
        self,
        system_prompt: str,
        *,
        model_kind: str = "chat",
        max_tokens: int = 16,
        timeout: float = 15.0,
    ) -> Dict[str, Any]:
        """轻量前缀缓存预热：复用完全一致的 system 前缀，输出上限 max_tokens=16，异常静默返回。"""
        import time

        t0 = time.perf_counter()
        model = self._model_for(model_kind)
        payload: Dict[str, Any] = {
            "model": model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": "ok"},
            ],
            "max_tokens": max(10, int(max_tokens)),
        }
        if model_kind != "reasoner":
            payload["temperature"] = 0.0
        if self.reasoning_effort:
            payload["reasoning_effort"] = self.reasoning_effort

        url = f"{self.api_base}/chat/completions"
        try:
            with self._client(timeout) as client:
                res = client.post(url, json=payload)
            latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
            if res.status_code >= 400:
                return {"ok": False, "model": model, "status_code": res.status_code, "latency_ms": latency_ms}
            body = res.json()
            usage = body.get("usage", {}) or {}
            return {"ok": True, "model": model, "latency_ms": latency_ms, "usage": usage}
        except Exception as exc:  # noqa: BLE001
            latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
            return {"ok": False, "model": model, "error": type(exc).__name__, "latency_ms": latency_ms}

    def _raise_for_status(self, res: httpx.Response) -> None:
        if res.status_code < 400:
            return
        if res.status_code in (401, 403):
            raise LLMProviderError(
                f"认证失败 (HTTP {res.status_code})", ProviderErrorCategory.AUTH,
                provider=self.provider_name, status_code=res.status_code,
            )
        if res.status_code == 429:
            raise LLMProviderError(
                "请求被限流 (HTTP 429)", ProviderErrorCategory.RATE_LIMIT,
                provider=self.provider_name, status_code=res.status_code,
            )
        raise LLMProviderError(
            f"HTTP {res.status_code} 请求失败", ProviderErrorCategory.UNKNOWN,
            provider=self.provider_name, status_code=res.status_code,
        )


def test_provider_connection(
    provider_name: str = "deepseek",
    override_config: Optional[Dict[str, Any]] = None,
    *,
    transport=None,
) -> Dict[str, Any]:
    """供设置页使用的结构化连接测试。绝不抛裸异常。

    返回：{ok, provider, model, model_chat, model_reasoner, latency_ms, usage, error_category, reason}
    """
    import time
    start_time = time.perf_counter()
    try:
        adapter = ProviderAdapter(
            provider_name=provider_name,
            transport=transport,
            override_cfg=override_config,
        )
    except LLMProviderError as e:
        latency_ms = int((time.perf_counter() - start_time) * 1000)
        return {
            "ok": False,
            "provider": provider_name,
            "error_category": e.category.value,
            "latency_ms": latency_ms,
            "reason": str(e),
            "model_chat": None,
            "model_reasoner": None,
        }

    try:
        probe = adapter.complete(
            system_prompt="你是连接测试助手。",
            user_prompt='请只返回 JSON：{"pong": true}',
            response_model=_PingModel,
            model_kind="chat",
            invocation_id=f"ping-{uuid.uuid4().hex[:8]}",
            timeout=15.0,
        )
        latency_ms = int((time.perf_counter() - start_time) * 1000)
        return {
            "ok": True,
            "provider": provider_name,
            "model": probe.model,
            "model_chat": adapter.model_chat,
            "model_reasoner": adapter.model_reasoner,
            "latency_ms": latency_ms,
            "usage": probe.usage,
            "reason": "连接与结构化返回正常",
        }
    except LLMProviderError as e:
        latency_ms = int((time.perf_counter() - start_time) * 1000)
        return {
            "ok": False,
            "provider": provider_name,
            "error_category": e.category.value,
            "latency_ms": latency_ms,
            "reason": str(e),
            "model_chat": adapter.model_chat,
            "model_reasoner": adapter.model_reasoner,
        }
    except Exception as e:
        latency_ms = int((time.perf_counter() - start_time) * 1000)
        return {
            "ok": False,
            "provider": provider_name,
            "error_category": "unknown",
            "latency_ms": latency_ms,
            "reason": f"未预期错误: {e}",
            "model_chat": adapter.model_chat,
            "model_reasoner": adapter.model_reasoner,
        }
