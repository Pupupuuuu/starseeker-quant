from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date, datetime, time, timedelta
from math import isfinite
from typing import Any, NamedTuple

import duckdb

from app.core.config import intraday_data_path, market_database_path
from app.services.detail_indicators import add_detail_indicators, price_indicator_columns
from app.services.detail_service import (
    DetailDataUnavailableError,
    DetailSnapshotChangedError,
    _instrument_names,
    _quote,
    get_detail_snapshot,
    normalize_symbol,
)
from app.services.detail_snapshot import DetailSnapshot, _RAW_COLUMNS, _snapshot, _valid_records
from app.services.intraday_service import IntradayDataUnavailableError, _legacy_item
from app.services.market_source import _has_table, connect_market_database, imported_minute_version
from app.services.moving_average_service import (
    DEFAULT_MOVING_AVERAGE_PERIODS,
    _moving_average_rows,
    _parse_periods,
)


_CALENDAR_PERIODS = ("weekly", "monthly")
_MINUTE_COLUMNS = "session_date, timestamp, open, high, low, close, volume, volume_unit"
_SESSION_CLOCKS = tuple(
    time(*divmod(minute, 60))
    for minutes in (range(9 * 60 + 30, 11 * 60 + 31), range(13 * 60 + 1, 15 * 60 + 1))
    for minute in minutes
)


class _Minute(NamedTuple):
    opening: float
    high: float
    low: float
    close: float
    volume: float


@contextmanager
def _read_market() -> Iterator[duckdb.DuckDBPyConnection | None]:
    path = market_database_path()
    if path is None:
        yield None
        return
    try:
        path.stat()
    except FileNotFoundError:
        yield None
        return
    # 沿用导入服务的连接配置，允许同进程同时读写。读事务固定版本和行情视图。
    with connect_market_database(path) as connection:
        connection.execute("BEGIN TRANSACTION READ ONLY")
        yield connection


def _calendar_snapshot(
    symbol: str, period: str, expected_version: str | None,
) -> tuple[DetailSnapshot, tuple[str | None, ...]]:
    if period not in _CALENDAR_PERIODS:
        raise ValueError("日历 K 线周期仅支持周线和月线")
    version = None
    records = []
    try:
        with _read_market() as connection:
            if connection is not None and _has_table(connection, "calendar_bars"):
                version = imported_minute_version(connection, period, symbol)
                records = connection.execute("""
                    SELECT trade_date, open, high, low, close, volume_shares, amount_cny, source
                    FROM calendar_bars
                    WHERE period = ? AND symbol = ?
                    ORDER BY bucket_start
                """, [period, symbol]).fetchall()
    except (duckdb.Error, OSError) as exc:
        raise DetailDataUnavailableError(f"读取日历 K 线数据库失败：{exc}") from exc

    if records and version is None:
        raise DetailDataUnavailableError("日历 K 线缺少导入版本")
    version = version if version is not None else f"calendar-empty:{period}:{symbol}"
    if expected_version is not None and expected_version != version:
        raise DetailSnapshotChangedError("日历 K 线数据已更新，请重新加载详情")
    if not _valid_records(records, raw=True):
        raise DetailDataUnavailableError("日历 K 线日期或行情字段无效")

    rows = [
        dict(zip(_RAW_COLUMNS, (record[0].isoformat(), *record[1:-1]), strict=True))
        for record in records
    ]
    add_detail_indicators(rows)
    return _snapshot(symbol, version, rows), tuple(record[-1] for record in records)


