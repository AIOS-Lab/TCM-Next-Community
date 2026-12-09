"""复诊入口实际执行（prior-execution）的时间一致性与字段边界（ENG-OP-021）。

证明对象：
- 操作者主张的开始时间早于建议生成时间时，数据仍按主张写入，但返回可见 coherence_warning；
- 时间一致时不产生 warning；
- 入口区报告不写操作者消息，execution_report_message_id 为 None。
"""
import time

from app.core.feedback_session_manager import FeedbackSessionManager
from app.domain.feedback import FeedbackSessionModel


def _session(**overrides):
    now = int(time.time())
    payload = {
        "schema_version": "feedback_session.v2",
        "identity_fingerprint": "a" * 64,
        "feedback_session_id": "fs_prior",
        "workflow_id": "wf_follow",
        "profile_id": "p1",
        "source_episode_id": "e1",
        "source_revision": {
            "schema_version": "source_episode_revision.v1",
            "profile_id": "p1", "episode_id": "e1", "metadata_sha256": "b" * 64,
        },
        "source_note_id": None,
        "target_episode_id": "e1",
        "status": "open",
        "version": 5,
        "summary_version": 0,
        "messages": [],
        "candidate_changes": [],
        "execution_report": None,
        "execution_report_message_id": None,
        "execution_report_version": None,
        "scope_choice": "continue",
        "frozen_snapshot_id": None,
        "run_id": None,
        "summary": None,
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
            "recommendation_generated_at": 1_790_000_000,
            "suggested_course_days": 3,
            "suggested_doses_text": "3 剂",
        },
        "time_events": [],
        "collection_answers": [],
        "collection_version": 0,
        "last_surface": None,
        "final_surface": None,
        "final_review": None,
        "final_review_version": 0,
    }
    payload.update(overrides)
    return FeedbackSessionModel.model_validate(payload)


def _manager(session):
    manager = FeedbackSessionManager(principal_id_reader=lambda: "operator")
    manager._sessions[session.feedback_session_id] = session
    manager._principals[session.feedback_session_id] = "operator"
    manager._operators[session.feedback_session_id] = "operator"
    return manager


def _fresh_manager():
    from app.domain.feedback import canonical_json_rfc8785, sha256_hex

    episode = {"profile_id": "p1", "episode_id": "e1", "version": 1}
    digest = sha256_hex(canonical_json_rfc8785(episode))
    revision = {
        "schema_version": "source_episode_revision.v1",
        "profile_id": "p1", "episode_id": "e1", "metadata_sha256": digest,
    }
    manager = FeedbackSessionManager(
        principal_id_reader=lambda: "operator",
        scope_reader=lambda kind, profile_id, resource_id: (
            {"profile_id": "p1"} if kind == "profile" else episode
        ),
    )
    session = _session(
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
    )
    manager._sessions[session.feedback_session_id] = session
    manager._principals[session.feedback_session_id] = "operator"
    manager._operators[session.feedback_session_id] = "operator"
    return manager, session


def _payload(started_at):
    return {
        "workflow_id": "wf_source",
        "medication_kind": "main_formula",
        "adherence": "as_prescribed",
        "started_at": started_at,
        "doses_taken": "3 剂",
        "frequency": "每日 2 剂",
        "administration_consistency": "consistent",
        "operator_text": "按建议完成 3 剂，每日 2 剂，服用方式与建议一致。",
    }


def test_earlier_than_recommendation_keeps_claim_with_visible_warning():
    manager, session = _fresh_manager()
    # 2026-11-12T00:00:00Z，早于建议生成时间 1_790_000_000（2026-09-21 左右之外的更晚时间）。
    started = {"occurred_at": 1_760_000_000, "timezone_offset_minutes": 480, "precision": "second"}
    result = manager.confirm_prior_execution(
        "fs_prior", "cmd-prior-1", "wf_source", _payload(started), expected_version=5, profile_id="p1",
    )
    report = result["execution_report"]
    assert report["started_at"] == 1_760_000_000 * 1000
    assert report["execution_origin"] == "prior_execution"
    assert result["session"]["execution_report_message_id"] is None
    assert "早于前次建议生成时间" in (result["coherence_warning"] or "")


def test_consistent_time_has_no_warning():
    manager, session = _fresh_manager()
    now = int(time.time())
    started = {"occurred_at": now - 3600, "timezone_offset_minutes": 480, "precision": "second"}
    result = manager.confirm_prior_execution(
        "fs_prior", "cmd-prior-2", "wf_source", _payload(started), expected_version=5, profile_id="p1",
    )
    assert result["coherence_warning"] is None
    assert result["execution_report"]["started_at"] == (now - 3600) * 1000
