"""P6 档案删除「纯核心」隔离测试——纯合成数据（内存字典 + tmp_path 临时文件）。

通过 importlib 按文件路径直接加载 ``app/core/profile_deletion_contract.py``，
不触发 ``app.core.__init__`` 的 config_manager 配置单例、不依赖任何应用配置、
不接触网络 / 在役服务 / 真实 data/、不调用真实删除。

本测试仅验证「不可变清单 + 确定性摘要 + 独立进度状态机 + 完成谓词 + 最终核验」
这一纯内核的正确性。它**不是** P6 删除按钮 / API / 全写入屏障 / 真实验收；
不能把本测试通过冒充 P6 完成。
"""

import importlib.util
from pathlib import Path

import pytest

# 按文件路径独立加载，绕开 app.core 包初始化（其中导入了应用配置单例）。
_CORE_PATH = (
    Path(__file__).resolve().parents[1]
    / "app" / "core" / "profile_deletion_contract.py"
)
_SPEC = importlib.util.spec_from_file_location("p6_profile_deletion_contract", _CORE_PATH)
core = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(core)


# --------------------------------------------------------------------------- #
# 纯合成夹具
# --------------------------------------------------------------------------- #

FINGERPRINT = "a" * 64
PROFILE = "profile-synthetic-1"

OV_ID = "viking://u/profiles/profile-synthetic-1/episodes/e1/events/1"
QUEUE_ID = "pending_events"
JOURNAL_ID = "processed_commands"
RETAIN_ID = "viking://u/profiles/profile-synthetic-1/retain.json"

QUEUE_PLANNED = b'{"target_uri":"viking://u/other","row":1}\n'
JOURNAL_PLANNED = b'{"commands":{"keep-a":1,"keep-b":2}}\n'

OV_KEY = ("ov", OV_ID)
QUEUE_KEY = ("local_queue", QUEUE_ID)
JOURNAL_KEY = ("local_journal", JOURNAL_ID)
RETAIN_KEY = ("ov", RETAIN_ID)

INTENT_A = {"action": "precise_delete", "scope": "synthetic", "revision": 1}
INTENT_B = {"action": "precise_delete", "scope": "synthetic", "revision": 2}


def make_item(kind, object_id, disposition="delete", *, profile_id=PROFILE,
              planned=None, content=None):
    content = content if content is not None else b"content:" + object_id.encode("utf-8")
    digest = core.sha256_hex(content)
    if disposition == "delete" and kind in ("local_queue", "local_journal"):
        data = planned if planned is not None else (
            QUEUE_PLANNED if kind == "local_queue" else JOURNAL_PLANNED
        )
        planned_sha, planned_len = core.sha256_hex(data), len(data)
    else:
        planned_sha, planned_len = None, None
    return {
        "kind": kind,
        "object_id": object_id,
        "content_digest": digest,
        "disposition": disposition,
        "owner_profile_id": profile_id,
        "planned_sha256": planned_sha,
        "planned_length": planned_len,
    }


def envelope(items, *, version=1, profile_id=PROFILE, schema_version=None,
             fingerprint=FINGERPRINT):
    return {
        "schema_version": schema_version if schema_version is not None else core.SCHEMA_VERSION,
        "profile_id": profile_id,
        "expected_version": version,
        "instance_fingerprint": fingerprint,
        "items": items,
    }


def full_envelope():
    """3 个 delete（ov / 队列 / journal）+ 1 个 retain。"""
    return envelope([
        make_item("ov", OV_ID),
        make_item("local_queue", QUEUE_ID),
        make_item("local_journal", JOURNAL_ID),
        make_item("ov", RETAIN_ID, disposition="retain"),
    ])


def ov_evidence(object_id=OV_ID, *, status=404, found=False, verified=True):
    return {
        "predicate": "ov_absent",
        "object_id": object_id,
        "http_status": status,
        "found": found,
        "verified": verified,
    }


def file_evidence(kind):
    return {"predicate": core.REQUIRED_PREDICATE[kind]}


def intents_for(inv, keys=None):
    ledger = core.ProgressLedger(inv)
    if keys is None:
        keys = [(it["kind"], it["object_id"]) for it in inv.delete_items()]
    for key in keys:
        ledger.record_intent(key, INTENT_A)
    return ledger


