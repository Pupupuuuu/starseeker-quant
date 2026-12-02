import assert from "node:assert/strict";
import test from "node:test";
import {
  getMarketWindow,
  MARKET_HEADER_HEIGHT,
  MARKET_ROW_HEIGHT,
  shouldPrefetchMarketRows,
} from "../src/app/marketLoading.ts";

const viewport = MARKET_HEADER_HEIGHT + 20 * MARKET_ROW_HEIGHT;

test("首批100条在实际可见末行到50时预取，包含阈值边界", () => {
  assert.equal(shouldPrefetchMarketRows(100, 49, true), false);
  assert.equal(shouldPrefetchMarketRows(100, 50, true), true);
  assert.equal(shouldPrefetchMarketRows(100, 51, true), true);
  assert.equal(shouldPrefetchMarketRows(450, 400, true), true);
  assert.equal(shouldPrefetchMarketRows(450, 399, true), false);
});

test("没有可见数据或源头已尽时不预取", () => {
  assert.equal(shouldPrefetchMarketRows(0, 0, true), false);
  assert.equal(shouldPrefetchMarketRows(100, 0, true), false);
  assert.equal(shouldPrefetchMarketRows(100, 100, false), false);
});

test("20行视口仅渲染可见行及上下各20行", () => {
  const range = getMarketWindow(450, 380 * MARKET_ROW_HEIGHT, viewport);
  assert.equal(range.visibleStart, 380);
  assert.equal(range.visibleEnd, 400);
  assert.equal(range.renderStart, 360);
  assert.equal(range.renderEnd, 420);
  assert.equal(range.renderEnd - range.renderStart, 60);
  assert.equal(range.topSpacerHeight, 360 * MARKET_ROW_HEIGHT);
  assert.equal(range.bottomSpacerHeight, 30 * MARKET_ROW_HEIGHT);
});

test("回到顶部和到达尾部时裁剪到已加载范围", () => {
  const top = getMarketWindow(100, 0, viewport);
  assert.deepEqual([top.renderStart, top.renderEnd, top.topSpacerHeight], [0, 40, 0]);
  const bottom = getMarketWindow(100, 80 * MARKET_ROW_HEIGHT, viewport);
  assert.deepEqual([bottom.visibleStart, bottom.visibleEnd, bottom.renderStart, bottom.renderEnd], [80, 100, 60, 100]);
  assert.equal(bottom.bottomSpacerHeight, 0);
});

test("部分可见行也计入实际末行，调整窗口后重新计算", () => {
  const partial = getMarketWindow(100, 1, viewport);
  assert.deepEqual([partial.visibleStart, partial.visibleEnd, partial.renderEnd], [0, 21, 41]);
  const taller = getMarketWindow(100, 0, viewport + 10 * MARKET_ROW_HEIGHT);
  assert.deepEqual([taller.visibleEnd, taller.renderEnd], [30, 50]);
});

test("空列表和未测量视口不会渲染或触发预取", () => {
  const empty = getMarketWindow(0, 0, viewport);
  assert.deepEqual([empty.visibleStart, empty.visibleEnd, empty.renderStart, empty.renderEnd], [0, 0, 0, 0]);
  const hidden = getMarketWindow(100, 20 * MARKET_ROW_HEIGHT, 0);
  assert.deepEqual([hidden.visibleEnd, hidden.renderStart, hidden.renderEnd], [0, 0, 0]);
  assert.equal(hidden.bottomSpacerHeight, 100 * MARKET_ROW_HEIGHT);
});
