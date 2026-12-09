"""core.process_ownership

进程所有权记录与监督器租约：
- 严格遵循《2026-10-30-端侧参照样品字段级SPEC》§10 与 §15.7 第 6 条。
- 唯一 supervisor 记录 `{instance_id,service,pid,parent_pid,creation_time,executable,argv_hash,config_revision}`；
  PID、创建时间、可执行文件任一不符即 `process_not_owned`，绝不按端口杀陌生进程。
- 监督器以租约文件 + 心跳证明存活；租约过期视为 supervisor 缺席，维护重启必须 409。
- 该模块同时被 Sidecar（写入/校验）与启动器脚本（监督器）复用，是两侧唯一协议来源。
"""

import ctypes
import hashlib
import json
import os
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

RECORD_SCHEMA = "sample_process_record.v1"
LEASE_SCHEMA = "sample_supervisor_lease.v1"
SERVICES = ("sidecar", "openviking", "frontend")


class OwnershipError(Exception):
    def __init__(self, message: str, code: str = "process_not_owned", status_code: int = 409):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


def _atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp_{uuid.uuid4().hex[:8]}")
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def _read_json(path: Path) -> Optional[Dict[str, Any]]:
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def argv_hash(argv: List[str]) -> str:
    return hashlib.sha256("\x1f".join(argv).encode("utf-8")).hexdigest()


def _process_identity_windows(pid: int) -> Optional[Tuple[int, str]]:
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return None
    try:
        creation = ctypes.c_ulonglong(0)
        exited = ctypes.c_ulonglong(0)
        kernel = ctypes.c_ulonglong(0)
        user = ctypes.c_ulonglong(0)
        if not kernel32.GetProcessTimes(handle, ctypes.byref(creation), ctypes.byref(exited),
                                        ctypes.byref(kernel), ctypes.byref(user)):
            return None
        size = ctypes.c_ulong(32768)
        buffer = ctypes.create_unicode_buffer(size.value)
        if not kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
            return None
        return int(creation.value), str(buffer.value)
    finally:
        kernel32.CloseHandle(handle)


def _process_identity_posix(pid: int) -> Optional[Tuple[int, str]]:
    proc = Path(f"/proc/{pid}")
    try:
        stat = (proc / "stat").read_text(encoding="utf-8")
        # 第 22 个字段为 starttime（开机后时钟滴答），转换为稳定的创建时间标识
        fields = stat.rsplit(")", 1)[1].split()
        start_ticks = int(fields[19])
        exe = os.readlink(proc / "exe")
        return start_ticks, exe
    except (OSError, IndexError, ValueError):
        return None


def process_identity(pid: int) -> Optional[Tuple[int, str]]:
    if pid <= 0:
        return None
    try:
        if sys.platform == "win32":
            return _process_identity_windows(pid)
        return _process_identity_posix(pid)
    except (OSError, ValueError):
        return None


def record_service(root: Path, service: str, pid: int, argv: List[str],
                   config_revision: Optional[str]) -> Dict[str, Any]:
    if service not in SERVICES:
        raise ValueError(f"未知服务: {service}")
    identity = process_identity(pid)
    if identity is None:
        raise OwnershipError(f"无法证明 {service} 进程 {pid} 的身份", "process_not_owned", 409)
    creation_time, executable = identity
    record = {
        "schema_version": RECORD_SCHEMA,
        "instance_id": str(uuid.uuid4()),
        "service": service,
        "pid": int(pid),
        "parent_pid": os.getpid(),
        "creation_time": creation_time,
        "executable": executable,
        "argv_hash": argv_hash(argv),
        "config_revision": config_revision,
        "recorded_at": int(time.time() * 1000),
    }
    _atomic_write_json(root / f"{service}.json", record)
    return record


def read_service_record(root: Path, service: str) -> Optional[Dict[str, Any]]:
    return _read_json(root / f"{service}.json")


def verify_service_owned(root: Path, service: str) -> Dict[str, Any]:
    record = read_service_record(root, service)
    if not record or record.get("schema_version") != RECORD_SCHEMA:
        raise OwnershipError(f"未找到 {service} 的自有进程记录", "process_not_owned", 409)
    identity = process_identity(int(record.get("pid", 0)))
    if identity is None:
        raise OwnershipError(f"{service} 进程已不存在，不能按旧记录回收", "process_not_owned", 409)
    if identity[0] != record.get("creation_time") or identity[1] != record.get("executable"):
        raise OwnershipError(f"{service} 的 PID/创建时间/可执行文件与记录不符", "process_not_owned", 409)
    return record


def clear_service_record(root: Path, service: str) -> None:
    try:
        (root / f"{service}.json").unlink()
    except FileNotFoundError:
        pass


# ---------------- 监督器租约 ----------------

def write_lease(root: Path, instance_id: str, pid: Optional[int] = None) -> None:
    _atomic_write_json(root / "supervisor.json", {
        "schema_version": LEASE_SCHEMA,
        "instance_id": instance_id,
        "pid": int(pid if pid is not None else os.getpid()),
        "heartbeat_at": int(time.time() * 1000),
    })


def read_lease(root: Path) -> Optional[Dict[str, Any]]:
    return _read_json(root / "supervisor.json")


def lease_is_fresh(root: Path, ttl_ms: int = 10000, now_ms: Optional[int] = None) -> bool:
    lease = read_lease(root)
    if not lease or lease.get("schema_version") != LEASE_SCHEMA:
        return False
    heartbeat = lease.get("heartbeat_at")
    if not isinstance(heartbeat, int):
        return False
    current = now_ms if now_ms is not None else int(time.time() * 1000)
    if current - heartbeat > ttl_ms:
        return False
    identity = process_identity(int(lease.get("pid", 0)))
    return identity is not None


def clear_lease(root: Path) -> None:
    try:
        (root / "supervisor.json").unlink()
    except FileNotFoundError:
        pass
