import assert from "node:assert/strict";
import test from "node:test";
import { fetchTrainingAccount, fetchTrainingAccountSessions } from "../src/app/trainingAccountApi.ts";

test("取消同一次挂载的总览和列表读取时，两个请求都不会发送", async ({ mock }) => {
  const fetch = mock.method(globalThis, "fetch", async () => Response.json({}));
  const controller = new AbortController();
  const requests = [
    fetchTrainingAccount(controller.signal, false),
    fetchTrainingAccountSessions(["one"], controller.signal),
  ];
  controller.abort();
  for (const request of requests) await assert.rejects(request, { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("总览可读取轻量账户和指定场次，训练历史仍可读取完整账户", async ({ mock }) => {
  const account = { sessions: [{ id: "one", trend: null }], notes: [] };
  const page = { sessions: [{ id: "two", trend: [] }, { id: "one", trend: [] }] };
  const full = { ...account, sessions: page.sessions };
  const responses = [Response.json(account), Response.json(page), Response.json(full)];
  const fetch = mock.method(globalThis, "fetch", async () => responses.shift()!);
  const { signal } = new AbortController();

  assert.deepEqual(await fetchTrainingAccount(signal, false), account);
  assert.deepEqual(await fetchTrainingAccountSessions(["two", "one", "missing"], signal), page);
  assert.deepEqual(await fetchTrainingAccount(signal), full);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [path, init] }) => [path, init.signal]), [
    ["/api/training-account?include_trends=false", signal],
    ["/api/training-account/sessions?session_id=two&session_id=one&session_id=missing", signal],
    ["/api/training-account", signal],
  ]);
});
