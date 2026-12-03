from __future__ import annotations

import json
import logging
import os
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import copy_context
from functools import partial
from pathlib import Path
from threading import Lock, Thread
from typing import Any, Literal, get_args
from uuid import uuid4

from app.core.config import (
    intraday_data_path, market_data_path, market_database_path, market_import_settings_path,
    writable_market_database_path,
)
from app.services.detail_service import normalize_symbol
from app.services.market_import import import_folder, import_symbol
from app.services.market_synthesis import synthesize_period


MinutePeriod = Literal["1min", "5min", "15min", "30min", "60min"]
SupplementPeriod = Literal[MinutePeriod, "weekly", "monthly"]
Period = Literal["daily", SupplementPeriod]
ReplaySupplementSource = Literal["stock", "blind"]
_SUPPLEMENT_PERIODS = get_args(SupplementPeriod)
_REPORT_COUNTS = (
    "files_total", "files_done", "added", "duplicates", "conflicts", "invalid", "replaced", "synthesized", "updated",
)
logger = logging.getLogger(__name__)
_lock = Lock()
_job: dict[str, Any] | None = None


class MarketImportBusyError(RuntimeError):
    """已有行情导入任务。"""


def _directories() -> dict[str, str]:
    path = market_import_settings_path()
    if not path.is_file():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not all(isinstance(value, str) for value in data.values()):
        raise ValueError("行情来源配置格式无效")
    return data


def _save_directories(directories: dict[str, str]) -> None:
    path = market_import_settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(directories, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temporary, path)


def _state(directories: dict[str, str]) -> dict[str, Any]:
    return {
        "directories": directories,
        "job": dict(_job) if _job is not None else None,
        "has_active_library": market_database_path() is not None,
    }


def import_state() -> dict[str, Any]:
    with _lock:
        return _state(_directories())


def _directory_path(directory: str | None) -> Path:
    if not directory:
        raise ValueError("请先保存 CSV 文件夹")
    path = Path(directory).expanduser()
    if not path.is_absolute() or not path.is_dir():
        raise ValueError("请选择存在的本机绝对目录")
    return path.resolve(strict=True)


def save_directory(period: Period, directory: str) -> dict[str, Any]:
    path = str(_directory_path(directory))
    with _lock:
        directories = _directories()
        if directories.get(period) != path:
            directories[period] = path
            _save_directories(directories)
        return _state(directories)


def _check_idle() -> None:
    if _job is not None and _job["status"] == "running":
        raise MarketImportBusyError("正在导入行情，请等待当前任务完成")


def _discard_report() -> None:
    global _job
    _job = None


@contextmanager
def market_library_change(*, require_idle: bool = True) -> Iterator[Callable[[], None]]:
    with _lock:
        if require_idle:
            _check_idle()
        yield _discard_report


def _update(job_id: str, progress: dict[str, Any]) -> None:
    with _lock:
        if _job is not None and _job["id"] == job_id:
            _job.update(progress)


def _report() -> dict[str, Any]:
    return {
        **dict.fromkeys(_REPORT_COUNTS, 0), "errors": [],
        "previous_latest_date": None, "latest_date": None, "error": None,
    }


def _run_folder(job_id: str, period: Period, path: Path) -> None:
    try:
        report = import_folder(
            writable_market_database_path(), period, path, lambda progress: _update(job_id, progress),
            legacy_daily=market_data_path(), legacy_intraday=intraday_data_path(),
        )
    except (OSError, ValueError) as exc:
        _update(job_id, {"status": "failed", "error": str(exc)})
    except Exception as exc:
        logger.exception("导入 %s 行情失败", period)
        _update(job_id, {"status": "failed", "error": str(exc)})
    else:
        _update(job_id, {**report, "status": "completed"})


def start_import(period: Period) -> dict[str, Any]:
    global _job
    with _lock:
        _check_idle()
        writable_market_database_path()
        directories = _directories()
        path = _directory_path(directories.get(period))
        job_id = uuid4().hex
        _job = {
            **_report(), "id": job_id, "kind": "folder", "period": period, "directory": str(path), "status": "running",
        }
        Thread(target=partial(copy_context().run, _run_folder), args=(job_id, period, path),
               name="market-csv-import", daemon=True).start()
        return _state(directories)


