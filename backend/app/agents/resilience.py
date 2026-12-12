"""Bounded provider retries and cooperative cancellation."""
from app.agents.llm_client import ProviderErrorCategory
from app.core.config_manager import config_manager


class AgentCancelledError(Exception):
    """The caller cancelled this operation."""


def check_cancelled(cancel_event=None, is_cancelled=None):
    if ((cancel_event is not None and cancel_event.is_set())
            or (is_cancelled is not None and is_cancelled())):
        raise AgentCancelledError("Agent operation cancelled")


def retry_limit(category=None):
    if category == ProviderErrorCategory.MALFORMED_RESPONSE:
        return min(1, retry_limit())
    return max(0, min(2, int(getattr(config_manager.config.agents, "max_retries", 2))))


RETRYABLE = {ProviderErrorCategory.CONNECTION, ProviderErrorCategory.TIMEOUT,
             ProviderErrorCategory.MALFORMED_RESPONSE}
