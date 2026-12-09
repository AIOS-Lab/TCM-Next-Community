"""domain.fact_key_registry

原生中文事实键目标树注册器。

契约依据：《API契约与数据Schema规范》§4.1（四诊全量目标树）、§4.2（档案画像键）。
硬约束（SPEC §8.4 / 门禁 1）：
- 未登记的 fact_key 一律视为非法，写入路径必须显式报错；
- 禁止静默丢弃或降级为成功（属 AGENTS.md「失败不假成功」红线）；
- 每个叶子键的取值集合必须包含「未查」，用于承载显式未采集声明。

来源：由《2026-09-20-工作台UI与动态四诊交互SPEC》门禁 1 补齐的全量目标树，
本模块是其唯一代码事实源，UI Agent 生成的规则与前端采集均须以此校验。
"""

from typing import Dict, FrozenSet, List, Optional, Tuple

_UNCHECKED = "未查"

# 四诊事实键目标树：{fact_key: 允许取值集合}
FOUR_DIAGNOSIS_TREE: Dict[str, Tuple[str, ...]] = {
    # ---------- 望诊 ----------
    "四诊.望诊.神志": ("得神", "少神", "失神", "神乱", _UNCHECKED),
    "四诊.望诊.面色": ("面色㿠白", "面红目赤", "面色萎黄", "两颧潮红", "面色青紫", "面色黧黑", _UNCHECKED),
    "四诊.望诊.形体": ("形体肥胖", "形体消瘦", "肌肉坚实", "肌肉萎软", _UNCHECKED),
    "四诊.望诊.姿态": ("喜暖加衣", "掀被扬手", "护腹伛偻", "但坐不得卧", "辗转不安", _UNCHECKED),
    "四诊.望诊.头面五官.目": ("目赤肿痛", "目眦淡白", "目窠微肿", "目睛呆滞", _UNCHECKED),
    "四诊.望诊.头面五官.唇口": ("唇色淡白", "唇色红赤", "口唇干裂", "口角流涎", _UNCHECKED),
    "四诊.望诊.舌象.舌质": ("淡红", "淡白", "红绛", "紫暗有瘀斑", _UNCHECKED),
    "四诊.望诊.舌象.舌苔": ("薄白润", "黄厚腻", "白滑如积粉", "光剥少苔", _UNCHECKED),
    "四诊.望诊.食指络脉": ("络浮浅", "络沉滞", "络色淡红", "络色紫滞", "透关射甲", _UNCHECKED),
    # ---------- 闻诊 ----------
    "四诊.闻诊.语声": ("语声洪亮", "语声低微", "语声重浊", "谵语", "郑声", _UNCHECKED),
    "四诊.闻诊.呼吸": ("呼吸喘促", "呼吸微弱", "气短不足以息", "喉中哮鸣", _UNCHECKED),
    "四诊.闻诊.咳声": ("咳声重浊", "咳声清脆", "咳声阵作", "咳声无力", _UNCHECKED),
    "四诊.闻诊.呃逆嗳气": ("呃逆频作", "嗳气酸腐", "善太息", _UNCHECKED),
    "四诊.闻诊.气味": ("口气酸臭", "口气腐秽", "痰涕腥臭", "病室异味", _UNCHECKED),
    # ---------- 问诊 ----------
    # 说明（R3-3 §4.4.2）：寒热 / 汗出 / 头身 三键的首个取值即「明确否认」语义的阴性取值，
    # 与病理取值同列登记以便校验放行；其阴性语义由 NEGATIVE_VALUES 单独承载，禁止在此处推断。
    "四诊.问诊.寒热": ("无寒热", "恶寒发热.恶寒重发热轻", "往来寒热", "但热不寒", "但寒不热", _UNCHECKED),
    # 硬约束（R3-3 §4.4.3）：既有取值「无汗」是**病理体征**（表实闭汗），
    # 保留不动且绝不得计入阴性集合——否则表实类方证会被错误排除。
    "四诊.问诊.汗出": ("汗出如常", "无汗", "自汗", "盗汗", "大汗不止", _UNCHECKED),
    "四诊.问诊.头身": ("头身无苦", "头身困重", "关节酸痛", "头痛如裹", "项背强痛", _UNCHECKED),
    "四诊.问诊.口渴": ("口不渴", "口渴喜冷饮", "口渴喜热饮", "口苦咽干", _UNCHECKED),
    "四诊.问诊.饮食": ("纳差便溏", "消谷善饥", "食入即吐", "不思饮食", _UNCHECKED),
    "四诊.问诊.胸腹": ("胸胁胀满", "心下痞硬", "腹满时痛", "悸动筑筑", _UNCHECKED),
    "四诊.问诊.二便": ("便秘干结", "便溏完谷不化", "小便清长", "小便短赤", _UNCHECKED),
    "四诊.问诊.睡眠": ("入睡困难", "多梦易醒", "嗜睡困倦", "彻夜不眠", _UNCHECKED),
    "四诊.问诊.情志": ("抑郁善叹息", "心烦易怒", "悲忧欲哭", "惊怯不安", _UNCHECKED),
    "四诊.问诊.病程": ("新病数日", "迁延数周", "反复发作经年", _UNCHECKED),
    "四诊.问诊.诱因": ("受风寒", "饮食不节", "情志所伤", "劳倦过度", "无明显诱因", _UNCHECKED),
    # ---------- 问诊：第二轮修复 SPEC §4.11 新增四支（D-4 装配链路前置） ----------
    # 登记依据：《2026-09-20-工作台第二轮修复SPEC》§4.11；未登记即拒绝，UI Agent 不得伪造。
    "四诊.问诊.咳嗽": (
        "干咳无痰", "咳吐清稀白痰", "咳吐黄稠痰", "咳声重浊痰多",
        "阵发呛咳连声", "夜间咳甚", "晨起咳甚", _UNCHECKED,
    ),
    "四诊.问诊.痰液": (
        "痰清稀如水", "痰白黏难咯", "痰黄稠成块", "痰少黏滞", "痰多易咯", "无痰", _UNCHECKED,
    ),
    "四诊.问诊.咽喉": ("咽痒即咳", "咽干", "咽痛", "咽中异物感", "咽部红肿", _UNCHECKED),
    "四诊.问诊.鼻塞流涕": (
        "鼻塞不通", "流清涕", "流黄浊涕", "喷嚏频作", "鼻塞流涕已消失", _UNCHECKED,
    ),
    # ---------- 切诊 ----------
    "四诊.切诊.脉象": ("浮紧有力", "浮缓", "沉细无力", "弦数", "结代", _UNCHECKED),
    "四诊.切诊.按诊.腹部": ("腹软喜按", "腹硬拒按", "腹满濡软", "少腹硬满", _UNCHECKED),
    "四诊.切诊.按诊.手足": ("手足温热", "手足厥冷", "手足心热", _UNCHECKED),
    "四诊.切诊.按诊.肌肤": ("肌肤润泽", "肌肤甲错", "按之凹陷不起", _UNCHECKED),
}

