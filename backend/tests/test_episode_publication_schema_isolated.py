"""L1 文档机器Schema契约，无应用/配置/网络导入。"""
import copy
import json
from pathlib import Path
import re

import jsonschema
import pytest

ROOT = Path(__file__).resolve().parents[3]
SPEC = "Docs/90_历史资料/02_旧轮次与废弃计划/2026-10-30-端侧参照样品字段级SPEC.md"


def schemas(text):
    return [json.loads(block) for block in re.findall(r"```json\s*(.*?)\s*```", text, re.S)
            if '"$schema"' in block]


def sample():
    raw = {"profile_id": "p", "episode_id": "e", "chief_complaint": "", "encounter_type": "first_visit",
           "version": 1, "publication_command_id": "c", "legacy_extra": {"x": 1}}
    public = {k: v for k, v in raw.items() if k != "publication_command_id"}
    return {"schema_version": "profile_command.v2", "command_id": "c", "request_hash": "a" * 64,
            "action": "create_episode", "profile_id": "p", "episode_id": "e", "state": "prepared",
            "http_status": 201, "response_body": {"result": "created", "episode": public, "version": 1},
            "expected_record": None, "planned_record": raw, "storage_scope": "viking://test/unit",
            "record_sha256": "a" * 64, "publication_phase": "preparing"}


def test_public_episode_schema_accepts_legacy_extension_for_history():
    """公共 Episode schema 与 v2 命令 schema 是两份契约；公共侧必须继续接受历史扩展字段。"""
    blocks = schemas((ROOT / SPEC).read_text(encoding="utf-8"))
    parent = next(x for x in blocks if "Episode" in x.get("$defs", {})
                  and x.get("$id") != "episode-publication-v2-schema")
    schema = {**parent, "$ref": "#/$defs/Episode"}
    jsonschema.Draft202012Validator(schema).validate(sample()["response_body"]["episode"])


def test_v2_machine_schema_valid_and_allows_legacy_extension():
    blocks = schemas((ROOT / SPEC).read_text(encoding="utf-8"))
    v2 = next(x for x in blocks if x.get("$id") == "episode-publication-v2-schema")
    jsonschema.Draft202012Validator.check_schema(v2)
    validator = jsonschema.Draft202012Validator(v2)
    for state, phase in (("prepared", "preparing"), ("prepared", "publishing"), ("committed", "published")):
        value = sample()
        value.update(state=state, publication_phase=phase)
        validator.validate(value)
    value = sample()
    value.update(expected_record=copy.deepcopy(value["planned_record"]), http_status=200)
    value["response_body"]["result"] = "existing"
    validator.validate(value)
    public = next(x for x in blocks if "Episode" in x.get("$defs", {}))
    jsonschema.Draft202012Validator({**public, "$ref": "#/$defs/Episode"}).validate(value["response_body"]["episode"])


@pytest.mark.parametrize("mutation", [
    lambda x: x.update(extra=1),
    lambda x: x.update(action="patch_profile"),
    lambda x: x.update(state="committed"),
    lambda x: x.update(expected_record=[]),
    lambda x: x["response_body"]["episode"].update(publication_command_id="c"),
    lambda x: x["planned_record"].update(version=0),
])
def test_v2_machine_schema_rejects_contract_counterexamples(mutation):
    v2 = next(x for x in schemas((ROOT / SPEC).read_text(encoding="utf-8"))
              if x.get("$id") == "episode-publication-v2-schema")
    value = sample()
    mutation(value)
    assert list(jsonschema.Draft202012Validator(v2).iter_errors(value))
