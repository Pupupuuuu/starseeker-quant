from __future__ import annotations

import re
import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass

from app.core.config import watchlist_data_path


_SYMBOL = re.compile(r"[0-9]{6}\.(?:SH|SZ|BJ)")
_MAX_NAME_LENGTH = 128


def _normalize_symbol(symbol: str) -> str:
    canonical = symbol.strip().upper()
    if not _SYMBOL.fullmatch(canonical):
        raise ValueError("标的代码须为六位数字及 SH、SZ 或 BJ 后缀，例如 600000.SH。")
    return canonical


@dataclass(frozen=True)
class WatchlistEntry:
    symbol: str
    name: str | None


class WatchlistUnavailableError(RuntimeError):
    pass


class WatchlistService:
    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        path = watchlist_data_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as connection, connection:
            connection.execute("""
                CREATE TABLE IF NOT EXISTS watchlist (
                    id INTEGER PRIMARY KEY,
                    symbol TEXT NOT NULL UNIQUE,
                    name TEXT
                )
            """)
            yield connection

    def list_items(self) -> list[WatchlistEntry]:
        try:
            with self._connect() as connection:
                return [WatchlistEntry(symbol, name) for symbol, name in connection.execute(
                    "SELECT symbol, name FROM watchlist ORDER BY id"
                )]
        except (OSError, sqlite3.Error) as exc:
            raise WatchlistUnavailableError("无法读取自选列表。") from exc

    def put(self, symbol: str, name: str | None) -> WatchlistEntry:
        canonical = _normalize_symbol(symbol)
        clean_name = (name or "").strip() or None
        if clean_name is not None and len(clean_name) > _MAX_NAME_LENGTH:
            raise ValueError(f"标的名称最多 {_MAX_NAME_LENGTH} 个字符。")

        try:
            with self._connect() as connection:
                row = connection.execute("""
                    INSERT INTO watchlist (symbol, name) VALUES (?, ?)
                    ON CONFLICT(symbol) DO UPDATE SET name = COALESCE(excluded.name, watchlist.name)
                    RETURNING name
                """, (canonical, clean_name)).fetchone()
                return WatchlistEntry(canonical, row[0])
        except (OSError, sqlite3.Error) as exc:
            raise WatchlistUnavailableError("无法保存自选标的。") from exc

    def remove(self, symbol: str) -> None:
        canonical = _normalize_symbol(symbol)
        try:
            with self._connect() as connection:
                connection.execute("DELETE FROM watchlist WHERE symbol = ?", (canonical,))
        except (OSError, sqlite3.Error) as exc:
            raise WatchlistUnavailableError("无法删除自选标的。") from exc
