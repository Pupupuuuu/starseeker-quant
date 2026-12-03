from __future__ import annotations

import json
import random
import sqlite3
from bisect import bisect_left, bisect_right
from collections import OrderedDict
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import asdict, dataclass, field
from datetime import date, datetime
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from threading import Lock
from typing import Any, Callable, Literal
from uuid import uuid4

from app.core.config import default_market_library_scope, market_library_scope, replay_data_path
from app.services.detail_service import DetailDataUnavailableError, DetailSnapshotChangedError, get_detail_snapshot, normalize_symbol
from app.services.intraday_service import IntradayDataUnavailableError, IntradaySourceChangedError
from app.services.detail_snapshot import DetailSnapshot, _snapshot
from app.services.intraday_moving_average_service import IntradayMovingAverageService
from app.services.moving_average_service import MovingAverageService, _parse_periods
from app.services.replay_chart_projection import CalendarProjection, calendar_projection
from app.services.replay_clock import ReplayClock, bounded_clock, calendar_decisions
from app.services.replay_conditions import ConditionalFill, ConditionalOrder, ConditionalOrderTerms
from app.services.replay_execution import execute_order, order_lot_error, preview_order_quantities
from app.services.range_statistics_service import RangeStatisticsService
from app.services.replay_market import ReplayMarketDay, replay_market
from app.services.replay_report import build_replay_report
from app.services.replay_timeline import (
    CALENDAR_PERIODS, MINUTE_PERIODS, PERIODS, CalendarPeriod, MinutePeriod, ReplayEvent, ReplayPeriod, chart_close_timestamp,
    event_key, next_period_delays, trade_bar_date, trading_seconds_between,
)


_CENT = Decimal("0.01")
Phase = Literal["ready", "open", "close"]
Status = Literal["active", "completed", "ended_early"]
Decision = Literal["skip", "buy", "sell"]
Action = Literal["advance", "advance_close", "tick", "finish", "skip", "buy", "sell",
                 "undo_trade", "set_condition", "cancel_condition", "rewind_day"]
_moving_average = MovingAverageService()
_minute_average = IntradayMovingAverageService()
_range_statistics = RangeStatisticsService()
_CHART_PROJECTION_LIMIT = 8
_REPLAY_SCHEMA_VERSION = 1
_REPLAY_SCHEMA_STATEMENTS = (
    """
    CREATE TABLE IF NOT EXISTS replay_sessions (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        status TEXT NOT NULL,
        state TEXT NOT NULL
    )
    """,
    """
    CREATE UNIQUE INDEX IF NOT EXISTS replay_active_per_symbol_and_library
        ON replay_sessions(symbol, COALESCE(json_extract(state, '$.market_library'), ''))
        WHERE status = 'active'
    """,
    "DROP INDEX IF EXISTS replay_active_per_symbol",
    "CREATE INDEX IF NOT EXISTS replay_sessions_by_symbol ON replay_sessions(symbol)",
    """
    CREATE TABLE IF NOT EXISTS replay_orders (
        session_id TEXT NOT NULL REFERENCES replay_sessions(id),
        trade_date TEXT NOT NULL,
        phase TEXT NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (session_id, trade_date, phase)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS replay_day_checkpoints (
        session_id TEXT NOT NULL REFERENCES replay_sessions(id) ON DELETE CASCADE,
        row_index INTEGER NOT NULL,
        state TEXT NOT NULL,
        last_order_rowid INTEGER NOT NULL,
        PRIMARY KEY (session_id, row_index)
    )
    """,
)


class ReplayStorageUnavailableError(RuntimeError):
    """无法读取或保存盲测进度。"""


class ReplayConflictError(ValueError):
    """请求中的盲测进度已失效。"""


class ReplayNotFoundError(ValueError):
    """指定标的的盲测场次不存在。"""


@dataclass
class ReplayState:
    id: str
    symbol: str
    snapshot_version: str
    start_date: str
    row_index: int
    date: str
    price: Decimal
    initial_cash: Decimal
    commission_rate: Decimal
    cash: Decimal
    bar: dict[str, Any] | None
    previous_close: float | None = None
    phase: Phase = "ready"
    status: Status = "active"
    shares: int = 0
    bought_today: int = 0
    decided: bool = False
    revision: int = 0
    timestamp: str | None = None
    minute_versions: dict[str, str] = field(default_factory=dict)
    minute_version_starts: dict[str, str] = field(default_factory=dict)
    minute_available: bool = False
    available_periods: list[ReplayPeriod] | None = None
    decision_periods: list[ReplayPeriod] = field(default_factory=list)
    next_delay_seconds: int = 0
    conditional_orders: list[ConditionalOrder] = field(default_factory=list)
    furthest_revealed_index: int | None = None
    furthest_revealed_date: str | None = None
    execution_source: str | None = None
    market_library: str | None = None

    @property
    def sellable_shares(self) -> int:
        return self.shares - self.bought_today

    @property
    def last_closed_index(self) -> int:
        incomplete = self.phase == "open" or (
            self.timestamp is not None and self.timestamp[11:16] != "15:00"
        )
        return self.row_index - int(incomplete)

    @property
    def clock(self) -> str:
        return self.timestamp or f"{self.date}T{'09:30' if self.phase == 'open' else '15:00'}:00"

    @property
    def replay_clock(self) -> ReplayClock:
        return datetime.fromisoformat(self.clock), "open" if self.phase == "open" else "close"

    @property
    def periods(self) -> list[ReplayPeriod]:
        if self.timestamp is not None:
            return self.decision_periods
        if self.phase == "ready":
            return []
        return [period for period in self.chart_periods if period in PERIODS or period in self.decision_periods]

    @property
    def chart_periods(self) -> list[ReplayPeriod]:
        periods = self.available_periods
        if periods is None:
            periods = ["daily", "1min", "5min"] if self.minute_available else ["daily"]
        return [*periods, *CALENDAR_PERIODS]

    @classmethod
    def deserialize(cls, payload: str) -> ReplayState:
        data = json.loads(payload)
        for name in ("price", "initial_cash", "commission_rate", "cash"):
            data[name] = Decimal(data[name])
        legacy_condition = data.pop("conditional_sell", None)
        sell_conditions = data.pop("conditional_sells", [])
        conditions = data.pop("conditional_orders", sell_conditions)
        if legacy_condition is not None:
            conditions.append({"id": f"legacy-{data['id']}", **legacy_condition})
        for condition in conditions:
            # 旧观察状态可能只有单侧报价，无法证明已经触价。
            if condition.pop("reference_observed", False) and condition.get("status") == "tracking":
                condition["status"] = "waiting"
                condition["notice"] = None
        data["conditional_orders"] = [ConditionalOrder(**condition) for condition in conditions]
        return cls(**data)


@dataclass(frozen=True)
class _ChartProjectionKey:
    storage: Path
    library: str
    symbol: str
    session_id: str
    revision: int
    snapshot_version: str
    clock: ReplayClock
    minute_versions: tuple[tuple[str, str], ...]


@dataclass(frozen=True)
class _ChartProjection:
    snapshot: DetailSnapshot
    index: int
    event: ReplayEvent
    day: ReplayMarketDay
    clock: ReplayClock
    _calendars: dict[CalendarPeriod, CalendarProjection] = field(default_factory=dict, init=False, repr=False, compare=False)
    _calendar_lock: Any = field(default_factory=Lock, init=False, repr=False, compare=False)

    def calendar(self, period: CalendarPeriod, source_version: str | None) -> CalendarProjection:
        with self._calendar_lock:
            cached = self._calendars.get(period)
            if cached is not None and cached.source_version == source_version:
                return cached
            latest = calendar_projection(self.snapshot, self.index, self.event, self.day, period, self.clock)
            if latest.source_version == source_version:
                self._calendars[period] = latest
            return latest


