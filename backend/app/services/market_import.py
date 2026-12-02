from __future__ import annotations

import csv
import json
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from uuid import uuid4

import duckdb

from app.services.market_source import connect_market_database


_CALENDAR_PERIODS = ("weekly", "monthly")
_PERIODS = ("daily", "1min", "5min", "15min", "30min", "60min", *_CALENDAR_PERIODS)
_FILENAME = re.compile(r"(sh|sz|bj)([0-9]{6})\.csv", re.IGNORECASE)
_PRICES = ("open", "high", "low", "close")
_COLUMNS = {
    "day": ("日期", "trade_date", "session_date", "date"),
    "clock": ("时间", "trade_time", "time"),
    "code": ("股票代码", "证券代码", "code", "symbol"),
    "open": ("开盘价", "开盘", "open"),
    "high": ("最高价", "最高", "high"),
    "low": ("最低价", "最低", "low"),
    "close": ("收盘价", "收盘", "close"),
    "volume": ("成交量", "volume_shares", "volume"),
    "amount": ("成交额", "amount_cny", "amount"),
}
_SCHEMA = """
    CREATE TABLE IF NOT EXISTS daily_bars (
        symbol VARCHAR, trade_date DATE, open DECIMAL(18, 2), high DECIMAL(18, 2),
        low DECIMAL(18, 2), close DECIMAL(18, 2), volume_shares BIGINT,
        amount_cny DECIMAL(18, 1), price_basis VARCHAR
    );
    CREATE TABLE IF NOT EXISTS minute_bars (
        period VARCHAR, symbol VARCHAR, session_date DATE, trade_time TIME, timestamp TIMESTAMP,
        open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume DOUBLE, amount DOUBLE,
        source VARCHAR, price_basis VARCHAR, volume_unit VARCHAR, bar_label VARCHAR, source_period VARCHAR
    );
    ALTER TABLE minute_bars ADD COLUMN IF NOT EXISTS source_period VARCHAR;
    CREATE TABLE IF NOT EXISTS calendar_bars (
        period VARCHAR, symbol VARCHAR, bucket_start DATE, trade_date DATE,
        open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume_shares DOUBLE, amount_cny DOUBLE,
        price_basis VARCHAR, source VARCHAR, source_period VARCHAR, PRIMARY KEY (period, symbol, bucket_start)
    );
    CREATE TABLE IF NOT EXISTS import_versions (period VARCHAR PRIMARY KEY, version VARCHAR NOT NULL);
    CREATE TABLE IF NOT EXISTS minute_import_versions (
        period VARCHAR, symbol VARCHAR, version VARCHAR NOT NULL, PRIMARY KEY (period, symbol)
    );
"""
_IMPORT_LOCK = Lock()
_ERROR_LIMIT = 40
_READ_BLOCK_SIZE = 1024 * 1024
_HEADER_LIMIT = 64 * 1024
_INVALID_UTF8 = re.compile(r"[\udc80-\udcff]")


class _InvalidCsv(ValueError):
    """无法使用源文件的表头或内容。"""


@dataclass(frozen=True)
class _Bars:
    table: str
    key: str
    date_column: str
    values: tuple[str, ...]
    scope: str
    insert_columns: str


_DAILY = _Bars(
    "daily_bars", "trade_date", "trade_date", (*_PRICES, "volume_shares", "amount_cny"),
    "TRUE", "symbol, trade_date, open, high, low, close, volume_shares, amount_cny, price_basis",
)
_MINUTE = _Bars(
    "minute_bars", "timestamp", "session_date", (*_PRICES, "volume", "amount"),
    "period = ?", "period, symbol, session_date, trade_time, timestamp, open, high, low, close, "
    "volume, amount, source, price_basis, volume_unit, bar_label, source_period",
)
_CALENDAR = _Bars(
    "calendar_bars", "bucket_start", "trade_date", ("trade_date", *_DAILY.values),
    "period = ?", "period, symbol, bucket_start, trade_date, open, high, low, close, "
    "volume_shares, amount_cny, price_basis, source, source_period",
)


