import assert from "node:assert/strict";
import test from "node:test";
import { DetailRequestError, fetchDailyDetail } from "../src/app/detailApi.ts";
import { focusViewport, resolveViewport } from "../src/components/detail/chartViewport.ts";
import {
  getDetailHistoryRequestSize,
  getMissingMovingAverageRange,
  isSameDetailSource,
  mergeDetailRows,
} from "../src/components/detail/detailLoading.ts";

test("首批300根覆盖默认视口，历史余量到150根才预取", () => {
  assert.equal(getDetailHistoryRequestSize({ hasMore: true, availableBeforeEnd: 300, requestedBars: 100 }), 0);
  assert.equal(getDetailHistoryRequestSize({ hasMore: true, availableBeforeEnd: 451, requestedBars: 300 }), 0);
  assert.equal(getDetailHistoryRequestSize({ hasMore: true, availableBeforeEnd: 450, requestedBars: 300 }), 300);
});

test("大幅缩小按真实目标串行补齐，单批不超过1000且满足后停止", () => {
  let loaded = 300;
  let filling = false;
  const batches: number[] = [];
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const limit = getDetailHistoryRequestSize({ hasMore: true, availableBeforeEnd: loaded, requestedBars: 5000, filling });
    if (limit === 0) break;
    batches.push(limit);
    loaded += limit;
    filling = true;
  }
  assert.deepEqual(batches, [1000, 1000, 1000, 1000, 1000]);
  assert.equal(loaded, 5300);
  assert.equal(getDetailHistoryRequestSize({ hasMore: true, availableBeforeEnd: loaded, requestedBars: 5000, filling }), 0);
});

test("填充期间继续补足余量，源头耗尽或新的目标已满足就停", () => {
  assert.equal(getDetailHistoryRequestSize({ hasMore: true, availableBeforeEnd: 750, requestedBars: 500, filling: true }), 300);
  assert.equal(getDetailHistoryRequestSize({ hasMore: true, availableBeforeEnd: 750, requestedBars: 100, filling: true }), 0);
  assert.equal(getDetailHistoryRequestSize({ hasMore: false, availableBeforeEnd: 300, requestedBars: 5000, filling: true }), 0);
  assert.equal(getDetailHistoryRequestSize({ hasMore: true, availableBeforeEnd: 0, requestedBars: 100 }), 0);
  assert.equal(getDetailHistoryRequestSize({ hasMore: true, availableBeforeEnd: 500, requestedBars: 300, pendingPanBars: 100 }), 300);
});

test("前插历史线性合并去重，保留已有对象及按日期保存的视角", () => {
  const existing = [{ date: "2026-01-03", close: 3 }, { date: "2026-01-04", close: 4 }];
  const prefix = [{ date: "2026-01-01", close: 1 }, { date: "2026-01-02", close: 2 }, { date: "2026-01-03", close: 30 }];
  const merged = mergeDetailRows(existing, prefix);
  assert.deepEqual(merged.map((row) => row.date), ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"]);
  assert.equal(merged[2], existing[0]);
  const viewport = { barSpacing: 10, endDate: "2026-01-03" };
  const before = resolveViewport(existing.map((row) => row.date), viewport, 10);
  const after = resolveViewport(merged.map((row) => row.date), viewport, 10);
  assert.equal(existing[before.endIndex].date, merged[after.endIndex].date);
});

test("缩小过程中接收有用前缀后，继续围绕目标日期聚焦", () => {
  const dates = Array.from({ length: 600 }, (_, index) => new Date(Date.UTC(2020, 0, index + 1)).toISOString().slice(0, 10));
  const recent = dates.slice(300);
  const focus = recent[20];
  const pending = focusViewport(recent, { barSpacing: 1, endDate: null }, focus, true, 500);
  assert.ok(pending.missingEarlierBars > 0);
  const complete = focusViewport(dates, pending.viewport, focus, true, 500);
  const range = resolveViewport(dates, complete.viewport, 500);
  assert.equal(complete.missingEarlierBars, 0);
  assert.equal(range.visibleBars, 500);
  assert.equal(range.endIndex - dates.indexOf(focus), 250);
});

test("只允许同标的同版本响应拼接，视口变化不使有用请求过期", () => {
  const requested = { symbol: "000001.SZ", snapshotVersion: "v1" };
  assert.equal(isSameDetailSource(requested, { ...requested }), true);
  assert.equal(isSameDetailSource(requested, { symbol: "600036.SH", snapshotVersion: "v1" }), false);
  assert.equal(isSameDetailSource(requested, { symbol: "000001.SZ", snapshotVersion: "v2" }), false);
});

test("均线补载更早历史和新揭晓日线，已有覆盖区间不重复请求", () => {
  const dates = ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"];
  assert.deepEqual(getMissingMovingAverageRange(dates, null), { start: dates[0], end: dates[3] });
  assert.deepEqual(getMissingMovingAverageRange(dates, { start: dates[2], end: dates[2] }),
    { start: dates[0], end: dates[1] });
  assert.deepEqual(getMissingMovingAverageRange(dates, { start: dates[0], end: dates[2] }),
    { start: dates[3], end: dates[3] });
  assert.equal(getMissingMovingAverageRange(dates, { start: dates[0], end: dates[3] }), null);
  assert.equal(getMissingMovingAverageRange(dates.slice(2), { start: dates[0], end: dates[3] }), null);
  assert.equal(getMissingMovingAverageRange([], null), null);
});

test("请求带快照版本，普通失败重试保持原日期游标，409保留明确状态", async () => {
  const previousFetch = globalThis.fetch;
  const urls: string[] = [];
  let attempt = 0;
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    attempt += 1;
    if (attempt === 1) return new Response(JSON.stringify({ detail: "读取失败" }), { status: 503 });
    return new Response(JSON.stringify({ detail: "快照已变化" }), { status: 409 });
  };
  try {
    const query = { limit: 300, before: "2026-01-01", snapshotVersion: "v1" };
    await assert.rejects(fetchDailyDetail("000001.SZ", query), (error: unknown) => error instanceof DetailRequestError && error.status === 503);
    await assert.rejects(fetchDailyDetail("000001.SZ", query), (error: unknown) => error instanceof DetailRequestError && error.status === 409);
    assert.equal(urls[0], urls[1]);
    const params = new URL(urls[0], "http://localhost").searchParams;
    assert.equal(params.get("before"), query.before);
    assert.equal(params.get("snapshot_version"), "v1");
    assert.equal(params.get("limit"), "300");
  } finally {
    globalThis.fetch = previousFetch;
  }
});
