from __future__ import annotations

import os

from fastapi import APIRouter, HTTPException

from app.core.config import detail_cache_path
from app.services.detail_snapshot import DetailSnapshotError, detail_snapshot_cache


router = APIRouter(prefix="/api/cache", tags=["cache"])


@router.get("/detail")
def detail_cache_info() -> dict:
    try:
        return detail_snapshot_cache.info()
    except DetailSnapshotError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.delete("/detail")
def clear_detail_cache() -> dict:
    try:
        return detail_snapshot_cache.clear()
    except DetailSnapshotError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.post("/detail/open")
def open_detail_cache_directory() -> dict[str, str]:
    directory = detail_cache_path().resolve()
    try:
        directory.mkdir(parents=True, exist_ok=True)
        if not hasattr(os, "startfile"):
            raise OSError("当前环境不支持打开缓存目录")
        os.startfile(str(directory))
    except OSError as exc:
        raise HTTPException(status_code=503, detail=f"打开详情缓存目录失败：{exc}") from exc
    return {"directory": str(directory)}