@dataclass
class _Issues:
    rows: dict[str, tuple[int, int]] = field(default_factory=dict)

    def add(self, reason: str, line: int, count: int = 1) -> None:
        previous, first_line = self.rows.get(reason, (0, line))
        self.rows[reason] = (previous + count, min(first_line, line))

    def record(self, file: Path, report: dict) -> None:
        if not self.rows:
            return
        count = sum(count for count, _ in self.rows.values())
        report["invalid"] += count
        reasons = "；".join(
            f"{reason} {number} 行（如第 {line} 行）"
            for reason, (number, line) in sorted(self.rows.items(), key=lambda item: item[1][1])
        )
        _add_error(report, f"{file.name} 跳过 {count} 行。{reasons}")


def _add_error(report: dict, message: str) -> None:
    errors = report["errors"]
    if len(errors) < _ERROR_LIMIT:
        errors.append(message)
    elif len(errors) == _ERROR_LIMIT:
        errors.append("其余问题示例已省略，计数包含所有已识别的问题。")


def _notify(progress: Callable[[dict], None], report: dict) -> None:
    progress({**report, "errors": list(report["errors"])})


def _symbol_for(file: Path) -> tuple[str, str]:
    match = _FILENAME.fullmatch(file.name)
    if not match:
        raise _InvalidCsv("文件名应为 sh、sz 或 bj 加六位 A 股代码")
    exchange, code = match[1].upper(), match[2]
    return f"{code}.{exchange}", code


def _csv_layout(file: Path, daily: bool) -> tuple[int, dict[str, int], int]:
    required = ("day", "code" if daily else "clock", *_PRICES, "volume", "amount")
    with file.open("rb") as source:
        header = source.readline(_HEADER_LIMIT + 1)
        if not header or len(header) > _HEADER_LIMIT:
            raise _InvalidCsv("缺少 CSV 表头或表头过长")
        try:
            names = [name.strip().lower() for name in next(csv.reader(
                [header.decode("utf-8-sig").rstrip("\r\n")], strict=True
            ))]
        except (csv.Error, UnicodeError) as exc:
            raise _InvalidCsv("表头须为 UTF-8 编码的逗号分隔列") from exc
        positions = {}
        for name in required:
            matches = [index for index, actual in enumerate(names) if actual in _COLUMNS[name]]
            if len(matches) != 1:
                raise _InvalidCsv(f"表头缺少或重复出现「{_COLUMNS[name][0]}」")
            positions[name] = matches[0]
        # 对照物理记录数，发现解析器漏掉的空行或被坏引号吞掉的后续行。
        rows = 0
        last = b"\n"
        while block := source.read(_READ_BLOCK_SIZE):
            rows += block.count(b"\n")
            last = block[-1:]
    return len(names), positions, rows + (last != b"\n")


def _normalize_csv(
    file: Path, converted: Path, width: int, positions: dict[str, int], issues: _Issues,
) -> None:
    with file.open(encoding="utf-8-sig", errors="surrogateescape", newline=None) as source:
        with converted.open("w", encoding="utf-8", newline="") as destination:
            writer = csv.writer(destination, lineterminator="\n")
            writer.writerow(("line", *positions))
            next(source)  # 表头已检查。
            for line, text in enumerate(source, start=2):
                if _INVALID_UTF8.search(text):
                    issues.add("无效的 UTF-8", line)
                    continue
                try:
                    fields = next(csv.reader([text.rstrip("\n")], strict=True))
                except csv.Error:
                    issues.add("CSV 引号格式错误", line)
                    continue
                if len(fields) != width:
                    issues.add("CSV 列数与表头不符", line)
                    continue
                writer.writerow((line, *(fields[index] for index in positions.values())))


