from __future__ import annotations

import json
from array import array
from bisect import bisect_left
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from functools import lru_cache
from math import isnan
from pathlib import Path
from typing import Any

import duckdb

from app.core.config import intraday_data_path, market_database_path
from app.services.detail_indicators import detail_indicator_columns
from app.services.detail_service import DetailDataUnavailableError, _instrument_names, normalize_symbol
from app.services.market_source import connect_market_database, imported_minute_version


class IntradayDataUnavailableError(RuntimeError):
    """分钟线标准化数据不存在或无法读取。"""


class IntradaySourceChangedError(ValueError):
    """分钟线源版本变化，不能拼接不同版本。"""


_INTERVALS = {
    "1m": "1min",
    "1min": "1min",
    "5m": "5min",
    "5min": "5min",
    "15m": "15min",
    "15min": "15min",
    "30m": "30min",
    "30min": "30min",
    "60m": "60min",
    "60min": "60min",
}
_MARKET_COLUMNS = (
    "session_date", "trade_time", "timestamp", "open", "high", "low", "close",
    "volume", "amount", "source", "price_basis", "volume_unit", "bar_label",
)
_ROW_COLUMNS = (
    *_MARKET_COLUMNS,
    "volume_ma5", "volume_ma10", "macd_dif", "macd_dea", "macd_hist",
    "rsi_6", "rsi_14", "rsi_24", "kdj_k", "kdj_d", "kdj_j",
)
_EPOCH = datetime(1970, 1, 1)
_MICROSECOND = timedelta(microseconds=1)


@dataclass(frozen=True)
class _DatabaseIndicators:
    timestamps: array
    columns: dict[str, array]


def _canonical_interval(interval: str) -> tuple[str, str]:
    value = interval.strip().lower()
    directory = _INTERVALS.get(value)
    if directory is None:
        raise ValueError("分钟周期仅支持 1m、5m、15m、30m 或 60m")
    return directory, directory


def _parse_cursor(value: str | None) -> datetime | None:
    if value is None:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("时间游标须使用 ISO 8601 格式") from exc
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(timezone(timedelta(hours=8))).replace(tzinfo=None)
    return parsed


def _json_value(value: Any) -> Any:
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, datetime):
        return value.isoformat(sep="T")
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return value


def _legacy_item(root: Path | None, symbol: str, period: str) -> dict[str, Any] | None:
    if root is None:
        return None
    manifest_path = root / "manifest.json"
    if not manifest_path.is_file():
        return None
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    return manifest["periods"].get(period, {}).get(symbol)


def _database_source(symbol: str, period: str) -> tuple[Path, str, bool] | None:
    path = market_database_path()
    if path is None or not path.is_file():
        return None
    path = path.resolve()
    try:
        with connect_market_database(path) as connection:
            connection.begin()
            version = imported_minute_version(connection, period, symbol)
            if version is None:
                return None
            has_rows = connection.execute(
                "SELECT EXISTS (SELECT 1 FROM minute_bars WHERE period = ? AND symbol = ?)",
                [period, symbol],
            ).fetchone()[0]
            return path, version, has_rows
    except duckdb.Error as exc:
        raise IntradayDataUnavailableError(f"读取分钟线数据库失败：{exc}") from exc


def _check_version(
    connection: duckdb.DuckDBPyConnection, symbol: str, period: str, version: str,
) -> None:
    connection.begin()
    if imported_minute_version(connection, period, symbol) != version:
        raise IntradaySourceChangedError("分钟线数据已更新，请重新加载")


@lru_cache(maxsize=3)
def _database_indicators(
    path: Path, symbol: str, period: str, version: str,
) -> _DatabaseIndicators:
    timestamps = array("q")
    highs, lows, closes, volumes = (array("d") for _ in range(4))
    with connect_market_database(path) as connection:
        _check_version(connection, symbol, period, version)
        query = connection.execute("""
            SELECT epoch_us(timestamp), high, low, close, volume FROM minute_bars
            WHERE period = ? AND symbol = ? ORDER BY timestamp
        """, [period, symbol])
        while records := query.fetchmany(8192):
            for timestamp, high, low, close, volume in records:
                timestamps.append(timestamp)
                highs.append(high)
                lows.append(low)
                closes.append(close)
                volumes.append(volume)
    # 全历史只缓存数值列，行情对象只为当前分页展开。
    missing = float("nan")
    columns = {
        name.removesuffix("_shares"): array("d", (missing if value is None else value for value in values))
        for name, values in detail_indicator_columns(highs, lows, closes, volumes)
    }
    return _DatabaseIndicators(timestamps, columns)


