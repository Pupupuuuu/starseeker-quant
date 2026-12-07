from __future__ import annotations

from datetime import date
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query

from app.services.derived_detail_service import calendar_detail, calendar_moving_averages, time_sharing
from app.services.detail_service import DetailDataUnavailableError, DetailService, DetailSnapshotChangedError
from app.services.intraday_service import (
    IntradayDataUnavailableError,
    IntradayService,
    IntradaySourceChangedError,
)
from app.services.intraday_moving_average_service import IntradayMovingAverageService
from app.services.moving_average_service import DEFAULT_MOVING_AVERAGE_PERIODS, MovingAverageService
from app.services.range_statistics_service import RangeStatisticsService


router = APIRouter(prefix="/api/detail", tags=["detail"])
service = DetailService()
statistics_service = RangeStatisticsService()
moving_average_service = MovingAverageService()
intraday_service = IntradayService()
intraday_moving_average_service = IntradayMovingAverageService()


@router.get("/{symbol}/daily")
def daily_detail(
    symbol: str,
    limit: Annotated[int, Query(ge=30, le=1000)] = 300,
    before: date | None = None,
    snapshot_version: str | None = None,
    period: Literal["daily", "weekly", "monthly"] = "daily",
    around: date | None = None,
) -> dict:
    try:
        if period != "daily":
            return calendar_detail(symbol, period, limit, before, snapshot_version, around)
        return service.daily(symbol, limit, before, snapshot_version, around)
    except DetailSnapshotChangedError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except DetailDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/{symbol}/time-sharing")
def time_sharing_detail(
    symbol: str,
    days: Annotated[int, Query(ge=1, le=10)] = 1,
    through: date | None = None,
) -> dict:
    try:
        return time_sharing(symbol, days, through)
    except (DetailSnapshotChangedError, IntradaySourceChangedError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (DetailDataUnavailableError, IntradayDataUnavailableError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/{symbol}/bars")
def intraday_bars(
    symbol: str,
    interval: str = Query(...),
    limit: Annotated[int, Query(ge=30, le=1000)] = 300,
    before: str | None = Query(default=None),
    source_version: str | None = Query(default=None),
) -> dict:
    try:
        return intraday_service.bars(symbol, interval, limit, before, source_version)
    except IntradaySourceChangedError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except IntradayDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/{symbol}/range-statistics")
def range_statistics(
    symbol: str,
    start: date = Query(...),
    end: date = Query(...),
) -> dict:
    try:
        return statistics_service.calculate(symbol, start, end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except DetailDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/{symbol}/moving-averages")
def moving_averages(
    symbol: str,
    start: str = Query(...),
    end: str = Query(...),
    periods: str = Query(default=DEFAULT_MOVING_AVERAGE_PERIODS),
    snapshot_version: str | None = None,
    interval: str | None = None,
    source_version: str | None = None,
    period: Literal["daily", "weekly", "monthly"] = "daily",
) -> dict:
    try:
        if interval is not None:
            return intraday_moving_average_service.calculate(
                symbol, interval, start, end, periods, source_version,
            )
        try:
            start_date = date.fromisoformat(start)
            end_date = date.fromisoformat(end)
        except ValueError as exc:
            raise ValueError("日期须使用 YYYY-MM-DD 格式") from exc
        if period != "daily":
            return calendar_moving_averages(symbol, period, start_date, end_date, periods, snapshot_version)
        return moving_average_service.calculate(symbol, start_date, end_date, periods, snapshot_version)
    except DetailSnapshotChangedError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except IntradaySourceChangedError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except DetailDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except IntradayDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
