import assert from "node:assert/strict";
import test from "node:test";
import { requestDataImport } from "../src/app/dataImportApi.ts";

test("目录保存、整目录扫描和单标的补充使用各自的请求方法与参数", async ({ mock }) => {
  const directories = { "15min": "D:\\行情\\15m", "60min": "D:\\行情\\60m" };
  const job = { kind: "symbol", id: "supplement", symbol: "600487.SH", periods: ["15min", "60min"],
    status: "running", files_total: 2, files_done: 0, results: [] };
  const fetch = mock.method(globalThis, "fetch", async () => Response.json({ directories, job }));
  const { signal } = new AbortController();

  await requestDataImport(signal);
  await requestDataImport(signal, { type: "directory", period: "15min", directory: directories["15min"] });
  await requestDataImport(signal, { type: "start", period: "15min" });
  const state = await requestDataImport(signal, { type: "supplement", symbol: "600487.SH", periods: ["15min", "60min"] });
  await requestDataImport(signal, {
    type: "supplement", symbol: "600487.SH", periods: ["15min", "weekly", "monthly"], allow_synthesis: true,
  });

  assert.deepEqual(fetch.mock.calls.map(({ arguments: [path, options] }) => [
    path, options.method ?? "GET", options.body && JSON.parse(options.body),
  ]), [
    ["/api/data-import", "GET", undefined],
    ["/api/data-import/directory", "PUT", { period: "15min", directory: directories["15min"] }],
    ["/api/data-import/start", "POST", { period: "15min" }],
    ["/api/data-import/supplement", "POST", { symbol: "600487.SH", periods: ["15min", "60min"] }],
    ["/api/data-import/supplement", "POST", {
      symbol: "600487.SH", periods: ["15min", "weekly", "monthly"], allow_synthesis: true,
    }],
  ]);
  assert.deepEqual(state, { directories, job });
});

test("旧后端缺少新版导入接口时提示重启，保留目录校验错误", async ({ mock }) => {
  const responses = [
    Response.json({ detail: "Not Found" }, { status: 404 }),
    Response.json({ detail: "Not Found" }, { status: 404 }),
    Response.json({ detail: "请选择存在的本机绝对目录" }, { status: 400 }),
  ];
  mock.method(globalThis, "fetch", async () => responses.shift()!);
  const { signal } = new AbortController();
  const save = { type: "directory", period: "15min", directory: "D:\\行情\\15m" } as const;

  await assert.rejects(requestDataImport(signal, save), /本机后端尚未加载新版数据接口/);
  await assert.rejects(
    requestDataImport(signal, { type: "supplement", symbol: "600487.SH", periods: ["15min"] }),
    /本机后端尚未加载新版数据接口/,
  );
  await assert.rejects(requestDataImport(signal, save), /请选择存在的本机绝对目录/);
});

test("盲测补充按场次发起请求，匿名场次无需标的", async ({ mock }) => {
  const job = { kind: "replay", source: "blind", session_id: "blind-round", id: "replay-supplement",
    symbol: null, periods: ["weekly"], status: "running", files_total: 1, files_done: 0, results: [] };
  const fetch = mock.method(globalThis, "fetch", async () => Response.json({ directories: {}, job }));
  const { signal } = new AbortController();

  const result = await requestDataImport(signal, {
    type: "replay-supplement", source: "blind", session_id: "blind-round", periods: ["weekly"], allow_synthesis: true,
  });
  await requestDataImport(signal, {
    type: "replay-supplement", source: "stock", session_id: "stock-round", symbol: "600487.SH", periods: ["5min"],
  });

  assert.deepEqual(fetch.mock.calls.map(({ arguments: [path, options] }) => [path, options.method, JSON.parse(options.body)]), [
    ["/api/data-import/replay-supplement", "POST", {
      source: "blind", session_id: "blind-round", periods: ["weekly"], allow_synthesis: true,
    }],
    ["/api/data-import/replay-supplement", "POST", {
      source: "stock", session_id: "stock-round", symbol: "600487.SH", periods: ["5min"],
    }],
  ]);
  assert.deepEqual(result.job, job);
});

test("盲测补充保留场次不存在的提示", async ({ mock }) => {
  mock.method(globalThis, "fetch", async () => Response.json({ detail: "未找到该盲测场次" }, { status: 404 }));
  await assert.rejects(requestDataImport(new AbortController().signal, {
    type: "replay-supplement", source: "blind", session_id: "missing", periods: ["weekly"],
  }), /未找到该盲测场次/);
});
