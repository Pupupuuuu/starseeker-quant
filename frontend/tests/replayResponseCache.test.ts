import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchReplayBars, fetchReplayMovingAverages, fetchReplayTimeSharing, prefetchReplayBars,
  readCachedReplayBars, readCachedReplayTimeSharing, replayChartCutoff,
} from "../src/app/replayApi.ts";
import { createReplayResponseCache } from "../src/app/replayResponseCache.ts";

test("盲测切回周期复用已读响应，截止阶段、场次和补数后的缓存各自独立", async (t) => {
  const scope = { through: "2026-11-27T09:35:00", throughPhase: "close", cache: createReplayResponseCache() } as const;
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    rows: [], sessions: [], timestamp: scope.through, phase: scope.throughPhase,
  }));
  const movingAverage = { ...scope, interval: "daily" as const, start: "2026-11-01", end: "2026-11-27", periods: [5] };

  const daily = await fetchReplayBars("blind", "one", "daily", scope);
  await fetchReplayBars("blind", "one", "weekly", scope);
  const timeSharing = await fetchReplayTimeSharing("blind", "one", 5, scope);
  await fetchReplayMovingAverages("blind", "one", movingAverage);
  assert.strictEqual(readCachedReplayBars("blind", "one", "daily", scope), daily);
  assert.strictEqual(readCachedReplayTimeSharing("blind", "one", 5, scope), timeSharing);
  await fetchReplayBars("blind", "one", "daily", scope);
  await fetchReplayTimeSharing("blind", "one", 5, scope);
  await fetchReplayMovingAverages("blind", "one", movingAverage);
  assert.equal(fetch.mock.callCount(), 4);

  const open = { ...scope, throughPhase: "open" } as const;
  const fresh = { ...scope, cache: createReplayResponseCache() };
  const earlier = { ...scope, through: "2026-11-26T15:00:00" };
  assert.equal(readCachedReplayBars("blind", "one", "daily", earlier), undefined);
  assert.equal(readCachedReplayBars("blind", "one", "daily", open), undefined);
  assert.equal(readCachedReplayBars("blind", "two", "daily", scope), undefined);
  assert.equal(readCachedReplayTimeSharing("blind", "one", 10, scope), undefined);
  assert.equal(readCachedReplayBars("blind", "one", "daily", fresh), undefined);
});

test("多日增量替换开盘点、滑动窗口，并在回退或补数后放弃旧窗口", async (t) => {
  const first = "1000000001";
  const second = "1000000002";
  const third = "1000000003";
  const opening = `${second}T09:30:00`;
  const nextMinute = `${second}T09:31:00`;
  const nextDay = `${third}T09:30:00`;
  const base = {
    timestamp: opening, phase: "open", source_version: "v1", window_start_date: null, as_of: second, baseline: 10,
    sessions: [
      { date: first, rows: [{ date: `${first}T15:00:00`, price: 10 }] },
      { date: second, rows: [{ date: opening, price: 11, volume_shares: 0 }] },
    ],
  };
  const correction = {
    ...base, timestamp: nextMinute, phase: "close", window_start_date: first,
    sessions: [{ date: second, rows: [{ date: opening, price: 12, volume_shares: 20 }, { date: nextMinute, price: 13 }] }],
  };
  const roll = {
    ...base, timestamp: nextDay, window_start_date: second, as_of: third, baseline: 14,
    sessions: [
      { date: second, rows: [{ date: `${second}T15:00:00`, price: 14 }] },
      { date: third, rows: [{ date: nextDay, price: 15 }] },
    ],
  };
  const revised = { ...base, source_version: "v2" };
  let response = base;
  const fetch = t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL) => Response.json(response));
  const params = () => new URL(String(fetch.mock.calls.at(-1)?.arguments[0]), "http://localhost").searchParams;
  const scope = { through: opening, throughPhase: "open", cache: createReplayResponseCache() } as const;
  const initial = await fetchReplayTimeSharing("blind", "one", 2, scope);
  response = correction;
  const advanced = await fetchReplayTimeSharing("blind", "one", 2, { ...scope, through: nextMinute, throughPhase: "close" });
  assert.equal(params().get("previous"), opening);
  assert.equal(params().get("source_version"), "v1");
  assert.strictEqual(advanced.sessions[0], initial.sessions[0]);
  assert.deepEqual(advanced.sessions[1], correction.sessions[0]);

  response = roll;
  const rolled = await fetchReplayTimeSharing("blind", "one", 2, { ...scope, through: nextDay });
  assert.deepEqual(rolled.sessions, [
    { date: second, rows: [...correction.sessions[0].rows, ...roll.sessions[0].rows] },
    roll.sessions[1],
  ]);
  assert.equal(rolled.baseline, 14);
  assert.equal(readCachedReplayTimeSharing("blind", "one", 2, scope), undefined);

  response = revised;
  const rewound = await fetchReplayTimeSharing("blind", "one", 2, scope);
  assert.equal(params().has("previous"), false);
  assert.deepEqual(rewound, revised);
  await fetchReplayTimeSharing("blind", "one", 2, { ...scope, cache: createReplayResponseCache() });
  assert.equal(params().has("source_version"), false);
});

