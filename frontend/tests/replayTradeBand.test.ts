import assert from "node:assert/strict";
import test from "node:test";
import type { DrawingPlot } from "../src/components/detail/DrawingOverlay.tsx";
import { replayTradeBandBounds } from "../src/components/replay/replayTradeBand.ts";

const dates = ["2021-03-25", "2021-03-26", "2021-03-29"];
const plot: DrawingPlot = {
  left: 100, top: 20, width: 108, height: 200, startIndex: 0, endIndex: 2,
  priceAtTop: 20, priceAtBottom: 10, dates,
};
const indices = new Map(dates.map((date, index) => [date, index]));
const band = { startDate: dates[0], endDate: dates[2], startPrice: 16, sellPrice: 13 };

test("矩形色带的两个对角落在买卖成交点", () => {
  assert.deepEqual(replayTradeBandBounds(plot, band, indices), { left: 118, top: 100, width: 72, height: 60 });
  assert.deepEqual(replayTradeBandBounds(plot, { ...band, startPrice: 13, sellPrice: 16 }, indices),
    { left: 118, top: 100, width: 72, height: 60 });
  assert.deepEqual(replayTradeBandBounds({ ...plot, width: 60 }, band, indices),
    { left: 110, top: 100, width: 40, height: 60 });
});

test("色带沿可见日线和价格范围裁剪，平移时仍对齐成交点", () => {
  assert.deepEqual(replayTradeBandBounds({ ...plot, left: 136, width: 72, startIndex: 1 }, band, indices),
    { left: 136, top: 100, width: 54, height: 60 });
  assert.deepEqual(replayTradeBandBounds({ ...plot, width: 72, endIndex: 1 }, { ...band, startPrice: 23 }, indices),
    { left: 118, top: 20, width: 54, height: 140 });
  assert.equal(replayTradeBandBounds(plot, { ...band, startPrice: 23, sellPrice: 21 }, indices), null);
});

test("先显示开盘卖出记录，等卖出 K 线揭晓才连接成交点；同价只画细线", () => {
  const revealed = dates.slice(0, 2);
  const openPlot = { ...plot, dates: revealed, width: 72, endIndex: 1 };
  assert.equal(replayTradeBandBounds(openPlot, band, new Map(revealed.map((date, index) => [date, index]))), null);
  assert.deepEqual(replayTradeBandBounds(plot, { ...band, startPrice: 10, sellPrice: 10 }, indices),
    { left: 118, top: 219, width: 72, height: 1 });
});
