#!/usr/bin/env node
/**
 * 回归：会话并行切换的服务端契约（2026-11-27 浏览器实测疑似"运行中切换被挡"的
 * 防真回归网）。经插桩确认：服务端按 client::thread 键隔离 runtime，运行中的
 * 会话不得牵连其他会话的 new/resume；同一会话切回应复用现有 runtime（不判失败）。
 *
 * 断言面（不依赖真实模型凭据，Run 秒败不影响契约）：
 *   1. 连续 new 三个会话：均成功，互不牵连（运行态只归属各自键）；
 *   2. resume 空闲会话：reused=true，快速返回（同一会话、同工作区不重建、不判失败）；
 *   3. resume 不存在的 sessionId：404 + 明确 error（空会话未落盘属预期边界）；
 *   4. new 不因同 client 其他会话存在而变慢/失败。
 * 退出码 0 = 通过。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "规聚并行切换-"));
const cwd = path.join(root, "工作区");
fs.mkdirSync(cwd, { recursive: true });
const port = 39_200;
const BASE = `http://127.0.0.1:${port}`;
const client = "regression-parallel";
const stamp = `${Date.now().toString(36)}`;

const post = async (p, body, timeoutMs = 60_000) => {
  const t0 = Date.now();
  const r = await fetch(BASE + p, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ms: Date.now() - t0, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child = null;
let logs = "";

async function stopService() {
  if (!child) return;
  const target = child;
  child = null;
  if (target.exitCode === null) target.kill();
  await Promise.race([
    new Promise((resolve) => target.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);
}

async function startService() {
  child = spawn(process.execPath, ["server/index.mjs"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      OAW_DISABLE_RECOVERY: "1",
      OAW_DATA_DIR: path.join(root, "应用数据"),
      OAW_LOCAL_PI_AGENT_DIR: path.join(root, "本地Pi"),
      OAW_RUNTIME_RECORD_FILE: path.join(root, "运行时记录.json"),
      OAW_RUNS_DIR: path.join(root, "任务"),
      OAW_EVENT_DIR: path.join(root, "事件"),
      OAW_WRITE_LOCK_DIR: path.join(root, "写锁"),
      OAW_AGENTS_FILE: path.join(root, "智能体.json"),
      OAW_MEMORY_PROPOSALS_FILE: path.join(root, "记忆建议.json"),
      OAW_PROJECTS_FILE: path.join(root, "项目.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.on("data", (c) => { logs += c.toString(); });
  child.stderr.on("data", (c) => { logs += c.toString(); });
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`测试服务提前退出：\n${logs.slice(-2000)}`);
    try {
      const r = await fetch(`${BASE}/api/status`);
      if (r.ok) return;
    } catch {}
    await sleep(150);
  }
  throw new Error(`测试服务启动超时：\n${logs.slice(-2000)}`);
}

try {
  await startService();

  // 1. 连续创建三个会话：互不牵连
  const created = [];
  for (const name of ["a", "b", "c"]) {
    const r = await post("/api/agent/new", { client, thread: `thread-par-${name}-${stamp}`, cwd });
    assert.equal(r.status, 200, `new ${name} 应成功：${JSON.stringify(r.body)}`);
    assert.equal(r.body?.ok, true, `new ${name} 应 ok`);
    created.push(r.body);
  }
  assert.ok(created[2].sessionId, "new c 应返回 sessionId");

  // 2. resume 空闲会话：reused=true（同一会话、同工作区不重建、不判失败）
  // 先让 A 落盘：new 只建 runtime，Pi 会话文件在首次 prompt（即使失败）时才写入。
  await post("/api/agent/prompt", {
    client, thread: created[0].threadId,
    text: "契约测试探针：请只回复：ok",
    task: { goal: "契约测试探针", mode: "chat", workspace: cwd },
  }).catch(() => null);
  const resumed = await post("/api/agent/resume", {
    client, thread: created[0].threadId, sessionId: created[0].sessionId, cwd,
  });
  assert.equal(resumed.status, 200, "resume 空闲会话应 200");
  assert.equal(resumed.body?.ok, true, "resume 空闲会话应 ok");
  assert.equal(resumed.body?.reused, true, "resume 空闲会话应复用现有 runtime");

  // 3. resume 不存在的 sessionId：404 + 明确 error（空会话未落盘的预期边界）
  const missing = await post("/api/agent/resume", {
    client, thread: `thread-missing-${stamp}`, sessionId: "01f000000000-不存在", cwd,
  });
  assert.equal(missing.status, 404, "resume 不存在会话应 404");
  assert.equal(missing.body?.error, "session not found", "404 应带明确 error");

  // 4. new 不因同 client 其他会话存在而失败；且创建耗时应保持可用（不被运行态锁死）
  const started = Date.now();
  const extra = await post("/api/agent/new", { client, thread: `thread-par-d-${stamp}`, cwd });
  const elapsed = Date.now() - started;
  assert.equal(extra.status, 200, "new d 应成功（不被其他会话牵连）");
  assert.ok(elapsed < 30_000, `new d 应在 30s 内返回（实际 ${elapsed}ms），不得被运行态锁死`);

  console.log("session parallel switch contracts: ok");
} finally {
  await stopService();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
