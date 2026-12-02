from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path
from unittest.mock import patch

import duckdb

from app.core.config import market_cache_path
from app.services.market_snapshot import MarketSnapshotCache, MarketSnapshotError


class MarketSnapshotCacheTest(unittest.TestCase):
    def setUp(self) -> None:
        self.enterContext(patch("app.services.market_source.market_database_path", return_value=None))
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "source.parquet"
        self.directory = self.root / "cache"
        self.dates = [date.fromisoformat(day) for day in (
            "2024-01-02", "2024-01-03", "2024-01-04", "2024-01-08", "2024-01-09",
            "2024-01-10", "2024-01-11", "2024-01-12", "2024-01-15",
        )]
        self._write_source()
        for name, value in (("market_data_path", self.source), ("market_cache_path", self.directory)):
            patcher = patch(f"app.services.market_snapshot.{name}", return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.cache = MarketSnapshotCache()

    def _write_source(self, current_close: str = "10.30") -> None:
        records = [
            ("600036.SH", self.dates[0], "10.10"),
            ("000001.SZ", self.dates[0], "0.00"),
            ("000001.SZ", self.dates[1], None),
            ("600036.SH", self.dates[2], None),
            ("600036.SH", self.dates[3], current_close),
            ("000001.SZ", self.dates[3], "1.00"),
            ("300750.SZ", self.dates[3], "20.00"),
            *[("600036.SH", day, f"10.{index}0") for index, day in enumerate(self.dates[4:], start=4)],
        ]
        temporary = self.root / "source.new.parquet"
        with duckdb.connect() as connection:
            connection.execute("""
                CREATE TABLE bars (
                    symbol VARCHAR, trade_date DATE, close DECIMAL(12, 2)
                )
            """)
            connection.executemany("INSERT INTO bars VALUES (?, ?, ?)", records)
            connection.execute("""
                COPY (
                    SELECT symbol, trade_date, close AS open, close AS high, close AS low,
                        close, 10000::BIGINT AS volume_shares, 100000::DECIMAL(16, 1) AS amount_cny
                    FROM bars
                ) TO ? (FORMAT PARQUET)
            """, [str(temporary)])
        previous_mtime = self.source.stat().st_mtime_ns if self.source.exists() else None
        os.replace(temporary, self.source)
        if previous_mtime is not None:
            info = self.source.stat()
            os.utime(self.source, ns=(info.st_atime_ns, max(info.st_mtime_ns, previous_mtime + 1_000_000)))

    def test_previous_close_uses_latest_valid_record_across_missing_dates(self) -> None:
        snapshot = self.cache.get(self.dates[3])
        rows = {row["symbol"]: row for row in snapshot.rows}
        self.assertEqual(rows["600036.SH"]["trade_date"], "2024-01-08")
        self.assertEqual(rows["600036.SH"]["previous_close"], 10.1)
        self.assertEqual(rows["600036.SH"]["change"], 0.2)
        self.assertAlmostEqual(rows["600036.SH"]["change_percent"], 0.2 / 10.1 * 100)
        self.assertEqual(rows["000001.SZ"]["previous_close"], 0)
        self.assertEqual(rows["000001.SZ"]["change"], 1)
        self.assertIsNone(rows["000001.SZ"]["change_percent"])
        for key in ("previous_close", "change", "change_percent"):
            self.assertIsNone(rows["300750.SZ"][key])
        json.dumps(snapshot.rows)

        blank = self.cache.get(self.dates[2]).rows[0]
        self.assertIsNone(blank["close"])
        self.assertEqual(blank["previous_close"], 10.1)
        self.assertIsNone(blank["change"])
        self.assertIsNone(blank["change_percent"])

    def test_memory_reuses_snapshot_and_latest_date(self) -> None:
        with patch.object(self.cache, "_build_snapshot", wraps=self.cache._build_snapshot) as build:
            first = self.cache.get()
            second = self.cache.get()
        self.assertIs(first, second)
        self.assertEqual(first.trade_date, self.dates[-1])
        self.assertEqual(build.call_count, 1)
        self.assertIs(self.cache.get(self.dates[-1]), first)

    def test_another_instance_reads_disk_without_rebuilding(self) -> None:
        first = self.cache.get(self.dates[3])
        other = MarketSnapshotCache()
        with patch.object(other, "_build_snapshot", side_effect=AssertionError("不应重建有效磁盘缓存")):
            second = other.get(self.dates[3])
        self.assertEqual(first, second)

    def test_corrupt_parquet_and_metadata_are_rebuilt(self) -> None:
        expected = self.cache.get(self.dates[3])
        for name, content in (("2024-01-08.parquet", b"broken"), ("2024-01-08.meta.json", b"{broken")):
            with self.subTest(name=name):
                (self.directory / name).write_bytes(content)
                with self.assertLogs("app.services.market_snapshot", level="WARNING"):
                    recovered = MarketSnapshotCache().get(self.dates[3])
                self.assertEqual(recovered, expected)

    def test_source_update_invalidates_memory_and_disk(self) -> None:
        first = self.cache.get(self.dates[3])
        self._write_source(current_close="12.30")
        second = self.cache.get(self.dates[3])
        self.assertNotEqual(first.version, second.version)
        changed = next(row for row in second.rows if row["symbol"] == "600036.SH")
        self.assertEqual(changed["close"], 12.3)
        self.assertEqual(changed["change"], 2.2)
        self.assertEqual(MarketSnapshotCache().get(self.dates[3]), second)

    def test_source_update_during_build_does_not_publish_old_snapshot(self) -> None:
        original_check = self.cache._check_source
        updated = False

        def change_before_check(expected: object) -> None:
            nonlocal updated
            if not updated:
                updated = True
                self._write_source(current_close="12.30")
            original_check(expected)

        with patch.object(self.cache, "_check_source", side_effect=change_before_check):
            with self.assertRaisesRegex(MarketSnapshotError, "正在更新"):
                self.cache.get(self.dates[3])
        self.assertEqual(list(self.directory.iterdir()), [])
        self.assertEqual(self.cache.info()["memory_dates"], [])

    def test_concurrent_cold_requests_build_once(self) -> None:
        ready = threading.Barrier(4)

        def load() -> object:
            ready.wait(timeout=5)
            return self.cache.get(self.dates[3])

        with patch.object(self.cache, "_build_snapshot", wraps=self.cache._build_snapshot) as build:
            with ThreadPoolExecutor(max_workers=4) as executor:
                snapshots = list(executor.map(lambda _: load(), range(4)))
        self.assertEqual(build.call_count, 1)
        self.assertTrue(all(snapshot is snapshots[0] for snapshot in snapshots))

    def test_memory_and_disk_retention_are_bounded(self) -> None:
        for day in self.dates[:7]:
            self.cache.get(day)
        info = self.cache.info()
        self.assertEqual(info["memory_dates"], [day.isoformat() for day in self.dates[4:7]])
        self.assertEqual(len({item["name"][:10] for item in info["files"]}), 5)
        self.assertEqual(len(info["files"]), 10)
        self.assertEqual(info["total_bytes"], sum(item["bytes"] for item in info["files"]))

    def test_clear_preserves_unrelated_files_and_does_not_rebuild(self) -> None:
        self.cache.get(self.dates[3])
        unrelated = self.directory / "notes.txt"
        unrelated.write_text("保留", encoding="utf-8")
        nested = self.directory / "other"
        nested.mkdir()
        nested_file = nested / "2024-01-08.parquet"
        nested_file.write_text("保留", encoding="utf-8")
        invalid_date = self.directory / "2024-99-99.parquet"
        invalid_date.write_text("保留", encoding="utf-8")
        original_source = self.source.read_bytes()
        with patch.object(self.cache, "_build_snapshot", side_effect=AssertionError("清理不应重建")):
            result = self.cache.clear()
        self.assertEqual(result["files"], [])
        self.assertEqual(result["total_bytes"], 0)
        self.assertEqual(result["memory_dates"], [])
        self.assertTrue(unrelated.is_file())
        self.assertTrue(nested_file.is_file())
        self.assertTrue(invalid_date.is_file())
        self.assertEqual(self.source.read_bytes(), original_source)

    def test_clear_waits_for_in_progress_build(self) -> None:
        building = threading.Event()
        release = threading.Event()
        clear_requested = threading.Event()
        original_build = self.cache._build_snapshot

        def delayed_build(source: object, day: date) -> object:
            building.set()
            if not release.wait(timeout=5):
                raise AssertionError("等待构建放行超时")
            return original_build(source, day)

        def clear() -> dict:
            clear_requested.set()
            return self.cache.clear()

        with patch.object(self.cache, "_build_snapshot", side_effect=delayed_build):
            with ThreadPoolExecutor(max_workers=2) as executor:
                pending_build = executor.submit(self.cache.get, self.dates[3])
                self.assertTrue(building.wait(timeout=5))
                pending_clear = executor.submit(clear)
                self.assertTrue(clear_requested.wait(timeout=5))
                try:
                    self.assertFalse(pending_clear.done())
                finally:
                    release.set()
                pending_build.result(timeout=10)
                result = pending_clear.result(timeout=10)
        self.assertEqual(result["files"], [])
        self.assertEqual(result["memory_dates"], [])

    def test_missing_source_is_not_hidden_by_a_valid_cache(self) -> None:
        self.cache.get(self.dates[3])
        self.source.unlink()
        with self.assertRaisesRegex(MarketSnapshotError, "行情文件不存在"):
            self.cache.get(self.dates[3])

    def test_info_is_read_only_and_cache_directory_can_be_overridden(self) -> None:
        self.assertFalse(self.directory.exists())
        self.assertEqual(self.cache.info()["files"], [])
        self.assertFalse(self.directory.exists())
        with patch.dict(os.environ, {"STARSEEKER_CACHE_ROOT": str(self.directory)}):
            self.assertEqual(market_cache_path(), self.directory)


if __name__ == "__main__":
    unittest.main()
