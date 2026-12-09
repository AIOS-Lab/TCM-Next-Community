"""L1: 四诊采集投影与摘要合同；不代表真实依赖集成。"""
import copy
import uuid

import pytest

from app.core.intake_capture import build_capture_projection, compute_intake_digest, validate_capture, CaptureValidationError
from app.domain import fact_key_registry as registry


def fact(key, state="observed", value="咳吐清稀白痰", kind="enum", **extra):
    return {"fact_id": str(uuid.uuid4()), "key": key, "state": state, "value": value,
            "value_kind": kind, "time_scope": "current", "source": {"kind": "operator"},
            "captured_at": "2026-11-27T00:00:00Z", "fact_revision": 1, **extra}


def digest(records, **kwargs):
    return compute_intake_digest({"profile_id": "p", "episode_id": "e", "workflow_id": "w"},
                                 "", None, {}, records, [], **kwargs)


def test_digest_order_metadata_and_semantic_changes():
    a = fact("四诊.问诊.咳嗽.痰质")
    b = fact("四诊.问诊.咳嗽.时段", value="夜间咳甚", original_text="昨夜")
    before = digest([a, b], safety_screen={"allergies": {"confirmed_by": "one"}})
    changed = copy.deepcopy([b, a])
    changed[0].update(captured_at="2026-11-28T00:00:00Z", fact_revision=9, display_state="hidden")
    assert before == digest(changed, safety_screen={"allergies": {"confirmed_by": "two"}})
    changed[0]["original_text"] = "今夜"
    assert before != digest(changed, safety_screen={"allergies": {"confirmed_by": "two"}})
    denied = fact("四诊.问诊.胸腹", state="denied", value=None, kind="none")
    observed = {**denied, "state": "observed", "value": "胸胁胀满", "value_kind": "enum"}
    assert digest([denied]) != digest([observed])
    assert digest([a], time_process={"original_text": "五天前"}) != digest([a], time_process={"original_text": "六天前"})


def test_unknown_raw_text_reaches_safety_without_upgrading_state():
    raw = fact("四诊.问诊.胸腹", state="unknown", value=None, kind="none", original_text="胸部发紧，像胸痛，但说不清")
    current, history = validate_capture([raw], [], "operator")
    result = build_capture_projection(current, history)
    assert result.safety_facts["四诊.问诊.胸腹.original_text"] == raw["original_text"]
    assert result.model_layers["unknown"][0]["state"] == "unknown"
    assert not result.has_formal_evidence
    old = {**raw, "time_scope": "history"}
    assert not build_capture_projection([], [old]).safety_facts


def test_aspects_coexist_and_legacy_combined_key_is_read_only():
    current, history = validate_capture([fact("四诊.问诊.咳嗽.痰质"), fact("四诊.问诊.咳嗽.时段", value="夜间咳甚")], [], "operator")
    assert len(build_capture_projection(current, history).confirmed_fact_keys) == 2
    with pytest.raises(CaptureValidationError):
        validate_capture([fact("四诊.问诊.二便", value="便秘干结")], [], "operator")
    assert registry.is_registered("四诊.问诊.二便")


def test_multi_select_rejects_third_state_as_concrete_choice():
    raw = fact("四诊.望诊.舌象.舌质.形态", kind="multi_enum", value=["齿痕", "未查"])
    with pytest.raises(CaptureValidationError):
        validate_capture([raw], [], "operator")
    raw["value"] = ["齿痕", "裂纹"]
    assert len(validate_capture([raw], [], "operator")[0][0]["value"]) == 2


def test_fact_asserted_metadata_is_detached_and_preserves_four_states():
    """L1: ledger writer payload only, not external persistence acceptance."""
    from app.core.ledger_writer import LedgerWriter
    from unittest.mock import Mock
    writer = LedgerWriter(store=Mock())
    writer._append = Mock(side_effect=lambda **kwargs: kwargs)
    current = [fact("四诊.问诊.胸腹", state="unknown", value=None, kind="none")]
    metadata = {"profile_snapshot": {}, "entry": None, "chief_complaint": "原话", "safety_screen": {}, "time_process": None}
    result = writer.record_fact_asserted(workflow_id="w", profile_id="p", episode_id="e", command_id="c",
        invocation_id="i", channel="workbench", facts={}, capture_schema="tcm_intake_capture.v1",
        step1_intake=metadata, capture_current=current, capture_history=[])
    current[0]["state"] = "observed"
    assert result["payload"]["capture_current"][0]["state"] == "unknown"
    assert result["payload"]["step1_intake"] == metadata
    assert result["payload"]["facts"] == {}


from test_followup_model_payload_isolated import chain


def test_formal_intake_passes_complete_frozen_capture_to_ledger(chain, monkeypatch):
    """L1/L2: production intake orchestration with explicit gateway/storage substitutes."""
    from unittest.mock import Mock
    import asyncio
    c = chain
    c.cmd.encounter_type = "first_visit"
    c.cmd.frozen_input_ref = None
    current = [fact("四诊.问诊.咳嗽.痰质")]
    snapshot = {"schema_version": "workbench_input.v2", "capture_schema": "tcm_intake_capture.v1",
        "profile_snapshot": {"name": "历史姓名"}, "entry": None,
        "chief_complaint": c.cmd.chief_complaint,
        "intake_capture": {"current": current, "history": []},
        "safety_screen": {"allergies": {"state": "unknown", "values": [], "original_text": None, "confirmed_by": None}}}
    c.cmd.input = snapshot
    c.cmd.facts = {}
    import sys
    from types import SimpleNamespace, ModuleType
    preflight = ModuleType("app.core.workbench_preflight")
    preflight.IntakeSourceError = ValueError
    preflight.normalize_step_one = lambda raw, principal: {"safety_screen": raw["safety_screen"]}
    preflight.step_one_safety_facts = lambda raw: {}
    monkeypatch.setitem(sys.modules, preflight.__name__, preflight)
    monkeypatch.setattr(c.flow, "load_navigation_assets", lambda: object())
    monkeypatch.setattr(c.flow, "resolve_menu_path", lambda *a: SimpleNamespace(label="", disease_id=None))
    monkeypatch.setattr(c.flow, "continue_intake_review", Mock())
    # Stop immediately after the actual ledger call; no need to invoke later model seats.
    class Captured(Exception):
        pass
    c.ledger.record_fact_asserted.side_effect = Captured()
    with pytest.raises(Captured):
        result = c.run()
        pytest.fail(str(result))
    payload = c.ledger.record_fact_asserted.call_args.kwargs
    assert payload["capture_schema"] == "tcm_intake_capture.v1"
    assert payload["encounter_type"] == "first_visit"
    assert payload["step1_intake"]["profile_snapshot"] == snapshot["profile_snapshot"]
    assert payload["step1_intake"]["chief_complaint"] == c.cmd.chief_complaint
    assert payload["step1_intake"]["safety_screen"]["allergies"]["state"] == "unknown"
    assert payload["step1_intake"]["time_process"] is None
    assert payload["capture_current"][0]["state"] == "observed"
    assert payload["capture_history"] == []
