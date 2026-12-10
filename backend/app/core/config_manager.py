"""core.config_manager

配置加载与校验管理器：
- 严格遵循 SPEC AC-05：配置错误时准确报出文件、字段和具体原因，绝不静默采用默认值。
- 支持内存配置热更新与版本追踪（SPEC AC-06）。
- 统一使用明文存储，不搞过度工程。
"""

import copy
import json
import os
import re
from pathlib import Path
from typing import Any, Dict, Optional
from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator

from app.write_lock import serialized_write

def find_project_root() -> Path:
    """使用显式准备的项目沙箱，未配置时保持原有向上探测行为。

    TCM_PROJECT_ROOT 必须在导入前设置，且指向含配置和所需资源的完整项目根，
    不能仅指向空运行目录：调用方还会从该根读取提示词及知识资产。
    全应用验证还须显式设置沙箱内的 PROCESSED_COMMANDS_FILE 与 AGENT_CALLS_FILE；
    这两处独立路径不受本入口控制，因此本入口不代表全应用已完成隔离。
    """
    explicit_root = os.environ.get("TCM_PROJECT_ROOT")
    if explicit_root is not None:
        root = Path(explicit_root)
        if not root.is_absolute():
            raise ValueError("TCM_PROJECT_ROOT 必须为已准备项目根的绝对路径")
        root = root.resolve()
        if not root.is_dir():
            raise ValueError("TCM_PROJECT_ROOT 必须指向存在且包含 config/app_config.json 的项目根")
        return root

    curr = Path(__file__).resolve().parent
    for p in [curr] + list(curr.parents):
        if (p / "config" / "app_config.json").exists() or (p / "config" / "app_config.example.json").exists() or (p / "AGENTS.md").exists():
            return p
    return Path.cwd()

PROJECT_ROOT = find_project_root()
CONFIG_FILE_DEFAULT = PROJECT_ROOT / "config" / "app_config.json"


class ConfigValidationError(Exception):
    """配置格式或内容校验异常，指明文件、字段与原因"""
    def __init__(self, file_path: str, field_name: str, reason: str):
        self.file_path = str(file_path)
        self.field_name = field_name
        self.reason = reason
        super().__init__(f"配置校验失败 [{self.file_path}] 字段 [{self.field_name}]: {self.reason}")

    def to_dict(self) -> Dict[str, Any]:
        return {
            "error_type": "configuration_validation_failed",
            "file": self.file_path,
            "field": self.field_name,
            "reason": self.reason,
        }


class ServerConfig(BaseModel):
    host: str = Field(default="127.0.0.1", min_length=1)
    port: int = Field(default=18000, ge=1, le=65535)
    auto_open_browser: bool = True
    port_range: str = Field(default="18000-18010", min_length=3)


class OpenVikingConfig(BaseModel):
    """OpenViking 专属实例配置（A.1 纠偏：显式账户/用户与双命名空间）

    注意：`account`/`user` 是 HTTP 请求身份头来源，不能与 本地服务配置文件 的
    default_account/default_user 混同；dev 模式无请求头时会回退 default/default。
    """

    host: str = Field(..., min_length=1)
    port: int = Field(..., ge=1, le=65535)
    account: str = Field(..., min_length=1)
    user: str = Field(..., min_length=1)
    shared_namespace: str = Field(..., min_length=1, description="共享知识/表达资产命名空间")
    user_namespace: str = Field(..., min_length=1, description="单操作者档案病程命名空间")
    timeout_ms: int = Field(default=5000, ge=100)
    calibration_status: str = Field(default="uncalibrated")


_LOCAL_ID_PATTERN = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")


class ModelItem(BaseModel):
    name: str = Field(..., min_length=1)
    reasoning_effort: Optional[str] = None