def planned_files(tmp_path):
    """把计划字节写入 tmp_path 临时文件，返回 read_file(key)->bytes 与字节表。"""
    queue_path = tmp_path / "queue.jsonl"
    journal_path = tmp_path / "processed_commands.json"
    queue_path.write_bytes(QUEUE_PLANNED)
    journal_path.write_bytes(JOURNAL_PLANNED)
    by_key = {QUEUE_KEY: queue_path, JOURNAL_KEY: journal_path}

    def read_file(key):
        return by_key[key].read_bytes()

    return read_file, by_key


def all_done(inv, tmp_path, *, tamper=None):
    """构造完整 happy-path 证据；tamper(ledger, inv) 可注入坏状态用于红测。"""
    ledger = intents_for(inv)
    read_file, _ = planned_files(tmp_path)
    ledger.record_done(OV_KEY, ov_evidence())
    ledger.record_done(QUEUE_KEY, file_evidence("local_queue"), file_bytes=QUEUE_PLANNED)
    ledger.record_done(JOURNAL_KEY, file_evidence("local_journal"), file_bytes=JOURNAL_PLANNED)
    if tamper is not None:
        tamper(ledger, inv)
    retain = inv.get_item(*RETAIN_KEY)
    retain_evidence = {
        RETAIN_KEY: {"present": True, "content_digest": retain["content_digest"]}
    }
    return ledger, read_file, retain_evidence


# --------------------------------------------------------------------------- #
# 1. 规范 JSON / SHA-256 / 严格 JSON
# --------------------------------------------------------------------------- #

def test_canonical_json_is_deterministic():
    assert core.canonical_json({"b": 1, "a": 2}) == core.canonical_json({"a": 2, "b": 1})
    assert core.canonical_json({"b": 1, "a": 2}) == '{"a":2,"b":1}'
    # Unicode 码点序 + 非 ASCII 原样输出
    assert core.canonical_json({"知识": 1, "A": 2}) == '{"A":2,"知识":1}'


def test_canonical_json_rejects_nan_infinity_and_bad_types():
    import math
    with pytest.raises(core.StrictJSONError):
        core.canonical_json({"x": float("nan")})
    with pytest.raises(core.StrictJSONError):
        core.canonical_json({"x": math.inf})
    with pytest.raises(core.StrictJSONError):
        core.canonical_json({"x": b"bytes"})
    with pytest.raises(core.StrictJSONError):
        core.canonical_json({1: "non-string-key"})


def test_utf16_sort_and_reject_invalid_unicode():
    assert core.canonical_json({'\ue000': 1, '\U00010000': 2}) == '{"\U00010000":2,"\ue000":1}'
    with pytest.raises(core.StrictJSONError):
        core.canonical_json({'x': '\ud800'})
    with pytest.raises(core.StrictJSONError):
        core.canonical_json({'x': 9007199254740992})


def test_intent_is_deep_copied():
    inv = core.build_inventory(envelope([make_item('ov', OV_ID)]))
    ledger = core.ProgressLedger(inv)
    intent = {'nested': {'value': 1}}
    ledger.record_intent(OV_KEY, intent)
    intent['nested']['value'] = 2
    assert ledger.record_intent(OV_KEY, {'nested': {'value': 1}}) == 'intent_recorded'
    with pytest.raises(core.ProgressError):
        ledger.record_intent(OV_KEY, intent)


def test_type_confused_inputs_are_rejected():
    for field in ('kind', 'disposition'):
        item = make_item('ov', OV_ID)
        item[field] = []
        with pytest.raises(core.InventoryError):
            core.build_inventory(envelope([item]))
    inv = core.build_inventory(envelope([make_item('ov', OV_ID)]))
    ledger = intents_for(inv)
    with pytest.raises(core.CompletionPredicateError):
        ledger.record_done(OV_KEY, ov_evidence(status=404.0))
    with pytest.raises(core.ProgressError):
        ledger.state(([], OV_ID))
    inv = core.build_inventory(envelope([make_item('local_queue', QUEUE_ID, planned=b'x')]))
    ledger = intents_for(inv)
    with pytest.raises(core.CompletionPredicateError):
        ledger.record_done(QUEUE_KEY, {'predicate': 'queue_verified', 'planned_length': True}, file_bytes=b'x')


