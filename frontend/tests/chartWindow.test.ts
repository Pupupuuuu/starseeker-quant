import assert from "node:assert/strict";
import test from "node:test";
import { chartDatesWithOpening, chartIndexAtPixel, chartWindow, revealedChartRange } from "../src/components/detail/chartWindow.ts";
import { resolveViewport } from "../src/components/detail/chartViewport.ts";

test("1千、3千、8463根历史只向绘图层提供可见窗口及前后各50根", () => {
  for (const length of [1000, 3000, 8463]) {
    const startIndex = Math.floor(length / 2);
    const range = { startIndex, endIndex: startIndex + 39, visibleBars: 40, requestedBars: 40 };
    const result = chartWindow(length, range);
    assert.deepEqual(result, { startIndex: startIndex - 50, endIndex: startIndex + 90, visibleStart: 50, visibleEnd: 89 });
    assert.equal(result.endIndex - result.startIndex, 140);
    for (const offset of [0, 1, 19, 39]) {
      const index = chartIndexAtPixel(20 + (offset + 0.5) * 20, 20, 800, range);
      assert.equal(index, startIndex + offset);
      assert.equal(index - result.startIndex, result.visibleStart + offset);
    }
  }
});

test("首尾和全历史窗口裁剪不丢失任何K线", () => {
  const first = chartWindow(8463, { startIndex: 0, endIndex: 39, visibleBars: 40, requestedBars: 40 });
  assert.deepEqual(first, { startIndex: 0, endIndex: 90, visibleStart: 0, visibleEnd: 39 });
  const last = chartWindow(8463, { startIndex: 8423, endIndex: 8462, visibleBars: 40, requestedBars: 40 });
  assert.deepEqual(last, { startIndex: 8373, endIndex: 8463, visibleStart: 50, visibleEnd: 89 });
  const all = chartWindow(8463, { startIndex: 0, endIndex: 8462, visibleBars: 8463, requestedBars: 8463 });
  assert.deepEqual(all, { startIndex: 0, endIndex: 8463, visibleStart: 0, visibleEnd: 8462 });
});

test("像素边界、反向框选和两根局部放大都使用全历史索引", () => {
  const range = { startIndex: 8000, endIndex: 8001, visibleBars: 2 };
  assert.equal(chartIndexAtPixel(19, 20, 800, range), 8000);
  assert.equal(chartIndexAtPixel(20, 20, 800, range), 8000);
  assert.equal(chartIndexAtPixel(419.99, 20, 800, range), 8000);
  assert.equal(chartIndexAtPixel(420, 20, 800, range), 8001);
  assert.equal(chartIndexAtPixel(820, 20, 800, range), 8001);
  const reversed = [800, 40].map((x) => chartIndexAtPixel(x, 20, 800, range));
  assert.deepEqual(reversed.sort(), [8000, 8001]);
  assert.equal(chartIndexAtPixel(20, 20, 0, range), -1);
});

test("开盘日占用收盘 K 线的槽位，已揭晓范围排除开盘日，历史视角保持原样", () => {
  const dates = ["2016-07-22", "2016-07-25", "2016-07-26"];
  const openingDate = "2016-07-27";
  const openingDates = chartDatesWithOpening(dates, openingDate);
  const following = { barSpacing: 20, endDate: null };
  const opening = resolveViewport(openingDates, following, 60);
  const closing = resolveViewport([...dates, openingDate], following, 60);
  assert.deepEqual(opening, closing);
  assert.deepEqual(revealedChartRange(opening, dates.length), { ...opening, endIndex: 2, visibleBars: 2 });
  assert.equal(revealedChartRange(closing, dates.length + 1), closing);
  const pinned = { ...following, endDate: "2016-07-26" };
  assert.deepEqual(resolveViewport(openingDates, pinned, 60), resolveViewport(dates, pinned, 60));
  assert.equal(chartDatesWithOpening(dates, "2016-07-26"), dates);
});
