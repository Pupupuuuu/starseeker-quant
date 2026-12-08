from __future__ import annotations

import json
import sqlite3
from bisect import bisect_left, bisect_right
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from dataclasses import asdict, dataclass
from datetime import date, datetime, timezone
from decimal import Decimal
from hashlib import sha256
from math import fsum
from pathlib import Path
from threading import Lock
from typing import Any
from uuid import uuid4

from app.core.config import blind_replay_data_path, default_market_library_scope, market_library_scope
from app.services.detail_indicators import add_detail_indicators
from app.services.detail_service import DetailDataUnavailableError, get_detail_snapshot
from app.services.detail_snapshot import DetailSnapshot, _snapshot
from app.services.moving_average_service import MovingAverageService
from app.services.range_statistics_service import RangeStatisticsService
from app.services.replay_execution import _fill, _money
from app.services.replay_report import build_replay_report
from app.services.replay_service import ReplayConflictError, ReplayNotFoundError, ReplayState, ReplayStorageUnavailableError
from app.services.training_account_service import _session_trend, _trade_summary
from app.services.user_strategy import UserStrategy, load_v1, v1_available


_CASE_COUNT = 100
_PRICE_FIELDS = ("open", "high", "low", "close")
_BAR_FIELDS = ("date", *_PRICE_FIELDS, "volume_shares", "amount_cny")
_RUNNING_BATCHES: set[tuple[Path, str]] = set()
_RUNNING_LOCK = Lock()
_SCHEMA = """
CREATE TABLE IF NOT EXISTS strategy_batches (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    created_at TEXT NOT NULL,
    strategy TEXT,
    aggregate TEXT
);
CREATE TABLE IF NOT EXISTS strategy_sessions (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES strategy_batches(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    source_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    session TEXT NOT NULL,
    report TEXT NOT NULL,
    bars TEXT NOT NULL,
    audit TEXT NOT NULL,
    UNIQUE(batch_id, ordinal),
    UNIQUE(batch_id, source_id)
);
"""


@dataclass(frozen=True, slots=True)
class _Window:
    state: ReplayState
    period: str
    first: int
    dates: tuple[str, ...]
    sell_on_finish: bool
    benchmark: float | None


@dataclass(frozen=True, slots=True)
class _Case:
    source_id: str
    initial_cash: Decimal
    final_equity: Decimal
    summary: dict[str, Any]
    session: dict[str, Any]
    report: dict[str, Any]
    rows: list[dict[str, Any]]
    audit: dict[str, Any]
    manual_pnl: Decimal


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, default=str, separators=(",", ":"))


def _uri(path: Path, *, readonly: bool) -> str:
    return f"{path.resolve().as_uri()}?mode={'ro' if readonly else 'rwc'}"


