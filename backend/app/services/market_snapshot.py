from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import stat
from collections import OrderedDict
from dataclasses import asdict, dataclass
from datetime import date
from decimal import Decimal
from pathlib import Path
from threading import RLock
from typing import Any
from uuid import uuid4

import duckdb

from app.core.config import market_cache_path, market_data_path
from app.services.market_source import connect_daily, daily_source


logger = logging.getLogger(__name__)
_FORMAT_VERSION = 1
_MEMORY_LIMIT = 3
_DISK_LIMIT = 5
_CACHE_NAME = re.compile(r"(\d{4}-\d{2}-\d{2})\.(?:parquet|meta\.json)\Z")
_COLUMNS = (
    "symbol", "trade_date", "open", "high", "low", "close", "previous_close",
    "change", "change_percent", "volume_shares", "amount_cny",
)


class MarketSnapshotError(RuntimeError):
    """日行情快照无法读取或生成。"""


@dataclass(frozen=True)
class MarketSnapshot:
    trade_date: date | None
    version: str
    rows: tuple[dict[str, Any], ...]


@dataclass(frozen=True)
class _SourceVersion:
    path: str
    mtime_ns: int
    size: int
    revision: str | None = None


def _source_version() -> _SourceVersion | None:
    path, revision = daily_source(market_data_path())
    if path is None:
        return None
    if revision is not None:
        return _SourceVersion(str(path), 0, 0, revision)
    try:
        info = path.stat()
    except FileNotFoundError as exc:
        raise MarketSnapshotError(f"行情文件不存在：{path}") from exc
    if not stat.S_ISREG(info.st_mode):
        raise MarketSnapshotError(f"行情路径不是文件：{path}")
    return _SourceVersion(str(path), info.st_mtime_ns, info.st_size)


