from __future__ import annotations

import json
import tempfile
import unittest
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

import duckdb
from fastapi import HTTPException

from app.api.detail import daily_detail
from app.services.detail_service import DetailDataUnavailableError, DetailService, DetailSnapshotChangedError
from app.services.detail_snapshot import DetailSnapshotCache
from app.services.moving_average_service import MovingAverageService


class DetailServiceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)
        cls.path = cls.root / "daily.parquet"
        cls.dates: list[date] = []
        day = date(2020, 1, 1)
        while len(cls.dates) < 620:
            if day.weekday() < 5 and day != date(2020, 2, 3):
                cls.dates.append(day)
            day += timedelta(days=1)
        cls.closes = [Decimal("10.00") + Decimal(index % 19 - index % 7) / 10 for index in range(620)]
        with duckdb.connect() as connection:
            connection.execute("CREATE TABLE bars(symbol VARCHAR, trade_date DATE, close DECIMAL(12, 2))")
            connection.executemany("INSERT INTO bars VALUES (?, ?, ?)", [
                ("600036.SH", day, close) for day, close in zip(cls.dates, cls.closes, strict=True)
            ] + [("000001.SZ", cls.dates[0], Decimal("0.00")), ("000001.SZ", cls.dates[10], Decimal("0.10"))])
            connection.execute("""
                COPY (
                    SELECT symbol, trade_date, close AS open, close + 1 AS high, close - 1 AS low,
                        close, 10000.0 + row_number() OVER () * 100 AS volume_shares,
                        close * 10000 AS amount_cny
                    FROM bars
                ) TO ? (FORMAT PARQUET)
            """, [str(cls.path)])

    @classmethod
    def tearDownClass(cls) -> None:
        cls.temporary.cleanup()

    def setUp(self) -> None:
        self.enterContext(patch("app.services.market_source.market_database_path", return_value=None))
        self.cache_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.cache_directory.cleanup)
        for name, value in (("market_data_path", self.path), ("detail_cache_path", Path(self.cache_directory.name))):
            patcher = patch(f"app.services.detail_snapshot.{name}", return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.cache = DetailSnapshotCache()
        for target, value in (("detail_snapshot_cache", self.cache), ("_instrument_names", lambda: {})):
            patcher = patch(f"app.services.detail_service.{target}", value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.service = DetailService()

    def test_overlapping_page_sizes_and_before_have_identical_indicators(self) -> None:
        small = self.service.daily("600036", 120)
        large = self.service.daily("600036", 500)
        self.assertEqual(small["rows"], large["rows"][-120:])
        historical = self.service.daily("600036", 300, self.dates[560], small["snapshot_version"])
        larger_by_date = {row["date"]: row for row in large["rows"]}
        for row in historical["rows"]:
            self.assertEqual(row, larger_by_date[row["date"]])
        self.assertEqual(historical["newest_date"], self.dates[559].isoformat())
        self.assertEqual(historical["total_count"], 620)
        self.assertEqual(historical["snapshot_version"], small["snapshot_version"])

    def test_default_page_and_long_page_preserve_pagination_boundaries(self) -> None:
        first = self.service.daily("600036")
        self.assertEqual(len(first["rows"]), 300)
        self.assertTrue(first["has_more"])
        previous = self.service.daily("600036", 1000, date.fromisoformat(first["oldest_date"]))
        self.assertEqual(len(previous["rows"]), 320)
        self.assertFalse(previous["has_more"])
        self.assertLess(previous["newest_date"], first["oldest_date"])
        whole = self.service.daily("600036", 1000)
        self.assertEqual(previous["rows"] + first["rows"], whole["rows"])
        self.assertEqual(whole["total_count"], 620)
        json.dumps(whole)

    def test_around_centers_history_and_reports_latest_quote(self) -> None:
        around = self.dates[100]
        detail = daily_detail("600036", 30, around=around)

        self.assertEqual(detail["rows"][15]["date"], around.isoformat())
        self.assertEqual(detail["as_of"], self.dates[114].isoformat())
        self.assertEqual(detail["quote"]["trade_date"], self.dates[-1].isoformat())
        with self.assertRaises(HTTPException) as raised:
            daily_detail("600036", 30, before=around, around=around)
        self.assertEqual(raised.exception.status_code, 400)

    def test_initial_sma_and_indicator_seeds_are_not_filled_early(self) -> None:
        rows = self.service.daily("600036", 1000)["rows"]
        self.assertIsNone(rows[3]["volume_ma5_shares"])
        self.assertEqual(rows[4]["volume_ma5_shares"], sum(row["volume_shares"] for row in rows[:5]) / 5)
        self.assertIsNone(rows[8]["volume_ma10_shares"])
        self.assertEqual(rows[9]["volume_ma10_shares"], sum(row["volume_shares"] for row in rows[:10]) / 10)
        self.assertEqual(rows[0]["macd_dif"], 0)
        self.assertEqual(rows[0]["macd_dea"], 0)
        self.assertEqual(rows[0]["macd_hist"], 0)
        self.assertIsNone(rows[5]["rsi_6"])
        self.assertIsNotNone(rows[6]["rsi_6"])
        self.assertIsNone(rows[7]["kdj_k"])
        self.assertIsNotNone(rows[8]["kdj_k"])

    def test_quote_uses_previous_record_across_gaps_and_decimal_difference(self) -> None:
        result = self.service.daily("600036", 30, self.dates[10])
        expected_change = self.closes[9] - self.closes[8]
        self.assertEqual(result["quote"]["trade_date"], self.dates[9].isoformat())
        self.assertEqual(result["quote"]["previous_close"], float(self.closes[8]))
        self.assertEqual(result["quote"]["change"], float(expected_change))
        zero = self.service.daily("000001", 30)
        self.assertEqual(zero["quote"]["previous_close"], 0)
        self.assertEqual(zero["quote"]["change"], 0.1)
        self.assertIsNone(zero["quote"]["change_percent"])
        first = self.service.daily("000001", 30, self.dates[10])
        self.assertIsNone(first["quote"]["previous_close"])
        self.assertIsNone(first["quote"]["change"])

    def test_missing_symbol_and_before_first_record_are_empty(self) -> None:
        unknown = self.service.daily("600000", 30)
        self.assertEqual(unknown["rows"], [])
        self.assertEqual(unknown["total_count"], 0)
        self.assertIsNone(unknown["quote"])
        self.assertFalse(unknown["has_more"])
        early = self.service.daily("600036", 30, self.dates[0])
        self.assertEqual(early["rows"], [])
        self.assertEqual(early["total_count"], 620)
        self.assertIsNone(early["oldest_date"])

    def test_daily_and_ma_reuse_one_snapshot_without_mutating_it(self) -> None:
        with patch.object(self.cache, "_build_snapshot", wraps=self.cache._build_snapshot) as build:
            first = self.service.daily("600036", 120)
            MovingAverageService().calculate("600036", self.dates[100], self.dates[300], "7,250", first["snapshot_version"])
            self.service.daily("600036", 500, self.dates[500], first["snapshot_version"])
        self.assertEqual(build.call_count, 1)
        first["rows"][0]["close"] = -1
        self.assertNotEqual(self.service.daily("600036", 120)["rows"][0]["close"], -1)

    def test_stale_version_is_409_and_common_input_errors_are_rejected(self) -> None:
        with self.assertRaises(DetailSnapshotChangedError):
            self.service.daily("600036", snapshot_version="older")
        with self.assertRaises(HTTPException) as raised:
            daily_detail("600036", 300, None, "older")
        self.assertEqual(raised.exception.status_code, 409)
        for limit in (0, 29, 1001, True):
            with self.subTest(limit=limit), self.assertRaises(ValueError):
                self.service.daily("600036", limit)
        for symbol in ("invalid", "../600036.SH", "600036.OTHER"):
            with self.subTest(symbol=symbol), self.assertRaises(ValueError):
                self.service.daily(symbol)

    def test_missing_source_uses_the_business_error_type(self) -> None:
        with patch("app.services.detail_snapshot.market_data_path", return_value=self.root / "missing.parquet"):
            with self.assertRaises(DetailDataUnavailableError):
                self.service.daily("600036")


if __name__ == "__main__":
    unittest.main()
