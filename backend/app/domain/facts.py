"""domain.facts

四诊与病机客观事实模型：
- 严格落实北极星 5.0 原生中文 fact_key 铁律，消除拼音或英文转译损耗。
- 绝不将 unknown 默认为 denied。
- 仅当两条已确认事实互斥时成立 conflicted 状态。
"""

import re
import time
from typing import Any, Dict, Iterable, List, NamedTuple, Optional
from pydantic import BaseModel, Field, field_validator

from app.domain import fact_key_registry
from app.domain.enums import FactStatus

# 中文 fact_key 正则校验：支持中文字符、点号层级（例如："四诊.问诊.寒热"）
CHINESE_FACT_KEY_PATTERN = re.compile(r"^[\u4e00-\u9fa5a-zA-Z0-9_]+(?:\.[\u4e00-\u9fa5a-zA-Z0-9_]+)*$")


class FactItem(BaseModel):
    """单条客观中医事实项

    2026-09-20 契约扩展（API 契约 §4.3 / SPEC §8.1）：
    - 默认状态由 `unknown` 改为 `unobserved`（尚未采集）。
      原默认值会把「默默留空」落成「无法判断」，下游易读作正常，属假阴性。
    - `declared` 标记该事实是否由操作者显式产生；`observed`/`denied`/`unknown`
      三者必须是显式产物，未显式宣告时只能是 `unobserved`（cutover 守卫）。
    - `candidate` 不得进入事实信封（见 FactCollection.to_envelope）。
    """
    fact_key: str = Field(..., description="原生中文事实键，如：四诊.问诊.寒热")
    status: FactStatus = Field(default=FactStatus.UNOBSERVED, description="事实状态")
    value: Any = Field(default=None, description="事实具体值（如：恶寒发热、微汗出、浮缓）")
    source: str = Field(default="operator", description="来源：operator(操作者) / agent(归一) / import(导入)")
    declared: bool = Field(default=False, description="是否操作者显式产生（observed/denied/unknown 必须为 True）")
    certainty: float = Field(default=1.0, ge=0.0, le=1.0, description="证据确凿度 0.0 ~ 1.0（非医学置信度）")
    recorded_at: int = Field(default_factory=lambda: int(time.time()), description="秒级时间戳")
    notes: Optional[str] = Field(default=None, description="补充说明")

    @field_validator("fact_key")
    @classmethod
    def validate_chinese_fact_key(cls, v: str) -> str:
        if not v or not v.strip():
            raise ValueError("fact_key 不能为空")
        key = v.strip()
        if not CHINESE_FACT_KEY_PATTERN.match(key):
            raise ValueError(f"fact_key 格式非法，必须符合中文点号层级命名规范：{key}")
        return key

    @field_validator("declared")
    @classmethod
    def validate_declared_consistency(cls, v: bool, info) -> bool:
        """cutover 守卫：已采集类状态必须显式宣告，禁止裸 unknown。"""
        status = info.data.get("status")
        if status in (FactStatus.OBSERVED, FactStatus.DENIED, FactStatus.UNKNOWN) and not v:
            raise ValueError(
                f"状态 {getattr(status, 'value', status)} 必须由操作者显式产生，"
                f"须置 declared=True；默默留空一律为 unobserved"
            )
        return v

    @property
    def is_unobserved(self) -> bool:
        return self.status == FactStatus.UNOBSERVED

    @property
    def is_candidate(self) -> bool:
        return self.status == FactStatus.CANDIDATE

    @property
    def is_observed(self) -> bool:
        return self.status == FactStatus.OBSERVED

    @property
    def is_denied(self) -> bool:
        return self.status == FactStatus.DENIED

    @property
    def is_unknown(self) -> bool:
        return self.status == FactStatus.UNKNOWN

    @property
    def is_conflicted(self) -> bool:
        return self.status == FactStatus.CONFLICTED


