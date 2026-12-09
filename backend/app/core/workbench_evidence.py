"""工作台双源证据聚合。

只调用既有本地适配器，不修改自由对话 Schema。
当前适配器没有查询执行时限；本模块只记录等待耗时，不宣称语句已被中断。
"""
from __future__ import annotations

import re
import time
from collections.abc import Sequence
from typing import Any

from app.chatcore.catalog import FormulaCatalogAdapter
from app.chatcore.evidence import LocalClassicFtsAdapter, extract_cjk_terms
from app.core.workbench_observability import record_call

# 同名透传的定位与来源元数据（SPEC §5.2）：保留精确定位，禁止只剩书名。
_PASSTHROUGH_FIELDS = ("title", "locator", "provenance", "section")


def _project_item(item: Any, terms: Sequence[str] = ()) -> dict[str, Any]:
    """把 chatcore EvidenceItemV1 显式投影为工作台证据条目（SPEC §5.2）。

    显式投影而非 `model_dump()` 原样透传，是为了让相关度分 `score` 留在
    Adapter 内部——它只用于排序，进入模型上下文会被误读为证据强度。
    `exact_read` 只在适配器真实回读核验通过（verified）时为真。
    """
    raw = item.model_dump()
    projected = {
        "id": raw.get("evidence_id"),
        "uri": raw.get("source_ref"),
        "source_type": raw.get("kind"),
        "content": raw.get("content"),
        "content_sha256": raw.get("content_hash"),
        "exact_read": raw.get("verification") == "verified",
    }
    for field in _PASSTHROUGH_FIELDS:
        projected[field] = raw.get(field)
    projected.update(summary=None, excerpt=None)
    return _reading_copy(projected, terms)


_GENERIC_TERMS = {'寒热', '症状', '表现', '不适', '正常', '异常', '有', '无'}


def _positive_terms(values: Sequence[str]) -> list[str]:
    return sorted({term for value in values if isinstance(value, str)
                   for term in extract_cjk_terms(value) if term not in _GENERIC_TERMS})


def _applicability_conflict(text: str, profile: dict[str, Any]) -> bool:
    male = profile.get('gender') in ('male', '男')
    absent = ('none', 'no', 'not_pregnant', '否', '无', '未孕', '未妊娠', False)
    if ('产后' in text or '妊娠' in text or '孕妇' in text) and male:
        return True
    if ('妊娠' in text or '孕妇' in text) and profile.get('pregnancy_status') in absent:
        return True
    if '产后' in text and profile.get('menstrual_status') in ('未产', '未育'):
        return True
    season = str(profile.get('season') or '')
    if any(word in text for word in ('暑月', '盛夏', '夏月', '炎暑', '中暑', '暑湿')) and any(word in season for word in ('冬', '秋')):
        return True
    if any(word in text for word in ('严冬', '隆冬', '冬月')) and '夏' in season:
        return True
    age = profile.get('age')
    return bool(('小儿' in text or '婴幼儿' in text) and isinstance(age, (int, float))
                and not isinstance(age, bool) and age >= 18)


def _unbalanced_or_broken_fragment(sentence: str) -> bool:
    if re.match(r'^[)）\]】》〉」』、，,；;：:。！？!?]', sentence):
        return True
    for left, right in (('（', '）'), ('(', ')'), ('【', '】'), ('《', '》'), ('「', '」')):
        if sentence.count(left) != sentence.count(right):
            return True
    return False


def _reading_copy(projected: dict[str, Any], terms: Sequence[str],
                  profile: dict[str, Any] | None = None) -> dict[str, Any]:
    projected.update(summary=None, excerpt=None)
    terms = _positive_terms(terms)
    if not projected['exact_read'] or not terms:
        return projected
    content = projected['content'] or ''
    ranked = []
    indication = projected['source_type'] != 'formula'
    for index, line in enumerate(content.splitlines()):
        if projected['source_type'] == 'formula':
            if line.startswith(('主治', '功用', '功效')):
                indication = True
            elif re.match(r'^[^：:]{1,12}[：:]', line):
                indication = False
        if not indication or _applicability_conflict(line, profile or {}):
            continue
        for match in re.finditer(r'[^。！？；!?]+[。！？；!?]?', line):
            sentence = re.sub(r'[\x00-\x1f\x7f]', '', match.group())
            sentence = re.sub(r'\s+', ' ', sentence).strip()
            body = re.sub(r'^(?:方名|主治适应证|主治|功用|功效)[：:]?', '', sentence)
            hits = {term for term in terms if term in body
                    and not re.search(r'(?:无|不|未见|否认)' + re.escape(term)
                                      + r'|' + re.escape(term) + r'(?:已退|已消失)', body)}
            if (not hits or len(re.findall(r'[\u4e00-\u9fff]', body)) < 7
                    or len(sentence) > 240 or _unbalanced_or_broken_fragment(sentence)
                    or not re.search(r'[。！？；!?]$', sentence)
                    or _applicability_conflict(sentence, profile or {})):
                continue
            ranked.append((-len(hits), -max(map(len, hits)), index, sentence))
    if ranked:
        sentence = min(ranked)[-1]
        projected.update(summary=sentence if len(sentence) <= 52 else None, excerpt=sentence)
    return projected


