import assert from "node:assert/strict";
import test from "node:test";
import type { ReplayOrder } from "../src/app/replayApi.ts";
import {
  buildReplayTradeMarks, calculateReplayPosition, calculateReplayProfit, placeCalendarTrades, replayFillId,
} from "../src/components/replay/replayTrades.ts";

function fill(day: number, action: "buy" | "sell", price: number, shares: number, fields: Partial<ReplayOrder> = {}): ReplayOrder {
  return {
    date: `2021-06-${String(day).padStart(2, "0")}`, phase: "open", action, price, shares,
    status: "filled", reason: null, commission: 0, stamp_duty: 0, transfer_fee: 0, ...fields,
  };
}

test("较长分钟周期使用服务端成交落点，旧成交按对应周期定位", () => {
  const mapped = fill(1, "buy", 10, 100, {
    timestamp: "2021-06-01T11:30:00",
    chart_dates: { "15min": "2021-06-01T11:30:00", "30min": "2021-06-01T11:30:00", "60min": "2021-06-01T12:00:00" },
  });
  const legacy = fill(2, "buy", 10, 100);

  for (const [period, opening] of [["15min", "09:45"], ["30min", "10:00"], ["60min", "10:00"]] as const) {
    assert.deepEqual(buildReplayTradeMarks([mapped, legacy], period).map(({ date }) => date),
      [mapped.chart_dates?.[period], `2021-06-02T${opening}:00`]);
  }
});

test("匿名周线成交映射到已揭晓的周期落点并随周线形成更新", () => {
  const [earlier, open, close] = [
    fill(1, "buy", 10, 100, { date: "1000000001" }),
    fill(2, "buy", 10, 100, { date: "1000000002" }),
    fill(4, "sell", 12, 100, { date: "1000000004" }),
  ];
  const opening = placeCalendarTrades([open], "weekly", [], "1000000002");
  assert.equal(buildReplayTradeMarks(opening, "weekly")[0].date, "1000000002");

  const forming = placeCalendarTrades([earlier, open, close], "weekly", [
    { bucket_first_date: "1000000002", date: "1000000004" },
  ]);
  assert.equal(forming[0], earlier);
  assert.deepEqual(buildReplayTradeMarks(forming, "weekly").map(({ date, kind }) => [date, kind]),
    [["1000000004", "T"]]);
});

test("只标成交，双向成交日合并成一个 T 并保留两边实际股数，同向成交按阶段分别标记", () => {
  const firstBuy = fill(1, "buy", 10, 100);
  const secondBuy = fill(1, "buy", 11, 200, { phase: "close" });
  const sell = fill(2, "sell", 12, 200);
  const thirdBuy = fill(2, "buy", 13, 100, { phase: "close" });
  const fourthBuy = fill(3, "buy", 10, 100);
  const rejectedSell = fill(3, "sell", 11, 100, { phase: "close", status: "rejected" });
  const skipped = fill(4, "buy", 10, 0, { action: "skip", status: "skipped" });

  const marks = buildReplayTradeMarks([firstBuy, secondBuy, sell, thirdBuy, fourthBuy, rejectedSell, skipped]);
  assert.deepEqual(marks.map(({ id, kind }) => [id, kind]), [
    ["2021-06-01-open", "B"], ["2021-06-01-close", "B"], ["2021-06-02-T", "T"], ["2021-06-03-open", "B"],
  ]);
  assert.equal(marks[2].buy, thirdBuy);
  assert.equal(marks[2].sell, sell);
});

test("同一时点的条件卖出和手动卖出使用独立标记和盈亏明细", () => {
  const buy = fill(1, "buy", 10, 200);
  const timestamp = "2021-06-02T15:00:00";
  const conditional = fill(2, "sell", 10.30, 100, { phase: "close", timestamp, condition_source: "daily_estimate" });
  const manual = fill(2, "sell", 9.20, 100, { phase: "close", timestamp });
  const orders = [buy, conditional, manual];
  assert.equal(new Set(buildReplayTradeMarks(orders).map(({ id }) => id)).size, 3);
  const profit = calculateReplayProfit(orders, "fifo", 9.20);
  assert.equal(profit.bySellId.get(replayFillId(conditional))?.[0].pnl, 30);
  assert.equal(profit.bySellId.get(replayFillId(manual))?.[0].pnl, -80);
});

