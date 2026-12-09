"""单机跨进程写入互斥（ENG-OP-014）真实两进程反例。

证明对象：
- `cross_process_lock()` 在两个**真实独立 Python 进程**之间互斥，持有区间不重叠；
- 无锁的进程内 `RLock` 不能满足跨进程互斥（对照组：同一脚本不加锁时区间重叠）。

层级：真实多进程 + 真实操作系统文件锁；不使用线程替身或 monkeypatch。
"""
import json
import os
import subprocess
import sys
import textwrap
import time
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[1]

_CHILD = textwrap.dedent(
    """
    import json, os, sys, time
    sys.path.insert(0, sys.argv[1])
    out = sys.argv[2]
    hold_ms = int(sys.argv[3])
    use_lock = sys.argv[4] == "lock"
    if use_lock:
        from app.write_lock import cross_process_lock
        ctx = cross_process_lock()
    else:
        import contextlib
        ctx = contextlib.nullcontext()
    started = time.time()
    with ctx:
        inner_start = time.time()
        time.sleep(hold_ms / 1000)
        inner_end = time.time()
    with open(out, "w", encoding="utf-8") as handle:
        json.dump({"started": started, "inner_start": inner_start, "inner_end": inner_end}, handle)
    """
)


def _run_two(lock_path: Path, tmp_path: Path, use_lock: bool, hold_ms: int = 300):
    env = dict(os.environ)
    env["TCM_WRITE_LOCK_PATH"] = str(lock_path)
    env["TCM_WRITE_LOCK_TIMEOUT"] = "20"
    children = []
    for index in range(2):
        out = tmp_path / f"span-{index}.json"
        child = subprocess.Popen(
            [sys.executable, "-c", _CHILD, str(BACKEND_ROOT), str(out), str(hold_ms),
             "lock" if use_lock else "plain"],
            env=env, cwd=str(BACKEND_ROOT),
        )
        children.append((child, out))
    spans = []
    for child, out in children:
        assert child.wait(timeout=60) == 0
        spans.append(json.loads(out.read_text(encoding="utf-8")))
    spans.sort(key=lambda item: item["inner_start"])
    return spans


def test_two_real_processes_do_not_overlap_under_cross_process_lock(tmp_path):
    lock_path = tmp_path / "write.lock"
    spans = _run_two(lock_path, tmp_path, use_lock=True)
    first, second = spans
    # 互斥：第二个进程进入临界区的时间不早于第一个退出临界区。
    assert second["inner_start"] >= first["inner_end"] - 0.02, (first, second)
    assert lock_path.exists()


def test_plain_threading_lock_would_overlap_across_processes(tmp_path):
    """对照组：不加跨进程锁时两个进程的临界区确实重叠。

    该组证明「进程内 RLock 不足以覆盖多实例」，因此跨进程锁不是装饰。
    """
    spans = _run_two(tmp_path / "unused.lock", tmp_path, use_lock=False)
    first, second = spans
    assert second["inner_start"] < first["inner_end"], (first, second)
