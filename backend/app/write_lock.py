"""Sidecar 写入协调：进程内 RLock + 单机跨进程文件锁。

背景（ENG-OP-014）：
- 旧实现只有 `threading.RLock`，只能串行同一进程内的线程；两个 Sidecar 实例
  （误启动、重启重叠、测试并行）会各自持有自己的锁，同一档案/病程的
  「读草稿 → 改 → 写回」仍可能后写覆盖前写。
- 本轮把锁扩展为「进程内 + 单机跨进程」两层：
  1. `SIDECAR_WRITE_LOCK` 仍是可重入线程锁，保证同进程递归调用不死锁；
  2. `_file_lock` 用操作系统文件锁（POSIX `fcntl.flock` / Windows `msvcrt.locking`）
     在单机范围内互斥，进程异常退出时由操作系统释放，不会留下永久死锁。

边界（诚实声明）：
- 这是**单机**互斥，不覆盖多主机共享同一 OpenViking 的部署；那种部署需要
  服务端 fencing token，属后续工作包。
- 锁文件只是互斥载体，不承载业务数据，也不替代 OpenViking 的写入校验。
- 锁路径可用 `TCM_WRITE_LOCK_PATH` 覆盖（测试使用独立临时文件，不污染仓内 data）。
"""

import os
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from threading import RLock

SIDECAR_WRITE_LOCK = RLock()
_PROFILE_LOCKS_GUARD = RLock()
_PROFILE_LOCKS: dict[str, RLock] = {}


@contextmanager
def profile_lock(profile_id: str | None):
    """Per-profile reentrant lock for profile-scoped reads without blocking behind unrelated profile deletion."""
    if not profile_id:
        yield
        return
    with _PROFILE_LOCKS_GUARD:
        lock = _PROFILE_LOCKS.get(profile_id)
        if lock is None:
            lock = RLock()
            _PROFILE_LOCKS[profile_id] = lock
    with lock:
        yield

_DEFAULT_LOCK_PATH = Path(__file__).resolve().parents[3] / "data" / "run" / "sidecar-write.lock"
_LOCK_TIMEOUT_SECONDS = float(os.environ.get("TCM_WRITE_LOCK_TIMEOUT") or 30)
_local = threading.local()


def lock_path() -> Path:
    override = os.environ.get("TCM_WRITE_LOCK_PATH")
    return Path(override) if override else _DEFAULT_LOCK_PATH


def _depth() -> int:
    return int(getattr(_local, "depth", 0))


def _set_depth(value: int) -> None:
    _local.depth = value


def _acquire_os_lock(handle) -> None:
    """在单机范围内获取排它文件锁；失败抛出 OSError。"""
    if os.name == "nt":
        import msvcrt

        deadline = time.monotonic() + _LOCK_TIMEOUT_SECONDS
        while True:
            try:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                return
            except OSError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("写入锁等待超时（跨进程）") from None
                time.sleep(0.02)
    else:
        import fcntl

        deadline = time.monotonic() + _LOCK_TIMEOUT_SECONDS
        while True:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                return
            except OSError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("写入锁等待超时（跨进程）") from None
                time.sleep(0.02)


def _release_os_lock(handle) -> None:
    try:
        if os.name == "nt":
            import msvcrt

            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    except OSError:
        # 进程退出/句柄失效时释放失败不影响正确性：操作系统会回收锁。
        pass


@contextmanager
def cross_process_lock():
    """单机跨进程互斥；同线程可重入。"""
    if _depth() > 0:
        _set_depth(_depth() + 1)
        try:
            yield
        finally:
            _set_depth(_depth() - 1)
        return
    path = lock_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(path, "a+b")
    try:
        handle.seek(0, os.SEEK_END)
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
        _acquire_os_lock(handle)
        _set_depth(1)
        try:
            yield
        finally:
            _set_depth(0)
            _release_os_lock(handle)
    finally:
        handle.close()


def serialized_write(method):
    """进程内 + 单机跨进程串行化装饰器。"""

    def locked(*args, **kwargs):
        with SIDECAR_WRITE_LOCK, cross_process_lock():
            return method(*args, **kwargs)

    locked.__name__ = getattr(method, "__name__", "locked")
    locked.__doc__ = getattr(method, "__doc__", None)
    locked.__wrapped__ = method
    return locked