test("同一判断点的多笔买卖按成交编号区分，并各自保留盈亏明细", () => {
  const opening = "2021-06-01T09:30:00";
  const closing = "2021-06-02T15:00:00";
  const orders = [
    fill(1, "buy", 10, 100, { id: "first-buy", timestamp: opening }),
    fill(1, "buy", 10, 100, { id: "second-buy", timestamp: opening }),
    fill(2, "sell", 11, 100, { id: "first-sell", phase: "close", timestamp: closing, condition_source: "daily_estimate" }),
    fill(2, "sell", 9, 100, { id: "second-sell", phase: "close", timestamp: closing, condition_source: "daily_estimate" }),
  ];
  assert.deepEqual(buildReplayTradeMarks(orders).map(({ id }) => id), orders.map(({ id }) => id));
  const profit = calculateReplayProfit(orders, "fifo", 9);
  assert.equal(profit.bySellId.get("first-sell")?.[0].pnl, 100);
  assert.equal(profit.bySellId.get("second-sell")?.[0].pnl, -100);
});

test("先进先出逐批扣费，平均成本合并成一条色带，两者整轮净盈亏相同", () => {
  const sell = fill(7, "sell", 12, 300, { commission: 5, stamp_duty: 1.8, transfer_fee: 0.04 });
  const orders = [10, 11, 12, 13].map((price, index) => fill(index + 1, "buy", price, 100, {
    commission: 5, transfer_fee: 0.01,
  })).concat(sell);

  const fifo = calculateReplayProfit(orders, "fifo", 12);
  assert.deepEqual(fifo.bySellId.get(replayFillId(sell))?.map(({ startDate, startPrice, shares, pnl }) => [startDate, startPrice, shares, pnl]), [
    [orders[0].date, 10, 100, 192.71], [orders[1].date, 11, 100, 92.71], [orders[2].date, 12, 100, -7.29],
  ]);
  assert.equal(fifo.remainingShares, 100);
  assert.equal(fifo.remainingCost?.toFixed(4), "13.0501");
  assert.equal(fifo.roundRealized, 278.13);
  assert.equal(fifo.unrealized, -105.01);
  assert.equal(fifo.breakEven?.toFixed(4), "10.2688");

  const average = calculateReplayProfit(orders, "average", 12);
  assert.deepEqual(average.bySellId.get(replayFillId(sell))?.map(({ startDate, startPrice, shares, pnl }) => [startDate, startPrice, shares, pnl]), [
    [orders[0].date, 10, 300, 128.13],
  ]);
  assert.equal(average.remainingShares, 100);
  assert.equal(average.remainingCost?.toFixed(4), "11.5501");
  assert.equal(average.unrealized, 44.99);
  assert.equal(average.breakEven?.toFixed(4), "10.2688");
  assert.equal(fifo.roundTotal, 173.12);
  assert.equal(average.roundTotal, fifo.roundTotal);
});

test("持仓摘要使用轻量汇总并与平均成本结果一致", () => {
  const orders = [
    fill(1, "buy", 10, 300, { commission: 5.02 }),
    fill(2, "sell", 11, 100, { commission: 5 }),
    fill(2, "sell", 10, 100, { phase: "close", commission: 5 }),
    fill(3, "buy", 9, 100, { commission: 5 }),
  ];
  const position = calculateReplayPosition(orders, 12);
  const full = calculateReplayProfit(orders, "average", 12);
  assert.deepEqual(position, {
    remainingShares: full.remainingShares,
    remainingCost: full.remainingCost,
    unrealized: full.unrealized,
  });
});

test("同日先买后卖时先进先出只销旧仓，加权平均按卖前全部持仓成本计价", () => {
  const first = fill(1, "buy", 10, 100);
  const sameDayBuy = fill(2, "buy", 20, 100);
  const sameDaySell = fill(2, "sell", 15, 100, { phase: "close" });
  const orders = [first, sameDayBuy, sameDaySell];

  const fifo = calculateReplayProfit(orders, "fifo", 15);
  assert.equal(fifo.bySellId.get(replayFillId(sameDaySell))?.[0].startDate, first.date);
  assert.equal(fifo.remainingCost, 20);
  assert.equal(fifo.realized, 500);
  assert.equal(fifo.unrealized, -500);

  const average = calculateReplayProfit(orders, "average", 15);
  assert.equal(average.bySellId.get(replayFillId(sameDaySell))?.[0].buyPrice, 15);
  assert.equal(average.bySellId.get(replayFillId(sameDaySell))?.[0].startPrice, 10);
  assert.equal(average.remainingCost, 15);
  assert.equal(average.realized, 0);
  assert.equal(average.unrealized, 0);
});

