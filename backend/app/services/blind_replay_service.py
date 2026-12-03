from __future__ import annotations

import json
import random
import re
import sqlite3
from bisect import bisect_left
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass, replace
from datetime import date, datetime
from decimal import Decimal
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import duckdb

from app.core.config import blind_replay_data_path, default_market_library_scope, market_data_path, market_library_scope
from app.services.detail_service import DetailDataUnavailableError, _instrument_names, get_detail_snapshot
from app.services.detail_snapshot import DetailSnapshot
from app.services.market_source import connect_daily, daily_source
from app.services.replay_conditions import ConditionalOrderTerms
from app.services.replay_service import (
    Action, Phase, ReplayConflictError, ReplayNotFoundError, ReplayService, ReplayState, ReplayStorageUnavailableError,
    _apply_action, _build_report, _check_market_library, _finish, _new_replay_state, _order_records, _require_market_library,
    _response, _save, _session_snapshot, _uses_market_library,
)
from app.services.replay_timeline import ReplayPeriod


BlindPeriod = Literal["month", "half_year", "year", "two_years", "unlimited"]
PERIOD_LENGTHS: dict[BlindPeriod, int | None] = {
    "month": 21, "half_year": 126, "year": 252, "two_years": 504, "unlimited": None,
}
_DAY_KEY_BASE = 1_000_000_000
EXTENSION_DAYS = 21
_DATE_FIELDS = {"date", "start_date", "end_date", "timestamp", "start", "end", "submitted_at", "closed_at", "as_of"}
_BLIND_REPLAY_SCHEMA_VERSION = 2
_BLIND_REPLAY_SCHEMA_STATEMENTS = (
    """
    CREATE TABLE IF NOT EXISTS blind_replay_settings (
        id TEXT PRIMARY KEY REFERENCES replay_sessions(id),
        period TEXT NOT NULL,
        first_index INTEGER NOT NULL,
        dates TEXT NOT NULL,
        revealed INTEGER NOT NULL DEFAULT 0
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS blind_replay_rules (
        id TEXT PRIMARY KEY REFERENCES blind_replay_settings(id),
        allow_extension INTEGER NOT NULL,
        sell_on_finish INTEGER NOT NULL,
        show_real_dates INTEGER NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS training_account_notes (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES blind_replay_settings(id),
        period TEXT NOT NULL,
        date TEXT NOT NULL,
        order_index INTEGER,
        tag TEXT NOT NULL,
        text TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS training_account_summaries (
        session_id TEXT PRIMARY KEY REFERENCES blind_replay_settings(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        source_key TEXT NOT NULL,
        statistics TEXT NOT NULL,
        trend TEXT NOT NULL
    )
    """,
)


@lru_cache(maxsize=1)
def _symbol_counts(path: Path, version: str | tuple[int, int]) -> tuple[tuple[str, int], ...]:
    with connect_daily(path) as connection:
        return tuple(connection.execute(
            """SELECT symbol, count(*) FROM daily_bars
               WHERE regexp_full_match(symbol, '[0-9]{6}[.](SH|SZ|BJ)') GROUP BY symbol""",
        ).fetchall())


def _available_starts(dates: tuple[str, ...], used: set[str], length: int | None) -> range | list[int]:
    if length is None:
        # 无期限的场次仍可以走到行情末尾，只能从最后一段连续未练行情抽取。
        for index in range(len(dates) - 1, 0, -1):
            if dates[index] in used:
                return range(index + 1, len(dates))
        return range(1, len(dates))
    if not used:
        return range(1, len(dates) - length + 1)
    starts = []
    consecutive = 0
    for index in range(len(dates) - 1, 0, -1):
        consecutive = 0 if dates[index] in used else consecutive + 1
        if consecutive >= length:
            starts.append(index)
    return starts


def _choose_start(period: BlindPeriod, coverage: dict[str, set[str]]) -> tuple[DetailSnapshot, int, int]:
    try:
        path, revision = daily_source(market_data_path())
        if path is None:
            raise DetailDataUnavailableError("当前行情库没有日线数据，请先导入日 K。")
        if revision is None:
            info = path.stat()
            counts = _symbol_counts(path, (info.st_mtime_ns, info.st_size))
        else:
            counts = _symbol_counts(path, revision)
    except (duckdb.Error, OSError) as exc:
        raise DetailDataUnavailableError("无法读取本地日线标的目录。") from exc
    length = PERIOD_LENGTHS[period]
    candidates = [symbol for symbol, count in counts if count >= (length or 1) + 1]
    random.shuffle(candidates)
    for symbol in candidates:
        snapshot = get_detail_snapshot(symbol)
        starts = _available_starts(snapshot.dates, coverage.get(symbol, set()), length)
        if starts:
            first = random.choice(starts)
            last = first + length - 1 if length else len(snapshot.rows) - 1
            return snapshot, first, last
    raise ValueError("没有满足所选周期的连续未练行情，请试试其他训练期限。")