def _build_chart_projection(state: ReplayState, snapshot: DetailSnapshot, clock: ReplayClock) -> _ChartProjection:
    limit_key = event_key(clock[0].isoformat(), clock[1])
    index = bisect_right(snapshot.dates, limit_key[0][:10]) - 1
    empty_event = ReplayEvent(limit_key[0], clock[1], 0, ())
    if index < 0:
        # 首根日线之前没有任何已揭晓记录。
        day = ReplayMarketDay(snapshot.rows[0], [], [])
        return _ChartProjection(snapshot, 0, empty_event, day, clock)
    row = snapshot.rows[index]
    day = _market_day(state, row)
    position = bisect_right(day.events, limit_key, key=lambda event: event.key) - 1
    if position < 0:
        empty_day = ReplayMarketDay(row, [], [], source_changed=day.source_changed)
        return _ChartProjection(snapshot, index, empty_event, empty_day, clock)
    return _ChartProjection(snapshot, index, day.events[position], day, clock)


class ReplayService:
    def __init__(self, path_provider: Callable[[], Path] = replay_data_path) -> None:
        self._path_provider = path_provider
        self._chart_projections: OrderedDict[_ChartProjectionKey, _ChartProjection] = OrderedDict()
        self._chart_lock = Lock()
        self._initialized_path: Path | None = None

    def initialize_storage(self) -> None:
        """启动时迁移存储结构；普通读取路径不得执行 DDL。"""
        path = self._path_provider().resolve()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with closing(sqlite3.connect(path, timeout=5.0)) as connection:
                connection.execute("PRAGMA foreign_keys = ON")
                version = connection.execute("PRAGMA user_version").fetchone()[0]
                if version < _REPLAY_SCHEMA_VERSION:
                    connection.execute("BEGIN IMMEDIATE")
                    try:
                        for statement in _REPLAY_SCHEMA_STATEMENTS:
                            connection.execute(statement)
                        connection.execute(f"PRAGMA user_version = {_REPLAY_SCHEMA_VERSION}")
                    except Exception:
                        connection.rollback()
                        raise
                    else:
                        connection.commit()
            self._initialized_path = path
        except (OSError, sqlite3.Error) as exc:
            raise ReplayStorageUnavailableError("无法初始化个股盲测记录，请检查本地数据目录。") from exc

    def _ensure_write_storage(self) -> None:
        path = self._path_provider().resolve()
        if self._initialized_path != path or not path.is_file():
            self.initialize_storage()

    @contextmanager
    def _connect(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        path = self._path_provider().resolve()
        try:
            if write:
                self._ensure_write_storage()
                connection = sqlite3.connect(path, timeout=5.0)
            else:
                if not path.is_file():
                    raise sqlite3.OperationalError("盲测存储文件不存在")
                connection = sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True, timeout=5.0)
            with closing(connection), connection:
                connection.execute("PRAGMA foreign_keys = ON")
                connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                yield connection
        except (OSError, sqlite3.Error) as exc:
            raise ReplayStorageUnavailableError("无法读取或保存个股盲测记录，请检查本地数据目录。") from exc

    def list_sessions(self, symbol: str) -> dict[str, Any]:
        normalized = normalize_symbol(symbol)
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT state FROM replay_sessions WHERE symbol = ? ORDER BY rowid DESC",
                (normalized,),
            ).fetchall()
            states = [ReplayState.deserialize(payload) for (payload,) in rows]
            scope = market_library_scope()
            snapshot = None
            if any(
                _uses_market_library(state, scope) and (_needs_previous_close(state) or _needs_clock_metadata(state))
                for state in states
            ):
                snapshot = _available_quote_snapshot(normalized)
            active = None
            history = []
            for state in states:
                matching_library = _uses_market_library(state, scope)
                if matching_library:
                    _restore_previous_close(state, snapshot)
                    if _needs_clock_metadata(state):
                        _describe_legacy_clock(state, snapshot)
                if state.status == "active":
                    if matching_library:
                        active = _response(connection, state)
                else:
                    history.append(_response(connection, state))
            return {"active": active, "history": history}

    def supplement_symbol(self, symbol: str, session_id: str) -> str:
        with self._connect() as connection:
            state = _load(connection, normalize_symbol(symbol), session_id)
            _check_market_library(state)
            return state.symbol

    def start(
        self,
        symbol: str,
        *,
        start_date: date | None,
        initial_cash: Decimal,
        commission_rate: Decimal,
        active_id: str | None,
        revision: int | None,
    ) -> dict[str, Any]:
        normalized = normalize_symbol(symbol)
        scope = _require_market_library()
        snapshot = get_detail_snapshot(normalized)
        index = _first_hidden_index(snapshot, start_date)
        state = _new_replay_state(normalized, snapshot, index, initial_cash, commission_rate, scope)
        with self._connect(write=True) as connection:
            rows = connection.execute(
                "SELECT state FROM replay_sessions WHERE symbol = ? AND status = 'active'", (normalized,),
            )
            active = None
            for (payload,) in rows:
                saved = ReplayState.deserialize(payload)
                if _uses_market_library(saved, scope):
                    active = saved
                    break
            if active_id != (active.id if active else None) or revision != (active.revision if active else None):
                raise ReplayConflictError("当前盲测进度已更新，请刷新后重试。")
            if active:
                _restore_previous_close(active, snapshot)
                _finish(connection, active, "ended_early")
                active.revision += 1
                _save(connection, active)
            _save(connection, state)
            return _response(connection, state, refresh_ready=False)

    def daily(
        self, symbol: str, session_id: str, *, before: date | None, through: date | None, limit: int,
    ) -> dict[str, Any]:
        snapshot, end = self._visible_snapshot(symbol, session_id, through)
        if before is not None:
            end = bisect_left(snapshot.dates, before.isoformat(), hi=end)
        start = max(0, end - limit)
        return {"rows": snapshot.rows[start:end], "has_more": start > 0}

    def report(self, symbol: str, session_id: str, revision: int | None = None) -> dict[str, Any]:
        normalized = normalize_symbol(symbol)
        with self._connect() as connection:
            state = _load(connection, normalized, session_id)
            if revision is not None and state.revision != revision:
                raise ReplayConflictError("盲测进度已更新，请重新读取场次后查看分析。")
            orders = _order_records(connection, state.id)

        return _build_report(state, orders)

    def bars(
        self, symbol: str, session_id: str, *, interval: ReplayPeriod,
        before: str | None, through: str | None, through_phase: Phase | None, limit: int,
    ) -> dict[str, Any]:
        state, context, calendar_version = self._projection_context(symbol, session_id, interval, through, through_phase)
        if interval in CALENDAR_PERIODS:
            return context.calendar(interval, calendar_version).bars(before, limit)
        snapshot, index, day = context.snapshot, context.index, context.day
        projection = _project(day, interval, context.event, state)
        current_rows = [row for row in projection["rows"] if before is None or row["date"] < before]
        remaining = limit - len(current_rows)
        if remaining <= 0:
            return {**projection, "rows": current_rows[-limit:], "has_more": True}
        if interval == "daily":
            end = bisect_left(snapshot.dates, before, hi=index) if before is not None else index
            start = max(0, end - remaining)
            historical, has_more = list(snapshot.rows[start:end]), start > 0
        else:
            past = min(before, day.row["date"]) if before is not None else day.row["date"]
            historical, has_more = replay_market.history(state.symbol, interval, past, remaining, state.minute_versions)
        return {**projection, "rows": historical + current_rows, "has_more": has_more}

    def timeline_moving_averages(
        self, symbol: str, session_id: str, *, interval: ReplayPeriod, start: str, end: str,
        periods: str, through: str | None, through_phase: Phase | None,
    ) -> dict[str, Any]:
        if start > end:
            raise ValueError("开始时间不能晚于结束时间")
        requested_periods = _parse_periods(periods)
        state, context, calendar_version = self._projection_context(symbol, session_id, interval, through, through_phase)
        if interval in CALENDAR_PERIODS:
            return context.calendar(interval, calendar_version).moving_averages(start, end, requested_periods)
        snapshot, index, day = context.snapshot, context.index, context.day
        projection = day.projection(interval, context.event)
        forming = projection["forming"]
        if interval == "daily":
            count = index + bool(projection["rows"])
            result = _moving_average.calculate_visible(
                snapshot, date.fromisoformat(start), date.fromisoformat(end), periods, count,
            )
            previous = [row["close"] for row in snapshot.rows[max(0, index - max(requested_periods) + 1):index]]
            if forming and start <= forming["date"] <= end:
                result["rows"].append({"date": forming["date"], "values": {
                    str(period): (sum(previous[-(period - 1):] if period > 1 else []) + forming["close"]) / period
                    if len(previous) >= period - 1 else None for period in requested_periods
                }})
            return result
        version = state.minute_versions.get(interval) if interval in ("1min", "5min") else None
        if version is None:
            return _projected_minute_averages(state, interval, day.row["date"], projection, start, end, requested_periods)

        end_time = min(end, projection["rows"][-1]["date"] if projection["rows"] else day.row["date"] + "T00:00:00")
        # 一分钟源的开盘快照仍参与既有均线，图表只显示已收盘 K 线的均线点。
        result = (_minute_average.calculate(state.symbol, interval, start, end_time, periods, version)
                  if start <= end_time else {"rows": [], "previous": None})
        if forming and start <= forming["date"] <= end:
            result["rows"].append({
                "date": forming["date"],
                "values": _minute_average.forming_values(
                    state.symbol, interval, forming["date"], forming["close"], requested_periods, version,
                ),
            })
        return result

    def time_sharing(
        self, symbol: str, session_id: str, *, days: int, through: str | None, through_phase: Phase | None,
        previous: str | None = None, previous_phase: Phase | None = None, source_version: str | None = None,
    ) -> dict[str, Any]:
        from app.services.replay_chart_projection import replay_time_sharing

        normalized = normalize_symbol(symbol)
        with self._connect() as connection:
            state = _load(connection, normalized, session_id)
            snapshot = _session_snapshot(connection, state)
        clock = bounded_clock(state.replay_clock, through, "open" if through_phase == "open" else "close")
        previous_clock = (
            bounded_clock(clock, previous, "open" if previous_phase == "open" else "close")
            if previous is not None else None
        )
        return replay_time_sharing(
            state.symbol, snapshot, days, clock, session_id=session_id,
            previous=previous_clock, source_version=source_version,
        )

    def _projection_context(
        self, symbol: str, session_id: str, interval: ReplayPeriod, through: str | None, through_phase: Phase | None,
    ) -> tuple[ReplayState, _ChartProjection, str | None]:
        normalized = normalize_symbol(symbol)
        with self._connect() as connection:
            state = _load(connection, normalized, session_id)
            snapshot = _session_snapshot(connection, state)
        clock = bounded_clock(state.replay_clock, through, "open" if through_phase == "open" else "close")
        calendar_period = interval if interval in CALENDAR_PERIODS else None
        # 图表检查现行行情版本，成交时钟的源选择仍由场次独立保存。
        versions = replay_market.versions(state.symbol, MINUTE_PERIODS, calendar_period=calendar_period)
        calendar_version = versions.pop(calendar_period, None) if calendar_period is not None else None
        state.minute_versions = versions
        state.minute_version_starts = {}
        key = _ChartProjectionKey(
            self._path_provider(), state.market_library or default_market_library_scope(), state.symbol, state.id,
            state.revision, snapshot.version, clock, tuple(sorted(versions.items())),
        )
        with self._chart_lock:
            cached = self._chart_projections.get(key)
            if cached is not None:
                self._chart_projections.move_to_end(key)
                return state, cached, calendar_version

        projection = _build_chart_projection(state, snapshot, clock)
        # 查询中途更换了分钟数据时，本次仍可显示，但不沿用旧版本键。
        if not projection.day.source_changed:
            with self._chart_lock:
                projection = self._chart_projections.setdefault(key, projection)
                self._chart_projections.move_to_end(key)
                if len(self._chart_projections) > _CHART_PROJECTION_LIMIT:
                    self._chart_projections.popitem(last=False)
        return state, projection, calendar_version

    def moving_averages(
        self, symbol: str, session_id: str, *, start: date, end: date, periods: str,
    ) -> dict[str, Any]:
        snapshot, visible_count = self._visible_snapshot(symbol, session_id, end)
        return _moving_average.calculate_visible(snapshot, start, end, periods, visible_count)

    def range_statistics(
        self, symbol: str, session_id: str, *, start: date, end: date, through: date | None,
    ) -> dict[str, Any]:
        snapshot, visible_count = self._visible_snapshot(symbol, session_id, through or end)
        return _range_statistics.calculate_visible(snapshot, start, end, visible_count)

    def _visible_snapshot(
        self, symbol: str, session_id: str, through: date | None,
    ) -> tuple[DetailSnapshot, int]:
        normalized = normalize_symbol(symbol)
        with self._connect() as connection:
            state = _load(connection, normalized, session_id)
            snapshot = _session_snapshot(connection, state)
        end = bisect_right(snapshot.dates, state.date) if state.last_closed_index == state.row_index else (
            bisect_left(snapshot.dates, state.date)
        )
        if through is not None:
            end = bisect_right(snapshot.dates, through.isoformat(), hi=end)
        return snapshot, end

    def order_quantities(
        self, symbol: str, session_id: str, *, revision: int, percentages: list[Decimal],
        interval: ReplayPeriod | None = None, for_condition: bool = False,
    ) -> dict[str, Any]:
        normalized = normalize_symbol(symbol)
        with self._connect() as connection:
            state = _load_current(connection, normalized, session_id, revision)
            if interval in CALENDAR_PERIODS and not for_condition:
                _describe_calendar_clock(state, _session_snapshot(connection, state))
        if state.timestamp is None and interval in MINUTE_PERIODS:
            _describe_legacy_clock(state, _available_quote_snapshot(normalized))
        phase = _decision_phase(state, None if for_condition else interval)
        return preview_order_quantities(
            symbol=state.symbol, phase=phase, price=state.price, cash=state.cash,
            shares=state.shares, sellable_shares=state.shares if for_condition else state.sellable_shares,
            commission_rate=state.commission_rate, percentages=percentages,
        )

    def apply_action(
        self,
        symbol: str,
        session_id: str,
        *,
        revision: int,
        action: Action,
        shares: int | None,
        target_percent: Decimal | None,
        sell_all: bool,
        steps: int = 1,
        interval: ReplayPeriod | None = None,
        condition: ConditionalOrderTerms | None = None,
        condition_id: str | None = None,
    ) -> dict[str, Any]:
        normalized = normalize_symbol(symbol)
        with self._connect(write=True) as connection:
            state = _load_current(connection, normalized, session_id, revision)
            _, result = _apply_action(connection, state, action, shares, target_percent, sell_all, steps, interval,
                                      condition=condition, condition_id=condition_id)
            return result


