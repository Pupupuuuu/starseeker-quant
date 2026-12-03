from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import OrderedDict
from dataclasses import dataclass
from datetime import date, datetime, time
from hashlib import sha256
from itertools import groupby
from pathlib import Path
from secrets import token_bytes
from threading import Lock
from typing import Any

import duckdb

from app.core.config import intraday_data_path, market_database_path
from app.services.derived_detail_service import (
    _MINUTE_COLUMNS, _Minute, _calendar_snapshot, _empty_time_sharing, _minute_observations,
    _read_market, _session_rows,
)
from app.services.detail_indicators import add_detail_indicators
from app.services.detail_snapshot import DetailSnapshot, _snapshot
from app.services.intraday_service import IntradayDataUnavailableError, _legacy_item
from app.services.market_source import _has_table, imported_minute_version
from app.services.market_synthesis import _bucket_start
from app.services.moving_average_service import _moving_average_rows
from app.services.replay_clock import ReplayClock, _key, _last_calendar_session
from app.services.replay_market import ReplayMarketDay
from app.services.replay_timeline import CalendarPeriod, ReplayEvent, event_key


def _aggregate(rows: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "date": rows[-1]["date"],
        "bucket_first_date": rows[0]["date"],
        "open": rows[0]["open"],
        "high": max(row["high"] for row in rows),
        "low": min(row["low"] for row in rows),
        "close": rows[-1]["close"],
        "volume_shares": sum(row["volume_shares"] for row in rows),
        "amount_cny": sum(row["amount_cny"] for row in rows),
    }


def _calendar_projection(
    snapshot: DetailSnapshot, index: int, event: ReplayEvent, day: ReplayMarketDay,
    period: CalendarPeriod, clock: ReplayClock, stored_snapshot: DetailSnapshot,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None, dict[str, Any] | None]:
    cutoff = _key(clock)
    trade_day = day.row["date"]
    day_open = event_key(f"{trade_day}T09:30:00", "open")
    day_close = event_key(f"{trade_day}T15:00:00", "close")
    current_bucket = _bucket_start(date.fromisoformat(trade_day), period)
    last_session = _last_calendar_session(snapshot.dates, index, period)

    closed = [*snapshot.rows[:index]]
    if cutoff >= day_close:
        closed.append(day.row)
    buckets = {
        bucket: list(rows)
        for bucket, rows in groupby(closed, key=lambda row: _bucket_start(date.fromisoformat(row["date"]), period))
    }
    forming = opening = None
    if cutoff < day_close or not last_session:
        current_rows = buckets.pop(current_bucket, [])
        if day_open <= cutoff < day_close:
            current = day.projection("daily", event)
            if current["forming"] is not None:
                current_rows.append(current["forming"])
            else:
                price = event.price if event.key >= day_open else day.row["open"]
                current_open = {
                    "date": trade_day, "open": price, "high": price, "low": price, "close": price,
                    "volume_shares": 0.0, "amount_cny": 0.0,
                }
                if current_rows:
                    current_rows.append(current_open)
                else:
                    opening = {"date": trade_day, "price": price}
        if current_rows:
            forming = _aggregate(current_rows)

    stored = {row["date"]: row for row in stored_snapshot.rows}
    rows = []
    for group in buckets.values():
        raw = stored.get(group[-1]["date"])
        rows.append({**raw, "bucket_first_date": group[0]["date"]} if raw is not None else _aggregate(group))
    with_forming = rows if forming is None else [*rows, forming]
    add_detail_indicators(with_forming)
    return rows, forming, opening


@dataclass(frozen=True)
class CalendarProjection:
    snapshot: DetailSnapshot
    forming: dict[str, Any] | None
    opening: dict[str, Any] | None
    source_version: str

    def bars(self, before: str | None, limit: int) -> dict[str, Any]:
        closed = len(self.snapshot.dates) - int(self.forming is not None)
        end = bisect_left(self.snapshot.dates, before, hi=closed) if before is not None else closed
        start = max(0, end - limit)
        return {
            "rows": [dict(row) for row in self.snapshot.rows[start:end]], "has_more": start > 0,
            "forming": dict(self.forming) if self.forming is not None else None,
            "opening": dict(self.opening) if self.opening is not None else None,
        }

    def moving_averages(self, start: str, end: str, periods: list[int]) -> dict[str, Any]:
        return _moving_average_rows(
            self.snapshot, date.fromisoformat(start), date.fromisoformat(end), periods, len(self.snapshot.rows),
        )


