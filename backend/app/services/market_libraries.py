from __future__ import annotations

import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from shutil import copyfile
from tempfile import NamedTemporaryFile, TemporaryDirectory
from uuid import uuid4

import duckdb

from app.core.config import (
    PORTABLE_DEMO_LIBRARY_ID, MarketLibraries, MarketLibrary, load_market_libraries, market_libraries_path,
    portable_app_root,
)
from app.services.market_import import _SCHEMA
from app.services.market_import_jobs import market_library_change
from app.services.market_source import connect_market_database


_DEMO_RESOURCE_DIRECTORY = Path("resources/app/examples/market-data")
_DEMO_FILES = ("market.duckdb", "instruments.parquet")
_DEMO_STAGE_PREFIX = ".demo-stage-"
_DEMO_MARKER = ".bundled-demo"


def _state(state: MarketLibraries) -> dict:
    return {
        "active_id": state.active_id,
        "libraries": [
            {
                "id": library.id, "path": str(library.path), "exists": library.path.is_file(),
                **({"name": "示例行情库"} if library.id == PORTABLE_DEMO_LIBRARY_ID else {}),
            }
            for library in state.libraries
        ],
    }


def library_state() -> dict:
    return _state(load_market_libraries())


def _stored_library_path(path: Path, portable_root: Path | None) -> str:
    if portable_root is not None and path.is_relative_to(portable_root) and path == path.resolve():
        return path.relative_to(portable_root).as_posix()
    return str(path)


@contextmanager
def _staged_registry(state: MarketLibraries, *, prefix: str | None = None) -> Iterator[tuple[Path, Path]]:
    path = market_libraries_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    portable_root = portable_app_root()
    data = {
        "active_id": state.active_id,
        "libraries": [
            {
                "id": library.id, "path": _stored_library_path(library.path, portable_root),
                "legacy": library.legacy,
                "allow_missing": library.allow_missing and not library.path.is_file(),
            }
            for library in state.libraries
        ],
    }
    temporary = NamedTemporaryFile(mode="w", dir=path.parent, prefix=prefix, encoding="utf-8", delete=False)
    temporary_path = Path(temporary.name)
    try:
        with temporary:
            json.dump(data, temporary, ensure_ascii=False, indent=2)
        yield temporary_path, path
    finally:
        temporary_path.unlink(missing_ok=True)


def _save(state: MarketLibraries) -> dict:
    with _staged_registry(state) as (temporary, path):
        os.replace(temporary, path)
    return _state(state)


def initialize_portable_demo() -> None:
    app_root = portable_app_root()
    if app_root is None:
        return
    source = app_root / _DEMO_RESOURCE_DIRECTORY
    registry = market_libraries_path()
    if not source.is_dir() or registry.exists():
        return

    market_directory = registry.parent
    demo = market_directory / "demo"
    user_directory = market_directory.parent / "user"
    if user_directory.is_dir() and any(user_directory.iterdir()):
        return
    market_directory.mkdir(parents=True, exist_ok=True)
    if any(item != demo and not item.name.startswith(_DEMO_STAGE_PREFIX) for item in market_directory.iterdir()):
        return

    # 同卷安装两份示例文件，再提交登记表。中途退出时可接续已安装的示例目录。
    if demo.exists():
        if not (demo / _DEMO_MARKER).is_file() or not all((demo / name).is_file() for name in _DEMO_FILES):
            return
    else:
        try:
            with TemporaryDirectory(dir=market_directory, prefix=_DEMO_STAGE_PREFIX) as temporary:
                staged = Path(temporary) / "demo"
                staged.mkdir()
                for name in _DEMO_FILES:
                    copyfile(source / name, staged / name)
                (staged / _DEMO_MARKER).touch()
                staged.rename(demo)
        except FileExistsError:
            if not (demo / _DEMO_MARKER).is_file() or not all((demo / name).is_file() for name in _DEMO_FILES):
                raise

    library = MarketLibrary(PORTABLE_DEMO_LIBRARY_ID, demo / _DEMO_FILES[0])
    with _staged_registry(MarketLibraries((library,), library.id), prefix=_DEMO_STAGE_PREFIX) as (temporary, path):
        try:
            if os.name == "nt":
                temporary.rename(path)
            else:
                os.link(temporary, path)
        except FileExistsError:
            # 同目录已经完成登记时保留其当前选择。
            pass


