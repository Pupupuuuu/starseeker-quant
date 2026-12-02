from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from typing import Literal

from app.services.replay_execution import Side
from app.services.replay_timeline import ReplayEvent, event_key


ConditionValidity = Literal["today", "next_day", "session"]
ConditionStatus = Literal["waiting", "tracking", "filled", "cancelled", "expired", "rejected"]
ConditionKind = Literal["fixed", "trailing", "stop"]
ConditionDirection = Literal["up", "down"]


def fixed_trigger_price(reference: Decimal, offset: Decimal | None, direction: ConditionDirection | None) -> Decimal:
    if offset is None:
        return reference
    return reference + offset if direction == "up" else reference - offset


def _bar_touches(
    level: Decimal, opening: Decimal | None, low: Decimal, high: Decimal, *, separate_open: bool,
) -> bool:
    # 已处理的开盘报价不能再次作为盘中触价的唯一证据。
    return opening is not None and low <= level <= high and (
        level != opening or separate_open or low < level < high
    )


@dataclass(frozen=True)
class ConditionalOrderTerms:
    activation_price: Decimal | None
    pullback: Decimal | None
    shares: int | None
    validity: ConditionValidity
    kind: ConditionKind = "trailing"
    stop_price: Decimal | None = None
    side: Side = "sell"
    reference_price: Decimal | None = None
    price_offset: Decimal | None = None
    direction: ConditionDirection | None = None


