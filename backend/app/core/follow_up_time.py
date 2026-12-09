"""连续分析时间事实的纯领域规则。

边界：
- 当前时间与已发生事件是事实；操作者必须确认每个事件的来源消息与原文片段。
- AI 提议只能映射为操作者已确认的事件，不能自行落库。
- 执行报告的毫秒时间必须与操作者时间事实一致；不一致即拒绝冻结。
"""

from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from app.domain.feedback import (
    ExecutionModel,
    FeedbackSessionModel,
    OperatorTimeEventModel,
)


class TimeFactError(Exception):
    def __init__(self, message: str, code: str = "time_fact_conflict", status_code: int = 409):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


def local_date_of(epoch_seconds: int, timezone_offset_minutes: int) -> date:
    if type(epoch_seconds) is not int or type(timezone_offset_minutes) is not int:
        raise TimeFactError("时间与偏移必须是整数秒/分钟", "validation_failed", 422)
    tz = timezone(timedelta(minutes=timezone_offset_minutes))
    return datetime.fromtimestamp(epoch_seconds, tz=tz).date()


def parse_local_date(value: str) -> date:
    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise TimeFactError("当地日期格式必须为 YYYY-MM-DD", "validation_failed", 422) from exc


def _operator_sources(session: FeedbackSessionModel) -> Dict[str, str]:
    return {message.message_id: message.text
            for message in session.messages if message.role == "operator"}


def _event_time(event: OperatorTimeEventModel) -> Optional[int]:
    """把事件归一到 UTC 秒；day/unknown 不参与执行报告逐秒比对。"""
    if event.precision != "second":
        return None
    return event.occurred_at


def validate_time_events(session: FeedbackSessionModel,
                         events: List[OperatorTimeEventModel],
                         execution_report: Optional[ExecutionModel],
                         now_seconds: int) -> None:
    sources = _operator_sources(session)
    for event in events:
        if event.origin == "prior_execution":
            # 第三步入口区确认实际执行时没有操作者消息；原文来自同一次执行确认。
            text = execution_report.actual_description if execution_report is not None else None
            if text is None or event.source_text not in text:
                raise TimeFactError("复诊执行时间必须引用同一次执行确认的原文", "validation_failed", 422)
        else:
            text = sources.get(event.source_message_id)
            if text is None or event.source_text not in text:
                raise TimeFactError("时间事实必须引用本会话操作者原话的精确片段", "validation_failed", 422)
        if event.occurred_at is not None and event.confirmed_at < event.occurred_at:
            raise TimeFactError("事件发生时间不得晚于确认时间", "time_fact_conflict")
        if event.occurred_at is not None and event.occurred_at > now_seconds:
            raise TimeFactError("已发生事件不得位于未来", "time_fact_conflict")
        if event.local_date is not None:
            local = parse_local_date(event.local_date)
            today = local_date_of(now_seconds, event.timezone_offset_minutes)
            if local > today:
                raise TimeFactError("已发生日期不得晚于操作者当地今天", "time_fact_conflict")
            if event.kind == "next_dose_planned" and local < today:
                raise TimeFactError("下次计划服用不得位于过去", "time_fact_conflict")

    starts = [event for event in events if event.kind == "execution_started"]
    stops = [event for event in events if event.kind in ("execution_stopped", "execution_interrupted")]
    # 中止必须先有开始；一条停止记录的当地/精确时间不得早于最早开始。
    for stop in stops:
        if not starts:
            raise TimeFactError("停止或中止必须有更早的开始事实", "time_fact_conflict")
        start_seconds = [_event_time(value) for value in starts if _event_time(value) is not None]
        stop_seconds = _event_time(stop)
        if stop_seconds is not None and start_seconds and stop_seconds < min(start_seconds):
            raise TimeFactError("停止或中止不得早于开始", "time_fact_conflict")
        start_dates = [parse_local_date(value.local_date) for value in starts if value.local_date]
        if stop.local_date and start_dates and parse_local_date(stop.local_date) < min(start_dates):
            raise TimeFactError("停止或中止日期不得早于开始", "time_fact_conflict")

    # 操作者未实际执行时不得同时给执行开始/结束。
    if execution_report is None:
        return
    prior = execution_report.execution_origin == "prior_execution"
    actual = [event for event in events if event.kind in
              ("execution_started", "execution_stopped", "execution_interrupted")]
    if execution_report.state in ("not_executed", "not_reported", "unknown") and actual:
        raise TimeFactError("未执行或未报告状态不得携带执行时间事实", "time_fact_conflict")
    if prior:
        # 复诊入口允许“记不清具体时间”；执行状态由操作者明确选择，不因缺时间被改写。
        if execution_report.state != "not_executed":
            precise_starts = [value for value in starts if _event_time(value) is not None]
            precise_stops = [value for value in stops if _event_time(value) is not None]
            if execution_report.started_at is not None:
                if not precise_starts:
                    raise TimeFactError("执行报告的开始时间缺少对应的执行时间事实", "time_fact_conflict")
                if execution_report.started_at // 1000 != min(value.occurred_at for value in precise_starts):
                    raise TimeFactError("执行报告开始时间与操作者事实不一致", "time_fact_conflict")
            if execution_report.stopped_at is not None:
                if not precise_stops:
                    raise TimeFactError("执行报告的结束时间缺少对应的执行时间事实", "time_fact_conflict")
                if execution_report.stopped_at // 1000 != max(value.occurred_at for value in precise_stops):
                    raise TimeFactError("执行报告结束时间与操作者事实不一致", "time_fact_conflict")
        return
    if execution_report.state != "not_executed":
        if execution_report.state in ("executed", "partially_executed", "changed") and not starts:
            raise TimeFactError("已执行状态必须由操作者开始事实支持", "time_fact_conflict")
    if execution_report.state == "executed" and not stops:
        raise TimeFactError("完整执行必须由操作者结束或中止事实支持", "time_fact_conflict")

    precise_starts = [value for value in starts if _event_time(value) is not None]
    precise_stops = [value for value in stops if _event_time(value) is not None]
    if execution_report.started_at is not None:
        if not precise_starts:
            raise TimeFactError("执行报告的开始时间缺少秒级操作者事实", "time_fact_conflict")
        if execution_report.started_at // 1000 != min(value.occurred_at for value in precise_starts):
            raise TimeFactError("执行报告开始时间与操作者事实不一致", "time_fact_conflict")
    if execution_report.stopped_at is not None:
        if not precise_stops:
            raise TimeFactError("执行报告的结束时间缺少秒级操作者事实", "time_fact_conflict")
        if execution_report.stopped_at // 1000 != max(value.occurred_at for value in precise_stops):
            raise TimeFactError("执行报告结束时间与操作者事实不一致", "time_fact_conflict")


def project_execution_times(events: List[OperatorTimeEventModel]) -> Dict[str, Optional[int]]:
    """由操作者事实投影执行报告的毫秒字段；day/unknown 不伪造具体时刻。"""
    precise_starts = [event.occurred_at * 1000 for event in events
                      if event.kind == "execution_started" and event.precision == "second"]
    precise_stops = [event.occurred_at * 1000 for event in events
                     if event.kind in ("execution_stopped", "execution_interrupted")
                     and event.precision == "second"]
    return {
        "started_at": min(precise_starts) if precise_starts else None,
        "stopped_at": max(precise_stops) if precise_stops else None,
    }