def _require_market_library() -> str:
    scope = market_library_scope()
    if scope is None:
        raise DetailDataUnavailableError("请先在数据配置中选择行情库。")
    return scope


def _uses_market_library(state: ReplayState, scope: str | None) -> bool:
    return scope is not None and (state.market_library or default_market_library_scope()) == scope


def _check_market_library(state: ReplayState) -> None:
    if not _uses_market_library(state, market_library_scope()):
        raise ReplayConflictError("请切回本局使用的行情库后继续。")


def _new_replay_state(
    symbol: str, snapshot: DetailSnapshot, index: int, initial_cash: Decimal, commission_rate: Decimal, scope: str,
) -> ReplayState:
    previous_bar = snapshot.rows[index - 1]
    state = ReplayState(
        id=uuid4().hex,
        symbol=symbol,
        snapshot_version=snapshot.version,
        start_date=snapshot.dates[index],
        row_index=index - 1,
        date=previous_bar["date"],
        price=Decimal(str(previous_bar["close"])),
        initial_cash=initial_cash,
        commission_rate=commission_rate,
        cash=initial_cash,
        bar=previous_bar,
        previous_close=_previous_close(snapshot, index - 1),
        market_library=scope,
    )
    _pin_minutes(state)
    _describe_legacy_clock(state, snapshot)
    return state


