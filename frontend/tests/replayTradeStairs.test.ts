import assert from "node:assert/strict";
import test from "node:test";
import type { DrawingPlot } from "../src/components/detail/DrawingOverlay.tsx";
import type { ReplayProfitRow } from "../src/components/replay/replayTrades.ts";
import { replayTradeStairs } from "../src/components/replay/replayTradeStairs.ts";

const plot: DrawingPlot = {
  left: 0, top: 0, width: 180, height: 100,
  startIndex: 0, endIndex: 4, priceAtTop: 20, priceAtBottom: 10,
  dates: ["2016-09-01", "2016-09-02", "2016-09-05", "2016-09-06", "2016-09-07"],
};
const indices = new Map(plot.dates.map((date, index) => [date, index]));

function match(start: number, end: number, startPrice: number, sellPrice: number, pnl: number): ReplayProfitRow {
  return {
    id: `${start}-${end}`, saleId: plot.dates[end], startDate: plot.dates[start], startPrice,
    endDate: plot.dates[end], sellPhase: "close", pnl, shares: 100, buyPrice: startPrice, sellPrice,
  };
}

test("卖出总览沿同一条曲线穿过买卖点，峰顶两侧的切线都水平", () => {
  const buys = [match(0, 4, 12, 17, 100), match(1, 4, 14, 17, 100), match(2, 4, 18, 17, -100), match(3, 4, 19, 17, -100)];
  const [gain, loss] = replayTradeStairs(plot, buys, "sell", indices);
  const contour = "M18,80 C30,73.33333333333333 42,66.66666666666667 54,60 C66,53.333333333333336 78,23.333333333333332 90,20 C102,16.666666666666668 114,10 126,10 C138,10 150,30 162,30";
  assert.equal(gain.path, `${contour} L162,80 L18,80 Z`);
  assert.equal(loss.path, `${contour} L162,30 L18,30 Z`);
  assert.deepEqual(gain.clip, { left: 18, top: 30, width: 144, height: 50 });
  assert.deepEqual(loss.clip, { left: 18, top: 10, width: 144, height: 20 });
  assert.equal(gain.tone, "gain");
  assert.equal(loss.tone, "loss");
});

test("全为上涨批次时曲线仍穿过最后一个买点并接到共同卖价", () => {
  const buys = [match(0, 4, 12, 17, 100), match(1, 4, 14, 17, 100), match(2, 4, 16, 17, 100)];
  const [band] = replayTradeStairs(plot, buys, "sell", indices);
  assert.match(band.path, /90,40 C114,[\d.]+ 138,30 162,30 L162,80 L18,80 Z$/);
  assert.equal(band.direction, "up");
});

test("同日两笔买入共用 K 线中心，扣费导致的亏损仍可在卖价下方标绿", () => {
  const buys = [match(0, 4, 12, 17, 100), match(1, 4, 16, 17, 100),
    { ...match(1, 4, 16.9, 17, -10), id: "1-close-4" }];
  const [gain, feeLoss] = replayTradeStairs(plot, buys, "sell", indices);
  assert.match(gain.path, /C30,[\d.]+ 42,40 54,40 L54,31/);
  assert.equal(gain.path, feeLoss.path);
  assert.equal(feeLoss.tone, "loss");
  assert.deepEqual(feeLoss.clip, { left: 54, top: 30, width: 108, height: 50 });
  assert.deepEqual(replayTradeStairs(plot, buys, "sell", new Map([...indices].slice(0, -1))), []);
});

test("选中单批仍以真实买卖点为矩形对角", () => {
  assert.deepEqual(replayTradeStairs(plot, [match(3, 4, 19, 17, -100)], "sell", indices), [
    { id: "3-4", tone: "loss", direction: "down", path: "M126,10 L162,10 L162,30 L126,30 Z" },
  ]);
});

test("分批卖出的下跌总览沿买点和此前卖点逐级下降，底部取已成交的最低卖价", () => {
  const sells = [match(0, 2, 19, 17, -200), match(0, 3, 19, 15, -400), match(0, 4, 19, 13, -600)];
  assert.deepEqual(replayTradeStairs(plot, sells, "buy", indices), [
    { id: "0-2", tone: "loss", direction: "down", path: "M18,10 L90,10 L90,30 L126,30 L126,50 L162,50 L162,70 L18,70 Z" },
  ]);
  // 未揭晓当天日 K 的卖点不为总览新增价格边界。
  const dates = plot.dates.slice(0, -1);
  assert.deepEqual(replayTradeStairs({ ...plot, width: 144, endIndex: 3, dates }, sells, "buy",
    new Map(dates.map((date, index) => [date, index]))), [
    { id: "0-2", tone: "loss", direction: "down", path: "M18,10 L90,10 L90,30 L126,30 L126,50 L18,50 Z" },
  ]);
});

test("价格涨跌决定渐变方向，扣费后的盈亏决定颜色，阶梯随视口裁剪", () => {
  const sells = [match(0, 2, 12, 14, -10), match(0, 4, 12, 18, -1)];
  const clipped = { ...plot, left: 36, width: 108, startIndex: 1, endIndex: 3, priceAtTop: 16, priceAtBottom: 11 };
  assert.deepEqual(replayTradeStairs(clipped, sells, "buy", indices), [
    { id: "0-2", tone: "loss", direction: "up", path: "M36,40 L90,40 L90,0 L144,0 L144,80 L36,80 Z" },
  ]);
});

test("视口左右以外已揭晓的卖点仍参与阶梯计算，更早卖点无需重新加载", () => {
  const sells = [match(0, 1, 19, 17, -200), match(0, 3, 19, 15, -400), match(0, 4, 19, 13, -600)];
  const dates = plot.dates.slice(2);
  assert.deepEqual(replayTradeStairs({ ...plot, left: 72, width: 72, endIndex: 1, dates }, sells, "buy",
    new Map(dates.map((date, index) => [date, index]))), [
    { id: "0-1", tone: "loss", direction: "down", path: "M72,30 L126,30 L126,50 L144,50 L144,70 L72,70 Z" },
  ]);
});
