"""core.rule_asset_service

规则资产受控领域服务。

契约依据：
- 《2026-09-20-工作台UI与动态四诊交互SPEC》§6、§11.3、附录 B.1
- accepted ADR-005（受控写入，业务层零直写物理路径）
- 独立审阅 P1-2（JIT 规则审校门禁与跨患者消费条件）
- 独立审阅 P1-3（患者字段双重硬断言）

硬约束：
1. 写入路径唯一：UI Agent → RuleAssetService → IInteractionAssetStore → OV Adapter；
2. 写入前五项强制校验（Schema、fact_key 合法性、权重与 tier、来源版本戳、患者字段双重断言）；
3. 跨患者消费硬门禁：仅当 status == 'active' 时方可被跨患者消费；JIT 生成物未达 active 不得跨患者预载。
"""

import time
from typing import Any, Dict, Iterable, List, Optional

from app.domain import fact_key_registry as registry
from app.domain import rule_asset_guard as guard
from app.storage.interaction_store import interaction_asset_store, InteractionAssetStore


ALLOWED_STATUSES = frozenset({
    "generated", "schema_validated", "session_scoped",
    "pending_review", "active", "superseded", "revoked"
})

ALLOWED_GENERATED_BY = frozenset({"batch_prompt", "jit_runtime", "human_author"})

ALLOWED_TIERS = frozenset({"S_ARCHETYPE", "A_MAIN", "B_OBJECTIVE", "C_DETAIL", "ZERO_UNCHECKED"})


class RuleAssetValidationError(ValueError):
    """规则资产业务契约校验失败"""


class RuleAssetService:
    """规则资产受控领域服务"""

    def __init__(self, store: Optional[InteractionAssetStore] = None):
        self.store = store or interaction_asset_store

    def validate_asset(self, asset: Dict[str, Any],
                       session_texts: Optional[Iterable[str]] = None) -> List[str]:
        """对规则资产执行五项强制校验，返回全部违规描述（空列表表示通过）。"""
        violations: List[str] = []

        # 1. 结构与生命周期
        disease_id = asset.get("disease_id")
        if not disease_id:
            violations.append("缺少 disease_id")
        version = asset.get("version")
        if not version:
            violations.append("缺少 version")
        status = asset.get("status")
        if status not in ALLOWED_STATUSES:
            violations.append(f"状态非法：{status}；允许：{', '.join(sorted(ALLOWED_STATUSES))}")
        generated_by = asset.get("generated_by")
        if generated_by not in ALLOWED_GENERATED_BY:
            violations.append(f"来源非法：{generated_by}；允许：{', '.join(sorted(ALLOWED_GENERATED_BY))}")

        # 2. 来源版本戳
        config_versions = asset.get("config_versions") or {}
        required_stamps = ("substrate_version", "role_prompt_version", "task_prompt_version", "output_schema_version")
        for stamp in required_stamps:
            if not config_versions.get(stamp):
                violations.append(f"缺少配置版本戳：config_versions.{stamp}")

        # 3. 事实键合法性扫描
        fact_keys_in_asset: List[str] = []
        for arch in asset.get("archetypes") or []:
            tier = arch.get("tier")
            if tier not in ALLOWED_TIERS:
                violations.append(f"速决卡 tier 非法：{tier}")
            for cf in arch.get("candidate_facts") or []:
                fk = cf.get("fact_key")
                if fk:
                    fact_keys_in_asset.append(fk)

        for grp in asset.get("option_groups") or []:
            dim = grp.get("dimension")
            if dim:
                fact_keys_in_asset.append(dim)
            for opt in grp.get("options") or []:
                fk = opt.get("fact_key")
                if fk:
                    fact_keys_in_asset.append(fk)
                tier = opt.get("tier")
                if tier not in ALLOWED_TIERS:
                    violations.append(f"选项 tier 非法：{tier}")

        for mv in asset.get("mandatory_verifications") or []:
            fact_keys_in_asset.append(mv)

        for fk in fact_keys_in_asset:
            if not registry.is_registered(fk):
                violations.append(f"事实键未在目标树登记：{fk}")

        # 4. 患者字段双重硬断言（P1-3）+ 执行串扫描
        guard_violations = guard.scan(asset, session_texts)
        violations.extend(guard_violations)

        return violations

    def save_rule_asset(self, asset: Dict[str, Any],
                        session_texts: Optional[Iterable[str]] = None) -> str:
        """受控写入规则资产。任一校验失败即抛出异常，严禁静默写入。"""
        violations = self.validate_asset(asset, session_texts)
        if violations:
            raise RuleAssetValidationError("；".join(violations))

        disease_id = asset["disease_id"]
        version = asset["version"]
        return self.store.save_rule_asset(disease_id, version, asset)

    def get_active_rule_asset(self, disease_id: str) -> Optional[Dict[str, Any]]:
        """获取已审校（status == 'active'）的规则资产。

        硬门禁（独立审阅 P1-2）：仅当 status == 'active' 时方可跨患者消费；
        未达 active 的 JIT 规则（如 session_scoped）不得作为共享资产返回。
        """
        versions = self.store.list_rule_asset_versions(disease_id)
        if not versions:
            return None

        # 从最新版本倒序查找首个 active 版本
        for ver in reversed(versions):
            asset = self.store.get_rule_asset(disease_id, ver)
            if asset and asset.get("status") == "active":
                return asset
        return None

    def promote_to_active(self, disease_id: str, version: str, reviewed_by: str) -> Dict[str, Any]:
        """将处于 pending_review 或 session_scoped 的规则资产审核晋升为 active。"""
        asset = self.store.get_rule_asset(disease_id, version)
        if not asset:
            raise ValueError(f"规则资产不存在：{disease_id} v{version}")

        asset["status"] = "active"
        asset["reviewed_by"] = reviewed_by
        asset["reviewed_at"] = int(time.time())
        self.save_rule_asset(asset)
        return asset


# 全局实例
rule_asset_service = RuleAssetService()
