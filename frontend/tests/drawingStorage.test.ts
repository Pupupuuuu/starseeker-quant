import assert from "node:assert/strict";
import test from "node:test";
import { deleteDailyDrawings, readDailyDrawings, saveDailyDrawing } from "../src/components/detail/drawingStorage.ts";
import type { SavedDrawing } from "../src/components/detail/drawingGeometry.ts";

class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

const storage = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });

function drawing(date: string): SavedDrawing {
  return {
    id: "minute-line", type: "horizontal", extension: "line", referenceDate: date,
    appearance: { color: "#f28a24", pattern: "solid", solidWidth: 1 },
    points: [{ date, price: 10, barOffset: 0 }],
  };
}

test("分钟绘图按周期独立保存，日线键继续可读", () => {
  storage.clear();
  assert.equal(saveDailyDrawing("600036.SH", drawing("2026-11-02T09:35:00"), "1min"), true);
  assert.equal(readDailyDrawings("600036.SH", "daily").drawings.length, 0);
  assert.equal(readDailyDrawings("600036.SH", "1min").drawings.length, 1);
  assert.equal(deleteDailyDrawings("600036.SH", "all", "1min").failed, false);
  assert.equal(readDailyDrawings("600036.SH", "1min").drawings.length, 0);
});

test("旧日线绘图键保持兼容", () => {
  storage.clear();
  assert.equal(saveDailyDrawing("600036.SH", drawing("2026-11-02")), true);
  const result = readDailyDrawings("600036.SH", "daily");
  assert.equal(result.readFailed, false);
  assert.equal(result.drawings[0]?.referenceDate, "2026-11-02");
});

test("显式方向射线和双定位点旧射线可以同时读取", () => {
  storage.clear();
  const start = drawing("2026-11-02");
  const directed = { ...start, id: "directed", extension: "ray", rayDirection: "right" } as const;
  const legacy = { ...start, id: "legacy", extension: "ray",
    points: [...start.points, { date: "2026-10-30", price: 10, barOffset: -1 }] } as const;
  assert.equal(saveDailyDrawing("600036.SH", directed), true);
  assert.equal(saveDailyDrawing("600036.SH", legacy), true);
  assert.deepEqual(readDailyDrawings("600036.SH"), { drawings: [directed, legacy], readFailed: false });
});

test("匿名绘图按场次和周期隔离，清空也只影响同一周期", () => {
  storage.clear();
  const scope = { blindReplayId: "round" };
  const daily = drawing("0999999999");
  const minute = drawing("1000000001T09:35:00");
  assert.equal(saveDailyDrawing(scope, daily), true);
  assert.equal(saveDailyDrawing(scope, minute, "5min"), true);
  assert.equal(saveDailyDrawing({ replayId: "round" }, drawing("2026-11-02")), true);
  assert.deepEqual(readDailyDrawings(scope).drawings, [daily]);
  assert.deepEqual(readDailyDrawings(scope, "5min").drawings, [minute]);
  assert.deepEqual(readDailyDrawings({ blindReplayId: "another-round" }).drawings, []);
  assert.equal(deleteDailyDrawings(scope, "all").failed, false);
  assert.deepEqual(readDailyDrawings(scope, "5min").drawings, [minute]);
  assert.equal(readDailyDrawings({ replayId: "round" }).drawings.length, 1);
});
