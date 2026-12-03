import json
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch

import duckdb
from fastapi import HTTPException

from app.api import blind_replay, data_import, replay
from app.core.config import MarketLibraries, MarketLibrary, use_market_libraries
from app.services.detail_snapshot import _snapshot
from app.services import market_import_jobs as jobs
from app.services.replay_market import replay_market


class SupplementJobTest(unittest.TestCase):
    def test_missing_file_only_falls_back_with_opt_in(self) -> None:
        with (
            patch.object(jobs, "_directory_path", return_value=Path("minute")),
            patch.object(jobs, "import_symbol", side_effect=FileNotFoundError("CSV 不存在")),
            patch.object(jobs, "synthesize_period", return_value={"synthesized": 8, "available": 8}) as synthesize,
        ):
            report = jobs._report()
            self.assertEqual(jobs._supplement_period("600519.SH", "30min", "minute", False, report), {
                "status": "failed", "error": "CSV 不存在",
            })
            synthesize.assert_not_called()

            report = jobs._report()
            self.assertEqual(jobs._supplement_period("600519.SH", "30min", "minute", True, report), {
                "status": "completed",
            })
            self.assertEqual(report["synthesized"], 8)
            synthesize.assert_called_once()

    def test_import_and_synthesis_report_both_sets_of_refreshed_periods(self) -> None:
        with (
            patch.object(jobs, "_directory_path", return_value=Path("minute")),
            patch.object(jobs, "import_symbol", return_value={"added": 1, "refreshed_periods": ["30min"]}),
            patch.object(jobs, "synthesize_period", return_value={
                "synthesized": 2, "available": 3, "refreshed_periods": ["60min"],
            }),
        ):
            report = jobs._report()
            self.assertEqual(jobs._supplement_period("600519.SH", "15min", "minute", True, report), {
                "status": "completed",
            })
            self.assertEqual(report["refreshed_periods"], ["30min", "60min"])
            self.assertEqual((report["added"], report["synthesized"]), (1, 2))

    def test_calendar_csv_can_be_imported_without_synthesis(self) -> None:
        with (
            patch.object(jobs, "_directory_path", return_value=Path("weekly")),
            patch.object(jobs, "import_symbol", return_value={"replaced": 1}) as import_symbol,
            patch.object(jobs, "synthesize_period") as synthesize,
        ):
            report = jobs._report()
            result = jobs._supplement_period("600519.SH", "weekly", "weekly", False, report)
            self.assertEqual((result["status"], report["replaced"]), ("completed", 1))
            self.assertEqual(import_symbol.call_args.args[1], "weekly")
            synthesize.assert_not_called()

    def test_selected_sources_import_first(self) -> None:
        with (
            patch.object(jobs, "_directories", return_value={}),
            patch.object(jobs, "_job", None),
            patch.object(jobs, "Thread") as thread,
        ):
            state = jobs.start_supplement("600519.SH", ["weekly", "30min", "5min"], True)
            self.assertEqual(state["job"]["periods"], ["5min", "30min", "weekly"])
            self.assertEqual(thread.call_args.kwargs["args"][2], state["job"]["periods"])
            thread.return_value.start.assert_called_once()


