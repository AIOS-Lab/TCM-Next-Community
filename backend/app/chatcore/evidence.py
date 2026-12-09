"""app.chatcore.evidence

古籍全文（FTS5 bigram-v1）与标准处方证据编排与来源核验器：
- 只读打开 SQLite FTS5 数据库 (mode=ro)。
- 自动执行中文查询词向 bigram-v1 索引格式转换与多级召回。
- 在 content_raw 中精确定位条文段落、篇章 (<篇名>) 与字符偏移 (start_offset:end_offset)。
- 服务端强制回读核验 64 位 SHA-256 哈希，未通过核验的条目移入 excluded 并标记 verification_failed。
"""

import hashlib
import re
import sqlite3
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from app.chatcore.catalog import FormulaCatalogAdapter, formula_catalog_adapter
from app.chatcore.schemas import EvidenceItemV1, FreeDialogueEvidenceBundleV1
from app.core.config_manager import PROJECT_ROOT

DEFAULT_FTS_DB_PATH = PROJECT_ROOT / "data" / "demo_kb" / "knowledge_fts.db"

# 中文停用虚词与常见疑问词（仅用于辅助提取检索关键词，不做任何医学意图分类）
_STOP_WORDS = (
    "请问", "有什么", "是什么", "怎么", "如何", "为什么", "为何", "哪些", "哪个",
    "有没有", "是不是", "能不能", "可以", "不同", "区别", "差异", "关系",
    "作用", "意思", "解释", "分析", "讨论", "一下", "如果", "假如",
    "换成", "改成", "或者", "以及", "和", "与", "的", "了", "吗", "呢", "吧", "啊",
    "证", "症", "病",
)
_FORMULA_SUFFIXES = ("汤", "散", "丸", "饮", "膏", "丹", "颗粒", "胶囊")
_SYMPTOM_ANCHOR_TERMS = ("舌", "脉", "痛", "寒", "热", "汗", "渴", "便", "眠")

_CJK_CHUNK_RE = re.compile(r"[\u4e00-\u9fa5]{2,}")
_SECTION_RE = re.compile(r"<篇名>([^\n\r<]+)")
_PRONOUN_HINTS = ("它", "这个方", "此方", "该方", "这首方", "此证", "这个证", "两方", "二方", "若兼", "如果把")


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def extract_cjk_terms(query: str) -> List[str]:
    """从自然语言问题中提取有意义的中文检索词块。"""
    if not query:
        return []
    # 优先提取书名号与已知词
    book_matches = re.findall(r"《([^》]+)》", query)
    cleaned = query
    for bm in book_matches:
        cleaned = cleaned.replace(f"《{bm}》", " ")
    for sw in sorted(_STOP_WORDS, key=len, reverse=True):
        cleaned = cleaned.replace(sw, " ")

    raw_chunks = _CJK_CHUNK_RE.findall(cleaned)
    terms: List[str] = []
    for bm in book_matches:
        clean_bm = "".join(_CJK_CHUNK_RE.findall(bm))
        if clean_bm and clean_bm not in terms:
            terms.append(clean_bm)

    for ch in raw_chunks:
        if len(ch) >= 2 and ch not in terms:
            terms.append(ch)

    if not terms:
        raw_cjk = "".join(_CJK_CHUNK_RE.findall(query))
        if len(raw_cjk) >= 2:
            terms.append(raw_cjk)
    return terms



def term_to_bigrams(term: str) -> List[str]:
    """将连续中文词转换为 bigram-v1 二字词列表。"""
    clean = "".join(c for c in term if "\u4e00" <= c <= "\u9fa5")
    if len(clean) < 2:
        return [clean] if clean else []
    return [clean[i : i + 2] for i in range(len(clean) - 1)]