def _scan_csv(
    connection: duckdb.DuckDBPyConnection,
    file: Path,
    width: int,
    positions: dict[str, int],
    code: str,
    *,
    normalized: bool = False,
) -> int:
    daily = "code" in positions
    fields = ", ".join(f"trim(c{index}) AS {name}" for name, index in positions.items())
    line = "c0::BIGINT" if normalized else "row_number() OVER () + 1"
    columns = ", ".join(f"'c{index}': 'VARCHAR'" for index in range(width))
    price_type = "DECIMAL(18, 2)" if daily else "DOUBLE"
    prices = ", ".join(f"try_cast(raw.{name} AS {price_type}) AS {name}" for name in _PRICES)
    volume = "try_cast(raw.volume AS BIGINT)" if daily else "try_cast(raw.volume AS DOUBLE)"
    amount_type = "DECIMAL(18, 1)" if daily else "DOUBLE"
    volume_column, amount_column = _DAILY.values[-2:] if daily else _MINUTE.values[-2:]
    price_precision = " AND ".join(
        f"regexp_full_match(raw.{name}, '[+-]?[0-9]+(\\.[0-9]{{1,2}}0*)?')" for name in _PRICES
    )
    if daily:
        clock = ""
        code_check = """
            WHEN raw.code IS NULL OR NOT regexp_full_match(raw.code, '[0-9]{1,6}')
                OR lpad(raw.code, 6, '0') <> ? THEN '源股票代码与文件名不符'
        """
        time_check = ""
        precision_check = f"""
            WHEN NOT ({price_precision}) THEN '日线价格精度超过两位或格式无效'
            WHEN NOT regexp_full_match(raw.volume, '[+]?[0-9]+(\\.0+)?') THEN '日线成交量须为整股'
            WHEN NOT regexp_full_match(raw.amount, '[+]?[0-9]+(\\.[0-9]0*)?') THEN '日线成交额精度超过一位或格式无效'
        """
        key_columns = "parsed.trade_date"
    else:
        clock = ', try_cast(raw.clock AS TIME) AS trade_time'
        code_check = ""
        time_check = """
            WHEN parsed.trade_time IS NULL OR NOT regexp_full_match(raw.clock, '[0-9]{2}:[0-9]{2}(:[0-9]{2})?')
                OR parsed.trade_time >= TIME '24:00:00' THEN '时间标签格式无效'
        """
        precision_check = ""
        key_columns = "parsed.trade_date AS session_date, parsed.trade_time, parsed.trade_date + parsed.trade_time AS timestamp"
    # 先解析为文本再校验，保留空字段、精度错误及其源记录序号。
    return connection.execute(f"""
        CREATE OR REPLACE TEMP TABLE csv_bars AS
        WITH raw AS (
            SELECT {line} AS source_line, {fields}
            FROM read_csv(?, header = true, auto_detect = false, delim = ',', quote = '"', escape = '"',
                          columns = {{{columns}}}, parallel = false, hive_partitioning = false,
                          strict_mode = {'true' if normalized else 'false'})
        ), parsed AS (
            SELECT raw AS raw, source_line, try_cast(raw.day AS DATE) AS trade_date{clock}, {prices},
                   {volume} AS {volume_column}, try_cast(raw.amount AS {amount_type}) AS {amount_column}
            FROM raw
        )
        SELECT parsed.source_line, {key_columns}, parsed.open, parsed.high, parsed.low, parsed.close,
               parsed.{volume_column}, parsed.{amount_column},
               CASE
                   {code_check}
                   WHEN parsed.trade_date IS NULL OR NOT regexp_full_match(raw.day, '[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}')
                        THEN '交易日期格式无效'
                   {time_check}
                   WHEN NOT coalesce(
                       isfinite(parsed.open) AND isfinite(parsed.high) AND isfinite(parsed.low)
                       AND isfinite(parsed.close) AND isfinite(parsed.{volume_column}) AND isfinite(parsed.{amount_column}),
                       false) THEN '开高低收或成交量额缺失、非数值或超出范围'
                   WHEN parsed.{volume_column} < 0 OR parsed.{amount_column} < 0 THEN '成交量或成交额为负'
                   {precision_check}
                   WHEN parsed.high < greatest(parsed.open, parsed.low, parsed.close)
                        OR parsed.low > least(parsed.open, parsed.high, parsed.close) THEN '开高低收边界不一致'
               END AS issue
        FROM parsed
    """, [str(file), *([code] if daily else [])]).fetchone()[0]