FOUR_DIAGNOSIS_TREE.update({
    "四诊.望诊.舌象.舌质.颜色": ("淡白", "淡红", "红", "绛", "紫", _UNCHECKED),
    "四诊.望诊.舌象.舌质.形态": ("齿痕", "裂纹", "胖大", "瘦薄", _UNCHECKED),
    "四诊.望诊.舌象.舌苔.颜色": ("白", "黄", "灰", "黑", _UNCHECKED),
    "四诊.望诊.舌象.舌苔.厚薄": ("薄", "厚", _UNCHECKED),
    "四诊.望诊.舌象.舌苔.润燥": ("润", "燥", _UNCHECKED),
    "四诊.问诊.大便": ("便秘干结", "便溏完谷不化", _UNCHECKED),
    "四诊.问诊.小便": ("小便清长", "小便短赤", "小便频", _UNCHECKED),
    "四诊.问诊.寒热时序": ("冷与热同时", "冷热交替", "先冷后热", "先热后冷", _UNCHECKED),
    "四诊.问诊.病程.起始": (_UNCHECKED,),
    "四诊.问诊.病程.变化": (_UNCHECKED,),
    "四诊.问诊.病程.既往处置": (_UNCHECKED,),
    "四诊.问诊.病程.处置后变化": (_UNCHECKED,),
    "四诊.切诊.脉象.脉位": ("浮", "沉", _UNCHECKED),
    "四诊.切诊.脉象.脉速": ("迟", "数", _UNCHECKED),
    "四诊.切诊.脉象.脉形": ("弦", "紧", _UNCHECKED),
    "四诊.切诊.脉象.原话": (_UNCHECKED,),
    "四诊.望诊.舌象.原话": (_UNCHECKED,),
})