class FactCollection(BaseModel):
    """事实集合与投影容器"""
    facts: Dict[str, FactItem] = Field(default_factory=dict, description="按 fact_key 索引的事实集合")

    def assert_fact(self, item: FactItem) -> None:
        """追加或更新事实项，检测潜在冲突。

        ADR-SUP-2026-11-20 §1.2：只有**同一个 fact_key**（即同一 aspect）的
        互斥取值才判 conflicted；不同 aspect 是不同键，天然并存。
        「互斥」当前覆盖 observed↔denied 与 observed(值A)↔observed(值B)：
        后者若静默覆盖，会让「痰黄」被后来的「痰白」抹掉而不留痕迹。
        """
        existing = self.facts.get(item.fact_key)
        if existing:
            if (existing.is_observed and item.is_denied) or (existing.is_denied and item.is_observed):
                item.status = FactStatus.CONFLICTED
            elif existing.is_observed and item.is_observed and existing.value != item.value:
                item.status = FactStatus.CONFLICTED
            if item.status is FactStatus.CONFLICTED:
                # 冲突态不保留任何一方取值，避免下游把其中一侧当作既成事实。
                item.value = None
        self.facts[item.fact_key] = item

    def get(self, fact_key: str) -> Optional[FactItem]:
        return self.facts.get(fact_key)

    def to_projection(self) -> Dict[str, Any]:
        """输出不可变账本消费的事实投影字典"""
        return {
            k: {
                "status": v.status.value,
                "value": v.value,
                "source": v.source,
                "certainty": v.certainty,
                "recorded_at": v.recorded_at,
            }
            for k, v in self.facts.items()
        }

    def to_envelope(self) -> Dict[str, Any]:
        """输出交给推理席的事实信封。

        契约（SPEC §8.1 / §8.3 / 附录 B.3）：
        - 只含可进入信封的状态（observed / denied / unknown）；
        - candidate 与 discarded 必须被剔除（安全验收硬项）；
        - unobserved 不作为确认事实进入，改由 unobserved_declarations 显式声明。
        """
        admitted = FactStatus.envelope_admitted()
        return {
            k: {"status": v.status.value, "value": v.value, "source": v.source}
            for k, v in self.facts.items()
            if v.status in admitted
        }

    def unobserved_declarations(self) -> List[str]:
        """输出「尚未采集」事实键列表。

        用于杜绝「留空被下游读作正常」：信封必须以显式元事实形式声明这些维度未采集，
        不得省略字段、不得填空值。
        """
        return [k for k, v in self.facts.items() if v.status == FactStatus.UNOBSERVED]

    def assert_no_candidate_in_envelope(self) -> None:
        """安全断言：信封中不得出现 candidate 状态。"""
        leaked = [k for k, v in self.facts.items() if v.status == FactStatus.CANDIDATE]
        if leaked:
            raise ValueError(f"候选事实不得进入事实信封：{', '.join(leaked)}")

    def filter_by_prefix(self, prefix: str) -> List[FactItem]:
        """按点号前缀筛选事实（如：四诊.问诊）"""
        return [v for k, v in self.facts.items() if k.startswith(prefix)]


class FactProjection(NamedTuple):
    """三态投影结果（R3-3 §4.3）。

    这是**投影产物**，不是第二套事实模型：状态取值一律来自既有 `FactStatus`，
    成员 `collection` 即既有 `FactCollection`。

    - `authoritative_facts`：已确认存在（observed）的扁平键值，含非四诊透传键；
    - `negative_facts`：明确否认（denied）的扁平键值；
    - `unobserved_declarations`：采集范围内尚未采集（unobserved）的四诊键；
    - `collection`：完整事实集合，供候选隔离门禁 `assert_no_candidate_in_envelope()` 使用；
    - `unknown_facts`：说不清/无法核验（unknown）的四诊键值。
    """

    collection: FactCollection
    authoritative_facts: Dict[str, Any]
    negative_facts: Dict[str, str]
    unobserved_declarations: List[str]
    unknown_facts: Dict[str, Optional[str]] = {}
    conflicted_facts: Dict[str, None] = {}


def resolve_collection_scope(scope_keys: Optional[Iterable[str]]) -> List[str]:
    """解析本次采集范围（R3-3 §4.5.3）。

    1. **优先**：调用方传入的采集维度声明（仅采纳其中已登记的四诊键）；
    2. **回退**：四诊键全量（宁多勿漏，与安全目标方向一致）；
    3. 声明的维度过滤后为空时同样回退，避免「声明了一个非四诊维度导致补全为空」
       从而把全部维度静默省略（属 §4.6 反例）。
    """
    declared = [str(k) for k in (scope_keys or [])]
    four = fact_key_registry.four_diagnosis_keys()
    resolved = sorted(set(declared) & set(four))
    if resolved:
        return resolved
    return sorted(four)


