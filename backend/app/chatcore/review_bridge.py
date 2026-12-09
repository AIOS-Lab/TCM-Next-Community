"""app.chatcore.review_bridge

自由对话第三层皮（Layer 3）右栏生成物与工作台 Review Agent 嫁接桥（大纲 §10）：
- 构建典籍原文卡 (ClassicReferenceArtifactV1)，带精确偏移与 SHA-256 核验状态
- 构建标准方剂资料参考卡 (FormulaReferenceArtifactV1)
- 嫁接确定性十八反/十九畏警示与工作台 Review Agent 对具体方药候选进行质控 (PrescriptionCandidateArtifactV1)
- 严格保持 Advisory 属性 (advisory=True, l3_write=False)，绝不写入 L3 不可变事实账本
"""

import re
import uuid
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from app.chatcore.catalog import formula_catalog_adapter
from app.chatcore.schemas import (
    ClassicReferenceArtifactV1,
    EvidenceItemV1,
    FormulaReferenceArtifactV1,
    FreeDialogueEvidenceBundleV1,
    PrescriptionCandidateArtifactV1,
)
from app.core.agent_gateway import AgentGateway, ModelSeatFailure, agent_gateway
from app.core.decision_normalizer import apply_compatibility_alerts
from app.storage.knowledge_engine import knowledge_engine


