"""core.safe_logging

全局日志脱敏过滤器与隐私安全防护：
- 严格遵循 SPEC R1.7 §11.1 / §13 与项目医学合规铁律：
  1. 患者身份信息 (PHI)：手机号、身份证号等 100% 物理隔离与抹除。
  2. 敏感凭据安全：大模型 API Key (sk-*)、Authorization: Bearer 令牌、password 等脱敏。
- 实现标准 logging.Filter，无缝介入 Python logging 管道。
"""

import logging
import re
from typing import Any, Tuple

# 正则表达式
_PHONE_PATTERN = re.compile(r"(?<!\d)(1[3-9]\d)(\d{4})(\d{4})(?!\d)")
_ID_CARD_PATTERN = re.compile(r"(?<!\d)(\d{6})(\d{8})(\d{3}[\dXx])(?!\d)")
_BEARER_PATTERN = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9_\-\.]{8,}\b")
_SK_PATTERN = re.compile(r"\bsk-[A-Za-z0-9_\-]{8,}\b")
_KEY_VAL_PATTERN = re.compile(r'(?i)(["\']?(?:api[_-]?key|password|token|secret)["\']?\s*[:=]\s*["\'])([^"\']+)(["\'])')


def sanitize_log_text(text: str) -> str:
    """对任意文本内容执行全套敏感信息脱敏"""
    if not isinstance(text, str):
        return text

    # 1. 手机号脱敏: 138****1234
    res = _PHONE_PATTERN.sub(r"\1****\3", text)

    # 2. 身份证号脱敏: 110101********1234
    res = _ID_CARD_PATTERN.sub(r"\1********\3", res)

    # 3. Bearer 令牌脱敏
    res = _BEARER_PATTERN.sub("Bearer [REDACTED]", res)

    # 4. sk- 密钥脱敏
    res = _SK_PATTERN.sub("sk-[REDACTED]", res)

    # 5. key=value 敏感字段脱敏
    res = _KEY_VAL_PATTERN.sub(r"\1******\3", res)

    return res


def sanitize_log_arg(arg: Any) -> Any:
    """递归脱敏日志参数对象（dict, list, str, tuple 等）"""
    if isinstance(arg, str):
        return sanitize_log_text(arg)
    if isinstance(arg, dict):
        cleaned = {}
        for k, v in arg.items():
            lowered = str(k).lower()
            if any(t in lowered for t in ("api_key", "password", "token", "secret")):
                cleaned[k] = "******"
            else:
                cleaned[k] = sanitize_log_arg(v)
        return cleaned
    if isinstance(arg, list):
        return [sanitize_log_arg(item) for item in arg]
    if isinstance(arg, tuple):
        return tuple(sanitize_log_arg(item) for item in arg)
    return arg


class SafeRedactingFilter(logging.Filter):
    """全局日志脱敏过滤器"""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = sanitize_log_text(record.msg)
        elif record.msg:
            record.msg = sanitize_log_arg(record.msg)

        if record.args:
            if isinstance(record.args, dict):
                record.args = sanitize_log_arg(record.args)
            elif isinstance(record.args, (list, tuple)):
                record.args = tuple(sanitize_log_arg(a) for a in record.args)

        # 异常堆栈在 formatter 阶段才展开，必须提前清洗并丢弃原 exc_info。
        if record.exc_info:
            record.exc_text = sanitize_log_text(logging.Formatter().formatException(record.exc_info))
            record.exc_info = None
        if record.exc_text:
            record.exc_text = sanitize_log_text(record.exc_text)
        if record.stack_info:
            record.stack_info = sanitize_log_text(record.stack_info)
        return True


def install_safe_logging() -> None:
    """安装全局安全日志脱敏过滤器到 root logger 及其全部 handlers"""
    root_logger = logging.getLogger()
    flt = SafeRedactingFilter()

    # 避免重复安装
    if not any(isinstance(f, SafeRedactingFilter) for f in root_logger.filters):
        root_logger.addFilter(flt)

    for handler in root_logger.handlers:
        if not any(isinstance(f, SafeRedactingFilter) for f in handler.filters):
            handler.addFilter(flt)