def test_mixed_type_field_names_rejected():
    env = envelope([make_item('ov', OV_ID)])
    env[1] = 'bad'
    with pytest.raises(core.InventoryError, match='字段名'):
        core.build_inventory(env)
    env = envelope([make_item('ov', OV_ID)])
    env['items'][0][1] = 'bad'
    with pytest.raises(core.InventoryError, match='字段名'):
        core.build_inventory(env)


def test_fabricated_ov_and_retain_never_prove_completion():
    item = make_item('ov', OV_ID)
    retain = make_item('ov', RETAIN_ID, disposition='retain')
    inv = core.build_inventory(envelope([item, retain]))
    ledger = intents_for(inv)
    ledger.record_done(OV_KEY, ov_evidence())
    assert ledger._states[OV_KEY]['evidence']['synthetic_only'] is True
    with pytest.raises(core.VerificationError, match='禁止宣称删除完成'):
        core.final_verify(inv, ledger, retain_evidence={
            RETAIN_KEY: {'present': True, 'content_digest': retain['content_digest']}
        })


def test_sha256_hex_matches_hashlib():
    import hashlib
    assert core.sha256_hex("abc") == hashlib.sha256(b"abc").hexdigest()
    assert core.sha256_hex(b"abc") == core.sha256_hex("abc")


def test_strict_json_loads_rejects_duplicate_keys_and_nan():
    assert core.strict_json_loads('{"a":1,"b":2}') == {"a": 1, "b": 2}
    with pytest.raises(core.StrictJSONError, match="重复键"):
        core.strict_json_loads('{"a":1,"a":2}')
    with pytest.raises(core.StrictJSONError, match="重复键"):
        core.strict_json_loads('{"o":{"k":1,"k":2}}')
    with pytest.raises(core.StrictJSONError, match="NaN|常量"):
        core.strict_json_loads('{"x":NaN}')
    with pytest.raises(core.StrictJSONError, match="Infinity|常量"):
        core.strict_json_loads('{"x":Infinity}')
    with pytest.raises(core.StrictJSONError, match="非有限"):
        core.strict_json_loads('{"x":1e999}')
    with pytest.raises(core.StrictJSONError, match="根必须"):
        core.strict_json_loads("[1,2]")
    with pytest.raises(core.StrictJSONError):
        core.strict_json_loads("{broken")


# --------------------------------------------------------------------------- #
# 2. 清单摘要确定性、排序、摘要 / 进度分离
# --------------------------------------------------------------------------- #

def test_inventory_digest_is_deterministic_and_sort_is_fixed():
    # §6.10 排序向量：输入顺序 ov / local_queue / local_journal，排序后应为
    # local_journal < local_queue < ov（逐 Unicode 码点）。
    a = make_item("ov", "viking://u/z", disposition="retain")
    b = make_item("local_queue", "pending_events", disposition="retain")
    c = make_item("local_journal", "processed_commands", disposition="retain")

    inv1 = core.build_inventory(envelope([a, b, c]))
    inv2 = core.build_inventory(envelope([c, a, b]))  # 不同输入排列
    assert inv1.inventory_digest == inv2.inventory_digest
    assert [(it["kind"], it["object_id"]) for it in inv1.items] == [
        ("local_journal", "processed_commands"),
        ("local_queue", "pending_events"),
        ("ov", "viking://u/z"),
    ]
    assert core.verify_inventory_digest(inv1) == inv1.inventory_digest


def test_digest_changes_when_any_frozen_field_changes():
    base = [make_item("ov", OV_ID)]
    d0 = core.build_inventory(envelope(base, version=1)).inventory_digest
    d1 = core.build_inventory(envelope(base, version=2)).inventory_digest  # 版本变化
    d2 = core.build_inventory(envelope([make_item("ov", OV_ID, content=b"other")])).inventory_digest
    d3 = core.build_inventory(envelope(base, fingerprint="b" * 64)).inventory_digest
    assert len({d0, d1, d2, d3}) == 4


def test_digest_domain_excludes_progress_and_self():
    inv = core.build_inventory(full_envelope())
    domain = core.inventory_digest_domain(inv)
    assert set(domain) == core._DIGEST_DOMAIN_FIELDS
    assert "inventory_digest" not in domain
    for field in ("item_state", "state", "progress", "evidence", "cursor",
                  "completed_count", "revision", "intent_at", "verified_at"):
        assert field not in domain
        for item in domain["items"]:
            assert field not in item


