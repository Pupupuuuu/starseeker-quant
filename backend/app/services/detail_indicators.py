from __future__ import annotations

from collections.abc import Iterator, Sequence
from itertools import pairwise
from typing import Any


def _sma(values: Sequence[float], window: int) -> list[float | None]:
    result: list[float | None] = []
    for index in range(len(values)):
        result.append(None if index + 1 < window else sum(values[index - window + 1 : index + 1]) / window)
    return result


def _ema(values: Sequence[float], span: int) -> list[float]:
    alpha = 2 / (span + 1)
    result: list[float] = []
    previous: float | None = None
    for value in values:
        previous = value if previous is None else alpha * value + (1 - alpha) * previous
        result.append(previous)
    return result


def _rsi(values: Sequence[float], period: int) -> list[float | None]:
    """使用 Wilder 平滑，种子从完整历史的前 period 个变化建立。"""
    result: list[float | None] = [None] * len(values)
    if len(values) <= period:
        return result
    gains = [0.0]
    losses = [0.0]
    for previous, current in pairwise(values):
        change = current - previous
        gains.append(max(change, 0.0))
        losses.append(max(-change, 0.0))
    average_gain = sum(gains[1 : period + 1]) / period
    average_loss = sum(losses[1 : period + 1]) / period

    def rsi_value() -> float:
        if average_loss == 0:
            return 100.0 if average_gain > 0 else 50.0
        relative_strength = average_gain / average_loss
        return 100 - (100 / (1 + relative_strength))

    result[period] = rsi_value()
    for index in range(period + 1, len(values)):
        average_gain = ((average_gain * (period - 1)) + gains[index]) / period
        average_loss = ((average_loss * (period - 1)) + losses[index]) / period
        result[index] = rsi_value()
    return result


def _kdj(
    highs: Sequence[float], lows: Sequence[float], closes: Sequence[float], period: int = 9,
) -> tuple[list[float | None], list[float | None], list[float | None]]:
    """计算 KDJ(9,3,3)，完整历史的 K/D 种子保持为 50。"""
    k_values: list[float | None] = [None] * len(closes)
    d_values: list[float | None] = [None] * len(closes)
    j_values: list[float | None] = [None] * len(closes)
    k_previous = 50.0
    d_previous = 50.0
    for index in range(period - 1, len(closes)):
        highest = max(highs[index - period + 1 : index + 1])
        lowest = min(lows[index - period + 1 : index + 1])
        rsv = 50.0 if highest == lowest else (closes[index] - lowest) / (highest - lowest) * 100
        k_current = (2 * k_previous + rsv) / 3
        d_current = (2 * d_previous + k_current) / 3
        k_values[index] = k_current
        d_values[index] = d_current
        j_values[index] = 3 * k_current - 2 * d_current
        k_previous = k_current
        d_previous = d_current
    return k_values, d_values, j_values


def price_indicator_columns(
    highs: Sequence[float], lows: Sequence[float], closes: Sequence[float],
) -> Iterator[tuple[str, Sequence[float | None]]]:
    """按时间顺序计算 MACD、RSI 和 KDJ。"""
    ema12 = _ema(closes, 12)
    ema26 = _ema(closes, 26)
    dif = [fast - slow for fast, slow in zip(ema12, ema26, strict=True)]
    del ema12, ema26
    dea = _ema(dif, 9)
    yield "macd_dif", dif
    yield "macd_dea", dea
    yield "macd_hist", [(current - previous) * 2 for current, previous in zip(dif, dea, strict=True)]
    del dif, dea
    for period in (6, 14, 24):
        yield f"rsi_{period}", _rsi(closes, period)
    yield from zip(("kdj_k", "kdj_d", "kdj_j"), _kdj(highs, lows, closes), strict=True)


def detail_indicator_columns(
    highs: Sequence[float], lows: Sequence[float], closes: Sequence[float], volumes: Sequence[float],
) -> Iterator[tuple[str, Sequence[float | None]]]:
    """副图指标从完整单股历史起点递推，按列返回以便分页复用。"""
    yield "volume_ma5_shares", _sma(volumes, 5)
    yield "volume_ma10_shares", _sma(volumes, 10)
    yield from price_indicator_columns(highs, lows, closes)


def add_detail_indicators(rows: list[dict[str, Any]]) -> None:
    indicators = dict(detail_indicator_columns(
        [row["high"] for row in rows], [row["low"] for row in rows],
        [row["close"] for row in rows], [row["volume_shares"] for row in rows],
    ))
    for index, row in enumerate(rows):
        row.update({key: values[index] for key, values in indicators.items()})
