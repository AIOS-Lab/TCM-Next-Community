"""复诊多选（ENG-OP-008）与事实 aspect 拆键（ENG-OP-018）的合同测试。

依据：
- `Docs/02_机制设计/2026-11-20-复诊字段语义与定位警示裁决修订案.md` §1、§2；
- `Docs/05_实施管理/2026-11-20-外部Agent阶段3至5合并施工指令包.md` 波次 A。

证明对象（纯单元/契约层，不冒充真实集成）：
1. 旧问题缺 `question_type` 按 single 兼容；multi_select 允许各选项绑定不同 aspect 事实键；
2. 服务端按题型校验数量与去重；第三态（unknown/unobserved）与具体选项互斥；
3. 非互斥内容拆分到 aspect 键后并存，不互相覆盖；
4. 同一 aspect 的互斥确认标记 conflicted，不同 aspect 不判冲突；
5. 历史基础键只读兼容投影，不回写不可变历史事件。
"""
import time

import pytest
from pydantic import ValidationError

from app.core.feedback_session_manager import FeedbackSessionManager, FeedbackSessionError
from app.domain import fact_key_registry as registry
from app.domain.facts import FactCollection, FactItem, project_facts
from app.domain.feedback import FeedbackSessionModel, FollowUpQuestionModel
from app.domain.enums import FactStatus


# ---------------------------------------------------------------- 构造夹具

def _session(**overrides):
    now = int(time.time())
    payload = {
        "schema_version": "feedback_session.v2",
        "identity_fingerprint": "a" * 64,
        "feedback_session_id": "fs_multi",
        "workflow_id": "wf_follow",
        "profile_id": "p1",
        "source_episode_id": "e1",
        "source_revision": {
            "schema_version": "source_episode_revision.v1",
            "profile_id": "p1", "episode_id": "e1", "metadata_sha256": "b" * 64,
        },
        "source_note_id": None,
        "target_episode_id": "e1",
        "status": "summary_ready",
        "version": 6,
        "summary_version": 1,
        "messages": [{"message_id": "m1", "role": "operator", "text": "这次咳嗽好些了，痰还是白的",
                      "recorded_at": now}],
        "candidate_changes": [],
        "execution_report": None,
        "execution_report_message_id": None,
        "execution_report_version": None,
        "scope_choice": "continue",
        "frozen_snapshot_id": None,
        "run_id": None,
        "summary": {"text": "已核对", "summary_version": 1, "generated_at": now},
        "created_at": now,
        "updated_at": now,
        "follow_up_stage": "collecting",
        "baseline_confirmation": {
            "schema_version": "follow_up_baseline_confirmation.v1",
            "source_episode_id": "e1",
            "workflow_id": "wf_source",
            "source_revision": {
                "schema_version": "source_episode_revision.v1",
                "profile_id": "p1", "episode_id": "e1", "metadata_sha256": "b" * 64,
            },
            "reference_hash": "c" * 64,
            "confirmed_by": "operator",
            "confirmed_at": now,
            "confirmation": "CONFIRM-FOLLOW-UP-BASELINE",
        },
        "baseline_reference": {
            "status": "verified",
            "recommendation_generated_at": now - 86400 * 5,
            "suggested_course_days": 3,
            "suggested_doses_text": "3 剂",
        },
        "time_events": [],
        "collection_answers": [],
        "collection_version": 1,
        "last_surface": None,
        "final_surface": None,
        "final_review": None,
        "final_review_version": 0,
    }
    payload.update(overrides)
    return payload


