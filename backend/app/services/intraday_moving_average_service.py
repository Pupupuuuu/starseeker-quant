from __future__ import annotations

import json
from bisect import bisect_left, bisect_right
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from threading import RLock
from typing import Any

import duckdb

from app.core.config import intraday_data_path
from app.services.detail_service import normalize_symbol
from app.services.intraday_service import (
    IntradayDataUnavailableError,
    IntradaySourceChangedError,
    _canonical_interval,
    _check_version,
    _database_source,
    _json_value,
    _parse_cursor,
)
from app.services.market_source import connect_market_database
from app.services.moving_average_service import _parse_periods


_CACHE_LIMIT = 12


@dataclass
class _IntradayAverageEntry:
    symbol: str
    interval: str
    source_version: str
    timestamps: tuple[str, ...]
    closes: tuple[float, ...]
    averages: OrderedDict[int, tuple[float | None, ...]] = field(default_factory=OrderedDict)

    def values(self, period: int) -> tuple[float | None, ...]:
        cached = self.averages.get(period)
        if cached is not None:
            self.averages.move_to_end(period)
            return cached
        prefix = [0.0]
        for close in self.closes:
            prefix.append(prefix[-1] + close)
        values = tuple(
            None if index + 1 < period else (prefix[index + 1] - prefix[index + 1 - period]) / period
            for index in range(len(self.closes))
        )
        self.averages[period] = values
        while len(self.averages) > 20:
            self.averages.popitem(last=False)
        return values


class IntradayMovingAverageService:
    """按分钟源版本缓存完整收盘序列，查询时只切片返回均线结果。"""

    def __init__(self) -> None:
        self._lock = RLock()
        self._entries: OrderedDict[tuple[Path, str, str, str], _IntradayAverageEntry] = OrderedDict()

    def calculate(
        self,
        symbol: str,
        interval: str,
        start: str,
        end: str,
        periods: str,
        source_version: str | None = None,
    ) -> dict[str, Any]:
        requested_periods = _parse_periods(periods)
        start_time = _parse_cursor(start)
        end_time = _parse_cursor(end)
        if start_time is None or end_time is None:
            raise ValueError("分钟均线范围须使用 ISO 8601 时间")
        if start_time > end_time:
            raise ValueError("开始时间不能晚于结束时间")
        normalized = normalize_symbol(symbol)
        canonical, directory = _canonical_interval(interval)
        source_path, current_source_version = self._source_details(normalized, directory, source_version)
        if source_version is not None and source_version != current_source_version:
            raise IntradaySourceChangedError("分钟线数据已更新，请重新加载")
        entry = self._entry(normalized, canonical, current_source_version, source_path)
        first = bisect_left(entry.timestamps, entry.timestamps[0] if start_time is None else _json_value(start_time))
        after = bisect_right(entry.timestamps, _json_value(end_time))
        averages = {str(period): entry.values(period) for period in requested_periods}

        def item(index: int) -> dict[str, Any]:
            return {
                "date": entry.timestamps[index],
                "values": {period: values[index] for period, values in averages.items()},
            }

        return {
            "symbol": normalized,
            "interval": canonical,
            "rows": [item(index) for index in range(first, after)],
            "previous": item(first - 1) if first > 0 else None,
            "source_version": current_source_version,
            "total_count": len(entry.timestamps),
        }

    def _source_details(self, symbol: str, directory: str, expected: str | None) -> tuple[Path, str]:
        database = _database_source(symbol, directory)
        if database is not None and (expected is None or expected == database[1]):
            path, version, has_rows = database
            if not has_rows:
                raise IntradayDataUnavailableError(f"{symbol} 尚未导入{directory}数据")
            return path, version
        root = intraday_data_path()
        if root is None:
            if database is not None:
                raise IntradaySourceChangedError("分钟线数据已更新，请重新加载")
            raise IntradayDataUnavailableError(f"当前行情库暂无 {symbol} 的{directory}数据")
        root = root.resolve()
        manifest_path = root / "manifest.json"
        source_path = root / directory / f"{symbol}.parquet"
        if database is not None and (not manifest_path.is_file() or not source_path.is_file()):
            raise IntradaySourceChangedError("分钟线数据已更新，请重新加载")
        if not manifest_path.is_file():
            raise IntradayDataUnavailableError(f"分钟线清单不存在：{manifest_path}")
        if not source_path.is_file():
            raise IntradayDataUnavailableError(f"分钟线数据不存在：{source_path}")
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            source_version = manifest["periods"][directory][symbol]["source_version"]
        except (KeyError, TypeError, ValueError, OSError, json.JSONDecodeError) as exc:
            raise IntradayDataUnavailableError(f"读取分钟线清单失败：{exc}") from exc
        return source_path, source_version

    def forming_values(
        self, symbol: str, interval: str, timestamp: str, close: float, periods: list[int], source_version: str,
    ) -> dict[str, float | None]:
        canonical, directory = _canonical_interval(interval)
        source_path, version = self._source_details(symbol, directory, source_version)
        if source_version != version:
            raise IntradaySourceChangedError("分钟线数据已更新，请重新加载")
        entry = self._entry(symbol, canonical, version, source_path)
        end = bisect_left(entry.timestamps, timestamp)
        return {
            str(period): (sum(entry.closes[end - period + 1:end]) + close) / period if end >= period - 1 else None
            for period in periods
        }

    def _entry(self, symbol: str, interval: str, source_version: str, source_path: Path) -> _IntradayAverageEntry:
        key = (source_path, symbol, interval, source_version)
        with self._lock:
            cached = self._entries.get(key)
            if cached is not None:
                self._entries.move_to_end(key)
                return cached
            try:
                if source_path.suffix == ".duckdb":
                    with connect_market_database(source_path) as connection:
                        _check_version(connection, symbol, interval, source_version)
                        records = connection.execute(
                            """SELECT timestamp, close FROM minute_bars
                            WHERE period = ? AND symbol = ? ORDER BY timestamp""",
                            [interval, symbol],
                        ).fetchall()
                else:
                    with duckdb.connect() as connection:
                        records = connection.execute(
                            "SELECT timestamp, close FROM read_parquet(?) ORDER BY timestamp",
                            [str(source_path)],
                        ).fetchall()
            except IntradaySourceChangedError:
                raise
            except (duckdb.Error, OSError, ValueError) as exc:
                raise IntradayDataUnavailableError(f"读取分钟均线数据失败：{exc}") from exc
            entry = _IntradayAverageEntry(
                symbol=symbol,
                interval=interval,
                source_version=source_version,
                timestamps=tuple(_json_value(record[0]) for record in records),
                closes=tuple(float(record[1]) for record in records),
            )
            self._entries[key] = entry
            while len(self._entries) > _CACHE_LIMIT:
                self._entries.popitem(last=False)
            return entry

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
