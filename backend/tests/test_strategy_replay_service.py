from __future__ import annotations

import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from pathlib import Path
from threading import Event
from unittest.mock import patch

from app.services import strategy_replay_service as module
from app.services.blind_replay_service import BlindReplayService
from app.services.detail_snapshot import _snapshot
from app.services.replay_service import ReplayConflictError, ReplayNotFoundError, ReplayService, ReplayState, _save


_FIXTURE_BAR = """
from dataclasses import dataclass
from decimal import Decimal

@dataclass
class DailyBar:
    date: str
    open: Decimal
    high: Decimal
    low: Decimal
    close: Decimal
    tradable: bool = True
"""

_FIXTURE_EXECUTION = """
from dataclasses import dataclass
from decimal import Decimal
from types import SimpleNamespace
from app.services.replay_execution import _fill, _money

@dataclass
class Event:
    date: str
    price: Decimal
    fees: Decimal
    reason: str = "测试成交"
    shares: int = 100
    phase: str = "close"
    kind: str = "buy"
    status: str = "filled"

@dataclass
class Point:
    date: str
    cash: Decimal
    shares: int
    equity: Decimal

def run_strategy(bars, *, start_date, end_date, initial_cash, commission_rate, sell_on_finish):
    window = [bar for bar in bars if start_date <= bar.date <= end_date]
    fill = _fill("buy", 100, window[0].close, commission_rate)
    cash = initial_cash + fill.cash_change
    points = [Point(bar.date, cash, 100, _money(cash + 100 * bar.close)) for bar in window]
    pnl = points[-1].equity - initial_cash
    return SimpleNamespace(
        initial_cash=initial_cash, final_equity=points[-1].equity, pnl=pnl,
        return_percent=pnl / initial_cash * 100, equity_curve=points,
        events=[Event(window[0].date, window[0].close, fill.fees)],
        pending_entry=None, unfilled_exit_shares=0,
    )
"""