DYNAMIC_SUPPLEMENT_SLOTS = tuple(f"四诊.问诊.动态补问.{index}" for index in range(1, 6))

_PULSE_POSITION_VALUES = ("有力", "浮", "沉", "弦", "滑", "细弱", "空虚无根")
_PULSE_POSITION_KEYS = tuple(f"四诊.切诊.脉象.{part}" for part in ("左寸", "左关", "左尺", "右寸", "右关", "右尺"))
_STAGE2_VALUES = {
    "四诊.望诊.舌象.舌质.颜色": ("淡白", "淡红(正常)", "红", "绛红", "紫暗"),
    "四诊.望诊.舌象.舌质.形态": ("正常", "胖大", "边有齿痕", "瘦薄", "裂纹", "瘀斑瘀点"),
    "四诊.望诊.舌象.舌苔.颜色": ("白苔", "黄苔", "灰黑苔", "无苔/光剥"),
    "四诊.望诊.舌象.舌苔.质地": ("薄润(正常)", "厚苔", "腻苔", "干燥少津", "水滑", "剥落"),
    "四诊.问诊.睡眠": ("睡眠正常", "难以入睡", "浅睡易醒", "多梦", "定时易醒", "嗜睡难醒"),
    "四诊.问诊.睡眠.易醒时段": (
        "23:00-1:00(子时·胆)", "1:00-3:00(丑时·肝)", "3:00-5:00(寅时·肺)", "5:00-7:00(卯时·大肠)", "其他固定时间",
    ),
    "四诊.问诊.饮食": ("胃口正常", "不想吃/纳呆", "吃一点就胀", "易饿/善饥", "恶心反胃", "偏嗜冷热或某味"),
    "四诊.问诊.大便": ("每日成形黄软(正常)", "偏干/秘结", "数日一行", "偏稀溏", "水样便", "黏腻不爽/粘马桶", "气味恶臭", "偏黑或夹未消化物"),
    "四诊.问诊.小便": ("淡黄通畅(正常)", "清长如水", "深黄/偏赤", "尿频", "夜尿多", "排尿不畅/涩痛"),
    "四诊.问诊.小便.夜尿频次": ("每夜1-2次", "每夜3次及以上"),
    "四诊.问诊.口渴": ("正常", "口渴喜冷饮/冰水", "口渴喜热饮", "口干但不想喝水/喝不下", "不渴少饮", "伴口苦", "伴口黏口甜"),
    "四诊.切诊.按诊.手足": ("温热正常", "手脚冰凉", "仅脚凉(手温)", "手足心发热/烦热", "下肢畏冷"),
    "四诊.问诊.寒热": ("寒热正常", "怕冷/畏寒", "怕风", "发热/身热", "恶寒发热并见", "阵发潮热/午后低热", "上热下寒(上燥下冷)"),
    "四诊.问诊.汗出": ("正常", "动辄自汗", "夜间盗汗", "几乎无汗", "头/手足局部多汗", "汗出偏黏或带凉意"),
    "四诊.问诊.体力精神": ("精神充沛(正常)", "晨起困倦起不来", "易疲劳乏力", "头昏脑胀/难集中", "心烦易怒", "情绪低落/焦虑"),
    "四诊.问诊.月经": ("规律正常", "周期提前", "周期推后", "经期紊乱", "量少色淡", "量多", "痛经/血块", "白带异常", "已绝经/孕产期"),
    "四诊.问诊.月经.痛经详情": ("小腹冷痛喜按", "胀痛拒按", "暗红血块多"),
    "四诊.问诊.男性生殖": ("正常", "性欲减退", "精力/功能偏弱", "遗精/滑精", "阴囊潮湿或冷感"),
    "四诊.望诊.形体": ("匀称适中", "消瘦枯槁", "偏胖松软", "虚胖浮肿", "腹大四肢细"),
    "四诊.闻诊.语声": ("正常", "声音洪亮有力", "声低气怯/懒言", "声音嘶哑", "爱叹息(太息)", "口气明显"),
    "四诊.闻诊.呼吸": ("无异常", "咳嗽无痰(干咳)", "咳嗽有痰", "气喘/呼吸短促", "胸闷气短"),
    "四诊.问诊.痰液": ("清稀白痰", "黄稠痰", "泡沫痰", "黏稠难咯", "痰中带血丝"),
    "四诊.切诊.脉象.左右对比": ("左明显大于右", "左略大于右", "左右相当", "右略大于左", "右明显大于左"),
    "四诊.切诊.脉象.整体脉势": (
        "柔和有神(有胃气)", "硬急搏指(偏紧/弦硬)", "细弱无力", "尺部空虚无根", "轻按即得(浮)",
        "重按始得(沉)", "偏慢(迟)", "偏快(数)", "滑利流利(滑)", "涩滞不畅(涩)",
    ),
    **dict.fromkeys(_PULSE_POSITION_KEYS, _PULSE_POSITION_VALUES),
}
_STAGE2_SINGLE_ENUM_KEYS = frozenset({
    "四诊.望诊.舌象.舌质.颜色", "四诊.望诊.舌象.舌苔.颜色",
    "四诊.问诊.小便.夜尿频次", "四诊.切诊.脉象.左右对比",
})
_STAGE2_MULTI_ENUM_KEYS = frozenset(_STAGE2_VALUES) - _STAGE2_SINGLE_ENUM_KEYS
LEGACY_SINGLE_ENUM_VALUES = {
    key: frozenset(FOUR_DIAGNOSIS_TREE[key]) - {_UNCHECKED}
    for key in _STAGE2_MULTI_ENUM_KEYS & FOUR_DIAGNOSIS_TREE.keys()
    if key != "四诊.望诊.舌象.舌质.形态"
}
for _key, _values in _STAGE2_VALUES.items():
    _legacy_values = (value for value in FOUR_DIAGNOSIS_TREE.get(_key, ()) if value != _UNCHECKED)
    FOUR_DIAGNOSIS_TREE[_key] = (*dict.fromkeys((*_values, *_legacy_values)), _UNCHECKED)
