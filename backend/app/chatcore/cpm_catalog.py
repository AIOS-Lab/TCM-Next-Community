"""app.chatcore.cpm_catalog

权威中成药产品库只读适配器（CPMCatalogAdapter）：
- 只读加载 03_资料区/中成药库/cpm_products_normalized.jsonl（全量 7,505 首标准中成药）；
- 提供多维智能检索：按品名精准/模糊匹配、按病机主治关键词匹配、按方剂药味重叠度加权召回；
- 提供权威核验方法 verify_product 与 verify_dosage_form_options，将实测候选标记为 kb_verified，
  并自动根据国家标准处方成分校准 overlap_with_current 重叠药味；
- 产出符合 EvidenceItemV1 契约的标准化证据条目。
"""

import hashlib
import json
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from app.chatcore.schemas import EvidenceItemV1
from app.core.config_manager import PROJECT_ROOT

DEFAULT_CPM_PATH = PROJECT_ROOT / "03_资料区" / "中成药库" / "cpm_products_normalized.jsonl"

# 马兜铃酸类药材：国家已淘汰或严格限用（肾毒性、致癌），任何辨证结论下都不作为
# 伴生推荐候选。这是**硬排除**，不是风险提示——推荐一个含马兜铃的产品本身就是事故。
#
# 2026-10-23 复核修正：移除裸「木通」。木通是关木通（含马兜铃酸，已淘汰）与
# 川木通 / 白木通（不含，仍在使用）的公共子串，按子串判定会把合规产品一并杀掉。
# 现只列确切品种名，并按 composition_herbs 精确集合比对。
ARISTOLOCHIC_ACID_HERBS = ("马兜铃", "关木通", "广防己", "青木香", "天仙藤")

# 辛温峻汗 / 温燥 / 有毒峻烈药材：不是绝对禁忌（风寒表实证用麻黄合规），
# 但在阴虚、燥热、津亏、失血等证候下会加重病情，必须显式标注并降权。
RISK_HERBS = (
    "麻黄", "桂枝", "细辛", "干姜", "附子", "川乌", "草乌", "马钱子",
    "半夏", "陈皮", "苍术", "羌活", "防风", "荆芥", "紫苏", "前胡",
    "罂粟壳", "巴豆", "甘遂", "芫花", "朱砂", "雄黄", "斑蝥",
)

# 判定证候属「阴虚燥热 / 津亏」的语义特征。
#
# 2026-10-23 复核修正：**必须剔除单字「燥」与「汗出」**。单字「燥」会被
# 「燥湿化痰」「燥湿健脾」命中，把痰湿证误判成阴虚燥热，进而给半夏、陈皮
# 贴上「可能加重口干燥咳」的反向医学陈述（红队实测 5/5 误贴）。
DRY_DEFICIENT_MARKERS = (
    "阴虚", "燥热", "津亏", "液耗", "伤津", "舌绛", "少苔", "光剥", "无苔",
    "盗汗", "血虚", "口干", "咽干", "温燥", "秋燥", "肺燥",
)

# 经典名方源流词元：若中成药名称包含这些经方名方词元，具备天然源流契合度
CLASSICAL_FORMULA_ROOTS = (
    "沙参麦冬", "养阴清肺", "清燥润肺", "百合固金", "川贝清肺", "麦门冬", "梨膏",
    "桑菊", "银翘", "麻杏石甘", "止嗽", "二陈", "六君子", "补中益气", "生脉",
)