def _surface(mode="collecting"):
    question_single = {
        "question_id": "q_outcome", "question_type": "single", "role": "followup_outcome",
        "text": "和上次相比整体怎样？", "reason": "判断病势进退", "fact_key": "复诊.总体变化",
        "options": [
            {"option_id": "better", "label": "明显好转", "binding_kind": "fact",
             "fact_key": "复诊.总体变化", "fact_val": "明显好转", "fact_status": "observed"},
            {"option_id": "same", "label": "没有变化", "binding_kind": "fact",
             "fact_key": "复诊.总体变化", "fact_val": "没有变化", "fact_status": "observed"},
        ],
    }
    question_multi = {
        "question_id": "q_new_symptoms", "question_type": "multi_select", "role": "differentiation",
        "text": "本次新出现了哪些情况？（可多选）", "reason": "新发症状需要逐项核对",
        "options": [
            {"option_id": "sputum", "label": "痰微黄", "binding_kind": "fact",
             "fact_key": "四诊.问诊.咳嗽.痰质", "fact_val": "咳吐黄稠痰", "fact_status": "observed"},
            {"option_id": "night", "label": "夜间咳甚", "binding_kind": "fact",
             "fact_key": "四诊.问诊.咳嗽.时段", "fact_val": "夜间咳甚", "fact_status": "observed"},
            {"option_id": "no_more", "label": "没有其他新情况", "binding_kind": "fact",
             "fact_key": "复诊.新发症状", "fact_val": "无", "fact_status": "denied"},
            {"option_id": "unsure", "label": "不确定", "binding_kind": "fact",
             "fact_key": "复诊.新发症状", "fact_val": None, "fact_status": "unknown"},
        ],
    }
    return {
        "schema_version": "follow_up_surface.v2",
        "generation_id": "gen_multi",
        "surface_mode": mode,
        "session_version": 6,
        "questions": [] if mode == "final_review" else [question_single, question_multi],
        "time_proposals": [],
        "candidate_changes": [],
        "summary": ({"text": "已核对", "summary_version": 1, "generated_at": int(time.time() * 1000)}
                if mode == "final_review" else None),
        "text": "请逐项核对",
    }


def _fresh_manager():
    from app.domain.feedback import canonical_json_rfc8785, sha256_hex

    episode = {"profile_id": "p1", "episode_id": "e1", "version": 1}
    revision = {
        "schema_version": "source_episode_revision.v1",
        "profile_id": "p1", "episode_id": "e1",
        "metadata_sha256": sha256_hex(canonical_json_rfc8785(episode)),
    }
    import uuid as _uuid
    manager = FeedbackSessionManager(
        principal_id_reader=lambda: "operator",
        scope_reader=lambda kind, profile_id, resource_id: (
            {"profile_id": "p1", "gender": "female", "age": 35} if kind == "profile" else episode
        ),
        runtime_manifest_reader=lambda: {
            "runtime_revision": str(_uuid.uuid4()),
            "component_revisions": {"models": "m", "openviking": "o"},
            "prompt_bundle_id": "p", "review_policy_sha256": "r",
            "knowledge_config_revision": "k",
        },
    )
    payload = _session(
        identity_fingerprint=manager.get_current_identity_fingerprint(),
        source_revision=revision,
        baseline_confirmation={
            "schema_version": "follow_up_baseline_confirmation.v1",
            "source_episode_id": "e1",
            "workflow_id": "wf_source",
            "source_revision": revision,
            "reference_hash": "c" * 64,
            "confirmed_by": "operator",
            "confirmed_at": int(time.time()),
            "confirmation": "CONFIRM-FOLLOW-UP-BASELINE",
        },
        last_surface=_surface(),
    )
    session = FeedbackSessionModel.model_validate(payload)
    manager._sessions[session.feedback_session_id] = session
    manager._principals[session.feedback_session_id] = "operator"
    manager._operators[session.feedback_session_id] = "operator"
    return manager, session


# ---------------------------------------------------------------- 1 题型合同

def test_legacy_question_without_type_is_single():
    question = FollowUpQuestionModel.model_validate({
        "question_id": "q1", "role": "differentiation", "text": "是否口干", "reason": "鉴别",
        "fact_key": "复诊.口干",
        "options": [
            {"option_id": "yes", "label": "口干", "binding_kind": "fact",
             "fact_key": "复诊.口干", "fact_val": "口干", "fact_status": "observed"},
            {"option_id": "unknown", "label": "说不清", "binding_kind": "fact",
             "fact_key": "复诊.口干", "fact_val": None, "fact_status": "unknown"},
        ],
    })
    assert question.question_type == "single"


def test_multi_select_allows_distinct_aspect_fact_keys():
    question = FollowUpQuestionModel.model_validate(_surface()["questions"][1])
    assert question.question_type == "multi_select"
    assert {option.fact_key for option in question.options} >= {
        "四诊.问诊.咳嗽.痰质", "四诊.问诊.咳嗽.时段",
    }


