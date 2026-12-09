"""app.chatcore.catalog

只读处方目录适配器（FormulaCatalogAdapter）：
- 仅提供只读访问，绝对不修改原始 JSONL 文件。
- 提供方剂精确索引与关键词匹配。
- 产出带完整 64 位 SHA-256 哈希与 stable_id 定位符的 EvidenceItemV1。
"""

import hashlib
import json
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set

from app.chatcore.schemas import EvidenceItemV1
from app.core.config_manager import PROJECT_ROOT

DEFAULT_JSONL_PATH = PROJECT_ROOT / "data" / "demo_kb" / "classics_shanghan_jingui.jsonl"
DEFAULT_ALIAS_PATH = PROJECT_ROOT / "data" / "demo_kb" / "prescription_aliases.json"

_CLASSICAL_FORMULA_SOURCES = (
    "伤寒论", "金匮要略", "温病条辨", "千金方", "千金要方", "千金翼方",
    "脾胃论", "景岳全书", "医方集解", "太平惠民和剂局方", "小儿药证直诀",
    "兰室秘藏", "内外伤辨惑论", "医宗金鉴", "丹溪心法", "医学心悟", "时病论",
)
_CLASSICAL_SOURCE_BONUS = 1.25
_HISTORICAL_SOURCE_BONUS = 1.1


