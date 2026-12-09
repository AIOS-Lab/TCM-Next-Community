"""Process-local FIFO replay cache for explicit draft restoration."""

import copy
import threading
from collections import OrderedDict
from typing import Any, Dict, Optional, Tuple


# 显式恢复的幂等命令缓存：模块级、不挂会话（会话在恢复成功前才创建）。
# 桶值：command_id -> {"payload_hash": str, "body": dict}；FIFO 淘汰，命中不刷新顺序。
_RESTORE_COMMAND_CACHE: Dict[Tuple[str, str], "OrderedDict[str, Dict[str, Any]]"] = {}
_RESTORE_CACHE_GUARD = threading.Lock()  # 普通 Lock，非 RLock（锁序 draft_lock → GUARD）
_RESTORE_CACHE_CAP = 50


def _restore_cache_lookup(
    profile_id: str, episode_id: str, command_id: str
) -> Optional[Dict[str, Any]]:
    """读缓存；只持锁到本次读结束，命中不刷新顺序（FIFO）。"""
    with _RESTORE_CACHE_GUARD:
        bucket = _RESTORE_COMMAND_CACHE.get((profile_id, episode_id))
        return copy.deepcopy(bucket[command_id]) if bucket and command_id in bucket else None


def _restore_cache_store(
    profile_id: str,
    episode_id: str,
    command_id: str,
    payload_hash: str,
    body: Dict[str, Any],
) -> None:
    """写缓存并淘汰最旧；桶容量恒 <= _RESTORE_CACHE_CAP。"""
    with _RESTORE_CACHE_GUARD:
        bucket = _RESTORE_COMMAND_CACHE.setdefault((profile_id, episode_id), OrderedDict())
        # 水合后的 session 与响应草稿共享嵌套对象；缓存必须保留独立原始快照。
        bucket[command_id] = {"payload_hash": payload_hash, "body": copy.deepcopy(body)}
        while len(bucket) > _RESTORE_CACHE_CAP:
            bucket.popitem(last=False)
