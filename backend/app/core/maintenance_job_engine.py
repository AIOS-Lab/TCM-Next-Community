"""core.maintenance_job_engine

受控维护重启作业引擎：
- 严格遵循《2026-10-30-端侧参照样品字段级SPEC》§10、§11.3、§15。
- 仅实现 `restart` 类型作业（`backup_export`/`backup_import` 随 §1.3 F5 冻结）。
- 状态机：`queued -> prechecked -> stopping -> starting -> verifying -> completed / failed / cancelled`。
- 控制请求：Sidecar 不自杀，写入 `data/run/control/requests/{command_id}.json`：
  `{command_id, action, target, requested_at, config_revision, requester_pid}`。
- 所有权校验：强制 `confirmation == "RESTART-OWNED-SERVICE"`。
- 作业持久化于 `data/jobs/{job_id}.json`，支持单例与独立测试目录隔离。
"""

import copy
import json
import os
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional, Tuple
from pydantic import BaseModel, ConfigDict, Field

from app.core.config_generation_engine import config_generation_engine
from app.core.config_manager import PROJECT_ROOT, config_manager
from app.core.health_probe import current_data_revision
from app.write_lock import serialized_write

JOB_SCHEMA_VERSION = "sample_job.v1"
CONFIRMATION_TOKEN = "RESTART-OWNED-SERVICE"

JobState = Literal[
    "queued",
    "prechecked",
    "stopping",
    "starting",
    "validating",
    "staging",
    "verifying",
    "committing",
    "completed",
    "cancelled",
    "failed",
    "recovering",
    "rolled_back",
]


class JobViewModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    schema_version: Literal["sample_job.v1"] = "sample_job.v1"
    job_id: str
    version: int = Field(..., ge=1)
    type: Literal["restart"] = "restart"
    state: JobState
    checkpoint: str
    object_counts: Dict[str, int] = Field(default_factory=dict)
    done_count: int = 0
    conflicts: List[Dict[str, Any]] = Field(default_factory=list)
    download_ref: Optional[str] = None
    last_error: Optional[Dict[str, Any]] = None
    data_revision: int = 0


class MaintenanceJobError(Exception):
    def __init__(self, message: str, code: str = "maintenance_error", status_code: int = 400):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


