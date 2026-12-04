from __future__ import annotations

import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

import duckdb
from fastapi import HTTPException
from pydantic import ValidationError

from app.api.replay import (
    ReplayAction, ReplayConditionalOrder, ReplayStart, apply_action, list_sessions, order_quantities, replay_report,
    service as replay_service, start_session, visible_bars, visible_daily,
    visible_moving_averages, visible_range_statistics,
)
from app.core.config import market_database_path
from app.services.detail_service import DetailSnapshotChangedError
from app.services.detail_snapshot import _snapshot
from app.services.market_source import connect_daily
from app.services.replay_market import ReplayMarketDay, replay_market
from app.services.replay_service import ReplayService
from app.services.replay_timeline import CALENDAR_PERIODS, PERIODS, day_events, prepare_minute_session


class ReplayServiceTest(unittest.TestCase):
    symbol = "600036.SH"
    start_day = date(2020, 1, 3)

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.replay_path = Path(temporary.name) / "replay.sqlite3"
        environment = patch.dict("os.environ", {
            "STARSEEKER_REPLAY_PATH": str(self.replay_path),
            "STARSEEKER_MARKET_DATA_ROOT": temporary.name,
            "STARSEEKER_INTRADAY_DATA_ROOT": temporary.name,
        })
        environment.start()
        self.addCleanup(environment.stop)
        replay_service.initialize_storage()
        self.snapshot = _snapshot(self.symbol, "one", [
            {"date": "2020-01-02", "open": 9.0, "high": 10.0, "low": 9.0, "close": 10.0,
             "volume_shares": 100.0, "amount_cny": 900.0},
            {"date": "2020-01-03", "open": 11.0, "high": 12.0, "low": 11.0, "close": 12.0,
             "volume_shares": 200.0, "amount_cny": 2200.0},
            {"date": "2020-01-06", "open": 13.0, "high": 15.0, "low": 13.0, "close": 14.0,
             "volume_shares": 300.0, "amount_cny": 3900.0},
        ])
        source = patch("app.services.replay_service.get_detail_snapshot", side_effect=self._get_snapshot)
        source.start()
        self.addCleanup(source.stop)

    def _get_snapshot(self, symbol: str, version: str | None = None):
        if version is not None and version != self.snapshot.version:
            raise DetailSnapshotChangedError("日线数据已更新")
        return self.snapshot

    def _start(self, start_day=None, **settings) -> dict:
        return start_session(self.symbol, ReplayStart(start_date=start_day, initial_cash=10000, **settings))

    def _action(self, session: dict, action: str, **order) -> dict:
        return apply_action(self.symbol, session["id"], ReplayAction(
            revision=session["revision"], action=action, **order,
        ))

    def _visible(self, session: dict, *, before=None, through=None, limit=300) -> list[str]:
        result = visible_daily(self.symbol, session["id"], before=before, through=through, limit=limit)
        self.assertEqual(set(result), {"rows", "has_more"})
        return [row["date"] for row in result["rows"]]

    def _minute_database(self, periods: dict[str, list[tuple]]) -> None:
        path = market_database_path()
        path.parent.mkdir()
        with duckdb.connect(str(path)) as connection:
            connection.execute("""
                CREATE TABLE import_versions (period VARCHAR, version VARCHAR);
                CREATE TABLE minute_bars (
                    period VARCHAR, symbol VARCHAR, session_date DATE, trade_time TIME, timestamp TIMESTAMP,
                    open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume DOUBLE, amount DOUBLE,
                    source VARCHAR, price_basis VARCHAR, volume_unit VARCHAR, bar_label VARCHAR
                )
            """)
            for period, rows in periods.items():
                connection.execute("INSERT INTO import_versions VALUES (?, ?)", [period, f"{period}-test"])
                connection.executemany("""
                    INSERT INTO minute_bars VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1000,
                                                    'vendor_minute', 'qfq', 'lot', 'end')
                """, [(period, self.symbol, day, clock, f"{day}T{clock}:00", *prices) for day, clock, *prices in rows])

    def test_reveal_only_closed_bars_and_trade_at_each_phase_price(self) -> None:
        ready = self._start(self.start_day)
        self.assertEqual((ready["phase"], ready["date"], ready["price"]), ("ready", "2020-01-02", 10.0))
        self.assertIsNone(ready["previous_close"])
        self.assertEqual(self._visible(ready, before=date.max), ["2020-01-02"])
        self.assertFalse(ready["limits_verified"])

        opening = self._action(ready, "advance")
        self.assertEqual((opening["phase"], opening["price"], opening["bar"]), ("open", 11.0, None))
        self.assertEqual(opening["previous_close"], 10.0)
        self.assertEqual(self._visible(opening, before=date.max, through=date.max), ["2020-01-02"])
        bought = self._action(opening, "buy", shares=100)
        self.assertEqual((bought["shares"], bought["sellable_shares"], bought["cash"]), (100, 0, 8894.99))
        self.assertEqual((bought["orders"][-1]["price"], bought["orders"][-1]["commission"]), (11.0, 5.0))
        self.assertEqual(list_sessions(self.symbol)["active"], bought)

        closing = self._action(bought, "advance")
        self.assertEqual((closing["phase"], closing["price"], closing["bar"]["high"]), ("close", 12.0, 12.0))
        self.assertEqual(closing["previous_close"], 10.0)
        self.assertEqual(self._visible(closing), ["2020-01-02", "2020-01-03"])
        self.assertEqual(self._visible(closing, before=self.start_day, limit=1), ["2020-01-02"])
        self.assertEqual(self._visible(closing, through=date(2020, 1, 2)), ["2020-01-02"])
        rejected = self._action(closing, "sell", shares=100)
        self.assertEqual(rejected["orders"][-1]["status"], "rejected")
        self.assertIn("可卖股份不足", rejected["orders"][-1]["reason"])
        self.assertEqual(rejected["cash"], bought["cash"])

        next_open = self._action(rejected, "advance")
        self.assertEqual(next_open["sellable_shares"], 100)
        self.assertEqual(next_open["previous_close"], 12.0)
        sold = self._action(next_open, "sell", sell_all=True)
        self.assertEqual((sold["shares"], sold["cash"]), (0, 10189.33))
        self.assertEqual(sold["orders"][-1]["stamp_duty"], 0.65)
        completed = self._action(self._action(sold, "advance"), "advance")
        self.assertEqual(completed["status"], "completed")
        self.assertEqual(completed["orders"][-1]["status"], "skipped")
        self.assertEqual(list_sessions(self.symbol), {"active": None, "history": [completed]})
        report = replay_report(self.symbol, completed["id"])
        self.assertEqual((report["win_rate"], report["realized_pnl"], report["unrealized_pnl"]), (100.0, 189.33, 0.0))
        self.assertEqual(report["rounds"][0]["order_indices"], [0, 2])
        self.assertAlmostEqual(report["rounds"][0]["return_percent"], 189.33 / 1105.01 * 100)
        self.assertAlmostEqual(report["rounds"][0]["market_return"], (13 / 11 - 1) * 100)
        self.assertEqual(report["market"]["points"][-1]["equity"], completed["equity"])

    def test_report_stops_at_start_of_last_day_and_keeps_partial_sale_out_of_win_rate(self) -> None:
        ready = self._start(self.start_day)
        before_open = replay_report(self.symbol, ready["id"], revision=ready["revision"])
        self.assertIsNone(before_open["market"])
        self.assertEqual(before_open["market_message"], "推进到首个开盘后可查看走势。")
        self.assertEqual(list_sessions(self.symbol)["active"], ready)

        opening = self._action(ready, "advance", interval="daily")
        bought = self._action(opening, "buy", interval="daily", shares=200)
        next_open = self._action(bought, "advance", interval="daily", steps=2)
        sold = self._action(next_open, "sell", interval="daily", shares=100)
        with self.assertRaises(HTTPException) as stale:
            replay_report(self.symbol, sold["id"], revision=next_open["revision"])
        self.assertEqual(stale.exception.status_code, 409)
        analysis = replay_report(self.symbol, sold["id"], revision=sold["revision"])
        self.assertEqual(list_sessions(self.symbol)["active"], sold)

        ended = self._action(sold, "finish")
        report = replay_report(self.symbol, ended["id"])
        self.assertEqual(analysis, report)
        self.assertEqual(report["rounds"], [])
        self.assertIsNone(report["win_rate"])
        self.assertEqual(report["open_round"]["remaining_shares"], 100)
        self.assertEqual(report["open_round"]["pnl"], ended["pnl"])
        self.assertAlmostEqual(report["open_round"]["return_percent"], ended["pnl"] / 2205.02 * 100)
        self.assertAlmostEqual(report["open_round"]["market_return"], (13 / 11 - 1) * 100)
        self.assertEqual((report["realized_pnl"], report["unrealized_pnl"], report["total_fees"]), (191.83, 197.49, 10.68))
        market = report["market"]
        self.assertEqual([point["timestamp"] for point in market["points"]], [
            "2020-01-03T09:30:00", "2020-01-03T15:00:00", "2020-01-06T09:30:00",
        ])
        self.assertEqual(market["points"][-1]["price"], 13)
        self.assertAlmostEqual(market["amplitude_percent"], 2 / 11 * 100)
        self.assertEqual(market["points"][-1]["equity"], ended["equity"])

        self.snapshot = _snapshot(self.symbol, "new", list(self.snapshot.rows))
        unavailable = replay_report(self.symbol, ended["id"])
        self.assertIsNone(unavailable["market"])
        self.assertEqual(unavailable["open_round"], report["open_round"])

    def test_daily_condition_estimate_keeps_manual_close_decision_and_reports_both_fills(self) -> None:
        rows = [*self.snapshot.rows[:-1], {**self.snapshot.rows[-1], "open": 10, "high": 10.4, "low": 9.2, "close": 9.2}]
        self.snapshot = _snapshot(self.symbol, "one", rows)
        with patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            bought = self._action(opening, "buy", shares=200, interval="daily")
            terms = {"activation_price": "10.35", "pullback": "0.10", "shares": 100, "validity": "next_day"}
            submitted = self._action(bought, "set_condition", condition=terms, interval="daily")
            self.assertTrue(submitted["decided"])
            self.assertEqual(submitted["orders"], bought["orders"])
            self.assertEqual(list_sessions(self.symbol)["active"]["conditional_orders"], submitted["conditional_orders"])
            with self.assertRaises(HTTPException) as stale:
                self._action(bought, "cancel_condition")
            self.assertEqual(stale.exception.status_code, 409)
            next_open = self._action(submitted, "advance", steps=2, interval="daily")
            self.assertEqual(next_open["conditional_orders"][-1]["status"], "waiting")
            self.assertIsNone(next_open["conditional_orders"][-1]["peak"])
            closing = self._action(next_open, "advance", interval="daily")
            filled = closing["orders"][-1]
            self.assertEqual((filled["price"], filled["timestamp"], filled["condition_source"]),
                             (10.30, "2020-01-06T15:00:00", "daily_estimate"))
            self.assertEqual((closing["conditional_orders"][-1]["status"], closing["price"], closing["shares"]),
                             ("filled", 9.20, 100))
            self.assertFalse(closing["decided"])
            sold = self._action(closing, "sell", sell_all=True, interval="daily")
            self.assertEqual(sold["orders"][-1]["timestamp"], filled["timestamp"])
            report = replay_report(self.symbol, sold["id"])
            self.assertEqual(report["market"]["points"][-1]["equity"], sold["equity"])
            self.assertEqual(len(report["rounds"][0]["order_indices"]), 3)

    def test_same_quote_allows_multiple_trades_and_undo_restores_only_latest_fill(self) -> None:
        opening = self._action(self._start(self.start_day), "advance")
        bought = self._action(opening, "buy", shares=100)
        again = self._action(bought, "buy", shares=200)
        self.assertEqual((again["shares"], again["sellable_shares"]), (300, 0))
        self.assertEqual(len({order["id"] for order in again["orders"]}), 2)
        with self.assertRaises(HTTPException) as stale:
            self._action(bought, "buy", shares=200)
        self.assertEqual(stale.exception.status_code, 409)
        undone = self._action(again, "undo_trade")
        self.assertEqual((undone["cash"], undone["shares"], undone["sellable_shares"], undone["orders"]),
                         (bought["cash"], 100, 0, bought["orders"]))
        close = self._action(undone, "advance")
        with self.assertRaises(HTTPException) as past:
            self._action(close, "undo_trade")
        self.assertEqual(past.exception.status_code, 400)
        next_open = self._action(close, "advance")
        self.assertEqual(next_open["sellable_shares"], 100)

    def test_legacy_condition_and_manual_trade_can_be_restored_and_undone(self) -> None:
        opening = self._action(self._start(self.start_day), "advance")
        bought = self._action(opening, "buy", shares=100)
        submitted = self._action(bought, "set_condition", condition={
            "activation_price": "12", "pullback": "0.10", "validity": "session",
        })
        with closing(sqlite3.connect(self.replay_path)) as connection, connection:
            connection.execute("""
                UPDATE replay_sessions SET state = json_remove(json_set(state, '$.conditional_sell',
                    json_remove(json_extract(state, '$.conditional_orders[0]'), '$.id', '$.kind', '$.stop_price',
                        '$.side', '$.trough', '$.closed_at', '$.closed_phase')),
                    '$.conditional_orders')
            """)
            connection.execute("UPDATE replay_orders SET record = json_remove(record, '$.id', '$.cash_change'), phase = 'open'")
        restored = list_sessions(self.symbol)["active"]
        self.assertEqual(restored["conditional_orders"][0]["kind"], "trailing")
        self.assertEqual(restored["conditional_orders"][0]["side"], "sell")
        self.assertTrue(restored["conditional_orders"][0]["id"].startswith("legacy-"))
        undone = self._action(submitted, "undo_trade")
        self.assertEqual((undone["cash"], undone["shares"], undone["orders"]), (opening["cash"], 0, []))
        self.assertEqual(undone["conditional_orders"][0]["status"], "cancelled")

    def test_empty_account_can_buy_on_rebound_today_and_retains_t_plus_one(self) -> None:
        with patch.object(replay_market, "versions", return_value={}):
            open_ = self._action(self._start(self.start_day), "advance", interval="daily")
            queued = self._action(open_, "set_condition", interval="daily", condition={
                "side": "buy", "activation_price": "11.25", "pullback": "0.50", "shares": 100, "validity": "today",
            })
            self.assertEqual(queued["shares"], 0)
            self.assertEqual(queued["orders"], [])
            closed = self._action(queued, "advance", interval="daily")
            fill = closed["orders"][-1]
            self.assertEqual((fill["action"], fill["price"], fill["condition_source"]), ("buy", 11.50, "daily_estimate"))
            self.assertEqual((closed["shares"], closed["sellable_shares"], closed["conditional_orders"][0]["trough"]),
                             (100, 0, 11))
            rejected_sell = self._action(closed, "sell", shares=100, interval="daily")
            self.assertEqual(rejected_sell["orders"][-1]["status"], "rejected")
            with self.assertRaises(HTTPException):
                self._action(rejected_sell, "set_condition", condition={
                    "side": "buy", "kind": "stop", "stop_price": "12", "shares": 100, "validity": "today",
                })
            after = self._action(rejected_sell, "advance", interval="daily")
            self.assertEqual(after["sellable_shares"], 100)

    def test_rewind_supports_a_saved_session_without_day_checkpoints(self) -> None:
        with patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance")
            bought = self._action(opening, "buy", shares=100)
            close = self._action(bought, "advance")
            queued = self._action(close, "set_condition", condition={
                "kind": "trailing", "direction": "down", "activation_price": "13",
                "pullback": "1", "shares": 100, "validity": "next_day",
            })
            next_close = self._action(queued, "advance_close")
            self.assertEqual((next_close["shares"], next_close["conditional_orders"][0]["status"]), (0, "filled"))
            with closing(sqlite3.connect(self.replay_path)) as connection, connection:
                connection.execute("DELETE FROM replay_day_checkpoints")
            rewound = self._action(next_close, "rewind_day")
        for key in ("date", "cash", "shares", "sellable_shares", "conditional_orders"):
            self.assertEqual(rewound[key], queued[key], key)
        self.assertEqual([order["action"] for order in rewound["orders"] if order["status"] == "filled"], ["buy"])
        self.assertEqual(self._visible(rewound), list(self.snapshot.dates[:2]))

    def test_fixed_orders_buy_low_and_sell_high_after_a_lower_open(self) -> None:
        last = {**self.snapshot.rows[-1], "open": 9, "high": 10.1, "low": 8.4, "close": 9.5}
        self.snapshot = _snapshot(self.symbol, "one", [*self.snapshot.rows[:-1], last])
        with patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            bought = self._action(opening, "buy", shares=200, interval="daily")
            closing = self._action(bought, "advance", interval="daily")
            terms = {"kind": "fixed", "shares": 100, "validity": "next_day"}
            sell = self._action(closing, "set_condition", condition={**terms, "reference_price": "10"})
            queued = self._action(sell, "set_condition", condition={**terms, "side": "buy", "reference_price": "8.5"})
            next_open = self._action(queued, "advance", interval="daily")
            self.assertEqual([order["direction"] for order in next_open["conditional_orders"]], ["up", "down"])
            self.assertFalse(any("condition_id" in order for order in next_open["orders"]))
            end = self._action(next_open, "advance", interval="daily")
        fills = [order for order in end["orders"] if "condition_id" in order]
        self.assertEqual([(order["action"], order["condition_trigger_price"], order["price"], order["condition_source"])
                          for order in fills], [("sell", 10, 10, "daily_estimate"), ("buy", 8.5, 8.5, "daily_estimate")])
        restored = list_sessions(self.symbol)["active"]
        self.assertEqual(restored["conditional_orders"], end["conditional_orders"])
        self.assertEqual(restored["orders"], end["orders"])
        self.assertEqual((end["shares"], end["sellable_shares"]), (200, 100))

    def test_fixed_offset_uses_same_reference_for_each_side_and_direction(self) -> None:
        last = {**self.snapshot.rows[-1], "open": 10, "high": 10.5, "low": 9.5, "close": 10}
        self.snapshot = _snapshot(self.symbol, "one", [*self.snapshot.rows[:-1], last])
        combinations = [("buy", "up", 10.2), ("buy", "down", 9.8), ("sell", "up", 10.2), ("sell", "down", 9.8)]
        with patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            session = self._action(opening, "buy", shares=200, interval="daily")
            for side, direction, trigger in combinations:
                session = self._action(session, "set_condition", condition={
                    "kind": "fixed", "reference_price": "10", "price_offset": "0.2",
                    "direction": direction, "side": side, "shares": 100, "validity": "next_day",
                })
                self.assertEqual(session["conditional_orders"][-1]["trigger_price"], trigger)
            end = self._action(session, "advance", steps=3, interval="daily")
        fills = [order for order in end["orders"] if "condition_id" in order]
        self.assertEqual([(order["action"], order["price"]) for order in fills],
                         [(side, trigger) for side, _, trigger in combinations])
        self.assertEqual((end["shares"], end["sellable_shares"]), (200, 0))

    def test_fixed_order_at_opening_price_requires_a_later_touch(self) -> None:
        last = {**self.snapshot.rows[-1], "open": 10, "high": 10.2, "low": 9.6, "close": 9.8}
        self.snapshot = _snapshot(self.symbol, "one", [*self.snapshot.rows[:-1], last])
        with patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            bought = self._action(opening, "buy", shares=200, interval="daily")
            next_open = self._action(bought, "advance", steps=2, interval="daily")
            terms = {"kind": "fixed", "reference_price": "10", "shares": 100, "validity": "today"}
            sell = self._action(next_open, "set_condition", condition=terms)
            queued = self._action(sell, "set_condition", condition={**terms, "reference_price": "10.25"})
            self.assertEqual([order["status"] for order in queued["conditional_orders"]], ["waiting", "waiting"])
            end = self._action(queued, "advance", interval="daily")
        fills = [order for order in end["orders"] if "condition_id" in order]
        self.assertEqual([(order["price"], order["condition_source"]) for order in fills], [(10, "daily_estimate")])
        self.assertEqual([order["status"] for order in end["conditional_orders"]], ["filled", "expired"])

    def test_fixed_price_orders_wait_even_after_observation_if_open_gaps_past_trigger(self) -> None:
        first = {**self.snapshot.rows[1], "open": 10, "high": 10.1, "low": 9.9, "close": 10}
        last = {**self.snapshot.rows[-1], "open": 10.5, "high": 10.6, "low": 10.5, "close": 10.6}
        self.snapshot = _snapshot(self.symbol, "one", [self.snapshot.rows[0], first, last])
        with patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            bought = self._action(opening, "buy", shares=100, interval="daily")
            terms = {"kind": "fixed", "reference_price": "10", "shares": 100, "validity": "next_day"}
            sell = self._action(bought, "set_condition", condition=terms)
            buy = self._action(sell, "set_condition", condition={**terms, "side": "buy", "reference_price": "11"})
            target = self._action(buy, "set_condition", condition={
                **terms, "direction": "up", "price_offset": "0.2", "validity": "session",
            })
            queued = self._action(target, "set_condition", condition={
                **terms, "side": "buy", "direction": "up", "price_offset": "0.2", "validity": "session",
            })
            closing = self._action(queued, "advance", interval="daily")
            self.assertEqual([order["status"] for order in closing["conditional_orders"]],
                             ["waiting", "waiting", "tracking", "tracking"])
            next_open = self._action(closing, "advance", interval="daily")
            end = self._action(next_open, "advance", interval="daily")
        self.assertFalse(any("condition_id" in order for order in end["orders"]))
        self.assertEqual([order["status"] for order in end["conditional_orders"]],
                         ["expired", "expired", "tracking", "tracking"])

    def test_fixed_offset_needs_ordered_touches_on_both_sides_and_directions(self) -> None:
        previous_day, submission_day, first_day = self.snapshot.rows
        for direction, wrong_side, trigger, gap in (("up", 9.8, 10.2, 10.5), ("down", 10.3, 9.8, 9.5)):
            with self.subTest(direction=direction), patch.object(replay_market, "versions", return_value={}):
                dates = [first_day["date"], "2020-01-07", "2020-01-08", "2020-01-09", "2020-01-10"]
                rows = [
                    {**first_day, "date": date, **dict.fromkeys(("open", "high", "low", "close"), price)}
                    for date, price in zip(dates, (wrong_side, trigger, 10, gap, trigger), strict=True)
                ]
                self.snapshot = _snapshot(self.symbol, "one", [previous_day, submission_day, *rows])
                active = list_sessions(self.symbol)["active"]
                settings = {"active_id": active["id"], "revision": active["revision"]} if active else {}
                opening = self._action(self._start(self.start_day, **settings), "advance", interval="daily")
                bought = self._action(opening, "buy", shares=200, interval="daily")
                queued = self._action(bought, "advance", interval="daily")
                for side in ("buy", "sell"):
                    queued = self._action(queued, "set_condition", condition={
                        "kind": "fixed", "side": side, "reference_price": "10", "price_offset": "0.20",
                        "direction": direction, "shares": 100, "validity": "session",
                    })
                premature_trigger = self._action(queued, "advance", steps=3, interval="daily")
                self.assertEqual([order["status"] for order in premature_trigger["conditional_orders"]],
                                 ["waiting", "waiting"])
                self.assertFalse(any("condition_id" in order for order in premature_trigger["orders"]))
                observed = self._action(premature_trigger, "advance", steps=2, interval="daily")
                self.assertEqual([order["status"] for order in observed["conditional_orders"]],
                                 ["tracking", "tracking"])
                past_gap = self._action(observed, "advance", steps=3, interval="daily")
                self.assertEqual([order["status"] for order in past_gap["conditional_orders"]],
                                 ["tracking", "tracking"])
                self.assertFalse(any("condition_id" in order for order in past_gap["orders"]))
                at_trigger = self._action(past_gap, "advance", interval="daily")
                fills = [order for order in at_trigger["orders"] if "condition_id" in order]
                self.assertEqual([(order["action"], order["price"], order["condition_source"]) for order in fills],
                                 [("buy", trigger, "daily_open"), ("sell", trigger, "daily_open")])

    def test_legacy_fixed_observation_requires_a_confirmed_touch_after_resume(self) -> None:
        last = {**self.snapshot.rows[-1], "open": 7.25, "high": 7.25, "low": 7, "close": 7.05}
        self.snapshot = _snapshot(self.symbol, "one", [*self.snapshot.rows[:-1], last])
        with patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            bought = self._action(opening, "buy", shares=100, interval="daily")
            queued = self._action(bought, "set_condition", condition={
                "kind": "fixed", "reference_price": "7.30", "price_offset": "0.05",
                "direction": "down", "shares": 100, "validity": "session",
            })
            with closing(sqlite3.connect(self.replay_path)) as connection, connection:
                connection.execute("""
                    UPDATE replay_sessions SET state = json_set(
                        json_remove(state, '$.conditional_orders[0].reference_touched_at'),
                        '$.conditional_orders[0].reference_observed', json('true'),
                        '$.conditional_orders[0].status', 'tracking',
                        '$.conditional_orders[0].notice', 'unconfirmed'
                    ) WHERE id = ?
                """, (queued["id"],))
            resumed = list_sessions(self.symbol)["active"]
            self.assertEqual(resumed["orders"], queued["orders"])
            self.assertEqual((resumed["conditional_orders"][0]["status"], resumed["conditional_orders"][0]["notice"]),
                             ("waiting", None))
            next_open = self._action(resumed, "advance", steps=2, interval="daily")
        self.assertEqual((next_open["shares"], next_open["conditional_orders"][0]["status"]), (100, "waiting"))
        self.assertFalse(any("condition_id" in order for order in next_open["orders"]))

    def test_fixed_sell_waits_when_day_is_entirely_above_price_and_fills_on_later_touch(self) -> None:
        first = {**self.snapshot.rows[1], "open": 24.66, "high": 25.87, "low": 24.66, "close": 25.31}
        second = {**self.snapshot.rows[2], "open": 25.31, "high": 26.60, "low": 25.31, "close": 25.87}
        third = {**second, "date": "2020-01-07", "open": 25.87, "low": 24.60, "close": 25.20}
        self.snapshot = _snapshot(self.symbol, "one", [self.snapshot.rows[0], first, second, third])
        with patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            bought = self._action(opening, "buy", shares=200, interval="daily")
            closing = self._action(bought, "advance", interval="daily")
            terms = {"kind": "fixed", "side": "sell", "reference_price": "24.73", "shares": 100}
            next_day = self._action(closing, "set_condition", condition={**terms, "validity": "next_day"})
            queued = self._action(next_day, "set_condition", condition={**terms, "validity": "session"})
            next_open = self._action(queued, "advance", interval="daily")
            self.assertEqual([order["status"] for order in next_open["conditional_orders"]], ["waiting", "waiting"])
            next_close = self._action(next_open, "advance", interval="daily")
            self.assertEqual([order["status"] for order in next_close["conditional_orders"]], ["expired", "waiting"])
            self.assertEqual(next_close["shares"], 200)
            self.assertFalse(any("condition_id" in order for order in next_close["orders"]))
            end = self._action(next_close, "advance", steps=2, interval="daily")
        fill, = [order for order in end["orders"] if "condition_id" in order]
        self.assertEqual((fill["price"], fill["condition_source"]), (24.73, "daily_estimate"))
        self.assertEqual((end["shares"], end["conditional_orders"][-1]["status"]), (100, "filled"))

    def test_fixed_offset_sell_cannot_trigger_below_unobserved_line(self) -> None:
        first = {**self.snapshot.rows[1], "open": 6.66, "high": 7.11, "low": 6.61, "close": 7.02}
        last = {**self.snapshot.rows[2], "open": 7.05, "high": 7.05, "low": 6.70, "close": 6.71}
        self.snapshot = _snapshot(self.symbol, "one", [self.snapshot.rows[0], first, last])
        with patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            bought = self._action(opening, "buy", shares=100, interval="daily")
            closing = self._action(bought, "advance", interval="daily")
            queued = self._action(closing, "set_condition", condition={
                "kind": "fixed", "side": "sell", "reference_price": "7.30", "price_offset": "0.05",
                "direction": "down", "shares": 100, "validity": "next_day",
            })
            next_open = self._action(queued, "advance", interval="daily")
            order = next_open["conditional_orders"][-1]
            self.assertEqual((next_open["price"], order["trigger_price"], order["status"]), (7.05, 7.25, "waiting"))
            end = self._action(next_open, "advance", interval="daily")
        self.assertEqual(end["conditional_orders"][-1]["status"], "expired")
        self.assertEqual(end["shares"], 100)
        self.assertFalse(any("condition_id" in order for order in end["orders"]))

    def test_fixed_offset_first_observation_uses_open_or_close_to_confirm_sequence(self) -> None:
        for open_price, close, confirms_sequence in ((7.05, 7.27, False), (7.05, 7.20, True), (7.35, 7.27, True)):
            with self.subTest(open=open_price, close=close), patch.object(replay_market, "versions", return_value={}):
                first = {**self.snapshot.rows[1], "open": 7, "high": 7.1, "low": 6.9, "close": 7.02}
                second = {**self.snapshot.rows[2], "open": open_price, "high": 7.35, "low": 7, "close": close}
                third = {**second, "date": "2020-01-07", "open": 7.25}
                self.snapshot = _snapshot(self.symbol, "one", [self.snapshot.rows[0], first, second, third])
                active = list_sessions(self.symbol)["active"]
                settings = {"active_id": active["id"], "revision": active["revision"]} if active else {}
                opening = self._action(self._start(self.start_day, **settings), "advance", interval="daily")
                bought = self._action(opening, "buy", shares=100, interval="daily")
                queued = self._action(bought, "set_condition", condition={
                    "kind": "fixed", "reference_price": "7.30", "price_offset": "0.05",
                    "direction": "down", "shares": 100, "validity": "session",
                })
                closing = self._action(queued, "advance", steps=3, interval="daily")
                order = closing["conditional_orders"][-1]
                if not confirms_sequence:
                    self.assertEqual((order["status"], order["notice"], closing["shares"]),
                                     ("tracking", "unconfirmed", 100))
                    sold = self._action(closing, "sell", shares=100, interval="daily")
                    restored = self._action(sold, "undo_trade", interval="daily")
                    self.assertEqual(restored["conditional_orders"][-1]["status"], "tracking")
                    closing = self._action(restored, "advance", interval="daily")
                self.assertEqual(closing["conditional_orders"][-1]["status"], "filled")
                fill, = [order for order in closing["orders"] if "condition_id" in order]
                expected = (7.25, "daily_estimate" if confirms_sequence else "daily_open")
                self.assertEqual((fill["price"], fill["condition_source"]), expected)

    def test_fixed_order_rejects_inconsistent_offset_parameters(self) -> None:
        terms = {"kind": "fixed", "reference_price": "10", "shares": 100, "validity": "session"}
        for changes in ({"price_offset": "0.2"}, {"direction": "down"},
                        {"price_offset": "10", "direction": "down"}, {"stop_price": "9"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                ReplayConditionalOrder(**{**terms, **changes})

    def test_directional_trailing_follows_the_extreme_independently_of_trade_side(self) -> None:
        history, submission, first = self.snapshot.rows
        cases = (
            ("up", (6.40, 6.45, 6.35, 6.40), (6.72, 6.75, 6.55, 6.64), "trough", 6.55, 6.56),
            ("down", (6.80, 6.85, 6.70, 6.80), (6.50, 6.65, 6.47, 6.56), "peak", 6.65, 6.64),
        )
        for direction, gap, movement, extreme, extreme_price, trigger in cases:
            with self.subTest(direction=direction), patch.object(replay_market, "versions", return_value={}):
                ohlc = ("open", "high", "low", "close")
                gap_day = {**first, **dict(zip(ohlc, gap, strict=True))}
                trigger_day = {**first, "date": "2020-01-07", **dict(zip(ohlc, movement, strict=True))}
                self.snapshot = _snapshot(self.symbol, "one", [history, submission, gap_day, trigger_day])
                active = list_sessions(self.symbol)["active"]
                settings = {"active_id": active["id"], "revision": active["revision"]} if active else {}
                opening = self._action(self._start(self.start_day, **settings), "advance", interval="daily")
                bought = self._action(opening, "buy", shares=200, interval="daily")
                queued = self._action(bought, "advance", interval="daily")
                for side in ("buy", "sell"):
                    queued = self._action(queued, "set_condition", condition={
                        "kind": "trailing", "side": side, "direction": direction,
                        "activation_price": "6.60", "pullback": "0.01", "shares": 100, "validity": "session",
                    })
                gap_close = self._action(queued, "advance", steps=2, interval="daily")
                self.assertEqual([order["status"] for order in gap_close["conditional_orders"]], ["waiting", "waiting"])
                end = self._action(gap_close, "advance", steps=2, interval="daily")
                self.assertEqual([order[extreme] for order in end["conditional_orders"]], [extreme_price, extreme_price])
                fills = [order for order in end["orders"] if "condition_id" in order]
                self.assertEqual([
                    (order["action"], order["condition_direction"], order["price"], order["condition_source"])
                    for order in fills
                ], [(side, direction, trigger, "daily_estimate") for side in ("buy", "sell")])

    def test_directional_trailing_only_uses_peaks_that_can_be_confirmed_after_activation(self) -> None:
        history, submission, first = self.snapshot.rows
        cases = ((6.50, 6.65, 6.65, 6.65, None), (6.70, 6.90, 6.56, 6.60, 6.59))
        for open_price, high, close, peak, expected_fill in cases:
            with self.subTest(open=open_price, close=close), patch.object(replay_market, "versions", return_value={}):
                row = {**first, "open": open_price, "high": high, "low": 6.47, "close": close}
                self.snapshot = _snapshot(self.symbol, "one", [history, submission, row])
                active = list_sessions(self.symbol)["active"]
                settings = {"active_id": active["id"], "revision": active["revision"]} if active else {}
                opening = self._action(self._start(self.start_day, **settings), "advance", interval="daily")
                bought = self._action(opening, "buy", shares=100, interval="daily")
                queued = self._action(bought, "set_condition", condition={
                    "kind": "trailing", "direction": "down", "activation_price": "6.60",
                    "pullback": "0.01", "shares": 100, "validity": "session",
                })
                end = self._action(queued, "advance", steps=3, interval="daily")
                order, = end["conditional_orders"]
                self.assertEqual(order["peak"], peak)
                fills = [fill["price"] for fill in end["orders"] if "condition_id" in fill]
                if expected_fill is None:
                    self.assertEqual((order["status"], order["notice"], fills), ("tracking", "unconfirmed", []))
                else:
                    self.assertEqual((order["status"], fills), ("filled", [expected_fill]))

    def test_low_open_does_not_start_fixed_offset_or_trailing_sell(self) -> None:
        first = {**self.snapshot.rows[1], "open": 3.74, "high": 3.81, "low": 3.72, "close": 3.79}
        second = {**self.snapshot.rows[2], "open": 3.78, "high": 3.84, "low": 3.75, "close": 3.84}
        third = {**second, "date": "2020-01-07", "open": 3.77}
        self.snapshot = _snapshot(self.symbol, "one", [self.snapshot.rows[0], first, second, third])
        with patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            bought = self._action(opening, "buy", shares=200, interval="daily")
            closing = self._action(bought, "advance", interval="daily")
            terms = {"side": "sell", "shares": 100, "validity": "session"}
            fixed = self._action(closing, "set_condition", condition={
                **terms, "kind": "fixed", "reference_price": "3.80", "price_offset": "0.01", "direction": "down",
            })
            queued = self._action(fixed, "set_condition", condition={
                **terms, "kind": "trailing", "activation_price": "3.80", "pullback": "0.01",
            })
            low_open = self._action(queued, "advance", interval="daily")
            self.assertEqual([order["status"] for order in low_open["conditional_orders"]], ["waiting", "waiting"])
            self.assertEqual((low_open["price"], low_open["shares"]), (3.78, 200))
            high_close = self._action(low_open, "advance", interval="daily")
            self.assertEqual([(order["status"], order["trigger_price"], order["notice"])
                              for order in high_close["conditional_orders"]],
                             [("tracking", 3.79, "unconfirmed"), ("tracking", 3.83, "unconfirmed")])
            self.assertFalse(any("condition_id" in order for order in high_close["orders"]))
            gap = self._action(high_close, "advance", interval="daily")
        fills = [order for order in gap["orders"] if "condition_id" in order]
        self.assertEqual([(order["condition_kind"], order["condition_trigger_price"], order["price"], order["condition_source"])
                          for order in fills], [("trailing", 3.83, 3.77, "daily_open")])
        self.assertEqual(gap["conditional_orders"][0]["status"], "tracking")
        self.assertEqual(gap["shares"], 100)

    def test_opening_snapshot_does_not_extend_the_first_minute_condition_range(self) -> None:
        trade_day = self.snapshot.dates[-1]
        minute_rows = []
        for start, count, offset in (("09:30", 121, 0), ("13:00", 120, 1)):
            anchor = datetime.fromisoformat(f"{trade_day}T{start}")
            for minute in range(count):
                end = anchor + timedelta(minutes=minute + offset)
                minute_rows.append({"timestamp": end.isoformat(), "open": 7.35, "high": 7.35,
                                    "low": 7.35, "close": 7.35, "volume": 1, "amount": 1000})
        minute_rows[0].update(open=7.50, high=7.50, low=7.50, close=7.50)
        minute_rows[1].update(open=7.05, high=7.12, low=7.05, close=7.12)

        def market_day(symbol, row, versions):
            minutes = minute_rows if row["date"] == trade_day else []
            return ReplayMarketDay(row, minutes, day_events(row, minutes))

        with patch.object(replay_market, "day", side_effect=market_day), patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            bought = self._action(opening, "buy", shares=200, interval="daily")
            terms = {"kind": "fixed", "shares": 100, "validity": "next_day"}
            queued = self._action(bought, "set_condition", condition={**terms, "reference_price": "7.30"})
            queued = self._action(queued, "set_condition", condition={**terms, "reference_price": "7.05"})
            queued = self._action(queued, "set_condition", condition={
                **terms, "side": "buy", "reference_price": "7.30", "price_offset": "0.05", "direction": "up",
            })
            next_open = self._action(queued, "advance", steps=2, interval="daily")
            self.assertEqual([order["status"] for order in next_open["conditional_orders"]], ["waiting"] * 3)
            next_close = self._action(next_open, "advance", interval="daily")
        self.assertEqual([order["status"] for order in next_close["conditional_orders"]],
                         ["expired", "filled", "expired"])
        fill, = [order for order in next_close["orders"] if "condition_id" in order]
        self.assertEqual((fill["price"], fill["timestamp"], fill["condition_source"]),
                         (7.05, f"{trade_day}T09:31:00", "minute_estimate"))

    def test_condition_uses_only_later_minutes_and_fills_gap_at_first_quote_during_daily_jump(self) -> None:
        trade_day = self.snapshot.dates[-1]
        minute_rows = []
        for start in ("09:30", "13:00"):
            anchor = datetime.fromisoformat(f"{trade_day}T{start}")
            for minute in range(121 if start == "09:30" else 120):
                end = anchor + timedelta(minutes=minute + int(start == "13:00"))
                minute_rows.append({"timestamp": end.isoformat(), "open": 10, "high": 10,
                                    "low": 10, "close": 10, "volume": 1, "amount": 1000})
        minute_rows[1].update(high=20)
        minute_rows[2].update(high=10.4, low=9.2, close=10.38)
        minute_rows[3].update(open=10.50, high=10.50, low=10.45, close=10.45)
        minute_rows[4].update(open=10.25)
        minute_rows[-1].update(high=14, close=14)

        def market_day(symbol, row, versions):
            minutes = minute_rows if row["date"] == trade_day else []
            return ReplayMarketDay(row, minutes, day_events(row, minutes))

        with patch.object(replay_market, "day", side_effect=market_day), patch.object(replay_market, "versions", return_value={}):
            opening = self._action(self._start(self.start_day), "advance", interval="daily")
            bought = self._action(opening, "buy", shares=200, interval="daily")
            next_open = self._action(bought, "advance", steps=2, interval="daily")
            first_close = self._action(next_open, "advance", interval="1min")
            submitted = self._action(first_close, "set_condition", condition={
                "activation_price": "10.35", "pullback": "0.10", "validity": "session", "shares": 100,
            })
            queued = self._action(submitted, "set_condition", condition={
                "kind": "stop", "stop_price": "9.50", "validity": "session", "shares": 100,
            })
            second_close = self._action(queued, "advance", steps=2, interval="1min")
            self.assertEqual(second_close["shares"], 100)
            self.assertEqual(second_close["conditional_orders"][0]["peak"], 10.40)
            self.assertEqual(second_close["conditional_orders"][0]["trigger_price"], 10.30)
            first_fill = second_close["orders"][-1]
            self.assertEqual((first_fill["condition_kind"], first_fill["price"], first_fill["condition_source"]),
                             ("stop", 9.50, "minute_estimate"))
            self.assertEqual(first_fill["timestamp"], f"{trade_day}T09:32:00")
            self.assertEqual(first_fill["chart_dates"]["1min"], first_fill["timestamp"])
            closing = self._action(second_close, "advance", interval="daily")
            filled = closing["orders"][-1]
            self.assertEqual((filled["price"], filled["timestamp"], filled["phase"], filled["condition_source"]),
                             (10.25, f"{trade_day}T09:33:00", "open", "minute"))
            self.assertEqual((closing["price"], closing["shares"], closing["conditional_orders"][0]["peak"]), (14, 0, 10.5))
            finished = self._action(closing, "advance", interval="daily")
            self.assertEqual(sum("condition_source" in order for order in finished["orders"]), 2)

    def test_report_measures_drawdown_after_opening_fees(self) -> None:
        opening = self._action(self._start(self.start_day), "advance")
        bought = self._action(opening, "buy", shares=100)
        ended = self._action(bought, "finish")
        market = replay_report(self.symbol, ended["id"])["market"]
        self.assertEqual(market["drawdown_range"], {"peak": 0, "trough": 1})
        self.assertEqual((market["max_drawdown"], market["amplitude_percent"]), (0.0501, 0.0))
        self.assertEqual([point["order_indices"] for point in market["points"]], [[], [0]])

    def test_timeline_switch_uses_fixed_events_and_keeps_one_trade_price(self) -> None:
        trade_day = self.start_day.isoformat()
        minutes = [{
            "timestamp": f"{trade_day}T09:30:00", "open": 11, "high": 11, "low": 11, "close": 11,
            "volume": 1, "amount": 1100,
        }]
        for start in ("09:30:00", "13:00:00"):
            start_time = datetime.fromisoformat(f"{trade_day}T{start}")
            for minute in range(1, 121):
                minutes.append({
                    "timestamp": (start_time + timedelta(minutes=minute)).isoformat(),
                    "open": 11, "high": 12, "low": 11, "close": 12, "volume": 1, "amount": 1200,
                })
        minutes[6].update(open=15, high=20)

        def market_day(symbol, row, versions):
            rows = minutes if row["date"] == trade_day else []
            return ReplayMarketDay(row, rows, day_events(row, rows))

        with (
            patch.object(replay_market, "day", side_effect=market_day),
            patch.object(replay_market, "versions", return_value={}),
            patch.object(replay_market, "history", return_value=([], False)),
        ):
            ready = self._start(self.start_day)
            opening = self._action(ready, "advance", interval="daily")
            self.assertEqual((opening["timestamp"], opening["next_delay_seconds"]), (f"{trade_day}T09:30:00", 60))
            self.assertEqual(opening["next_period_delays"], {
                "daily": 14400, "1min": 60, "5min": 300, "15min": 900, "30min": 1800, "60min": 1800,
            })
            bought = self._action(opening, "buy", interval="1min", shares=100)
            added = self._action(bought, "buy", interval="5min", shares=100)
            self.assertEqual((added["shares"], added["price"]), (200, bought["price"]))

            at_0932 = self._action(added, "advance", interval="1min", steps=3)
            self.assertEqual((at_0932["timestamp"], at_0932["phase"]), (f"{trade_day}T09:32:00", "close"))
            self.assertEqual(at_0932["decision_periods"], ["1min"])
            self.assertEqual(at_0932["next_period_delays"], {
                "daily": 14280, "1min": 0, "5min": 180, "15min": 780, "30min": 1680, "60min": 1680,
            })
            self.assertEqual(self._visible(at_0932, through=date.max), ["2020-01-02"])
            partial = visible_bars(self.symbol, ready["id"], "5min", through="9999-12-31T15:00:00")
            self.assertEqual(partial["rows"], [])
            self.assertEqual((partial["forming"]["high"], partial["forming"]["close"]), (12, at_0932["price"]))

            closed = self._action(at_0932, "tick", interval="5min")
            self.assertEqual((closed["timestamp"], closed["phase"], closed["price"]), (f"{trade_day}T09:35:00", "close", 12))
            self.assertEqual(closed["next_period_delays"]["5min"], 0)
            next_open = self._action(closed, "tick", interval="5min")
            self.assertEqual((next_open["timestamp"], next_open["phase"], next_open["price"]), (closed["timestamp"], "open", 15))
            before_open = visible_bars(self.symbol, ready["id"], "5min", through=closed["timestamp"], through_phase="close")
            self.assertIsNone(before_open["opening"])
            self.assertEqual(before_open["rows"][-1]["close"], 12)
            self.assertEqual(list_sessions(self.symbol)["active"]["timestamp"], next_open["timestamp"])

            next_minute = self._action(next_open, "tick", interval="1min")
            self.assertEqual(next_minute["timestamp"], f"{trade_day}T09:36:00")
            self.assertEqual(next_minute["chart_updates"]["daily"]["forming"]["close"], next_minute["price"])
            day_close = self._action(next_minute, "tick", interval="daily")
            self.assertEqual((day_close["timestamp"], day_close["phase"]), (f"{trade_day}T15:00:00", "close"))
            self.assertEqual(day_close["decision_periods"], [*PERIODS, "weekly"])
            self.assertEqual(day_close["next_period_delays"], dict.fromkeys(PERIODS, 0))
            self.assertEqual([bar["date"] for bar in day_close["revealed_bars"]], [trade_day])
            self.assertEqual(day_close["chart_updates"]["1min"]["rows"][-1]["date"], day_close["timestamp"])
            self.assertEqual(day_close["chart_updates"]["5min"]["rows"][-1]["close"], day_close["price"])
            self.assertEqual(day_close["sellable_shares"], 0)
            day_close_buy = self._action(day_close, "buy", interval="daily", shares=100)
            repeated = self._action(day_close_buy, "buy", interval="1min", shares=100)
            self.assertEqual([order["price"] for order in repeated["orders"][-2:]], [day_close["price"]] * 2)
            next_day = self._action(repeated, "tick", interval="5min")
            self.assertEqual((next_day["available_periods"], next_day["sellable_shares"]), (["daily", *CALENDAR_PERIODS], 400))
            self.assertEqual(next_day["next_period_delays"], {"daily": 14400})

    def test_advance_can_read_minute_data_while_daily_connection_is_open(self) -> None:
        trade_day = self.snapshot.dates[1]
        self._minute_database({"60min": [
            (trade_day, clock, 11, 12, 11, 12)
            for clock in ("10:00", "11:00", "12:00", "14:00", "15:00")
        ]})
        ready = self._start(self.start_day)

        # 模拟均线或日线图仍在读取同一行情库。
        with connect_daily(market_database_path()):
            opening = self._action(ready, "advance", interval="60min")
            first_close = self._action(opening, "advance_close", interval="60min")

        self.assertEqual(opening["timestamp"], f"{trade_day}T09:30:00")
        self.assertEqual(first_close["timestamp"], f"{trade_day}T10:00:00")
        self.assertEqual(first_close["revision"], ready["revision"] + 2)

    def test_only_60min_source_uses_replay_clock_and_keeps_chart_labels(self) -> None:
        previous_day, trade_day, next_day = self.snapshot.dates
        clocks = ("10:00", "11:00", "12:00", "14:00", "15:00")
        prices = ((11, 11.7, 10.8, 11.3), (11.5, 11.7, 11.1, 11.6), (11.8, 13, 9, 11.2),
                  (11.4, 40, 11.3, 11.9), (11.7, 12.3, 10, 12))
        self._minute_database({"60min": [
            *((previous_day, clock, 9, 10, 9, 10) for clock in clocks),
            *((trade_day, clock, *ohlc) for clock, ohlc in zip(clocks, prices, strict=True)),
            (next_day, "10:00", 13, 15, 13, 14),
        ]})
        # 就绪和首个开盘只读当天原始行情。
        with patch.object(replay_market._minutes, "bars", side_effect=AssertionError("必须只读当天原始行情")):
            ready = self._start(self.start_day)
            opening = self._action(ready, "advance", interval="60min")
        self.assertEqual(ready["available_periods"], ["daily", "60min", *CALENDAR_PERIODS])
        self.assertEqual((opening["timestamp"], opening["price"]), (f"{trade_day}T09:30:00", 11))
        self.assertEqual(opening["decision_periods"], ["daily", "60min"])
        self.assertEqual(opening["next_period_delays"], {"daily": 14400, "60min": 1800})
        self.assertEqual(opening["chart_updates"]["60min"]["opening"], {"date": f"{trade_day}T10:00:00", "price": 11})
        self.assertIsNone(opening["chart_updates"]["daily"]["forming"])

        first_close = self._action(opening, "advance_close", interval="60min")
        second_open = self._action(first_close, "tick", interval="60min")
        self.assertEqual((first_close["timestamp"], first_close["price"], first_close["phase"]),
                         (second_open["timestamp"], 11.3, "close"))
        self.assertEqual((second_open["phase"], second_open["price"]), ("open", 11.5))
        self.assertEqual(second_open["chart_updates"]["daily"]["forming"]["high"], 11.7)
        self.assertIsNone(second_open["chart_updates"]["60min"]["forming"])
        self.assertEqual(second_open["decision_periods"], ["60min"])
        self.assertFalse(second_open["limits_verified"])
        preview = order_quantities(self.symbol, ready["id"], second_open["revision"], [Decimal(10)], interval="60min")
        self.assertEqual(preview["max_buy"], 800)

        scope = (self.symbol, ready["id"])
        third_open = self._action(second_open, "advance", steps=2, interval="60min")
        queued = self._action(third_open, "set_condition", condition={
            "kind": "fixed", "side": "buy", "shares": 100, "validity": "today", "reference_price": "9.50",
        })
        clipped = visible_bars(*scope, "60min", through=f"{trade_day}T15:00:00")
        self.assertEqual(clipped["rows"][-1]["date"], f"{trade_day}T11:00:00")
        self.assertEqual(clipped["opening"], {"date": f"{trade_day}T12:00:00", "price": 11.8})
        self.assertEqual(queued["next_period_delays"]["60min"], 1800)
        lunch = self._action(queued, "tick", interval="60min")
        self.assertEqual((lunch["timestamp"], lunch["phase"], lunch["price"]), (f"{trade_day}T11:30:00", "close", 11.2))
        self.assertEqual(lunch["next_period_delays"], {"daily": 7200, "60min": 0})
        bar, = lunch["chart_updates"]["60min"]["rows"]
        self.assertEqual((bar["date"], bar["high"], bar["low"]), (f"{trade_day}T12:00:00", 13, 9))
        fill = lunch["orders"][-1]
        self.assertEqual((fill["condition_source"], fill["price"], fill["timestamp"]), ("minute_estimate", 9.5, lunch["timestamp"]))
        self.assertEqual(fill["chart_dates"], {"daily": trade_day, "60min": bar["date"]})
        self.assertEqual(lunch["sellable_shares"], 0)
        self.assertEqual(self._visible(lunch, through=date.max), [previous_day])
        self.assertEqual(list_sessions(self.symbol)["active"]["available_periods"], ["daily", "60min", *CALENDAR_PERIODS])
        report = replay_report(*scope)["market"]
        self.assertAlmostEqual(report["amplitude_percent"], (13 - 9) / 11 * 100, places=4)

        # 图表标签可用于向前分页，历史截止可使用真实时钟或 K 线标签。
        for cutoff in (lunch["timestamp"], bar["date"]):
            self.assertEqual(visible_bars(*scope, "60min", through=cutoff)["rows"][-1]["date"], bar["date"])
        before_lunch = visible_bars(*scope, "60min", before=bar["date"], limit=3)
        self.assertEqual([row["date"] for row in before_lunch["rows"]],
                         [f"{previous_day}T15:00:00", f"{trade_day}T10:00:00", f"{trade_day}T11:00:00"])
        self.assertTrue(before_lunch["has_more"])
        averages = visible_moving_averages(*scope, f"{trade_day}T10:00:00", f"{trade_day}T15:00:00",
                                           periods="1,2", interval="60min", through=f"{trade_day}T15:00:00")
        self.assertEqual([row["date"] for row in averages["rows"]], [f"{trade_day}T{clock}:00" for clock in clocks[:3]])
        self.assertAlmostEqual(averages["rows"][-1]["values"]["2"], (11.6 + 11.2) / 2)
        self.assertEqual(averages["previous"]["date"], f"{previous_day}T15:00:00")

        afternoon = self._action(lunch, "tick", interval="60min")
        self.assertEqual((afternoon["timestamp"], afternoon["price"]), (f"{trade_day}T13:00:00", 11.4))
        self.assertEqual(afternoon["chart_updates"]["60min"]["rows"], [])
        self.assertEqual(afternoon["chart_updates"]["daily"]["forming"]["high"], 13)
        closing = self._action(afternoon, "tick", interval="daily")
        self.assertEqual((closing["timestamp"], closing["price"]), (f"{trade_day}T15:00:00", 12))
        self.assertEqual([row["date"] for row in closing["chart_updates"]["60min"]["rows"]],
                         [f"{trade_day}T{clock}:00" for clock in clocks[3:]])
        next_open = self._action(closing, "advance", interval="60min", steps=3)
        self.assertEqual((next_open["date"], next_open["phase"], next_open["available_periods"], next_open["sellable_shares"]),
                         (next_day, "open", ["daily", *CALENDAR_PERIODS], 100))
        restored = self._action(next_open, "rewind_day")
        self.assertEqual((restored["timestamp"], restored["available_periods"], restored["decision_periods"]),
                         (closing["timestamp"], closing["available_periods"], closing["decision_periods"]))
        self.assertEqual(visible_bars(*scope, "60min")["rows"][-1]["date"], closing["timestamp"])

    def test_native_15min_can_drive_30min_and_60min_without_finer_coverage(self) -> None:
        previous_day, trade_day, _ = self.snapshot.dates
        sessions = []
        for day, opening, close in ((previous_day, 9, 10), (trade_day, 11, 12)):
            for session in ("09:30", "13:00"):
                start = datetime.fromisoformat(f"{day}T{session}")
                for offset in range(15, 121, 15):
                    clock = (start + timedelta(minutes=offset)).strftime("%H:%M")
                    sessions.append((day, clock, opening, close, opening, close))
        self._minute_database({"1min": [(trade_day, "09:30", 11, 11, 11, 11)], "15min": sessions})
        opening = self._action(self._start(self.start_day), "advance", interval="15min")
        self.assertEqual(opening["available_periods"], ["daily", "15min", "30min", "60min", *CALENDAR_PERIODS])
        quarter = self._action(opening, "tick", interval="15min")
        self.assertEqual(quarter["decision_periods"], ["15min"])
        self.assertEqual(quarter["chart_updates"]["30min"]["forming"]["date"], f"{trade_day}T10:00:00")
        half = self._action(quarter, "advance_close", interval="30min")
        self.assertEqual(half["decision_periods"], ["15min", "30min", "60min"])
        self.assertEqual([row["date"] for row in half["chart_updates"]["15min"]["rows"]], [f"{trade_day}T10:00:00"])
        self.assertEqual(half["chart_updates"]["60min"]["rows"][0]["close"], half["price"])
        history = visible_bars(self.symbol, half["id"], "60min", limit=2)
        self.assertEqual([row["date"] for row in history["rows"]], [f"{previous_day}T15:00:00", f"{trade_day}T10:00:00"])
        self.assertTrue(history["has_more"])

    def test_native_30min_alone_drives_its_open_and_close_points(self) -> None:
        trade_day = self.start_day.isoformat()
        clocks = ("10:00", "10:30", "11:00", "11:30", "13:30", "14:00", "14:30", "15:00")
        self._minute_database({"30min": [(trade_day, clock, 11, 12, 11, 12) for clock in clocks]})
        ready = self._start(self.start_day)
        self.assertEqual(ready["available_periods"], ["daily", "30min", "60min", *CALENDAR_PERIODS])
        morning = self._action(ready, "advance", interval="30min", steps=8)
        self.assertEqual((morning["timestamp"], morning["phase"]), (f"{trade_day}T11:30:00", "close"))
        self.assertEqual([row["date"] for row in morning["chart_updates"]["30min"]["rows"]],
                         [f"{trade_day}T{clock}:00" for clock in clocks[:4]])
        self.assertEqual(morning["chart_updates"]["60min"]["rows"][-1]["date"], f"{trade_day}T12:00:00")
        self.assertEqual(morning["next_period_delays"]["30min"], 0)
        later = self._action(morning, "tick", interval="30min")
        self.assertEqual(later["timestamp"], f"{trade_day}T13:00:00")
        self.assertEqual(later["chart_updates"]["60min"]["rows"], [])

    def test_ready_round_discovers_supplemented_period_on_resume(self) -> None:
        previous_day, trade_day, _ = self.snapshot.dates
        ready = self._start(self.start_day)
        self.assertEqual(ready["available_periods"], ["daily", *CALENDAR_PERIODS])
        clocks = ("10:00", "11:00", "12:00", "14:00", "15:00")
        self._minute_database({"60min": [
            *((previous_day, clock, 9, 10, 9, 10) for clock in clocks),
            *((trade_day, clock, 11, 12, 11, 12) for clock in clocks),
        ]})
        resumed = list_sessions(self.symbol)["active"]
        self.assertEqual(resumed["available_periods"], ["daily", "60min", *CALENDAR_PERIODS])
        self.assertEqual((resumed["revision"], resumed["timestamp"]), (ready["revision"], ready["timestamp"]))
        history = visible_bars(self.symbol, ready["id"], "60min")
        self.assertEqual([bar["date"] for bar in history["rows"]], [f"{previous_day}T{clock}:00" for clock in clocks])
        opening = self._action(resumed, "advance", interval="60min")
        self.assertEqual(opening["next_period_delays"]["60min"], 1800)
        self.assertEqual(self._action(opening, "tick", interval="60min")["timestamp"], f"{trade_day}T10:00:00")

    def test_active_round_supplement_takes_effect_next_day_and_survives_rewind(self) -> None:
        _, trade_day, next_day = self.snapshot.dates
        opening = self._action(self._start(self.start_day), "advance", interval="daily")
        self.assertEqual(opening["available_periods"], ["daily", *CALENDAR_PERIODS])
        clocks = ("10:00", "10:30", "11:00", "11:30", "13:30", "14:00", "14:30", "15:00")
        self._minute_database({"30min": [
            *((trade_day, clock, 11, 12, 11, 12) for clock in clocks),
            *((next_day, clock, 13, 14, 13, 14) for clock in clocks),
        ]})
        scope = (self.symbol, opening["id"])
        self.assertEqual(list_sessions(self.symbol)["active"]["available_periods"], ["daily", *CALENDAR_PERIODS])
        restart = self._action(opening, "rewind_day")
        self.assertEqual(list_sessions(self.symbol)["active"]["available_periods"], ["daily", *CALENDAR_PERIODS])
        opening = self._action(restart, "advance", interval="30min")
        self.assertEqual((opening["phase"], opening["available_periods"]), ("open", ["daily", *CALENDAR_PERIODS]))
        closing = self._action(opening, "tick", interval="30min")
        self.assertEqual(
            (closing["timestamp"], closing["available_periods"]), (f"{trade_day}T15:00:00", ["daily", *CALENDAR_PERIODS]),
        )
        next_open = self._action(closing, "tick", interval="daily")
        self.assertEqual(next_open["available_periods"], ["daily", "30min", "60min", *CALENDAR_PERIODS])
        self.assertEqual(next_open["chart_updates"]["30min"]["opening"]["date"], f"{next_day}T10:00:00")
        self.assertEqual(len(visible_bars(*scope, "30min", through=closing["timestamp"])["rows"]), 8)
        self.assertEqual(visible_bars(*scope, "daily", through=f"{trade_day}T10:00:00")["forming"]["close"], 12)
        rewound = self._action(next_open, "rewind_day")
        self.assertEqual((rewound["timestamp"], rewound["available_periods"]), (closing["timestamp"], ["daily", *CALENDAR_PERIODS]))

        with duckdb.connect(str(market_database_path())) as connection:
            connection.execute("UPDATE import_versions SET version = 'reimported' WHERE period = '30min'")
        resumed = self._action(rewound, "advance", interval="daily")
        self.assertEqual((resumed["timestamp"], resumed["orders"]), (next_open["timestamp"], next_open["orders"]))

    def test_native_history_does_not_replace_mismatched_revealed_bars(self) -> None:
        previous_day, trade_day, _ = self.snapshot.dates
        minutes = [(trade_day, "09:30", 11, 11, 11, 11)]
        for session in ("09:30", "13:00"):
            start = datetime.fromisoformat(f"{trade_day}T{session}")
            for offset in range(1, 121):
                clock = (start + timedelta(minutes=offset)).strftime("%H:%M")
                minutes.append((trade_day, clock, 11, 12, 11, 12))
        self._minute_database({
            "1min": minutes,
            "5min": [(previous_day, "15:00", 9, 10, 9, 10), (trade_day, "09:35", 90, 100, 90, 100)],
            "60min": [(previous_day, "12:00", 9, 10, 9, 10), (trade_day, "10:00", 90, 100, 90, 100)],
        })
        opening = self._action(self._start(self.start_day), "advance", interval="5min")
        closed = self._action(opening, "tick", interval="5min")
        scope = (self.symbol, closed["id"])
        rows = visible_bars(*scope, "5min", through=f"{trade_day}T15:00:00")["rows"]
        self.assertEqual([(bar["close"], bar["volume_shares"]) for bar in rows], [(10, 100), (12, 600)])
        live_60 = visible_bars(*scope, "60min")
        self.assertEqual([bar["date"] for bar in live_60["rows"]], [f"{previous_day}T12:00:00"])
        self.assertEqual((live_60["forming"]["close"], live_60["forming"]["high"]), (12, 12))
        day_close = self._action(closed, "tick", interval="daily")
        self.assertEqual(day_close["chart_updates"]["60min"]["rows"][0]["close"], 12)
        self._action(day_close, "tick", interval="daily")
        history = visible_bars(*scope, "5min")["rows"]
        self.assertEqual((history[-1]["date"], history[-1]["close"], history[-1]["volume_shares"]),
                         (f"{trade_day}T09:35:00", 100, 100))

    def test_calendar_clock_walks_crossed_days_and_rewinds_to_previous_close(self) -> None:
        closed = self.snapshot.rows[1]
        dates = ("2020-01-17", "2020-01-20", "2020-01-21", "2020-01-23", "2020-01-28", "2020-01-31", "2020-02-03")
        self.snapshot = _snapshot(self.symbol, "calendar", [
            {**closed, "date": day, "low": 9 if day == "2020-01-21" else closed["low"]} for day in dates
        ])
        ready = self._start(date.fromisoformat(dates[1]))
        opening = self._action(ready, "advance", interval="weekly")
        self.assertEqual((opening["date"], opening["phase"], opening["decision_periods"]),
                         (dates[1], "open", ["daily", "weekly"]))
        bought = self._action(opening, "buy", interval="weekly", shares=100)
        queued = self._action(bought, "set_condition", condition={
            "kind": "stop", "stop_price": "9.50", "shares": 100, "validity": "next_day",
        })
        friday_holiday = self._action(queued, "tick", interval="weekly")
        self.assertEqual((friday_holiday["date"], friday_holiday["phase"]), (dates[3], "close"))
        self.assertEqual([row["date"] for row in friday_holiday["revealed_bars"]], list(dates[1:4]))
        fill, = [order for order in friday_holiday["orders"] if "condition_id" in order]
        self.assertEqual((fill["date"], fill["price"], friday_holiday["shares"]), (dates[2], 9.5, 0))
        self.assertEqual(
            [(order["date"], order["phase"]) for order in friday_holiday["orders"] if order["status"] == "skipped"],
            [(dates[1], "close"), (dates[2], "open"), (dates[2], "close"), (dates[3], "open")],
        )
        self.assertEqual(set(friday_holiday["chart_updates"]), set(PERIODS))
        rewind = self._action(friday_holiday, "rewind_day")
        self.assertEqual((rewind["date"], rewind["phase"], rewind["cash"]),
                         (dates[2], "close", friday_holiday["cash"]))
        self.assertEqual(self._visible(rewind), list(dates[:3]))
        resumed = self._action(rewind, "advance", interval="weekly", steps=2)
        self.assertEqual((resumed["date"], resumed["phase"], resumed["cash"]),
                         (dates[4], "open", friday_holiday["cash"]))
        self.assertEqual(sum("condition_id" in order for order in resumed["orders"]), 1)
        month_close = self._action(resumed, "advance_close", interval="monthly")
        self.assertEqual((month_close["date"], month_close["phase"]), (dates[5], "close"))
        self.assertIn("monthly", month_close["decision_periods"])
        feb_open = self._action(month_close, "advance", interval="monthly")
        self.assertEqual((feb_open["date"], feb_open["phase"]), (dates[6], "open"))
        final_close = self._action(feb_open, "advance", interval="monthly", steps=4)
        self.assertEqual((final_close["date"], final_close["phase"], final_close["decision_periods"]),
                         (dates[6], "close", ["daily"]))
        self.assertEqual(self._action(final_close, "advance", interval="monthly")["status"], "completed")

    def test_calendar_and_time_sharing_queries_keep_the_true_bounded_clock(self) -> None:
        previous_day, trade_day, future_day = self.snapshot.dates
        self._minute_database({"1min": [
            (previous_day, "15:00", 10, 10, 10, 10),
            (trade_day, "09:30", 11, 99, 11, 99),
            (trade_day, "09:31", 11, 12, 11, 12),
            (future_day, "09:30", 13, 13, 13, 13),
        ]})
        opening = self._action(self._start(self.start_day), "advance", interval="daily")
        scope = (self.symbol, opening["id"])
        service = ReplayService()
        weekly = service.bars(*scope, interval="weekly", before=None, through=future_day, through_phase=None, limit=10)
        self.assertEqual(weekly["rows"], [])
        self.assertEqual((weekly["forming"]["date"], weekly["forming"]["high"]), (trade_day, 11))
        averages = service.timeline_moving_averages(
            *scope, interval="monthly", start=previous_day, end=future_day, periods="1,2",
            through=future_day, through_phase=None,
        )
        self.assertEqual(averages["rows"], [{"date": trade_day, "values": {"1": 11, "2": None}}])
        before_open = service.time_sharing(*scope, days=2, through=f"{trade_day}T09:30:00", through_phase="close")
        self.assertEqual([day["date"] for day in before_open["sessions"]], [previous_day])
        at_open = service.time_sharing(*scope, days=2, through=future_day, through_phase="open")
        self.assertEqual([day["date"] for day in at_open["sessions"]], [previous_day, trade_day])
        row, = at_open["sessions"][-1]["rows"]
        self.assertEqual((row["date"], row["price"], row["volume_shares"]), (opening["timestamp"], 11, 0))
        self._action(opening, "advance", interval="daily")
        at_minute = service.time_sharing(*scope, days=2, through=f"{trade_day}T09:31:00", through_phase="close")
        self.assertEqual(at_minute["sessions"][-1]["rows"][-1]["date"], f"{trade_day}T09:31:00")
        self.assertEqual(at_minute["sessions"][-1]["rows"][-1]["price"], 12)

    def test_minute_replacement_resumes_after_saved_phase_without_rechecking_old_range(self) -> None:
        day = self.start_day.isoformat()
        previous_day = self.snapshot.rows[0]
        self.snapshot = _snapshot(self.symbol, "one", [{**previous_day, "date": "2020-01-01"}, *self.snapshot.rows])
        clocks = ("10:00", "10:30", "11:00", "11:30", "13:30", "14:00", "14:30", "15:00")
        self._minute_database({"30min": [(day, clock, 11, 12, 11, 12) for clock in clocks]})
        opening = self._action(self._start(date.fromisoformat(previous_day["date"])), "tick", interval="daily")
        bought = self._action(opening, "buy", shares=100, interval="daily")
        next_open = self._action(bought, "advance", interval="daily", steps=2)
        second_open = self._action(next_open, "advance", interval="30min", steps=2)
        self.assertEqual((second_open["timestamp"], second_open["phase"]), (f"{day}T10:00:00", "open"))
        queued = self._action(second_open, "set_condition", condition={
            "kind": "stop", "shares": 100, "stop_price": "9.50", "validity": "session",
        })
        with duckdb.connect(str(market_database_path())) as connection:
            connection.execute("UPDATE import_versions SET version = 'replacement' WHERE period = '30min'")
            connection.execute("UPDATE minute_bars SET low = 2 WHERE trade_time IN ('10:00', '10:30')")
            connection.execute("UPDATE minute_bars SET low = 9 WHERE trade_time = '11:00'")
        refreshed = visible_bars(self.symbol, queued["id"], "30min", through=f"{day}T15:00:00")
        self.assertEqual([(row["date"], row["low"]) for row in refreshed["rows"]], [(f"{day}T10:00:00", 2)])
        self.assertEqual(list_sessions(self.symbol)["active"], queued)
        boundary = self._action(queued, "tick", interval="30min")
        self.assertEqual((boundary["timestamp"], boundary["shares"]), (f"{day}T10:30:00", 100))
        self.assertEqual(boundary["conditional_orders"][0]["status"], "waiting")
        filled = self._action(boundary, "advance", interval="30min", steps=2)
        self.assertEqual((filled["timestamp"], filled["shares"]), (f"{day}T11:00:00", 0))
        self.assertEqual(filled["orders"][:len(queued["orders"])], queued["orders"])
        fill, = [order for order in filled["orders"] if "condition_id" in order]
        self.assertEqual((fill["timestamp"], fill["price"]), (f"{day}T11:00:00", 9.5))

    def test_daily_replacement_rebases_saved_date_and_leaves_past_orders_intact(self) -> None:
        ready = self._start(self.start_day)
        opening = self._action(ready, "advance", interval="daily")
        bought = self._action(opening, "buy", shares=100, interval="daily")
        closing = self._action(bought, "advance", interval="daily")
        previous, current, upcoming = self.snapshot.rows
        backfilled = {**previous, "date": "2020-01-01"}
        replaced = {**current, "open": 20, "high": 25, "close": 25}
        self.snapshot = _snapshot(self.symbol, "replacement", [backfilled, previous, replaced, upcoming])
        chart = visible_bars(self.symbol, closing["id"], "daily", through="2099-01-01")
        self.assertEqual([row["date"] for row in chart["rows"]], list(self.snapshot.dates[:3]))
        self.assertEqual(chart["rows"][-1]["close"], 25)
        next_open = self._action(closing, "advance", interval="daily")
        self.assertEqual((next_open["date"], next_open["phase"], next_open["cash"]),
                         (upcoming["date"], "open", closing["cash"]))
        self.assertEqual(next_open["orders"][:len(closing["orders"])], closing["orders"])
        rewind = self._action(next_open, "rewind_day")
        self.assertEqual((rewind["date"], rewind["price"], rewind["cash"], rewind["orders"]),
                         (closing["date"], closing["price"], closing["cash"], closing["orders"]))

    def test_jump_to_close_skips_open_and_unlocks_prior_holdings(self) -> None:
        ready = self._start(self.start_day)
        closing = self._action(ready, "advance_close")
        self.assertEqual(
            (closing["revision"], closing["date"], closing["phase"], closing["price"], closing["previous_close"]),
            (1, "2020-01-03", "close", 12.0, 10.0),
        )
        self.assertEqual(self._visible(closing), ["2020-01-02", "2020-01-03"])
        self.assertEqual(
            [(order["date"], order["phase"], order["status"]) for order in closing["orders"]],
            [("2020-01-03", "open", "skipped")],
        )
        bought = self._action(closing, "buy", shares=100)
        self.assertEqual(bought["sellable_shares"], 0)
        next_close = self._action(bought, "advance_close")
        self.assertEqual(
            (next_close["revision"], next_close["date"], next_close["phase"], next_close["previous_close"]),
            (3, "2020-01-06", "close", 12.0),
        )
        self.assertEqual(next_close["sellable_shares"], 100)
        self.assertEqual(
            [(order["date"], order["phase"], order["status"]) for order in next_close["orders"]],
            [("2020-01-03", "open", "skipped"), ("2020-01-03", "close", "filled"),
             ("2020-01-06", "open", "skipped")],
        )
        self.assertFalse(next_close["decided"])
        final = self._action(next_close, "advance_close")
        self.assertEqual((final["revision"], final["status"], final["phase"]), (4, "completed", "close"))
        self.assertEqual((final["orders"][-1]["phase"], final["orders"][-1]["status"]), ("close", "skipped"))

    def test_jump_from_open_only_reveals_same_day_close(self) -> None:
        ready = self._start(date(2020, 1, 6))
        self.assertEqual((ready["date"], ready["price"], ready["previous_close"]), ("2020-01-03", 12.0, 10.0))
        opening = self._action(ready, "advance")
        bought = self._action(opening, "buy", shares=100)
        closed = self._action(bought, "advance_close")
        self.assertEqual((closed["revision"], closed["date"], closed["phase"]), (3, "2020-01-06", "close"))
        self.assertEqual((closed["previous_close"], closed["price"], closed["sellable_shares"]), (12.0, 14.0, 0))
        self.assertEqual(closed["orders"], bought["orders"])

    def test_decision_index_matches_existing_predicate_for_minute_and_daily_fallback(self) -> None:
        trade_day = str(self.snapshot.dates[-1])
        minute_rows = []
        for start in ("09:30", "13:00"):
            anchor = datetime.fromisoformat(f"{trade_day}T{start}")
            for minute in range(1, 121):
                minute_rows.append({
                    "timestamp": (anchor + timedelta(minutes=minute)).isoformat(),
                    "open": 10, "high": 11, "low": 9, "close": 10, "volume": 1, "amount": 10,
                })
        row = {**self.snapshot.rows[-1], "open": 10, "close": 10}
        minute_day = ReplayMarketDay(row, minute_rows, day_events(row, minute_rows))
        daily_day = ReplayMarketDay(row, [], day_events(row, []))

        for day in (minute_day, daily_day):
            for period in PERIODS:
                for close_only in (False, True):
                    for after in range(-1, len(day.events)):
                        expected = next((
                            index for index in range(after + 1, len(day.events))
                            if (period in day.events[index].periods
                                and (not close_only or day.events[index].phase == "close"))
                            or "daily" in day.events[index].periods
                        ), None)
                        self.assertEqual(
                            day.next_decision_position(after, period, close_only=close_only), expected,
                            (day.interval, period, close_only, after),
                        )

    def test_timeline_publish_reuses_one_validated_minute_session(self) -> None:
        trade_day = str(self.snapshot.dates[1])
        minute_rows = []
        for start in ("09:30", "13:00"):
            anchor = datetime.fromisoformat(f"{trade_day}T{start}")
            for minute in range(1, 121):
                minute_rows.append({
                    "timestamp": (anchor + timedelta(minutes=minute)).isoformat(),
                    "open": 11, "high": 12, "low": 10, "close": 12, "volume": 1, "amount": 11,
                })
        row = self.snapshot.rows[1]
        day = ReplayMarketDay(row, minute_rows, day_events(row, minute_rows))
        ready = self._start(self.start_day)

        with patch("app.services.replay_service._market_day", return_value=day), patch(
            "app.services.replay_market.prepare_minute_session", wraps=prepare_minute_session,
        ) as prepare:
            opening = self._action(ready, "advance", interval="daily")

        self.assertEqual(prepare.call_count, 1)
        self.assertEqual(set(opening["chart_updates"]), set(PERIODS))
        self.assertEqual(
            [len(opening["chart_updates"][period]["rows"]) for period in PERIODS], [0] * len(PERIODS),
        )

    def test_numeric_stride_counts_close_pairs_then_a_single_phase(self) -> None:
        ready = self._start(self.start_day)
        self.assertEqual(ready["revealed_bars"], [])
        opening = self._action(ready, "advance", steps=1)
        self.assertEqual((opening["phase"], opening["date"], opening["revealed_bars"]), ("open", "2020-01-03", []))
        bought = self._action(opening, "buy", shares=100)

        next_open = self._action(bought, "advance", steps=3)
        self.assertEqual(
            (next_open["revision"], next_open["date"], next_open["phase"], next_open["sellable_shares"]),
            (3, "2020-01-06", "open", 100),
        )
        self.assertIsNone(next_open["bar"])
        self.assertEqual([bar["date"] for bar in next_open["revealed_bars"]], ["2020-01-03"])
        self.assertEqual(self._visible(next_open, through=date.max), ["2020-01-02", "2020-01-03"])
        self.assertEqual(
            [(order["date"], order["phase"], order["status"]) for order in next_open["orders"]],
            [("2020-01-03", "open", "filled"), ("2020-01-03", "close", "skipped")],
        )
        self.assertEqual(list_sessions(self.symbol)["active"]["revealed_bars"], [])

        closed = self._action(next_open, "advance", steps=2)
        self.assertEqual((closed["date"], closed["phase"], closed["status"]), ("2020-01-06", "close", "active"))
        self.assertEqual(closed["revealed_bars"], [closed["bar"]])
        self.assertFalse(closed["decided"])

    def test_larger_stride_returns_each_new_close_once_and_stops_at_end(self) -> None:
        ready = self._start(self.start_day)
        second_close = self._action(ready, "advance", steps=4)
        self.assertEqual((second_close["date"], second_close["phase"], second_close["revision"]),
                         ("2020-01-06", "close", 1))
        self.assertEqual([bar["date"] for bar in second_close["revealed_bars"]], ["2020-01-03", "2020-01-06"])
        self.assertEqual(
            [(order["date"], order["phase"]) for order in second_close["orders"]],
            [("2020-01-03", "open"), ("2020-01-03", "close"), ("2020-01-06", "open")],
        )
        finished = self._action(second_close, "advance", steps=10)
        self.assertEqual((finished["status"], finished["revision"], finished["revealed_bars"]), ("completed", 2, []))

        new_round = self._start(self.start_day)
        early_stop = self._action(new_round, "advance", steps=10)
        self.assertEqual((early_stop["status"], early_stop["revision"], len(early_stop["orders"])), ("completed", 1, 4))
        self.assertEqual([bar["date"] for bar in early_stop["revealed_bars"]], ["2020-01-03", "2020-01-06"])

    def test_stride_validates_positive_integer_and_advance_action(self) -> None:
        self.assertEqual(ReplayAction(revision=0, action="advance").steps, 1)
        for steps in (0, -1, 2.5, 2.0, True, None, "2"):
            with self.subTest(steps=steps), self.assertRaises(ValidationError):
                ReplayAction(revision=0, action="advance", steps=steps)
        self.assertEqual(ReplayAction(revision=0, action="advance", steps=11).steps, 11)
        for action in ("advance_close", "finish", "skip"):
            with self.subTest(action=action), self.assertRaises(ValidationError):
                ReplayAction(revision=0, action=action, steps=2)

    def test_previous_close_falls_back_to_legacy_session_snapshot(self) -> None:
        opening = self._action(self._start(self.start_day), "advance")
        with closing(sqlite3.connect(self.replay_path)) as connection, connection:
            connection.execute("UPDATE replay_sessions SET state = json_remove(state, '$.previous_close')")
        self.assertEqual(list_sessions(self.symbol)["active"]["previous_close"], 10.0)
        self.snapshot = _snapshot(self.symbol, "new", list(self.snapshot.rows))
        self.assertIsNone(list_sessions(self.symbol)["active"]["previous_close"])
        finished = self._action(opening, "finish")
        self.assertEqual(finished["status"], "ended_early")
        self.assertIsNone(finished["previous_close"])

    def test_identical_revision_advances_only_once(self) -> None:
        ready = self._start(self.start_day)

        def advance() -> int:
            try:
                self._action(ready, "advance")
            except HTTPException as exc:
                return exc.status_code
            return 200

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = [pool.submit(advance) for _ in range(2)]
            self.assertEqual(sorted(result.result() for result in results), [200, 409])
        self.assertEqual(list_sessions(self.symbol)["active"]["phase"], "open")

    def test_quick_sizes_use_current_stage_without_mutating_replay(self) -> None:
        ready = self._start(self.start_day)

        def preview(session: dict) -> dict:
            return order_quantities(
                self.symbol, session["id"], session["revision"],
                [Decimal("20"), Decimal("44.01"), Decimal("100")],
            )

        with self.assertRaises(HTTPException) as unavailable:
            preview(ready)
        self.assertEqual(unavailable.exception.status_code, 409)

        opening = self._action(ready, "advance")
        self.assertEqual(preview(opening), {
            "minimum": 100, "increment": 100, "max_buy": 900, "sellable_shares": 0,
            "quantities": [
                {"percent": 20, "buy": 100, "sell": 0},
                {"percent": 44.01, "buy": 300, "sell": 0},
                {"percent": 100, "buy": 900, "sell": 0},
            ],
        })
        self.assertEqual(list_sessions(self.symbol)["active"], opening)
        bought = self._action(opening, "buy", shares=500)
        with self.assertRaises(HTTPException) as conflict:
            preview(opening)
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertEqual(preview(bought)["max_buy"], 400)
        self.assertEqual(list_sessions(self.symbol)["active"], bought)

        closing = self._action(bought, "advance")
        self.assertEqual([row["sell"] for row in preview(closing)["quantities"]], [0, 0, 0])
        next_open = self._action(closing, "advance")
        sizes = preview(next_open)
        self.assertEqual(sizes["sellable_shares"], 500)
        self.assertEqual([row["sell"] for row in sizes["quantities"]], [100, 200, 500])
        sold = self._action(next_open, "sell", shares=sizes["quantities"][-1]["sell"])
        self.assertEqual((sold["shares"], sold["orders"][-1]["status"]), (0, "filled"))

    def test_analysis_uses_only_revealed_closes_and_bounds_neighbor_dates(self) -> None:
        opening = self._action(self._start(self.start_day), "advance")
        first_day = date(2020, 1, 2)
        scope = (self.symbol, opening["id"])
        visible = visible_range_statistics(*scope, first_day, date.max, through=date.max)
        self.assertEqual((visible["count"], visible["end_date"], visible["highest_price"]), (1, "2020-01-02", 10))
        self.assertEqual((visible["volume_shares"], visible["amount_cny"]), (100, 900))
        self.assertIsNone(visible["next_start_date"])
        self.assertIsNone(visible["next_end_date"])
        hidden = visible_range_statistics(*scope, self.start_day, date.max, through=date.max)
        self.assertEqual(hidden["count"], 0)
        self.assertIsNone(hidden["end_date"])

        averages = visible_moving_averages(*scope, first_day, date.max, periods="1,2")
        self.assertEqual(averages["rows"], [{"date": "2020-01-02", "values": {"1": 10.0, "2": None}}])
        self.assertIsNone(averages["previous"])

        self._action(opening, "advance")
        # 另一标签页推进后，正在查看历史统计的标签页仍遵守它已揭晓的日期。
        still_open = visible_range_statistics(*scope, first_day, date.max, through=first_day)
        self.assertEqual(still_open, visible)
        revealed = visible_range_statistics(*scope, first_day, first_day, through=self.start_day)
        self.assertEqual((revealed["next_start_date"], revealed["next_end_date"]), ("2020-01-03", "2020-01-03"))
        closed_averages = visible_moving_averages(*scope, self.start_day, date.max, periods="1,2")
        self.assertEqual(closed_averages["rows"], [{"date": "2020-01-03", "values": {"1": 12.0, "2": 11.0}}])
        self.assertEqual(closed_averages["previous"], averages["rows"][0])

    def test_restart_validates_before_archiving_and_survives_source_change(self) -> None:
        active = self._action(self._start(self.start_day), "advance")
        with self.assertRaises(HTTPException) as invalid:
            self._start(date(2020, 1, 4), active_id=active["id"], revision=active["revision"])
        self.assertEqual(invalid.exception.status_code, 400)
        with self.assertRaises(HTTPException) as stale:
            self._start(self.start_day, active_id=active["id"], revision=0)
        self.assertEqual(stale.exception.status_code, 409)
        self.assertEqual(list_sessions(self.symbol), {"active": active, "history": []})

        self.snapshot = _snapshot(self.symbol, "two", list(self.snapshot.rows))
        self.assertEqual(self._visible(active), ["2020-01-02"])
        self.assertEqual(list_sessions(self.symbol)["active"], active)
        restarted = self._start(active_id=active["id"], revision=active["revision"])
        self.assertIn(restarted["start_date"], self.snapshot.dates[1:])
        self.assertNotEqual(restarted["id"], active["id"])
        self.assertEqual(restarted["shares"], 0)
        history = list_sessions(self.symbol)["history"]
        self.assertEqual([(item["status"], item["price"]) for item in history], [("ended_early", 11.0)])
        self.assertEqual(history[0]["orders"][-1]["status"], "skipped")
        self.assertEqual(list_sessions("000001.SZ"), {"active": None, "history": []})
