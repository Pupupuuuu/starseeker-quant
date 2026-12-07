from __future__ import annotations

import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path


DEFAULT_DATA_ROOT = Path(r"E:\StarSeeker Quant Data")
_PORTABLE_DEFAULT_LIBRARY_ID = sha256(b"starseeker-portable-default-market").hexdigest()[:32]
PORTABLE_DEMO_LIBRARY_ID = sha256(b"starseeker-portable-demo-market").hexdigest()[:32]


def _data_root() -> Path:
    override = os.getenv("STARSEEKER_MARKET_DATA_ROOT")
    if override:
        return Path(override)
    if DEFAULT_DATA_ROOT.is_absolute() and DEFAULT_DATA_ROOT.is_dir():
        return DEFAULT_DATA_ROOT
    return _user_data_root()


def _user_data_root() -> Path:
    local_app_data = os.getenv("LOCALAPPDATA")
    return Path(local_app_data) / "StarSeeker Quant" / "data" if local_app_data else Path.home() / ".starseeker"


def portable_app_root() -> Path | None:
    root = os.getenv("STARSEEKER_PORTABLE_ROOT")
    return Path(root).resolve() if root else None


@dataclass(frozen=True)
class MarketLibrary:
    id: str
    path: Path
    legacy: bool = False
    allow_missing: bool = False


@dataclass(frozen=True)
class MarketLibraries:
    libraries: tuple[MarketLibrary, ...]
    active_id: str | None

    @property
    def active(self) -> MarketLibrary | None:
        return next((library for library in self.libraries if library.id == self.active_id), None)


_request_libraries: ContextVar[MarketLibraries | None] = ContextVar("market_libraries", default=None)


def market_libraries_path() -> Path:
    # 登记表要在旧行情盘暂时不可用时仍能读取。显式数据根继续隔离实例。
    override = os.getenv("STARSEEKER_MARKET_DATA_ROOT")
    root = Path(override) if override else _user_data_root()
    return root / "market" / "libraries.json"


def _legacy_daily_path(market_directory: Path) -> Path:
    return market_directory / "daily" / "pilot-vendor-qfq.parquet"


def _legacy_intraday_path(market_directory: Path) -> Path:
    override = os.getenv("STARSEEKER_INTRADAY_DATA_ROOT")
    return Path(override) if override else market_directory / "intraday" / "pilot-2026-watchlist"


def _initial_library() -> MarketLibrary:
    original = _data_root() / "market" / "market.duckdb"
    if portable_app_root() is not None:
        return MarketLibrary(_PORTABLE_DEFAULT_LIBRARY_ID, original, allow_missing=not original.is_file())
    legacy = bool(os.getenv("STARSEEKER_MARKET_DATA_ROOT")) or any(
        path.is_file() for path in (
            original, _legacy_daily_path(original.parent), _legacy_intraday_path(original.parent) / "manifest.json",
        )
    )
    path = (original if legacy else Path(__file__).resolve().parents[3] / "data" / "market" / "market.duckdb").resolve()
    return MarketLibrary(_original_library_scope(original), path, legacy, not path.is_file())


def _original_library_scope(path: Path) -> str:
    original = path.resolve()
    return sha256(os.path.normcase(str(original)).encode()).hexdigest()[:32]


def default_market_library_scope() -> str:
    # 为升级前已保存的盲测保留稳定归属。
    libraries = _request_libraries.get() or load_market_libraries()
    original = next((library for library in libraries.libraries if library.legacy), None)
    if original:
        return original.id
    if portable_app_root() is not None:
        default_path = _data_root() / "market" / "market.duckdb"
        default = next((library for library in libraries.libraries if library.path == default_path), None)
        return default.id if default else _PORTABLE_DEFAULT_LIBRARY_ID
    return _original_library_scope(_data_root() / "market" / "market.duckdb")


def load_market_libraries() -> MarketLibraries:
    location = market_libraries_path()
    try:
        data = json.loads(location.read_text(encoding="utf-8"))
    except FileNotFoundError:
        library = _initial_library()
        return MarketLibraries((library,), library.id)
    try:
        portable_root = portable_app_root()
        libraries = tuple(
            MarketLibrary(
                item["id"],
                _resolve_library_path(item["path"], portable_root),
                item.get("legacy", False),
                item.get("allow_missing", False),
            )
            for item in data["libraries"]
        )
        active_id = data["active_id"]
        ids = {library.id for library in libraries}
        valid_entries = all(
            isinstance(library.id, str) and library.path.is_absolute() and library.path.name == "market.duckdb"
            and isinstance(library.legacy, bool) and isinstance(library.allow_missing, bool) for library in libraries
        )
        if (not valid_entries or len(ids) != len(libraries) or len({lib.path for lib in libraries}) != len(libraries)
                or (active_id is not None and active_id not in ids)):
            raise ValueError
    except (AttributeError, KeyError, TypeError, ValueError) as exc:
        raise ValueError("行情库配置格式无效") from exc
    return MarketLibraries(libraries, active_id)


