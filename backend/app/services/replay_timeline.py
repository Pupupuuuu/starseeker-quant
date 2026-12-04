from __future__ import annotations

from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from datetime import datetime, time
from typing import Literal


MinutePeriod = Literal["1min", "5min", "15min", "30min", "60min"]
CalendarPeriod = Literal["weekly", "monthly"]
ReplayPeriod = Literal["daily", CalendarPeriod, MinutePeriod]
CALENDAR_PERIODS: tuple[CalendarPeriod, ...] = ("weekly", "monthly")
MINUTE_PERIODS: tuple[MinutePeriod, ...] = ("1min", "5min", "15min", "30min", "60min")
PERIODS: tuple[ReplayPeriod, ...] = ("daily", *MINUTE_PERIODS)
ReplayPhase = Literal["open", "close"]

_SESSIONS = ((time(9, 30), time(11, 30)), (time(13), time(15)))
_MARKET_OPEN = "09:30:00"
_MARKET_CLOSE = "15:00:00"
_MORNING_CLOSE = "11:30:00"
_VENDOR_MORNING_CLOSE = "12:00:00"
_PRICE_INDICATORS = (
    "macd_dif", "macd_dea", "macd_hist",
    "rsi_6", "rsi_14", "rsi_24", "kdj_k", "kdj_d", "kdj_j",
)
_VOLUME_INDICATORS = ("volume_ma5", "volume_ma10")
_INDICATOR_DEFAULTS = dict.fromkeys((
    *_PRICE_INDICATORS, *(f"{key}_shares" for key in _VOLUME_INDICATORS),
))


def _clock(minute: int) -> str:
    hour, minute = divmod(minute, 60)
    return time(hour, minute).isoformat()


_PERIOD_BOUNDS = {
    period: tuple(
        (_clock(minute), _clock(minute + size))
        for start, end in _SESSIONS
        for minute in range(start.hour * 60 + start.minute, end.hour * 60 + end.minute, size)
    )
    for period, size in zip(MINUTE_PERIODS[:-1], (1, 5, 15, 30), strict=True)
}
_PERIOD_BOUNDS["60min"] = (
    (_MARKET_OPEN, "10:00:00"), ("10:00:00", "11:00:00"), ("11:00:00", _MORNING_CLOSE),
    ("13:00:00", "14:00:00"), ("14:00:00", _MARKET_CLOSE),
)
_PERIOD_BOUNDS["daily"] = ((_MARKET_OPEN, _MARKET_CLOSE),)
_PERIOD_CLOSES = {period: tuple(end for _, end in bounds) for period, bounds in _PERIOD_BOUNDS.items()}


def event_key(timestamp: str, phase: ReplayPhase) -> tuple[str, int]:
    return timestamp, 0 if phase == "close" else 1


@dataclass(frozen=True)
class ReplayEvent:
    timestamp: str
    phase: ReplayPhase
    price: float
    periods: tuple[ReplayPeriod, ...]
    high: float | None = None
    low: float | None = None
    bar_open: float | None = None

    @property
    def key(self) -> tuple[str, int]:
        return event_key(self.timestamp, self.phase)


@dataclass(frozen=True)
class MinuteSession:
    opening_snapshot: dict | None
    rows: list[dict]


def _iso_timestamp(timestamp: str | datetime) -> str:
    return timestamp.isoformat() if isinstance(timestamp, datetime) else timestamp


def _chart_clock(period: ReplayPeriod, close: str) -> str:
    return _VENDOR_MORNING_CLOSE if period == "60min" and close == _MORNING_CLOSE else close


def chart_close_timestamp(period: MinutePeriod, label: str) -> str:
    # 源 K 线标签用于图表和分页，揭晓时点以实际交易时钟为准。
    if period == "60min" and label[11:] == _VENDOR_MORNING_CLOSE:
        return label[:11] + _MORNING_CLOSE
    return label


def timeline_periods(interval: MinutePeriod) -> tuple[ReplayPeriod, ...]:
    return ("daily", *MINUTE_PERIODS[MINUTE_PERIODS.index(interval):])