def _classical_source_bonus(record: Dict[str, Any]) -> float:
    if record.get("is_classic") or record.get("source_type") == "经典":
        return _CLASSICAL_SOURCE_BONUS
    source = str(record.get("source_name") or "")
    return _HISTORICAL_SOURCE_BONUS if any(title in source for title in _CLASSICAL_FORMULA_SOURCES) else 0.0


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class FormulaCatalogAdapter:
    """权威规范化处方库只读适配器。"""

    def __init__(
        self,
        jsonl_path: Optional[Path] = None,
        alias_path: Optional[Path] = None,
    ):
        self.jsonl_path = Path(jsonl_path or DEFAULT_JSONL_PATH)
        self.alias_path = Path(alias_path or DEFAULT_ALIAS_PATH)
        self._initialized = False
        self._by_name: Dict[str, List[Dict[str, Any]]] = {}
        self._by_stable_id: Dict[str, Dict[str, Any]] = {}
        self._aliases: Dict[str, str] = {}
        self._classic_names: Set[str] = {}

    def _ensure_loaded(self) -> None:
        """按需只读加载索引（内存消耗约数十 MB，秒级初始化）。"""
        if self._initialized:
            return

        if not self.jsonl_path.exists():
            # 允许文件不存在时标记为空目录，不中断启动
            self._initialized = True
            return

        # 加载别名表
        if self.alias_path.exists():
            try:
                with open(self.alias_path, "r", encoding="utf-8") as f:
                    raw_aliases = json.load(f)
                    if isinstance(raw_aliases, dict):
                        self._aliases = {k.strip(): v.strip() for k, v in raw_aliases.items() if k and v}
            except Exception:
                self._aliases = {}

        # 加载并索引规范处方库
        classic_set: Set[str] = set()
        with open(self.jsonl_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    record = json.loads(line)
                except Exception:
                    continue

                fname = str(record.get("formula_name") or "").strip()
                if not fname:
                    continue

                stable_id = str(record.get("stable_id") or record.get("id") or f"{fname}_{len(self._by_stable_id)}").strip()
                record["stable_id"] = stable_id
                if record.get("original_text"):
                    record.setdefault("source_name", record.get("source", ""))
                    record.setdefault("indication_text", record["original_text"])
                    record.setdefault("is_classic", True)
                self._by_stable_id[stable_id] = record

                if fname not in self._by_name:
                    self._by_name[fname] = []
                self._by_name[fname].append(record)

                if record.get("is_classic"):
                    classic_set.add(fname)

        self._classic_names = classic_set
        self._initialized = True

    @property
    def total_count(self) -> int:
        self._ensure_loaded()
        return len(self._by_stable_id)

    def format_formula_content(self, record: Dict[str, Any]) -> str:
        """生成标准方剂证据正文字符串。"""
        fname = record.get("formula_name", "")
        source = record.get("source_name") or record.get("source_text") or "未知出处"
        comp = record.get("composition_text") or "未载组成"
        indication = record.get("indication_text") or "未载主治"
        prep = record.get("preparation_text") or ""
        contra = record.get("contraindication_text") or ""

        parts = [
            f"方名：{fname}",
            f"出处：{source}",
            f"组成：{comp}",
            f"主治适应证：{indication}",
        ]
        if prep:
            parts.append(f"制法用法：{prep}")
        if contra:
            parts.append(f"禁忌：{contra}")
        return "\n".join(parts)

    def search_formula(
        self, query: str, limit: int = 5, *, indication_terms: Sequence[str] = (),
    ) -> List[EvidenceItemV1]:
        """优先匹配方名和别名；显式提供症状词时再按库载主治匹配。"""
        self._ensure_loaded()
        if not query or not query.strip():
            return []

        q = query.strip()
        matched_records: List[Dict[str, Any]] = []
        seen_ids: Set[str] = set()

        # 1. 查询词自身或别名完全匹配
        candidates_to_try = [q]
        if q in self._aliases:
            candidates_to_try.append(self._aliases[q])

        for target in candidates_to_try:
            if target in self._by_name:
                for rec in self._by_name[target]:
                    sid = rec["stable_id"]
                    if sid not in seen_ids:
                        matched_records.append(rec)
                        seen_ids.add(sid)

        # 2. 查询词包含已有方剂名（例如 query 为 "请问伤寒论麻黄汤怎么化裁" 包含 "麻黄汤"）
        if len(matched_records) < limit:
            # 优先从经典方名匹配
            for cname in sorted(self._classic_names):
                if cname in q and cname in self._by_name:
                    for rec in self._by_name[cname]:
                        sid = rec["stable_id"]
                        if sid not in seen_ids:
                            matched_records.append(rec)
                            seen_ids.add(sid)
                        if len(matched_records) >= limit:
                            break
                if len(matched_records) >= limit:
                    break

        terms = {term.strip() for term in indication_terms if term.strip()}
        if terms and len(matched_records) < limit:
            ranked = []
            for sid, record in self._by_stable_id.items():
                if sid in seen_ids:
                    continue
                indication = str(record.get("indication_text") or "")
                hits = [term for term in terms if term in indication]
                if hits:
                    score = len(hits) + _classical_source_bonus(record)
                    ranked.append((-score, -max(map(len, hits)), sid, record))
            matched_records.extend(entry[3] for entry in sorted(ranked)[:limit - len(matched_records)])

        # 3. 截断到 limit
        selected = matched_records[:limit]

        # 4. 组装 EvidenceItemV1
        results: List[EvidenceItemV1] = []
        for idx, rec in enumerate(selected, start=1):
            content = self.format_formula_content(rec)
            c_hash = _sha256_text(content)
            stable_id = rec["stable_id"]
            fname = rec.get("formula_name", "")
            item = EvidenceItemV1(
                evidence_id=f"ev-formula-{idx:03d}",
                kind="formula",
                title=fname,
                locator=f"stable_id={stable_id}",
                source_ref=f"catalog://formula/stable_id/{stable_id}",
                content=content,
                content_hash=c_hash,
                provenance="formula_catalog",
                verification="verified",
                score=1.0 if fname in q else 0.8,
            )
            results.append(item)

        return results

    def search_with_indications(self, query: str, terms: Sequence[str], limit: int = 5) -> List[EvidenceItemV1]:
        return self.search_formula(query, limit=limit, indication_terms=terms)

    def get_formula_by_ref(self, target_id: str, label: Optional[str] = None) -> Optional[EvidenceItemV1]:
        self._ensure_loaded()
        record = self._by_stable_id.get(target_id)
        if record is None and label:
            records = self._by_name.get(label) or self._by_name.get(self._aliases.get(label, "")) or []
            record = records[0] if records else None
        if record is None:
            return None
        content = self.format_formula_content(record)
        return EvidenceItemV1(
            evidence_id=f"ev-formula-mention-{record['stable_id']}",
            kind="formula", title=str(record.get("formula_name") or ""),
            locator=f"stable_id={record['stable_id']}",
            source_ref=f"catalog://formula/stable_id/{record['stable_id']}",
            content=content, content_hash=_sha256_text(content), provenance="formula_catalog", verification="verified", score=1.0,
        )

    def find_best_formula(self, name: str, source_hint: Optional[str] = None) -> Optional[EvidenceItemV1]:
        """后置反向循证：根据主对话提及的方名（兼容中成药剂型后缀）与出处提示，精准从标准处方库召回权威条目。"""
        self._ensure_loaded()
        if not name or not name.strip():
            return None
        raw = name.strip()
        candidates = [raw]
        clean = raw
        for sfx in ("制剂", "软胶囊", "胶囊", "滴丸", "颗粒", "口服液", "丸剂", "片剂", "水剂", "浸膏", "水", "片", "液"):
            if clean.endswith(sfx):
                clean = clean[:-len(sfx)]
                break
        for sfx in ("散", "丸", "汤", "饮", "丹", "膏"):
            cand = clean + sfx
            if cand not in candidates:
                candidates.append(cand)
        if clean not in candidates:
            candidates.append(clean)

        matched_record = None
        for c in candidates:
            recs = self._by_name.get(c) or self._by_name.get(self._aliases.get(c, "")) or []
            if recs:
                if source_hint:
                    clean_hint = source_hint.replace("《", "").replace("》", "").strip()
                    for r in recs:
                        r_source = str(r.get("source_name") or "")
                        if clean_hint and clean_hint in r_source:
                            matched_record = r
                            break
                if matched_record is None:
                    classic_recs = [r for r in recs if r.get("is_classic")]
                    matched_record = classic_recs[0] if classic_recs else recs[0]
                break

        if not matched_record:
            return None

        content = self.format_formula_content(matched_record)
        sid = matched_record["stable_id"]
        return EvidenceItemV1(
            evidence_id=f"ev-formula-grounded-{sid}",
            kind="formula",
            title=str(matched_record.get("formula_name") or raw),
            locator=f"stable_id={sid}",
            source_ref=f"catalog://formula/stable_id/{sid}",
            content=content,
            content_hash=_sha256_text(content),
            provenance="formula_catalog",
            verification="verified",
            score=1.0,
        )

    def verify_formula(self, stable_id: str, content_hash: str) -> bool:
        """根据 stable_id 回读并核验内容哈希是否一致。"""
        self._ensure_loaded()
        rec = self._by_stable_id.get(stable_id)
        if not rec:
            return False
        expected_content = self.format_formula_content(rec)
        return _sha256_text(expected_content) == content_hash


# 全局单例
formula_catalog_adapter = FormulaCatalogAdapter()
