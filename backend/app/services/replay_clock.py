from __future__ import annotations

from datetime import date, datetime, time, timedelta

from app.services.replay_timeline import CALENDAR_PERIODS, CalendarPeriod, ReplayPhase, event_key


ReplayClock = tuple[datetime, ReplayPhase]


def _key(clock: ReplayClock) -> tuple[str, int]:
    return event_key(clock[0].isoformat(), clock[1])


def bounded_clock(current: ReplayClock, through: str | None, phase: ReplayPhase) -> ReplayClock:
    if through is None:
        return current
    timestamp = datetime.fromisoformat(through)
    if timestamp.tzinfo is not None:
        raise ValueError("盲测时间须使用本地时间")
    if len(through) == 10:
        timestamp = datetime.combine(timestamp.date(), time(9, 30) if phase == "open" else time(15))
    return min(current, (timestamp, phase), key=_key)


def calendar_key(day: str, period: CalendarPeriod) -> tuple[int, int]:
    trading_date = date.fromisoformat(day)
    if period == "weekly":
        year, week, _ = trading_date.isocalendar()
        return year, week
    return trading_date.year, trading_date.month


def _last_calendar_session(dates: tuple[str, ...], index: int, period: CalendarPeriod) -> bool:
    current = dates[index]
    bucket = calendar_key(current, period)
    if index + 1 < len(dates):
        return calendar_key(dates[index + 1], period) != bucket
    following = date.fromisoformat(current) + timedelta(days=1)
    while following.weekday() >= 5:
        following += timedelta(days=1)
    return calendar_key(following.isoformat(), period) != bucket


def calendar_decisions(
    dates: tuple[str, ...], index: int, clock: ReplayClock,
) -> tuple[CalendarPeriod, ...]:
    timestamp, phase = clock
    if timestamp.time() != (time(9, 30) if phase == "open" else time(15)):
        return ()
    if phase == "close":
        return tuple(period for period in CALENDAR_PERIODS if _last_calendar_session(dates, index, period))
    return tuple(
        period for period in CALENDAR_PERIODS
        if index == 0 or calendar_key(dates[index], period) != calendar_key(dates[index - 1], period)
    )
