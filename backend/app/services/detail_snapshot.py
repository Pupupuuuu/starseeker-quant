from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import stat
from collections import OrderedDict
from dataclasses import asdict, dataclass, field
from datetime import date
from decimal import Decimal
from functools import lru_cache
from itertools import accumulate
from pathlib import Path
from threading import RLock
from typing import Any
from uuid import uuid4

import duckdb

from app.core.config import detail_cache_path, market_data_path, portable_app_root
from app.services.detail_indicators import add_detail_indicators
from app.services.market_source import connect_daily, daily_source


logger = logging.getLogger(__name__)
_FORMAT_VERSION = 1
_MEMORY_LIMIT = 5
_DISK_LIMIT_BYTES = 128 * 1024 * 1024
_MA_PERIOD_LIMIT = 20
_SYMBOL = re.compile(r"\d{6}\.(?:SH|SZ|BJ)\Z")
_CACHE_NAME = re.compile(r"(\d{6}\.(?:SH|SZ|BJ))\.(?:parquet|meta\.json)\Z")
_RAW_COLUMNS = ("date", "open", "high", "low", "close", "volume_shares", "amount_cny")
_INDICATOR_COLUMNS = (
    "volume_ma5_shares", "volume_ma10_shares", "macd_dif", "macd_dea", "macd_hist",
    "rsi_6", "rsi_14", "rsi_24", "kdj_k", "kdj_d", "kdj_j",
)
_COLUMNS = (*_RAW_COLUMNS, *_INDICATOR_COLUMNS)
_JSON_COLUMNS = ", ".join(f"'{name}': '{'DATE' if name == 'date' else 'DOUBLE'}'" for name in _COLUMNS)


class DetailSnapshotError(RuntimeError):
    """单股详情快照无法读取或生成。"""


@dataclass(frozen=True)
class DetailSnapshot:
    symbol: str
    version: str
    rows: tuple[dict[str, Any], ...]
    dates: tuple[str, ...]
    _prefix: tuple[float, ...] = field(repr=False, compare=False)
    _averages: OrderedDict[int, tuple[float | None, ...]] = field(default_factory=OrderedDict, repr=False, compare=False)
    _lock: Any = field(default_factory=RLock, repr=False, compare=False)

    def averages(self, period: int) -> tuple[float | None, ...]:
        with self._lock:
            values = self._averages.get(period)
            if values is None:
                values = tuple(
                    None if index + 1 < period else (self._prefix[index + 1] - self._prefix[index + 1 - period]) / period
                    for index in range(len(self.rows))
                )
                self._averages[period] = values
                while len(self._averages) > _MA_PERIOD_LIMIT:
                    self._averages.popitem(last=False)
            self._averages.move_to_end(period)
            return values


@dataclass(frozen=True)
class _SourceVersion:
    path: str
    mtime_ns: int
    size: int
    revision: str | None = None


def _source_version() -> _SourceVersion:
    path, revision = daily_source(market_data_path())
    if path is None:
        raise DetailSnapshotError("当前行情库暂无日 K，请导入后再试。")
    if revision is not None:
        return _SourceVersion(str(path), 0, 0, revision)
    return _parquet_version(path)


def _parquet_version(path: Path) -> _SourceVersion:
    try:
        info = path.stat()
    except FileNotFoundError as exc:
        raise DetailSnapshotError(f"行情文件不存在：{path}") from exc
    if not stat.S_ISREG(info.st_mode):
        raise DetailSnapshotError(f"行情路径不是文件：{path}")
    return _SourceVersion(str(path), info.st_mtime_ns, info.st_size)


def _version(source: _SourceVersion, symbol: str) -> str:
    metadata = asdict(source)
    if source.revision is None:
        del metadata["revision"]
    elif (root := portable_app_root()) is not None:
        path = Path(source.path)
        # 盲测保存的是快照版本，应用目录搬家后仍要认出同一份日 K。
        if path.is_relative_to(root):
            metadata["path"] = path.relative_to(root).as_posix()
    payload = {"source": metadata, "symbol": symbol, "format_version": _FORMAT_VERSION}
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()[:24]


def _json_value(value: Any) -> Any:
    if isinstance(value, date):
        return value.isoformat()
    return float(value) if isinstance(value, (Decimal, int)) else value


def _snapshot(symbol: str, version: str, rows: list[dict[str, Any]]) -> DetailSnapshot:
    return DetailSnapshot(
        symbol, version, tuple(rows), tuple(row["date"] for row in rows),
        tuple(accumulate((row["close"] for row in rows), initial=0.0)),
    )


