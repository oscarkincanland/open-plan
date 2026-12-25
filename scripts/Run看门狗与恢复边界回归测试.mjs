#!/usr/bin/env node
/**
 * Run 看门狗与恢复边界回归测试（2026-12-15-004 B1–B5）。
 *
 * 覆盖：
 *   B1 回收/取消看门狗严格按 activeRunId 隔离副作用（结构守卫，防止回退）；
 *   B2 >2h 非终态 Run（含 finishing / cancel_requested）统一按完成证据收口；
 *   B3 busyWatchdog 真正解卡（重置链条计数/代际/promptChain）且旧链迟到 settle 不污染新链；
 *   B4 空闲会话淘汰广播 evicted，SSE 收流路径保留 generation_changed 语义；
 *   B5 finishRun 异常时补写 failed 终态并在 finally 清理 pendingCancellations。
 *
 * 用法: npm run test:run-watchdog
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-watchdog-"));
const runsDir = path.join(tmp, "runs");
const eventsDir = path.join(tmp, "events");
const locksDir = path.join(tmp, "locks");
const workspace = path.join(tmp, "workspace");
for (const dir of [runsDir, eventsDir, locksDir, workspace]) fs.mkdirSync(dir, { recursive: true });

process.env.OAW_RUNS_DIR = runsDir;
process.env.OAW_EVENT_DIR = eventsDir;
process.env.OAW_WRITE_LOCK_DIR = locksDir;
process.env.OAW_RUN_RECOVER_MAX_AGE_MS = String(30 * 60_000);

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const indexSource = read("server/index.mjs");
const cancelWatchdogSource = read("server/取消看门狗.mjs");
const runsSource = read("server/runs.mjs");
const agentSource = read("server/agent.mjs");

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

// 临时 RUNS_DIR 必须在 import runs.mjs 之前写入 process.env（模块加载时读取）。
const runs = await import(pathToFileURL(path.join(ROOT, "server/runs.mjs")).href);
const { recoverActiveRuns, finishRun, requestRunCancellation, listPendingCancellations, getRun, isRunTerminal } = runs;
const { agentManager } = await import(pathToFileURL(path.join(ROOT, "server/agent.mjs")).href);

const nowIso = () => new Date().toISOString();
const makeRun = (id, overrides = {}) => ({
  id,
  version: 2,
  status: "running",
  clientId: "c1",
  threadId: "t1",
  sessionId: "s1",
  cwd: workspace,
  task: { mode: "agent", goal: "测试" },
  steps: [],
  events: [{ seq: 1, type: "run_started", at: nowIso(), data: {} }],
  eventSeq: 1,
  before: { root: workspace, files: {}, size: 0, truncated: false },
  after: null,
  artifacts: [],
  snapshotMode: "none",
  startedAt: nowIso(),
  updatedAt: nowIso(),
  ...overrides,
});
const writeRun = (run, ageMs = 0) => {
  const file = path.join(runsDir, `${run.id}.json`);
  fs.writeFileSync(file, JSON.stringify(run));
  if (ageMs > 0) {
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
  }
  return file;
};
const readRunFile = (id) => JSON.parse(fs.readFileSync(path.join(runsDir, `${id}.json`), "utf8"));
const fakeChannel = () => ({ seq: 0, streamId: "test-stream", history: [], historyLimit: 20, emitter: new EventEmitter() });
const collectEvents = (entry, type) => {
  const events = [];
  entry.channel.emitter.on("event", (ev) => { if (ev.type === type) events.push(ev); });
  return events;
};

console.log("\n▶ B1 看门狗按 activeRunId 隔离副作用（结构守卫）");

await test("B1 cancelWatchdog 仅对仍是活跃 Run 的 entry 结算提问/清状态/广播", () => {
  const block = cancelWatchdogSource;
  assert.match(indexSource, /import \{ 创建取消看门狗, CANCEL_STALL_MS \} from "\.\/取消看门狗\.mjs"/, "index 必须复用可测试的取消看门狗模块");
  assert.match(indexSource, /const cancelWatchdogTimer = setInterval\(\(\) => \{\s*\n\s*cancelWatchdogTick\(\);\s*\n\s*\}, 5000\);/, "index 必须每 5 秒调用取消看门狗");
  assert.match(block, /const entry = agentManager\.resolveLiveEntry\(pendingKey, \{ runId: run\.id \}\);\s*\n\s*const isActiveOnEntry = Boolean\(entry && entry\.activeRunId === run\.id\);/, "必须先判定 isActiveOnEntry");
  const settleIdx = block.indexOf("agentManager.settlePendingAsk?.");
  const guardIdx = block.indexOf("if (isActiveOnEntry) {");
  assert.ok(guardIdx >= 0 && settleIdx > guardIdx, "settlePendingAsk 必须位于 isActiveOnEntry 守卫内");
  assert.match(block, /if \(isActiveOnEntry\) \{\s*\n\s*\/\/ 让活跃会话也回到空闲[\s\S]{0,220}?entry\.activeRunId = null;[\s\S]{0,120}?emitChannel\(entry, "run_finished"/, "run_finished 与 activeRunId 清理必须受 isActiveOnEntry 守卫");
  assert.match(block, /agentManager\.resetStuckEntry\?\.\(pendingKey, entry, currentNow, 0, \{ silent: true, stuckRunId: run\.id \}\)/, "取消看门狗收尾必须复位旧链与代际");
});

await test("B1 reapStalledRunsOnce 同样受 isActiveOnEntry 守卫，不再无条件清 busy/广播", () => {
  const block = indexSource.slice(indexSource.indexOf("async function reapStalledRunsOnce"), indexSource.indexOf("const runReaperTimer"));
  assert.match(block, /const isActiveOnEntry = Boolean\(entry && entry\.activeRunId === run\.id\);/, "缺少 isActiveOnEntry 判定");
  assert.match(block, /if \(isActiveOnEntry\) \{\s*\n\s*entry\.busy = false;[\s\S]{0,220}?emitChannel\(entry, "run_finished"/, "重置 entry 与广播必须受 isActiveOnEntry 守卫");
});

console.log("\n▶ B2 >2h 非终态 Run 按完成证据收口");

await test("超 2h 的 running/cancel_requested/finishing 全部收口（有终稿 completed，无终稿 failed）", () => {
  const stale = 3 * 60 * 60 * 1000;
  writeRun(makeRun("run_b2_running_final", { status: "running", finalText: "早已完成", startedAt: nowIso() }), stale);
  writeRun(makeRun("run_b2_running_nofinal", { status: "running", startedAt: nowIso() }), stale);
  writeRun(makeRun("run_b2_cancel_requested", { status: "cancel_requested", startedAt: nowIso() }), stale);
  writeRun(makeRun("run_b2_finishing", { status: "finishing", startedAt: nowIso() }), stale);
  recoverActiveRuns();
  const withFinal = readRunFile("run_b2_running_final");
  assert.equal(withFinal.status, "completed");
  assert.equal(withFinal.completion?.source, "recovered");
  for (const id of ["run_b2_running_nofinal", "run_b2_cancel_requested", "run_b2_finishing"]) {
    const run = readRunFile(id);
    assert.equal(run.status, "failed", `${id} 应收口为 failed（当前 ${run.status}）`);
    assert.match(String(run.error || ""), /未收口/, `${id} error 应保留“未收口”口径`);
  }
});

await test("近期 running 仍标记 recovering（不误伤刚重启的会话）", () => {
  writeRun(makeRun("run_b2_recent_running", { status: "running", startedAt: nowIso() }));
  recoverActiveRuns();
  assert.equal(readRunFile("run_b2_recent_running").status, "recovering");
});

console.log("\n▶ B3 busyWatchdog 真正解卡 + 新旧链代际隔离");

await test("resetStuckEntry 清零 busy/queuedCount/chainDepth 并推进 chainGeneration，广播 runtime_error", () => {
  const entry = {
    busy: true,
    queuedCount: 2,
    chainDepth: 3,
    chainGeneration: 0,
    activeRunId: "run_stuck",
    threadId: "thread-1",
    promptChain: new Promise(() => {}),
    channel: fakeChannel(),
  };
  const errors = collectEvents(entry, "runtime_error");
  const gen = agentManager.resetStuckEntry("client::thread-1", entry, Date.now(), Date.now() - 60_000);
  assert.equal(gen, 1);
  assert.equal(entry.busy, false);
  assert.equal(entry.queuedCount, 0);
  assert.equal(entry.chainDepth, 0);
  assert.ok(entry.promptChain instanceof Promise, "promptChain 应被替换为已解决链");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].data?.code, "BUSY_WATCHDOG_RESET");
  assert.match(String(errors[0].data?.message || ""), /超时已自动恢复/);
});

await test("旧链迟到 settle 不扣减新链计数、不重复执行；新链可立即正常入队", async () => {
  const originalMaybeCompact = agentManager._maybeCompact;
  const originalPromptEntry = agentManager._promptEntry;
  let calls = 0;
  agentManager._maybeCompact = async () => {};
  agentManager._promptEntry = async () => { calls += 1; return "ok"; };
  try {
    const entry = { clientId: "", chainGeneration: 1, promptChain: Promise.resolve(), queuedCount: 0, chainDepth: 0, busy: false };
    const staleOperation = agentManager._enqueuePrompt(entry, { text: "old", images: [], effort: null, references: [], runContext: null });
    // 模拟看门狗在旧任务真正执行前完成重置（推进代际 + 清零计数）。
    entry.chainGeneration = 2;
    entry.queuedCount = 0;
    entry.chainDepth = 0;
    entry.promptChain = Promise.resolve();
    await staleOperation;
    assert.equal(calls, 0, "过期代际的旧任务不得执行");
    assert.equal(entry.queuedCount, 0, "旧链迟到 settle 不得扣减新链 queuedCount");
    assert.equal(entry.chainDepth, 0, "旧链迟到 settle 不得扣减新链 chainDepth");

    await agentManager._enqueuePrompt(entry, { text: "new", images: [], effort: null, references: [], runContext: null });
    assert.equal(calls, 1, "新链应正常执行一次");
    assert.equal(entry.queuedCount, 0);
    assert.equal(entry.chainDepth, 0);
  } finally {
    agentManager._maybeCompact = originalMaybeCompact;
    agentManager._promptEntry = originalPromptEntry;
  }
});

console.log("\n▶ B4 空闲会话淘汰通知 SSE + 心跳漏判修补");

await test("sweepIdleSessions 淘汰前广播 evicted，随后删除会话", () => {
  const key = `watchdog-evict-${Date.now()}`;
  const entry = {
    runtimeId: "rt-test",
    session: {},
    busy: false,
    compacting: false,
    queuedCount: 0,
    chainDepth: 0,
    lastActiveAt: Date.now() - 31 * 60 * 1000,
    channel: fakeChannel(),
  };
  const evicted = [];
  entry.channel.emitter.on("evicted", (payload) => evicted.push(payload));
  agentManager.sessions.set(key, entry);
  try {
    agentManager.sweepIdleSessions({ keepKey: "keep-other" });
    assert.equal(agentManager.sessions.has(key), false, "过期空闲会话应被淘汰");
    assert.equal(evicted.length, 1, "淘汰前必须广播 evicted");
    assert.equal(evicted[0]?.reason, "idle_evicted");
  } finally {
    agentManager.sessions.delete(key);
  }
});

await test("SSE 流挂载 evicted 监听 -> stream_resync 后收流；心跳条件改为 current !== entry", () => {
  assert.match(read("server/agent.mjs"), /entry\.channel\?\.emitter\?\.emit\("evicted", \{ reason: "idle_evicted" \}\);/);
  assert.match(indexSource, /let onEvicted = null;/);
  assert.match(indexSource, /entry\.channel\.emitter\.on\("evicted", onEvicted\)/);
  assert.match(indexSource, /entry\.channel\.emitter\.off\("evicted", onEvicted\)/);
  assert.match(indexSource, /if \(current !== entry\) \{/, "心跳不能再漏判 current === null");
  assert.match(indexSource, /reason: "generation_changed"/, "必须保留既有 generation_changed 语义");
  assert.match(indexSource, /reason: payload\?\.reason \|\| "idle_evicted"/);
});

console.log("\n▶ B5 finishRun 异常收尾与 pendingCancellations 清理");

await test("finishRun 内部抛错：pendingCancellations 已清空且磁盘 Run 补写 failed 终态", () => {
  writeRun(makeRun("run_b5_throw", { status: "running" }));
  requestRunCancellation("run_b5_throw", "测试取消");
  assert.ok(listPendingCancellations().some((item) => item.id === "run_b5_throw"), "前置：应已进入待取消表");
  assert.throws(
    () => finishRun("run_b5_throw", {
      status: "completed",
      completion: { get summary() { throw new Error("boom"); } },
    }),
    /boom/,
  );
  assert.equal(listPendingCancellations().some((item) => item.id === "run_b5_throw"), false, "finally 必须清理 pendingCancellations");
  const persisted = readRunFile("run_b5_throw");
  assert.equal(persisted.status, "failed");
  assert.ok(persisted.finishedAt, "补写的 failed 终态必须有 finishedAt");
  assert.match(String(persisted.error || ""), /收尾流程失败|boom/);
  assert.equal(isRunTerminal("run_b5_throw"), true);
});

await test("finishRun 正常收尾也清理 pendingCancellations，终态早退分支同样删除", () => {
  writeRun(makeRun("run_b5_ok", { status: "running" }));
  requestRunCancellation("run_b5_ok", "测试取消");
  finishRun("run_b5_ok", { status: "cancelled", error: "测试取消" });
  assert.equal(listPendingCancellations().some((item) => item.id === "run_b5_ok"), false);
  assert.equal(getRun("run_b5_ok")?.status, "cancelled");
  assert.match(runsSource, /pendingCancellations\.delete\(run\.id\);\s*\n\s*return run;/, "终态早退分支必须清理 pendingCancellations");
  assert.match(runsSource, /pendingCancellations\.delete\(run\.id\);[\s\S]{0,120}?notifyRunLifecycleChanged\(\);/, "finally 必须清理 pendingCancellations");
});

fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
console.log(failed ? "\n✗ Run 看门狗与恢复边界回归存在失败" : "\n✓ Run 看门狗与恢复边界回归全部通过");
process.exit(failed ? 1 : 0);
