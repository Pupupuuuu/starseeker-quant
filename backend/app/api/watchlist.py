from __future__ import annotations

from fastapi import APIRouter, HTTPException, Response, status
from pydantic import BaseModel

from app.services.market_service import MarketDataUnavailableError, MarketService
from app.services.watchlist_service import WatchlistEntry, WatchlistService, WatchlistUnavailableError


router = APIRouter(prefix="/api/watchlist", tags=["watchlist"])
service = WatchlistService()
market_service = MarketService()


class WatchlistWrite(BaseModel):
    name: str | None


@router.get("")
def list_watchlist() -> dict[str, list[WatchlistEntry]]:
    try:
        return {"items": service.list_items()}
    except WatchlistUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/quotes")
def list_watchlist_quotes() -> dict:
    try:
        watchlist = {item.symbol: item.name for item in service.list_items()}
        return market_service.watchlist_quotes(watchlist)
    except (WatchlistUnavailableError, MarketDataUnavailableError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.put("/{symbol}")
def put_watchlist_item(symbol: str, item: WatchlistWrite) -> WatchlistEntry:
    try:
        return service.put(symbol, item.name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except WatchlistUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.delete("/{symbol}", status_code=status.HTTP_204_NO_CONTENT)
def delete_watchlist_item(symbol: str) -> Response:
    try:
        service.remove(symbol)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except WatchlistUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)