def calendar_projection(
    snapshot: DetailSnapshot, index: int, event: ReplayEvent, day: ReplayMarketDay, period: CalendarPeriod,
    clock: ReplayClock,
) -> CalendarProjection:
    stored_snapshot, _ = _calendar_snapshot(snapshot.symbol, period, None)
    rows, forming, opening = _calendar_projection(snapshot, index, event, day, period, clock, stored_snapshot)
    if forming is not None:
        rows.append(forming)
    visible = _snapshot(snapshot.symbol, snapshot.version, rows)
    return CalendarProjection(visible, forming, opening, stored_snapshot.version)


def _read_minutes(
    connection: duckdb.DuckDBPyConnection, source: str, parameter: str, days: list[date], through: datetime,
    after: datetime | None = None,
) -> dict[date, dict[datetime, _Minute]]:
    after_filter = "AND timestamp > ?" if after is not None else ""
    parameters = [parameter, days, through] if after is None else [parameter, days, through, after]
    records = connection.execute(f"""
        SELECT session_date, timestamp, open::DOUBLE, high::DOUBLE, low::DOUBLE, close::DOUBLE, volume::DOUBLE, volume_unit
        FROM ({source})
        WHERE session_date IN (SELECT unnest(?::DATE[])) AND timestamp <= ? {after_filter}
    """, parameters).fetchall()
    return _minute_observations(records)


_MARKET_CLOSE = time(15)
_MARKET_OPEN = time(9, 30)
_FIRST_MINUTE_END = time(9, 31)


@dataclass(frozen=True)
class _MinuteSession:
    through: datetime
    values: dict[datetime, _Minute]
    closed_rows: list[dict[str, Any]] | None

    def has_prices(self, through: datetime) -> bool:
        if self.through <= through:
            return bool(self.values)
        return any(timestamp <= through for timestamp in self.values)


_minute_sessions: OrderedDict[tuple[str, str, date], _MinuteSession] = OrderedDict()
_minute_sessions_lock = Lock()
_version_secret = token_bytes(32)


def _read_minute_sessions(
    connection: duckdb.DuckDBPyConnection, source: str, parameter: str, dates: list[date],
    through: datetime, version: str | None,
) -> dict[date, _MinuteSession]:
    sessions = {}
    # 同一标的和交易日保留已读取的分钟。并发请求可复用更晚的前缀，输出时仍按本次时钟裁剪。
    if version is not None:
        with _minute_sessions_lock:
            for day in dates:
                key = (version, source, day)
                if key in _minute_sessions:
                    sessions[day] = _minute_sessions[key]
                    _minute_sessions.move_to_end(key)

    missing = [day for day in dates if day not in sessions]
    records = _read_minutes(connection, source, parameter, missing, through) if missing else {}
    for day in dates:
        cutoff = min(through, datetime.combine(day, _MARKET_CLOSE))
        previous = sessions.get(day)
        if previous is not None and previous.through >= cutoff:
            continue
        if previous is not None:
            suffix = _read_minutes(connection, source, parameter, [day], cutoff, after=previous.through)
            values = {**previous.values, **suffix.get(day, {})}
        else:
            values = records.get(day, {})
        closed_rows = _session_rows(day, values) if cutoff.time() == _MARKET_CLOSE else None
        session = sessions[day] = _MinuteSession(cutoff, values, closed_rows)
        if version is not None:
            with _minute_sessions_lock:
                key = (version, source, day)
                current = _minute_sessions.get(key)
                if current is None or current.through < cutoff:
                    _minute_sessions[key] = session
                    _minute_sessions.move_to_end(key)
                while len(_minute_sessions) > 128:
                    _minute_sessions.popitem(last=False)
    return sessions


def _file_stamp(path: Path) -> tuple[int, int, int] | None:
    try:
        stat = path.stat()
    except FileNotFoundError:
        return None
    return stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def _visible_minutes(
    symbol: str, snapshot_version: str, dates: list[date], through: datetime,
) -> tuple[str | None, dict[date, _MinuteSession], dict[date, _MinuteSession]]:
    database: dict[date, _MinuteSession] = {}
    legacy: dict[date, _MinuteSession] = {}
    root = intraday_data_path()
    path = market_database_path()
    parquet = root / "1min" / f"{symbol}.parquet" if root is not None else None
    try:
        legacy_stamp = (_file_stamp(root / "manifest.json"), _file_stamp(parquet)) if root and parquet else None
        with _read_market() as connection:
            has_database = connection is not None and _has_table(connection, "minute_bars")
            database_version = imported_minute_version(connection, "1min", symbol) if has_database else None
            # 没有导入版本的旧库仍可读取，每次重新检查数据。
            version = None if has_database and database_version is None else sha256(repr((
                symbol, snapshot_version, path, database_version, root, legacy_stamp,
            )).encode()).hexdigest()
            if has_database:
                database = _read_minute_sessions(
                    connection, f"SELECT {_MINUTE_COLUMNS} FROM minute_bars WHERE period = '1min' AND symbol = ?",
                    symbol, dates, through, version,
                )
        missing_days = [day for day in dates if day not in database or not database[day].has_prices(through)]
        if parquet is not None and missing_days and _legacy_item(root, symbol, "1min") is not None:
            with duckdb.connect() as connection:
                legacy = _read_minute_sessions(
                    connection, f"SELECT {_MINUTE_COLUMNS} FROM read_parquet(?)",
                    str(parquet), missing_days, through, version,
                )
    except (duckdb.Error, OSError, AttributeError, KeyError, TypeError, ValueError) as exc:
        raise IntradayDataUnavailableError("读取盲测分时行情失败") from exc
    return version, database, legacy