def calendar_detail(
    symbol: str, period: str, limit: int = 300, before: date | None = None,
    snapshot_version: str | None = None, around: date | None = None,
) -> dict[str, Any]:
    if type(limit) is not int or not 30 <= limit <= 1000:
        raise ValueError("每批日历 K 线数量须为 30 至 1000")
    if before is not None and around is not None:
        raise ValueError("before 和 around 不能同时指定")
    normalized = normalize_symbol(symbol)
    snapshot, sources = _calendar_snapshot(normalized, period, snapshot_version)
    if around is not None and snapshot.rows:
        anchor_index = min(bisect_left(snapshot.dates, around.isoformat()), len(snapshot.rows) - 1)
        start = max(0, anchor_index - limit // 2)
        end = min(len(snapshot.rows), start + limit)
        start = max(0, end - limit)
    else:
        end = bisect_left(snapshot.dates, before.isoformat()) if before is not None else len(snapshot.rows)
        start = max(0, end - limit)
    rows = [dict(row) for row in snapshot.rows[start:end]]
    newest = rows[-1]["date"] if rows else None
    source = sources[end - 1] if sources else None
    quote_end = len(snapshot.rows) if around is not None else end
    return {
        "symbol": normalized,
        "name": _instrument_names().get(normalized),
        "rows": rows,
        "quote": _quote(snapshot, quote_end) if rows else None,
        "as_of": newest,
        "source": source or "calendar",
        "has_more": start > 0,
        "oldest_date": rows[0]["date"] if rows else None,
        "newest_date": newest,
        "snapshot_version": snapshot.version,
        "total_count": len(snapshot.rows),
    }


def calendar_moving_averages(
    symbol: str, period: str, start: date, end: date, periods: str = DEFAULT_MOVING_AVERAGE_PERIODS,
    snapshot_version: str | None = None,
) -> dict[str, Any]:
    if start > end:
        raise ValueError("开始日期不能晚于结束日期")
    requested_periods = _parse_periods(periods)
    snapshot, _ = _calendar_snapshot(normalize_symbol(symbol), period, snapshot_version)
    result = _moving_average_rows(snapshot, start, end, requested_periods, len(snapshot.dates))
    return {**result, "snapshot_version": snapshot.version}


def _session_rows(day: date, values: dict[datetime, _Minute], through: time | None = None) -> list[dict[str, Any]]:
    timestamps = [datetime.combine(day, clock) for clock in _SESSION_CLOCKS if through is None or clock <= through]
    observed = [values[timestamp] for timestamp in timestamps if timestamp in values]
    indicators = dict(price_indicator_columns(
        [bar.high for bar in observed], [bar.low for bar in observed], [bar.close for bar in observed],
    ))
    missing_minute = dict.fromkeys(("price", "open", "average", "volume_shares", *indicators))
    observed_index = 0
    turnover = volume_total = 0.0
    rows = []
    for timestamp in timestamps:
        actual = values.get(timestamp)
        if actual is None:
            rows.append({"date": timestamp.isoformat(), **missing_minute})
            continue
        turnover += actual.close * actual.volume
        volume_total += actual.volume
        rows.append({
            "date": timestamp.isoformat(),
            "price": actual.close,
            "open": actual.opening,
            "average": turnover / volume_total if volume_total else None,
            "volume_shares": actual.volume,
            **{key: column[observed_index] for key, column in indicators.items()},
        })
        observed_index += 1
    return rows


def _daily_snapshot(symbol: str) -> DetailSnapshot | None:
    try:
        return get_detail_snapshot(symbol)
    except DetailDataUnavailableError:
        return None


def _empty_time_sharing(symbol: str) -> dict[str, Any]:
    return {"symbol": symbol, "baseline": None, "as_of": None, "sessions": []}


def _minute_observations(records: list[tuple]) -> dict[date, dict[datetime, _Minute]]:
    observations: dict[date, dict[datetime, _Minute]] = {}
    for day, timestamp, opening, high, low, close, volume, unit in records:
        if timestamp.date() == day and timestamp.time() in _SESSION_CLOCKS:
            if any(value is None or not isfinite(value) for value in (opening, high, low, close, volume)):
                raise IntradayDataUnavailableError("分时行情价格或成交量字段无效")
            # 已有分钟图按手换算；明确标为股的源直接使用。
            observations.setdefault(day, {})[timestamp] = _Minute(
                opening, high, low, close, volume if unit == "shares" else volume * 100,
            )
    return observations


def _time_sharing_from_source(
    connection: duckdb.DuckDBPyConnection, source: str, parameters: list[str],
    symbol: str, days: int, through: date | None,
) -> dict[str, Any] | None:
    latest = connection.execute(f"SELECT max(session_date) FROM ({source})", parameters).fetchone()[0]
    if latest is None:
        return None

    anchor = through if through is not None else latest
    daily = _daily_snapshot(symbol)
    daily_dates = daily.dates if daily is not None else ()
    daily_end = bisect_right(daily_dates, anchor.isoformat())
    minute_dates = [
        record[0] for record in connection.execute(f"""
            SELECT DISTINCT session_date FROM ({source}) WHERE session_date <= ?
            ORDER BY session_date DESC LIMIT ?
        """, [*parameters, anchor, days + 1]).fetchall()
    ]
    if through is not None and through not in minute_dates:
        # 周末可以回看已知的周五。缺少交易日证据时不回跳到更早的分钟覆盖区间。
        cutoff = through - timedelta(days=max(through.weekday() - 4, 0))
        if cutoff not in minute_dates and not (
            daily_dates and daily_dates[0] <= cutoff.isoformat() <= daily_dates[-1]
        ):
            return _empty_time_sharing(symbol)

    known_days = set(minute_dates)
    known_days.update(date.fromisoformat(day) for day in daily_dates[max(0, daily_end - days):daily_end])
    displayed = sorted(known_days)[-days:]
    if not displayed:
        return _empty_time_sharing(symbol)

    final_day = displayed[-1]
    prior_daily_index = bisect_left(daily_dates, final_day.isoformat()) - 1
    prior_minute_day = next((day for day in minute_dates if day < final_day), None)
    baseline = None
    if daily is not None and prior_daily_index >= 0:
        prior_daily_day = daily.dates[prior_daily_index]
        if prior_minute_day is None or prior_daily_day >= prior_minute_day.isoformat():
            baseline = daily.rows[prior_daily_index]["close"]
            prior_minute_day = None

    dates_to_read = set(displayed)
    if prior_minute_day is not None:
        dates_to_read.add(prior_minute_day)
    records = connection.execute(f"""
        SELECT session_date, timestamp, open::DOUBLE, high::DOUBLE, low::DOUBLE, close::DOUBLE, volume::DOUBLE, volume_unit
        FROM ({source})
        WHERE session_date IN (SELECT unnest(?::DATE[]))
        ORDER BY timestamp
    """, [*parameters, sorted(dates_to_read)]).fetchall()
    observations = _minute_observations(records)

    if prior_minute_day is not None:
        closing_minute = observations.get(prior_minute_day, {}).get(datetime.combine(prior_minute_day, _SESSION_CLOCKS[-1]))
        if closing_minute is not None:
            baseline = closing_minute.close

    return {
        "symbol": symbol,
        "baseline": baseline,
        "as_of": final_day.isoformat(),
        "sessions": [{"date": day.isoformat(), "rows": _session_rows(day, observations.get(day, {}))} for day in displayed],
    }


def time_sharing(symbol: str, days: int = 1, through: date | None = None) -> dict[str, Any]:
    if type(days) is not int or not 1 <= days <= 10:
        raise ValueError("分时交易日数量须为 1 至 10")
    normalized = normalize_symbol(symbol)
    try:
        with _read_market() as connection:
            if connection is not None and _has_table(connection, "minute_bars"):
                result = _time_sharing_from_source(
                    connection,
                    f"SELECT {_MINUTE_COLUMNS} FROM minute_bars WHERE period = '1min' AND symbol = ?",
                    [normalized], normalized, days, through,
                )
                if result is not None:
                    return result
    except (duckdb.Error, OSError) as exc:
        raise IntradayDataUnavailableError(f"读取分时数据库失败：{exc}") from exc

    root = intraday_data_path()
    try:
        item = _legacy_item(root, normalized, "1min")
    except (AttributeError, KeyError, TypeError, ValueError, OSError) as exc:
        raise IntradayDataUnavailableError(f"读取分钟线清单失败：{exc}") from exc
    if root is not None and item is not None:
        try:
            with duckdb.connect() as connection:
                result = _time_sharing_from_source(
                    connection, f"SELECT {_MINUTE_COLUMNS} FROM read_parquet(?)",
                    [str(root / "1min" / f"{normalized}.parquet")], normalized, days, through,
                )
                if result is not None:
                    return result
        except (duckdb.Error, OSError) as exc:
            raise IntradayDataUnavailableError(f"读取旧分钟线失败：{exc}") from exc
    return _empty_time_sharing(normalized)
