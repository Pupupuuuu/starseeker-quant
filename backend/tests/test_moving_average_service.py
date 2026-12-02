from __future__ import annotations

import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

import duckdb
from fastapi import HTTPException

from app.api.detail import moving_averages
from app.services.detail_service import DetailDataUnavailableError
from app.services.detail_snapshot import DetailSnapshotCache
from app.services.moving_average_service import MovingAverageService


class MovingAverageServiceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.directory = tempfile.TemporaryDirectory()
        cls.path = Path(cls.directory.name) / "daily.parquet"
        cls.dates: list[date] = []
        current = date(2024, 1, 1)
        while len(cls.dates) < 340:
            if current.weekday() < 5:
                cls.dates.append(current)
            current += timedelta(days=1)
        cls.closes = [float(index * 3 + index % 7 + 10) for index in range(len(cls.dates))]
        with duckdb.connect() as connection:
            connection.execute("CREATE TABLE bars(symbol VARCHAR, trade_date DATE, close DOUBLE)")
            connection.executemany(
                "INSERT INTO bars VALUES (?, ?, ?)",
                [("600036.SH", day, close) for day, close in zip(cls.dates, cls.closes, strict=True)],
            )
            connection.execute("""
                COPY (
                    SELECT symbol, trade_date, close AS open, close + 1 AS high, close - 1 AS low,
                        close, 10000.0 AS volume_shares, close * 10000 AS amount_cny
                    FROM bars
                ) TO ? (FORMAT PARQUET)
            """, [str(cls.path)])

    @classmethod
    def tearDownClass(cls) -> None:
        cls.directory.cleanup()

    def setUp(self) -> None:
        self.enterContext(patch("app.services.market_source.market_database_path", return_value=None))
        self.cache_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.cache_directory.cleanup)
        for name, value in (("market_data_path", self.path), ("detail_cache_path", Path(self.cache_directory.name))):
            patcher = patch(f"app.services.detail_snapshot.{name}", return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.cache = DetailSnapshotCache()
        patcher = patch("app.services.detail_service.detail_snapshot_cache", self.cache)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.service = MovingAverageService()

    def assert_average(self, item: dict, index: int, period: int) -> None:
        self.assertEqual(item["date"], self.dates[index].isoformat())
        if index + 1 < period:
            self.assertIsNone(item["values"][str(period)])
        else:
            expected = sum(self.closes[index - period + 1 : index + 1]) / period
            self.assertAlmostEqual(item["values"][str(period)], expected)

    def test_long_and_custom_periods_include_previous_warmup(self) -> None:
        result = self.service.calculate("600036", self.dates[275], self.dates[299], "1,7,250")
        self.assertEqual(result["symbol"], "600036.SH")
        self.assertEqual(len(result["rows"]), 25)
        for period in (1, 7, 250):
            self.assert_average(result["previous"], 274, period)
            for index, item in enumerate(result["rows"], start=275):
                self.assert_average(item, index, period)

    def test_initial_history_returns_null_until_period_is_complete(self) -> None:
        result = self.service.calculate("600036", self.dates[0], self.dates[7], "5,7,10000")
        self.assertIsNone(result["previous"])
        for index, item in enumerate(result["rows"]):
            for period in (5, 7, 10000):
                self.assert_average(item, index, period)

    def test_adjacent_ranges_match_a_single_request(self) -> None:
        periods = "5,30,250"
        whole = self.service.calculate("600036", self.dates[145], self.dates[300], periods)
        first = self.service.calculate("600036", self.dates[145], self.dates[244], periods)
        second = self.service.calculate("600036", self.dates[245], self.dates[300], periods)
        self.assertEqual(whole["rows"], first["rows"] + second["rows"])
        self.assertEqual(first["rows"][-1], second["previous"])

    def test_nontrading_start_uses_the_nearest_previous_trading_day(self) -> None:
        friday_index = next(index for index in range(260, 270) if self.dates[index].weekday() == 4)
        friday = self.dates[friday_index]
        result = self.service.calculate("600036", friday + timedelta(days=1), friday + timedelta(days=3), "250")
        self.assertEqual(len(result["rows"]), 1)
        self.assert_average(result["previous"], friday_index, 250)
        self.assert_average(result["rows"][0], friday_index + 1, 250)

        weekend = self.service.calculate("600036", friday + timedelta(days=1), friday + timedelta(days=2), "250")
        self.assertEqual(weekend["rows"], [])
        self.assert_average(weekend["previous"], friday_index, 250)

    def test_default_periods_include_ma30(self) -> None:
        result = self.service.calculate("600036", self.dates[300], self.dates[300])
        self.assertEqual(list(result["rows"][0]["values"]), ["5", "10", "20", "30", "60", "120", "250"])
        self.assert_average(result["rows"][0], 300, 30)

    def test_invalid_periods_and_reversed_range_are_rejected(self) -> None:
        for periods in ("", "0", "10001", "-5", "2.5", "5,,10", "5,5", "1,2,3,4,5,6,7,8,9,10,11"):
            with self.subTest(periods=periods), self.assertRaises(ValueError):
                self.service.calculate("600036", self.dates[0], self.dates[10], periods)
        with self.assertRaisesRegex(ValueError, "开始日期"):
            self.service.calculate("600036", self.dates[10], self.dates[0], "5")

    def test_invalid_route_input_returns_400(self) -> None:
        for start, end, periods in (
            ("2024-02-30", "2024-03-01", "5"),
            ("2024-01-01", "2024-03-01", "0"),
            ("2024-03-01", "2024-01-01", "5"),
        ):
            with self.subTest(start=start, end=end, periods=periods):
                with self.assertRaises(HTTPException) as raised:
                    moving_averages("600036", start, end, periods)
                self.assertEqual(raised.exception.status_code, 400)

    def test_missing_data_retains_the_existing_error_type(self) -> None:
        with patch("app.services.detail_snapshot.market_data_path", return_value=self.path.with_name("missing.parquet")):
            with self.assertRaises(DetailDataUnavailableError):
                self.service.calculate("600036", self.dates[0], self.dates[10], "5")

    def test_period_results_reuse_the_same_snapshot_and_disk_file(self) -> None:
        first = self.service.calculate("600036", self.dates[200], self.dates[250], "5,250")
        snapshot = self.cache.get("600036.SH")
        values = snapshot.averages(5)
        files = self.cache.info()["files"]
        second = self.service.calculate("600036", self.dates[250], self.dates[300], "5,7,120")
        self.assertIs(snapshot.averages(5), values)
        self.assertIs(self.cache.get("600036.SH"), snapshot)
        self.assertEqual(first["snapshot_version"], second["snapshot_version"])
        self.assertEqual(self.cache.info()["files"], files)

    def test_stale_snapshot_version_returns_409(self) -> None:
        with self.assertRaises(HTTPException) as raised:
            moving_averages("600036", self.dates[200].isoformat(), self.dates[250].isoformat(), "5", "older")
        self.assertEqual(raised.exception.status_code, 409)


if __name__ == "__main__":
    unittest.main()