def _valid_records(records: list[tuple[Any, ...]], raw: bool = False) -> bool:
    previous: date | None = None
    for row in records:
        current = row[0]
        if type(current) is not date or (previous is not None and current <= previous):
            return False
        if any(not isinstance(value, (int, float, Decimal)) or not math.isfinite(value) for value in row[1:7]):
            return False
        if not raw and any(value is not None and (
            not isinstance(value, (int, float, Decimal)) or not math.isfinite(value)
        ) for value in row[7:]):
            return False
        previous = current
    return True


def _read_source_rows(source: _SourceVersion, symbol: str) -> list[dict[str, Any]]:
    with connect_daily(source.path) as connection:
        records = connection.execute(
            """
            SELECT trade_date AS date, open, high, low, close, volume_shares, amount_cny
            FROM daily_bars WHERE symbol = ? ORDER BY trade_date
            """, [symbol],
        ).fetchall()
    if not _valid_records(records, raw=True):
        raise DetailSnapshotError("日线日期或行情字段无效，请检查源行情文件")
    rows = [{key: _json_value(value) for key, value in zip(_RAW_COLUMNS, row, strict=True)} for row in records]
    add_detail_indicators(rows)
    return rows


@lru_cache(maxsize=3)
def _legacy_snapshot(source: _SourceVersion, symbol: str) -> DetailSnapshot:
    return _snapshot(symbol, _version(source, symbol), _read_source_rows(source, symbol))


