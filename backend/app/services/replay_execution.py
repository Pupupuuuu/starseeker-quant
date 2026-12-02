from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from functools import partial
from typing import Literal


DEFAULT_COMMISSION_RATE = Decimal("0.0003")
_MINIMUM_COMMISSION = Decimal("5.00")
_STAMP_TAX_RATE = Decimal("0.0005")
_TRANSFER_FEE_RATE = Decimal("0.00001")
_CENT = Decimal("0.01")
_ZERO = Decimal("0.00")

Side = Literal["buy", "sell"]


@dataclass(frozen=True)
class ExecutionResult:
    side: Side
    shares: int = 0
    gross: Decimal = _ZERO
    commission: Decimal = _ZERO
    stamp_tax: Decimal = _ZERO
    transfer_fee: Decimal = _ZERO
    reason: str | None = None
    cash_shortfall: bool = False

    @property
    def fees(self) -> Decimal:
        return self.commission + self.stamp_tax + self.transfer_fee

    @property
    def filled(self) -> bool:
        return self.shares > 0

    @property
    def cash_change(self) -> Decimal:
        amount = -self.gross if self.side == "buy" else self.gross
        return amount - self.fees

    @property
    def shares_change(self) -> int:
        return self.shares if self.side == "buy" else -self.shares


def _money(value: Decimal) -> Decimal:
    return value.quantize(_CENT, rounding=ROUND_HALF_UP)


def _quantity_rules(symbol: str) -> tuple[int, int]:
    if symbol.endswith(".BJ"):
        return 100, 1
    if symbol.startswith("688") and symbol.endswith(".SH"):
        return 200, 1
    return 100, 100


def order_lot_error(symbol: str, shares: int) -> str | None:
    minimum, increment = _quantity_rules(symbol)
    if shares < minimum or (shares - minimum) % increment != 0:
        return f"该标的申报股数须从 {minimum} 股起，按 {increment} 股递增"
    return None


def _fill(side: Side, shares: int, price: Decimal, commission_rate: Decimal) -> ExecutionResult:
    gross = _money(price * shares)
    return ExecutionResult(
        side=side,
        shares=shares,
        gross=gross,
        commission=max(_MINIMUM_COMMISSION, _money(gross * commission_rate)),
        stamp_tax=_money(gross * _STAMP_TAX_RATE) if side == "sell" else _ZERO,
        transfer_fee=_money(gross * _TRANSFER_FEE_RATE),
    )


