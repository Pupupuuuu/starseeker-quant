from __future__ import annotations

from bisect import bisect_right
from collections import OrderedDict
from collections.abc import Iterator
from dataclasses import dataclass, field, replace
from heapq import merge
from itertools import groupby
from threading import Lock
from typing import Any

from app.core.config import market_library_scope
from app.services.intraday_service import (
    DatabaseMinutes, IntradayDataUnavailableError, IntradayService, IntradaySourceChangedError, database_minutes,
)
from app.services.replay_timeline import (
    MINUTE_PERIODS, MinutePeriod, MinuteSession, ReplayEvent, ReplayPeriod, chart_minute_bar, day_events,
    first_minute_bar, has_minute_session, prepare_minute_session, project_day,
)


@dataclass
class ReplayMarketDay:
    row: dict[str, Any]
    minutes: list[dict[str, Any]]
    events: list[ReplayEvent]
    interval: MinutePeriod = "1min"
    source_version: str | None = None
    source_changed: bool = False
    _decision_positions: dict[tuple[ReplayPeriod, bool], tuple[int, ...]] = field(
        default_factory=dict, init=False, repr=False, compare=False,
    )

    @property
    def periods(self) -> tuple[ReplayPeriod, ...]:
        return self.events[0].periods if self.events else ("daily",)

    def next_decision_position(self, after: int, period: ReplayPeriod, *, close_only: bool) -> int | None:
        key = (period, close_only)
        if key not in self._decision_positions:
            self._decision_positions[key] = tuple(
                index for index, event in enumerate(self.events)
                if (period in event.periods and (not close_only or event.phase == "close"))
                or "daily" in event.periods
            )
        candidates = self._decision_positions[key]
        offset = bisect_right(candidates, after)
        return candidates[offset] if offset < len(candidates) else None

    def projection(
        self, period: ReplayPeriod, through: ReplayEvent, *, minute_session: MinuteSession | None = None,
    ) -> dict[str, Any]:
        if period != "daily" and period not in self.periods:
            return {"rows": [], "forming": None, "opening": None}
        rows, forming, opening = project_day(
            period, self.row, self.minutes, through, interval=self.interval, minute_session=minute_session,
        )
        if period == "daily" and rows:
            # 收盘归档用入库日线量额和指标，盘中量额来自分钟记录。
            rows = [self.row]
        return {"rows": rows, "forming": forming, "opening": opening}

    def projections(
        self, periods: tuple[ReplayPeriod, ...], through: ReplayEvent,
    ) -> dict[ReplayPeriod, dict[str, Any]]:
        applicable = tuple(period for period in periods if period == "daily" or period in self.periods)
        if not applicable:
            return {}
        minute_session = prepare_minute_session(self.minutes, self.row["date"], interval=self.interval)
        return {
            period: self.projection(period, through, minute_session=minute_session)
            for period in applicable
        }


