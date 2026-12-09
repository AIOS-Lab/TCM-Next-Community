"""Unit contract: unit rules are detached and immutable for one operation."""
import copy
import json
import shutil
import uuid

import pytest

from app.core.agent_gateway import AgentGateway
from app.core.config_manager import config_manager
from app.core.model_routes import create_operation_snapshot


@pytest.mark.unit
def test_historical_operation_restoration_and_fail_closed(tmp_path, monkeypatch):
    from app.core import config_generation_engine as engine_module
    from app.core.config_generation_engine import ConfigGenerationEngine, RUNTIME_POINTER_SCHEMA
    from app.core.config_manager import PROJECT_ROOT
    from app.core.prompt_pair import stage_prompt_pair, load_prompt_pair
    from app.core.agent_gateway import ModelSeatFailure

    engine = ConfigGenerationEngine(root_dir=tmp_path / "managed")
    source_a = tmp_path / "a"
    source_b = tmp_path / "b"
    shutil.copytree(PROJECT_ROOT / "config" / "prompts", source_a)
    shutil.copytree(source_a, source_b)
    manifest_path = source_b / "bundle.json"
    bundle_data = json.loads(manifest_path.read_text(encoding="utf-8"))
    bundle_data["version"] += ".1"
    manifest_path.write_text(json.dumps(bundle_data, ensure_ascii=False), encoding="utf-8")
    records = []
    for index, source in enumerate((source_a, source_b)):
        pair_id = stage_prompt_pair(source, engine.root_dir)["pair_id"]
        raw = copy.deepcopy(config_manager.config.model_dump(mode="python"))
        raw["prompt_pair_id"] = pair_id
        raw["prompts"]["substrate_version"] = bundle_data["files"]["substrate"]["version"]
        raw["traditional_units"]["version"] = f"test-{index}"
        raw["providers"][raw["agents"]["review_provider"]]["model_chat"] = f"review-{index}"
        if raw["agents"]["routes"]:
            binding = raw["agents"]["routes"]["review"]
            raw["providers"][binding["provider_id"]]["models"][binding["model_id"]]["name"] = f"review-{index}"
        config = config_manager.validate_raw_dict(raw, "test")
        public, credentials = engine._split_credentials(config.model_dump(mode="python"))
        saved = engine._create_generation_files(public, credentials, None, index + 1)
        models, ov = engine._component_revisions(public, credentials)
        pair = load_prompt_pair(engine.root_dir, pair_id, config)
        revision = engine._create_and_commit_runtime(saved, models, ov, [], prompt_pair=pair)
        records.append((revision, pair_id, config, pair.bundle))
    monkeypatch.setattr(engine_module, "config_generation_engine", engine)
    monkeypatch.setattr(config_manager, "_current_config", records[0][2])
    # Capture A, then switch the effective configuration and pointer to B.
    rev_a, pair_a, config_a, bundle_a = records[0]
    rev_b, pair_b, config_b, _ = records[1]
    pointer_b = engine.runtime_pointer_file.read_bytes()
    manifest_a = engine.get_runtime_manifest(rev_a)
    engine._atomic_write_json(engine.runtime_pointer_file, {**manifest_a, "schema_version": RUNTIME_POINTER_SCHEMA})
    captured = AgentGateway(mode="provider", client=object()).capture_operation_snapshot("operation-a")
    engine.runtime_pointer_file.write_bytes(pointer_b)
    monkeypatch.setattr(config_manager, "_current_config", config_b)
    before = engine.runtime_pointer_file.read_bytes()
    gateway = AgentGateway(mode="provider", client=object())
    restored = gateway.restore_operation_snapshot(operation_id="operation-a", runtime_revision=rev_a, prompt_pair_id=pair_a)
    assert engine.runtime_pointer_file.read_bytes() == before
    assert config_manager.config is config_b
    assert restored.routes == captured.routes
    assert restored.routes["review"].model_name == "review-0"
    assert restored.traditional_units == captured.traditional_units
    assert restored.prompt_bundle.id == bundle_a.id
    assert restored.prompt_pair_id == pair_a != pair_b
    assert "prompt_bundle" not in restored.public_metadata()
    with pytest.raises(ModelSeatFailure) as missing_revision:
        gateway.restore_operation_snapshot(operation_id="x", runtime_revision=str(uuid.uuid4()), prompt_pair_id=pair_a)
    assert missing_revision.value.category == "snapshot_unavailable"
    with pytest.raises(ModelSeatFailure) as missing_pair:
        gateway.restore_operation_snapshot(operation_id="x", runtime_revision=rev_a, prompt_pair_id="0" * 64)
    assert missing_pair.value.category == "prompt_pair_unavailable"
    seen = {}
    monkeypatch.setattr("app.agents.agent_runtime.run_review_agent", lambda *a, **kw: seen.update(kw) or {})
    gateway.run_review({}, {}, scenario="first_visit", operation_snapshot=restored)
    assert seen["prompt_bundle"] is restored.prompt_bundle
    generation = engine.generations_dir / manifest_a["saved_revision"] / "public.json"
    original_generation = generation.read_bytes()
    corrupted = json.loads(original_generation)
    corrupted["traditional_units"]["version"] = "tampered"
    generation.write_text(json.dumps(corrupted), encoding="utf-8")
    with pytest.raises(ModelSeatFailure) as corrupted_revision:
        gateway.restore_operation_snapshot(operation_id="x", runtime_revision=rev_a, prompt_pair_id=pair_a)
    assert corrupted_revision.value.category == "snapshot_unavailable"
    generation.write_bytes(original_generation)
    shutil.rmtree(engine.root_dir / "prompt-pairs" / pair_a)
    with pytest.raises(ModelSeatFailure) as deleted_pair:
        gateway.restore_operation_snapshot(operation_id="x", runtime_revision=rev_a, prompt_pair_id=pair_a)
    assert deleted_pair.value.category == "prompt_pair_unavailable"


