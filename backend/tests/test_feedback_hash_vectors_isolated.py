"""G11 L1：真实纯领域函数与独立规范字节；不证明 HTTP/冻结事务或真实 OV。"""
from copy import deepcopy
import hashlib
import importlib.util
from pathlib import Path
import struct
import sys

import pytest


@pytest.fixture(scope="module")
def feedback():
    # 直接加载文件，不触发 app 包初始化、配置单例或在役数据访问。
    name = "_g11_isolated_feedback_domain"
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parents[1] / "app/domain/feedback.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
        yield module
    finally:
        sys.modules.pop(name, None)


def digest(canonical):
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


# 来源为仓库 tests/test_unit_feedback_rfc8785_vectors.py:14-35 已登记的公开参考。
# https://github.com/cyberphone/json-canonicalization/blob/master/testdata/output/values.json
PUBLIC_VALUES = {
    "numbers": [333333333.33333329, 1e30, 4.50, 2e-3, 1e-27],
    "string": "\u20ac$\u000f\nA'B\"\\\\\"/", "literals": [None, True, False],
}
PUBLIC_VALUES_BYTES = r'''{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}'''
# RFC 8785 §3.2.3：UTF-16 对象键排序，字符标签保持现有参考用词。
PUBLIC_ORDER = {"\u20ac": "Euro Sign", "\r": "Carriage Return",
                "\ufb33": "Hebrew Letter Dalet With Dagesh", "1": "One",
                "\U0001f600": "non-BMP", "\u0080": "Control",
                "\u00f6": "Latin Small Letter O With Diaeresis"}
PUBLIC_ORDER_BYTES = ('{"\\r":"Carriage Return","1":"One","\u0080":"Control",'
                      '"\u00f6":"Latin Small Letter O With Diaeresis","\u20ac":"Euro Sign",'
                      '"\U0001f600":"non-BMP","\ufb33":"Hebrew Letter Dalet With Dagesh"}')


@pytest.mark.parametrize("value,canonical", [(PUBLIC_VALUES, PUBLIC_VALUES_BYTES), (PUBLIC_ORDER, PUBLIC_ORDER_BYTES)])
def test_two_public_reference_vectors(feedback, value, canonical):
    assert feedback.canonical_json_rfc8785(value).encode("utf-8") == canonical.encode("utf-8")
    assert feedback.compute_execution_binding_sha256(value) == digest(canonical)


@pytest.mark.parametrize("bits,canonical", [
    ("8000000000000000", "0"), ("0000000000000001", "5e-324"),
    ("7fefffffffffffff", "1.7976931348623157e+308"),
    ("444b1ae4d6e2ef50", "1e+21"), ("3eb0c6f7a0b5ed8d", "0.000001"),
])
def test_rfc_appendix_b_ieee754(feedback, bits, canonical):
    # RFC 8785 附录 B；公开位模式沿用现有独立向量，不用十进制近似重建输入。
    value = struct.unpack(">d", bytes.fromhex(bits))[0]
    assert feedback.canonical_json_rfc8785(value) == canonical


def test_identity_exact_fields_and_mutations(feedback):
    identity = dict(account="测试账户", host="127.0.0.1", port=21934, user="操作者", user_namespace="sample-user")
    canonical = '{"account":"测试账户","host":"127.0.0.1","port":21934,"user":"操作者","user_namespace":"sample-user"}'
    expected = digest(canonical)
    assert feedback.compute_identity_fingerprint(**identity) == expected
    for key, replacement in dict(account="其他账户", host="localhost", port=21935, user="其他用户", user_namespace="other-user").items():
        assert feedback.compute_identity_fingerprint(**{**identity, key: replacement}) != expected


SELECTED = [
    {"id": "中", "status": "unknown", "value": None, "denial_evidence": None},
    {"id": "z", "status": "denied", "value": "未服用", "denial_evidence": {
        "message_id": "msg-2", "source_snippet": "我没有服用", "operator_confirmed": True}},
    {"id": "a", "status": "observed", "value": {"次数": 2, "描述": "原文\n保留"}, "denial_evidence": None},
]
SELECTED_BYTES = ('[{"denial_evidence":null,"id":"a","status":"observed","value":{"描述":"原文\\n保留","次数":2}},'
                  '{"denial_evidence":{"message_id":"msg-2","operator_confirmed":true,"source_snippet":"我没有服用"},'
                  '"id":"z","status":"denied","value":"未服用"},'
                  '{"denial_evidence":null,"id":"中","status":"unknown","value":null}]')