class ReplaySupplementJobTest(unittest.TestCase):
    symbol = "600487.SH"
    trade_date = "2026-01-05"

    def setUp(self) -> None:
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict("os.environ", {"STARSEEKER_MARKET_DATA_ROOT": str(root)}))
        self.source = root / "market-csv"
        self.source.mkdir()
        alternate_root = root / "other-library"
        alternate_root.mkdir()
        market = MarketLibrary("market", root / "market.duckdb", allow_missing=True)
        alternate = MarketLibrary("alternate", alternate_root / "market.duckdb", allow_missing=True)
        self.database = market.path
        self.alternate = MarketLibraries((market, alternate), alternate.id)
        self.enterContext(use_market_libraries(MarketLibraries((market, alternate), market.id)))
        snapshot = _snapshot(self.symbol, "one", [
            {"date": day, "open": 10., "high": 12., "low": 10., "close": 12.,
             "volume_shares": 100., "amount_cny": 1200.}
            for day in ("2025-12-31", self.trade_date)
        ])
        self.enterContext(patch("app.services.replay_service.get_detail_snapshot", return_value=snapshot))
        self.enterContext(patch("app.services.blind_replay_service._choose_start", return_value=(snapshot, 1, 1)))
        self.enterContext(patch.object(replay_market, "versions", return_value={}))
        self.enterContext(patch.object(jobs, "_job", None))
        self.thread = self.enterContext(patch.object(jobs, "Thread"))

    def test_blind_job_imports_the_session_symbol_and_sanitizes_every_response(self) -> None:
        session = blind_replay.start_session(blind_replay.BlindReplayStart(initial_cash=10000))
        file = self.source / "sh600487.csv"
        file.write_text(
            "日期,时间,开盘,最高,最低,收盘,成交量,成交额\n"
            f"{self.trade_date},09:35,10,12,10,12,100,1200\n"
            f"{self.trade_date},09:40,10,12,10,12,-100,1200\n",
            encoding="utf-8",
        )
        data_import.save_import_directory(data_import.DirectoryRequest(period="5min", directory=str(self.source)))
        started = data_import.start_session_supplement(data_import.ReplaySupplementRequest(
            source="blind", session_id=session["id"], periods=["5min", "1min"], allow_synthesis=True,
        ))
        running = started["job"]
        self.assertEqual((running["kind"], running["source"], running["session_id"], running["symbol"], running["status"]),
                         ("replay", "blind", session["id"], None, "running"))
        with (
            use_market_libraries(self.alternate),
            patch.object(jobs, "synthesize_period", return_value={
                "synthesized": 0, "available": 1, "refreshed_periods": ["15min"], "first_date": self.trade_date,
            }),
        ):
            worker = self.thread.call_args.kwargs
            worker["target"](*worker["args"])
        completed = data_import.data_import_state()["job"]
        after_directory_save = data_import.save_import_directory(
            data_import.DirectoryRequest(period="weekly", directory=str(self.source)),
        )["job"]
        self.assertEqual(after_directory_save, completed)
        self.assertEqual((completed["status"], completed["files_done"]), ("completed", 2))
        failed, imported = completed["results"]
        self.assertEqual((failed["period"], failed["status"], imported["period"], imported["status"]),
                         ("1min", "failed", "5min", "completed"))
        self.assertEqual((imported["added"], imported["invalid"], imported["refreshed_periods"]), (1, 1, ["15min"]))
        self.assertTrue(failed["error"])
        self.assertTrue(imported["errors"])
        for job in (running, completed, after_directory_save):
            payload = json.dumps(job, ensure_ascii=False)
            for private in (self.symbol, self.trade_date, file.name, self.source.name):
                self.assertNotIn(private, payload)
        with duckdb.connect(str(self.database)) as database:
            self.assertEqual(database.execute("SELECT symbol, period FROM minute_bars").fetchall(),
                             [(self.symbol, "5min")])
        self.assertEqual(blind_replay.list_sessions()["active"]["revision"], session["revision"])

        ended = blind_replay.apply_action(session["id"], replay.ReplayAction(action="finish", revision=session["revision"]))
        revealed = blind_replay.reveal(ended["id"], blind_replay.BlindReplayReveal(revealed=True, revision=ended["revision"]))
        self.assertEqual(revealed["identity"]["symbol"], self.symbol)
        repeated = data_import.start_session_supplement(data_import.ReplaySupplementRequest(
            source="blind", session_id=session["id"], periods=["5min"],
        ))
        self.assertIsNone(repeated["job"]["symbol"])

    def test_stock_job_checks_session_owner_and_accepts_ended_rounds(self) -> None:
        session = replay.start_session(self.symbol, replay.ReplayStart(initial_cash=10000))
        ended = replay.apply_action(self.symbol, session["id"], replay.ReplayAction(
            action="finish", revision=session["revision"],
        ))
        request = data_import.ReplaySupplementRequest(source="stock", session_id=session["id"], periods=["5min"])
        for symbol, status in ((None, 400), ("000001.SZ", 404)):
            with self.assertRaises(HTTPException) as rejected:
                data_import.start_session_supplement(request.model_copy(update={"symbol": symbol}))
            self.assertEqual(rejected.exception.status_code, status)
        self.thread.assert_not_called()
        state = data_import.start_session_supplement(request.model_copy(update={"symbol": " 600487 "}))
        self.assertEqual((state["job"]["kind"], state["job"]["source"], state["job"]["symbol"]),
                         ("replay", "stock", self.symbol))
        self.assertEqual(replay.list_sessions(self.symbol)["history"][0]["revision"], ended["revision"])

    def test_blind_start_rejects_other_library_and_hides_storage_errors(self) -> None:
        session = blind_replay.start_session(blind_replay.BlindReplayStart(initial_cash=10000))
        request = data_import.ReplaySupplementRequest(source="blind", session_id=session["id"], periods=["5min"])
        with use_market_libraries(self.alternate), self.assertRaises(HTTPException) as rejected:
            data_import.start_session_supplement(request)
        self.assertEqual(rejected.exception.status_code, 409)
        with self.assertRaises(HTTPException) as missing:
            data_import.start_session_supplement(request.model_copy(update={"session_id": "missing"}))
        self.assertEqual(missing.exception.status_code, 404)
        private = f"{self.source / 'sh600487.csv'} {self.symbol} {self.trade_date}"
        with patch.object(jobs, "_directories", side_effect=OSError(private)), self.assertRaises(HTTPException) as error:
            data_import.start_session_supplement(request)
        self.assertEqual(error.exception.status_code, 400)
        self.assertNotIn("sh600487.csv", error.exception.detail)
        self.assertIsNone(data_import.data_import_state()["job"])
        self.thread.assert_not_called()