def _version(source: _SourceVersion, trade_date: date | None) -> str:
    payload = {
        "source": asdict(source),
        "trade_date": trade_date.isoformat() if trade_date else None,
        "format_version": _FORMAT_VERSION,
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()[:24]


def _json_rows(rows: list[tuple[Any, ...]]) -> tuple[dict[str, Any], ...]:
    def value(item: Any) -> Any:
        if isinstance(item, date):
            return item.isoformat()
        return float(item) if isinstance(item, Decimal) else item

    return tuple({key: value(item) for key, item in zip(_COLUMNS, row, strict=True)} for row in rows)


class MarketSnapshotCache:
    def __init__(self) -> None:
        self._directory = market_cache_path().resolve()
        self._lock = RLock()
        self._memory: OrderedDict[date | None, MarketSnapshot] = OrderedDict()
        self._source: _SourceVersion | None = None
        self._latest_loaded = False
        self._latest_date: date | None = None

    def get(self, requested_date: date | None = None) -> MarketSnapshot:
        with self._lock:
            try:
                source = _source_version()
                if source is None:
                    self._memory.clear()
                    self._source = None
                    self._latest_loaded = False
                    return MarketSnapshot(None, "no-daily-market", ())
                if source != self._source:
                    if self._source is not None:
                        logger.info("行情源文件已更新，丢弃内存快照")
                    self._memory.clear()
                    self._source = source
                    self._latest_loaded = False
                trade_date = requested_date
                if trade_date is None:
                    if not self._latest_loaded:
                        with connect_daily(source.path) as connection:
                            self._latest_date = connection.execute(
                                "SELECT MAX(trade_date) FROM daily_bars",
                            ).fetchone()[0]
                        self._latest_loaded = True
                    trade_date = self._latest_date
                snapshot = self._memory.get(trade_date)
                if snapshot is not None:
                    self._check_source(source)
                    self._memory.move_to_end(trade_date)
                    return snapshot
                snapshot = self._read_disk(source, trade_date) if trade_date is not None else None
                if snapshot is None:
                    snapshot = self._build_snapshot(source, trade_date)
                self._check_source(source)
                self._memory[trade_date] = snapshot
                while len(self._memory) > _MEMORY_LIMIT:
                    self._memory.popitem(last=False)
                self._prune_disk()
                return snapshot
            except (duckdb.Error, OSError) as exc:
                raise MarketSnapshotError(f"读取或生成行情缓存失败：{exc}") from exc

    def info(self) -> dict[str, Any]:
        with self._lock:
            try:
                files = [{"name": path.name, "bytes": path.stat().st_size} for path in self._managed_files()]
            except OSError as exc:
                raise MarketSnapshotError(f"读取行情缓存目录失败：{exc}") from exc
            return {
                "directory": str(self._directory),
                "files": files,
                "total_bytes": sum(item["bytes"] for item in files),
                "memory_dates": [day.isoformat() for day in self._memory if day is not None],
            }

    def clear(self) -> dict[str, Any]:
        with self._lock:
            try:
                for path in self._managed_files():
                    path.unlink()
                self._memory.clear()
                self._source = None
                self._latest_loaded = False
                self._latest_date = None
            except OSError as exc:
                raise MarketSnapshotError(f"清理行情缓存失败：{exc}") from exc
            return self.info()

    def _path(self, name: str) -> Path:
        if Path(name).name != name:
            raise MarketSnapshotError("缓存文件名无效")
        path = self._directory / name
        if path.resolve().parent != self._directory or path.is_symlink():
            raise MarketSnapshotError("缓存文件路径超出目录或为符号链接")
        return path

    def _managed_files(self) -> list[Path]:
        if not self._directory.exists():
            return []
        files: list[Path] = []
        for entry in self._directory.iterdir():
            match = _CACHE_NAME.fullmatch(entry.name)
            if match is None:
                continue
            try:
                date.fromisoformat(match[1])
            except ValueError:
                continue
            if entry.is_symlink():
                logger.warning("忽略行情缓存目录中的符号链接：%s", entry.name)
                continue
            path = self._path(entry.name)
            if path.is_file():
                files.append(path)
        return sorted(files)

    @staticmethod
    def _check_source(expected: _SourceVersion) -> None:
        if _source_version() != expected:
            raise MarketSnapshotError("行情文件正在更新，请稍后重试")

    def _read_disk(self, source: _SourceVersion, trade_date: date) -> MarketSnapshot | None:
        parquet = self._path(f"{trade_date}.parquet")
        metadata = self._path(f"{trade_date}.meta.json")
        if not parquet.exists() and not metadata.exists():
            return None
        expected_version = _version(source, trade_date)
        try:
            saved = json.loads(metadata.read_text(encoding="utf-8"))
            if not isinstance(saved, dict) or (
                saved.get("source") != asdict(source)
                or saved.get("trade_date") != trade_date.isoformat()
                or saved.get("format_version") != _FORMAT_VERSION
                or saved.get("version") != expected_version
            ):
                logger.info("日行情磁盘缓存已失效，将重新生成：%s", trade_date)
                return None
            with duckdb.connect() as connection:
                rows = connection.execute(
                    f"SELECT {', '.join(_COLUMNS)} FROM read_parquet(?)", [str(parquet)],
                ).fetchall()
            if len(rows) != saved.get("row_count") or any(row[1] != trade_date for row in rows):
                logger.warning("日行情缓存内容与元数据不一致，将重新生成：%s", trade_date)
                return None
        except (duckdb.Error, OSError, ValueError, UnicodeError) as exc:
            logger.warning("日行情磁盘缓存无法读取，将重新生成 %s：%s", trade_date, exc)
            return None
        self._check_source(source)
        metadata.touch()
        return MarketSnapshot(trade_date, expected_version, _json_rows(rows))

    def _build_snapshot(self, source: _SourceVersion, trade_date: date | None) -> MarketSnapshot:
        version = _version(source, trade_date)
        if trade_date is None:
            self._check_source(source)
            return MarketSnapshot(None, version, ())
        self._directory.mkdir(parents=True, exist_ok=True)
        token = uuid4().hex
        temporary_parquet = self._path(f".{trade_date}.{token}.parquet.tmp")
        temporary_metadata = self._path(f".{trade_date}.{token}.meta.json.tmp")
        try:
            with connect_daily(source.path) as connection:
                connection.execute(
                    """
                    CREATE TEMP TABLE snapshot AS
                    WITH previous AS (
                        SELECT symbol, arg_max(close, trade_date) AS previous_close
                        FROM daily_bars
                        WHERE trade_date < ?
                        GROUP BY symbol
                    )
                    SELECT today.symbol, today.trade_date, today.open, today.high, today.low,
                        today.close, previous.previous_close,
                        today.close - previous.previous_close AS change,
                        CASE WHEN previous.previous_close <> 0
                            THEN (today.close - previous.previous_close) / previous.previous_close * 100
                            ELSE NULL END AS change_percent,
                        today.volume_shares, today.amount_cny
                    FROM daily_bars AS today
                    LEFT JOIN previous USING (symbol)
                    WHERE today.trade_date = ?
                    """,
                    [trade_date, trade_date],
                )
                rows = connection.execute(f"SELECT {', '.join(_COLUMNS)} FROM snapshot").fetchall()
                connection.execute("COPY snapshot TO ? (FORMAT PARQUET)", [str(temporary_parquet)])
            metadata = {
                "source": asdict(source), "trade_date": trade_date.isoformat(),
                "format_version": _FORMAT_VERSION, "version": version, "row_count": len(rows),
            }
            temporary_metadata.write_text(json.dumps(metadata, ensure_ascii=False), encoding="utf-8")
            self._check_source(source)
            os.replace(temporary_parquet, self._path(f"{trade_date}.parquet"))
            os.replace(temporary_metadata, self._path(f"{trade_date}.meta.json"))
            logger.info("已生成日行情磁盘缓存：%s，共 %s 条", trade_date, len(rows))
            return MarketSnapshot(trade_date, version, _json_rows(rows))
        finally:
            temporary_parquet.unlink(missing_ok=True)
            temporary_metadata.unlink(missing_ok=True)

    def _prune_disk(self) -> None:
        dates: dict[str, list[Path]] = {}
        for path in self._managed_files():
            dates.setdefault(path.name[:10], []).append(path)
        newest = sorted(dates, key=lambda day: max(path.stat().st_mtime_ns for path in dates[day]), reverse=True)
        for day in newest[_DISK_LIMIT:]:
            for path in dates[day]:
                path.unlink()


market_snapshot_cache = MarketSnapshotCache()