def test_multi_select_rejects_conflicting_value_on_wrong_aspect():
    with pytest.raises(ValidationError):
        FollowUpQuestionModel.model_validate({
            "question_id": "q_bad", "question_type": "multi_select", "role": "differentiation",
            "text": "错误 aspect", "reason": "反例",
            "options": [
                {"option_id": "night", "label": "夜间咳甚", "binding_kind": "fact",
                 "fact_key": "四诊.问诊.咳嗽.痰质", "fact_val": "夜间咳甚", "fact_status": "observed"},
                {"option_id": "unknown", "label": "说不清", "binding_kind": "fact",
                 "fact_key": "复诊.新发症状", "fact_val": None, "fact_status": "unknown"},
            ],
        })


def test_single_question_still_rejects_multiple_fact_keys():
    with pytest.raises(ValidationError):
        FollowUpQuestionModel.model_validate({
            "question_id": "q_conflict", "question_type": "single", "role": "differentiation",
            "text": "冲突事实", "reason": "反例",
            "options": [
                {"option_id": "a", "label": "A", "binding_kind": "fact",
                 "fact_key": "事实A", "fact_val": "A", "fact_status": "observed"},
                {"option_id": "b", "label": "B", "binding_kind": "fact",
                 "fact_key": "事实B", "fact_val": "B", "fact_status": "observed"},
            ],
        })


# ---------------------------------------------------------------- 2 答案校验

def test_multi_select_dedupes_and_expands_to_aspect_facts():
    manager, session = _fresh_manager()
    result = manager.replace_answers(
        "fs_multi", "cmd-answers-1", "gen_multi",
        answers=[{
            "question_id": "q_new_symptoms",
            "option_ids": ["night", "sputum", "night"],
        }],
        expected_version=6, profile_id="p1",
    )
    answers = result["answers"]
    assert len(answers) == 2, answers
    assert {a["fact_key"] for a in answers} == {"四诊.问诊.咳嗽.时段", "四诊.问诊.咳嗽.痰质"}
    assert {a["option_ids"][0] for a in answers} == {"night", "sputum"}
    assert {tuple(a["option_ids"]) for a in answers} == {("night",), ("sputum",)}


def test_single_question_rejects_two_options():
    manager, session = _fresh_manager()
    with pytest.raises(FeedbackSessionError) as exc:
        manager.replace_answers(
            "fs_multi", "cmd-answers-2", "gen_multi",
            answers=[{"question_id": "q_outcome", "option_ids": ["better", "same"]}],
            expected_version=6, profile_id="p1",
        )
    assert exc.value.code == "validation_failed"


def test_multi_select_third_state_is_exclusive():
    manager, session = _fresh_manager()
    with pytest.raises(FeedbackSessionError) as exc:
        manager.replace_answers(
            "fs_multi", "cmd-answers-3", "gen_multi",
            answers=[{"question_id": "q_new_symptoms", "option_ids": ["sputum", "unsure"]}],
            expected_version=6, profile_id="p1",
        )
    assert exc.value.code == "validation_failed"
    assert "互斥" in str(exc.value)


def test_multi_select_third_state_alone_is_recorded_as_unknown():
    manager, session = _fresh_manager()
    result = manager.replace_answers(
        "fs_multi", "cmd-answers-4", "gen_multi",
        answers=[{"question_id": "q_new_symptoms", "option_ids": ["unsure"]}],
        expected_version=6, profile_id="p1",
    )
    answers = result["answers"]
    assert len(answers) == 1
    assert answers[0]["fact_status"] == "unknown"
    assert answers[0]["fact_key"] == "复诊.新发症状"


# ---------------------------------------------------------------- 3 aspect 注册与投影

def test_aspect_key_is_registered_and_value_bound():
    assert registry.is_registered("四诊.问诊.咳嗽.痰质")
    assert registry.allowed_values("四诊.问诊.咳嗽.痰质") is not None
    registry.validate("四诊.问诊.咳嗽.痰质", "咳吐清稀白痰")
    with pytest.raises(registry.FactKeyViolation):
        # 时段取值不得写入痰质 aspect
        registry.validate("四诊.问诊.咳嗽.痰质", "夜间咳甚")


