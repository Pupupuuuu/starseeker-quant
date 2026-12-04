import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import duckdb

from app.core.config import MarketLibraries, MarketLibrary, use_market_libraries
from app.services.detail_snapshot import DetailSnapshotCache, _source_version
from app.services.intraday_service import DatabaseMinutes, IntradayService, _MARKET_COLUMNS, _ROW_COLUMNS
from app.services.market_import import _SCHEMA
from app.services.market_source import _MARKET_OPEN_LOCK, connect_market_database
from app.services.replay_market import ReplayMarket
from app.services.replay_timeline import MINUTE_PERIODS


class ReplayMarketLoadingTest(unittest.TestCase):
    symbol = "600487.SH"
    day = "2026-01-05"

    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.database = self.root / "market.duckdb"
        self.legacy = self.root / "legacy"
        self.enterContext(patch.dict("os.environ", {"STARSEEKER_INTRADAY_DATA_ROOT": str(self.legacy)}))
        library = MarketLibrary("market", self.database, legacy=True)
        self.enterContext(use_market_libraries(MarketLibraries((library,), library.id)))
        with duckdb.connect(str(self.database)) as setup:
            setup.execute(_SCHEMA)
            setup.execute("INSERT INTO import_versions VALUES ('daily', 'daily-original'), ('5min', 'global-5min')")
            setup.execute("INSERT INTO minute_import_versions VALUES ('1min', ?, 'one')", [self.symbol])
            setup.execute("INSERT INTO daily_bars VALUES (?, ?, 10, 12, 9, 11, 100, 1100, 'vendor_qfq')",
                          [self.symbol, self.day])
            setup.execute("""
                INSERT INTO minute_bars
                SELECT '1min', ?, ts::DATE, ts::TIME, ts, 10, 12, 9,
                       CASE WHEN ts::TIME = TIME '15:00' THEN 11 ELSE 10 END,
                       1, 10, 'vendor_minute', 'vendor_qfq', 'shares', 'right', NULL
                FROM range(1, 121) AS minute_offset(n), unnest([TIME '09:30', TIME '13:00']) AS session(start),
                     LATERAL (SELECT (?::DATE + start) + n * INTERVAL '1 minute' AS ts)
            """, [self.symbol, self.day])

    def test_market_lock_only_covers_opening_a_connection(self) -> None:
        original_connect = duckdb.connect

        def connect_while_locked(path):
            self.assertTrue(_MARKET_OPEN_LOCK.locked())
            return original_connect(path)

        with patch("app.services.market_source.duckdb.connect", side_effect=connect_while_locked):
            with connect_market_database(self.database) as connection:
                self.assertFalse(_MARKET_OPEN_LOCK.locked())
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM daily_bars").fetchone(), (1,))

    def test_bulk_minutes_uses_one_connection_and_honors_native_and_legacy_precedence(self) -> None:
        legacy_periods = ("1min", "5min", "15min")
        for period in legacy_periods:
            folder = self.legacy / period
            folder.mkdir(parents=True)
            (folder / f"{self.symbol}.parquet").touch()
        (self.legacy / "manifest.json").write_text(json.dumps({"periods": {
            period: {self.symbol: {"source_version": f"legacy-{period}"}} for period in legacy_periods
        }}), encoding="utf-8")
        service = IntradayService()
        with patch("app.services.intraday_service.connect_market_database", wraps=connect_market_database) as connect:
            versions = service.source_versions(self.symbol, MINUTE_PERIODS, calendar_period="weekly")
        connect.assert_called_once()
        self.assertEqual(versions, {
            "1min": "one", "15min": "legacy-15min", "weekly": f"calendar-empty:weekly:{self.symbol}",
        })
        self.assertIsNone(service.source_version(self.symbol, "5min"))

    def test_reused_minute_day_discards_precommit_cache_after_source_update(self) -> None:
        market = ReplayMarket()
        row = {"date": self.day, "open": 10., "high": 12., "low": 9., "close": 11.}
        original = DatabaseMinutes.session_bars

        def supplement_during_read(database, *args):
            with duckdb.connect(str(self.database)) as writer:
                writer.begin()
                writer.execute("UPDATE minute_bars SET close = 10.5 WHERE trade_time = TIME '09:32'")
                writer.execute("UPDATE minute_import_versions SET version = 'two'")
                writer.commit()
            return original(database, *args)

        with patch.object(DatabaseMinutes, "session_bars", autospec=True, side_effect=supplement_during_read):
            before = market.day(self.symbol, row, {"1min": "one"})
        self.assertEqual((before.source_version, before.minutes[1]["close"]), ("one", 10.))
        after = market.day(self.symbol, row, {"1min": "one"})
        self.assertTrue(after.source_changed)
        self.assertEqual((after.source_version, after.minutes[1]["close"]), ("two", 10.5))
        with patch.object(DatabaseMinutes, "session_bars", autospec=True, side_effect=original) as read:
            pinned = market.day(self.symbol, row, {"1min": "two"})
            latest_row = {**row, "volume_shares": 120.}
            current = market.day(self.symbol, latest_row, {"1min": "two"})
            self.assertIs(current.events, pinned.events)
            self.assertIs(current.row, latest_row)
            read.assert_called_once()
            changed_daily = market.day(self.symbol, {**row, "open": 9.}, {"1min": "two"})
            self.assertEqual(changed_daily.periods, ("daily",))

    def test_warm_daily_reads_version_once_and_invalidates_on_commit(self) -> None:
        with patch("app.services.detail_snapshot.detail_cache_path", return_value=self.root / "cache"):
            cache = DetailSnapshotCache()
        first = cache.get(self.symbol)
        with patch("app.services.detail_snapshot._source_version", wraps=_source_version) as read_version:
            self.assertIs(cache.get(self.symbol), first)
            read_version.assert_called_once()
        with duckdb.connect(str(self.database)) as writer:
            writer.execute("UPDATE daily_bars SET close = 12")
            writer.execute("UPDATE import_versions SET version = 'daily-replaced' WHERE period = 'daily'")
        changed = cache.get(self.symbol)
        self.assertNotEqual(changed.version, first.version)
        self.assertEqual(changed.rows[0]["close"], 12.)

    def test_legacy_day_remains_pinned_when_database_has_new_version(self) -> None:
        folder = self.legacy / "1min"
        folder.mkdir(parents=True)
        (self.legacy / "manifest.json").write_text(json.dumps({"periods": {"1min": {self.symbol: {
            "source_version": "one", "row_count": 240,
            "min_timestamp": f"{self.day}T09:31:00", "max_timestamp": f"{self.day}T15:00:00",
        }}}}), encoding="utf-8")
        indicators = [f"NULL::DOUBLE AS {name}" for name in _ROW_COLUMNS[len(_MARKET_COLUMNS):]]
        columns = ", ".join((*_MARKET_COLUMNS, *indicators))
        target = folder / f"{self.symbol}.parquet"
        with duckdb.connect(str(self.database)) as writer:
            writer.execute(f"COPY (SELECT {columns} FROM minute_bars) TO ? (FORMAT PARQUET)", [str(target)])
        market = ReplayMarket()
        row = {"date": self.day, "open": 10., "high": 12., "low": 9., "close": 11.}
        market.day(self.symbol, row, {"1min": "one"})
        with duckdb.connect(str(self.database)) as writer:
            writer.execute("UPDATE minute_bars SET close = 10.5 WHERE trade_time = TIME '09:32'")
            writer.execute("UPDATE minute_import_versions SET version = 'two'")
        legacy = market.day(self.symbol, row, {"1min": "one"})
        native = market.day(self.symbol, row, {"1min": "two"})
        self.assertFalse(legacy.source_changed)
        self.assertEqual((legacy.source_version, legacy.minutes[1]["close"]), ("one", 10.))
        self.assertEqual((native.source_version, native.minutes[1]["close"]), ("two", 10.5))
