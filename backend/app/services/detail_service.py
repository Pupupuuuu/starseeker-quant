from __future__ import annotations

import re
from bisect import bisect_left
from datetime import date
from decimal import Decimal
from functools import lru_cache
from pathlib import Path
from typing import Any

import duckdb

from app.core.config import instrument_data_path
from app.services.detail_snapshot import DetailSnapshot, DetailSnapshotError, detail_snapshot_cache


class DetailDataUnavailableError(RuntimeError):
    """详情页日 K 数据不存在或无法读取。"""


class DetailSnapshotChangedError(ValueError):
    """详情源数据变化，需要重新加载，不能拼接两个版本。"""


def normalize_symbol(symbol: str) -> str:
    value = symbol.strip().upper()
    if "." not in value:
        if value.startswith(("6", "68")):
            value = f"{value}.SH"
        elif value.startswith(("0", "3")):
            value = f"{value}.SZ"
        elif value.startswith(("4", "8", "92")):
            value = f"{value}.BJ"
    if not re.fullmatch(r"\d{6}\.(?:SH|SZ|BJ)", value):
        raise ValueError("无法识别标的代码")
    return value


def get_detail_snapshot(symbol: str, snapshot_version: str | None = None) -> DetailSnapshot:
    try:
        snapshot = detail_snapshot_cache.get(symbol)
        if snapshot_version is not None and snapshot.version != snapshot_version:
            legacy = detail_snapshot_cache.get_legacy(symbol, snapshot_version)
            if legacy is not None:
                return legacy
    except DetailSnapshotError as exc:
        raise DetailDataUnavailableError(str(exc)) from exc
    if snapshot_version is not None and snapshot_version != snapshot.version:
        raise DetailSnapshotChangedError("日线数据已更新，请重新加载详情")
    return snapshot


@lru_cache(maxsize=1)
def _load_names(path: Path, mtime_ns: int, size: int) -> dict[str, str]:
    with duckdb.connect() as connection:
        return dict(connection.execute("SELECT symbol, name FROM read_parquet(?)", [str(path)]).fetchall())


def _instrument_names() -> dict[str, str]:
    path = instrument_data_path().resolve()
    try:
        if not path.is_file():
            return {}
        info = path.stat()
        return _load_names(path, info.st_mtime_ns, info.st_size)
    except (duckdb.Error, OSError) as exc:
        raise DetailDataUnavailableError(f"读取证券名称失败：{exc}") from exc


def _quote(snapshot: DetailSnapshot, end: int) -> dict[str, Any] | None:
    if end == 0:
        return None
    latest = snapshot.rows[end - 1]
    close = Decimal(str(latest["close"]))
    previous = Decimal(str(snapshot.rows[end - 2]["close"])) if end > 1 else None
    change = close - previous if previous is not None else None
    return {
        "trade_date": latest["date"], "close": float(close),
        "previous_close": float(previous) if previous is not None else None,
        "change": float(change) if change is not None else None,
        "change_percent": float(change / previous * 100) if previous else None,
    }


class DetailService:
    def daily(
        self,
        symbol: str,
        limit: int = 300,
        before: date | None = None,
        snapshot_version: str | None = None,
        around: date | None = None,
    ) -> dict[str, Any]:
        if type(limit) is not int or not 30 <= limit <= 1000:
            raise ValueError("每批日线数量须为 30 至 1000")
        if before is not None and around is not None:
            raise ValueError("before 和 around 不能同时指定")
        normalized = normalize_symbol(symbol)
        snapshot = get_detail_snapshot(normalized, snapshot_version)
        if around is not None and snapshot.rows:
            anchor_index = min(bisect_left(snapshot.dates, around.isoformat()), len(snapshot.rows) - 1)
            start = max(0, anchor_index - limit // 2)
            end = min(len(snapshot.rows), start + limit)
            start = max(0, end - limit)
        else:
            end = bisect_left(snapshot.dates, before.isoformat()) if before is not None else len(snapshot.rows)
            start = max(0, end - limit)
        rows = [dict(row) for row in snapshot.rows[start:end]]
        quote_end = len(snapshot.rows) if around is not None else end
        return {
            "symbol": normalized,
            "name": _instrument_names().get(normalized),
            "rows": rows,
            "quote": _quote(snapshot, quote_end) if rows else None,
            "as_of": rows[-1]["date"] if rows else None,
            "source": "vendor-qfq",
            "has_more": start > 0,
            "oldest_date": rows[0]["date"] if rows else None,
            "newest_date": rows[-1]["date"] if rows else None,
            "snapshot_version": snapshot.version,
            "total_count": len(snapshot.rows),
        }
