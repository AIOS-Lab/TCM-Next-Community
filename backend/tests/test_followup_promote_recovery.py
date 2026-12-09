"""promote 对账恢复的纯单元层：复用持久终态真实运行标识，不重算、不伪造。"""
import pytest

from app.api import endpoints
from app.core.feedback_session_manager import FeedbackSessionError


class Cmd:
    command_id = "cmd-1"


def test_reconcile_marks_promoted_from_terminal(monkeypatch):
    calls = []
    monkeypatch.setattr(endpoints.follow_up_admission_store, "read_admission",
                        lambda cid: {"session_id": "fs-1"})
    monkeypatch.setattr(endpoints.follow_up_admission_store, "read_terminal",
                        lambda cid: {"response_body": {"data": {"invocation_id": "inv-1"}}})
    monkeypatch.setattr(endpoints.feedback_session_manager, "mark_promoted",
                        lambda sid, cid, run_id: calls.append((sid, cid, run_id)))
    endpoints._reconcile_promoted_from_admission(Cmd())
    assert calls == [("fs-1", "cmd-1", "inv-1")]


def test_reconcile_without_run_identity_refuses_fake_success(monkeypatch):
    monkeypatch.setattr(endpoints.follow_up_admission_store, "read_admission",
                        lambda cid: {"session_id": "fs-1"})
    monkeypatch.setattr(endpoints.follow_up_admission_store, "read_terminal",
                        lambda cid: {"response_body": {"result": "accepted"}})
    with pytest.raises(FeedbackSessionError) as exc:
        endpoints._reconcile_promoted_from_admission(Cmd())
    assert exc.value.code == "recovery_verification_required"


class _FrozenSession:
    schema_version = "feedback_session.v2"
    status = "frozen"
    follow_up_stage = "frozen"
    run_id = None
    version = 10
    updated_at = 0

    def model_dump(self, **_kwargs):
        return {}

    def model_validate(self, _data):
        return self


def test_mark_promoted_restores_session_from_store_without_hydrate(monkeypatch):
    """重启后内存为空、客户端也未先 hydrate 时，对账必须自行回源恢复。"""
    manager = endpoints.feedback_session_manager
    restored = _FrozenSession()
    monkeypatch.setattr(manager, "_sessions", {})
    monkeypatch.setattr(manager, "_restore_session", lambda sid: restored)
    monkeypatch.setattr(manager, "_persist_session", lambda *a, **k: None)
    result = manager.mark_promoted("fs-restart", "cmd-restart", "inv-restart")
    assert result.status == "promoted_to_analysis"
    assert result.follow_up_stage == "promoted"
    assert result.run_id == "inv-restart"
    assert result.version == 11