def _entry(state: MarketLibraries, library_id: str) -> MarketLibrary:
    library = next((item for item in state.libraries if item.id == library_id), None)
    if library is None:
        raise ValueError("行情库已不在列表中，请刷新后重试。")
    return library


def _check_library_file(path: Path) -> bool:
    # 只操作明确登记的文件，避免目录或文件被链接替换后指向其他位置。
    if path.is_symlink() or path.resolve() != path:
        raise ValueError("行情库文件或所在目录指向其他位置，请重新选择实际目录。")
    try:
        info = path.stat()
    except FileNotFoundError:
        return False
    if not path.is_file() or info.st_nlink > 1:
        raise ValueError("行情库路径必须是独立的普通文件。")
    return True


def _open_library(path: Path, *, checkpoint: bool = False) -> None:
    try:
        with connect_market_database(path) as connection:
            connection.execute("SELECT symbol, trade_date FROM daily_bars LIMIT 0")
            connection.execute("SELECT period, version FROM import_versions LIMIT 0")
            if checkpoint:
                connection.execute("CHECKPOINT")
    except duckdb.Error as exc:
        raise ValueError("无法打开此行情库，请确认它是觅星量化的行情数据库。") from exc


def add_library(directory: str) -> dict:
    root = Path(directory).expanduser()
    if not root.is_absolute() or not root.is_dir():
        raise ValueError("请选择存在的本机绝对目录。")
    path = root.resolve(strict=True) / "market.duckdb"
    app_root = portable_app_root()
    if app_root is not None and path.parent == app_root / _DEMO_RESOURCE_DIRECTORY:
        raise ValueError("这是便携版内置的示例源文件，请选择其他目录。")
    with market_library_change(require_idle=False):
        state = load_market_libraries()
        if any(library.path == path for library in state.libraries):
            raise ValueError("此目录中的行情库已在列表中。")
        if _check_library_file(path):
            _open_library(path)
        else:
            # 独占创建临时文件，完成初始化后才放入所选目录。
            temporary = path.with_name(f".market-{uuid4().hex}.duckdb")
            try:
                with connect_market_database(temporary) as connection:
                    connection.execute(_SCHEMA)
                if os.name == "nt":
                    temporary.rename(path)
                else:
                    os.link(temporary, path)
            finally:
                temporary.unlink(missing_ok=True)
        library = MarketLibrary(uuid4().hex, path)
        return _save(MarketLibraries((*state.libraries, library), state.active_id))


def activate_library(library_id: str) -> dict:
    with market_library_change() as discard_report:
        state = load_market_libraries()
        library = _entry(state, library_id)
        if state.active_id == library.id:
            return _state(state)
        exists = _check_library_file(library.path)
        if not exists and not library.allow_missing:
            raise ValueError("行情数据库文件不存在，请确认所在磁盘已连接。")
        if exists:
            _open_library(library.path)
        result = _save(MarketLibraries(state.libraries, library.id))
        discard_report()
        return result


def delete_library(library_id: str) -> dict:
    with market_library_change() as discard_report:
        state = load_market_libraries()
        library = _entry(state, library_id)
        path = library.path
        recovery = path.with_suffix(".duckdb.wal")
        deleting_active = state.active_id == library.id
        updated = MarketLibraries(
            tuple(item for item in state.libraries if item.id != library.id),
            None if deleting_active else state.active_id,
        )
        if not Path(path.anchor).is_dir():
            raise ValueError("行情库所在磁盘不可用，请连接磁盘后再删除。")
        with _staged_registry(updated) as (temporary, registry):
            if recovery.is_symlink() or (recovery.exists() and not recovery.is_file()):
                raise ValueError("行情库的恢复文件路径无效。")
            if _check_library_file(path):
                _open_library(path, checkpoint=True)
                if recovery.exists():
                    raise ValueError("行情库仍在使用恢复文件，请关闭占用它的程序后重试。")
                path.unlink()
            elif recovery.exists():
                raise ValueError("只找到恢复文件，请先恢复对应的行情数据库再删除。")
            os.replace(temporary, registry)
        if deleting_active:
            discard_report()
        return _state(updated)
