import assert from "node:assert/strict";
import test from "node:test";
import type { DetailSignalRange } from "../src/app/detailNavigation.ts";
import { detailSignalBucket, detailSignalsAtDate, projectDetailSignals } from "../src/components/detail/detailSignals.ts";

function signal(startDate: string, endDate = startDate): DetailSignalRange {
  return {
    startDate, endDate, kind: startDate === endDate ? "marker" : "band",
    complete: true, signalClose: 10, forwardReturns: { 3: null, 5: null, 10: null }, labels: ["均线金叉"],
  };
}

test("自然周从星期一分桶，并能跨年对齐", () => {
  assert.equal(detailSignalBucket("2026-01-02", "weekly"), "2025-12-29");
  assert.equal(detailSignalBucket("2026-01-05", "weekly"), "2026-01-05");
  assert.equal(detailSignalBucket("2026-01-02", "monthly"), "2026-01");
});

test("周中命中投影到同周收盘柱，连续区间按可见原有柱裁切", () => {
  const rows = ["2026-01-09", "2026-01-16", "2026-01-30"].map((date) => ({ date }));
  const point = signal("2026-01-07");
  const band = signal("2026-01-02", "2026-01-28");
  const missing = signal("2026-01-21");
  assert.deepEqual(projectDetailSignals(rows, [point, band, missing], "weekly"), [
    { signal: point, startIndex: 0, endIndex: 0 },
    { signal: band, startIndex: 0, endIndex: 2 },
  ]);
  assert.deepEqual(detailSignalsAtDate([point, band, missing], "2026-01-09", "weekly"), [point, band]);
});

test("月线保留同一根柱内多次命中的实际日期，日线独立区分", () => {
  const rows = ["2026-01-30", "2026-02-27"].map((date) => ({ date }));
  const early = signal("2026-01-06");
  const late = signal("2026-01-21", "2026-02-02");
  assert.deepEqual(projectDetailSignals(rows, [early, late], "monthly"), [
    { signal: early, startIndex: 0, endIndex: 0 },
    { signal: late, startIndex: 0, endIndex: 1 },
  ]);
  assert.deepEqual(detailSignalsAtDate([early, late], "2026-01-30", "monthly"), [early, late]);
  assert.deepEqual(detailSignalsAtDate([early, late], "2026-01-06", "daily"), [early]);
});
