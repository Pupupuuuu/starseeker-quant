from __future__ import annotations

import ast
import hashlib
import json
from bisect import bisect_left, bisect_right
from collections.abc import Callable
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from statistics import median
from threading import Lock
from types import MappingProxyType
from typing import Any
from uuid import uuid4

import duckdb

from app.core.config import (
    market_data_path,
    market_database_path,
    selection_conditions_path,
)
from app.services.detail_indicators import price_indicator_columns
from app.services.detail_service import DetailDataUnavailableError, _instrument_names
from app.services.market_source import (
    _has_table,
    connect_daily,
    connect_market_database,
    daily_source,
    imported_version,
)


class SelectionDefinitionStorageError(RuntimeError):
    """自定义选股条件定义无法读取或保存。"""


class SelectionDataUnavailableError(RuntimeError):
    """当前行情库缺少选股所需的周期数据。"""


BUILTIN_CONDITIONS: tuple[dict[str, str], ...] = (
    {
        "id": "builtin_sma_cross_up",
        "name": "均线金叉",
        "description": "SMA 快线向上穿过慢线时触发。",
        "indicator": "sma_cross_up",
    },
    {
        "id": "builtin_sma_cross_down",
        "name": "均线死叉",
        "description": "SMA 快线向下穿过慢线时触发。",
        "indicator": "sma_cross_down",
    },
    {
        "id": "builtin_macd_cross_up",
        "name": "MACD 金叉",
        "description": "MACD DIF 向上穿过 DEA 时触发。",
        "indicator": "macd_cross_up",
    },
    {
        "id": "builtin_macd_cross_down",
        "name": "MACD 死叉",
        "description": "MACD DIF 向下穿过 DEA 时触发。",
        "indicator": "macd_cross_down",
    },
)
_BUILTINS_BY_ID = {item["id"]: item for item in BUILTIN_CONDITIONS}
_PERIODS = {"daily", "weekly", "monthly"}
_PERIOD_MULTIPLIER = {"daily": 3, "weekly": 14, "monthly": 45}
_BUILTIN_LOOKBACK = 240
_FORWARD_HORIZONS = (3, 5, 10)
_DAILY_LOOKAHEAD_DAYS = 45
_SAFE_BUILTINS = {
    "abs": abs,
    "all": all,
    "any": any,
    "bool": bool,
    "dict": dict,
    "enumerate": enumerate,
    "float": float,
    "int": int,
    "len": len,
    "list": list,
    "max": max,
    "min": min,
    "range": range,
    "round": round,
    "sum": sum,
    "tuple": tuple,
    "zip": zip,
}
_ALLOWED_CUSTOM_NODES = {
    ast.Module, ast.FunctionDef, ast.arguments, ast.arg, ast.Return,
    ast.Assign, ast.AnnAssign, ast.AugAssign, ast.If, ast.For, ast.Expr,
    ast.Pass, ast.Break, ast.Continue, ast.Name, ast.Load, ast.Store,
    ast.Constant, ast.Subscript, ast.Slice, ast.List, ast.Tuple, ast.Dict,
    ast.Call, ast.keyword, ast.BinOp, ast.UnaryOp, ast.BoolOp, ast.Compare,
    ast.IfExp, ast.ListComp, ast.SetComp, ast.DictComp, ast.comprehension,
    ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod, ast.UAdd,
    ast.USub, ast.Not, ast.And, ast.Or, ast.Eq, ast.NotEq, ast.Lt, ast.LtE,
    ast.Gt, ast.GtE, ast.Is, ast.IsNot, ast.In, ast.NotIn,
}


