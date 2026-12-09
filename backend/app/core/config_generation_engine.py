"""core.config_generation_engine

双代配置存储与不可变运行清单引擎：
- 严格遵循《2026-10-30-端侧参照样品字段级SPEC》§5.2、§5.3、§11.1、§15。
- 唯一事实源：项目根下 `data/config/`，已由 .gitignore 隔离，不改动 `config/app_config.json` 模板。
- 物理布局：
  - 代目录：`data/config/generations/{revision}/`
    - `public.json`: 非敏感公共配置（凭据一律为占位符）
    - `local.json`: 敏感凭据（api_key 等）
    - `manifest.json`: sample_config_manifest.v1
  - 保存指针：`data/config/current.json` (指向 saved_revision，含单调递增 version)
  - 运行态指针：`data/config/runtime.json` (指向 runtime_revision 及 component_revisions)
  - 不可变运行清单：`data/config/runtime-manifests/{runtime_revision}.json` (供 freeze/command 原 ref 读取)
- 原子性：写 .tmp -> fsync -> os.replace，全流程受 `@serialized_write` 单进程写锁保护。
- 组件代：由该代公共配置 + 凭据哈希确定性推导（uuid5），内容不变则代号不变；
  探针结果只有绑定到同一 models 代才算“已验证”。
- 启动恢复：指针与清单结构、代内 hash 全部复核通过后，把运行代配置合入 `config_manager`；
  任一复核失败进入 `startup_mode="repair"`，绝不猜值、绝不部分生效。
- 生效边界：模型侧（providers/agents）在 apply 时切换；openviking/ov_service 变更只写清单并标
  `pending_restart`，下一次进程启动按指针整轮恢复才生效。
- 溯源字段：`prompt_bundle_id` / `review_policy_sha256` / `knowledge_config_revision`
  全部来自真实文件，缺失即视为运行清单不完整，不写占位值。
"""

import os
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from app.core.config_manager import CONFIG_FILE_DEFAULT, PROJECT_ROOT, config_manager
from app.core.prompt_bundle import set_active_prompt_pair
from ._config_generation.contract import ConfigGenerationError, _require_uuid, _deep_patch, _strip_secret_keys, CURRENT_POINTER_SCHEMA, RUNTIME_POINTER_SCHEMA, GENERATION_MANIFEST_SCHEMA, RUNTIME_MANIFEST_SCHEMA, _HOT_SECTIONS, _RESTART_SECTIONS, _ALLOWED_PATCH_SECTIONS, _KNOWLEDGE_ASSETS
from ._config_generation.storage import StorageMixin
from ._config_generation.provenance import ProvenanceMixin
from ._config_generation.startup import StartupMixin
from ._config_generation.commands import CommandsMixin
from ._config_generation.runtime import RuntimeMixin
from ._config_generation.views import ViewsMixin


class ConfigGenerationEngine(StorageMixin, ProvenanceMixin, StartupMixin, CommandsMixin, RuntimeMixin, ViewsMixin):
    def __init__(
        self,
        root_dir: Optional[Path] = None,
        *,
        runtime_applier: Optional[Callable[[Dict[str, Any]], Any]] = None,
        prompt_pair_applier: Optional[Callable[[Any], None]] = None,
    ):
        self.root_dir = root_dir or (Path(os.environ.get("TCM_COMMUNITY_DATA_DIR", PROJECT_ROOT / "data")) / "config")
        self.generations_dir = self.root_dir / "generations"
        self.manifests_dir = self.root_dir / "runtime-manifests"
        self.command_responses_dir = self.root_dir / "command-responses"
        self.current_pointer_file = self.root_dir / "current.json"
        self.runtime_pointer_file = self.root_dir / "runtime.json"
        # 运行时代理：生产注入 config_manager.apply_runtime_config；测试可不注入以完全隔离
        self._runtime_applier = runtime_applier
        self._prompt_pair_applier = prompt_pair_applier

        self._startup_mode: str = "normal"
        self._startup_errors: List[Dict[str, Any]] = []
        self._ensure_initialized()

    @property
    def _config_file_default(self) -> Path:
        # Resolve on the facade at use time, including test monkeypatches.
        return CONFIG_FILE_DEFAULT


config_generation_engine = ConfigGenerationEngine(
    runtime_applier=config_manager.apply_runtime_config,
    prompt_pair_applier=set_active_prompt_pair,
)