def test_inventory_is_immutable():
    inv = core.build_inventory(full_envelope())
    with pytest.raises(core.InventoryError):
        inv.profile_id = "mutated"
    with pytest.raises(TypeError):
        inv.items[0]["disposition"] = "retain"  # MappingProxyType 只读


def test_digest_and_progress_are_separated():
    inv = core.build_inventory(full_envelope())
    digest_before = inv.inventory_digest
    domain_before = core.canonical_json(core.inventory_digest_domain(inv))

    ledger = intents_for(inv)
    ledger.record_done(OV_KEY, ov_evidence())
    ledger.record_done(QUEUE_KEY, file_evidence("local_queue"), file_bytes=QUEUE_PLANNED)
    ledger.record_done(JOURNAL_KEY, file_evidence("local_journal"), file_bytes=JOURNAL_PLANNED)

    # 进度变化不得改变清单摘要或摘要域
    assert inv.inventory_digest == digest_before
    assert core.canonical_json(core.inventory_digest_domain(inv)) == domain_before
    assert core.verify_inventory_digest(inv) == digest_before
    assert ledger.bound_digest == digest_before


# --------------------------------------------------------------------------- #
# 3. 清单拒绝：重复键 / 跨 profile / 未知 kind / 缺字段 / 非字符串摘要 / bool 混淆
# --------------------------------------------------------------------------- #

@pytest.mark.parametrize("mutate, match", [
    (lambda e: e["items"].append(dict(e["items"][0])), "重复"),           # 重复 (kind, object_id)
    (lambda e: e["items"][0].update(owner_profile_id="other-profile"), "跨 profile"),
    (lambda e: e["items"][0].update(kind="mystery_kind"), "未知类型"),
    (lambda e: e["items"][0].pop("content_digest"), "缺少字段"),
    (lambda e: e["items"][0].update(progress="leaked"), "额外字段"),
    (lambda e: e.update(expected_version=True), "正整数"),                 # bool 当 int
    (lambda e: e.update(expected_version=0), "正整数"),
    (lambda e: e.update(expected_version=1.0), "正整数"),
    (lambda e: e.update(schema_version="unknown.v9"), "未知 schema_version"),
    (lambda e: e["items"][0].update(content_digest=12345), "content_digest"),  # 非字符串摘要
    (lambda e: e["items"][0].update(content_digest=None), "content_digest"),
])
def test_build_inventory_rejects_bad_inputs(mutate, match):
    env = envelope([make_item("ov", OV_ID)])
    mutate(env)
    with pytest.raises(core.InventoryError, match=match):
        core.build_inventory(env)


def test_envelope_rejects_extra_progress_fields_and_missing_fields():
    env = envelope([make_item("ov", OV_ID)])
    env["cursor"] = 3  # 进度字段混入清单
    with pytest.raises(core.InventoryError, match="额外字段"):
        core.build_inventory(env)
    env2 = envelope([make_item("ov", OV_ID)])
    env2.pop("instance_fingerprint")
    with pytest.raises(core.InventoryError, match="缺少字段"):
        core.build_inventory(env2)


def test_local_delete_requires_string_digest_and_rejects_bool_length():
    # planned_sha256 非字符串摘要
    item = make_item("local_queue", QUEUE_ID)
    item["planned_sha256"] = 123
    with pytest.raises(core.InventoryError, match="planned_sha256"):
        core.build_inventory(envelope([item]))
    # planned_length = True（bool 当 int）
    item = make_item("local_queue", QUEUE_ID)
    item["planned_length"] = True
    with pytest.raises(core.InventoryError, match="planned_length"):
        core.build_inventory(envelope([item]))
    # planned_length = NaN / 浮点
    item = make_item("local_queue", QUEUE_ID)
    item["planned_length"] = 1.5
    with pytest.raises(core.InventoryError, match="planned_length"):
        core.build_inventory(envelope([item]))


def test_ov_and_retain_items_must_have_null_plan():
    for disp in ("delete", "retain"):
        item = make_item("ov", OV_ID, disposition=disp)
        item["planned_length"] = 0
        with pytest.raises(core.InventoryError, match="planned_length"):
            core.build_inventory(envelope([item]))


