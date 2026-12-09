import time
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from app.core.follow_up_time import TimeFactError, local_date_of, project_execution_times, validate_time_events
from app.domain.feedback import ExecutionModel, MessageModel, OperatorTimeEventModel


def _session(text="11月16日20点开始，17日12点服完"):
    return SimpleNamespace(messages=[MessageModel(message_id="m1", role="operator", text=text, recorded_at=1)])


def _event(kind, at, *, precision="second", local=None, offset=480, text="11月16日20点开始，17日12点服完"):
    payload = dict(event_id=f"evt_{kind}", kind=kind, occurred_at=at, local_date=local,
                   timezone_offset_minutes=offset, precision=precision, source_text=text,
                   source_message_id="m1", normalization="operator_exact",
                   confirmed_at=int(time.time()) + 3600, confirmed_by="operator")
    return OperatorTimeEventModel.model_validate(payload)


def test_local_date_uses_operator_offset_not_server_timezone():
    # 同一 UTC 秒在 +8 与 -5 的当地日历日不同，必须按操作者偏移换算。
    epoch = int(datetime(2026, 11, 16, 2, 0, tzinfo=timezone.utc).timestamp())
    assert local_date_of(epoch, 480).isoformat() == "2026-11-16"
    assert local_date_of(epoch, -300).isoformat() == "2026-11-15"


def test_projection_is_milliseconds_while_fact_is_seconds():
    events = [_event("execution_started", 1794907200), _event("execution_stopped", 1794960000)]
    projected = project_execution_times(events)
    assert projected == {"started_at": 1794907200 * 1000, "stopped_at": 1794960000 * 1000}


def test_execution_report_seconds_must_match_operator_facts_cardinally():
    session = _session()
    events = [_event("execution_started", 1794907200), _event("execution_stopped", 1794960000)]
    report = ExecutionModel(state="executed", actual_description="服完", reported_at=int(time.time()) * 1000,
                            started_at=1794907200 * 1000, stopped_at=(1794960000 + 60) * 1000)
    with pytest.raises(TimeFactError) as exc:
        validate_time_events(session, events, report, int(time.time()))
    assert exc.value.code == "time_fact_conflict"


def test_unexecuted_state_cannot_carry_execution_events():
    session = _session("没有服药")
    events = [_event("execution_started", 1794907200, text="没有服药")]
    report = ExecutionModel(state="not_executed", actual_description="没有服药", reported_at=int(time.time()) * 1000,
                            started_at=None, stopped_at=None)
    with pytest.raises(TimeFactError) as exc:
        validate_time_events(session, events, report, int(time.time()))
    assert exc.value.code == "time_fact_conflict"


def test_source_snippet_must_be_exact_operator_text():
    session = _session("11月16日20点开始")
    event = _event("execution_started", 1794907200, text="不是原话")
    with pytest.raises(TimeFactError) as exc:
        validate_time_events(session, [event], None, int(time.time()))
    assert exc.value.code == "validation_failed"
