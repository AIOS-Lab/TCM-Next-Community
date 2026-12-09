"""core.activity_registry

在飞业务活动登记：
- 维护重启前必须证明当前没有正在调用模型 / 审验 / 伴生推演的作业（SPEC §10）。
- 进程内计数，不持久化；重启后天然清零。
"""

import threading
from contextlib import contextmanager
from typing import Iterator


class ActivityRegistry:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active: dict[str, int] = {}

    @contextmanager
    def track(self, kind: str) -> Iterator[None]:
        with self._lock:
            self._active[kind] = self._active.get(kind, 0) + 1
        try:
            yield
        finally:
            with self._lock:
                remaining = self._active.get(kind, 1) - 1
                if remaining > 0:
                    self._active[kind] = remaining
                else:
                    self._active.pop(kind, None)

    def is_busy(self) -> bool:
        with self._lock:
            return bool(self._active)

    def snapshot(self) -> dict[str, int]:
        with self._lock:
            return dict(self._active)


activity_registry = ActivityRegistry()
