from __future__ import annotations

import json
import tempfile
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import duckdb

from app.services.derived_detail_service import calendar_detail, calendar_moving_averages, time_sharing
from app.services.detail_indicators import detail_indicator_columns
from app.services.detail_service import DetailDataUnavailableError, DetailService, DetailSnapshotChangedError
from app.services.detail_snapshot import DetailSnapshotCache
from app.services.intraday_service import IntradayDataUnavailableError
from app.services.market_import import _SCHEMA
from app.services.moving_average_service import MovingAverageService


SYMBOL = "600036.SH"
CALENDAR_SCHEMA = """
    CREATE TABLE IF NOT EXISTS calendar_bars (
        period VARCHAR, symbol VARCHAR, bucket_start DATE, trade_date DATE,
        open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume_shares DOUBLE,
        amount_cny DOUBLE, price_basis VARCHAR, source VARCHAR, source_period VARCHAR,
        PRIMARY KEY (period, symbol, bucket_start)
    )
"""


class DerivedDetailServiceTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.database = self.root / "market" / "market.duckdb"
        self.database.parent.mkdir()
        self.legacy = self.root / "intraday"
        self.enterContext(patch.dict("os.environ", {
            "STARSEEKER_MARKET_DATA_ROOT": str(self.root),
            "STARSEEKER_INTRADAY_DATA_ROOT": str(self.legacy),
            "STARSEEKER_DETAIL_CACHE_ROOT": str(self.root / "cache"),
        }))
        self.enterContext(patch("app.services.detail_service.detail_snapshot_cache", DetailSnapshotCache()))

    def _prepare_calendar(self) -> None:
        with duckdb.connect(str(self.database)) as connection:
            connection.execute(_SCHEMA)
            connection.execute(CALENDAR_SCHEMA)
            connection.execute("""
                INSERT INTO calendar_bars
                SELECT 'weekly', ?, DATE '2024-01-01' + (i * 7)::INT, DATE '2024-01-05' + (i * 7)::INT,
                    10 + i % 7, 13 + i % 7, 9 + i % 7, 10 + i % 7 + i % 3,
                    1000 + i * 100, 10000 + i * 200, 'qfq', 'calendar-test', 'daily'
                FROM range(65) AS series(i)
            """, [SYMBOL])
            connection.execute("""
                INSERT INTO calendar_bars
                SELECT 'monthly', symbol, DATE '2024-01-01', trade_date, open, high, low, close,
                    volume_shares, amount_cny, price_basis, source, source_period
                FROM calendar_bars WHERE bucket_start = DATE '2024-01-01' AND period = 'weekly'
            """)
            connection.execute("""
                INSERT INTO daily_bars
                SELECT symbol, trade_date, open, high, low, close, volume_shares, amount_cny, price_basis
                FROM calendar_bars WHERE period = 'weekly'
            """)
            connection.execute("INSERT INTO import_versions VALUES ('daily', 'daily-v1'), ('weekly', 'old-v0')")
            connection.execute(
                "INSERT INTO minute_import_versions VALUES ('weekly', ?, 'weekly-v1'), ('monthly', ?, 'monthly-v1')",
                [SYMBOL, SYMBOL],
            )

    def _add_daily(self, *rows: tuple[str, float]) -> None:
        with duckdb.connect(str(self.database)) as connection:
            connection.execute(_SCHEMA)
            for day, close in rows:
                connection.execute("""
                    INSERT INTO daily_bars VALUES (?, ?, ?, ?, ?, ?, 1000, 10000, 'qfq')
                """, [SYMBOL, day, close, close, close, close])
            connection.execute("INSERT OR REPLACE INTO import_versions VALUES ('daily', 'daily-v1')")

    def _add_minutes(self, *rows: tuple[str, float, float, float], period: str = "1min") -> None:
        with duckdb.connect(str(self.database)) as connection:
            connection.execute(_SCHEMA)
            for label, opening, close, volume in rows:
                timestamp = datetime.fromisoformat(label)
                connection.execute("""
                    INSERT INTO minute_bars (
                        period, symbol, session_date, trade_time, timestamp, open, high, low, close,
                        volume, amount, source, price_basis, volume_unit, bar_label
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 9999, 'vendor_minute', 'qfq', 'source_raw', 'right')
                """, [
                    period, SYMBOL, timestamp.date(), timestamp.time(), timestamp, opening,
                    max(opening, close), min(opening, close), close, volume,
                ])

    def test_calendar_detail_and_moving_averages_match_daily_contract(self) -> None:
        self._prepare_calendar()
        daily = DetailService().daily(SYMBOL, limit=65)
        whole = calendar_detail("600036", "weekly", limit=65)
        self.assertEqual(whole, {**daily, "source": "calendar-test", "snapshot_version": "weekly-v1"})
        first = calendar_detail(SYMBOL, "weekly", limit=30)
        before = date.fromisoformat(first["oldest_date"])
        previous = calendar_detail(SYMBOL, "weekly", 35, before, first["snapshot_version"])
        self.assertEqual(previous["rows"] + first["rows"], whole["rows"])
        self.assertTrue(first["has_more"])
        self.assertFalse(previous["has_more"])
        self.assertEqual(previous["quote"]["previous_close"], whole["rows"][33]["close"])
        self.assertEqual(previous["as_of"], whole["rows"][34]["date"])
        around = calendar_detail(SYMBOL, "weekly", limit=30, around=date.fromisoformat(whole["rows"][20]["date"]))
        self.assertEqual(around["rows"], whole["rows"][5:35])
        self.assertEqual(around["quote"], whole["quote"])
        self.assertEqual(calendar_detail(SYMBOL, "monthly")["total_count"], 1)

        end = date.fromisoformat(whole["newest_date"])
        expected = MovingAverageService().calculate(SYMBOL, before, end, "5,10,100")
        averages = calendar_moving_averages(SYMBOL, "weekly", before, end, "5,10,100", first["snapshot_version"])
        self.assertEqual(averages, {**expected, "snapshot_version": "weekly-v1"})

    def test_calendar_missing_data_is_empty_and_version_changes_are_explicit(self) -> None:
        empty = calendar_detail(SYMBOL, "weekly")
        self.assertEqual((empty["rows"], empty["total_count"], empty["quote"]), ([], 0, None))
        self.assertFalse(self.database.exists())
        with duckdb.connect(str(self.database)) as connection:
            connection.execute(_SCHEMA)
        self.assertEqual(calendar_detail(SYMBOL, "weekly"), empty)

        self._prepare_calendar()
        with self.assertRaises(DetailSnapshotChangedError):
            calendar_detail(SYMBOL, "weekly", snapshot_version=empty["snapshot_version"])
        no_symbol = calendar_detail("000001.SZ", "weekly")
        self.assertEqual(no_symbol["rows"], [])
        day = date(2024, 1, 5)
        self.assertEqual(calendar_moving_averages(SYMBOL, "weekly", day, day)["rows"][0]["date"], day.isoformat())
        with self.assertRaises(DetailSnapshotChangedError):
            calendar_moving_averages(SYMBOL, "weekly", day, day, "5", "old-v0")
        self.assertEqual(calendar_detail(SYMBOL, "weekly", before=day)["total_count"], 65)
        self.assertEqual(calendar_detail(SYMBOL, "weekly", before=day)["rows"], [])

    def test_calendar_reads_committed_rows_and_version_during_a_write(self) -> None:
        self._prepare_calendar()
        with duckdb.connect(str(self.database)) as writer:
            writer.begin()
            writer.execute("UPDATE minute_import_versions SET version = 'weekly-v2' WHERE period = 'weekly'")
            writer.execute("DELETE FROM calendar_bars WHERE period = 'weekly' AND bucket_start = '2024-01-01'")
            current = calendar_detail(SYMBOL, "weekly", snapshot_version="weekly-v1")
            self.assertEqual(current["total_count"], 65)
            writer.commit()
        with self.assertRaises(DetailSnapshotChangedError):
            calendar_detail(SYMBOL, "weekly", snapshot_version="weekly-v1")
        self.assertEqual(calendar_detail(SYMBOL, "weekly", snapshot_version="weekly-v2")["total_count"], 64)

    def test_database_failures_are_distinct_from_missing_rows(self) -> None:
        self.database.write_text("invalid database", encoding="utf-8")
        with self.assertRaises(DetailDataUnavailableError):
            calendar_detail(SYMBOL, "weekly")
        with self.assertRaises(IntradayDataUnavailableError):
            time_sharing(SYMBOL)

    def test_time_sharing_uses_daily_calendar_and_preserves_actual_minute_gaps(self) -> None:
        self._add_daily(("2024-01-04", 90), ("2024-01-05", 91), ("2024-01-08", 92),
                        ("2024-01-09", 93), ("2024-01-10", 94))
        self._add_minutes(
            ("2024-01-05T09:30", 8, 10, 2),
            ("2024-01-05T09:31", 9, 12, 3),
            ("2024-01-05T09:33", 12, 16, 0),
            ("2024-01-05T13:00", 10, 100, 100),
            ("2024-01-05T13:01", 12, 14, 5),
            ("2024-01-09T09:31", 20, 21, 0),
            ("2024-01-09T09:32", 21, 22, 1),
        )
        result = time_sharing("600036", 3)
        self.assertEqual((result["symbol"], result["baseline"], result["as_of"]), (SYMBOL, 92, "2024-01-09"))
        self.assertEqual([session["date"] for session in result["sessions"]], ["2024-01-05", "2024-01-08", "2024-01-09"])
        friday, missing, tuesday = [session["rows"] for session in result["sessions"]]
        self.assertEqual(len(friday), 241)
        self.assertEqual([friday[index]["date"][11:] for index in (0, 120, 121, 240)],
                         ["09:30:00", "11:30:00", "13:01:00", "15:00:00"])
        self.assertEqual((friday[0]["open"], friday[0]["price"], friday[0]["volume_shares"]), (8, 10, 200))
        self.assertEqual([friday[index]["average"] for index in (0, 1, 3, 121)], [10, 11.2, 11.2, 12.6])
        for row in [friday[2], *missing]:
            self.assertTrue(all(value is None for key, value in row.items() if key != "date"))
        self.assertEqual(len(missing), 241)
        self.assertIsNone(tuesday[1]["average"])
        self.assertEqual(tuesday[2]["average"], 22)
        self.assertEqual(time_sharing(SYMBOL, 1)["sessions"], result["sessions"][-1:])

        closes = [10, 12, 16, 14]
        expected = dict(detail_indicator_columns(closes, closes, closes, [2, 3, 0, 5]))
        for index, slot in enumerate((0, 1, 3, 121)):
            for key in ("macd_dif", "macd_dea", "macd_hist"):
                self.assertEqual(friday[slot][key], expected[key][index])

        historical = time_sharing(SYMBOL, 1, date(2024, 1, 8))
        self.assertEqual((historical["as_of"], historical["baseline"]), ("2024-01-08", 91))
        self.assertEqual(historical["sessions"][0]["rows"], missing)
        sunday = time_sharing(SYMBOL, 1, date(2024, 1, 7))
        self.assertEqual((sunday["as_of"], sunday["baseline"]), ("2024-01-05", 90))
        self.assertEqual(sunday["sessions"][0]["rows"], friday)

    def test_time_sharing_falls_back_to_previous_minute_close(self) -> None:
        self._add_minutes(
            ("2024-01-05T15:00", 9, 10, 1),
            ("2024-01-09T09:30", 19, 20, 1),
            ("2024-01-09T15:00", 20, 21, 1),
        )
        self.assertEqual(time_sharing(SYMBOL)["baseline"], 10)
        self.assertIsNone(time_sharing(SYMBOL, 1, date(2024, 1, 5))["baseline"])
        self.assertEqual(time_sharing(SYMBOL, 1, date(2024, 1, 8))["sessions"], [])
        self._add_daily(("2024-01-04", 90))
        self.assertEqual(time_sharing(SYMBOL)["baseline"], 10)

    def test_time_sharing_without_previous_closing_minute_has_no_baseline(self) -> None:
        self._add_minutes(
            ("2024-01-08T14:59", 9, 10, 1),
            ("2024-01-09T09:30", 19, 20, 1),
        )
        result = time_sharing(SYMBOL)
        self.assertIsNone(result["baseline"])
        self.assertEqual(result["sessions"][0]["rows"][0]["price"], 20)

    def test_time_sharing_calculates_oscillators_from_real_minute_bars_each_day(self) -> None:
        first = datetime(2024, 1, 8, 9, 30)
        minutes = [offset for offset in range(31) if offset != 5]
        closes = [20.0 + offset % 7 for offset in minutes]
        opens = [close + 2 if offset % 2 else close - 2 for offset, close in zip(minutes, closes, strict=True)]
        self._add_minutes(*(
            ((first + timedelta(minutes=offset)).isoformat(), opening, close, 1)
            for offset, opening, close in zip(minutes, opens, closes, strict=True)
        ), ("2024-01-09T09:30", 20, 22, 1))

        old, latest = (session["rows"] for session in time_sharing(SYMBOL, 2)["sessions"])
        expected = dict(detail_indicator_columns(
            [max(a, b) for a, b in zip(opens, closes, strict=True)],
            [min(a, b) for a, b in zip(opens, closes, strict=True)],
            closes, [100] * len(minutes),
        ))
        for key in ("kdj_k", "kdj_d", "kdj_j", "rsi_6", "rsi_14", "rsi_24"):
            self.assertEqual([old[offset][key] for offset in minutes], expected[key], key)
            self.assertIsNone(old[5][key], key)
            self.assertIsNone(latest[0][key], key)

    def test_legacy_is_used_only_when_formal_one_minute_rows_are_absent(self) -> None:
        self._add_daily(("2024-01-08", 90), ("2024-01-09", 91))
        self._add_minutes(("2024-01-09T09:35", 10, 11, 1), period="5min")
        self.assertEqual(time_sharing(SYMBOL), {"symbol": SYMBOL, "baseline": None, "as_of": None, "sessions": []})

        legacy_file = self.legacy / "1min" / f"{SYMBOL}.parquet"
        legacy_file.parent.mkdir(parents=True)
        with duckdb.connect() as connection:
            connection.execute("""
                COPY (
                    SELECT DATE '2024-01-08' AS session_date, TIMESTAMP '2024-01-08 09:31' AS timestamp,
                        19.0 AS open, 21.0 AS high, 18.0 AS low, 20.0 AS close,
                        123.0 AS volume, 'shares' AS volume_unit
                ) TO ? (FORMAT PARQUET)
            """, [str(legacy_file)])
        (self.legacy / "manifest.json").write_text(
            json.dumps({"periods": {"1min": {SYMBOL: {"source_version": "legacy-v1"}}}}), encoding="utf-8",
        )
        legacy = time_sharing(SYMBOL)
        legacy_open = legacy["sessions"][0]["rows"][1]
        self.assertEqual((legacy["as_of"], legacy_open["price"], legacy_open["volume_shares"]), ("2024-01-08", 20, 123))
        self._add_minutes(("2024-01-09T09:31", 30, 31, 1))
        formal = time_sharing(SYMBOL, 2)
        self.assertIsNone(formal["sessions"][0]["rows"][1]["price"])
        self.assertEqual(formal["sessions"][1]["rows"][1]["price"], 31)
        self.assertEqual(time_sharing(SYMBOL, 1, date(2024, 1, 8))["sessions"][0]["rows"][1]["price"], None)


if __name__ == "__main__":
    unittest.main()
