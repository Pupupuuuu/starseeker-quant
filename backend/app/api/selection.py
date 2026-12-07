from __future__ import annotations

from datetime import date
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.services.selection_service import (
    BUILTIN_CONDITIONS,
    SelectionDataUnavailableError,
    SelectionDefinitionStorageError,
    condition_catalog,
    selection_service,
)


router = APIRouter(prefix="/api/selection", tags=["selection"])


class CustomConditionRequest(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    code: str = Field(min_length=1, max_length=16_000)


class ConditionSelection(BaseModel):
    condition_id: str = Field(min_length=1, max_length=100)
    period: Literal["daily", "weekly", "monthly"] = "daily"
    fast_window: int = Field(default=5, ge=2, le=60)
    slow_window: int = Field(default=20, ge=3, le=240)


class SelectionScanRequest(BaseModel):
    start_date: date
    end_date: date
    start_conditions: list[ConditionSelection] = Field(min_length=1, max_length=12)
    end_conditions: list[ConditionSelection] = Field(default_factory=list, max_length=12)
    duration_bars: int | None = Field(default=None, ge=1, le=120)
    duration_period: Literal["daily", "weekly", "monthly"] = "daily"


@router.get("/conditions")
def list_conditions() -> dict:
    try:
        return condition_catalog(selection_service.list_custom_conditions())
    except SelectionDefinitionStorageError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.post("/conditions", status_code=201)
def create_condition(request: CustomConditionRequest) -> dict:
    try:
        item = selection_service.create_custom_condition(name=request.name, code=request.code)
        return {"item": item}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except SelectionDefinitionStorageError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.put("/conditions/{condition_id}")
def update_condition(condition_id: str, request: CustomConditionRequest) -> dict:
    try:
        item = selection_service.update_custom_condition(
            condition_id, name=request.name, code=request.code,
        )
        return {"item": item}
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except SelectionDefinitionStorageError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.delete("/conditions/{condition_id}", status_code=204)
def delete_condition(condition_id: str) -> None:
    if condition_id in {item["id"] for item in BUILTIN_CONDITIONS}:
        raise HTTPException(status_code=400, detail="固定条件不能删除")
    try:
        selection_service.delete_custom_condition(condition_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except SelectionDefinitionStorageError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.post("/scan")
def scan(request: SelectionScanRequest) -> dict:
    try:
        return selection_service.scan(**request.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except SelectionDataUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except SelectionDefinitionStorageError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