FOUR_DIAGNOSIS_TREE.update(dict.fromkeys(DYNAMIC_SUPPLEMENT_SLOTS, (_UNCHECKED,)))

TEXT_FACT_KEYS = frozenset({
    "四诊.问诊.病程.起始", "四诊.问诊.病程.变化",
    "四诊.问诊.病程.既往处置", "四诊.问诊.病程.处置后变化",
    "四诊.切诊.脉象.原话", "四诊.望诊.舌象.原话", *DYNAMIC_SUPPLEMENT_SLOTS,
})
MULTI_ENUM_KEYS = _STAGE2_MULTI_ENUM_KEYS | {"四诊.切诊.脉象.脉形"}

# ---------------------------------------------------------------------------
# 非互斥内容的 aspect 拆分（ADR-SUP-2026-11-20 §1.2）
#
# 同一事实主题下互不冲突的观察维度不得共用一个可覆盖键。基础键仍保留为
# 历史兼容键（只读投影），新写入按取值归入对应 aspect 键：
#
#   四诊.问诊.咳嗽.痰质 / .时段 / .频次 / .诱因
#
# 硬约束：
# - 值 → aspect 的归类表只覆盖**已登记取值**；未归类取值保留基础键，不猜测语义；
# - `.诱因` 的取值集合引用全身诱因枚举，它只接受模型显式生成，不做自动拆分，
#   避免与 `四诊.问诊.诱因` 重复计数；
# - 同一取值不得同时登记在两个 aspect 中（`aspect_registry_violations()` 自检）。
# ---------------------------------------------------------------------------
ASPECT_SPLITS: Dict[str, Dict[str, Tuple[str, ...]]] = {
    "四诊.问诊.咳嗽": {
        "痰质": ("干咳无痰", "咳吐清稀白痰", "咳吐黄稠痰", "咳声重浊痰多"),
        "时段": ("夜间咳甚", "晨起咳甚"),
        "频次": ("阵发呛咳连声",),
        "诱因": ("受风寒", "饮食不节", "情志所伤", "劳倦过度", "无明显诱因"),
    },
}


