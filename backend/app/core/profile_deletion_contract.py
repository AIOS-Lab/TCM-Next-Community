"""P6 档案删除「纯核心」——隔离、离线、无副作用、可独立导入。

隔离实验原型，不符合字段级专项合同的完整清单 schema，不能用于产品或验收。
最终核验无条件拒绝成功；传入的数据和回读函数均不构成可信存储证明。
以下仅描述原型内部的结构：

1. 不可变清单（inventory）：每项以 ``(kind, object_id)`` 为全局唯一键，冻结
   ``content_digest`` / ``disposition`` / ``owner_profile_id`` 及计划哈希与长度；
   envelope 冻结 ``schema_version`` / ``profile_id`` / ``expected_version`` /
   ``instance_fingerprint``；``inventory_digest`` 为确定性规范 JSON 的 SHA-256。
2. 清单摘要域：固定按 ``(kind, object_id)`` 排序，只覆盖冻结字段，排除任何可变
   进度字段与 ``inventory_digest`` 自身；摘要与进度严格分离在两个独立对象里。
3. 独立进度状态机：``pending → intent_recorded → done``，按 ``(kind, object_id)``
   寻址；重复 intent 幂等、异内容拒绝；``done`` 必须携带可复核的完成谓词，OV /
   本地队列 / 本地 journal 三类谓词分开判定、互不通用。
4. 最终核验：所有 delete 项必须 done 且完成谓词匹配、retain 项必须保持、计数口径
   明确；任一未决 / 坏状态 / 摘要不符 / 缺证据 / 保持失败即拒绝宣称完成。

严格边界（务必阅读，避免误用）：
- 完全脱离生产调用：不导入任何 ``app.*`` 配置单例、不接触网络、不启停服务、
  不读写真实 ``data/``、不调用任何真实删除 / Adapter / 存储接口。模块仅依赖标准库。
- 它只接收内存字典与调用方显式传入的临时字节（来自测试 ``tmp_path``），做确定性
  校验与核验；OV「精确 404」在此是一个结构化完成谓词描述符（应由隔离探针或真实
  严格读取产生后传入），纯核心仅校验其形状，绝不发起网络请求。
- 本模块**不是**已实现的删除按钮 / API / 全写入屏障 / 真实验收；不能据此宣称 P6
  完成，也不能把本模块的测试冒充 P6 完成验收。

失败语义：所有拒绝路径均抛出 ``ContractError`` 子类并携带明确原因；不用布尔 False
表示失败，不静默吞错，不把未知状态当作成功。
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections import namedtuple
from collections.abc import Mapping
from types import MappingProxyType
from typing import Any, Callable, Optional

__all__ = [
    "SCHEMA_VERSION",
    "KINDS",
    "DISPOSITIONS",
    "REQUIRED_PREDICATE",
    "ContractError",
    "InventoryError",
    "DigestError",
    "ProgressError",
    "CompletionPredicateError",
    "VerificationError",
    "StrictJSONError",
    "canonical_json",
    "sha256_hex",
    "strict_json_loads",
    "build_inventory",
    "Inventory",
    "inventory_digest_domain",
    "verify_inventory_digest",
    "ProgressLedger",
    "final_verify",
    "VerificationReport",
]


# --------------------------------------------------------------------------- #
# 常量与异常
# --------------------------------------------------------------------------- #

SCHEMA_VERSION = "p6-profile-deletion-inventory.v1"
KINDS = frozenset({"ov", "local_queue", "local_journal"})
DISPOSITIONS = frozenset({"delete", "retain"})

# 三类完成谓词各自独立判定；证据的 predicate 必须精确匹配，禁止串用。
REQUIRED_PREDICATE = {
    "ov": "ov_absent",            # OV 对象：精确 404（严格缺失）
    "local_queue": "queue_verified",      # 本地队列：planned hash 与长度
    "local_journal": "journal_verified",  # 本地 journal：planned hash 与长度 + 严格 JSON
}

_HEX64 = re.compile(r"^[0-9a-f]{64}$")

_ITEM_FIELDS = frozenset({
    "kind", "object_id", "content_digest", "disposition",
    "owner_profile_id", "planned_sha256", "planned_length",
})
_ENVELOPE_FIELDS = frozenset({
    "schema_version", "profile_id", "expected_version",
    "instance_fingerprint", "items",
})
_DIGEST_DOMAIN_FIELDS = frozenset({
    "schema_version", "profile_id", "expected_version",
    "instance_fingerprint", "items",
})


class ContractError(Exception):
    """所有显式拒绝的基类；异常消息即失败原因。"""


class InventoryError(ContractError):
    """清单冻结 / schema 校验失败。"""


class DigestError(ContractError):
    """摘要重算或比对失败。"""


class ProgressError(ContractError):
    """进度状态机非法推进。"""


class CompletionPredicateError(ContractError):
    """done 的完成谓词证据缺失或不匹配。"""


class VerificationError(ContractError):
    """最终核验拒绝宣称完成。"""


class StrictJSONError(ContractError):
    """严格 JSON 解析失败：重复键 / NaN / Infinity / 坏记录 / 非对象根。"""


def _require(condition: bool, exc: type[ContractError], reason: str) -> None:
    if not condition:
        raise exc(reason)


def _is_strict_int(value: Any) -> bool:
    """正整数/非负整数判定：拒绝 bool（bool 是 int 子类）与浮点。"""
    return type(value) is int


# --------------------------------------------------------------------------- #
# 确定性规范 JSON 与摘要
# --------------------------------------------------------------------------- #

def _normalize(value: Any, path: str = "$") -> Any:
    """按类型白名单校验并返回可 json.dumps 的纯结构；任何浮点含 NaN/Infinity、
    非 JSON 类型、非字符串键一律显式拒绝（不把不确定序列化当成功）。
    """
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, str):
        try:
            value.encode('utf-8')
        except UnicodeEncodeError as exc:
            raise StrictJSONError(f"规范 JSON 拒绝孤立代理项（路径 {path}）") from exc
        return value
    if _is_strict_int(value):
        _require(abs(value) <= 9007199254740991, StrictJSONError, "规范 JSON 整数超出安全范围")
        return value
    if isinstance(value, float):
        raise StrictJSONError(
            f"规范 JSON 拒绝浮点数 / NaN / Infinity（路径 {path}）：{value!r}"
        )
    if isinstance(value, Mapping):
        out = {}
        for k, v in value.items():
            if not isinstance(k, str):
                raise StrictJSONError(f"规范 JSON 对象键必须为字符串（路径 {path}）：{k!r}")
            _normalize(k, path)
            out[k] = _normalize(v, f"{path}.{k}")
        return dict(sorted(out.items(), key=lambda pair: pair[0].encode('utf-16-be')))
    if isinstance(value, list):
        return [_normalize(v, f"{path}[{i}]") for i, v in enumerate(value)]
    raise StrictJSONError(
        f"规范 JSON 拒绝非 JSON 类型（路径 {path}）：{type(value).__name__}"
    )


def canonical_json(value: Any) -> str:
    """RFC 8785 的受限子集：安全整数、无浮点，对象键按 UTF-16 排序。

    数组顺序不重排（由调用方固定排序）；对象键递归排序，故不同字段排列得到完全
    相同的规范字节与摘要。浮点（含 NaN/Infinity）与非 JSON 类型一律拒绝。
    """
    return json.dumps(
        _normalize(value),
        sort_keys=False,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    )


def sha256_hex(data: Any) -> str:
    """UTF-8 字符串或 bytes 的 SHA-256 小写十六进制摘要。"""
    if isinstance(data, str):
        payload = data.encode("utf-8")
    elif isinstance(data, (bytes, bytearray)):
        payload = bytes(data)
    else:
        raise DigestError(f"SHA-256 输入必须是 str 或 bytes，实际 {type(data).__name__}")
    return hashlib.sha256(payload).hexdigest()


def strict_json_loads(text: Any) -> dict:
    """严格解析 JSON 文本（用于 journal 等本地文件）：拒绝重复键、NaN/Infinity、
    坏记录与非对象根。返回纯 dict。
    """
    if isinstance(text, (bytes, bytearray)):
        try:
            text = bytes(text).decode("utf-8")
        except UnicodeDecodeError as exc:
            raise StrictJSONError(f"严格 JSON 解码失败：{exc}") from exc
    if not isinstance(text, str):
        raise StrictJSONError(f"严格 JSON 输入必须是 str/bytes，实际 {type(text).__name__}")

    def _no_duplicate_keys(pairs):
        out = {}
        for key, val in pairs:
            if key in out:
                raise StrictJSONError(f"严格 JSON 拒绝重复键：{key!r}")
            out[key] = val
        return out

    def _reject_constant(token):
        raise StrictJSONError(f"严格 JSON 拒绝常量 {token!r}（NaN / Infinity）")

    def _finite_float(token):
        value = float(token)
        if not math.isfinite(value):
            raise StrictJSONError(f"严格 JSON 拒绝非有限数值 {token!r}")
        return value

    try:
        parsed = json.loads(
            text,
            object_pairs_hook=_no_duplicate_keys,
            parse_constant=_reject_constant,
            parse_float=_finite_float,
        )
    except StrictJSONError:
        raise
    except (ValueError, TypeError) as exc:
        raise StrictJSONError(f"严格 JSON 解析失败：{exc}") from exc
    _require(isinstance(parsed, dict), StrictJSONError,
             f"严格 JSON 根必须是对象，实际 {type(parsed).__name__}")
    return parsed


# --------------------------------------------------------------------------- #
# 不可变清单
# --------------------------------------------------------------------------- #

def _key(kind: str, object_id: str) -> tuple[str, str]:
    return (kind, object_id)


def _validate_item(raw: Any, index: int, profile_id: str) -> dict:
    where = f"items[{index}]"
    _require(isinstance(raw, Mapping), InventoryError,
             f"{where} 必须是对象，实际 {type(raw).__name__}")
    _require(all(isinstance(key, str) for key in raw), InventoryError,
             f"{where} 的字段名必须是字符串")
    keys = set(raw.keys())
    missing = _ITEM_FIELDS - keys
    extra = keys - _ITEM_FIELDS
    _require(not missing, InventoryError, f"{where} 缺少字段：{sorted(missing)}")
    _require(not extra, InventoryError,
             f"{where} 含未知 / 额外字段（进度字段不得混入清单）：{sorted(extra)}")

    kind = raw["kind"]
    _require(isinstance(kind, str) and kind in KINDS, InventoryError,
             f"{where}.kind 未知类型：{kind!r}（允许 {sorted(KINDS)}）")

    object_id = raw["object_id"]
    _require(isinstance(object_id, str) and object_id != "", InventoryError,
             f"{where}.object_id 必须是非空字符串")

    content_digest = raw["content_digest"]
    _require(isinstance(content_digest, str) and _HEX64.fullmatch(content_digest) is not None,
             InventoryError,
             f"{where}.content_digest 必须是小写 64 位十六进制字符串（拒绝非字符串 / 坏摘要）")

    disposition = raw["disposition"]
    _require(isinstance(disposition, str) and disposition in DISPOSITIONS, InventoryError,
             f"{where}.disposition 必须为 delete|retain，实际 {disposition!r}")

    owner = raw["owner_profile_id"]
    _require(isinstance(owner, str) and owner != "", InventoryError,
             f"{where}.owner_profile_id 必须是非空字符串")
    _require(owner == profile_id, InventoryError,
             f"{where}.owner_profile_id={owner!r} 与清单 profile_id={profile_id!r} 不一致（拒绝跨 profile）")

    planned_sha = raw["planned_sha256"]
    planned_len = raw["planned_length"]
    needs_plan = (disposition == "delete" and kind in {"local_queue", "local_journal"})
    if needs_plan:
        _require(isinstance(planned_sha, str) and _HEX64.fullmatch(planned_sha) is not None,
                 InventoryError,
                 f"{where}.planned_sha256 对 delete 的本地文件项必须是小写 64 位十六进制字符串")
        _require(_is_strict_int(planned_len) and planned_len >= 0, InventoryError,
                 f"{where}.planned_length 对 delete 的本地文件项必须是非负整数（拒绝 bool / 浮点 / NaN）")
    else:
        _require(planned_sha is None, InventoryError,
                 f"{where}.planned_sha256 对 ov / retain 项必须为 null")
        _require(planned_len is None, InventoryError,
                 f"{where}.planned_length 对 ov / retain 项必须为 null（拒绝 bool 混淆）")

    return {
        "kind": kind,
        "object_id": object_id,
        "content_digest": content_digest,
        "disposition": disposition,
        "owner_profile_id": owner,
        "planned_sha256": planned_sha,
        "planned_length": planned_len,
    }


def _domain(schema_version, profile_id, expected_version, instance_fingerprint, items) -> dict:
    return {
        "schema_version": schema_version,
        "profile_id": profile_id,
        "expected_version": expected_version,
        "instance_fingerprint": instance_fingerprint,
        "items": items,
    }


class Inventory:
    """不可变清单对象：进度状态绝不进入本对象；``inventory_digest`` 不覆盖自身。"""

    __slots__ = ("_schema_version", "_profile_id", "_expected_version",
                 "_instance_fingerprint", "_items", "_digest")

    def __init__(self, schema_version, profile_id, expected_version,
                 instance_fingerprint, items, digest):
        object.__setattr__(self, "_schema_version", schema_version)
        object.__setattr__(self, "_profile_id", profile_id)
        object.__setattr__(self, "_expected_version", expected_version)
        object.__setattr__(self, "_instance_fingerprint", instance_fingerprint)
        object.__setattr__(self, "_items", tuple(MappingProxyType(dict(it)) for it in items))
        object.__setattr__(self, "_digest", digest)

    def __setattr__(self, name, value):
        raise InventoryError("清单不可变：禁止修改 Inventory 属性")

    @property
    def schema_version(self):
        return self._schema_version

    @property
    def profile_id(self):
        return self._profile_id

    @property
    def expected_version(self):
        return self._expected_version

    @property
    def instance_fingerprint(self):
        return self._instance_fingerprint

    @property
    def items(self):
        return self._items

    @property
    def inventory_digest(self):
        return self._digest

    def delete_items(self):
        return tuple(it for it in self._items if it["disposition"] == "delete")

    def retain_items(self):
        return tuple(it for it in self._items if it["disposition"] == "retain")

    def get_item(self, kind, object_id):
        for it in self._items:
            if it["kind"] == kind and it["object_id"] == object_id:
                return it
        return None


def build_inventory(envelope: Any) -> Inventory:
    """校验、冻结并封签一份不可变清单；任何坏输入显式拒绝。"""
    _require(isinstance(envelope, Mapping), InventoryError,
             "清单 envelope 必须是对象")
    _require(all(isinstance(key, str) for key in envelope), InventoryError,
             "清单 envelope 字段名必须是字符串")
    keys = set(envelope.keys())
    missing = _ENVELOPE_FIELDS - keys
    extra = keys - _ENVELOPE_FIELDS
    _require(not missing, InventoryError, f"清单 envelope 缺少字段：{sorted(missing)}")
    _require(not extra, InventoryError,
             f"清单 envelope 含未知 / 额外字段（进度字段不得混入清单）：{sorted(extra)}")

    schema_version = envelope["schema_version"]
    _require(schema_version == SCHEMA_VERSION, InventoryError,
             f"未知 schema_version={schema_version!r}，拒绝（fail closed）")

    profile_id = envelope["profile_id"]
    _require(isinstance(profile_id, str) and profile_id != "", InventoryError,
             "profile_id 必须是非空字符串")

    expected_version = envelope["expected_version"]
    _require(_is_strict_int(expected_version) and expected_version > 0, InventoryError,
             "expected_version 必须是正整数（拒绝 bool / 浮点 / 零 / 负数 / NaN）")

    fingerprint = envelope["instance_fingerprint"]
    _require(isinstance(fingerprint, str) and _HEX64.fullmatch(fingerprint) is not None,
             InventoryError,
             "instance_fingerprint 必须是小写 64 位十六进制字符串")

    raw_items = envelope["items"]
    _require(isinstance(raw_items, list) and len(raw_items) > 0, InventoryError,
             "items 必须是非空数组")

    validated = [_validate_item(raw, i, profile_id) for i, raw in enumerate(raw_items)]

    seen = set()
    for it in validated:
        key = _key(it["kind"], it["object_id"])
        _require(key not in seen, InventoryError,
                 f"重复清单键 (kind, object_id)={key!r}，拒绝")
        seen.add(key)

    # 固定排序：先 kind 再 object_id，逐 Unicode 码点字典序
    ordered = sorted(validated, key=lambda it: (it["kind"], it["object_id"]))

    domain = _domain(schema_version, profile_id, expected_version, fingerprint, ordered)
    digest = sha256_hex(canonical_json(domain))
    return Inventory(schema_version, profile_id, expected_version, fingerprint, ordered, digest)


def inventory_digest_domain(inventory: Inventory) -> dict:
    """返回清单摘要域（纯 dict）：恰五个冻结字段，不含 ``inventory_digest`` 自身、
    不含任何进度 / 时间 / item_state 字段。"""
    _require(isinstance(inventory, Inventory), DigestError,
             "inventory_digest_domain 仅接受 Inventory")
    return _domain(
        inventory.schema_version,
        inventory.profile_id,
        inventory.expected_version,
        inventory.instance_fingerprint,
        [dict(it) for it in inventory.items],
    )


def verify_inventory_digest(inventory: Inventory) -> str:
    """重算摘要并与封签值比对；不符即拒绝（摘要不符不得宣称完成）。"""
    _require(isinstance(inventory, Inventory), DigestError,
             "verify_inventory_digest 仅接受 Inventory")
    recomputed = sha256_hex(canonical_json(inventory_digest_domain(inventory)))
    _require(recomputed == inventory.inventory_digest, DigestError,
             f"清单摘要不符：封签={inventory.inventory_digest!r}，重算={recomputed!r}（拒绝）")
    return recomputed


# --------------------------------------------------------------------------- #
# 完成谓词（三类分开判定，互不通用）
# --------------------------------------------------------------------------- #

def _verify_ov_absent(object_id: str, evidence: Mapping) -> dict:
    """仅校验模拟描述符的形状，不能证明真实对象缺失。"""
    _require(evidence.get("object_id") == object_id, CompletionPredicateError,
             f"OV 精确缺失证据 object_id 必须精确等于 {object_id!r}，实际 {evidence.get('object_id')!r}")
    _require(type(evidence.get("http_status")) is int and evidence.get("http_status") == 404, CompletionPredicateError,
             f"OV 完成谓词要求精确 404，实际 http_status={evidence.get('http_status')!r}"
             "（403 / 200 / 204 / 空读 / 软删除均非精确缺失）")
    _require(evidence.get("found") is False, CompletionPredicateError,
             "OV 完成谓词必须证明 found=false（精确缺失），拒绝缺省 / 为真 / 未知")
    _require(evidence.get("verified") is True, CompletionPredicateError,
             "OV 完成谓词必须携带 verified=true 的严格读取证据，拒绝把未知当成功")
    return {
        "predicate": "ov_absent",
        "object_id": object_id,
        "http_status": 404,
        "found": False,
        "verified": True,
        "synthetic_only": True,
    }


def _verify_local_file(kind: str, object_id: str, item: Mapping,
                       evidence: Mapping, file_bytes: Any) -> dict:
    """本地文件完成谓词：替换后文件的 SHA-256 与长度必须等于冻结计划值。

    计划值来自冻结清单，不允许证据自报任意计划值冒充成功；journal 额外要求文件为
    严格 JSON（拒绝重复键 / NaN / 坏记录）。
    """
    planned_sha = item["planned_sha256"]
    planned_len = item["planned_length"]
    for field, frozen in (("planned_sha256", planned_sha), ("planned_length", planned_len)):
        if field in evidence:
            _require(type(evidence[field]) is type(frozen) and evidence[field] == frozen, CompletionPredicateError,
                     f"{kind} 证据自带 {field}={evidence[field]!r} 与冻结清单 {frozen!r} 不符，拒绝")

    _require(file_bytes is not None, CompletionPredicateError,
             f"{kind} 完成谓词必须提供替换后文件实际字节以核验 planned hash 与长度（键 {object_id!r}）")
    _require(isinstance(file_bytes, (bytes, bytearray)), CompletionPredicateError,
             f"{kind} 文件字节必须是 bytes/bytearray，实际 {type(file_bytes).__name__}")
    data = bytes(file_bytes)
    observed_sha = sha256_hex(data)
    observed_len = len(data)
    _require(observed_sha == planned_sha, CompletionPredicateError,
             f"{kind} 文件 SHA-256={observed_sha} 与冻结计划 {planned_sha} 不符（键 {object_id!r}）")
    _require(observed_len == planned_len, CompletionPredicateError,
             f"{kind} 文件长度={observed_len} 与冻结计划 {planned_len} 不符（键 {object_id!r}）")

    if kind == "local_journal":
        try:
            strict_json_loads(data)
        except StrictJSONError as exc:
            raise CompletionPredicateError(
                f"local_journal 完成谓词要求文件为严格 JSON（拒绝重复键 / NaN / 损坏记录）：{exc}"
            ) from exc

    return {
        "predicate": REQUIRED_PREDICATE[kind],
        "planned_sha256": planned_sha,
        "planned_length": planned_len,
        "observed_sha256": observed_sha,
        "observed_length": observed_len,
        "verified": True,
    }


def _verify_evidence(item: Mapping, evidence: Mapping, *, file_bytes=None) -> dict:
    """按 kind 分派到对应完成谓词；predicate 标签必须精确匹配，禁止串用。"""
    kind = item["kind"]
    required = REQUIRED_PREDICATE[kind]
    got = evidence.get("predicate")
    _require(got == required, CompletionPredicateError,
             f"完成谓词类型不匹配：kind={kind!r} 要求 predicate={required!r}，实际 {got!r}"
             "（三类完成谓词互不通用的判定，拒绝串用）")
    if kind == "ov":
        return _verify_ov_absent(item["object_id"], evidence)
    return _verify_local_file(kind, item["object_id"], item, evidence, file_bytes)


def _revalidate_evidence(item: Mapping, evidence: Mapping, *,
                         read_file: Optional[Callable], key: tuple) -> None:
    """检查离线证据形状；不能视为可信独立回读或真实删除证明。"""
    kind = item["kind"]
    required = REQUIRED_PREDICATE[kind]
    _require(evidence.get("predicate") == required, CompletionPredicateError,
             f"谓词类型 {evidence.get('predicate')!r} != 要求 {required!r}")
    _require(evidence.get("verified") is True, CompletionPredicateError,
             "完成证据缺少 verified=true")
    if kind == "ov":
        _require(evidence.get("object_id") == item["object_id"], CompletionPredicateError,
                 "OV 证据 object_id 不精确")
        _require(type(evidence.get("http_status")) is int and evidence.get("http_status") == 404 and evidence.get("found") is False,
                 CompletionPredicateError, "OV 证据不是精确 404 缺失")
        return
    _require(evidence.get("planned_sha256") == item["planned_sha256"], CompletionPredicateError,
             "计划哈希与冻结清单不符")
    _require(type(evidence.get("planned_length")) is int and evidence.get("planned_length") == item["planned_length"], CompletionPredicateError,
             "计划长度与冻结清单不符")
    _require(evidence.get("observed_sha256") == item["planned_sha256"], CompletionPredicateError,
             "观测哈希与冻结计划不符")
    _require(type(evidence.get("observed_length")) is int and evidence.get("observed_length") == item["planned_length"], CompletionPredicateError,
             "观测长度与冻结计划不符")
    # 不执行未经认证的调用方回调，也不将其结果视为真实存储回读。


# --------------------------------------------------------------------------- #
# 独立进度状态机
# --------------------------------------------------------------------------- #

class ProgressLedger:
    """独立进度状态机：``pending → intent_recorded → done``，按 ``(kind, object_id)`` 寻址。

    与不可变清单严格分离（清单对象不含任何进度字段）；仅含 disposition=delete 项，
    retain 项不进入删除进度与删除计数。仅供单线程内存实验，不提供持久化、
    原子性、revision、CAS 或 fencing；不能用于恢复或真实删除。
    """

    def __init__(self, inventory: Inventory):
        _require(isinstance(inventory, Inventory), ProgressError,
                 "ProgressLedger 必须绑定 Inventory")
        self.inventory = inventory
        self.bound_digest = inventory.inventory_digest
        self._states = {
            _key(it["kind"], it["object_id"]): {
                "state": "pending",
                "intent": None,
                "evidence": None,
            }
            for it in inventory.items
            if it["disposition"] == "delete"
        }

    @staticmethod
    def _coerce_key(key):
        if (isinstance(key, (tuple, list)) and len(key) == 2
                and all(isinstance(part, str) for part in key)):
            return (key[0], key[1])
        raise ProgressError(f"进度键必须是 (kind, object_id) 二元组，实际 {key!r}")

    def _entry(self, key):
        key = self._coerce_key(key)
        _require(key in self._states, ProgressError,
                 f"进度键 {key!r} 不属于该清单的 delete 项（retain / 未知项禁止推进）")
        return key, self._states[key]

    def _item(self, key):
        item = self.inventory.get_item(key[0], key[1])
        _require(item is not None, ProgressError, f"清单中找不到进度键对应项：{key!r}")
        return item

    def state(self, key) -> str:
        key, entry = self._entry(key)
        return entry["state"]

    def record_intent(self, key, intent: Mapping) -> str:
        """pending → intent_recorded；重复同内容 intent 幂等，异内容拒绝。"""
        key, entry = self._entry(key)
        _require(isinstance(intent, Mapping), ProgressError, "删除意图必须是对象")
        frozen = _normalize(intent)
        canonical_json(frozen)
        if entry["state"] == "pending":
            entry["intent"] = frozen
            entry["state"] = "intent_recorded"
            return "intent_recorded"
        if entry["state"] == "intent_recorded":
            if canonical_json(frozen) == canonical_json(entry["intent"]):
                return "intent_recorded"  # 幂等
            raise ProgressError(
                f"重复删除意图但内容不同，拒绝（键 {key!r}）："
                f"已记录={entry['intent']!r}，新提交={frozen!r}"
            )
        raise ProgressError(
            f"状态 {entry['state']!r} 不允许再记录删除意图（单调状态机，键 {key!r}）"
        )

    def record_done(self, key, evidence: Mapping, *, file_bytes=None) -> str:
        """intent_recorded → done；done 必须携带通过核验的完成谓词证据。"""
        key, entry = self._entry(key)
        _require(entry["state"] == "intent_recorded", ProgressError,
                 f"必须先记录删除意图才能完成（键 {key!r}，当前 {entry['state']!r}）")
        _require(isinstance(evidence, Mapping), CompletionPredicateError,
                 f"完成谓词证据必须是对象（键 {key!r}）")
        item = self._item(key)
        entry["evidence"] = _verify_evidence(item, dict(evidence), file_bytes=file_bytes)
        entry["state"] = "done"
        return "done"


# --------------------------------------------------------------------------- #
# 最终核验
# --------------------------------------------------------------------------- #

VerificationReport = namedtuple(
    "VerificationReport",
    ["ok", "total_count", "completed_count", "retain_count", "inventory_digest"],
)


def final_verify(inventory: Inventory, ledger: ProgressLedger, *,
                 read_file: Optional[Callable] = None,
                 retain_evidence: Optional[Mapping] = None) -> VerificationReport:
    """仅检查离线描述符，最终始终拒绝；不调用回调或证明真实删除。"""
    try:
        return _final_verify(inventory, ledger, read_file=read_file, retain_evidence=retain_evidence)
    except ContractError:
        raise
    except Exception as exc:
        raise VerificationError("最终核验拒绝：输入或内部状态损坏") from exc


def _final_verify(inventory, ledger, *, read_file, retain_evidence):
    _require(isinstance(inventory, Inventory), VerificationError, "清单对象类型错误")
    problems = []

    # 1) 摘要与绑定
    try:
        verify_inventory_digest(inventory)
    except ContractError as exc:
        problems.append(f"清单摘要：{exc}")
    if not isinstance(ledger, ProgressLedger):
        problems.append(f"进度对象类型错误：{type(ledger).__name__}")
    else:
        _require(isinstance(getattr(ledger, '_states', None), dict), VerificationError,
                 '进度对象状态类型错误')
        if getattr(ledger, 'bound_digest', None) != inventory.inventory_digest:
            problems.append("进度状态机绑定的清单摘要与当前清单不符")
        if getattr(ledger, 'inventory', None) is not inventory:
            problems.append("进度状态机绑定的清单实例与当前清单不一致")
        extra_keys = set(ledger._states) - {
            _key(it["kind"], it["object_id"]) for it in inventory.delete_items()
        }
        if extra_keys:
            problems.append(f"进度状态机含清单 delete 项之外的未知键：{extra_keys!r}")
    if problems:
        raise VerificationError("最终核验拒绝：" + "；".join(problems))

    delete_items = inventory.delete_items()
    retain_items = inventory.retain_items()

    # 2) 逐 delete 项检查离线证据形状
    completed = 0
    for it in delete_items:
        key = _key(it["kind"], it["object_id"])
        entry = ledger._states.get(key)
        if entry is None:
            problems.append(f"delete 项 {key!r} 缺少进度记录（未决）")
            continue
        if not isinstance(entry, Mapping) or entry.get("state") != "done": 
            problems.append(
                f"delete 项 {key!r} 未处于 done（未决 / 坏状态）"
            )
            continue
        evidence = entry.get("evidence")
        if not (isinstance(evidence, Mapping) and evidence):
            problems.append(f"delete 项 {key!r} 的 done 缺少完成谓词证据")
            continue
        try:
            _revalidate_evidence(it, evidence, read_file=read_file, key=key)
        except ContractError as exc:
            problems.append(f"delete 项 {key!r} 完成谓词不匹配：{exc}")
            continue
        completed += 1

    # 3) retain 项不进入删除计数，但必须出现在最终核验且保持
    _require(retain_evidence is None or isinstance(retain_evidence, Mapping),
             VerificationError, 'retain 证据必须是对象')
    retain_evidence = retain_evidence or {}
    for it in retain_items:
        key = _key(it["kind"], it["object_id"])
        if key not in retain_evidence:
            problems.append(f"retain 项 {key!r} 缺少保持证据（必须出现在最终核验）")
            continue
        ev = retain_evidence[key]
        if not isinstance(ev, Mapping) or ev.get("present") is not True:
            problems.append(f"retain 项 {key!r} 未证明 present=true（必须保持）")
            continue
        if ev.get("content_digest") != it["content_digest"]:
            problems.append(
                f"retain 项 {key!r} 内容摘要变化：冻结 {it['content_digest']!r}，"
                f"实际 {ev.get('content_digest')!r}（必须保持）"
            )
        if key in ledger._states and ledger._states[key]["state"] == "done":
            problems.append(f"retain 项 {key!r} 不得进入删除进度 done 集合")

    total_count = len(delete_items)
    retain_count = len(retain_items)

    if problems:
        raise VerificationError(
            "最终核验拒绝（未决 / 坏状态 / 摘要不符 / 缺证据 / 保持失败）：" + "；".join(problems)
        )
    if completed != total_count:
        raise VerificationError(
            f"完成计数不符：completed_count={completed} != total_count={total_count}（拒绝宣称完成）"
        )

    raise VerificationError(
        "隔离原型不具备合同类型化清单与可信存储回读边界，禁止宣称删除完成"
    )
