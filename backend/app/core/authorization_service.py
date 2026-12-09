"""core.authorization_service

TCM-Next 商业版本参照样品授权与四层能力门控引擎：
- 严格遵循《2026-10-30-端侧参照样品字段级SPEC》§6、§11.1、§15 (Capabilities / sample_capabilities.v1)。
- 四层能力解耦：
  1. entitlement_features: 授权决定是否拥有能力（analysis, knowledge, cpm, longitudinal）
  2. runtime_capabilities: 必要依赖是否就绪（ready, unavailable, unknown）
  3. user_preferences: 用户偏好（cpm_auto 控制 cpm 伴生开关，show_diagnostics）
  4. safety_invariants: 安全不变量（急症、配伍、事实确认）100% 强制开启，不被授权或偏好关闭
- 门控错误码：
  - 未授权 403 feature_not_entitled
  - 依赖未就绪 503 feature_dependency_unready
  - 偏好关闭 409 feature_preference_disabled
- 本地测试授权 fixture：以 SHA-256 匹配预设测试码，不记录原码，无效/过期新码不得覆盖原有效授权。
"""

import copy
import hashlib
import hmac
import json
import time
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional, Tuple
from pydantic import BaseModel, ConfigDict, Field

from app.core.config_manager import PROJECT_ROOT


class FeatureCapabilityModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    feature_id: Literal["analysis", "knowledge", "cpm", "longitudinal"]
    entitled: bool
    runtime: Literal["unknown", "unavailable", "ready"]
    preference: Literal["on", "off", "not_applicable"]
    available: bool
    reason_code: Optional[str] = None


class AuthorizationViewModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    state: Literal["not_configured", "test_loaded", "invalid", "expired"]
    source: Literal["none", "test_fixture"]
    fixture_id: Optional[str] = None
    valid_until_ms: Optional[int] = None


class SafetyViewModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    mandatory: Literal[True] = True
    checks_loaded: bool = True


class CapabilitiesModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    schema_version: Literal["sample_capabilities.v1"] = "sample_capabilities.v1"
    authorization: AuthorizationViewModel
    features: List[FeatureCapabilityModel]
    safety: SafetyViewModel
    checked_at: int


def _sha256_code(code: str) -> str:
    return hashlib.sha256(code.strip().upper().encode("utf-8")).hexdigest()