def build_fts_match_expressions(query: str) -> List[str]:
    """生成由严到宽的 FTS5 MATCH 表达式候选列表。"""
    terms = extract_cjk_terms(query)
    if not terms:
        return []

    all_bigrams: List[str] = []
    term_clauses: List[str] = []
    for t in terms:
        bgs = term_to_bigrams(t)
        if not bgs:
            continue
        for b in bgs:
            if b not in all_bigrams:
                all_bigrams.append(b)
        clause = "(" + " AND ".join(f'"{b}"' for b in bgs[:6]) + ")"
        term_clauses.append(clause)

    expressions: List[str] = []
    # 1. 所有词组同时满足 (AND)
    if len(term_clauses) > 1:
        expressions.append(" AND ".join(term_clauses[:4]))
    # 2. 单个核心词组精确满足或词组间 OR
    if term_clauses:
        if len(term_clauses) == 1:
            expressions.append(term_clauses[0])
        else:
            expressions.append(" OR ".join(term_clauses[:5]))
    # 3. 退化为前若干个 bigram 的 OR
    if all_bigrams:
        or_expr = " OR ".join(f'"{b}"' for b in all_bigrams[:8])
        if or_expr not in expressions:
            expressions.append(or_expr)
    return expressions


class LocalClassicFtsAdapter:
    """本地 39 部核心古籍全文 FTS5 (bigram-v1) 只读适配器。"""

    def __init__(self, db_path: Optional[Path] = None):
        self.db_path = Path(db_path or DEFAULT_FTS_DB_PATH)

    def _connect_ro(self) -> sqlite3.Connection:
        if not self.db_path.exists():
            raise FileNotFoundError(f"古籍 FTS5 数据库不存在: {self.db_path}")
        uri = f"file:{self.db_path.as_posix()}?mode=ro"
        return sqlite3.connect(uri, uri=True, timeout=5.0)

    def _locate_best_snippet(
        self,
        content_raw: str,
        terms: Sequence[str],
        window: int = 260,
    ) -> Tuple[int, int, str, str]:
        """在 content_raw 中定位包含关键词最密集的原文片段及所属 <篇名> 章节。

        返回: (start_offset, end_offset, snippet, section_name)
        """
        text_len = len(content_raw)
        if text_len == 0:
            return 0, 0, "", "正文"

        # 收集候选匹配位置
        positions: List[int] = []
        for t in terms:
            # 优先匹配完整词，再匹配二字子串
            sub_candidates = [t] if len(t) <= 4 else [t, t[:2], t[-2:]]
            for sub in sub_candidates:
                idx = content_raw.find(sub)
                count = 0
                while idx != -1 and count < 15:
                    # 跳过开头的目录区（如果后面还有正文命中）
                    positions.append(idx)
                    idx = content_raw.find(sub, idx + max(1, len(sub)))
                    count += 1

        best_pos = 0
        if positions:
            positions.sort()
            best_score = -1
            for p in positions:
                # 计算窗口 [p - 40, p + window] 内命中的不同词数
                w_start = max(0, p - 40)
                w_end = min(text_len, p + window)
                window_text = content_raw[w_start:w_end]
                # 如果落在 <目录> 附近则降权
                penalty = -2 if "<目录>" in content_raw[max(0, p - 150) : min(text_len, p + 50)] else 0
                score = sum(2 for t in terms if t in window_text) + sum(
                    1 for t in terms for b in term_to_bigrams(t) if b in window_text
                ) + penalty
                if score > best_score:
                    best_score = score
                    best_pos = p

        # 向左对齐到段落或句子边界
        raw_start = max(0, best_pos - 40)
        nl_left = content_raw.rfind("\n", raw_start, best_pos + 1)
        start_offset = nl_left + 1 if nl_left != -1 else raw_start

        # 向右对齐到句号或换行，控制总长在 100~320 字符
        target_end = min(text_len, start_offset + window)
        end_offset = target_end
        for sep in ("\n", "。", "；"):
            sep_pos = content_raw.find(sep, target_end - 60, min(text_len, target_end + 80))
            if sep_pos != -1 and sep_pos > start_offset + 30:
                end_offset = sep_pos + (0 if sep == "\n" else 1)
                break

        snippet = content_raw[start_offset:end_offset].strip()
        if not snippet:
            start_offset = 0
            end_offset = min(text_len, window)
            snippet = content_raw[start_offset:end_offset]

        # 重新校准精确偏移，确保 content_raw[start_offset:end_offset] == snippet
        exact_idx = content_raw.find(snippet, max(0, start_offset - 5))
        if exact_idx != -1:
            start_offset = exact_idx
            end_offset = exact_idx + len(snippet)

        # 查找最近的 <篇名>
        section_name = "正文"
        preceding = content_raw[: start_offset + 20]
        sec_matches = _SECTION_RE.findall(preceding)
        if sec_matches:
            section_name = sec_matches[-1].strip()

        return start_offset, end_offset, snippet, section_name

    def verify_snippet(
        self,
        doc_id: str,
        start_offset: int,
        end_offset: int,
        expected_hash: str,
    ) -> Tuple[str, Optional[str]]:
        """服务端精确回读核验：从数据库只读回读指定 doc_id 与偏移量，核对 SHA-256。

        返回: (verification_status, readback_text)
        """
        if start_offset < 0 or end_offset <= start_offset:
            return "not_found", None
        try:
            conn = self._connect_ro()
        except Exception:
            return "unavailable", None

        try:
            cur = conn.cursor()
            cur.execute(
                "SELECT content_raw FROM knowledge_fts WHERE doc_id = ? LIMIT 1",
                (doc_id,),
            )
            row = cur.fetchone()
            if not row or not row[0]:
                return "not_found", None
            raw_text: str = row[0]
            if end_offset > len(raw_text):
                return "mismatch", None
            slice_text = raw_text[start_offset:end_offset]
            actual_hash = _sha256_text(slice_text)
            if actual_hash != expected_hash:
                return "mismatch", slice_text
            return "verified", slice_text
        except Exception:
            return "unavailable", None
        finally:
            conn.close()

    def search_classics(
        self,
        query: str,
        limit: int = 3,
        allowed_sources: Optional[List[str]] = None,
    ) -> Tuple[str, List[EvidenceItemV1], List[Dict[str, Any]], Optional[str]]:
        """检索古籍原文片段并执行回读核验。

        返回: (status, verified_items, excluded_items, failure_reason)
        """
        if not query or not query.strip() or allowed_sources == []:
            return "no_match", [], [], None

        if not self.db_path.is_file():
            from app.storage.knowledge_engine import knowledge_engine
            bundle = knowledge_engine.search_evidence(query, kinds=["classic"], limit=limit)
            sources = bundle.sources
            if allowed_sources is not None:
                sources = [item for item in sources if any(source in item.locator or source == item.title for source in allowed_sources)]
            return ("ok" if sources else "no_match"), sources, [], None

        expressions = build_fts_match_expressions(query)
        terms = extract_cjk_terms(query)
        if not expressions:
            return "no_match", [], [], None

        try:
            conn = self._connect_ro()
        except Exception as e:
            return "unavailable", [], [], f"classic_fts_unavailable: {e}"

        try:
            cur = conn.cursor()
            rows: List[Tuple[str, str, str]] = []
            seen_docs = set()

            for expr in expressions:
                try:
                    if allowed_sources is None:
                        cur.execute(
                            "SELECT doc_id, source, content_raw FROM knowledge_fts WHERE content MATCH ? LIMIT ?",
                            (expr, max(limit * 2, 6)),
                        )
                    else:
                        slots = ",".join("?" for _ in allowed_sources)
                        cur.execute(
                            "SELECT doc_id, source, content_raw FROM knowledge_fts "
                            f"WHERE content MATCH ? AND (source IN ({slots}) OR doc_id IN ({slots})) LIMIT ?",
                            (expr, *allowed_sources, *allowed_sources, max(limit * 2, 6)),
                        )
                    fetched = cur.fetchall()
                except sqlite3.Error:
                    continue

                for doc_id, source, content_raw in fetched:
                    if doc_id not in seen_docs and content_raw:
                        rows.append((doc_id, source, content_raw))
                        seen_docs.add(doc_id)
                if len(rows) >= limit:
                    break

            if not rows:
                return "no_match", [], [], None

            # 按关键词在文档中的匹配度排序（如问题明确提到书名则优先）
            def _doc_rank(item: Tuple[str, str, str]) -> int:
                _doc_id, _source, _raw = item
                bonus = 100 if (_source and _source in query) else 0
                hit_cnt = sum(1 for t in terms if t in _raw)
                return bonus + hit_cnt

            rows.sort(key=_doc_rank, reverse=True)
            selected_rows = rows[:limit]
        except Exception as e:
            return "unavailable", [], [], f"classic_fts_query_error: {e}"
        finally:
            conn.close()

        verified_items: List[EvidenceItemV1] = []
        excluded_items: List[Dict[str, Any]] = []

        for idx, (doc_id, source, content_raw) in enumerate(selected_rows, start=1):
            start_off, end_off, snippet, section = self._locate_best_snippet(content_raw, terms)
            c_hash = _sha256_text(snippet)
            locator = f"{doc_id}#offset={start_off}:{end_off}"
            source_ref = f"catalog://classic/{doc_id}#offset={start_off}:{end_off}"

            # 强制服务端回读核验
            v_status, _readback = self.verify_snippet(doc_id, start_off, end_off, c_hash)
            if v_status == "verified":
                verified_items.append(
                    EvidenceItemV1(
                        evidence_id=f"ev-classic-{idx:03d}",
                        kind="classic",
                        title=source or doc_id,
                        locator=locator,
                        source_ref=source_ref,
                        content=snippet,
                        content_hash=c_hash,
                        provenance="local_fts5",
                        verification="verified",
                        section=section,
                    )
                )
            else:
                excluded_items.append(
                    {
                        "doc_id": doc_id,
                        "locator": locator,
                        "reason": f"verification_{v_status}",
                    }
                )

        if not verified_items and excluded_items:
            return "verification_failed", [], excluded_items, "all_classic_candidates_failed_verification"

        return ("ok" if verified_items else "no_match"), verified_items, excluded_items, None


