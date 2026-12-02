from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import duckdb

from app.services.intraday_moving_average_service import IntradayMovingAverageService
from app.services.intraday_service import IntradayService, _canonical_interval
from app.services.market_import import import_folder


class IntradayServiceTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.database = self.root / "market.duckdb"
        self.source = self.root / "csv"
        self.source.mkdir()
        self.legacy_daily = self.root / "daily.parquet"
        self.service = IntradayService()
        self.averages = IntradayMovingAverageService()
        self.market_path_patch = patch(
            "app.services.intraday_service.market_database_path", return_value=self.database,
        )
        self.market_path_patch.start()
        self.addCleanup(self.market_path_patch.stop)
        self.names_patch = patch("app.services.intraday_service._instrument_names", return_value={})
        self.names_patch.start()
        self.addCleanup(self.names_patch.stop)

    def test_extended_intervals_read_imported_bars_and_moving_averages(self) -> None:
        for interval, alias, expected_times in (
            ("15min", "15m", ("09:45", "10:00", "10:15")),
            ("30min", "30m", ("10:00", "10:30", "11:00")),
            ("60min", "60m", ("10:00", "11:00", "12:00")),
        ):
            with self.subTest(interval=interval):
                (self.source / "sh600036.csv").write_text(
                    "日期,时间,开盘,最高,最低,收盘,成交量,成交额\n"
                    + "\n".join(
                        f"2026-01-05,{time},10,{close},10,{close},100,1000"
                        for time, close in zip(expected_times, (10, 11, 12), strict=True)
                    ),
                    encoding="utf-8",
                )
                import_folder(
                    self.database, interval, self.source, lambda _: None,
                    legacy_daily=self.legacy_daily, legacy_intraday=self.root / "intraday",
                )

                result = self.service.bars("600036", alias, limit=30)
                self.assertEqual(result["interval"], interval)
                self.assertEqual([row["trade_time"][:5] for row in result["rows"]], list(expected_times))
                self.assertEqual(result["total_count"], 3)
                self.assertEqual(self.service.source_version("600036", interval), result["source_version"])

                average_result = self.averages.calculate(
                    "600036", alias, result["rows"][0]["timestamp"], result["rows"][-1]["timestamp"], "2",
                    result["source_version"],
                )
                self.assertEqual(average_result["interval"], interval)
                self.assertEqual(average_result["rows"][1]["values"]["2"], 10.5)

    def test_all_supported_interval_aliases_are_canonical(self) -> None:
        for interval in ("1m", "1min", "5m", "5min", "15m", "15min", "30m", "30min", "60m", "60min"):
            with self.subTest(interval=interval):
                canonical, directory = _canonical_interval(interval)
                self.assertEqual(canonical, directory)


if __name__ == "__main__":
    unittest.main()
