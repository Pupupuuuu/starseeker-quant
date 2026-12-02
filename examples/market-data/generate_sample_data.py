"""生成能够导入觅星量化的虚构行情 CSV 压缩包。"""

from __future__ import annotations

import csv
from dataclasses import dataclass
from datetime import date, timedelta
from io import StringIO
from itertools import groupby
from pathlib import Path
from random import Random
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


_FIRST_DAY = date(2025, 1, 2)
_LAST_DAY = date(2025, 12, 31)
# 练习日历保留 253 个交易日，其中一天可作 252 日盲测的背景。
_CLOSED_DAYS = {
    date(2025, 1, 29),
    date(2025, 1, 30),
    date(2025, 1, 31),
    date(2025, 4, 4),
    date(2025, 5, 1),
    date(2025, 10, 1),
    date(2025, 10, 2),
}
_CALENDAR_HEADER = (
    "股票代码", "日期", "开盘价", "最高价", "最低价", "收盘价", "成交量", "成交额",
)
_MINUTE_HEADER = ("日期", "时间", "开盘", "最高", "最低", "收盘", "成交量", "成交额")
_MINUTE_CLOCKS = tuple(
    f"{minute // 60:02d}:{minute % 60:02d}"
    for start, end in ((571, 691), (781, 901))
    for minute in range(start, end)
)
_MINUTE_STOPS = {
    str(size) + "min": tuple((end, _MINUTE_CLOCKS[end - 1]) for end in range(size, 241, size))
    for size in (1, 5, 15, 30)
}
# 应用识别 60 分钟线上午最后一根的源时间标签为 12:00。
_MINUTE_STOPS["60min"] = ((30, "10:00"), (90, "11:00"), (120, "12:00"), (180, "14:00"), (240, "15:00"))


@dataclass(frozen=True)
class Instrument:
    code: str
    name: str
    # 收盘目标以分计，每 63 个交易日设一个走势节点。
    targets: tuple[int, int, int, int, int]
    volume_scale: int


_INSTRUMENTS = (
    Instrument("609991", "示例·晨帆", (1050, 1160, 1310, 1390, 1580), 1),
    Instrument("609992", "示例·远汀", (2420, 2170, 2060, 1710, 1500), 2),
    Instrument("609993", "示例·青丘", (1860, 1990, 1750, 1980, 1850), 1),
    Instrument("609994", "示例·星湾", (2190, 1810, 1550, 2020, 2430), 3),
    Instrument("609995", "示例·云栖", (1070, 1490, 1910, 1670, 1280), 2),
)


@dataclass(frozen=True)
class Bar:
    opening: int
    high: int
    low: int
    close: int
    lots: int
    amount: int

    def csv_values(self, *, volume_scale: int = 1) -> tuple[str, str, str, str, int, int]:
        return (
            _price_text(self.opening),
            _price_text(self.high),
            _price_text(self.low),
            _price_text(self.close),
            self.lots * volume_scale,
            self.amount,
        )


def _price_text(cents: int) -> str:
    return f"{cents // 100}.{cents % 100:02d}"


def _trading_days() -> list[date]:
    dates = (_FIRST_DAY + timedelta(days=offset) for offset in range((_LAST_DAY - _FIRST_DAY).days + 1))
    return [day for day in dates if day.weekday() < 5 and day not in _CLOSED_DAYS]


def _aggregate(bars: list[Bar]) -> Bar:
    return Bar(
        bars[0].opening,
        max(bar.high for bar in bars),
        min(bar.low for bar in bars),
        bars[-1].close,
        sum(bar.lots for bar in bars),
        sum(bar.amount for bar in bars),
    )


def _daily_close(instrument: Instrument, index: int, previous_close: int, random: Random) -> int:
    left, offset = divmod(index, 63)
    if left == 4:
        return instrument.targets[left]
    start, end = instrument.targets[left:left + 2]
    target = start + (end - start) * offset // 63
    if index == 0:
        return target
    # 每日向趋势线靠拢，并保留连续的日间波动。
    return previous_close + (target - previous_close) // 7 + random.randint(-33, 33)


