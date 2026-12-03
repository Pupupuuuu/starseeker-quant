from __future__ import annotations

import json
import sqlite3
from bisect import bisect_left
from dataclasses import dataclass, replace
from decimal import ROUND_HALF_UP
from math import fsum
from statistics import fmean
from typing import Any
from uuid import uuid4

from app.core.config import market_data_path, market_library_scope
from app.services.blind_replay_service import BlindCalendar, BlindReplayService
from app.services.detail_service import DetailDataUnavailableError, DetailSnapshotChangedError, _instrument_names
from app.services.intraday_service import IntradayDataUnavailableError, IntradaySourceChangedError
from app.services.market_source import daily_source
from app.services.replay_service import (
    _CENT, ReplayConflictError, ReplayState, _build_report, _order_records,
)
from app.services.replay_timeline import ReplayPeriod, event_key


_SUMMARY_FORMAT_VERSION = 1
_TREND_POINT_LIMIT = 48


@dataclass
class _AccountRound:
    state: ReplayState
    calendar: BlindCalendar
    cached: dict[str, Any] | None
    fills: list[dict[str, Any]]


class TrainingAccountService:
    def __init__(self, blind_replay: BlindReplayService | None = None) -> None:
        self._blind = blind_replay if blind_replay is not None else BlindReplayService()

    def account(self, *, include_trends: bool = True) -> dict[str, Any]:
        with self._blind._connect() as connection:
            source, rounds = self._read_rounds(connection, include_trends=include_trends)
            notes = _read_notes(connection, {item.state.id: item.calendar for item in rounds})
        return {"sessions": self._summaries(source, rounds, include_trends=include_trends), "notes": notes}

    def sessions(self, session_ids: list[str]) -> list[dict[str, Any]]:
        requested = list(dict.fromkeys(session_ids))
        if not requested:
            return []
        with self._blind._connect() as connection:
            source, rounds = self._read_rounds(connection, include_trends=True, ended_ids=requested)
        by_id = {item.state.id: item for item in rounds}
        ordered = [by_id[session_id] for session_id in requested if session_id in by_id]
        return self._summaries(source, ordered, include_trends=True)

    def _read_rounds(
        self, connection: sqlite3.Connection, *, include_trends: bool, ended_ids: list[str] | None = None,
    ) -> tuple[str | None, list[_AccountRound]]:
        states = list(self._blind._rounds(connection, ended_ids=ended_ids))
        source = _market_source_key() if any(
            state.status != "active" and state.row_index >= calendar.first for state, calendar in states
        ) else None
        rounds = []
        for state, calendar in states:
            cached = None
            if source is not None and state.status != "active":
                row = connection.execute("""
                    SELECT statistics, CASE WHEN ? THEN trend END FROM training_account_summaries
                    WHERE session_id = ? AND revision = ? AND source_key = ?
                """, (include_trends, state.id, state.revision, source)).fetchone()
                if row:
                    cached = {**json.loads(row[0]), "trend": json.loads(row[1]) if include_trends else None}
            fills = [] if cached is not None else [
                order for order in _order_records(connection, state.id) if order["status"] == "filled"
            ]
            rounds.append(_AccountRound(state, calendar, cached, fills))
        return source, rounds

    def _summaries(
        self, source: str | None, rounds: list[_AccountRound], *, include_trends: bool,
    ) -> list[dict[str, Any]]:
        # 行情读取和报告重建在 SQLite 事务结束后执行。
        try:
            names = _instrument_names() if rounds else {}
        except DetailDataUnavailableError:
            names = {}
        sessions = []
        pending = []
        for item in rounds:
            state = item.state
            summary = item.cached
            if summary is None:
                summary = self._session_summary(state, item.calendar, item.fills)
                # 盘中结束的报告依赖当日分钟线；收盘或首个开盘仅依赖固定日线和成交。
                if source is not None and summary["trend"] is not None and (
                    state.last_closed_index == state.row_index or state.clock[11:16] == "09:30"
                ):
                    stats = {k: v for k, v in summary.items() if k != "trend"}
                    pending.append((state.revision, source, json.dumps(stats), json.dumps(summary["trend"]),
                                    state.id, state.revision))
            sessions.append({
                **summary, "trend": summary["trend"] if include_trends else None,
                "identity": {"symbol": state.symbol, "name": names.get(state.symbol)} if state.status != "active" else None,
            })
        if pending:
            with self._blind._connect(write=True) as connection:
                # 读取行情期间场次可能已被删除或更新。只为仍存在的同版记录写入。
                connection.executemany("""
                    INSERT INTO training_account_summaries (session_id, revision, source_key, statistics, trend)
                    SELECT id, ?, ?, ?, ? FROM replay_sessions
                    WHERE id = ? AND status <> 'active' AND COALESCE(json_extract(state, '$.revision'), 0) = ?
                    ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision, source_key = excluded.source_key,
                        statistics = excluded.statistics, trend = excluded.trend
                """, pending)
        return sessions

    def _session_summary(
        self, state: ReplayState, calendar: BlindCalendar, fills: list[dict[str, Any]],
    ) -> dict[str, Any]:
        trained_days = max(0, state.row_index - calendar.first + 1)
        summary = {
            "id": state.id,
            "revision": state.revision,
            "period": calendar.period,
            "status": state.status,
            "trained_days": trained_days,
            "order_count": len(fills),
            "initial_cash": float(state.initial_cash),
            "final_equity": None,
            "pnl": None,
            "return_percent": None,
            "market_return": None,
            "max_drawdown": None,
            "outcomes": None,
            "round_pnl": None,
            "trend": None,
            "short_trades": _trade_summary([]),
            "long_trades": _trade_summary([]),
        }
        if state.status == "active":
            return summary
        if trained_days:
            summary.update(self._finished_report(state, calendar, fills))
            summary.update(start_date=state.start_date, end_date=state.date)
        return summary

    def _finished_report(
        self, state: ReplayState, calendar: BlindCalendar, fills: list[dict[str, Any]],
    ) -> dict[str, Any]:
        report = _build_report(state, fills)
        market = report["market"]
        equity = (state.cash + state.price * state.shares).quantize(_CENT, rounding=ROUND_HALF_UP)
        pnl = equity - state.initial_cash
        short_returns = []
        long_returns = []
        rounds = report["rounds"]
        for trade in rounds:
            start = bisect_left(calendar.dates, trade["start"][:10])
            end = bisect_left(calendar.dates, trade["end"][:10])
            returns = short_returns if end - start <= 5 else long_returns
            returns.append(trade["return_percent"])
        return {
            "final_equity": float(equity),
            "pnl": float(pnl),
            "return_percent": float(pnl / state.initial_cash * 100),
            "market_return": market["market_return"] if market is not None else None,
            "max_drawdown": market["max_drawdown"] if market is not None else None,
            "outcomes": {key: report[key] for key in ("wins", "ties", "losses")},
            "round_pnl": {
                "profit": round(fsum(max(0, trade["pnl"]) for trade in rounds), 2),
                "loss": round(fsum(max(0, -trade["pnl"]) for trade in rounds), 2),
            },
            "short_trades": _trade_summary(short_returns),
            "long_trades": _trade_summary(long_returns),
            "trend": _session_trend(market["points"]) if market is not None else None,
        }

    def add_note(
        self, *, session_id: str, period: ReplayPeriod, date: str, order_index: int | None, tag: str, text: str,
    ) -> dict[str, Any]:
        if not text.strip():
            raise ValueError("请输入笔记内容。")
        with self._blind._connect(write=True) as connection:
            state, calendar = self._blind._load(connection, session_id)
            if state.status == "active":
                raise ReplayConflictError("请在本局结束后添加笔记。")

            target = _chart_date(calendar, state, date)
            if ("T" in target) != (period != "daily"):
                raise ValueError("笔记日期须使用所选图表周期的日期格式。")
            if order_index is None:
                if period != "daily":
                    self._validate_minute_target(state, period, target)
            else:
                orders = _order_records(connection, session_id)
                if not 0 <= order_index < len(orders) or orders[order_index]["status"] != "filled":
                    raise ValueError("请选择本局的有效成交。")
                _validate_order_target(state, period, target, orders[order_index])
                if period != "daily" and target[:10] == state.date:
                    try:
                        self._validate_minute_target(state, period, target)
                    except (
                        DetailDataUnavailableError, DetailSnapshotChangedError,
                        IntradayDataUnavailableError, IntradaySourceChangedError,
                    ):
                        # 原行情不可用时，成交时保存的图表坐标仍可定位笔记。
                        pass

            anonymous_date = replace(calendar, revealed=False, show_real_dates=False).encode(target)
            note = {
                "id": uuid4().hex, "session_id": session_id, "period": period,
                "date": anonymous_date, "order_index": order_index, "tag": tag, "text": text,
            }
            connection.execute("""
                INSERT INTO training_account_notes (id, session_id, period, date, order_index, tag, text)
                VALUES (:id, :session_id, :period, :date, :order_index, :tag, :text)
            """, note)
            return _public_note(note, calendar)

    def _validate_minute_target(self, state: ReplayState, period: ReplayPeriod, target: str) -> None:
        bars = self._blind._replay.bars(
            state.symbol, state.id, interval=period, before=target + ".000001",
            through=None, through_phase=None, limit=1,
        )
        visible = [*bars["rows"], bars["opening"], bars["forming"]]
        if not any(row and row["date"] == target for row in visible):
            raise ValueError("该分钟 K 线在本局图表中不可见。")


