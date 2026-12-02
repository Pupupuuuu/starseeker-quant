from __future__ import annotations

import base64
import hashlib
import json
import stat
from dataclasses import dataclass
from datetime import date
from functools import lru_cache
from pathlib import Path
from typing import Any

import duckdb

from app.core.config import instrument_data_path, market_data_path, uses_legacy_market_data
from app.services.market_snapshot import MarketSnapshot, MarketSnapshotError, market_snapshot_cache
from app.services.market_source import connect_daily, daily_source


class MarketDataUnavailableError(RuntimeError):
    """行情文件不存在或无法读取。"""


class InvalidMarketCursorError(ValueError):
    """游标无法解析或与当前查询条件不匹配。"""


class SnapshotChangedError(InvalidMarketCursorError):
    """行情快照或排序条件变化，需要重新加载列表。"""


@dataclass(frozen=True)
class MarketQuery:
    category: str = "all"
    trade_date: str = "latest"
    limit: int = 100
    cursor: str | None = None
    filters: tuple[str, ...] = ()
    sort: str = "change_percent"
    order: str = "desc"
    snapshot_version: str | None = None


_CATEGORIES = {
    "all", "sh_a", "sz_a", "bj_a", "gem", "star", "cdr", "risk",
    "b_share", "stock_transfer", "etf", "lof", "money_fund",
}
_FILTERS = {"main_board", "gem", "star", "bj"}
_ITEM_COLUMNS = (
    "symbol", "trade_date", "open", "high", "low", "close", "previous_close",
    "change", "change_percent", "volume_shares", "amount_cny",
)
_SORT_FIELDS = set(_ITEM_COLUMNS) - {"trade_date"}
_MARKET_SOURCE = "vendor-qfq"
_CatalogFileVersion = tuple[Path, int, int]
_DailyCatalogVersion = _CatalogFileVersion | tuple[Path, str]


def _encode_cursor(position: int, fingerprint: str) -> str:
    payload = {"position": position, "fingerprint": fingerprint}
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _decode_cursor(cursor: str, fingerprint: str) -> int:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded).decode())
        position = payload["position"]
        saved_fingerprint = payload["fingerprint"]
    except (ValueError, KeyError, TypeError) as exc:
        raise InvalidMarketCursorError("游标无效，请重新加载列表") from exc
    if type(position) is not int or not 0 <= position < 2**63 or not isinstance(saved_fingerprint, str):
        raise InvalidMarketCursorError("游标无效，请重新加载列表")
    if saved_fingerprint != fingerprint:
        raise SnapshotChangedError("行情数据或查询条件已变化，请重新加载列表")
    return position


def _catalog_file_version(path: Path) -> _CatalogFileVersion | None:
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    if stat.S_ISREG(info.st_mode):
        return path, info.st_mtime_ns, info.st_size
    return None


@lru_cache(maxsize=1)
def _load_name_catalog(version: _CatalogFileVersion | None) -> dict[str, str]:
    if version is None:
        return {}
    with duckdb.connect() as connection:
        return dict(connection.execute("SELECT symbol, name FROM read_parquet(?)", [str(version[0])]).fetchall())


@lru_cache(maxsize=1)
def _load_search_catalog(
    daily: _DailyCatalogVersion | None,
    instruments: _CatalogFileVersion | None,
    include_catalog_only: bool = True,
) -> tuple[tuple[str, str | None], ...]:
    names = _load_name_catalog(instruments)
    symbols = set(names) if include_catalog_only else set()
    if daily:
        with connect_daily(daily[0]) as connection:
            # 补入只有历史日 K 或暂缺名称的标的，文件更新后才重新读取。
            rows = connection.execute("SELECT DISTINCT symbol FROM daily_bars")
            symbols.update(row[0] for row in rows.fetchall())
    return tuple((symbol, names.get(symbol) or None) for symbol in symbols if symbol)


