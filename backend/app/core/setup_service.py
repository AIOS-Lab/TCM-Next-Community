"""core.setup_service

首次使用与系统向导状态机：
- 严格遵循《2026-10-30-端侧参照样品字段级SPEC》§11.1 / §15 的 sample_setup.v1 规范。
- 5 大步骤：
  1. orientation: 系统介绍、安全定位与知情免责声明
  2. dependencies: 底层依赖核验（Sidecar, OpenViking, FTS, 处方中成药知识资产）
  3. models: 供应商与模型参数配置 (BYOK)
  4. authorization: 商业版授权卡密激活或开源社区版试用
  5. capabilities: 四层能力确认与就绪概览
- 规则：
  - 进度持久化于 `data/setup-state.json`，原子落盘。
  - 真实校验防欺骗：complete 时真实核验系统健康探针与配置状态；依赖未就绪不得自报 complete。
  - 支持 skip（如开源版跳过授权）、reopen（重新配置）与 complete。
  - next_step 自动指向首个待处理或阻塞步骤，全部处理完后为 None。
"""

import copy
import json
import os
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional, Tuple
from pydantic import BaseModel, ConfigDict, Field

from app.core.config_manager import PROJECT_ROOT, ConfigValidationError, config_manager
from app.core.model_routes import create_operation_snapshot
from app.core.authorization_service import authorization_service
from app.core.health_probe import probe_components
from app.write_lock import serialized_write

SETUP_SCHEMA_VERSION = "sample_setup.v1"
STATE_FILE_SCHEMA = "sample_setup_state.v1"

StepId = Literal["orientation", "dependencies", "models", "authorization", "capabilities"]
StepStatus = Literal["pending", "complete", "skipped", "blocked"]
StepAction = Literal["complete", "skip", "reopen"]

STEPS_ORDER: List[StepId] = ["orientation", "dependencies", "models", "authorization", "capabilities"]


class SetupStepModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: StepId
    status: StepStatus


class SetupViewModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal["sample_setup.v1"] = "sample_setup.v1"
    version: int = Field(..., ge=1)
    steps: List[SetupStepModel]
    next_step: Optional[StepId]
    ready_features: List[Literal["analysis", "knowledge", "cpm", "longitudinal"]]
    repair_reasons: List[str]


class SetupError(Exception):
    def __init__(self, message: str, code: str = "setup_error", status_code: int = 400):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


