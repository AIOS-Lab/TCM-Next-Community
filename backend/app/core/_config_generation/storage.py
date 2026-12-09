"""Configuration generation storage operations."""

import json
import os
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional
from app.domain.feedback import canonical_json_rfc8785, sha256_hex
from app.write_lock import serialized_write
from .contract import ConfigGenerationError, CURRENT_POINTER_SCHEMA, RUNTIME_POINTER_SCHEMA, GENERATION_MANIFEST_SCHEMA, RUNTIME_MANIFEST_SCHEMA


class StorageMixin:
    def _atomic_write_json(self, target_file: Path, data: Any) -> None:
        target_file.parent.mkdir(parents=True, exist_ok=True)
        tmp_file = target_file.with_name(f"{target_file.name}.tmp_{uuid.uuid4().hex[:8]}")
        content = json.dumps(data, ensure_ascii=False, indent=2)
        with open(tmp_file, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_file, target_file)

    def _read_json(self, file_path: Path) -> Optional[Any]:
        if not file_path.exists():
            return None
        try:
            return json.loads(file_path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ConfigGenerationError(f"读取文件失败: {file_path}: {exc}", "config_corrupted", 503)

    def _read_pointer_safe(self, file_path: Path, label: str) -> Optional[Any]:
        try:
            return self._read_json(file_path)
        except ConfigGenerationError as exc:
            self._enter_repair(f"{label}_pointer_corrupted", str(exc))
            return None

    def _create_generation_files(
        self,
        public_config: Dict[str, Any],
        credentials: Dict[str, Any],
        previous_revision: Optional[str],
        version: int,
        command_id: Optional[str] = None,
        request_hash: Optional[str] = None,
        response_template: Optional[Dict[str, Any]] = None,
    ) -> str:
        revision = str(uuid.uuid4())
        gen_dir = self.generations_dir / revision
        gen_dir.mkdir(parents=True, exist_ok=True)

        pub_sha = sha256_hex(canonical_json_rfc8785(public_config))
        loc_sha = sha256_hex(canonical_json_rfc8785(credentials))

        manifest = {
            "schema_version": GENERATION_MANIFEST_SCHEMA,
            "revision": revision,
            "version": version,
            "previous_revision": previous_revision,
            "created_at": int(time.time() * 1000),
            "public_sha256": pub_sha,
            "local_sha256": loc_sha,
            "prompt_pair_id": public_config.get("prompt_pair_id"),
            "command_id": command_id,
            "request_hash": request_hash,
            "response_template": response_template,
        }

        self._atomic_write_json(gen_dir / "public.json", public_config)
        self._atomic_write_json(gen_dir / "local.json", credentials)
        self._atomic_write_json(gen_dir / "manifest.json", manifest)

        # 回读验签
        read_pub = sha256_hex(canonical_json_rfc8785(self._read_json(gen_dir / "public.json")))
        read_loc = sha256_hex(canonical_json_rfc8785(self._read_json(gen_dir / "local.json")))
        if read_pub != pub_sha or read_loc != loc_sha:
            raise ConfigGenerationError("新代写入后公开回读 hash 不一致", "persistence_failed", 503)

        return revision

    def _commit_saved_pointer(self, revision: str, version: int) -> None:
        pointer_data = {
            "schema_version": CURRENT_POINTER_SCHEMA,
            "saved_revision": revision,
            "version": version,
            "updated_at": int(time.time() * 1000),
        }
        self._atomic_write_json(self.current_pointer_file, pointer_data)

    def _create_and_commit_runtime(
        self,
        saved_rev: str,
        models_rev: str,
        ov_rev: str,
        pending_restart: List[str],
        prompt_pair: Any = None,
    ) -> str:
        runtime_rev = str(uuid.uuid4())
        now_ms = int(time.time() * 1000)
        provenance = self._provenance(prompt_pair)
        active_prompt_pair_id = prompt_pair.pair_id if prompt_pair is not None else None

        runtime_manifest = {
            "schema_version": RUNTIME_MANIFEST_SCHEMA,
            "runtime_revision": runtime_rev,
            "saved_revision": saved_rev,
            "component_revisions": {
                "models": models_rev,
                "openviking": ov_rev,
            },
            "pending_restart": sorted(set(pending_restart)),
            "active_prompt_pair_id": active_prompt_pair_id,
            "pending_prompt_target": None,
            "prompt_bundle_id": provenance["prompt_bundle_id"],
            "review_policy_sha256": provenance["review_policy_sha256"],
            "knowledge_config_revision": provenance["knowledge_config_revision"],
            "created_at": now_ms,
        }
        self._atomic_write_json(self.manifests_dir / f"{runtime_rev}.json", runtime_manifest)

        runtime_pointer = {
            "schema_version": RUNTIME_POINTER_SCHEMA,
            "runtime_revision": runtime_rev,
            "saved_revision": saved_rev,
            "component_revisions": {
                "models": models_rev,
                "openviking": ov_rev,
            },
            "pending_restart": sorted(set(pending_restart)),
            "active_prompt_pair_id": active_prompt_pair_id,
            "pending_prompt_target": None,
            "updated_at": now_ms,
        }
        self._atomic_write_json(self.runtime_pointer_file, runtime_pointer)
        return runtime_rev

    def _find_command_generation(self, command_id: str) -> Optional[Dict[str, Any]]:
        """按 command_id 查代清单；清单损坏即 503，绝不跳过当作“未提交”。"""
        for gen_dir in self.generations_dir.iterdir():
            manifest_file = gen_dir / "manifest.json"
            if not manifest_file.exists():
                continue
            manifest = self._read_json(manifest_file)
            if not isinstance(manifest, dict):
                raise ConfigGenerationError(
                    f"配置代清单结构非法: {gen_dir.name}", "config_corrupted", 503)
            if manifest.get("command_id") == command_id:
                return manifest
        return None

    def _command_response_file(self, command_id: str) -> Path:
        try:
            parsed = uuid.UUID(command_id)
        except (ValueError, TypeError, AttributeError) as exc:
            raise ConfigGenerationError("命令标识必须是规范 UUID", "validation_failed", 422) from exc
        if str(parsed) != command_id:
            raise ConfigGenerationError("命令标识必须是规范 UUID", "validation_failed", 422)
        return self.command_responses_dir / f"{command_id}.json"

    def get_command_response(self, command_id: str, request_hash: str) -> Optional[Dict[str, Any]]:
        """读取同命令已完成响应；异载荷即 409，缺快照返回 None 由代清单兜底。"""
        path = self._command_response_file(command_id)
        if not path.exists():
            return None
        data = self._read_json(path)
        if not isinstance(data, dict) or data.get("schema_version") != "config_command_response.v1":
            raise ConfigGenerationError("命令响应快照结构非法", "config_corrupted", 503)
        if data.get("request_hash") != request_hash:
            raise ConfigGenerationError("同 command_id 提交了不同配置载荷", "command_conflict", 409)
        return data

    @serialized_write
    def record_command_response(self, command_id: str, request_hash: str,
                                status_code: int, body: Dict[str, Any]) -> None:
        """create-only 保存首次成功响应；重放时原样回放，不从当前状态重建。"""
        path = self._command_response_file(command_id)
        if path.exists():
            return
        self._atomic_write_json(path, {
            "schema_version": "config_command_response.v1",
            "command_id": command_id,
            "request_hash": request_hash,
            "status_code": status_code,
            "body": body,
            "recorded_at": int(time.time() * 1000),
        })
