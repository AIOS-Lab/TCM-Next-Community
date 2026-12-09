"""core.maintenance_supervisor

受控维护重启的监督器消费端：
- 严格遵循 SPEC §10 与 §15.7 第 6 条：Sidecar 只写固定动作请求，监督器消费并执行，
  不接受任意命令、可执行路径或按端口杀陌生进程。
- 请求先原子领取（requests → processing），再按状态机推进作业：
  `queued → prechecked → stopping → starting → verifying → completed/failed`。
- 进程所有权三要素（PID / 创建时间 / 可执行文件）任一不符即 `process_not_owned`，不重启。
- 监督器以租约心跳证明存活；租约过期时 Sidecar 必须拒绝新请求。
- 本模块与启动器共用同一协议；控制器（真实进程启停）由启动器注入，便于离线反例测试。
"""

import json
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, Optional

from app.core.maintenance_job_engine import MaintenanceJobEngine
from app.core.process_ownership import (
    OwnershipError,
    SERVICES,
    clear_service_record,
    read_service_record,
    verify_service_owned,
    write_lease,
)


class SupervisorController:
    """真实进程控制器接口；启动器负责实现。"""

    def stop_service(self, service: str) -> None:  # pragma: no cover - 接口声明
        raise NotImplementedError

    def start_service(self, service: str) -> None:  # pragma: no cover
        raise NotImplementedError

    def is_ready(self, service: str) -> bool:  # pragma: no cover
        raise NotImplementedError


class MaintenanceSupervisor:
    def __init__(
        self,
        root_dir: Path,
        controller: SupervisorController,
        *,
        instance_id: Optional[str] = None,
        interval_ms: int = 500,
        ready_timeout_ms: int = 30000,
        lease_ttl_ms: int = 10000,
    ):
        self.root_dir = Path(root_dir)
        self.run_dir = self.root_dir / "run"
        self.requests_dir = self.run_dir / "control" / "requests"
        self.processing_dir = self.run_dir / "control" / "processing"
        self.results_dir = self.run_dir / "control" / "results"
        self.controller = controller
        self.instance_id = instance_id or str(uuid.uuid4())
        self.interval_ms = interval_ms
        self.ready_timeout_ms = ready_timeout_ms
        self.lease_ttl_ms = lease_ttl_ms
        self.jobs = MaintenanceJobEngine(root_dir=self.root_dir)
        self._stop_event = threading.Event()
        for directory in (self.run_dir, self.requests_dir, self.processing_dir, self.results_dir):
            directory.mkdir(parents=True, exist_ok=True)

    # ---------------- 生命周期 ----------------

    def start(self) -> None:
        write_lease(self.run_dir, self.instance_id, os.getpid())

    def stop(self) -> None:
        self._stop_event.set()

    def run_forever(self) -> None:
        self.start()
        try:
            while not self._stop_event.is_set():
                write_lease(self.run_dir, self.instance_id, os.getpid())
                self.tick()
                self._stop_event.wait(self.interval_ms / 1000.0)
        finally:
            from app.core.process_ownership import clear_lease

            clear_lease(self.run_dir)

    # ---------------- 请求消费 ----------------

    def tick(self) -> None:
        for request_file in sorted(self.requests_dir.glob("*.json")):
            claimed = self._claim(request_file)
            if claimed is None:
                continue
            request, claimed_path = claimed
            try:
                self._execute(request)
            finally:
                result = {"command_id": request.get("command_id"), "handled_at": int(time.time() * 1000)}
                self.results_dir.mkdir(parents=True, exist_ok=True)
                (self.results_dir / claimed_path.name).write_text(
                    json.dumps(result, ensure_ascii=False), encoding="utf-8")
                try:
                    claimed_path.unlink()
                except FileNotFoundError:
                    pass

    def _claim(self, request_file: Path):
        try:
            payload = json.loads(request_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(payload, dict):
            return None
        if payload.get("action") not in ("restart_sidecar", "restart_openviking"):
            return None
        if payload.get("target") not in SERVICES:
            return None
        target = self.processing_dir / request_file.name
        try:
            os.replace(request_file, target)
        except OSError:
            return None
        return payload, target

    # ---------------- 执行 ----------------

    def _job_id(self, command_id: str) -> str:
        return f"job_restart_{command_id}"

    def _fail(self, job_id: str, code: str, message: str) -> None:
        try:
            self.jobs.update_job_state(job_id, "failed", code,
                                       error={"code": code, "message": message})
        except Exception:  # noqa: BLE001 - 监督器不得因作业记录缺失而卡死队列
            pass

    def _execute(self, request: Dict[str, Any]) -> None:
        command_id = str(request.get("command_id") or "")
        target = str(request.get("target") or "")
        job_id = self._job_id(command_id)
        service = "openviking" if target == "openviking" else "sidecar"

        try:
            self.jobs.update_job_state(job_id, "prechecked", "ownership_verified")
            verify_service_owned(self.run_dir, service)
        except OwnershipError as exc:
            self._fail(job_id, exc.code, str(exc))
            return
        except Exception as exc:  # noqa: BLE001
            self._fail(job_id, "ownership_check_failed", str(exc))
            return

        try:
            self.jobs.update_job_state(job_id, "stopping", "stop_requested")
            self.controller.stop_service(service)
            clear_service_record(self.run_dir, service)

            self.jobs.update_job_state(job_id, "starting", "start_requested")
            self.controller.start_service(service)

            self.jobs.update_job_state(job_id, "verifying", "readiness_checking")
            deadline = time.monotonic() + self.ready_timeout_ms / 1000.0
            while time.monotonic() < deadline:
                if self.controller.is_ready(service):
                    self.jobs.update_job_state(job_id, "completed", "readiness_verified")
                    return
                time.sleep(0.5)
            self._fail(job_id, "restart_timeout", f"{service} 在限定时间内未就绪")
        except Exception as exc:  # noqa: BLE001
            self._fail(job_id, "restart_failed", str(exc))

    # ---------------- 启动时恢复 ----------------

    def recover_stale(self, max_age_ms: int = 120000) -> None:
        """崩溃恢复：把无主 processing 请求按超时判定失败，不重复执行。"""
        now_ms = int(time.time() * 1000)
        for processed in self.processing_dir.glob("*.json"):
            try:
                age = now_ms - int(processed.stat().st_mtime * 1000)
            except OSError:
                continue
            if age < max_age_ms:
                continue
            try:
                payload = json.loads(processed.read_text(encoding="utf-8"))
                command_id = str(payload.get("command_id") or "")
            except (OSError, ValueError):
                command_id = ""
            if command_id:
                self._fail(self._job_id(command_id), "request_abandoned",
                           "监督器崩溃后请求未被完成，需重新发起")
            try:
                processed.unlink()
            except FileNotFoundError:
                pass
