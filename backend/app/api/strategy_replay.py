from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from app.api.blind_replay import _errors as _blind_errors
from app.services.moving_average_service import DEFAULT_MOVING_AVERAGE_PERIODS
from app.services.replay_service import Phase, ReplayStorageUnavailableError
from app.services.replay_timeline import ReplayPeriod
from app.services.strategy_replay_service import StrategyReplayService


router = APIRouter(prefix="/api/strategy-replay", tags=["strategy-replay"])
service = StrategyReplayService()


@contextmanager
def _errors() -> Iterator[None]:
    with _blind_errors():
        try:
            yield
        except ReplayStorageUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc


class StrategyBatchCreate(BaseModel):
    name: str = Field(min_length=1, max_length=60)


@router.get("/strategies")
def strategy_availability() -> dict[str, bool]:
    return service.strategy_availability()


@router.get("/batches")
def list_batches() -> dict:
    with _errors():
        return {"batches": service.list_batches()}


@router.post("/batches", status_code=201)
def create_batch(request: StrategyBatchCreate) -> dict:
    with _errors():
        return service.create_batch(request.name)


@router.delete("/batches/{batch_id}")
def delete_batch(batch_id: str) -> dict[str, str]:
    with _errors():
        service.delete_batch(batch_id)
        return {"id": batch_id}


@router.post("/batches/{batch_id}/run-v1")
def run_v1(batch_id: str) -> dict:
    with _errors():
        return service.run_v1(batch_id)


@router.get("/batches/{batch_id}/account")
def get_account(batch_id: str, include_trends: bool = True) -> dict:
    with _errors():
        return service.account(batch_id, include_trends=include_trends)


@router.get("/batches/{batch_id}/account/sessions")
def get_account_sessions(batch_id: str, session_id: Annotated[list[str], Query(min_length=1, max_length=50)]) -> dict:
    with _errors():
        return {"sessions": service.sessions(batch_id, session_id)}


@router.get("/sessions/{session_id}")
def get_session(session_id: str) -> dict:
    with _errors():
        return service.session(session_id)


@router.get("/sessions/{session_id}/report")
def get_report(session_id: str, revision: Annotated[int | None, Query(ge=0)] = None) -> dict:
    with _errors():
        return service.report(session_id, revision)


@router.get("/sessions/{session_id}/bars")
def get_bars(
    session_id: str, interval: ReplayPeriod, before: str | None = None, through: str | None = None,
    through_phase: Phase | None = None, limit: Annotated[int, Query(ge=1, le=1000)] = 300,
) -> dict:
    with _errors():
        return service.bars(
            session_id, interval=interval, before=before, through=through, through_phase=through_phase, limit=limit,
        )


@router.get("/sessions/{session_id}/moving-averages")
def get_moving_averages(
    session_id: str, start: str, end: str, periods: str = DEFAULT_MOVING_AVERAGE_PERIODS,
    interval: ReplayPeriod = "daily", through: str | None = None, through_phase: Phase | None = None,
) -> dict:
    with _errors():
        return service.moving_averages(
            session_id, start=start, end=end, periods=periods, interval=interval,
            through=through, through_phase=through_phase,
        )


@router.get("/sessions/{session_id}/range-statistics")
def get_range_statistics(session_id: str, start: str, end: str, through: str | None = None) -> dict:
    with _errors():
        return service.range_statistics(session_id, start=start, end=end, through=through)


@router.get("/sessions/{session_id}/audit")
def get_audit(session_id: str) -> dict:
    with _errors():
        return service.audit(session_id)
