import assert from "node:assert/strict";
import test from "node:test";
import type { IntradayInterval } from "../src/app/detailApi.ts";
import { buildIntradayTimeLabels } from "../src/components/detail/intradayTimeScale.ts";

function scale(timestamps: string[], interval: IntradayInterval, barSpacing: number) {
  return buildIntradayTimeLabels({
    timestamps,
    interval,
    range: { startIndex: 0, endIndex: timestamps.length - 1, visibleBars: timestamps.length },
    width: timestamps.length * barSpacing,
    barSpacing,
    measureText: () => 30,
  });
}

test("分钟日期带在午盘开盘两侧保留同样的刻度间距", () => {
  const timestamps = ["11:25", "11:26", "11:27", "11:28", "11:29", "11:30", "13:01",
    "13:02", "13:03", "13:04", "13:05", "13:06"].map((time) => `2026-11-02T${time}:00`);
  const labels = scale(timestamps, "1min", 24);
  const opening = labels.findIndex((label) => label.isMajor);
  const aroundOpening = labels.slice(opening - 1, opening + 2);
  assert.deepEqual(aroundOpening.map((label) => label.text), ["11:29", "13:01", "13:03"]);
  assert.equal(aroundOpening[1].left - aroundOpening[0].left, 48);
  assert.equal(aroundOpening[2].left - aroundOpening[1].left, 48);
});

test("15、30、60 分钟周期按 CSV 收盘时间标记早盘与午后开盘", () => {
  const cases: Array<{ interval: IntradayInterval; times: string[]; expected: string[] }> = [
    { interval: "15min", times: ["09:45", "10:00", "13:15", "13:30"], expected: ["11/02", "13:15"] },
    { interval: "30min", times: ["10:00", "10:30", "13:30", "14:00"], expected: ["11/02", "13:30"] },
    { interval: "60min", times: ["10:00", "11:00", "14:00", "15:00"], expected: ["11/02", "14:00"] },
  ];
  for (const { interval, times, expected } of cases) {
    const timestamps = times.map((time) => `2026-11-02T${time}:00`);
    assert.deepEqual(scale(timestamps, interval, 40).filter((label) => label.isMajor).map((label) => label.text), expected);
  }
});

test("5 分钟日期带跨午休和隔夜时按 K 线根数均分两个开盘标签之间的刻度", () => {
  const dayTimes = ["09:35", "09:40", "09:45", "09:50", "09:55", "10:00", "10:05",
    "11:20", "11:25", "11:30", "13:05", "13:10", "13:15", "13:20", "13:25", "13:30",
    "14:40", "14:45", "14:50", "14:55", "15:00"];
  const timestamps = ["2026-10-30", "2026-11-02"].flatMap((date) => dayTimes.map((time) => `${date}T${time}:00`));
  for (const barSpacing of [12, 18, 24]) {
    const labels = scale(timestamps, "5min", barSpacing);
    assert.deepEqual(labels.filter((label) => label.isMajor).map((label) => label.text), ["10/30", "13:05", "11/02", "13:05"]);
    const firstAfternoon = labels.findIndex((label) => label.text === "13:05");
    const nextMorning = labels.findIndex((label) => label.text === "11/02");
    const betweenOpenings = labels.slice(firstAfternoon, nextMorning + 1);
    const indices = betweenOpenings.map((label) => timestamps.indexOf(label.date));
    const gaps = indices.slice(1).map((index, position) => index - indices[position]);
    assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 1);
    for (const [index, label] of labels.entries()) {
      if (index > 0) assert.ok(label.left >= labels[index - 1].left + 33);
      assert.ok(label.text !== "10:00" || !label.isMajor);
    }
  }
});
