from __future__ import annotations

import re
from collections import defaultdict
from datetime import date, time, timedelta
from math import isfinite
from pathlib import Path

import duckdb

from app.services.market_import import _CALENDAR_PERIODS, _IMPORT_LOCK, _SCHEMA, _legacy_files, _write_versions
from app.services.market_source import connect_market_database
from app.services.replay_timeline import MINUTE_PERIODS, _MARKET_OPEN, _PERIOD_BOUNDS, _chart_clock


_MINUTE_VALUES = "open, high, low, close, volume, amount, price_basis, volume_unit"
_MINUTE_COLUMNS = f"session_date, trade_time, timestamp, {_MINUTE_VALUES}, bar_label"
_CALENDAR_VALUES = "open, high, low, close, volume_shares, amount_cny, price_basis"
_VALID_OHLC = """
    isfinite(open) AND isfinite(high) AND isfinite(low) AND isfinite(close)
    AND high >= greatest(open, low, close) AND low <= least(open, high, close)
    AND nullif(trim(price_basis), '') IS NOT NULL
"""
_VALID_MINUTE = f"""
    {_VALID_OHLC} AND isfinite(volume) AND volume >= 0 AND isfinite(amount) AND amount >= 0
    AND nullif(trim(volume_unit), '') IS NOT NULL AND bar_label IN ('right', 'vendor_timestamp')
    AND timestamp = session_date + trade_time AND dayofweek(session_date) BETWEEN 1 AND 5
"""


def _coverage_plan(target: str) -> list[tuple[str, time, time, int, bool, int]]:
    plan = []
    for rank, source in enumerate(MINUTE_PERIODS):
        if source == target:
            break
        for start, end in _PERIOD_BOUNDS[target]:
            parts = [(left, right) for left, right in _PERIOD_BOUNDS[source] if start <= left and right <= end]
            if not parts or parts[0][0] != start or parts[-1][1] != end:
                continue
            clocks = [_chart_clock(source, right) for _, right in parts]
            required = len(clocks)
            if source == "1min" and start == _MARKET_OPEN:
                # 有 09:30 开盘快照时计入首根合成线，覆盖校验只数已收盘的 K 线。
                clocks.insert(0, _MARKET_OPEN)
            close = time.fromisoformat(_chart_clock(target, end))
            plan.extend((source, close, time.fromisoformat(clock), required, clock == _MARKET_OPEN, rank)
                        for clock in clocks)
    return plan


_PLANS = {period: _coverage_plan(period) for period in (*MINUTE_PERIODS, "daily")}
_CLOCKS = {
    period: [time.fromisoformat(_chart_clock(period, close)) for _, close in _PERIOD_BOUNDS[period]]
    for period in MINUTE_PERIODS
}
_CLOCKS["1min"].insert(0, time.fromisoformat(_MARKET_OPEN))