test("分次减仓耗尽原批买入成本，按分分摊且不重复扣费", () => {
  const sale1 = fill(2, "sell", 10, 100, { commission: 5 });
  const sale2 = fill(2, "sell", 10, 100, { phase: "close", commission: 5 });
  const sale3 = fill(3, "sell", 10, 100, { commission: 5 });
  const summary = calculateReplayProfit([fill(1, "buy", 10, 300, { commission: 5.02 }), sale1, sale2, sale3], "fifo", 10);
  assert.deepEqual([...summary.bySellId.values()].map(([row]) => row.pnl), [-6.67, -6.68, -6.67]);
  assert.equal(summary.realized, -20.02);
  assert.equal(summary.remainingShares, 0);
  assert.equal(summary.remainingCost, null);
  assert.equal(summary.breakEven, null);
});

test("同日两笔买入分别连到已成交的分次卖出，并复用各批扣费明细", () => {
  const openingBuy = fill(1, "buy", 10, 300, { commission: 5.02 });
  const closingBuy = fill(1, "buy", 9, 100, { phase: "close", commission: 5 });
  const firstSale = fill(2, "sell", 11, 100, { commission: 5 });
  const secondSale = fill(2, "sell", 10, 100, { phase: "close", commission: 5 });
  const rejectedSale = fill(3, "sell", 20, 100, { status: "rejected" });
  const finalSale = fill(4, "sell", 12, 200, { commission: 5 });
  const fills = [openingBuy, closingBuy, firstSale, secondSale, rejectedSale];
  const openingId = replayFillId(openingBuy);
  const closingId = replayFillId(closingBuy);

  const partial = calculateReplayProfit(fills, "fifo", 10);
  assert.deepEqual(partial.byBuyId.get(openingId)?.map(({ saleId, sellPhase, pnl }) => [saleId, sellPhase, pnl]), [
    [replayFillId(firstSale), "open", 93.33], [replayFillId(secondSale), "close", -6.68],
  ]);
  assert.equal(partial.byBuyId.has(closingId), false);
  assert.equal(partial.remainingShares, 200);

  const complete = calculateReplayProfit([...fills, finalSale], "fifo", 12);
  const finalRows = complete.bySellId.get(replayFillId(finalSale));
  assert.deepEqual(finalRows?.map(({ buyId, shares, pnl }) => [buyId, shares, pnl]), [
    [openingId, 100, 195.83], [closingId, 100, 292.50],
  ]);
  assert.equal(complete.byBuyId.get(openingId)?.at(-1), finalRows?.[0]);
  assert.equal(complete.byBuyId.get(closingId)?.[0], finalRows?.[1]);
  assert.equal(calculateReplayProfit([...fills, finalSale], "average", 12).byBuyId.size, 0);
});

test("清仓后的整轮结果保留到再次建仓，之后从新一轮计算", () => {
  const orders = [fill(1, "buy", 10, 100), fill(2, "sell", 12, 100)];
  for (const mode of ["fifo", "average"] as const) {
    const flat = calculateReplayProfit(orders, mode, 12);
    assert.equal(flat.roundTotal, 200);

    const open = calculateReplayProfit(orders.concat(fill(3, "buy", 15, 100)), mode, 16);
    assert.equal(open.breakEven, 15);
    assert.equal(open.roundRealized, 0);
    assert.equal(open.roundTotal, 100);
    assert.equal(open.total, 300);

    const nextSale = fill(4, "sell", 14, 100);
    const closed = calculateReplayProfit(orders.concat(fill(3, "buy", 15, 100), nextSale), mode, 14);
    assert.equal(closed.bySellId.get(replayFillId(nextSale))?.[0].startDate, "2021-06-03");
    assert.equal(closed.roundTotal, -100);
    assert.equal(closed.total, 100);
  }
});
