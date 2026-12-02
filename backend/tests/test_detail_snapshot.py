from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

import duckdb

from app.core.config import detail_cache_path
from app.services.detail_snapshot import DetailSnapshotCache, DetailSnapshotError


class DetailSnapshotCacheTest(unittest.TestCase):
    def setUp(self) -> None:
        self.enterContext(patch("app.services.market_source.market_database_path", return_value=None))
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "daily.parquet"
        self.directory = self.root / "cache"
        self.symbols = [f"60000{index}.SH" for index in range(1, 8)]
        self.dates = [date(2024, 1, 1) + timedelta(days=index * 2) for index in range(35)]
        self._write_source()
        for name, value in (("market_data_path", self.source), ("detail_cache_path", self.directory)):
            patcher = patch(f"app.services.detail_snapshot.{name}", return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.cache = DetailSnapshotCache()

    def _write_source(self, offset: Decimal = Decimal("0.00"), duplicate: bool = False) -> None:
        records = [
            (symbol, day, Decimal("10.10") + Decimal(index) / 10 + offset)
            for symbol in self.symbols for index, day in enumerate(self.dates)
        ]
        if duplicate:
            records.append(records[0])
        temporary = self.root / "daily.new.parquet"
        with duckdb.connect() as connection:
            connection.execute("CREATE TABLE bars(symbol VARCHAR, trade_date DATE, close DECIMAL(12, 2))")
            connection.executemany("INSERT INTO bars VALUES (?, ?, ?)", records)
            connection.execute("""
                COPY (
                    SELECT symbol, trade_date, close AS open, close + 1 AS high, close - 1 AS low,
                        close, 10000.0 AS volume_shares, close * 10000 AS amount_cny
                    FROM bars
                ) TO ? (FORMAT PARQUET)
            """, [str(temporary)])
        previous_mtime = self.source.stat().st_mtime_ns if self.source.exists() else None
        os.replace(temporary, self.source)
        if previous_mtime is not None:
            info = self.source.stat()
            os.utime(self.source, ns=(info.st_atime_ns, max(info.st_mtime_ns, previous_mtime + 1_000_000)))

    def test_memory_reuses_full_rows_and_price_ma_periods(self) -> None:
        with patch.object(self.cache, "_build_snapshot", wraps=self.cache._build_snapshot) as build:
            first = self.cache.get(self.symbols[0])
            second = self.cache.get(self.symbols[0])
        self.assertIs(first, second)
        self.assertEqual(build.call_count, 1)
        self.assertEqual(first.dates, tuple(day.isoformat() for day in self.dates))
        self.assertIs(first.averages(5), first.averages(5))
        self.assertIsNone(first.averages(5)[3])
        self.assertAlmostEqual(first.averages(5)[4], sum(row["close"] for row in first.rows[:5]) / 5)
        json.dumps(first.rows)

    def test_another_instance_reads_identical_indicators_from_disk(self) -> None:
        first = self.cache.get(self.symbols[0])
        other = DetailSnapshotCache()
        with patch.object(other, "_build_snapshot", side_effect=AssertionError("有效缓存不应重建")):
            second = other.get(self.symbols[0])
        self.assertEqual(first, second)
        self.assertEqual(first.averages(7), second.averages(7))

    def test_empty_symbol_roundtrips_through_parquet_with_full_schema(self) -> None:
        first = self.cache.get("600000.SH")
        self.assertEqual(first.rows, ())
        self.assertEqual(first.dates, ())
        self.assertEqual(first.averages(250), ())
        with patch.object(DetailSnapshotCache, "_build_snapshot", side_effect=AssertionError("空缓存也应复用")):
            second = DetailSnapshotCache().get("600000.SH")
        self.assertEqual(first, second)

    def test_corrupt_parquet_or_metadata_rebuilds_with_a_log(self) -> None:
        expected = self.cache.get(self.symbols[0])
        for extension in ("parquet", "meta.json"):
            with self.subTest(extension=extension):
                (self.directory / f"{self.symbols[0]}.{extension}").write_bytes(b"broken")
                with self.assertLogs("app.services.detail_snapshot", level="WARNING"):
                    recovered = DetailSnapshotCache().get(self.symbols[0])
                self.assertEqual(recovered, expected)

    def test_invalid_dates_or_duplicate_dates_in_disk_cache_rebuild(self) -> None:
        expected = self.cache.get(self.symbols[0])
        parquet = self.directory / f"{self.symbols[0]}.parquet"
        for broken_date in ("NULL::DATE", "'invalid'::VARCHAR", "DATE '2024-01-01'"):
            with self.subTest(broken_date=broken_date):
                with duckdb.connect() as connection:
                    columns = connection.execute("SELECT * FROM read_parquet(?)", [str(parquet)]).description
                    rest = ", ".join(name for name, *_ in columns if name != "date")
                    connection.execute(f"CREATE TABLE changed AS SELECT {broken_date} AS date, {rest} FROM read_parquet(?)", [str(parquet)])
                    damaged = self.root / "broken.parquet"
                    connection.execute("COPY changed TO ? (FORMAT PARQUET)", [str(damaged)])
                os.replace(damaged, parquet)
                with self.assertLogs("app.services.detail_snapshot", level="WARNING"):
                    recovered = DetailSnapshotCache().get(self.symbols[0])
                self.assertEqual(recovered, expected)

    def test_invalid_duplicate_source_records_raise_a_clear_error(self) -> None:
        self._write_source(duplicate=True)
        with self.assertRaisesRegex(DetailSnapshotError, "日期或行情字段无效"):
            self.cache.get(self.symbols[0])
        self.assertEqual(self.cache.info()["files"], [])

    def test_source_update_invalidates_memory_and_disk(self) -> None:
        first = self.cache.get(self.symbols[0])
        self._write_source(Decimal("1.00"))
        second = self.cache.get(self.symbols[0])
        self.assertNotEqual(first.version, second.version)
        self.assertEqual(second.rows[0]["close"], 11.1)
        self.assertEqual(DetailSnapshotCache().get(self.symbols[0]), second)

    def test_source_changes_during_build_are_not_published(self) -> None:
        original_check = self.cache._check_source
        changed = False

        def update_then_check(expected: object) -> None:
            nonlocal changed
            if not changed:
                changed = True
                self._write_source(Decimal("1.00"))
            original_check(expected)

        with patch.object(self.cache, "_check_source", side_effect=update_then_check):
            with self.assertRaisesRegex(DetailSnapshotError, "正在更新"):
                self.cache.get(self.symbols[0])
        self.assertEqual(list(self.directory.iterdir()), [])
        self.assertEqual(self.cache.info()["memory_symbols"], [])

    def test_concurrent_cold_requests_build_once(self) -> None:
        ready = threading.Barrier(4)

        def load(_: int) -> object:
            ready.wait(timeout=5)
            return self.cache.get(self.symbols[0])

        with patch.object(self.cache, "_build_snapshot", wraps=self.cache._build_snapshot) as build:
            with ThreadPoolExecutor(max_workers=4) as executor:
                snapshots = list(executor.map(load, range(4)))
        self.assertEqual(build.call_count, 1)
        self.assertTrue(all(snapshot is snapshots[0] for snapshot in snapshots))

    def test_memory_is_limited_to_five_recent_symbols(self) -> None:
        for symbol in self.symbols:
            self.cache.get(symbol)
        self.assertEqual(self.cache.info()["memory_symbols"], self.symbols[-5:])

    def test_disk_capacity_evicts_oldest_symbol_files_together(self) -> None:
        self.cache.get(self.symbols[0])
        self.cache.get(self.symbols[1])
        limit = self.cache.info()["total_bytes"]
        self.cache.get(self.symbols[0])
        with patch("app.services.detail_snapshot._DISK_LIMIT_BYTES", limit):
            self.cache.get(self.symbols[2])
        info = self.cache.info()
        self.assertLessEqual(info["total_bytes"], limit)
        names = [entry["name"] for entry in info["files"]]
        self.assertNotIn(f"{self.symbols[1]}.parquet", names)
        self.assertNotIn(f"{self.symbols[1]}.meta.json", names)
        self.assertIn(f"{self.symbols[2]}.parquet", names)

    def test_clear_preserves_source_and_unrelated_files_without_rebuilding(self) -> None:
        self.cache.get(self.symbols[0])
        unrelated = self.directory / "notes.txt"
        unrelated.write_text("保留", encoding="utf-8")
        nested = self.directory / "other"
        nested.mkdir()
        nested_file = nested / f"{self.symbols[0]}.parquet"
        nested_file.write_text("保留", encoding="utf-8")
        original = self.source.read_bytes()
        with patch.object(self.cache, "_build_snapshot", side_effect=AssertionError("清理不应重建")):
            result = self.cache.clear()
        self.assertEqual(result["files"], [])
        self.assertEqual(result["total_bytes"], 0)
        self.assertEqual(result["memory_symbols"], [])
        self.assertTrue(unrelated.is_file())
        self.assertTrue(nested_file.is_file())
        self.assertEqual(self.source.read_bytes(), original)

    def test_clear_waits_for_build_then_leaves_the_cache_empty(self) -> None:
        building = threading.Event()
        release = threading.Event()
        requested = threading.Event()
        original_build = self.cache._build_snapshot

        def delayed_build(source: object, symbol: str) -> object:
            building.set()
            if not release.wait(timeout=5):
                raise AssertionError("构建放行超时")
            return original_build(source, symbol)

        def clear() -> dict:
            requested.set()
            return self.cache.clear()

        with patch.object(self.cache, "_build_snapshot", side_effect=delayed_build):
            with ThreadPoolExecutor(max_workers=2) as executor:
                pending_build = executor.submit(self.cache.get, self.symbols[0])
                self.assertTrue(building.wait(timeout=5))
                pending_clear = executor.submit(clear)
                self.assertTrue(requested.wait(timeout=5))
                try:
                    self.assertFalse(pending_clear.done())
                finally:
                    release.set()
                pending_build.result(timeout=10)
                result = pending_clear.result(timeout=10)
        self.assertEqual(result["files"], [])
        self.assertEqual(result["memory_symbols"], [])

    def test_missing_source_is_not_hidden_by_memory(self) -> None:
        self.cache.get(self.symbols[0])
        self.source.unlink()
        with self.assertRaisesRegex(DetailSnapshotError, "行情文件不存在"):
            self.cache.get(self.symbols[0])

    def test_info_is_read_only_and_directory_override_is_independent(self) -> None:
        self.assertFalse(self.directory.exists())
        self.assertEqual(self.cache.info()["files"], [])
        self.assertFalse(self.directory.exists())
        with patch.dict(os.environ, {
            "STARSEEKER_DETAIL_CACHE_ROOT": str(self.directory), "STARSEEKER_CACHE_ROOT": str(self.root / "market"),
        }):
            self.assertEqual(detail_cache_path(), self.directory)


if __name__ == "__main__":
    unittest.main()