def _supplement_period(
    symbol: str, period: SupplementPeriod, directory: str | None, allow_synthesis: bool, report: dict[str, Any],
) -> dict[str, Any]:
    can_synthesize = allow_synthesis and period != "1min"
    imported = False
    csv_error = None
    if directory or not can_synthesize:
        try:
            report.update(import_symbol(
                writable_market_database_path(), period, _directory_path(directory), symbol, report.update,
                legacy_daily=market_data_path(), legacy_intraday=intraday_data_path(),
            ))
            imported = True
        except (OSError, ValueError) as exc:
            csv_error = str(exc)

    if not can_synthesize:
        return {"status": "completed"} if imported else {"status": "failed", "error": csv_error}

    try:
        synthesis = synthesize_period(
            writable_market_database_path(), symbol, period,
            legacy_daily=market_data_path(), legacy_intraday=intraday_data_path(),
        )
        refreshed = set(report.get("refreshed_periods", ())) | set(synthesis.get("refreshed_periods", ()))
        report.update(synthesis, refreshed_periods=sorted(refreshed))
    except Exception as exc:
        if not imported:
            raise
        logger.exception("合成 %s %s 行情失败", symbol, period)
        return {"status": "completed", "error": f"CSV 已导入，补齐缺口时发生错误。{exc}"}

    if imported or report["available"]:
        return {"status": "completed"}
    message = "没有覆盖完整的源行情可合成。"
    return {"status": "failed", "error": f"{csv_error}。{message}" if csv_error else message}


def _anonymous_report(report: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
    # 全局导入状态也会返回此报告，只保留可公开的计数、周期和固定提示。
    error = None
    if result["status"] == "failed":
        error = "此周期补充失败，请检查数据配置和源行情。"
    elif result.get("error"):
        error = "CSV 已导入，但合成缺口时遇到错误。"
    return {
        **{key: report[key] for key in (*_REPORT_COUNTS, "available") if key in report},
        "refreshed_periods": [period for period in report.get("refreshed_periods", ()) if period in _SUPPLEMENT_PERIODS],
        "status": result["status"], "error": error,
        "errors": ["部分 CSV 内容无法导入，请检查源文件。"] if report["errors"] else [],
    }


def _run_supplement(
    job_id: str, symbol: str, periods: list[SupplementPeriod], directories: dict[str, str], allow_synthesis: bool,
    anonymous: bool,
) -> None:
    results: list[dict[str, Any]] = []
    for period in periods:
        report = _report()
        try:
            result = _supplement_period(symbol, period, directories.get(period), allow_synthesis, report)
        except (OSError, ValueError) as exc:
            result = {"status": "failed", "error": str(exc)}
        except Exception as exc:
            logger.exception("补充 %s %s 行情失败", symbol, period)
            result = {"status": "failed", "error": str(exc)}
        details = _anonymous_report(report, result) if anonymous else {**report, **result}
        results.append({**details, "period": period})
        _update(job_id, {"files_done": len(results), "results": list(results)})

    succeeded = any(result["status"] == "completed" for result in results)
    _update(job_id, {"status": "completed" if succeeded else "failed"})


def start_supplement(
    symbol: str, periods: list[SupplementPeriod], allow_synthesis: bool = False,
) -> dict[str, Any]:
    symbol = normalize_symbol(symbol)
    return _start_symbol_job(lambda: symbol, periods, allow_synthesis)


def start_replay_supplement(
    source: ReplaySupplementSource, session_id: str, resolve_symbol: Callable[[], str],
    periods: list[SupplementPeriod], allow_synthesis: bool = False,
) -> dict[str, Any]:
    return _start_symbol_job(resolve_symbol, periods, allow_synthesis, replay=(source, session_id))


def _start_symbol_job(
    resolve_symbol: Callable[[], str], periods: list[SupplementPeriod], allow_synthesis: bool, *,
    replay: tuple[ReplaySupplementSource, str] | None = None,
) -> dict[str, Any]:
    global _job
    if not periods or len(set(periods)) != len(periods) or any(period not in _SUPPLEMENT_PERIODS for period in periods):
        raise ValueError("请选择一个或多个不同的周期")
    ordered = [period for period in _SUPPLEMENT_PERIODS if period in periods]
    with _lock:
        _check_idle()
        symbol = resolve_symbol()
        writable_market_database_path()
        directories = _directories()
        job_id = uuid4().hex
        job = {
            "id": job_id, "kind": "symbol", "symbol": symbol, "periods": ordered,
            "status": "running", "files_total": len(periods), "files_done": 0, "results": [],
        }
        anonymous = False
        if replay is not None:
            source, session_id = replay
            anonymous = source == "blind"
            job.update(kind="replay", source=source, session_id=session_id, symbol=None if anonymous else symbol)
        _job = job
        Thread(
            target=partial(copy_context().run, _run_supplement),
            args=(job_id, symbol, ordered, directories, allow_synthesis, anonymous),
            name="market-symbol-supplement", daemon=True,
        ).start()
        return _state(directories)
