"""确认前草稿水合的隔离测试。

只验证编排器守卫本身：纯净会话才允许恢复；已在运行的会话不覆盖；
草稿归属冲突不被吞成「待确认态不存在」。
"""
from types import SimpleNamespace

from app.core import pending_draft_service as pds
from app.core.orchestrator import WorkflowOrchestrator
from app.core.pending_draft_service import PendingDraftOutcome
from app.domain import EncounterState


def _request():
    return SimpleNamespace(
        command_id="cmd-hydrate-1",
        workflow_id="wf-hydrate",
        profile_id="prof-hydrate",
        episode_id="epi-hydrate",
    )


def test_pristine_session_is_hydrated_before_confirm(tmp_path, monkeypatch):
    orchestrator = WorkflowOrchestrator(journal_path=str(tmp_path / "journal.json"))
    session = orchestrator.get_or_create_session("wf-hydrate", "prof-hydrate", "epi-hydrate")
    calls = []

    class FakeDraftService:
        def restore(self, profile_id, episode_id, workflow_id):
            calls.append((profile_id, episode_id, workflow_id))
            session.state_machine.restore_to(EncounterState.AWAITING_OPERATOR_CONFIRMATION, 10)
            session.last_result = {"inference": {"prescription_name": "杏苏散加减"}}
            return PendingDraftOutcome("restored", {"draft": {"draft_id": "draft-1"}})

    monkeypatch.setattr(pds, "pending_draft_service", FakeDraftService())

    response = orchestrator._restore_pending_draft_for_confirm(session, _request())

    assert response is None
    assert calls == [("prof-hydrate", "epi-hydrate", "wf-hydrate")]
    assert session.state_machine.current_state is EncounterState.AWAITING_OPERATOR_CONFIRMATION
    assert session.state_machine.version == 10
    assert session.last_result["inference"]["prescription_name"] == "杏苏散加减"


def test_live_session_is_never_overwritten(tmp_path, monkeypatch):
    orchestrator = WorkflowOrchestrator(journal_path=str(tmp_path / "journal.json"))
    session = orchestrator.get_or_create_session("wf-hydrate", "prof-hydrate", "epi-hydrate")
    session.state_machine.restore_to(EncounterState.AWAITING_OPERATOR_CONFIRMATION, 5)

    class FailingIfCalled:
        def restore(self, profile_id, episode_id, workflow_id):
            raise AssertionError("已有活跃会话不得触发草稿恢复")

    monkeypatch.setattr(pds, "pending_draft_service", FailingIfCalled())

    response = orchestrator._restore_pending_draft_for_confirm(session, _request())

    assert response is None
    assert session.state_machine.current_state is EncounterState.AWAITING_OPERATOR_CONFIRMATION
    assert session.state_machine.version == 5


def test_owner_mismatch_is_returned_not_masked_as_state_unavailable(tmp_path, monkeypatch):
    orchestrator = WorkflowOrchestrator(journal_path=str(tmp_path / "journal.json"))
    session = orchestrator.get_or_create_session("wf-hydrate", "prof-hydrate", "epi-hydrate")

    class ConflictDraftService:
        def restore(self, profile_id, episode_id, workflow_id):
            return PendingDraftOutcome("state_conflict", {
                "message": "草稿归属不一致或无法证明，不得恢复",
                "error": {"code": "draft_ownership_conflict"},
            })

    monkeypatch.setattr(pds, "pending_draft_service", ConflictDraftService())

    response = orchestrator._restore_pending_draft_for_confirm(session, _request())

    assert response is not None
    assert response.data["error"]["code"] == "draft_ownership_conflict"
    assert response.current_state is EncounterState.DRAFT
    assert response.current_version == 1
