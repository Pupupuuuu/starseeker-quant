from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import duckdb

from app.services.intraday_moving_average_service import IntradayMovingAverageService
from app.services.intraday_service import IntradaySourceChangedError


class IntradayMovingAverageServiceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        directory = self.root / "1min"
        directory.mkdir()
        self.timestamps = [datetime(2024, 1, 2, 9, 30) + timedelta(minutes=index) for index in range(10)]
        self.closes = [float(index + 1) for index in range(10)]
        path = directory / "600036.SH.parquet"
        with duckdb.connect() as connection:
            connection.execute("CREATE TABLE bars(timestamp TIMESTAMP, close DOUBLE)")
            connection.executemany("INSERT INTO bars VALUES (?, ?)", zip(self.timestamps, self.closes, strict=True))
            connection.execute("COPY bars TO ? (FORMAT PARQUET)", [str(path)])
        manifest = {
            "periods": {
                "1min": {"600036.SH": {"source_version": "v1", "row_count": len(self.timestamps)}},
            },
        }
        (self.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        self.service = IntradayMovingAverageService()
        self.market_path_patch = patch(
            "app.services.intraday_service.market_database_path",
            return_value=self.root / "unused-market.duckdb",
        )
        self.market_path_patch.start()
        self.addCleanup(self.market_path_patch.stop)
        self.patch = patch(
            "app.services.intraday_moving_average_service.intraday_data_path",
            return_value=self.root,
        )
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def test_full_sequence_warms_previous_value_and_slices_requested_window(self) -> None:
        result = self.service.calculate(
            "600036", "1min", self.timestamps[4].isoformat(), self.timestamps[7].isoformat(), "2,4",
        )

        self.assertEqual(result["symbol"], "600036.SH")
        self.assertEqual(result["source_version"], "v1")
        self.assertEqual(len(result["rows"]), 4)
        self.assertEqual(result["previous"]["date"], self.timestamps[3].isoformat())
        self.assertEqual(result["previous"]["values"]["2"], 3.5)
        self.assertEqual(result["rows"][0]["values"]["2"], 4.5)
        self.assertEqual(result["rows"][0]["values"]["4"], 3.5)
        self.assertEqual(result["rows"][-1]["values"]["4"], 6.5)

    def test_ranges_and_periods_reuse_one_versioned_full_sequence(self) -> None:
        first = self.service.calculate(
            "600036", "1min", self.timestamps[2].isoformat(), self.timestamps[5].isoformat(), "2",
        )
        second = self.service.calculate(
            "600036", "1min", self.timestamps[6].isoformat(), self.timestamps[8].isoformat(), "2,5",
        )

        self.assertEqual(first["source_version"], second["source_version"])
        self.assertEqual(len(self.service._entries), 1)
        entry = next(iter(self.service._entries.values()))
        self.assertEqual(set(entry.averages), {2, 5})
        self.assertEqual(second["previous"]["values"]["2"], 5.5)

    def test_source_version_change_is_rejected_before_using_cache(self) -> None:
        with self.assertRaises(IntradaySourceChangedError):
            self.service.calculate(
                "600036", "1min", self.timestamps[0].isoformat(), self.timestamps[2].isoformat(), "2", "old",
            )


if __name__ == "__main__":
    unittest.main()
