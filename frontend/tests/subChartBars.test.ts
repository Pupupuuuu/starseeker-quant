import assert from "node:assert/strict";
import test from "node:test";
import type { DailyBar } from "../src/app/detailApi.ts";
import { SUB_CHART_DEFINITIONS } from "../src/components/detail/subChartDefinitions.ts";

function bar(index: number): DailyBar {
  return {
    date: `day-${index}`, open: 10, close: index % 3 === 0 ? 10 : index % 3 === 1 ? 11 : 9,
    high: 12, low: 8, volume_shares: index * 100, amount_cny: 1000,
    volume_ma5_shares: 100, volume_ma10_shares: 200,
    macd_dif: 1, macd_dea: 0.5, macd_hist: index % 11 === 0 ? null : index % 7 - 3,
    rsi_6: 50, rsi_14: 50, rsi_24: 50, kdj_k: 50, kdj_d: 50, kdj_j: 50,
  };
}

const volume = SUB_CHART_DEFINITIONS.find((definition) => definition.key === "volume")!;
const macd = SUB_CHART_DEFINITIONS.find((definition) => definition.key === "macd")!;

test("大窗口成交量每个交易日只出现一次，保留手数及涨跌/平盘颜色", () => {
  const rows = Array.from({ length: 8463 }, (_, index) => bar(index));
  const series = volume.buildSeries(rows).filter((item) => item.type === "bar");
  assert.equal(series.length, 2);
  const reconstructed = new Map<number, { value: number; color: string }>();
  for (const item of series) {
    const color = (item.itemStyle as { color: string }).color;
    assert.equal(item.barWidth, "60%");
    assert.equal(item.barGap, "-100%");
    assert.deepEqual(item.encode, { x: 0, y: 1 });
    assert.equal(item.large, true);
    assert.equal(item.progressive, 500);
    for (const [index, value] of item.data as Array<[number, number]>) {
      assert.equal(reconstructed.has(index), false);
      assert.equal(Number.isFinite(value), true);
      reconstructed.set(index, { value, color });
    }
  }
  assert.equal(reconstructed.size, rows.length);
  rows.forEach((row, index) => assert.deepEqual(reconstructed.get(index), {
    value: row.volume_shares / 100, color: row.close >= row.open ? "#f04b50" : "#45bf83",
  }));
});

test("大窗口MACD保留正负、零和缺失值，柱宽仍为1px且不改变两条指标线", () => {
  const rows = Array.from({ length: 3000 }, (_, index) => bar(index));
  const all = macd.buildSeries(rows);
  assert.deepEqual(all.filter((item) => item.type === "line").map((item) => item.data), [
    rows.map((row) => row.macd_dif), rows.map((row) => row.macd_dea),
  ]);
  const reconstructed = new Map<number, number>();
  const series = all.filter((item) => item.type === "bar");
  for (const item of series) {
    const color = (item.itemStyle as { color: string }).color;
    assert.equal(item.barWidth, 1);
    for (const [index, value] of item.data as Array<[number, number]>) {
      assert.equal(reconstructed.has(index), false);
      assert.equal(color, value >= 0 ? "#f04b50" : "#45bf83");
      reconstructed.set(index, value);
    }
  }
  rows.forEach((row, index) => {
    if (row.macd_hist === null) assert.equal(reconstructed.has(index), false);
    else assert.equal(reconstructed.get(index), row.macd_hist);
  });
});

test("近端保留单组逐项颜色，并明确关闭large以免同id合并遗留", () => {
  const rows = Array.from({ length: 1000 }, (_, index) => bar(index));
  for (const definition of [volume, macd]) {
    const [item] = definition.buildSeries(rows).filter((entry) => entry.type === "bar");
    assert.equal(item.large, false);
    assert.equal(item.progressive, 0);
    assert.equal((item.data as unknown[]).length, rows.length);
    assert.equal(definition.buildSeries(rows).filter((entry) => entry.type === "bar").length, 1);
  }
});

test("单一颜色或全部MACD缺失时，显式日期索引仍对应原窗口", () => {
  const rows = Array.from({ length: 1001 }, (_, index) => ({ ...bar(index), close: 11, macd_hist: null }));
  const volumeSeries = volume.buildSeries(rows).filter((item) => item.type === "bar");
  assert.equal((volumeSeries[0].data as unknown[]).length, 1001);
  assert.deepEqual(volumeSeries[1].data, []);
  const macdSeries = macd.buildSeries(rows).filter((item) => item.type === "bar");
  assert.deepEqual(macdSeries.map((item) => item.data), [[], []]);
  assert.equal(volume.buildInfo(rows[10], rows[9]).items[0].value, "10 ↑");
});
