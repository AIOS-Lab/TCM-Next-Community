"""domain.rule_asset_guard

规则资产安全守卫：写入共享交互资产前的强制校验。

契约依据（SPEC §11.3 / 附录 B.1，独立审阅 P1-3 修复）：
- 患者字段双重硬断言：结构扫描 + 值字段实体识别。
  单靠字段名扫描无法捕获 JIT 把患者叙事烘焙进自由文本值字段的泄漏向量
  （如 archetype.plain_label / tcm_label / evidence_ref / option.label）。
- 规则即数据：禁止 eval / Function 构造或由生成内容拼接可执行代码。

任一命中即拒绝写入；本模块只做判定与报告，不负责 IO。
"""

import re
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set

# ---------- 结构扫描：键名黑名单 ----------
FORBIDDEN_KEY_NAMES: Set[str] = {
    "profile_id", "profileid", "profile",
    "episode_id", "episodeid", "episode",
    "draft_id", "draftid",
    "generation_id", "generationid",
    "patient", "patient_id", "patientid",
    "姓名", "病人姓名", "患者姓名", "就诊人",
    "手机号", "电话", "联系方式", "身份证", "证件号",
    "主诉", "主诉原文", "自述", "患者自述",
}

# ---------- 值字段实体识别 ----------
PHONE_PATTERN = re.compile(r"(?<!\d)(1[3-9]\d{9})(?!\d)")
ID_CARD_PATTERN = re.compile(r"(?<!\d)(\d{17}[\dXx]|\d{15})(?!\d)")
DATETIME_PATTERN = re.compile(
    r"(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}[日号]?)|(\d{1,2}[月]\d{1,2}[日号])"
)

# ---------- 可执行串扫描 ----------
EXECUTABLE_PATTERNS = (
    re.compile(r"\beval\s*\("),
    re.compile(r"\bFunction\s*\("),
    re.compile(r"\bexec\s*\("),
    re.compile(r"\b__import__\s*\("),
    re.compile(r"\bsubprocess\b"),
    re.compile(r"\bos\.system\b"),
    re.compile(r"\brequire\s*\("),
    re.compile(r"\bimport\s+[A-Za-z_]"),
    re.compile(r"<script", re.IGNORECASE),
    re.compile(r"\$\{[^}]*\}"),
    re.compile(r"\bon\w+\s*=\s*[\"']"),  # 内联事件属性
)

# 参与值字段扫描的自由文本键名（不区分大小写、只看末段）
_FREE_TEXT_KEY_HINTS = (
    "label", "plain_label", "tcm_label", "sub_label", "evidence_ref",
    "hint", "note", "description", "text", "title", "name", "ref",
)


class RuleAssetViolation(ValueError):
    """规则资产违反安全约束"""


def _walk(obj: Any, path: str = "$"):
    """深度遍历，产出 (path, key, value)。"""
    if isinstance(obj, dict):
        for k, v in obj.items():
            child = f"{path}.{k}"
            yield child, str(k), v
            yield from _walk(v, child)
    elif isinstance(obj, (list, tuple)):
        for i, v in enumerate(obj):
            child = f"{path}[{i}]"
            yield child, "", v
            yield from _walk(v, child)


def _is_free_text_field(path: str, key: str) -> bool:
    lowered = f"{key}{path}".lower()
    return any(hint in lowered for hint in _FREE_TEXT_KEY_HINTS)


def _structural_scan(asset: Dict[str, Any]) -> List[str]:
    """结构扫描：键名黑名单命中即违规。"""
    hits: List[str] = []
    for path, key, _ in _walk(asset):
        normalized = key.strip().lower()
        if normalized in FORBIDDEN_KEY_NAMES or key.strip() in FORBIDDEN_KEY_NAMES:
            hits.append(f"结构扫描命中禁用键名：{key}（路径 {path}）")
    return hits