def _session(opening: int, close: int, volume_scale: int, random: Random) -> list[Bar]:
    bars = []
    last = opening
    # 午前和午后的随机节点为不同交易日留下盘中起伏。
    nodes = [
        opening,
        (3 * opening + close) // 4 + random.randint(-18, 18),
        (opening + close) // 2 + random.randint(-23, 23),
        (opening + 3 * close) // 4 + random.randint(-18, 18),
        close,
    ]
    for minute in range(len(_MINUTE_CLOCKS)):
        segment, offset = divmod(minute, 60)
        start, end = nodes[segment:segment + 2]
        target = start + (end - start) * (offset + 1) // 60
        current = target if minute == 239 else last + (target - last) // 6 + random.randint(-3, 3)
        high = max(last, current) + random.randint(0, 3)
        low = min(last, current) - random.randint(0, 3)
        active = minute < 30 or minute >= 210
        lots = volume_scale * (random.randint(12, 90) + 10 * abs(current - last) + (24 if active else 0))
        # 每手 100 股，分/股 × 手恰好得到人民币元。
        amount = ((last + current) // 2) * lots
        bars.append(Bar(last, high, low, current, lots, amount))
        last = current
    return bars


def _calendar_group(day: date, period: str) -> tuple[int, int]:
    if period == "weekly":
        year, week, _ = day.isocalendar()
        return year, week
    return day.year, day.month


def _write_csv(archive: ZipFile, path: str, header: tuple[str, ...], rows) -> None:
    content = StringIO(newline="")
    writer = csv.writer(content, lineterminator="\n")
    writer.writerow(header)
    writer.writerows(rows)
    entry = ZipInfo(path)
    archive.writestr(entry, content.getvalue().encode("utf-8"), compress_type=ZIP_DEFLATED, compresslevel=9)


def _write_instrument(archive: ZipFile, instrument: Instrument, trading_days: list[date]) -> None:
    minute_rows = {period: [] for period in _MINUTE_STOPS}
    daily_bars = []
    random = Random(int(instrument.code))
    previous_close = instrument.targets[0]
    for index, day in enumerate(trading_days):
        close = _daily_close(instrument, index, previous_close, random)
        opening = previous_close + random.randint(-21, 21)
        minutes = _session(opening, close, instrument.volume_scale, random)
        daily_bars.append((day, _aggregate(minutes)))
        previous_close = close
        for period, stops in _MINUTE_STOPS.items():
            start = 0
            for end, clock in stops:
                bar = minutes[start] if end == start + 1 else _aggregate(minutes[start:end])
                minute_rows[period].append((day.isoformat(), clock, *bar.csv_values()))
                start = end

    filename = f"sh{instrument.code}.csv"
    for period, rows in minute_rows.items():
        _write_csv(archive, f"{period}/{filename}", _MINUTE_HEADER, rows)

    calendar_bars = {"daily": daily_bars}
    for period in ("weekly", "monthly"):
        groups = groupby(daily_bars, key=lambda entry: _calendar_group(entry[0], period))
        period_bars = []
        for _, entries in groups:
            group = list(entries)
            period_bars.append((group[-1][0], _aggregate([bar for _, bar in group])))
        calendar_bars[period] = period_bars

    for period, bars in calendar_bars.items():
        rows = ((instrument.code, day.isoformat(), *bar.csv_values(volume_scale=100)) for day, bar in bars)
        _write_csv(archive, f"{period}/{filename}", _CALENDAR_HEADER, rows)


def main() -> None:
    output = Path(__file__).with_name("sample-market-data.zip")
    trading_days = _trading_days()
    with ZipFile(output, "w") as archive:
        names = ((f"{instrument.code}.SH", instrument.name) for instrument in _INSTRUMENTS)
        _write_csv(archive, "names.csv", ("symbol", "name"), names)
        for instrument in _INSTRUMENTS:
            _write_instrument(archive, instrument, trading_days)


if __name__ == "__main__":
    main()
