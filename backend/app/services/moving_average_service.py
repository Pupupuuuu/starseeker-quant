from __future__ import annotations

from bisect import bisect_left, bisect_right
from datetime import date
from typing import Any

from app.services.detail_service import get_detail_snapshot, normalize_symbol
from app.services.detail_snapshot import DetailSnapshot


DEFAULT_MOVING_AVERAGE_PERIODS = "5,10,20,30,60,120,250"


def _parse_periods(value: str) -> list[int]:
    parts = value.split(",")
    if not 1 <= len(parts) <= 10:
        raise ValueError("均线周期须填写 1 至 10 个不重复的正整数")
    if any(not part.strip().isdecimal() for part in parts):
        raise ValueError("均线周期须为 1 至 10000 的整数")
    periods = [int(part) for part in parts]
    if any(period < 1 or period > 10000 for period in periods):
        raise ValueError("均线周期须为 1 至 10000 的整数")
    if len(set(periods)) != len(periods):
        raise ValueError("均线周期不能重复")
    return periods


class MovingAverageService:
    def calculate(
        self,
        symbol: str,
        start: date,
        end: date,
        periods: str = DEFAULT_MOVING_AVERAGE_PERIODS,
        snapshot_version: str | None = None,
    ) -> dict[str, Any]:
        if start > end:
            raise ValueError("开始日期不能晚于结束日期")
        requested_periods = _parse_periods(periods)
        normalized = normalize_symbol(symbol)
        snapshot = get_detail_snapshot(normalized, snapshot_version)
        result = _moving_average_rows(snapshot, start, end, requested_periods, len(snapshot.dates))
        return {**result, "snapshot_version": snapshot.version}

    def calculate_visible(
        self, snapshot: DetailSnapshot, start: date, end: date, periods: str, visible_count: int,
    ) -> dict[str, Any]:
        if start > end:
            raise ValueError("开始日期不能晚于结束日期")
        return _moving_average_rows(snapshot, start, end, _parse_periods(periods), visible_count)


def _moving_average_rows(
    snapshot: DetailSnapshot, start: date, end: date, periods: list[int], visible_count: int,
) -> dict[str, Any]:
    first = bisect_left(snapshot.dates, start.isoformat(), hi=visible_count)
    after = bisect_right(snapshot.dates, end.isoformat(), hi=visible_count)
    averages = {str(period): snapshot.averages(period) for period in periods}

    def item(index: int) -> dict[str, Any]:
        return {
            "date": snapshot.dates[index],
            "values": {period: values[index] for period, values in averages.items()},
        }

    return {
        "symbol": snapshot.symbol,
        "rows": [item(index) for index in range(first, after)],
        "previous": item(first - 1) if first > 0 else None,
    }