def aspect_split_violations() -> List[str]:
    """自检：aspect 表与基础键取值集合的一致性。空列表表示一致。"""
    problems: List[str] = []
    for base_key, aspects in ASPECT_SPLITS.items():
        base_values = FOUR_DIAGNOSIS_TREE.get(base_key)
        if base_values is None:
            problems.append(f"aspect 拆分登记在未登记的基础键：{base_key}")
            continue
        seen: Dict[str, str] = {}
        for aspect, values in aspects.items():
            if not aspect or "." in aspect:
                problems.append(f"aspect 名不得为空或含点号：{base_key}.{aspect}")
            for value in values:
                if value in seen and seen[value] != aspect:
                    problems.append(f"取值 {value} 同时登记在 {base_key}.{seen[value]} 与 .{aspect}")
                seen[value] = aspect
        auto = {value for value, _ in _aspect_value_index(base_key).items()}
        for value in sorted(auto):
            if value not in base_values:
                problems.append(f"自动拆分取值 {value} 不在 {base_key} 的取值集合内")
    return problems


def _aspect_value_index(base_key: str) -> Dict[str, str]:
    """基础键取值 → aspect（只包含基础键自身取值集合内的值）。"""
    aspects = ASPECT_SPLITS.get(base_key) or {}
    base_values = FOUR_DIAGNOSIS_TREE.get(base_key) or ()
    index: Dict[str, str] = {}
    for aspect, values in aspects.items():
        for value in values:
            if value in base_values:
                index.setdefault(value, aspect)
    return index


def aspect_base_key(fact_key: str) -> Optional[str]:
    """若为 aspect 键，返回基础键；否则 None。"""
    if not isinstance(fact_key, str) or "." not in fact_key:
        return None
    base, _, aspect = fact_key.rpartition(".")
    if base in ASPECT_SPLITS and aspect in ASPECT_SPLITS[base]:
        return base
    return None


def is_aspect_key(fact_key: str) -> bool:
    return aspect_base_key(fact_key) is not None


def split_aspect_key(fact_key: str, value) -> str:
    """把「基础键 + 取值」投影为 aspect 键；无法归类时原样返回。

    纯函数，不写任何历史事件；调用方决定写入还是只读展示。
    """
    if not isinstance(fact_key, str):
        return fact_key
    key = fact_key.strip()
    if is_aspect_key(key) or key not in ASPECT_SPLITS:
        return key
    if value is None:
        return key
    aspect = _aspect_value_index(key).get(str(value))
    return f"{key}.{aspect}" if aspect else key