def test_split_aspect_key_maps_values_to_their_own_aspect():
    assert registry.split_aspect_key("四诊.问诊.咳嗽", "咳吐清稀白痰") == "四诊.问诊.咳嗽.痰质"
    assert registry.split_aspect_key("四诊.问诊.咳嗽", "夜间咳甚") == "四诊.问诊.咳嗽.时段"
    assert registry.split_aspect_key("四诊.问诊.咳嗽", "阵发呛咳连声") == "四诊.问诊.咳嗽.频次"
    # 已属 aspect 的键原样返回；未分类取值保留基础键
    assert registry.split_aspect_key("四诊.问诊.咳嗽.痰质", "咳吐黄稠痰") == "四诊.问诊.咳嗽.痰质"
    assert registry.split_aspect_key("四诊.问诊.饥饱", "未知取值") == "四诊.问诊.饥饱"


def test_two_aspects_coexist_without_overwrite():
    projection = project_facts(
        {"四诊.问诊.咳嗽": "咳吐清稀白痰", "四诊.问诊.咳嗽.时段": "夜间咳甚"},
        generate_unobserved=False,
    )
    facts = projection.authoritative_facts
    assert facts["四诊.问诊.咳嗽.痰质"] == "咳吐清稀白痰"
    assert facts["四诊.问诊.咳嗽.时段"] == "夜间咳甚"
    assert "四诊.问诊.咳嗽" not in facts


def test_same_aspect_mutually_exclusive_values_become_conflicted():
    collection = FactCollection()
    collection.assert_fact(FactItem(fact_key="四诊.问诊.咳嗽.痰质", value="咳吐清稀白痰",
                                    status=FactStatus.OBSERVED, declared=True))
    collection.assert_fact(FactItem(fact_key="四诊.问诊.咳嗽.痰质", value="咳吐黄稠痰",
                                    status=FactStatus.OBSERVED, declared=True))
    assert collection.get("四诊.问诊.咳嗽.痰质").status is FactStatus.CONFLICTED


def test_different_aspects_are_not_conflicted():
    collection = FactCollection()
    collection.assert_fact(FactItem(fact_key="四诊.问诊.咳嗽.痰质", value="咳吐清稀白痰",
                                    status=FactStatus.OBSERVED, declared=True))
    collection.assert_fact(FactItem(fact_key="四诊.问诊.咳嗽.时段", value="夜间咳甚",
                                    status=FactStatus.OBSERVED, declared=True))
    assert collection.get("四诊.问诊.咳嗽.痰质").status is FactStatus.OBSERVED
    assert collection.get("四诊.问诊.咳嗽.时段").status is FactStatus.OBSERVED


def test_legacy_base_key_reads_as_aspect_view_without_rewriting():
    legacy = {"四诊.问诊.咳嗽": "夜间咳甚", "复诊.总体变化": "明显好转"}
    view, legacy_keys = registry.project_legacy_aspects(legacy)
    assert view["四诊.问诊.咳嗽.时段"] == "夜间咳甚"
    assert legacy_keys == ["四诊.问诊.咳嗽"]
    # 入参不被修改，历史事件不回写
    assert legacy == {"四诊.问诊.咳嗽": "夜间咳甚", "复诊.总体变化": "明显好转"}


# ---------------------------------------------------------------- 4 冻结投影

def _final_review_manager(answers):
    manager, _unused = _fresh_manager()
    session = manager._sessions["fs_multi"]
    now = int(time.time() * 1000)
    from app.domain.feedback import ExecutionModel, FollowUpFinalReviewModel, FollowUpSurfaceModel
    report = ExecutionModel.model_validate({
        "state": "executed", "actual_description": "按建议完成 3 剂", "reported_at": now // 1000,
        "started_at": None, "stopped_at": None,
        "execution_origin": "prior_execution", "medication_kind": "main_formula",
        "adherence": "as_prescribed", "administration_consistency": "consistent",
    })
    session.execution_report = report
    session.execution_report_version = 1
    session.execution_report_message_id = None
    session.collection_answers = answers
    session.collection_version = 2
    session.follow_up_stage = "final_review"
    session.status = "summary_ready"
    session.final_surface = FollowUpSurfaceModel.model_validate(_surface("final_review"))
    session.final_review = FollowUpFinalReviewModel.model_validate({
        "schema_version": "follow_up_final_review.v1", "session_id": "fs_multi",
        "session_version": session.version, "collection_version": 2, "final_review_version": 1,
        "baseline": session.baseline_reference or {},
        "execution": report.model_dump(mode="json", exclude_unset=True),
        "time_events": [], "answers": [a.model_dump(mode="json", exclude_unset=True) for a in answers],
        "fact_changes": [], "unknown_facts": [], "unobserved_declarations": [],
        "scope": {"choice": "continue", "target_episode_id": "e1"},
        "chief_complaint_binding": {"message_id": "m1", "source_snippet": "这次咳嗽好些了，痰还是白的", "confirmed": True},
        "blockers": [], "warnings": [], "ready_for_freeze": True,
    })
    session.final_review_version = 1
    return manager, session


