#!/usr/bin/env node
/**
 * 会话重建恢复回归测试（2026-12-20）。
 *
 * 锁定：空闲淘汰 / SSE 重连 / 服务重启后，同一 client::thread 必须恢复原 Pi 会话文件，
 * 不得静默新建空会话（否则上下文归零、模型看不到历史）。
 *
 * 覆盖：
 *   1. 会话归属解析：映射优先 / 运行时记录兜底 / 会话头 threadId 兜底 / 工作区不匹配拒绝；
 *   2. sweepIdleSessions 淘汰前写入 thread→会话映射；
 *   3. _create 无 sessionPath 时自动打开原会话；newThread 仍强制新建；
 *   4. resumeThread 缺省/错误 expectedSessionId 时按会话文件路径复用；
 *   5. SSE / prompt / 前端契约（携带 sessionId、启动生成新 thread）。
 *
 * 用法: node scripts/会话重建恢复回归测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-session-recovery-"));
const wsA = path.join(tmp, "ws-a");
const wsB = path.join(tmp, "ws-b");
const store = path.join(tmp, "session-store");
const mapFile = path.join(tmp, "thread-sessions.json");
for (const dir of [wsA, wsB, store]) fs.mkdirSync(dir, { recursive: true });

// 隔离运行时数据与会话目录（必须在 import agent.mjs 之前设置）。
process.env.OAW_RUNS_DIR = path.join(tmp, "runs");
process.env.OAW_EVENT_DIR = path.join(tmp, "events");
process.env.OAW_WRITE_LOCK_DIR = path.join(tmp, "locks");
process.env.OAW_INSTANCE_DIR = path.join(tmp, "instances");
process.env.OAW_GOAL_DIR = path.join(tmp, "goals");
process.env.OAW_SESSIONS_DIR = store;
process.env.OAW_SESSION_STORE = store;
process.env.OAW_THREAD_SESSION_MAP = mapFile;
process.env.OAW_DATA_DIR = path.join(tmp, "data");
process.env.OAW_WORKSPACE = wsA;
process.env.OAW_DISABLE_RECOVERY = "1";

const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const sessionOwner = await imp("server/会话归属.mjs");
const { agentManager } = await imp("server/agent.mjs");
const { piRuntimeManager } = await imp("server/Pi运行时管理.mjs");

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.stack || error?.message || error}`); }
};

const REAL_WS_A = fs.realpathSync(wsA);
const REAL_WS_B = fs.realpathSync(wsB);

function writePiSession(fileName, { id, threadId = "", cwd = REAL_WS_A, mtimeMs = Date.now(), extra = [] } = {}) {
  const fullPath = path.join(store, fileName);
  const header = {
    type: "session",
    version: 3,
    id,
    timestamp: new Date(mtimeMs).toISOString(),
    cwd,
    ...(threadId ? { threadId } : {}),
  };
  const lines = [JSON.stringify(header), ...extra.map((item) => JSON.stringify(item))];
  fs.writeFileSync(fullPath, `${lines.join("\n")}\n`, "utf8");
  const at = new Date(mtimeMs);
  fs.utimesSync(fullPath, at, at);
  return fullPath;
}

function fakeChannel() {
  return { seq: 0, history: [], historyLimit: 200, streamId: "test-stream", emitter: new EventEmitter() };
}

function fakeEntry(overrides = {}) {
  return {
    runtimeId: `rt-${Math.random().toString(36).slice(2)}`,
    session: {},
    sessionManager: null,
    busy: false,
    compacting: false,
    queuedCount: 0,
    chainDepth: 0,
    lastActiveAt: Date.now(),
    workspace: REAL_WS_A,
    threadId: null,
    channel: fakeChannel(),
    ...overrides,
  };
}

async function withStubs(stubs, fn) {
  const restores = [];
  for (const [target, key, value] of stubs) {
    restores.push([target, key, target[key]]);
    target[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [target, key, value] of restores.reverse()) target[key] = value;
  }
}

console.log("\n▶ 会话归属解析（纯函数）");

const f1 = writePiSession("f1.jsonl", { id: "sess-1", threadId: "thread-1", cwd: REAL_WS_A, mtimeMs: 1_700_000_000_000 });
const f2 = writePiSession("f2.jsonl", { id: "sess-2", threadId: "thread-1", cwd: REAL_WS_A, mtimeMs: 1_700_000_100_000 });
const f3 = writePiSession("f3.jsonl", { id: "sess-3", threadId: "thread-1", cwd: REAL_WS_B, mtimeMs: 1_700_000_200_000 });
const f4 = writePiSession("f4.jsonl", { id: "sess-4", cwd: REAL_WS_A, mtimeMs: 1_700_000_300_000 });
fs.writeFileSync(path.join(store, "meta.jsonl"), JSON.stringify({ type: "header", id: "meta-1", threadId: "thread-1", cwd: REAL_WS_A }) + "\n", "utf8");

await test("会话头 threadId 兜底：同工作区取最新一份（忽略其他工作区）", () => {
  const resolved = sessionOwner.resolveThreadSessionFile({
    sessionStore: store,
    clientId: "client::thread-1",
    threadId: "thread-1",
    workspace: REAL_WS_A,
  });
  assert.equal(resolved?.fullPath, f2);
  assert.equal(resolved?.source, "session-header");
});

await test("显式映射优先于会话头扫描", () => {
  const resolved = sessionOwner.resolveThreadSessionFile({
    sessionStore: store,
    clientId: "client::thread-1",
    threadId: "thread-1",
    workspace: REAL_WS_A,
    mappingEntry: { sessionId: "sess-1", sessionFile: f1, workspace: REAL_WS_A },
  });
  assert.equal(resolved?.fullPath, f1);
  assert.equal(resolved?.source, "thread-map");
});

await test("映射 sessionFile 丢失时按 sessionId 兜底", () => {
  const resolved = sessionOwner.resolveThreadSessionFile({
    sessionStore: store,
    clientId: "client::thread-1",
    threadId: "thread-1",
    workspace: REAL_WS_A,
    mappingEntry: { sessionId: "sess-1", sessionFile: path.join(tmp, "missing.jsonl"), workspace: REAL_WS_A },
  });
  assert.equal(resolved?.fullPath, f1);
});

await test("运行时记录兜底：会话头没有 threadId 也能恢复", () => {
  const resolved = sessionOwner.resolveThreadSessionFile({
    sessionStore: store,
    clientId: "client::thread-legacy",
    threadId: "thread-legacy",
    workspace: REAL_WS_A,
    runtimeRecords: [
      { key: "client::thread-legacy", threadId: "thread-legacy", sessionId: "sess-4", updatedAt: "2026-12-20T13:00:00.000Z" },
      { key: "client::other", threadId: "other", sessionId: "sess-1", updatedAt: "2026-12-20T14:00:00.000Z" },
    ],
  });
  assert.equal(resolved?.fullPath, f4);
  assert.equal(resolved?.source, "runtime-record");
});

await test("工作区不匹配的会话不参与复用", () => {
  const resolved = sessionOwner.resolveThreadSessionFile({
    sessionStore: store,
    clientId: "client::thread-1",
    threadId: "thread-1",
    workspace: path.join(tmp, "ws-other"),
  });
  assert.equal(resolved, null);
});

await test("映射指向其他工作区时被忽略并回退到当前工作区扫描", () => {
  const resolved = sessionOwner.resolveThreadSessionFile({
    sessionStore: store,
    clientId: "client::thread-1",
    threadId: "thread-1",
    workspace: REAL_WS_B,
    mappingEntry: { sessionId: "sess-1", sessionFile: f1, workspace: REAL_WS_A },
  });
  assert.equal(resolved?.fullPath, f3);
});

console.log("\n▶ AgentManager：淘汰保留映射 + Runtime 重建恢复原会话");

await test("sweepIdleSessions 淘汰前写入映射，随后可按 thread 找到原会话", () => {
  const sessionFile = writePiSession("sweep.jsonl", { id: "sess-sweep", threadId: "thread-sweep", cwd: REAL_WS_A });
  const key = "client-sweep::thread-sweep";
  const entry = fakeEntry({
    runtimeId: "rt-sweep",
    threadId: "thread-sweep",
    lastActiveAt: Date.now() - 31 * 60 * 1000,
    session: { sessionId: "sess-sweep", sessionFile, isStreaming: false, dispose() {} },
    sessionManager: { getSessionFile: () => sessionFile },
  });
  const evicted = [];
  entry.channel.emitter.on("evicted", (payload) => evicted.push(payload));
  agentManager.sessions.set(key, entry);
  try {
    agentManager.sweepIdleSessions({ keepKey: "keep-other" });
    assert.equal(agentManager.sessions.has(key), false, "过期空闲会话应被淘汰");
    assert.equal(evicted.length, 1, "淘汰前必须广播 evicted");
    const raw = JSON.parse(fs.readFileSync(mapFile, "utf8"));
    const mapped = raw.entries[sessionOwner.threadSessionMapKey(key, REAL_WS_A)];
    assert.equal(mapped?.sessionId, "sess-sweep", "淘汰前必须写入 thread→会话映射");
    assert.equal(mapped?.sessionFile, sessionFile);
    assert.equal(agentManager.findThreadSessionPath(key, { threadId: "thread-sweep", workspace: REAL_WS_A }), sessionFile);
  } finally {
    agentManager.sessions.delete(key);
  }
});

await test("_create 无 sessionPath 时恢复原会话；newThread 强制新建", async () => {
  const oldFile = writePiSession("create-recover.jsonl", { id: "sess-create-old", threadId: "thread-create", cwd: REAL_WS_A });
  const captured = [];
  let createdSeq = 0;
  const makeSession = (options) => {
    const header = options.sessionPath ? sessionOwner.readPiSessionHeader(options.sessionPath) : null;
    const sessionId = header?.id || `sess-new-${++createdSeq}`;
    const sessionFile = options.sessionPath || path.join(store, `new-${createdSeq}.jsonl`);
    const session = {
      sessionId,
      sessionFile,
      model: null,
      isStreaming: false,
      getActiveToolNames: () => [],
      setActiveToolsByName: () => {},
      subscribe: () => {},
      dispose: () => {},
      agent: { state: { messages: [] } },
    };
    const sessionManager = { getBranch: () => [], getSessionFile: () => sessionFile };
    return { session, sessionManager };
  };
  const key = "client-create::thread-create";
  try {
    await withStubs([
      [agentManager, "modelRuntime", async () => ({ getModel: () => null })],
      [piRuntimeManager, "createSession", async (options) => { captured.push(options); return makeSession(options); }],
    ], async () => {
      const entry = await agentManager._create(key, { cwd: REAL_WS_A, threadId: "thread-create" });
      assert.equal(captured[0]?.sessionPath, oldFile, "无 sessionPath 时必须恢复原会话文件");
      assert.equal(entry.session.sessionId, "sess-create-old");
      assert.equal(agentManager.findThreadSessionPath(key, { threadId: "thread-create", workspace: REAL_WS_A }), oldFile);

      // 同一 thread 显式新建：不得复用旧会话，必须走新会话创建。
      await agentManager.newThread(key, "thread-create", REAL_WS_A);
      assert.ok(!captured[1]?.sessionPath, "newThread 必须强制创建新会话");
      assert.notEqual(agentManager.sessions.get(key)?.session?.sessionId, "sess-create-old");
    });
  } finally {
    const live = agentManager.sessions.get(key);
    if (live) {
      try { piRuntimeManager.dispose(live.runtimeId, live.session); } catch {}
      agentManager.sessions.delete(key);
    }
  }
});

await test("resumeThread 缺省或错误 expectedSessionId 时按会话文件复用（不 dispose/不重建）", async () => {
  const file = writePiSession("resume-reuse.jsonl", { id: "sess-reuse", threadId: "thread-reuse", cwd: REAL_WS_A });
  const key = "client-reuse::thread-reuse";
  const entry = fakeEntry({
    runtimeId: "rt-reuse",
    threadId: "thread-reuse",
    session: { sessionId: "sess-reuse", sessionFile: file, dispose() {} },
    sessionManager: { getSessionFile: () => file },
  });
  agentManager.sessions.set(key, entry);
  let disposed = 0;
  let created = 0;
  try {
    await withStubs([
      [piRuntimeManager, "dispose", () => { disposed += 1; }],
      [agentManager, "_create", async () => { created += 1; return fakeEntry({ key }); }],
    ], async () => {
      const first = await agentManager.resumeThread(key, "thread-reuse", file, REAL_WS_A);
      assert.equal(first.reused, true, "缺省 expectedSessionId 应读取会话头 id 并复用");
      const wrongId = path.basename(file, path.extname(file));
      const second = await agentManager.resumeThread(key, "thread-reuse", file, REAL_WS_A, wrongId);
      assert.equal(second.reused, true, "错误 expectedSessionId 也应按会话文件路径复用");
    });
    assert.equal(disposed, 0, "复用不得 dispose 活运行时");
    assert.equal(created, 0, "复用不得重建运行时");
  } finally {
    agentManager.sessions.delete(key);
  }
});

console.log("\n▶ 契约检查：SSE / prompt / 前端携带 sessionId");

await test("服务端 SSE 与 prompt 接收 sessionId 并解析 sessionPath", () => {
  const index = read("server/index.mjs");
  assert.match(index, /function resolveRequestedSessionPath\(/, "应有按 sessionId 解析会话文件的辅助函数");
  assert.match(index, /const requestedSessionId = String\(req\.query\.session \|\| req\.query\.sessionId \|\| ""\)\.trim\(\);/, "SSE 应接收 session query");
  assert.match(index, /const requestedSessionPath = resolveRequestedSessionPath\(requestedSessionId, workspace\);/, "SSE 应解析 sessionPath");
  assert.match(index, /sessionId: requestedSessionId, text, intentText/, "prompt 应接收 sessionId");
  assert.match(index, /resolveRequestedSessionPath\(requestedSessionId, requestedWorkspace\)/, "prompt 应解析 sessionPath");
  assert.match(index, /sessionPath: requestedSessionPath, sessionId: String\(requestedSessionId \|\| ""\)\.trim\(\)/, "prompt 应把 sessionPath/sessionId 传给 ensureRuntime");
});

await test("前端 SSE / prompt 携带 sessionId，启动空白会话使用新 thread", () => {
  const chat = read("client/src/components/ChatPanel.jsx");
  const app = read("client/src/App.jsx");
  assert.match(chat, /const sessionIdRef = useRef\(sessionId \|\| ""\);/, "ChatPanel 应持有 sessionIdRef");
  assert.match(chat, /const sessionQuery = sessionIdRef\.current \? `&session=\$\{encodeURIComponent\(sessionIdRef\.current\)\}` : "";/, "SSE URL 应带 session");
  assert.match(chat, /sessionId: sessionIdRef\.current \|\| undefined,/, "prompt 请求体应带 sessionId");
  assert.doesNotMatch(chat, /case "connected":[\s\S]{0,600}?onSessionChange\?\.\(data\.sessionId\)/, "connected 不得用 Runtime 新会话 id 覆盖当前会话身份（会破坏预览/文档归属）");
  assert.doesNotMatch(app, /const saved = localStorage\.getItem\("oaw_thread_id"\);\s*\n\s*if \(saved\) return saved;/, "启动空白会话不得复用旧 thread");
  assert.match(app, /刷新进入空白新会话，必须使用全新 thread/, "应有注释说明启动新 thread 的原因");
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}

console.log(failed ? "\n✗ 会话重建恢复回归测试存在失败" : "\n✓ 会话重建恢复回归测试全部通过");
process.exit(failed ? 1 : 0);