def _build_report(state: ReplayState, orders: list[dict[str, Any]]) -> dict[str, Any]:
    report_arguments = (orders, state.initial_cash, state.start_date, state.clock, state.phase, state.price)
    if state.phase == "ready":
        message = "推进到首个开盘后可查看走势。" if state.status == "active" else "本局在首个开盘前结束。"
        return build_replay_report(*report_arguments, opening=None, market_message=message)
    if not _uses_market_library(state, market_library_scope()):
        return build_replay_report(*report_arguments, opening=None, market_message="请切回本局使用的行情库后查看走势。")
    try:
        snapshot = get_detail_snapshot(state.symbol, state.snapshot_version)
    except (DetailDataUnavailableError, DetailSnapshotChangedError):
        return build_replay_report(*report_arguments, opening=None, market_message="本局原始日线不可用，无法重建曲线。")
    start = bisect_left(snapshot.dates, state.start_date)
    rows = snapshot.rows[start:state.last_closed_index + 1]
    return build_replay_report(
        *report_arguments, opening=snapshot.rows[start]["open"], rows=rows,
        partial_range=_report_end_range(state, snapshot.rows[state.row_index]),
    )


def _apply_action(
    connection: sqlite3.Connection,
    state: ReplayState,
    action: Action,
    shares: int | None,
    target_percent: Decimal | None,
    sell_all: bool,
    steps: int,
    interval: ReplayPeriod | None,
    *,
    condition: ConditionalOrderTerms | None = None,
    condition_id: str | None = None,
    end_index: int | None = None,
    pause_at_deadline: bool = False,
    sell_on_finish: bool = False,
    finish_status: Status = "ended_early",
) -> tuple[ReplayState, dict[str, Any]]:
    _check_market_library(state)
    revealed_bars = ()
    chart_updates = None
    if action == "rewind_day":
        snapshot = _session_snapshot(connection, state, resume=True)
        state = _rewind_day(connection, state, snapshot)
        _describe_calendar_clock(state, snapshot)
    elif action == "set_condition":
        if condition is None:
            raise ValueError("请填写条件卖出参数。")
        _set_condition(state, condition)
    elif action == "cancel_condition":
        pending = [order for order in state.conditional_orders if order.pending
                   and (condition_id is None or order.id == condition_id)]
        if len(pending) != 1:
            raise ValueError("请选择一张待执行的条件单撤销。")
        pending[0].close("cancelled", state.clock, _decision_phase(state))
        pending[0].notice = None
    elif action in ("advance", "advance_close", "tick"):
        previous_version = state.snapshot_version
        snapshot = _session_snapshot(connection, state, resume=True)
        legacy = action != "tick" and interval is None and state.timestamp is None
        # 无周期的旧调用把第一对步幅对齐到收盘。
        if legacy and action == "advance" and steps > 1 and state.phase == "open":
            steps -= 1
        chart_updates = _advance_timeline(
            connection, state, snapshot, interval or "daily", 1 if action == "tick" else steps,
            close_only=action == "advance_close", end_index=end_index,
            pause_at_deadline=pause_at_deadline, sell_on_finish=sell_on_finish,
            legacy=legacy, daily_changed=snapshot.version != previous_version,
        )
        revealed_bars = tuple(chart_updates["daily"]["rows"])
        if legacy:
            chart_updates = None
    elif action == "finish":
        _finish(connection, state, finish_status, sell_on_finish=sell_on_finish)
    else:
        if interval in CALENDAR_PERIODS:
            _describe_calendar_clock(state, _session_snapshot(connection, state))
        if state.timestamp is None and interval in MINUTE_PERIODS:
            _describe_legacy_clock(state, _available_quote_snapshot(state.symbol))
        _decision_phase(state, interval, allow_decided=action != "skip")
        if action == "undo_trade":
            _undo_trade(connection, state)
        else:
            _decide(connection, state, action, shares, target_percent, sell_all)
    if _needs_previous_close(state):
        _restore_previous_close(state, _available_quote_snapshot(state.symbol))
    state.revision += 1
    _save(connection, state)
    return state, _response(
        connection, state, revealed_bars=revealed_bars, chart_updates=chart_updates, refresh_ready=False,
    )


def _set_condition(state: ReplayState, terms: ConditionalOrderTerms) -> None:
    if state.phase == "ready":
        raise ValueError("推进到首个开盘后可设置条件单。")
    if terms.validity == "today" and state.last_closed_index == state.row_index:
        raise ValueError("本交易日已收盘，请选择其他有效期。")
    selling = terms.side == "sell"
    if selling and (not state.shares or (terms.shares is not None and terms.shares > state.shares)):
        raise ValueError("条件卖出股数须在当前持仓范围内。")
    if terms.shares is not None and not (selling and terms.shares == state.shares):
        if error := order_lot_error(state.symbol, terms.shares):
            raise ValueError(error)
    direction = terms.direction
    if terms.kind == "fixed" and direction is None:
        direction = "up" if selling else "down"
    state.conditional_orders.append(ConditionalOrder(
        activation_price=None if terms.activation_price is None else str(terms.activation_price),
        pullback=None if terms.pullback is None else str(terms.pullback),
        shares=terms.shares, validity=terms.validity, submitted_at=state.clock,
        submitted_phase=state.phase, next_day_index=state.row_index + 1, id=uuid4().hex,
        kind=terms.kind, stop_price=None if terms.stop_price is None else str(terms.stop_price), side=terms.side,
        reference_price=None if terms.reference_price is None else str(terms.reference_price),
        price_offset=None if terms.price_offset is None else str(terms.price_offset), direction=direction,
    ))