def condition_catalog(custom_conditions: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    return {
        "fixed": [{**item, "kind": "fixed"} for item in BUILTIN_CONDITIONS],
        "custom": [{**item, "kind": "custom"} for item in custom_conditions],
    }


def _simple_moving_average(values: list[float], window: int) -> list[float | None]:
    if type(window) is not int or window < 1:
        raise ValueError("SMA 周期必须是正整数")
    output: list[float | None] = [None] * len(values)
    running = 0.0
    for index, value in enumerate(values):
        running += value
        if index >= window:
            running -= values[index - window]
        if index + 1 >= window:
            output[index] = running / window
    return output


def _cross_values(left: list[float | None], right: list[float | None], upward: bool) -> list[bool]:
    output = [False] * len(left)
    for index in range(1, min(len(left), len(right))):
        previous_left, previous_right = left[index - 1], right[index - 1]
        current_left, current_right = left[index], right[index]
        if None in (previous_left, previous_right, current_left, current_right):
            continue
        output[index] = (
            previous_left <= previous_right and current_left > current_right
            if upward else previous_left >= previous_right and current_left < current_right
        )
    return output


def _custom_context(
    symbol: str, period: str, history: dict[str, list[Any]], length: int,
) -> dict[str, Any]:
    fields = {name: values[:length] for name, values in history.items()}
    return {
        "symbol": symbol,
        "period": period,
        **fields,
        "sma": _simple_moving_average,
        "macd": lambda values: dict(price_indicator_columns(fields["high"], fields["low"], values)),
        "cross_up": lambda left, right: _cross_values(left, right, True),
        "cross_down": lambda left, right: _cross_values(left, right, False),
    }


def _validate_custom_code(code: str) -> Any:
    if not code.strip() or len(code) > 16_000:
        raise ValueError("自定义代码不能为空，且不能超过 16,000 个字符")
    try:
        tree = ast.parse(code, mode="exec")
    except SyntaxError as exc:
        raise ValueError(f"自定义代码语法错误：第 {exc.lineno} 行 {exc.msg}") from exc
    functions = [node for node in tree.body if isinstance(node, ast.FunctionDef)]
    if len(tree.body) != 1 or len(functions) != 1 or functions[0].name != "evaluate":
        raise ValueError("代码必须只定义一个 evaluate(context) 函数")
    function = functions[0]
    if function.decorator_list or len(function.args.args) != 1 or function.args.args[0].arg != "context":
        raise ValueError("函数格式必须是 def evaluate(context):")
    if function.args.defaults or function.args.kwonlyargs or function.args.vararg or function.args.kwarg:
        raise ValueError("evaluate 函数只接受 context 一个参数")
    def check_loop_depth(node: ast.AST, depth: int = 0) -> None:
        if isinstance(node, (ast.For, ast.ListComp, ast.SetComp, ast.DictComp)):
            depth += 1
            if depth > 1:
                raise ValueError("自定义代码不支持嵌套循环")
        for child in ast.iter_child_nodes(node):
            check_loop_depth(child, depth)

    check_loop_depth(function)
    for node in ast.walk(tree):
        if type(node) not in _ALLOWED_CUSTOM_NODES:
            raise ValueError(f"自定义代码不支持 {type(node).__name__}")
        if isinstance(node, ast.Name) and node.id.startswith("__"):
            raise ValueError("自定义代码不能访问双下划线名称")
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "evaluate":
            raise ValueError("自定义条件不能递归调用 evaluate")
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "range":
            if all(isinstance(arg, ast.Constant) and type(arg.value) is int for arg in node.args):
                try:
                    if len(range(*(arg.value for arg in node.args))) > 2_000:
                        raise ValueError("自定义代码中的 range 不能超过 2,000 次")
                except (TypeError, ValueError) as exc:
                    if isinstance(exc, ValueError) and "不能超过" in str(exc):
                        raise
                    raise ValueError("range 参数无效") from exc
    return compile(tree, "<selection-condition>", "exec")


class SelectionService:
    def __init__(self) -> None:
        self._definition_lock = Lock()

    def list_custom_conditions(self) -> list[dict[str, Any]]:
        with self._definition_lock:
            return self._read_custom_conditions()

    def create_custom_condition(self, *, name: str, code: str) -> dict[str, Any]:
        normalized_name = self._validate_name(name)
        _validate_custom_code(code)
        with self._definition_lock:
            items = self._read_custom_conditions()
            condition = {
                "id": f"custom_{uuid4().hex}",
                "name": normalized_name,
                "code": code.strip(),
            }
            items.append(condition)
            self._write_custom_conditions(items)
        return {**condition, "kind": "custom"}

    def update_custom_condition(self, condition_id: str, *, name: str, code: str) -> dict[str, Any]:
        normalized_name = self._validate_name(name)
        _validate_custom_code(code)
        with self._definition_lock:
            items = self._read_custom_conditions()
            condition = next((item for item in items if item["id"] == condition_id), None)
            if condition is None:
                raise KeyError("找不到这个自定义条件")
            condition["name"] = normalized_name
            condition["code"] = code.strip()
            self._write_custom_conditions(items)
        return {**condition, "kind": "custom"}

    def delete_custom_condition(self, condition_id: str) -> None:
        with self._definition_lock:
            items = self._read_custom_conditions()
            remaining = [item for item in items if item["id"] != condition_id]
            if len(remaining) == len(items):
                raise KeyError("找不到这个自定义条件")
            self._write_custom_conditions(remaining)

    @staticmethod
    def _validate_name(name: str) -> str:
        value = name.strip()
        if not value or len(value) > 40:
            raise ValueError("条件名称不能为空，且不能超过 40 个字符")
        return value

    @staticmethod
    def _read_custom_conditions() -> list[dict[str, Any]]:
        path = selection_conditions_path()
        if not path.exists():
            return []
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(payload, list) or any(
                not isinstance(item, dict)
                or not isinstance(item.get("id"), str)
                or not isinstance(item.get("name"), str)
                or not isinstance(item.get("code"), str)
                for item in payload
            ):
                raise ValueError("自定义条件文件格式不正确")
            return payload
        except (OSError, json.JSONDecodeError, ValueError) as exc:
            raise SelectionDefinitionStorageError(f"读取自定义条件失败：{exc}") from exc

    @staticmethod
    def _write_custom_conditions(items: list[dict[str, Any]]) -> None:
        path = selection_conditions_path()
        temporary = path.with_suffix(f"{path.suffix}.tmp")
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            temporary.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
            temporary.replace(path)
        except OSError as exc:
            raise SelectionDefinitionStorageError(f"保存自定义条件失败：{exc}") from exc

    def scan(
        self,
        *,
        start_date: date,
        end_date: date,
        start_conditions: list[dict[str, Any]],
        end_conditions: list[dict[str, Any]],
        duration_bars: int | None = None,
        duration_period: str = "daily",
    ) -> dict[str, Any]:
        if start_date > end_date:
            raise ValueError("开始日期不能晚于结束日期")
        if not start_conditions:
            raise ValueError("至少添加一个开始条件")
        if len(start_conditions) > 12 or len(end_conditions) > 12:
            raise ValueError("开始区和结束区各最多添加 12 个条件")
        if duration_period not in _PERIODS:
            raise ValueError("延伸周期只支持日线、周线或月线")
        if duration_bars is not None and (type(duration_bars) is not int or not 1 <= duration_bars <= 120):
            raise ValueError("延伸根数须为 1 至 120")
        if end_conditions and duration_bars is not None:
            raise ValueError("设置结束条件后，不能同时设置延伸根数")

        custom_conditions = {item["id"]: item for item in self.list_custom_conditions()}
        starts = [self._normalize_condition(item, custom_conditions) for item in start_conditions]
        ends = [self._normalize_condition(item, custom_conditions) for item in end_conditions]
        requested = starts + ends
        lookback_by_period = {"daily": 35, "weekly": 35, "monthly": 35}
        for condition in requested:
            minimum = (
                condition["slow_window"] if condition["indicator"].startswith("sma")
                else 35 if condition["indicator"].startswith("macd")
                else _BUILTIN_LOOKBACK
            )
            lookback_by_period[condition["period"]] = max(lookback_by_period[condition["period"]], minimum)

        periods = {"daily", *(condition["period"] for condition in requested)}
        if duration_bars is not None:
            periods.add(duration_period)
        bars_by_period: dict[str, dict[str, list[dict[str, Any]]]] = {}
        source_versions: list[str] = []
        for period in sorted(periods):
            extension = duration_bars * _PERIOD_MULTIPLIER[duration_period] if (
                duration_bars is not None and period == duration_period
            ) else 0
            earliest = start_date - timedelta(days=lookback_by_period[period] * _PERIOD_MULTIPLIER[period])
            future_days = max(extension, _DAILY_LOOKAHEAD_DAYS if period == "daily" else 0)
            latest = end_date + timedelta(days=future_days)
            requested_daily_bars = (duration_bars or 0) if duration_period == "daily" else 0
            forward_window = (
                (start_date, end_date, max(_FORWARD_HORIZONS[-1], requested_daily_bars))
                if period == "daily" else None
            )
            grouped, version = self._load_bars(period, earliest, latest, forward_window=forward_window)
            bars_by_period[period] = grouped
            source_versions.append(version)

        daily_by_symbol = bars_by_period["daily"]
        try:
            names = _instrument_names()
        except DetailDataUnavailableError as exc:
            raise SelectionDataUnavailableError(str(exc)) from exc

        custom_ids = {item["condition_id"] for item in requested if item["indicator"] == "custom"}
        compiled_custom = {
            condition_id: _validate_custom_code(custom_conditions[condition_id]["code"])
            for condition_id in custom_ids
        }
        results: list[dict[str, Any]] = []
        all_hits: list[dict[str, Any]] = []
        condition_names = [condition["name"] for condition in starts]
        first_day = start_date.isoformat()
        last_day = end_date.isoformat()
        for symbol in sorted(daily_by_symbol):
            daily_rows = daily_by_symbol[symbol]
            dates = [row["date"] for row in daily_rows]
            first_index = bisect_left(dates, first_day)
            if first_index == len(dates) or dates[first_index] > last_day:
                continue
            boundary_day = dates[max(0, first_index - 1)]
            evaluated: list[tuple[dict[str, Any], list[str], list[bool]]] = []
            for condition in requested:
                rows = bars_by_period[condition["period"]].get(symbol, [])
                condition_dates = dates if condition["period"] == "daily" else [row["date"] for row in rows]
                values = self._evaluate_condition(
                    condition, rows, condition_dates, symbol, compiled_custom, boundary_day, last_day,
                )
                evaluated.append((condition, condition_dates, values))
            start_specs = evaluated[:len(starts)]
            end_specs = evaluated[len(starts):]
            hits = self._scan_symbol(
                dates, start_specs, end_specs, start_date, end_date,
                bars_by_period[duration_period].get(symbol, []) if duration_bars is not None else [],
                duration_bars,
            )
            if hits:
                for hit in hits:
                    self._add_forward_returns(hit, daily_rows, dates)
                all_hits.extend(hits)
                results.append({
                    "symbol": symbol,
                    "name": names.get(symbol),
                    "hits": hits,
                    "statistics": self._summarize_forward_returns(hits),
                })

        request = {
            "start_date": start_date.isoformat(),
            "end_date": end_date.isoformat(),
            "start_conditions": [self._request_condition(item) for item in starts],
            "end_conditions": [self._request_condition(item) for item in ends],
            "duration_bars": duration_bars,
            "duration_period": duration_period,
            "initial_period": starts[0]["period"],
        }
        source_version = hashlib.sha256(json.dumps(sorted(source_versions)).encode()).hexdigest()[:24]
        return {
            "id": uuid4().hex,
            "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "request": request,
            "condition_names": condition_names,
            "results": results,
            "statistics": self._summarize_forward_returns(all_hits),
            "source_version": source_version,
        }

    @staticmethod
    def _add_forward_returns(
        hit: dict[str, Any], daily_rows: list[dict[str, Any]], daily_dates: list[str],
    ) -> None:
        signal_index = bisect_left(daily_dates, hit["start_date"])
        signal_row = daily_rows[signal_index] if signal_index < len(daily_rows) and daily_dates[signal_index] == hit["start_date"] else None
        signal_close = signal_row["close"] if signal_row else None
        forward_returns: dict[str, dict[str, Any] | None] = {}
        for horizon in _FORWARD_HORIZONS:
            future_index = signal_index + horizon
            future_row = daily_rows[future_index] if signal_row and future_index < len(daily_rows) else None
            forward_returns[str(horizon)] = (
                {
                    "date": future_row["date"],
                    "close": future_row["close"],
                    "return_pct": (future_row["close"] / signal_close - 1) * 100,
                }
                if future_row and signal_close
                else None
            )
        hit["signal_close"] = signal_close
        hit["forward_returns"] = forward_returns

    @staticmethod
    def _summarize_forward_returns(hits: list[dict[str, Any]]) -> dict[str, dict[str, float | int | None]]:
        summary: dict[str, dict[str, float | int | None]] = {}
        for horizon in _FORWARD_HORIZONS:
            values = [
                detail["return_pct"]
                for hit in hits
                if (detail := hit.get("forward_returns", {}).get(str(horizon))) is not None
            ]
            count = len(values)
            summary[str(horizon)] = {
                "average_return_pct": sum(values) / count if count else None,
                "median_return_pct": median(values) if count else None,
                "win_rate_pct": sum(value > 0 for value in values) / count * 100 if count else None,
                "sample_count": count,
            }
        return summary

    @staticmethod
    def _request_condition(condition: dict[str, Any]) -> dict[str, Any]:
        return {
            "condition_id": condition["condition_id"],
            "name": condition["name"],
            "period": condition["period"],
            "fast_window": condition["fast_window"],
            "slow_window": condition["slow_window"],
        }

    @staticmethod
    def _normalize_condition(
        item: dict[str, Any], custom_conditions: dict[str, dict[str, Any]],
    ) -> dict[str, Any]:
        condition_id = item["condition_id"]
        period = item["period"]
        if period not in _PERIODS:
            raise ValueError("条件周期只支持日线、周线或月线")
        fast_window = item["fast_window"]
        slow_window = item["slow_window"]
        if type(fast_window) is not int or not 2 <= fast_window <= 60:
            raise ValueError("快线周期须为 2 至 60")
        if type(slow_window) is not int or not fast_window < slow_window <= 240:
            raise ValueError("慢线周期须大于快线且不超过 240")
        if condition_id in _BUILTINS_BY_ID:
            definition = _BUILTINS_BY_ID[condition_id]
            return {
                "condition_id": condition_id,
                "name": definition["name"],
                "indicator": definition["indicator"],
                "period": period,
                "fast_window": fast_window,
                "slow_window": slow_window,
            }
        definition = custom_conditions.get(condition_id)
        if definition is None:
            raise ValueError("有条件已删除或不可用，请重新选择")
        return {
            "condition_id": condition_id,
            "name": definition["name"],
            "indicator": "custom",
            "code": definition["code"],
            "period": period,
            "fast_window": fast_window,
            "slow_window": slow_window,
        }

    @staticmethod
    def _source_fingerprint(path: Path, imported: str | None, period: str) -> str:
        stat = path.stat()
        return json.dumps([str(path.resolve()), imported, period, stat.st_mtime_ns, stat.st_size])

    def _load_bars(
        self, period: str, start: date, end: date, *, forward_window: tuple[date, date, int] | None = None,
    ) -> tuple[dict[str, list[dict[str, Any]]], str]:
        database = market_database_path()
        try:
            if period == "daily":
                path, revision = daily_source(market_data_path())
                if path is None:
                    raise SelectionDataUnavailableError("当前行情库没有日线数据")
                with connect_daily(path) as connection:
                    rows = self._read_daily_rows(connection, start, end, forward_window)
                fingerprint = self._source_fingerprint(path, revision, period)
            else:
                if database is None or not database.is_file():
                    raise SelectionDataUnavailableError(f"当前行情库没有{self._period_label(period)}数据")
                with connect_market_database(database) as connection:
                    if not _has_table(connection, "calendar_bars"):
                        raise SelectionDataUnavailableError(f"当前行情库没有{self._period_label(period)}数据")
                    version = imported_version(connection, period)
                    rows = connection.execute("""
                        SELECT symbol, trade_date, open, high, low, close, volume_shares
                        FROM calendar_bars WHERE period = ? AND trade_date BETWEEN ? AND ?
                        ORDER BY symbol, trade_date
                    """, [period, start, end]).fetchall()
                fingerprint = self._source_fingerprint(database, version, period)
        except SelectionDataUnavailableError:
            raise
        except (duckdb.Error, OSError) as exc:
            raise SelectionDataUnavailableError(f"读取{self._period_label(period)}行情失败：{exc}") from exc
        if not rows:
            raise SelectionDataUnavailableError(f"当前行情库没有可用的{self._period_label(period)}数据")

        grouped: dict[str, list[dict[str, Any]]] = {}
        for symbol, trade_day, open_price, high, low, close, volume in rows:
            grouped.setdefault(symbol, []).append({
                "date": trade_day.isoformat(),
                "open": float(open_price),
                "high": float(high),
                "low": float(low),
                "close": float(close),
                "volume": float(volume or 0),
            })
        return grouped, fingerprint

    @staticmethod
    def _read_daily_rows(
        connection: duckdb.DuckDBPyConnection, start: date, end: date,
        forward_window: tuple[date, date, int] | None,
    ) -> list[tuple]:
        columns = "symbol, trade_date, open, high, low, close, volume_shares"
        base = f"SELECT {columns} FROM daily_bars WHERE trade_date BETWEEN ? AND ?"
        if forward_window is None:
            return connection.execute(f"{base} ORDER BY symbol, trade_date", [start, end]).fetchall()

        first_signal, last_signal, bar_count = forward_window
        # 少数股票可能停牌跨过预读窗口，同一条查询只给这些股票补足实际日 K。
        return connection.execute(f"""
            WITH loaded AS MATERIALIZED ({base}), needed AS (
                SELECT symbol, ? - count(*) FILTER (WHERE trade_date > ?) AS missing
                FROM loaded WHERE trade_date >= ?
                GROUP BY symbol
                HAVING min(trade_date) <= ? AND missing > 0
            )
            SELECT {columns} FROM loaded
            UNION ALL
            SELECT {columns} FROM daily_bars JOIN needed USING (symbol)
            WHERE trade_date > ?
            QUALIFY row_number() OVER (PARTITION BY symbol ORDER BY trade_date) <= missing
            ORDER BY symbol, trade_date
        """, [start, end, bar_count, last_signal, first_signal, last_signal, end]).fetchall()

    @staticmethod
    def _period_label(period: str) -> str:
        return {"daily": "日线", "weekly": "周线", "monthly": "月线"}[period]

    @staticmethod
    def _evaluate_condition(
        condition: dict[str, Any],
        rows: list[dict[str, Any]],
        dates: list[str],
        symbol: str,
        compiled_custom: dict[str, Any],
        boundary_day: str,
        last_day: str,
    ) -> list[bool]:
        if not rows:
            return []
        closes = [row["close"] for row in rows]
        indicator = condition["indicator"]
        if indicator.startswith("sma_cross"):
            left = _simple_moving_average(closes, condition["fast_window"])
            right = _simple_moving_average(closes, condition["slow_window"])
            return _cross_values(left, right, indicator.endswith("up"))
        if indicator.startswith("macd_cross"):
            macd = dict(price_indicator_columns(
                [row["high"] for row in rows], [row["low"] for row in rows], closes,
            ))
            return _cross_values(macd["macd_dif"], macd["macd_dea"], indicator.endswith("up"))

        return SelectionService._evaluate_custom(
            condition, rows, dates, symbol, compiled_custom[condition["condition_id"]], boundary_day, last_day,
        )

    @staticmethod
    def _evaluate_custom(
        condition: dict[str, Any],
        rows: list[dict[str, Any]],
        dates: list[str],
        symbol: str,
        code: Any,
        boundary_day: str,
        last_day: str,
    ) -> list[bool]:
        first_index = max(0, bisect_right(dates, boundary_day) - 1)
        through = bisect_right(dates, last_day)
        visible_rows = rows[:through]
        history = {
            name: [row[name] for row in visible_rows]
            for name in ("open", "high", "low", "close", "volume")
        }
        history["dates"] = dates[:through]
        history["bars"] = [MappingProxyType(row) for row in visible_rows]
        namespace: dict[str, Any] = {"__builtins__": _SAFE_BUILTINS}
        try:
            exec(code, namespace, namespace)
        except Exception as exc:
            raise ValueError(
                f"自定义条件「{condition['name']}」初始化失败：{type(exc).__name__}: {exc}"
            ) from exc
        evaluate: Callable[[dict[str, Any]], Any] = namespace["evaluate"]

        # 每个日期只传入当时已知的 K 线，并保留当天对应的返回值。
        output = [False] * through
        for index in range(first_index, through):
            try:
                value = evaluate(_custom_context(symbol, condition["period"], history, index + 1))
            except Exception as exc:
                raise ValueError(
                    f"自定义条件「{condition['name']}」在 {symbol} 的 {dates[index]} 执行失败："
                    f"{type(exc).__name__}: {exc}"
                ) from exc
            if not isinstance(value, (list, tuple)) or len(value) != index + 1:
                raise ValueError(f"自定义条件「{condition['name']}」必须返回与 K 线数量相同的布尔列表")
            output[index] = bool(value[-1])
        return output

    @staticmethod
    def _scan_symbol(
        daily_dates: list[str],
        start_specs: list[tuple[dict[str, Any], list[str], list[bool]]],
        end_specs: list[tuple[dict[str, Any], list[str], list[bool]]],
        start_date: date,
        end_date: date,
        duration_rows: list[dict[str, Any]],
        duration_bars: int | None,
    ) -> list[dict[str, Any]]:
        start_day = start_date.isoformat()
        end_day = end_date.isoformat()
        start_events: list[tuple[str, list[str]]] = []
        hits: list[dict[str, Any]] = []
        was_start_satisfied = False
        open_start: tuple[str, list[str]] | None = None
        previous_day: str | None = None

        def satisfied(specs: list[tuple[dict[str, Any], list[str], list[bool]]], day: str) -> bool:
            if not specs:
                return False
            for _, condition_dates, values in specs:
                index = bisect_right(condition_dates, day) - 1
                if index < 0 or index >= len(values) or not values[index]:
                    return False
            return True

        first_index = bisect_left(daily_dates, start_day)
        through = bisect_right(daily_dates, end_day)
        for day in daily_dates[max(0, first_index - 1):through]:
            start_satisfied = satisfied(start_specs, day)
            in_range = start_day <= day <= end_day
            if in_range and start_satisfied and not was_start_satisfied:
                labels = [condition["name"] for condition, _, _ in start_specs]
                if end_specs:
                    if open_start is not None:
                        close_day = previous_day or open_start[0]
                        hits.append({
                            "start_date": open_start[0],
                            "end_date": max(open_start[0], close_day),
                            "kind": "band",
                            "complete": False,
                            "close_reason": "restarted",
                            "start_labels": open_start[1],
                            "end_labels": [],
                        })
                    open_start = (day, labels)
                else:
                    start_events.append((day, labels))

            if in_range and end_specs and open_start is not None and satisfied(end_specs, day):
                hits.append({
                    "start_date": open_start[0],
                    "end_date": max(open_start[0], day),
                    "kind": "band",
                    "complete": True,
                    "close_reason": "end_trigger",
                    "start_labels": open_start[1],
                    "end_labels": [condition["name"] for condition, _, _ in end_specs],
                })
                open_start = None

            was_start_satisfied = start_satisfied
            if in_range:
                previous_day = day

        if end_specs:
            if open_start is not None:
                last_in_range = daily_dates[through - 1]
                hits.append({
                    "start_date": open_start[0],
                    "end_date": max(open_start[0], last_in_range),
                    "kind": "band",
                    "complete": False,
                    "close_reason": "range_end",
                    "start_labels": open_start[1],
                    "end_labels": [],
                })
            return hits

        if duration_bars is None:
            return [{
                "start_date": day,
                "end_date": day,
                "kind": "marker",
                "complete": True,
                "close_reason": "marker",
                "start_labels": labels,
                "end_labels": [],
            } for day, labels in start_events]

        duration_dates = [row["date"] for row in duration_rows]
        for event_index, (day, labels) in enumerate(start_events):
            anchor = bisect_right(duration_dates, day) - 1
            natural_end_index = anchor + duration_bars
            next_start = start_events[event_index + 1][0] if event_index + 1 < len(start_events) else None
            interrupted = False
            if next_start is not None:
                next_index = bisect_left(duration_dates, next_start) - 1
                if next_index < natural_end_index:
                    natural_end_index = max(anchor, next_index)
                    interrupted = True
            complete = natural_end_index < len(duration_dates) and not interrupted
            end_index = min(natural_end_index, len(duration_dates) - 1)
            close_day = duration_dates[end_index] if end_index >= 0 else day
            hits.append({
                "start_date": day,
                "end_date": max(day, close_day),
                "kind": "band",
                "complete": complete,
                "close_reason": "restarted" if interrupted else "duration" if complete else "data_end",
                "start_labels": labels,
                "end_labels": [],
            })
        return hits


selection_service = SelectionService()