def _minute_records(records: list[tuple]) -> list[dict[str, Any]]:
    return [dict(zip(_MARKET_COLUMNS, map(_json_value, record), strict=True)) for record in records]


def _database_page(
    path: Path, symbol: str, period: str, version: str, cursor: datetime | None, limit: int,
) -> tuple[list[dict], bool, str, str, int]:
    indicators = _database_indicators(path, symbol, period, version)
    timestamps = indicators.timestamps
    end = len(timestamps) if cursor is None else bisect_left(timestamps, (cursor - _EPOCH) // _MICROSECOND)
    start = max(0, end - limit)
    rows = []
    if start < end:
        with connect_market_database(path) as connection:
            _check_version(connection, symbol, period, version)
            records = connection.execute(f"""
                SELECT {', '.join(_MARKET_COLUMNS)} FROM minute_bars
                WHERE period = ? AND symbol = ? AND timestamp BETWEEN ? AND ? ORDER BY timestamp
            """, [period, symbol, _EPOCH + timestamps[start] * _MICROSECOND,
                  _EPOCH + timestamps[end - 1] * _MICROSECOND]).fetchall()
        rows = _minute_records(records)
        for index, row in enumerate(rows, start):
            for key, column in indicators.columns.items():
                value = column[index]
                row[key] = None if isnan(value) else value
    minimum = (_EPOCH + timestamps[0] * _MICROSECOND).isoformat()
    maximum = (_EPOCH + timestamps[-1] * _MICROSECOND).isoformat()
    return rows, start > 0, minimum, maximum, len(timestamps)


class IntradayService:
    def source_version(self, symbol: str, interval: str, expected: str | None = None) -> str | None:
        """查询已入库的版本。未导入的周期或标的可以没有记录。"""
        _, directory = _canonical_interval(interval)
        normalized = normalize_symbol(symbol)
        database = _database_source(normalized, directory)
        if database is not None and (expected is None or expected == database[1]):
            return database[1] if database[2] else None
        root = intraday_data_path()
        try:
            item = _legacy_item(root, normalized, directory)
            if item is None or root is None:
                return database[1] if database is not None and database[2] else None
            if not (root / directory / f"{normalized}.parquet").is_file():
                raise IntradayDataUnavailableError("分钟线清单中的行情文件不存在。")
            return item["source_version"]
        except (AttributeError, KeyError, TypeError, ValueError, OSError) as exc:
            raise IntradayDataUnavailableError(f"读取分钟线清单失败：{exc}") from exc

    def session_bars(self, symbol: str, interval: str, trade_date: str, source_version: str) -> list[dict[str, Any]]:
        """回放推进只读取当日原始 K 线。"""
        _, period = _canonical_interval(interval)
        normalized = normalize_symbol(symbol)
        session = date.fromisoformat(trade_date)
        database = _database_source(normalized, period)
        if database is not None and database[1] == source_version and database[2]:
            try:
                with connect_market_database(database[0]) as connection:
                    _check_version(connection, normalized, period, source_version)
                    records = connection.execute(f"""
                        SELECT {', '.join(_MARKET_COLUMNS)} FROM minute_bars
                        WHERE period = ? AND symbol = ? AND session_date = ? ORDER BY timestamp
                    """, [period, normalized, session]).fetchall()
            except duckdb.Error as exc:
                raise IntradayDataUnavailableError(f"读取当天分钟线失败：{exc}") from exc
            return _minute_records(records)

        tomorrow = (session + timedelta(days=1)).isoformat()
        result = self.bars(normalized, period, 300, before=tomorrow, source_version=source_version)
        return [bar for bar in result["rows"] if bar["session_date"] == trade_date]

    def bars(
        self,
        symbol: str,
        interval: str,
        limit: int = 300,
        before: str | None = None,
        source_version: str | None = None,
    ) -> dict[str, Any]:
        if type(limit) is not int or not 30 <= limit <= 1000:
            raise ValueError("每批分钟线数量须为 30 至 1000")
        canonical, directory = _canonical_interval(interval)
        normalized = normalize_symbol(symbol)
        cursor = _parse_cursor(before)
        database = _database_source(normalized, directory)
        if database is not None and (source_version is None or source_version == database[1]):
            path, version, has_rows = database
            if not has_rows:
                raise IntradayDataUnavailableError(f"{normalized} 尚未导入{canonical}数据")
            try:
                rows, more, minimum, maximum, count = _database_page(path, normalized, directory, version, cursor, limit)
            except duckdb.Error as exc:
                raise IntradayDataUnavailableError(f"读取分钟线数据库失败：{exc}") from exc
            return self._response(normalized, canonical, rows, more, version, minimum, maximum, count)
        root = intraday_data_path()
        if root is None:
            if database is not None:
                raise IntradaySourceChangedError("分钟线数据已更新，请重新加载")
            raise IntradayDataUnavailableError(f"当前行情库暂无 {normalized} 的{canonical}数据")
        root = root.resolve()
        manifest_path = root / "manifest.json"
        source_path = root / directory / f"{normalized}.parquet"
        if database is not None and (not manifest_path.is_file() or not source_path.is_file()):
            raise IntradaySourceChangedError("分钟线数据已更新，请重新加载")
        if not manifest_path.is_file():
            raise IntradayDataUnavailableError(f"分钟线清单不存在：{manifest_path}")
        if not source_path.is_file():
            raise IntradayDataUnavailableError(f"分钟线数据不存在：{source_path}")
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            item = manifest["periods"][directory][normalized]
            current_source_version = item["source_version"]
            if source_version is not None and source_version != current_source_version:
                raise IntradaySourceChangedError("分钟线数据已更新，请重新加载")
            total_count = int(item["row_count"])
            minimum = item["min_timestamp"]
            maximum = item["max_timestamp"]
            query = f"""
                SELECT
                    session_date, trade_time, timestamp, open, high, low, close,
                    volume, amount, source, price_basis, volume_unit, bar_label,
                    volume_ma5, volume_ma10, macd_dif, macd_dea, macd_hist,
                    rsi_6, rsi_14, rsi_24, kdj_k, kdj_d, kdj_j
                FROM read_parquet(?)
                {"WHERE timestamp < ?" if cursor is not None else ""}
                ORDER BY timestamp DESC
                LIMIT ?
            """
            parameters: list[Any] = [str(source_path)]
            if cursor is not None:
                parameters.append(cursor)
            parameters.append(limit + 1)
            with duckdb.connect() as connection:
                records = connection.execute(query, parameters).fetchall()
        except IntradaySourceChangedError:
            raise
        except (KeyError, TypeError, ValueError, OSError, duckdb.Error) as exc:
            raise IntradayDataUnavailableError(f"读取分钟线数据失败：{exc}") from exc

        has_more = len(records) > limit
        rows = [
            {column: _json_value(value) for column, value in zip(_ROW_COLUMNS, record, strict=True)}
            for record in reversed(records[:limit])
        ]
        return self._response(normalized, canonical, rows, has_more, current_source_version, minimum, maximum, total_count)

    @staticmethod
    def _response(
        normalized: str, canonical: str, rows: list[dict[str, Any]], has_more: bool,
        current_source_version: str, minimum: str, maximum: str, total_count: int,
    ) -> dict[str, Any]:
        try:
            name = _instrument_names().get(normalized)
        except DetailDataUnavailableError as exc:
            raise IntradayDataUnavailableError(str(exc)) from exc

        return {
            "symbol": normalized,
            "name": name,
            "interval": canonical,
            "rows": rows,
            "has_more": has_more,
            "source_version": current_source_version,
            "source": "vendor_minute",
            "oldest_timestamp": rows[0]["timestamp"] if rows else None,
            "newest_timestamp": rows[-1]["timestamp"] if rows else None,
            "min_timestamp": minimum,
            "max_timestamp": maximum,
            "total_count": total_count,
        }
