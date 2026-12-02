from __future__ import annotations

import os
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query

from app.core.config import market_cache_path
from app.services.market_service import (
    InvalidMarketCursorError,
    MarketDataUnavailableError,
    MarketQuery,
    MarketService,
    SnapshotChangedError,
)


router = APIRouter(prefix="/api/market", tags=["market"])
service = MarketService()


@router.get("/status")
def market_status() -> dict[str, str | None]:
    try:
        return service.status()
    except MarketDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/cache")
def market_cache_info() -> dict:
    try:
        return service.cache_info()
    except MarketDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.delete("/cache")
def clear_market_cache() -> dict:
    try:
        return service.clear_cache()
    except MarketDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.post("/cache/open")
def open_market_cache_directory() -> dict[str, str]:
    directory = market_cache_path().resolve()
    try:
        directory.mkdir(parents=True, exist_ok=True)
        if not hasattr(os, "startfile"):
            raise OSError("当前环境不支持打开缓存目录")
        os.startfile(str(directory))
    except OSError as exc:
        raise HTTPException(status_code=503, detail=f"打开缓存目录失败：{exc}") from exc
    return {"directory": str(directory)}


@router.get("/search")
def search_instruments(
    q: Annotated[str, Query(max_length=100)],
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict:
    try:
        return service.search_instruments(q, limit)
    except MarketDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/instruments")
def list_instruments(
    category: str = "all",
    trade_date: str = "latest",
    limit: Annotated[int, Query(ge=1, le=100)] = 100,
    cursor: str | None = None,
    filters: str = "",
    sort: str = "change_percent",
    order: str = "desc",
    snapshot_version: str | None = None,
) -> dict:
    filter_values = tuple(value for value in filters.split(",") if value)
    query = MarketQuery(
        category=category,
        trade_date=trade_date,
        limit=limit,
        cursor=cursor,
        filters=filter_values,
        sort=sort,
        order=order,
        snapshot_version=snapshot_version,
    )
    try:
        return service.list_instruments(query)
    except SnapshotChangedError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except InvalidMarketCursorError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except MarketDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/neighbor")
def neighbor_instrument(
    symbol: str,
    direction: str,
    category: str = "all",
    trade_date: str = "latest",
    filters: str = "",
    sort: str = "change_percent",
    order: str = "desc",
    snapshot_version: str | None = None,
) -> dict:
    query = MarketQuery(
        category=category,
        trade_date=trade_date,
        filters=tuple(value for value in filters.split(",") if value),
        sort=sort,
        order=order,
        snapshot_version=snapshot_version,
    )
    try:
        return service.neighbor(symbol, direction, query)
    except SnapshotChangedError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except MarketDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
