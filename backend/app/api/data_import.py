from __future__ import annotations

import os
import string
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.services.market_import_jobs import (
    MarketImportBusyError, Period, SupplementPeriod, import_state, save_directory, start_import,
    start_supplement,
)


router = APIRouter(prefix="/api/data-import", tags=["data-import"])


class StartRequest(BaseModel):
    period: Period


class DirectoryRequest(StartRequest):
    directory: str


class SupplementRequest(BaseModel):
    symbol: str
    periods: list[SupplementPeriod] = Field(min_length=1, max_length=7)
    allow_synthesis: bool = False


@router.get("")
def data_import_state() -> dict[str, Any]:
    try:
        return import_state()
    except (OSError, ValueError) as exc:
        raise HTTPException(503, f"无法读取行情导入配置：{exc}") from exc


@router.post("/start")
def start_data_import(request: StartRequest) -> dict[str, Any]:
    try:
        return start_import(request.period)
    except MarketImportBusyError as exc:
        raise HTTPException(409, str(exc)) from exc
    except (OSError, RuntimeError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.put("/directory")
def save_import_directory(request: DirectoryRequest) -> dict[str, Any]:
    try:
        return save_directory(request.period, request.directory)
    except (OSError, RuntimeError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/supplement")
def start_symbol_supplement(request: SupplementRequest) -> dict[str, Any]:
    try:
        return start_supplement(request.symbol, request.periods, request.allow_synthesis)
    except MarketImportBusyError as exc:
        raise HTTPException(409, str(exc)) from exc
    except (OSError, RuntimeError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc


def _roots() -> list[str]:
    if os.name != "nt":
        return [os.path.sep]
    if hasattr(os, "listdrives"):
        return os.listdrives()
    from ctypes import windll

    mask = windll.kernel32.GetLogicalDrives()
    return [f"{letter}:\\" for index, letter in enumerate(string.ascii_uppercase) if mask & (1 << index)]


@router.get("/directories")
def list_directories(directory: str | None = None) -> dict[str, Any]:
    if directory is None:
        return {
            "directory": None, "parent": None,
            "entries": [{"name": root, "directory": root} for root in _roots()],
        }
    try:
        path = Path(directory).expanduser()
        if not path.is_absolute():
            raise HTTPException(400, "请选择本机绝对目录")
        path = path.resolve(strict=True)
        with os.scandir(path) as entries:
            folders = sorted(
                (entry for entry in entries if not entry.name.startswith(".") and entry.is_dir()),
                key=lambda entry: entry.name.casefold(),
            )
    except (OSError, RuntimeError, ValueError) as exc:
        raise HTTPException(400, "无法读取此目录，请返回上一级或输入其他目录") from exc
    return {
        "directory": str(path), "parent": str(path.parent) if path != path.parent else None,
        "entries": [{"name": entry.name, "directory": entry.path} for entry in folders],
    }
