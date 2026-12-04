from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from decimal import Decimal
import logging
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from app.api.replay import OrderPercentage, ReplayAction
from app.services.blind_replay_service import BlindPeriod, BlindReplayService
from app.services.detail_service import DetailDataUnavailableError, DetailSnapshotChangedError
from app.services.intraday_service import IntradayDataUnavailableError, IntradaySourceChangedError
from app.services.replay_execution import DEFAULT_COMMISSION_RATE
from app.services.moving_average_service import DEFAULT_MOVING_AVERAGE_PERIODS
from app.services.replay_service import Phase, ReplayConflictError, ReplayNotFoundError, ReplayStorageUnavailableError
from app.services.replay_timeline import ReplayPeriod


router = APIRouter(prefix="/api/blind-replay", tags=["blind-replay"])
service = BlindReplayService()
logger = logging.getLogger(__name__)


class BlindReplayStart(BaseModel):
    period: BlindPeriod = "unlimited"
    initial_cash: Decimal = Field(gt=0, max_digits=15, decimal_places=2)
    commission_rate: Decimal = Field(default=DEFAULT_COMMISSION_RATE, ge=0, le=1)
    active_id: str | None = None
    revision: int | None = Field(default=None, ge=0)
    allow_extension: bool = False
    sell_on_finish: bool = False
    show_real_dates: bool = False


class BlindReplayRevision(BaseModel):
    revision: int = Field(ge=0)


class BlindReplayReveal(BlindReplayRevision):
    revealed: bool


@contextmanager
def _errors() -> Iterator[None]:
    try:
        yield
    except ReplayNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except DetailSnapshotChangedError as exc:
        raise HTTPException(status_code=409, detail="这局匿名盲测使用的日线数据已更新。请重新开始。") from exc
    except (ReplayConflictError, IntradaySourceChangedError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (DetailDataUnavailableError, IntradayDataUnavailableError) as exc:
        logger.warning("匿名盲测读取本地行情失败", exc_info=True)
        raise HTTPException(status_code=503, detail="无法读取本局所需的本地行情。") from exc
    except ReplayStorageUnavailableError as exc:
        raise HTTPException(status_code=503, detail="无法读取或保存匿名盲测记录。") from exc


@router.get("")
def list_sessions() -> dict:
    with _errors():
        return service.list_sessions()


@router.get("/active")
def active_session() -> dict:
    with _errors():
        return {"active": service.active_session()}


@router.post("/start")
def start_session(request: BlindReplayStart) -> dict:
    with _errors():
        return service.start(**request.model_dump())


@router.get("/{session_id}")
def get_session(session_id: str) -> dict:
    with _errors():
        return service.get_session(session_id)


@router.delete("/{session_id}")
def delete_session(session_id: str, revision: Annotated[int, Query(ge=0)]) -> dict[str, str]:
    with _errors():
        service.delete_session(session_id, revision)
        return {"id": session_id}


@router.get("/{session_id}/report")
def replay_report(session_id: str, revision: Annotated[int | None, Query(ge=0)] = None) -> dict:
    with _errors():
        return service.report(session_id, revision)


@router.get("/{session_id}/drawing-calendar")
def drawing_calendar(session_id: str, revision: Annotated[int, Query(ge=0)]) -> dict:
    with _errors():
        return service.drawing_calendar(session_id, revision)


@router.get("/{session_id}/bars")
def visible_bars(
    session_id: str,
    interval: ReplayPeriod,
    before: str | None = None,
    through: str | None = None,
    through_phase: Phase | None = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 300,
) -> dict:
    with _errors():
        return service.bars(
            session_id,
            interval=interval,
            before=before,
            through=through,
            through_phase=through_phase,
            limit=limit,
        )


@router.get("/{session_id}/moving-averages")
def visible_moving_averages(
    session_id: str,
    start: str,
    end: str,
    periods: str = DEFAULT_MOVING_AVERAGE_PERIODS,
    interval: ReplayPeriod = "daily",
    through: str | None = None,
    through_phase: Phase | None = None,
) -> dict:
    with _errors():
        return service.moving_averages(
            session_id,
            start=start,
            end=end,
            periods=periods,
            interval=interval,
            through=through,
            through_phase=through_phase,
        )


@router.get("/{session_id}/time-sharing")
def visible_time_sharing(
    session_id: str, through: str | None = None, through_phase: Phase | None = None,
    days: Annotated[int, Query(ge=1, le=10)] = 1,
    previous: str | None = None, previous_phase: Phase | None = None, source_version: str | None = None,
) -> dict:
    with _errors():
        return service.time_sharing(
            session_id, days=days, through=through, through_phase=through_phase,
            previous=previous, previous_phase=previous_phase, source_version=source_version,
        )


@router.get("/{session_id}/range-statistics")
def visible_range_statistics(
    session_id: str,
    start: str,
    end: str,
    through: str | None = None,
) -> dict:
    with _errors():
        return service.range_statistics(
            session_id,
            start=start,
            end=end,
            through=through,
        )


@router.get("/{session_id}/order-quantities")
def order_quantities(
    session_id: str,
    revision: Annotated[int, Query(ge=0)],
    percentages: Annotated[list[OrderPercentage], Query(min_length=1, max_length=8)],
    interval: ReplayPeriod | None = None,
    for_condition: bool = False,
) -> dict:
    with _errors():
        return service.order_quantities(
            session_id,
            revision=revision,
            percentages=percentages,
            interval=interval,
            for_condition=for_condition,
        )


@router.post("/{session_id}/action")
def apply_action(session_id: str, request: ReplayAction) -> dict:
    with _errors():
        return service.apply_action(session_id, **request.service_arguments())


@router.post("/{session_id}/reveal")
def reveal(session_id: str, request: BlindReplayReveal) -> dict:
    with _errors():
        return service.reveal(session_id, **request.model_dump())


@router.post("/{session_id}/extend")
def extend(session_id: str, request: BlindReplayRevision) -> dict:
    with _errors():
        return service.extend(session_id, request.revision)