def prepare_minute_session(
    minute_rows: list[dict], day: str | None = None, *, interval: MinutePeriod = "1min",
) -> MinuteSession:
    clocks = tuple(_chart_clock(interval, close) for close in _PERIOD_CLOSES[interval])
    if len(minute_rows) < len(clocks):
        return MinuteSession(None, [])

    rows_by_timestamp = {}
    for row in minute_rows:
        timestamp = row.get("timestamp")
        if not isinstance(timestamp, (str, datetime)):
            return MinuteSession(None, [])
        rows_by_timestamp[_iso_timestamp(timestamp)] = row

    if day is None:
        day = next(iter(rows_by_timestamp))[:10]
    # 09:30 是可选的开盘快照，完整盘中行情按各根 K 线的收盘标签校验。
    opening = rows_by_timestamp.get(f"{day}T{_MARKET_OPEN}") if interval == "1min" else None
    timestamps = [f"{day}T{clock}" for clock in clocks]
    if len(minute_rows) != len(timestamps) + int(opening is not None) or any(
        timestamp not in rows_by_timestamp for timestamp in timestamps
    ):
        return MinuteSession(None, [])
    return MinuteSession(opening, [rows_by_timestamp[timestamp] for timestamp in timestamps])


def has_minute_session(minute_rows: list[dict], *, interval: MinutePeriod = "1min", day: str | None = None) -> bool:
    return bool(prepare_minute_session(minute_rows, day, interval=interval).rows)


_PERIOD_EVENT_KEYS = {
    period: tuple(
        event_key(clock, phase)
        for start, end in bounds
        for clock, phase in ((start, "open"), (end, "close"))
    )
    for period, bounds in _PERIOD_BOUNDS.items()
}
_EVENT_PERIODS = {
    key: tuple(period for period in PERIODS if key in _PERIOD_EVENT_KEYS[period])
    for key in _PERIOD_EVENT_KEYS["1min"]
}


def day_events(
    daily_row: dict, minute_rows: list[dict], *, interval: MinutePeriod = "1min",
    minute_session: MinuteSession | None = None,
) -> list[ReplayEvent]:
    day = str(daily_row["date"])
    session = minute_session or prepare_minute_session(minute_rows, day, interval=interval)
    if not session.rows:
        return [
            ReplayEvent(f"{day}T{_MARKET_OPEN}", "open", float(daily_row["open"]), ("daily",)),
            ReplayEvent(f"{day}T{_MARKET_CLOSE}", "close", float(daily_row["close"]), ("daily",),
                        daily_row.get("high"), daily_row.get("low")),
        ]

    opening_snapshot, rows = session.opening_snapshot, session.rows
    opening_price = (opening_snapshot if opening_snapshot is not None else rows[0])["open"]
    available = timeline_periods(interval)
    events = []
    for index, ((start, end), row) in enumerate(zip(_PERIOD_BOUNDS[interval], rows, strict=True)):
        opening = tuple(period for period in _EVENT_PERIODS[event_key(start, "open")] if period in available)
        closing = tuple(period for period in _EVENT_PERIODS[event_key(end, "close")] if period in available)
        open_price = opening_price if index == 0 else row["open"]
        events.append(ReplayEvent(f"{day}T{start}", "open", float(open_price), opening))
        events.append(ReplayEvent(f"{day}T{end}", "close", float(row["close"]), closing,
                                  row.get("high"), row.get("low"), float(row["open"])))
    return events


def trading_seconds_between(current: ReplayEvent, next: ReplayEvent) -> int:
    return _trading_seconds(current.timestamp, next.timestamp)


def next_period_delays(timestamp: str, phase: ReplayPhase, periods: list[ReplayPeriod]) -> dict[ReplayPeriod, int]:
    key = event_key(timestamp[11:], phase)
    delays = {}
    for period in periods:
        if period in CALENDAR_PERIODS:
            continue
        keys = _PERIOD_EVENT_KEYS[period]
        position = bisect_right(keys, key)
        # 收盘到下一交易日开盘之间没有模拟交易时长。
        delays[period] = _trading_seconds(timestamp, timestamp[:11] + keys[position][0]) if position < len(keys) else 0
    return delays


def _trading_seconds(start_time: str, end_time: str) -> int:
    start = datetime.fromisoformat(start_time)
    end = datetime.fromisoformat(end_time)
    if start.date() != end.date() or start >= end:
        return 0

    seconds = 0
    for session_start, session_end in _SESSIONS:
        left = max(start, datetime.combine(start.date(), session_start))
        right = min(end, datetime.combine(start.date(), session_end))
        seconds += max(0, int((right - left).total_seconds()))
    return seconds


def trade_bar_date(timestamp: str, phase: ReplayPhase, period: ReplayPeriod) -> str:
    if period == "daily" or period in CALENDAR_PERIODS:
        return timestamp[:10]

    closes = _PERIOD_CLOSES[period]
    clock = timestamp[11:]
    # 同时刻的收盘归入刚结束的 K 线，开盘归入下一根。
    index = bisect_right(closes, clock) if phase == "open" else bisect_left(closes, clock)
    return timestamp[:11] + _chart_clock(period, closes[index])


