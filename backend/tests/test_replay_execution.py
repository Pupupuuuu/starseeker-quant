from __future__ import annotations

import unittest
from decimal import Decimal

from app.services.replay_execution import DEFAULT_COMMISSION_RATE, execute_order, preview_order_quantities


class ReplayExecutionTest(unittest.TestCase):
    def test_buy_and_sell_fee_components_settle_in_cents(self) -> None:
        buy = execute_order(
            symbol="600036.SH", phase="open", side="buy", price=Decimal("20"),
            cash=Decimal("30000"), shares=0, sellable_shares=0, shares_requested=1000,
        )
        self.assertTrue(buy.filled)
        self.assertEqual(buy.commission, Decimal("6.00"))
        self.assertEqual(buy.stamp_tax, Decimal("0.00"))
        self.assertEqual(buy.transfer_fee, Decimal("0.20"))
        self.assertEqual(buy.cash_change, Decimal("-20006.20"))

        sell = execute_order(
            symbol="600036.SH", phase="close", side="sell", price=Decimal("20"),
            cash=Decimal("0"), shares=1000, sellable_shares=1000, sell_all=True,
        )
        self.assertTrue(sell.filled)
        self.assertEqual(sell.commission, Decimal("6.00"))
        self.assertEqual(sell.stamp_tax, Decimal("10.00"))
        self.assertEqual(sell.transfer_fee, Decimal("0.20"))
        self.assertEqual(sell.cash_change, Decimal("19983.80"))
        self.assertEqual(sell.shares_change, -1000)

    def test_position_target_respects_post_fee_equity_and_board_increments(self) -> None:
        buy = execute_order(
            symbol="600036.SH", phase="open", side="buy", price=Decimal("10"),
            cash=Decimal("90000"), shares=1000, sellable_shares=1000,
            target_percent=Decimal("20"),
        )
        # 买入 1000 股会在费用扣除后略超两成，只能买入 900 股。
        self.assertEqual(buy.shares, 900)

        star = execute_order(
            symbol="688001.SH", phase="close", side="buy", price=Decimal("5"),
            cash=Decimal("10000"), shares=0, sellable_shares=0,
            target_percent=Decimal("20"),
        )
        self.assertEqual(star.shares, 399)
        self.assertEqual(star.commission, Decimal("5.00"))

        beijing = execute_order(
            symbol="920002.BJ", phase="close", side="buy", price=Decimal("5"),
            cash=Decimal("509.99"), shares=0, sellable_shares=0,
            target_percent=Decimal("100"),
        )
        self.assertEqual(beijing.shares, 100)
        self.assertEqual(beijing.transfer_fee, Decimal("0.01"))

    def test_target_respects_cash_and_existing_holdings(self) -> None:
        for cash, shares, target in (("505.00", 0, "100"), ("8000.00", 400, "20")):
            with self.subTest(cash=cash, shares=shares, target=target):
                buy = execute_order(
                    symbol="600036.SH", phase="open", side="buy", price=Decimal("5"),
                    cash=Decimal(cash), shares=shares, sellable_shares=shares,
                    target_percent=Decimal(target),
                )
                self.assertFalse(buy.filled)
                self.assertEqual(buy.fees, 0)
                self.assertEqual(buy.cash_change, 0)

    def test_sellable_shares_apply_to_both_phases(self) -> None:
        for phase in ("open", "close"):
            with self.subTest(phase=phase):
                rejected = execute_order(
                    symbol="600036.SH", phase=phase, side="sell", price=Decimal("10"),
                    cash=Decimal("0"), shares=500, sellable_shares=300, shares_requested=500,
                )
                self.assertFalse(rejected.filled)
                self.assertIn("300 股", rejected.reason or "")
                self.assertEqual(rejected.cash_change, 0)

                sellable = execute_order(
                    symbol="600036.SH", phase=phase, side="sell", price=Decimal("10"),
                    cash=Decimal("0"), shares=500, sellable_shares=300, sell_all=True,
                )
                self.assertEqual(sellable.shares, 300)

    def test_board_remainder_can_be_sold_but_not_bought(self) -> None:
        sale = execute_order(
            symbol="688001.SH", phase="close", side="sell", price=Decimal("20"),
            cash=Decimal("0"), shares=25, sellable_shares=25, sell_all=True,
        )
        self.assertEqual(sale.shares, 25)

        buy = execute_order(
            symbol="688001.SH", phase="close", side="buy", price=Decimal("20"),
            cash=Decimal("10000"), shares=0, sellable_shares=0, shares_requested=199,
        )
        self.assertFalse(buy.filled)
        self.assertIn("200 股", buy.reason or "")

    def test_quick_sizes_round_partial_sales_and_allow_odd_lot_liquidation(self) -> None:
        sizes = preview_order_quantities(
            symbol="688001.SH", phase="close", price=Decimal("10"), cash=Decimal("3005.02"),
            shares=250, sellable_shares=225, commission_rate=DEFAULT_COMMISSION_RATE,
            percentages=[Decimal("50"), Decimal("90.5"), Decimal("100")],
        )
        self.assertEqual((sizes["minimum"], sizes["increment"], sizes["max_buy"]), (200, 1, 299))
        self.assertEqual(sizes["quantities"], [
            {"percent": 50, "buy": 0, "sell": 0},
            {"percent": 90.5, "buy": 247, "sell": 203},
            {"percent": 100, "buy": 299, "sell": 225},
        ])

        remainder = preview_order_quantities(
            symbol="688001.SH", phase="close", price=Decimal("10"), cash=Decimal("0"), shares=25,
            sellable_shares=25, commission_rate=DEFAULT_COMMISSION_RATE,
            percentages=[Decimal("99"), Decimal("100")],
        )
        self.assertEqual([row["sell"] for row in remainder["quantities"]], [0, 25])

    def test_preview_excludes_sales_that_cannot_pay_fees(self) -> None:
        sizes = preview_order_quantities(
            symbol="688001.SH", phase="close", price=Decimal("0.10"), cash=Decimal("0"), shares=25,
            sellable_shares=25, commission_rate=DEFAULT_COMMISSION_RATE,
            percentages=[Decimal("100")],
        )
        self.assertEqual(sizes["sellable_shares"], 25)
        self.assertEqual(sizes["quantities"], [{"percent": 100, "buy": 0, "sell": 0}])

    def test_open_limit_blocks_both_sides_and_close_blocks_one_side(self) -> None:
        for phase in ("open", "close"):
            for limit_status in ("up", "down"):
                for side in ("buy", "sell"):
                    with self.subTest(phase=phase, limit_status=limit_status, side=side):
                        fill = execute_order(
                            symbol="600036.SH", phase=phase, side=side, price=Decimal("10"),
                            cash=Decimal("10000"), shares=300, sellable_shares=300,
                            shares_requested=100, limit_status=limit_status,
                        )
                        valid_side = "sell" if limit_status == "up" else "buy"
                        self.assertEqual(fill.filled, phase == "close" and side == valid_side)