def _answer(question_id, option_id, fact_key, value, status="observed"):
    from app.domain.feedback import FollowUpAnswerModel
    return FollowUpAnswerModel(
        answer_id=f"ans_{option_id}", question_id=question_id, generation_id="gen_multi",
        binding_kind="fact", fact_key=fact_key, fact_value=value, fact_status=status,
        option_ids=[option_id], answered_at=int(time.time()), answered_by="operator")


def test_freeze_keeps_both_aspects_in_envelope_and_model_input():
    answers = [
        _answer("q_new_symptoms", "sputum", "四诊.问诊.咳嗽.痰质", "咳吐清稀白痰"),
        _answer("q_new_symptoms", "night", "四诊.问诊.咳嗽.时段", "夜间咳甚"),
    ]
    manager, session = _final_review_manager(answers)
    result = manager.freeze_session(
        "fs_multi", "11111111-2222-4333-8444-555555555551", summary_version=session.summary_version,
        selected_candidates=[], scope_choice="continue",
        chief_complaint_binding={"message_id": "m1", "source_snippet": "这次咳嗽好些了，痰还是白的", "confirmed": True},
        execution_report_confirmed=True, execution_report_version=1,
        expected_version=session.version, profile_id="p1",
        temporal_override={"mode": "unrestricted"},
        quick_sensations={"patterns": ["夜间明显"]},
        safety_screen={"allergies": {"state": "unknown", "values": [],
                                    "original_text": None, "confirmed_by": None}},

    )
    assert result["input"]["profile_snapshot"] == {"gender": "female", "age": 35}
    assert result["input"]["temporal_context"]["override"] == {"mode": "unrestricted"}
    assert result["input"]["quick_sensations"]["patterns"] == ["夜间明显"]
    assert result["input"]["safety_screen"]["allergies"]["state"] == "unknown"
    envelope_keys = {item["fact_key"] for item in result["fact_envelope"]["facts"]}
    input_keys = {item["fact_key"] for item in result["input"]["facts"]}
    assert {"四诊.问诊.咳嗽.痰质", "四诊.问诊.咳嗽.时段"} <= envelope_keys
    assert {"四诊.问诊.咳嗽.痰质", "四诊.问诊.咳嗽.时段"} <= input_keys
    assert result["conflicted_facts"] == []
    values = {item["fact_key"]: item["value"] for item in result["input"]["facts"]}
    assert values["四诊.问诊.咳嗽.痰质"] == "咳吐清稀白痰"
    assert values["四诊.问诊.咳嗽.时段"] == "夜间咳甚"


def test_freeze_marks_same_aspect_conflict_and_excludes_it_from_model_input():
    answers = [
        _answer("q_new_symptoms", "sputum", "四诊.问诊.咳嗽.痰质", "咳吐清稀白痰"),
        _answer("q_new_symptoms", "sputum2", "四诊.问诊.咳嗽.痰质", "咳吐黄稠痰"),
    ]
    manager, session = _final_review_manager(answers)
    result = manager.freeze_session(
        "fs_multi", "11111111-2222-4333-8444-555555555552", summary_version=session.summary_version,
        selected_candidates=[], scope_choice="continue",
        chief_complaint_binding={"message_id": "m1", "source_snippet": "这次咳嗽好些了，痰还是白的", "confirmed": True},
        execution_report_confirmed=True, execution_report_version=1,
        expected_version=session.version, profile_id="p1",
    )
    assert result["conflicted_facts"] == ["四诊.问诊.咳嗽.痰质"]
    envelope = {item["fact_key"]: item for item in result["fact_envelope"]["facts"]}
    assert envelope["四诊.问诊.咳嗽.痰质"]["status"] == "conflicted"
    assert envelope["四诊.问诊.咳嗽.痰质"]["value"] is None
    assert "四诊.问诊.咳嗽.痰质" not in {item["fact_key"] for item in result["input"]["facts"]}


