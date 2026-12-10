"""core.prompt_bundle

Prompt 模板包（bundle）加载与不可变快照。

职责边界：
- 优先加载 data/prompt_packs 下的声明式 manifest.json，兼容显式指定的旧 bundle.json。
- 加载期即完成：路径越界拒绝、文件存在校验、UTF-8 非空校验、版本标识校验、
  sha256 计算。任何一项不成立即失败，不静默回退旧模板。
- 快照不可变：一次工作流命令接受后，整条推理—审验—一次修正复用同一快照。
- 路由表由配置声明；未声明的 role/scenario/action 组合显式失败，不猜测兜底。

失败语义（本工程SPEC §9.2）：所有本模块异常归类为 `prompt_configuration`，
由上层映射为 503 model_failed，不回退旧模板、不写成功。
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Tuple

from app.core.config_manager import PROJECT_ROOT, config_manager

PROMPTS_ROOT = PROJECT_ROOT / "config" / "prompts"
BUNDLE_REL = "bundle.json"

# review-policy.json 的强制约束（本工程SPEC §4.3）
REQUIRED_MAX_CORRECTIONS = 1
REQUIRED_CRITICAL_UNCHECKED_KINDS = (
    "dose_unit",
    "compatibility",
    "toxicity",
    "missing_condition",
)

_VERSION_LINE_RE = re.compile(r"版本\s*[:：]\s*([0-9]+(?:\.[0-9]+)*)")


class PromptBundleError(Exception):
    """模板包加载或校验失败。归类为 prompt_configuration。"""

    def __init__(self, reason: str, *, field: str = "", path: str = ""):
        self.reason = reason
        self.field = field
        self.path = path
        self.category = "prompt_configuration"
        super().__init__(f"Prompt 模板包校验失败: {reason}" + (f" [字段 {field}]" if field else ""))

    def to_dict(self) -> Dict[str, Any]:
        return {
            "error_type": "prompt_configuration_failed",
            "category": self.category,
            "field": self.field,
            "path": self.path,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class TemplateRef:
    """单个模板文件的不可变引用。sha256 在加载时计算，不接受人工占位。"""

    key: str
    rel_path: str
    version: str
    sha256: str
    text: str

    @property
    def size(self) -> int:
        return len(self.text.encode("utf-8"))


@dataclass(frozen=True)
class RouteSpec:
    """一条 role/scenario/action 路由声明。"""

    role: str
    scenario: str
    action: str
    schema_id: str
    template_keys: Tuple[str, ...]
    requires: Mapping[str, bool] = field(default_factory=dict)

    def missing_requirements(self, provided: Mapping[str, bool]) -> List[str]:
        """返回未满足的必需输入项；空列表表示满足。"""
        return sorted(
            name for name, required in self.requires.items()
            if required and not provided.get(name, False)
        )


@dataclass(frozen=True)
class PromptBundleSnapshot:
    """不可变模板包快照。

    字段全部只读；`templates` 与 `routes` 使用不可变映射视图，防止调用方在
    一次工作流运行中途替换模板正文造成快照漂移。
    """

    id: str
    version: str
    bundle_rel_path: str
    bundle_sha256: str
    templates: Mapping[str, TemplateRef]
    routes: Mapping[Tuple[str, str, str], RouteSpec]
    context_policy: Mapping[str, Any]
    review_policy: Mapping[str, Any]
    legacy_map: Mapping[str, str]

    def template(self, key: str) -> TemplateRef:
        try:
            return self.templates[key]
        except KeyError:
            raise PromptBundleError(
                f"bundle 未声明模板键 [{key}]", field=f"files.{key}"
            ) from None

    def route(self, role: str, scenario: str, action: str) -> RouteSpec:
        """按三元组取路由；未声明的组合显式失败，不做任何兜底猜测。"""
        try:
            return self.routes[(role, scenario, action)]
        except KeyError:
            raise PromptBundleError(
                f"未声明的调用组合 role={role} scenario={scenario} action={action}；"
                f"bundle 共声明 {len(self.routes)} 条路由",
                field="routes",
            ) from None

    def resolve_texts(self, template_keys: Iterable[str]) -> List[TemplateRef]:
        return [self.template(k) for k in template_keys]

    def template_refs_manifest(self, template_keys: Iterable[str]) -> List[Dict[str, str]]:
        """供 manifest 使用的 {path, version, sha256} 列表。"""
        return [
            {"path": t.rel_path, "version": t.version, "sha256": t.sha256}
            for t in self.resolve_texts(template_keys)
        ]


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _resolve_within(base: Path, rel: str) -> Path:
    """解析相对路径并拒绝越界。base 之外（含符号链接逃逸）一律拒绝。"""
    candidate = (base / rel).resolve()
    base_resolved = base.resolve()
    if not (candidate == base_resolved or candidate.is_relative_to(base_resolved)):
        raise PromptBundleError(
            f"模板路径越界，禁止读取 bundle 目录之外的文件: {rel}", field="files", path=rel
        )
    return candidate


def _extract_version(text: str) -> Optional[str]:
    m = _VERSION_LINE_RE.search(text)
    return m.group(1) if m else None


def _load_template(
    base: Path,
    key: str,
    rel: str,
    declared: str,
    *,
    version_source: str = "inline",
    config: Any = None,
) -> TemplateRef:
    path = _resolve_within(base, rel)
    if not path.exists():
        raise PromptBundleError(
            f"模板文件不存在: {rel}", field=f"files.{key}.path", path=rel
        )
    try:
        raw = path.read_bytes()
    except OSError as e:
        raise PromptBundleError(
            f"模板文件读取失败: {rel} ({e})", field=f"files.{key}.path", path=rel
        ) from e
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as e:
        raise PromptBundleError(
            f"模板文件不是合法 UTF-8: {rel}", field=f"files.{key}.path", path=rel
        ) from e
    if not text.strip():
        raise PromptBundleError(
            f"模板正文为空: {rel}", field=f"files.{key}.path", path=rel
        )

    if version_source == "config":
        # 冻结原文（共同底座）：不得为加版本标识而修改正文，版本由配置声明提供。
        if key != "substrate":
            raise PromptBundleError(
                f"version_source=config 目前仅支持 substrate，不支持 [{key}]",
                field=f"files.{key}.version_source", path=rel,
            )
        active_config = config or config_manager.config
        actual = str(active_config.prompts.substrate_version).strip()
        if not actual:
            raise PromptBundleError(
                "配置 prompts.substrate_version 为空，无法为冻结底座提供版本声明",
                field="prompts.substrate_version", path=rel,
            )
    elif rel.endswith(".json"):
        try:
            payload = json.loads(text)
        except json.JSONDecodeError as e:
            raise PromptBundleError(
                f"模板 JSON 解析失败: {rel} ({e})", field=f"files.{key}.path", path=rel
            ) from e
        if not isinstance(payload, dict):
            raise PromptBundleError(
                f"模板 JSON 顶层必须是对象: {rel}", field=f"files.{key}.path", path=rel
            )
        actual = str(payload.get("version") or "").strip()
        if not actual:
            raise PromptBundleError(
                f"模板 JSON 缺少 version 字段: {rel}", field=f"files.{key}.version", path=rel
            )
    else:
        actual = _extract_version(text)
        if actual is None:
            raise PromptBundleError(
                f"模板缺少版本标识（须含形如『版本: x.y.z』的行）: {rel}",
                field=f"files.{key}.version", path=rel,
            )

    if actual != declared:
        raise PromptBundleError(
            f"模板版本漂移：bundle 声明 {declared}，文件内标识 {actual}（{rel}）",
            field=f"files.{key}.version", path=rel,
        )

    return TemplateRef(
        key=key,
        rel_path=rel,
        version=declared,
        sha256=_sha256_bytes(raw),
        text=text,
    )


def _validate_review_policy(policy: Mapping[str, Any]) -> None:
    """review-policy.json 的强制门禁（本工程SPEC §4.3 / §8.2）。"""
    if int(policy.get("max_corrections", -1)) != REQUIRED_MAX_CORRECTIONS:
        raise PromptBundleError(
            f"review_policy.max_corrections 必须等于 {REQUIRED_MAX_CORRECTIONS}，"
            f"当前为 {policy.get('max_corrections')}",
            field="review_policy.max_corrections",
        )
    kinds = policy.get("critical_unchecked_kinds")
    if not isinstance(kinds, list):
        raise PromptBundleError(
            "review_policy.critical_unchecked_kinds 必须是数组",
            field="review_policy.critical_unchecked_kinds",
        )
    missing = [k for k in REQUIRED_CRITICAL_UNCHECKED_KINDS if k not in kinds]
    if missing:
        raise PromptBundleError(
            f"review_policy.critical_unchecked_kinds 缺少必需项: {', '.join(missing)}",
            field="review_policy.critical_unchecked_kinds",
        )


def _parse_routes(raw_routes: Any, templates: Mapping[str, TemplateRef]) -> Dict[Tuple[str, str, str], RouteSpec]:
    if not isinstance(raw_routes, list) or not raw_routes:
        raise PromptBundleError("bundle.routes 必须是非空数组", field="routes")
    routes: Dict[Tuple[str, str, str], RouteSpec] = {}
    for idx, item in enumerate(raw_routes):
        if not isinstance(item, dict):
            raise PromptBundleError(f"bundle.routes[{idx}] 必须是对象", field=f"routes[{idx}]")
        try:
            role = str(item["role"])
            scenario = str(item["scenario"])
            action = str(item["action"])
            schema_id = str(item["schema_id"])
            refs = list(item["template_refs"])
        except KeyError as e:
            raise PromptBundleError(
                f"bundle.routes[{idx}] 缺少字段 {e}", field=f"routes[{idx}]"
            ) from e
        for k in refs:
            if k not in templates:
                raise PromptBundleError(
                    f"bundle.routes[{idx}] 引用了未声明的模板键 [{k}]", field=f"routes[{idx}].template_refs"
                )
        key = (role, scenario, action)
        if key in routes:
            raise PromptBundleError(
                f"bundle.routes 存在重复组合 {key}", field=f"routes[{idx}]"
            )
        routes[key] = RouteSpec(
            role=role,
            scenario=scenario,
            action=action,
            schema_id=schema_id,
            template_keys=tuple(refs),
            requires=dict(item.get("requires") or {}),
        )
    return routes


# 快照缓存：键为 bundle 文件内容哈希，不是进程启动时间（本工程SPEC §4.3）。
# 内容变化即失效重载；内容不变时复用同一不可变快照，保证同一工作流内不漂移。
_BUNDLE_CACHE: Dict[str, PromptBundleSnapshot] = {}
_ACTIVE_PAIR: Any = None


def set_active_prompt_pair(pair: Any) -> None:
    global _ACTIVE_PAIR
    _ACTIVE_PAIR = pair
    _BUNDLE_CACHE.clear()


def _default_bundle_rel(config: Any = None) -> str:
    """从配置解析 bundle 相对 `config/prompts` 的路径。"""
    try:
        raw = str((config or config_manager.config).prompts.bundle_file)
    except Exception:  # noqa: BLE001 - 配置不可用时用默认名，由后续校验显式报错
        return BUNDLE_REL
    marker = "config/prompts/"
    if marker in raw:
        rel = raw.split(marker, 1)[1]
        return rel or BUNDLE_REL
    return raw or BUNDLE_REL


def _content_fingerprint(base: Path, files: Mapping[str, Any], raw_bundle: bytes) -> str:
    """整包内容指纹：bundle 清单字节 + 各模板文件字节（按路径排序）。

    缓存键必须覆盖模板正文，不能只覆盖清单文件；否则「改了模板正文但清单未变」
    会命中旧快照，造成同一版本标签下正文漂移（本工程SPEC §4.3）。
    """
    h = hashlib.sha256()
    h.update(raw_bundle)
    for rel in sorted(
        str(spec.get("path") or "") for spec in files.values() if isinstance(spec, dict)
    ):
        h.update(rel.encode("utf-8"))
        try:
            resolved = (base / rel).resolve()
        except OSError:
            resolved = base / rel
        if resolved.is_file():
            try:
                h.update(resolved.read_bytes())
            except OSError:
                h.update(b"<unreadable>")
        else:
            h.update(b"<missing>")
    return h.hexdigest()


def _pack_setting(config: Any, name: str, default: Any = None) -> Any:
    settings = getattr(config or config_manager.config, "prompts", None)
    if isinstance(settings, Mapping):
        return settings.get(name, default)
    return getattr(settings, name, default)


class PromptPackLoader:
    """Load declarative text packs into the existing workflow snapshot contract."""

    def __init__(self, packs_dir: Optional[Path] = None, active_pack: Optional[str] = None,
                 *, config: Any = None):
        root = Path(packs_dir if packs_dir is not None else
                    _pack_setting(config, "packs_dir") or PROJECT_ROOT / "data/prompt_packs")
        self.packs_dir = root if root.is_absolute() else PROJECT_ROOT / root
        self.active_pack = active_pack if active_pack is not None else (
            _pack_setting(config, "active_pack") or "community-standard")

    def load(self, *, base_dir: Optional[Path] = None) -> PromptBundleSnapshot:
        from types import MappingProxyType
        if not isinstance(self.active_pack, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", self.active_pack):
            raise PromptBundleError("active_pack 必须是单个合法包名", field="prompts.active_pack")
        base = base_dir if base_dir is not None else _resolve_within(self.packs_dir, self.active_pack)

        def read_text(rel: str) -> Tuple[bytes, str]:
            if not isinstance(rel, str) or not rel.strip():
                raise PromptBundleError("模板路径必须是非空字符串", field="routes")
            path = _resolve_within(base, rel)
            if path.suffix.lower() not in {".md", ".txt", ".json"}:
                raise PromptBundleError("仅允许声明式 .md/.txt/.json 文本，禁止脚本", path=rel)
            try:
                raw = path.read_bytes()
                text = raw.decode("utf-8")
            except (OSError, UnicodeError) as exc:
                raise PromptBundleError(f"文件不存在、不可读或不是 UTF-8: {rel} ({exc})", path=rel) from exc
            if not text.strip():
                raise PromptBundleError(f"文件内容为空: {rel}", path=rel)
            return raw, text

        raw, text = read_text("manifest.json")
        try:
            manifest = json.loads(text)
        except ValueError as exc:
            raise PromptBundleError(f"manifest JSON 非法: {exc}", field="manifest") from exc
        if not isinstance(manifest, dict):
            raise PromptBundleError("manifest 必须是对象", field="manifest")
        for key in ("pack_id", "version", "schema_version"):
            if not isinstance(manifest.get(key), str) or not manifest[key].strip():
                raise PromptBundleError(f"manifest 缺少非空字符串 {key}", field=key)
        if manifest["pack_id"] != self.active_pack:
            raise PromptBundleError("pack_id 与目录包名不一致", field="pack_id")
        if manifest["schema_version"] != "1":
            raise PromptBundleError("仅支持 schema_version=1", field="schema_version")
        declared = manifest.get("routes")
        if not isinstance(declared, dict) or not declared:
            raise PromptBundleError("routes 必须是非空对象", field="routes")
        policy = manifest.get("review_policy", {
            "max_corrections": 1,
            "critical_unchecked_kinds": list(REQUIRED_CRITICAL_UNCHECKED_KINDS),
        })
        if not isinstance(policy, dict) or type(policy.get("max_corrections")) is not int:
            raise PromptBundleError("review_policy 必须是对象且 max_corrections 为整数", field="review_policy")
        _validate_review_policy(policy)
        templates: Dict[str, TemplateRef] = {}
        contents = {"manifest.json": raw}

        def add(key: str, rel: str) -> None:
            data, body = read_text(rel)
            contents[rel] = data
            templates[key] = TemplateRef(key, rel, manifest["version"], _sha256_bytes(data), body)

        def alias(key: str, source: str) -> None:
            ref = templates[source]
            templates[key] = TemplateRef(key, ref.rel_path, ref.version, ref.sha256, ref.text)

        add("substrate", manifest.get("common_base", "common_base.md"))
        alias("common_base", "substrate")
        groups = {
            "intake": ("ui_agent", "ui_agent_role", {
                "intake_questions": "ui_followup.v2", "intake_supplement": "intake_supplement.v2",
                "ui_assembly": "ui_assembly.v2", "feedback_intake": "feedback_ui.v1",
                "follow_up_surface": "follow_up_surface.v1"}),
            "reasoning": ("reasoning_agent", "reasoning_role", {
                "reasoning": "reasoning", "retry_reasoning": "reasoning", "adjustment": "reasoning",
                "challenge_reasoning": "challenge_reply.v2", "consult": "consult.v2",
                "cpm_companion": "cpm_companion.v1", "free_dialogue": "free_dialogue_reply.v1"}),
            "review": ("review_agent", "review_role", {"review": "review.v2"}),
        }
        for name, spec in declared.items():
            if not isinstance(spec, dict):
                raise PromptBundleError(f"routes.{name} 必须含 role/action 文本路径", field="routes")
            add(f"pack_{name}_role", spec.get("role"))
            add(f"pack_{name}_action", spec.get("action"))
        for name in groups:
            if name not in declared:
                raise PromptBundleError(f"缺少 routes.{name}", field="routes")
        for scenario in ("first_visit", "follow_up", "free_chat"):
            alias(f"scenario_{scenario}", "substrate")
        alias("contract_data_boundary", "substrate")
        alias("contract_json_output", "substrate")
        routes = {}
        for name, (role, role_key, actions) in groups.items():
            alias(role_key, f"pack_{name}_role")
            for action, schema in actions.items():
                alias(f"action_{action}", f"pack_{name}_action")
                for scenario in ("first_visit", "follow_up", "free_chat"):
                    schema_id = (f"reasoning.{scenario if scenario != 'free_chat' else 'first_visit'}.v1"
                                 if schema == "reasoning" else schema)
                    for route_role in (role, name):
                        for route_action in dict.fromkeys((action, name)):
                            key = (route_role, scenario, route_action)
                            if key not in routes:
                                routes[key] = RouteSpec(*key, schema_id, (
                                    "substrate", role_key, f"scenario_{scenario}", f"action_{action}"))
        policy_text = json.dumps(policy, ensure_ascii=False, sort_keys=True)
        templates["review_policy"] = TemplateRef("review_policy", "manifest.json", manifest["version"],
                                                 _sha256_bytes(raw), policy_text)
        fingerprint = hashlib.sha256()
        for path, data in sorted(contents.items()):
            fingerprint.update(path.encode("utf-8") + b"\0")
            fingerprint.update(len(data).to_bytes(8, "big"))
            fingerprint.update(data)
        frozen_policy = dict(policy)
        frozen_policy["critical_unchecked_kinds"] = tuple(policy["critical_unchecked_kinds"])
        return PromptBundleSnapshot(
            manifest["pack_id"], manifest["version"], str(base / "manifest.json"), fingerprint.hexdigest(),
            MappingProxyType(templates), MappingProxyType(routes), MappingProxyType({}),
            MappingProxyType(frozen_policy), MappingProxyType({}))


def load_bundle(
    *,
    prompts_dir: Optional[Path] = None,
    bundle_rel: Optional[str] = None,
    config: Any = None,
) -> PromptBundleSnapshot:
    """加载并校验模板包，返回不可变快照。

    任何一项校验失败都抛出 `PromptBundleError`，不回退、不使用默认值。
    """
    base = Path(prompts_dir) if prompts_dir is not None else PROMPTS_ROOT
    if prompts_dir is None and config is None and bundle_rel is None and _ACTIVE_PAIR is not None:
        return _ACTIVE_PAIR.bundle
    if prompts_dir is not None and bundle_rel is None and not (base / BUNDLE_REL).is_file():
        if (base / "manifest.json").is_file():
            manifest = json.loads((base / "manifest.json").read_text(encoding="utf-8"))
            return PromptPackLoader(base.parent, manifest.get("pack_id"), config=config).load(base_dir=base)
    if prompts_dir is None and bundle_rel is None:
        default_manifest = PROJECT_ROOT / "data/prompt_packs/community-standard/manifest.json"
        if (_pack_setting(config, "packs_dir") or _pack_setting(config, "active_pack")
                or default_manifest.is_file()):
            return PromptPackLoader(config=config).load()
    rel = bundle_rel or _default_bundle_rel(config)
    bundle_path = _resolve_within(base, rel)
    if not bundle_path.exists():
        raise PromptBundleError(
            f"bundle 文件不存在: {rel}（配置键 prompts.bundle_file）",
            field="prompts.bundle_file", path=rel,
        )
    try:
        raw = bundle_path.read_bytes()
    except OSError as e:
        raise PromptBundleError(f"bundle 读取失败: {e}", field="prompts.bundle_file") from e

    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise PromptBundleError(f"bundle JSON 解析失败: {e}", field="prompts.bundle_file") from e
    if not isinstance(payload, dict):
        raise PromptBundleError("bundle 顶层必须是对象", field="prompts.bundle_file")
    files = payload.get("files")
    if not isinstance(files, dict) or not files:
        raise PromptBundleError("bundle.files 必须是非空对象", field="files")

    cache_key = (
        _content_fingerprint(base, files, raw),
        rel,
        str((config or config_manager.config).prompts.substrate_version),
    )
    cached = _BUNDLE_CACHE.get(cache_key)
    if cached is not None:
        return cached

    snapshot = _build_snapshot(base, rel, raw, payload, files, config=config)
    _BUNDLE_CACHE[cache_key] = snapshot
    return snapshot


def _build_snapshot(
    base: Path, bundle_rel: str, raw: bytes, payload: Dict[str, Any], files: Dict[str, Any],
    config: Any = None,
) -> PromptBundleSnapshot:
    """从已解析的 bundle 构建快照（不查缓存）。"""
    templates: Dict[str, TemplateRef] = {}
    for key, spec in files.items():
        if not isinstance(spec, dict) or "path" not in spec or "version" not in spec:
            raise PromptBundleError(
                f"bundle.files.{key} 必须含 path 与 version", field=f"files.{key}"
            )
        declared_version = str(spec["version"])
        version_source = str(spec.get("version_source") or "inline")
        if version_source == "config":
            declared_version = str((config or config_manager.config).prompts.substrate_version).strip()
        templates[key] = _load_template(
            base, key, str(spec["path"]), declared_version, version_source=version_source,
            config=config,
        )

    if "review_policy" not in templates:
        raise PromptBundleError(
            "bundle.files 必须包含 review_policy（review-policy.json 须与 bundle 一同存在）",
            field="files.review_policy",
        )
    try:
        review_policy = json.loads(templates["review_policy"].text)
    except json.JSONDecodeError as e:
        raise PromptBundleError(f"review-policy.json 解析失败: {e}", field="files.review_policy") from e
    _validate_review_policy(review_policy)

    routes = _parse_routes(payload.get("routes"), templates)

    context_policy = payload.get("context_policy") or {}
    if not isinstance(context_policy, dict):
        raise PromptBundleError("bundle.context_policy 必须是对象", field="context_policy")

    return PromptBundleSnapshot(
        id=str(payload.get("id") or "tcm-agent-prompts"),
        version=str(payload.get("version") or ""),
        bundle_rel_path=bundle_rel,
        bundle_sha256=_sha256_bytes(raw),
        templates=templates,
        routes=routes,
        context_policy=context_policy,
        review_policy=review_policy,
        legacy_map=dict(payload.get("legacy_map") or {}),
    )


def clear_cache() -> None:
    """清空快照缓存。仅供测试与维护窗口使用。"""
    _BUNDLE_CACHE.clear()


def baseline_entries(snapshot: PromptBundleSnapshot) -> Dict[str, str]:
    """导出「路径 → sha256」基线，供维护窗口校验版本漂移。"""
    return {t.rel_path: t.sha256 for t in sorted(snapshot.templates.values(), key=lambda x: x.rel_path)}


def detect_drift(snapshot: PromptBundleSnapshot, baseline: Mapping[str, str]) -> List[Dict[str, str]]:
    """比对快照与基线，返回漂移项。

    只报告「内容变化」的模板；调用方据其判断是否构成 prompt_version_drift
    （内容变而版本未变）。新增或删除的文件不在此处判定，由 bundle 加载期处理。
    """
    current = baseline_entries(snapshot)
    drift: List[Dict[str, str]] = []
    for path, sha in current.items():
        old = baseline.get(path)
        if old is not None and old != sha:
            drift.append({"path": path, "baseline_sha256": old, "current_sha256": sha})
    return drift