def _stage_csv(
    connection: duckdb.DuckDBPyConnection, file: Path, code: str, scratch: Path, bars: _Bars, issues: _Issues,
    sequence: int, period: str,
) -> tuple[date | datetime | None, date | datetime | None, bool, Path | None]:
    width, positions, line_count = _csv_layout(file, bars is not _MINUTE)
    try:
        parsed_count = _scan_csv(connection, file, width, positions, code)
    except duckdb.InvalidInputException:
        parsed_count = -1
    if parsed_count != line_count:
        converted = scratch / f"{sequence}.normalized.csv"
        try:
            _normalize_csv(file, converted, width, positions, issues)
            normalized_positions = {name: index for index, name in enumerate(positions, start=1)}
            parsed_count = _scan_csv(connection, converted, len(positions) + 1, normalized_positions, code, normalized=True)
        finally:
            converted.unlink(missing_ok=True)
        if parsed_count + sum(count for count, _ in issues.rows.values()) != line_count:
            raise _InvalidCsv("实际读取记录数与文件行数不符，文件可能在读取时发生变化")
    if bars is _CALENDAR:
        unit = "week" if period == "weekly" else "month"
        connection.execute("""
            CREATE OR REPLACE TEMP TABLE csv_bars AS
            SELECT * REPLACE (
                CASE WHEN dayofweek(trade_date) IN (0, 6) THEN '日期不在交易日' ELSE issue END AS issue
            ), date_trunc(?, trade_date)::DATE AS bucket_start
            FROM csv_bars
        """, [unit])
    for reason, count, line in connection.execute("""
        SELECT issue, count(*), min(source_line) FROM csv_bars WHERE issue IS NOT NULL GROUP BY issue
    """).fetchall():
        issues.add(reason, line, count)
    minimum, maximum, increasing = connection.execute(f"""
        SELECT min({bars.key}), max({bars.key}), count_if({bars.key} <= previous) = 0
        FROM (
            SELECT {bars.key}, lag({bars.key}) OVER (ORDER BY source_line) AS previous
            FROM csv_bars WHERE issue IS NULL
        )
    """).fetchone()
    if minimum is not None:
        parquet = scratch / f"{sequence}.bars.parquet"
        connection.execute("""
            COPY (SELECT * EXCLUDE (issue) FROM csv_bars WHERE issue IS NULL)
            TO ? (FORMAT PARQUET, COMPRESSION SNAPPY)
        """, [str(parquet)])
    else:
        parquet = None
    return minimum, maximum, bool(increasing), parquet


def _legacy_files(
    period: str, daily: Path | None, intraday: Path | None, symbol: str | None, excluded: set[str],
) -> list[tuple[str, Path]]:
    if period == "daily":
        return [("", daily)] if daily is not None and daily.is_file() else []
    if intraday is None:
        return []
    manifest = intraday / "manifest.json"
    if period not in ("1min", "5min") or not manifest.is_file():
        return []
    try:
        symbols = json.loads(manifest.read_text(encoding="utf-8"))["periods"].get(period, {})
        if not isinstance(symbols, dict):
            raise ValueError("周期清单须为对象")
    except (AttributeError, KeyError, OSError, ValueError, TypeError) as exc:
        raise ValueError(f"无法读取旧分钟线清单 {manifest}：{exc}") from exc
    files = []
    candidates = sorted(symbols)
    if symbol is not None:
        candidates = [symbol] if symbol in symbols else []
    for candidate in candidates:
        if candidate in excluded:
            continue
        if not re.fullmatch(r"[0-9]{6}\.(SH|SZ|BJ)", candidate):
            raise ValueError(f"旧分钟线清单包含无效标的 {candidate}")
        source = intraday / period / f"{candidate}.parquet"
        if not source.is_file():
            raise FileNotFoundError(f"旧分钟线清单中的数据文件不存在：{source}")
        files.append((candidate, source))
    return files


def _seed_legacy(
    connection: duckdb.DuckDBPyConnection, bars: _Bars, period: str, legacy: list[tuple[str, Path]],
) -> None:
    for symbol, path in legacy:
        if bars is _DAILY:
            connection.execute(f"""
                INSERT INTO daily_bars
                SELECT {bars.insert_columns} FROM read_parquet(?, hive_partitioning = false)
                ORDER BY symbol, trade_date
            """, [str(path)])
        else:
            connection.execute(f"""
                INSERT INTO minute_bars ({bars.insert_columns})
                SELECT ?, ?, session_date, trade_time, timestamp, open, high, low, close, volume, amount,
                       source, price_basis, volume_unit, bar_label, NULL
                FROM read_parquet(?, hive_partitioning = false)
                ORDER BY timestamp
            """, [period, symbol, str(path)])


def _bounds(
    connection: duckdb.DuckDBPyConnection, bars: _Bars, period: str, symbol: str | None,
) -> dict[str, tuple[date | datetime, date | datetime]]:
    parameters = [] if bars is _DAILY else [period]
    symbol_filter = ""
    if symbol is not None:
        symbol_filter = "AND symbol = ?"
        parameters.append(symbol)
    return {
        symbol: (first, last)
        for symbol, first, last in connection.execute(f"""
            SELECT symbol, min({bars.key}), max({bars.key})
            FROM {bars.table} WHERE {bars.scope} {symbol_filter}
            GROUP BY symbol
        """, parameters).fetchall()
    }


