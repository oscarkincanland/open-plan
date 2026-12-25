#!/usr/bin/env node
/**
 * Run 事件缓存测试（2026-12-08 会话持久化方案 A）。
 *
 * 覆盖：命中/写缓存、并发去重、失败不缓存、LRU 条数淘汰、清空。
 * 不依赖浏览器与服务端。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const {
  RUN_EVENTS_CACHE_LIMITS,
  rememberRunEvents,
  peekRunEvents,
  loadRunEvents,
  clearRunEventsCache,
  runEventsCacheStats,
} = await import(pathToFileURL(path.join(ROOT, "client", "src", "会话流", "Run事件缓存.js")).href);

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}

console.log("\n▶ Run 事件缓存");

test("remember/peek：写入后可读，同一数组引用；空 runId 不写", () => {
  clearRunEventsCache();
  const events = [{ type: "turn_started", data: {} }, { type: "tool_start", data: {} }];
  assert.equal(rememberRunEvents("run_a", events), events);
  assert.equal(peekRunEvents("run_a"), events);
  assert.equal(peekRunEvents("missing"), null);
  assert.equal(peekRunEvents(""), null);
  assert.equal(rememberRunEvents("", events), events);
  assert.deepEqual(runEventsCacheStats().entries, 1);
});

test("LRU：超过条数上限淘汰最久未使用", () => {
  clearRunEventsCache();
  const max = RUN_EVENTS_CACHE_LIMITS.maxEntries;
  for (let i = 0; i < max; i += 1) rememberRunEvents(`run_${i}`, [{ type: "turn_started", data: { i } }]);
  // 访问 run_0，让它变成最近使用；再写入一条触发淘汰 run_1（最久未使用）。
  assert.ok(peekRunEvents("run_0"));
  rememberRunEvents("run_extra", [{ type: "turn_started", data: {} }]);
  assert.ok(peekRunEvents("run_0"), "最近访问的 run_0 保留");
  assert.equal(peekRunEvents("run_1"), null, "最久未使用的 run_1 被淘汰");
  assert.deepEqual(runEventsCacheStats().entries, max);
});

await testAsync("loadRunEvents：并发同 runId 只请求一次；成功后缓存命中不再请求", async () => {
  clearRunEventsCache();
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { events: [{ type: "turn_started", data: {} }] };
  };
  const [a, b] = await Promise.all([
    loadRunEvents("run_dup", loader),
    loadRunEvents("run_dup", loader),
  ]);
  assert.equal(calls, 1, "并发去重");
  assert.equal(a, b);
  assert.equal(a.length, 1);
  const again = await loadRunEvents("run_dup", loader);
  assert.equal(calls, 1, "缓存命中不再请求");
  assert.equal(again.length, 1);
});

await testAsync("loadRunEvents：失败返回 null 且不缓存，后续可重试", async () => {
  clearRunEventsCache();
  let calls = 0;
  const failing = async () => { calls += 1; throw new Error("offline"); };
  assert.equal(await loadRunEvents("run_fail", failing), null);
  assert.equal(peekRunEvents("run_fail"), null, "失败不写缓存");
  const ok = await loadRunEvents("run_fail", async () => [{ type: "turn_started", data: {} }]);
  assert.equal(calls, 1);
  assert.equal(ok.length, 1, "重试可成功");
});

await testAsync("loadRunEvents：loader 返回数组或 {events} 都兼容；空结果缓存为空数组", async () => {
  clearRunEventsCache();
  const fromArray = await loadRunEvents("run_arr", async () => [{ type: "tool_start", data: {} }]);
  assert.equal(fromArray.length, 1);
  const fromRun = await loadRunEvents("run_obj", async () => ({ events: [{ type: "tool_end", data: {} }] }));
  assert.equal(fromRun.length, 1);
  const empty = await loadRunEvents("run_empty", async () => ({}));
  assert.deepEqual(empty, []);
  assert.deepEqual(peekRunEvents("run_empty"), []);
});

console.log(failed ? "\n✗ Run 事件缓存测试存在失败项\n" : "\n✓ Run 事件缓存测试全部通过\n");
process.exit(failed ? 1 : 0);
