"""Configuration generation provenance operations."""

import copy
import hashlib
import uuid
from typing import Any, Dict, Tuple
from app.core.config_manager import PROJECT_ROOT
from app.domain.feedback import canonical_json_rfc8785, sha256_hex
from .contract import ConfigGenerationError, _KNOWLEDGE_ASSETS


class ProvenanceMixin:
    def _component_revisions(self, public_config: Dict[str, Any],
                             credentials: Dict[str, Any]) -> Tuple[str, str]:
        """按内容确定性推导组件代：内容不变则代号不变，探针验证才具备可比性。"""
        models_material = canonical_json_rfc8785({
            "providers": public_config.get("providers") or {},
            "agents": public_config.get("agents") or {},
            # 只入哈希，不落盘：换钥必须使既有探针验证失效
            "credentials_sha256": sha256_hex(canonical_json_rfc8785(credentials or {})),
        })
        models_rev = str(uuid.uuid5(uuid.NAMESPACE_URL, "tcm:models:" + sha256_hex(models_material)))

        ov_material = canonical_json_rfc8785({
            "openviking": public_config.get("openviking"),
            "ov_service": public_config.get("ov_service"),
        })
        ov_rev = str(uuid.uuid5(uuid.NAMESPACE_URL, "tcm:openviking:" + sha256_hex(ov_material)))
        return models_rev, ov_rev

    def _knowledge_revision(self) -> str:
        """知识资产清单摘要：路径 + 大小 + mtime，用于标识当前知识资产版本。"""
        inventory = []
        for rel in _KNOWLEDGE_ASSETS:
            path = PROJECT_ROOT / rel
            if path.exists():
                stat = path.stat()
                # 毫秒级 mtime：纳秒值超出 RFC 8785 安全整数域，不能直接入 canonical JSON
                inventory.append([rel.as_posix(), stat.st_size, int(stat.st_mtime_ns // 1_000_000)])
            else:
                inventory.append([rel.as_posix(), None, None])
        return sha256_hex(canonical_json_rfc8785(inventory))

    def _provenance(self, prompt_pair: Any) -> Dict[str, str]:
        """运行清单溯源来自所选配对，不从旧全局 loader 证明新代。"""
        if prompt_pair is not None:
            return {
                "prompt_bundle_id": prompt_pair.bundle.id,
                "review_policy_sha256": prompt_pair.bundle.template("review_policy").sha256,
                "knowledge_config_revision": self._knowledge_revision(),
            }
        try:
            from app.core.prompt_bundle import load_bundle

            bundle_id = load_bundle().id
        except Exception as exc:  # noqa: BLE001
            raise ConfigGenerationError(f"Prompt 模板包不可用，拒绝发布运行代: {exc}",
                                        "prompt_bundle_unavailable", 503) from exc

        policy_path = self._config_file_default.parent / "prompts" / "review-policy.json"
        if not policy_path.exists():
            raise ConfigGenerationError(f"审验策略文件缺失: {policy_path}",
                                        "review_policy_unavailable", 503)
        policy_sha = hashlib.sha256(policy_path.read_bytes()).hexdigest()

        return {
            "prompt_bundle_id": bundle_id,
            "review_policy_sha256": policy_sha,
            "knowledge_config_revision": self._knowledge_revision(),
        }

    @staticmethod
    def _split_credentials(raw_config: Dict[str, Any]) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        public_config = copy.deepcopy(raw_config)
        credentials: Dict[str, Any] = {}
        providers = public_config.get("providers")
        if isinstance(providers, dict):
            for p_name, p_cfg in providers.items():
                if isinstance(p_cfg, dict):
                    key = p_cfg.get("api_key")
                    if isinstance(key, str) and key and not key.startswith("REPLACE_"):
                        credentials[p_name] = {"api_key": key}
                    p_cfg["api_key"] = "REPLACE_WITH_LOCAL_KEY"
        return public_config, credentials
