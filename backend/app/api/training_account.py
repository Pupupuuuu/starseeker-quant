from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter
from pydantic import BaseModel, Field

from app.api.blind_replay import _errors, service as blind_replay_service
from app.services.replay_timeline import ReplayPeriod
from app.services.training_account_service import TrainingAccountService


router = APIRouter(prefix="/api/training-account", tags=["training-account"])
service = TrainingAccountService(blind_replay_service)


class TrainingAccountNote(BaseModel):
    session_id: str
    period: ReplayPeriod
    date: str
    order_index: Annotated[int, Field(ge=0, strict=True)] | None
    tag: str = Field(max_length=32)
    text: str = Field(max_length=1000)


@router.get("")
def get_account() -> dict:
    with _errors():
        return service.account()


@router.post("/notes")
def add_note(request: TrainingAccountNote) -> dict:
    with _errors():
        return service.add_note(**request.model_dump())
