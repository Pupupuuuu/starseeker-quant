from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from pydantic import ValidationError

from app.api import blind_replay, replay, training_account
from app.api.replay import ReplayAction
from app.core.config import market_data_path
from app.services.detail_service import DetailDataUnavailableError
from app.services.detail_snapshot import _snapshot
from app.services.replay_market import ReplayMarketDay, replay_market
from app.services.replay_service import ReplayState, _build_report, _order_records
from app.services.replay_timeline import day_events
from app.services.training_account_service import _session_trend


class TrainingAccountServiceTest(unittest.TestCase):
    symbol = "600036.SH"
    first = 2

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.blind_path = root / "blind.sqlite3"
        self.stock_path = root / "stock.sqlite3"
        self.enterContext(patch.dict("os.environ", {
            "STARSEEKER_MARKET_DATA_ROOT": str(root),
            "STARSEEKER_BLIND_REPLAY_PATH": str(self.blind_path),
            "STARSEEKER_REPLAY_PATH": str(self.stock_path),
        }))
        blind_replay.service.initialize_storage()
        source = market_data_path()
        source.parent.mkdir(parents=True)
        source.write_bytes(b"one")
        days = [date(2020, 1, 1) + timedelta(days=index) for index in range(50)]
        self.snapshot = _snapshot(self.symbol, "one", [
            {"date": day.isoformat(), "open": 11., "high": 15., "low": 9., "close": 12.,
             "volume_shares": 100., "amount_cny": 1200.}
            for day in days if day.weekday() < 5
        ])
        self.enterContext(patch("app.services.replay_service.get_detail_snapshot", return_value=self.snapshot))
        self.enterContext(patch("app.services.blind_replay_service._choose_start", side_effect=lambda period, coverage: (
            self.snapshot, self.first, self.first + 20,
        )))
        self.enterContext(patch.object(replay_market, "versions", return_value={}))
        self.enterContext(patch("app.services.training_account_service._instrument_names", return_value={self.symbol: "招商银行"}))

    def start(self, **settings):
        return blind_replay.start_session(blind_replay.BlindReplayStart(period="month", initial_cash=10000, **settings))

    def act(self, session, action="advance", interval="daily", **kwargs):
        return blind_replay.apply_action(session["id"], ReplayAction(
            revision=session["revision"], action=action, interval=interval, **kwargs,
        ))

    def note(self, session, date, order_index=None, period="daily"):
        return training_account.add_note(training_account.TrainingAccountNote(
            session_id=session["id"], period=period, date=date, order_index=order_index, tag="执行", text="复盘笔记",
        ))

    def reveal(self, session, revealed):
        return blind_replay.reveal(session["id"], blind_replay.BlindReplayReveal(
            revision=session["revision"], revealed=revealed,
        ))

    def test_lean_account_keeps_statistics_and_notes_and_reuses_report_for_selected_trends(self) -> None:
        ended = self.act(self.act(self.start()), "finish")
        note = self.note(ended, ended["date"])
        self.start()
        with patch("app.services.training_account_service._build_report", wraps=_build_report) as build:
            lean = training_account.get_account(include_trends=False)
            row = training_account.get_sessions([ended["id"]])["sessions"][0]
            full = training_account.get_account()
            build.assert_called_once()
        self.assertIsNotNone(row["trend"])
        self.assertEqual(full["sessions"][1], row)
        self.assertEqual(lean, {"sessions": [{**item, "trend": None} for item in full["sessions"]], "notes": [note]})
        self.assertIsNone(lean["sessions"][0]["identity"])
        self.assertNotIn("start_date", lean["sessions"][0])
        self.assertEqual(training_account.get_account(include_trends=False), lean)

    def test_selected_session_batch_reads_only_requested_ended_rows_in_request_order(self) -> None:
        first = self.act(self.act(self.start()), "finish")
        self.act(self.act(self.start()), "finish")
        last = self.act(self.act(self.start()), "finish")
        active = self.start()
        account = {row["id"]: row for row in training_account.get_account()["sessions"]}
        # 清掉前一次总览写入的摘要缓存，验证批量读取确实只加载请求中的已结束场次。
        with blind_replay.service._connect(write=True) as connection:
            connection.execute("DELETE FROM training_account_summaries")
        requested = [first["id"], "missing", active["id"], last["id"], first["id"]]
        service_module = "app.services.training_account_service"
        with (
            patch.object(ReplayState, "deserialize", wraps=ReplayState.deserialize) as deserialize,
            patch(f"{service_module}._order_records", wraps=_order_records) as orders,
            patch(f"{service_module}._read_notes") as notes,
        ):
            selected = training_account.get_sessions(requested)
            self.assertEqual(selected, {"sessions": [account[first["id"]], account[last["id"]]]})
            self.assertEqual(deserialize.call_count, 2)
            self.assertCountEqual([call.args[1] for call in orders.call_args_list], [first["id"], last["id"]])
            notes.assert_not_called()

    def test_progress_and_closed_rounds_use_trading_days_and_preserve_missing_source_history(self) -> None:
        self.assertEqual(training_account.get_account(), {"sessions": [], "notes": []})
        ready_ended = self.act(self.start(), "finish")
        opening = self.act(self.start())
        bought = self.act(opening, "buy", shares=100)
        sold = self.act(self.act(bought, steps=10), "sell", sell_all=True)
        bought_again = self.act(self.act(sold, steps=2), "buy", shares=100)
        sold_again = self.act(self.act(bought_again, steps=12), "sell", sell_all=True)
        open_round = self.act(self.act(sold_again, steps=2), "buy", shares=100)

        with patch("app.services.training_account_service._build_report", wraps=_build_report) as build:
            active, unopened = training_account.get_account()["sessions"]
            self.assertEqual((active["trained_days"], active["order_count"]), (14, 5))
            self.assertEqual((unopened["id"], unopened["trained_days"]), (ready_ended["id"], 0))
            for summary in (active, unopened):
                for field in (
                    "return_percent", "market_return", "max_drawdown", "final_equity", "pnl", "outcomes", "round_pnl", "trend",
                ):
                    self.assertIsNone(summary[field])
                self.assertEqual(summary["short_trades"], {"count": 0, "average_return": None})
                self.assertEqual(summary["long_trades"], {"count": 0, "average_return": None})
                self.assertFalse({"start_date", "end_date"} & summary.keys())
            self.assertIsNone(active["identity"])
            self.assertEqual(unopened["identity"], {"symbol": self.symbol, "name": "招商银行"})
            self.assertNotIn("identity", open_round)
            build.assert_not_called()

            ended = self.act(open_round, "finish")
            summary = training_account.get_account()["sessions"][0]
            report = blind_replay.replay_report(ended["id"])
            self.assertEqual(summary["return_percent"], ended["return_percent"])
            self.assertEqual(summary["market_return"], report["market"]["market_return"])
            self.assertEqual(summary["max_drawdown"], report["market"]["max_drawdown"])
            self.assertEqual(summary["initial_cash"], ended["initial_cash"])
            self.assertEqual(summary["final_equity"], ended["equity"])
            self.assertEqual(summary["pnl"], ended["pnl"])
            self.assertEqual(summary["outcomes"], {field: report[field] for field in ("wins", "ties", "losses")})
            self.assertIsNotNone(report["open_round"])
            self.assertEqual(summary["round_pnl"], {
                "profit": 0.0, "loss": round(-sum(trade["pnl"] for trade in report["rounds"]), 2),
            })
            self.assertEqual(summary["trend"][0], {"progress": 0, "market_return": 0, "account_return": 0})
            self.assertEqual(summary["trend"][-1], {
                "progress": 1, "market_return": summary["market_return"], "account_return": summary["return_percent"],
            })
            self.assertNotIn("identity", ended)
            self.assertEqual(summary["start_date"], self.snapshot.dates[self.first])
            for group, round_ in zip(("short_trades", "long_trades"), report["rounds"], strict=True):
                self.assertEqual(summary[group], {"count": 1, "average_return": round_["return_percent"]})
            self.assertEqual(training_account.get_account()["sessions"][0], summary)
            build.assert_called_once()

        market_data_path().write_bytes(b"updated")
        with patch("app.services.replay_service.get_detail_snapshot", side_effect=DetailDataUnavailableError):
            saved = training_account.get_account()["sessions"][0]
        self.assertEqual(saved, {**summary, "market_return": None, "max_drawdown": None, "trend": None})

    def test_unopened_session_falls_back_to_symbol_when_name_is_unavailable(self) -> None:
        ended = self.act(self.start(), "finish")
        with patch("app.services.training_account_service._instrument_names", side_effect=DetailDataUnavailableError):
            summary = training_account.get_account()["sessions"][0]
        self.assertEqual(summary["identity"], {"symbol": self.symbol, "name": None})
        self.assertEqual(summary["trained_days"], 0)
        self.assertFalse({"start_date", "end_date"} & summary.keys())
        self.assertNotIn("identity", ended)

    def test_trend_preserves_endpoints_and_both_curves_extremes_with_bounded_size(self) -> None:
        points = [{"market_return": index / 10, "account_return": index / 20} for index in range(201)]
        points[17]["market_return"] = 99.0
        points[47]["account_return"] = -94.0
        trend = _session_trend(points)
        self.assertLessEqual(len(trend), 48)
        self.assertEqual(trend[0], {"progress": 0, **points[0]})
        self.assertEqual(trend[-1], {"progress": 1, **points[-1]})
        self.assertIn({"progress": 17 / 200, **points[17]}, trend)
        self.assertIn({"progress": 47 / 200, **points[47]}, trend)

    def test_notes_keep_anonymous_keys_across_reveal_and_use_only_filled_order_indices(self) -> None:
        opening = self.act(self.start())
        with self.assertRaises(HTTPException) as active:
            self.note(opening, opening["date"])
        self.assertEqual(active.exception.status_code, 409)

        closed = self.act(opening)
        ended = self.act(self.act(closed, "buy", shares=100), "finish")
        self.assertEqual([order["status"] for order in ended["orders"]], ["skipped", "filled"])
        for target, index in ((ended["date"], 0), ("1000000000", 1), ("1000000002", None)):
            with self.assertRaises(HTTPException) as invalid:
                self.note(ended, target, index)
            self.assertEqual(invalid.exception.status_code, 400)
        for target in (ended["date"], ended["date"] + "T15:00:00"):
            with self.assertRaises(HTTPException) as invalid:
                self.note(ended, target, 1, period="5min")
            self.assertEqual(invalid.exception.status_code, 400)

        background = self.note(ended, "0999999999")
        fill = self.note(ended, ended["date"], 1)
        self.assertEqual(fill["display_date"], self.snapshot.dates[self.first])
        self.assertEqual(background["display_date"], self.snapshot.dates[0])
        with patch("app.services.blind_replay_service._instrument_names", return_value={self.symbol: "招商银行"}):
            revealed = self.reveal(ended, True)
            real = self.note(revealed, revealed["date"], 1)
            account = training_account.get_account()
        self.assertEqual(real["date"], ended["date"])
        self.assertEqual(real["display_date"], revealed["date"])
        self.assertEqual(account["notes"], [
            real, {**fill, "display_date": revealed["date"]},
            {**background, "display_date": self.snapshot.dates[0]},
        ])
        summary = account["sessions"][0]
        self.assertEqual(summary["identity"], {"symbol": self.symbol, "name": "招商银行"})
        self.assertEqual((summary["start_date"], summary["end_date"]), (revealed["start_date"], revealed["date"]))

        self.reveal(revealed, False)
        hidden = blind_replay.list_sessions()["history"][0]
        self.assertNotIn("identity", hidden)
        self.assertEqual(hidden["date"], fill["date"])
        self.assertEqual(training_account.get_account(), {
            **account, "sessions": [{**summary, "revision": hidden["revision"]}],
        })
        self.assertFalse(self.stock_path.exists())
        with closing(sqlite3.connect(self.blind_path)) as connection:
            relation = connection.execute("PRAGMA foreign_key_list(training_account_notes)").fetchone()
        self.assertEqual(relation[2:5], ("blind_replay_settings", "session_id", "id"))

    def test_real_date_note_keeps_anonymous_storage_coordinate(self) -> None:
        opening = self.act(self.start(show_real_dates=True))
        ended = self.act(opening, "finish")
        note = self.note(ended, ended["date"])
        self.assertEqual(note["date"], "1000000001")
        self.assertEqual(note["display_date"], ended["date"])

    def test_delete_session_cleans_only_its_linked_records_and_is_safe_to_retry(self) -> None:
        stock = replay.start_session(self.symbol, replay.ReplayStart(
            start_date=date.fromisoformat(self.snapshot.dates[self.first]), initial_cash=10000,
        ))
        bought = self.act(self.act(self.start()), "buy", shares=100)
        removed = self.act(bought, "finish")
        self.note(removed, removed["date"], 0)
        kept = self.act(self.act(self.start()), "finish")
        kept_note = self.note(kept, kept["date"])
        account = training_account.get_account()
        self.assertEqual([(item["id"], item["revision"]) for item in account["sessions"]],
                         [(kept["id"], kept["revision"]), (removed["id"], removed["revision"])])

        with self.assertRaises(HTTPException) as stale:
            blind_replay.delete_session(removed["id"], bought["revision"])
        self.assertEqual(stale.exception.status_code, 409)
        self.assertEqual(training_account.get_account(), account)

        deleted = {"id": removed["id"]}
        self.assertEqual(blind_replay.delete_session(removed["id"], removed["revision"]), deleted)
        self.assertEqual(blind_replay.delete_session(removed["id"], removed["revision"]), deleted)
        remaining = training_account.get_account()
        self.assertEqual(remaining, {"sessions": account["sessions"][:1], "notes": [kept_note]})
        with self.assertRaises(HTTPException) as missing:
            blind_replay.replay_report(removed["id"])
        self.assertEqual(missing.exception.status_code, 404)
        self.assertEqual(replay.list_sessions(self.symbol), {"active": stock, "history": []})
        with closing(sqlite3.connect(self.blind_path)) as connection:
            for table, column in (
                ("replay_sessions", "id"), ("replay_orders", "session_id"), ("blind_replay_settings", "id"),
                ("blind_replay_rules", "id"), ("training_account_notes", "session_id"),
            ):
                self.assertIsNone(connection.execute(
                    f"SELECT 1 FROM {table} WHERE {column} = ?", (removed["id"],),
                ).fetchone())
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_delete_active_session_frees_its_training_dates_and_allows_new_round(self) -> None:
        current = self.act(self.start())
        with blind_replay.service._connect() as connection:
            self.assertEqual(blind_replay.service._covered_dates(connection), {
                self.symbol: {self.snapshot.dates[self.first]},
            })
        blind_replay.delete_session(current["id"], current["revision"])
        self.assertEqual(blind_replay.list_sessions(), {"active": None, "history": []})
        with blind_replay.service._connect() as connection:
            self.assertEqual(blind_replay.service._covered_dates(connection), {})
        self.assertNotEqual(self.start()["id"], current["id"])

    def test_forming_minute_bucket_is_visible_and_a_later_bucket_is_rejected(self) -> None:
        first = self.snapshot.dates[self.first]
        minutes = []
        for block, count in (("09:30:00", 121), ("13:01:00", 120)):
            opening = datetime.fromisoformat(f"{first}T{block}")
            for offset in range(count):
                minutes.append({
                    "timestamp": (opening + timedelta(minutes=offset)).isoformat(),
                    "open": 11, "high": 12, "low": 11, "close": 12, "volume": 1, "amount": 1200,
                })

        def market_day(_symbol, row, _versions):
            visible = minutes if row["date"] == first else []
            return ReplayMarketDay(row, visible, day_events(row, visible))

        with patch.object(replay_market, "day", side_effect=market_day):
            forming = "1000000001T09:35:00"
            ended_at_open = self.act(self.act(self.start()), "finish")
            self.assertEqual(self.note(ended_at_open, forming, period="5min")["date"], forming)

            bought = self.act(self.act(self.start()), "buy", shares=100)
            minute = self.act(bought, interval="1min")
            ended = self.act(minute, "finish", interval="1min")
            self.assertEqual(self.note(ended, forming, period="5min")["date"], forming)
            self.assertEqual(self.note(ended, forming, 0, "5min")["order_index"], 0)
            for target, order_index in (
                ("1000000001T09:40:00", None), ("1000000001T09:34:00", None), ("1000000001", 0),
            ):
                with self.assertRaises(HTTPException) as invalid:
                    self.note(ended, target, order_index, "5min")
                self.assertEqual(invalid.exception.status_code, 400)

        with patch("app.services.replay_service.get_detail_snapshot", side_effect=DetailDataUnavailableError):
            self.assertEqual(self.note(ended, forming, 0, "5min")["date"], forming)

    def test_note_request_limits(self) -> None:
        data = {
            "session_id": "id", "period": "daily", "date": "1000000001", "order_index": None,
            "tag": "练" * 32, "text": "习" * 1000,
        }
        training_account.TrainingAccountNote(**data)
        for field in ("tag", "text"):
            with self.assertRaises(ValidationError):
                training_account.TrainingAccountNote(**{**data, field: data[field] + "练"})