class MaintenanceJobEngine:
    def __init__(self, root_dir: Optional[Path] = None):
        self.root_dir = root_dir or (PROJECT_ROOT / "data")
        self.jobs_dir = self.root_dir / "jobs"
        self.control_dir = self.root_dir / "run" / "control" / "requests"
        self._ensure_dirs()

    def _require_supervisor(self) -> None:
        """监督器必须存活且持有新鲜租约；确认字符串不能替代存活证明。"""
        from app.core.process_ownership import lease_is_fresh

        ttl = 10000
        try:
            ttl = int(config_manager.config.engineering_thresholds.get(
                "supervisor_lease_ttl_ms", 10000))
        except Exception:  # noqa: BLE001
            ttl = 10000
        if not lease_is_fresh(self.root_dir / "run", ttl_ms=ttl):
            raise MaintenanceJobError(
                "监督器缺席或心跳过期，拒绝发出无法被核验执行的维护请求",
                "supervisor_unavailable", 409,
            )

    def _ensure_dirs(self) -> None:
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self.control_dir.mkdir(parents=True, exist_ok=True)

    def _atomic_write_json(self, target_file: Path, data: Any) -> None:
        target_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = target_file.with_name(f"{target_file.name}.tmp_{uuid.uuid4().hex[:8]}")
        content = json.dumps(data, ensure_ascii=False, indent=2)
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, target_file)

    def _read_job(self, job_id: str) -> Optional[Dict[str, Any]]:
        if not isinstance(job_id, str) or not job_id or any(c not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-" for c in job_id):
            raise MaintenanceJobError("作业标识非法", "validation_failed", 422)
        target = self.jobs_dir / f"{job_id}.json"
        if not target.exists():
            return None
        try:
            return json.loads(target.read_text(encoding="utf-8"))
        except Exception:
            return None

    def get_job_view(self, job_id: str) -> Optional[JobViewModel]:
        raw = self._read_job(job_id)
        if not raw:
            return None
        return JobViewModel.model_validate(raw)

    @serialized_write
    def create_restart_job(
        self,
        command_id: str,
        target: Literal["sidecar", "openviking"],
        confirmation: str,
        *,
        is_busy: bool = False,
    ) -> JobViewModel:
        """创建受控维护重启作业"""
        try:
            uuid.UUID(command_id)
        except (ValueError, TypeError, AttributeError) as exc:
            raise MaintenanceJobError("command_id 必须为 UUID", "validation_failed", 422) from exc
        # 确认字符串只表达操作意愿，绝不构成进程所有权或监督器存活证明。
        # 当前启动器没有实现控制请求消费协议，禁止写可被未来进程误消费的请求。
        if confirmation != CONFIRMATION_TOKEN:
            raise MaintenanceJobError(
                f"维护重启必须提供合法的确认码: {CONFIRMATION_TOKEN}",
                "validation_failed",
                422,
            )

        # 2. 目标服务合法性校验
        if target not in ("sidecar", "openviking"):
            raise MaintenanceJobError(
                f"非法的重启目标服务: {target}，仅支持 sidecar 或 openviking",
                "validation_failed",
                422,
            )

        # 3. 忙碌态前门：若当前正在处理长推演或有活动会话正在调用模型，拒绝重启
        if is_busy:
            raise MaintenanceJobError("系统正在执行业务或推演，当前不可维护重启", "service_busy", 409)

        # 4. 幂等检查：同 command_id 重试直接返回已有作业
        existing_id = f"job_restart_{command_id}"
        existing = self.get_job_view(existing_id)
        if existing is not None:
            return existing

        self._require_supervisor()

        runtime_ptr = config_generation_engine.get_runtime_pointer() or {}
        runtime_rev = runtime_ptr.get("runtime_revision") or "unspecified"
        action = f"restart_{target}"
        now_ms = int(time.time() * 1000)

        # 5. 写入控制文件供外部 supervisor 消费 (SPEC §10)
        control_payload = {
            "command_id": command_id,
            "action": action,
            "target": target,
            "requested_at": now_ms,
            "config_revision": runtime_rev,
            "requester_pid": os.getpid(),
        }
        control_file = self.control_dir / f"{command_id}.json"
        self._atomic_write_json(control_file, control_payload)

        # 6. 生成初始作业持久记录
        job_data = {
            "schema_version": JOB_SCHEMA_VERSION,
            "job_id": existing_id,
            "version": 1,
            "type": "restart",
            "state": "queued",
            "checkpoint": "control_request_written",
            "object_counts": {},
            "done_count": 0,
            "conflicts": [],
            "download_ref": None,
            "last_error": None,
            "data_revision": current_data_revision(),
        }
        self._atomic_write_json(self.jobs_dir / f"{existing_id}.json", job_data)
        return JobViewModel.model_validate(job_data)

    @serialized_write
    def update_job_state(
        self,
        job_id: str,
        new_state: JobState,
        checkpoint: str,
        error: Optional[Dict[str, Any]] = None,
    ) -> JobViewModel:
        raw = self._read_job(job_id)
        if not raw:
            raise MaintenanceJobError(f"未找到维护作业: {job_id}", "not_found", 404)

        allowed = {
            "queued": {"prechecked", "failed", "cancelled"},
            "prechecked": {"stopping", "failed", "cancelled"},
            "stopping": {"starting", "failed"},
            "starting": {"verifying", "failed"},
            "verifying": {"completed", "failed"},
            "completed": set(), "failed": set(), "cancelled": set(),
        }
        if new_state not in allowed.get(raw.get("state"), set()):
            raise MaintenanceJobError("维护作业状态转移非法", "state_conflict", 409)
        raw["version"] = int(raw.get("version", 1)) + 1
        raw["state"] = new_state
        raw["checkpoint"] = checkpoint
        if error:
            raw["last_error"] = error
        self._atomic_write_json(self.jobs_dir / f"{job_id}.json", raw)
        return JobViewModel.model_validate(raw)


maintenance_job_engine = MaintenanceJobEngine()