class ReviewBridge:
    """自由对话右栏客观卡片与审验嫁接服务。"""

    def __init__(self, gateway: Optional[AgentGateway] = None, knowledge=None):
        self.gateway = gateway or agent_gateway
        self.knowledge = knowledge or knowledge_engine

    def build_classic_artifacts(
        self,
        evidence_bundle: FreeDialogueEvidenceBundleV1,
        evidence_refs: Sequence[str],
    ) -> List[ClassicReferenceArtifactV1]:
        """根据模型引用的已核验古籍证据生成右栏典籍原文卡（大纲 §10.2）。"""
        ref_set = set(evidence_refs or [])
        if not ref_set:
            return []
        cards: List[ClassicReferenceArtifactV1] = []
        candidates = [
            s for s in evidence_bundle.sources
            if s.kind == "classic" and s.verification == "verified" and s.evidence_id in ref_set
        ]

        for src in candidates:
            source_file = src.locator.split("#")[0] if "#" in src.locator else src.locator
            start_off, end_off = 0, len(src.content)
            if "#offset=" in src.locator:
                try:
                    off_part = src.locator.split("#offset=")[1]
                    s_str, e_str = off_part.split(":")
                    start_off, end_off = int(s_str), int(e_str)
                except Exception:
                    pass

            card = ClassicReferenceArtifactV1(
                artifact_id=f"art-classic-{uuid.uuid4().hex[:10]}",
                evidence_ref=src.evidence_id,
                title=src.title,
                locator={
                    "source_file": source_file,
                    "section": src.section or "原文条文",
                    "start_offset": start_off,
                    "end_offset": end_off,
                },
                source_ref=src.source_ref,
                content=src.content,
                content_hash=src.content_hash,
                verification=src.verification,
                display="collapsed",
            )
            cards.append(card)
        return cards

    def build_formula_reference_artifacts(
        self,
        evidence_bundle: FreeDialogueEvidenceBundleV1,
        evidence_refs: Sequence[str],
        formula_mentions: Optional[Sequence[Dict[str, Any]]] = None,
        answer_text: Optional[str] = None,
    ) -> List[FormulaReferenceArtifactV1]:
        """根据已核验标准处方库证据生成右栏方剂资料参考卡（大纲 §10.3）。
        支持前置显式引用 + 后置根据主对话推荐/考证源流的方名向本地 3.3 万首标准处方库精准核验反查。
        """
        formula_sources: List[EvidenceItemV1] = []
        seen_titles: Set[str] = set()

        allowed_refs = set(evidence_refs or []) | {
            str(m.get("evidence_ref"))
            for m in (formula_mentions or [])
            if isinstance(m, dict) and m.get("evidence_ref")
        }
        if allowed_refs:
            for s in evidence_bundle.sources:
                if s.kind == "formula" and s.verification == "verified" and s.evidence_id in allowed_refs:
                    formula_sources.append(s)
                    seen_titles.add(s.title)

        mention_pairs: List[Tuple[str, Optional[str]]] = []
        for m in (formula_mentions or []):
            if isinstance(m, dict):
                m_name = str(m.get("name") or "").strip()
                m_src = str(m.get("source") or "").strip() or None
                if m_name:
                    mention_pairs.append((m_name, m_src))

        if answer_text:
            for match in re.finditer(r"([一-龥]{2,8}?)(?:源于|出自|载于)[^。\n]{0,12}?《([^》]+)》", answer_text):
                mention_pairs.append((match.group(1), match.group(2)))
            for match in re.finditer(
                r"(?:首选|次选|推荐|主方|代表方|基底药|协同药)[^：\n]{0,25}：\s*\*+([一-龥]{2,8}(?:制剂|软胶囊|胶囊|滴丸|颗粒|口服液|散|丸|汤|饮|膏|丹))",
                answer_text,
            ):
                fname = match.group(1)
                if not any(fname.startswith(p[0]) or p[0].startswith(fname[:2]) for p in mention_pairs):
                    mention_pairs.append((fname, None))

        for name, hint in mention_pairs:
            if len(formula_sources) >= 3:
                break
            matched_item = formula_catalog_adapter.find_best_formula(name, hint)
            if matched_item and matched_item.title not in seen_titles:
                formula_sources.append(matched_item)
                seen_titles.add(matched_item.title)

        if not formula_sources:
            return []

        cards: List[FormulaReferenceArtifactV1] = []
        for src in formula_sources[:3]:
            # 解析结构化行
            lines_map: Dict[str, str] = {}
            for line in src.content.splitlines():
                if "：" in line:
                    k, v = line.split("：", 1)
                    lines_map[k.strip()] = v.strip()

            card = FormulaReferenceArtifactV1(
                artifact_id=f"art-formula-{uuid.uuid4().hex[:10]}",
                evidence_ref=src.evidence_id,
                formula_name=src.title,
                source_name=lines_map.get("出处", "权威标准处方集"),
                composition_text=lines_map.get("组成", src.content),
                indication_text=lines_map.get("主治适应证", ""),
                contraindication_text=lines_map.get("禁忌", ""),
                preparation_text=lines_map.get("制法用法", ""),
                source_dose_text=lines_map.get("组成", ""),
                dose_verification_status="unverified",
                content_hash=src.content_hash,
                verification=src.verification,
                advisory=True,
                l3_write=False,
            )
            cards.append(card)
        return cards

    def review_prescription_candidate(
        self,
        candidate: Dict[str, Any],
        evidence_refs: Sequence[str],
        evidence_bundle: Optional[FreeDialogueEvidenceBundleV1] = None,
    ) -> PrescriptionCandidateArtifactV1:
        """对具体候选方药执行十八反/十九畏常规检查 + Review Agent 审验（大纲 §10.3）。"""
        art_id = f"art-rx-{uuid.uuid4().hex[:10]}"
        raw_herbs = candidate.get("herbs") or []
        herb_names: List[str] = []
        for h in raw_herbs:
            if isinstance(h, dict) and h.get("name"):
                herb_names.append(str(h["name"]).strip())
            elif isinstance(h, str):
                herb_names.append(h.strip())

        # 1. 本地确定性十八反、十九畏检查
        violations = self.knowledge.check_contraindications(herb_names)
        eighteen = [v for v in violations if v.get("rule_type") == "十八反"]
        nineteen = [v for v in violations if v.get("rule_type") == "十九畏"]

        checks = {
            "eighteen_incompatibilities": eighteen,
            "nineteen_mutual_antagonisms": nineteen,
        }

        # 2. 调用工作台成熟的 Review Agent
        review_candidate_payload = {
            "prescription_name": candidate.get("formula_name") or candidate.get("prescription_name") or "经验加减方",
            "syndrome": candidate.get("syndrome") or "自由对话学术/调理探讨",
            "pathogenesis": candidate.get("pathogenesis") or "依对话上下文辨析",
            "treatment_principle": candidate.get("treatment_principle") or "审证求因",
            "herbs": raw_herbs,
            "rationale": candidate.get("rationale") or "基于自由对话上下文探讨",
        }
        ev_dict = None
        if evidence_bundle is not None:
            ev_dict = {
                "status": evidence_bundle.retrieval_status,
                "items": [s.model_dump() for s in evidence_bundle.sources],
            }

        try:
            verdict = self.gateway.run_review(
                facts={"compatibility_alerts": violations} if violations else {},
                candidate=review_candidate_payload,
                scenario="free_chat",
                channel="chat",
                evidence=ev_dict,
            )
        except ModelSeatFailure as e:
            # 大纲 §11：Review Agent 不可用时，不展示具体候选方药卡为通过
            return PrescriptionCandidateArtifactV1(
                artifact_id=art_id,
                candidate={
                    "formula_name": review_candidate_payload["prescription_name"],
                    "herbs": [],
                    "rationale": "方药审验服务暂不可用，暂不呈现具体药味与剂量。",
                },
                evidence_refs=list(evidence_refs or []),
                deterministic_checks=checks,
                review={
                    "decision": "low_confidence",
                    "band": "amber",
                    "opinion": f"方药审验未完成（{e.reason}），暂不呈现方药卡。",
                    "issues": [],
                },
                review_id=None,
                display_status="blocked",
                advisory=True,
                l3_write=False,
            )

        verdict = apply_compatibility_alerts({"decision": "pass", **verdict}, violations)
        opinion = verdict.get("opinion") or "审验完成，仅供学术与调理探讨参考。"
        if violations:
            opinion += " " + verdict["unresolved_conflicts"][-1]
        decision = verdict["decision"]
        band = verdict.get("band") or ("green" if decision == "pass" else "amber")
        if decision == "hard_stop":
            display_status = "blocked"
            safe_candidate = {
                "formula_name": review_candidate_payload["prescription_name"],
                "herbs": [],
                "rationale": "审验判定存在严重风险，已阻断可执行方药展示。",
            }
        elif violations or decision in ("retry", "low_confidence") or band in ("amber", "red"):
            display_status = "with_warning"
            safe_candidate = candidate
        else:
            display_status = "reviewed"
            safe_candidate = candidate

        return PrescriptionCandidateArtifactV1(
            artifact_id=art_id,
            candidate=safe_candidate,
            evidence_refs=list(evidence_refs or []),
            deterministic_checks=checks,
            review={
                "decision": decision,
                "band": band,
                "opinion": opinion,
                "classical_note": verdict.get("classical_note") or "",
                "modern_note": verdict.get("modern_note") or "",
                "issues": verdict.get("issues") or [],
            },
            review_id=verdict.get("qc_id") or verdict.get("invocation_id"),
            display_status=display_status,  # type: ignore[arg-type]
            advisory=True,
            l3_write=False,
        )


review_bridge = ReviewBridge()
