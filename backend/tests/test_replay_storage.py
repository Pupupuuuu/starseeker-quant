from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from app.services.blind_replay_service import BlindReplayService
from app.services.replay_service import ReplayService, ReplayStorageUnavailableError


class ReplayStorageTest(unittest.TestCase):
    def test_reading_missing_storage_does_not_create_a_database(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "missing.sqlite3"
            service = ReplayService(lambda: path)
            with self.assertRaises(ReplayStorageUnavailableError):
                service.list_sessions("600036.SH")
            self.assertFalse(path.exists())

    def test_replay_initialization_migrates_legacy_schema_and_is_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "replay.sqlite3"
            with closing(sqlite3.connect(path)) as connection, connection:
                connection.executescript("""
                    CREATE TABLE replay_sessions (id TEXT PRIMARY KEY, symbol TEXT NOT NULL,
                        status TEXT NOT NULL, state TEXT NOT NULL);
                    CREATE TABLE replay_orders (session_id TEXT NOT NULL, trade_date TEXT NOT NULL,
                        phase TEXT NOT NULL, record TEXT NOT NULL,
                        PRIMARY KEY (session_id, trade_date, phase));
                    CREATE TABLE replay_day_checkpoints (session_id TEXT NOT NULL, row_index INTEGER NOT NULL,
                        state TEXT NOT NULL, last_order_rowid INTEGER NOT NULL,
                        PRIMARY KEY (session_id, row_index));
                """)
            service = ReplayService(lambda: path)
            service.initialize_storage()
            first_size = path.stat().st_size
            service.initialize_storage()
            self.assertEqual(connection_version(path), 1)
            self.assertEqual(path.stat().st_size, first_size)
            with service._connect() as connection:
                self.assertEqual(connection.execute("SELECT count(*) FROM replay_sessions").fetchone()[0], 0)
                self.assertEqual(
                    connection.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?",
                        ("replay_active_per_symbol_and_library",),
                    ).fetchone()[0],
                    "replay_active_per_symbol_and_library",
                )

    def test_blind_initialization_adds_training_tables_for_old_database(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "blind.sqlite3"
            service = BlindReplayService()
            service._replay._path_provider = lambda: path
            service.initialize_storage()
            self.assertEqual(connection_version(path), 2)
            with service._connect() as connection:
                tables = {
                    row[0] for row in connection.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table'"
                    )
                }
            self.assertTrue({
                "replay_sessions", "replay_orders", "replay_day_checkpoints",
                "blind_replay_settings", "blind_replay_rules", "training_account_notes",
                "training_account_summaries",
            } <= tables)


def connection_version(path: Path) -> int:
    with closing(sqlite3.connect(path)) as connection, connection:
        return connection.execute("PRAGMA user_version").fetchone()[0]


if __name__ == "__main__":
    unittest.main()
