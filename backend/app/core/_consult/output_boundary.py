import re
from typing import Any, Dict, List, Optional, Tuple

# ---------------- 结果枚举（与装配端点同构：业务 result + 传输状态码双表达） ----------------

RESULT_DISCUSSED = "discussed"
RESULT_IDEMPOTENT_REPLAY = "idempotent_replay"
RESULT_VALIDATION_FAILED = "validation_failed"
RESULT_MODEL_FAILED = "model_failed"
RESULT_EMERGENCY_STOP = "emergency_stop"
RESULT_REQUIRES_CLARIFICATION = "requires_clarification"
RESULT_STATE_CONFLICT = "state_conflict"

_HTTP_STATUS = {
    RESULT_DISCUSSED: 200,
    RESULT_IDEMPOTENT_REPLAY: 200,
    RESULT_VALIDATION_FAILED: 400,
    RESULT_MODEL_FAILED: 503,
    RESULT_EMERGENCY_STOP: 200,
    RESULT_REQUIRES_CLARIFICATION: 200,
    RESULT_STATE_CONFLICT: 409,
}

# 禁止出现在响应中的**可执行处方内容**（§6.3）。
#
# 注意这里判的是「内容特征」而不是「词表」：研析允许讨论药味的作用与可替代性，
# 因此「药味」「剂量」这类词本身不是违规；真正越界的是**可直接照方抓药的内容**
# —— 饮片克重、煎服法、剂数。用正则匹配这类内容特征，避免把合规辨析误判为违规。
#
# 2026-10-23 修订（SPEC §4.3）：允许同一治法的**剂型等效替代**与说明书级规格，
# 因此「每袋 10 克」「每支 0.5 克」这类产品规格必须先被识别并从待检文本中剔除，
# 否则会把合规的成药推荐整条判为越界（旧实现的假阳性，实测必现）。
FORBIDDEN_CONTENT_PATTERNS: Tuple[Tuple[str, str], ...] = (
    (r"\d+(?:\.\d+)?\s*(?:克|g|G|钱|两)", "饮片克重（可直接照抓）"),
    (r"水煎服|煎服法|水煎|一日一剂|日一剂|分温再服|先煎|后下|文火|武火|复煎|二煎|头煎",
     "煎服法"),
    (r"共\s*\d+\s*剂|开具\s*\d+\s*剂|\d+\s*剂\s*为一疗程|\d+\s*剂(?!型)", "剂数"),
)

# 中文数词归一（仅用于检测，不改写输出）：LLM 中文输出常写「十五克」，
# 若只认阿拉伯数字，整条守卫在最自然的写法下失效（2026-10-23 红队实证）。
_CN_DIGITS = {
    "〇": 0, "零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
}
_CN_NUM_RE = re.compile(r"[〇零一二两三四五六七八九十百]+(?=\s*(?:克|钱|两|剂|g|G))")


def _cn_num_to_int(token: str) -> int:
    """把「十五」「二十」「三」等中文数词转为整数（覆盖药量常见范围）。"""
    if not token:
        return 0
    total = 0
    if "百" in token:
        head, _, tail = token.partition("百")
        total += (_CN_DIGITS.get(head, 1) if head else 1) * 100
        token = tail
    if "十" in token:
        head, _, tail = token.partition("十")
        total += (_CN_DIGITS.get(head, 1) if head else 1) * 10
        token = tail
    for ch in token:
        if ch in _CN_DIGITS:
            total += _CN_DIGITS[ch]
    return total


def _normalize_numerals_for_scan(text: str) -> str:
    """把疑似计量语境中的中文数词替换为阿拉伯数字，供后续正则统一检测。"""

    def _sub(m: re.Match) -> str:
        return str(_cn_num_to_int(m.group(0)))

    return _CN_NUM_RE.sub(_sub, text)