def project_legacy_aspects(facts: Dict[str, object]) -> Tuple[Dict[str, object], List[str]]:
    """历史基础键的只读兼容投影：返回 (投影副本, 被投影的历史键列表)。

    入参不被修改；历史不可变事件不回写。已存在的 aspect 键优先，不被基础键覆盖。
    """
    projected: Dict[str, object] = {}
    legacy_keys: List[str] = []
    for key, value in (facts or {}).items():
        canonical = split_aspect_key(key, value)
        if canonical != key:
            legacy_keys.append(key)
        if canonical in projected and projected[canonical] != value:
            # 同一 aspect 出现两个互斥历史取值：保留首个，交由调用方按冲突处理。
            continue
        projected.setdefault(canonical, value)
    return projected, legacy_keys


_NOT_COLLECTED = "未采集"

# ---------------------------------------------------------------------------
# 阴性取值登记（R3-3 §4.4）
#
# 语义：某事实键的取值若落入本映射，说明操作者**明确否认**该维度异常，
# 该事实以 `denied` 状态进入信封的 `negative_facts`，而不是 `observed`。
#
# 与取值集合分离的理由（§4.4.1）：把「阴性」语义混进取值枚举会造成误读——
# 取值枚举回答「这个键能取哪些值」，本映射回答「哪些取值表示明确否认」，
# 二者是两个不同的问题，必须分开登记。
#
# 硬约束：
# - 本映射的取值**必须同时**出现在对应键的取值集合中，否则校验会以「取值非法」拒绝；
# - 「未查」**不是**阴性取值：它表示「已看过但未点选」，归属 unobserved 而非 denied；
# - 「无汗」**不得**登记在此（§4.4.3，表实闭汗属阳性体征）。
# ---------------------------------------------------------------------------
NEGATIVE_VALUES: Dict[str, FrozenSet[str]] = {
    "四诊.望诊.舌象.舌质.颜色": frozenset({"淡红(正常)"}),
    "四诊.望诊.舌象.舌质.形态": frozenset({"正常"}),
    "四诊.望诊.舌象.舌苔.质地": frozenset({"薄润(正常)"}),
    "四诊.问诊.睡眠": frozenset({"睡眠正常"}),
    "四诊.问诊.饮食": frozenset({"胃口正常"}),
    "四诊.问诊.大便": frozenset({"每日成形黄软(正常)"}),
    "四诊.问诊.小便": frozenset({"淡黄通畅(正常)"}),
    "四诊.问诊.口渴": frozenset({"正常"}),
    "四诊.切诊.按诊.手足": frozenset({"温热正常"}),
    "四诊.问诊.寒热": frozenset({"无寒热", "寒热正常"}),
    "四诊.问诊.汗出": frozenset({"汗出如常", "正常"}),
    "四诊.问诊.体力精神": frozenset({"精神充沛(正常)"}),
    "四诊.问诊.月经": frozenset({"规律正常"}),
    "四诊.问诊.男性生殖": frozenset({"正常"}),
    "四诊.问诊.头身": frozenset({"头身无苦"}),
    "四诊.望诊.形体": frozenset({"匀称适中"}),
    "四诊.闻诊.语声": frozenset({"正常"}),
    "四诊.闻诊.呼吸": frozenset({"无异常"}),
    "四诊.切诊.脉象.整体脉势": frozenset({"柔和有神(有胃气)"}),
}

# 档案画像事实键（非四诊，Step 1 来源）
PROFILE_TREE: Dict[str, Tuple[str, ...]] = {
    "档案.性别": ("男", "女", _NOT_COLLECTED),
    "档案.慢病史": ("无", "高血压", "糖尿病", "冠心病", "慢性胃炎", _NOT_COLLECTED),
    "档案.过敏史": ("无", "青霉素头孢", "磺胺类", "中药过敏", "食物蛋白海鲜", _NOT_COLLECTED),
    "档案.手术介入史": ("无", "有", _NOT_COLLECTED),
    "档案.生理期状态": (
        "经期正常", "经期推迟", "经期提前", "经量过多", "经量过少", "痛经血块",
        "正值经期", "妊娠期", "哺乳期", "绝经", "不适用", _NOT_COLLECTED,
    ),
}