def _herbs_hit(composition_herbs: List[str], targets) -> List[str]:
    """按**药名精确集合**比对，避免「木通」命中「川木通」这类子串误伤。"""
    herb_set = {str(h).strip() for h in (composition_herbs or []) if str(h).strip()}
    return [t for t in targets if t in herb_set]


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class CPMCatalogAdapter:
    """国家标准中成药产品库只读适配器。"""

    def __init__(self, jsonl_path: Optional[Path] = None):
        self.jsonl_path = Path(jsonl_path or DEFAULT_CPM_PATH)
        self._initialized = False
        self._lock = threading.RLock()
        self._by_name: Dict[str, Dict[str, Any]] = {}
        self._by_id: Dict[str, Dict[str, Any]] = {}
        self._all_records: List[Dict[str, Any]] = []

    def _ensure_loaded(self) -> None:
        """按需加载中成药索引（7,505 条记录，内存约 10MB，毫秒级就绪，线程安全双检锁）。"""
        if self._initialized:
            return

        with self._lock:
            if self._initialized:
                return

            if not self.jsonl_path.exists():
                self._initialized = True
                return

            by_name: Dict[str, Dict[str, Any]] = {}
            by_id: Dict[str, Dict[str, Any]] = {}
            all_records: List[Dict[str, Any]] = []

            with open(self.jsonl_path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except Exception:
                        continue

                    name = str(rec.get("product_name") or "").strip()
                    if not name:
                        continue

                    pid = str(rec.get("product_id") or "").strip()
                    by_name[name] = rec
                    # 对带括号规格的品名（如「川贝清肺糖浆（川贝清肺露）」）同时登记无括号主干名
                    base_name = name.split("(")[0].split("（")[0].strip()
                    if base_name and base_name not in by_name:
                        by_name[base_name] = rec
                    if pid:
                        by_id[pid] = rec
                    all_records.append(rec)

            self._by_name = by_name
            self._by_id = by_id
            self._all_records = all_records
            self._initialized = True

    @property
    def total_count(self) -> int:
        self._ensure_loaded()
        return len(self._all_records)

    def get_by_name(self, name: str) -> Optional[Dict[str, Any]]:
        """按品名精确查找（自动去除首尾空白与括号规格）。"""
        self._ensure_loaded()
        if not name:
            return None
        cleaned = name.strip()
        if cleaned in self._by_name:
            return self._by_name[cleaned]

        # 去除剂型修饰尝试再次匹配（如 "川贝清肺糖浆(无糖型)" -> "川贝清肺糖浆"）
        base_name = cleaned.split("(")[0].split("（")[0].strip()
        return self._by_name.get(base_name)

    def get_by_id(self, product_id: str) -> Optional[Dict[str, Any]]:
        self._ensure_loaded()
        return self._by_id.get(product_id.strip())

    def get_detail(
        self, product_id: Optional[str] = None, product_name: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        if product_id:
            record = self.get_by_id(product_id)
            if record is not None:
                return record
        if not product_name:
            return None
        self._ensure_loaded()
        name = product_name.strip()
        record = self._by_name.get(name)
        if record is not None and record["product_name"].strip() == name:
            return record
        return None

    def search_cpm(
        self,
        query: str,
        *,
        target_herbs: Optional[List[str]] = None,
        limit: int = 5,
    ) -> List[Dict[str, Any]]:
        """多维融合检索中成药：

        - 品名完全匹配: 100 分
        - 品名包含查询词: 40 分
        - 主治功效匹配核心词: 每个词 15 分
        - 处方药味重叠度: 每个共有药味 10 分
        """
        self._ensure_loaded()
        if not query and not target_herbs:
            return []

        q = (query or "").strip()
        target_herbs_set = set(target_herbs or [])

        # 分解查询词中的关键字（长度 >= 2）
        q_tokens = [w for w in (q.replace("，", " ").replace("。", " ").split()) if len(w) >= 2]

        scored: List[Tuple[float, Dict[str, Any]]] = []

        for rec in self._all_records:
            score = 0.0
            name = rec["product_name"]
            efficacy = rec.get("efficacy") or ""
            c_herbs = set(rec.get("composition_herbs") or [])

            # 1. 品名评分
            if q and name == q:
                score += 100.0
            elif q and (q in name or name in q):
                score += 40.0

            # 2. 关键词评分
            for t in q_tokens:
                if t in name:
                    score += 25.0
                elif t in efficacy:
                    score += 15.0

            # 3. 药味重叠度评分
            if target_herbs_set and c_herbs:
                common = target_herbs_set & c_herbs
                score += len(common) * 10.0

            if score > 0:
                scored.append((score, rec))

        scored.sort(key=lambda x: x[0], reverse=True)
        return [rec for _, rec in scored[:limit]]

    def format_cpm_evidence(self, rec: Dict[str, Any], idx: int) -> EvidenceItemV1:
        """将中成药条目格式化为标准 EvidenceItemV1 结构。"""
        pname = rec["product_name"]
        comp = rec.get("composition_text") or "未载处方"
        eff = rec.get("efficacy") or "未载主治"
        src = rec.get("source") or "国家标准中成药"
        form = rec.get("form") or "成药"

        content = (
            f"中成药名称：{pname}（剂型：{form}）\n"
            f"法定出处：{src}\n"
            f"处方组成：{comp}\n"
            f"功能主治：{eff}"
        )
        c_hash = _sha256_text(content)
        stable_id = rec.get("stable_id") or f"CPM_{pname}_{rec.get('product_id', '')}"

        return EvidenceItemV1(
            evidence_id=f"ev-cpm-{idx:03d}",
            kind="formula",  # 沿用 formula kind，无缝兼容既有渲染与检验契约
            title=pname,
            locator=f"catalog://cpm?stable_id={stable_id}",
            source_ref=f"catalog://cpm/{stable_id}",
            content=content,
            content_hash=c_hash,
            provenance="formula_catalog",
            verification="verified",
            score=1.0,
            section=src,
        )

    def verify_dosage_form_options(
        self,
        options: List[Dict[str, Any]],
        current_formula_herbs: Optional[List[str]] = None,
    ) -> List[Dict[str, Any]]:
        """依据国家中成药库权威校准候选清单的证据等级与重叠药味。

        - 若品名能在 7,505 首库中查得 -> 升级为 kb_verified，自动补全真实药味重叠；
        - 若为本方原样换剂型（代煎 / 配方颗粒） -> 标记 formula_derived；
        - 其它未收录产品 -> 保持 unverified 并如实注明需核对说明书。
        """
        self._ensure_loaded()
        if not options:
            return []

        cur_herbs = set()
        for h in current_formula_herbs or []:
            # 兼容对象或字符串
            h_name = h.get("name") if isinstance(h, dict) else str(h)
            if h_name:
                cur_herbs.add(h_name.strip())

        verified_list: List[Dict[str, Any]] = []

        for item in options:
            if not isinstance(item, dict):
                continue
            opt = dict(item)
            pname = str(opt.get("product_name") or "").strip()
            form = str(opt.get("form") or "").strip()

            cpm_record = self.get_by_name(pname)
            if cpm_record is not None:
                comp_herbs = list(cpm_record.get("composition_herbs") or [])
                # 安全硬门（2026-10-23 复核修正）：按**处方组成**判定，
                # 而不是按品名。旧实现只看 product_name，导致
                # 「金匮肾气丸（含附子）」「鸡苏丸（含马兜铃）」这类
                # 品名不含药材名的产品全部直通（库内实测 1,068 条）。
                if _herbs_hit(comp_herbs, ARISTOLOCHIC_ACID_HERBS):
                    opt["evidence_status"] = "unverified"
                    avoid = list(opt.get("avoid_if") or [])
                    avoid.append(
                        "含马兜铃酸类药材（"
                        + "、".join(_herbs_hit(comp_herbs, ARISTOLOCHIC_ACID_HERBS))
                        + "），肾毒性且国家已淘汰或严格限用，不建议使用"
                    )
                    opt["avoid_if"] = avoid
                    verified_list.append(opt)
                    continue

                opt["evidence_status"] = "kb_verified"
                # 从权威处方组成中比对真实的重叠药味
                c_herbs = set(comp_herbs)
                real_overlap = sorted(cur_herbs & c_herbs)
                if real_overlap:
                    opt["overlap_with_current"] = real_overlap
                    opt["overlap_herbs"] = real_overlap
                else:
                    opt["overlap_herbs"] = []
                # 组成含峻烈/有毒药材时，未给避坑条件则由库内组成确定性补写
                toxic_hits = _herbs_hit(comp_herbs, RISK_HERBS)
                if toxic_hits and not (opt.get("avoid_if") or []):
                    opt["avoid_if"] = [
                        "含" + "、".join(toxic_hits) + "，须核对说明书禁忌与用量，孕妇及虚证慎用"
                    ]
                # 若模型未填出处，补入药典/部标出处
                if not opt.get("source"):
                    opt["source"] = cpm_record.get("source")
            elif form in ("代煎", "自煎", "配方颗粒") or any(k in pname for k in ("代煎", "配方颗粒")):
                opt["evidence_status"] = "formula_derived"
            else:
                opt["evidence_status"] = "unverified"

            verified_list.append(opt)

        return verified_list

    def retrieve_candidate_evidence(
        self,
        inference: Dict[str, Any],
        limit: int = 8,
    ) -> List[Dict[str, Any]]:
        """依据主方结论从 7,505 国家标准库中召回候选条目，作为知识证据输入伴生 Agent。

        定位：纯净的事实证据提供者（Grounding Provider）。
        本函数绝不越权替 Agent 做临床决策或写死加减分逻辑；
        只根据方名、治法与君臣药味做多维广度召回，排除马兜铃酸等硬毒性药品后，
        将规范的成药档案作为证据素材交付给推理 Agent 研析。
        """
        self._ensure_loaded()
        if not inference or not isinstance(inference, dict):
            return []

        syndrome = str(inference.get("syndrome") or "").strip()
        principle = str(inference.get("treatment_principle") or "").strip()
        pname = str(inference.get("prescription_name") or "").strip()
        herbs = inference.get("herbs") or []

        formula_herbs = [
            h.get("name") if isinstance(h, dict) else str(h)
            for h in herbs
            if h
        ]
        target_herbs_set = {str(h).strip() for h in formula_herbs if str(h).strip()}

        # 核心治法与病机关键词切分
        query_text = f"{pname} {principle} {syndrome}".strip()
        tokens = [w for w in (query_text.replace("，", " ").replace("。", " ").replace("、", " ").split()) if len(w) >= 2]

        scored: List[Tuple[float, Dict[str, Any]]] = []

        for rec in self._all_records:
            comp_herbs = list(rec.get("composition_herbs") or [])
            comp_set = set(comp_herbs)

            # 硬排除：马兜铃酸类药材一票否决，绝不进入给 Agent 的候选池
            if _herbs_hit(comp_herbs, ARISTOLOCHIC_ACID_HERBS):
                continue

            rec_name = rec.get("product_name") or ""
            eff = rec.get("efficacy") or ""

            score = 0.0

            # 1. 品名与经方源流相关度
            if pname and rec_name in pname:
                score += 50.0
            if any(root in rec_name for root in CLASSICAL_FORMULA_ROOTS):
                score += 20.0

            # 2. 治法与主治词元重叠度
            for t in tokens:
                if t in rec_name:
                    score += 15.0
                elif t in eff:
                    score += 10.0

            # 3. 药味共有度（客观事实参考）
            common = target_herbs_set & comp_set
            if common:
                score += len(common) * 8.0

            if score > 0:
                scored.append((score, rec))

        scored.sort(key=lambda x: x[0], reverse=True)
        return [rec for _, rec in scored[:limit]]

    def format_cpm_evidence_bundle(self, candidates: List[Dict[str, Any]]) -> Dict[str, Any]:
        """将候选条目组装为标准 layer4_evidence 格式输入给伴生 Agent。"""
        items = []
        for idx, rec in enumerate(candidates, start=1):
            items.append(self.format_cpm_evidence(rec, idx).model_dump())
        return {
            "status": "ok" if items else "empty",
            "items": items,
        }

    def recommend_cpm_alternatives(
        self,
        inference: Dict[str, Any],
        chief_complaint: str = "",
        limit: int = 3,
    ) -> List[Dict[str, Any]]:
        """向后兼容接口：获取主方对应的候选并返回基本信息。
        在异步伴生架构下，真实的临床平替决策由 run_cpm_companion_agent 完成。
        """
        candidates = self.retrieve_candidate_evidence(inference, limit=limit)
        verified = self.verify_dosage_form_options(
            candidates, current_formula_herbs=inference.get("herbs") or []
        )
        for idx, opt in enumerate(verified, start=1):
            opt["priority"] = idx
        return verified


cpm_catalog_adapter = CPMCatalogAdapter()
