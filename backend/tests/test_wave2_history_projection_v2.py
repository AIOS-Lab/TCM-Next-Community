"""U2 HTTP and projection contracts. Fixture model output is not live-model evidence."""
import copy
import uuid
import pytest
from test_adapter_episode_history_summary import archived_scope, client, archive
from app.core.episode_history_service import EpisodeHistoryService
from app.storage.fact_ledger_store import fact_ledger_store
from app.storage.profile_store import operator_profile_store

def capture():
    return {"capture_schema": "tcm_intake_capture.v1",
        "step1_intake": {"profile_snapshot": {"name": "历史姓名"}, "entry": None,
                         "chief_complaint": "咳嗽", "safety_screen": {"allergies": {"state": "unknown"}},
                         "time_process": {"original_text": "三天"}},
        "capture_current": [{"key": "test." + state, "state": state, "value": None,
                             "source": {"kind": "operator"}} for state in ("observed", "denied", "unknown", "unobserved")],
        "capture_history": []}

def test_h01_h02_h03_complete_history_http(client, archived_scope):
    pid, eid = archived_scope
    frozen = capture()
    inference = {"prescription_name": "参考方", "herbs": [{"name": "大枣", "processing": "掰开",
        "dose_gram": None, "dose_original": "十二枚", "conversion": {"status": "preserved_raw"},
        "role": "佐", "decoction_method": "同煎"}], "dose_rationale": "按证",
        "derivation": {"source": "经典"}, "knowledge_refs": ["原典"], "cpm_alternatives": [{"product_name": "参考药"}]}
    review = {"band": "green", "decision": "pass", "opinion": "审验", "classical_note": "经典",
        "modern_note": "现代", "objections": [], "unresolved_conflicts": [], "challenge_reply": {"text": "答复"}}
    archive(pid, eid, capture=frozen, inference=inference, review=review)
    response = client.get(f"/api/v1/profiles/{pid}/episodes/{eid}/history-summary")
    assert response.status_code == 200, response.text
    entry = response.json()["entries"][0]
    assert response.json()["schema_version"] == "episode_history_summary.v2"
    assert entry["first_visit_snapshot"] == {"step1_intake": frozen["step1_intake"],
        "intake_capture": {"current": frozen["capture_current"], "history": []}}
    assert entry["full_inference"] == inference
    assert entry["full_review"] == review
    assert entry["follow_up_snapshot"] is None

@pytest.mark.parametrize("missing", ["step1_intake", "capture_current", "capture_history"])
def test_h04_incomplete_new_contract_is_409(client, archived_scope, missing):
    pid, eid = archived_scope
    frozen = capture()
    del frozen[missing]
    archive(pid, eid, capture=frozen)
    response = client.get(f"/api/v1/profiles/{pid}/episodes/{eid}/history-summary")
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "history_projection_incomplete"

def test_complete_history_does_not_truncate(client, archived_scope):
    pid, eid = archived_scope
    archive(pid, eid, capture=capture())
    archive(pid, eid, encounter_type="follow_up")
    archive(pid, eid, encounter_type="follow_up")
    summary = EpisodeHistoryService(history_refs_max=1).get_history_summary(pid, eid)
    assert len(summary["entries"]) == 3 and summary["truncated"] is False
    data = client.get(f"/api/v1/profiles/{pid}/episodes/{eid}/history-summary").json()
    assert [entry["round_index"] for entry in data["entries"]] == [0, 1, 2]


def test_followup_session_snapshot_projection():
    """L1: real projection, isolated public Store contract; no real session persistence claim."""
    from types import SimpleNamespace
    from app.core.follow_up_engine import round_history_projection
    class Session:
        workflow_id = "w1"
        source_episode_id = target_episode_id = "e"
        created_at = 2
        round_index = 1
        def model_dump(self, **kwargs):
            return {"execution_report": {"state": "not_used"},
                    "collection_answers": [{"question_id": "fixed.舌象", "fact_status": "unknown"}],
                    "last_surface": {"questions": []}}
    class Profiles:
        def read_round_index(self, *args):
            return None
        def write_round_index(self, p, e, rows):
            return {"rounds": rows}
    summary = {"entries": [{"workflow_id": "w0", "encounter_type": "first_visit", "created_at": 1},
                            {"workflow_id": "w1", "encounter_type": "follow_up", "created_at": 2}], "truncated": False}
    result = round_history_projection("p", "e", summary, Profiles(),
        SimpleNamespace(list_by_profile=lambda p: [SimpleNamespace(session=Session())]))
    snapshot = result["entries"][1]["follow_up_snapshot"]
    assert snapshot == {"execution_report": {"state": "not_used"},
        "collection_answers": [{"question_id": "fixed.舌象", "fact_status": "unknown"}],
        "fixed_facts": [{"question_id": "fixed.舌象", "fact_status": "unknown"}],
        "last_surface": {"questions": []}}
    assert result["entries"][0]["follow_up_snapshot"] is None