@dataclass(frozen=True)
class BlindCalendar:
    period: BlindPeriod
    first: int
    dates: tuple[str, ...]
    revealed: bool
    allow_extension: bool = False
    sell_on_finish: bool = False
    show_real_dates: bool = False

    @property
    def uses_real_dates(self) -> bool:
        return self.revealed or self.show_real_dates

    def at_deadline(self, state: ReplayState) -> bool:
        return self.allow_extension and state.last_closed_index == len(self.dates) - 1

    def encode(self, value: str) -> str | None:
        if self.uses_real_dates:
            return value
        day, separator, clock = value.partition("T")
        index = bisect_left(self.dates, day)
        if index >= len(self.dates) or self.dates[index] != day:
            return None
        key = _DAY_KEY_BASE + index - self.first + 1
        return f"{key:010d}{separator}{clock}"

    def decode(self, value: str | None) -> str | None:
        if value is None:
            return None
        day, separator, clock = value.partition("T")
        if self.uses_real_dates:
            day = date.fromisoformat(day).isoformat()
        else:
            if not re.fullmatch(r"[0-9]{10}", day):
                raise ValueError("匿名时间无效。")
            index = int(day) - _DAY_KEY_BASE + self.first - 1
            if not 0 <= index < len(self.dates):
                raise ValueError("匿名时间超出本局范围。")
            day = self.dates[index]
        if separator:
            if not re.fullmatch(r"[0-9]{2}:[0-9]{2}:[0-9]{2}", clock):
                raise ValueError("盘中时间无效。")
            return datetime.fromisoformat(f"{day}T{clock}").isoformat()
        return day

    def project(self, payload: Any) -> Any:
        """行情桶、成交和报告都使用同一组交易日序。"""
        if self.uses_real_dates:
            return payload
        if isinstance(payload, list):
            return [mapped for value in payload if (mapped := self.project(value)) is not None]
        if not isinstance(payload, dict):
            return payload
        result = {}
        for key, value in payload.items():
            if key == "symbol":
                continue
            if key == "chart_dates":
                result[key] = {period: self.encode(bar) for period, bar in value.items()}
            elif isinstance(value, str) and (key in _DATE_FIELDS or key.endswith("_date")):
                result[key] = self.encode(value)
                if key == "date" and result[key] is None:
                    return None
            else:
                result[key] = self.project(value)
        if "calendar_days" in result:
            result["calendar_days"] = int(result["end"][:10]) - int(result["start"][:10])
        return result


