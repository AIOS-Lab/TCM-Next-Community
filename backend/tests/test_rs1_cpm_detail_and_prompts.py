import hashlib
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from app.chatcore.cpm_catalog import CPMCatalogAdapter, cpm_catalog_adapter
from app.core import cpm_companion_service
from app.core.config_manager import PROJECT_ROOT
from app.core.prompt_bundle import load_bundle
from app.main import app


PROMPTS = PROJECT_ROOT / "config/prompts"
DETAIL_URL = "/api/v1/cpm/detail"
PRODUCT_NAME = "通宣理肺丸"
PRODUCT_ID = "CPM_05308"


@pytest.mark.unit
def test_catalog_detail_uses_exact_id_then_exact_name(tmp_path):
    first = {"product_id": "ID_1", "product_name": "甲产品（规格甲）"}
    second = {"product_id": "ID_2", "product_name": "乙产品"}
    path = tmp_path / "catalog.jsonl"
    path.write_text("\n".join(json.dumps(record) for record in (first, second)), encoding="utf-8")
    catalog = CPMCatalogAdapter(path)
    assert catalog.get_by_id(" ID_1 ") == first
    assert catalog.get_by_id("id_1") is None
    assert catalog.get_detail(product_name=first["product_name"]) == first
    assert catalog.get_detail("ID_1", "乙产品") == first
    assert catalog.get_detail("missing", "乙产品") == second
    assert catalog.get_detail(product_name="甲产品") is None
    assert catalog.get_detail(product_name="乙产品（不存在的规格）") is None
    assert catalog.get_detail("missing", "missing") is None
    assert catalog.get_detail() is None


@pytest.mark.adapter
@pytest.mark.parametrize(("params", "expected_id"), [
    ({"product_id": "CPM_00001", "product_name": PRODUCT_NAME}, "CPM_00001"),
    ({"product_name": PRODUCT_NAME}, PRODUCT_ID),
    ({"product_id": "missing", "product_name": PRODUCT_NAME}, PRODUCT_ID),
])
def test_cpm_detail_http_projects_real_catalog(params, expected_id):
    assert cpm_catalog_adapter.total_count == 7505
    with TestClient(app) as client:
        response = client.get(DETAIL_URL, params=params)
    assert response.status_code == 200
    result = response.json()
    assert result["ok"] is True
    item = result["item"]
    assert item["product_id"] == expected_id
    record = cpm_catalog_adapter.get_by_id(expected_id)
    fields = (
        "product_id", "product_name", "form", "source", "composition_text", "composition_herbs",
        "efficacy", "usage_spec", "contraindications", "precautions", "adverse_reactions",
    )
    assert item == {**{field: record[field] for field in fields}, "has_usage_spec": False}
    assert item["composition_text"] and item["efficacy"] and item["source"]
    assert len(item["composition_herbs"]) > 8
    if expected_id == PRODUCT_ID:
        assert item["product_name"] == PRODUCT_NAME
        assert item["precautions"]


@pytest.mark.adapter
@pytest.mark.parametrize(("params", "status_code"), [
    ({}, 400),
    ({"product_id": " ", "product_name": ""}, 400),
    ({"product_id": "CPM_missing", "product_name": "不存在的品名"}, 404),
    ({"product_name": "通宣理肺"}, 404),
])
def test_cpm_detail_http_errors(params, status_code):
    with TestClient(app) as client:
        response = client.get(DETAIL_URL, params=params)
    assert response.status_code == status_code
    assert response.json()["detail"] == (
        "请提供中成药编号或品名" if status_code == 400 else "标准库未找到对应中成药"
    )


@pytest.mark.adapter
@pytest.mark.parametrize(("usage_spec", "has_usage_spec"), [("按说明书", True), ("  ", False)])
def test_cpm_detail_http_usage_flag(monkeypatch, usage_spec, has_usage_spec):
    monkeypatch.setattr(cpm_catalog_adapter, "get_detail", lambda **_: {"usage_spec": usage_spec})
    with TestClient(app) as client:
        response = client.get(DETAIL_URL, params={"product_id": "fixture"})
    assert response.status_code == 200
    assert response.json()["item"]["has_usage_spec"] is has_usage_spec


