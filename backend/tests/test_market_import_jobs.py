from pathlib import Path
import unittest
from unittest.mock import patch

from app.services import market_import_jobs as jobs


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
