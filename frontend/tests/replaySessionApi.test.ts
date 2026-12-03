import assert from "node:assert/strict";
import test from "node:test";
import { BLIND_REPLAY_SOURCE, fetchBlindReplaySession, fetchReplayState, ReplayRequestError } from "../src/app/replayApi.ts";

test("匿名盲测只读取当前活动场次或指定场次，个股盲测仍读取目录", async ({ mock }) => {
  const active = { id: "active-round", revision: 3 };
  const reviewed = { id: "history-round", revision: 7, identity: { symbol: "600487.SH", name: "测试标的" } };
  const stockState = { active: { id: "stock-round", symbol: "600487.SH" }, history: [] };
  const responses = [Response.json({ active }), Response.json(reviewed), Response.json(stockState), Response.json({ active: null })];
  const fetch = mock.method(globalThis, "fetch", async () => responses.shift()!);
  const { signal } = new AbortController();

  assert.deepEqual(await fetchReplayState(BLIND_REPLAY_SOURCE, signal), {
    active: { ...active, symbol: BLIND_REPLAY_SOURCE }, history: [],
  });
  assert.deepEqual(await fetchBlindReplaySession(reviewed.id, signal), { ...reviewed, symbol: BLIND_REPLAY_SOURCE });
  assert.deepEqual(await fetchReplayState("600487.SH", signal), stockState);
  assert.deepEqual(await fetchReplayState(BLIND_REPLAY_SOURCE, signal), { active: null, history: [] });
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [path, init] }) => [path, init.signal]), [
    ["/api/blind-replay/active", signal],
    ["/api/blind-replay/history-round", signal],
    ["/api/replay/600487.SH", signal],
    ["/api/blind-replay/active", signal],
  ]);
});

test("按匿名场次读取时保留后台的冲突提示", async ({ mock }) => {
  mock.method(globalThis, "fetch", async () => Response.json({ detail: "请切回本局使用的行情库后继续。" }, { status: 409 }));
  await assert.rejects(fetchBlindReplaySession("another-library"), {
    name: ReplayRequestError.name,
    message: "请切回本局使用的行情库后继续。",
    status: 409,
  });
});