@pytest.mark.adapter
def test_companion_publishes_only_catalog_composition_after_safety_check(monkeypatch, tmp_path):
    monkeypatch.setenv("TCM_WRITE_LOCK_PATH", str(tmp_path / "sidecar.lock"))
    inference = {"prescription_name": PRODUCT_NAME, "herbs": [{"name": "紫苏叶"}]}
    publish = Mock()
    save = Mock()
    session = SimpleNamespace(generation_id="rs1-gen", profile_id="rs1-profile", episode_id="rs1-episode",
                              last_result={"inference": inference}, broadcast_event=publish)
    monkeypatch.setattr(cpm_companion_service.fact_ledger_store, "get_pending_draft", lambda *_: {
        "generation_id": "rs1-gen", "inference": inference,
    })
    monkeypatch.setattr(cpm_companion_service.fact_ledger_store, "save_pending_draft", save)
    monkeypatch.setattr(cpm_companion_service.agent_gateway, "run_cpm_companion", lambda **_: {
        "alternatives": [
            {"product_name": PRODUCT_NAME, "composition_herbs": ["模型虚构药味"]},
            {"product_name": "不存在的品名", "composition_herbs": ["模型虚构药味"]},
            {"product_name": "川贝清肺露", "usage_spec": "北沙参15克，水煎服"},
        ],
    })

    cpm_companion_service._run_companion_task_sync(session, inference, {}, "rs1-gen")

    assert publish.call_count == 1
    event, payload = publish.call_args.args
    assert event == "cpm_alternatives_ready"
    assert payload["status"] == "ready"
    save.assert_called_once()
    assert payload["cpm_alternatives"] == session.last_result["cpm_alternatives"]
    assert payload["cpm_alternatives"] == save.call_args.args[2]["cpm_alternatives"]
    verified, unverified = payload["cpm_alternatives"]
    assert verified["product_name"] == PRODUCT_NAME
    assert verified["evidence_status"] == "kb_verified"
    assert verified["overlap_herbs"] == ["紫苏叶"]
    record = cpm_catalog_adapter.get_by_name(PRODUCT_NAME)
    assert verified["composition_herbs"] == record["composition_herbs"][:8]
    assert unverified["evidence_status"] == "unverified"
    assert "composition_herbs" not in unverified


@pytest.mark.unit
def test_reasoning_action_contract():
    text = load_bundle(prompts_dir=PROMPTS).template("action_reasoning").text
    for term in (
        "优先采用传统中医经典经方、历代名方", "库内现代成方作为补充", "因机制宜独立拟方",
        "differentiation_narrative", "derivation", "君臣佐使", "加减思路", "严格逐字引用",
        "herbs[].processing", "生麻黄 vs 蜜麻黄", "生附子 vs 制附子", "不得留空",
        "饮片炮制规格是推理席的核心职责", "不得填 `null`", "不把该药作为可采用的候选",
        "舌象已采集所见", "不得写作未明、未采集",
        "herbs[].decoction_method", "先煎", "后下", "包煎", "烊化", "冲服",
        "decoction_instructions", "煎煮先后顺序", "每日分次服法与时机", "服后调护与停服指征",
        "不得以「参考方源未注明」为由", "生防风", "炒陈皮 vs 生陈皮",
        "必须明确给出每日分服次数与时机", "不得只写「水煎温服」",
        "reasoning_summary", "1–2 句", "严禁逐条复述", "起病时间",
    ):
        assert term in text


@pytest.mark.unit
def test_review_action_contract():
    text = load_bundle(prompts_dir=PROMPTS).template("action_review").text
    for term in (
        "核心安全要点精炼规则", "2–3 句", "普通操作者与学习者", "不得反复重复同一安全缺口",
        "opinion", "modern_note", "issues", "unchecked", "band", "classical_note", "material_impact",
    ):
        assert term in text


@pytest.mark.unit
def test_processing_responsibility_matches_across_role_and_action():
    bundle = load_bundle(prompts_dir=PROMPTS)
    for key in ("reasoning_role", "action_reasoning"):
        text = bundle.template(key).text
        assert "饮片炮制规格是推理席的核心职责" in text
        assert "不得填 `null`" in text
        assert "依据不足时填 `null`" not in text
        assert "才允许极个别药味写 `null`" not in text
    for key in ("review_role", "action_review"):
        text = bundle.template(key).text
        assert "不逐味审查普通饮片炮制" in text
        assert "真实用药安全隐患" in text
        assert "逐味炮制规格审查" not in text
        assert "逐味审查炮制规格完整性" not in text
        assert "最匹配的字段表达一次" in text
        assert "各写 1–2 句增量信息" in text


@pytest.mark.unit
def test_bundle_versions_hashes_and_routes_match_actions():
    bundle_file = PROMPTS / "bundle.json"
    raw = bundle_file.read_bytes()
    declared = json.loads(raw)
    snapshot = load_bundle(prompts_dir=PROMPTS)
    assert snapshot.bundle_sha256 == hashlib.sha256(raw).hexdigest()
    for action, role_version, action_version in (("reasoning", "2.0.5", "2.0.7"), ("review", "2.0.6", "2.0.6")):
        role_key, action_key = f"{action}_role", f"action_{action}"
        for key, version in ((role_key, role_version), (action_key, action_version)):
            template = snapshot.template(key)
            assert template.version == declared["files"][key]["version"] == version
            assert template.sha256 == hashlib.sha256((PROMPTS / template.rel_path).read_bytes()).hexdigest()
        for scenario in ("first_visit", "follow_up"):
            assert {role_key, action_key} <= set(snapshot.route(f"{action}_agent", scenario, action).template_keys)
