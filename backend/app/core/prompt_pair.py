import hashlib
import json
import os
import shutil
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict

from app.core.config_manager import AppConfig
from app.core.prompt_bundle import load_bundle
from app.domain.feedback import canonical_json_rfc8785, sha256_hex


class PairValidationError(ValueError):
    pass


@dataclass(frozen=True)
class PromptPair:
    pair_id: str
    root: Path
    files_dir: Path
    manifest: Dict[str, Any]
    bundle: Any


def _safe_file(root: Path, relative: str) -> Path:
    candidate = (root / relative).resolve()
    root_resolved = root.resolve()
    if candidate != root_resolved and not candidate.is_relative_to(root_resolved):
        raise PairValidationError(f"配对路径越界: {relative}")
    return candidate


def _hash_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _verify_pair(root: Path, pair_id: str) -> PromptPair:
    if len(pair_id) != 64 or any(char not in "0123456789abcdef" for char in pair_id):
        raise PairValidationError("pair_id 必须为小写 SHA-256")
    pair_root = root / "prompt-pairs" / pair_id
    manifest_path = pair_root / "manifest.json"
    files_dir = pair_root / "files"
    if not manifest_path.is_file() or not files_dir.is_dir():
        raise PairValidationError("配对快照不存在")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise PairValidationError("配对清单不可读") from exc
    if not isinstance(manifest, dict) or manifest.get("schema") != "tcm_prompt_pair.v1":
        raise PairValidationError("配对清单结构非法")
    if sha256_hex(canonical_json_rfc8785(manifest)) != pair_id:
        raise PairValidationError("配对 ID 与清单不一致")
    hashes = manifest.get("files")
    if not isinstance(hashes, dict) or not hashes:
        raise PairValidationError("配对文件清单为空")
    actual = {path.relative_to(files_dir).as_posix() for path in files_dir.rglob("*") if path.is_file()}
    if actual != set(hashes):
        raise PairValidationError("配对文件集合与清单不一致")
    for relative, expected in hashes.items():
        path = _safe_file(files_dir, relative)
        if not path.is_file() or _hash_file(path) != expected:
            raise PairValidationError(f"配对文件哈希不符: {relative}")
    return PromptPair(pair_id=pair_id, root=pair_root, files_dir=files_dir, manifest=manifest, bundle=None)


def stage_prompt_pair(source: Path, managed_root: Path) -> Dict[str, str]:
    source = Path(source).resolve()
    managed_root = Path(managed_root).resolve()
    if not source.is_dir():
        raise PairValidationError("候选镜像目录不存在")
    declarative = (source / "manifest.json").is_file() and not (source / "bundle.json").is_file()
    if declarative:
        snapshot = load_bundle(prompts_dir=source)
        relative_files = sorted({"manifest.json"} | {ref.rel_path for ref in snapshot.templates.values()})
        bundle = {"version": snapshot.version, "files": {"substrate": {"version": snapshot.template("substrate").version}}}
    else:
        bundle_path = source / "bundle.json"
        try:
            bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise PairValidationError("候选 bundle 不可读") from exc
        if not isinstance(bundle, dict) or not isinstance(bundle.get("files"), dict):
            raise PairValidationError("候选 bundle 结构非法")
        refs = {str(spec.get("path") or "") for spec in bundle["files"].values() if isinstance(spec, dict)}
        if "" in refs:
            raise PairValidationError("候选 bundle 存在空路径")
        relative_files = sorted(refs | {"bundle.json"})
    hashes = {}
    for relative in relative_files:
        path = _safe_file(source, relative)
        if not path.is_file():
            raise PairValidationError(f"候选镜像缺文件: {relative}")
        hashes[relative] = _hash_file(path)
    substrate = bundle["files"].get("substrate") or {}
    manifest = {
        "schema": "tcm_prompt_pair.v1",
        "bundle_version": str(bundle.get("version") or ""),
        "substrate_version": str(substrate.get("version") or ""),
        "files": hashes,
    }
    if not manifest["bundle_version"] or not manifest["substrate_version"]:
        raise PairValidationError("候选版本为空")
    pair_id = sha256_hex(canonical_json_rfc8785(manifest))
    pairs_dir = managed_root / "prompt-pairs"
    pairs_dir.mkdir(parents=True, exist_ok=True)
    target = pairs_dir / pair_id
    if target.exists():
        _verify_pair(managed_root, pair_id)
        return {"pair_id": pair_id, "bundle_version": manifest["bundle_version"], "substrate_version": manifest["substrate_version"]}
    temp = pairs_dir / f".tmp-{uuid.uuid4().hex}"
    try:
        (temp / "files").mkdir(parents=True)
        for relative in relative_files:
            destination = _safe_file(temp / "files", relative)
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(_safe_file(source, relative), destination)
        (temp / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(temp, target)
    finally:
        if temp.exists():
            shutil.rmtree(temp)
    _verify_pair(managed_root, pair_id)
    return {"pair_id": pair_id, "bundle_version": manifest["bundle_version"], "substrate_version": manifest["substrate_version"]}


def load_prompt_pair(managed_root: Path, pair_id: str, config: AppConfig) -> PromptPair:
    pair = _verify_pair(Path(managed_root).resolve(), pair_id)
    if not (pair.files_dir / "manifest.json").is_file() and pair.manifest["substrate_version"] != config.prompts.substrate_version:
        raise PairValidationError("配对底座版本与目标配置不一致")
    bundle = load_bundle(prompts_dir=pair.files_dir, config=config)
    if bundle.version != pair.manifest["bundle_version"]:
        raise PairValidationError("配对 bundle 版本不一致")
    if not bundle.review_policy:
        raise PairValidationError("配对审验策略为空")
    bundle_path = "manifest.json" if (pair.files_dir / "manifest.json").is_file() else bundle.bundle_rel_path
    references = {bundle_path: bundle.bundle_sha256}
    references.update((template.rel_path, template.sha256) for template in bundle.templates.values())
    if references != pair.manifest["files"]:
        raise PairValidationError("配对引用与已验证文件清单不一致")
    return PromptPair(pair_id=pair_id, root=pair.root, files_dir=pair.files_dir, manifest=pair.manifest, bundle=bundle)
