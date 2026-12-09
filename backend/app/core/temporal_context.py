"""Offline solar longitude using Astronomy Engine 2.1.19 (MIT).

The local business date selects the calendar day, while the UTC crossing
instant determines when each 15-degree interval starts.
"""

from bisect import bisect_right
from datetime import datetime, timedelta, timezone
from functools import lru_cache

from tzlocal import get_localzone

_TERMS = (
    "小寒", "大寒", "立春", "雨水", "惊蛰", "春分", "清明", "谷雨",
    "立夏", "小满", "芒种", "夏至", "小暑", "大暑", "立秋", "处暑",
    "白露", "秋分", "寒露", "霜降", "立冬", "小雪", "大雪", "冬至",
)
_SEASON_STARTS = ((2, "春"), (8, "夏"), (13, "长夏"), (14, "秋"), (20, "冬"))


class TemporalContextError(ValueError):
    def __init__(self, code, message, status_code=503):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


def _local_now():
    return datetime.now(get_localzone())


@lru_cache(maxsize=12)
def _crossings(year):
    try:
        from astronomy import SearchSunLongitude, Time
        results = []
        for index, term in enumerate(_TERMS):
            month = index // 2 + 1
            start = datetime(year, month, 1, tzinfo=timezone.utc) + timedelta(days=12 * (index % 2))
            found = SearchSunLongitude((285 + 15 * index) % 360, Time.Parse(start.strftime("%Y-%m-%d")), 18)
            if found is None:
                raise ValueError("Solar longitude crossing unavailable")
            results.append((found.Utc().replace(tzinfo=timezone.utc, microsecond=0), term))
        return tuple(results)
    except ImportError:
        return _crossings_pure_python(year)


def _solar_longitude_deg(jd: float) -> float:
    import math
    t = (jd - 2451545.0) / 36525.0
    l0 = (280.46646 + 36000.76983 * t + 0.0003032 * t * t) % 360.0
    m = math.radians((357.52911 + 35999.05029 * t - 0.0001537 * t * t) % 360.0)
    c = (
        (1.914602 - 0.004817 * t - 0.000014 * t * t) * math.sin(m)
        + (0.019993 - 0.000101 * t) * math.sin(2 * m)
        + 0.000289 * math.sin(3 * m)
    )
    omega = math.radians(125.04 - 1934.136 * t)
    return (l0 + c - 0.00569 - 0.00478 * math.sin(omega)) % 360.0


def _crossings_pure_python(year):
    epoch = datetime(2000, 1, 1, 12, 0, tzinfo=timezone.utc)
    results = []
    for index, term in enumerate(_TERMS):
        target = (285 + 15 * index) % 360
        month = index // 2 + 1
        approx = datetime(year, month, 5 + 15 * (index % 2), 12, 0, tzinfo=timezone.utc)
        jd = 2451545.0 + (approx - epoch).total_seconds() / 86400.0
        for _ in range(12):
            diff = (target - _solar_longitude_deg(jd) + 180.0) % 360.0 - 180.0
            jd += diff / 0.9856474
            if abs(diff) < 1e-6:
                break
        dt = (epoch + timedelta(days=jd - 2451545.0)).replace(microsecond=0)
        results.append((dt, term))
    return tuple(results)


def normalize_temporal_override(raw):
    if raw is None:
        return None
    if isinstance(raw, dict):
        mode, value = raw.get("mode"), raw.get("value")
        if mode == "unrestricted" and set(raw) == {"mode"}:
            return {"mode": mode}
        if set(raw) == {"mode", "value"} and (
            (mode == "solar_term" and value in _TERMS)
            or (mode == "season" and any(value == season for _, season in _SEASON_STARTS))
        ):
            return {"mode": mode, "value": value}
    raise TemporalContextError("invalid_temporal_override", "研习时令选项无效", 422)


def _season(term):
    index = _TERMS.index(term)
    starts = [start for start, _ in _SEASON_STARTS]
    pos = bisect_right(starts, index) - 1
    start, season = _SEASON_STARTS[pos]
    count = (starts[(pos + 1) % len(starts)] - start) % len(_TERMS)
    offset = (index - start) % len(_TERMS)
    phase = ("初", "仲", "末")[min(2, 3 * offset // count)]
    if season == "冬" and index >= 20 and index < 23:
        phase = "初"
    return season, phase


def build_temporal_context(raw_override=None, *, now=None):
    override = normalize_temporal_override(raw_override)
    try:
        local = _local_now() if now is None else now
        zone = local.tzinfo
        zone_name = zone.key
        if local.utcoffset() is None or not zone_name:
            raise ValueError("Missing local IANA time zone")
    except (ValueError, TypeError, OverflowError, OSError, AttributeError, KeyError) as exc:
        raise TemporalContextError("local_time_unavailable", "本机日期或时区不可用") from exc
    if not 1900 <= local.year <= 2100:
        raise TemporalContextError("solar_terms_unavailable", "节气日期超出可用范围")
    try:
        utc = local.astimezone(timezone.utc)
        terms = _crossings(local.year - 1)[-1:] + _crossings(local.year) + _crossings(local.year + 1)[:1]
        position = bisect_right([moment for moment, _ in terms], utc)
        current_at, current_term = terms[position - 1]
        next_at, next_term = terms[position]
    except (ImportError, ValueError, IndexError, OverflowError) as exc:
        raise TemporalContextError("solar_terms_unavailable", "无法取得节气交节时刻") from exc

    season, phase = _season(current_term)
    if override:
        if override["mode"] == "solar_term":
            current_term = override["value"]
            season, phase = _season(current_term)
        elif override["mode"] == "season":
            current_term, season, phase = None, override["value"], None
        else:
            current_term, season, phase = None, None, None
    return {
        "local_date": local.date().isoformat(),
        "timezone": zone_name,
        "solar_term": current_term,
        "solar_term_at": current_at.astimezone(zone).isoformat(),
        "next_solar_term": next_term,
        "next_solar_term_at": next_at.astimezone(zone).isoformat(),
        "days_to_next_solar_term": (next_at.astimezone(zone).date() - local.date()).days,
        "season": season,
        "season_phase": phase,
        "manual_override": override is not None,
        "override": override,
        "wuyun_liuqi": None,
    }
