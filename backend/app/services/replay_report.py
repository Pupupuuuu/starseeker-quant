from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from app.services.replay_execution import ExecutionResult
from app.services.replay_timeline import ReplayPhase, event_key


def _decimal(value: int | float) -> Decimal:
    return Decimal(str(value))


def _money(value: Decimal) -> Decimal:
    return value.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


@dataclass(frozen=True)
class _Fill:
    index: int
    timestamp: str
    phase: ReplayPhase
    price: Decimal
    execution: ExecutionResult


def _fills(orders: list[dict[str, Any]]) -> list[_Fill]:
    fills = []
    for index, order in enumerate(orders):
        if order["status"] != "filled":
            continue
        phase = order["phase"]
        fallback_time = "09:30:00" if phase == "open" else "15:00:00"
        fills.append(_Fill(
            index, order.get("timestamp") or f"{order['date']}T{fallback_time}", phase, _decimal(order["price"]),
            ExecutionResult(
                side=order["action"], shares=order["shares"], gross=_decimal(order["gross"]),
                commission=_decimal(order["commission"]), stamp_tax=_decimal(order["stamp_duty"]),
                transfer_fee=_decimal(order["transfer_fee"]),
            ),
        ))
    return fills


@dataclass
class _TradeRound:
    start: str
    start_price: Decimal
    order_indices: list[int] = field(default_factory=list)
    fees: Decimal = Decimal(0)
    cash_change: Decimal = Decimal(0)
    buy_cost: Decimal = Decimal(0)

    def summary(self, through: str, remaining: int, price: Decimal) -> dict[str, Any]:
        pnl = _money(self.cash_change + remaining * price)
        return {
            "start": self.start,
            "end": through,
            "calendar_days": (date.fromisoformat(through[:10]) - date.fromisoformat(self.start[:10])).days,
            "remaining_shares": remaining,
            "order_indices": self.order_indices,
            "fees": float(self.fees),
            "pnl": float(pnl),
            "return_percent": float(pnl / self.buy_cost * 100),
            "market_return": float((price / self.start_price - 1) * 100),
        }


def _trades(fills: list[_Fill], end: str, price: Decimal) -> dict[str, Any]:
    shares = 0
    cost = Decimal(0)
    realized = Decimal(0)
    total_fees = Decimal(0)
    rounds = []
    round_ = None
    for fill in fills:
        if round_ is None:
            round_ = _TradeRound(fill.timestamp, fill.price)
        execution = fill.execution
        round_.order_indices.append(fill.index)
        round_.cash_change += execution.cash_change
        round_.fees += execution.fees
        total_fees += execution.fees
        if execution.side == "buy":
            cost -= execution.cash_change
            round_.buy_cost -= execution.cash_change
        else:
            # 分批卖出按卖出前的加权平均成本结转。
            sold_cost = _money(cost * execution.shares / shares)
            cost -= sold_cost
            realized += execution.cash_change - sold_cost
        shares += execution.shares_change
        if shares == 0:
            rounds.append(round_.summary(fill.timestamp, 0, fill.price))
            round_ = None

    wins = [round_["pnl"] for round_ in rounds if round_["pnl"] > 0]
    losses = [round_["pnl"] for round_ in rounds if round_["pnl"] < 0]
    return {
        "rounds": rounds,
        "open_round": round_.summary(end, shares, price) if round_ is not None else None,
        "wins": len(wins),
        "losses": len(losses),
        "ties": len(rounds) - len(wins) - len(losses),
        "win_rate": len(wins) / len(rounds) * 100 if rounds else None,
        "payoff_ratio": (sum(wins) / len(wins)) / (-sum(losses) / len(losses)) if wins and losses else None,
        "total_fees": float(total_fees),
        "realized_pnl": float(realized),
        "unrealized_pnl": float(_money(shares * price) - cost),
    }


def _market(
    fills: list[_Fill], initial_cash: Decimal, start: str, end: str, phase: ReplayPhase, price: Decimal,
    opening: Decimal, rows: tuple[dict[str, Any], ...], partial_range: tuple[float, float] | None,
) -> dict[str, Any]:
    seed = {"timestamp": start, "kind": "start", "equity": float(initial_cash), "price": float(opening),
            "account_return": 0.0, "market_return": 0.0, "position_percent": 0.0, "order_indices": []}
    points = [seed]
    samples = [(f"{row['date']}T15:00:00", "close", _decimal(row["close"])) for row in rows]
    if samples and samples[-1][:2] == (end, phase):
        samples.pop()
    samples.append((end, phase, price))
    cash, shares, fill_index = initial_cash, 0, 0
    peak, peak_index, drawdown = initial_cash, 0, Decimal(0)
    drawdown_range = None
    for sample_index, (timestamp, sample_phase, mark) in enumerate(samples, 1):
        previous_fill = fill_index
        while fill_index < len(fills):
            fill = fills[fill_index]
            if event_key(fill.timestamp, fill.phase) > event_key(timestamp, sample_phase):
                break
            cash += fill.execution.cash_change
            shares += fill.execution.shares_change
            fill_index += 1
        position = shares * mark
        equity = _money(cash + position)
        if equity > peak:
            peak, peak_index = equity, sample_index
        decline = (peak - equity) / peak
        if decline > drawdown:
            drawdown = decline
            drawdown_range = {"peak": peak_index, "trough": sample_index}
        points.append({
            "timestamp": timestamp, "kind": "end" if sample_index == len(samples) else "close",
            "equity": float(equity), "price": float(mark),
            "account_return": float((equity / initial_cash - 1) * 100),
            "market_return": float((mark / opening - 1) * 100),
            "position_percent": float(position / equity * 100) if equity else 0.0,
            "order_indices": [fill.index for fill in fills[previous_fill:fill_index]],
        })

    amplitude = None
    if partial_range is not None:
        low, high = partial_range
        low = min(low, min((row["low"] for row in rows), default=low))
        high = max(high, max((row["high"] for row in rows), default=high))
        amplitude = float((_decimal(high) - _decimal(low)) / opening * 100)
    return {
        "points": points,
        "market_return": points[-1]["market_return"],
        "amplitude_percent": amplitude,
        "max_drawdown": float(drawdown * 100),
        "drawdown_range": drawdown_range,
    }


def build_replay_report(
    orders: list[dict[str, Any]], initial_cash: Decimal, start_date: str, end: str, phase: str, price: Decimal,
    *, opening: float | None, rows: tuple[dict[str, Any], ...] = (),
    partial_range: tuple[float, float] | None = None, market_message: str | None = None,
) -> dict[str, Any]:
    fills = _fills(orders)
    market = None
    if phase in ("open", "close") and opening is not None and opening > 0:
        market = _market(
            fills, initial_cash, f"{start_date}T09:30:00", end, phase, price, _decimal(opening), rows, partial_range,
        )
    return {**_trades(fills, end, price), "market": market, "market_message": market_message}
