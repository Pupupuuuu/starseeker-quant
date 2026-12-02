import assert from "node:assert/strict";
import test from "node:test";
import { formatDrawingDateInput, loadDrawingPointQuote, parseDrawingDate, resolveDrawingDates } from "../src/components/detail/drawingDates.ts";
import { createBlindDrawingDates } from "../src/components/replay/blindDrawingDates.ts";
import type { DailyBar } from "../src/app/detailApi.ts";

function bar(date: string): DailyBar {
  return {
    date, open: 10, high: 11, low: 9, close: 10, volume_shares: 100,
    volume_ma5_shares: null, volume_ma10_shares: null, amount_cny: 1000,
    macd_dif: null, macd_dea: null, macd_hist: null,
    rsi_6: null, rsi_14: null, rsi_24: null, kdj_k: null, kdj_d: null, kdj_j: null,
  };
}

test("分钟绘图时间只接受有效的本地 K 线时间格式", () => {
  assert.equal(parseDrawingDate("2026-11-02T09:35", "1min"), "2026-11-02T09:35:00");
  assert.equal(parseDrawingDate("2026-11-02T09:35:00", "5min"), "2026-11-02T09:35:00");
  assert.equal(parseDrawingDate("2026-02-30T09:35", "1min"), null);
  assert.equal(parseDrawingDate("2026-11-02", "1min"), null);
  assert.equal(formatDrawingDateInput("2026-11-02T09:35:00", "1min"), "2026-11-02T09:35");
});

test("分钟绘图编辑会向前加载历史并按 K 线根数计算定位偏移", async () => {
  const current = [bar("2026-11-02T09:40:00"), bar("2026-11-02T09:45:00"), bar("2026-11-02T09:50:00")];
  const older = [bar("2026-11-02T09:30:00"), bar("2026-11-02T09:35:00")];
  let calls = 0;
  const result = await resolveDrawingDates(
    "600036.SH", current.map(({ date }) => date), [older[0].date], new AbortController().signal,
    undefined, "5min", async (_symbol, query) => {
      calls += 1;
      assert.equal(query.before, current[0].date);
      return { rows: older, has_more: false };
    },
  );

  assert.equal(calls, 1);
  assert.equal(result.referenceDate, current.at(-1)?.date);
  assert.equal(result.offsets.get("2026-11-02T09:30:00"), -4);
  assert.equal(result.offsets.get("2026-11-02T09:40:00"), -2);
});

test("匿名定位点按序号编辑，揭晓时保留交易日和分钟", () => {
  const calendar = createBlindDrawingDates(-1, ["2020-01-02", "2020-01-03", "2020-01-06"]);
  assert.equal(parseDrawingDate("-1", "daily", true), "0999999999");
  assert.equal(calendar.toChart("0999999999"), "2020-01-02");
  const minute = parseDrawingDate("1 09:35", "5min", true)!;
  assert.equal(formatDrawingDateInput(minute, "5min", true), "1 09:35");
  assert.equal(calendar.toChart(minute), "2020-01-06T09:35:00");
  assert.equal(calendar.toStorage("2020-01-06T09:35:00"), minute);
  assert.equal(calendar.toStorage("2020-01-05"), null);
  assert.equal(calendar.toChart("1000000002"), null);
  assert.equal(parseDrawingDate("1 09:61", "5min", true), null);
  assert.equal(parseDrawingDate("2020-01-06", "daily", true), null);
});

test("匿名绘图取历史价格时用日序和盘中时分分页", async () => {
  for (const [period, point, loaded, before] of [
    ["daily", "0999999999", "1000000001", "1000000000"],
    ["5min", "1000000001T09:35:00", "1000000001T09:40:00", "1000000001T09:35:01"],
  ] as const) {
    const quote = bar(point);
    const response = await loadDrawingPointQuote("blind", [bar(loaded)], point, new AbortController().signal,
      async (_symbol, query) => {
        assert.equal(query.before, before);
        return { rows: [quote] };
      }, period, true);
    assert.equal(response, quote);
  }
});