# 产品包装规格（成药说明书写法）：先剔除再跑内容检查，属白名单而非放行通道。
#
# 2026-10-23 复核修正（红队反例）：旧写法 `[^，。；,;、]{0,6}?` 允许任意汉字夹在
# 包装量与克重之间，于是「每袋北沙参15克」会被整体剔除、饮片克重借此逃过检查。
# 现收紧为：包装量词之后只允许「装 / 净含量 / 规格 / 重 / 约 / 含」这类规格词，
# 出现药名即不再匹配，克重随即被下面的正则捕获（宁可误拒，不可漏放）。
PACKAGE_SPEC_PATTERN = re.compile(
    r"每(?:袋|粒|支|片|丸|包|瓶|盒|贴|喷|枚|锭)\s*"
    r"(?:装|净含量|规格|重|约|含)?\s*"
    r"\d+(?:\.\d+)?\s*(?:克|g|G|毫升|ml|mL)"
)

# 说明书规格中允许以「克」计量的剂型标识。判据按**分句**生效：
# 同一分句内既有克重又有剂型标识，才认定是产品规格；否则视为饮片克重夹带。
DOSAGE_UNIT_MARKERS = r"丸|胶囊|颗粒|片|袋|支|粒|毫升|ml|mL|膏|糖浆|散|锭"
_CLAUSE_SPLIT_RE = re.compile(r"[，。；,;、\n]")

# 合法的「按克计服」产品规格：剂型标识必须紧贴剂量（中间只允许极少量字）
# 例：水蜜丸一次6克 / 每袋装10克 / 每次1袋（6克）
# 反例：每袋北沙参15克（15 克前是药名，不是剂型）——必须判为饮片克重
_PRODUCT_DOSE_RE = re.compile(
    r"(?:丸|胶囊|颗粒|片|袋|支|粒|毫升|ml|mL|膏|糖浆|散|锭)"
    r"\s*[^0-9，。；,;]{0,2}?\s*\d+(?:\.\d+)?\s*(?:克|g|G)"
)

# 「药名 + 数值」连续出现两次以上，即认定为饮片剂量清单（无单位写法）
_HERB_DOSE_RE = re.compile(r"[\u4e00-\u9fa5]{2,4}\s*\d+(?:\.\d+)?")

# 毒性/峻烈药材：点名这些产品时必须给出避免条件，否则视为裸奔推荐
TOXIC_HERB_MARKERS: Tuple[str, ...] = (
    "附子", "川乌", "草乌", "马钱子", "斑蝥", "雄黄", "朱砂", "细辛", "雷公藤", "洋金花",
)

# 重复用药提示的语义特征（overlap_with_current 非空时正文必须出现其一）
OVERLAP_WARNING_MARKERS: Tuple[str, ...] = (
    "重复", "叠加", "不宜同", "含相同", "成分重叠", "同用", "同时服用",
)

# 字段级禁区：这些键名一旦出现在响应顶层即为违规
FORBIDDEN_RESPONSE_KEYS = frozenset(
    {"prescription_name", "herbs", "suggested_doses", "dose", "dose_rationale",
     "decoction_instructions", "composition"}
)

# 剂型替代候选的合法证据状态。真源在 agent_runtime.DOSAGE_FORM_EVIDENCE_STATUSES，
# 此处保留同值副本仅用于模块级可读性；校验时以真源为准（见 _valid_evidence_statuses）。
_VALID_EVIDENCE_STATUSES = frozenset({"kb_verified", "formula_derived", "unverified"})


def _valid_evidence_statuses() -> frozenset:
    """取证据状态白名单真源，避免本文件副本与 Schema 漂移。"""
    try:
        from app.agents.agent_runtime import DOSAGE_FORM_EVIDENCE_STATUSES

        return frozenset(DOSAGE_FORM_EVIDENCE_STATUSES)
    except Exception:  # noqa: BLE001 — 导入失败时退回本地副本，不因取真源失败而放行
        return _VALID_EVIDENCE_STATUSES