def test_selected_utf8_order_denial_and_unknown_null(feedback):
    expected = digest(SELECTED_BYTES)
    original = deepcopy(SELECTED)
    assert feedback.compute_selected_hash(SELECTED) == expected
    assert feedback.compute_selected_hash(list(reversed(SELECTED))) == expected
    assert SELECTED == original
    assert feedback.compute_selected_hash([]) == digest("[]")
    for index, key, value in [(0, "value", "无法判断"), (1, "value", "未执行"), (2, "status", "unknown")]:
        changed = deepcopy(SELECTED)
        changed[index][key] = value
        assert feedback.compute_selected_hash(changed) != expected
    for key, value in [("message_id", "msg-3"), ("source_snippet", "我没有服用 ")]:
        changed = deepcopy(SELECTED)
        changed[1]["denial_evidence"][key] = value
        assert feedback.compute_selected_hash(changed) != expected
    with pytest.raises(ValueError, match="重复"):
        feedback.compute_selected_hash(SELECTED + [deepcopy(SELECTED[0])])


def test_scope_explicit_null_and_complete_nonempty(feedback):
    null_bytes = ('{"identity_fingerprint":"identity-test","profile_id":null,"scope_choice":null,'
                  '"session_id":"session-test","source_episode_id":null,"source_note_id":null,"source_revision":null,"target_episode_id":null}')
    assert feedback.compute_scope_hash("identity-test", "session-test") == digest(null_bytes)
    scope = dict(identity_fingerprint="identity-test", session_id="session-test", profile_id="profile-test",
                 source_episode_id="episode-old", source_note_id="note-old", scope_choice="continue", target_episode_id="episode-target")
    canonical = ('{"identity_fingerprint":"identity-test","profile_id":"profile-test","scope_choice":"continue",'
                 '"session_id":"session-test","source_episode_id":"episode-old","source_note_id":"note-old","source_revision":null,"target_episode_id":"episode-target"}')
    expected = digest(canonical)
    assert feedback.compute_scope_hash(**scope) == expected
    for key in scope:
        assert feedback.compute_scope_hash(**{**scope, key: scope[key] + "-changed"}) != expected
    assert feedback.compute_scope_hash(**{**scope, "source_note_id": None}) != expected
    revision = {"schema_version": "source_episode_revision.v1", "profile_id": "profile-test", "episode_id": "episode-old", "metadata_sha256": "a" * 64}
    assert feedback.compute_scope_hash(**scope, source_revision=revision) != expected
    assert feedback.compute_scope_hash(**scope, source_revision={**revision, "metadata_sha256": "b" * 64}) != feedback.compute_scope_hash(**scope, source_revision=revision)


REPORT = dict(recommendation_id="rec-test", run_id="run-test", target_version="v2", state="executed",
              actual_description="按原文执行\n未改写", reported_at=300, started_at=100, stopped_at=200)
REPORT_BYTES = ('{"actual_description":"按原文执行\\n未改写","recommendation_id":"rec-test","reported_at":300,'
                '"run_id":"run-test","started_at":100,"state":"executed","stopped_at":200,"target_version":"v2"}')


def test_execution_binding_full_report_and_none(feedback):
    report_hash = digest(REPORT_BYTES)
    binding = dict(report=deepcopy(REPORT), message_id="msg-report", version=2, report_sha256=report_hash)
    # 嵌套报告与摘要均为独立字面量/标准库所得，未调用生产 canonical 或 hash 构造期望。
    canonical = ('{"message_id":"msg-report","report":' + REPORT_BYTES
                 + ',"report_sha256":"' + report_hash + '","version":2}')
    expected = digest(canonical)
    assert feedback.compute_execution_binding_sha256(binding) == expected
    assert feedback.compute_execution_binding_sha256(None) == digest("null")
    assert feedback.compute_execution_binding_sha256(REPORT) == report_hash
    for key, value in [("version", 3), ("message_id", "msg-other"), ("report_sha256", "a" * 64)]:
        assert feedback.compute_execution_binding_sha256({**binding, key: value}) != expected
    changed = deepcopy(binding)
    changed["report"]["actual_description"] += " "
    assert feedback.compute_execution_binding_sha256(changed) != expected