def _minute_rollups(
    connection: duckdb.DuckDBPyConnection, symbol: str, target: str, legacy_intraday: Path | None,
    bounds: tuple[date, date] | None, dates: set[date] | None = None,
) -> None:
    plan = _PLANS[target]
    periods = sorted({row[0] for row in plan})
    # 同一时刻优先库内原始数据，其次旧文件原始数据，最后才是合成数据。
    sources = [f"""
        SELECT period, {_MINUTE_COLUMNS},
               CASE WHEN source = 'synthesized' THEN 2 ELSE 0 END AS priority, rowid AS position
        FROM minute_bars WHERE symbol = ? AND period IN (SELECT unnest(?::VARCHAR[]))
    """]
    parameters = [symbol, periods]
    for period in periods:
        for _, path in _legacy_files(period, None, legacy_intraday, symbol, set()):
            sources.append(f"""
                SELECT ?, {_MINUTE_COLUMNS}, 1, row_number() OVER ()
                FROM read_parquet(?, hive_partitioning = false)
            """)
            parameters.extend((period, str(path)))
    scope = ""
    if bounds is not None:
        scope += " AND session_date BETWEEN ? AND ?"
        parameters.extend(bounds)
    if dates is not None:
        scope += " AND session_date IN (SELECT unnest(?::DATE[]))"
        parameters.append(sorted(dates))
    plan_columns = list(zip(*plan, strict=True)) if plan else [()] * 6
    connection.execute(f"""
        CREATE OR REPLACE TEMP TABLE synthesis_rollups AS
        WITH sources AS ({" UNION ALL ".join(sources)}), preferred AS (
            SELECT * FROM sources WHERE TRUE {scope}
            QUALIFY row_number() OVER (PARTITION BY period, timestamp ORDER BY priority, position) = 1
        ), plan AS (
            SELECT unnest(?::VARCHAR[]) AS source_period, unnest(?::TIME[]) AS target_clock,
                   unnest(?::TIME[]) AS source_clock, unnest(?::INTEGER[]) AS required,
                   unnest(?::BOOLEAN[]) AS prep, unnest(?::INTEGER[]) AS rank
        )
        SELECT session_date, target_clock AS trade_time, session_date + target_clock AS timestamp,
               first(open ORDER BY source_clock) AS open,
               greatest(max(high) FILTER (WHERE NOT prep), max(open) FILTER (WHERE prep)) AS high,
               least(min(low) FILTER (WHERE NOT prep), min(open) FILTER (WHERE prep)) AS low,
               last(close ORDER BY source_clock) AS close, sum(volume ORDER BY source_clock) AS volume,
               sum(amount ORDER BY source_clock) AS amount,
               min(price_basis) AS price_basis, min(volume_unit) AS volume_unit, source_period, rank
        FROM preferred JOIN plan ON preferred.period = plan.source_period AND trade_time = source_clock
        WHERE {_VALID_MINUTE}
        GROUP BY session_date, target_clock, source_period, rank
        HAVING count(*) FILTER (WHERE NOT prep) = max(required) AND count(DISTINCT (price_basis, volume_unit)) = 1
           AND isfinite(sum(volume)) AND isfinite(sum(amount))
    """, [*parameters, *plan_columns])


def _seed_legacy_target(
    connection: duckdb.DuckDBPyConnection, period: str, symbol: str, legacy_intraday: Path | None,
) -> tuple[date | None, date | None]:
    files = _legacy_files(period, None, legacy_intraday, symbol, set())
    if not files:
        return None, None
    _, path = files[0]
    connection.execute(f"""
        CREATE OR REPLACE TEMP TABLE synthesis_legacy AS
        SELECT {_MINUTE_COLUMNS}, source FROM read_parquet(?, hive_partitioning = false)
        WHERE {_VALID_MINUTE} AND trade_time IN (SELECT unnest(?::TIME[]))
        QUALIFY row_number() OVER (PARTITION BY timestamp) = 1
    """, [str(path), _CLOCKS[period]])
    keys = "b.period = ? AND b.symbol = ? AND b.timestamp = s.timestamp"
    minimum, maximum = connection.execute(f"""
        SELECT min(session_date), max(session_date) FROM synthesis_legacy s
        WHERE NOT EXISTS (SELECT 1 FROM minute_bars b WHERE {keys} AND b.source IS DISTINCT FROM 'synthesized')
    """, [period, symbol]).fetchone()
    if minimum is not None:
        columns = f"{_MINUTE_COLUMNS}, source"
        assignments = ", ".join(f"{name} = s.{name}" for name in columns.split(", "))
        connection.execute(f"""
            MERGE INTO minute_bars b USING synthesis_legacy s ON {keys}
            WHEN MATCHED AND b.source = 'synthesized' THEN UPDATE SET {assignments}, source_period = NULL
            WHEN NOT MATCHED THEN INSERT (period, symbol, {columns})
                VALUES (?, ?, {", ".join(f"s.{name}" for name in columns.split(", "))})
        """, [period, symbol, period, symbol])
    return minimum, maximum


def _bucket_start(day: date, period: str) -> date:
    return day - timedelta(days=day.weekday()) if period == "weekly" else day.replace(day=1)


