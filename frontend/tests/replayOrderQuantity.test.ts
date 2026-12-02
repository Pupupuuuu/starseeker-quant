import assert from "node:assert/strict";
import test from "node:test";
import { stepReplayOrderQuantity } from "../src/components/replay/replayOrderQuantity.ts";

test("股数步进会跨到最近的合法申报档位", () => {
  assert.equal(stepReplayOrderQuantity(0, 1, 100, 100, 800), 100);
  assert.equal(stepReplayOrderQuantity(250, 1, 100, 100, 800), 300);
  assert.equal(stepReplayOrderQuantity(250, -1, 100, 100, 800), 200);
  assert.equal(stepReplayOrderQuantity(100, -1, 100, 100, 800), 0);
  assert.equal(stepReplayOrderQuantity(0, 1, 200, 1, 375), 200);
  assert.equal(stepReplayOrderQuantity(200, 1, 200, 1, 375), 201);
  assert.equal(stepReplayOrderQuantity(900, -1, 100, 100, 800), 800);
});

test("卖出步进可以到达全部可卖零股", () => {
  assert.equal(stepReplayOrderQuantity(100, 1, 100, 100, 147), 147);
  assert.equal(stepReplayOrderQuantity(147, -1, 100, 100, 147), 100);
  assert.equal(stepReplayOrderQuantity(0, 1, 100, 100, 47), 47);
  assert.equal(stepReplayOrderQuantity(47, -1, 100, 100, 47), 0);
});
