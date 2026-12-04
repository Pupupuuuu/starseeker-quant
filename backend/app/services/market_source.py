from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from threading import Lock
from time import sleep

import duckdb

from app.core.config import market_database_path


class MarketDatabaseBusyError(RuntimeError):
    """本地行情库的文件锁暂时无法取得。"""


_MARKET_OPEN_LOCK = Lock()
_LOCK_RETRY_DELAYS = (0.05, 0.1, 0.2)
_LOCK_ERRORS = ("could not set lock", "conflicting lock", "being used by another process", "另一个程序正在使用此文件")


def connect_market_database(path: Path) -> duckdb.DuckDBPyConnection:
    resolved_path = str(path.resolve())
    for delay in (*_LOCK_RETRY_DELAYS, None):
        try:
            # DuckDB 1.5.6 在最后一个连接关闭时并发开库可能发生句柄冲突。
            with _MARKET_OPEN_LOCK:
                return duckdb.connect(resolved_path)
        except duckdb.IOException as exc:
            if not any(message in str(exc).lower() for message in _LOCK_ERRORS):
                raise
            if delay is None:
                raise MarketDatabaseBusyError("行情数据库暂被其他进程占用，请稍后重试。") from exc
            sleep(delay)


def _has_table(connection: duckdb.DuckDBPyConnection, name: str) -> bool:
    return bool(connection.execute(
        "SELECT count(*) FROM information_schema.tables WHERE table_name = ?", [name],
    ).fetchone()[0])


def imported_version(connection: duckdb.DuckDBPyConnection, period: str) -> str | None:
    if not _has_table(connection, "import_versions"):
        return None
    row = connection.execute("SELECT version FROM import_versions WHERE period = ?", [period]).fetchone()
    return row[0] if row else None


def imported_minute_version(connection: duckdb.DuckDBPyConnection, period: str, symbol: str) -> str | None:
    if _has_table(connection, "minute_import_versions"):
        row = connection.execute(
            "SELECT version FROM minute_import_versions WHERE period = ? AND symbol = ?", [period, symbol],
        ).fetchone()
        if row:
            return row[0]
    # 老库保存的周期版本继续供尚未补过数据的标的使用。
    return imported_version(connection, period)


def imported_minute_versions(
    connection: duckdb.DuckDBPyConnection, periods: tuple[str, ...], symbol: str,
) -> dict[str, str]:
    versions: dict[str, str] = {}
    if periods and _has_table(connection, "minute_import_versions"):
        versions.update(connection.execute("""
            SELECT period, version FROM minute_import_versions
            WHERE symbol = ? AND period IN (SELECT unnest(?::VARCHAR[]))
        """, [symbol, list(periods)]).fetchall())
    remaining = [period for period in periods if period not in versions]
    if remaining and _has_table(connection, "import_versions"):
        versions.update(connection.execute("""
            SELECT period, version FROM import_versions WHERE period IN (SELECT unnest(?::VARCHAR[]))
        """, [remaining]).fetchall())
    return versions


def daily_source(legacy: Path | None) -> tuple[Path | None, str | None]:
    database = market_database_path()
    if database is not None and database.is_file():
        with connect_market_database(database) as connection:
            version = imported_version(connection, "daily")
        if version is not None:
            return database, version
    return (legacy.resolve() if legacy is not None else None), None


@contextmanager
def connect_daily(path: Path | str) -> Iterator[duckdb.DuckDBPyConnection]:
    path = Path(path)
    database = path.suffix == ".duckdb"
    with (connect_market_database(path) if database else duckdb.connect()) as connection:
        if not database:
            connection.read_parquet(str(path)).create_view("daily_bars")
        yield connection