class DetailSnapshotCache:
    def __init__(self) -> None:
        self._directory = detail_cache_path().resolve()
        self._lock = RLock()
        self._memory: OrderedDict[str, DetailSnapshot] = OrderedDict()
        self._source: _SourceVersion | None = None

    def get(self, normalized_symbol: str) -> DetailSnapshot:
        if not _SYMBOL.fullmatch(normalized_symbol):
            raise DetailSnapshotError("标的代码须为带交易所后缀的六位代码")
        with self._lock:
            try:
                source = _source_version()
                if source != self._source:
                    if self._source is not None:
                        logger.info("行情源文件已更新，丢弃单股详情内存缓存")
                    self._memory.clear()
                    self._source = source
                snapshot = self._memory.get(normalized_symbol)
                if snapshot is not None:
                    # 内存命中已用刚读出的版本确认，磁盘读取和构建仍须事后校验。
                    self._memory.move_to_end(normalized_symbol)
                    metadata = self._path(f"{normalized_symbol}.meta.json")
                    if metadata.is_file():
                        metadata.touch()
                    return snapshot
                snapshot = self._read_disk(source, normalized_symbol)
                if snapshot is None:
                    snapshot = self._build_snapshot(source, normalized_symbol)
                self._check_source(source)
                self._memory[normalized_symbol] = snapshot
                while len(self._memory) > _MEMORY_LIMIT:
                    self._memory.popitem(last=False)
                self._prune_disk()
                return snapshot
            except (duckdb.Error, OSError) as exc:
                raise DetailSnapshotError(f"读取或生成详情缓存失败：{exc}") from exc

    def get_legacy(self, symbol: str, version: str) -> DetailSnapshot | None:
        path = market_data_path()
        if path is None or not path.is_file():
            return None
        path = path.resolve()
        try:
            source = _parquet_version(path)
            if _version(source, symbol) != version:
                return None
            snapshot = _legacy_snapshot(source, symbol)
            if _parquet_version(path) != source:
                raise DetailSnapshotError("日线数据已更新，请重新加载")
            return snapshot
        except (duckdb.Error, OSError) as exc:
            raise DetailSnapshotError(f"读取原场次日线失败：{exc}") from exc

    def info(self) -> dict[str, Any]:
        with self._lock:
            try:
                files = [{"name": path.name, "bytes": path.stat().st_size} for path in self._managed_files()]
            except OSError as exc:
                raise DetailSnapshotError(f"读取详情缓存目录失败：{exc}") from exc
            return {
                "directory": str(self._directory), "files": files,
                "total_bytes": sum(item["bytes"] for item in files),
                "memory_symbols": list(self._memory),
            }

    def clear(self) -> dict[str, Any]:
        with self._lock:
            try:
                for path in self._managed_files():
                    path.unlink()
                self._memory.clear()
                self._source = None
            except OSError as exc:
                raise DetailSnapshotError(f"清理详情缓存失败：{exc}") from exc
            return self.info()

    def _path(self, name: str) -> Path:
        if Path(name).name != name:
            raise DetailSnapshotError("详情缓存文件名无效")
        path = self._directory / name
        if path.resolve().parent != self._directory or path.is_symlink():
            raise DetailSnapshotError("详情缓存路径超出目录或为符号链接")
        return path

    def _managed_files(self) -> list[Path]:
        if not self._directory.exists():
            return []
        files = []
        for entry in self._directory.iterdir():
            if not _CACHE_NAME.fullmatch(entry.name):
                continue
            if entry.is_symlink():
                logger.warning("忽略详情缓存目录中的符号链接：%s", entry.name)
                continue
            path = self._path(entry.name)
            if path.is_file():
                files.append(path)
        return sorted(files)

    @staticmethod
    def _check_source(expected: _SourceVersion) -> None:
        if _source_version() != expected:
            raise DetailSnapshotError("行情文件正在更新，请稍后重试")

    def _read_disk(self, source: _SourceVersion, symbol: str) -> DetailSnapshot | None:
        parquet = self._path(f"{symbol}.parquet")
        metadata = self._path(f"{symbol}.meta.json")
        if not parquet.exists() and not metadata.exists():
            return None
        version = _version(source, symbol)
        try:
            saved = json.loads(metadata.read_text(encoding="utf-8"))
            if not isinstance(saved, dict) or (
                saved.get("source") != asdict(source) or saved.get("symbol") != symbol
                or saved.get("format_version") != _FORMAT_VERSION or saved.get("version") != version
            ):
                logger.info("单股详情磁盘缓存已失效，将重新生成：%s", symbol)
                return None
            with duckdb.connect() as connection:
                records = connection.execute(
                    f"SELECT {', '.join(_COLUMNS)} FROM read_parquet(?) ORDER BY date", [str(parquet)],
                ).fetchall()
            if len(records) != saved.get("row_count") or not _valid_records(records):
                logger.warning("单股详情缓存内容与元数据不一致，将重新生成：%s", symbol)
                return None
            rows = [{key: _json_value(value) for key, value in zip(_COLUMNS, row, strict=True)} for row in records]
        except (duckdb.Error, OSError, ValueError, UnicodeError) as exc:
            logger.warning("单股详情磁盘缓存无法读取，将重新生成 %s：%s", symbol, exc)
            return None
        self._check_source(source)
        metadata.touch()
        return _snapshot(symbol, version, rows)

    def _build_snapshot(self, source: _SourceVersion, symbol: str) -> DetailSnapshot:
        rows = _read_source_rows(source, symbol)
        version = _version(source, symbol)
        self._directory.mkdir(parents=True, exist_ok=True)
        token = uuid4().hex
        temporary_json = self._path(f".{symbol}.{token}.json.tmp")
        temporary_parquet = self._path(f".{symbol}.{token}.parquet.tmp")
        temporary_metadata = self._path(f".{symbol}.{token}.meta.json.tmp")
        try:
            temporary_json.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
            with duckdb.connect() as connection:
                connection.execute(
                    f"CREATE TEMP TABLE snapshot AS SELECT * FROM read_json(?, columns = {{{_JSON_COLUMNS}}}, format = 'array')",
                    [str(temporary_json)],
                )
                connection.execute("COPY snapshot TO ? (FORMAT PARQUET)", [str(temporary_parquet)])
            metadata = {
                "source": asdict(source), "symbol": symbol, "format_version": _FORMAT_VERSION,
                "version": version, "row_count": len(rows),
            }
            temporary_metadata.write_text(json.dumps(metadata, ensure_ascii=False), encoding="utf-8")
            self._check_source(source)
            os.replace(temporary_parquet, self._path(f"{symbol}.parquet"))
            os.replace(temporary_metadata, self._path(f"{symbol}.meta.json"))
            logger.info("已生成单股详情磁盘缓存：%s，共 %s 条", symbol, len(rows))
            return _snapshot(symbol, version, rows)
        finally:
            temporary_json.unlink(missing_ok=True)
            temporary_parquet.unlink(missing_ok=True)
            temporary_metadata.unlink(missing_ok=True)

    def _prune_disk(self) -> None:
        groups: dict[str, list[Path]] = {}
        for path in self._managed_files():
            match = _CACHE_NAME.fullmatch(path.name)
            groups.setdefault(match[1], []).append(path)
        sizes = {symbol: sum(path.stat().st_size for path in files) for symbol, files in groups.items()}
        total = sum(sizes.values())
        oldest = sorted(groups, key=lambda symbol: max(path.stat().st_mtime_ns for path in groups[symbol]))
        for symbol in oldest:
            if total <= _DISK_LIMIT_BYTES:
                break
            for path in groups[symbol]:
                path.unlink()
            total -= sizes[symbol]


detail_snapshot_cache = DetailSnapshotCache()