def _target_buy_quantity(
    *,
    target_percent: Decimal,
    minimum: int,
    increment: int,
    price: Decimal,
    cash: Decimal,
    shares: int,
    commission_rate: Decimal,
) -> int:
    target_ratio = target_percent / 100
    upper = (int(cash // price) - minimum) // increment
    lower = 0
    best = 0
    # 越多的股数占用越多现金，扣费后仓位也越高，按合法档位二分找上限。
    while lower <= upper:
        midpoint = (lower + upper) // 2
        quantity = minimum + midpoint * increment
        fill = _fill("buy", quantity, price, commission_rate)
        remaining_cash = cash + fill.cash_change
        holding_value = (shares + quantity) * price
        post_trade_equity = remaining_cash + holding_value
        if remaining_cash >= 0 and holding_value <= post_trade_equity * target_ratio:
            best = quantity
            lower = midpoint + 1
        else:
            upper = midpoint - 1
    return best


def execute_order(
    *,
    symbol: str,
    phase: Literal["open", "close"],
    price: Decimal,
    cash: Decimal,
    shares: int,
    sellable_shares: int,
    side: Side,
    shares_requested: int | None = None,
    target_percent: Decimal | None = None,
    sell_all: bool = False,
    commission_rate: Decimal = DEFAULT_COMMISSION_RATE,
    limit_status: Literal["up", "down"] | None = None,
) -> ExecutionResult:
    if limit_status is not None and phase == "open":
        return ExecutionResult(side, reason="开盘涨跌停，当前阶段无法买卖")
    if limit_status == "up" and side == "buy":
        return ExecutionResult(side, reason="收盘涨停，买入未成交")
    if limit_status == "down" and side == "sell":
        return ExecutionResult(side, reason="收盘跌停，卖出未成交")
    if not price.is_finite() or price <= 0:
        return ExecutionResult(side, reason="当前阶段没有可用于模拟成交的价格")
    if not commission_rate.is_finite() or not 0 <= commission_rate <= 1:
        return ExecutionResult(side, reason="佣金率须在 0% 至 100% 之间")

    minimum, increment = _quantity_rules(symbol)
    requested_modes = sum((shares_requested is not None, target_percent is not None, sell_all))
    if side == "buy":
        if sell_all or requested_modes != 1:
            return ExecutionResult(side, reason="买入时请选择股数或目标仓位")
        if target_percent is not None:
            if not target_percent.is_finite() or not 0 < target_percent <= 100:
                return ExecutionResult(side, reason="目标仓位须大于 0% 且不超过 100%")
            shares_requested = _target_buy_quantity(
                target_percent=target_percent,
                minimum=minimum,
                increment=increment,
                price=price,
                cash=cash,
                shares=shares,
                commission_rate=commission_rate,
            )
            if shares_requested == 0:
                return ExecutionResult(side, reason="目标仓位或现金不足以再买入一个申报单位")
    else:
        if target_percent is not None or requested_modes != 1:
            return ExecutionResult(side, reason="卖出时请选择股数或全部可卖股份")
        if sell_all:
            shares_requested = sellable_shares
        if shares_requested is not None and shares_requested > sellable_shares:
            return ExecutionResult(side, reason=f"可卖股份不足，当前最多可卖 {sellable_shares} 股")

    if type(shares_requested) is not int or shares_requested <= 0:
        reason = "当前没有可卖股份" if side == "sell" and sell_all else "股数须为正整数"
        return ExecutionResult(side, reason=reason)
    sells_remainder = side == "sell" and shares_requested == sellable_shares
    if not sells_remainder and (error := order_lot_error(symbol, shares_requested)):
        return ExecutionResult(side, reason=error)

    fill = _fill(side, shares_requested, price, commission_rate)
    if cash + fill.cash_change < 0:
        reason = "现金不足以支付成交金额和费用" if side == "buy" else "现金和卖出所得不足以支付成交费用"
        return ExecutionResult(side, reason=reason, cash_shortfall=True)
    return fill


def preview_order_quantities(
    *,
    symbol: str,
    phase: Literal["open", "close"],
    price: Decimal,
    cash: Decimal,
    shares: int,
    sellable_shares: int,
    commission_rate: Decimal,
    percentages: list[Decimal],
) -> dict:
    minimum, increment = _quantity_rules(symbol)
    settle = partial(
        execute_order, symbol=symbol, phase=phase, price=price, cash=cash,
        shares=shares, sellable_shares=sellable_shares, commission_rate=commission_rate,
    )
    max_buy = settle(side="buy", target_percent=Decimal(100)).shares
    quantities = []
    for percent in percentages:
        buy = max_buy if percent == 100 else settle(side="buy", target_percent=percent).shares
        sell = 0
        if percent == 100:
            # 全部卖出时可一次卖掉低于最小申报单位的余股。
            sell = settle(side="sell", sell_all=True).shares
        else:
            upper = int(sellable_shares * percent / 100)
            if upper >= minimum:
                requested = minimum + (upper - minimum) // increment * increment
                sell = settle(side="sell", shares_requested=requested).shares
        quantities.append({"percent": float(percent), "buy": buy, "sell": sell})
    return {
        "minimum": minimum,
        "increment": increment,
        "max_buy": max_buy,
        "sellable_shares": sellable_shares,
        "quantities": quantities,
    }