def _latest_bound(bounds: dict[str, tuple[date | datetime, date | datetime]]) -> date | None:
    last = max((end for _, end in bounds.values()), default=None)
    return last.date() if isinstance(last, datetime) else last


def _merge_file(
    connection: duckdb.DuckDBPyConnection,
    bars: _Bars,
    period: str,
    symbol: str,
    staged: Path,
    minimum: date | datetime,
    maximum: date | datetime,
    increasing: bool,
    overlap: bool,
) -> tuple[int, int, int, int, date | datetime | None, date | datetime | None]:
    key = f'"{bars.key}"'
    incoming = f"SELECT {key}, source_line, {', '.join(bars.values)} FROM read_parquet(?, hive_partitioning = false)"
    native = "AND source IS DISTINCT FROM 'synthesized'" if bars is not _DAILY else ""
    existing = f"""
        SELECT {key}, {', '.join(bars.values)} FROM {bars.table}
        WHERE {bars.scope} AND symbol = ? AND {key} BETWEEN ? AND ? {native}
    """ if overlap else f"SELECT {key}, {', '.join(bars.values)} FROM {bars.table} WHERE FALSE"
    scope = ([period] if bars is not _DAILY else []) + [symbol, minimum, maximum] if overlap else []
    winner_filter = f"QUALIFY row_number() OVER (PARTITION BY {key} ORDER BY source_line) = 1"
    duplicates = conflicts = 0
    changed_first, changed_last = minimum, maximum
    if overlap or not increasing:
        def values(alias: str) -> str:
            return ", ".join(f"{alias}.{name}" for name in bars.values)

        # 每个输入行都与已入库值比较。没有已入库值时才采用本文件首个有效值。
        winner_cte = f", winners AS (SELECT * FROM incoming {winner_filter})" if not increasing else ""
        winner_join = f"LEFT JOIN winners w ON w.{key} = i.{key}" if not increasing else ""
        winner_case = f"WHEN w.source_line <> i.source_line THEN row({values('i')}) = row({values('w')})" if not increasing else ""
        duplicates, conflicts, changed_first, changed_last = connection.execute(f"""
            WITH incoming AS ({incoming}), existing AS ({existing}) {winner_cte}
            SELECT count(*) FILTER (WHERE duplicate), count(*) FILTER (WHERE NOT duplicate),
                   min(changed_key), max(changed_key)
            FROM (
                SELECT CASE
                    WHEN e.{key} IS NOT NULL THEN row({values('i')}) = row({values('e')})
                    {winner_case}
                END AS duplicate, CASE WHEN e.{key} IS NULL THEN i.{key} END AS changed_key
                FROM incoming i LEFT JOIN existing e ON e.{key} = i.{key} {winner_join}
            )
        """, [str(staged), *scope]).fetchone()
    if bars is _DAILY:
        projection = "?, i.trade_date, i.open, i.high, i.low, i.close, i.volume_shares, i.amount_cny, 'vendor_qfq'"
        identity = [symbol]
    else:
        identity = [period, symbol]
        if bars is _CALENDAR:
            projection = """?, ?, i.bucket_start, i.trade_date, i.open, i.high, i.low, i.close,
                            i.volume_shares, i.amount_cny, 'vendor_qfq', 'vendor_qfq', NULL"""
        else:
            projection = """?, ?, i.timestamp::DATE, i.timestamp::TIME, i.timestamp, i.open, i.high, i.low, i.close,
                            i.volume, i.amount, 'vendor_minute', 'source_unverified', 'source_raw', 'right', NULL"""
    winners = f"SELECT * FROM incoming {'' if increasing else winner_filter}"
    replaced = 0
    if bars is not _DAILY and overlap:
        assignments = ", ".join(f"{name} = i.{name}" for name in bars.values)
        metadata = ("source = 'vendor_qfq', price_basis = 'vendor_qfq'" if bars is _CALENDAR else
                    "source = 'vendor_minute', price_basis = 'source_unverified', volume_unit = 'source_raw', bar_label = 'right'")
        replaced = connection.execute(f"""
            WITH incoming AS ({incoming}), winners AS ({winners})
            UPDATE {bars.table} AS b SET {assignments}, {metadata}, source_period = NULL
            FROM winners i
            WHERE b.period = ? AND b.symbol = ? AND b.{key} = i.{key} AND b.source = 'synthesized'
              AND NOT EXISTS (
                  SELECT 1 FROM {bars.table} n WHERE n.period = b.period AND n.symbol = b.symbol
                    AND n.{key} = b.{key} AND n.source IS DISTINCT FROM 'synthesized'
              )
        """, [str(staged), *identity]).fetchone()[0]
    filter_existing = f"WHERE NOT EXISTS (SELECT 1 FROM existing e WHERE e.{key} = i.{key})" if overlap else ""
    ordering = f"ORDER BY i.{key}" if overlap or not increasing else ""
    added = connection.execute(f"""
        WITH incoming AS ({incoming}), existing AS ({existing})
        INSERT INTO {bars.table} ({bars.insert_columns})
        SELECT {projection} FROM ({winners}) i
        {filter_existing} {ordering}
    """, [str(staged), *scope, *identity]).fetchone()[0]
    return added, replaced, duplicates, conflicts, changed_first, changed_last