# ---------------------------------------------------------------- 5 注册表自检

def test_aspect_registry_is_self_consistent():
    assert registry.aspect_split_violations() == []
    assert registry.negative_registry_violations() == []


def test_aspect_keys_are_writable_but_not_dimensions():
    dimensions = registry.four_diagnosis_keys()
    writable = registry.writable_four_diagnosis_keys()
    assert "四诊.问诊.咳嗽" in dimensions
    assert "四诊.问诊.咳嗽.痰质" not in dimensions
    assert "四诊.问诊.咳嗽.痰质" in writable
    # 采集范围补全仍按维度计，不因 aspect 拆分把未采集声明膨胀。
    from app.domain.facts import resolve_collection_scope
    assert "四诊.问诊.咳嗽.痰质" not in resolve_collection_scope(None)


# ---------------------------------------------------------------- 6 模型输出契约

def test_output_schema_requires_explicit_question_type():
    from app.core.follow_up_surface_agent import output_json_schema

    schema = output_json_schema()
    question_defs = [definition for definition in (schema.get("$defs") or {}).values()
                     if "question_type" in (definition.get("properties") or {})]
    assert question_defs
    assert all("question_type" in definition.get("required", []) for definition in question_defs)


def test_multi_select_rejects_two_denied_options():
    payload = _surface()["questions"][1]
    payload = dict(payload)
    payload["options"] = list(payload["options"]) + [{
        "option_id": "none_other", "label": "也没有头痛", "binding_kind": "fact",
        "fact_key": "复诊.新发症状.头痛", "fact_val": "无", "fact_status": "denied",
    }]
    with pytest.raises(ValidationError):
        FollowUpQuestionModel.model_validate(payload)


def test_multi_select_denied_option_is_exclusive_with_concrete_ones():
    manager, session = _fresh_manager()
    with pytest.raises(FeedbackSessionError) as exc:
        manager.replace_answers(
            "fs_multi", "cmd-answers-denied", "gen_multi",
            answers=[{"question_id": "q_new_symptoms", "option_ids": ["no_more", "sputum"]}],
            expected_version=6, profile_id="p1",
        )
    assert exc.value.code == "validation_failed"
    assert "互斥" in str(exc.value)


def test_follow_up_binding_allows_observable_phrasing_but_rejects_aspect_crossing():
    """复诊问题允许自然语言取值；但不同 aspect 的登记取值不得串键。"""
    registry.validate_follow_up_binding("四诊.问诊.咳嗽.痰质", "已基本不咳嗽")
    registry.validate_follow_up_binding("四诊.问诊.咽喉", "咽喉舒爽无明显不适")
    with pytest.raises(registry.FactKeyViolation):
        registry.validate_follow_up_binding("四诊.问诊.咳嗽.痰质", "夜间咳甚")
    with pytest.raises(registry.FactKeyViolation):
        registry.validate_follow_up_binding("四诊.问诊.未登记键", "任意")


def test_surface_sanitizer_drops_malformed_options_with_visible_note():
    from app.core.feedback_session_manager import _sanitize_follow_up_questions
    from app.domain.feedback import FollowUpQuestionModel

    valid = _surface()["questions"][0]
    malformed = {
        "question_id": "q_bad_goal", "role": "current_goal",
        "text": "本次目标？", "reason": "核对",
        "options": [
            {"option_id": "g1", "label": "巩固", "binding_kind": "goal"},
            {"option_id": "g2", "label": "调方", "binding_kind": "goal"},
        ],
    }
    kept, text = _sanitize_follow_up_questions([valid, malformed], "本次核对说明")
    assert len(kept) == 1
    assert kept[0]["question_id"] == valid["question_id"]
    assert FollowUpQuestionModel.model_validate(kept[0])
    assert "已剔除" in text and "结构不完整" in text