def _check_conditions(
    connection: sqlite3.Connection, state: ReplayState, day: ReplayMarketDay, start: int, stop: int,
    *, previous_source_key: tuple[str, int] | None = None,
) -> None:
    eligible = []
    for condition in state.conditional_orders:
        if not condition.pending:
            continue
        valid_day = condition.valid_day_index
        if valid_day is None or state.row_index == valid_day:
            eligible.append(condition)
        elif state.row_index > valid_day:
            condition.close("expired", day.events[0].timestamp, "open")
    if not eligible:
        return
    if start == 0:
        for condition in eligible:
            condition.notice = None
    # 同一判断点按挂单顺序处理，每笔成交后重新使用实际可卖股数。
    for index in range(start, stop):
        event = day.events[index]
        opening = day.events[index - 1] if event.phase == "close" else None
        if opening is not None and previous_source_key is not None and opening.key <= previous_source_key:
            # 换源后不能把旧游标之前的新开盘和整根 K 线用来推断触价。
            opening = None
        for condition in eligible:
            if not condition.pending:
                continue
            fill = condition.evaluate(event, opening, minute=bool(day.minutes), sellable_shares=state.sellable_shares)
            if fill is not None:
                filled = _decide(connection, state, condition.side, shares=condition.shares,
                                 sell_all=condition.shares is None, condition_fill=fill, condition=condition,
                                 chart_periods=day.periods)
                if condition.notice == "insufficient_cash":
                    continue
                condition.close("filled" if filled else "rejected", event.timestamp, event.phase)
                if not state.shares:
                    _cancel_pending_sells(state, event.timestamp, event.phase)
        if all(not condition.pending for condition in eligible):
            return
    if stop == len(day.events):
        for condition in eligible:
            if condition.pending and condition.valid_day_index == state.row_index:
                condition.close("expired", day.events[-1].timestamp, "close")


def _first_hidden_index(snapshot: DetailSnapshot, start_date: date | None) -> int:
    if len(snapshot.dates) < 2:
        raise ValueError("至少需要两根日 K 才能开始盲测。")
    if start_date is None:
        return random.randrange(1, len(snapshot.dates))
    requested = start_date.isoformat()
    index = bisect_left(snapshot.dates, requested)
    if not 0 < index < len(snapshot.dates) or snapshot.dates[index] != requested:
        raise ValueError("请选择该标的已有日 K 且存在上一根日 K 的交易日。")
    return index


def _previous_close(snapshot: DetailSnapshot, row_index: int) -> float | None:
    return float(snapshot.rows[row_index - 1]["close"]) if row_index > 0 else None


def _needs_previous_close(state: ReplayState) -> bool:
    return state.previous_close is None and state.row_index > 0


def _needs_clock_metadata(state: ReplayState) -> bool:
    return state.status == "active" and state.timestamp is None and state.available_periods is None


def _first_visit(state: ReplayState, index: int) -> bool:
    return state.furthest_revealed_index is None or index > state.furthest_revealed_index


def _can_refresh_ready_periods(state: ReplayState) -> bool:
    return state.status == "active" and state.phase == "ready" and _first_visit(state, state.row_index + 1)


def _available_quote_snapshot(symbol: str) -> DetailSnapshot | None:
    try:
        return get_detail_snapshot(symbol)
    except DetailDataUnavailableError:
        # 旧场次仍可查看或结束，即使原行情文件暂时不可用。
        return None


def _session_snapshot(
    connection: sqlite3.Connection, state: ReplayState, *, resume: bool = False,
) -> DetailSnapshot:
    _check_market_library(state)
    snapshot = get_detail_snapshot(state.symbol)
    if snapshot.version == state.snapshot_version:
        return snapshot
    if not snapshot.rows:
        return get_detail_snapshot(state.symbol, state.snapshot_version)

    # 匿名日序由保存的交易日定义。补录早于期限的日期不能移动旧日序。
    if connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'blind_replay_settings'",
    ).fetchone() is not None:
        saved = connection.execute("SELECT dates FROM blind_replay_settings WHERE id = ?", (state.id,)).fetchone()
        if saved is not None:
            dates = tuple(json.loads(saved[0]))
            if snapshot.dates[:len(dates)] != dates:
                rows = dict(zip(snapshot.dates, snapshot.rows, strict=True))
                if any(day not in rows for day in dates):
                    return get_detail_snapshot(state.symbol, state.snapshot_version)
                return _snapshot(state.symbol, snapshot.version, [
                    *(rows[day] for day in dates), *snapshot.rows[bisect_right(snapshot.dates, dates[-1]):],
                ])
            if resume:
                state.snapshot_version = snapshot.version
            return snapshot

    if resume:
        if not _rebase_daily_cursor(connection, state, snapshot):
            return get_detail_snapshot(state.symbol, state.snapshot_version)
    return snapshot


def _rebase_daily_cursor(connection: sqlite3.Connection, state: ReplayState, snapshot: DetailSnapshot) -> bool:
    checkpoints = [(ReplayState.deserialize(payload), last_order) for payload, last_order in connection.execute(
        "SELECT state, last_order_rowid FROM replay_day_checkpoints WHERE session_id = ?", (state.id,),
    )]
    cursors = [state, *(cursor for cursor, _ in checkpoints)]
    indices = [bisect_left(snapshot.dates, cursor.date) for cursor in cursors]
    if any(index == len(snapshot.dates) or snapshot.dates[index] != cursor.date
           for cursor, index in zip(cursors, indices, strict=True)):
        return False

    for cursor, index in zip(cursors, indices, strict=True):
        if cursor.furthest_revealed_date is not None:
            cursor.furthest_revealed_index = bisect_right(snapshot.dates, cursor.furthest_revealed_date) - 1
        elif cursor.furthest_revealed_index is not None:
            cursor.furthest_revealed_index = min(
                len(snapshot.dates) - 1, index + cursor.furthest_revealed_index - cursor.row_index,
            )
        offset = index - cursor.row_index
        cursor.row_index = index
        cursor.snapshot_version = snapshot.version
        for condition in cursor.conditional_orders:
            condition.next_day_index += offset

    if checkpoints:
        connection.execute("DELETE FROM replay_day_checkpoints WHERE session_id = ?", (state.id,))
        connection.executemany(
            "INSERT INTO replay_day_checkpoints VALUES (?, ?, ?, ?)",
            [(state.id, cursor.row_index, _serialize_state(cursor), last_order) for cursor, last_order in checkpoints],
        )
    return True


def _restore_previous_close(state: ReplayState, snapshot: DetailSnapshot | None) -> None:
    if _needs_previous_close(state) and snapshot is not None and snapshot.version == state.snapshot_version:
        state.previous_close = _previous_close(snapshot, state.row_index)


def _load(connection: sqlite3.Connection, symbol: str, session_id: str) -> ReplayState:
    row = connection.execute(
        "SELECT state FROM replay_sessions WHERE symbol = ? AND id = ?", (symbol, session_id),
    ).fetchone()
    if row is None:
        raise ReplayNotFoundError("该标的没有这局盲测记录。")
    return ReplayState.deserialize(row[0])


def _load_current(connection: sqlite3.Connection, symbol: str, session_id: str, revision: int) -> ReplayState:
    state = _load(connection, symbol, session_id)
    if state.status != "active" or state.revision != revision:
        raise ReplayConflictError("当前盲测进度已更新，请刷新后重试。")
    _check_market_library(state)
    return state


def _decision_phase(
    state: ReplayState, interval: ReplayPeriod | None = None, *, allow_decided: bool = True,
) -> Literal["open", "close"]:
    if state.phase == "ready" or (state.decided and not allow_decided) or (
        interval is not None and interval not in state.periods
    ):
        raise ReplayConflictError("当前不在可操作的判断点，请推进到开盘或收盘。")
    return state.phase


def _serialize_state(state: ReplayState) -> str:
    data = asdict(state)
    for name in ("price", "initial_cash", "commission_rate", "cash"):
        data[name] = str(data[name])
    return json.dumps(data, ensure_ascii=False)


def _save(connection: sqlite3.Connection, state: ReplayState) -> None:
    connection.execute("""
        INSERT INTO replay_sessions (id, symbol, status, state) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = excluded.status, state = excluded.state
    """, (state.id, state.symbol, state.status, _serialize_state(state)))


