import assert from "node:assert/strict";
import test from "node:test";
import {
  DETAIL_PERIOD_ORDER,
  DETAIL_PERIOD_VISIBILITY_KEY,
  initialPanelEndDate,
  readDetailPeriodVisibility,
  saveDetailPeriodVisibility,
} from "../src/components/detail/chartPanelState.ts";

test("新图对齐目标日期，分钟线取该交易日最后一根", () => {
  const daily = [{ date: "2026-11-02" }, { date: "2026-11-03" }];
  const minute = [
    { session_date: "2026-11-02", date: "2026-11-02T09:30:00" },
    { session_date: "2026-11-02", date: "2026-11-02T15:00:00" },
    { session_date: "2026-11-03", date: "2026-11-03T15:00:00" },
  ];
  assert.equal(initialPanelEndDate(minute, "2026-11-02"), "2026-11-02T15:00:00");
  assert.equal(initialPanelEndDate(daily, "2026-11-02T14:00:00"), "2026-11-02");
  assert.equal(initialPanelEndDate(minute, "2026-11-04"), null);
  assert.equal(initialPanelEndDate(minute), null);
});

test("周期显示设置默认显示全部已接入周期并按固定顺序保存", () => {
  const previousWindow = globalThis.window;
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      },
      dispatchEvent: () => true,
    },
  });
  try {
    assert.deepEqual(readDetailPeriodVisibility(), DETAIL_PERIOD_ORDER);
    stored.set("starseeker.detailChartPeriods.v1", JSON.stringify(["daily", "15min"]));
    assert.deepEqual(readDetailPeriodVisibility(), ["time-sharing", "multi-day", "15min", "daily", "weekly", "monthly"]);
    saveDetailPeriodVisibility(["60min", "15min", "daily"]);
    assert.ok(stored.has(DETAIL_PERIOD_VISIBILITY_KEY));
    assert.deepEqual(readDetailPeriodVisibility(), ["15min", "60min", "daily"]);
  } finally {
    if (previousWindow === undefined) Reflect.deleteProperty(globalThis, "window");
    else Object.defineProperty(globalThis, "window", { configurable: true, value: previousWindow });
  }
});
