from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date
from decimal import Decimal
from typing import Annotated, Self

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field, model_validator

from app.services.detail_service import DetailDataUnavailableError, DetailSnapshotChangedError
from app.services.intraday_service import IntradayDataUnavailableError, IntradaySourceChangedError
from app.services.moving_average_service import DEFAULT_MOVING_AVERAGE_PERIODS
from app.services.replay_conditions import (
    ConditionalOrderTerms, ConditionDirection, ConditionKind, ConditionValidity, fixed_trigger_price,
)
from app.services.replay_execution import DEFAULT_COMMISSION_RATE, Side
from app.services.replay_service import (
    Action, Phase, ReplayConflictError, ReplayNotFoundError, ReplayService, ReplayStorageUnavailableError,
)
from app.services.replay_timeline import ReplayPeriod


router = APIRouter(prefix="/api/replay", tags=["replay"])
service = ReplayService()


class ReplayStart(BaseModel):
    start_date: date | None = None
    initial_cash: Decimal = Field(gt=0, max_digits=15, decimal_places=2)
    commission_rate: Decimal = Field(default=DEFAULT_COMMISSION_RATE, ge=0, le=1)
    active_id: str | None = None
    revision: int | None = Field(default=None, ge=0)


class ReplayConditionalOrder(BaseModel):
    side: Side = "sell"
    kind: ConditionKind = "trailing"
    activation_price: Decimal | None = Field(default=None, gt=0, max_digits=15, decimal_places=4)
    pullback: Decimal | None = Field(default=None, gt=0, max_digits=15, decimal_places=4)
    stop_price: Decimal | None = Field(default=None, gt=0, max_digits=15, decimal_places=4)
    reference_price: Decimal | None = Field(default=None, gt=0, max_digits=15, decimal_places=4)
    price_offset: Decimal | None = Field(default=None, gt=0, max_digits=15, decimal_places=4)
    direction: ConditionDirection | None = None
    shares: int | None = Field(default=None, gt=0, le=2**53 - 1, strict=True)
    validity: ConditionValidity

    @model_validator(mode="after")
    def validate_prices(self) -> Self:
        if self.side == "buy" and self.shares is None:
            raise ValueError("条件买入需要填写股数。")
        if self.kind == "fixed":
            if self.reference_price is None or any(
                value is not None for value in (self.activation_price, self.pullback, self.stop_price)
            ):
                raise ValueError("定价条件单需要填写指定价或基准价。")
            if (self.price_offset is None) != (self.direction is None):
                raise ValueError("设置波动幅度时须选择向上或向下触发。")
            if fixed_trigger_price(self.reference_price, self.price_offset, self.direction) <= 0:
                raise ValueError("触发价须大于 0 元。")
            return self
        if self.reference_price is not None or self.price_offset is not None:
            raise ValueError("只有定价条件单使用固定基准和固定价差。")
        if self.kind == "trailing":
            if self.activation_price is None or self.pullback is None or self.stop_price is not None:
                raise ValueError("反弹或回落条件单需要启动价和波动幅度。")
        elif self.stop_price is None or any(
            value is not None for value in (self.activation_price, self.pullback, self.direction)
        ):
            raise ValueError("跌至指定价需要填写触发价。")
        return self


class ReplayAction(BaseModel):
    revision: int = Field(ge=0)
    action: Action
    steps: int = Field(default=1, ge=1, strict=True)
    interval: ReplayPeriod | None = None
    shares: int | None = Field(default=None, gt=0, le=2**53 - 1, strict=True)
    target_percent: Decimal | None = Field(default=None, gt=0, le=100)
    sell_all: bool = False
    condition: ReplayConditionalOrder | None = None
    condition_id: str | None = Field(default=None, min_length=1, max_length=80)

    @model_validator(mode="after")
    def validate_parameters(self) -> Self:
        if self.action != "advance" and "steps" in self.model_fields_set:
            raise ValueError("只有推进操作可填写步幅。")
        quantity_set = self.shares is not None
        target_set = self.target_percent is not None
        if self.action == "buy" and (self.sell_all or quantity_set == target_set):
            raise ValueError("买入请选择股数或目标仓位。")
        if self.action == "sell" and (target_set or quantity_set == self.sell_all):
            raise ValueError("卖出请选择股数或全部可卖股份。")
        if self.action not in ("buy", "sell") and (quantity_set or target_set or self.sell_all):
            raise ValueError("当前操作无需填写股数或仓位。")
        if (self.action == "set_condition") != (self.condition is not None):
            raise ValueError("只有设置条件单时需要填写条件参数。")
        if self.condition_id is not None and self.action != "cancel_condition":
            raise ValueError("只有撤销条件单时需要填写订单编号。")
        return self

    def service_arguments(self) -> dict:
        condition = ConditionalOrderTerms(**self.condition.model_dump()) if self.condition is not None else None
        return {**self.model_dump(exclude={"condition"}), "condition": condition}