def _write_versions(
    connection: duckdb.DuckDBPyConnection, period: str, symbols: list[str],
) -> None:
    if symbols:
        connection.executemany("""
            INSERT INTO minute_import_versions VALUES (?, ?, ?)
            ON CONFLICT (period, symbol) DO UPDATE SET version = excluded.version
        """, [(period, symbol, uuid4().hex) for symbol in symbols])


def import_folder(
    database: Path,
    period: str,
    directory: Path,
    progress: Callable[[dict], None],
    *,
    legacy_daily: Path | None,
    legacy_intraday: Path | None,
) -> dict:
    """全量扫描周期目录。"""
    files = sorted(
        (file for file in directory.iterdir() if file.suffix.lower() == ".csv" and file.is_file()),
        key=lambda file: (file.name.casefold(), file.name),
    )
    return _import_files(database, period, files, progress, legacy_daily, legacy_intraday)


def import_symbol(
    database: Path, period: str, directory: Path, symbol: str, progress: Callable[[dict], None],
    *, legacy_intraday: Path | None, legacy_daily: Path | None = None,
) -> dict:
    """按标准文件名补入指定标的的行情。"""
    if period == "daily" or period not in _PERIODS:
        raise ValueError("数据补充仅支持分钟、周线和月线周期")
    if not re.fullmatch(r"[0-9]{6}\.(SH|SZ|BJ)", symbol):
        raise ValueError("标的代码格式无效")
    code, exchange = symbol.split(".")
    name = f"{exchange.lower()}{code}.csv"
    file = directory / name
    if not file.is_file():
        file = next(
            (entry for entry in directory.iterdir() if entry.name.casefold() == name and entry.is_file()),
            None,
        )
    if file is None:
        raise FileNotFoundError(f"目录中找不到 {name}")
    return _import_files(database, period, [file], progress, legacy_daily, legacy_intraday, symbol)