def test_inventory_rejects_nan_typed_field():
    env = envelope([make_item("ov", OV_ID)])
    env["expected_version"] = float("nan")
    with pytest.raises(core.InventoryError, match="正整数"):
        core.build_inventory(env)


# --------------------------------------------------------------------------- #
# 4. 三类完成谓词分开判定、互不通用
# --------------------------------------------------------------------------- #

def test_ov_completion_requires_exact_404():
    inv = core.build_inventory(envelope([make_item("ov", OV_ID)]))
    ledger = intents_for(inv)
    assert ledger.record_done(OV_KEY, ov_evidence()) == "done"

    # 错误谓词类型（把本地文件谓词串用到 OV）
    ledger2 = intents_for(inv)
    with pytest.raises(core.CompletionPredicateError, match="不匹配"):
        ledger2.record_done(OV_KEY, file_evidence("local_queue"), file_bytes=QUEUE_PLANNED)

    # 非精确 404：403 / 200 / found=true / 缺 verified / object_id 错误
    for bad in (
        ov_evidence(status=403),
        ov_evidence(status=200),
        ov_evidence(found=True),
        ov_evidence(verified=False),
        ov_evidence(object_id="viking://u/wrong"),
    ):
        led = intents_for(inv)
        with pytest.raises(core.CompletionPredicateError):
            led.record_done(OV_KEY, bad)


def test_queue_completion_requires_planned_hash_and_length():
    inv = core.build_inventory(envelope([make_item("local_queue", QUEUE_ID)]))
    ledger = intents_for(inv)
    assert ledger.record_done(QUEUE_KEY, file_evidence("local_queue"),
                              file_bytes=QUEUE_PLANNED) == "done"

    # 错误谓词：ov_absent / journal_verified 串用到队列
    for wrong in (ov_evidence(), file_evidence("local_journal")):
        led = intents_for(inv)
        with pytest.raises(core.CompletionPredicateError, match="不匹配"):
            led.record_done(QUEUE_KEY, wrong, file_bytes=QUEUE_PLANNED)

    # 文件字节与冻结计划不符
    led = intents_for(inv)
    with pytest.raises(core.CompletionPredicateError, match="SHA-256|长度"):
        led.record_done(QUEUE_KEY, file_evidence("local_queue"),
                        file_bytes=b"totally different bytes")
    # 长度不符（同前缀截断）
    led = intents_for(inv)
    with pytest.raises(core.CompletionPredicateError, match="SHA-256|长度"):
        led.record_done(QUEUE_KEY, file_evidence("local_queue"),
                        file_bytes=QUEUE_PLANNED[:-1])
    # 证据自报与冻结计划不符的计划值
    led = intents_for(inv)
    with pytest.raises(core.CompletionPredicateError, match="冻结清单"):
        led.record_done(QUEUE_KEY,
                        {"predicate": "queue_verified", "planned_sha256": "0" * 64},
                        file_bytes=QUEUE_PLANNED)
    # 缺实际文件字节
    led = intents_for(inv)
    with pytest.raises(core.CompletionPredicateError, match="实际字节"):
        led.record_done(QUEUE_KEY, file_evidence("local_queue"))


def test_journal_completion_requires_planned_hash_and_strict_json():
    inv = core.build_inventory(envelope([make_item("local_journal", JOURNAL_ID)]))
    ledger = intents_for(inv)
    assert ledger.record_done(JOURNAL_KEY, file_evidence("local_journal"),
                              file_bytes=JOURNAL_PLANNED) == "done"

    # queue_verified 串用到 journal（互不通用）
    led = intents_for(inv)
    with pytest.raises(core.CompletionPredicateError, match="不匹配"):
        led.record_done(JOURNAL_KEY, file_evidence("local_queue"), file_bytes=JOURNAL_PLANNED)

    # journal 文件含重复键 / NaN，即便计划哈希匹配也必须拒绝
    for bad_bytes in (b'{"a":1,"a":2}', b'{"x":NaN}', b'[1,2]'):
        bad_sha, bad_len = core.sha256_hex(bad_bytes), len(bad_bytes)
        env = envelope([make_item("local_journal", JOURNAL_ID, planned=bad_bytes)])
        led = core.ProgressLedger(core.build_inventory(env))
        led.record_intent(JOURNAL_KEY, INTENT_A)
        with pytest.raises(core.CompletionPredicateError, match="严格 JSON"):
            led.record_done(JOURNAL_KEY, file_evidence("local_journal"), file_bytes=bad_bytes)