def project_facts(
    raw_facts: Optional[Dict[str, Any]] = None,
    *,
    scope_keys: Optional[Iterable[str]] = None,
    generate_unobserved: bool = True,
    statuses: Optional[Dict[str, FactStatus]] = None,
) -> FactProjection:
    """把扁平提交载荷投影为三态事实（R3-3 §4.3 / §4.5）。

    分流规则：
    - **非四诊键**（患者自述、菜单初步意图、患者画像、历史就诊基准等）：
      原样透传为 observed。三态完备化只针对四诊采集范围，不得为它们生成未采集声明；
    - **四诊键且取值属该键阴性集合** → `denied`；
    - **四诊键其余情形** → `observed`；
    - **四诊范围内未提交的键** → `unobserved`（仅当 `generate_unobserved=True`）。

    `statuses` 允许调用方对个别键显式声明状态（例如装配结果带出的 candidate）。
    任何 candidate 都会被 `assert_no_candidate_in_envelope()` 拒绝——该门禁在
    推演链路中真实调用，不是仅供测试的装饰。
    """
    raw = dict(raw_facts or {})
    writable = fact_key_registry.writable_four_diagnosis_keys()
    explicit = dict(statuses or {})

    collection = FactCollection()
    for key, value in raw.items():
        # ADR-SUP-2026-11-20 §1.2：非互斥内容按 aspect 拆分事实键。
        # 拆分只影响投影键，原始载荷与历史事件保持原样。
        canonical = fact_key_registry.split_aspect_key(key, value)
        if canonical not in writable:
            # 非四诊键不参与三态模型，也不进 FactCollection（可能不在目标树内），
            # 直接透传，避免把「患者自述」这类语境键误当四诊事实校验。
            continue
        status = (
            FactStatus.DENIED
            if fact_key_registry.is_negative_value(canonical, value)
            else FactStatus.OBSERVED
        )
        if canonical in explicit:
            status = explicit[canonical]
        elif key in explicit:
            status = explicit[key]
        collection.assert_fact(
            FactItem(
                fact_key=canonical,
                status=status,
                value=value,
                source="operator",
                declared=status
                in (FactStatus.OBSERVED, FactStatus.DENIED, FactStatus.UNKNOWN),
            )
        )

    # 采集范围内未提交的键必须显式声明为未采集，禁止静默省略（§4.6 反例）
    if generate_unobserved:
        for key in resolve_collection_scope(scope_keys):
            if key in collection.facts:
                continue
            # 维度键已由 aspect 细分承载时，不再额外声明维度未采集，
            # 否则「问诊.咳嗽.痰质=黄稠」会与「问诊.咳嗽 未采集」自相矛盾。
            if any(existing.startswith(f"{key}.") for existing in collection.facts):
                continue
            collection.assert_fact(
                FactItem(fact_key=key, status=FactStatus.UNOBSERVED, value=None, declared=False)
            )

    # 候选隔离硬门禁（§4.7）：在推演链路中真实调用
    collection.assert_no_candidate_in_envelope()

    authoritative: Dict[str, Any] = {
        k: v for k, v in raw.items() if k not in writable
    }
    authoritative.update(
        {
            k: item.value
            for k, item in collection.facts.items()
            if item.status == FactStatus.OBSERVED
        }
    )
    negative = {
        k: str(item.value)
        for k, item in collection.facts.items()
        if item.status == FactStatus.DENIED
    }
    unknown = {
        k: None if item.value is None else str(item.value)
        for k, item in collection.facts.items()
        if item.status == FactStatus.UNKNOWN
    }
    conflicted = {
        k: None
        for k, item in collection.facts.items()
        if item.status == FactStatus.CONFLICTED
    }
    return FactProjection(
        collection=collection,
        authoritative_facts=authoritative,
        negative_facts=negative,
        unobserved_declarations=collection.unobserved_declarations(),
        unknown_facts=unknown,
        conflicted_facts=conflicted,
    )