# `档案.年龄` 为数值型，不进取值集合校验
NUMERIC_KEYS: FrozenSet[str] = frozenset({"档案.年龄"})


class FactKeyViolation(ValueError):
    """事实键非法：未登记、取值越界或语义误用"""


def all_keys() -> FrozenSet[str]:
    """返回全部已登记事实键（含数值型）"""
    return frozenset(FOUR_DIAGNOSIS_TREE) | frozenset(PROFILE_TREE) | NUMERIC_KEYS


def four_diagnosis_keys() -> FrozenSet[str]:
    """返回四诊**维度**键（不含 aspect 细分键）。

    用于「无静默省略」的全量覆盖核对：三态补全只针对维度键，避免 aspect
    细分把未采集声明膨胀成按 aspect 计数。
    """
    return frozenset(FOUR_DIAGNOSIS_TREE)


def writable_four_diagnosis_keys() -> FrozenSet[str]:
    """返回可写入的四诊事实键：维度键 + 已登记的 aspect 细分键。

    用于 UI Agent 白名单与写入校验；与 `four_diagnosis_keys()` 的差别仅在于
    是否包含 aspect 细分，采集范围补全仍以维度键为准。
    """
    aspect_keys = {
        f"{base}.{aspect}"
        for base, aspects in ASPECT_SPLITS.items()
        for aspect in aspects
    }
    return frozenset(FOUR_DIAGNOSIS_TREE) | frozenset(aspect_keys)


def negative_values(fact_key: str) -> FrozenSet[str]:
    """返回该键的阴性取值集合；未登记即返回空集合（不得据此反推为「无阴性语义」）"""
    return NEGATIVE_VALUES.get(fact_key, frozenset())


def is_negative_value(fact_key: str, value) -> bool:
    """只有登记的阴性字符串或仅含该字符串的单元素列表才表示明确否认。"""
    if isinstance(value, list):
        if len(value) != 1:
            return False
        value = value[0]
    return isinstance(value, str) and value in negative_values(fact_key)


def negative_registry_violations() -> List[str]:
    """自检：阴性取值登记与取值集合的一致性（R3-3 §4.4.2 硬约束）。

    返回违规描述列表，空列表表示一致。用于单测与启动自检，
    不作为运行时拦截（运行时以 validate() 为准）。
    """
    problems: List[str] = []
    for key, negs in NEGATIVE_VALUES.items():
        permitted = FOUR_DIAGNOSIS_TREE.get(key)
        if permitted is None:
            problems.append(f"阴性取值登记于未登记的四诊键：{key}")
            continue
        for val in sorted(negs):
            if val not in permitted:
                problems.append(f"阴性取值 {val} 不在 {key} 的取值集合内（校验会拒绝该取值）")
    return problems


def is_registered(fact_key: str) -> bool:
    return fact_key in all_keys() or is_aspect_key(fact_key)


def allowed_values(fact_key: str) -> Optional[Tuple[str, ...]]:
    """返回该键的允许取值集合；数值型键返回 None。

    aspect 细分键返回其 aspect 取值集合并补上「未查」；基础键返回原取值集合。
    """
    if fact_key in FOUR_DIAGNOSIS_TREE:
        return FOUR_DIAGNOSIS_TREE[fact_key]
    base = aspect_base_key(fact_key)
    if base is not None:
        aspect = fact_key.rpartition(".")[2]
        values = ASPECT_SPLITS[base][aspect]
        return tuple(values) + ((_UNCHECKED,) if _UNCHECKED not in values else ())
    if fact_key in PROFILE_TREE:
        return PROFILE_TREE[fact_key]
    return None


