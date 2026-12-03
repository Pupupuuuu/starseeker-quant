from __future__ import annotations

import json
import tempfile
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import duckdb

from app.api import blind_replay, replay
from app.services.detail_snapshot import _snapshot
from app.services.market_import import _SCHEMA
from app.services.replay_chart_projection import _read_minutes, calendar_projection
from app.services.replay_service import _build_chart_projection


class ReplayChartProjectionTest(unittest.TestCase):
    symbol = "600036.SH"

    def setUp(self) -> None:
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        root = Path(temporary)
        self.database = root / "market" / "market.duckdb"
        self.database.parent.mkdir()
        self.enterContext(patch.dict("os.environ", {
            "STARSEEKER_MARKET_DATA_ROOT": temporary,
            "STARSEEKER_INTRADAY_DATA_ROOT": str(root / "legacy"),
            "STARSEEKER_REPLAY_PATH": str(root / "replay.sqlite3"),
            "STARSEEKER_BLIND_REPLAY_PATH": str(root / "blind.sqlite3"),
        }))
        days = [date(2026, 1, 5) + timedelta(days=offset) for offset in range(50)]
        self.snapshot = _snapshot(self.symbol, "test", [
            {"date": day.isoformat(), "open": 11.0, "high": 15.0, "low": 9.0, "close": 12.0,
             "volume_shares": 100.0, "amount_cny": 1200.0}
            for day in days if day.weekday() < 5
        ])
        self.enterContext(patch("app.services.replay_service.get_detail_snapshot", return_value=self.snapshot))
        self.enterContext(patch("app.services.blind_replay_service.get_detail_snapshot", return_value=self.snapshot))
        self.enterContext(patch("app.services.blind_replay_service._choose_start", return_value=(
            self.snapshot, 10, len(self.snapshot.rows) - 1,
        )))
        with duckdb.connect(str(self.database)) as connection:
            connection.execute(_SCHEMA)

    def _put_minutes(self, days: tuple[str, ...], period: str = "1min") -> None:
        minutes = ("09:30:00", "09:31:00", "15:00:00") if period == "1min" else ("09:35:00",)
        with duckdb.connect(str(self.database)) as connection:
            timestamps = [datetime.fromisoformat(f"{day}T{minute}") for day in days for minute in minutes]
            connection.executemany("""
                INSERT INTO minute_bars VALUES (?, ?, ?, ?, ?, 11, 19, 8, 15, 7, 100,
                                                'vendor_minute', 'qfq', 'shares', 'right', NULL)
            """, [(period, self.symbol, stamp.date(), stamp.time(), stamp) for stamp in timestamps])

    def _stock_session(self, index: int = 10) -> dict:
        return replay.start_session(self.symbol, replay.ReplayStart(
            start_date=date.fromisoformat(self.snapshot.dates[index]), initial_cash=10000,
        ))

    def _act(self, session: dict, *, period: str = "daily", action: str = "advance") -> dict:
        return replay.apply_action(self.symbol, session["id"], replay.ReplayAction(
            revision=session["revision"], action=action, interval=period,
        ))

    def test_time_sharing_refreshes_revealed_data_and_rolling_window_rewinds(self) -> None:
        dates = self.snapshot.dates
        self._put_minutes(dates[:12], "5min")
        opening = self._act(self._stock_session())
        session_id = opening["id"]
        self.assertEqual(replay.visible_time_sharing(self.symbol, session_id)["sessions"], [])
        self._put_minutes(dates[:12])
        result = replay.visible_time_sharing(self.symbol, session_id, through="2099-12-31", days=10)
        self.assertEqual([session["date"] for session in result["sessions"]], list(dates[1:11]))
        self.assertEqual(result["baseline"], 12.0)
        point, = result["sessions"][-1]["rows"]
        self.assertEqual((point["date"], point["price"], point["volume_shares"]),
                         (f"{dates[10]}T09:30:00", 11.0, 0.0))

        closing = self._act(opening)
        next_open = self._act(closing)
        result = replay.visible_time_sharing(self.symbol, session_id, days=10)
        self.assertEqual([session["date"] for session in result["sessions"]], list(dates[2:12]))
        rewound = self._act(next_open, action="rewind_day")
        result = replay.visible_time_sharing(self.symbol, session_id, through=next_open["timestamp"], days=10)
        self.assertEqual(result["as_of"], rewound["date"])
        self.assertEqual([session["date"] for session in result["sessions"]], list(dates[1:11]))
        self.assertEqual(result["sessions"][-1]["rows"][-1]["price"], 15.0)

    def test_time_sharing_reads_only_new_minutes_and_rebuilds_after_source_changes(self) -> None:
        dates = self.snapshot.dates
        self._put_minutes(dates[:12])
        with duckdb.connect(str(self.database)) as connection:
            connection.execute(
                "INSERT INTO minute_import_versions VALUES ('1min', ?, 'v1')", [self.symbol],
            )
            connection.execute("""
                INSERT INTO minute_bars
                SELECT period, symbol, session_date, TIME '09:33', session_date + TIME '09:33',
                       open, high, low, close, volume, amount, source, price_basis, volume_unit, bar_label, source_period
                FROM minute_bars WHERE symbol = ? AND session_date = ? AND timestamp::TIME = TIME '09:31'
            """, [self.symbol, dates[10]])

        opening = self._act(self._stock_session())
        session_id = opening["id"]
        first = replay.visible_time_sharing(self.symbol, session_id, days=10)
        self.assertEqual(first["sessions"][-1]["rows"][0]["volume_shares"], 0)
        closing = self._act(opening)

        def project(clock: str, base: dict | None = None) -> dict:
            return replay.visible_time_sharing(
                self.symbol, session_id, through=clock, days=10,
                previous=base["timestamp"] if base else None, previous_phase=base["phase"] if base else None,
                source_version=base["source_version"] if base else None,
            )

        with patch("app.services.replay_chart_projection._read_minutes", wraps=_read_minutes) as read:
            minute = project(f"{dates[10]}T09:31:00", first)
            read.assert_called_once()
            self.assertEqual(read.call_args.args[3:], ([date.fromisoformat(dates[10])], datetime.fromisoformat(minute["timestamp"])))
            self.assertEqual(read.call_args.kwargs["after"], datetime.fromisoformat(opening["timestamp"]))
        self.assertEqual(minute["window_start_date"], dates[1])
        self.assertEqual(len(minute["sessions"]), 1)
        actual_open, actual_close = minute["sessions"][0]["rows"]
        self.assertEqual((actual_open["price"], actual_open["volume_shares"]), (15, 7))
        self.assertEqual(actual_close["date"], minute["timestamp"])

        full = project(minute["timestamp"])
        self.assertEqual(full["sessions"], [*first["sessions"][:-1], *minute["sessions"]])
        self.assertGreater(len(json.dumps(full)), 50 * len(json.dumps(minute)))
        with patch("app.services.replay_chart_projection._read_minutes", wraps=_read_minutes) as read:
            advance = project(f"{dates[10]}T09:33:00", minute)
            read.assert_called_once()
        gap, point = advance["sessions"][0]["rows"]
        self.assertIsNone(gap["price"])
        self.assertEqual(point, project(advance["timestamp"])["sessions"][-1]["rows"][-1])

        next_open = self._act(closing)
        rollover = replay.visible_time_sharing(
            self.symbol, session_id, days=10, previous=advance["timestamp"],
            previous_phase=advance["phase"], source_version=advance["source_version"],
        )
        self.assertEqual(rollover["window_start_date"], dates[2])
        self.assertEqual([entry["date"] for entry in rollover["sessions"]], list(dates[10:12]))
        self.assertEqual(len(rollover["sessions"][-1]["rows"]), 1)

        rewound = self._act(next_open, action="rewind_day")
        rewind = project("2099-12-31", {**advance, "timestamp": next_open["timestamp"], "phase": next_open["phase"]})
        self.assertIsNone(rewind["window_start_date"])
        self.assertEqual(rewind["timestamp"], rewound["timestamp"])
        self.assertEqual([entry["date"] for entry in rewind["sessions"]], list(dates[1:11]))

        with duckdb.connect(str(self.database)) as connection:
            connection.execute("""
                UPDATE minute_bars SET close = 16 WHERE symbol = ? AND timestamp = ?
            """, [self.symbol, actual_close["date"]])
            connection.execute("UPDATE minute_import_versions SET version = 'v2' WHERE symbol = ?", [self.symbol])
        updated = project(f"{dates[10]}T09:33:00", minute)
        self.assertIsNone(updated["window_start_date"])
        self.assertNotEqual(updated["source_version"], minute["source_version"])
        self.assertEqual(updated["sessions"][-1]["rows"][1]["price"], 16)

    def test_weekly_uses_only_revealed_data_until_the_last_trading_day_closes(self) -> None:
        dates = self.snapshot.dates
        with duckdb.connect(str(self.database)) as connection:
            connection.execute("""
                INSERT INTO calendar_bars VALUES
                ('weekly', ?, ?, ?, 11, 120, 9, 100, 2000, 20000, 'qfq', 'raw', NULL)
            """, [self.symbol, dates[10], dates[14]])
            connection.execute("INSERT INTO minute_import_versions VALUES ('weekly', ?, 'raw-v1')", [self.symbol])
        first = self._act(self._stock_session(), period="weekly")
        self.assertEqual((first["date"], first["phase"]), (dates[10], "open"))
        bars = replay.visible_bars(self.symbol, first["id"], "weekly", through="2099-12-31")
        self.assertEqual(bars["opening"], {"date": dates[10], "price": 11.0})
        self.assertEqual(bars["rows"][-1]["date"], dates[9])
        daily_close = self._act(first)
        bars = replay.visible_bars(self.symbol, first["id"], "weekly")
        self.assertEqual((bars["forming"]["date"], bars["forming"]["high"]), (dates[10], 15.0))
        averages = replay.visible_moving_averages(self.symbol, first["id"], dates[5], dates[14], "1", "weekly")
        self.assertEqual(averages["rows"][-1], {"date": daily_close["date"], "values": {"1": 12.0}})
        closing = self._act(daily_close, period="weekly")
        self.assertEqual((closing["date"], closing["phase"]), (dates[14], "close"))
        bars = replay.visible_bars(self.symbol, first["id"], "weekly")
        self.assertEqual((bars["rows"][-1]["close"], bars["forming"]), (100.0, None))

    def test_k_lines_and_averages_reuse_the_calendar_at_the_same_cutoff(self) -> None:
        dates = self.snapshot.dates
        with duckdb.connect(str(self.database)) as connection:
            connection.execute("""
                INSERT INTO calendar_bars VALUES
                ('weekly', ?, ?, ?, 11, 120, 9, 100, 2000, 20000, 'qfq', 'raw', NULL)
            """, [self.symbol, dates[10], dates[14]])
            connection.execute("INSERT INTO minute_import_versions VALUES ('weekly', ?, 'raw-v1')", [self.symbol])
        opening = self._act(self._stock_session(), period="weekly")
        closing = self._act(opening, period="weekly")
        session_id = closing["id"]

        def weekly():
            return replay.visible_bars(self.symbol, session_id, "weekly", through="2099-12-31")

        def weekly_averages():
            return replay.visible_moving_averages(self.symbol, session_id, dates[5], dates[14], "1", "weekly")

        with (
            patch("app.services.replay_service._build_chart_projection", wraps=_build_chart_projection) as context,
            patch("app.services.replay_service.calendar_projection", wraps=calendar_projection) as calendar,
        ):
            first = weekly()
            self.assertEqual(first["rows"][-1]["close"], 100.0)
            first["rows"][-1]["close"] = 0
            self.assertEqual(weekly_averages()["rows"][-1]["values"], {"1": 100.0})
            self.assertEqual(weekly()["rows"][-1]["close"], 100.0)
            replay.visible_bars(self.symbol, session_id, "daily")
            context.assert_called_once()
            calendar.assert_called_once()

            with duckdb.connect(str(self.database)) as connection:
                connection.execute("UPDATE calendar_bars SET close = 101 WHERE period = 'weekly'")
                connection.execute("UPDATE minute_import_versions SET version = 'raw-v2' WHERE period = 'weekly'")
            self.assertEqual(weekly_averages()["rows"][-1]["values"], {"1": 101.0})
            self.assertEqual(weekly()["rows"][-1]["close"], 101.0)
            self.assertEqual(calendar.call_count, 2)
            context.assert_called_once()

    def test_chart_context_rebuilds_after_minute_versions_change_and_rewind(self) -> None:
        dates = self.snapshot.dates
        opening = self._act(self._stock_session())
        closing = self._act(opening)
        next_open = self._act(closing)
        session_id = next_open["id"]

        def daily():
            return replay.visible_bars(self.symbol, session_id, "daily", through=next_open["timestamp"], through_phase="open")

        with patch("app.services.replay_service._build_chart_projection", wraps=_build_chart_projection) as context:
            self.assertEqual(daily()["opening"]["date"], dates[11])
            self._put_minutes(dates[10:12])
            with duckdb.connect(str(self.database)) as connection:
                connection.execute("INSERT INTO minute_import_versions VALUES ('1min', ?, 'fresh')", [self.symbol])
            self.assertEqual(daily()["opening"]["date"], dates[11])
            self.assertEqual(context.call_count, 2)

            rewound = self._act(next_open, action="rewind_day")
            cached_cutoff = daily()
            self.assertIsNone(cached_cutoff["opening"])
            self.assertEqual(cached_cutoff["rows"][-1]["date"], rewound["date"])
            self.assertEqual(context.call_count, 3)

    def test_anonymous_time_sharing_masks_nested_days_and_timestamps(self) -> None:
        self._put_minutes(self.snapshot.dates[8:11])
        with duckdb.connect(str(self.database)) as connection:
            connection.execute("INSERT INTO minute_import_versions VALUES ('1min', ?, 'anonymous-test')", [self.symbol])
        session = blind_replay.start_session(blind_replay.BlindReplayStart(initial_cash=10000))
        opened = blind_replay.apply_action(session["id"], replay.ReplayAction(
            revision=session["revision"], action="advance", interval="daily",
        ))
        result = blind_replay.visible_time_sharing(session["id"], days=3)
        self.assertEqual(result["as_of"], opened["date"])
        self.assertEqual(result["sessions"][-1]["rows"][0]["date"], opened["timestamp"])
        blind_replay.apply_action(session["id"], replay.ReplayAction(
            revision=opened["revision"], action="advance", interval="daily",
        ))
        delta = blind_replay.visible_time_sharing(
            session["id"], days=3, through=f"{opened['date']}T09:31:00",
            previous=result["timestamp"], previous_phase=result["phase"], source_version=result["source_version"],
        )
        self.assertEqual(delta["window_start_date"], result["sessions"][0]["date"])
        self.assertEqual(delta["sessions"][0]["date"], opened["date"])
        self.assertEqual(delta["sessions"][0]["rows"][-1]["date"], delta["timestamp"])
        serialized = json.dumps([result, delta])
        self.assertNotIn(self.symbol, serialized)
        self.assertNotRegex(serialized, r"2026-[0-9]{2}-[0-9]{2}")