@pytest.mark.unit
def test_review_assembly_receives_frozen_bundle(monkeypatch):
    from app.agents import agent_runtime
    from app.core.prompt_bundle import load_bundle

    bundle = load_bundle()
    class AssemblyReached(Exception):
        pass

    def verify_bundle(**kwargs):
        assert kwargs["bundle"] is bundle
        raise AssemblyReached()

    monkeypatch.setattr(agent_runtime.context_assembler, "assemble_v2", verify_bundle)
    monkeypatch.setattr("app.core.prompt_bundle.load_bundle", lambda: pytest.fail("global bundle read"))
    with pytest.raises(AssemblyReached):
        agent_runtime.run_review_agent({"symptom": "test"}, {"herbs": []},
                                       scenario="first_visit", prompt_bundle=bundle)


@pytest.mark.unit
def test_operation_snapshot_freezes_nested_rules_and_returns_detached_values():
    raw = copy.deepcopy(config_manager.config.model_dump(mode="python"))
    raw["traditional_units"] = {
        "version": "snapshot-v1", "default_action": "preserve_raw", "rules": [{
            "unit": "枚", "grams_per_unit": 2, "basis": "test", "source": "test",
            "rule_version": "r1", "applicability": {"herb": None, "form": None, "text_source": None},
            "enabled": True,
        }],
    }
    config = config_manager.validate_raw_dict(raw, "snapshot-test")
    snapshot = create_operation_snapshot(config, runtime_revision="r1", prompt_bundle_version="test")
    config.traditional_units.rules[0].grams_per_unit = 9
    with pytest.raises(TypeError):
        snapshot.traditional_units["rules"][0]["applicability"]["herb"] = "changed"
    weights, units = AgentGateway.snapshot_unit_rules(snapshot)
    assert units["rules"][0]["grams_per_unit"] == 2
    units["rules"][0]["applicability"]["herb"] = "changed"
    assert snapshot.traditional_units["rules"][0]["applicability"]["herb"] is None
    assert weights == config.weights_and_measures.model_dump(mode="python")
    assert snapshot.public_metadata()["traditional_units_version"] == "snapshot-v1"


@pytest.mark.unit
def test_config_view_projects_rules_from_effective_generation():
    from app.core.config_generation_engine import ConfigGenerationEngine

    engine = object.__new__(ConfigGenerationEngine)
    engine.get_saved_revision = lambda: "saved"
    engine.get_runtime_pointer = lambda: {"saved_revision": "effective"}
    engine.get_saved_version = lambda: 2
    engine.get_generation = lambda revision: {"local": {}, "public": {
        "traditional_units": {"version": revision},
        "weights_and_measures": {"standard": revision},
    }}
    engine._startup_mode = "normal"
    engine._startup_errors = []
    view = engine.get_config_view()
    assert view["config_public"]["traditional_units"]["version"] == "saved"
    assert view["runtime_unit_rules"]["traditional_units_version"] == "effective"
    assert view["runtime_unit_rules"]["weights_and_measures"]["standard"] == "effective"