def _matches_group(symbol: str, group: str) -> bool:
    if group == "all":
        return symbol.endswith((".SH", ".SZ", ".BJ"))
    if group == "sh_a":
        return symbol.endswith(".SH")
    if group == "sz_a":
        return symbol.endswith(".SZ")
    if group in {"bj_a", "bj"}:
        return symbol.endswith(".BJ")
    if group == "gem":
        return symbol.startswith("300") and symbol.endswith(".SZ")
    if group == "star":
        return symbol.startswith("688") and symbol.endswith(".SH")
    if group == "main_board":
        return (symbol.startswith("60") and symbol.endswith(".SH")) or (
            symbol.startswith(("000", "001", "002")) and symbol.endswith(".SZ")
        )
    return False


class MarketService:
    def status(self) -> dict[str, str | None]:
        snapshot = self._get_snapshot(None)
        return {"as_of": self._as_of(snapshot), "source": _MARKET_SOURCE}

    def cache_info(self) -> dict[str, Any]:
        try:
            return market_snapshot_cache.info()
        except (MarketSnapshotError, OSError) as exc:
            raise MarketDataUnavailableError(f"读取行情缓存失败：{exc}") from exc

    def clear_cache(self) -> dict[str, Any]:
        try:
            return market_snapshot_cache.clear()
        except (MarketSnapshotError, OSError) as exc:
            raise MarketDataUnavailableError(f"清理行情缓存失败：{exc}") from exc

    def search_instruments(self, query: str, limit: int) -> dict[str, list[dict[str, str | None]]]:
        needle = query.strip().casefold()
        if not needle:
            return {"items": []}

        try:
            path, revision = daily_source(market_data_path())
            if path is None:
                return {"items": []}
            daily = (path, revision) if revision is not None else _catalog_file_version(path)
            instruments = _catalog_file_version(instrument_data_path())
            if not daily and not instruments:
                raise MarketDataUnavailableError("本地证券资料和行情文件不存在")
            catalog = _load_search_catalog(daily, instruments, uses_legacy_market_data())
        except (duckdb.Error, OSError) as exc:
            raise MarketDataUnavailableError(f"读取证券目录失败：{exc}") from exc

        matches = []
        for symbol, name in catalog:
            full_code = symbol.casefold()
            name_key = (name or "").casefold()
            if needle == full_code or needle == full_code.partition(".")[0]:
                rank = 0
            elif needle == name_key:
                rank = 1
            elif full_code.startswith(needle):
                rank = 2
            elif name_key.startswith(needle):
                rank = 3
            elif needle in name_key:
                rank = 4
            else:
                continue
            matches.append((rank, symbol, name))
        matches.sort(key=lambda match: (match[0], match[1]))
        return {"items": [{"symbol": symbol, "name": name} for _, symbol, name in matches[:limit]]}

    def list_instruments(self, query: MarketQuery) -> dict[str, Any]:
        snapshot, rows = self._query_rows(query)
        fingerprint_source = (
            snapshot.version, self._as_of(snapshot), query.category,
            sorted(set(query.filters)), query.sort, query.order,
        )
        fingerprint = hashlib.sha256(json.dumps(fingerprint_source).encode()).hexdigest()[:24]
        position = _decode_cursor(query.cursor, fingerprint) if query.cursor else 0
        if position > len(rows):
            raise InvalidMarketCursorError("游标位置无效，请重新加载列表")
        visible_rows = rows[position : position + query.limit]
        next_position = position + len(visible_rows)
        has_more = next_position < len(rows)
        names = self._instrument_names()
        return {
            "items": [self._to_item(row, names.get(row["symbol"])) for row in visible_rows],
            "next_cursor": _encode_cursor(next_position, fingerprint) if has_more else None,
            "has_more": has_more,
            "total_count": len(rows),
            "snapshot_version": snapshot.version,
            "as_of": self._as_of(snapshot),
            "source": _MARKET_SOURCE,
        }

    def watchlist_quotes(self, watchlist: dict[str, str | None]) -> dict[str, Any]:
        if not watchlist:
            return {"items": [], "as_of": None, "source": _MARKET_SOURCE}
        snapshot = self._get_snapshot(None)
        names = self._instrument_names()
        quotes = {row["symbol"]: row for row in snapshot.rows}
        items = [
            self._to_item(quotes.get(symbol, {"symbol": symbol}), names.get(symbol) or saved_name)
            for symbol, saved_name in watchlist.items()
        ]
        return {
            "items": items,
            "as_of": self._as_of(snapshot),
            "snapshot_version": snapshot.version,
            "source": _MARKET_SOURCE,
        }

    def neighbor(self, symbol: str, direction: str, query: MarketQuery) -> dict[str, Any]:
        if direction not in {"previous", "next"}:
            raise ValueError("direction 必须是 previous 或 next")
        snapshot, rows = self._query_rows(query)
        symbol = symbol.strip().upper()
        step = 1 if direction == "next" else -1
        for index, row in enumerate(rows):
            if row["symbol"] == symbol:
                position = index + step
                target = rows[position % len(rows)]
                names = self._instrument_names()
                return {
                    "item": self._to_item(target, names.get(target["symbol"])),
                    "wrapped": not 0 <= position < len(rows),
                    "snapshot_version": snapshot.version,
                }
        return {"item": None, "wrapped": False, "snapshot_version": snapshot.version}

    def _query_rows(self, query: MarketQuery) -> tuple[MarketSnapshot, list[dict[str, Any]]]:
        requested_date = self._prepare_query(query)
        snapshot = self._get_snapshot(requested_date)
        if query.snapshot_version is not None and query.snapshot_version != snapshot.version:
            raise SnapshotChangedError("行情缓存版本已变化，请重新加载列表")
        rows = [
            row for row in snapshot.rows
            if _matches_group(row["symbol"], query.category)
            and all(_matches_group(row["symbol"], group) for group in query.filters)
        ]
        # 先排代码，保证任一数值字段同值时都以代码升序打破并列。
        rows.sort(key=lambda row: row["symbol"])
        available = [row for row in rows if row.get(query.sort) is not None]
        missing = [row for row in rows if row.get(query.sort) is None]
        available.sort(key=lambda row: row[query.sort], reverse=query.order == "desc")
        return snapshot, available + missing

    @staticmethod
    def _prepare_query(query: MarketQuery) -> date | None:
        if query.category not in _CATEGORIES:
            raise ValueError("不支持的市场分类")
        if set(query.filters) - _FILTERS:
            raise ValueError("不支持的过滤条件")
        if query.sort not in _SORT_FIELDS:
            raise ValueError("不支持的排序字段")
        if query.order not in {"asc", "desc"}:
            raise ValueError("排序方向必须是 asc 或 desc")
        if type(query.limit) is not int or not 1 <= query.limit <= 100:
            raise ValueError("每页数量必须在 1 到 100 之间")
        if query.trade_date == "latest":
            return None
        try:
            return date.fromisoformat(query.trade_date)
        except ValueError as exc:
            raise ValueError("trade_date 必须是 latest 或 YYYY-MM-DD") from exc

    @staticmethod
    def _get_snapshot(requested_date: date | None) -> MarketSnapshot:
        try:
            return market_snapshot_cache.get(requested_date)
        except (MarketSnapshotError, OSError) as exc:
            raise MarketDataUnavailableError(f"读取行情快照失败：{exc}") from exc

    @staticmethod
    def _instrument_names() -> dict[str, str]:
        try:
            return _load_name_catalog(_catalog_file_version(instrument_data_path()))
        except (duckdb.Error, OSError) as exc:
            raise MarketDataUnavailableError(f"读取证券名称失败：{exc}") from exc

    @staticmethod
    def _as_of(snapshot: MarketSnapshot) -> str | None:
        return snapshot.trade_date.isoformat() if snapshot.trade_date else None

    @staticmethod
    def _to_item(row: dict[str, Any], name: str | None) -> dict[str, Any]:
        item = {key: row.get(key) for key in _ITEM_COLUMNS}
        item["name"] = name
        item["market"] = str(item["symbol"]).split(".")[-1].lower()
        return item