class EvidenceOrchestrator:
    """自由对话证据装配与回读核验总协调器（大纲 §8.2 / §8.3）。"""

    def __init__(
        self,
        classic_adapter: Optional[LocalClassicFtsAdapter] = None,
        formula_adapter: Optional[FormulaCatalogAdapter] = None,
    ):
        self.classic_adapter = classic_adapter or LocalClassicFtsAdapter()
        self.formula_adapter = formula_adapter or formula_catalog_adapter

    def expand_query_with_history(
        self,
        current_query: str,
        history: Optional[Sequence[Dict[str, Any]]] = None,
    ) -> str:
        """仅用同会话实体补足检索式，不裁决医学语义或屏蔽材料。"""
        q = (current_query or "").strip()
        if not q or not history:
            return q

        terms = extract_cjk_terms(q)
        def is_known_formula(term: str) -> bool:
            return bool(self.formula_adapter.search_formula(term, limit=1))

        has_entity = (
            bool(re.search(r"《[^》]+》", q))
            or any(is_known_formula(term) for term in terms)
            or any(term.endswith(suffix) for term in terms for suffix in _FORMULA_SUFFIXES)
            or any(anchor in term for term in terms for anchor in _SYMPTOM_ANCHOR_TERMS)
        )
        if len(q) > 14 and not any(p in q for p in _PRONOUN_HINTS) and has_entity:
            return q

        recent_formulas: List[str] = []
        recent_symptoms: List[str] = []
        for msg in reversed(list(history)[-4:]):
            text = str(msg.get("content") or msg.get("text") or "")
            for term in extract_cjk_terms(text):
                if term in q:
                    continue
                if is_known_formula(term) or term.endswith(_FORMULA_SUFFIXES):
                    if term not in recent_formulas:
                        recent_formulas.append(term)
                elif len(term) <= 5 and any(anchor in term for anchor in _SYMPTOM_ANCHOR_TERMS):
                    if term not in recent_symptoms:
                        recent_symptoms.append(term)

        picked = (recent_formulas + recent_symptoms)[:3]
        return f"{q} {' '.join(picked)}" if picked else q

    def search_evidence(
        self,
        query: str,
        kinds: Optional[List[str]] = None,
        limit: int = 5,
        history: Optional[Sequence[Dict[str, Any]]] = None,
    ) -> FreeDialogueEvidenceBundleV1:
        """执行古籍与处方证据联合检索、回读核验与统一编号。"""
        effective_query = self.expand_query_with_history(query, history)
        if not effective_query or not effective_query.strip():
            return FreeDialogueEvidenceBundleV1(
                query=query or "",
                retrieval_status="no_match",
                sources=[],
                excluded=[],
            )

        target_kinds = set(kinds or ["classic", "formula"])
        sources: List[EvidenceItemV1] = []
        excluded: List[Dict[str, Any]] = []
        statuses: List[str] = []
        errors: List[str] = []

        classic_limit = max(1, (limit + 1) // 2) if "formula" in target_kinds else limit
        formula_limit = max(1, limit // 2 + 1) if "classic" in target_kinds else limit

        if "classic" in target_kinds:
            c_status, c_items, c_excl, c_err = self.classic_adapter.search_classics(
                effective_query, limit=classic_limit
            )
            statuses.append(c_status)
            sources.extend(c_items)
            excluded.extend(c_excl)
            if c_err:
                errors.append(c_err)

        if "formula" in target_kinds:
            if not self.formula_adapter.jsonl_path.exists():
                statuses.append("unavailable")
                errors.append(f"formula_catalog_unavailable: {self.formula_adapter.jsonl_path}")
            else:
                try:
                    f_items = self.formula_adapter.search_formula(effective_query, limit=formula_limit)
                    verified_f: List[EvidenceItemV1] = []
                    for item in f_items:
                        sid = item.locator.replace("stable_id=", "", 1)
                        if self.formula_adapter.verify_formula(sid, item.content_hash):
                            verified_f.append(item)
                        else:
                            excluded.append(
                                {
                                    "stable_id": sid,
                                    "locator": item.locator,
                                    "reason": "verification_mismatch",
                                }
                            )
                    if verified_f:
                        statuses.append("ok")
                        sources.extend(verified_f)
                    elif f_items and not verified_f:
                        statuses.append("verification_failed")
                    else:
                        statuses.append("no_match")
                except Exception as e:
                    statuses.append("unavailable")
                    errors.append(f"formula_search_error: {e}")

        # 截断并统一重排本轮权威 evidence_id: ev-0001, ev-0002, ...
        final_sources: List[EvidenceItemV1] = []
        for idx, src in enumerate(sources[:limit], start=1):
            final_sources.append(
                src.model_copy(update={"evidence_id": f"ev-{idx:04d}"})
            )

        # 综合判定 retrieval_status
        if final_sources:
            overall_status = "ok"
        elif "verification_failed" in statuses:
            overall_status = "verification_failed"
        elif "unavailable" in statuses and all(s == "unavailable" for s in statuses):
            overall_status = "unavailable"
        elif "unavailable" in statuses and errors:
            overall_status = "unavailable"
        else:
            overall_status = "no_match"

        return FreeDialogueEvidenceBundleV1(
            query=effective_query,
            retrieval_status=overall_status,  # type: ignore[arg-type]
            sources=final_sources,
            excluded=excluded,
            failure_reason="; ".join(errors) if errors and overall_status != "ok" else None,
        )


# 全局单例
evidence_orchestrator = EvidenceOrchestrator()