def _next_bucket(start: date, period: str) -> date:
    if period == "weekly":
        return start + timedelta(days=7)
    return (start + timedelta(days=32)).replace(day=1)


def _day_filter(column: str, bounds: tuple[date, date] | None) -> tuple[str, list[date]]:
    return (f" AND {column} BETWEEN ? AND ?", list(bounds)) if bounds is not None else ("", [])


def _trade_dates(
    connection: duckdb.DuckDBPyConnection, symbol: str, legacy_intraday: Path | None, bounds: tuple[date, date] | None,
) -> set[date]:
    scope, parameters = _day_filter("session_date", bounds)
    dates = {day for day, in connection.execute(f"""
        SELECT DISTINCT session_date FROM minute_bars WHERE symbol = ? AND session_date IS NOT NULL {scope}
    """, [symbol, *parameters]).fetchall()}
    for period in ("1min", "5min"):
        for _, path in _legacy_files(period, None, legacy_intraday, symbol, set()):
            dates.update(day for day, in connection.execute(f"""
                SELECT DISTINCT session_date FROM read_parquet(?, hive_partitioning = false)
                WHERE session_date IS NOT NULL {scope}
            """, [str(path), *parameters]).fetchall())
    return dates


def _daily_source(connection: duckdb.DuckDBPyConnection, legacy_daily: Path | None) -> tuple[str, list[str]]:
    native = f"SELECT symbol, trade_date, {_CALENDAR_VALUES}, 0 AS priority FROM daily_bars"
    if legacy_daily is not None and legacy_daily.is_file() and not connection.execute(
        "SELECT EXISTS (SELECT 1 FROM import_versions WHERE period = 'daily')"
    ).fetchone()[0]:
        return (f"{native} UNION ALL SELECT symbol, trade_date, {_CALENDAR_VALUES}, 1 "
                "FROM read_parquet(?, hive_partitioning = false)"), [str(legacy_daily)]
    return native, []


def _daily_rows(
    connection: duckdb.DuckDBPyConnection, symbol: str, source_sql: str, source_parameters: list[str],
    bounds: tuple[date, date] | None,
) -> dict[date, tuple]:
    scope, parameters = _day_filter("trade_date", bounds)
    rows = {}
    for day, *values in connection.execute(f"""
        SELECT trade_date, {_CALENDAR_VALUES} FROM ({source_sql})
        WHERE symbol = ? AND trade_date IS NOT NULL {scope} AND {_VALID_OHLC}
          AND isfinite(volume_shares) AND volume_shares >= 0 AND isfinite(amount_cny) AND amount_cny >= 0
        QUALIFY row_number() OVER (PARTITION BY trade_date ORDER BY priority) = 1
    """, [*source_parameters, symbol, *parameters]).fetchall():
        if day.weekday() < 5:
            rows[day] = (*map(float, values[:-1]), values[-1], "daily")
    return rows


def _window_days(
    connection: duckdb.DuckDBPyConnection, period: str, symbol: str, days: set[date], own_daily: set[date],
    source_sql: str, source_parameters: list[str],
) -> dict[date, list[date]]:
    starts = {_bucket_start(day, period) for day in days if day.weekday() < 5}
    if not starts:
        return {}
    # 用其他标的实际交易日识别假期。参考数据边界以外要求工作日齐全。
    market_dates = connection.execute(f"""
        SELECT DISTINCT trade_date FROM ({source_sql})
        WHERE symbol <> ? AND trade_date BETWEEN ? AND ?
    """, [*source_parameters, symbol, min(starts) - timedelta(days=7),
          _next_bucket(max(starts), period) + timedelta(days=7)]).fetchall()
    market_days = {day for day, in market_dates if day.weekday() < 5}
    first = min(market_days, default=date.max)
    last = max(market_days, default=date.min)
    windows = {}
    for start in sorted(starts):
        end = _next_bucket(start, period)
        expected = [day for offset in range((end - start).days) if (day := start + timedelta(days=offset)).weekday() < 5
                    and (day in market_days or day in own_daily or not first <= day <= last)]
        if expected and all(day in days for day in expected):
            windows[start] = expected
    return windows