test("已经取消或被服务端裁剪的分时响应不会写入另一时点的缓存", async (t) => {
  const controller = new AbortController();
  const through = "2026-11-27T09:35:00";
  const response = { timestamp: through, phase: "close", sessions: [] };
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return Response.json(response);
  });
  const scope = { through, throughPhase: "close", cache: createReplayResponseCache() } as const;
  await fetchReplayTimeSharing("blind", "one", 2, { ...scope, signal: controller.signal });
  assert.equal(readCachedReplayTimeSharing("blind", "one", 2, scope), undefined);
  const future = { ...scope, through: "2026-11-27T15:00:00" };
  await fetchReplayTimeSharing("blind", "one", 2, future);
  assert.equal(readCachedReplayTimeSharing("blind", "one", 2, future), undefined);
  assert.equal(fetch.mock.callCount(), 2);
});

test("行情读取失败或取消时，切回周期仍可重新请求", async (t) => {
  const { signal } = new AbortController();
  const canceled = new AbortController();
  let failNext = true;
  const fetch = t.mock.method(globalThis, "fetch", async (_input, options?: RequestInit) => {
    if (options?.signal === canceled.signal) {
      canceled.abort();
      return Response.json({ rows: [] });
    }
    if (failNext) {
      failNext = false;
      return Response.json({ detail: "行情数据库暂被其他进程占用" }, { status: 503 });
    }
    return Response.json({ rows: [] });
  });
  const scope = { cache: createReplayResponseCache(), signal };
  await assert.rejects(fetchReplayBars("600487.SH", "one", "daily", scope), /行情数据库暂被其他进程占用/);
  assert.equal(readCachedReplayBars("600487.SH", "one", "daily", scope), undefined);
  await fetchReplayBars("600487.SH", "one", "daily", { ...scope, signal: canceled.signal });
  assert.equal(readCachedReplayBars("600487.SH", "one", "daily", scope), undefined);
  await fetchReplayBars("600487.SH", "one", "daily", scope);
  assert.equal(fetch.mock.callCount(), 3);
});

test("实际切周期复用在途预取，取消悬停不影响实际读取", async (t) => {
  const hover = new AbortController();
  const opened = new AbortController();
  const scope = { ...replayChartCutoff({ date: "1000000002", phase: "open" }), cache: createReplayResponseCache() };
  let respond!: (response: Response) => void;
  const fetch = t.mock.method(globalThis, "fetch", (_path, _options?: RequestInit) => new Promise<Response>((resolve) => {
    respond = resolve;
  }));

  const warm = prefetchReplayBars("blind", "round", "weekly", { ...scope, signal: hover.signal });
  const canceled = assert.rejects(warm, { name: "AbortError" });
  const foreground = fetchReplayBars("blind", "round", "weekly", { ...scope, signal: opened.signal });
  hover.abort();
  await canceled;
  assert.equal(fetch.mock.callCount(), 1);
  const [path, options] = fetch.mock.calls[0].arguments;
  assert.equal(path, "/api/blind-replay/round/bars?interval=weekly&limit=300&through=1000000002T09%3A30%3A00&through_phase=open");
  assert.equal(options?.signal?.aborted, false);
  respond(Response.json({ rows: [] }));
  const result = await foreground;
  assert.strictEqual(readCachedReplayBars("blind", "round", "weekly", scope), result);
  assert.strictEqual(await fetchReplayBars("blind", "round", "weekly", scope), result);
  assert.equal(readCachedReplayBars("blind", "round", "weekly", { ...scope, throughPhase: "close" }), undefined);
  assert.equal(fetch.mock.callCount(), 1);
});

test("离开预取的周期会取消请求，迟到结果不影响重新读取", async (t) => {
  const hover = new AbortController();
  const scope = { ...replayChartCutoff({ date: "1000000002", phase: "ready" }), cache: createReplayResponseCache() };
  let respond!: (response: Response) => void;
  const fetch = t.mock.method(globalThis, "fetch", (_path, _options?: RequestInit) => new Promise<Response>((resolve) => {
    respond = resolve;
  }));
  const warm = prefetchReplayBars("blind", "round", "5min", { ...scope, signal: hover.signal });
  const canceled = assert.rejects(warm, { name: "AbortError" });
  const previousRespond = respond;
  hover.abort();
  await canceled;
  assert.equal(fetch.mock.calls[0].arguments[1]?.signal?.aborted, true);

  const foreground = fetchReplayBars("blind", "round", "5min", scope);
  assert.equal(fetch.mock.callCount(), 2);
  respond(Response.json({ rows: [], has_more: true }));
  const result = await foreground;
  previousRespond(Response.json({ rows: [], has_more: false }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(await fetchReplayBars("blind", "round", "5min", scope), result);
});