def test_done_requires_intent_first():
    inv = core.build_inventory(envelope([make_item("ov", OV_ID)]))
    ledger = core.ProgressLedger(inv)
    with pytest.raises(core.ProgressError, match="必须先记录"):
        ledger.record_done(OV_KEY, ov_evidence())
    assert ledger.state(OV_KEY) == "pending"


def test_retain_items_cannot_enter_delete_progress():
    inv = core.build_inventory(full_envelope())
    ledger = core.ProgressLedger(inv)
    with pytest.raises(core.ProgressError, match="retain / 未知项"):
        ledger.record_intent(RETAIN_KEY, INTENT_A)
    assert RETAIN_KEY not in ledger._states


# --------------------------------------------------------------------------- #
# 5. 进度状态机：重复 intent 幂等 / 异内容拒绝 / 单调
# --------------------------------------------------------------------------- #

def test_duplicate_intent_is_idempotent_and_different_content_rejected():
    inv = core.build_inventory(envelope([make_item("ov", OV_ID)]))
    ledger = core.ProgressLedger(inv)
    assert ledger.record_intent(OV_KEY, INTENT_A) == "intent_recorded"
    assert ledger.record_intent(OV_KEY, INTENT_A) == "intent_recorded"  # 幂等
    assert ledger.state(OV_KEY) == "intent_recorded"
    with pytest.raises(core.ProgressError, match="内容不同"):
        ledger.record_intent(OV_KEY, INTENT_B)


def test_progress_is_monotonic_no_done_back_to_intent():
    inv = core.build_inventory(envelope([make_item("ov", OV_ID)]))
    ledger = intents_for(inv)
    ledger.record_done(OV_KEY, ov_evidence())
    with pytest.raises(core.ProgressError, match="不允许"):
        ledger.record_intent(OV_KEY, INTENT_A)
    with pytest.raises(core.ProgressError, match="必须先记录|不允许"):
        ledger.record_done(OV_KEY, ov_evidence())


# --------------------------------------------------------------------------- #
# 6. 最终核验：成功计数 / retain 保持 / 各类拒绝
# --------------------------------------------------------------------------- #

def test_final_verify_rejects_even_complete_synthetic_evidence(tmp_path):
    inv = core.build_inventory(full_envelope())
    ledger, read_file, retain_evidence = all_done(inv, tmp_path)
    with pytest.raises(core.VerificationError, match="禁止宣称删除完成"):
        core.final_verify(inv, ledger, read_file=read_file,
                          retain_evidence=retain_evidence)


def test_final_verify_rejects_pending(tmp_path):
    inv = core.build_inventory(full_envelope())
    ledger = core.ProgressLedger(inv)  # 全部 pending
    read_file, _ = planned_files(tmp_path)
    retain = inv.get_item(*RETAIN_KEY)
    retain_evidence = {RETAIN_KEY: {"present": True, "content_digest": retain["content_digest"]}}
    with pytest.raises(core.VerificationError, match="未决|未处于 done"):
        core.final_verify(inv, ledger, read_file=read_file, retain_evidence=retain_evidence)


def test_final_verify_rejects_bad_state_and_missing_evidence(tmp_path):
    inv = core.build_inventory(full_envelope())

    # 坏状态
    def corrupt_state(ledger, _inv):
        ledger._states[QUEUE_KEY]["state"] = "unknown_phase"
    ledger, read_file, retain_evidence = all_done(inv, tmp_path, tamper=corrupt_state)
    with pytest.raises(core.VerificationError, match="坏状态|未处于 done"):
        core.final_verify(inv, ledger, read_file=read_file, retain_evidence=retain_evidence)

    # deleted 缺证据（done 但证据丢失）
    def drop_evidence(ledger, _inv):
        ledger._states[OV_KEY]["evidence"] = {}
    ledger, read_file, retain_evidence = all_done(inv, tmp_path, tamper=drop_evidence)
    with pytest.raises(core.VerificationError, match="缺少完成谓词证据"):
        core.final_verify(inv, ledger, read_file=read_file, retain_evidence=retain_evidence)


