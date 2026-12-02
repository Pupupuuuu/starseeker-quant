import assert from "node:assert/strict";
import test from "node:test";
import { fetchDailyDetail, fetchMovingAverages, fetchTimeSharing, type TimeSharingRow } from "../src/app/detailApi.ts";
import {
  buildTimeSharingSlots, timeSharingLineValues, timeSharingPercent, timeSharingPriceScale,
} from "../src/components/detail/timeSharingData.ts";

function minute(date: string, price: number | null, average = price): TimeSharingRow {
  return {
    date, price, open: price, average, volume_shares: null, macd_dif: null, macd_dea: null, macd_hist: null,
    kdj_k: null, kdj_d: null, kdj_j: null, rsi_6: null, rsi_14: null, rsi_24: null,
  };
}

test("分时每天分成四段，午休前后直接相接，缺失分钟和隔夜仍断开", () => {
  const first = "2026-11-26";
  const second = "2026-11-27";
  const rows = [
    minute(`${first}T09:30:00`, 10),
    minute(`${first}T09:31:00`, null),
    minute(`${first}T10:30:00`, 10.5),
    minute(`${first}T11:30:00`, 11),
    minute(`${first}T13:01:00`, 12),
    minute(`${first}T14:00:00`, 12.5),
    minute(`${first}T15:00:00`, 13),
  ];
  const next = rows.map((row) => minute(`${second}${row.date.slice(10)}`, null));
  const { slots, segments } = buildTimeSharingSlots([{ date: first, rows }, { date: second, rows: next }]);
  assert.deepEqual(slots, [...rows, null, ...next]);
  assert.deepEqual(segments[0].dividers, [
    { label: "10:30", midday: false, position: 2.5 },
    { label: "11:30 / 13:00", midday: true, position: 4 },
    { label: "14:00", midday: false, position: 5.5 },
  ]);
  assert.deepEqual(segments[1].dividers, segments[0].dividers.map((divider) => ({
    ...divider, position: divider.position + rows.length + 1,
  })));
  const line = timeSharingLineValues(slots.map((row) => row?.price ?? null));
  assert.deepEqual(line[0], { value: 10, symbol: "circle" });
  assert.deepEqual(line[1], { value: null, symbol: "none" });
  assert.deepEqual(line.slice(3, 5), [{ value: 11, symbol: "none" }, { value: 12, symbol: "none" }]);
  assert.deepEqual(line.at(-1), { value: null, symbol: "none" });
});

test("价格轴围绕接口前收基准，涨跌幅共用同一基准", () => {
  const scale = timeSharingPriceScale([minute("2026-11-27T09:31:00", 12, 8)], 10);
  assert.equal((scale.min + scale.max) / 2, 10);
  assert.ok(scale.min < 8 && scale.max > 12);
  assert.equal(timeSharingPercent(12, 10), 20);
  assert.equal(timeSharingPercent(8, 10), -20);
  assert.equal(timeSharingPercent(8, null), null);
  assert.equal(timeSharingPercent(null, 10), null);
});

test("个股详情请求保留截止日期和周月线独立快照参数", async () => {
  const original = globalThis.fetch;
  const requests: Array<{ url: URL; signal?: AbortSignal | null }> = [];
  globalThis.fetch = async (input, options) => {
    requests.push({ url: new URL(String(input), "http://localhost"), signal: options?.signal });
    return Response.json({});
  };
  const { signal } = new AbortController();
  try {
    await fetchTimeSharing("000001.SZ", { days: 10, through: "2026-11-27", signal });
    await fetchDailyDetail("000001.SZ", { period: "weekly", before: "2026-11-20", snapshotVersion: "w1", signal });
    await fetchMovingAverages("000001.SZ", { period: "monthly", start: "2026-10-30", end: "2026-11-27",
      periods: [5, 10], snapshotVersion: "m1", signal });
    await fetchDailyDetail("000001.SZ");
    assert.equal(requests[0].url.pathname, "/api/detail/000001.SZ/time-sharing");
    assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), { days: "10", through: "2026-11-27" });
    assert.deepEqual(Object.fromEntries(requests[1].url.searchParams), {
      limit: "300", period: "weekly", before: "2026-11-20", snapshot_version: "w1",
    });
    assert.deepEqual(Object.fromEntries(requests[2].url.searchParams), {
      start: "2026-10-30", end: "2026-11-27", periods: "5,10", period: "monthly", snapshot_version: "m1",
    });
    assert.equal(requests[3].url.searchParams.has("period"), false);
    assert.ok(requests.slice(0, 3).every((request) => request.signal === signal));
  } finally {
    globalThis.fetch = original;
  }
});
