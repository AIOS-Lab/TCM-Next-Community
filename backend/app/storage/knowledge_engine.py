"""Local public-domain and user-supplied knowledge, indexed with SQLite FTS5."""

import json
import re
import sqlite3
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

from app.storage.interfaces import IKnowledgeEngine, RetrievalResult

PROJECT_ROOT = Path(__file__).resolve().parents[3]
EIGHTEEN_INCOMPATIBILITIES = [
    {"group": "乌头类", "herbs": ["川乌", "草乌", "附子", "乌头"], "incompatible_with": ["半夏", "瓜蒌", "贝母", "浙贝母", "川贝母", "白蔹", "白及"]},
    {"group": "甘草类", "herbs": ["甘草", "炙甘草"], "incompatible_with": ["大戟", "京大戟", "芫花", "甘遂", "海藻"]},
    {"group": "藜芦类", "herbs": ["藜芦"], "incompatible_with": ["人参", "党参", "西洋参", "红参", "沙参", "丹参", "玄参", "细辛", "芍药", "白芍", "赤芍"]},
]
NINETEEN_MUTUAL_ANTAGONISMS = [
    ("硫黄", "朴硝"), ("水银", "砒霜"), ("狼毒", "密陀僧"),
    ("巴豆", "牵牛子"), ("丁香", "郁金"), ("川乌", "犀角"),
    ("草乌", "犀角"), ("牙硝", "三棱"), ("肉桂", "赤石脂"),
    ("官桂", "赤石脂"), ("人参", "五灵脂"),
]


def _tokens(text: str) -> List[str]:
    tokens = []
    for chunk in re.findall(r"[\u3400-\u9fff]+|[a-zA-Z0-9_]+", text.lower()):
        tokens.append(chunk)
        if any('\u3400' <= ch <= '\u9fff' for ch in chunk):
            tokens.extend(chunk[i:i + 2] for i in range(len(chunk) - 1))
    return list(dict.fromkeys(tokens))


