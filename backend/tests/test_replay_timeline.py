from __future__ import annotations

import unittest
from datetime import datetime, timedelta
from unittest.mock import patch

from app.services.replay_timeline import (
    MINUTE_PERIODS, PERIODS, ReplayEvent, chart_minute_bar, day_events, event_key, has_minute_session,
    prepare_minute_session, project_day, trade_bar_date, trading_seconds_between,
)


DAY = "2026-11-24"


def timestamp(clock: str) -> str:
    return f"{DAY}T{clock}:00"


def minute_session() -> list[dict]:
    rows = [{
        "timestamp": timestamp("09:30"), "open": 9, "high": 9, "low": 9, "close": 9,
        "volume": 7, "amount": 6_300,
    }]
    for start_clock in ("09:30", "13:00"):
        start = datetime.fromisoformat(timestamp(start_clock))
        for minute in range(1, 121):
            rows.append({
                "timestamp": (start + timedelta(minutes=minute)).isoformat(),
                "open": 10, "high": 12, "low": 8, "close": 11, "volume": 2, "amount": 2_200,
            })
    rows[2].update(open=14, high=40, low=1, close=20, volume=5, amount=10_000)
    rows[6].update(open=50, high=52)
    return rows


class ReplayTimelineTest(unittest.TestCase):
    daily = {
        "date": DAY, "open": 9, "high": 52, "low": 1, "close": 11,
        "volume_shares": 99_999, "amount_cny": 987_654, "macd_dif": 0.25,
    }

    def setUp(self) -> None:
        self.minutes = minute_session()
        self.events = day_events(self.daily, self.minutes)
        self.by_key = {event.key: event for event in self.events}

    def test_real_events_merge_periods_and_keep_close_before_open(self) -> None:
        self.assertEqual(len(self.events), 480)
        self.assertEqual([event.key for event in self.events], sorted(self.by_key))
        self.assertEqual(self.events[0], ReplayEvent(timestamp("09:30"), "open", 9, PERIODS))
        self.assertEqual(self.events[-1], ReplayEvent(timestamp("15:00"), "close", 11, PERIODS, 12, 8, 10))
        self.assertEqual(self.events[1], ReplayEvent(timestamp("09:31"), "close", 11, ("1min",), 12, 8, 10))
        self.assertEqual(self.events[2], ReplayEvent(timestamp("09:31"), "open", 14, ("1min",)))
        for clock, phase in (("09:35", "close"), ("09:35", "open")):
            self.assertEqual(self.by_key[event_key(timestamp(clock), phase)].periods, ("1min", "5min"))
        for clock, phase in (("11:30", "close"), ("13:00", "open"), ("10:00", "open")):
            self.assertEqual(self.by_key[event_key(timestamp(clock), phase)].periods, MINUTE_PERIODS)
        self.assertNotIn(event_key(timestamp("11:30"), "open"), self.by_key)
        self.assertNotIn(event_key(timestamp("13:00"), "close"), self.by_key)
        self.assertTrue(has_minute_session(list(reversed(self.minutes))))
        self.assertEqual(day_events(self.daily, list(reversed(self.minutes))), self.events)

    def test_projection_reveals_only_prefix_and_keeps_closed_buckets_stable(self) -> None:
        opening = self.events[0]
        labels = (DAY, *(timestamp(clock) for clock in ("09:31", "09:35", "09:45", "10:00", "10:00")))
        for period, label in zip(PERIODS, labels, strict=True):
            self.assertEqual(
                project_day(period, self.daily, self.minutes, opening),
                ([], None, {"date": label, "price": 9}),
            )

        first_close, second_open = self.events[1:3]
        before, forming, short_line = project_day("1min", self.daily, self.minutes, first_close)
        self.assertEqual(len(before), 1)
        self.assertIsNone(forming)
        self.assertIsNone(short_line)
        self.assertEqual(
            {key: before[0][key] for key in ("date", "open", "close", "volume_shares", "amount_cny")},
            {"date": timestamp("09:31"), "open": 9, "close": 11, "volume_shares": 900, "amount_cny": 8_500},
        )
        self.assertEqual(
            project_day("1min", self.daily, self.minutes, second_open),
            (before, None, {"date": timestamp("09:32"), "price": 14}),
        )

        for period in ("5min", "15min", "30min", "60min", "daily"):
            _, first_forming, _ = project_day(period, self.daily, self.minutes, first_close)
            _, next_forming, _ = project_day(period, self.daily, self.minutes, second_open)
            self.assertEqual(
                next_forming, {**first_forming, "high": 14, "close": 14},
            )
            self.assertEqual(next_forming["low"], 8)
            self.assertEqual(next_forming["volume_shares"], 900)
            self.assertIsNone(next_forming["macd_dif"])

        five_close = self.by_key[(timestamp("09:35"), 0)]
        next_five_open = self.by_key[(timestamp("09:35"), 1)]
        closed, _, _ = project_day("5min", self.daily, self.minutes, five_close)
        self.assertEqual((closed[0]["high"], closed[0]["volume_shares"]), (40, 2_000))
        self.assertEqual(
            project_day("5min", self.daily, self.minutes, next_five_open),
            (closed, None, {"date": timestamp("09:40"), "price": 50}),
        )

        for period, expected_bars in zip(PERIODS, (1, 240, 48, 16, 8, 5), strict=True):
            rows, forming, short_line = project_day(period, self.daily, self.minutes, self.events[-1])
            self.assertEqual(len(rows), expected_bars)
            self.assertEqual(sum(row["volume_shares"] for row in rows), 49_000)
            self.assertIsNone(forming)
            self.assertIsNone(short_line)

    def test_projection_reuses_validated_minute_session_and_skips_inapplicable_periods(self) -> None:
        expected = {
            period: project_day(period, self.daily, self.minutes, self.events[-1])
            for period in PERIODS
        }
        with patch(
            "app.services.replay_timeline.prepare_minute_session", wraps=prepare_minute_session,
        ) as prepare:
            session = prepare(self.minutes, DAY)
            actual = {
                period: project_day(period, self.daily, self.minutes, self.events[-1], minute_session=session)
                for period in PERIODS
            }
            self.assertEqual(prepare.call_count, 1)
        self.assertEqual(actual, expected)

        with patch("app.services.replay_timeline.prepare_minute_session") as prepare:
            self.assertEqual(
                project_day("1min", self.daily, self.minutes, self.events[-1], interval="5min"),
                ([], None, None),
            )
            prepare.assert_not_called()

    def test_complete_minutes_without_opening_snapshot_keep_intraday_projection(self) -> None:
        minutes = self.minutes[1:]
        daily = {**self.daily, "open": minutes[0]["open"]}
        self.assertTrue(has_minute_session(minutes))
        opening, first_close, *_ = day_events(daily, minutes)
        self.assertEqual(opening, ReplayEvent(timestamp("09:30"), "open", 10, PERIODS))
        self.assertEqual(first_close, self.events[1])
        self.assertEqual(project_day("5min", daily, minutes, opening),
                         ([], None, {"date": timestamp("09:35"), "price": 10}))
        rows, forming, quote = project_day("1min", daily, minutes, first_close)
        self.assertEqual((rows, forming, quote), ([chart_minute_bar(minutes[0])], None, None))
        rows, _, _ = project_day("5min", daily, minutes, self.events[-1])
        self.assertEqual((len(rows), rows[0]["open"], rows[0]["volume_shares"]), (48, 10, 1300))

    def test_incomplete_session_keeps_daily_projection(self) -> None:
        for missing in ([], self.minutes[2:], self.minutes[:-1], [*self.minutes[:-1], self.minutes[-2]]):
            self.assertFalse(has_minute_session(missing))
            opening, closing = day_events(self.daily, missing)
            self.assertEqual(opening, ReplayEvent(timestamp("09:30"), "open", 9, ("daily",)))
            self.assertEqual(closing, ReplayEvent(timestamp("15:00"), "close", 11, ("daily",), 52, 1))
            self.assertEqual(
                project_day("daily", self.daily, missing, opening), ([], None, {"date": DAY, "price": 9}),
            )
            rows, forming, short_line = project_day("daily", self.daily, missing, closing)
            self.assertEqual({key: rows[0][key] for key in self.daily}, self.daily)
            self.assertIsNone(rows[0]["kdj_j"])
            self.assertIsNone(forming)
            self.assertIsNone(short_line)
            self.assertEqual(project_day("1min", self.daily, missing, closing), ([], None, None))

    def test_elapsed_time_and_trade_buckets_use_session_boundaries(self) -> None:
        self.assertEqual(trading_seconds_between(self.events[0], self.events[1]), 60)
        self.assertEqual(trading_seconds_between(self.events[1], self.events[2]), 0)
        morning_close = self.by_key[(timestamp("11:30"), 0)]
        afternoon_open = self.by_key[(timestamp("13:00"), 1)]
        self.assertEqual(trading_seconds_between(morning_close, afternoon_open), 0)
        self.assertEqual(trading_seconds_between(
            self.by_key[(timestamp("11:29"), 1)], self.by_key[(timestamp("13:01"), 0)],
        ), 120)
        next_day = ReplayEvent("2026-11-25T09:30:00", "open", 10, PERIODS)
        self.assertEqual(trading_seconds_between(self.events[-1], next_day), 0)

        self.assertEqual(trade_bar_date(timestamp("09:35"), "open", "daily"), DAY)
        self.assertEqual(trade_bar_date(timestamp("09:35"), "close", "1min"), timestamp("09:35"))
        self.assertEqual(trade_bar_date(timestamp("09:35"), "open", "1min"), timestamp("09:36"))
        self.assertEqual(trade_bar_date(timestamp("09:35"), "close", "5min"), timestamp("09:35"))
        self.assertEqual(trade_bar_date(timestamp("09:35"), "open", "5min"), timestamp("09:40"))
        self.assertEqual(trade_bar_date(timestamp("09:36"), "open", "5min"), timestamp("09:40"))
        self.assertEqual(trade_bar_date(timestamp("13:00"), "open", "5min"), timestamp("13:05"))
        self.assertEqual(trade_bar_date(timestamp("10:00"), "close", "60min"), timestamp("10:00"))
        self.assertEqual(trade_bar_date(timestamp("10:00"), "open", "60min"), timestamp("11:00"))
        self.assertEqual(trade_bar_date(timestamp("11:30"), "close", "60min"), timestamp("12:00"))
        self.assertEqual(trade_bar_date(timestamp("13:00"), "open", "60min"), timestamp("14:00"))

    def test_chart_conversion_preserves_available_history_indicators(self) -> None:
        bar = chart_minute_bar({**self.minutes[1], "volume_ma5": 1.5, "macd_dif": 0})
        self.assertEqual(bar["date"], timestamp("09:31"))
        self.assertEqual(bar["volume_shares"], 200)
        self.assertEqual(bar["amount_cny"], 2_200)
        self.assertEqual(bar["volume_ma5_shares"], 150)
        self.assertEqual(bar["macd_dif"], 0)
        self.assertIsNone(bar["volume_ma10_shares"])
        self.assertIsNone(bar["rsi_6"])
