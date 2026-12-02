import assert from "node:assert/strict";
import test from "node:test";
import { createWatchlistDetailSource } from "../src/app/watchlistNavigation.ts";

const first = { symbol: "600487.SH", name: "亨通光电" };
const second = { symbol: "002600.SZ", name: "领益智造" };
const third = { symbol: "002074.SZ", name: "国轩高科" };
const fourth = { symbol: "002428.SZ", name: "云南锗业" };
const signal = () => new AbortController().signal;
const detail = (item: typeof first) => ({ symbol: item.symbol, name: item.name });

test("自选按列表顺序切换，并在首尾循环", async () => {
  const source = createWatchlistDetailSource(() => [first, second, third]);
  assert.deepEqual(await source.getAdjacent(first.symbol, "next", signal()), detail(second));
  assert.deepEqual(await source.getAdjacent(second.symbol, "previous", signal()), detail(first));
  assert.deepEqual(await source.getAdjacent(first.symbol, "previous", signal()), detail(third));
  assert.deepEqual(await source.getAdjacent(third.symbol, "next", signal()), detail(first));
});

test("切标读取最新成员和名称，不会进入已删除的自选", async () => {
  let items = [first, second, third];
  const source = createWatchlistDetailSource(() => items);
  items = [first, { ...third, name: "更新名称" }, fourth];
  assert.deepEqual(await source.getAdjacent(first.symbol, "next", signal()), detail(items[1]));
  assert.deepEqual(await source.getAdjacent(third.symbol, "next", signal()), detail(fourth));
});

test("删除当前自选后，仍可向两个方向找到原相邻成员", async () => {
  let items = [first, second, third, fourth];
  const source = createWatchlistDetailSource(() => items);
  items = [first, third, fourth];
  assert.deepEqual(await source.getAdjacent(second.symbol, "next", signal()), detail(third));
  assert.deepEqual(await source.getAdjacent(second.symbol, "previous", signal()), detail(first));
});

test("删除当前项及相邻项后，跳过已删除成员", async () => {
  let items = [first, second, third, fourth];
  const source = createWatchlistDetailSource(() => items);
  items = [first, fourth];
  assert.deepEqual(await source.getAdjacent(second.symbol, "next", signal()), detail(fourth));
  assert.deepEqual(await source.getAdjacent(second.symbol, "previous", signal()), detail(first));
});

test("单项自选返回自身，由共用导航保持当前页面", async () => {
  const source = createWatchlistDetailSource(() => [first]);
  assert.deepEqual(await source.getAdjacent(first.symbol, "next", signal()), detail(first));
  assert.deepEqual(await source.getAdjacent(first.symbol, "previous", signal()), detail(first));
});

test("自选被清空时不再切标", async () => {
  let items = [first, second];
  const source = createWatchlistDetailSource(() => items);
  items = [];
  assert.equal(await source.getAdjacent(first.symbol, "next", signal()), null);
});

test("原列表全部移除后，使用现有自选的首尾作为入口", async () => {
  let items = [first, second];
  const source = createWatchlistDetailSource(() => items);
  items = [third, fourth];
  assert.deepEqual(await source.getAdjacent(first.symbol, "next", signal()), detail(third));
  assert.deepEqual(await source.getAdjacent(first.symbol, "previous", signal()), detail(fourth));
});

test("已经取消的导航不会继续读取列表", async () => {
  let reads = 0;
  const source = createWatchlistDetailSource(() => { reads++; return [first, second]; });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(source.getAdjacent(first.symbol, "next", controller.signal), { name: "AbortError" });
  assert.equal(reads, 1);
});