class StrategyReplayService:
    """将命名的策略记录与手动盲测放在不同数据库。"""

    def __init__(
        self, *, manual_path: Path | None = None, path: Path | None = None,
        snapshot_provider: Callable[[str], DetailSnapshot] | None = None,
        strategy_directory: Path | None = None,
    ) -> None:
        self._manual_path = manual_path
        self._path = path
        self._snapshot_provider = snapshot_provider or get_detail_snapshot
        self._strategy_directory = strategy_directory

    def _v1_directory(self) -> Path:
        manual_path = self._manual_path or blind_replay_data_path()
        return self._strategy_directory or manual_path.parent / "strategies" / "v1"

    def strategy_availability(self) -> dict[str, bool]:
        return {"v1_available": v1_available(self._v1_directory())}

    def _storage_path(self) -> Path:
        return self._path or (self._manual_path or blind_replay_data_path()).with_name("strategy-replay.sqlite3")

    @contextmanager
    def _connect(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        manual_path = self._manual_path or blind_replay_data_path()
        path = self._storage_path()
        try:
            if path.resolve() == manual_path.resolve() or (
                path.exists() and manual_path.exists() and path.samefile(manual_path)
            ):
                raise ReplayStorageUnavailableError("策略记录必须使用独立的 SQLite 文件。")
            if write:
                path.parent.mkdir(parents=True, exist_ok=True)
            with closing(sqlite3.connect(_uri(path, readonly=not write), uri=True, timeout=5)) as connection:
                connection.row_factory = sqlite3.Row
                connection.execute("PRAGMA foreign_keys = ON")
                if write:
                    connection.executescript(_SCHEMA)
                else:
                    connection.execute("BEGIN")
                with connection:
                    yield connection
        except (OSError, sqlite3.Error) as exc:
            raise ReplayStorageUnavailableError("无法读取或保存独立策略记录，请检查本地数据目录。") from exc

    def _exists(self) -> bool:
        return self._storage_path().is_file()

    def list_batches(self) -> list[dict[str, Any]]:
        if not self._exists():
            return []
        with self._connect() as connection:
            rows = connection.execute("""
                SELECT b.*, (SELECT COUNT(*) FROM strategy_sessions s WHERE s.batch_id = b.id) AS session_count
                FROM strategy_batches b ORDER BY b.rowid DESC
            """).fetchall()
        return [_public_batch(row) for row in rows]

    def create_batch(self, name: str) -> dict[str, Any]:
        name = name.strip()
        if not name:
            raise ValueError("请输入记录名称。")
        batch_id = uuid4().hex
        with self._connect(write=True) as connection:
            try:
                connection.execute("""
                    INSERT INTO strategy_batches (id, name, created_at) VALUES (?, ?, ?)
                """, (batch_id, name, datetime.now(timezone.utc).isoformat(timespec="seconds")))
            except sqlite3.IntegrityError as exc:
                raise ReplayConflictError("已有同名记录，请更换记录名称。") from exc
            return _public_batch(_batch(connection, batch_id))

    def delete_batch(self, batch_id: str) -> None:
        self._require_storage()
        with self._connect(write=True) as connection:
            result = connection.execute("DELETE FROM strategy_batches WHERE id = ?", (batch_id,))
            if not result.rowcount:
                raise ReplayNotFoundError("该策略记录不存在。")

    def run_v1(self, batch_id: str) -> dict[str, Any]:
        self._require_storage()
        with _running_batch(self._storage_path().resolve(), batch_id):
            return self._run_v1(batch_id)

    def _run_v1(self, batch_id: str) -> dict[str, Any]:
        with self._connect() as connection:
            _require_empty(_batch(connection, batch_id))
        with load_v1(self._v1_directory()) as strategy:
            windows = self._original_windows()
            scope = _require_original_market_library(windows)
            execution = {
                "strategy": "V1",
                "engine_sha256": strategy.fingerprint,
                "market_library": scope,
                "price_basis": "vendor_qfq",
                "tradability_proxy": "positive_daily_volume",
                "price_limit_metadata": "unavailable",
                "history_input": "original_visible_history",
            }
            cases = [_run_case(window, execution, self._snapshot_provider, strategy) for window in windows]
        values = [(
            case.session["id"], batch_id, index, case.source_id, _json(case.summary), _json(case.session),
            _json(case.report), _json(case.rows), _json(case.audit),
        ) for index, case in enumerate(cases)]
        aggregate = _aggregate(cases)
        with self._connect(write=True) as connection:
            connection.execute("BEGIN IMMEDIATE")
            _require_empty(_batch(connection, batch_id))
            connection.executemany("""
                INSERT INTO strategy_sessions
                    (id, batch_id, ordinal, source_id, summary, session, report, bars, audit)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, values)
            connection.execute("""
                UPDATE strategy_batches SET strategy = 'V1', aggregate = ? WHERE id = ?
            """, (_json(aggregate), batch_id))
            return _public_batch(_batch(connection, batch_id))

    def _original_windows(self) -> list[_Window]:
        path = self._manual_path or blind_replay_data_path()
        try:
            with closing(sqlite3.connect(_uri(path, readonly=True), uri=True, timeout=5)) as connection:
                rows = connection.execute("""
                    SELECT s.state, b.period, b.first_index, b.dates, r.sell_on_finish, c.statistics
                    FROM replay_sessions s JOIN blind_replay_settings b USING (id)
                    LEFT JOIN blind_replay_rules r USING (id)
                    LEFT JOIN training_account_summaries c ON c.session_id = s.id
                        AND c.revision = COALESCE(json_extract(s.state, '$.revision'), 0)
                    WHERE s.status IN ('completed', 'ended_early')
                      AND json_extract(s.state, '$.row_index') >= b.first_index
                    ORDER BY s.rowid LIMIT ?
                """, (_CASE_COUNT,)).fetchall()
        except (OSError, sqlite3.Error) as exc:
            raise ReplayStorageUnavailableError("无法只读原始盲测记录。") from exc
        if len(rows) != _CASE_COUNT:
            raise ValueError(f"需要原始 {_CASE_COUNT} 局已结算盲测，目前找到 {len(rows)} 局。")
        windows = []
        for payload, period, first, calendar, sell_on_finish, statistics in rows:
            state = ReplayState.deserialize(payload)
            dates = tuple(json.loads(calendar))[:state.row_index + 1]
            if (
                state.phase != "close" or state.clock[11:] != "15:00:00"
                or not 0 <= first <= state.row_index < len(dates)
                or dates[first] != state.start_date or dates[-1] != state.date
            ):
                raise ValueError(f"{state.symbol} 的原始窗口无法按日线收盘结算复现。")
            benchmark = json.loads(statistics).get("market_return") if statistics else None
            windows.append(_Window(state, period, first, dates, bool(sell_on_finish), benchmark))
        return windows

    def account(self, batch_id: str, include_trends: bool = True) -> dict[str, Any]:
        self._require_storage()
        with self._connect() as connection:
            _batch(connection, batch_id)
            summaries = [json.loads(row[0]) for row in connection.execute("""
                SELECT summary FROM strategy_sessions WHERE batch_id = ? ORDER BY ordinal DESC
            """, (batch_id,))]
        if not include_trends:
            for summary in summaries:
                summary["trend"] = None
        return {"sessions": summaries, "notes": []}

    def sessions(self, batch_id: str, session_ids: list[str]) -> list[dict[str, Any]]:
        self._require_storage()
        requested = list(dict.fromkeys(session_ids))
        with self._connect() as connection:
            _batch(connection, batch_id)
            by_id = {
                row["id"]: json.loads(row["summary"]) for row in connection.execute("""
                    SELECT id, summary FROM strategy_sessions
                    WHERE batch_id = ? AND id IN (SELECT value FROM json_each(?))
                """, (batch_id, _json(requested)))
            }
        return [by_id[session_id] for session_id in requested if session_id in by_id]

    def session(self, session_id: str) -> dict[str, Any]:
        return self._read_case(session_id, "session")[0]

    def report(self, session_id: str, revision: int | None = None) -> dict[str, Any]:
        session, report = self._read_case(session_id, "session", "report")
        if revision is not None and revision != session["revision"]:
            raise ReplayConflictError("该策略场次已更新，请重新读取。")
        return report

    def audit(self, session_id: str) -> dict[str, Any]:
        return self._read_case(session_id, "audit")[0]

    def bars(
        self, session_id: str, *, interval: str, before: str | None, through: str | None,
        through_phase: str | None, limit: int,
    ) -> dict[str, Any]:
        _require_daily(interval)
        snapshot = self._snapshot(session_id)
        end, opening = _visible(snapshot, through, through_phase)
        if before is not None:
            day = _date_part(before)
            end = bisect_left(snapshot.dates, day, hi=end)
            if opening is not None and opening["date"] >= day:
                opening = None
        start = max(0, end - limit)
        return {"rows": list(snapshot.rows[start:end]), "has_more": start > 0,
                "opening": opening, "forming": None}

    def moving_averages(
        self, session_id: str, *, interval: str, start: str, end: str, periods: str,
        through: str | None, through_phase: str | None,
    ) -> dict[str, Any]:
        _require_daily(interval)
        snapshot = self._snapshot(session_id)
        count, _ = _visible(snapshot, through, through_phase)
        return MovingAverageService().calculate_visible(
            snapshot, date.fromisoformat(_date_part(start)), date.fromisoformat(_date_part(end)), periods, count,
        )

    def range_statistics(
        self, session_id: str, *, start: str, end: str, through: str | None,
    ) -> dict[str, Any]:
        snapshot = self._snapshot(session_id)
        count, _ = _visible(snapshot, through, None)
        return RangeStatisticsService().calculate_visible(
            snapshot, date.fromisoformat(_date_part(start)), date.fromisoformat(_date_part(end)), count,
        )

    def _snapshot(self, session_id: str) -> DetailSnapshot:
        session, rows = self._read_case(session_id, "session", "bars")
        return _snapshot(session["identity"]["symbol"], session_id, rows)

    def _read_case(self, session_id: str, *columns: str) -> list[Any]:
        self._require_storage()
        with self._connect() as connection:
            row = connection.execute(
                f"SELECT {', '.join(columns)} FROM strategy_sessions WHERE id = ?", (session_id,),
            ).fetchone()
        if row is None:
            raise ReplayNotFoundError("该策略场次不存在。")
        return [json.loads(value) for value in row]

    def _require_storage(self) -> None:
        if not self._exists():
            raise ReplayNotFoundError("还没有独立策略记录。")


def _batch(connection: sqlite3.Connection, batch_id: str) -> sqlite3.Row:
    row = connection.execute("""
        SELECT b.*, (SELECT COUNT(*) FROM strategy_sessions s WHERE s.batch_id = b.id) AS session_count
        FROM strategy_batches b WHERE b.id = ?
    """, (batch_id,)).fetchone()
    if row is None:
        raise ReplayNotFoundError("该策略记录不存在。")
    return row


def _public_batch(row: sqlite3.Row) -> dict[str, Any]:
    return {**dict(row), "aggregate": json.loads(row["aggregate"]) if row["aggregate"] else None}


def _require_empty(batch: sqlite3.Row) -> None:
    if batch["strategy"] is not None or batch["session_count"]:
        raise ReplayConflictError("该记录已经运行，请新增一条记录再运行。")


@contextmanager
def _running_batch(path: Path, batch_id: str) -> Iterator[None]:
    key = (path, batch_id)
    with _RUNNING_LOCK:
        if key in _RUNNING_BATCHES:
            raise ReplayConflictError("该记录正在运行，请等待本次运行完成。")
        _RUNNING_BATCHES.add(key)
    try:
        yield
    finally:
        with _RUNNING_LOCK:
            _RUNNING_BATCHES.remove(key)


def _require_original_market_library(windows: list[_Window]) -> str:
    active = market_library_scope()
    if active is None:
        raise ReplayConflictError("请先选择原始盲测所用的行情库，再运行 V1。")
    legacy = default_market_library_scope() if any(not window.state.market_library for window in windows) else None
    for window in windows:
        original = window.state.market_library or legacy
        if original != active:
            raise ReplayConflictError(
                f"{window.state.symbol} 的原盲测行情库与当前行情库不一致，请切回原库后运行 V1。"
            )
    return active


def _source_rows(
    window: _Window, snapshot_provider: Callable[[str], DetailSnapshot],
) -> tuple[list[dict[str, Any]], str]:
    symbol = window.state.symbol
    try:
        snapshot = snapshot_provider(symbol)
    except (OSError, DetailDataUnavailableError) as exc:
        raise ReplayStorageUnavailableError(f"无法读取 {symbol} 已导入的日 K。") from exc
    by_date = dict(zip(snapshot.dates, snapshot.rows, strict=True))
    if len(by_date) != len(snapshot.dates) or any(day not in by_date for day in window.dates):
        raise ValueError(f"{symbol} 的原始行情与保存的盲测交易日不一致。")

    rows = [{key: by_date[day][key] for key in _BAR_FIELDS} for day in window.dates]
    closing = Decimal(str(rows[-1]["close"]))
    if closing != window.state.price:
        raise ValueError(f"{symbol} 的日 K 期末价格与原始盲测不一致。")
    starting_open = Decimal(str(rows[window.first]["open"]))
    if not starting_open.is_finite() or starting_open <= 0:
        raise ValueError(f"{symbol} 的日 K 起始开盘价无效。")
    benchmark = (closing / starting_open - 1) * 100
    if window.benchmark is not None and abs(float(benchmark) - window.benchmark) > 1e-8:
        raise ValueError(f"{symbol} 的同期标的涨幅与原始盲测不一致。")
    return rows, snapshot.version


def _run_case(
    window: _Window, execution: dict[str, Any], snapshot_provider: Callable[[str], DetailSnapshot],
    strategy: UserStrategy,
) -> _Case:
    state = window.state
    rows, pinned_version = _source_rows(window, snapshot_provider)
    bars = [strategy.daily_bar(
        row["date"], *(Decimal(str(row[key])) for key in _PRICE_FIELDS), row["volume_shares"] > 0,
    ) for row in rows]
    result = strategy.run(
        bars, start_date=state.start_date, end_date=state.date, initial_cash=state.initial_cash,
        commission_rate=state.commission_rate, sell_on_finish=window.sell_on_finish,
    )
    if result.initial_cash != state.initial_cash:
        raise ReplayConflictError(f"{state.symbol} 的 V1 初始资金与原始盲测不一致。")
    if tuple(point.date for point in result.equity_curve) != window.dates[window.first:]:
        raise ReplayConflictError(f"{state.symbol} 的 V1 权益日期与原始盲测不一致。")
    for point, row in zip(result.equity_curve, rows[window.first:], strict=True):
        if point.equity != _money(point.cash + point.shares * Decimal(str(row["close"]))):
            raise ReplayConflictError(f"{state.symbol} 的 V1 权益与收盘现金和持仓不一致：{point.date}。")
    final = result.equity_curve[-1]
    fills, bought_today = _orders(result, state.initial_cash, state.commission_rate)
    session_id = uuid4().hex
    summary, report = _reports(window, rows, result, fills, session_id)
    pinned_digest = sha256(_json(rows).encode()).hexdigest()
    add_detail_indicators(rows)
    session = {
        "id": session_id, "symbol": state.symbol, "identity": summary["identity"],
        "revision": 0, "status": state.status, "phase": "close",
        "timestamp": state.clock, "available_periods": ["daily"], "decision_periods": [],
        "start_date": state.start_date, "date": state.date, "price": float(state.price),
        "previous_close": rows[-2]["close"] if len(rows) > 1 else None,
        "initial_cash": float(state.initial_cash), "commission_rate": float(state.commission_rate),
        "cash": float(final.cash), "shares": final.shares, "sellable_shares": final.shares - bought_today,
        "equity": summary["final_equity"], "pnl": summary["pnl"], "return_percent": summary["return_percent"],
        "decided": True, "can_rewind_day": False, "limits_verified": False, "orders": fills,
        "conditional_orders": [], "bar": rows[-1], "has_history": True,
        "test_period": window.period, "awaiting_deadline": False, "sell_on_finish": window.sell_on_finish,
        "show_real_dates": True,
    }
    manual_pnl = _money(state.cash + state.price * state.shares) - state.initial_cash
    audit = {
        **execution, "source_session_id": state.id, "source_snapshot_version": state.snapshot_version,
        "pinned_snapshot_version": pinned_version, "pinned_daily_sha256": pinned_digest,
        "benchmark_verified": window.benchmark is not None,
        "manual_pnl": manual_pnl, "manual_return_percent": manual_pnl / state.initial_cash * 100,
        "events": [asdict(event) for event in result.events],
        "equity_curve": [asdict(point) for point in result.equity_curve],
        "unfilled_exit_shares": result.unfilled_exit_shares,
        "pending_entry": asdict(result.pending_entry) if result.pending_entry is not None else None,
    }
    return _Case(state.id, state.initial_cash, final.equity, summary, session, report, rows, audit, manual_pnl)


def _orders(result: Any, initial_cash: Decimal, commission_rate: Decimal) -> tuple[list[dict[str, Any]], int]:
    orders = []
    movements: dict[str, tuple[Decimal, int]] = {}
    bought_today = 0
    final_day = result.equity_curve[-1].date
    dates = {point.date for point in result.equity_curve}
    for event in result.events:
        if event.status != "filled" or event.kind not in ("buy", "sell") or event.price is None:
            continue
        if event.date not in dates:
            raise ReplayConflictError("V1 成交日期超出原始盲测窗口。")
        fill = _fill(event.kind, event.shares, event.price, commission_rate)
        if fill.fees != event.fees:
            raise ReplayConflictError("V1 成交费用无法按回放口径复现。")
        change, shares = movements.get(event.date, (Decimal(0), 0))
        movements[event.date] = change + fill.cash_change, shares + fill.shares_change
        timestamp = event.date + ("T09:30:00" if event.phase == "open" else "T15:00:00")
        orders.append({
            "id": uuid4().hex, "date": event.date, "timestamp": timestamp, "phase": event.phase,
            "chart_dates": {"daily": event.date}, "action": event.kind, "status": "filled",
            "shares": event.shares, "price": float(event.price), "reason": event.reason,
            "gross": float(fill.gross), "commission": float(fill.commission), "stamp_duty": float(fill.stamp_tax),
            "transfer_fee": float(fill.transfer_fee), "settlement": event.reason == "窗口结束结算",
        })
        if event.kind == "buy" and event.date == final_day:
            bought_today += event.shares
    cash, shares = initial_cash, 0
    for point in result.equity_curve:
        cash_change, shares_change = movements.get(point.date, (Decimal(0), 0))
        cash += cash_change
        shares += shares_change
        if (cash, shares) != (point.cash, point.shares):
            raise ReplayConflictError("V1 成交无法复现逐日现金和股数。")
    return orders, bought_today


def _reports(
    window: _Window, rows: list[dict[str, Any]], result: Any,
    fills: list[dict[str, Any]], session_id: str,
) -> tuple[dict[str, Any], dict[str, Any]]:
    state = window.state
    report = build_replay_report(
        fills, state.initial_cash, state.start_date, state.clock, "close", state.price,
        opening=rows[window.first]["open"], rows=tuple(rows[window.first:]),
        partial_range=(rows[-1]["low"], rows[-1]["high"]),
    )
    market = report["market"]
    if market is None or [point["equity"] for point in market["points"][1:]] != [
        float(point.equity) for point in result.equity_curve
    ]:
        raise ReplayConflictError(f"{state.symbol} 的 V1 成交无法复现逐日权益。")
    trades = report["rounds"]
    final_equity = result.equity_curve[-1].equity
    pnl = final_equity - state.initial_cash
    short, long = [], []
    for trade in trades:
        trading_days = bisect_left(window.dates, trade["end"][:10]) - bisect_left(window.dates, trade["start"][:10])
        (short if trading_days <= 5 else long).append(trade["return_percent"])
    return {
        "id": session_id, "revision": 0, "period": window.period, "status": state.status,
        "trained_days": len(rows) - window.first, "initial_cash": float(state.initial_cash),
        "final_equity": float(final_equity), "pnl": float(pnl),
        "return_percent": float(pnl / state.initial_cash * 100), "market_return": market["market_return"],
        "max_drawdown": market["max_drawdown"], "outcomes": {key: report[key] for key in ("wins", "ties", "losses")},
        "round_pnl": {"profit": round(fsum(max(0, trade["pnl"]) for trade in trades), 2),
                      "loss": round(fsum(max(0, -trade["pnl"]) for trade in trades), 2)},
        "trend": _session_trend(market["points"]), "order_count": len(fills),
        "short_trades": _trade_summary(short), "long_trades": _trade_summary(long),
        "identity": {"symbol": state.symbol, "name": None},
        "start_date": state.start_date, "end_date": state.date,
    }, report


def _aggregate(cases: list[_Case]) -> dict[str, Any]:
    summaries = [case.summary for case in cases]
    initial = sum(case.initial_cash for case in cases)
    final = sum(case.final_equity for case in cases)
    pnl = final - initial
    manual_pnl = sum(case.manual_pnl for case in cases)
    return {
        "initial_cash": float(initial), "final_equity": float(final), "pnl": float(pnl),
        "return_percent": float(pnl / initial * 100),
        "manual_pnl": float(manual_pnl), "manual_return_percent": float(manual_pnl / initial * 100),
        "market_return": fsum(summary["market_return"] * summary["initial_cash"] for summary in summaries) / float(initial),
        "wins": sum(summary["pnl"] > 0 for summary in summaries),
        "losses": sum(summary["pnl"] < 0 for summary in summaries),
        "ties": sum(summary["pnl"] == 0 for summary in summaries),
        "runs_with_limit_data": 0,
    }


def _require_daily(interval: str) -> None:
    if interval != "daily":
        raise ValueError("该策略场次仅保存日 K 和日线成交。")


def _date_part(value: str) -> str:
    return date.fromisoformat(value.split("T", 1)[0]).isoformat()


def _visible(
    snapshot: DetailSnapshot, through: str | None, through_phase: str | None,
) -> tuple[int, dict[str, Any] | None]:
    if through is None:
        return len(snapshot.dates), None
    day = _date_part(through)
    clock = through.partition("T")[2]
    if through_phase != "open" and (not clock or clock >= "15:00:00"):
        return bisect_right(snapshot.dates, day), None
    index = bisect_left(snapshot.dates, day)
    opening = None
    if index < len(snapshot.dates) and snapshot.dates[index] == day:
        opening = {"date": day, "price": snapshot.rows[index]["open"]}
    return index, opening