def _window_end(snapshot: DetailSnapshot, clock: ReplayClock) -> int:
    through, phase = clock
    # 截至当天开盘之前，多日窗口仍以最近一个已揭晓的交易日结尾。
    end = bisect_right(snapshot.dates, through.date().isoformat())
    if end and event_key(through.isoformat(), phase) < event_key(f"{snapshot.dates[end - 1]}T09:30:00", "open"):
        end -= 1
    return end


def replay_time_sharing(
    symbol: str, snapshot: DetailSnapshot, days: int, clock: ReplayClock,
    *, session_id: str, previous: ReplayClock | None = None, source_version: str | None = None,
) -> dict[str, Any]:
    if type(days) is not int or not 1 <= days <= 10:
        raise ValueError("分时交易日数量须为 1 至 10")
    through, phase = clock
    meta = {"timestamp": through.isoformat(), "phase": phase, "source_version": None, "window_start_date": None}
    end = _window_end(snapshot, clock)
    if not end:
        return {**_empty_time_sharing(symbol), **meta}
    dates = [date.fromisoformat(day) for day in snapshot.dates[max(0, end - days):end]]
    version, database, legacy = _visible_minutes(symbol, snapshot.version, dates, through)
    # 响应中的版本只在本场次有效，匿名场次之间也无法借它关联标的。
    response_version = sha256(_version_secret + f"{session_id}:{version}".encode()).hexdigest() if version else None
    meta["source_version"] = response_version
    visible = {
        day: database[day] if day in database and database[day].has_prices(through) else legacy.get(day)
        for day in dates
    }
    if not any(session is not None and session.has_prices(through) for session in visible.values()):
        return {**_empty_time_sharing(symbol), **meta}

    old_dates: tuple[str, ...] = ()
    if previous is not None and response_version and source_version == response_version and _key(previous) < _key(clock):
        old_end = _window_end(snapshot, previous)
        old_dates = snapshot.dates[max(0, old_end - days):old_end]
        if old_dates:
            meta["window_start_date"] = dates[0].isoformat()

    sessions = []
    for day, session in visible.items():
        day_text = day.isoformat()
        trading_time = through.time() if day == through.date() else None
        after = None
        if day_text in old_dates and previous is not None:
            previous_through = previous[0]
            if day < previous_through.date() or previous_through.time() >= _MARKET_CLOSE:
                continue
            # 09:31 揭晓后替换开盘快照。若当日数据源发生切换，同样从该日第一点更新。
            source_changed = (
                day in database and session is database[day] and not session.has_prices(previous_through)
            )
            opening_revealed = previous_through.time() < _FIRST_MINUTE_END <= (trading_time or _MARKET_CLOSE)
            if not (source_changed or opening_revealed):
                after = previous_through.isoformat()

        if session is not None and session.closed_rows is not None and (trading_time is None or trading_time >= _MARKET_CLOSE):
            rows = session.closed_rows
        else:
            values = session.values if session is not None else {}
            market_open = datetime.combine(day, _MARKET_OPEN)
            if trading_time is not None and trading_time < _FIRST_MINUTE_END and market_open in values:
                opening = snapshot.rows[end - 1]["open"]
                values = {**values, market_open: _Minute(opening, opening, opening, opening, 0.0)}
            rows = _session_rows(day, values, trading_time)
        if after is not None:
            rows = rows[bisect_right(rows, after, key=lambda row: row["date"]):]
        if rows or after is None:
            sessions.append({"date": day_text, "rows": rows})

    return {
        **meta,
        "symbol": symbol,
        "baseline": snapshot.rows[end - 2]["close"] if end >= 2 else None,
        "as_of": dates[-1].isoformat(),
        "sessions": sessions,
    }