def _market_source_key() -> str | None:
    legacy = market_data_path()
    try:
        path, revision = daily_source(legacy)
        if path is None:
            return None
        # 已升级的库仍可能从旧 Parquet 重建某场次，因此也校验该文件的版本。
        legacy_version = None
        if legacy is not None and (revision is None or legacy.is_file()):
            info = legacy.stat()
            legacy_version = [str(legacy.resolve()), info.st_mtime_ns, info.st_size]
    except OSError:
        return None
    return json.dumps([_SUMMARY_FORMAT_VERSION, market_library_scope(), str(path), revision, legacy_version])


def _trade_summary(returns: list[float]) -> dict[str, int | float | None]:
    return {"count": len(returns), "average_return": fmean(returns) if returns else None}


def _session_trend(points: list[dict[str, Any]]) -> list[dict[str, float]]:
    last = len(points) - 1
    indices: range | list[int] = range(len(points))
    if len(points) > _TREND_POINT_LIMIT:
        # 共用采样点和收益刻度，保留起点、终点以及每段两条走势的高低点。
        bucket_count = (_TREND_POINT_LIMIT - 2) // 4
        bucket_size = (last - 2) // bucket_count + 1
        selected = {0, last}
        for offset in range(1, last, bucket_size):
            bucket = range(offset, min(last, offset + bucket_size))
            for field in ("market_return", "account_return"):
                selected.add(min(bucket, key=lambda index: points[index][field]))
                selected.add(max(bucket, key=lambda index: points[index][field]))
        indices = sorted(selected)
    return [
        {"progress": index / last, "market_return": points[index]["market_return"],
         "account_return": points[index]["account_return"]}
        for index in indices
    ]