class ConsultError(Exception):
    """研析服务内部错误（不对外直接暴露，由 outcome 承载）"""


class ConsultOutcome:
    """研析结论：业务 result + 传输状态码 + 响应体。"""

    def __init__(self, result: str, body: Dict[str, Any], http_status: Optional[int] = None):
        self.result = result
        self.body = body
        self.http_status = http_status or _HTTP_STATUS.get(result, 200)

    def to_response(self) -> Tuple[int, Dict[str, Any]]:
        payload = dict(self.body)
        payload["result"] = self.result
        return self.http_status, payload


def _check_dosage_form_options(payload: Dict[str, Any]) -> None:
    """剂型替代候选的契约校验与确定性补强（2026-10-23 SPEC §4.3）。

    四条硬约束（D-1 裁决）：
    1. `evidence_status` 只能取三种登记值，不得自造；
    2. `usage_spec` 只能是说明书级规格，不得夹带饮片克重；
    3. 点中毒性/峻烈药材的产品必须给出 `avoid_if`，否则视为裸奔推荐；
    4. 与当前方存在药味重叠时，重复用药提示必须出现在操作者可见处——
       模型没写就由结构化数据确定性补一句，**不靠模型自觉**。

    这里只校验「是否自相矛盾 / 是否裸奔」，不替操作者做医学判断——
    是否采纳由操作者与确定性禁忌规则决定。
    """
    options = payload.get("dosage_form_options")
    reply = str(payload.get("reply") or "")
    if not options:
        return
    if not isinstance(options, list):
        raise ConsultError("剂型替代候选必须是数组")
    valid_statuses = _valid_evidence_statuses()
    for idx, item in enumerate(options, start=1):
        if not isinstance(item, dict):
            raise ConsultError(f"第 {idx} 条剂型替代候选不是对象")
        name = str(item.get("product_name") or "").strip()
        if not name:
            raise ConsultError(f"第 {idx} 条剂型替代候选缺少 product_name")
        status = str(item.get("evidence_status") or "unverified")
        if status not in valid_statuses:
            raise ConsultError(
                f"第 {idx} 条剂型替代候选的 evidence_status=[{status}] 非法，"
                f"只能取 {'/'.join(sorted(valid_statuses))}"
            )
        usage = str(item.get("usage_spec") or "")
        if usage and re.search(r"\d+(?:\.\d+)?\s*(?:克|g|G|钱|两)", usage):
            # 丸剂按重量计服是法定说明书规格（如「水蜜丸一次 6 克」），不能一刀切禁止。
            # 2026-10-23 复核修正：判据由「整句含剂型标识」收紧为「**同一分句**内
            # 既含克重又含剂型标识」。否则「每次6克，共3袋」会因后半句的「袋」而放行，
            # 把饮片剂量伪装成产品规格。
            for clause in _CLAUSE_SPLIT_RE.split(usage):
                if not re.search(r"\d+(?:\.\d+)?\s*(?:克|g|G|钱|两)", clause):
                    continue
                if not re.search(DOSAGE_UNIT_MARKERS, clause):
                    raise ConsultError(
                        f"第 {idx} 条剂型替代候选的 usage_spec 出现饮片克重：{clause.strip()}"
                    )

        avoid = item.get("avoid_if") or []
        if any(marker in name for marker in TOXIC_HERB_MARKERS):
            if not avoid:
                raise ConsultError(
                    f"第 {idx} 条剂型替代候选「{name}」涉毒性/峻烈药材，必须给出 avoid_if"
                )
    overlapped = [
        o for o in options
        if isinstance(o, dict)
        and (o.get("overlap_with_current") or [])
        # 代煎 / 自煎 / 配方颗粒 是本方原样的另一种投递方式，不存在「重复用药」，
        # 其 overlap 字段即使被模型填满也不构成风险提示（否则会产生噪音警示）。
        and str(o.get("form") or "") not in ("代煎", "自煎", "配方颗粒")
    ]
    if overlapped:
        # 重复用药风险**不靠模型自觉**：由结构化数据确定性派生一句提示补进正文。
        # 理由：模型已如实填了 overlap_with_current（这是事实），把它翻译成操作者
        # 能读的警示句属于确定性派生，不是编造；而整条拒绝会连带丢弃已经正确的
        # 成药清单，代价远大于收益。
        avoid_text = "；".join(
            str(x) for o in options if isinstance(o, dict) for x in (o.get("avoid_if") or [])
        )
        marker_present = any(m in f"{reply}；{avoid_text}" for m in OVERLAP_WARNING_MARKERS)
        if not marker_present:
            detail = "；".join(
                f"{o.get('product_name')}与本方重复药味（"
                + "、".join(str(x) for x in (o.get("overlap_with_current") or []))
                + "）"
                for o in overlapped
            )
            payload["reply"] = (
                f"{reply}\n\n【重复用药提示】{detail}。同时服用须防同一药味剂量叠加，"
                f"建议按说明书单方用量服用，不与本方汤剂同日叠加。"
            )


