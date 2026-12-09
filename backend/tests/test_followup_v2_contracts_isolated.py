import pytest
from pydantic import ValidationError

from app.domain.feedback import (
    ConfirmationReceiptModel,
    ExecutionModel,
    FeedbackSessionModel,
    FollowUpOptionModel,
    FollowUpQuestionModel,
    FollowUpSurfaceModel,
    FrozenExecutionBindingModel,
    WorkbenchInputV4Model,
)


def _surface(mode="final_review", **overrides):
    payload = dict(schema_version="follow_up_surface.v2", generation_id="gen_1", surface_mode=mode,
                   session_version=3, questions=[], time_proposals=[], candidate_changes=[],
                   summary={"text": "已核对"}, text="收口")
    payload.update(overrides)
    return FollowUpSurfaceModel.model_validate(payload)


def test_final_surface_cannot_smuggle_new_questions():
    question = FollowUpQuestionModel.model_validate({
        "question_id": "q1", "role": "differentiation", "text": "是否口干", "reason": "鉴别", "fact_key": "口干",
        "options": [
            {"option_id": "o1", "label": "口干", "binding_kind": "fact", "fact_key": "口干",
             "fact_val": "有", "fact_status": "observed"},
            {"option_id": "o2", "label": "不确定", "binding_kind": "fact", "fact_key": "口干",
             "fact_val": None, "fact_status": "unknown"},
        ],
    })
    with pytest.raises(ValidationError):
        _surface(questions=[question])


def test_unknown_option_must_not_fabricate_value():
    option = FollowUpOptionModel.model_validate({
        "option_id": "o1", "label": "未查", "binding_kind": "fact", "fact_key": "口渴",
        "fact_val": "无", "fact_status": "unknown",
    })
    assert option.fact_status == "unknown"
    assert option.fact_val is None


def test_question_derives_fact_key_from_single_fact_option():
    question = FollowUpQuestionModel.model_validate({
        "question_id": "q_overall", "role": "followup_outcome",
        "text": "和上次相比整体怎样？", "reason": "判断病势进退",
        "options": [
            {"option_id": "better", "label": "好转", "binding_kind": "fact",
             "fact_key": "复诊.总体变化", "fact_val": "好转", "fact_status": "observed"},
            {"option_id": "unknown", "label": "说不清", "binding_kind": "fact",
             "fact_key": "复诊.总体变化", "fact_val": None, "fact_status": "unknown"},
        ],
    })
    assert question.fact_key == "复诊.总体变化"
    assert "fact_key" in question.model_fields_set
    assert question.model_dump(mode="json", exclude_unset=True)["fact_key"] == "复诊.总体变化"


def test_question_rejects_conflicting_fact_keys():
    with pytest.raises(ValidationError):
        FollowUpQuestionModel.model_validate({
            "question_id": "q_conflict", "role": "differentiation",
            "text": "冲突事实", "reason": "反例",
            "options": [
                {"option_id": "a", "label": "A", "binding_kind": "fact",
                 "fact_key": "事实A", "fact_val": "A", "fact_status": "observed"},
                {"option_id": "b", "label": "B", "binding_kind": "fact",
                 "fact_key": "事实B", "fact_val": "B", "fact_status": "observed"},
            ],
        })


def test_receipt_v2_requires_all_five_hashes():
    base = dict(schema_version="confirmation_receipt.v2", receipt_id="rcpt_1", command_id="cmd_1",
                session_version=2, summary_version=1, selected_hash="0" * 64, scope_hash="0" * 64,
                execution_binding_sha256="0" * 64, confirmed_at=1,
                baseline_reference_hash="0" * 64, time_events_sha256="0" * 64,
                collection_answers_sha256="0" * 64, final_review_sha256="0" * 64)
    with pytest.raises(ValidationError):
        ConfirmationReceiptModel.model_validate({**base, "intake_binding_sha256": None})


def test_v4_rejects_supplementary_qa_field():
    with pytest.raises(ValidationError):
        WorkbenchInputV4Model.model_validate({
            "schema_version": "workbench_input.v4", "workflow_id": "wf_1", "profile_id": "p1",
            "episode_id": "e1", "facts": [], "unobserved_declarations": [], "operator_time_events": [],
            "follow_up_reference": {}, "baseline_confirmation": {}, "collection_answers": [],
            "collection_version": 1, "captured_at": 1, "captured_config_revision": "cfg_1",
            "supplementary_qa": {"q": "a"},
        })


def test_v2_session_baseline_stage_cannot_carry_collection():
    with pytest.raises(ValidationError):
        FeedbackSessionModel.model_validate({
            "schema_version": "feedback_session.v2", "identity_fingerprint": "0" * 64,
            "feedback_session_id": "fs_1", "workflow_id": "wf_1", "profile_id": "p1",
            "source_episode_id": "e1", "source_revision": None, "source_note_id": None,
            "target_episode_id": None, "status": "open", "version": 1, "summary_version": 0,
            "messages": [], "candidate_changes": [], "execution_report": None,
            "execution_report_message_id": None, "execution_report_version": None,
            "scope_choice": None, "frozen_snapshot_id": None, "run_id": None, "summary": None,
            "created_at": 1, "updated_at": 1, "follow_up_stage": "baseline_review",
            "time_events": [{"event_id": "evt_1"}],
        })


def _prior_execution_report():
    return ExecutionModel.model_validate({
        "state": "executed", "actual_description": "按建议服了2剂", "reported_at": 1,
        "started_at": None, "stopped_at": None,
        "execution_origin": "prior_execution", "medication_kind": "main_formula",
        "adherence": "as_prescribed", "administration_consistency": "consistent",
    })


def test_frozen_execution_binding_allows_entry_report_without_operator_message():
    binding = FrozenExecutionBindingModel.model_validate({
        "report": _prior_execution_report().model_dump(mode="json"),
        "message_id": None, "version": 2, "report_sha256": "0" * 64,
    })
    assert binding.message_id is None


def test_frozen_execution_binding_requires_message_for_operator_report():
    report = ExecutionModel.model_validate({
        "state": "executed", "actual_description": "按建议服用", "reported_at": 1,
        "started_at": None, "stopped_at": None,
        "execution_origin": "operator_message",
    })
    with pytest.raises(ValidationError):
        FrozenExecutionBindingModel.model_validate({
            "report": report.model_dump(mode="json"),
            "message_id": None, "version": 2, "report_sha256": "0" * 64,
        })