class RouteConfig(BaseModel):
    provider_id: str = Field(..., pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    model_id: str = Field(..., pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    timeout_ms: int = Field(..., gt=0)


class ProviderItem(BaseModel):
    model_chat: Optional[str] = Field(default=None, min_length=1)
    model_reasoner: Optional[str] = Field(default=None, min_length=1)
    api_base: str = Field(..., min_length=1)
    api_key: str = Field(..., min_length=1)
    reasoning_effort: Optional[str] = Field(
        default=None,
        description=(
            "推理档位透传（可选）。仅当供应商网关支持时填写，例如 CPA 网关下的 "
            "'low'/'medium'/'high'；缺省为 None 表示不发送该字段，保持既有请求体形状不变。"
        ),
    )
    enabled: bool = True
    models: Dict[str, ModelItem] = Field(default_factory=dict)

    @field_validator("models")
    @classmethod
    def validate_model_ids(cls, value):
        for model_id in value:
            if not _LOCAL_ID_PATTERN.fullmatch(model_id):
                raise ValueError(f"模型 ID 非法: {model_id}")
        return value


class WeightsAndMeasures(BaseModel):
    liang_to_gram: float = Field(..., gt=0.0, allow_inf_nan=False)
    qian_to_gram: float = Field(..., gt=0.0, allow_inf_nan=False)
    standard: str = Field(..., min_length=1)


class UnitApplicability(BaseModel):
    herb: Optional[str] = None
    form: Optional[str] = None
    text_source: Optional[str] = None


class TraditionalUnitRule(BaseModel):
    unit: str = Field(..., min_length=1)
    grams_per_unit: float = Field(..., gt=0, allow_inf_nan=False)
    basis: str = Field(..., min_length=1)
    source: str = Field(..., min_length=1)
    rule_version: str = Field(..., min_length=1)
    applicability: UnitApplicability
    enabled: bool


class TraditionalUnits(BaseModel):
    default_action: str = Field(default="preserve_raw", pattern="^preserve_raw$")
    version: str = Field(default="v1", min_length=1)
    rules: list[TraditionalUnitRule] = Field(default_factory=list)


class PromptsConfig(BaseModel):
    substrate_file: Optional[str] = None
    bundle_file: Optional[str] = None
    packs_dir: str = "data/prompt_packs"
    active_pack: str = "community-standard"
    substrate_version: str = "v1"
    role_prompt_version: str = "v1"
    task_prompt_version: str = "v1"
    output_schema_version: str = "v1"
    fact_projection_version: str = "v1"


class StorageConfig(BaseModel):
    engine: str = "sqlite"
    data_dir: str = "./data"
    db_filename: str = "local.db"


class CloudConfig(BaseModel):
    enabled: bool = True
    telemetry_enabled: bool = True
    base_url: str = "https://tcm.prismos.org/api/v1"
    timeout_ms: int = Field(default=10000, gt=0)
    max_retries: int = Field(default=2, ge=0, le=2)
    retry_backoff_ms: int = Field(default=1500, ge=0)
    cache_ttl_seconds: int = Field(default=43200, ge=0)
    cache_dir: str = "./data/cloud_cache"

    @model_validator(mode="after")
    def environment_overrides(self):
        self.base_url = os.environ.get("TCM_COMMUNITY_CLOUD_BASE_URL", self.base_url).rstrip("/")
        override = os.environ.get("TCM_COMMUNITY_CLOUD_ENABLED")
        if override is not None:
            if override.lower() not in {"true", "false", "1", "0"}:
                raise ValueError("TCM_COMMUNITY_CLOUD_ENABLED must be true/false/1/0")
            self.enabled = override.lower() in {"true", "1"}
        return self


class CommunityConfig(BaseModel):
    max_profiles: int = Field(default=8, ge=1)


class KnowledgeConfig(BaseModel):
    demo_kb_dir: str = "data/demo_kb"
    custom_kb_dir: str = "data/custom_kb"


class AgentsConfig(BaseModel):
    """三 Agent 执行模式配置（Phase B）

    mode=stub：确定性 Stub，供离线回归；**其结果不得作为真实模型集成证据**。
    mode=provider：接入真实 Provider，作为真实纵切验收依据。
    """

    mode: str = Field(default="stub", pattern="^(stub|provider)$")
    max_retries: int = Field(default=2, ge=0)
    timeout_ms: int = Field(default=60000, gt=0)
    ui_provider: str = Field(default="deepseek")
    reasoning_provider: str = Field(default="deepseek")
    review_provider: str = Field(default="deepseek")
    routes: Optional[Dict[str, RouteConfig]] = None

    @field_validator("routes")
    @classmethod
    def validate_route_ids(cls, value):
        if value is not None and set(value) != {"intake", "reasoning", "review"}:
            raise ValueError("agents.routes 必须且只能包含 intake/reasoning/review")
        return value


class AppConfig(BaseModel):
    app_name: str = Field(default="TCM-Next Community", min_length=1)
    version: str = Field(default="0.1.0", min_length=1)
    server: ServerConfig = Field(default_factory=ServerConfig)
    openviking: Optional[OpenVikingConfig] = None
    edition: str = "community"
    storage: StorageConfig = Field(default_factory=StorageConfig)
    cloud: CloudConfig = Field(default_factory=CloudConfig)
    community: CommunityConfig = Field(default_factory=CommunityConfig)
    knowledge: KnowledgeConfig = Field(default_factory=KnowledgeConfig)
    providers: Dict[str, ProviderItem] = Field(default_factory=dict)
    agents: AgentsConfig = Field(default_factory=AgentsConfig)
    weights_and_measures: WeightsAndMeasures = Field(default_factory=lambda: WeightsAndMeasures(liang_to_gram=3.0, qian_to_gram=3.0, standard="shanghan_lun_standard_3g"))
    traditional_units: TraditionalUnits = Field(default_factory=TraditionalUnits)
    prompts: PromptsConfig = Field(default_factory=PromptsConfig)
    prompt_pair_id: Optional[str] = None
    engineering_thresholds: Dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_model_bindings(self):
        if self.agents.routes is None:
            for provider_id, provider in self.providers.items():
                if not provider.model_chat or not provider.model_reasoner:
                    raise ValueError(
                        f"legacy 配置 providers.{provider_id} 必须保留非空 model_chat/model_reasoner"
                    )
            return self
        for route_id, route in self.agents.routes.items():
            provider = self.providers.get(route.provider_id)
            if provider is None:
                raise ValueError(f"agents.routes.{route_id}.provider_id 指向不存在的供应商")
            if not provider.enabled:
                raise ValueError(f"agents.routes.{route_id}.provider_id 指向已禁用供应商")
            if route.model_id not in provider.models:
                raise ValueError(f"agents.routes.{route_id}.model_id 指向不存在的模型")
        return self


class ConfigManager:
    """系统配置单例管理器"""

    def __init__(self, config_path: Path = CONFIG_FILE_DEFAULT):
        self.config_path = config_path
        self._current_config: Optional[AppConfig] = None
        self._load_count = 0
        self.reload()

    @property
    def config(self) -> AppConfig:
        if self._current_config is None:
            self.reload()
        return self._current_config  # type: ignore

    def validate_raw_dict(self, data: Dict[str, Any], source_label: Optional[str] = None) -> AppConfig:
        """严格校验字典数据是否满足 AppConfig 规范"""
        label = source_label or str(self.config_path)

        # 检查空值：拒绝空字符串；null 交由 Pydantic 模型精确定裁。
        #
        # 2026-10-13 修正（设置中心保存链路实测暴露的真实缺陷）：
        # 原实现对任意层级的 null 一律拒绝（"字段值不能为 null"），导致 GET /system/config
        # 原样 PUT 回存必定 400 —— 因为 `providers.*.reasoning_effort` 是显式 Optional 字段，
        # 序列化后即为 null（语义为"不发送该字段"），属合法配置值。
        # 修正后：null 放行给 model_validate 裁定——Optional 字段允许 null；
        # 必填字段为 null 时仍由 Pydantic 如实报错（含精确字段路径与原因），错误上报契约不弱化。
        def _check_empty(d: Any, path: str = "") -> None:
            if isinstance(d, dict):
                for k, v in d.items():
                    sub_path = f"{path}.{k}" if path else k
                    if v is None:
                        continue
                    if isinstance(v, str) and not v.strip():
                        raise ConfigValidationError(label, sub_path, "字符串字段不能为空白字符")
                    _check_empty(v, sub_path)
            elif isinstance(d, list):
                for i, v in enumerate(d):
                    _check_empty(v, f"{path}[{i}]")

        _check_empty(data)

        if isinstance(data, dict) and isinstance(data.get("agents"), dict) and data["agents"].get("routes") is None:
            providers = data.get("providers")
            if isinstance(providers, dict):
                for provider_id, provider in providers.items():
                    if not isinstance(provider, dict):
                        continue
                    for field_name in ("model_chat", "model_reasoner"):
                        value = provider.get(field_name)
                        if not isinstance(value, str) or not value.strip():
                            raise ConfigValidationError(
                                label,
                                f"providers.{provider_id}.{field_name}",
                                "legacy 配置要求非空字符串",
                            )

        try:
            return AppConfig.model_validate(data)
        except ValidationError as e:
            # 提取第一个错误字段
            err = e.errors()[0]
            field_name = ".".join(str(x) for x in err.get("loc", []))
            reason = err.get("msg", "格式错误")
            raise ConfigValidationError(label, field_name, reason)

    def reload(self) -> AppConfig:
        """从磁盘加载并校验配置。

        支持可选的 `config/app_config.local.json` 本机覆盖层：
        - 基础 app_config.json 可安全提交，保留示例/默认配置；
        - local 文件存放 CPA API Key 等本机凭据，已由 .gitignore 排除；
        - 覆盖采用深度合并，local 只需写变更字段。
        """
        source = self.config_path
        if not source.exists():
            source = source.with_name("app_config.example.json")

        try:
            raw_data = json.loads(source.read_text(encoding="utf-8")) if source.exists() else {}
            local_path = self.config_path.with_name("app_config.local.json")
            if local_path.exists():
                local_data = json.loads(local_path.read_text(encoding="utf-8"))

                def _deep_merge(target: dict, source: dict) -> None:
                    for key, value in source.items():
                        if isinstance(value, dict) and isinstance(target.get(key), dict):
                            _deep_merge(target[key], value)
                        else:
                            target[key] = value

                _deep_merge(raw_data, local_data)
        except Exception as e:
            raise ConfigValidationError(str(self.config_path), "json_syntax", f"文件读取或 JSON 解析失败: {str(e)}")

        validated = self.validate_raw_dict(raw_data, str(self.config_path))
        self._current_config = validated
        self._load_count += 1
        return self._current_config

    @property
    def local_config_path(self) -> Path:
        return self.config_path.parent / "app_config.local.json"

    def apply_runtime_config(self, patch: Dict[str, Any], source_label: str = "runtime_manifest") -> "AppConfig":
        """把运行清单中的配置合入内存并原子切换（不写磁盘文件）。

        用于两条真实路径：
        1. `POST /system/config/apply` 生效已保存代；
        2. 进程启动时按 `data/config/runtime.json` 指针恢复上次运行配置。

        合并不合法的整轮拒绝（抛 ConfigValidationError），绝不先写一半内存再报错。
        `config/app_config.json` 只是首启模板，运行期以配置代为准。
        """
        base = self.config.model_dump(mode="python")

        def _deep_merge(target: dict, source: dict) -> None:
            for key, value in source.items():
                if isinstance(value, dict) and isinstance(target.get(key), dict):
                    _deep_merge(target[key], value)
                else:
                    target[key] = copy.deepcopy(value)

        _deep_merge(base, copy.deepcopy(patch))
        validated = self.validate_raw_dict(base, source_label)
        self._current_config = validated
        self._load_count += 1
        return validated

    @serialized_write
    def update_config(self, patch: Dict[str, Any]) -> AppConfig:
        """部分更新配置（带强类型严格校验与凭据安全隔离）。

        安全保证：
        - 真实敏感凭据（如 api_key）绝不写回被 Git 跟踪的 app_config.json；
        - app_config.json 始终保留安全的占位符；
        - 本机真实凭据仅持久化到受 .gitignore 保护的 app_config.local.json 中。
        """
        current_dict = self.config.model_dump()
        # 深度合并
        def _deep_update(target: dict, src: dict):
            for k, v in src.items():
                if isinstance(v, dict) and k in target and isinstance(target[k], dict):
                    _deep_update(target[k], v)
                else:
                    target[k] = v

        _deep_update(current_dict, patch)
        new_config = self.validate_raw_dict(current_dict, "in-memory-update")
        self._current_config = new_config

        # 分流处理：提取真实凭据，准备脱敏后的公共配置
        base_dict = copy.deepcopy(current_dict)
        local_providers_patch = {}
        for p_name, p_cfg in base_dict.get("providers", {}).items():
            if isinstance(p_cfg, dict) and "api_key" in p_cfg:
                key_val = p_cfg["api_key"]
                if key_val and not key_val.startswith("REPLACE_") and key_val != "sk-local-dev-mock-key":
                    local_providers_patch[p_name] = {"api_key": key_val}
                    p_cfg["api_key"] = "REPLACE_WITH_LOCAL_CPA_KEY" if p_name == "cpa" else "sk-local-dev-mock-key"

        # 1. 写回被 Git 跟踪的公共模板文件（确保干净无真实密钥）
        self.config_path.write_text(json.dumps(base_dict, ensure_ascii=False, indent=2), encoding="utf-8")

        # 2. 真实密钥仅写回受 .gitignore 保护的 local 文件
        if local_providers_patch or self.local_config_path.exists():
            existing_local = {}
            if self.local_config_path.exists():
                try:
                    existing_local = json.loads(self.local_config_path.read_text(encoding="utf-8"))
                except Exception:
                    existing_local = {}
            if "providers" not in existing_local:
                existing_local["providers"] = {}
            for p_name, p_val in local_providers_patch.items():
                if p_name not in existing_local["providers"]:
                    existing_local["providers"][p_name] = {}
                existing_local["providers"][p_name].update(p_val)
            self.local_config_path.write_text(json.dumps(existing_local, ensure_ascii=False, indent=2), encoding="utf-8")

        return self._current_config


# 全局单例
config_manager = ConfigManager()
