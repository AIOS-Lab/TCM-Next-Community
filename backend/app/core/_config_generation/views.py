"""Configuration generation views operations."""

import copy
import time
from typing import Any, Dict, Optional
from app.core.config_manager import config_manager
from .contract import ConfigGenerationError, _require_uuid, _strip_secret_keys, RUNTIME_POINTER_SCHEMA, RUNTIME_MANIFEST_SCHEMA


class ViewsMixin:
    def get_saved_revision(self) -> Optional[str]:
        data = self._read_pointer_safe(self.current_pointer_file, "saved")
        if not isinstance(data, dict):
            return None
        rev = data.get("saved_revision")
        return rev if isinstance(rev, str) and rev else None

    def get_saved_version(self) -> int:
        data = self._read_pointer_safe(self.current_pointer_file, "saved")
        if not isinstance(data, dict):
            return 0
        version = data.get("version")
        return version if isinstance(version, int) and version >= 0 else 0

    @staticmethod
    def _runtime_pointer_view(pointer: Dict[str, Any]) -> Dict[str, Any]:
        if pointer.get("pending_prompt_target") is None:
            return pointer
        return {**pointer, "pending_restart": sorted({*pointer["pending_restart"], "prompt_pair"})}

    def get_runtime_pointer(self) -> Optional[Dict[str, Any]]:
        data = self._read_pointer_safe(self.runtime_pointer_file, "runtime")
        return self._runtime_pointer_view(data) if isinstance(data, dict) else None

    @property
    def model_runtime_available(self) -> bool:
        return self._startup_mode == "normal"

    def get_runtime_revision(self) -> Optional[str]:
        ptr = self.get_runtime_pointer()
        return ptr.get("runtime_revision") if ptr else None

    def get_runtime_manifest(self, runtime_revision: Optional[str] = None) -> Optional[Dict[str, Any]]:
        rev = runtime_revision or self.get_runtime_revision()
        if not rev:
            return None
        target = self.manifests_dir / f"{rev}.json"
        if not target.exists():
            return None
        data = self._read_json(target)
        return data if isinstance(data, dict) else None

    def get_generation(self, revision: str) -> Optional[Dict[str, Any]]:
        gen_dir = self.generations_dir / revision
        if not gen_dir.exists():
            return None
        return {
            "public": self._read_json(gen_dir / "public.json"),
            "local": self._read_json(gen_dir / "local.json"),
            "manifest": self._read_json(gen_dir / "manifest.json"),
        }

    def load_revision_snapshot(self, revision_id: str) -> Dict[str, Any]:
        """Read a historical runtime manifest and its verified configuration without applying it."""
        _require_uuid(revision_id, "runtime_revision")
        manifest = self.get_runtime_manifest(revision_id)
        if not isinstance(manifest, dict) or manifest.get("schema_version") != RUNTIME_MANIFEST_SCHEMA or manifest.get("runtime_revision") != revision_id:
            raise ConfigGenerationError("运行代清单缺失或非法", "config_corrupted", 503)
        self._validate_runtime_pointer({**manifest, "schema_version": RUNTIME_POINTER_SCHEMA})
        saved = manifest["saved_revision"]
        generation = self.get_generation(saved)
        self._validate_generation(generation, saved)
        models, ov = self._component_revisions(generation["public"], generation["local"])
        if manifest["component_revisions"] != {"models": models, "openviking": ov}:
            raise ConfigGenerationError("运行代组件与配置不一致", "config_corrupted", 503)
        config = config_manager.validate_raw_dict(self.get_effective_config_dict(saved), "revision-snapshot")
        if config.prompt_pair_id != manifest.get("active_prompt_pair_id"):
            raise ConfigGenerationError("运行代配对与配置不一致", "config_corrupted", 503)
        return {"config": config, "prompt_pair_id": manifest.get("active_prompt_pair_id"),
                "prompt_bundle_id": manifest.get("prompt_bundle_id")}

    def get_effective_config_dict(self, revision: Optional[str] = None) -> Dict[str, Any]:
        """合并指定代（或当前 saved 代）的 public 与 local，产出供运行引擎加载的完整字典"""
        rev = revision or self.get_saved_revision()
        if not rev:
            return {}
        gen = self.get_generation(rev)
        if not gen:
            return {}
        res = copy.deepcopy(gen["public"] or {})
        credentials = gen["local"] or {}
        providers = res.get("providers", {})
        if isinstance(providers, dict):
            for p_name, p_cfg in providers.items():
                if isinstance(p_cfg, dict) and p_name in credentials:
                    key = credentials[p_name].get("api_key")
                    if key:
                        p_cfg["api_key"] = key
        return res

    def get_config_view(self) -> Dict[str, Any]:
        """按 sample_config_view.v1 规范投影当前配置视图（config_public 不含任何凭据键）"""
        saved_rev = self.get_saved_revision()
        runtime_ptr = self.get_runtime_pointer() or {}

        gen = self.get_generation(saved_rev) if saved_rev else None
        public_config = (gen["public"] if gen else {}) or {}
        credentials = (gen["local"] if gen else {}) or {}
        effective_rev = runtime_ptr.get("saved_revision")
        effective_gen = self.get_generation(effective_rev) if effective_rev else None
        effective_public = (effective_gen or {}).get("public") or {}

        cred_view: Dict[str, Dict[str, bool]] = {}
        provider_names = list((public_config.get("providers") or {}).keys())
        for extra in credentials.keys():
            if extra not in provider_names:
                provider_names.append(extra)
        for p_name in provider_names:
            cred_view[p_name] = {"configured": bool((credentials.get(p_name) or {}).get("api_key"))}

        comp_revisions = runtime_ptr.get("component_revisions") or {}

        return {
            "schema_version": "sample_config_view.v1",
            "version": self.get_saved_version(),
            "saved_revision": saved_rev,
            "runtime_revision": runtime_ptr.get("runtime_revision"),
            "component_revisions": {
                "models": comp_revisions.get("models"),
                "openviking": comp_revisions.get("openviking"),
            },
            "pending_restart": runtime_ptr.get("pending_restart", []),
            "active_prompt_pair_id": runtime_ptr.get("active_prompt_pair_id"),
            "pending_prompt_target": runtime_ptr.get("pending_prompt_target"),
            "pending_prompt_error": runtime_ptr.get("pending_prompt_error"),
            "saved_config_not_effective": bool(saved_rev and saved_rev != runtime_ptr.get("saved_revision")),
            "config_public": _strip_secret_keys(public_config),
            "runtime_unit_rules": {
                "weights_and_measures": copy.deepcopy(effective_public.get("weights_and_measures")),
                "traditional_units_version": (effective_public.get("traditional_units") or {}).get("version"),
            } if effective_gen else None,
            "credentials": cred_view,
            "startup_mode": self._startup_mode,
            "errors": copy.deepcopy(self._startup_errors),
        }

    def get_health_view(
        self,
        *,
        server_instance_id: str,
        components: Dict[str, Dict[str, Any]],
        provider_checks: Dict[str, Dict[str, Any]],
        data_revision: int,
    ) -> Dict[str, Any]:
        """按 sample_health.v1 组装健康视图；组件状态必须由真实探针提供。"""
        runtime_ptr = self.get_runtime_pointer() or {}
        return {
            "schema_version": "sample_health.v1",
            "server_instance_id": server_instance_id,
            "startup_mode": self._startup_mode,
            "repair_reasons": [item["code"] for item in self._startup_errors],
            "checked_at": int(time.time() * 1000),
            "components": components,
            "saved_revision": self.get_saved_revision(),
            "runtime_revision": runtime_ptr.get("runtime_revision"),
            "pending_restart": runtime_ptr.get("pending_restart", []),
            "pending_prompt_target": runtime_ptr.get("pending_prompt_target"),
            "pending_prompt_error": runtime_ptr.get("pending_prompt_error"),
            "provider_checks": provider_checks,
            "data_revision": data_revision,
        }
