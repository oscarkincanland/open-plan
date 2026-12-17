#!/usr/bin/env node
/**
 * 第一批返工回归（2026-12-16，针对独立验收报告 6 项返工点）：
 *   1. 旧轮 finally 严格 token+代际归属、resetStuckEntry 清旧链并唤醒新消息；
 *   2. 取消中 steeringRun 不并入旧 Run（新消息不丢不重）；
 *   3. 取消/静默看门狗接线 resetStuckEntry（源码契约）；
 *   4. compactContext / handleSwitchVersion 跨会话守卫 + 切会话清横幅；
 *   5. 服务重启游标归零同步 + 慢 POST 窗口旧 Run 隔离/探测直通收窄；
 *   6. 中止压缩不覆盖上次成功压缩记录 / 空 stats 不推进版本 / 慢快照补元数据。
 *
 * 用法：node scripts/批次一返工回归测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-batch1-rework-"));
const ws = path.join(tmp, "ws");
fs.mkdirSync(ws, { recursive: true });
process.env.OAW_RUNS_DIR = path.join(tmp, "runs");
process.env.OAW_EVENT_DIR = path.join(tmp, "events");
process.env.OAW_WRITE_LOCK_DIR = path.join(tmp, "locks");
process.env.OAW_INSTANCE_DIR = path.join(tmp, "instances");
process.env.OAW_GOAL_DIR = path.join(tmp, "goals");
process.env.OAW_DATA_DIR = path.join(tmp, "data");
process.env.OAW_WORKSPACE = ws;
process.env.OAW_DISABLE_RECOVERY = "1";

const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const { agentManager } = await imp("server/agent.mjs");
const { piRuntimeManager } = await imp("server/Pi运行时管理.mjs");
const { 创建执行句柄 } = await imp("server/执行句柄.mjs");
const clientUsage = await imp("client/src/上下文用量.js");

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

const REAL_WS = fs.realpathSync(ws);
function fakeChannel() {
  return { seq: 0, streamId: "stream_rework", history: [], historyLimit: 100, emitter: new EventEmitter() };
}
function fakeEntry(overrides = {}) {
  const key = overrides.key || `rework-client::t-${Math.random().toString(36).slice(2)}`;
  return {
    key,
    clientId: overrides.clientId || key,
    threadId: key.split("::").pop(),
    workspace: REAL_WS,
    runtimeId: "runtime-rework-missing",
    session: { sessionId: "sess-rework", abort: async () => {}, isIdle: () => true },
    sessionManager: null,
    loader: null,
    channel: fakeChannel(),
    busy: false,
    compacting: false,
    queuedCount: 0,
    chainDepth: 0,
    chainGeneration: 0,
    activeRunId: null,
    activePromptToken: null,
    activeTools: new Map(),
    activeToolCount: 0,
    turnRunId: null,
    pendingModelSpec: "",
    cancelRequested: false,
    abortRequestedAt: 0,
    runStopCache: false,
    runStopCheckedAt: 0,
    abortedEmittedRunId: null,
    promptChain: Promise.resolve(),
    promptChars: 0,
    lastUsage: null,
    lastCompactedTokens: null,
    lastCompactionAt: 0,
    lastActiveAt: Date.now(),
    autoCompacting: false,
    memoryWrittenThisRun: false,
    references: [],
    skillDeps: {},
    skillExecRoots: [],
    skillExecAllowed: false,
    teamService: null,
    ...overrides,
  };
}

console.log("\n▶ 取消看门狗 / resetStuckEntry / 旧链代际");

await test("resetStuckEntry：清 busy/计数/promptChain/activeRunId/activePromptToken/runEntryKeys 并推进代际", async () => {
  const entry = fakeEntry({
    key: "rework-client::reset",
    clientId: "rework-client::reset",
    busy: true,
    activeRunId: "run_stuck",
    activePromptToken: Symbol("stuck"),
    cancelRequested: true,
    abortRequestedAt: 123,
    queuedCount: 2,
    chainDepth: 3,
    chainGeneration: 0,
    promptChain: new Promise(() => {}),
  });
  agentManager.runEntryKeys.set("run_stuck", entry.clientId);
  const errors = [];
  entry.channel.emitter.on("event", (ev) => { if (ev.type === "runtime_error") errors.push(ev); });
  try {
    const gen = agentManager.resetStuckEntry("rework-client::reset", entry, Date.now(), Date.now() - 60_000, { stuckRunId: "run_stuck" });
    assert.equal(gen, 1);
    assert.equal(entry.chainGeneration, 1);
    assert.equal(entry.busy, false);
    assert.equal(entry.queuedCount, 0);
    assert.equal(entry.chainDepth, 0);
    assert.ok(entry.promptChain instanceof Promise);
    assert.equal(entry.activeRunId, null);
    assert.equal(entry.activePromptToken, null);
    assert.equal(entry.cancelRequested, false);
    assert.equal(entry.abortRequestedAt, 0);
    assert.equal(agentManager.runEntryKeys.has("run_stuck"), false, "旧 runId 反查映射必须清理");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].data?.code, "BUSY_WATCHDOG_RESET");
  } finally {
    agentManager.runEntryKeys.delete("run_stuck");
  }
});

await test("resetStuckEntry 静默模式不广播 runtime_error，并唤醒旧链上排队的新 Run 消息（不丢不重）", async () => {
  const entry = fakeEntry({
    key: "rework-client::carry",
    clientId: "rework-client::carry",
    busy: true,
    activeRunId: "run_old",
    activePromptToken: Symbol("old"),
    queuedCount: 0,
    chainDepth: 1,
    chainGeneration: 0,
    promptChain: new Promise(() => {}),
  });
  const errors = [];
  entry.channel.emitter.on("event", (ev) => { if (ev.type === "runtime_error") errors.push(ev); });
  const originalMaybeCompact = agentManager._maybeCompact;
  const originalPromptEntry = agentManager._promptEntry;
  let calls = 0;
  agentManager._maybeCompact = async () => {};
  agentManager._promptEntry = async (_entry, text) => { calls += 1; return `ok:${text}`; };
  try {
    const pending = agentManager._enqueuePrompt(entry, {
      text: "取消后紧接着的新消息",
      images: [],
      effort: null,
      references: [],
      runContext: { runId: "run_new" },
    });
    assert.equal(entry.chainDepth, 2, "入队后链深叠加");
    agentManager.resetStuckEntry("rework-client::carry", entry, Date.now(), Date.now(), { silent: true, stuckRunId: "run_old" });
    assert.equal(errors.length, 0, "silent 复位不得广播 runtime_error");
    const outcome = await Promise.race([
      pending,
      new Promise((_, reject) => setTimeout(() => reject(new Error("旧链复位后新 Run 消息永久挂死（消息丢失）")), 1500)),
    ]);
    assert.equal(outcome, "ok:取消后紧接着的新消息");
    assert.equal(calls, 1, "新消息只执行一次（不丢失、不重复）");
    assert.equal(entry.queuedCount, 0);
    assert.equal(entry.chainDepth, 0);
  } finally {
    agentManager._maybeCompact = originalMaybeCompact;
    agentManager._promptEntry = originalPromptEntry;
  }
});

await test("旧 finally 非归属时仍清理自己的旧 runEntryKeys，不触碰新轮映射", async () => {
  const oldToken = Symbol("old");
  const newToken = Symbol("new");
  const entry = fakeEntry({
    key: "rework-client::oldkey",
    clientId: "rework-client::oldkey",
    activeRunId: "run_new",
    activePromptToken: newToken,
    busy: true,
    chainGeneration: 2,
  });
  agentManager.runEntryKeys.set("run_old", entry.clientId);
  agentManager.runEntryKeys.set("run_new", entry.clientId);
  try {
    await agentManager._finalizePromptEntry(entry, { runId: "run_old", generation: 2, token: oldToken });
    assert.equal(agentManager.runEntryKeys.has("run_old"), false, "旧 finally 必须清理自己的 runId 映射");
    assert.equal(agentManager.runEntryKeys.has("run_new"), true, "旧 finally 不得删新轮 runId 映射");
    assert.equal(entry.busy, true);
  } finally {
    agentManager.runEntryKeys.delete("run_old");
    agentManager.runEntryKeys.delete("run_new");
  }
});

await test("v4：看门狗复位时多条排队新消息按 FIFO 串行、各执行一次、不误 steer、waiter 清零", async () => {
  const entry = fakeEntry({
    key: "rework-client::serial",
    clientId: "rework-client::serial",
    busy: true,
    activeRunId: "run_old",
    activePromptToken: Symbol("old"),
    queuedCount: 0,
    chainDepth: 1,
    chainGeneration: 0,
    promptChain: new Promise(() => {}),
  });
  const originalMaybeCompact = agentManager._maybeCompact;
  const originalPromptEntry = agentManager._promptEntry;
  let concurrent = 0;
  let maxConcurrent = 0;
  const calls = {};
  const order = [];
  const steerFlags = [];
  agentManager._maybeCompact = async () => {};
  agentManager._promptEntry = async (target, text, images, effort, references, runContext) => {
    const rid = String(runContext?.runId || "none");
    // 与真实 _promptEntry 一致：进入前 busy=true 会被当作流式插话（steer）
    steerFlags.push({ rid, steer: Boolean(target.busy) });
    calls[rid] = (calls[rid] || 0) + 1;
    order.push(rid);
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    const myToken = Symbol(`prompt:${rid}`);
    target.busy = true;
    target.activeRunId = rid;
    target.activePromptToken = myToken;
    await new Promise((resolve) => setTimeout(resolve, 20));
    concurrent -= 1;
    await agentManager._finalizePromptEntry(target, { runId: rid, generation: target.chainGeneration || 0, token: myToken });
    return `ok:${rid}`;
  };
  try {
    const p2 = agentManager._enqueuePrompt(entry, { text: "m2", images: [], effort: null, references: [], runContext: { runId: "run2" } });
    const p3 = agentManager._enqueuePrompt(entry, { text: "m3", images: [], effort: null, references: [], runContext: { runId: "run3" } });
    assert.equal(entry.chainDepth, 3, "入队两条后链深=旧1+新2");
    agentManager.resetStuckEntry("rework-client::serial", entry, Date.now(), Date.now(), { silent: true, stuckRunId: "run_old" });
    const p4 = agentManager._enqueuePrompt(entry, { text: "m4", images: [], effort: null, references: [], runContext: { runId: "run4" } });
    const results = await Promise.race([
      Promise.all([p2, p3, p4]),
      new Promise((_, reject) => setTimeout(() => reject(new Error("v4 多条排队新消息未能在时限内完成")), 3000)),
    ]);
    assert.deepEqual(results, ["ok:run2", "ok:run3", "ok:run4"]);
    assert.equal(maxConcurrent, 1, "任意时刻只能有一个 _promptEntry 在执行");
    assert.deepEqual(order, ["run2", "run3", "run4"], "必须严格按原入队 FIFO 顺序执行");
    assert.deepEqual(calls, { run2: 1, run3: 1, run4: 1 }, "每条新消息恰好执行一次");
    assert.equal(steerFlags.every((item) => item.steer === false), true, "排队的普通新消息不得误判为 steer");
    assert.equal(entry.queuedCount, 0);
    assert.equal(entry.chainDepth, 0);
    assert.equal(entry.pendingPromptJobs.length, 0);
    assert.equal(entry.promptChainResetWaiters?.size || 0, 0, "waiter 必须清理干净");
  } finally {
    agentManager._maybeCompact = originalMaybeCompact;
    agentManager._promptEntry = originalPromptEntry;
  }
});

await test("v4：正常轮次不泄漏 promptChainResetWaiters（10 轮后为 0）", async () => {
  const entry = fakeEntry({
    key: "rework-client::normal-waiters",
    clientId: "rework-client::normal-waiters",
    chainGeneration: 1,
    promptChain: Promise.resolve(),
    queuedCount: 0,
    chainDepth: 0,
    busy: false,
  });
  const originalMaybeCompact = agentManager._maybeCompact;
  const originalPromptEntry = agentManager._promptEntry;
  let calls = 0;
  agentManager._maybeCompact = async () => {};
  agentManager._promptEntry = async () => { calls += 1; return "ok"; };
  try {
    for (let i = 0; i < 10; i += 1) {
      const out = await agentManager._enqueuePrompt(entry, { text: `t${i}`, images: [], effort: null, references: [], runContext: null });
      assert.equal(out, "ok");
    }
    assert.equal(calls, 10);
    assert.equal(entry.promptChainResetWaiters instanceof Set, true);
    assert.equal(entry.promptChainResetWaiters.size, 0, "正常轮次完成后 waiter 不得残留");
    assert.equal(entry.pendingPromptJobs.length, 0);
    assert.equal(entry.chainDepth, 0);
  } finally {
    agentManager._maybeCompact = originalMaybeCompact;
    agentManager._promptEntry = originalPromptEntry;
  }
});

console.log("\n▶ 取消中 steeringRun 禁止并入旧 Run");

function makeHandleHarness() {
  const sessions = new Map();
  const runs = new Map();
  let seq = 0;
  const events = [];
  const dispatched = [];
  const manager = {
    sessions,
    pendingAsks: new Map(),
    runtimeSnapshot: () => ({ status: "healthy", health: { status: "healthy" } }),
    runtimeHealth: () => ({ status: "ok", health: { status: "healthy" } }),
    resolveLiveEntry: (key) => sessions.get(key) || null,
    listRuntimes: () => [...sessions.values()],
    promptWithContext: async (key, text, images, effort, refs, runContext) => {
      dispatched.push({ key, text, runId: runContext?.runId || null });
    },
    abort: async () => ({ ok: true }),
  };
  const runsApi = {
    beginRun: (payload) => {
      seq += 1;
      const run = { id: `run-${seq}`, status: "running", before: [], events: [], ...payload };
      runs.set(run.id, run);
      return run;
    },
    recordRunEvent: (id, type, data) => {
      events.push({ id, type, data });
      const run = runs.get(id);
      if (run) run.events.push({ type, data });
    },
    finishRun: (id, patch) => {
      const run = runs.get(id);
      if (!run) return null;
      Object.assign(run, patch);
      return run;
    },
    getRun: (id) => runs.get(id) || null,
    listRuns: () => [...runs.values()],
    listRunArtifacts: () => [],
    validatableRunArtifacts: () => [],
    requestRunCancellation: async () => ({ ok: true }),
    snapshotWorkspace: () => [],
  };
  const handle = 创建执行句柄({
    agentManager: manager,
    runs: runsApi,
    stageWrite: () => {},
    waitForFlush: async () => [],
    validateArtifacts: () => [],
    validateStagedArtifacts: () => [],
    timing: { markRunTiming: () => {}, attachRunTimingMeta: () => {}, attachRunTimingSpans: () => {} },
    emit: () => {},
    recordDiagnostic: () => ({ message: "" }),
  });
  return { handle, manager, runsApi, runs, events, dispatched };
}

await test("已取消/取消中 Run 不接收 steer：新消息新建 Run 并派发", async () => {
  for (const state of [
    { cancelRequested: true, status: "cancel_requested" },
    { cancelRequested: false, status: "cancel_requested" },
  ]) {
    const h = makeHandleHarness();
    const run1 = h.runsApi.beginRun({ clientId: "c1", threadId: "t1", task: { mode: "work" } });
    if (state.status === "cancel_requested") h.runsApi.recordRunEvent(run1.id, "run_cancel_requested", {});
    run1.status = state.status;
    const entry = {
      clientId: "c1",
      threadId: "t1",
      busy: true,
      activeRunId: run1.id,
      cancelRequested: state.cancelRequested,
      session: { sessionId: "s1", model: { provider: "test", id: "m" } },
      channel: fakeChannel(),
      workspace: REAL_WS,
    };
    const result = await h.handle.执行("取消后的新消息", {
      entry, key: "c1::t1", client: "c1", thread: "t1",
      task: { mode: "work", goal: "取消后的新消息" }, resolved: [], runWorkspace: REAL_WS,
    });
    assert.equal(result.ok, true);
    assert.notEqual(result.runId, run1.id, `状态 ${state.status}/cancelRequested=${state.cancelRequested} 不得并入旧 Run`);
    const steerEvents = h.events.filter((ev) => ev.id === run1.id && ev.type === "steer");
    assert.equal(steerEvents.length, 0, "旧 Run 不得记录 steer 消息");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.dispatched.length, 1, "新消息应派发一次");
    assert.equal(h.dispatched[0].runId, result.runId, "新消息必须绑定新 Run");
  }
});

await test("正常运行中的 Run 仍允许 steer（不误伤既有插话）", async () => {
  const h = makeHandleHarness();
  const run1 = h.runsApi.beginRun({ clientId: "c1", threadId: "t1", task: { mode: "work" } });
  run1.status = "running";
  const entry = {
    clientId: "c1", threadId: "t1", busy: true, activeRunId: run1.id, cancelRequested: false,
    session: { sessionId: "s1", model: { provider: "test", id: "m" } },
    channel: fakeChannel(), workspace: REAL_WS,
  };
  const result = await h.handle.执行("插话内容", {
    entry, key: "c1::t1", client: "c1", thread: "t1",
    task: { mode: "work", goal: "插话内容" }, resolved: [], runWorkspace: REAL_WS,
  });
  assert.equal(result.runId, run1.id, "正常运行的 Run 仍应接收 steer");
  assert.ok(h.events.some((ev) => ev.id === run1.id && ev.type === "steer"), "应记录 steer 事件");
});

console.log("\n▶ 客户端返工契约与纯函数");

const chatSource = read("client/src/components/ChatPanel.jsx");
const indexSource = read("server/index.mjs");
const cancelWatchdogSource = read("server/取消看门狗.mjs");

await test("取消/静默看门狗调用 resetStuckEntry 复位旧链与代际", () => {
  const cancelBlock = cancelWatchdogSource;
  assert.match(indexSource, /const cancelWatchdogTimer = setInterval\(\(\) => \{\s*\n\s*cancelWatchdogTick\(\);\s*\n\s*\}, 5000\);/, "index 必须接线取消看门狗模块");
  assert.match(cancelWatchdogSource, /export const CANCEL_STALL_MS = Math\.max\(8000, Number\.parseInt\(process\.env\.OAW_CANCEL_STALL_MS \|\| "15000", 10\) \|\| 15000\);/, "取消看门狗默认 15 秒阈值");
  assert.match(cancelBlock, /agentManager\.resetStuckEntry\?\.\(pendingKey, entry, currentNow, 0, \{ silent: true, stuckRunId: run\.id \}\)/, "取消看门狗必须复位旧链并传入 stuckRunId");
  const reaperBlock = indexSource.slice(indexSource.indexOf("async function reapStalledRunsOnce"), indexSource.indexOf("const runReaperTimer"));
  assert.match(reaperBlock, /agentManager\.resetStuckEntry\?\.\(agentKey\(run\.clientId, run\.threadId\), entry, Date\.now\(\), 0, \{ silent: true, stuckRunId: run\.id \}\)/, "静默回收看门狗必须复位旧链");
  assert.match(cancelBlock, /const isActiveOnEntry = Boolean\(entry && entry\.activeRunId === run\.id\)/, "看门狗必须按 activeRunId 守卫，不得释放新轮");
});

await test("compactContext / handleSwitchVersion 跨会话守卫 + 切会话清 modelFallbackNotice/压缩状态", () => {
  assert.match(chatSource, /const compactContext = async \(\) => \{[\s\S]{0,400}?const reqThread = threadId;[\s\S]{0,160}?const reqId = \(compactingReqIdRef\.current \+= 1\);/);
  assert.match(chatSource, /if \(!sameThread\(\) \|\| compactingReqIdRef\.current !== reqId\) \{[\s\S]{0,160}?return;/);
  assert.match(chatSource, /if \(compactingReqIdRef\.current === reqId\) setCompacting\(false\);/);
  assert.match(chatSource, /const handleSwitchVersion = useCallback\(async \(leafId\) => \{[\s\S]{0,260}?const reqThread = threadId;/);
  assert.match(chatSource, /await branchAgentSession\([^)]*\);\s*\n\s*if \(referencesThreadRef\.current !== reqThread\) return;/);
  assert.match(chatSource, /if \(referencesThreadRef\.current !== reqThread\) return;\s*\n\s*showModelMsg\("切换版本失败/);
  assert.match(chatSource, /setModelFallbackNotice\(null\);\s*\n\s*compactingReqIdRef\.current \+= 1;\s*\n\s*setCompacting\(false\);\s*\n\s*setVersionSwitching\(false\);/);
});

await test("断线重连服务端游标归零同步重置（避免低序号帧全吞）", () => {
  const onMessageStart = chatSource.indexOf("nextSource.onmessage = (e) => {");
  const block = chatSource.slice(onMessageStart, chatSource.indexOf("nextSource.onerror", onMessageStart));
  assert.match(block, /const hasConnectedCursor = payload\?\.data\?\.cursor !== undefined && payload\?\.data\?\.cursor !== null;/);
  assert.match(block, /const connectedCursor = hasConnectedCursor \? \(Number\(payload\.data\.cursor\) \|\| 0\) : 0;/);
  assert.match(block, /const connectedLatest = Number\(payload\?\.data\?\.latest \|\| 0\);/);
  assert.match(block, /hasConnectedCursor && \(\s*\n\s*connectedCursor < eventCursorRef\.current\s*\n\s*\|\| \(connectedLatest > 0 && connectedLatest < eventCursorRef\.current\)\s*\n\s*\|\| \(!previousStreamId && connectedCursor === 0 && eventCursorRef\.current > 0\)\s*\n\s*\)/);
  assert.match(block, /eventCursorRef\.current = connectedCursor;\s*\n\s*eventCursorsRef\.current\.set\(streamKey, connectedCursor\);/);
});

await test("慢 POST 窗口未登记旧 Run 隔离 + 合法早到事件保留 + 探测不直通带 runId 的 stats", () => {
  assert.match(chatSource, /const awaitingPromptRunRef = useRef\(false\);/);
  assert.match(chatSource, /const unanchoredEventsRef = useRef\(new Map\(\)\);/);
  assert.match(chatSource, /&& \(awaitingPromptRunRef\.current \|\| !RUN_ANCHOR_EVENT_TYPES\.has\(type\)\)/);
  assert.match(chatSource, /unanchoredEventsRef\.current\.set\(bufferKey, list\);\s*\n\s*if \(unanchoredEventsRef\.current\.size > 6\)/);
  assert.match(chatSource, /const bindRunAnchor = useCallback\(\(runId\) => \{[\s\S]{0,220}?activeRunIdRef\.current = id;[\s\S]{0,220}?flushUnanchoredRunEvents\(id\);/);
  assert.match(chatSource, /awaitingPromptRunRef\.current = true;\s*\n\s*activeRunIdRef\.current = null;/);
  assert.match(chatSource, /bindRunAnchor\(d\.runId\);/);
  assert.match(chatSource, /const probePassThrough = !eventRunId;/);
  assert.match(chatSource, /if \(!data\?\.runId\) eventHandlerRef\.current\?\.\(ev\);/);
});

await test("v4：恢复 agent_retry/context_compacting 分支；慢 POST 对账守卫；网络异常标 failed", () => {
  assert.match(chatSource, /case "agent_retry":\s*\n\s*\/\/ Pi 结算失败后/);
  assert.match(chatSource, /case "context_compacted":[\s\S]*?break;\s*\n\s*case "context_compacting":\s*\n\s*setAgentPhase\("正在压缩上下文"\);/);
  assert.match(chatSource, /const isStaleRunResponse = \(targetRunId\) => \{[\s\S]{0,180}?awaitingPromptRunRef\.current[\s\S]{0,180}?activeRunIdRef\.current/);
  assert.match(chatSource, /if \(live && isStaleRunResponse\(live\.id\)\) live = null;/);
  assert.match(chatSource, /if \(cancelled \|\| !run\) return;[\s\S]{0,260}?if \(isStaleRunResponse\(run\.id\)\) return;/);
  assert.match(chatSource, /setAgentPhase\("网络请求失败"\);\s*\n\s*setRunState\(\(s\) => \(\{ \.\.\.s, status: "failed" \}\)\);/);
  assert.doesNotMatch(chatSource, /case "agent_retry"[\s\S]{0,1200}break;\s*\n\s*\/\/ Pi 结算失败后/);
});

await test("空 stats / context_usage(null) 不推进版本；中止压缩不覆盖上次成功记录；慢快照保留元数据补齐", () => {
  assert.equal(clientUsage.statsEventHasUsageSignal({}), false);
  assert.equal(clientUsage.statsEventHasUsageSignal({ tokens: {} }), false);
  assert.equal(clientUsage.statsEventHasUsageSignal({ tokens: { inputTokens: 0, outputTokens: 0 } }), false);
  assert.equal(clientUsage.statsEventHasUsageSignal({ tokens: { outputTokens: 250 } }), true);
  assert.equal(clientUsage.contextUsageEventHasSignal({ contextTokens: null }), false);
  assert.equal(clientUsage.contextUsageEventHasSignal({ contextTokens: 0 }), false);
  assert.equal(clientUsage.contextUsageEventHasSignal({ contextTokens: 70000 }), true);
  assert.match(chatSource, /if \(!statsEventHasUsageSignal\(data\)\) break;\s*\n\s*usageEventVersionRef\.current \+= 1;/);
  assert.match(chatSource, /if \(!contextUsageEventHasSignal\(data\)\) break;\s*\n\s*usageEventVersionRef\.current \+= 1;/);
  assert.match(chatSource, /if \(data\.aborted !== true\) usageEventVersionRef\.current \+= 1;/);
  assert.match(chatSource, /lastFailedAt: envelope\.at \|\| new Date\(\)\.toISOString\(\)/);
  assert.match(chatSource, /if \(usageEventVersionRef\.current !== versionAtStart\) \{[\s\S]{0,900}?contextWindow[\s\S]{0,500}?return changed \? \{ \.\.\.s, usage: \{ \.\.\.current, \.\.\.meta \} \} : s;/);
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(failed ? "\n✗ 批次一返工回归存在失败" : "\n✓ 批次一返工回归全部通过");
process.exit(failed ? 1 : 0);