def _calendar_rows(dates: list[date], daily: dict[date, tuple], minute: dict[date, list[tuple]]) -> list[tuple]:
    preferred = [daily.get(day) for day in dates]
    daily_bases = {row[-2] for row in preferred if row is not None}
    if len(daily_bases) == 1 and all(row is not None for row in preferred):
        return preferred

    def compatible(basis: str, *, use_daily: bool) -> list[tuple]:
        rows = []
        for day in dates:
            options = minute.get(day, [])
            if use_daily and day in daily:
                options = [daily[day], *options]
            selected = next((row for row in options if row[-2] == basis), None)
            if selected is None:
                return []
            rows.append(selected)
        return rows

    if len(daily_bases) == 1 and (rows := compatible(next(iter(daily_bases)), use_daily=True)):
        return rows
    for option in minute.get(dates[0], []):
        if rows := compatible(option[-2], use_daily=False):
            return rows
    return []


def _calendar_candidates(
    connection: duckdb.DuckDBPyConnection, period: str, symbol: str,
    legacy_daily: Path | None, legacy_intraday: Path | None, bounds: tuple[date, date] | None,
) -> None:
    dates_in_scope = None if bounds is None else (_bucket_start(bounds[0], period),
                                                   _next_bucket(_bucket_start(bounds[1], period), period) - timedelta(days=1))
    source_sql, source_parameters = _daily_source(connection, legacy_daily)
    daily = _daily_rows(connection, symbol, source_sql, source_parameters, dates_in_scope)
    minute_dates = _trade_dates(connection, symbol, legacy_intraday, dates_in_scope)
    windows = _window_days(connection, period, symbol, set(daily) | minute_dates, set(daily),
                           source_sql, source_parameters)
    need_minute = {day for days in windows.values()
                   if not all(day in daily for day in days) or len({daily[day][-2] for day in days}) > 1
                   for day in days}
    minute = defaultdict(list)
    if need_minute:
        _minute_rollups(connection, symbol, "daily", legacy_intraday, dates_in_scope, need_minute)
        # 分钟表保留源量口径。周月表以股存储，source_raw 沿用现有分钟图的每手 100 股。
        for day, *values in connection.execute("""
            SELECT session_date, open, high, low, close,
                   CASE WHEN volume_unit = 'shares' THEN volume ELSE volume * 100 END AS volume_shares,
                   amount, price_basis, source_period
            FROM synthesis_rollups
            WHERE volume_unit IN ('shares', 'source_raw', 'lots', 'hands') AND isfinite(volume_shares)
            ORDER BY rank DESC
        """).fetchall():
            minute[day].append(tuple(values))

    connection.execute("""
        CREATE OR REPLACE TEMP TABLE synthesis_candidates (
            bucket_start DATE, trade_date DATE, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE,
            volume_shares DOUBLE, amount_cny DOUBLE, price_basis VARCHAR, source_period VARCHAR
        )
    """)
    candidates = []
    for start, dates in windows.items():
        rows = _calendar_rows(dates, daily, minute)
        if not rows:
            continue
        volume = sum(row[4] for row in rows)
        amount = sum(row[5] for row in rows)
        if not (isfinite(volume) and isfinite(amount)):
            continue
        candidates.append((start, dates[-1], rows[0][0], max(row[1] for row in rows),
                           min(row[2] for row in rows), rows[-1][3], volume, amount, rows[0][-2],
                           ",".join(sorted({row[-1] for row in rows}))))
    if candidates:
        connection.executemany("INSERT INTO synthesis_candidates VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", candidates)


