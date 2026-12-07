from __future__ import annotations

import unittest
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import duckdb

from app.services.selection_service import SelectionService


_SYMBOL = "000001.SZ"


def _bars(prices: list[tuple[str, float]]) -> list[dict]:
    return [
        {"date": day, "open": close, "high": close, "low": close, "close": close, "volume": 100}
        for day, close in prices
    ]


def _condition(period: str = "daily") -> dict:
    return {"condition_id": "custom_example", "period": period, "fast_window": 5, "slow_window": 20}


class SelectionServiceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.service = SelectionService()
        self.enterContext(patch("app.services.selection_service._instrument_names", return_value={}))

    def test_custom_condition_only_sees_available_prices_and_returns_still_use_later_bars(self) -> None:
        daily = _bars([
            ("2026-01-05", 10), ("2026-01-06", 5), ("2026-01-07", 12),
            ("2026-01-08", 4), ("2026-01-09", 20), ("2026-01-12", 24),
        ])
        code = """
def evaluate(context):
    closes = context["close"]
    available_high = max(closes)
    return [close == available_high for close in closes]
"""
        with (
            patch.object(self.service, "list_custom_conditions", return_value=[
                {"id": "custom_example", "name": "已知最高收盘", "code": code},
            ]),
            patch.object(self.service, "_load_bars", return_value=({_SYMBOL: daily}, "daily-test")),
        ):
            run = self.service.scan(
                start_date=date(2026, 1, 6), end_date=date(2026, 1, 8),
                start_conditions=[_condition()], end_conditions=[],
            )

        self.assertEqual([hit["start_date"] for hit in run["results"][0]["hits"]], ["2026-01-07"])
        hit = run["results"][0]["hits"][0]
        self.assertEqual(hit["signal_close"], 12)
        self.assertEqual(hit["forward_returns"]["3"], {"date": "2026-01-12", "close": 24, "return_pct": 100})
        self.assertIsNone(hit["forward_returns"]["5"])
        self.assertEqual(run["statistics"]["3"]["sample_count"], 1)
        self.assertEqual(run["statistics"]["5"]["sample_count"], 0)

    def test_weekly_condition_uses_previous_closed_bar_until_next_close(self) -> None:
        daily = _bars([
            ("2026-01-08", 8), ("2026-01-09", 10), ("2026-01-12", 10),
            ("2026-01-13", 10), ("2026-01-16", 7),
        ])
        weekly = _bars([("2026-01-02", 8), ("2026-01-09", 10), ("2026-01-16", 7)])
        code = 'def evaluate(context):\n    return [close >= 10 for close in context["close"]]'
        with (
            patch.object(self.service, "list_custom_conditions", return_value=[
                {"id": "custom_example", "name": "收盘触发", "code": code},
            ]),
            patch.object(self.service, "_load_bars", side_effect=[
                ({_SYMBOL: daily}, "daily-test"), ({_SYMBOL: weekly}, "weekly-test"),
            ]),
        ):
            run = self.service.scan(
                start_date=date(2026, 1, 8), end_date=date(2026, 1, 16),
                start_conditions=[_condition("weekly")], end_conditions=[],
            )

        self.assertEqual([hit["start_date"] for hit in run["results"][0]["hits"]], ["2026-01-09"])

    def test_already_satisfied_custom_condition_does_not_trigger_at_scan_boundary(self) -> None:
        daily = _bars([
            ("2026-01-05", 11), ("2026-01-06", 13), ("2026-01-07", 9), ("2026-01-08", 12),
        ])
        code = 'def evaluate(context):\n    return [close >= 10 for close in context["close"]]'
        with (
            patch.object(self.service, "list_custom_conditions", return_value=[
                {"id": "custom_example", "name": "收盘触发", "code": code},
            ]),
            patch.object(self.service, "_load_bars", return_value=({_SYMBOL: daily}, "daily-test")),
        ):
            run = self.service.scan(
                start_date=date(2026, 1, 6), end_date=date(2026, 1, 8),
                start_conditions=[_condition()], end_conditions=[],
            )

        self.assertEqual([hit["start_date"] for hit in run["results"][0]["hits"]], ["2026-01-08"])

    def test_forward_returns_use_actual_bars_after_long_data_gap(self) -> None:
        resumption = date(2026, 4, 1)
        later_dates = [
            day for offset in range(20)
            if (day := resumption + timedelta(days=offset)).weekday() < 5
        ]
        prices = [(date(2026, 1, 5), 8), (date(2026, 1, 6), 10), (date(2026, 2, 19), 11)]
        prices.extend((day, 12 + index) for index, day in enumerate(later_dates))
        code = 'def evaluate(context):\n    return [close >= 10 for close in context["close"]]'
        with TemporaryDirectory() as directory:
            path = Path(directory) / "daily.parquet"
            with duckdb.connect() as connection:
                connection.execute("CREATE TABLE prices(symbol VARCHAR, trade_date DATE, close DOUBLE)")
                connection.executemany("INSERT INTO prices VALUES (?, ?, ?)", [
                    (_SYMBOL, day, price) for day, price in prices
                ])
                connection.execute("""
                    COPY (
                        SELECT symbol, trade_date, close AS open, close AS high, close AS low, close,
                               100 AS volume_shares
                        FROM prices
                    ) TO ? (FORMAT PARQUET)
                """, [str(path)])
            with (
                patch.object(self.service, "list_custom_conditions", return_value=[
                    {"id": "custom_example", "name": "收盘触发", "code": code},
                ]),
                patch("app.services.selection_service.daily_source", return_value=(path, None)),
            ):
                run = self.service.scan(
                    start_date=date(2026, 1, 6), end_date=date(2026, 1, 6),
                    start_conditions=[_condition()], end_conditions=[],
                )

        hit = run["results"][0]["hits"][0]
        self.assertEqual(hit["forward_returns"]["10"],
                         {"date": later_dates[8].isoformat(), "close": 20, "return_pct": 100})

    def test_fixed_duration_is_interrupted_even_when_natural_end_has_no_data(self) -> None:
        dates = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]
        hits = self.service._scan_symbol(
            dates, [({"name": "开始"}, dates, [True, False, True, False])], [],
            date(2026, 1, 5), date(2026, 1, 8), [{"date": day} for day in dates], 5,
        )
        self.assertEqual(
            [(hit["start_date"], hit["end_date"], hit["close_reason"]) for hit in hits],
            [("2026-01-05", "2026-01-06", "restarted"), ("2026-01-07", "2026-01-08", "data_end")],
        )
