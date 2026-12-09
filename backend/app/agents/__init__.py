"""agents 模块公共导出

导出 ILLMClient 抽象、ProviderAdapter 真实适配、StubLLMClient 确定性桩、
三个 Agent 执行函数、Provider 连接测试，以及按配置选择真实 Provider 或 Stub 的工厂函数。
"""

from app.agents.stub_llm_client import (
    StubLLMClient,
    stub_llm_client,
)
from app.agents.llm_client import (
    ILLMClient,
    LLMProviderError,
    LLMResult,
    ProviderErrorCategory,
)
from app.agents.provider_adapter import (
    ProviderAdapter,
    test_provider_connection,
)
from app.agents.agent_runtime import (
    run_ui_agent,
    run_reasoning_agent,
    run_review_agent,
)


def make_llm_client(
    provider_name: str = "deepseek", *, use_stub: bool = False, transport=None,
    override_cfg=None,
) -> ILLMClient:
    """按配置选择真实 Provider 或 Stub 的工厂函数。

    - use_stub=True：返回确定性 StubLLMClient（契约回归基线，供测试用）。
    - 否则返回真实 ProviderAdapter；transport 仅用于契约层测试注入，生产不传。
    """
    if use_stub:
        return StubLLMClient()
    return ProviderAdapter(provider_name=provider_name, transport=transport, override_cfg=override_cfg)


__all__ = [
    "StubLLMClient",
    "stub_llm_client",
    "ILLMClient",
    "LLMProviderError",
    "LLMResult",
    "ProviderErrorCategory",
    "ProviderAdapter",
    "test_provider_connection",
    "run_ui_agent",
    "run_reasoning_agent",
    "run_review_agent",
    "make_llm_client",
]