def _apply_candidates(
    connection: duckdb.DuckDBPyConnection, period: str, symbol: str, bounds: tuple[date, date] | None,
) -> tuple[int, int, date | None, date | None]:
    calendar = period in _CALENDAR_PERIODS
    if calendar:
        table, key, day = "calendar_bars", "bucket_start", "bucket_start"
        columns = f"trade_date, {_CALENDAR_VALUES}, source_period"
        if bounds is not None:
            bounds = (_bucket_start(bounds[0], period), _bucket_start(bounds[1], period))
    else:
        table, key, day = "minute_bars", "timestamp", "session_date"
        columns = f"session_date, trade_time, {_MINUTE_VALUES}, bar_label, source_period"
    scope, parameters = _day_filter(day, bounds)
    fields = columns.split(", ")
    previous = ", ".join(f"b.{field}" for field in fields)
    incoming = ", ".join(f"s.{field}" for field in fields)
    connection.execute(f"""
        CREATE OR REPLACE TEMP TABLE synthesis_changes AS
        WITH existing AS (SELECT * FROM {table} WHERE period = ? AND symbol = ? {scope})
        SELECT coalesce(s.{key}, b.{key}) AS {key}, coalesce(s.{day}, b.{day}) AS changed_day, {incoming},
               CASE WHEN b.{key} IS NULL THEN 'insert' WHEN s.{key} IS NULL THEN 'delete' ELSE 'update' END AS action
        FROM synthesis_candidates s FULL JOIN existing b ON b.{key} = s.{key}
        WHERE (b.{key} IS NULL AND ?)
           OR (b.source = 'synthesized' AND ((s.{key} IS NULL AND ?) OR
               (s.{key} IS NOT NULL AND row({incoming}) IS DISTINCT FROM row({previous}))))
    """, [period, symbol, *parameters, bounds is None, bounds is not None])
    added, updated, minimum, maximum = connection.execute("""
        SELECT count(*) FILTER (WHERE action = 'insert'), count(*) FILTER (WHERE action = 'update'),
               min(changed_day), max(changed_day) FROM synthesis_changes
    """).fetchone()
    if minimum is not None:
        assignments = ", ".join(f"{name} = s.{name}" for name in fields)
        connection.execute(f"""
            MERGE INTO {table} b USING synthesis_changes s
            ON b.period = ? AND b.symbol = ? AND b.{key} = s.{key}
            WHEN MATCHED AND b.source = 'synthesized' AND s.action = 'delete' THEN DELETE
            WHEN MATCHED AND b.source = 'synthesized' AND s.action = 'update' THEN UPDATE SET {assignments}
            WHEN NOT MATCHED AND s.action = 'insert' THEN INSERT (period, symbol, {key}, source, {columns})
                VALUES (?, ?, s.{key}, 'synthesized', {incoming})
        """, [period, symbol, period, symbol])
        _write_versions(connection, period, [symbol])
    return added, updated, minimum, maximum


def _synthesize(
    connection: duckdb.DuckDBPyConnection, period: str, symbol: str,
    legacy_daily: Path | None, legacy_intraday: Path | None, bounds: tuple[date, date] | None = None,
) -> tuple[int, int, date | None, date | None]:
    if period in _CALENDAR_PERIODS:
        _calendar_candidates(connection, period, symbol, legacy_daily, legacy_intraday, bounds)
    else:
        _minute_rollups(connection, symbol, period, legacy_intraday, bounds)
        connection.execute("""
            CREATE OR REPLACE TEMP TABLE synthesis_candidates AS
            SELECT * EXCLUDE (rank), 'right' AS bar_label FROM synthesis_rollups
            QUALIFY row_number() OVER (PARTITION BY timestamp ORDER BY rank DESC) = 1
        """)
    return _apply_candidates(connection, period, symbol, bounds)


