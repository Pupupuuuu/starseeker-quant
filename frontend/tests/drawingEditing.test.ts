import assert from "node:assert/strict";
import test from "node:test";
import {
  createDrawingEditInput, drawingInputAtDate, finishDrawingEdit, previewDrawingDate, readDrawingEditAnchors, type DrawingDatePick,
} from "../src/components/detail/drawingEditing.ts";
import { buildDrawingLines, clipDrawingLine, type SavedDrawing } from "../src/components/detail/drawingGeometry.ts";
import { moveDrawingAnchor } from "../src/components/detail/drawingMovement.ts";

const first = "2026-11-02";
const last = "2026-11-03";
const appearance = { color: "#f28a24", pattern: "solid", solidWidth: 1 } as const;
const line: SavedDrawing = {
  id: "box", type: "box", extension: "line", appearance, referenceDate: last,
  points: [{ date: last, price: 10, barOffset: 0 }, { date: last, price: 12, barOffset: 0 }],
};

test("箱体直线改成射线时保留末根 K 线作为起点、保留两档价格并默认向右", () => {
  const input = { ...createDrawingEditInput(line), extension: "ray" as const };
  assert.equal(input.rayDirection, "right");
  const anchors = readDrawingEditAnchors("box", input);
  const ray = finishDrawingEdit(line, input, anchors, last, new Map([[last, 0]]));
  assert.equal(ray.rayDirection, "right");
  assert.deepEqual(ray.points, line.points);
  const edges = buildDrawingLines(ray.type, ray.extension, ray.points.map(({ price }) => ({ x: 0, y: price })), ray.rayDirection);
  assert.deepEqual(edges.map((edge) => clipDrawingLine(edge, "ray", -5, 5)?.end.x), [5, 5]);
  const moved = moveDrawingAnchor(ray, [first, last], 1, { date: first, price: 13, barOffset: -1 });
  assert.deepEqual(moved?.points[1], { date: last, price: 13, barOffset: 0 });
});

test("旧射线编辑时保留向左方向，新版方向可直接更改", () => {
  const legacy: SavedDrawing = {
    ...line, type: "horizontal", extension: "ray",
    points: [line.points[0], { date: first, price: 10, barOffset: -1 }],
  };
  const input = createDrawingEditInput(legacy);
  assert.equal(input.rayDirection, "left");
  const ray = finishDrawingEdit(legacy, input, readDrawingEditAnchors("horizontal", input), last, new Map([[last, 0]]));
  assert.deepEqual(ray.points, [line.points[0]]);
  const [edge] = buildDrawingLines(ray.type, ray.extension, [{ x: 0, y: 10 }], ray.rayDirection);
  assert.deepEqual(clipDrawingLine(edge, "ray", -5, 5), { start: { x: 0, y: 10 }, end: { x: -5, y: 10 } });
});

test("箱体射线和线段转直线时保留两档价格和辅助线", () => {
  const auxiliaryLines = { center: { enabled: true, appearance } };
  const endpoint = { date: first, price: 10, barOffset: -1 };
  const segment: SavedDrawing = { ...line, extension: "segment", auxiliaryLines,
    points: [line.points[0], endpoint, line.points[1]] };
  const ray: SavedDrawing = { ...line, extension: "ray", rayDirection: "left", auxiliaryLines };
  for (const bounded of [segment, { ...segment, extension: "ray" as const }, ray]) {
    const input = { ...createDrawingEditInput(bounded), extension: "line" as const };
    const straight = finishDrawingEdit(bounded, input, readDrawingEditAnchors("box", input), last, new Map([[last, 0]]));
    assert.equal(straight.extension, "line");
    assert.equal(straight.rayDirection, undefined);
    assert.deepEqual(straight.points, line.points);
    assert.deepEqual(straight.auxiliaryLines, auxiliaryLines);
  }
});

test("分钟箱体选中另一根 K 线预览线段，原起点和价位保留", () => {
  const start = `${first}T10:00:00`;
  const end = `${first}T10:05:00`;
  const drawing: SavedDrawing = { ...line, referenceDate: start, points: line.points.map((point) => ({ ...point, date: start })) };
  const input = { ...createDrawingEditInput(drawing, "5min"), extension: "segment" as const };
  const pick: DrawingDatePick = {
    mode: "convert", drawing, input, label: "终点", period: "5min", onSelect() {}, onCancel() {}, onPrecise() {},
  };
  assert.equal(input.points[1].date, "");
  assert.equal(drawingInputAtDate(pick, start), null);
  assert.equal(drawingInputAtDate(pick, end)?.points[1].date, end.slice(0, 16));
  const preview = previewDrawingDate(pick, end, new Map([[start, 0], [end, 1]]));
  assert.deepEqual(preview?.points.map(({ date, price }) => [date, price]), [[start, 10], [end, 10], [start, 12]]);
  assert.equal(input.points[1].date, "");
});

