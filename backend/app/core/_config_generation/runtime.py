"""Configuration generation runtime operations."""

import copy
import tempfile
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from app.core.config_manager import config_manager
from app.domain.feedback import canonical_json_rfc8785, sha256_hex
from app.write_lock import serialized_write
from .contract import ConfigGenerationError, _require_uuid, CURRENT_POINTER_SCHEMA, RUNTIME_POINTER_SCHEMA, GENERATION_MANIFEST_SCHEMA, RUNTIME_MANIFEST_SCHEMA, _RESTART_SECTIONS


class RuntimeMixin:
    def _activate_pair(self, pair: Any) -> None:
        if self._prompt_pair_applier is not None:
            self._prompt_pair_applier(pair)

    def _load_pair_for_generation(self, revision: str, pair_id: str) -> Any:
        from app.core.prompt_pair import load_prompt_pair

        config = config_manager.validate_raw_dict(self.get_effective_config_dict(revision), "prompt-pair")
        if config.prompt_pair_id != pair_id:
            raise ConfigGenerationError("配对与配置代不一致", "prompt_pair_unavailable", 503)
        return load_prompt_pair(self.root_dir, pair_id, config)

    def _validate_generation(self, gen: Optional[Dict[str, Any]], revision: str) -> None:
        if not gen or not isinstance(gen.get("public"), dict) or not isinstance(gen.get("local"), dict):
            raise ConfigGenerationError(f"配置代缺失或结构非法: {revision}", "config_corrupted", 503)
        manifest = gen.get("manifest")
        if not isinstance(manifest, dict) or manifest.get("schema_version") != GENERATION_MANIFEST_SCHEMA:
            raise ConfigGenerationError(f"配置代清单结构非法: {revision}", "config_corrupted", 503)
        if manifest.get("revision") != revision:
            raise ConfigGenerationError(f"配置代清单 revision 不一致: {revision}", "config_corrupted", 503)
        if sha256_hex(canonical_json_rfc8785(gen["public"])) != manifest.get("public_sha256"):
            raise ConfigGenerationError(f"配置代公共部分 hash 不一致: {revision}", "config_corrupted", 503)
        if sha256_hex(canonical_json_rfc8785(gen["local"])) != manifest.get("local_sha256"):
            raise ConfigGenerationError(f"配置代凭据部分 hash 不一致: {revision}", "config_corrupted", 503)

    def _validate_runtime_pointer(self, pointer: Optional[Dict[str, Any]]) -> None:
        if not isinstance(pointer, dict) or pointer.get("schema_version") != RUNTIME_POINTER_SCHEMA:
            raise ConfigGenerationError("runtime 指针结构非法", "config_corrupted", 503)
        _require_uuid(pointer.get("runtime_revision"), "runtime_revision")
        _require_uuid(pointer.get("saved_revision"), "saved_revision")
        components = pointer.get("component_revisions")
        if not isinstance(components, dict):
            raise ConfigGenerationError("runtime 指针缺少组件代", "config_corrupted", 503)
        _require_uuid(components.get("models"), "component_revisions.models")
        _require_uuid(components.get("openviking"), "component_revisions.openviking")
        active_pair = pointer.get("active_prompt_pair_id")
        if active_pair is not None and (not isinstance(active_pair, str) or len(active_pair) != 64
                                        or any(char not in "0123456789abcdef" for char in active_pair)):
            raise ConfigGenerationError("active_prompt_pair_id 非法", "config_corrupted", 503)
        pending = pointer.get("pending_prompt_target")
        if pending is not None:
            if (not isinstance(pending, dict) or set(pending) != {"saved_revision", "pair_id"}
                    or not isinstance(pending.get("pair_id"), str)):
                raise ConfigGenerationError("pending_prompt_target 非法", "config_corrupted", 503)
            _require_uuid(pending["saved_revision"], "pending_prompt_target.saved_revision")
        if pointer.get("pending_prompt_error") is not None and (
            pending is None or pointer["pending_prompt_error"] != "prompt_activation_failed"
        ):
            raise ConfigGenerationError("待定目标错误标记非法", "config_corrupted", 503)

    @serialized_write
    def apply_config(self, target_revision: Optional[str] = None) -> Tuple[str, Dict[str, Any]]:
        """将指定代（缺省为当前 saved 代）整轮应用为当前 runtime 清单。"""
        return self._apply_config(target_revision)

    def _apply_config(self, target_revision: Optional[str], *, rollback: bool = False) -> Tuple[str, Dict[str, Any]]:
        rev = target_revision or self.get_saved_revision()
        if not rev:
            raise ConfigGenerationError("没有可应用的已保存配置代", "not_found", 404)

        gen = self.get_generation(rev)
        if not gen:
            raise ConfigGenerationError(f"目标配置代不存在: {rev}", "not_found", 404)
        self._validate_generation(gen, rev)

        curr_ptr = self.get_runtime_pointer() or {}
        if curr_ptr.get("pending_prompt_target") and not rollback:
            raise ConfigGenerationError("提示词配对目标待启动验证", "prompt_activation_pending", 409)
        active_pair_id = curr_ptr.get("active_prompt_pair_id")
        target_pair_id = gen["public"].get("prompt_pair_id")
        if target_pair_id != active_pair_id and (not active_pair_id or not target_pair_id):
            raise ConfigGenerationError("变更前须归档上一健康配对，且目标须有完整配对", "prompt_pair_required", 409)
        target_pair = None
        if target_pair_id:
            try:
                target_pair = self._load_pair_for_generation(rev, target_pair_id)
            except Exception as exc:
                raise ConfigGenerationError("目标提示词配对不可用", "prompt_pair_unavailable", 503) from exc

        if target_pair_id and target_pair_id != active_pair_id:
            # 配对变化只登记待启动目标；同配对回滚可直接提交运行代。
            pointer = {**curr_ptr, "pending_prompt_target": {"saved_revision": rev, "pair_id": target_pair_id}}
            pointer.pop("pending_prompt_error", None)
            self._atomic_write_json(self.runtime_pointer_file, pointer)
            return "pending_restart", self._runtime_pointer_view(pointer)

        curr_components = curr_ptr.get("component_revisions") or {}
        models_rev, ov_rev = self._component_revisions(gen["public"], gen["local"])
        pending_restart = []
        if curr_components.get("openviking") and curr_components["openviking"] != ov_rev:
            pending_restart.append("openviking")

        prev_pointer = self._read_json(self.runtime_pointer_file) if curr_ptr else None
        self._create_and_commit_runtime(
            saved_rev=rev, models_rev=models_rev, ov_rev=ov_rev,
            pending_restart=pending_restart, prompt_pair=target_pair,
        )
        try:
            self._apply_to_runtime(rev, pending_restart=pending_restart)
        except Exception as exc:  # noqa: BLE001 - 内存切换失败必须回退指针，不留半生效状态
            if prev_pointer is None:
                try:
                    self.runtime_pointer_file.unlink()
                except FileNotFoundError:
                    pass
            else:
                self._atomic_write_json(self.runtime_pointer_file, prev_pointer)
            raise ConfigGenerationError(
                f"配置应用失败，运行代未切换: {exc}", "configuration_apply_failed", 503
            ) from exc

        return ("pending_restart" if pending_restart else "applied"), self.get_runtime_pointer()  # type: ignore

    def _apply_to_runtime(self, revision: str, *, pending_restart: List[str]) -> None:
        if self._runtime_applier is None:
            return
        effective = self.get_effective_config_dict(revision)
        if not effective:
            raise ConfigGenerationError(f"运行代配置为空，拒绝切换: {revision}", "configuration_apply_failed", 503)
        if pending_restart:
            effective = {k: v for k, v in effective.items() if k not in _RESTART_SECTIONS}
        self._runtime_applier(effective)

    @serialized_write
    def rollback_config(self, target_revision: str) -> Tuple[str, str]:
        """将旧代内容以全新 revision 提交并应用，不原地修改旧代文件"""
        target_gen = self.get_generation(target_revision)
        if not target_gen:
            raise ConfigGenerationError(f"回滚目标代不存在: {target_revision}", "not_found", 404)
        self._validate_generation(target_gen, target_revision)
        pointer = self.get_runtime_pointer() or {}
        pair_id = target_gen["public"].get("prompt_pair_id")
        if pointer.get("active_prompt_pair_id") or pair_id or pointer.get("pending_prompt_target"):
            verified = any(
                manifest.get("saved_revision") == target_revision
                and manifest.get("active_prompt_pair_id") == pair_id
                and manifest.get("pending_prompt_target") is None
                for path in self.manifests_dir.glob("*.json")
                if (manifest := self.get_runtime_manifest(path.stem)) is not None
            )
            if not pair_id or not verified:
                raise ConfigGenerationError("回滚只允许已验证运行过的配对代", "prompt_rollback_unverified", 409)
            try:
                self._load_pair_for_generation(target_revision, pair_id)
            except Exception as exc:
                raise ConfigGenerationError("回滚配对不可用", "prompt_pair_unavailable", 503) from exc

        version = self.get_saved_version() + 1
        new_rev = self._create_generation_files(
            public_config=copy.deepcopy(target_gen["public"]),
            credentials=copy.deepcopy(target_gen["local"]),
            previous_revision=self.get_saved_revision(),
            version=version,
            command_id=f"rollback_{uuid.uuid4().hex[:8]}",
            response_template={"result": "applied"},
        )
        self._commit_saved_pointer(new_rev, version=version)
        # apply 失败时 saved 已推进、runtime 仍旧，由 caller 如实返回 503
        try:
            result, _ = self._apply_config(new_rev, rollback=True)
        except ConfigGenerationError as exc:
            raise ConfigGenerationError(
                f"已保存回滚代、尚未应用（{new_rev}）：{exc}", exc.code, exc.status_code
            ) from exc
        return new_rev, result

    @serialized_write
    def attach_legacy_prompt_pair(
        self, source: Path, *, expected_pair_id: str, expected_runtime_revision: str,
    ) -> Dict[str, str]:
        """仅供停服维护：将独立核实的旧提示词快照绑定到现有运行配置。"""
        from app.core.prompt_pair import load_prompt_pair, stage_prompt_pair

        pointer = self._read_json(self.runtime_pointer_file)
        self._validate_runtime_pointer(pointer)
        if (pointer["runtime_revision"] != expected_runtime_revision
                or pointer.get("active_prompt_pair_id") is not None
                or pointer.get("pending_prompt_target") is not None
                or pointer.get("pending_restart") != []):
            raise ConfigGenerationError("旧运行指针已变更、已配对或存在待重启项目", "legacy_pair_conflict", 409)

        old_rev = pointer["saved_revision"]
        old = self.get_generation(old_rev)
        self._validate_generation(old, old_rev)
        manifest = self.get_runtime_manifest(expected_runtime_revision)
        if (not manifest or manifest.get("schema_version") != RUNTIME_MANIFEST_SCHEMA
                or any(manifest.get(key) != pointer.get(key) for key in (
                    "runtime_revision", "saved_revision", "component_revisions", "active_prompt_pair_id",
                    "pending_prompt_target", "pending_restart",
                )) or old["public"].get("prompt_pair_id") is not None):
            raise ConfigGenerationError("旧运行代或清单不自洽", "config_corrupted", 503)

        saved = self._read_json(self.current_pointer_file)
        if not isinstance(saved, dict) or saved.get("schema_version") != CURRENT_POINTER_SCHEMA:
            raise ConfigGenerationError("保存指针结构非法", "config_corrupted", 503)
        candidate_rev = _require_uuid(saved.get("saved_revision"), "saved_revision")
        candidate = self.get_generation(candidate_rev)
        self._validate_generation(candidate, candidate_rev)
        candidate_pair_id = candidate["public"].get("prompt_pair_id")
        if not candidate_pair_id or candidate_pair_id == expected_pair_id:
            raise ConfigGenerationError("须先保存与旧镜像不同的完整候选配对", "legacy_pair_conflict", 409)

        old_models_rev, old_ov_rev = self._component_revisions(old["public"], old["local"])
        if pointer["component_revisions"] != {"models": old_models_rev, "openviking": old_ov_rev}:
            raise ConfigGenerationError("旧运行配置与组件代不一致", "config_corrupted", 503)
        try:
            self._load_pair_for_generation(candidate_rev, candidate_pair_id)
            old_config = config_manager.validate_raw_dict(old["public"], "legacy-prompt-pair")
            with tempfile.TemporaryDirectory() as tmp:
                staging = Path(tmp)
                pair_id = stage_prompt_pair(source, staging)["pair_id"]
                if pair_id != expected_pair_id:
                    raise ValueError("旧镜像与独立可信配对摘要不符")
                pair = load_prompt_pair(staging, pair_id, old_config)
                if (pair.bundle.id != manifest.get("prompt_bundle_id")
                        or pair.bundle.template("review_policy").sha256 != manifest.get("review_policy_sha256")):
                    raise ValueError("旧镜像与运行清单溯源不符")
                installed = stage_prompt_pair(pair.files_dir, self.root_dir)["pair_id"]
                if installed != expected_pair_id:
                    raise ValueError("旧镜像写入后摘要不符")
            pair = load_prompt_pair(self.root_dir, expected_pair_id, old_config)
        except Exception as exc:
            raise ConfigGenerationError("旧镜像或已保存候选配对未通过验证", "legacy_pair_unverified", 422) from exc

        public = {**old["public"], "prompt_pair_id": expected_pair_id}
        revision = self._create_generation_files(
            public_config=public, credentials=old["local"], previous_revision=old_rev,
            version=old["manifest"]["version"],
        )
        models_rev, ov_rev = self._component_revisions(public, old["local"])
        runtime_revision = self._create_and_commit_runtime(
            saved_rev=revision, models_rev=models_rev, ov_rev=ov_rev,
            pending_restart=[], prompt_pair=pair,
        )
        return {
            "pair_id": expected_pair_id, "runtime_revision": runtime_revision,
            "effective_saved_revision": revision, "saved_revision": candidate_rev,
        }
