from __future__ import annotations

import base64
import json
import tempfile
import unittest
from dataclasses import replace
from datetime import date
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

from app.api.market import list_instruments, neighbor_instrument, open_market_cache_directory
from app.services.market_service import (
    InvalidMarketCursorError,
    MarketDataUnavailableError,
    MarketQuery,
    MarketService,
    SnapshotChangedError,
    _load_name_catalog,
)
from app.services.market_snapshot import MarketSnapshot, MarketSnapshotError


TRADE_DATE = date(2026, 11, 2)


def quote(symbol: str, change_percent: float | None) -> dict:
    return {
        "symbol": symbol,
        "trade_date": TRADE_DATE.isoformat(),
        "open": 10.0,
        "high": 12.0,
        "low": 9.0,
        "close": 11.0,
        "previous_close": 10.0 if change_percent is not None else None,
        "change": 1.0 if change_percent is not None else None,
        "change_percent": change_percent,
        "volume_shares": 10000,
        "amount_cny": 110000.0,
    }


class MarketServiceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.snapshot = MarketSnapshot(
            trade_date=TRADE_DATE,
            version="snapshot-v1",
            rows=(
                quote("600003.SH", None),
                quote("300001.SZ", -2.0),
                quote("600002.SH", 5.0),
                quote("688001.SH", 5.0),
                quote("000001.SZ", 5.0),
                quote("600001.SH", None),
                quote("920001.BJ", 0.0),
            ),
        )
        cache_patch = patch("app.services.market_service.market_snapshot_cache")
        self.cache = cache_patch.start()
        self.cache.get.side_effect = lambda requested_date: self.snapshot
        self.addCleanup(cache_patch.stop)
        names_patch = patch.object(MarketService, "_instrument_names", return_value={"600002.SH": "正式名称"})
        names_patch.start()
        self.addCleanup(names_patch.stop)
        self.service = MarketService()

    def symbols(self, result: dict) -> list[str]:
        return [item["symbol"] for item in result["items"]]

    def test_default_sort_is_descending_with_symbol_ties_and_nulls_last(self) -> None:
        result = self.service.list_instruments(MarketQuery())
        self.assertEqual(
            self.symbols(result),
            ["000001.SZ", "600002.SH", "688001.SH", "920001.BJ", "300001.SZ", "600001.SH", "600003.SH"],
        )
        ascending = self.service.list_instruments(MarketQuery(order="asc"))
        self.assertEqual(
            self.symbols(ascending),
            ["300001.SZ", "920001.BJ", "000001.SZ", "600002.SH", "688001.SH", "600001.SH", "600003.SH"],
        )
        self.assertEqual(result["total_count"], 7)
        self.assertEqual(result["snapshot_version"], "snapshot-v1")
        self.assertEqual(result["as_of"], TRADE_DATE.isoformat())
        self.assertEqual(result["source"], "vendor-qfq")
        self.assertFalse(result["has_more"])
        self.assertIsNone(result["next_cursor"])

    def test_first_100_then_50_pages_have_no_duplicates_or_gaps(self) -> None:
        rows = tuple(quote(f"{index:06d}.SZ", None if index % 29 == 0 else float(index % 11 - 5)) for index in range(237))
        self.snapshot = replace(self.snapshot, rows=tuple(reversed(rows)))
        result = self.service.list_instruments(MarketQuery())
        self.assertEqual(len(result["items"]), 100)
        items = list(result["items"])
        page_lengths = [len(items)]
        while result["next_cursor"]:
            result = self.service.list_instruments(MarketQuery(
                limit=50, cursor=result["next_cursor"], snapshot_version="snapshot-v1",
            ))
            self.assertEqual(result["total_count"], 237)
            page_lengths.append(len(result["items"]))
            items.extend(result["items"])
        self.assertEqual(page_lengths, [100, 50, 50, 37])
        self.assertEqual(len({item["symbol"] for item in items}), 237)
        self.assertEqual({item["symbol"] for item in items}, {row["symbol"] for row in rows})
        values = [item["change_percent"] for item in items if item["change_percent"] is not None]
        self.assertEqual(values, sorted(values, reverse=True))
        self.assertTrue(all(item["change_percent"] is None for item in items[len(values) :]))
        for value in {item["change_percent"] for item in items}:
            tied = [item["symbol"] for item in items if item["change_percent"] == value]
            self.assertEqual(tied, sorted(tied))

    def test_filtering_and_neighbor_use_the_same_order_and_wrap(self) -> None:
        query = MarketQuery(category="sh_a")
        expected = self.symbols(self.service.list_instruments(query))
        self.assertEqual(expected, ["600002.SH", "688001.SH", "600001.SH", "600003.SH"])
        for index, symbol in enumerate(expected):
            next_item = self.service.neighbor(symbol, "next", query)
            previous_item = self.service.neighbor(symbol, "previous", query)
            self.assertEqual(next_item["item"]["symbol"], expected[(index + 1) % len(expected)])
            self.assertEqual(previous_item["item"]["symbol"], expected[(index - 1) % len(expected)])
            self.assertEqual(next_item["wrapped"], index == len(expected) - 1)
            self.assertEqual(previous_item["wrapped"], index == 0)
        main_board = self.service.list_instruments(MarketQuery(category="sh_a", filters=("main_board",)))
        self.assertEqual(self.symbols(main_board), ["600002.SH", "600001.SH", "600003.SH"])
        self.assertEqual(main_board["total_count"], 3)
        single = self.service.neighbor("300001.SZ", "next", MarketQuery(category="gem"))
        self.assertEqual(single["item"]["symbol"], "300001.SZ")
        self.assertTrue(single["wrapped"])
        absent = self.service.neighbor("999999.SH", "next", query)
        self.assertIsNone(absent["item"])
        self.assertFalse(absent["wrapped"])

    def test_snapshot_date_is_requested_without_rescanning_history(self) -> None:
        self.service.list_instruments(MarketQuery(trade_date="2026-10-30"))
        self.cache.get.assert_called_once_with(date(2026, 10, 30))
        self.service.status()
        self.cache.get.assert_called_with(None)

    def test_cursor_rejects_changed_snapshot_and_query_conditions(self) -> None:
        first = self.service.list_instruments(MarketQuery(limit=2))
        cursor = first["next_cursor"]
        for changes in (
            {"category": "sh_a"}, {"filters": ("main_board",)},
            {"sort": "symbol"}, {"order": "asc"}, {"snapshot_version": "older"},
        ):
            with self.subTest(changes=changes), self.assertRaisesRegex(SnapshotChangedError, "重新加载"):
                self.service.list_instruments(MarketQuery(cursor=cursor, **changes))
        self.snapshot = replace(self.snapshot, version="snapshot-v2")
        with self.assertRaises(SnapshotChangedError):
            self.service.list_instruments(MarketQuery(cursor=cursor))
        with self.assertRaises(SnapshotChangedError):
            self.service.neighbor("000001.SZ", "next", MarketQuery(snapshot_version="snapshot-v1"))
        self.snapshot = replace(self.snapshot, version="snapshot-v1", trade_date=date(2026, 10, 30))
        with self.assertRaises(SnapshotChangedError):
            self.service.list_instruments(MarketQuery(cursor=cursor))

    def test_malformed_and_out_of_range_cursors_are_rejected(self) -> None:
        for cursor in ("not-a-cursor", "W10", "bnVsbA"):
            with self.subTest(cursor=cursor), self.assertRaises(InvalidMarketCursorError):
                self.service.list_instruments(MarketQuery(cursor=cursor))
        first = self.service.list_instruments(MarketQuery(limit=2))
        original = first["next_cursor"]
        payload = json.loads(base64.urlsafe_b64decode(original + "=" * (-len(original) % 4)))
        for position in (-1, True, 1.5, 100):
            payload["position"] = position
            cursor = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode()
            with self.subTest(position=position), self.assertRaises(InvalidMarketCursorError):
                self.service.list_instruments(MarketQuery(cursor=cursor))

    def test_watchlist_preserves_order_names_and_missing_quote_fields(self) -> None:
        result = self.service.watchlist_quotes({"888888.BJ": "仅有自选名", "600002.SH": "旧名称", "300001.SZ": "保存名称"})
        self.assertEqual(self.symbols(result), ["888888.BJ", "600002.SH", "300001.SZ"])
        missing, named, saved = result["items"]
        self.assertEqual(missing["name"], "仅有自选名")
        self.assertEqual(missing["market"], "bj")
        for field in ("trade_date", "close", "previous_close", "change", "change_percent", "volume_shares"):
            self.assertIsNone(missing[field])
        self.assertEqual(named["name"], "正式名称")
        self.assertEqual(saved["name"], "保存名称")
        self.assertEqual(named["change_percent"], 5.0)
        self.assertTrue(all("name" not in row for row in self.snapshot.rows))

    def test_invalid_queries_and_snapshot_failures_remain_visible(self) -> None:
        for query in (
            MarketQuery(category="other"), MarketQuery(filters=("other",)), MarketQuery(sort="name"),
            MarketQuery(order="sideways"), MarketQuery(limit=0), MarketQuery(limit=101),
            MarketQuery(trade_date="2026-02-30"),
        ):
            with self.subTest(query=query), self.assertRaises(ValueError):
                self.service.list_instruments(query)
        with self.assertRaises(ValueError):
            self.service.neighbor("600002.SH", "left", MarketQuery())
        self.cache.get.side_effect = MarketSnapshotError("行情文件无法读取")
        with self.assertRaisesRegex(MarketDataUnavailableError, "行情文件无法读取"):
            self.service.list_instruments(MarketQuery())

    def test_route_distinguishes_stale_snapshot_from_bad_cursor(self) -> None:
        with self.assertRaises(HTTPException) as stale:
            list_instruments(snapshot_version="older")
        self.assertEqual(stale.exception.status_code, 409)
        with self.assertRaises(HTTPException) as bad:
            list_instruments(cursor="not-a-cursor")
        self.assertEqual(bad.exception.status_code, 400)
        with self.assertRaises(HTTPException) as neighbor:
            neighbor_instrument("600002.SH", "next", snapshot_version="older")
        self.assertEqual(neighbor.exception.status_code, 409)

    def test_cache_management_delegates_to_the_shared_cache(self) -> None:
        info = {"directory": "cache", "files": [], "total_bytes": 0, "memory_dates": []}
        self.cache.info.return_value = info
        self.cache.clear.return_value = info
        self.assertEqual(self.service.cache_info(), info)
        self.assertEqual(self.service.clear_cache(), info)
        self.cache.clear.assert_called_once_with()


