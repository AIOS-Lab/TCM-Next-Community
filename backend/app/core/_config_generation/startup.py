"""Configuration generation startup operations."""

import json
import uuid
from typing import Any, Dict
from app.core.config_manager import config_manager
from app.write_lock import serialized_write
from .contract import ConfigGenerationError, _require_uuid, _deep_patch, CURRENT_POINTER_SCHEMA, RUNTIME_MANIFEST_SCHEMA


class StartupMixin:
    def _enter_repair(self, code: str, message: str) -> None:
        self._startup_mode = "repair"
        if any(item.get("code") == code for item in self._startup_errors):
            return
        self._startup_errors.append({
            "error_type": "configuration_error",
            "code": code,
            "message": message,
            "field": None,
            "retryable": False,
            "request_id": str(uuid.uuid4()),
            "details": {},
        })

    @serialized_write
    def _ensure_initialized(self) -> None:
        self.generations_dir.mkdir(parents=True, exist_ok=True)
        self.manifests_dir.mkdir(parents=True, exist_ok=True)
        self.command_responses_dir.mkdir(parents=True, exist_ok=True)

        if not self.current_pointer_file.exists():
            try:
                self._bootstrap_initial_generation()
            except Exception as exc:  # noqa: BLE001 - 任何首启失败都必须显式降级为 repair
                self._enter_repair("bootstrap_failed", str(exc))
            return

        self._reconcile_startup_state()

    def _bootstrap_initial_generation(self) -> str:
        """首次启动：模板 + 本机覆盖层深合并，凭据入 local，公共配置只留占位符。"""
        raw_public: Dict[str, Any] = {}
        if self._config_file_default.exists():
            raw_public = json.loads(self._config_file_default.read_text(encoding="utf-8"))
            local_file = self._config_file_default.with_name("app_config.local.json")
            if local_file.exists():
                local_overrides = json.loads(local_file.read_text(encoding="utf-8"))
                if isinstance(local_overrides, dict):
                    # 修复：本机覆盖层必须真正合并，否则首代会丢失 local 中的真实凭据
                    _deep_patch(raw_public, local_overrides)

        pair = None
        prompts_dir = self._config_file_default.parent / "prompts"
        if (prompts_dir / "bundle.json").is_file():
            from app.core.prompt_pair import load_prompt_pair, stage_prompt_pair

            config = config_manager.validate_raw_dict(raw_public, "prompt-pair-bootstrap")
            pair_id = stage_prompt_pair(prompts_dir, self.root_dir)["pair_id"]
            pair = load_prompt_pair(self.root_dir, pair_id, config)
            raw_public["prompt_pair_id"] = pair_id

        elif not (prompts_dir / "review-policy.json").is_file():
            from pathlib import Path
            from app.core.prompt_bundle import load_bundle
            from app.core.prompt_pair import load_prompt_pair, stage_prompt_pair

            config = config_manager.validate_raw_dict(raw_public, "prompt-pack-bootstrap")
            bundle = load_bundle(config=config)
            manifest_path = Path(bundle.bundle_rel_path)
            if manifest_path.name == "manifest.json" and manifest_path.is_file():
                pair_id = stage_prompt_pair(manifest_path.parent, self.root_dir)["pair_id"]
                pair = load_prompt_pair(self.root_dir, pair_id, config)
                raw_public["prompt_pair_id"] = pair_id

        public_config, credentials = self._split_credentials(raw_public)
        rev = self._create_generation_files(
            public_config=public_config,
            credentials=credentials,
            previous_revision=None,
            version=1,
            command_id="bootstrap_initial",
            request_hash=None,
            response_template={"result": "bootstrapped"},
        )
        self._commit_saved_pointer(rev, version=1)
        models_rev, ov_rev = self._component_revisions(public_config, credentials)
        self._create_and_commit_runtime(
            saved_rev=rev, models_rev=models_rev, ov_rev=ov_rev, pending_restart=[], prompt_pair=pair,
        )
        self._apply_to_runtime(rev, pending_restart=[])
        self._activate_pair(pair)
        return rev

    def _reconcile_startup_state(self) -> None:
        """重启后按 runtime 指针恢复；指针/清单/代任一不自洽即 repair。"""
        try:
            pointer = self._read_json(self.current_pointer_file)
            if not isinstance(pointer, dict) or pointer.get("schema_version") != CURRENT_POINTER_SCHEMA:
                raise ConfigGenerationError("saved 指针结构非法", "config_corrupted", 503)
            saved_rev = _require_uuid(pointer.get("saved_revision"), "saved_revision")
            runtime_pointer = self._read_json(self.runtime_pointer_file)
            self._validate_runtime_pointer(runtime_pointer)
            effective_rev = runtime_pointer["saved_revision"]
            manifest = self.get_runtime_manifest(runtime_pointer["runtime_revision"])
            if (manifest is None or manifest.get("schema_version") != RUNTIME_MANIFEST_SCHEMA
                    or any(manifest.get(key) != runtime_pointer.get(key) for key in (
                        "runtime_revision", "saved_revision", "component_revisions", "active_prompt_pair_id",
                    )) or manifest.get("pending_prompt_target") is not None):
                raise ConfigGenerationError("运行清单缺失或与 active 指针不一致", "config_corrupted", 503)

            pending_target = runtime_pointer.get("pending_prompt_target")
            if pending_target is None or saved_rev != pending_target["saved_revision"]:
                self._validate_generation(self.get_generation(saved_rev), saved_rev)

            if pending_target is not None and not runtime_pointer.get("pending_prompt_error"):
                target_rev = pending_target["saved_revision"]
                try:
                    gen = self.get_generation(target_rev)
                    self._validate_generation(gen, target_rev)
                    target_pair = self._load_pair_for_generation(target_rev, pending_target["pair_id"])
                except Exception:  # 目标错误只记录稳定错误码，不输出配置或模板内容
                    runtime_pointer["pending_prompt_error"] = "prompt_activation_failed"
                    self._atomic_write_json(self.runtime_pointer_file, runtime_pointer)
                else:
                    models_rev, ov_rev = self._component_revisions(gen["public"], gen["local"])
                    self._create_and_commit_runtime(
                        saved_rev=target_rev, models_rev=models_rev, ov_rev=ov_rev,
                        pending_restart=[], prompt_pair=target_pair,
                    )
                    self._apply_to_runtime(target_rev, pending_restart=[])
                    self._activate_pair(target_pair)
                    return

            gen = self.get_generation(effective_rev)
            self._validate_generation(gen, effective_rev)
            active_pair_id = runtime_pointer.get("active_prompt_pair_id")
            if pending_target is not None and not active_pair_id:
                raise ConfigGenerationError("未归档上一健康配对", "prompt_pair_unavailable", 503)
            active_pair = self._load_pair_for_generation(effective_rev, active_pair_id) if active_pair_id else None
            self._apply_to_runtime(effective_rev, pending_restart=[])
            self._activate_pair(active_pair)

            if pending_target is None and runtime_pointer.get("pending_restart"):
                models_rev, ov_rev = self._component_revisions(gen["public"], gen["local"])
                self._create_and_commit_runtime(
                    saved_rev=effective_rev, models_rev=models_rev, ov_rev=ov_rev,
                    pending_restart=[], prompt_pair=active_pair,
                )
        except Exception:  # 恢复失败后不开放业务，不透传配置或模板内容
            self._activate_pair(None)
            self._enter_repair("startup_reconcile_failed", "运行代或提示词配对不可验证")
