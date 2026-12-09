"""纯单元：药味投影与配置驱动的确定性换算。"""
import math

import pytest
from pydantic import ValidationError

from app.agents.agent_runtime import HerbItem
from app.core.decision_normalizer import normalize_herb_item, normalize_review_verdict

WEIGHTS = {"liang_to_gram": 15, "qian_to_gram": 3}
UNITS = {"default_action": "preserve_raw", "version": "v1", "rules": []}


def herb(value, unit, processing=None):
    return {"name": "甘草", "processing": processing, "dose_gram": 999,
            "dose_original": {"raw_quantity_text": f"{value}{unit}", "value": value, "unit": unit}}


@pytest.mark.parametrize("value,unit,gram,status", [
    (3, "g", 3, "native_gram"), (2, "两", 30, "converted"),
    (12, "枚", None, "preserved_raw"), (2, "钱", 6, "converted"),
])
def test_conversion(value, unit, gram, status):
    item = normalize_herb_item(herb(value, unit), WEIGHTS, UNITS)
    assert (item["dose_gram"], item["conversion"]["status"], item["processing"]) == (gram, status, None)


def test_processing_and_legacy():
    assert [normalize_herb_item(herb(3, "g", p), WEIGHTS, UNITS)["processing"] for p in ("生", "炙")] == ["生", "炙"]
    item = HerbItem.model_validate({"name": "甘草", "dose_gram": 3}).model_dump()
    assert item["conversion"]["status"] == "legacy_unknown"
    assert item["dose_original"]["unit"] is None and item["processing"] is None


def test_ambiguous_rule():
    rule = {"unit": "枚", "enabled": True, "grams_per_unit": 2, "basis": "依据", "source": "来源", "rule_version": "v1", "applicability": {"herb": "甘草"}}
    item = normalize_herb_item(herb(12, "枚"), WEIGHTS, {**UNITS, "rules": [rule, rule]})
    assert item["dose_gram"] is None and item["conversion"]["basis"] == "适用规则存在歧义"


@pytest.mark.parametrize("value", [0, -1, math.nan, math.inf])
def test_invalid_values(value):
    with pytest.raises(ValueError):
        normalize_herb_item(herb(value, "g"), WEIGHTS, UNITS)
    with pytest.raises(ValidationError):
        HerbItem(name="甘草", dose_gram=value)


@pytest.mark.parametrize("target", ["/herbs/0/processing", "/herbs/0/dose_gram"])
def test_review_pointer(target):
    review = {"decision": "retry", "issues": [{"kind": "dose_unit", "severity": "correction", "target": target, "description": "需要核对", "basis_refs": ["事实"]}]}
    assert normalize_review_verdict(review)["issues"][0]["target"] == target


def test_gateway_snapshot_isolation_for_reasoning_and_review(monkeypatch):
    from copy import deepcopy
    from types import SimpleNamespace
    from app.core.agent_gateway import AgentGateway
    from app.agents import agent_runtime

    from app.core.config_manager import config_manager
    active = config_manager.config
    snapshot = SimpleNamespace(weights_and_measures=deepcopy(WEIGHTS),
                               traditional_units=deepcopy(UNITS))
    gateway = AgentGateway(mode="provider")
    monkeypatch.setattr(gateway, "seat_client", lambda *args: object())
    captured = []
    def call(**kwargs):
        captured.append(kwargs)
        if kwargs["action"] == "review":
            return {"decision": "pass", "objections": [], "unresolved_conflicts": [],
                    "confidence_display": "normal", "prompt_manifest": {}}
        return {"herbs": [herb(2, "两")]}
    monkeypatch.setattr(agent_runtime, "_run_agent_call", call)
    monkeypatch.setattr(active.weights_and_measures, "liang_to_gram", 99)
    monkeypatch.setattr(active.traditional_units, "version", "v2")
    candidate = gateway.run_reasoning({"症状": "疲倦"}, operation_snapshot=snapshot)
    gateway.run_review({"症状": "疲倦"}, {"herbs": [herb(2, "两")]},
                       scenario="first_visit", operation_snapshot=snapshot)
    assert candidate["herbs"][0]["dose_gram"] == 30
    assert captured[1]["current_candidate"]["herbs"][0]["dose_gram"] == 30
    assert all(c["traditional_units"]["version"] == "v1" for c in captured)


def test_context_contains_rules_and_fact_boundaries():
    from app.core.context_assembler import context_assembler
    rules = {**UNITS, "rules": [{"unit": "枚", "enabled": True,
             "applicability": {"herb": "大枣", "form": None, "text_source": None}}]}
    envelope, _ = context_assembler.assemble_v2(
        role="reasoning_agent", scenario="first_visit", action="reasoning",
        facts={"疲倦": "有"}, clinical_history={"过去": "怕冷"},
        output_schema={"type": "object"}, weights_and_measures=WEIGHTS,
        traditional_units=rules)
    payload = envelope.dynamic_payload
    assert payload["unit_rules"]["traditional_units"] == rules
    assert payload["unit_rules"]["weights_and_measures"] == WEIGHTS
    assert payload["layer5_facts"]["observed"]["疲倦"] == "有"
    assert payload["clinical_history"] == {"过去": "怕冷"}
    assert "不自动视为本次事实" in payload["fact_boundaries"]["history"]
    assert "未核验" in payload["fact_boundaries"]["review_evidence"]
