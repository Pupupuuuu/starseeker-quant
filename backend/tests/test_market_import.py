from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import duckdb

from app.services.intraday_moving_average_service import IntradayMovingAverageService
from app.services.intraday_service import IntradayService
from app.services.market_import import _SCHEMA, import_folder, import_symbol


class MarketImportTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.database = self.root / "market.duckdb"
        self.source = self.root / "csv"
        self.source.mkdir()
        self.legacy_daily = self.root / "legacy.parquet"

    def _import(self, period: str) -> dict:
        return import_folder(
            self.database, period, self.source, lambda _: None,
            legacy_daily=self.legacy_daily, legacy_intraday=self.root / "intraday",
        )

    def _minute_file(self, name: str, time: str) -> Path:
        path = self.source / name
        path.write_text(
            "日期,时间,开盘,最高,最低,收盘,成交量,成交额\n"
            f"2026-01-05,{time},24.9,25,24,24.5,600,14700\n",
            encoding="utf-8",
        )
        return path

    def _supplement(self, symbol: str) -> dict:
        return import_symbol(
            self.database, "15min", self.source, symbol, lambda _: None,
            legacy_intraday=self.root / "intraday",
        )

    def test_supplement_imports_only_requested_symbol_then_full_scan_deduplicates(self) -> None:
        self._minute_file("SH600487.CSV", "09:45")
        self._minute_file("sz000001.csv", "10:00")

        self.assertEqual(self._supplement("600487.SH")["added"], 1)
        with duckdb.connect(str(self.database)) as connection:
            self.assertEqual(connection.execute("SELECT symbol FROM minute_bars").fetchall(), [("600487.SH",)])
        full = self._import("15min")
        self.assertEqual((full["added"], full["duplicates"]), (1, 1))

    def test_old_period_version_still_reads_when_another_symbol_is_supplemented(self) -> None:
        self._minute_file("sh600487.csv", "09:45")
        self._import("15min")
        with duckdb.connect(str(self.database)) as connection:
            connection.execute("DROP TABLE minute_import_versions")
        self._minute_file("sz000001.csv", "10:00")

        with (
            patch("app.services.intraday_service.market_database_path", return_value=self.database),
            patch("app.services.intraday_service._instrument_names", return_value={}),
        ):
            service = IntradayService()
            pinned = service.source_version("600487.SH", "15min")
            self.assertIsNotNone(pinned)
            self.assertEqual(self._supplement("000001.SZ")["added"], 1)
            self.assertEqual(service.source_version("600487.SH", "15min", pinned), pinned)
            self.assertNotEqual(service.source_version("000001.SZ", "15min"), pinned)
            self.assertEqual(service.bars("600487.SH", "15min", source_version=pinned)["total_count"], 1)
            averages = IntradayMovingAverageService().calculate(
                "600487.SH", "15min", "2026-01-05T09:45:00", "2026-01-05T09:45:00", "5", pinned,
            )
            self.assertEqual(averages["source_version"], pinned)

    def test_mixed_line_endings_recover_valid_rows_and_report_invalid_rows(self) -> None:
        file = self.source / "sh600487.csv"
        source = (
            "\ufeff日期,时间,开盘,最高,最低,收盘,成交量,成交额\r\n"
            "2026-01-05,10:00,24.9,25,24,24.5,600,14700\n"
            '2026-01-05,11:00,"broken row\r\n'
            "2026-01-05,12:00,24.5,25,24,24.7,150,3705"
        ).encode("utf-8")
        file.write_bytes(source)

        result = self._import("60min")

        self.assertEqual((result["added"], result["invalid"]), (2, 1))
        self.assertIn("第 3 行", result["errors"][0])
        self.assertEqual(file.read_bytes(), source)
        with duckdb.connect(str(self.database)) as connection:
            self.assertEqual(connection.execute("""
                SELECT strftime(timestamp, '%H:%M') FROM minute_bars ORDER BY timestamp
            """).fetchall(), [("10:00",), ("12:00",)])

    def test_import_migrates_old_minute_schema_and_replaces_synthetic_once(self) -> None:
        with duckdb.connect(str(self.database)) as connection:
            connection.execute(_SCHEMA)
            connection.execute("""
                INSERT INTO minute_bars VALUES
                ('15min', '600487.SH', '2026-01-05', '09:45', '2026-01-05 09:45',
                 10, 12, 9, 11, 50, 500, 'synthesized', 'source_unverified', 'source_raw', 'right', '5min'),
                ('15min', '000001.SZ', '2026-01-05', '09:45', '2026-01-05 09:45',
                 10, 12, 9, 11, 50, 500, 'vendor_minute', 'source_unverified', 'source_raw', 'right', NULL)
            """)
            connection.execute("ALTER TABLE minute_bars DROP COLUMN source_period")
        path = self._minute_file("sh600487.csv", "09:45")
        with path.open("a", encoding="utf-8") as csv:
            csv.write("2026-01-05,09:45,25,26,24,25.5,610,15400\n")

        report = self._supplement("600487.SH")
        self.assertEqual((report["added"], report["replaced"], report["duplicates"], report["conflicts"]), (0, 1, 0, 1))
        rescan = self._import("15min")
        self.assertEqual((rescan["added"], rescan["replaced"], rescan["duplicates"], rescan["conflicts"]), (0, 0, 1, 1))
        self.assertEqual(rescan["refreshed_periods"], [])
        with duckdb.connect(str(self.database)) as connection:
            self.assertEqual(connection.execute("""
                SELECT symbol, close, source, source_period FROM minute_bars ORDER BY symbol
            """).fetchall(), [("000001.SZ", 11.0, "vendor_minute", None), ("600487.SH", 24.5, "vendor_minute", None)])

    def test_rescan_preserves_legacy_and_first_valid_row_when_values_conflict(self) -> None:
        with duckdb.connect() as connection:
            connection.execute("""
                CREATE TABLE history AS
                SELECT '600487.SH' AS symbol, DATE '2026-01-05' AS trade_date,
                       24.90 AS open, 25 AS high, 24 AS low, 24.50 AS close,
                       600::BIGINT AS volume_shares, 14700.0 AS amount_cny, 'vendor_qfq' AS price_basis
            """)
            connection.execute("COPY history TO ? (FORMAT PARQUET)", [str(self.legacy_daily)])
        (self.source / "sh600487.csv").write_text(
            "股票代码,日期,开盘价,最高价,最低价,收盘价,成交量,成交额\n"
            "600487,2026-01-05,24.9,25,24,24.60,600,14700\n"
            "600487,2026-01-02,24.4,25,24,24.50,500,12300\n"
            "600487,2026-01-02,24.4,25,24,24.70,500,12300\n",
            encoding="utf-8",
        )

        first = self._import("daily")
        second = self._import("daily")

        self.assertEqual((first["added"], first["duplicates"], first["conflicts"]), (1, 0, 2))
        self.assertEqual((second["added"], second["duplicates"], second["conflicts"]), (0, 1, 2))
        self.assertEqual(first["previous_latest_date"], "2026-01-05")
        self.assertEqual(first["latest_date"], "2026-01-05")
        with duckdb.connect(str(self.database)) as connection:
            self.assertEqual(connection.execute("""
                SELECT close::DOUBLE FROM daily_bars ORDER BY trade_date
            """).fetchall(), [(24.5,), (24.5,)])
