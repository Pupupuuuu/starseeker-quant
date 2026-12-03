from __future__ import annotations

import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

from app.api import blind_replay, replay
from app.core.config import MarketLibraries, MarketLibrary, use_market_libraries
from app.services.blind_replay_service import _available_starts, _choose_start
from app.services.detail_snapshot import _snapshot
from app.services.replay_market import ReplayMarketDay, replay_market
from app.services.replay_service import ReplayState, _order_records
from app.services.replay_timeline import day_events


class BlindReplayServiceTest(unittest.TestCase):
    symbol = "600036.SH"
    first = 2

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.libraries = (
            MarketLibrary("primary", root / "market.duckdb", legacy=True),
            MarketLibrary("alternate", root / "alternate" / "market.duckdb"),
        )
        self.enterContext(patch.dict("os.environ", {
            "STARSEEKER_REPLAY_PATH": str(root / "stock.sqlite3"),
            "STARSEEKER_BLIND_REPLAY_PATH": str(root / "blind.sqlite3"),
        }))
        blind_replay.service.initialize_storage()
        days = [date(2020, 1, 1) + timedelta(days=index) for index in range(80)]
        self.snapshot = _snapshot(self.symbol, "one", [
            {"date": day.isoformat(), "open": 11., "high": 15., "low": 9., "close": 12.,
             "volume_shares": 100., "amount_cny": 1200.}
            for day in days if day.weekday() < 5
        ])
        self.last = self.first + 20
        self.enterContext(patch("app.services.replay_service.get_detail_snapshot", return_value=self.snapshot))
        self.enterContext(patch("app.services.blind_replay_service.get_detail_snapshot", return_value=self.snapshot))
        self.choose_start = self.enterContext(patch("app.services.blind_replay_service._choose_start", side_effect=lambda period, coverage: (
            self.snapshot, self.first, len(self.snapshot.rows) - 1 if period == "unlimited" else self.last,
        )))
        self.enterContext(patch.object(replay_market, "versions", return_value={}))

    def start(self, period="month", **settings):
        return blind_replay.start_session(blind_replay.BlindReplayStart(period=period, initial_cash=10000, **settings))

    def act(self, session, action="advance", interval="daily", **kwargs):
        return blind_replay.apply_action(session["id"], replay.ReplayAction(
            revision=session["revision"], action=action, interval=interval, **kwargs,
        ))

    def extend(self, session):
        return blind_replay.extend(session["id"], blind_replay.BlindReplayRevision(revision=session["revision"]))

    def assert_anonymous(self, value):
        serialized = json.dumps(value)
        self.assertNotIn(self.symbol, serialized)
        self.assertNotRegex(serialized, r"2020-[0-9]{2}-[0-9]{2}")
        self.assertNotIn('"identity"', serialized)

    def test_active_and_single_queries_project_only_the_requested_round(self) -> None:
        with use_market_libraries(MarketLibraries(self.libraries, "alternate")):
            self.start()
        with use_market_libraries(MarketLibraries(self.libraries, "primary")):
            closed = self.act(self.start(), "finish")
            active = self.act(self.start())
            catalog = blind_replay.list_sessions()
            with (
                patch.object(ReplayState, "deserialize", wraps=ReplayState.deserialize) as deserialize,
                patch("app.services.replay_service._order_records", wraps=_order_records) as orders,
            ):
                resumed = blind_replay.active_session()["active"]
                self.assertEqual(resumed, catalog["active"])
                self.assertEqual((resumed["timestamp"], resumed["phase"], resumed["revision"]),
                                 (active["timestamp"], active["phase"], active["revision"]))
                ended = blind_replay.get_session(closed["id"])
                self.assertEqual(ended, catalog["history"][0])
                self.assertEqual([json.loads(call.args[0])["id"] for call in deserialize.call_args_list],
                                 [active["id"], closed["id"]])
                self.assertEqual([call.args[1] for call in orders.call_args_list], [active["id"], closed["id"]])
            self.assert_anonymous(resumed)
            self.assert_anonymous(ended)

    def test_single_lookup_preserves_legacy_active_and_archived_library_rules(self) -> None:
        with use_market_libraries(MarketLibraries(self.libraries, "primary")):
            ended = self.act(self.start(), "finish")
            legacy = self.start()
            with blind_replay.service._connect(write=True) as connection:
                connection.execute("""
                    UPDATE replay_sessions SET state = json_remove(state, '$.market_library') WHERE id = ?
                """, (legacy["id"],))
            self.assertEqual(blind_replay.active_session()["active"], blind_replay.get_session(legacy["id"]))
        with use_market_libraries(MarketLibraries(self.libraries, "alternate")):
            self.assertEqual(blind_replay.active_session(), {"active": None})
            with self.assertRaises(HTTPException) as conflict:
                blind_replay.get_session(legacy["id"])
            self.assertEqual(conflict.exception.status_code, 409)
            archived = blind_replay.get_session(ended["id"])
            self.assertEqual((archived["id"], archived["revision"]), (ended["id"], ended["revision"]))
            self.assert_anonymous(archived)
            with self.assertRaises(HTTPException) as missing:
                blind_replay.get_session("missing")
            self.assertEqual(missing.exception.status_code, 404)

    def test_monthly_clock_pauses_at_deadline_inside_calendar_bucket(self) -> None:
        self.first = 3
        self.last = self.first + 20
        start = self.start(allow_extension=True)
        stopped = self.act(start, interval="monthly", steps=20)
        self.assertEqual((stopped["status"], stopped["date"], stopped["phase"]),
                         ("active", "1000000021", "close"))
        self.assertTrue(stopped["awaiting_deadline"])
        self.assertEqual(stopped["decision_periods"], ["daily"])
        self.assertEqual(len(stopped["revealed_bars"]), 21)
        self.assert_anonymous(stopped)
        rewound = self.act(stopped, action="rewind_day")
        self.assertEqual((rewound["date"], rewound["phase"]), ("1000000020", "close"))
        self.assertFalse(rewound["awaiting_deadline"])
        resumed = self.act(rewound, interval="weekly", steps=5)
        self.assertEqual(resumed["orders"], stopped["orders"])
        self.assertTrue(resumed["awaiting_deadline"])

    def test_daily_replacement_keeps_saved_anonymous_day_numbers(self) -> None:
        start = self.start(allow_extension=True)
        opening = self.act(start)
        bought = self.act(opening, "buy", shares=100)
        closing = self.act(bought)
        prepended = {**self.snapshot.rows[0], "date": "2019-12-31"}
        replacement = _snapshot(self.symbol, "replacement", [prepended, *self.snapshot.rows])
        with patch("app.services.replay_service.get_detail_snapshot", return_value=replacement):
            next_open = self.act(closing)
            self.assertEqual((next_open["date"], next_open["phase"], next_open["sellable_shares"]),
                             ("1000000002", "open", 100))
            self.assertEqual(next_open["orders"][:len(closing["orders"])], closing["orders"])
            rewound = self.act(next_open, action="rewind_day")
            self.assertEqual((rewound["date"], rewound["cash"]), (closing["date"], closing["cash"]))
            self.assert_anonymous(rewound)

    def test_rewind_restores_previous_close_and_allows_retesting_a_condition(self) -> None:
        start = self.start()
        opening = self.act(start)
        bought = self.act(opening, "buy", shares=100)
        closing = self.act(bought)
        queued = self.act(closing, "set_condition", condition={
            "kind": "trailing", "direction": "down", "activation_price": "13", "pullback": "1",
            "shares": 100, "validity": "session",
        })
        next_close = self.act(queued, steps=2)
        self.assertEqual(next_close["conditional_orders"][0]["status"], "filled")
        self.assertEqual(next_close["shares"], 0)
        self.assertTrue(next_close["can_rewind_day"])
        changed = self.act(next_close, "set_condition", condition={
            "kind": "fixed", "side": "buy", "reference_price": "10", "shares": 100, "validity": "session",
        })
        rewound = self.act(changed, "rewind_day")
        self.assertEqual(rewound["revision"], changed["revision"] + 1)
        for key in ("timestamp", "bar", "cash", "shares", "sellable_shares", "orders", "conditional_orders",
                    "period_progress"):
            self.assertEqual(rewound[key], queued[key], key)
        self.assert_anonymous(rewound)
        resumed = blind_replay.list_sessions()["active"]
        self.assertEqual(resumed, rewound)
        bars = blind_replay.visible_bars(rewound["id"], "daily", through=next_close["timestamp"])
        self.assertEqual(bars["rows"][-1]["date"], queued["date"])
        self.assertIsNone(bars["forming"])
        with self.assertRaises(HTTPException) as stale:
            self.act(changed)
        self.assertEqual(stale.exception.status_code, 409)
        tested_again = self.act(resumed, steps=2)
        sale, = [order for order in tested_again["orders"] if order.get("condition_id")]
        self.assertEqual((sale["price"], sale["condition_id"]), (14, queued["conditional_orders"][0]["id"]))
        previous = self.act(tested_again, "rewind_day")
        ready = self.act(previous, "rewind_day")
        self.assertEqual((ready["phase"], ready["shares"], ready["can_rewind_day"]), ("ready", 0, False))
        self.assertEqual((ready["orders"], ready["conditional_orders"]), ([], []))
        self.start(active_id=ready["id"], revision=ready["revision"])
        self.assertEqual(self.choose_start.call_args.args[1][self.symbol],
                         set(self.snapshot.dates[self.first:self.first + 2]))

    def test_condition_t_plus_one_expiry_cancel_and_anonymous_execution(self) -> None:
        opening = self.act(self.start())
        bought = self.act(opening, "buy", shares=100)
        terms = {"activation_price": "13.00", "pullback": "1.00", "validity": "session"}
        submitted = self.act(bought, "set_condition", condition=terms)
        closing = self.act(submitted)
        self.assertEqual((closing["conditional_orders"][-1]["status"], closing["conditional_orders"][-1]["notice"]),
                         ("tracking", "insufficient_shares"))
        self.assertEqual(closing["shares"], 100)
        cancelled = self.act(closing, "cancel_condition")
        self.assertEqual(cancelled["conditional_orders"][-1]["status"], "cancelled")
        ambiguous = self.act(cancelled, "set_condition", condition={
            **terms, "pullback": "4.00", "validity": "next_day",
        })
        expired = self.act(ambiguous, steps=2)
        self.assertEqual((expired["conditional_orders"][-1]["status"], expired["conditional_orders"][-1]["notice"]),
                         ("expired", "unconfirmed"))
        self.assertEqual(expired["shares"], 100)
        armed = self.act(expired, "set_condition", condition=terms)
        filled = self.act(armed, steps=2)
        self.assertEqual(filled["conditional_orders"][-1]["status"], "filled")
        self.assertEqual(filled["orders"][-1]["condition_source"], "daily_estimate")
        self.assertEqual(filled["orders"][-1]["price"], 14)
        self.assert_anonymous(filled)
        self.assert_anonymous(blind_replay.replay_report(filled["id"], filled["revision"]))

    def test_condition_at_next_open_uses_opening_price_after_t_plus_one(self) -> None:
        opening = self.act(self.start())
        bought = self.act(opening, "buy", shares=100)
        submitted = self.act(bought, "set_condition", condition={
            "activation_price": "13", "pullback": "1", "shares": 100, "validity": "session",
        })
        close = self.act(submitted)
        self.assertEqual(close["conditional_orders"][-1]["trigger_price"], 14)
        opened = self.act(close)
        fill = opened["orders"][-1]
        self.assertEqual((opened["shares"], fill["phase"], fill["price"], fill["condition_source"]),
                         (0, "open", 11, "daily_open"))

    def test_conditions_execute_in_queue_order_using_remaining_shares(self) -> None:
        opening = self.act(self.start())
        bought = self.act(opening, "buy", shares=300)
        trailing = self.act(bought, "set_condition", condition={
            "activation_price": "13", "pullback": "1", "shares": 100, "validity": "next_day",
        })
        stop = self.act(trailing, "set_condition", condition={
            "kind": "stop", "stop_price": "10.25", "validity": "next_day",
        })
        queued = self.act(stop, "set_condition", condition={
            "kind": "stop", "stop_price": "9.5", "shares": 100, "validity": "next_day",
        })
        cancelled = self.act(queued, "cancel_condition", condition_id=queued["conditional_orders"][-1]["id"])
        self.assertEqual([condition["status"] for condition in cancelled["conditional_orders"]],
                         ["waiting", "waiting", "cancelled"])
        end = self.act(cancelled, steps=3)
        fills = [order for order in end["orders"] if order.get("condition_id")]
        self.assertEqual([(order["condition_kind"], order["shares"], order["price"]) for order in fills],
                         [("trailing", 100, 14), ("stop", 200, 10.25)])
        self.assertEqual(len({order["id"] for order in fills}), 2)
        self.assertEqual(fills[0]["timestamp"], fills[1]["timestamp"])
        self.assertEqual(end["shares"], 0)
        self.assert_anonymous(end)

    def test_undo_of_manual_clear_restores_pending_condition(self) -> None:
        bought = self.act(self.act(self.start()), "buy", shares=100)
        opened = self.act(bought, steps=2)
        submitted = self.act(opened, "set_condition", condition={
            "kind": "stop", "stop_price": "10", "validity": "session",
        })
        sold = self.act(submitted, "sell", sell_all=True)
        self.assertEqual(sold["conditional_orders"][0]["status"], "cancelled")
        undone = self.act(sold, "undo_trade")
        self.assertEqual(undone["conditional_orders"], submitted["conditional_orders"])
        self.assertEqual((undone["cash"], undone["shares"], undone["sellable_shares"], undone["orders"]),
                         (submitted["cash"], 100, 100, submitted["orders"]))

    def test_condition_buy_waits_for_cash_and_survives_manual_clear(self) -> None:
        bought = self.act(self.act(self.start()), "buy", shares=200)
        queued = self.act(bought, "set_condition", condition={
            "side": "buy", "kind": "stop", "stop_price": "11", "shares": 900, "validity": "session",
        })
        short = self.act(queued, steps=2)
        self.assertEqual(short["conditional_orders"][0]["notice"], "insufficient_cash")
        self.assertFalse(any(order.get("condition_id") for order in short["orders"]))
        sold = self.act(short, "sell", sell_all=True)
        self.assertEqual(sold["conditional_orders"][0]["status"], "waiting")
        filled = self.act(sold, steps=2)
        self.assertEqual((filled["shares"], filled["sellable_shares"]), (900, 0))
        condition = filled["conditional_orders"][0]
        trade = filled["orders"][-1]
        self.assertEqual((trade["action"], trade["price"], trade["condition_id"]), ("buy", 11, condition["id"]))
        self.assertEqual(condition["closed_at"], trade["timestamp"])
        self.assert_anonymous(filled)

    def test_replacement_uses_only_dates_actually_revealed(self) -> None:
        unopened = self.start()
        started = self.start(active_id=unopened["id"], revision=unopened["revision"])
        self.assertEqual(self.choose_start.call_args.args[1], {})
        open_day = self.act(started)
        self.start(active_id=open_day["id"], revision=open_day["revision"])
        covered = self.choose_start.call_args.args[1]
        self.assertEqual(covered, {self.symbol: {self.snapshot.dates[self.first]}})
        dates = self.snapshot.dates[:12]
        used = {dates[5], dates[8]}
        self.assertEqual(set(_available_starts(dates, used, 3)), {1, 2, 9})
        self.assertEqual(list(_available_starts(dates, used, None)), [9, 10, 11])
        self.assertFalse(_available_starts(dates, {dates[-1]}, None))

    def test_opening_replaces_with_uncovered_tail_and_keeps_active_when_exhausted(self) -> None:
        ready = self.start()
        active = self.act(ready, steps=6)
        self.choose_start.side_effect = _choose_start
        with (
            patch("app.services.blind_replay_service.market_data_path", return_value=Path(__file__)),
            patch("app.services.blind_replay_service._symbol_counts", return_value=((self.symbol, len(self.snapshot.dates)),)),
            patch("app.services.blind_replay_service.get_detail_snapshot", return_value=self.snapshot),
            patch("app.services.blind_replay_service.random.choice", side_effect=min),
        ):
            replacement = self.start("unlimited", active_id=active["id"], revision=active["revision"])
            with blind_replay.service._connect() as connection:
                state, _ = blind_replay.service._load(connection, replacement["id"])
            self.assertEqual(state.start_date, self.snapshot.dates[self.first + 3])
            final_close = self.act(replacement, steps=2 * (len(self.snapshot.dates) - self.first - 3))
            self.assertEqual(final_close["status"], "active")
            self.assertEqual(final_close["phase"], "close")
            with self.assertRaises(HTTPException) as no_candidate:
                self.start("unlimited", active_id=final_close["id"], revision=final_close["revision"])
            self.assertEqual(no_candidate.exception.status_code, 400)
            self.assertEqual(blind_replay.list_sessions()["active"]["id"], final_close["id"])

    def test_trade_analysis_and_bounded_finish_stay_separate_from_stock_replay(self) -> None:
        stock = replay.start_session(self.symbol, replay.ReplayStart(
            start_date=date.fromisoformat(self.snapshot.dates[self.first]), initial_cash=10000,
        ))
        ready = self.start()
        self.assertEqual((ready["date"], ready["start_date"], ready["phase"]), ("1000000000", "1000000001", "ready"))
        self.assertEqual(ready["period_progress"], {"remaining_days": 21, "final_day": False})
        with self.assertRaises(HTTPException) as active_reveal:
            blind_replay.reveal(ready["id"], blind_replay.BlindReplayReveal(revealed=True, revision=0))
        self.assertEqual(active_reveal.exception.status_code, 409)
        opening = self.act(ready)
        self.assertEqual(opening["period_progress"], ready["period_progress"])
        visible = blind_replay.visible_bars(opening["id"], interval="daily", limit=30, through="1000000021T15:00:00")
        self.assertEqual(visible["rows"][-1]["date"], "1000000000")
        self.assertEqual(visible["opening"], {"date": "1000000001", "price": 11})
        bought = self.act(opening, "buy", shares=100)
        self.assertEqual((bought["shares"], bought["sellable_shares"]), (100, 0))
        next_day = self.act(bought, steps=2)
        self.assertEqual(next_day["sellable_shares"], 100)
        self.assertEqual(next_day["period_progress"], {"remaining_days": 20, "final_day": False})
        self.assertEqual(blind_replay.list_sessions()["active"]["period_progress"], next_day["period_progress"])
        sold = self.act(next_day, "sell", sell_all=True)
        analysis = blind_replay.replay_report(sold["id"], revision=sold["revision"])
        self.assertEqual(analysis["rounds"][0]["calendar_days"], 1)
        self.assertEqual(analysis["market"]["points"][-1]["equity"], sold["equity"])
        metrics = blind_replay.visible_range_statistics(sold["id"], start="0999999999", end="1000000021")
        self.assertEqual(metrics["end_date"], "1000000001")
        moving = blind_replay.visible_moving_averages(
            sold["id"], "1000000000", "1000000021", "2", "daily", sold["timestamp"], "open",
        )
        self.assertEqual([row["date"] for row in moving["rows"]], ["1000000000", "1000000001"])
        ended = self.act(sold, steps=100)
        self.assertEqual((ended["status"], ended["date"]), ("completed", "1000000021"))
        self.assertNotIn("period_progress", ended)
        self.assertEqual(ended["chart_updates"]["daily"]["rows"][-1]["date"], "1000000021")
        for payload in (ready, visible, sold, metrics, moving, analysis, ended, blind_replay.list_sessions()):
            self.assert_anonymous(payload)
        with patch("app.services.blind_replay_service._instrument_names", return_value={self.symbol: "招商银行"}):
            revealed = blind_replay.reveal(ended["id"], blind_replay.BlindReplayReveal(
                revealed=True, revision=ended["revision"],
            ))
        self.assertEqual(revealed["identity"], {"symbol": self.symbol, "name": "招商银行"})
        self.assertEqual(revealed["date"], self.snapshot.dates[self.last])
        self.assertEqual(blind_replay.replay_report(ended["id"])["rounds"][0]["calendar_days"], 3)
        hidden = blind_replay.reveal(ended["id"], blind_replay.BlindReplayReveal(
            revealed=False, revision=revealed["revision"],
        ))
        self.assert_anonymous(hidden)
        self.assertEqual(replay.list_sessions(self.symbol), {"active": stock, "history": []})

    def test_last_close_remains_tradable_and_concurrent_restart_is_atomic(self) -> None:
        ready = self.start()
        previous = self.act(ready, steps=40)
        self.assertEqual(previous["period_progress"], {"remaining_days": 1, "final_day": False})
        opening = self.act(previous)
        self.assertEqual(opening["period_progress"], {"remaining_days": 1, "final_day": True})
        closing = self.act(opening)
        self.assertEqual((closing["status"], closing["date"], closing["phase"]), ("active", "1000000021", "close"))
        self.assertEqual(closing["period_progress"], {"remaining_days": 0, "final_day": True})
        bought = self.act(closing, "buy", shares=100)
        ended = self.act(bought)
        self.assertEqual((ended["status"], ended["shares"]), ("completed", 100))
        self.assertFalse(ended["chart_updates"]["daily"]["rows"])

        active = self.start("unlimited")
        self.assertNotIn("period_progress", active)

        def restart():
            try:
                return self.start(active_id=active["id"], revision=active["revision"])
            except HTTPException as exc:
                return exc.status_code

        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(lambda _: restart(), range(2)))
        self.assertEqual(results.count(409), 1)
        catalog = blind_replay.list_sessions()
        self.assertEqual([round_["status"] for round_ in catalog["history"]], ["ended_early", "completed"])
        self.assertIn(catalog["active"], results)

    def test_drawing_calendar_is_available_only_after_reveal_and_stops_at_cursor(self) -> None:
        active = self.act(self.start())
        with self.assertRaises(HTTPException) as before_end:
            blind_replay.drawing_calendar(active["id"], active["revision"])
        self.assertEqual(before_end.exception.status_code, 409)
        ended = self.act(active, "finish")
        with self.assertRaises(HTTPException) as anonymous:
            blind_replay.drawing_calendar(ended["id"], ended["revision"])
        self.assertEqual(anonymous.exception.status_code, 409)
        revealed = blind_replay.reveal(ended["id"], blind_replay.BlindReplayReveal(
            revealed=True, revision=ended["revision"],
        ))
        self.assertEqual(blind_replay.drawing_calendar(revealed["id"], revealed["revision"]), {
            "first_day": 1 - self.first, "dates": self.snapshot.dates[:self.first + 1],
        })
        with self.assertRaises(HTTPException) as stale:
            blind_replay.drawing_calendar(revealed["id"], ended["revision"])
        self.assertEqual(stale.exception.status_code, 409)
        hidden = blind_replay.reveal(revealed["id"], blind_replay.BlindReplayReveal(
            revealed=False, revision=revealed["revision"],
        ))
        with self.assertRaises(HTTPException) as rehidden:
            blind_replay.drawing_calendar(hidden["id"], hidden["revision"])
        self.assertEqual(rehidden.exception.status_code, 409)

    def test_deadline_pauses_large_stride_and_extends_existing_round(self) -> None:
        bought = self.act(self.act(self.start(allow_extension=True)), "buy", shares=100)
        with self.assertRaises(HTTPException) as too_early:
            self.extend(bought)
        self.assertEqual(too_early.exception.status_code, 400)
        closing = self.act(bought, steps=100)
        self.assertEqual((closing["status"], closing["timestamp"]), ("active", "1000000021T15:00:00"))
        self.assertTrue(closing["awaiting_deadline"])
        self.assertEqual(closing["period_progress"], {"remaining_days": 0, "final_day": True})
        with self.assertRaises(HTTPException) as cannot_advance:
            self.act(closing)
        self.assertEqual(cannot_advance.exception.status_code, 400)
        with patch.object(blind_replay.service, "_covered_dates", return_value={
            self.symbol: {self.snapshot.dates[self.last + 3]},
        }):
            with self.assertRaises(HTTPException) as already_trained:
                self.extend(closing)
        self.assertEqual(already_trained.exception.status_code, 400)
        self.assertEqual(blind_replay.list_sessions()["active"]["revision"], closing["revision"])
        updated_snapshot = _snapshot(self.symbol, "two", [
            {**self.snapshot.rows[0], "date": "2019-12-31"}, *self.snapshot.rows,
        ])
        self.enterContext(patch("app.services.replay_service.get_detail_snapshot", return_value=updated_snapshot))
        extended = self.extend(closing)
        for field in ("id", "timestamp", "start_date", "equity", "shares", "orders"):
            self.assertEqual(extended[field], closing[field])
        self.assertEqual(extended["revision"], closing["revision"] + 1)
        self.assertEqual(extended["period_progress"], {"remaining_days": 21, "final_day": False})
        self.assertFalse(extended["awaiting_deadline"])
        with self.assertRaises(HTTPException) as stale:
            self.extend(closing)
        self.assertEqual(stale.exception.status_code, 409)
        next_open = self.act(extended)
        self.assertEqual(next_open["timestamp"], "1000000022T09:30:00")

        next_deadline = self.act(next_open, steps=100)
        self.assertEqual(next_deadline["date"], "1000000042")
        with self.assertRaises(HTTPException) as insufficient:
            self.extend(next_deadline)
        self.assertEqual(insufficient.exception.status_code, 400)
        self.assertEqual(self.act(next_deadline, "finish")["status"], "completed")

    def test_unlimited_round_never_waits_for_extension(self) -> None:
        active = self.start("unlimited", allow_extension=True)
        closing = self.act(active, steps=2 * (len(self.snapshot.dates) - self.first))
        self.assertFalse(closing["awaiting_deadline"])
        with self.assertRaises(HTTPException) as unlimited:
            self.extend(closing)
        self.assertEqual(unlimited.exception.status_code, 400)
        self.assertEqual(self.act(closing)["status"], "completed")

    def test_settlement_sells_only_sellable_shares_after_same_event_buy(self) -> None:
        first_buy = self.act(self.act(self.start(sell_on_finish=True)), "buy", shares=100)
        next_buy = self.act(self.act(first_buy, steps=2), "buy", shares=100)
        ended = self.act(next_buy, "finish")
        self.assertEqual((ended["status"], ended["shares"], ended["sellable_shares"]), ("ended_early", 100, 0))
        first, _, second, settlement = ended["orders"]
        self.assertEqual(settlement["timestamp"], second["timestamp"])
        self.assertEqual(settlement["price"], ended["price"])
        self.assertEqual((settlement["action"], settlement["shares"], settlement["status"]), ("sell", 100, "filled"))
        self.assertTrue(settlement["settlement"])
        report = blind_replay.replay_report(ended["id"], ended["revision"])
        self.assertEqual(report["market"]["points"][-1]["equity"], ended["equity"])
        self.assertEqual(report["open_round"]["remaining_shares"], 100)
        self.assertAlmostEqual(report["total_fees"], sum(
            order[key] for order in (first, second, settlement) for key in ("commission", "stamp_duty", "transfer_fee")
        ))

    def test_natural_and_replacement_settlements_use_ending_round_rule(self) -> None:
        bought = self.act(self.act(self.start(sell_on_finish=True)), "buy", shares=100)
        ended = self.act(bought, steps=100)
        self.assertEqual((ended["status"], ended["shares"]), ("completed", 0))
        self.assertEqual(ended["orders"][-1]["timestamp"], "1000000021T15:00:00")
        self.assertTrue(ended["orders"][-1]["settlement"])
        bought = self.act(self.act(self.start(sell_on_finish=True)), "buy", shares=100)
        next_day = self.act(bought, steps=2)
        self.start(active_id=next_day["id"], revision=next_day["revision"])
        replaced = blind_replay.list_sessions()["history"][0]
        self.assertEqual((replaced["id"], replaced["status"], replaced["shares"]), (bought["id"], "ended_early", 0))
        self.assertTrue(replaced["orders"][-1]["settlement"])

    def test_real_date_mode_requires_explicit_identity_reveal(self) -> None:
        bought = self.act(self.act(self.start(show_real_dates=True)), "buy", shares=100)
        first_date = self.snapshot.dates[self.first]
        self.assertEqual(bought["start_date"], first_date)
        self.assertEqual(bought["orders"][0]["date"], first_date)
        bars = blind_replay.visible_bars(bought["id"], interval="daily", limit=30)
        self.assertEqual(bars["opening"]["date"], first_date)
        report = blind_replay.replay_report(bought["id"], bought["revision"])
        self.assertEqual(report["market"]["points"][-1]["timestamp"], bought["timestamp"])
        ended = self.act(bought, "finish")
        for payload in (bought, bars, report, ended):
            self.assertNotIn(self.symbol, json.dumps(payload))
            self.assertNotIn("identity", payload)
        with patch("app.services.blind_replay_service._instrument_names", return_value={self.symbol: "招商银行"}):
            revealed = blind_replay.reveal(ended["id"], blind_replay.BlindReplayReveal(
                revealed=True, revision=ended["revision"],
            ))
        self.assertEqual(revealed["identity"]["symbol"], self.symbol)
        hidden = blind_replay.reveal(ended["id"], blind_replay.BlindReplayReveal(
            revealed=False, revision=revealed["revision"],
        ))
        self.assertNotIn("identity", hidden)
        self.assertEqual(hidden["date"], first_date)

    def test_minutes_share_the_anonymous_day_and_current_price(self) -> None:
        first = self.snapshot.dates[self.first]
        minutes = [{"timestamp": f"{first}T09:30:00", "open": 11, "high": 11, "low": 11,
                    "close": 11, "volume": 1, "amount": 1100}]
        for start in ("09:30:00", "13:00:00"):
            timestamp = datetime.fromisoformat(f"{first}T{start}")
            for offset in range(1, 121):
                minutes.append({
                    "timestamp": (timestamp + timedelta(minutes=offset)).isoformat(),
                    "open": 11, "high": 12, "low": 11, "close": 12, "volume": 1, "amount": 1200,
                })

        def market_day(_symbol, row, _versions):
            visible = minutes if row["date"] == first else []
            return ReplayMarketDay(row, visible, day_events(row, visible))

        with patch.object(replay_market, "day", side_effect=market_day):
            opening = self.act(self.start())
            self.assertIn("1min", opening["available_periods"])
            minute = self.act(opening, interval="1min", steps=3)
            self.assertEqual(minute["timestamp"], "1000000001T09:32:00")
            self.assertEqual(minute["period_progress"], {"remaining_days": 21, "final_day": False})
            five = self.act(minute, interval="5min")
            self.assertEqual(five["timestamp"], "1000000001T09:35:00")
            self.assertEqual(five["chart_updates"]["daily"]["forming"]["close"], five["price"])
            self.assertEqual(five["chart_updates"]["5min"]["rows"][-1]["close"], five["price"])
            self.assert_anonymous(five)
            rewound = self.act(five, "rewind_day", interval="5min")
            self.assertEqual(rewound["phase"], "ready")
            for interval in ("1min", "5min"):
                bars = blind_replay.visible_bars(rewound["id"], interval, through=five["timestamp"])
                self.assertEqual(bars["rows"], [])
                self.assertIsNone(bars["forming"])
                self.assertIsNone(bars["opening"])