def _scan_executable_content(text: str) -> List[str]:
    """对单段文本跑「可执行处方内容」扫描（分句判据 + 数词归一）。

    2026-10-23 红队复核修正：
    1. 旧实现只扫 `reply`，`condition_acknowledged` / `caveats` / `open_questions`
       三个**同样会被前端展示**的字段完全不设防（P0，已实证可整段夹带汤剂）；
    2. 旧实现只认阿拉伯数字，「北沙参十五克」天然逃逸；
    3. 旧实现 reply 侧一刀切禁克重，连「水蜜丸一次6克」这种合规规格也拒，
       与 prompt 允许「说明书级规格」自相矛盾（P1）。
    现统一为：数词归一 → 分句切分 → 剔除包装规格 → 同分句含剂型标识则放行克重。
    """
    hits: List[str] = []
    normalized = _normalize_numerals_for_scan(text or "")
    for clause in _CLAUSE_SPLIT_RE.split(normalized):
        if not clause.strip():
            continue
        scrubbed = PACKAGE_SPEC_PATTERN.sub("", clause)
        # 只有「剂型标识紧贴剂量」才算产品规格；仅同分句出现「袋」不算
        product_dose_hits = len(_PRODUCT_DOSE_RE.findall(scrubbed))
        for pattern, reason in FORBIDDEN_CONTENT_PATTERNS:
            matches = re.findall(pattern, scrubbed)
            if not matches:
                continue
            if reason.startswith("饮片克重") and len(matches) <= product_dose_hits:
                continue
            if reason not in hits:
                hits.append(reason)
    # 无单位剂量清单：「北沙参 15、麦冬 12、玉竹 10」
    if (
        len(_HERB_DOSE_RE.findall(normalized)) >= 2
        and not re.search(DOSAGE_UNIT_MARKERS, normalized)
        and "饮片剂量清单（药名连排数值）" not in hits
    ):
        hits.append("饮片剂量清单（药名连排数值）")
    return hits


# 需要逐个扫描的文本字段。条件是把「会被前端原样展示」的字段全部纳入：
# 少扫一个字段就等于给处方开了一条展示通道。
_SCANNED_TEXT_FIELDS: Tuple[str, ...] = ("reply", "condition_acknowledged")
_SCANNED_LIST_FIELDS: Tuple[str, ...] = ("caveats", "open_questions", "references")