def _import_files(
    database: Path, period: str, files: list[Path], progress: Callable[[dict], None],
    legacy_daily: Path | None, legacy_intraday: Path | None, only_symbol: str | None = None,
) -> dict:
    from app.services.market_synthesis import _refresh_dependents

    if period not in _PERIODS:
        raise ValueError("不支持的行情周期")
    report = {
        "files_total": len(files), "files_done": 0, "added": 0, "replaced": 0, "duplicates": 0, "conflicts": 0,
        "invalid": 0, "errors": [], "previous_latest_date": None, "latest_date": None, "refreshed_periods": [],
    }
    _notify(progress, report)
    if not files:
        raise ValueError("所选目录没有直属的 CSV 文件，请选择对应周期的 CSV 目录。")
    bars = _DAILY if period == "daily" else _CALENDAR if period in _CALENDAR_PERIODS else _MINUTE
    database.parent.mkdir(parents=True, exist_ok=True)
    with _IMPORT_LOCK, TemporaryDirectory(prefix=".market-import-", dir=database.parent) as temporary:
        scratch = Path(temporary)
        with (
            connect_market_database(database) as target,
            duckdb.connect(config={"threads": 2, "memory_limit": "512MB", "temp_directory": str(scratch / "spill")}) as stage,
        ):
            target.begin()
            target.execute(_SCHEMA)
            version = target.execute("SELECT version FROM import_versions WHERE period = ?", [period]).fetchone()
            bounds = _bounds(target, bars, period, only_symbol)
            legacy = []
            if version is None:
                legacy = _legacy_files(period, legacy_daily, legacy_intraday, only_symbol, set(bounds))
            last = _latest_bound(bounds)
            if bars is _CALENDAR:
                last = target.execute(
                    "SELECT max(trade_date) FROM calendar_bars WHERE period = ? AND (? IS NULL OR symbol = ?)",
                    [period, only_symbol, only_symbol],
                ).fetchone()[0]
            if legacy:
                legacy_last = target.execute(f"""
                    SELECT max({bars.date_column}) FROM read_parquet(?, hive_partitioning = false)
                """, [[str(path) for _, path in legacy]]).fetchone()[0]
                if legacy_last is not None:
                    last = max(last, legacy_last) if last is not None else legacy_last
            report["previous_latest_date"] = report["latest_date"] = last.isoformat() if last is not None else None
            _notify(progress, report)
            seeded = False
            changed_dates: dict[str, tuple[date, date]] = {}
            skipped = 0
            for file in files:
                issues = _Issues()
                try:
                    symbol, code = _symbol_for(file)
                    minimum, maximum, increasing, parquet = _stage_csv(
                        stage, file, code, scratch, bars, issues, report["files_done"], period,
                    )
                except (_InvalidCsv, OSError, duckdb.IOException) as exc:
                    skipped += 1
                    detail = str(exc).splitlines()[0]
                    _add_error(report, f"{file.name} 跳过文件。{detail}")
                else:
                    if minimum is not None:
                        if legacy and not seeded:
                            _seed_legacy(target, bars, period, legacy)
                            bounds = _bounds(target, bars, period, only_symbol)
                            seeded = True
                        old = bounds.get(symbol)
                        overlap = old is not None and minimum <= old[1] and maximum >= old[0]
                        try:
                            added, replaced, duplicates, conflicts, changed_first, changed_last = _merge_file(
                                target, bars, period, symbol, parquet, minimum, maximum, increasing, overlap,
                            )
                        finally:
                            parquet.unlink()
                        report["added"] += added
                        report["replaced"] += replaced
                        report["duplicates"] += duplicates
                        report["conflicts"] += conflicts
                        if added or replaced:
                            bounds[symbol] = (min(old[0], minimum), max(old[1], maximum)) if old else (minimum, maximum)
                            earliest = changed_first.date() if isinstance(changed_first, datetime) else changed_first
                            latest = changed_last.date() if isinstance(changed_last, datetime) else changed_last
                            previous = changed_dates.get(symbol, (earliest, latest))
                            changed_dates[symbol] = (min(earliest, previous[0]), max(latest, previous[1]))
                            last = max(last, latest) if last is not None else latest
                            report["latest_date"] = last.isoformat()
                issues.record(file, report)
                report["files_done"] += 1
                _notify(progress, report)
            if skipped:
                report["errors"].insert(0, f"共跳过 {skipped} 个无法导入的 CSV 文件。")
            if not any(report[key] for key in ("added", "replaced", "duplicates", "conflicts")):
                _notify(progress, report)
                raise ValueError("所选目录没有可用的行情记录，请查看错误示例。")
            if only_symbol is None and (version is None or (bars is _DAILY and report["added"])):
                target.execute("""
                    INSERT INTO import_versions VALUES (?, ?)
                    ON CONFLICT (period) DO UPDATE SET version = excluded.version
                """, [period, uuid4().hex])
            if bars is not _DAILY:
                changed_symbols = set(changed_dates)
                if only_symbol is not None and seeded:
                    changed_symbols.add(only_symbol)
                _write_versions(target, period, sorted(changed_symbols))
            if bars is _CALENDAR and changed_dates:
                latest_date = target.execute(
                    "SELECT max(trade_date) FROM calendar_bars WHERE period = ? AND (? IS NULL OR symbol = ?)",
                    [period, only_symbol, only_symbol],
                ).fetchone()[0]
                report["latest_date"] = latest_date.isoformat()
            if changed_dates:
                report["refreshed_periods"] = _refresh_dependents(
                    target, period, changed_dates, legacy_daily, legacy_intraday,
                )
            target.commit()
        # The scratch directory is removed only after commit. No source file is
        # modified and a failed transaction leaves the previous database visible.
    return report