test("射线从原起点向落点所在的一侧延伸，同根 K 线不选择方向", () => {
  const after = "2026-11-04";
  const input = { ...createDrawingEditInput(line), extension: "ray" as const };
  const pick: DrawingDatePick = {
    mode: "convert", drawing: line, input, label: "延伸方向", period: "daily",
    onSelect() {}, onCancel() {}, onPrecise() {},
  };
  const indices = new Map([[first, 0], [last, 1], [after, 2]]);
  assert.equal(drawingInputAtDate(pick, last), null);
  assert.equal(previewDrawingDate(pick, last, indices), null);
  for (const [date, direction] of [[first, "left"], [after, "right"]] as const) {
    const selected = drawingInputAtDate(pick, date);
    assert.equal(selected?.rayDirection, direction);
    const preview = previewDrawingDate(pick, date, indices);
    assert.equal(preview?.rayDirection, direction);
    assert.deepEqual(preview?.points, line.points);
  }
});

test("起点早于当前加载序列时仍可预览射线，实际起点日期保留", () => {
  const target = "2026-11-05";
  const input = { ...createDrawingEditInput(line), extension: "ray" as const };
  const pick: DrawingDatePick = {
    mode: "convert", drawing: line, input, label: "延伸方向", period: "daily",
    onSelect() {}, onCancel() {}, onPrecise() {},
  };
  const preview = previewDrawingDate(pick, target, new Map([["2026-11-04", 0], [target, 1]]));
  assert.equal(preview?.referenceDate, target);
  assert.equal(preview?.rayDirection, "right");
  assert.deepEqual(preview?.points[0], { date: last, price: 10, barOffset: -2 });
});

const minuteDates = ["11:25", "11:30", "13:05", "13:10", "13:15", "13:20", "13:25"]
  .map((time) => `${first}T${time}:00`);
const minuteIndices = new Map(minuteDates.map((date, index) => [date, index]));
const trend: SavedDrawing = {
  ...line, type: "trend", referenceDate: minuteDates[6],
  points: [{ date: minuteDates[1], price: 10, barOffset: -5 }, { date: minuteDates[4], price: 16, barOffset: -2 }],
};

function slopedPick(source: SavedDrawing, extension: "ray" | "segment"): DrawingDatePick {
  return {
    mode: "convert", drawing: source, source, input: { ...createDrawingEditInput(source, "5min"), extension },
    label: extension === "ray" ? "延伸方向" : "终点", period: "5min", onSelect() {}, onCancel() {}, onPrecise() {},
  };
}

test("趋势线跨午休改成线段或反向射线时按 K 线根数保留斜率", () => {
  const segmentPick = slopedPick(trend, "segment");
  assert.equal(drawingInputAtDate(segmentPick, minuteDates[1], minuteIndices), null);
  assert.deepEqual(previewDrawingDate(segmentPick, minuteDates[2], minuteIndices)?.points, [
    trend.points[0], { date: minuteDates[2], price: 12, barOffset: -4 },
  ]);
  const rayPick = slopedPick(trend, "ray");
  assert.deepEqual(previewDrawingDate(rayPick, minuteDates[0], minuteIndices)?.points, [
    trend.points[0], { date: minuteDates[0], price: 8, barOffset: -6 },
  ]);
  assert.deepEqual(previewDrawingDate(rayPick, minuteDates[3], minuteIndices)?.points, trend.points);
});

test("通道第三点越界时移到原起点日期并保持两条平行边", () => {
  const channel: SavedDrawing = { ...trend, type: "channel",
    points: [...trend.points, { date: minuteDates[6], price: 23, barOffset: 0 }] };
  const segmentPick = slopedPick(channel, "segment");
  const selected = drawingInputAtDate(segmentPick, minuteDates[2], minuteIndices)!;
  const anchors = readDrawingEditAnchors("channel", selected, "5min");
  const offsets = new Map(minuteDates.map((date, index) => [date, index - 6]));
  const saved = finishDrawingEdit(channel, selected, anchors, channel.referenceDate, offsets, "5min");
  assert.deepEqual(saved, previewDrawingDate(segmentPick, minuteDates[2], minuteIndices));
  assert.deepEqual(saved.points[2], { date: minuteDates[1], price: 13, barOffset: -5 });
  const edges = buildDrawingLines("channel", "segment", saved.points.map(({ barOffset, price }) => ({ x: barOffset, y: price })));
  assert.deepEqual(edges, [
    { start: { x: -5, y: 10 }, end: { x: -4, y: 12 } },
    { start: { x: -5, y: 13 }, end: { x: -4, y: 15 } },
  ]);

  const rayPick = slopedPick(channel, "ray");
  assert.deepEqual(previewDrawingDate(rayPick, minuteDates[0], minuteIndices)?.points[2], saved.points[2]);
  assert.deepEqual(previewDrawingDate(rayPick, minuteDates[3], minuteIndices)?.points, channel.points);
});