def _entity_scan(asset: Dict[str, Any]) -> List[str]:
    """值字段高确信实体识别：手机号/证件号/日期时间。"""
    hits: List[str] = []
    for path, key, value in _walk(asset):
        if not isinstance(value, str) or not value.strip():
            continue
        if not _is_free_text_field(path, key):
            continue
        text = value.strip()
        if PHONE_PATTERN.search(text):
            hits.append(f"值字段内嵌手机号：{path} = {text!r}")
        if ID_CARD_PATTERN.search(text):
            hits.append(f"值字段内嵌证件号：{path} = {text!r}")
        if DATETIME_PATTERN.search(text):
            hits.append(f"值字段内嵌日期时间：{path} = {text!r}")
    return hits


def _patient_name_scan(asset: Dict[str, Any], patient_names: Optional[Iterable[str]] = None) -> List[str]:
    """当前就诊人真实姓名精准比对。

    仅针对已知患者姓名进行字面包含拦截，绝不通过模糊正则全网盲猜称呼或姓氏，
    彻底杜绝将合规临床表述（如'患者自述'、'慢性胸闷'）误判为泄密的假阳性。
    """
    if not patient_names:
        return []
    names = set()
    if isinstance(patient_names, str):
        candidate = patient_names.strip()
        if len(candidate) >= 2:
            names.add(candidate)
    else:
        for n in patient_names:
            if isinstance(n, str):
                c = n.strip()
                if len(c) >= 2:
                    names.add(c)
    if not names:
        return []

    hits: List[str] = []
    for path, key, value in _walk(asset):
        if not isinstance(value, str) or not value.strip():
            continue
        if not _is_free_text_field(path, key):
            continue
        text = value.strip()
        for name in names:
            if name in text:
                hits.append(f"值字段内嵌当前就诊人真实姓名：{path} 包含 {name!r}")
    return hits


def _executable_scan(asset: Dict[str, Any]) -> List[str]:
    """可执行串扫描：规则必须是数据，不得夹带代码。"""
    hits: List[str] = []
    for path, _key, value in _walk(asset):
        if not isinstance(value, str):
            continue
        for pattern in EXECUTABLE_PATTERNS:
            if pattern.search(value):
                hits.append(f"检出可执行串（{pattern.pattern}）：{path} = {value[:60]!r}")
                break
    return hits


def scan(asset: Dict[str, Any],
         patient_names: Optional[Iterable[str]] = None,
         session_texts: Optional[Iterable[str]] = None) -> List[str]:
    """对规则资产执行全部安全扫描，返回违规描述列表（空列表表示通过）。

    安全维度：
    1. 代码注入防护（_executable_scan）
    2. 结构黑名单（_structural_scan）
    3. 确凿特征实体（手机号、证件号，_entity_scan）
    4. 当前就诊人真实姓名精准比对（_patient_name_scan）
    """
    # 兼容历史 session_texts 传参，若传入字符串或名字列表，优先作为 patient_names
    target_names = patient_names
    if target_names is None and session_texts:
        # 如果 session_texts 传的是短文本（如病人姓名），兼容传入
        target_names = [t for t in session_texts if isinstance(t, str) and 2 <= len(t.strip()) <= 4]

    violations: List[str] = []
    violations.extend(_executable_scan(asset))
    violations.extend(_structural_scan(asset))
    violations.extend(_entity_scan(asset))
    violations.extend(_patient_name_scan(asset, target_names))
    return violations


def assert_writable(asset: Dict[str, Any],
                    patient_names: Optional[Iterable[str]] = None,
                    session_texts: Optional[Iterable[str]] = None) -> None:
    """写入共享交互资产前的强制断言。

    任一违规即抛出 RuleAssetViolation 并列出全部问题；
    严禁静默丢弃或降级为成功（AGENTS.md「失败不假成功」红线）。
    """
    violations = scan(asset, patient_names=patient_names, session_texts=session_texts)
    if violations:
        raise RuleAssetViolation("；".join(violations))