def _refresh_dependents(
    connection: duckdb.DuckDBPyConnection, source: str, changed_dates: dict[str, tuple[date, date]],
    legacy_daily: Path | None, legacy_intraday: Path | None,
) -> list[str]:
    if source in _CALENDAR_PERIODS:
        return []
    minute_periods = [target for target in MINUTE_PERIODS if any(row[0] == source for row in _PLANS[target])]
    periods_by_symbol = defaultdict(set)
    ranges = """
        SELECT unnest(?::VARCHAR[]) AS symbol, unnest(?::DATE[]) AS first_date, unnest(?::DATE[]) AS last_date
    """
    range_parameters = [list(changed_dates), *zip(*changed_dates.values(), strict=True)]
    # 全量 CSV 仅查找确有合成依赖的标的，再按实际受影响的日期范围读取行情。
    minutes = connection.execute(f"""
        SELECT DISTINCT b.symbol, period FROM minute_bars b JOIN ({ranges}) r USING (symbol)
        WHERE source = 'synthesized' AND period IN (SELECT unnest(?::VARCHAR[]))
          AND session_date BETWEEN r.first_date AND r.last_date
    """, [*range_parameters, minute_periods]).fetchall() if minute_periods else []
    calendars = connection.execute(f"""
        SELECT DISTINCT b.symbol, period FROM calendar_bars b JOIN ({ranges}) r USING (symbol)
        WHERE source = 'synthesized' AND bucket_start BETWEEN
            date_trunc(CASE period WHEN 'weekly' THEN 'week' ELSE 'month' END, r.first_date) AND
            date_trunc(CASE period WHEN 'weekly' THEN 'week' ELSE 'month' END, r.last_date)
    """, range_parameters).fetchall()
    for symbol, period in [*minutes, *calendars]:
        periods_by_symbol[symbol].add(period)
    refreshed = set()
    for symbol, periods in periods_by_symbol.items():
        for period in (*minute_periods, *_CALENDAR_PERIODS):
            if period in periods:
                _, _, changed, _ = _synthesize(
                    connection, period, symbol, legacy_daily, legacy_intraday, changed_dates[symbol],
                )
                if changed is not None:
                    refreshed.add(period)
    return [period for period in (*minute_periods, *_CALENDAR_PERIODS) if period in refreshed]


def synthesize_period(
    database: Path, symbol: str, period: str, *, legacy_daily: Path | None, legacy_intraday: Path | None,
) -> dict:
    """补全一个标的的指定周期，并更新已有的下游合成结果。"""
    if not re.fullmatch(r"[0-9]{6}\.(SH|SZ|BJ)", symbol):
        raise ValueError("标的代码格式无效")
    if period not in (*MINUTE_PERIODS, *_CALENDAR_PERIODS):
        raise ValueError("不支持的行情合成周期")
    database.parent.mkdir(parents=True, exist_ok=True)
    with _IMPORT_LOCK, connect_market_database(database) as connection:
        connection.begin()
        connection.execute(_SCHEMA)
        seeded_first, seeded_last = _seed_legacy_target(connection, period, symbol, legacy_intraday)
        added, updated, first, last = _synthesize(connection, period, symbol, legacy_daily, legacy_intraday)
        if seeded_first is not None:
            _write_versions(connection, period, [symbol])
            first = min(first, seeded_first) if first is not None else seeded_first
            last = max(last, seeded_last) if last is not None else seeded_last
        refreshed = [] if first is None else _refresh_dependents(
            connection, period, {symbol: (first, last)}, legacy_daily, legacy_intraday,
        )
        if period in _CALENDAR_PERIODS:
            available, minimum, maximum = connection.execute(f"""
                SELECT count(*), min(trade_date), max(trade_date) FROM calendar_bars
                WHERE period = ? AND symbol = ? AND bucket_start = date_trunc(?, trade_date)
                  AND {_VALID_OHLC} AND isfinite(volume_shares) AND volume_shares >= 0
                  AND isfinite(amount_cny) AND amount_cny >= 0
            """, [period, symbol, "week" if period == "weekly" else "month"]).fetchone()
        else:
            available, minimum, maximum = connection.execute(f"""
                SELECT count(DISTINCT timestamp), min(session_date), max(session_date) FROM minute_bars
                WHERE period = ? AND symbol = ? AND {_VALID_MINUTE} AND trade_time IN (SELECT unnest(?::TIME[]))
            """, [period, symbol, _CLOCKS[period]]).fetchone()
        connection.commit()
    return {"synthesized": added, "updated": updated, "available": available,
            "first_date": minimum.isoformat() if minimum else None, "last_date": maximum.isoformat() if maximum else None,
            "refreshed_periods": refreshed}
