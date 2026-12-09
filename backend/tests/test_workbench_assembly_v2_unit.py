"""L1/L2：装配 v2 问集、请求哈希与同 command 冲突（假模型，不证明真实 HTTP/外部依赖）。"""
from types import SimpleNamespace

from app.core.ui_surface_assembler import UISurfaceAssembler


class _Gate:
    def evaluate(self, **_kwargs):
        return SimpleNamespace(
            is_hard_stop=False, requires_clarification=False,
            message="", violations=[], context_type="reality", clarification_prompt=None,
        )


class _Gateway:
    def __init__(self):
        self.calls = []

    def run_ui_assembly(self, **kwargs):
        self.calls.append(kwargs)
        return {
            "anchor_relation": "consistent",
            "relation_note": "自述与菜单一致",
            "current_clinical_context": {
                "stage_label": "表证阶段",
                "primary_focus": "恶寒、无汗",
                "focus_dimensions": ["寒热", "汗出"],
                "pruned_dimensions": [],
                "clinical_direction_hint": "方向待四诊核验",
            },
            "questions": [
                {
                    "question_id": "q-chill-sweat",
                    "kind": "single_choice",
                    "role": "fast_track",
                    "tier": "S_ARCHETYPE",
                    "text": "当前寒热与汗出更接近哪一组？",
                    "reason": "用于选择后续采集路径，不代表最终辨证",
                    "weight": 60,
                    "route_effect": "verify",
                    "options": [
                        {"option_id": "a", "label": "恶寒重、无汗",
                         "fact_key": "四诊.问诊.寒热", "fact_val": "恶寒发热.恶寒重发热轻"},
                        {"option_id": "b", "label": "发热、汗出",
                         "fact_key": "四诊.问诊.汗出", "fact_val": "汗出如常"},
                    ],
                    "allow_unknown": True,
                    "allow_unobserved": True,
                    "required": False,
                    "visible_when": None,
                },
                {
                    "question_id": "q-safety",
                    "kind": "text",
                    "role": "safety",
                    "tier": "S_ARCHETYPE",
                    "text": "当前是否有药物过敏或正在服用的西药？",
                    "reason": "安全信息始终可见",
                    "weight": 10,
                    "route_effect": "full",
                    "options": [],
                    "allow_unknown": True,
                    "allow_unobserved": False,
                    "required": True,
                    "visible_when": {"question_id": "q-chill-sweat", "option_ids": ["a"]},
                },
            ],
            "archetypes": [],
            "candidate_facts": [],
            "rule_version": "jit:test",
            "model_ref": {"seat": "ui_agent", "model": "fake"},
        }


def _payload(command_id="cmd-1", chief="怕冷、无汗、头痛", revision=3, **extra):
    body = {
        "schema_version": "ui_assembly_request.v2",
        "command_id": command_id,
        "workflow_id": "wf-test",
        "profile_id": None,
        "channel": "workbench",
        "disease_id": "wind_cold",
        "disease_label": "外感风寒",
        "chief_complaint": chief,
        "patient_profile": {"gender": "female", "age": 42},
        "encounter_type": "first_visit",
        "input_revision": revision,
        "assembly_mode": "initial",
        "base_generation_id": None,
    }
    body.update(extra)
    return body


def _assembler():
    gateway = _Gateway()
    return UISurfaceAssembler(gateway=gateway, gate=_Gate()), gateway


def test_v2_questions_are_sanitized_and_safety_never_hidden():
    assembler, _gateway = _assembler()
    outcome = assembler.assemble(_payload())
    assert outcome.result == "assembled"
    body = outcome.to_response()[1]
    assert body["schema_version"] == "ui_assembly.v2"
    assert body["request_hash"].startswith("sha256:")
    questions = body["assembly"]["questions"]
    assert [q["question_id"] for q in questions] == ["q-chill-sweat", "q-safety"]
    assert questions[0]["route_effect"] == "verify"
    # safety 的 visible_when 必须被剥离，且 required 保留（仅安全题允许）
    assert questions[1]["visible_when"] is None
    assert questions[1]["required"] is True
    # 无 archetypes 时从 questions 反投影兼容卡
    assert body["assembly"]["archetypes"] == []


def test_same_command_same_payload_replays_without_second_model_call():
    assembler, gateway = _assembler()
    first = assembler.assemble(_payload())
    second = assembler.assemble(_payload())
    assert first.result == second.result == "assembled"
    assert len(gateway.calls) == 1
    assert second.to_response()[1]["generation_id"] == first.to_response()[1]["generation_id"]


def test_same_command_different_payload_is_409_and_does_not_call_model():
    assembler, gateway = _assembler()
    assembler.assemble(_payload())
    conflict = assembler.assemble(_payload(chief="发热、汗出、恶风"))
    assert conflict.result == "command_conflict"
    assert conflict.to_response()[0] == 409
    assert len(gateway.calls) == 1


def test_v2_requires_revision_and_mode():
    assembler, gateway = _assembler()
    outcome = assembler.assemble(_payload(input_revision=0))
    assert outcome.result == "validation_failed"
    assert outcome.to_response()[0] == 400
    assert len(gateway.calls) == 0


class _Rules:
    def get_active_rule_asset(self, disease_id):
        return {
            "version": "test-static-1",
            "disease_id": disease_id,
            "stage_label": "表证阶段",
            "archetypes": [
                {
                    "archetype_id": "arch-1",
                    "plain_label": "恶寒重、无汗",
                    "tier": "S_ARCHETYPE",
                    "weight": 60,
                    "candidate_facts": [
                        {"fact_key": "四诊.问诊.寒热", "fact_val": "恶寒发热.恶寒重发热轻"},
                        {"fact_key": "四诊.问诊.汗出", "fact_val": "汗出如常"},
                    ],
                },
            ],
            "option_groups": [{"dimension": "寒热"}],
        }


def test_menu_only_static_path_calls_zero_models_and_projects_questions():
    gateway = _Gateway()
    assembler = UISurfaceAssembler(gateway=gateway, rules=_Rules(), gate=_Gate())
    outcome = assembler.assemble(_payload(chief="", command_id="cmd-static"))
    assert outcome.result == "assembled"
    body = outcome.to_response()[1]
    assert body["path"] == "A_STATIC_RULE"
    assert len(gateway.calls) == 0
    assert len(body["assembly"]["questions"]) == 1
    assert body["assembly"]["questions"][0]["role"] == "fast_track"