def _resolve_library_path(value: str, portable_root: Path | None) -> Path:
    path = Path(value)
    if portable_root is None or path.is_absolute():
        return path
    candidate = portable_root / path
    if path.anchor or ".." in path.parts or not candidate.resolve().is_relative_to(portable_root):
        raise ValueError("行情库路径必须位于应用目录内")
    return candidate


@contextmanager
def use_market_libraries(libraries: MarketLibraries) -> Iterator[None]:
    token = _request_libraries.set(libraries)
    try:
        yield
    finally:
        _request_libraries.reset(token)


def _active_library() -> MarketLibrary | None:
    return (_request_libraries.get() or load_market_libraries()).active


def market_library_scope() -> str | None:
    active = _active_library()
    return active.id if active else None


def uses_legacy_market_data() -> bool:
    active = _active_library()
    return active is not None and active.legacy


def market_database_path() -> Path | None:
    active = _active_library()
    return active.path if active else None


def writable_market_database_path() -> Path:
    active = _active_library()
    if active is None:
        raise ValueError("请先在行情数据库中选择要使用的库。")
    if not active.path.is_file() and not (active.allow_missing and Path(active.path.anchor).is_dir()):
        raise ValueError("当前行情数据库文件不可用，请确认所在磁盘已连接。")
    return active.path


def market_import_settings_path() -> Path:
    return _data_root() / "market" / "import-settings.json"


def market_data_path() -> Path | None:
    """只有升级前的行情库可继续读取原有标准化日 K。"""

    active = _active_library()
    return _legacy_daily_path(active.path.parent) if active and active.legacy else None


def instrument_data_path() -> Path:
    """示例库使用自己的名称资料，其他库沿用数据根目录的资料。"""

    if portable_app_root() is not None:
        active = _active_library()
        if active is not None and active.id == PORTABLE_DEMO_LIBRARY_ID:
            return active.path.with_name("instruments.parquet")
    return _data_root() / "market" / "instruments.parquet"


def market_cache_path() -> Path:
    """返回可重建的日行情缓存目录，可单独覆盖。"""

    override = os.getenv("STARSEEKER_CACHE_ROOT")
    return Path(override) if override else Path(__file__).resolve().parents[3] / ".cache" / "market"


def detail_cache_path() -> Path:
    """返回可重建的单股详情缓存目录，覆盖值为完整目录。"""

    override = os.getenv("STARSEEKER_DETAIL_CACHE_ROOT")
    return Path(override) if override else Path(__file__).resolve().parents[3] / ".cache" / "detail"


def intraday_data_path() -> Path | None:
    """只有升级前的行情库可继续读取原有标准化分钟线。"""

    active = _active_library()
    return _legacy_intraday_path(active.path.parent) if active and active.legacy else None


def watchlist_data_path() -> Path:
    """返回本地自选清单的 SQLite 文件路径。"""

    override = os.getenv("STARSEEKER_WATCHLIST_PATH")
    return Path(override) if override else _data_root() / "user" / "watchlist.sqlite3"


def replay_data_path() -> Path:
    """返回个股盲测场次及成交记录的 SQLite 文件路径。"""
    override = os.getenv("STARSEEKER_REPLAY_PATH")
    return Path(override) if override else _data_root() / "user" / "replay.sqlite3"


def blind_replay_data_path() -> Path:
    """返回独立匿名盲测场次及成交记录的 SQLite 文件路径。"""
    override = os.getenv("STARSEEKER_BLIND_REPLAY_PATH")
    return Path(override) if override else _data_root() / "user" / "blind-replay.sqlite3"


def selection_conditions_path() -> Path:
    """返回可编辑的自定义选股条件定义文件路径。"""
    override = os.getenv("STARSEEKER_SELECTION_CONDITIONS_PATH")
    return Path(override) if override else _data_root() / "user" / "selection-conditions.json"
