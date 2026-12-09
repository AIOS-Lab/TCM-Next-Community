"""agents.llm_client

LLM 客户端抽象契约 (ILLMClient)：
- 统一模型选择（chat / reasoner 两类用途）。
- 结构化响应：要求模型返回 JSON 并经 Pydantic 严格校验后放行。
- 超时与 provider 错误分类（连接/超时、认证、限流、响应格式非法）。
- usage 元数据与 invocation_id 透传。
- 不得输出或持久化任何模型私有思考链（chain-of-thought）。

本模块为零外部依赖的纯契约层，仅依赖 pydantic 与标准库。
"""

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, Optional, Type

from pydantic import BaseModel


class ProviderErrorCategory(str, Enum):
    """Provider 错误分类（绝不使用笼统异常）。"""

    CONNECTION = "connection"              # 连接被拒 / 网络不可达
    TIMEOUT = "timeout"                    # 请求或读取超时
    AUTH = "auth"                          # 认证失败（如密钥无效 / 权限不足）
    RATE_LIMIT = "rate_limit"              # 触发限流（HTTP 429）
    MALFORMED_RESPONSE = "malformed_response"  # 响应格式非法 / 结构化校验失败
    UNKNOWN = "unknown"                    # 其他未预期错误


class LLMProviderError(Exception):
    """分类化的 Provider 调用异常。

    任何 Provider 失败都必须归为此类并带 category，便于上层做差异化处理，
    绝不以笼统 Exception 抛出。raw_excerpt 仅用于离线排障，严禁包含思考链或密钥。
    """

    def __init__(
        self,
        message: str,
        category: ProviderErrorCategory,
        *,
        status_code: Optional[int] = None,
        provider: Optional[str] = None,
        raw_excerpt: Optional[str] = None,
    ):
        self.category = category
        self.status_code = status_code
        self.provider = provider
        self.raw_excerpt = raw_excerpt
        super().__init__(message)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "error_type": "llm_provider_error",
            "category": self.category.value,
            "status_code": self.status_code,
            "provider": self.provider,
            "message": str(self),
        }


@dataclass
class LLMResult:
    """一次结构化调用的受控产物。

    注意：raw_content 仅保留模型最终结构化文本；任何中间思考链
    均不得进入本对象，亦不得写入日志或持久化字段。
    """

    data: BaseModel
    model: str
    invocation_id: str
    usage: Dict[str, int] = field(default_factory=dict)
    raw_content: Optional[str] = None


class ILLMClient(ABC):
    """LLM 客户端抽象接口。"""

    @abstractmethod
    def complete(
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
        """发起一次结构化补全。

        - system_prompt / user_prompt：六层上下文渲染后的提示文本。
        - response_model：用于严格校验返回 JSON 的 Pydantic 模型；
          校验失败必须抛出 LLMProviderError(MALFORMED_RESPONSE) 而非放行自由文本。
        - model_kind：'chat' 或 'reasoner'，由实现映射到具体模型名（模型选择职责）。
        - invocation_id：透传全局调用标识。
        - 成功返回 LLMResult；任何失败按类别抛出 LLMProviderError。
        """
        raise NotImplementedError
