"""Configuration generation commands operations."""

import copy
from typing import Any, Callable, Dict, Optional, Tuple
from app.core.config_manager import config_manager
from app.write_lock import serialized_write
from .contract import ConfigGenerationError, _deep_patch, _ALLOWED_PATCH_SECTIONS


class CommandsMixin:
    def _merge_config(self, config_patch: Dict[str, Any],
                      credential_updates: Dict[str, Any]) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        curr_rev = self.get_saved_revision()
        if curr_rev is None and self.current_pointer_file.exists():
            # 指针存在但读不出合法代：此刻写新代等于在损坏状态上继续叠写
            raise ConfigGenerationError("配置指针损坏，禁止在未知状态上写新代", "config_corrupted", 503)
        current_data = self.get_effective_config_dict(curr_rev)

        unknown = set(config_patch) - _ALLOWED_PATCH_SECTIONS - {"engineering_thresholds"}
        if unknown:
            raise ConfigGenerationError(f"配置补丁包含未知顶层字段: {unknown}", "validation_failed", 422)
        if "engineering_thresholds" in config_patch:
            limits = config_patch["engineering_thresholds"]
            allowed_limits = {"profile_delete_max_bytes", "intake_supplement_timeout_ms", "intake_supplement_response_grace_ms"}
            if (not isinstance(limits, dict) or not limits or not set(limits).issubset(allowed_limits)
                    or any(type(value) is not int or value <= 0 for value in limits.values())):
                raise ConfigGenerationError("仅允许维护严格正整数工程阈值", "validation_failed", 422)
        if "prompts" in config_patch:
            prompts = config_patch["prompts"]
            if (not isinstance(prompts, dict) or set(prompts) != {"substrate_version"}
                    or not isinstance(prompts["substrate_version"], str) or not prompts["substrate_version"].strip()):
                raise ConfigGenerationError("仅允许维护 prompts.substrate_version", "validation_failed", 422)
        if "prompt_pair_id" in config_patch:
            pair_id = config_patch["prompt_pair_id"]
            if pair_id is not None and (not isinstance(pair_id, str) or len(pair_id) != 64
                                        or any(char not in "0123456789abcdef" for char in pair_id)):
                raise ConfigGenerationError("prompt_pair_id 必须为小写 SHA-256", "validation_failed", 422)

        old_substrate = (current_data.get("prompts") or {}).get("substrate_version")
        old_pair = current_data.get("prompt_pair_id")
        _deep_patch(current_data, config_patch)
        pair_id = current_data.get("prompt_pair_id")
        if ((current_data.get("prompts") or {}).get("substrate_version") != old_substrate
                and not config_patch.get("prompt_pair_id")) or (old_pair and not pair_id):
            raise ConfigGenerationError("底座版本变更或撤回须指定完整配对", "prompt_pair_required", 422)
        if pair_id and ("prompt_pair_id" in config_patch or "prompts" in config_patch):
            from app.core.prompt_pair import load_prompt_pair

            try:
                config = config_manager.validate_raw_dict(current_data, "prompt-pair-save")
                load_prompt_pair(self.root_dir, pair_id, config)
            except Exception as exc:
                raise ConfigGenerationError("目标提示词配对不可用", "prompt_pair_unavailable", 422) from exc

        # 先按“公共占位 + 凭据抽出”拆分，再叠加凭据指令，保证 patch 内新密钥不丢失、
        # 且 clear/set 的显式指令优先级最高。
        public_config, extracted_credentials = self._split_credentials(current_data)

        gen = self.get_generation(curr_rev) if curr_rev else None
        current_credentials = copy.deepcopy((gen["local"] if gen else {}) or {})
        for p_name, value in extracted_credentials.items():
            current_credentials[p_name] = value

        for p_name, update in credential_updates.items():
            if not isinstance(update, dict):
                raise ConfigGenerationError(f"凭据更新必须为对象: {p_name}", "validation_failed", 422)
            action = update.get("action")
            if action == "clear":
                current_credentials.pop(p_name, None)
            elif action == "set":
                val = update.get("value")
                if not val or not isinstance(val, str) or not val.strip():
                    raise ConfigGenerationError(
                        f"凭据更新 action=set 时必须提供非空 value: {p_name}", "validation_failed", 422)
                current_credentials[p_name] = {"api_key": val.strip()}
            elif action == "keep":
                pass
            else:
                raise ConfigGenerationError(f"未知的凭据操作: {action}", "validation_failed", 422)

        # 只为本代声明的 provider 保留凭据
        declared = set((public_config.get("providers") or {}).keys())
        current_credentials = {k: v for k, v in current_credentials.items() if k in declared}
        return public_config, current_credentials

    def preview_config(self, config_patch: Dict[str, Any],
                       credential_updates: Dict[str, Any]) -> Dict[str, Any]:
        """只读预演：返回合并凭据后的有效配置，供上游严格 Schema 校验。"""
        public_config, credentials = self._merge_config(config_patch, credential_updates)
        effective = copy.deepcopy(public_config)
        providers = effective.get("providers")
        if isinstance(providers, dict):
            for p_name, p_cfg in providers.items():
                if isinstance(p_cfg, dict) and p_name in credentials:
                    key = credentials[p_name].get("api_key")
                    if key:
                        p_cfg["api_key"] = key
        return effective

    @serialized_write
    def save_config_command(
        self,
        config_patch: Dict[str, Any],
        credential_updates: Dict[str, Any],
        command_id: Optional[str] = None,
        request_hash: Optional[str] = None,
        validate: Optional[Callable[[Dict[str, Any]], Any]] = None,
        expected_revision: Optional[str] = None,
    ) -> Tuple[str, bool]:
        """写入新代并返回 (revision, 是否幂等重放)。

        幂等事实源是各代 manifest（command_id + request_hash）：
        - 同 command_id + 同 request_hash：返回原代，不重复写盘；
        - 同 command_id + 异 request_hash：409 command_conflict；
        - 索引即代清单本身，不存在“盐遗失后静默重建”的路径。
        """
        if command_id:
            existing = self._find_command_generation(command_id)
            if existing is not None:
                if existing.get("request_hash") != request_hash:
                    raise ConfigGenerationError(
                        "同 command_id 提交了不同配置载荷", "command_conflict", 409)
                # 代文件写完不等于 current 指针已提交；只认可当前代及其已验证祖先。
                cursor = self.get_saved_revision()
                visited = set()
                while cursor and cursor not in visited:
                    visited.add(cursor)
                    generation = self.get_generation(cursor)
                    self._validate_generation(generation, cursor)
                    if cursor == existing.get("revision"):
                        return cursor, True
                    cursor = generation["manifest"].get("previous_revision")
                raise ConfigGenerationError(
                    "命令代不在已提交链中，无法证明保存成功", "config_commit_unconfirmed", 503)

        if expected_revision is not None and expected_revision != self.get_saved_revision():
            raise ConfigGenerationError("配置保存代已变化，请重新读取配置", "version_conflict", 409)
        public_config, credentials = self._merge_config(config_patch, credential_updates)

        if validate is not None:
            effective = copy.deepcopy(public_config)
            providers = effective.get("providers")
            if isinstance(providers, dict):
                for p_name, p_cfg in providers.items():
                    if isinstance(p_cfg, dict) and p_name in credentials:
                        key = credentials[p_name].get("api_key")
                        if key:
                            p_cfg["api_key"] = key
            # 上游校验异常原样抛出（端点负责映射 400 文件/字段/原因），不得先落盘
            validate(effective)

        version = self.get_saved_version() + 1
        new_rev = self._create_generation_files(
            public_config=public_config,
            credentials=credentials,
            previous_revision=self.get_saved_revision(),
            version=version,
            command_id=command_id,
            request_hash=request_hash,
            response_template={"result": "saved"},
        )
        self._commit_saved_pointer(new_rev, version=version)
        return new_rev, False

    def save_config(
        self,
        config_patch: Dict[str, Any],
        credential_updates: Dict[str, Any],
        command_id: Optional[str] = None,
        request_hash: Optional[str] = None,
        validate: Optional[Callable[[Dict[str, Any]], Any]] = None,
    ) -> str:
        revision, _replayed = self.save_config_command(
            config_patch, credential_updates, command_id, request_hash, validate)
        return revision