def _leave_decision_point(connection: sqlite3.Connection, state: ReplayState) -> None:
    if state.last_closed_index == state.row_index:
        connection.execute("""
            INSERT INTO replay_day_checkpoints (session_id, row_index, state, last_order_rowid)
            VALUES (?, ?, ?, (SELECT COALESCE(MAX(rowid), 0) FROM replay_orders WHERE session_id = ?))
            ON CONFLICT(session_id, row_index) DO UPDATE
            SET state = excluded.state, last_order_rowid = excluded.last_order_rowid
        """, (state.id, state.row_index, _serialize_state(state), state.id))
    _skip_if_undecided(connection, state)


def _can_restore_legacy_day(state: ReplayState) -> bool:
    # 旧局的成交可以反算。没有快照的跨日跟踪状态缺少当时的极值和观察依据。
    for condition in state.conditional_orders:
        if condition.submitted_at[:10] >= state.date or (condition.closed_at and condition.closed_at[:10] < state.date):
            continue
        if condition.kind == "stop" or (condition.kind == "fixed" and condition.price_offset is None):
            continue
        if condition.next_day_index == state.row_index and (
            condition.validity == "next_day" or condition.submitted_at.endswith("T15:00:00")
        ):
            continue
        return False
    return True


def _can_rewind_day(connection: sqlite3.Connection, state: ReplayState) -> bool:
    return state.status == "active" and state.phase != "ready" and (
        _can_restore_legacy_day(state) or connection.execute("""
            SELECT 1 FROM replay_day_checkpoints WHERE session_id = ? AND row_index = ?
        """, (state.id, state.row_index - 1)).fetchone() is not None
    )


def _rewind_day(connection: sqlite3.Connection, state: ReplayState, snapshot: DetailSnapshot) -> ReplayState:
    if state.phase == "ready":
        raise ValueError("已回到本局起点。")
    furthest = max(state.row_index, state.furthest_revealed_index or state.row_index)
    checkpoint = connection.execute("""
        SELECT state, last_order_rowid FROM replay_day_checkpoints WHERE session_id = ? AND row_index = ?
    """, (state.id, state.row_index - 1)).fetchone()
    if checkpoint is not None:
        payload, last_order_rowid = checkpoint
        restored = ReplayState.deserialize(payload)
        restored.revision = state.revision
        restored.market_library = state.market_library
        restored.minute_versions.update(state.minute_versions)
        restored.minute_version_starts.update(state.minute_version_starts)
        connection.execute("DELETE FROM replay_orders WHERE session_id = ? AND rowid > ?",
                           (state.id, last_order_rowid))
    elif _can_restore_legacy_day(state):
        restored = _restore_legacy_day(connection, state, snapshot)
    else:
        raise ValueError("上一交易日缺少条件单快照，请推进到下一交易日后再回退。")
    restored.furthest_revealed_index = furthest
    restored.furthest_revealed_date = snapshot.dates[furthest]
    connection.execute("DELETE FROM replay_day_checkpoints WHERE session_id = ? AND row_index >= ?",
                       (restored.id, restored.row_index))
    return restored


def _restore_legacy_day(
    connection: sqlite3.Connection, state: ReplayState, snapshot: DetailSnapshot,
) -> ReplayState:
    current_date = state.date
    state.row_index -= 1
    row = snapshot.rows[state.row_index]
    state.date = row["date"]
    state.bar = row
    state.price = Decimal(str(row["close"]))
    state.phase = "ready" if state.date < state.start_date else "close"
    state.previous_close = _previous_close(snapshot, state.row_index)
    state.bought_today = 0
    state.decided = False
    state.timestamp = None
    state.decision_periods = []
    state.execution_source = None
    for (payload,) in connection.execute("""
        SELECT record FROM replay_orders WHERE session_id = ? AND trade_date >= ? ORDER BY rowid DESC
    """, (state.id, state.date)):
        order = json.loads(payload)
        if order["date"] >= current_date:
            if order["status"] == "filled":
                state.cash -= _order_cash_change(order)
                state.shares += -order["shares"] if order["action"] == "buy" else order["shares"]
        else:
            if order["action"] == "buy" and order["status"] == "filled":
                state.bought_today += order["shares"]
            if order["phase"] == "close" and order.get("timestamp", state.clock) == state.clock:
                if not (order.get("condition_source") or order.get("settlement")):
                    state.decided = True
    state.conditional_orders = [condition for condition in state.conditional_orders
                                if condition.submitted_at[:10] < current_date]
    for condition in state.conditional_orders:
        if condition.closed_at is None or condition.closed_at[:10] >= current_date:
            condition.status = "waiting"
            condition.peak = condition.trough = condition.reference_touched_at = None
            condition.closed_at = condition.closed_phase = condition.notice = None
    connection.execute("DELETE FROM replay_orders WHERE session_id = ? AND trade_date >= ?", (state.id, current_date))
    _describe_legacy_clock(state, snapshot)
    return state


def _report_end_range(state: ReplayState, row: dict[str, Any]) -> tuple[float, float] | None:
    if state.last_closed_index == state.row_index:
        return row["low"], row["high"]
    if state.clock[11:16] == "09:30":
        return float(state.price), float(state.price)
    try:
        day = _market_day(state, row)
    except (IntradayDataUnavailableError, IntradaySourceChangedError):
        return None
    event = next((event for event in day.events if (event.timestamp, event.phase) == (state.clock, state.phase)), None)
    if event is None:
        return None
    forming = day.projection("daily", event)["forming"]
    return (forming["low"], forming["high"]) if forming is not None else None


def _order_records(connection: sqlite3.Connection, session_id: str) -> list[dict[str, Any]]:
    orders = [json.loads(record) for (record,) in connection.execute(
        "SELECT record FROM replay_orders WHERE session_id = ? ORDER BY rowid", (session_id,),
    )]
    for order in orders:
        order.pop("cash_change", None)
        order.pop("cancelled_condition_ids", None)
    return orders


def _response(
    connection: sqlite3.Connection, state: ReplayState, *, revealed_bars: tuple[dict[str, Any], ...] = (),
    chart_updates: dict[str, Any] | None = None, refresh_ready: bool = True,
) -> dict[str, Any]:
    refresh_ready = refresh_ready and _uses_market_library(state, market_library_scope())
    if refresh_ready and _can_refresh_ready_periods(state) and _pin_minutes(state):
        _describe_legacy_clock(state, _available_quote_snapshot(state.symbol))
    if refresh_ready and state.status == "active" and state.phase != "ready" and state.clock[11:] in (
        "09:30:00", "15:00:00",
    ):
        try:
            _describe_calendar_clock(state, _session_snapshot(connection, state))
        except (DetailDataUnavailableError, DetailSnapshotChangedError):
            # 场次和成交记录仍可查看，日线恢复后可重新确认周期边界。
            pass
    equity = (state.cash + state.price * state.shares).quantize(_CENT, rounding=ROUND_HALF_UP)
    pnl = equity - state.initial_cash
    orders = _order_records(connection, state.id)
    available_periods = state.chart_periods
    timestamp = state.clock
    return {
        "id": state.id,
        "symbol": state.symbol,
        "revision": state.revision,
        "status": state.status,
        "phase": state.phase,
        "timestamp": timestamp,
        "available_periods": available_periods,
        "decision_periods": state.periods,
        "next_delay_seconds": state.next_delay_seconds,
        "next_period_delays": next_period_delays(timestamp, "open" if state.phase == "open" else "close", available_periods),
        "start_date": state.start_date,
        "date": state.date,
        "price": float(state.price),
        "previous_close": state.previous_close,
        "initial_cash": float(state.initial_cash),
        "commission_rate": float(state.commission_rate),
        "cash": float(state.cash),
        "shares": state.shares,
        "sellable_shares": state.sellable_shares,
        "equity": float(equity),
        "pnl": float(pnl),
        "return_percent": float(pnl / state.initial_cash * 100),
        "decided": state.decided,
        "can_rewind_day": _can_rewind_day(connection, state),
        "limits_verified": False,
        "orders": orders,
        "conditional_orders": [condition.public() for condition in state.conditional_orders],
        "bar": state.bar,
        "revealed_bars": list(revealed_bars),
        "has_history": state.last_closed_index >= 0,
        **({"chart_updates": chart_updates} if chart_updates is not None else {}),
    }


