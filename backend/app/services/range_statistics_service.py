from __future__ import annotations

from bisect import bisect_left, bisect_right
from datetime import date
from typing import Any

from app.services.detail_service import get_detail_snapshot, normalize_symbol
from app.services.detail_snapshot import DetailSnapshot


class RangeStatisticsService:
    def calculate(self, symbol: str, start: date, end: date) -> dict[str, Any]:
        if start > end:
            raise ValueError("开始日期不能晚于结束日期")
        snapshot = get_detail_snapshot(normalize_symbol(symbol))
        return self.calculate_visible(snapshot, start, end, len(snapshot.dates))

    def calculate_visible(
        self, snapshot: DetailSnapshot, start: date, end: date, visible_count: int,
    ) -> dict[str, Any]:
        if start > end:
            raise ValueError("开始日期不能晚于结束日期")
        first = bisect_left(snapshot.dates, start.isoformat(), hi=visible_count)
        after = bisect_right(snapshot.dates, end.isoformat(), hi=visible_count)
        rows = snapshot.rows[first:after]
        count = len(rows)
        start_price = rows[0]["open"] if rows else None
        end_price = rows[-1]["close"] if rows else None
        highest_price = max((row["high"] for row in rows), default=None)
        lowest_price = min((row["low"] for row in rows), default=None)
        average_close = sum(row["close"] for row in rows) / count if count else None
        bearish_count = sum(row["close"] < row["open"] for row in rows)
        bullish_count = sum(row["close"] > row["open"] for row in rows)
        # 价格统计沿用前复权 OHLC；均价不混用原始成交额与成交量口径。
        change_percent = (end_price - start_price) / start_price * 100 if start_price else None
        amplitude_percent = (highest_price - lowest_price) / start_price * 100 if start_price else None
        return {
            "symbol": snapshot.symbol,
            "start_date": rows[0]["date"] if rows else None,
            "end_date": rows[-1]["date"] if rows else None,
            "count": count,
            "start_price": start_price,
            "end_price": end_price,
            "highest_price": highest_price,
            "lowest_price": lowest_price,
            "average_close": average_close,
            "change_percent": change_percent,
            "amplitude_percent": amplitude_percent,
            "volume_shares": sum(row["volume_shares"] for row in rows),
            "amount_cny": sum(row["amount_cny"] for row in rows),
            "bearish_count": bearish_count,
            "bullish_count": bullish_count,
            "flat_count": count - bearish_count - bullish_count,
            "previous_start_date": snapshot.dates[first - 1] if rows and first else None,
            "next_start_date": snapshot.dates[first + 1] if rows and first + 1 < visible_count else None,
            "previous_end_date": snapshot.dates[after - 2] if rows and after > 1 else None,
            "next_end_date": snapshot.dates[after] if rows and after < visible_count else None,
        }