class MarketNamesAndDirectoryTest(unittest.TestCase):
    def test_name_catalog_reuses_the_same_file_version(self) -> None:
        _load_name_catalog.cache_clear()
        self.addCleanup(_load_name_catalog.cache_clear)
        with patch("app.services.market_service.duckdb.connect") as connect:
            rows = connect.return_value.__enter__.return_value.execute.return_value.fetchall
            rows.return_value = [("600002.SH", "名称一")]
            first = _load_name_catalog((Path("instruments.parquet"), 1, 100))
            second = _load_name_catalog((Path("instruments.parquet"), 1, 100))
            self.assertEqual(first, {"600002.SH": "名称一"})
            self.assertIs(first, second)
            self.assertEqual(connect.call_count, 1)
            rows.return_value = [("600002.SH", "名称二")]
            updated = _load_name_catalog((Path("instruments.parquet"), 2, 100))
            self.assertEqual(updated, {"600002.SH": "名称二"})
            self.assertEqual(connect.call_count, 2)

    def test_open_directory_uses_only_the_configured_cache_path(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cache"
            with patch("app.api.market.market_cache_path", return_value=path), patch("app.api.market.os.startfile", create=True) as startfile:
                result = open_market_cache_directory()
            self.assertTrue(path.is_dir())
            self.assertEqual(result, {"directory": str(path.resolve())})
            startfile.assert_called_once_with(str(path.resolve()))


if __name__ == "__main__":
    unittest.main()