def _decide(
    connection: sqlite3.Connection,
    state: ReplayState,
    action: Decision,
    shares: int | None = None,
    target_percent: Decimal | None = None,
    sell_all: bool = False,
    *,
    settlement: bool = False,
    condition_fill: ConditionalFill | None = None,
    condition: ConditionalOrder | None = None,
    chart_periods: tuple[ReplayPeriod, ...] | None = None,
) -> bool:
    if state.phase == "ready":
        raise ReplayConflictError("请先推进到开盘阶段。")
    timestamp, phase, price = state.timestamp, state.phase, state.price
    if condition_fill is not None:
        timestamp = condition_fill.event.timestamp
        phase = condition_fill.event.phase
        price = condition_fill.price
    record = {
        "date": state.date, "phase": phase, "action": action, "shares": 0,
        "price": float(price), "status": "skipped", "reason": None,
        "gross": 0, "commission": 0, "stamp_duty": 0, "transfer_fee": 0,
        "requested_shares": shares,
        "target_percent": float(target_percent) if target_percent is not None else None,
        "sell_all": sell_all,
    }
    if settlement:
        record["settlement"] = True
    if condition_fill is not None:
        record["condition_source"] = condition_fill.source
    if condition is not None:
        record["condition_id"] = condition.id
        record["condition_kind"] = condition.kind
        if condition.kind == "trailing" and condition.direction is not None:
            record["condition_direction"] = condition.direction
        trigger = condition.trigger_price
        if trigger is not None:
            record["condition_trigger_price"] = float(trigger)
    if timestamp is not None:
        record["timestamp"] = timestamp
        record["chart_dates"] = {
            period: trade_bar_date(timestamp, phase, period) for period in (chart_periods or state.chart_periods)
            if period in PERIODS
        }
    if action != "skip":
        # 当前日 K 缺少可靠的涨跌停标记。等数据可用后由成交规则统一应用限制。
        result = execute_order(
            symbol=state.symbol, phase=phase, price=price, cash=state.cash,
            shares=state.shares, sellable_shares=state.sellable_shares, side=action,
            shares_requested=shares, target_percent=target_percent, sell_all=sell_all,
            commission_rate=state.commission_rate,
        )
        if condition is not None and action == "buy" and result.cash_shortfall:
            condition.notice = "insufficient_cash"
            return False
        state.cash += result.cash_change
        state.shares += result.shares_change
        if action == "buy":
            state.bought_today += result.shares
        record.update(
            id=uuid4().hex,
            status="filled" if result.filled else "rejected", reason=result.reason,
            shares=result.shares, gross=float(result.gross), commission=float(result.commission),
            stamp_duty=float(result.stamp_tax), transfer_fee=float(result.transfer_fee),
            cash_change=str(result.cash_change),
        )
    if condition_fill is None:
        state.decided = True
        if not state.shares:
            cancelled = _cancel_pending_sells(state, state.clock, phase)
            if cancelled:
                record["cancelled_condition_ids"] = cancelled
    # 旧记录用阶段作为键，新成交可在同一个阶段分别保存。
    order_key = record.get("id", phase)
    connection.execute(
        "INSERT INTO replay_orders (session_id, trade_date, phase, record) VALUES (?, ?, ?, ?)",
        (state.id, timestamp or state.date, order_key, json.dumps(record, ensure_ascii=False)),
    )
    return record["status"] == "filled"


def _cancel_pending_sells(state: ReplayState, timestamp: str, phase: Literal["open", "close"]) -> list[str]:
    cancelled = []
    for condition in state.conditional_orders:
        if condition.pending and condition.side == "sell":
            condition.close("cancelled", timestamp, phase)
            cancelled.append(condition.id)
    return cancelled


def _undo_trade(connection: sqlite3.Connection, state: ReplayState) -> None:
    current_orders = []
    for row_id, payload in connection.execute(
        "SELECT rowid, record FROM replay_orders WHERE session_id = ? AND trade_date IN (?, ?) ORDER BY rowid DESC",
        (state.id, state.clock, state.date),
    ):
        order = json.loads(payload)
        fallback_time = "09:30:00" if order["phase"] == "open" else "15:00:00"
        if order["phase"] == state.phase and order.get("timestamp", f"{order['date']}T{fallback_time}") == state.clock and not (
            order.get("settlement") or order.get("condition_source")
        ):
            current_orders.append((row_id, order))
    last_fill = next(((key, order) for key, order in current_orders if order["status"] == "filled"), None)
    if last_fill is None:
        raise ValueError("当前时点没有可撤回的手动成交。")

    row_id, order = last_fill
    buying = order["action"] == "buy"
    state.cash -= _order_cash_change(order)
    state.shares += -order["shares"] if buying else order["shares"]
    if buying:
        state.bought_today -= order["shares"]
    if not state.shares:
        _cancel_pending_sells(state, state.clock, _decision_phase(state))
    for condition in state.conditional_orders:
        if condition.id in order.get("cancelled_condition_ids", ()):
            tracking = condition.peak is not None or condition.trough is not None or condition.reference_touched_at
            condition.status = "tracking" if tracking else "waiting"
            condition.closed_at = None
            condition.closed_phase = None
    connection.execute("DELETE FROM replay_orders WHERE rowid = ?", (row_id,))
    state.decided = len(current_orders) > 1


def _order_cash_change(order: dict[str, Any]) -> Decimal:
    if "cash_change" in order:
        return Decimal(order["cash_change"])
    # 旧记录未单独保存现金变动，以当时已入账的金额和费用恢复。
    gross = Decimal(str(order["gross"]))
    fees = sum(Decimal(str(order[key])) for key in ("commission", "stamp_duty", "transfer_fee"))
    return (-gross if order["action"] == "buy" else gross) - fees


def _skip_if_undecided(connection: sqlite3.Connection, state: ReplayState) -> None:
    if "daily" in state.periods and not state.decided:
        _decide(connection, state, "skip")


def _finish(
    connection: sqlite3.Connection, state: ReplayState, status: Status, *, sell_on_finish: bool = False,
) -> None:
    for condition in state.conditional_orders:
        if condition.pending:
            condition.close("expired", state.clock, _decision_phase(state))
    if sell_on_finish and state.sellable_shares:
        _decide(connection, state, "sell", sell_all=True, settlement=True)
    else:
        _skip_if_undecided(connection, state)
    state.status = status


def _describe_calendar_clock(state: ReplayState, snapshot: DetailSnapshot) -> None:
    periods = [period for period in state.decision_periods if period in PERIODS]
    index = bisect_left(snapshot.dates, state.date)
    if state.phase != "ready" and index < len(snapshot.dates) and snapshot.dates[index] == state.date:
        periods.extend(calendar_decisions(snapshot.dates, index, state.replay_clock))
    state.decision_periods = periods


