#!/usr/bin/env node
/**
 * 会话重建恢复端到端测试（2026-12-20，隔离临时服务）。
 *
 * 真实验证：服务重启（等价于空闲淘汰后 Runtime 清空）后，
 *   1. /api/agent/stream 带 session=<旧会话> 重连 → 恢复旧会话，不新建空会话；
 *   2. /api/agent/stream 不带 session → 通过持久化 thread→会话映射恢复旧会话；
 *   3. /api/agent/prompt 带 sessionId → 恢复旧会话（Runtime 记录 sessionId 仍为旧会话）。
 *
 * 用法: node scripts/会话重建恢复端到端测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-session-recovery-e2e-"));
const ws = path.join(root, "workspace");
const store = path.join(root, "sessions");
const mapFile = path.join(root, "thread-sessions.json");
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(store, { recursive: true });

const port = 39_211;
const BASE = `http://127.0.0.1:${port}`;
const client = "e2e-recovery";
const thread = "thread-e2e-recovery";
const OLD_SESSION_ID = "01a2938a-e2e0-7000-8000-000000000001";

function writeOldSession() {
  const file = path.join(store, `2026-12-20T00-00-00-000Z_${OLD_SESSION_ID}.jsonl`);
  const now = Date.now();
  const header = { type: "session", version: 3, id: OLD_SESSION_ID, timestamp: new Date(now - 60_000).toISOString(), cwd: ws };
  const user = {
    type: "message", id: "m-user-1", parentId: null, timestamp: new Date(now - 50_000).toISOString(),
    message: { role: "user", content: [{ type: "text", text: "这是一段历史对话，用于验证上下文恢复。" }], timestamp: now - 50_000 },
  };
  const assistant = {
    type: "message", id: "m-assistant-1", parentId: "m-user-1", timestamp: new Date(now - 40_000).toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "text", text: "已收到历史问题，这是当时的回答。" }],
      api: "openai-completions", provider: "test", model: "test-model",
      usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150 },
      stopReason: "stop", timestamp: now - 40_000,
    },
  };
  fs.writeFileSync(file, `${[header, user, assistant].map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");
  return file;
}
writeOldSession();

let child = null;
let logs = "";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function stopService() {
  if (!child) return;
  const target = child;
  child = null;
  if (target.exitCode === null) target.kill();
  await Promise.race([
    new Promise((resolve) => target.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 3_000)),
  ]);
}

async function startService() {
  logs = "";
  child = spawn(process.execPath, ["server/index.mjs"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      OAW_DISABLE_RECOVERY: "1",
      OAW_WORKSPACE: ws,
      OAW_SESSION_STORE: store,
      OAW_SESSIONS_DIR: store,
      OAW_THREAD_SESSION_MAP: mapFile,
      OAW_DATA_DIR: path.join(root, "data"),
      OAW_LOCAL_PI_AGENT_DIR: path.join(root, "local-pi"),
      OAW_RUNTIME_RECORD_FILE: path.join(root, "runtime-records.json"),
      OAW_RUNS_DIR: path.join(root, "runs"),
      OAW_EVENT_DIR: path.join(root, "events"),
      OAW_WRITE_LOCK_DIR: path.join(root, "locks"),
      OAW_INSTANCE_DIR: path.join(root, "instances"),
      OAW_GOAL_DIR: path.join(root, "goals"),
      OAW_AGENTS_FILE: path.join(root, "agents.json"),
      OAW_MEMORY_PROPOSALS_FILE: path.join(root, "memory-proposals.json"),
      OAW_PROJECTS_FILE: path.join(root, "projects.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`测试服务提前退出：\n${logs.slice(-2000)}`);
    try {
      const response = await fetch(`${BASE}/api/status`);
      if (response.ok) return;
    } catch {}
    await sleep(150);
  }
  throw new Error(`测试服务启动超时：\n${logs.slice(-2000)}`);
}

async function post(route, body, timeoutMs = 60_000) {
  const response = await fetch(BASE + route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, body: json };
}

async function readConnectedSessionId({ session = "" } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const query = new URLSearchParams({ client, thread, cwd: ws });
    if (session) query.set("session", session);
    const response = await fetch(`${BASE}/api/agent/stream?${query.toString()}`, {
      headers: { accept: "text/event-stream" },
      signal: controller.signal,
    });
    assert.equal(response.status, 200, "SSE 应返回 200");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        let payload = null;
        try { payload = JSON.parse(line.slice(6)); } catch { continue; }
        if (payload?.type === "connected") {
          return payload?.data?.sessionId || null;
        }
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
    try { controller.abort(); } catch {}
  }
}

let failed = 0;
const step = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.stack || error?.message || error}`); }
};

try {
  await startService();

  await step("resume 旧会话并记录 thread→会话映射", async () => {
    const resumed = await post("/api/agent/resume", { client, thread, sessionId: OLD_SESSION_ID, cwd: ws });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body?.ok, true);
    assert.equal(resumed.body?.sessionId, OLD_SESSION_ID, "resume 必须打开旧会话文件");
    const mapping = JSON.parse(fs.readFileSync(mapFile, "utf8"));
    const entry = Object.values(mapping.entries || {}).find((item) => item.sessionId === OLD_SESSION_ID);
    assert.ok(entry, "resume 后应写入 thread→会话映射");
    const runtime = await fetch(`${BASE}/api/agent/runtime?client=${encodeURIComponent(client)}&thread=${encodeURIComponent(thread)}`).then((r) => r.json());
    assert.notEqual(runtime?.usage?.usageState, "zero", "恢复旧会话后上下文不应判为 0（新会话）");
  });

  await step("服务重启后 SSE 带 session 重连 → 恢复旧会话", async () => {
    await stopService();
    await startService();
    const connectedSessionId = await readConnectedSessionId({ session: OLD_SESSION_ID });
    assert.equal(connectedSessionId, OLD_SESSION_ID, "SSE 重连应恢复旧会话，而不是新建空会话");
  });

  await step("服务重启后 SSE 不带 session → 通过持久化映射恢复旧会话", async () => {
    await stopService();
    await startService();
    const connectedSessionId = await readConnectedSessionId();
    assert.equal(connectedSessionId, OLD_SESSION_ID, "无 session 参数时应按映射恢复旧会话");
  });

  await step("服务重启后 prompt 带 sessionId → 恢复旧会话", async () => {
    await stopService();
    await startService();
    await post("/api/agent/prompt", {
      client,
      thread,
      sessionId: OLD_SESSION_ID,
      text: "契约测试：请只回复 ok",
      task: { goal: "契约测试", mode: "chat", workspace: ws },
    }).catch(() => null);
    let matched = null;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !matched) {
      const data = await fetch(`${BASE}/api/agent/runtimes`).then((r) => r.json()).catch(() => ({}));
      const records = Array.isArray(data?.runtimes) ? data.runtimes : [];
      matched = records.find((item) => item.key === `${client}::${thread}` && item.sessionId) || null;
      if (!matched) await sleep(300);
    }
    assert.ok(matched, "prompt 后应存在该 thread 的 Runtime 记录");
    assert.equal(matched.sessionId, OLD_SESSION_ID, "prompt 重建 Runtime 必须恢复旧会话");
  });
} finally {
  await stopService();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

console.log(failed ? "\n✗ 会话重建恢复端到端测试存在失败" : "\n✓ 会话重建恢复端到端测试全部通过");
process.exit(failed ? 1 : 0);
