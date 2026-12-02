import assert from "node:assert/strict";
import test from "node:test";
import { createDetailPeriodCache } from "../src/components/detail/detailPeriodCache.ts";

test("切回已读周期时复用，补数和切标只命中对应的版本", () => {
  const cache = createDetailPeriodCache<"daily" | "5min", number[]>();
  const daily = [1, 2];
  const minutes = [3, 4];
  cache.write("daily", "600487.SH:0", daily);
  cache.write("5min", "600487.SH:0", minutes);

  assert.strictEqual(cache.read("daily", "600487.SH:0"), daily);
  assert.strictEqual(cache.read("5min", "600487.SH:0"), minutes);
  assert.equal(cache.read("5min", "600487.SH:1"), undefined);
  assert.equal(cache.read("daily", "002428.SZ:0"), undefined);

  const refreshed = [3, 4, 5];
  cache.write("5min", "600487.SH:1", refreshed);
  cache.invalidate("5min", "600487.SH:0");
  assert.strictEqual(cache.read("5min", "600487.SH:1"), refreshed);
  assert.strictEqual(cache.read("daily", "600487.SH:0"), daily);
  cache.invalidate("5min", "600487.SH:1");
  assert.equal(cache.read("5min", "600487.SH:1"), undefined);
});