class LocalKnowledgeEngine(IKnowledgeEngine):
    """Read JSONL packages into an in-memory, thread-safe FTS5 index."""

    def __init__(self, demo_kb_dir=None, custom_kb_dir=None):
        self.demo_kb_dir = Path(demo_kb_dir) if demo_kb_dir is not None else PROJECT_ROOT / 'data' / 'demo_kb'
        self.custom_kb_dir = Path(custom_kb_dir) if custom_kb_dir is not None else PROJECT_ROOT / 'data' / 'custom_kb'
        self._lock = threading.RLock()
        self._db = sqlite3.connect(':memory:', check_same_thread=False)
        self._db.execute('CREATE VIRTUAL TABLE classics USING fts5(tokens, payload UNINDEXED)')
        self.load_errors: List[str] = []
        for directory in (self.demo_kb_dir, self.custom_kb_dir):
            for path in sorted(directory.glob('*.jsonl')):
                try:
                    lines = path.read_text(encoding='utf-8-sig').splitlines()
                except (OSError, UnicodeError) as exc:
                    self.load_errors.append(f'{path}: {exc}')
                    continue
                for number, line in enumerate(lines, 1):
                    if not line.strip():
                        continue
                    try:
                        record = json.loads(line)
                        required = ('id', 'source', 'chapter', 'original_text')
                        if not isinstance(record, dict) or not all(isinstance(record.get(k), str) and record[k].strip() for k in required):
                            raise ValueError('nonempty string fields required: ' + ', '.join(required))
                        record['formula_name'] = str(record.get('formula_name') or '').strip()
                        keywords = record.get('keywords', [])
                        if not isinstance(keywords, list) or not all(isinstance(k, str) for k in keywords):
                            raise ValueError('keywords must be a list of strings')
                        record['content'] = record['original_text']
                        record['uri'] = path.resolve().as_uri() + f'#line={number}'
                        text = ' '.join(record[k] for k in (*required, 'formula_name')) + ' ' + ' '.join(keywords)
                        self._db.execute('INSERT INTO classics(tokens, payload) VALUES (?, ?)', (' '.join(_tokens(text)), json.dumps(record, ensure_ascii=False)))
                    except (ValueError, TypeError) as exc:
                        self.load_errors.append(f'{path}:{number}: {exc}')
        self._db.commit()
        self._eighteen = EIGHTEEN_INCOMPATIBILITIES
        self._nineteen = NINETEEN_MUTUAL_ANTAGONISMS
        rules_path = self.demo_kb_dir / 'contraindications_basic.json'
        if rules_path.is_file():
            try:
                rules = json.loads(rules_path.read_text(encoding='utf-8-sig'))
                eighteen, nineteen = rules['eighteen_incompatibilities'], rules['nineteen_mutual_antagonisms']
                if not isinstance(eighteen, list) or not isinstance(nineteen, list) or not eighteen or not nineteen:
                    raise ValueError('rule lists must be nonempty')
                for rule in eighteen:
                    if not isinstance(rule, dict) or not isinstance(rule.get('group'), str):
                        raise ValueError('invalid rule group')
                    for key in ('herbs', 'incompatible_with'):
                        if not isinstance(rule.get(key), list) or not rule[key] or not all(isinstance(h, str) and h.strip() for h in rule[key]):
                            raise ValueError('invalid herb group')
                if not all(isinstance(pair, list) and len(pair) == 2 and all(isinstance(h, str) and h.strip() for h in pair) for pair in nineteen):
                    raise ValueError('invalid herb pair')
                self._eighteen, self._nineteen = eighteen, nineteen
            except (OSError, ValueError, KeyError, TypeError) as exc:
                self.load_errors.append(f'{rules_path}: {exc}; using built-in rules')

    def get_summary(self) -> Dict[str, Any]:
        with self._lock:
            rows = self._db.execute('SELECT payload FROM classics').fetchall()
        book_counts: Dict[str, int] = {}
        for (raw,) in rows:
            item = json.loads(raw)
            src = str(item.get('source') or '未命名典籍').strip().strip('《》')
            if src == '金匮要略':
                src = '金匮要略方论'
            display = f'《{src}》'
            book_counts[display] = book_counts.get(display, 0) + 1
        books = [{'name': name, 'entries': count} for name, count in sorted(book_counts.items(), key=lambda kv: (-kv[1], kv[0]))]
        return {
            'kb_version': 'v0.1.0-classics-5',
            'total_entries': len(rows),
            'books': books,
            'contraindications': {
                'eighteen_groups': len(self._eighteen),
                'nineteen_pairs': len(self._nineteen),
            },
        }

    def search_classics(self, query: str, limit: int = 5) -> RetrievalResult:
        tokens = _tokens(query or '')
        if not tokens or limit <= 0:
            return RetrievalResult(status='no_match')
        # Full terms and overlapping bigrams support both formula names and symptoms.
        match = ' OR '.join('"' + token + '"' for token in tokens[:128])
        with self._lock:
            rows = self._db.execute('SELECT payload FROM classics WHERE classics MATCH ? ORDER BY bm25(classics), rowid', (match,)).fetchall()
        items = [json.loads(row[0]) for row in rows]
        # Require >= 2 token hits for longer queries so a single incidental bigram does not produce false matches.
        if len(tokens) >= 4:
            filtered = []
            for item in items:
                haystack = f"{item.get('formula_name', '')} {item.get('chapter', '')} {item.get('original_text', '')}"
                formula = item.get('formula_name', '')
                hits = sum(1 for t in tokens if t in haystack)
                if (formula and formula in query) or hits >= 2:
                    filtered.append(item)
            items = filtered
        # Prefer exact formula mentions over incidental shared Chinese bigrams.
        items.sort(key=lambda item: bool(item.get('formula_name')) and item['formula_name'] in query, reverse=True)
        return RetrievalResult(status='ok' if items else 'no_match', items=items[:limit])

    def check_contraindications(self, herbs: List[str]) -> List[Dict[str, Any]]:
        normalized = {h.strip() for h in herbs if isinstance(h, str) and h.strip()}
        violations = []
        for rule in self._eighteen:
            left = [h for h in rule['herbs'] if h in normalized]
            right = [h for h in rule['incompatible_with'] if h in normalized]
            if left and right:
                violations.append({'rule_type': '十八反', 'group': rule['group'], 'herbs': left + right, 'conflict': '、'.join(left) + '与' + '、'.join(right) + '同用违反十八反', 'level': 'warning'})
        for left, right in self._nineteen:
            if left in normalized and right in normalized:
                violations.append({'rule_type': '十九畏', 'herbs': [left, right], 'conflict': f'{left}与{right}同用相畏相害', 'level': 'warning'})
        return violations

    check_herb_list = check_contraindications

    def search_evidence(self, query: str, kinds=None, limit: int = 5, history=None) -> Any:
        """Return the application's evidence bundle directly from local packages."""
        import hashlib
        from app.chatcore.schemas import EvidenceItemV1, FreeDialogueEvidenceBundleV1
        result = self.search_classics(query, limit) if kinds is None or 'classic' in kinds or 'formula' in kinds else RetrievalResult(status='no_match')
        items = [EvidenceItemV1(
            evidence_id=f'ev-local-{i:03d}', kind='classic', title=r.get('formula_name') or r.get('chapter') or r.get('source') or '古籍条文',
            locator=f"{r['source']} / {r['chapter']} / {r['id']}", source_ref=r['uri'],
            content=r['content'], content_hash=hashlib.sha256(r['content'].encode('utf-8')).hexdigest(),
            provenance='local_fts5', verification='verified', score=1.0,
        ) for i, r in enumerate(result.items, 1)]
        return FreeDialogueEvidenceBundleV1(query=query, sources=items, retrieval_status=result.status)


KnowledgeEngine = LocalKnowledgeEngine
knowledge_engine = LocalKnowledgeEngine()
