"""storage.knowledge_engine

L1 中医客观知识检索引擎实现（A.1 纠偏版）：
- 十八反 / 十九畏为确定性安全规则，本地同步判定，不依赖语义检索。
- 经典条文检索改走 OpenViking 语义检索，并对命中 URI 精确回读校验。
- 严格遵循 ADR-005 第七节：检索失败与未命中必须区分，绝不伪造引用。
"""

from typing import Any, Dict, List, Optional

from app.storage.interfaces import IKnowledgeEngine, RetrievalResult
from app.storage.openviking_client import OpenVikingError, ResourceNotFound, openviking_client
from app.storage.openviking_uri import openviking_uri

# 十八反经典规则对照表（双方不能同用）
EIGHTEEN_INCOMPATIBILITIES = [
    {
        "group": "乌头类",
        "herbs": ["川乌", "草乌", "附子", "乌头"],
        "incompatible_with": ["半夏", "瓜蒌", "贝母", "浙贝母", "川贝母", "白蔹", "白及"],
    },
    {
        "group": "甘草类",
        "herbs": ["甘草", "炙甘草"],
        "incompatible_with": ["大戟", "京大戟", "芫花", "甘遂", "海藻"],
    },
    {
        "group": "藜芦类",
        "herbs": ["藜芦"],
        "incompatible_with": [
            "人参", "党参", "西洋参", "红参", "沙参", "丹参", "玄参", "细辛", "芍药", "白芍", "赤芍",
        ],
    },
]

# 十九畏经典规则对照表
NINETEEN_MUTUAL_ANTAGONISMS = [
    ("硫黄", "朴硝"), ("水银", "砒霜"), ("狼毒", "密陀僧"),
    ("巴豆", "牵牛子"), ("丁香", "郁金"), ("川乌", "犀角"),
    ("草乌", "犀角"), ("牙硝", "三棱"), ("肉桂", "赤石脂"),
    ("官桂", "赤石脂"), ("人参", "五灵脂"),
]


class KnowledgeEngine(IKnowledgeEngine):
    """知识引擎实现（确定性安全规则 + OpenViking 语义检索）"""

    def __init__(self, client=None, uri=None):
        self.client = client or openviking_client
        self.uri = uri or openviking_uri

    # ---------------- 确定性安全规则（本地同步，绝不降级为检索） ----------------

    def check_contraindications(self, herbs: List[str]) -> List[Dict[str, Any]]:
        """查找真实药味命中的常规十八反、十九畏警示，不作审核裁决。"""
        violations: List[Dict[str, Any]] = []
        normalized = {h.strip() for h in herbs if h and h.strip()}

        for rule in EIGHTEEN_INCOMPATIBILITIES:
            group_hit = [h for h in rule["herbs"] if h in normalized]
            incompat_hit = [h for h in rule["incompatible_with"] if h in normalized]
            if group_hit and incompat_hit:
                violations.append({
                    "rule_type": "十八反",
                    "group": rule["group"],
                    "conflict": f"{group_hit} 与 {incompat_hit} 同用违反十八反",
                    "herbs": group_hit + incompat_hit,
                    "level": "warning",
                })

        for h1, h2 in NINETEEN_MUTUAL_ANTAGONISMS:
            if h1 in normalized and h2 in normalized:
                violations.append({
                    "rule_type": "十九畏",
                    "conflict": f"{h1} 与 {h2} 同用相畏相害",
                    "herbs": [h1, h2],
                    "level": "warning",
                })

        return violations

    def check_herb_list(self, herbs: List[str]) -> List[Dict[str, Any]]:
        """对外统一入口别名：供工作台后门审核使用真实药味列表。"""
        return self.check_contraindications(herbs)

    # ---------------- 语义检索（OpenViking） ----------------

    def search_classics(self, query: str, limit: int = 5) -> RetrievalResult:
        """检索经方与古籍条文。

        返回 RetrievalResult：区分 failure（检索不可用）与 no_match（检索成功但未命中）。
        命中的每条引用都必须经精确 read 验证存在，验证失败即撤销该引用。
        """
        if not query or not query.strip():
            return RetrievalResult(status="no_match", items=[], error=None)

        try:
            hits = self.client.search(query.strip(), target_uri=self.uri.knowledge_root(), limit=limit)
        except OpenVikingError as e:
            return RetrievalResult(status="failure", items=[], error=str(e))

        if not hits:
            return RetrievalResult(status="no_match", items=[], error=None)

        verified: List[Dict[str, Any]] = []
        citable_hits = 0
        for hit in hits:
            uri = hit.get("uri")
            if not uri or not self.uri.is_citable_knowledge_uri(uri):
                continue
            citable_hits += 1
            try:
                raw = self.client.read_content(uri)
            except (ResourceNotFound, OpenVikingError):
                # 引用不存在则撤销，不得伪造引用（ADR-005 第七节.5）
                continue
            if not raw.strip() or raw.lstrip().startswith("---\ndirectory:"):
                continue
            verified.append({
                "uri": uri,
                "score": hit.get("score"),
                "abstract": hit.get("abstract", ""),
                "content": raw,
            })

        if not verified:
            if citable_hits:
                return RetrievalResult(status="failure", items=[], error="典籍命中但正文校验全部失败")
            return RetrievalResult(status="no_match", items=[], error=None)
        return RetrievalResult(status="ok", items=verified, error=None)

    # ---------------- 自由对话洋葱心证据检索（大纲 §8.2） ----------------

    def search_evidence(
        self,
        query: str,
        kinds: Optional[List[str]] = None,
        limit: int = 5,
        history: Optional[List[Dict[str, Any]]] = None,
    ) -> Any:
        """自由对话检索证据接口：封装本地只读古籍全文 FTS5 与规范化处方库。

        通过 Adapter 防腐层输出包含 64 位 SHA-256 回读核验的 FreeDialogueEvidenceBundleV1。
        业务层严禁直接打开物理文件。
        """
        from app.chatcore.evidence import evidence_orchestrator
        return evidence_orchestrator.search_evidence(query=query, kinds=kinds, limit=limit, history=history)

    def ensure_fixture(self, fixture_id: str, content: Dict[str, Any]) -> str:
        """写入最小知识 fixture（A.1 集成验收用），不冒充知识库完成。"""
        import json as _json

        uri = self.uri.knowledge_fixture(fixture_id)
        try:
            self.client.write_content(uri, _json.dumps(content, ensure_ascii=False, sort_keys=True), mode="create", wait=False)
            return "created"
        except OpenVikingError as e:
            raise RuntimeError(f"知识 fixture 写入失败: {e}") from e


# 全局实例
knowledge_engine = KnowledgeEngine()