class BlindReplayService:
    def __init__(self) -> None:
        self._replay = ReplayService(blind_replay_data_path)
        self._initialized_path: Path | None = None

    def initialize_storage(self) -> None:
        """启动时同时迁移基础盲测表和训练账户附加表。"""
        path = self._replay._path_provider().resolve()
        self._replay.initialize_storage()
        try:
            with closing(sqlite3.connect(path, timeout=5.0)) as connection, connection:
                connection.execute("PRAGMA foreign_keys = ON")
                version = connection.execute("PRAGMA user_version").fetchone()[0]
                if version < _BLIND_REPLAY_SCHEMA_VERSION:
                    connection.execute("BEGIN IMMEDIATE")
                    try:
                        for statement in _BLIND_REPLAY_SCHEMA_STATEMENTS:
                            connection.execute(statement)
                        connection.execute(f"PRAGMA user_version = {_BLIND_REPLAY_SCHEMA_VERSION}")
                    except Exception:
                        connection.rollback()
                        raise
                    else:
                        connection.commit()
            self._initialized_path = path
        except (OSError, sqlite3.Error) as exc:
            raise ReplayStorageUnavailableError("无法初始化匿名盲测记录，请检查本地数据目录。") from exc

    @contextmanager
    def _connect(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        if write:
            path = self._replay._path_provider().resolve()
            if self._initialized_path != path or not path.is_file():
                self.initialize_storage()
        with self._replay._connect(write=write) as connection:
            yield connection

    @staticmethod
    def _rounds(
        connection: sqlite3.Connection, session_id: str | None = None, *, active_library: str | None = None,
        ended_ids: list[str] | None = None,
    ) -> Iterator[tuple[ReplayState, BlindCalendar]]:
        sessions = "replay_sessions"
        filters = ""
        arguments = ()
        ordering = " ORDER BY replay_sessions.rowid DESC"
        if session_id is not None:
            filters = " WHERE replay_sessions.id = ?"
            arguments = (session_id,)
        elif ended_ids is not None:
            placeholders = ", ".join("?" for _ in ended_ids)
            filters = f" WHERE replay_sessions.id IN ({placeholders}) AND replay_sessions.status <> 'active'"
            arguments = tuple(ended_ids)
            ordering = ""
        elif active_library is not None:
            filters = """ WHERE replay_sessions.status = 'active'
                          AND COALESCE(json_extract(state, '$.market_library'), '') IN (?, ?)"""
            legacy_library = "" if active_library == default_market_library_scope() else active_library
            arguments = (active_library, legacy_library)
            # 若旧记录里有多条活动场次，沿用列表最终返回最早记录的行为。
            ordering = " ORDER BY replay_sessions.rowid LIMIT 1"
        query = f"""SELECT state, period, first_index, dates, revealed,
                           allow_extension, sell_on_finish, show_real_dates
                    FROM {sessions} JOIN blind_replay_settings USING (id)
                    LEFT JOIN blind_replay_rules USING (id)
                    {filters}{ordering}"""
        for state, period, first, dates, revealed, allow_extension, sell_on_finish, show_real_dates in connection.execute(
            query, arguments,
        ):
            yield ReplayState.deserialize(state), BlindCalendar(
                period, first, tuple(json.loads(dates)), bool(revealed),
                bool(allow_extension), bool(sell_on_finish), bool(show_real_dates),
            )

    def _load(self, connection: sqlite3.Connection, session_id: str) -> tuple[ReplayState, BlindCalendar]:
        result = next(self._rounds(connection, session_id), None)
        if result is None:
            raise ReplayNotFoundError("该匿名盲测场次不存在。")
        return result

    def _covered_dates(self, connection: sqlite3.Connection) -> dict[str, set[str]]:
        scope = market_library_scope()
        coverage: dict[str, set[str]] = {}
        for state, calendar in self._rounds(connection):
            if not _uses_market_library(state, scope):
                continue
            furthest = max(state.row_index, state.furthest_revealed_index or state.row_index)
            covered = calendar.dates[calendar.first:furthest + 1]
            if covered:
                coverage.setdefault(state.symbol, set()).update(covered)
        return coverage

    @staticmethod
    def _public(calendar: BlindCalendar, state: ReplayState, session: dict[str, Any]) -> dict[str, Any]:
        result = calendar.project(session)
        if calendar.revealed:
            symbol = session["symbol"]
            name = None
            try:
                if _uses_market_library(state, market_library_scope()):
                    name = _instrument_names().get(symbol)
            except DetailDataUnavailableError:
                pass
            result["identity"] = {"symbol": symbol, "name": name}
        result.pop("symbol", None)
        result["test_period"] = calendar.period
        result["sell_on_finish"] = calendar.sell_on_finish
        result["show_real_dates"] = calendar.show_real_dates
        result["awaiting_deadline"] = state.status == "active" and calendar.at_deadline(state)
        if state.status == "active" and calendar.period != "unlimited":
            last_index = len(calendar.dates) - 1
            result["period_progress"] = {
                "remaining_days": last_index - state.last_closed_index,
                "final_day": state.row_index == last_index,
            }
        return result

    def list_sessions(self) -> dict[str, Any]:
        active = None
        history = []
        scope = market_library_scope()
        with self._connect() as connection:
            for state, calendar in self._rounds(connection):
                if state.status == "active":
                    if _uses_market_library(state, scope):
                        active = self._public(calendar, state, _response(connection, state))
                else:
                    history.append(self._public(calendar, state, _response(connection, state)))
        return {"active": active, "history": history}

    def active_session(self) -> dict[str, Any] | None:
        scope = market_library_scope()
        if scope is None:
            return None
        with self._connect() as connection:
            active = next(self._rounds(connection, active_library=scope), None)
            if active is None:
                return None
            state, calendar = active
            return self._public(calendar, state, _response(connection, state))

    def get_session(self, session_id: str) -> dict[str, Any]:
        with self._connect() as connection:
            state, calendar = self._load(connection, session_id)
            if state.status == "active":
                _check_market_library(state)
            return self._public(calendar, state, _response(connection, state))

    def delete_session(self, session_id: str, revision: int) -> None:
        with self._connect(write=True) as connection:
            saved = next(self._rounds(connection, session_id), None)
            if saved is None:
                return
            state, _ = saved
            if state.revision != revision:
                raise ReplayConflictError("这局盲测已更新，请重新读取训练历史后再删除。")
            connection.execute("DELETE FROM training_account_notes WHERE session_id = ?", (session_id,))
            connection.execute("DELETE FROM replay_orders WHERE session_id = ?", (session_id,))
            connection.execute("DELETE FROM blind_replay_rules WHERE id = ?", (session_id,))
            connection.execute("DELETE FROM blind_replay_settings WHERE id = ?", (session_id,))
            connection.execute("DELETE FROM replay_sessions WHERE id = ?", (session_id,))

    def start(
        self, *, period: BlindPeriod, initial_cash: Decimal, commission_rate: Decimal,
        active_id: str | None, revision: int | None, allow_extension: bool = False,
        sell_on_finish: bool = False, show_real_dates: bool = False,
    ) -> dict[str, Any]:
        scope = _require_market_library()
        allow_extension = allow_extension and period != "unlimited"
        with self._connect(write=True) as connection:
            active_round = next(((state, calendar) for state, calendar in self._rounds(connection)
                                 if state.status == "active" and _uses_market_library(state, scope)), None)
            active = active_round[0] if active_round else None
            if (active_id, revision) != ((active.id, active.revision) if active else (None, None)):
                raise ReplayConflictError("当前匿名盲测进度已更新，请重新读取。")
            snapshot, first, last = _choose_start(period, self._covered_dates(connection))
            state = _new_replay_state(snapshot.symbol, snapshot, first, initial_cash, commission_rate, scope)
            calendar = BlindCalendar(
                period, first, snapshot.dates[:last + 1], False, allow_extension, sell_on_finish, show_real_dates,
            )
            if active_round:
                active, active_calendar = active_round
                _finish(connection, active, "ended_early", sell_on_finish=active_calendar.sell_on_finish)
                active.revision += 1
                _save(connection, active)
            _save(connection, state)
            connection.execute("""
                INSERT INTO blind_replay_settings (id, period, first_index, dates) VALUES (?, ?, ?, ?)
            """, (state.id, period, first, json.dumps(calendar.dates)))
            connection.execute("""
                INSERT INTO blind_replay_rules (id, allow_extension, sell_on_finish, show_real_dates)
                VALUES (?, ?, ?, ?)
            """, (state.id, allow_extension, sell_on_finish, show_real_dates))
            return self._public(calendar, state, _response(connection, state))

    def reveal(self, session_id: str, *, revealed: bool, revision: int) -> dict[str, Any]:
        with self._connect(write=True) as connection:
            state, calendar = self._load(connection, session_id)
            if state.status == "active" or state.revision != revision:
                raise ReplayConflictError("请在本局结束后切换时间显示。")
            connection.execute("UPDATE blind_replay_settings SET revealed = ? WHERE id = ?", (revealed, session_id))
            state.revision += 1
            _save(connection, state)
            return self._public(
                replace(calendar, revealed=revealed),
                state, _response(connection, state),
            )

    def apply_action(
        self, session_id: str, *, revision: int, action: Action, shares: int | None,
        target_percent: Decimal | None, sell_all: bool, steps: int, interval: ReplayPeriod | None,
        condition: ConditionalOrderTerms | None = None,
        condition_id: str | None = None,
    ) -> dict[str, Any]:
        with self._connect(write=True) as connection:
            state, calendar = self._load(connection, session_id)
            if state.status != "active" or state.revision != revision:
                raise ReplayConflictError("当前匿名盲测进度已更新，请重新读取。")
            at_deadline = calendar.at_deadline(state)
            if at_deadline and action in ("advance", "advance_close", "tick"):
                raise ValueError("已到本局期限，请选择延长或结束。")
            state, result = _apply_action(
                connection, state, action, shares, target_percent, sell_all, steps, interval or "daily",
                condition=condition, condition_id=condition_id, end_index=len(calendar.dates) - 1,
                pause_at_deadline=calendar.allow_extension,
                sell_on_finish=calendar.sell_on_finish, finish_status="completed" if at_deadline else "ended_early",
            )
            return self._public(calendar, state, result)

    def extend(self, session_id: str, revision: int) -> dict[str, Any]:
        with self._connect(write=True) as connection:
            state, calendar = self._load(connection, session_id)
            if state.status != "active" or state.revision != revision:
                raise ReplayConflictError("当前匿名盲测进度已更新，请重新读取。")
            if not calendar.at_deadline(state):
                raise ValueError("本局尚未到达可延长的期限。")
            snapshot = _session_snapshot(connection, state, resume=True)
            start = len(calendar.dates)
            extra = snapshot.dates[start:start + EXTENSION_DAYS]
            covered = self._covered_dates(connection).get(state.symbol, set())
            if len(extra) != EXTENSION_DAYS or covered.intersection(extra):
                raise ValueError("后续连续未练行情不足，无法延长 1 个月。")
            calendar = replace(calendar, dates=calendar.dates + extra)
            connection.execute("UPDATE blind_replay_settings SET dates = ? WHERE id = ?",
                               (json.dumps(calendar.dates), session_id))
            state.revision += 1
            _save(connection, state)
            return self._public(calendar, state, _response(connection, state))

    def _context(self, session_id: str) -> tuple[ReplayState, BlindCalendar]:
        with self._connect() as connection:
            return self._load(connection, session_id)

    def supplement_symbol(self, session_id: str) -> str:
        state, _ = self._context(session_id)
        _check_market_library(state)
        return state.symbol

    def drawing_calendar(self, session_id: str, revision: int) -> dict[str, Any]:
        state, calendar = self._context(session_id)
        if state.status == "active" or not calendar.uses_real_dates or state.revision != revision:
            raise ReplayConflictError("请先揭晓本局日期，再读取绘图定位。")
        return {"first_day": 1 - calendar.first, "dates": calendar.dates[:state.row_index + 1]}

    def bars(
        self, session_id: str, *, interval: ReplayPeriod, before: str | None, through: str | None,
        through_phase: Phase | None, limit: int,
    ) -> dict[str, Any]:
        state, calendar = self._context(session_id)
        result = self._replay.bars(
            state.symbol, session_id, interval=interval, before=calendar.decode(before),
            through=calendar.decode(through), through_phase=through_phase, limit=limit,
        )
        return calendar.project(result)

    def moving_averages(
        self, session_id: str, *, interval: ReplayPeriod, start: str, end: str, periods: str,
        through: str | None, through_phase: Phase | None,
    ) -> dict[str, Any]:
        state, calendar = self._context(session_id)
        result = self._replay.timeline_moving_averages(
            state.symbol, session_id, interval=interval, start=calendar.decode(start), end=calendar.decode(end),
            periods=periods, through=calendar.decode(through), through_phase=through_phase,
        )
        return calendar.project(result)

    def time_sharing(
        self, session_id: str, *, days: int, through: str | None, through_phase: Phase | None,
        previous: str | None = None, previous_phase: Phase | None = None, source_version: str | None = None,
    ) -> dict[str, Any]:
        state, calendar = self._context(session_id)
        result = self._replay.time_sharing(
            state.symbol, session_id, days=days, through=calendar.decode(through), through_phase=through_phase,
            previous=calendar.decode(previous), previous_phase=previous_phase, source_version=source_version,
        )
        result.pop("symbol", None)
        return calendar.project(result)

    def range_statistics(self, session_id: str, *, start: str, end: str, through: str | None) -> dict[str, Any]:
        state, calendar = self._context(session_id)
        limit = calendar.decode(through)
        result = self._replay.range_statistics(
            state.symbol, session_id, start=date.fromisoformat(calendar.decode(start)),
            end=date.fromisoformat(calendar.decode(end)), through=date.fromisoformat(limit) if limit else None,
        )
        result = calendar.project(result)
        result.pop("symbol", None)
        return result

    def order_quantities(
        self, session_id: str, *, revision: int, percentages: list[Decimal], interval: ReplayPeriod | None,
        for_condition: bool = False,
    ) -> dict[str, Any]:
        state, _ = self._context(session_id)
        return self._replay.order_quantities(
            state.symbol, session_id, revision=revision, percentages=percentages, interval=interval,
            for_condition=for_condition,
        )

    def report(self, session_id: str, revision: int | None = None) -> dict[str, Any]:
        with self._connect() as connection:
            state, calendar = self._load(connection, session_id)
            if revision is not None and state.revision != revision:
                raise ReplayConflictError("匿名盲测进度已更新，请重新读取场次。")
            orders = _order_records(connection, state.id)
        return calendar.project(_build_report(state, orders))