def test_final_verify_rejects_digest_mismatch_and_wrong_binding(tmp_path):
    inv = core.build_inventory(full_envelope())
    ledger, read_file, retain_evidence = all_done(inv, tmp_path)

    # 封签摘要被篡改（绕过不可变属性以模拟坏记录）
    object.__setattr__(inv, "_digest", "0" * 64)
    with pytest.raises(core.VerificationError, match="摘要不符|绑定的清单摘要"):
        core.final_verify(inv, ledger, read_file=read_file, retain_evidence=retain_evidence)

    # 进度状态机绑定到另一份清单
    inv2 = core.build_inventory(full_envelope())
    ledger2, read_file2, retain2 = all_done(inv2, tmp_path)
    other = core.build_inventory(envelope([make_item("ov", "viking://u/other")]))
    with pytest.raises(core.VerificationError, match="绑定的清单|摘要不符|不一致"):
        core.final_verify(other, ledger2, read_file=read_file2, retain_evidence=retain2)


def test_final_verify_rejects_retain_not_preserved(tmp_path):
    inv = core.build_inventory(full_envelope())
    ledger, read_file, _ = all_done(inv, tmp_path)

    # 缺少保持证据
    with pytest.raises(core.VerificationError, match="缺少保持证据"):
        core.final_verify(inv, ledger, read_file=read_file, retain_evidence={})

    # present 不为 True
    with pytest.raises(core.VerificationError, match="present=true|必须保持"):
        core.final_verify(inv, ledger, read_file=read_file,
                          retain_evidence={RETAIN_KEY: {"present": False}})

    # 内容摘要变化
    with pytest.raises(core.VerificationError, match="内容摘要变化"):
        core.final_verify(inv, ledger, read_file=read_file,
                          retain_evidence={RETAIN_KEY: {"present": True,
                                                        "content_digest": "f" * 64}})


def test_final_verify_does_not_call_untrusted_reader(tmp_path):
    inv = core.build_inventory(full_envelope())
    ledger, _, retain_evidence = all_done(inv, tmp_path)

    # 最终回读文件被改坏：即便 done 证据正确也必须拒绝
    def bad_read(_key):
        pytest.fail('不得调用未认证回调')

    with pytest.raises(core.VerificationError, match="禁止宣称删除完成"):
        core.final_verify(inv, ledger, read_file=bad_read, retain_evidence=retain_evidence)


def test_revalidate_rejects_numeric_type_confusion():
    inv = core.build_inventory(envelope([make_item('ov', OV_ID)]))
    ov = dict(inv.items[0])
    with pytest.raises(core.CompletionPredicateError):
        core._revalidate_evidence(ov, ov_evidence(status=404.0), read_file=None, key=OV_KEY)
    inv = core.build_inventory(envelope([make_item('local_queue', QUEUE_ID, planned=b'x')]))
    ledger = intents_for(inv)
    ledger.record_done(QUEUE_KEY, file_evidence('local_queue'), file_bytes=b'x')
    evidence = dict(ledger._states[QUEUE_KEY]['evidence'])
    for field in ('planned_length', 'observed_length'):
        bad = dict(evidence, **{field: True})
        with pytest.raises(core.CompletionPredicateError):
            core._revalidate_evidence(inv.items[0], bad, read_file=None, key=QUEUE_KEY)


def test_final_verify_rejects_malformed_progress():
    inv = core.build_inventory(envelope([make_item('ov', OV_ID)]))
    with pytest.raises(core.VerificationError):
        core.final_verify(None, None)
    ledger = core.ProgressLedger(inv)
    for state in ({OV_KEY: {}}, {OV_KEY: {'state': 'done'}}, None, {1: {}, 'x': {}}):
        ledger._states = state
        with pytest.raises(core.VerificationError):
            core.final_verify(inv, ledger)


def test_final_verify_converts_corrupted_internal_state_errors():
    inv = core.build_inventory(envelope([make_item('ov', OV_ID)]))
    ledger = core.ProgressLedger(inv)
    object.__setattr__(inv, '_items', (None,))
    with pytest.raises(core.VerificationError):
        core.final_verify(inv, ledger)


def test_final_verify_rejects_type_confused_progress_object(tmp_path):
    inv = core.build_inventory(full_envelope())
    _, read_file, retain_evidence = all_done(inv, tmp_path)
    with pytest.raises(core.VerificationError, match="进度对象类型"):
        core.final_verify(inv, object(), read_file=read_file, retain_evidence=retain_evidence)