class StrategyReplayServiceTest(unittest.TestCase):
    def setUp(self) -> None:
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.manual_path = root / "manual.sqlite3"
        self.strategy_path = root / "strategy.sqlite3"
        self.strategy_directory = root / "strategies" / "v1"
        self.strategy_directory.mkdir(parents=True)
        (self.strategy_directory / "__init__.py").write_text(
            "from .v1_daily_signals import DailyBar\nfrom .v1_daily_strategy import run_strategy\n", encoding="utf-8",
        )
        (self.strategy_directory / "v1_daily_signals.py").write_text(_FIXTURE_BAR, encoding="utf-8")
        (self.strategy_directory / "v1_daily_strategy.py").write_text(_FIXTURE_EXECUTION, encoding="utf-8")
        manual = BlindReplayService()
        manual._replay = ReplayService(lambda: self.manual_path)
        manual.initialize_storage()
        self.rows = [
            {
                "date": day, "open": opening, "high": high, "low": low, "close": closing,
                "volume_shares": 100, "amount_cny": 10000,
            }
            for day, opening, high, low, closing in [
                ("2026-01-05", 100., 101., 99., 100.),
                ("2026-01-06", 101., 103., 100., 102.8),
                ("2026-01-07", 102., 104., 101., 103.),
                ("2026-01-08", 102., 102., 98., 99.),
            ]
        ]
        dates = [row["date"] for row in self.rows]
        self.service = module.StrategyReplayService(
            manual_path=self.manual_path, path=self.strategy_path, snapshot_provider=self._source,
            strategy_directory=self.strategy_directory,
        )
        with manual._connect(write=True) as connection:
            for original, symbol, status, scope in [
                ("manual-1", "600036.SH", "completed", "fixture-library"),
                ("manual-2", "600519.SH", "ended_early", None),
            ]:
                state = ReplayState(
                    original, symbol, "fixtures", dates[1], 3, dates[-1], Decimal("99"),
                    Decimal("100000"), Decimal("0.0003"), Decimal("100123.45"), self.rows[-1],
                    phase="close", status=status, timestamp="2026-01-08T15:00:00", market_library=scope,
                )
                _save(connection, state)
                connection.execute("""
                    INSERT INTO blind_replay_settings (id, period, first_index, dates)
                    VALUES (?, 'month', 1, ?)
                """, (original, json.dumps(dates)))
        self.original_bytes = self.manual_path.read_bytes()
        self.enterContext(patch.object(module, "_CASE_COUNT", 2))
        self.enterContext(patch.object(module, "market_library_scope", return_value="fixture-library"))
        self.enterContext(patch.object(module, "default_market_library_scope", return_value="fixture-library"))

    def _source(self, symbol: str):
        return _snapshot(symbol, "fixture-source", [dict(row) for row in self.rows])

    def test_batches_are_independent_and_generated_rounds_reuse_report_contract(self) -> None:
        self.assertEqual(self.service.list_batches(), [])
        self.assertFalse(self.strategy_path.exists())
        self.assertEqual(self.service.strategy_availability(), {"v1_available": True})
        empty = self.service.create_batch("测试组合")
        first = self.service.create_batch("V1 对照")
        self.assertEqual(self.service.account(first["id"]), {"sessions": [], "notes": []})
        with self.assertRaises(ReplayConflictError):
            self.service.create_batch(" V1 对照 ")

        result = self.service.run_v1(first["id"])
        with self.assertRaises(ReplayConflictError):
            self.service.run_v1(first["id"])
        self.assertEqual((result["strategy"], result["session_count"]), ("V1", 2))
        self.assertEqual(result["aggregate"]["manual_pnl"], 246.9)
        overview = self.service.account(first["id"], include_trends=False)["sessions"]
        self.assertEqual([row["status"] for row in overview], ["ended_early", "completed"])
        self.assertTrue(all(row["trend"] is None for row in overview))
        session_id = overview[0]["id"]
        selected = self.service.sessions(first["id"], [session_id, "missing", session_id])
        self.assertEqual(len(selected), 1)
        self.assertTrue(selected[0]["trend"])
        self.assertEqual(self.service.sessions(empty["id"], [session_id]), [])

        session = self.service.session(session_id)
        report = self.service.report(session_id, revision=session["revision"])
        self.assertEqual(session["pnl"], overview[0]["pnl"])
        self.assertEqual(session["equity"], report["market"]["points"][-1]["equity"])
        self.assertEqual(self.service.audit(session_id)["source_session_id"], "manual-2")
        self.assertTrue(session["orders"])
        self.assertTrue(session["show_real_dates"])
        bars = self.service.bars(
            session_id, interval="daily", before=None, through=session["timestamp"], through_phase="close", limit=2,
        )
        self.assertEqual([row["date"] for row in bars["rows"]], ["2026-01-07", "2026-01-08"])
        self.assertTrue(bars["has_more"])

        self.service.delete_batch(first["id"])
        self.assertEqual([row["id"] for row in self.service.list_batches()], [empty["id"]])
        with self.assertRaises(ReplayNotFoundError):
            self.service.session(session_id)
        self.assertEqual(self.manual_path.read_bytes(), self.original_bytes)

    def test_bad_second_window_leaves_empty_batch_retryable(self) -> None:
        batch = self.service.create_batch("失败后重试")

        def source(symbol: str):
            return self._source(symbol) if symbol == "600036.SH" else _snapshot(symbol, "partial", self.rows[:-1])

        incomplete = module.StrategyReplayService(
            manual_path=self.manual_path, path=self.strategy_path, snapshot_provider=source,
            strategy_directory=self.strategy_directory,
        )
        with self.assertRaisesRegex(ValueError, "600519.SH"):
            incomplete.run_v1(batch["id"])
        self.assertEqual(self.service.account(batch["id"]), {"sessions": [], "notes": []})
        self.assertIsNone(self.service.list_batches()[0]["strategy"])
        self.assertEqual(self.service.run_v1(batch["id"])["session_count"], 2)
        self.assertEqual(self.manual_path.read_bytes(), self.original_bytes)

    def test_missing_user_strategy_does_not_block_opening_or_deleting_records(self) -> None:
        saved = self.service.create_batch("已保存策略")
        self.service.run_v1(saved["id"])
        self.strategy_directory.joinpath("v1_daily_strategy.py").rename(self.strategy_directory / "disabled.py")
        self.assertEqual(self.service.strategy_availability(), {"v1_available": False})
        empty = self.service.create_batch("新记录")
        with self.assertRaisesRegex(ReplayNotFoundError, "V1"):
            self.service.run_v1(empty["id"])
        self.assertEqual(self.service.account(empty["id"]), {"sessions": [], "notes": []})
        session_id = self.service.account(saved["id"])["sessions"][0]["id"]
        self.assertEqual(self.service.session(session_id)["id"], session_id)
        self.assertTrue(self.service.report(session_id)["market"]["points"])
        self.service.delete_batch(saved["id"])
        self.assertEqual(self.manual_path.read_bytes(), self.original_bytes)

    def test_wrong_or_unselected_market_library_leaves_batch_empty(self) -> None:
        batch = self.service.create_batch("行情库校验")
        with patch.object(self.service, "_snapshot_provider") as source:
            with patch.object(module, "market_library_scope", return_value=None):
                with self.assertRaisesRegex(ReplayConflictError, "请先选择"):
                    self.service.run_v1(batch["id"])
            with patch.object(module, "market_library_scope", return_value="other-library"):
                with self.assertRaisesRegex(ReplayConflictError, "600036.SH"):
                    self.service.run_v1(batch["id"])
            with patch.object(module, "default_market_library_scope", return_value="other-library"):
                with self.assertRaisesRegex(ReplayConflictError, "600519.SH"):
                    self.service.run_v1(batch["id"])
            source.assert_not_called()
        self.assertEqual(self.service.account(batch["id"]), {"sessions": [], "notes": []})
        self.assertEqual(self.service.run_v1(batch["id"])["session_count"], 2)

    def test_batch_money_summary_is_derived_from_the_verified_equity_curve(self) -> None:
        script = self.strategy_directory / "v1_daily_strategy.py"
        script.write_text(
            _FIXTURE_EXECUTION.replace(
                "final_equity=points[-1].equity, pnl=pnl,", "final_equity=Decimal('0'), pnl=Decimal('999999'),",
            ).replace("return_percent=pnl / initial_cash * 100", "return_percent=Decimal('99')"),
            encoding="utf-8",
        )
        batch = self.service.create_batch("资金统计校验")
        aggregate = self.service.run_v1(batch["id"])["aggregate"]
        summaries = self.service.account(batch["id"])["sessions"]
        for summary in summaries:
            session_id = summary["id"]
            report = self.service.report(session_id)
            final = report["market"]["points"][-1]
            self.assertEqual(summary["final_equity"], final["equity"])
            self.assertEqual(summary["return_percent"], final["account_return"])
            self.assertEqual(self.service.session(session_id)["pnl"], -385.1)
        self.assertEqual(aggregate["pnl"], -770.2)

    def test_invalid_strategy_equity_dates_opening_cash_or_close_cash_fail_atomically(self) -> None:
        script = self.strategy_directory / "v1_daily_strategy.py"
        batch = self.service.create_batch("权益完整性")
        for old, replacement, message in (
            ("    pnl = ", "    points[1].date = points[0].date\n    pnl = ", "权益日期"),
            ("initial_cash=initial_cash,", "initial_cash=initial_cash + 1,", "初始资金"),
            ("    pnl = ", "    points[1].cash += 1\n    points[1].equity += 1\n    pnl = ", "现金和股数"),
        ):
            with self.subTest(message=message):
                script.write_text(_FIXTURE_EXECUTION.replace(old, replacement), encoding="utf-8")
                with self.assertRaisesRegex(ReplayConflictError, message):
                    self.service.run_v1(batch["id"])
                self.assertEqual(self.service.account(batch["id"]), {"sessions": [], "notes": []})

    def test_overlapping_run_on_same_batch_is_rejected_before_loading_a_second_snapshot(self) -> None:
        entered = Event()
        resume = Event()

        def slow_source(symbol: str):
            entered.set()
            if not resume.wait(timeout=5):
                raise AssertionError("未收到继续运行的测试信号")
            return self._source(symbol)

        slow = module.StrategyReplayService(
            manual_path=self.manual_path, path=self.strategy_path, snapshot_provider=slow_source,
            strategy_directory=self.strategy_directory,
        )
        batch = self.service.create_batch("并发运行")
        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(slow.run_v1, batch["id"])
            try:
                self.assertTrue(entered.wait(timeout=5))
                with patch.object(self.service, "_snapshot_provider") as source:
                    with self.assertRaisesRegex(ReplayConflictError, "正在运行"):
                        self.service.run_v1(batch["id"])
                    source.assert_not_called()
            finally:
                resume.set()
            self.assertEqual(first.result(timeout=5)["session_count"], 2)
        self.assertEqual(len(self.service.account(batch["id"])["sessions"]), 2)
