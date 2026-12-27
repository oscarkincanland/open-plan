#!/usr/bin/env node
/**
 * 批次一回归（2026-12-16，F-II 全部 + F-IV-1/3）：
 *   1. 上下文用量三态/四态口径（服务端纯函数 + 前端纯函数）；
 *   2. AgentManager 快照/压缩/分支/取消收敛行为（隔离临时目录，不碰真实用户数据）；
 *   3. ChatPanel / SSE / CSS 关键契约（真实交互行为由隔离浏览器测试覆盖）。
 *
 * 用法：node scripts/上下文用量与恢复口径回归测试.mjs
 * 退出码：0 = 全部通过，1 = 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-batch1-"));
const ws = path.join(tmp, "ws");
fs.mkdirSync(ws, { recursive: true });
// 隔离运行时数据与工作区：AgentManager/Pi 运行时不得写真实用户目录。
process.env.OAW_RUNS_DIR = path.join(tmp, "runs");
process.env.OAW_EVENT_DIR = path.join(tmp, "events");
process.env.OAW_WRITE_LOCK_DIR = path.join(tmp, "locks");
process.env.OAW_INSTANCE_DIR = path.join(tmp, "instances");
process.env.OAW_GOAL_DIR = path.join(tmp, "goals");
process.env.OAW_SESSIONS_DIR = path.join(tmp, "sessions");
process.env.OAW_DATA_DIR = path.join(tmp, "data");
process.env.OAW_WORKSPACE = ws;
process.env.OAW_DISABLE_RECOVERY = "1";

const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

const serverUsage = await imp("server/上下文用量口径.mjs");
const clientUsage = await imp("client/src/上下文用量.js");
const { contextTokensFromUsage } = await imp("server/Pi运行时管理.mjs");
const { agentManager } = await imp("server/agent.mjs");
const { piRuntimeManager } = await imp("server/Pi运行时管理.mjs");

const REAL_WS = fs.realpathSync(ws);
function fakeEntry(overrides = {}) {
  const key = overrides.key || `batch1-client::t-${Math.random().toString(36).slice(2)}`;
  const channel = {
    seq: 0,
    history: [],
    historyLimit: 500,
    streamId: "stream_batch1",
    emitter: new EventEmitter(),
  };
  return {
    key,
    clientId: key,
    threadId: key.split("::").pop(),
    workspace: REAL_WS,
    runtimeId: `runtime-batch1-${Math.random().toString(36).slice(2)}`,
    session: { sessionId: "sess-batch1", abort: async () => {}, isIdle: () => true },
    sessionManager: null,
    loader: null,
    channel,
    busy: false,
    compacting: false,
    compactionKind: null,
    compactionPromise: null,
    compactionRunId: null,
    queuedCount: 0,
    chainDepth: 0,
    activeRunId: null,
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
    ...overrides,
  };
}

console.log("\n▶ 服务端用量口径（真零 / 未知 / 已知）");

await test("无数据但空会话 → zero 0；有消息但无任何用量 → unknown null", () => {
  assert.deepEqual(serverUsage.resolveUsageSnapshotState({ sdkTokens: 0, messageCount: 0, contextChars: 0 }), {
    usageState: "zero", contextTokens: 0, contextSource: "empty",
  });
  assert.deepEqual(serverUsage.resolveUsageSnapshotState({ sdkTokens: null, messageCount: 2, contextChars: 0 }), {
    usageState: "unknown", contextTokens: null, contextSource: "unknown",
  });
});

await test("优先 Pi SDK tokens；其次 lastUsage；再次压缩估计；最后字符估算", () => {
  assert.deepEqual(serverUsage.resolveUsageSnapshotState({ sdkTokens: 52340, lastUsageContext: 999, estimatedTokens: 10 }), {
    usageState: "known", contextTokens: 52340, contextSource: "pi-sdk",
  });
  assert.deepEqual(serverUsage.resolveUsageSnapshotState({ sdkTokens: null, lastUsageContext: 36000 }), {
    usageState: "known", contextTokens: 36000, contextSource: "last-usage",
  });
  assert.deepEqual(serverUsage.resolveUsageSnapshotState({ sdkTokens: null, compactedTokens: 24000 }), {
    usageState: "known", contextTokens: 24000, contextSource: "compaction-estimate",
  });
  assert.deepEqual(serverUsage.resolveUsageSnapshotState({ sdkTokens: null, estimatedTokens: 1234.2 }), {
    usageState: "known", contextTokens: 1235, contextSource: "char-estimate",
  });
});

await test("contextTokensFromUsage 兼容 Pi SDK {tokens} 与旧短名形状，null 透传", () => {
  assert.equal(contextTokensFromUsage({ tokens: 52340, contextWindow: 200000, percent: 26 }), 52340);
  assert.equal(contextTokensFromUsage({ tokens: 0 }), 0);
  assert.equal(contextTokensFromUsage({ tokens: null, contextWindow: 200000 }), null);
  assert.equal(contextTokensFromUsage({ input: 100, output: 10, cacheRead: 5, cacheWrite: 5 }), 120);
  assert.equal(contextTokensFromUsage({ totalTokens: 77, input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }), 77);
  assert.equal(contextTokensFromUsage({}), null);
  assert.equal(contextTokensFromUsage(null), null);
});

await test("contextTokensFromNormalizedUsage 只看输入+缓存，不含输出", () => {
  assert.equal(serverUsage.contextTokensFromNormalizedUsage({ inputTokens: 12000, outputTokens: 1800, cacheReadTokens: 50000, cacheWriteTokens: 2000, context: 64000 }), 64000);
  assert.equal(serverUsage.contextTokensFromNormalizedUsage({ inputTokens: 0, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0, context: 0 }), 0);
  assert.equal(serverUsage.contextTokensFromNormalizedUsage(null), null);
});

await test("parseCompactionEndEvent：真实嵌套 result / 中止 / 老字段兼容", () => {
  const ok = serverUsage.parseCompactionEndEvent({
    type: "compaction_end", reason: "manual", aborted: false, result: { tokensBefore: 64000, estimatedTokensAfter: 24000 },
  });
  assert.equal(ok.aborted, false);
  assert.equal(ok.tokensBefore, 64000);
  assert.equal(ok.estimatedTokensAfter, 24000);
  const aborted = serverUsage.parseCompactionEndEvent({ type: "compaction_end", aborted: true, result: undefined, errorMessage: "boom" });
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.estimatedTokensAfter, 0);
  assert.equal(aborted.errorMessage, "boom");
  const missing = serverUsage.parseCompactionEndEvent({ type: "compaction_end", result: undefined });
  assert.equal(missing.aborted, true);
  const legacyFlat = serverUsage.parseCompactionEndEvent({ type: "compaction_end", aborted: false, result: { tokensBefore: 100, estimatedTokensAfter: 50 }, messagesBefore: 6 });
  assert.equal(legacyFlat.messageCount, 6);
  assert.equal(legacyFlat.tokensBefore, 100);
});

console.log("\n▶ 前端用量口径（usageDetails / snapshot / stats / context_usage / compaction）");

await test("usageDetails 四态：unknown 不再显示 0，zero/stale/known 可区分", () => {
  assert.deepEqual(clientUsage.usageDetails(undefined), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, context: 0, state: "unknown", contextKnown: false });
  const zero = clientUsage.usageDetails({ usageState: "zero", contextTokens: 0, context: 0 });
  assert.equal(zero.state, "zero");
  assert.equal(zero.contextKnown, true);
  assert.equal(zero.context, 0);
  const stale = clientUsage.usageDetails({ usageState: "stale", contextTokens: 64000, context: 64000 });
  assert.equal(stale.state, "stale");
  assert.equal(stale.context, 64000);
  const legacy = clientUsage.usageDetails({ input: 1000, cacheRead: 50000 });
  assert.equal(legacy.state, "known");
  assert.equal(legacy.context, 51000);
  assert.equal(clientUsage.usageDetails({ context: 0 }).state, "unknown", "旧数据 context:0 不得冒充真实零");
});

await test("buildUsageFromSnapshot 兼容旧快照（A 64k / B 36k 估算 / C 真空）与新三态", () => {
  const a = clientUsage.buildUsageFromSnapshot({
    usage: { inputTokens: 12000, outputTokens: 1800, cacheReadTokens: 50000, cacheWriteTokens: 2000, context: 64000 },
    contextTokens: 64000, contextWindow: 200000, compactThreshold: 183616, compactionMode: "pi-native",
  });
  assert.equal(a.usageState, "known");
  assert.equal(a.contextTokens, 64000);
  assert.equal(a.compactThreshold, 183616);
  const b = clientUsage.buildUsageFromSnapshot({ usage: null, contextChars: 126000, estimatedContextTokens: 36000, contextTokens: 36000, contextWindow: 200000 });
  assert.equal(b.usageState, "known");
  assert.equal(b.context, 36000);
  const c = clientUsage.buildUsageFromSnapshot({ usage: null, contextChars: 0, estimatedContextTokens: 0, contextTokens: 0, contextWindow: 200000 });
  assert.equal(c.usageState, "zero");
  assert.equal(c.contextTokens, 0);
  const zero = clientUsage.buildUsageFromSnapshot({ usage: null, usageState: "zero", contextSource: "empty", contextTokens: 0, contextChars: 0, contextWindow: 200000 });
  assert.equal(zero.usageState, "zero");
  const unknown = clientUsage.buildUsageFromSnapshot({ usage: null, usageState: "unknown", contextSource: "unknown", contextTokens: null, contextChars: 120, contextWindow: 200000 });
  assert.equal(unknown.usageState, "unknown");
  assert.equal(unknown.contextTokens, null);
});

await test("usageFromStatsEvent：优先 contextTokens；仅 output 保留旧值标 stale；无旧值标 unknown", () => {
  const prev = { context: 64000, contextTokens: 64000, usageState: "known", contextWindow: 200000, compactThreshold: 183616, compactionMode: "pi-native" };
  const withServer = clientUsage.usageFromStatsEvent(prev, { tokens: { inputTokens: 0, outputTokens: 250, context: 0, totalTokens: 250 }, contextTokens: 70000, contextSource: "pi-sdk" });
  assert.equal(withServer.usageState, "known");
  assert.equal(withServer.contextTokens, 70000);
  assert.equal(withServer.contextWindow, 200000);
  const outputOnly = clientUsage.usageFromStatsEvent(prev, { tokens: { inputTokens: 0, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0, context: 0, totalTokens: 250 } });
  assert.equal(outputOnly.usageState, "stale");
  assert.equal(outputOnly.contextTokens, 64000);
  assert.equal(outputOnly.compactThreshold, 183616, "stats 合并必须保留窗口/压缩线元数据");
  const breakdown = clientUsage.usageFromStatsEvent(prev, { tokens: { inputTokens: 1000, cacheReadTokens: 50000 } });
  assert.equal(breakdown.usageState, "known");
  assert.equal(breakdown.contextTokens, 51000);
  const noPrev = clientUsage.usageFromStatsEvent({ usageState: "unknown" }, { tokens: { outputTokens: 250 } });
  assert.equal(noPrev.usageState, "unknown");
  assert.equal(noPrev.contextTokens, null);
  const zeroPrev = clientUsage.usageFromStatsEvent({ usageState: "zero", contextTokens: 0 }, { tokens: { outputTokens: 250 } });
  assert.equal(zeroPrev.usageState, "unknown", "真实零后的仅 output stats 不得继续冒充 0%");
});

await test("usageFromContextUsageEvent / usageFromCompactionEvent：精确值/未知/失败不清旧值", () => {
  const prev = { context: 64000, contextTokens: 64000, usageState: "known", contextWindow: 200000, compactThreshold: 183616, input: 12000 };
  const cu = clientUsage.usageFromContextUsageEvent(prev, { contextTokens: 70000, source: "pi-sdk", contextWindow: 200000 });
  assert.equal(cu.usageState, "known");
  assert.equal(cu.contextTokens, 70000);
  assert.equal(clientUsage.usageFromContextUsageEvent(prev, { contextTokens: null, source: "unavailable" }), prev);
  assert.equal(clientUsage.usageFromContextUsageEvent(prev, { contextTokens: 0 }), prev);
  const compacted = clientUsage.usageFromCompactionEvent(prev, { estimatedTokensAfter: 24000, tokensBefore: 64000 });
  assert.equal(compacted.usageState, "known");
  assert.equal(compacted.contextTokens, 24000);
  assert.equal(compacted.contextSource, "compaction-estimate");
  assert.equal(compacted.contextWindow, 200000);
  assert.equal(compacted.compactThreshold, 183616);
  const compactUnknown = clientUsage.usageFromCompactionEvent(prev, { estimatedTokensAfter: 0 });
  assert.equal(compactUnknown.usageState, "unknown");
  assert.equal(compactUnknown.contextTokens, null);
  assert.equal(compactUnknown.contextSource, "unknown_after_compaction");
  assert.equal(compactUnknown.contextWindow, 200000);
  const aborted = clientUsage.usageFromCompactionEvent(prev, { aborted: true, estimatedTokensAfter: 0 });
  assert.deepEqual(aborted, prev, "压缩中止不得清空旧用量");
});

console.log("\n▶ AgentManager 快照/分支/压缩/取消（隔离运行时）");

await test("usageSnapshot：空会话 zero、SDK 精确 known、压缩后估计、无估计 unknown", async () => {
  const keyZero = "batch1-client::zero";
  agentManager.sessions.set(keyZero, fakeEntry({
    key: keyZero,
    session: { sessionId: "s-zero", getContextUsage: () => ({ tokens: 0, contextWindow: 200000, percent: 0 }) },
  }));
  const snapZero = agentManager.usageSnapshot(keyZero);
  assert.equal(snapZero.usageState, "zero");
  assert.equal(snapZero.contextTokens, 0);

  const keySdk = "batch1-client::sdk";
  agentManager.sessions.set(keySdk, fakeEntry({
    key: keySdk,
    session: { sessionId: "s-sdk", agent: { state: { messages: [{ role: "user", content: "hi" }] } }, getContextUsage: () => ({ tokens: 52340, contextWindow: 200000, percent: 26 }) },
  }));
  const snapSdk = agentManager.usageSnapshot(keySdk);
  assert.equal(snapSdk.usageState, "known");
  assert.equal(snapSdk.contextTokens, 52340);
  assert.equal(snapSdk.contextSource, "pi-sdk");

  const keyCompacted = "batch1-client::compacted";
  agentManager.sessions.set(keyCompacted, fakeEntry({
    key: keyCompacted,
    lastCompactedTokens: 24000,
    session: { sessionId: "s-compact", agent: { state: { messages: [] } }, getContextUsage: () => ({ tokens: null, contextWindow: 200000, percent: null }) },
  }));
  const snapCompacted = agentManager.usageSnapshot(keyCompacted);
  assert.equal(snapCompacted.usageState, "known");
  assert.equal(snapCompacted.contextTokens, 24000);
  assert.equal(snapCompacted.contextSource, "compaction-estimate");

  const keyUnknown = "batch1-client::unknown";
  agentManager.sessions.set(keyUnknown, fakeEntry({
    key: keyUnknown,
    session: { sessionId: "s-unknown", agent: { state: { messages: [{ role: "user", content: "x" }] } }, getContextUsage: () => ({ tokens: null, contextWindow: 200000, percent: null }) },
  }));
  const snapUnknown = agentManager.usageSnapshot(keyUnknown);
  assert.equal(snapUnknown.usageState, "unknown");
  assert.equal(snapUnknown.contextTokens, null);

  assert.equal(agentManager.usageSnapshot("not-exist"), null);
  for (const key of [keyZero, keySdk, keyCompacted, keyUnknown]) agentManager.sessions.delete(key);
});

await test("usageSnapshot：旧 lastUsage 只含输出时不冒充 context，回退估算/未知", async () => {
  const key = "batch1-client::output-only";
  agentManager.sessions.set(key, fakeEntry({
    key,
    promptChars: JSON.stringify({ role: "assistant", content: "hi" }).length,
    lastUsage: { inputTokens: 0, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0, context: 0 },
    session: { sessionId: "s-out", agent: { state: { messages: [{ role: "assistant", content: "hi" }] } }, getContextUsage: () => ({ tokens: null }) },
  }));
  const snap = agentManager.usageSnapshot(key);
  assert.equal(snap.usageState, "known");
  assert.equal(snap.contextSource, "char-estimate");
  assert.ok(snap.contextTokens > 0);
  agentManager.sessions.delete(key);
});

await test("branchSession：导航后丢弃旧分支用量并按目标分支重算估算", async () => {
  const key = "batch1-client::branch";
  const messages = [{ role: "user", content: "分支前" }];
  const entry = fakeEntry({
    key,
    lastUsage: { context: 64000, usageState: "known" },
    lastCompactedTokens: 24000,
    promptChars: 999999,
    session: { sessionId: "s-branch", agent: { state: { messages } }, getContextUsage: () => ({ tokens: null }) },
    sessionManager: { appendCustomEntry: () => {} },
  });
  agentManager.sessions.set(key, entry);
  const originalNavigate = piRuntimeManager.navigateSessionTree;
  let navigated = null;
  piRuntimeManager.navigateSessionTree = async (_runtimeId, _session, targetId, options) => {
    navigated = { targetId, options };
    session_messages_swap(messages);
    return { summaryEntry: null, cancelled: false, aborted: false };
  };
  function session_messages_swap(list) { list.splice(0, list.length, { role: "user", content: "分支点" }); }
  try {
    const result = await agentManager.branchSession(key, "entry_branch_point", { summarize: false });
    assert.equal(result.navigatedTo, "entry_branch_point");
    assert.deepEqual(navigated, { targetId: "entry_branch_point", options: { summarize: false, label: "工作台分支" } });
    assert.equal(entry.lastUsage, null);
    assert.equal(entry.lastCompactedTokens, null);
    assert.equal(entry.promptChars, JSON.stringify({ role: "user", content: "分支点" }).length);
    const snap = agentManager.usageSnapshot(key);
    assert.equal(snap.usageState, "known");
    assert.equal(snap.contextSource, "char-estimate");
    assert.notEqual(snap.contextTokens, 999999);
  } finally {
    piRuntimeManager.navigateSessionTree = originalNavigate;
    agentManager.sessions.delete(key);
  }
});

await test("compact：成功写入 lastCompactedTokens，返回结果，压缩后快照不归零", async () => {
  const key = "batch1-client::compact";
  const entry = fakeEntry({
    key,
    promptChars: 224000,
    lastUsage: { inputTokens: 12000, outputTokens: 1800, cacheReadTokens: 50000, cacheWriteTokens: 2000, context: 64000 },
    session: {
      sessionId: "s-compact2",
      isIdle: () => true,
      getContextUsage: () => ({ tokens: null, contextWindow: 200000, percent: null }),
      compact: async () => ({ tokensBefore: 64000, estimatedTokensAfter: 24000, messagesBefore: 6 }),
    },
  });
  agentManager.sessions.set(key, entry);
  try {
    const result = await agentManager.compact(key, "");
    assert.equal(result.ok, true);
    assert.equal(result.tokensBefore, 64000);
    assert.equal(result.estimatedTokensAfter, 24000);
    assert.equal(result.messageCount, 6);
    assert.equal(entry.lastUsage, null);
    assert.equal(entry.promptChars, 0);
    assert.equal(entry.lastCompactedTokens, 24000);
    const snap = agentManager.usageSnapshot(key);
    assert.equal(snap.usageState, "known");
    assert.equal(snap.contextTokens, 24000);
    assert.equal(snap.contextSource, "compaction-estimate");
  } finally {
    agentManager.sessions.delete(key);
  }
});

await test("abort：不在 Pi 流排空前抢先置 busy=false；取消事件仍发出", async () => {
  const key = "batch1-client::abort";
  const entry = fakeEntry({ key, busy: true, activeRunId: "run_abort_batch1", cancelRequested: false });
  agentManager.sessions.set(key, entry);
  try {
    const result = await agentManager.abort(key);
    assert.equal(result.cancelled, true);
    assert.equal(entry.busy, true, "busy 必须由 _promptEntry finally 释放（或由取消看门狗兜底）");
    assert.equal(entry.abortedEmittedRunId, "run_abort_batch1");
    if (entry.drainTimer) clearTimeout(entry.drainTimer);
  } finally {
    agentManager.sessions.delete(key);
  }
});

await test("旧轮迟到 finally 不得释放/清理已接管的新轮（F-IV-3 返工：token+代际严格归属）", async () => {
  const teamService = { closed: false, close() { this.closed = true; } };
  const oldToken = Symbol("prompt:run_old:2");
  const newToken = Symbol("prompt:run_new:2");
  const entry = fakeEntry({
    key: "batch1-client::finalize",
    activeRunId: "run_new",
    activePromptToken: newToken,
    busy: true,
    chainGeneration: 2,
    pendingModelSpec: "mock/new",
    teamService,
    activeTools: new Map([["tc1", "read"]]),
    activeToolCount: 1,
    turnRunId: "run_new",
  });
  agentManager.runEntryKeys.set("run_new", entry.clientId);
  const originalDrain = agentManager._drainPendingModel;
  let drained = 0;
  agentManager._drainPendingModel = async () => { drained += 1; };
  try {
    // 旧 Run（run_old）迟到 finally：token 不匹配，不得清理新轮
    await agentManager._finalizePromptEntry(entry, { runId: "run_old", generation: 2, token: oldToken });
    assert.equal(entry.busy, true, "旧 finally 不得释放新轮 busy");
    assert.equal(entry.activeRunId, "run_new", "旧 finally 不得清空新轮 activeRunId");
    assert.equal(teamService.closed, false, "旧 finally 不得关闭新轮团队");
    assert.equal(agentManager.runEntryKeys.has("run_new"), true, "旧 finally 不得删新轮 runId 映射");
    assert.equal(entry.pendingModelSpec, "mock/new", "旧 finally 不得消费新轮排队模型");
    assert.equal(drained, 0);
    assert.equal(entry.activeTools.size, 1, "旧 finally 不得清空新轮工具表");
    assert.equal(entry.turnRunId, "run_new");
    // activeRunId 被看门狗清空且 token 已不匹配时，旧 finally 也不得释放 busy
    const entryEmpty = fakeEntry({ key: "batch1-client::finalize-empty", activeRunId: null, activePromptToken: newToken, busy: true, chainGeneration: 2 });
    await agentManager._finalizePromptEntry(entryEmpty, { runId: "run_old", generation: 2, token: oldToken });
    assert.equal(entryEmpty.busy, true, "旧 token 不得因 activeRunId 为空而误认归属");
    // 代际推进 + token 不匹配也不得释放
    const entryGen = fakeEntry({ key: "batch1-client::finalize-gen", activeRunId: null, activePromptToken: oldToken, busy: true, chainGeneration: 3 });
    await agentManager._finalizePromptEntry(entryGen, { runId: "run_old_gen", generation: 2, token: oldToken });
    assert.equal(entryGen.busy, true, "代际已推进时旧 finally 不得释放 busy");
    // await drain 期间被新轮接管：二次校验后不得释放新轮 busy / 清 activeRunId
    const midToken = Symbol("prompt:run_mid:4");
    const hijackToken = Symbol("prompt:run_hijack:5");
    const entryMid = fakeEntry({ key: "batch1-client::finalize-mid", activeRunId: "run_mid", activePromptToken: midToken, busy: true, chainGeneration: 4, pendingModelSpec: "mock/mid" });
    const originalDrain2 = agentManager._drainPendingModel;
    agentManager._drainPendingModel = async (target) => {
      target.activePromptToken = hijackToken;
      target.activeRunId = "run_hijack";
      target.busy = true;
    };
    try {
      await agentManager._finalizePromptEntry(entryMid, { runId: "run_mid", generation: 4, token: midToken });
      assert.equal(entryMid.busy, true, "await 期间被接管后不得释放新轮 busy");
      assert.equal(entryMid.activeRunId, "run_hijack", "await 期间被接管后不得清空新轮 activeRunId");
      assert.equal(entryMid.activePromptToken, hijackToken);
    } finally { agentManager._drainPendingModel = originalDrain2; }
    // 当前轮自己收尾仍正常释放
    const ownEntry = fakeEntry({
      key: "batch1-client::finalize-own",
      activeRunId: "run_own",
      activePromptToken: Symbol("prompt:run_own:4"),
      busy: true,
      chainGeneration: 4,
      pendingModelSpec: "",
      teamService: { closed: false, close() { this.closed = true; } },
    });
    ownEntry.activePromptToken = ownEntry.activePromptToken;
    const ownToken = ownEntry.activePromptToken;
    agentManager.runEntryKeys.set("run_own", ownEntry.clientId);
    await agentManager._finalizePromptEntry(ownEntry, { runId: "run_own", generation: 4, token: ownToken });
    assert.equal(ownEntry.busy, false, "当前轮 finally 必须释放 busy");
    assert.equal(ownEntry.activeRunId, null);
    assert.equal(ownEntry.teamService, null);
    assert.equal(agentManager.runEntryKeys.has("run_own"), false);
  } finally {
    agentManager._drainPendingModel = originalDrain;
    agentManager.runEntryKeys.delete("run_new");
    agentManager.runEntryKeys.delete("run_own");
  }
});
console.log("\n▶ 源码契约（防止回退）");

const agentSource = read("server/agent.mjs");
const piSource = read("server/Pi运行时管理.mjs");
const chatSource = read("client/src/components/ChatPanel.jsx");
const cssSource = read("client/src/styles.css");

await test("服务端：usageSnapshot 走 Pi SDK/三态口径，compaction_end 读 ev.result，estimate 不再 90k 封顶", () => {
  assert.match(agentSource, /usageState: resolved\.usageState/);
  assert.match(agentSource, /sdkTokens,\s*\n\s*lastUsageContext,\s*\n\s*compactedTokens: entry\.lastCompactedTokens/);
  assert.match(agentSource, /parseCompactionEndEvent\(ev\)/);
  assert.match(agentSource, /entry\.lastCompactedTokens = parsedCompaction\.estimatedTokensAfter/);
  assert.match(agentSource, /entry\.lastCompactedTokens = Number\(result\?\.estimatedTokensAfter\)/);
  const estimateBlock = agentSource.slice(agentSource.indexOf("function estimateRestoredContextChars"), agentSource.indexOf("function sdkContextTokensOf"));
  assert.ok(estimateBlock.length > 0);
  assert.doesNotMatch(estimateBlock, /AUTO_COMPACT_PROMPT_CHARS/, "恢复估算不得在 90k 字符处早退");
  const abortBlock = agentSource.slice(agentSource.indexOf("async abort(clientId"), agentSource.indexOf("resolveLiveEntry(key"));
  assert.ok(abortBlock.length > 0);
  assert.doesNotMatch(abortBlock, /entry\.busy = false;/, "abort 不得抢先释放 busy");
  assert.match(agentSource, /if \(entry\.pendingModelSpec\) await this\._drainPendingModel\(entry\);\s*\n\s*\} finally \{\s*\n\s*if \(isOwner\(\)\) entry\.busy = false;/, "_promptEntry finally 仍负责统一释放 busy（带归属二次校验）");
  assert.match(agentSource, /await this\._finalizePromptEntry\(entry, \{ runId: promptRunId, generation: promptGeneration, token: promptToken \}\)/, "_promptEntry finally 必须带本轮 Run/代际/令牌调用统一收尾");
  assert.match(agentSource, /const isOwner = \(\) => token !== null && entry\.activePromptToken === token && \(entry\.chainGeneration \|\| 0\) === generation;/, "统一收尾必须用唯一 token + 代际严格判定归属");
  assert.doesNotMatch(agentSource, /currentRunId === runId \|\| !currentRunId/, "不得因 activeRunId 为空而误认旧 finally 归属");
  assert.match(piSource, /if \(Object\.prototype\.hasOwnProperty\.call\(usage, "tokens"\)/);
});

await test("前端：send 保留 usage；切会话按 thread 隔离；运行时快照依赖 agentReady/connected 并强制覆写", () => {
  assert.match(chatSource, /setRunState\(\(s\) => \(\{ \.\.\.s, status: "running", runId: null, artifacts: \[\], references: sendReferences, mode: selectedEditMode \}\)\);/);
  assert.doesNotMatch(chatSource, /setRunState\(\{ status: "running", runId: null/);
  assert.match(chatSource, /usage: cachedUsage \|\| \{ usageState: USAGE_STATE\.UNKNOWN, contextTokens: null, context: null, contextSource: "unknown" \}/);
  assert.match(chatSource, /\}, \[clientId, threadId, agentReady, connected, model, usageRefreshTick\]\);/);
  assert.match(chatSource, /if \(state === USAGE_STATE\.KNOWN \|\| state === USAGE_STATE\.STALE \|\| state === USAGE_STATE\.ZERO\) return s;/);
  assert.match(chatSource, /return \{ \.\.\.s, usage: snapshotUsage \};/, "非实时状态必须强制覆写快照");
  // 2026-12-16 复验补充：慢快照不得覆盖请求期间的新用量事件
  assert.match(chatSource, /const usageEventVersionRef = useRef\(0\);/);
  assert.match(chatSource, /const versionAtStart = usageEventVersionRef\.current;/);
  assert.match(chatSource, /if \(usageEventVersionRef\.current !== versionAtStart\) \{/, "数据请求期间有新用量事件时慢快照必须放弃覆盖用量");
  assert.ok((chatSource.match(/usageEventVersionRef\.current \+= 1;/g) || []).length >= 4, "stats/context_usage/context_compacted/send 等用量变化点必须推进事件版本");
  assert.match(chatSource, /if \(sentInjectedContext\.length\) setInjectedContext\(sentInjectedContext\);/);
  assert.doesNotMatch(chatSource, /setRunState\(\(state\) => \(\{ \.\.\.state, usage: null \}\)\);/, "手动压缩不得无条件清 usage");
});

await test("前端：压缩/窗口/模型切换/窄屏标签/四态渲染", () => {
  assert.match(chatSource, /const DEFAULT_CONTEXT_WINDOW = 1_000_000;/);
  assert.match(chatSource, /const usageContextWindow = Number\(runState\.usage\?\.contextWindow\);/);
  assert.match(chatSource, /const selectedContextWindow = Number\(selectedModelInfo\?\.contextWindow\)\s*\n\s*\|\| \(usageContextWindow > 0 \? usageContextWindow : DEFAULT_CONTEXT_WINDOW\);/);
  assert.match(chatSource, /const usageWindowMatches = !\(usageContextWindow > 0\) \|\| usageContextWindow === selectedContextWindow;/);
  assert.match(chatSource, /case "context_usage":/);
  assert.match(chatSource, /if \(!statsEventHasUsageSignal\(data\)\) break;/);
  assert.match(chatSource, /usage: usageFromStatsEvent\(s\.usage, data\)/);
  assert.match(chatSource, /usage: usageFromCompactionEvent\(s\.usage, data\)/);
  assert.match(chatSource, /delete next\.compactThreshold;/);
  assert.match(chatSource, /setUsageRefreshTick\(\(t\) => t \+ 1\);/);
  assert.match(chatSource, /data-usage-state=\{state\}/);
  assert.match(chatSource, /context-ring-state-hint/);
  assert.match(cssSource, /\.context-ring-button\.unknown \.context-ring-track \{ stroke-dasharray: 3 2\.5; \}/);
  assert.match(cssSource, /@container \(max-width: 520px\) \{[\s\S]{0,320}\.context-ring-label \{ display: flex; min-width: 0; \}/);
  assert.match(cssSource, /@container \(max-width: 520px\) \{[\s\S]{0,420}\.context-ring-label small \{ display: none; \}/);
});

await test("前端：SSE 幂等去重 / 锚点守卫 / 探测取消 / 非 Run 事件直通", () => {
  const onMessageStart = chatSource.indexOf("nextSource.onmessage = (e) => {");
  const onMessageBlock = chatSource.slice(onMessageStart, chatSource.indexOf("nextSource.onerror", onMessageStart));
  const dedupAt = onMessageBlock.indexOf("eventId <= eventCursorRef.current");
  const handlerAt = onMessageBlock.indexOf("eventHandlerRef.current?.(payload);");
  assert.ok(dedupAt > 0 && handlerAt > dedupAt, "去重门闩必须在调用事件处理器之前");
  assert.doesNotMatch(onMessageBlock, /const eventId = Number\(e\.lastEventId/, "不得依赖会继承上一帧的无 id 帧 lastEventId");
  assert.match(chatSource, /const RUN_ANCHOR_EVENT_TYPES = new Set\(\["run_admitting", "run_admitted", "turn_started"\]\);/);
  assert.match(chatSource, /&& RUN_ANCHOR_EVENT_TYPES\.has\(type\)/);
  assert.doesNotMatch(chatSource, /!\["connected", "capability_plan", "run_finished"\]\.includes\(type\)/, "旧的无条件劫持锚点逻辑必须删除");
  assert.doesNotMatch(chatSource, /if \(data\.runId\) activeRunIdRef\.current = data\.runId;/, "capability_plan 不得自行确立锚点");
  assert.match(chatSource, /if \(replayProbeRef\.current !== probeState\) return;/, "探测必须有取消令牌守卫");
  assert.match(chatSource, /const probePassThrough = !eventRunId;/);
  assert.match(chatSource, /if \(replayProbeRef\.current\.pending && replayProbeRef\.current\.thread === threadId && type !== "connected" && !probePassThrough\)/);
  assert.match(chatSource, /if \(live\) for \(const ev of buffered\) eventHandlerRef\.current\?\.\(ev\);/);
  assert.match(chatSource, /if \(!data\?\.runId\) eventHandlerRef\.current\?\.\(ev\);/);
  assert.match(chatSource, /const awaitingPromptRunRef = useRef\(false\);/);
  assert.match(chatSource, /awaitingPromptRunRef\.current \|\| !RUN_ANCHOR_EVENT_TYPES\.has\(type\)/);
  assert.match(chatSource, /bindRunAnchor\(d\.runId\);/);
});

await test("CSS/无障碍守护同步：窄屏保留百分比标签", () => {
  const a11y = read("scripts/无障碍与窄屏测试.mjs");
  assert.match(a11y, /极窄窗口保留紧凑上下文环标签/);
  assert.doesNotMatch(a11y, /\.context-ring-label \\\{ display: none; \\\}[\s\S]{0,40}极窄窗口隐藏上下文环标签/);
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(failed ? "\n✗ 批次一回归存在失败" : "\n✓ 批次一回归全部通过");
process.exit(failed ? 1 : 0);