class AuthorizationService:
    """商业版本参照样品授权与门控服务单例"""

    # 预设测试授权 fixture：code_hash -> fixture 数据
    # TCM-PRO-2026-TEST: 专业版全开（analysis, knowledge, cpm, longitudinal），365天
    # TCM-COMMUNITY-TEST: 社区基础版（仅 analysis），365天
    # TCM-EXPIRED-TEST: 已过期样例
    _RAW_FIXTURES = {
        "TCM-PRO-2026-TEST": {
            "fixture_id": "fix_tcm_pro_2026",
            "tier": "professional",
            "features": ["analysis", "knowledge", "cpm", "longitudinal"],
            "days_valid": 365,
        },
        "TCM-COMMUNITY-TEST": {
            "fixture_id": "fix_tcm_community",
            "tier": "community",
            "features": ["analysis"],
            "days_valid": 365,
        },
        "TCM-EXPIRED-TEST": {
            "fixture_id": "fix_tcm_expired",
            "tier": "expired_sample",
            "features": ["analysis", "knowledge", "cpm", "longitudinal"],
            "days_valid": -1,
        },
    }

    def __init__(self, state_file: Optional[Path] = None):
        self._state_file = state_file or (PROJECT_ROOT / "data" / "authorization_state.json")
        self._fixtures_by_hash: Dict[str, Dict[str, Any]] = {}
        for raw_code, data in self._RAW_FIXTURES.items():
            self._fixtures_by_hash[_sha256_code(raw_code)] = data

        self._version: int = 1
        self._state: Literal["not_configured", "test_loaded", "invalid", "expired"] = "not_configured"
        self._fixture_id: Optional[str] = None
        self._tier: str = "none"
        self._entitled_features: List[str] = []
        self._valid_from_ms: Optional[int] = None
        self._valid_until_ms: Optional[int] = None
        self._preferences: Dict[str, bool] = {
            "cpm_auto": True,
            "show_diagnostics": False,
        }
        self._load_state()

    @property
    def version(self) -> int:
        return self._version

    def _load_state(self) -> None:
        if self._state_file.exists():
            try:
                data = json.loads(self._state_file.read_text(encoding="utf-8"))
                self._version = data.get("version", 1)
                self._state = data.get("state", "not_configured")
                self._fixture_id = data.get("fixture_id")
                self._tier = data.get("tier", "none")
                self._entitled_features = data.get("entitled_features", [])
                self._valid_from_ms = data.get("valid_from_ms")
                self._valid_until_ms = data.get("valid_until_ms")
                if "preferences" in data and isinstance(data["preferences"], dict):
                    self._preferences.update(data["preferences"])
                return
            except Exception:
                pass
        # 默认态：未配置（not_configured）
        self._state = "not_configured"

    def _save_state(self) -> None:
        try:
            self._state_file.parent.mkdir(parents=True, exist_ok=True)
            payload = {
                "version": self._version,
                "state": self._state,
                "fixture_id": self._fixture_id,
                "tier": self._tier,
                "entitled_features": self._entitled_features,
                "valid_from_ms": self._valid_from_ms,
                "valid_until_ms": self._valid_until_ms,
                "preferences": self._preferences,
            }
            self._state_file.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass

    def register_test_fixture(self, code: str) -> Tuple[bool, CapabilitiesModel]:
        """登记测试授权码。

        使用常量时间比较哈希。无效或过期的新码不得覆盖已有的有效授权。
        """
        if not code or not isinstance(code, str):
            return False, self.get_capabilities()

        incoming_hash = _sha256_code(code)
        matched_fixture = None
        for known_hash, fixture in self._fixtures_by_hash.items():
            if hmac.compare_digest(incoming_hash, known_hash):
                matched_fixture = fixture
                break

        now_ms = int(time.time() * 1000)
        if not matched_fixture:
            # 无效码：不覆盖原有的有效授权
            if self._state != "test_loaded":
                self._state = "invalid"
                self._save_state()
            return False, self.get_capabilities()

        days = matched_fixture["days_valid"]
        valid_until_ms = now_ms + days * 86400 * 1000 if days >= 0 else now_ms - 1000

        if days < 0:
            # 过期码：不能覆盖当前有效授权
            if self._state != "test_loaded":
                self._state = "expired"
                self._fixture_id = matched_fixture["fixture_id"]
                self._valid_until_ms = valid_until_ms
                self._save_state()
            return False, self.get_capabilities()

        # 成功加载有效测试凭证
        self._version += 1
        self._state = "test_loaded"
        self._fixture_id = matched_fixture["fixture_id"]
        self._tier = matched_fixture["tier"]
        self._entitled_features = list(matched_fixture["features"])
        self._valid_from_ms = now_ms
        self._valid_until_ms = valid_until_ms
        self._save_state()
        return True, self.get_capabilities()

    def clear(self) -> CapabilitiesModel:
        """清除授权状态，恢复未配置态 (not_configured)"""
        self._version += 1
        self._state = "not_configured"
        self._fixture_id = None
        self._tier = "none"
        self._entitled_features = []
        self._valid_from_ms = None
        self._valid_until_ms = None
        self._save_state()
        return self.get_capabilities()

    def update_preferences(self, prefs: Dict[str, Any]) -> CapabilitiesModel:
        """更新偏好设置（如 cpm_auto, show_diagnostics）"""
        changed = False
        if "cpm_auto" in prefs and isinstance(prefs["cpm_auto"], bool):
            self._preferences["cpm_auto"] = prefs["cpm_auto"]
            changed = True
        if "show_diagnostics" in prefs and isinstance(prefs["show_diagnostics"], bool):
            self._preferences["show_diagnostics"] = prefs["show_diagnostics"]
            changed = True
        if changed:
            self._save_state()
        return self.get_capabilities()

    def is_feature_entitled(self, feature_id: str) -> bool:
        """判断指定能力当前是否在权益有效期内"""
        now_ms = int(time.time() * 1000)
        if self._state != "test_loaded":
            return False
        if self._valid_until_ms and now_ms > self._valid_until_ms:
            return False
        return feature_id in self._entitled_features

    def get_capabilities(
        self,
        *,
        sidecar_online: bool = True,
        ov_ready: bool = True,
        fts_ready: bool = True,
        cpm_ready: bool = True,
        safety_loaded: bool = True,
    ) -> CapabilitiesModel:
        """计算并输出当前的四层能力投影（遵循 sample_capabilities.v1）"""
        now_ms = int(time.time() * 1000)
        effective_state = self._state
        if effective_state == "test_loaded" and self._valid_until_ms and now_ms > self._valid_until_ms:
            effective_state = "expired"

        source: Literal["none", "test_fixture"] = (
            "test_fixture" if effective_state in ("test_loaded", "expired") and self._fixture_id else "none"
        )
        auth_view = AuthorizationViewModel(
            state=effective_state,
            source=source,
            fixture_id=self._fixture_id if effective_state in ("test_loaded", "expired") else None,
            valid_until_ms=self._valid_until_ms if effective_state in ("test_loaded", "expired") else None,
        )

        # 4 个受控功能
        features_spec = ["analysis", "knowledge", "cpm", "longitudinal"]
        feature_caps: List[FeatureCapabilityModel] = []

        for fid in features_spec:
            entitled = (effective_state == "test_loaded") and (fid in self._entitled_features)

            # 运行时依赖判定
            if fid == "analysis":
                runtime = "ready" if (sidecar_online and safety_loaded) else "unavailable"
            elif fid == "knowledge":
                # 古籍检索只依赖 FTS 索引可读；OV 不可读时检索仍可用，但会在结果里缺 OV 证据
                runtime = "ready" if fts_ready else "unavailable"
            elif fid == "cpm":
                runtime = "ready" if (sidecar_online and safety_loaded and cpm_ready) else "unavailable"
            elif fid == "longitudinal":
                runtime = "ready" if (sidecar_online and ov_ready) else "unavailable"
            else:
                runtime = "unknown"

            # 偏好
            if fid == "cpm":
                preference: Literal["on", "off", "not_applicable"] = (
                    "on" if self._preferences.get("cpm_auto", True) else "off"
                )
            else:
                preference = "not_applicable"

            # 综合可用性
            available = entitled and (runtime == "ready") and (preference != "off")

            reason_code = None
            if not entitled:
                reason_code = "feature_not_entitled"
            elif runtime != "ready":
                reason_code = "feature_dependency_unready"
            elif preference == "off":
                reason_code = "feature_preference_disabled"

            feature_caps.append(
                FeatureCapabilityModel(
                    feature_id=fid,
                    entitled=entitled,
                    runtime=runtime,
                    preference=preference,
                    available=available,
                    reason_code=reason_code if not available else None,
                )
            )

        return CapabilitiesModel(
            schema_version="sample_capabilities.v1",
            authorization=auth_view,
            features=feature_caps,
            safety=SafetyViewModel(mandatory=True, checks_loaded=safety_loaded),
            checked_at=now_ms,
        )

    def check_feature_access(
        self,
        feature_id: Literal["analysis", "knowledge", "cpm", "longitudinal"],
        *,
        sidecar_online: bool = True,
        ov_ready: bool = True,
        fts_ready: bool = True,
        cpm_ready: bool = True,
        safety_loaded: bool = True,
    ) -> Optional[Tuple[int, str, str]]:
        """执行四层门控判定。

        若放行返回 None；
        若被拦截，返回 (HTTP状态码, 错误码code, 错误信息)。
        顺序：
        1. 作用域由上游端点前置拦截 (404 scope_not_found)
        2. 安全硬门由上游前门守卫处理
        3. 权益门：403 feature_not_entitled
        4. 运行依赖门：503 feature_dependency_unready
        5. 偏好门：409 feature_preference_disabled
        """
        caps = self.get_capabilities(
            sidecar_online=sidecar_online,
            ov_ready=ov_ready,
            fts_ready=fts_ready,
            cpm_ready=cpm_ready,
            safety_loaded=safety_loaded,
        )
        for f in caps.features:
            if f.feature_id == feature_id:
                if not f.entitled:
                    return 403, "feature_not_entitled", f"当前授权未包含功能 [{feature_id}]，禁止调用模型"
                if f.runtime != "ready":
                    return 503, "feature_dependency_unready", f"功能 [{feature_id}] 所需的运行依赖未就绪"
                if f.preference == "off":
                    return 409, "feature_preference_disabled", f"功能 [{feature_id}] 已被用户偏好设置关闭"
                return None
        return 403, "feature_not_entitled", f"未知功能 [{feature_id}]"


authorization_service = AuthorizationService()