def _classic(adapter: LocalClassicFtsAdapter, query: str, limit: int) -> dict[str, Any]:
    started = time.perf_counter()
    try:
        terms = extract_cjk_terms(query)
        status, items, excluded, reason = adapter.search_classics(query, limit=limit)
        mapped = {
            "ok": "ok",
            "no_match": "no_match",
            "verification_failed": "failure",
            "unavailable": "unavailable",
        }.get(status, "failure")
        error_code = "verification_failed" if status == "verification_failed" else (
            f"classic_{status}" if mapped == "failure" else None
        )
        return {
            "status": mapped,
            "items": [_project_item(item, terms) for item in items],
            "excluded": excluded,
            "error_code": error_code,
            "reason": reason,
            "duration_ms": round((time.perf_counter() - started) * 1000, 1),
            "interruption": "not_proven",
        }
    except Exception as exc:
        # 典籍源异常不得冒到接诊主链（D1）：该源记 failure 并写明原因，
        # 另一源已核验条目照常保留。
        return {
            "status": "failure", "items": [], "excluded": [],
            "error_code": "classic_query_error", "reason": str(exc),
            "duration_ms": round((time.perf_counter() - started) * 1000, 1),
            "interruption": "not_proven",
        }


def _formula(adapter: FormulaCatalogAdapter, query: str, limit: int) -> dict[str, Any]:
    started = time.perf_counter()
    try:
        terms = extract_cjk_terms(query)
        search_with_indications = getattr(adapter, 'search_with_indications', None)
        items = (search_with_indications(query, terms, limit=limit) if search_with_indications
                 else adapter.search_formula(query, limit=limit))
        verified = []
        excluded = []
        for item in items:
            stable_id = item.source_ref.rsplit("/", 1)[-1]
            if adapter.verify_formula(stable_id, item.content_hash):
                verified.append(_project_item(item, terms))
            else:
                excluded.append({"id": item.evidence_id, "reason": "verification_mismatch"})
        status = "ok" if verified else ("failure" if excluded else "no_match")
        return {
            "status": status, "items": verified, "excluded": excluded,
            "error_code": None, "reason": None,
            "duration_ms": round((time.perf_counter() - started) * 1000, 1),
            "interruption": "not_applicable",
        }
    except Exception as exc:
        return {
            "status": "unavailable" if isinstance(exc, (FileNotFoundError, PermissionError)) else "failure",
            "items": [], "excluded": [],
            "error_code": "formula_query_error", "reason": str(exc),
            "duration_ms": round((time.perf_counter() - started) * 1000, 1),
            "interruption": "not_applicable",
        }


def collect_evidence(
    query: str, limit: int = 5, *, frozen_terms: dict[str, Sequence[str]] | None = None,
    profile_context: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """实际尝试典籍与方剂两源；有冻结词分层时，不回退到未分层原话。"""
    if frozen_terms is not None:
        def terms(status):
            return {text.strip() for text in frozen_terms.get(status, ()) if isinstance(text, str) and text.strip()}

        excluded = set(_positive_terms(list(terms('denied') | terms('unknown')
                                             | terms('resolved') | terms('unobserved'))))
        query = '，'.join(term for term in _positive_terms(list(terms('observed')))
                         if not any(blocked in term for blocked in excluded))
    classic = _classic(LocalClassicFtsAdapter(), query, limit)
    formula = _formula(FormulaCatalogAdapter(), query, limit)
    items = [_reading_copy(item, extract_cjk_terms(query), profile_context)
             for item in classic["items"] + formula["items"]]
    statuses = {classic["status"], formula["status"]}
    if items:
        status = "ok"
    elif "failure" in statuses:
        status = "failure"
    elif "unavailable" in statuses:
        status = "unavailable"
    else:
        status = "no_match"
    record_call(
        seat="workbench_evidence", action="collect",
        duration_ms=classic["duration_ms"] + formula["duration_ms"],
        classic_status=classic["status"], formula_status=formula["status"],
    )
    return {
        "status": status,
        "source_status": {"classic": classic["status"], "formula": formula["status"]},
        "items": items,
        "excluded": classic["excluded"] + formula["excluded"],
        "errors": [x for x in (classic["reason"], formula["reason"]) if x],
        # 知识缺口只由「失败或不可用」定义：一源 ok、另一源正常未命中不是缺口。
        "knowledge_gap": bool(statuses & {"failure", "unavailable"}),
        "duration_ms": round(classic["duration_ms"] + formula["duration_ms"], 1),
        "query_interruption": "sqlite_statement_interruption_not_proven",
    }