def sanitize_prescription_text(text: str) -> Tuple[str, List[str]]:
    """对文本中的饮片克重、煎服法、连排剂量等执行安全脱敏与剥离（2026-10-25 商业级鲁棒性修复）。

    保留病机辨析主体，消除直接照方抓药特征。
    """
    if not text or not str(text).strip():
        return text, []

    violations: List[str] = []
    raw_text = str(text)

    # 1. 连排饮片剂量脱敏（例如 "北沙参 15、麦冬 12" -> "北沙参 [用量已剥离]、麦冬 [用量已剥离]"）
    if not re.search(DOSAGE_UNIT_MARKERS, raw_text):
        def _sub_herb_dose(m: re.Match) -> str:
            s = m.group(0)
            m_name = re.match(r"^[\u4e00-\u9fa5]{2,4}", s)
            if m_name:
                return f"{m_name.group(0)} [用量已剥离]"
            return "[用量已剥离]"

        herb_matches = _HERB_DOSE_RE.findall(raw_text)
        if len(herb_matches) >= 2:
            raw_text = _HERB_DOSE_RE.sub(_sub_herb_dose, raw_text)
            violations.append("连排饮片剂量清单")

    # 2. 煎服法脱敏
    if re.search(FORBIDDEN_CONTENT_PATTERNS[1][0], raw_text):
        raw_text = re.sub(FORBIDDEN_CONTENT_PATTERNS[1][0], "[用法已依规剥离]", raw_text)
        violations.append("煎服法说明")

    # 3. 剂数脱敏
    if re.search(FORBIDDEN_CONTENT_PATTERNS[2][0], raw_text):
        raw_text = re.sub(FORBIDDEN_CONTENT_PATTERNS[2][0], "[剂数已依规剥离]", raw_text)
        violations.append("开具剂数")

    # 4. 饮片克重脱敏（排除包装规格如“每袋装10克”或紧贴剂型标识的“水蜜丸一次6克”）
    clauses = _CLAUSE_SPLIT_RE.split(raw_text)
    replaced_clauses = {}
    for clause in clauses:
        c_str = clause.strip()
        if not c_str:
            continue
        if PACKAGE_SPEC_PATTERN.search(c_str) or _PRODUCT_DOSE_RE.search(c_str):
            continue
        if re.search(r"\d+(?:\.\d+)?\s*(?:克|g|G|钱|两)", c_str):
            c_sanitized = re.sub(r"\d+(?:\.\d+)?\s*(?:克|g|G|钱|两)", "[用量已依规剥离]", c_str)
            replaced_clauses[c_str] = c_sanitized
            if "饮片克重" not in violations:
                violations.append("饮片克重")
        elif _CN_NUM_RE.search(c_str):
            c_sanitized = _CN_NUM_RE.sub("[用量已依规剥离]", c_str)
            c_sanitized = re.sub(r"\[用量已依规剥离\]\s*(?:克|钱|两|剂|g|G)", "[用量已依规剥离]", c_sanitized)
            replaced_clauses[c_str] = c_sanitized
            if "饮片克重" not in violations:
                violations.append("饮片克重")

    for orig, repl in replaced_clauses.items():
        raw_text = raw_text.replace(orig, repl)

    return raw_text, violations


def sanitize_payload_prescription_content(payload: Dict[str, Any]) -> List[str]:
    """对 payload 中展示的文本字段进行处方违规内容安全剥离，返回所有剥离违规项。

    仅当回复为长文实质性医学辨析（>50字）且偶发夹带违规克重时进行脱敏挽救；
    若为短文本或纯处方列表，不进行脱敏，保留违规特征交由硬断言坚决打回。
    """
    reply_text = str(payload.get("reply") or "").strip()
    # 仅长篇研析才进行脱敏挽救；短处方（如"桂枝9克，水煎服"）保留特征交由硬断言拒绝
    if len(reply_text) < 50:
        return []

    # 若原本无任何违规特征，直接返回
    if not _scan_executable_content(reply_text):
        return []

    all_violations = []

    for field in _SCANNED_TEXT_FIELDS:
        text = payload.get(field)
        if text and isinstance(text, str):
            clean_text, vios = sanitize_prescription_text(text)
            if vios:
                payload[field] = clean_text
                all_violations.extend(vios)

    for field in _SCANNED_LIST_FIELDS:
        items = payload.get(field) or []
        if isinstance(items, list):
            new_items = []
            for item in items:
                if isinstance(item, str):
                    clean_i, vios = sanitize_prescription_text(item)
                    new_items.append(clean_i)
                    if vios:
                        all_violations.extend(vios)
                else:
                    new_items.append(item)
            payload[field] = new_items

    if all_violations:
        uniq_vios = sorted(set(all_violations))
        caveats = list(payload.get("caveats") or [])
        note = (
            f"【安全审核提示】AI 研析回复中部分表述涉具体 {'、'.join(uniq_vios)}，"
            "已依据处方安全规约由守卫系统自动剥离。研析内容仅作学术机理与辨证探讨，严禁按此直接配伍抓药。"
        )
        if note not in caveats:
            caveats.append(note)
        payload["caveats"] = caveats

    return all_violations