@dataclass
class ConditionalOrder:
    activation_price: str | None
    pullback: str | None
    shares: int | None
    validity: ConditionValidity
    submitted_at: str
    submitted_phase: Literal["open", "close"]
    next_day_index: int
    id: str
    kind: ConditionKind = "trailing"
    stop_price: str | None = None
    side: Side = "sell"
    peak: str | None = None
    trough: str | None = None
    status: ConditionStatus = "waiting"
    notice: Literal["unconfirmed", "insufficient_shares", "insufficient_cash"] | None = None
    closed_at: str | None = None
    closed_phase: Literal["open", "close"] | None = None
    reference_price: str | None = None
    price_offset: str | None = None
    direction: ConditionDirection | None = None
    reference_touched_at: str | None = None

    @property
    def pending(self) -> bool:
        return self.status in ("waiting", "tracking")

    @property
    def rebounds(self) -> bool:
        direction = self.direction or ("up" if self.side == "buy" else "down")
        return self.kind == "trailing" and direction == "up"

    @property
    def trigger_price(self) -> Decimal | None:
        if self.reference_price is not None:
            offset = Decimal(self.price_offset) if self.price_offset is not None else None
            return fixed_trigger_price(Decimal(self.reference_price), offset, self.direction)
        if self.stop_price is not None:
            return Decimal(self.stop_price)
        if self.peak is not None and self.pullback is not None:
            trigger = Decimal(self.peak) - Decimal(self.pullback)
            return trigger if self.direction is None or trigger > 0 else None
        if self.trough is not None and self.pullback is not None:
            return Decimal(self.trough) + Decimal(self.pullback)
        return None

    @property
    def valid_day_index(self) -> int | None:
        return None if self.validity == "session" else self.next_day_index - int(self.validity == "today")

    def close(self, status: ConditionStatus, timestamp: str, phase: Literal["open", "close"]) -> None:
        self.status = status
        self.closed_at = timestamp
        self.closed_phase = phase

    def public(self) -> dict:
        trigger = self.trigger_price
        return {
            "id": self.id,
            "kind": self.kind,
            "side": self.side,
            "activation_price": None if self.activation_price is None else float(self.activation_price),
            "pullback": None if self.pullback is None else float(self.pullback),
            "reference_price": None if self.reference_price is None else float(self.reference_price),
            "price_offset": None if self.price_offset is None else float(self.price_offset),
            "direction": self.direction,
            "shares": self.shares,
            "validity": self.validity,
            "peak": None if self.peak is None else float(self.peak),
            "trough": None if self.trough is None else float(self.trough),
            "trigger_price": None if trigger is None else float(trigger),
            "status": self.status,
            "notice": self.notice,
            "submitted_at": self.submitted_at,
            "submitted_phase": self.submitted_phase,
            "closed_at": self.closed_at,
            "closed_phase": self.closed_phase,
        }

    def evaluate(
        self, event: ReplayEvent, opening: ReplayEvent | None, *, minute: bool, sellable_shares: int,
    ) -> ConditionalFill | None:
        submitted = event_key(self.submitted_at, self.submitted_phase)
        if event.key <= submitted:
            return None

        price = Decimal(str(event.price))
        # 只有提交后完整经过的 K 线，其高低点才属于订单有效区间。
        opened_at_price = None
        separate_bar_open = False
        high, low = price, price
        if opening is not None and submitted <= opening.key:
            # 首分钟真实开价可能与开盘快照跳价，不能把快照拼进 K 线区间。
            bar_open = event.bar_open if event.bar_open is not None else opening.price
            opened_at_price = Decimal(str(bar_open))
            separate_bar_open = bar_open != opening.price
            high = max(high, opened_at_price, Decimal(str(event.high)) if event.high is not None else price)
            low = min(low, opened_at_price, Decimal(str(event.low)) if event.low is not None else price)
        if self.kind == "trailing" and self.activation_price is not None:
            self._update_trailing(
                Decimal(self.activation_price), event, price, opened_at_price, high, low,
                separate_bar_open=separate_bar_open,
            )
        trigger = self.trigger_price
        if trigger is None:
            return None

        if self.kind == "fixed":
            fill = self._fixed_fill(
                event, price, trigger, opened_at_price, high, low, minute, separate_bar_open=separate_bar_open,
            )
        else:
            fill = self._trailing_or_stop_fill(event, price, trigger, opened_at_price, high, low, minute)
        if fill is not None:
            if self.side == "sell" and sellable_shares < (self.shares or 1):
                self.notice = "insufficient_shares"
                return None
            self.notice = None
        return fill

    def _update_trailing(
        self, activation: Decimal, event: ReplayEvent, price: Decimal,
        opening_price: Decimal | None, high: Decimal, low: Decimal, *, separate_bar_open: bool,
    ) -> None:
        rebound = self.rebounds
        if self.direction is None:
            # 兼容旧版按买卖方向启动的跟踪单。
            if (rebound and low > activation) or (not rebound and high < activation):
                return
        elif self.reference_touched_at is None:
            if price != activation and not _bar_touches(
                activation, opening_price, low, high, separate_open=separate_bar_open,
            ):
                return
            self.reference_touched_at = event.timestamp
            sign = -1 if rebound else 1
            starts_before_activation = opening_price is not None and (
                (opening_price - activation) * sign < 0 or (separate_bar_open and opening_price == activation)
            )
            if not starts_before_activation:
                # 无法确认极值是否在启动之后时，只使用启动价及随后已知的收价。
                low, high = min(activation, price), max(activation, price)

        if rebound and (self.trough is None or low < Decimal(self.trough)):
            self.trough = str(low)
            self.notice = None
        elif not rebound and (self.peak is None or high > Decimal(self.peak)):
            self.peak = str(high)
            self.notice = None
        self.status = "tracking"

    def _fixed_fill(
        self, event: ReplayEvent, price: Decimal, trigger: Decimal,
        opening_price: Decimal | None, high: Decimal, low: Decimal, minute: bool, *, separate_bar_open: bool,
    ) -> ConditionalFill | None:
        trigger_touched = price == trigger or _bar_touches(
            trigger, opening_price, low, high, separate_open=separate_bar_open,
        )
        if self.price_offset is not None and self.reference_price is not None and self.reference_touched_at is None:
            reference = Decimal(self.reference_price)
            if price != reference and not _bar_touches(
                reference, opening_price, low, high, separate_open=separate_bar_open,
            ):
                return None
            self.reference_touched_at = event.timestamp
            self.status = "tracking"
            if trigger_touched:
                # 首次在同根 K 线触及两条线时，用开价或收价确认先观察、后触发。
                sign = 1 if self.direction == "up" else -1
                starts_before_reference = opening_price is not None and (
                    (opening_price - reference) * sign < 0 or (separate_bar_open and opening_price == reference)
                )
                ends_at_or_beyond_trigger = (price - trigger) * sign >= 0
                if not (starts_before_reference or ends_at_or_beyond_trigger):
                    self.notice = "unconfirmed"
                    return None
        if not trigger_touched:
            return None
        if price == trigger:
            source = "minute" if minute else "daily_open" if event.phase == "open" else "daily_close"
        else:
            source = "minute_estimate" if minute else "daily_estimate"
        return ConditionalFill(event, trigger, source)

    def _trailing_or_stop_fill(
        self, event: ReplayEvent, price: Decimal, trigger: Decimal,
        opening_price: Decimal | None, high: Decimal, low: Decimal, minute: bool,
    ) -> ConditionalFill | None:
        rebound = self.rebounds
        confirmed = price >= trigger if rebound else price <= trigger
        crossed_inside_bar = self.kind == "stop" and opening_price is not None and low <= trigger < opening_price
        if confirmed or crossed_inside_bar:
            if crossed_inside_bar:
                return ConditionalFill(event, trigger, "minute_estimate" if minute else "daily_estimate")
            if minute:
                return ConditionalFill(event, price, "minute")
            if event.phase == "open":
                return ConditionalFill(event, price, "daily_open")
            if self.kind == "stop":
                return ConditionalFill(event, price, "daily_close")
            return ConditionalFill(event, trigger, "daily_estimate")
        touched = high >= trigger if rebound else low <= trigger
        if self.kind == "trailing" and not minute and opening_price is not None and touched and self.notice is None:
            self.notice = "unconfirmed"
        return None


@dataclass(frozen=True)
class ConditionalFill:
    event: ReplayEvent
    price: Decimal
    source: Literal["minute", "minute_estimate", "daily_open", "daily_close", "daily_estimate"]