def validate_follow_up_binding(fact_key: str, value) -> None:
    """复诊问题/答案的四诊事实绑定校验（ADR-SUP-2026-11-20 §1.2）。

    边界刻意比首诊写入宽：复诊问题允许模型用操作者可观察的自然语言取值
    （如「已基本不咳嗽」），只要求键已登记、且取值不能落进**另一个 aspect**。
    这样既保持 aspect 语义不串，又不会把模型合理表述误判为合同违规。

    首诊账本写入仍走严格 `validate()`，两处语义不混用。
    """
    if not isinstance(fact_key, str) or not fact_key.startswith("四诊."):
        return
    key = fact_key.strip()
    if not is_registered(key):
        raise FactKeyViolation(f"复诊四诊事实键未登记：{key}")
    if value is None or not is_aspect_key(key):
        return
    base = aspect_base_key(key) or ""
    this_aspect = key.rpartition(".")[2]
    for aspect, values in (ASPECT_SPLITS.get(base) or {}).items():
        if aspect == this_aspect:
            continue
        if str(value) in values and str(value) not in (ASPECT_SPLITS[base].get(this_aspect) or ()):
            raise FactKeyViolation(
                f"取值 {value} 属于 {base}.{aspect}，不得写入 {key}"
            )


def validate(fact_key: str, value=None) -> None:
    """校验事实键与取值。

    任一不合法即抛出 FactKeyViolation，并指出键名/取值与原因。
    严禁静默丢弃或降级为成功。

    aspect 细分键（ADR-SUP-2026-11-20）：基础键必须已登记；取值必须是该
    aspect 的取值（含「未查」）；把别的 aspect 取值写进本 aspect 视为违例，
    防止「夜间咳甚」被塞进 `.痰质` 后覆盖痰质事实。
    """
    if not fact_key or not str(fact_key).strip():
        raise FactKeyViolation("fact_key 不能为空")

    key = str(fact_key).strip()

    if key in NUMERIC_KEYS:
        if value is not None and not isinstance(value, (int, float)):
            raise FactKeyViolation(f"事实键 {key} 为数值型，取值必须为数字，实际为 {type(value).__name__}")
        return

    if key in TEXT_FACT_KEYS:
        if value is None or value == _UNCHECKED:
            return
        if not isinstance(value, str):
            raise FactKeyViolation(f"事实键 {key} 为文本型，value 必须为字符串")
        return

    base = aspect_base_key(key)
    if base is not None and key not in FOUR_DIAGNOSIS_TREE:
        if value is None:
            return
        permitted = allowed_values(key) or ()
        if str(value) not in permitted:
            raise FactKeyViolation(
                f"事实键 {key} 取值非法：{value}；合法取值：{', '.join(permitted)}"
            )
        return

    if key not in FOUR_DIAGNOSIS_TREE and key not in PROFILE_TREE:
        raise FactKeyViolation(
            f"事实键未登记：{key}；须先在《API契约与数据Schema规范》§4.1/§4.2 目标树登记后方可写入"
        )

    if value is None:
        return

    permitted = FOUR_DIAGNOSIS_TREE.get(key) or PROFILE_TREE.get(key)
    if permitted and str(value) not in permitted:
        raise FactKeyViolation(f"事实键 {key} 取值非法：{value}；合法取值：{', '.join(permitted)}")


def validate_batch(pairs) -> List[str]:
    """批量校验，返回全部违规描述（空列表表示全部通过）。

    pairs 为 (fact_key, value) 可迭代对象。用于一次性指出全部问题，
    避免逐条报错导致操作者反复试错。
    """
    violations: List[str] = []
    for item in pairs:
        key, value = item if isinstance(item, tuple) else (item, None)
        try:
            validate(key, value)
        except FactKeyViolation as exc:
            violations.append(str(exc))
    return violations
