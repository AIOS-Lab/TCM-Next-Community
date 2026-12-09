"""core.prompt_manifest

调用 Manifest 生成（本工程SPEC §4.4）。

Manifest 是「本次调用实际用了哪些模板、哪些输入、产出什么契约」的追溯记录，
由服务端在真实调用前后回填，模型不得自行填写。

纪律：
- 所有「运行时」项必须实际计算或读取，禁止占位字符串；
- `usage` 为空表示供应商未给出，不得填 0 假装无消耗；
- 密钥、跨档案信息与模型隐性思维链永不进入 manifest。
"""

from __future__ import annotations

import hashlib
from typing import Any, Dict, Iterable, List, Mapping, Optional

from app.core.prompt_bundle import PromptBundleSnapshot


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def build_manifest(
    snapshot: PromptBundleSnapshot,
    *,
    invocation_id: str,
    run_id: str,
    role: str,
    scenario: str,
    action: str,
    attempt: int,
    schema_id: str,
    template_keys: Iterable[str],
    fact_projection_version: str,
    input_refs: Optional[List[Dict[str, Any]]] = None,
    retrieval_status: str = "not_requested",
    excluded_context: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """构造调用 manifest（未含发送后才知道的 provider/model/hash/usage）。"""
    if not invocation_id or not run_id:
        raise ValueError("manifest 需要非空 invocation_id 与 run_id")
    return {
        "invocation_id": invocation_id,
        "run_id": run_id,
        "bundle_version": snapshot.version,
        "bundle_hash": snapshot.bundle_sha256,
        "role": role,
        "scenario": scenario,
        "action": action,
        "attempt": int(attempt),
        "schema_id": schema_id,
        "template_refs": snapshot.template_refs_manifest(template_keys),
        "fact_projection_version": fact_projection_version,
        "input_refs": list(input_refs or []),
        "retrieval_status": retrieval_status,
        "excluded_context": list(excluded_context or []),
        "provider": None,
        "model": None,
        "system_sha256": None,
        "user_sha256": None,
        "usage": None,
    }


def finalize_manifest(
    manifest: Dict[str, Any],
    *,
    system_text: str,
    user_text: str,
    provider: Optional[str],
    model: Optional[str],
    usage: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    """回填发送后可知字段。usage 为 None 时保持 None，不填 0。"""
    manifest["provider"] = provider
    manifest["model"] = model
    manifest["system_sha256"] = _sha256_text(system_text)
    manifest["user_sha256"] = _sha256_text(user_text)
    if usage is not None:
        manifest["usage"] = dict(usage)
    return manifest