def assert_no_prescription_fields(payload: Dict[str, Any]) -> None:
    """运行期断言（§6.3 硬约束）：研析响应不得含可执行处方字段或内容。

    1. 字段级：响应体出现任何处方类键名即失败（结构里本就没有，属双保险）；
    2. 内容级：**所有会被展示的文本字段**（reply / condition_acknowledged /
       caveats[] / open_questions[] / references[]）逐一分句扫描饮片克重、
       煎服法、剂数；任一字段命中即整体失败；
    3. 剂型替代候选：按 SPEC §4.3 四条硬约束校验（证据状态、规格、毒性、重叠）。

    设计原则不变：**宁可显式失败，也不返回一份看起来像处方、可被直接照抓的研析文本。**
    """
    hit_keys = sorted(FORBIDDEN_RESPONSE_KEYS & set(payload))
    if hit_keys:
        raise ConsultError(f"研析响应出现可执行处方字段：{', '.join(hit_keys)}")

    for field in _SCANNED_TEXT_FIELDS:
        hits = _scan_executable_content(str(payload.get(field) or ""))
        if hits:
            raise ConsultError(f"研析响应字段 {field} 出现可执行处方内容：{'、'.join(hits)}")

    for field in _SCANNED_LIST_FIELDS:
        items = payload.get(field) or []
        if not isinstance(items, list):
            items = [items]
        for item in items:
            hits = _scan_executable_content(str(item if not isinstance(item, dict) else item.get("text", "")))
            if hits:
                raise ConsultError(
                    f"研析响应字段 {field} 出现可执行处方内容：{'、'.join(hits)}"
                )

    _check_dosage_form_options(payload)

    # 候选字段同样不得成为夹带通道（product_name / efficacy_match 会被前端展示）
    for idx, opt in enumerate(payload.get("dosage_form_options") or [], start=1):
        if not isinstance(opt, dict):
            continue
        for key in ("product_name", "efficacy_match"):
            hits = _scan_executable_content(str(opt.get(key) or ""))
            if hits:
                raise ConsultError(
                    f"第 {idx} 条剂型替代候选的 {key} 出现可执行处方内容：{'、'.join(hits)}"
                )

    # 确定性补写后的正文复检
    final_hits = _scan_executable_content(str(payload.get("reply") or ""))
    if final_hits:
        raise ConsultError(f"研析响应字段 reply 出现可执行处方内容：{'、'.join(final_hits)}")


def _validate_request(payload: Dict[str, Any]) -> List[str]:
    """请求体校验（模块级，供单元测试直接引用）：缺字段一律列出，绝不静默兜底。"""
    violations: List[str] = []
    for field in ("command_id", "workflow_id", "message"):
        value = payload.get(field)
        if not value or not str(value).strip():
            violations.append(f"缺少 {field}（必填）")
    profile_id = payload.get("profile_id")
    if profile_id is not None and not isinstance(profile_id, str):
        violations.append("profile_id 必须是字符串或 null")
    episode_id = payload.get("episode_id")
    if episode_id is not None and not isinstance(episode_id, str):
        violations.append("episode_id 必须是字符串或 null")
    return violations