def _read_notes(connection: sqlite3.Connection, calendars: dict[str, BlindCalendar]) -> list[dict[str, Any]]:
    cursor = connection.execute("""
        SELECT id, session_id, period, date, order_index, tag, text
        FROM training_account_notes ORDER BY rowid DESC
    """)
    cursor.row_factory = sqlite3.Row
    return [_public_note(dict(row), calendars[row["session_id"]]) for row in cursor]


def _public_note(note: dict[str, Any], calendar: BlindCalendar) -> dict[str, Any]:
    return {**note, "display_date": replace(calendar, revealed=False, show_real_dates=False).decode(note["date"])}


def _chart_date(calendar: BlindCalendar, state: ReplayState, coordinate: str) -> str:
    try:
        target = calendar.decode(coordinate)
    except ValueError as exc:
        raise ValueError("笔记日期须使用当前图表的日期格式，且在本局范围内。") from exc
    if target is None or calendar.encode(target) != coordinate:
        raise ValueError("笔记日期须使用当前图表的日期格式。")
    day = target[:10]
    index = bisect_left(calendar.dates, day)
    if index > state.row_index or index >= len(calendar.dates) or calendar.dates[index] != day:
        raise ValueError("笔记日期须在本局已显示的图表范围内。")
    return target


def _validate_order_target(
    state: ReplayState, period: ReplayPeriod, target: str, order: dict[str, Any],
) -> None:
    phase = order["phase"]
    timestamp = order.get("timestamp") or f"{order['date']}T{'09:30' if phase == 'open' else '15:00'}:00"
    current_key = event_key(state.clock, "open" if state.phase == "open" else "close")
    if event_key(timestamp, phase) > current_key:
        raise ValueError("该成交在本局结束前不可见。")
    mapped = (order.get("chart_dates") or {}).get(period)
    if mapped is None:
        if period != "daily":
            raise ValueError("所选成交在该图表周期没有对应的 K 线。")
        mapped = order["date"]
    if target != mapped:
        raise ValueError("笔记日期与所选成交对应的 K 线不一致。")