def chart_minute_bar(row: dict) -> dict:
    bar = {
        "date": _iso_timestamp(row["timestamp"]),
        "open": float(row["open"]),
        "high": float(row["high"]),
        "low": float(row["low"]),
        "close": float(row["close"]),
        "volume_shares": float(row["volume"]) * 100,
        "amount_cny": float(row["amount"]),
        **{key: row.get(key) for key in _PRICE_INDICATORS},
    }
    for key in _VOLUME_INDICATORS:
        volume = row.get(key)
        bar[f"{key}_shares"] = None if volume is None else float(volume) * 100
    return bar


def _aggregate_bar(
    label: str,
    open_price: float,
    close_price: float,
    closed_minutes: list[dict],
    opening_snapshot: dict | None,
) -> dict:
    # 开盘快照的价格计入开盘和极值，成交在首分钟收盘后一起显示。
    turnover_rows = closed_minutes if opening_snapshot is None else [opening_snapshot, *closed_minutes]
    return chart_minute_bar({
        "timestamp": label,
        "open": open_price,
        "high": max(open_price, close_price, max(float(row["high"]) for row in closed_minutes)),
        "low": min(open_price, close_price, min(float(row["low"]) for row in closed_minutes)),
        "close": close_price,
        "volume": sum(float(row["volume"]) for row in turnover_rows),
        "amount": sum(float(row["amount"]) for row in turnover_rows),
    })


def first_minute_bar(snapshot: dict, minute: dict) -> dict:
    bar = _aggregate_bar(_iso_timestamp(minute["timestamp"]), float(snapshot["open"]), float(minute["close"]),
                         [minute], snapshot)
    # 源指标已纳入开盘快照，收盘后可直接使用。
    return {**chart_minute_bar(minute), **{key: bar[key] for key in (
        "open", "high", "low", "close", "volume_shares", "amount_cny",
    )}}


def project_day(
    period: ReplayPeriod,
    daily_row: dict,
    minute_rows: list[dict],
    through: ReplayEvent,
    *,
    interval: MinutePeriod = "1min",
    minute_session: MinuteSession | None = None,
) -> tuple[list[dict], dict | None, dict | None]:
    day = str(daily_row["date"])
    through_key = through.key
    if period != "daily" and period not in timeline_periods(interval):
        return [], None, None
    session = minute_session or prepare_minute_session(minute_rows, day, interval=interval)
    if not session.rows:
        if period != "daily" or through_key < event_key(f"{day}T{_MARKET_OPEN}", "open"):
            return [], None, None
        if through_key >= event_key(f"{day}T{_MARKET_CLOSE}", "close"):
            return [{**_INDICATOR_DEFAULTS, **daily_row, "date": day}], None, None
        return [], None, {"date": day, "price": float(daily_row["open"])}

    opening_snapshot, minutes = session.opening_snapshot, session.rows
    closes = _PERIOD_CLOSES[interval]
    closed_bars = []
    start = 0
    for start_clock, end_clock in _PERIOD_BOUNDS[period]:
        start_timestamp = f"{day}T{start_clock}"
        if through_key < event_key(start_timestamp, "open"):
            break

        stop = bisect_right(closes, end_clock, start)
        end_timestamp = f"{day}T{end_clock}"
        label = day if period == "daily" else f"{day}T{_chart_clock(period, end_clock)}"
        snapshot = opening_snapshot if start == 0 else None
        open_price = float((snapshot if snapshot is not None else minutes[start])["open"])
        if through_key >= event_key(end_timestamp, "close"):
            if period == interval:
                closed_bars.append(first_minute_bar(snapshot, minutes[start]) if snapshot is not None
                                   else chart_minute_bar(minutes[start]))
            else:
                closed_bars.append(_aggregate_bar(
                    label, open_price, float(minutes[stop - 1]["close"]), minutes[start:stop], snapshot,
                ))
            start = stop
            continue

        # 只聚合已收盘的源 K 线，未收盘时仅纳入当前开盘报价。
        visible_stop = bisect_right(closes, through.timestamp[11:], start, stop)
        if visible_stop == start:
            return closed_bars, None, {"date": label, "price": through.price}
        forming = _aggregate_bar(label, open_price, through.price, minutes[start:visible_stop], snapshot)
        return closed_bars, forming, None

    return closed_bars, None, None
