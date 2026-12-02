from __future__ import annotations

import json
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

import duckdb

from app.services.market_import import _SCHEMA, import_folder, import_symbol
from app.services.market_synthesis import synthesize_period


_SYMBOL = "600487.SH"
_OTHER = "000001.SZ"
_DAY = "2026-01-05"
_MINUTE_HEADER = "日期,时间,开盘,最高,最低,收盘,成交量,成交额\n"


class MarketSynthesisTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.database = self.root / "market.duckdb"
        self.legacy_daily = self.root / "daily.parquet"
        self.legacy_intraday = self.root / "minute"
        self.source = self.root / "csv"
        self.source.mkdir()

    def _import(self, period: str) -> dict:
        return import_folder(self.database, period, self.source, lambda _: None,
                             legacy_daily=self.legacy_daily, legacy_intraday=self.legacy_intraday)

    def _synthesize(self, period: str, symbol: str = _SYMBOL) -> dict:
        return synthesize_period(self.database, symbol, period, legacy_daily=self.legacy_daily,
                                 legacy_intraday=self.legacy_intraday)

    def _write_minutes(self, clocks: list[str], *, filename: str = "sh600487.csv", day: str = _DAY) -> None:
        (self.source / filename).write_text(
            _MINUTE_HEADER + "".join(f"{day},{clock},10,12,9,11,2,20\n" for clock in clocks),
            encoding="utf-8",
        )

    def _query(self, sql: str, parameters: list | None = None) -> list[tuple]:
        with duckdb.connect(str(self.database)) as connection:
            return connection.execute(sql, parameters or []).fetchall()

    def _version(self, period: str, symbol: str = _SYMBOL) -> str:
        return self._query("SELECT version FROM minute_import_versions WHERE period = ? AND symbol = ?",
                           [period, symbol])[0][0]

    def test_fills_only_aligned_complete_buckets_and_counts_prep_once(self) -> None:
        (self.source / "sh600487.csv").write_text(
            _MINUTE_HEADER
            + f"{_DAY},09:30,8,20,7,8,3,10\n"
            + "".join(f"{_DAY},{clock},10,12,9,11,2,20\n" for clock in (
                "09:31", "09:32", "09:33", "09:34", "09:35", "09:35", "09:36", "09:37:01", "09:38",
                "09:39", "09:40", "13:00", "13:01", "13:02", "13:03", "13:04", "13:05",
            )),
            encoding="utf-8",
        )
        imported = self._import("1min")
        self.assertEqual(imported["duplicates"], 1)
        self._write_minutes(["09:45"])
        self._import("5min")
        first = self._synthesize("5min")
        version = self._version("5min")
        self.assertEqual(first, {"synthesized": 2, "updated": 0, "available": 3,
                                 "first_date": _DAY, "last_date": _DAY, "refreshed_periods": []})
        self.assertEqual(self._query("""
            SELECT strftime(timestamp, '%H:%M'), open, high, low, close, volume, amount,
                   source, source_period, price_basis, volume_unit
            FROM minute_bars WHERE period = '5min' ORDER BY timestamp
        """), [
            ("09:35", 8., 12., 8., 11., 13., 110., "synthesized", "1min", "source_unverified", "source_raw"),
            ("09:45", 10., 12., 9., 11., 2., 20., "vendor_minute", None, "source_unverified", "source_raw"),
            ("13:05", 10., 12., 9., 11., 10., 100., "synthesized", "1min", "source_unverified", "source_raw"),
        ])
        repeated = self._synthesize("5min")
        self.assertEqual((repeated["synthesized"], repeated["updated"], repeated["available"]), (0, 0, 3))
        self.assertEqual(self._version("5min"), version)
        self.assertEqual(self._synthesize("1min", _OTHER)["available"], 0)

    def test_first_bucket_accepts_complete_closes_without_an_opening_snapshot(self) -> None:
        self._write_minutes([f"09:{minute}" for minute in range(31, 36)])
        self._import("1min")
        self.assertEqual(self._synthesize("5min")["synthesized"], 1)
        self.assertEqual(self._query("""
            SELECT trade_time::VARCHAR, open, close, volume, amount FROM minute_bars WHERE period = '5min'
        """), [("09:35:00", 10., 11., 10., 100.)])
        self.assertEqual(self._synthesize("15min")["available"], 0)

    def test_sixty_minute_uses_replay_boundaries_and_supplier_label(self) -> None:
        self._write_minutes(["10:00", "10:30", "11:00", "11:30", "12:00", "13:30", "14:00", "14:30"])
        self._import("30min")
        result = self._synthesize("60min")
        self.assertEqual((result["synthesized"], result["available"]), (4, 4))
        self.assertEqual(self._query("""
            SELECT strftime(timestamp, '%H:%M'), volume, source_period FROM minute_bars
            WHERE period = '60min' ORDER BY timestamp
        """), [("10:00", 2., "30min"), ("11:00", 4., "30min"), ("12:00", 2., "30min"), ("14:00", 4., "30min")])
        self.assertEqual(self._synthesize("15min")["available"], 0)

    def test_native_replacement_refreshes_existing_dependents_for_one_symbol(self) -> None:
        clocks = [f"09:{minute:02}" for minute in range(30, 60)] + ["10:00"]
        self._write_minutes(clocks)
        self._write_minutes(clocks, filename="sz000001.csv")
        self._import("1min")
        for symbol in (_SYMBOL, _OTHER):
            self.assertEqual(self._synthesize("5min", symbol)["synthesized"], 6)
            self.assertEqual(self._synthesize("15min", symbol)["synthesized"], 2)
            self.assertEqual(self._synthesize("30min", symbol)["synthesized"], 1)
        original = self._version("15min")
        other = self._version("15min", _OTHER)
        (self.source / "sh600487.csv").write_text(
            _MINUTE_HEADER + f"{_DAY},09:35,7,30,6,16,60,700\n", encoding="utf-8",
        )

        report = import_symbol(self.database, "5min", self.source, _SYMBOL, lambda _: None,
                               legacy_intraday=self.legacy_intraday, legacy_daily=self.legacy_daily)
        self.assertEqual((report["added"], report["replaced"], report["refreshed_periods"]), (0, 1, ["15min", "30min"]))
        self.assertNotEqual(self._version("15min"), original)
        self.assertEqual(self._version("15min", _OTHER), other)
        self.assertEqual(self._query("""
            SELECT period, open, high, low, close, volume, source_period FROM minute_bars
            WHERE symbol = ? AND ((period = '15min' AND trade_time = '09:45') OR period = '30min')
            ORDER BY period
        """, [_SYMBOL]), [("15min", 7., 30., 6., 11., 80., "5min"), ("30min", 7., 30., 6., 11., 110., "15min")])
        retry = import_symbol(self.database, "5min", self.source, _SYMBOL, lambda _: None,
                              legacy_intraday=self.legacy_intraday, legacy_daily=self.legacy_daily)
        self.assertEqual((retry["replaced"], retry["duplicates"], retry["refreshed_periods"]), (0, 1, []))
        self.assertEqual(self._query("SELECT count(*) FROM minute_bars WHERE period = '60min'"), [(0,)])

    def test_synthesis_refresh_reports_new_provenance_and_legacy_target_is_kept(self) -> None:
        self._write_minutes([f"09:{minute:02}" for minute in range(30, 46)])
        self._import("1min")
        self.assertEqual(self._synthesize("15min")["synthesized"], 1)
        directory = self.legacy_intraday / "5min"
        directory.mkdir(parents=True)
        (self.legacy_intraday / "manifest.json").write_text(
            json.dumps({"periods": {"5min": {_SYMBOL: {}}}}), encoding="utf-8",
        )
        with duckdb.connect() as connection:
            connection.execute("""
                COPY (
                    SELECT DATE '2026-01-05' AS session_date, TIME '09:35' AS trade_time,
                           TIMESTAMP '2026-01-05 09:35' AS timestamp,
                           15.0 AS open, 17.0 AS high, 14.0 AS low, 16.0 AS close, 50.0 AS volume, 750.0 AS amount,
                           'vendor_minute' AS source, 'source_unverified' AS price_basis, 'source_raw' AS volume_unit,
                           'vendor_timestamp' AS bar_label
                ) TO ? (FORMAT PARQUET)
            """, [str(directory / f"{_SYMBOL}.parquet")])
        result = self._synthesize("5min")
        self.assertEqual((result["synthesized"], result["available"], result["refreshed_periods"]), (2, 3, ["15min"]))
        self.assertEqual(self._query("""
            SELECT period, open, source, source_period FROM minute_bars
            WHERE (period = '5min' AND trade_time = '09:35') OR period = '15min' ORDER BY period
        """), [("15min", 15., "synthesized", "5min"), ("5min", 15., "vendor_minute", None)])

    def test_calendar_minute_fallback_then_refreshes_from_complete_daily_data(self) -> None:
        monday = date.fromisoformat(_DAY)
        weekdays = [(monday + timedelta(days=offset)).isoformat() for offset in range(5)]
        labels = ("10:00", "11:00", "12:00", "14:00", "15:00")
        (self.source / "sh600487.csv").write_text(
            _MINUTE_HEADER + "".join(f"{day},{clock},10,12,9,11,2,20\n" for day in weekdays for clock in labels)
            + f"2026-01-12,10:00,10,12,9,11,2,20\n", encoding="utf-8",
        )
        self._import("60min")
        self.assertEqual(self._synthesize("weekly")["synthesized"], 1)
        self.assertEqual(self._synthesize("monthly")["available"], 0)
        version = self._version("weekly")
        self.assertEqual(self._query("""
            SELECT bucket_start::VARCHAR, trade_date::VARCHAR, open, close, volume_shares, amount_cny,
                   price_basis, source_period FROM calendar_bars
        """), [(_DAY, "2026-01-09", 10., 11., 5000., 500., "source_unverified", "60min")])

        (self.source / "sh600487.csv").write_text(
            "股票代码,日期,开盘价,最高价,最低价,收盘价,成交量,成交额\n"
            + "".join(f"600487,{day},20,24,19,22,300,6000\n" for day in weekdays), encoding="utf-8",
        )
        imported = self._import("daily")
        self.assertEqual(imported["refreshed_periods"], ["weekly"])
        self.assertNotEqual(version, self._version("weekly"))
        self.assertEqual(self._query("""
            SELECT bucket_start::VARCHAR, trade_date::VARCHAR, open, close, volume_shares, amount_cny,
                   price_basis, source_period FROM calendar_bars
        """), [(_DAY, "2026-01-09", 20., 22., 1500., 30000., "vendor_qfq", "daily")])

    def test_calendar_legacy_daily_holiday_key_and_incomplete_month(self) -> None:
        first = date(2026, 1, 1)
        dates = [(first + timedelta(days=offset)) for offset in range(31)
                 if (first + timedelta(days=offset)).weekday() < 5 and offset not in (0, 1, 29)]
        with duckdb.connect() as connection:
            connection.execute(_SCHEMA)
            rows = [(symbol, day) for symbol in (_SYMBOL, _OTHER) for day in dates]
            rows += [(_OTHER, date(2025, 12, 31)), (_OTHER, date(2026, 2, 2)), (_SYMBOL, date(2026, 2, 2))]
            connection.executemany("""
                INSERT INTO daily_bars VALUES (?, ?, 10, 12, 9, 11, 100, 1000, 'vendor_qfq')
            """, rows)
            connection.execute("COPY daily_bars TO ? (FORMAT PARQUET)", [str(self.legacy_daily)])
        self.assertEqual(self._synthesize("monthly")["available"], 1)
        self.assertEqual(self._synthesize("weekly")["available"], 4)
        self.assertEqual(self._query("""
            SELECT period, bucket_start::VARCHAR, trade_date::VARCHAR, volume_shares, source_period
            FROM calendar_bars WHERE period = 'monthly' OR bucket_start = '2026-01-26' ORDER BY period
        """), [("monthly", "2026-01-01", "2026-01-29", len(dates) * 100., "daily"),
                ("weekly", "2026-01-26", "2026-01-29", 400., "daily")])

    def test_native_calendar_csv_replaces_one_bucket_and_then_keeps_first_native_row(self) -> None:
        with duckdb.connect(str(self.database)) as connection:
            connection.execute(_SCHEMA)
            connection.execute("""
                INSERT INTO calendar_bars VALUES
                ('weekly', ?, '2026-01-05', '2026-01-08', 10, 12, 9, 11, 100, 1000, 'vendor_qfq', 'synthesized', 'daily'),
                ('monthly', ?, '2026-01-01', '2026-01-29', 10, 12, 9, 11, 100, 1000, 'vendor_qfq', 'synthesized', 'daily')
            """, [_SYMBOL, _SYMBOL])

        path = self.source / "sh600487.csv"
        header = "股票代码,日期,开盘价,最高价,最低价,收盘价,成交量,成交额\n"
        for period, bucket, last_day in (
            ("weekly", "2026-01-05", "2026-01-09"), ("monthly", "2026-01-01", "2026-01-30"),
        ):
            with self.subTest(period=period):
                path.write_text(header + f"600487,{last_day},20,24,19,22,300,6000\n", encoding="utf-8")
                report = self._import(period)
                self.assertEqual((report["added"], report["replaced"], report["latest_date"]), (0, 1, last_day))
                original = self._version(period)
                duplicate = self._import(period)
                self.assertEqual((duplicate["duplicates"], duplicate["replaced"]), (1, 0))
                path.write_text(header + f"600487,{last_day},20,24,19,23,300,6000\n", encoding="utf-8")
                conflict = self._import(period)
                self.assertEqual((conflict["conflicts"], conflict["replaced"]), (1, 0))
                self.assertEqual(self._version(period), original)
                self.assertEqual(self._query("""
                    SELECT bucket_start::VARCHAR, trade_date::VARCHAR, close, source, source_period
                    FROM calendar_bars WHERE period = ?
                """, [period]), [(bucket, last_day, 22., "vendor_qfq", None)])


if __name__ == "__main__":
    unittest.main()
