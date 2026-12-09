import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

from app.core.config_manager import PROJECT_ROOT


class MenuValidationError(ValueError):
    pass


@dataclass(frozen=True)
class NavigationAsset:
    groups: Dict[str, Dict[str, Any]]
    entries: Dict[str, Dict[str, Any]]


@dataclass(frozen=True)
class NavigationAssets:
    traditional: NavigationAsset
    lifestyle: NavigationAsset


@dataclass(frozen=True)
class ResolvedMenu:
    disease_id: Optional[str]
    group_id: Optional[str]
    label: str


def _load_asset(path: Path, schema: str, revision: str) -> NavigationAsset:
    if not path.exists():
        raise MenuValidationError(f"菜单资产不存在: {path}")
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise MenuValidationError(f"菜单资产不可读: {path}") from exc
    if not isinstance(raw, dict) or raw.get("schema_version") != schema or raw.get("revision") != revision:
        raise MenuValidationError(f"菜单资产版本不匹配: {path}")
    groups_raw = raw.get("groups")
    entries_raw = raw.get("entries")
    if not isinstance(groups_raw, list) or not isinstance(entries_raw, list):
        raise MenuValidationError(f"菜单资产结构非法: {path}")
    groups: Dict[str, Dict[str, Any]] = {}
    for index, group in enumerate(groups_raw):
        if not isinstance(group, dict):
            raise MenuValidationError(f"菜单组非法: {path}[{index}]")
        group_id = group.get("id", group.get("groupId"))
        if not isinstance(group_id, str) or not group_id.strip() or group_id in groups:
            raise MenuValidationError(f"菜单组 ID 非法或重复: {path}[{index}]")
        if not isinstance(group.get("label"), str) or not group["label"].strip():
            raise MenuValidationError(f"菜单组标签为空: {path}[{index}]")
        if type(group.get("order")) is not int or group["order"] <= 0 or type(group.get("enabled")) is not bool:
            raise MenuValidationError(f"菜单组顺序或启用状态非法: {path}[{index}]")
        groups[group_id] = dict(group)
    entries: Dict[str, Dict[str, Any]] = {}
    for index, entry in enumerate(entries_raw):
        if not isinstance(entry, dict):
            raise MenuValidationError(f"菜单叶非法: {path}[{index}]")
        disease_id = entry.get("diseaseId")
        group_ids = entry.get("groupIds")
        if not isinstance(disease_id, str) or not disease_id.strip() or disease_id in entries:
            raise MenuValidationError(f"菜单叶 ID 非法或重复: {path}[{index}]")
        if not isinstance(group_ids, list) or not group_ids or any(not isinstance(group_id, str) or group_id not in groups for group_id in group_ids):
            raise MenuValidationError(f"菜单叶组引用非法: {path}[{index}]")
        if not isinstance(entry.get("plainLabel"), str) or not entry["plainLabel"].strip():
            raise MenuValidationError(f"菜单叶标签为空: {path}[{index}]")
        if type(entry.get("enabled")) is not bool:
            raise MenuValidationError(f"菜单叶启用状态非法: {path}[{index}]")
        entries[disease_id] = dict(entry)
    return NavigationAsset(groups=groups, entries=entries)


def load_navigation_assets(clinical_dir: Optional[Path] = None) -> NavigationAssets:
    base = clinical_dir or PROJECT_ROOT / "config" / "clinical"
    traditional = _load_asset(base / "traditional-navigation.json", "workbench_navigation.v1", "2026-11-24")
    lifestyle = _load_asset(base / "lifestyle-navigation.json", "lifestyle_navigation.v1", "2026-10-13")
    if set(traditional.groups) & set(lifestyle.groups) or set(traditional.entries) & set(lifestyle.entries):
        raise MenuValidationError("传统与现代菜单存在 ID 冲突")
    return NavigationAssets(traditional=traditional, lifestyle=lifestyle)


def resolve_menu_path(menu_ids: List[str], assets: Optional[NavigationAssets] = None) -> ResolvedMenu:
    assets = assets or load_navigation_assets()
    if not isinstance(menu_ids, list) or len(menu_ids) > 2 or any(not isinstance(value, str) or not value.strip() for value in menu_ids):
        raise MenuValidationError("menu_ids 必须为 0–2 个非空 ID")
    if not menu_ids:
        return ResolvedMenu(disease_id=None, group_id=None, label="")
    groups = {**assets.traditional.groups, **assets.lifestyle.groups}
    entries = {**assets.traditional.entries, **assets.lifestyle.entries}
    if len(menu_ids) == 1:
        menu_id = menu_ids[0]
        if menu_id in entries:
            entry = entries[menu_id]
            if not entry["enabled"]:
                raise MenuValidationError("菜单叶已禁用")
            return ResolvedMenu(disease_id=menu_id, group_id=entry["groupIds"][0], label=entry["plainLabel"])
        if menu_id in groups:
            group = groups[menu_id]
            if not group["enabled"]:
                raise MenuValidationError("菜单组已禁用")
            return ResolvedMenu(disease_id=None, group_id=menu_id, label=group["label"])
        raise MenuValidationError("菜单 ID 未登记")
    parent_id, child_id = menu_ids
    if parent_id not in groups or child_id not in entries:
        raise MenuValidationError("父子菜单路径不匹配")
    parent = groups[parent_id]
    child = entries[child_id]
    if not parent["enabled"] or not child["enabled"] or parent_id not in child["groupIds"]:
        raise MenuValidationError("父子菜单路径不匹配")
    return ResolvedMenu(disease_id=child_id, group_id=parent_id, label=child["plainLabel"])
