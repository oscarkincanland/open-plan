#!/usr/bin/env node
/**
 * 待办计划 HTTP 对账竞态回归（四修）：延迟 listRuns/getRun 旧 Run 响应不得写锚点/state/气泡/todo。
 *
 * 仿照三审 ui.mjs：直接执行当前 ChatPanel.jsx 的真实 useEffect（probe/refresh）与
 * bindRunAnchor/todo_updated 分支，mock refs/setter/fetch/ensureLiveBubble，验证：
 *   a) probe 延迟旧 A9 在已绑定 B1 后返回 → 零状态/锚点/气泡/todo 写入；
 *   b) 普通 refresh 旧 A9 在 B1 已绑定后返回 → 零写入，不出现锚/state 不一致；
 *   c) beforePOST（awaitingPromptRunRef=true）期间旧 A 仍 running，refresh 不采纳旧 Run；
 *   d) 正常冷启动 probe 命中当前 live 能恢复、正常 refresh 更新 state/todos。
 *
 * 隔离：只读 ChatPanel.jsx 源码 + mock，不挂载 React、不访问网络/服务。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as sync from "../client/src/待办同步.js";

let failed = 0;
function ok(msg) { console.log(`  ✓ ${msg}`); }
function fail(msg) { console.error(`  ✗ ${msg}`); failed = 1; }
function test(name, fn) {
  try { fn(); ok(name); } catch (e) { fail(`${name}: ${e.message}`); }
}
async function testAsync(name, fn) {
  try { await fn(); ok(name); } catch (e) { fail(`${name}: ${e.message}`); }
}

const src = fs.readFileSync(path.join(process.cwd(), "client", "src", "components", "ChatPanel.jsx"), "utf8");
const lines = src.split(/\r?\n/);
const code = (a, b) => lines.slice(a - 1, b).join("\n");

// 动态定位 effect（含 isStaleRunResponse 的 useEffect 块）、bindRunAnchor、todo_updated 分支。
const markerIdx = lines.findIndex((l) => l.includes("isStaleRunResponse = (targetRunId)"));
assert.ok(markerIdx >= 0, "未找到 isStaleRunResponse（行号漂移？）");
const effectStart = (() => {
  for (let i = markerIdx; i >= 0; i -= 1) if (lines[i].includes("useEffect(() => {")) return i + 1;
  return -1;
})();
assert.ok(effectStart > 0, "未找到 effect 起始（行号漂移？）");
const effectEnd = (() => {
  for (let i = markerIdx; i < lines.length; i += 1) if (lines[i].includes("replayFlagsTick, bindRunAnchor")) return i + 1;
  return -1;
})();
assert.ok(effectEnd > 0, "未找到 effect 结束（行号漂移？）");

const bindIdx = lines.findIndex((l) => l.includes("const bindRunAnchor = useCallback"));
assert.ok(bindIdx >= 0, "未找到 bindRunAnchor");
const bindEnd = lines.findIndex((l, i) => i > bindIdx && l.includes("flushUnanchoredRunEvents(id);"));
assert.ok(bindEnd > 0, "未找到 bindRunAnchor 结束");

const caseIdx = lines.findIndex((l) => l.includes('case "todo_updated":'));
assert.ok(caseIdx >= 0, "未找到 todo_updated 分支");
const caseEnd = (() => { for (let i = caseIdx + 1; i < lines.length; i += 1) if (lines[i].includes('case "')) return i; return -1; })();
assert.ok(caseEnd > 0, "未找到 todo_updated 分支结束");

const effectCode = code(effectStart, effectEnd);
const bindCode = lines.slice(bindIdx + 1, bindEnd + 1).join("\n");
const todoCaseCode = lines.slice(caseIdx, caseEnd).join("\n");

function makeO({ busy = false, mode = "probe" } = {}) {
  const ref = (initial) => ({ current: initial });
  const o = {
    ...sync,
    clientId: "C", threadId: "T", workspace: "W", busy,
    runState: { runId: null, status: busy ? "running" : "idle" },
    replayFlagsTick: 0,
    window: { addEventListener() {}, removeEventListener() {}, setInterval() { return 0; }, clearInterval() {}, dispatchEvent() {} },
    useEffect: (f) => { o._cleanup = f(); },
    normalizeUiMode: () => "",
    FLOW_EVENT_TYPES: new Set(),
    RUN_HEAD_FLOW_TYPES: new Set(),
    PROBE_PASSTHROUGH_EVENT_TYPES: new Set(),
    listRuns: async () => ({ runs: [] }),
    getRun: async () => null,
    ensureLiveBubble: () => {},
    replaceExecutionEvents: () => {},
    eventHandlerRef: { current: () => {} },
    finishedRunIdsRef: ref(new Set()),
    replayProbedThreadsRef: ref(new Set()),
    replayProbeRef: ref(null),
    replayBufferRef: ref([]),
    probeLiveRunRef: ref(null),
    activeRunIdRef: ref(null),
    todoSyncRef: ref(null),
    executionEventsRef: ref([]),
    runInProgressRef: ref(false),
    awaitingPromptRunRef: ref(false),
    unanchoredEventsRef: ref(new Map()),
    runEventsRestoreRef: ref(null),
    reconciledRunIdsRef: ref(new Set()),
    usageEventVersionRef: ref(0),
    flushUnanchoredRunEvents: () => {},
    setTodoItems: () => {},
    setBusy: () => {},
    setRunState: () => {},
    log: [],
  };
  // mock 写入记录：把副作用回填到 log / refs（贴近真实 setter 语义）
  o.setBusy = (v) => { o.busy = v; o.log.push(`busy ${v}`); };
  o.setRunState = (f) => { o.runState = f(o.runState); o.log.push(`state ${o.runState.runId}`); };
  o.setTodoItems = (v) => {
    const next = typeof v === "function" ? v(o.todoItems || []) : v;
    o.todoItems = next;
    o.log.push(`todos ${JSON.stringify(next)}`);
  };
  o.ensureLiveBubble = (id) => { o.log.push(`bubble ${id}`); };
  o.replaceExecutionEvents = (v) => { o.log.push(`events ${v.length}`); };
  o.bindRunAnchor = new Function("o", "with(o){ return runId => {" + bindCode + "} }")(o);
  return o;
}
const run = (o, s) => new Function("o", "with(o){ " + s + " }")(o);

// ---------- d) 正常冷启动 probe 命中 live 能恢复 ----------
console.log("\n▶ HTTP 对账竞态");
{
  await testAsync("正常冷启动 probe：命中 live 恢复锚点/state/todos/bubble", async () => {
    const o = makeO({ busy: false, mode: "probe" });
    let resolveList;
    o.listRuns = () => new Promise((r) => { resolveList = r; });
    run(o, effectCode);
    // effect 里 useEffect 立即执行回调并进入 probe 异步。
    resolveList({ runs: [{ id: "A", status: "running", clientId: "C", todos: [{ title: "计划" }], todoSeq: 1, events: [] }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(o.activeRunIdRef.current, "A", "冷启动 probe 应锚定 live");
    assert.equal(o.runState.runId, "A");
    assert.ok(JSON.stringify(o.todoItems || []).includes("计划"), "冷启动 probe 应采纳 todos");
  });

  await testAsync("正常 refresh：命中当前 Run 更新 state/todos", async () => {
    const o = makeO({ busy: true, mode: "refresh" });
    let resolveList;
    o.listRuns = () => new Promise((r) => { resolveList = r; });
    run(o, effectCode);
    resolveList({ runs: [{ id: "A", status: "running", clientId: "C", todos: [{ title: "计划" }], todoSeq: 1, events: [] }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(o.activeRunIdRef.current, "A", "refresh 应锚定当前 Run");
    assert.ok(JSON.stringify(o.todoItems || []).includes("计划"), "refresh 应采纳 todos");
  });
}

// ---------- a) probe 延迟旧 A9 在已绑定 B1 后返回 → 零写入 ----------
{
  await testAsync("probe 延迟旧 A9 在已绑定 B1 后返回：零锚点/state/气泡/todo 写入", async () => {
    const o = makeO({ busy: false, mode: "probe" });
    let resolveList;
    o.listRuns = () => new Promise((r) => { resolveList = r; });
    run(o, effectCode);
    // 探测 await 期间：绑定 B1（切到新 Run）。
    o.bindRunAnchor("B");
    o.todoSyncRef.current = { runId: "B", seq: 1 };
    o.log.length = 0;
    // 旧 A9 响应迟到返回。
    resolveList({ runs: [{ id: "A", status: "running", clientId: "C", todos: [{ title: "A9" }], todoSeq: 9, events: [] }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(o.activeRunIdRef.current, "B", "锚点不得被旧 A 覆盖");
    assert.equal(o.probeLiveRunRef.current?.runId, undefined, "probeLiveRunRef 不得写成 A");
    assert.equal(o.runState.runId, null, "state 不得写成 A");
    assert.ok(!o.log.some((l) => l.startsWith("bubble A")), "不得建 A 气泡");
    assert.ok(!o.log.some((l) => l.includes("A9")), "不得写 A9 todos");
  });
}

// ---------- b) 普通 refresh 旧 A9 在 B1 已绑定后返回 → 零写入 ----------
{
  await testAsync("refresh 旧 A9 在 B1 已绑定后返回：零写入，不出现锚/state 不一致", async () => {
    const o = makeO({ busy: true, mode: "refresh" });
    let resolveList;
    o.listRuns = () => new Promise((r) => { resolveList = r; });
    run(o, effectCode);
    o.bindRunAnchor("B");
    o.todoSyncRef.current = { runId: "B", seq: 1 };
    o.log.length = 0;
    resolveList({ runs: [{ id: "A", status: "running", clientId: "C", todos: [{ title: "A9" }], todoSeq: 9, events: [] }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(o.activeRunIdRef.current, "B", "锚点保持 B");
    assert.ok(!o.log.some((l) => l.includes("A9")), "不得写 A9 todos");
    assert.ok(!o.log.some((l) => l.startsWith("bubble A")), "不得建 A 气泡");
    assert.ok(!o.log.some((l) => l.startsWith("state A")), "state 不得写成 A");
  });
}

// ---------- c) beforePOST 期间 refresh 不采纳旧 Run ----------
{
  await testAsync("beforePOST（awaitingPromptRunRef=true）：refresh 不采纳旧 Run A", async () => {
    const o = makeO({ busy: true, mode: "refresh" });
    let resolveList;
    o.listRuns = () => new Promise((r) => { resolveList = r; });
    run(o, effectCode);
    o.awaitingPromptRunRef.current = true; // 新 prompt 待确认，runId 尚未返回
    o.log.length = 0;
    resolveList({ runs: [{ id: "A", status: "running", clientId: "C", todos: [{ title: "A9" }], todoSeq: 9, events: [] }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(o.activeRunIdRef.current, null, "beforePOST 不得采纳旧 Run A 锚点");
    assert.ok(!o.log.some((l) => l.includes("A9")), "beforePOST 不得写 A9 todos");
    assert.ok(!o.log.some((l) => l.startsWith("bubble A")), "beforePOST 不得建 A 气泡");
  });
}

// ---------- 终态恢复（四修补丁：probe 未命中活跃 Run 时恢复最后一次 Run 的 todos） ----------
{
  await testAsync("probe 未命中活跃 Run：按最后一次终态 Run 恢复 todos", async () => {
    const o = makeO({ busy: false, mode: "probe" });
    let resolveList;
    o.listRuns = () => new Promise((r) => { resolveList = r; });
    run(o, effectCode);
    resolveList({ runs: [{ id: "T1", status: "completed", clientId: "C", todos: [{ title: "终态计划", status: "completed" }], todoSeq: 4, events: [] }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(JSON.stringify(o.todoItems || []).includes("终态计划"), "应恢复最后一次 Run 的终态 todos");
  });

  await testAsync("probe 无任何 Run：不写 todos", async () => {
    const o = makeO({ busy: false, mode: "probe" });
    let resolveList;
    o.listRuns = () => new Promise((r) => { resolveList = r; });
    run(o, effectCode);
    resolveList({ runs: [] });
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(!o.log.some((l) => l.startsWith("todos ")), "无 Run 不得写 todos");
  });
}

// ---------- 旧服务端显式清空/缺字段（SSE 分支兼容，勿回退） ----------
{
  test("legacy SSE：v1 有 A → 缺字段 → 显式 [] 只两次 setter（A、空），缺字段保留", () => {
    const o = makeO({ busy: true });
    o.activeRunIdRef.current = "B";
    o.todoSyncRef.current = { runId: "B", seq: 0 };
    o.log.length = 0;
    const feed = (data) => { o.data = data; new Function("o", "with(o){ switch(\"todo_updated\"){ " + todoCaseCode + " } }")(o); };
    feed({ runId: "B", todoVersion: 1, todos: [{ title: "A" }] }); // 有 A
    feed({ runId: "B", todoVersion: 1 }); // 缺字段
    feed({ runId: "B", todoVersion: 1, todos: [] }); // 显式清空
    const todoLogs = o.log.filter((l) => l.startsWith("todos "));
    assert.equal(todoLogs.length, 2, "缺字段不应触发 setter；有 A 与显式 [] 各一次");
    assert.ok(todoLogs[0].includes("A"), "第一次 setter 应为 A");
    assert.equal(todoLogs[1], "todos []", "第二次 setter 应为显式清空");
  });
}

if (failed) {
  console.error("\n待办计划 HTTP 竞态回归：有失败");
  process.exit(1);
}
console.log("\n待办计划 HTTP 竞态回归：全部通过");