def _describe_legacy_clock(state: ReplayState, snapshot: DetailSnapshot | None) -> None:
    if snapshot is None or snapshot.version != state.snapshot_version:
        state.next_delay_seconds = 14400 if state.phase == "open" else 0
        return
    index = state.row_index + int(state.phase == "ready")
    day = _market_day(state, snapshot.rows[index])
    state.minute_available = bool(day.minutes)
    state.available_periods = list(day.periods)
    state.next_delay_seconds = trading_seconds_between(day.events[0], day.events[1]) if state.phase == "open" else 0
    _describe_calendar_clock(state, snapshot)


def _project(day: ReplayMarketDay, period: ReplayPeriod, event: ReplayEvent, state: ReplayState) -> dict[str, Any]:
    projection = day.projection(period, event)
    if period != "daily":
        projection["rows"] = replay_market.closed_indicators(
            state.symbol, period, projection["rows"], _day_versions(state, day.row["date"]),
        )
    return projection


def _projected_minute_averages(
    state: ReplayState, interval: MinutePeriod, before: str, projection: dict[str, Any],
    start: str, end: str, periods: list[int],
) -> dict[str, Any]:
    rows = projection["rows"]
    if projection["forming"] is not None:
        rows = [*rows, projection["forming"]]
    # 用图表相同的已揭晓收价计算均线。盘中查询的截止时点可以早于 K 线标签。
    cursor, missing = before, max(periods)
    pages = []
    while missing > 0:
        page, more = replay_market.history(state.symbol, interval, cursor, min(1000, max(300, missing)),
                                           state.minute_versions)
        if not page:
            break
        pages.append(page)
        missing -= sum(row["date"] < start for row in page)
        if not more:
            break
        cursor = page[0]["date"]
    rows = [row for page in reversed(pages) for row in page] + rows
    dates = [row["date"] for row in rows]
    prefix = [0.0]
    for row in rows:
        prefix.append(prefix[-1] + row["close"])

    def item(index: int) -> dict[str, Any]:
        count = index + 1
        return {"date": dates[index], "values": {
            str(period): (prefix[count] - prefix[count - period]) / period if count >= period else None
            for period in periods
        }}

    first = bisect_left(dates, start)
    after = bisect_right(dates, end)
    return {"rows": [item(index) for index in range(first, after)], "previous": item(first - 1) if first else None}


def _pin_minutes(state: ReplayState, *, starting: str | None = None) -> bool:
    missing = tuple(period for period in MINUTE_PERIODS if period not in state.minute_versions)
    versions = replay_market.versions(state.symbol, missing)
    state.minute_versions.update(versions)
    if starting is not None:
        state.minute_version_starts.update(dict.fromkeys(versions, starting))
    return bool(versions)


def _day_versions(state: ReplayState, trade_date: str) -> dict[str, str]:
    return {period: version for period, version in state.minute_versions.items()
            if state.minute_version_starts.get(period, "") <= trade_date}


def _market_day(state: ReplayState, row: dict[str, Any]) -> ReplayMarketDay:
    return replay_market.day(state.symbol, row, _day_versions(state, row["date"]))


def _advance_timeline(
    connection: sqlite3.Connection, state: ReplayState, snapshot: DetailSnapshot,
    period: ReplayPeriod, steps: int, *, close_only: bool, end_index: int | None = None,
    pause_at_deadline: bool = False, sell_on_finish: bool = False,
    legacy: bool = False, daily_changed: bool = False,
) -> dict[str, Any]:
    last_index = len(snapshot.rows) - 1 if end_index is None else end_index
    updates = {name: {"rows": [], "forming": None, "opening": None} for name in PERIODS}
    previous_key = event_key(state.clock, "open" if state.phase == "open" else "close")
    previous_closed_index = state.last_closed_index
    row = snapshot.rows[state.row_index]
    day = _market_day(state, row) if previous_closed_index < state.row_index else ReplayMarketDay(row, [], [])
    position = bisect_right(day.events, previous_key, key=lambda event: event.key) - 1
    source_key = _execution_source(day, snapshot)
    previous_source_key = previous_key if day.events and (
        state.execution_source != source_key if state.execution_source is not None else day.source_changed or daily_changed
    ) else None
    pending_update = False
    discovered_sources = False
    calendar_focus = period in CALENDAR_PERIODS

    def publish() -> None:
        event = day.events[position]
        versions = _day_versions(state, day.row["date"])
        for name in ("daily",) if legacy else PERIODS:
            projection = day.projection(name, event)
            if name == "daily":
                rows = projection["rows"] if state.row_index > previous_closed_index else []
            else:
                rows = [row for row in projection["rows"]
                        if event_key(chart_close_timestamp(name, row["date"]), "close") > previous_key]
                rows = replay_market.closed_indicators(state.symbol, name, rows, versions)
            updates[name]["rows"].extend(rows)
            updates[name]["forming"] = projection["forming"]
            updates[name]["opening"] = projection["opening"]

    if not sell_on_finish or previous_closed_index != last_index:
        _leave_decision_point(connection, state)
    remaining = 1 if close_only else steps
    while remaining:
        active_period = period if period in day.periods else "daily"
        target = next((
            index for index in range(position + 1, len(day.events))
            if (
                active_period in day.events[index].periods
                and (not close_only or day.events[index].phase == "close")
            ) or "daily" in day.events[index].periods
        ), None)
        if target is None:
            if pending_update:
                publish()
                pending_update = False
            if state.row_index == last_index:
                _finish(connection, state, "completed", sell_on_finish=sell_on_finish)
                break
            next_index = state.row_index + 1
            row = snapshot.rows[next_index]
            if not discovered_sources and _first_visit(state, next_index):
                # 补入的周期只能从下一交易日开始驱动时钟，已经推进的日期沿用原时间轴。
                _pin_minutes(state, starting=None if state.phase == "ready" else row["date"])
                discovered_sources = True
            day = _market_day(state, row)
            source_key = _execution_source(day, snapshot)
            previous_source_key = None
            state.row_index = next_index
            state.date = day.row["date"]
            state.bought_today = 0
            position = -1
            continue
        _check_conditions(connection, state, day, position + 1, target + 1, previous_source_key=previous_source_key)
        position = target
        event = day.events[position]
        state.timestamp = None if legacy else event.timestamp
        state.execution_source = source_key
        state.price = Decimal(str(event.price))
        state.phase = event.phase
        state.previous_close = _previous_close(snapshot, state.row_index)
        state.bar = day.row if state.last_closed_index == state.row_index else None
        state.minute_available = bool(day.minutes)
        state.available_periods = list(day.periods)
        state.decision_periods = list(event.periods)
        if "daily" in event.periods:
            state.decision_periods.extend(calendar_decisions(snapshot.dates, state.row_index, state.replay_clock))
        state.decided = False
        state.next_delay_seconds = trading_seconds_between(event, day.events[position + 1]) if position + 1 < len(day.events) else 0
        pending_update = True
        closed_index = state.last_closed_index
        at_end = closed_index == last_index
        if at_end and (pause_at_deadline or (calendar_focus and period not in state.decision_periods)):
            break
        if (period in state.decision_periods if calendar_focus else active_period in state.decision_periods) and (
            not close_only or event.phase == "close"
        ):
            remaining -= 1
            if not calendar_focus and period != active_period:
                break
        if remaining and (not sell_on_finish or not at_end):
            _leave_decision_point(connection, state)
    if pending_update:
        publish()
    return updates


def _execution_source(day: ReplayMarketDay, snapshot: DetailSnapshot) -> str:
    return f"{day.interval}:{day.source_version}" if day.minutes else f"daily:{snapshot.version}"