class SetupService:
    def __init__(self, state_file: Optional[Path] = None):
        self._state_file = state_file or (PROJECT_ROOT / "data" / "setup-state.json")
        self._version: int = 1
        self._step_statuses: Dict[StepId, StepStatus] = {step: "pending" for step in STEPS_ORDER}
        self._load_state()

    def _load_state(self) -> None:
        if not self._state_file.exists():
            return
        try:
            raw = json.loads(self._state_file.read_text(encoding="utf-8"))
            if raw.get("schema_version") == STATE_FILE_SCHEMA:
                self._version = int(raw.get("version", 1))
                saved_steps = raw.get("steps", {})
                for step in STEPS_ORDER:
                    if step in saved_steps and saved_steps[step] in ("pending", "complete", "skipped", "blocked"):
                        self._step_statuses[step] = saved_steps[step]
        except Exception:
            # 读取损坏时保持初始默认状态，不抛异常挂死
            pass

    def _atomic_save(self) -> None:
        self._state_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._state_file.with_name(f"{self._state_file.name}.tmp_{uuid.uuid4().hex[:8]}")
        payload = {
            "schema_version": STATE_FILE_SCHEMA,
            "version": self._version,
            "steps": self._step_statuses,
            "updated_at": int(time.time() * 1000),
        }
        content = json.dumps(payload, ensure_ascii=False, indent=2)
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self._state_file)

    def _evaluate_step_reality(self, step_id: StepId) -> Tuple[bool, Optional[str]]:
        """真实验证步骤是否具备完成条件，杜绝虚假自报 complete"""
        comps = probe_components()

        if step_id == "orientation":
            # 介绍页无硬性依赖条件
            return True, None

        if step_id == "dependencies":
            # SPEC §8：检查服务本身与 OV health；ready 独立展示，不把知识资产等同启动谓词。
            if comps.get("sidecar", {}).get("status") != "ready":
                return False, "sidecar_unready"
            if comps.get("ov_health", {}).get("status") != "ready":
                return False, "ov_health_unready"
            return True, None

        if step_id == "models":
            # 必须至少有一个供应商配置了非占位有效 API Key
            providers = comps.get("providers", {})
            if providers.get("status") != "ready":
                return False, "no_configured_provider"
            cfg = config_manager.config
            try:
                snapshot = create_operation_snapshot(
                    cfg, runtime_revision=None, prompt_bundle_version="setup-check"
                )
            except ConfigValidationError:
                return False, "model_route_unconfigured"
            for route in snapshot.routes.values():
                provider = snapshot.connections[route.provider_id]
                if not provider.enabled or not route.model_name or not provider.api_base.strip():
                    return False, "model_route_unconfigured"
                if not provider.api_key.strip() or provider.api_key.startswith("REPLACE_"):
                    return False, "model_route_unconfigured"
            return True, None

        if step_id == "authorization":
            # 授权页允许开源版用户跳过（skip），如果要标记 complete，必须处于 test_loaded 状态
            caps = authorization_service.get_capabilities()
            if caps.authorization.state != "test_loaded":
                return False, "authorization_not_active"
            return True, None

        if step_id == "capabilities":
            # 成功读取能力投影即可确认；不要求全部功能 ready 或授权齐全。
            authorization_service.get_capabilities()
            return True, None

        return True, None

    def get_setup_view(self) -> SetupViewModel:
        """获取当前向导视图，综合真实环境输出 ready_features 与 repair_reasons"""
        comps = probe_components()
        repair_reasons: List[str] = []

        # 收集组件异常原因
        for name, info in comps.items():
            # Missing provider credentials are an initial setup step.
            if name == "providers" and info.get("status") == "missing":
                continue
            if info.get("status") not in ("ready", "optional"):
                code = info.get("reason_code") or f"{name}_{info.get('status')}"
                if code not in repair_reasons:
                    repair_reasons.append(code)

        # 四层能力中已 ready 的特征
        caps = authorization_service.get_capabilities(
            sidecar_online=comps.get("sidecar", {}).get("status") == "ready",
            ov_ready=comps.get("ov_ready", {}).get("status") == "ready",
            fts_ready=comps.get("fts", {}).get("status") == "ready",
            cpm_ready=comps.get("cpm", {}).get("status") == "ready",
            safety_loaded=comps.get("safety", {}).get("status") == "ready",
        )
        ready_features: List[Literal["analysis", "knowledge", "cpm", "longitudinal"]] = [
            f.feature_id for f in caps.features if f.available
        ]

        steps_models: List[SetupStepModel] = []
        next_step: Optional[StepId] = None

        for step in STEPS_ORDER:
            status = self._step_statuses[step]
            # 已完成进度不因运行故障回退；故障通过 repair_reasons 与实时能力表达。
            steps_models.append(SetupStepModel(id=step, status=status))
            if next_step is None and status in ("pending", "blocked"):
                next_step = step

        return SetupViewModel(
            schema_version="sample_setup.v1",
            version=self._version,
            steps=steps_models,
            next_step=next_step,
            ready_features=ready_features,
            repair_reasons=repair_reasons,
        )

    @serialized_write
    def update_step(
        self,
        command_id: str,
        expected_version: int,
        step_id: StepId,
        action: StepAction,
    ) -> SetupViewModel:
        """更新向导步骤状态（带版本与业务完整性前置校验）"""
        if step_id not in STEPS_ORDER:
            raise SetupError(f"未知的向导步骤: {step_id}", "validation_failed", 422)

        if expected_version != self._version:
            raise SetupError(
                f"向导版本冲突：期望版本 [{expected_version}] 与当前版本 [{self._version}] 不一致",
                "version_conflict",
                409,
            )

        before_version = self._version
        before_steps = copy.deepcopy(self._step_statuses)
        if action == "complete":
            ok, reason = self._evaluate_step_reality(step_id)
            if not ok:
                # 失败请求不得修改版本、内存进度或持久状态。
                raise SetupError(f"步骤 [{step_id}] 不满足完成条件: {reason}", "setup_prerequisite_unmet", 409)
            self._step_statuses[step_id] = "complete"

        elif action == "skip":
            if step_id in ("dependencies", "models"):
                # 核心依赖和模型若跳过，标注为 skipped
                self._step_statuses[step_id] = "skipped"
            else:
                self._step_statuses[step_id] = "skipped"

        elif action == "reopen":
            self._step_statuses[step_id] = "pending"

        else:
            raise SetupError(f"非法的向导动作: {action}", "validation_failed", 422)

        self._version += 1
        try:
            self._atomic_save()
        except Exception as exc:
            self._version = before_version
            self._step_statuses = before_steps
            raise SetupError("向导状态保存失败，内存已回退", "persistence_failed", 503) from exc
        return self.get_setup_view()


setup_service = SetupService()