class ReplayMarket:
    def __init__(self) -> None:
        self._minutes = IntradayService()
        self._days: OrderedDict[tuple, ReplayMarketDay] = OrderedDict()
        self._day_lock = Lock()

    def version(self, symbol: str, period: str, versions: dict[str, str]) -> str | None:
        return self._minutes.source_version(symbol, period, versions.get(period))

    def versions(
        self, symbol: str, periods: tuple[str, ...], *, calendar_period: str | None = None,
    ) -> dict[str, str]:
        return self._minutes.source_versions(symbol, periods, calendar_period=calendar_period)

    def day(self, symbol: str, row: dict[str, Any], versions: dict[str, str]) -> ReplayMarketDay:
        applicable = tuple(period for period in MINUTE_PERIODS if period in versions)
        if not applicable:
            return ReplayMarketDay(row, [], day_events(row, []))
        with database_minutes(symbol, applicable) as database:
            if database is not None and all(
                period in database.available and database.versions[period] == versions[period] for period in applicable
            ):
                return self._database_day(database, symbol, row, applicable)
        # 已固定的旧版本仍可能来自 Parquet；版本不相符时沿用原有换源规则。
        return self._fallback_day(symbol, row, versions)

    def _database_day(
        self, database: DatabaseMinutes, symbol: str, row: dict[str, Any], periods: tuple[MinutePeriod, ...],
    ) -> ReplayMarketDay:
        key = (market_library_scope(), database.path, symbol, row["date"], row["open"], row["close"],
               row.get("high"), row.get("low"), tuple((period, database.versions[period]) for period in periods))
        with self._day_lock:
            cached = self._days.get(key)
            if cached is not None:
                self._days.move_to_end(key)
                return cached if cached.row is row else replace(cached, row=row)

        day = None
        for period in periods:
            candidates = database.session_bars(symbol, period, row["date"])
            day = self._minute_day(row, candidates, period, database.versions[period])
            if day is not None:
                break
        if day is None:
            day = ReplayMarketDay(row, [], day_events(row, []))
        with self._day_lock:
            self._days[key] = day
            self._days.move_to_end(key)
            if len(self._days) > 16:
                self._days.popitem(last=False)
        return day

    @staticmethod
    def _minute_day(
        row: dict[str, Any], candidates: list[dict[str, Any]], period: MinutePeriod, version: str,
        source_changed: bool = False,
    ) -> ReplayMarketDay | None:
        minute_session = prepare_minute_session(candidates, row["date"], interval=period)
        if minute_session.rows and (
            abs(candidates[0]["open"] - row["open"]) < 0.000001
            and abs(candidates[-1]["close"] - row["close"]) < 0.000001
        ):
            return ReplayMarketDay(
                row, candidates, day_events(row, candidates, interval=period, minute_session=minute_session),
                period, version, source_changed,
            )
        return None

    def _fallback_day(self, symbol: str, row: dict[str, Any], versions: dict[str, str]) -> ReplayMarketDay:
        trade_date = row["date"]
        source_changed = False
        # 当日用最细的完整周期驱动时钟，较粗周期从同一组已揭晓报价合成。
        for period in MINUTE_PERIODS:
            if (version := versions.get(period)) is None:
                continue
            try:
                candidates = self._minutes.session_bars(symbol, period, trade_date, version)
            except IntradaySourceChangedError:
                candidates = []
                source_changed = True
            except IntradayDataUnavailableError:
                if self.version(symbol, period, {}) is not None:
                    raise
                source_changed = True
                continue
            if not candidates:
                # 旧源可继续用于它覆盖的交易日，补入的新交易日从现行源读取。
                latest = self.version(symbol, period, {})
                if latest is None or latest == version:
                    continue
                source_changed = True
                version = latest
                candidates = self._minutes.session_bars(symbol, period, trade_date, version)
            if (day := self._minute_day(row, candidates, period, version, source_changed)) is not None:
                return day
        return ReplayMarketDay(row, [], day_events(row, []), source_changed=source_changed)

    def history(
        self, symbol: str, period: MinutePeriod, before: str, limit: int, versions: dict[str, str],
    ) -> tuple[list[dict[str, Any]], bool]:
        version = self.version(symbol, period, versions) if period in versions else None
        if version is None:
            return self._aggregate_history(symbol, period, before, limit, versions)
        extra = 0 if limit == 1000 else 1
        size = min(1000, max(30, limit + (6 if period == "1min" else extra)))
        result = self._minutes.bars(symbol, period, size, before=before, source_version=version)
        records = result["rows"]
        more = result["has_more"]
        if period == "1min":
            # 把开盘快照并入首分钟，前翻后和盘中已经揭晓的 K 线一致。
            if more and (len(records) * 240 // 241 <= limit or records[0]["timestamp"][11:16] == "09:31"):
                prefix = self._minutes.bars(symbol, period, 30, before=records[0]["timestamp"], source_version=version)
                records = prefix["rows"] + records
                more = prefix["has_more"]
            rows = []
            opening = None
            for row in records:
                timestamp = row["timestamp"]
                if timestamp[11:16] == "09:30":
                    opening = row
                    continue
                rows.append(first_minute_bar(opening, row)
                            if opening and opening["session_date"] == row["session_date"] and timestamp[11:16] == "09:31"
                            else chart_minute_bar(row))
                opening = None
        else:
            rows = [chart_minute_bar(row) for row in records]
        return rows[-limit:], len(rows) > limit or more

    def closed_indicators(
        self, symbol: str, period: MinutePeriod, rows: list[dict[str, Any]], versions: dict[str, str],
    ) -> list[dict[str, Any]]:
        if not rows or period not in versions:
            return rows
        end = rows[-1]["date"]
        history, _ = self.history(symbol, period, end + ".000001", len(rows), versions)
        original = {row["date"]: row for row in history}
        # 只在揭晓后的收盘数据与入库 K 线吻合时复用指标。
        return [
            original[row["date"]] if row["date"] in original and all(
                abs(original[row["date"]][key] - row[key]) < 0.000001
                for key in ("open", "high", "low", "close", "volume_shares", "amount_cny")
            ) else row for row in rows
        ]

    def _aggregate_history(
        self, symbol: str, period: MinutePeriod, before: str, limit: int, versions: dict[str, str],
    ) -> tuple[list[dict[str, Any]], bool]:
        sources = [self._past_minute_sessions(symbol, interval, before, versions)
                   for interval in MINUTE_PERIODS[:MINUTE_PERIODS.index(period)] if interval in versions]
        newest_first: list[dict[str, Any]] = []
        sessions = merge(*sources, key=lambda session: session[0], reverse=True)
        for day, candidates in groupby(sessions, key=lambda session: session[0]):
            # 与盘中相同，每天选择该日完整的最细周期。
            for _, interval, bars in candidates:
                if not has_minute_session(bars, interval=interval, day=day):
                    continue
                closing = ReplayEvent(f"{day}T15:00:00", "close", float(bars[-1]["close"]), ())
                projected, _, _ = project_day(period, {"date": day}, bars, closing, interval=interval)
                newest_first.extend(row for row in reversed(projected) if row["date"] < before)
                break
            if len(newest_first) > limit:
                break
        return list(reversed(newest_first[:limit])), len(newest_first) > limit

    def _past_minute_sessions(
        self, symbol: str, interval: MinutePeriod, before: str, versions: dict[str, str],
    ) -> Iterator[tuple[str, MinutePeriod, list[dict[str, Any]]]]:
        version = self.version(symbol, interval, versions)
        if version is None:
            return
        cursor = f"{before[:10]}T23:59:59" if "T" in before else before
        while True:
            result = self._minutes.bars(symbol, interval, 1000, before=cursor, source_version=version)
            sessions = [(day, list(bars)) for day, bars in groupby(result["rows"], key=lambda bar: bar["session_date"])]
            if not sessions:
                return
            # 下一页从页首交易日的末尾重新读，避免聚合被分页截断的行情。
            complete = sessions[1:] if result["has_more"] else sessions
            for day, bars in reversed(complete):
                yield day, interval, bars
            if not result["has_more"]:
                return
            oldest_day = sessions[0][0]
            next_cursor = f"{oldest_day}T23:59:59"
            cursor = next_cursor if next_cursor < cursor else oldest_day


replay_market = ReplayMarket()