OrderPercentage = Annotated[Decimal, Field(ge=Decimal("0.01"), le=100, decimal_places=2)]


@contextmanager
def _errors() -> Iterator[None]:
    try:
        yield
    except ReplayNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except DetailSnapshotChangedError as exc:
        raise HTTPException(status_code=409, detail="这局使用的日线数据已更新。可提前结束或重新开始盲测。") from exc
    except (ReplayConflictError, IntradaySourceChangedError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (DetailDataUnavailableError, ReplayStorageUnavailableError, IntradayDataUnavailableError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/{symbol}")
def list_sessions(symbol: str) -> dict:
    with _errors():
        return service.list_sessions(symbol)


@router.post("/{symbol}/start")
def start_session(symbol: str, request: ReplayStart) -> dict:
    with _errors():
        return service.start(symbol, **request.model_dump())


@router.get("/{symbol}/{session_id}/report")
def replay_report(symbol: str, session_id: str, revision: Annotated[int | None, Query(ge=0)] = None) -> dict:
    with _errors():
        return service.report(symbol, session_id, revision)


@router.get("/{symbol}/{session_id}/daily")
def visible_daily(
    symbol: str,
    session_id: str,
    before: date | None = None,
    through: date | None = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 300,
) -> dict:
    with _errors():
        return service.daily(symbol, session_id, before=before, through=through, limit=limit)


@router.get("/{symbol}/{session_id}/moving-averages")
def visible_moving_averages(
    symbol: str, session_id: str, start: str, end: str, periods: str = DEFAULT_MOVING_AVERAGE_PERIODS,
    interval: ReplayPeriod | None = None, through: str | None = None, through_phase: Phase | None = None,
) -> dict:
    with _errors():
        if interval is None:
            return service.moving_averages(
                symbol, session_id, start=date.fromisoformat(str(start)), end=date.fromisoformat(str(end)), periods=periods,
            )
        return service.timeline_moving_averages(
            symbol, session_id, interval=interval, start=start, end=end, periods=periods,
            through=through, through_phase=through_phase,
        )


@router.get("/{symbol}/{session_id}/bars")
def visible_bars(
    symbol: str, session_id: str, interval: ReplayPeriod, before: str | None = None,
    through: str | None = None, through_phase: Phase | None = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 300,
) -> dict:
    with _errors():
        return service.bars(symbol, session_id, interval=interval, before=before, through=through,
                            through_phase=through_phase, limit=limit)


@router.get("/{symbol}/{session_id}/range-statistics")
def visible_range_statistics(
    symbol: str, session_id: str, start: date, end: date, through: date | None = None,
) -> dict:
    with _errors():
        return service.range_statistics(symbol, session_id, start=start, end=end, through=through)


@router.get("/{symbol}/{session_id}/time-sharing")
def visible_time_sharing(
    symbol: str, session_id: str, through: str | None = None, through_phase: Phase | None = None,
    days: Annotated[int, Query(ge=1, le=10)] = 1,
    previous: str | None = None, previous_phase: Phase | None = None, source_version: str | None = None,
) -> dict:
    with _errors():
        return service.time_sharing(
            symbol, session_id, days=days, through=through, through_phase=through_phase,
            previous=previous, previous_phase=previous_phase, source_version=source_version,
        )


@router.get("/{symbol}/{session_id}/order-quantities")
def order_quantities(
    symbol: str,
    session_id: str,
    revision: Annotated[int, Query(ge=0)],
    percentages: Annotated[list[OrderPercentage], Query(min_length=1, max_length=8)],
    interval: ReplayPeriod | None = None,
    for_condition: bool = False,
) -> dict:
    with _errors():
        return service.order_quantities(symbol, session_id, revision=revision, percentages=percentages, interval=interval,
                                        for_condition=for_condition)


@router.post("/{symbol}/{session_id}/action")
def apply_action(symbol: str, session_id: str, request: ReplayAction) -> dict:
    with _errors():
        return service.apply_action(symbol, session_id, **request.service_arguments())
