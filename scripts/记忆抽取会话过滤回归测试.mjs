#!/usr/bin/env node
/**
 * 回归：记忆抽取子会话不得进入用户会话列表（2026-11-27 实测复现的缺陷）。
 *
 * 背景：extractMemory 每次创建独立 Pi session，其 JSONL 会落到 SESSIONS_DIR；
 * 首条 user 消息是抽取 prompt，曾被标题提取劫持为「你是记忆抽取器…」并进入列表。
 * 修复：buildSessionMeta 识别 EXTRACTION_PROMPT_SIGNATURE → isSystemTaskSession，
 * /api/sessions 构建时跳过；同时兼容旧版持久缓存（缺 isSystemTaskSession 字段时重建）。
 *
 * 场景：
 *   1. 泄漏的抽取子会话不出现在 /api/sessions；
 *   2. 正常会话照常出现且标题正确；
 *   3. 旧格式持久缓存（无 isSystemTaskSession）命中时强制重建，抽取会话仍被过滤。
 * 退出码 0 = 通过。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "规聚抽取会话过滤-"));
const sessionsDir = path.join(root, ".规聚会话");
const workspacesRoot = path.join(root, "工作区");
fs.mkdirSync(sessionsDir, { recursive: true });
fs.mkdirSync(workspacesRoot, { recursive: true });

const cwd = path.join(workspacesRoot, "默认工作区");
fs.mkdirSync(cwd, { recursive: true });

/** 构造一条 Pi 会话 JSONL 行。 */
const line = (obj) => `${JSON.stringify(obj)}\n`;
const header = (id, ts) => line({ type: "session", version: 3, id, timestamp: ts, cwd });
const userMessage = (text) => line({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const assistantMessage = (text) => line({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });

const extractId = "01f00 extraction0000000000000000".replace(/\s+/g, "");
const normalId = "01f00 normal000000000000000000".replace(/\s+/g, "");
const EXTRACTION_PROMPT_HEAD = "你是记忆抽取器。只判断本轮是否产生了对后续任务仍有价值的稳定事实。";

// 1) 泄漏的抽取子会话（修复前会以「你是记忆抽取器…」进列表）
const extractFile = path.join(sessionsDir, `2026-11-27T14-14-35-491Z_${extractId}.jsonl`);
fs.writeFileSync(extractFile, [
  header(extractId, "2026-11-27T14:14:35.491Z"),
  line({ type: "model_change" }),
  line({ type: "thinking_level_change" }),
  line({ type: "message", message: { role: "system", content: [{ type: "text", text: "(system)" }] } }),
  userMessage(EXTRACTION_PROMPT_HEAD + "\n规则：\n1. 一条记忆 = 一个原子事实"),
  assistantMessage('{"action":"nothing","reason":"nothing_to_save"}'),
].join(""));

// 2) 正常会话
const normalFile = path.join(sessionsDir, `2026-11-27T14-11-02-878Z_${normalId}.jsonl`);
fs.writeFileSync(normalFile, [
  header(normalId, "2026-11-27T14:11:02.878Z"),
  userMessage("请用三句话介绍交通规划四阶段法"),
  assistantMessage("交通规划四阶段法是把出行预测拆成生成—分布—方式划分—分配四个步骤。"),
].join(""));

// 3) 旧格式持久缓存（升级前写入：没有 isSystemTaskSession 字段，且抽取会话被误判为正常标题）
const fingerprintOf = (file) => {
  const st = fs.statSync(file);
  return `${st.mtimeMs}:${st.size}`;
};
const legacyMeta = (over) => ({
  id: "legacy", threadId: null, cwd, isOaw: true, isProjectSession: true,
  label: "", pinned: false, frozen: false, freezeReason: "", archived: false, archivedAt: "",
  contextSnapshot: null, parentSessionId: null, branchSourceMessageId: null, branchPurpose: "",
  agentId: "", mapProject: "", mapView: null, creativeCanvas: "", created: "",
  hasUserMessage: true, foundUserMessage: true,
  ...over,
});
const metaStore = path.join(root, "sessions-meta.json");
fs.writeFileSync(metaStore, JSON.stringify({
  version: 1,
  savedAt: new Date().toISOString(),
  entries: {
    [extractFile]: { fingerprint: fingerprintOf(extractFile), meta: legacyMeta({ id: extractId, title: "你是记忆抽取器。只判断本轮是否产生了对后续任务仍有价值的稳定事实。" }) },
    [normalFile]: { fingerprint: fingerprintOf(normalFile), meta: legacyMeta({ id: normalId, title: "请用三句话介绍交通规划四阶段法" }) },
  },
}));

const port = 37_500 + Math.floor(Math.random() * 3_000);
const baseUrl = `http://127.0.0.1:${port}`;
let child = null;
let logs = "";

async function 停服务() {
  if (!child) return;
  const target = child;
  child = null;
  if (target.exitCode === null) target.kill();
  await Promise.race([
    new Promise((resolve) => target.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);
}

async function 起服务() {
  child = spawn(process.execPath, ["server/index.mjs"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      OAW_DISABLE_RECOVERY: "1",
      OAW_SESSIONS_DIR: sessionsDir,
      OAW_SESSION_META_STORE: metaStore,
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
  child.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`测试服务提前退出：\n${logs}`);
    try {
      const response = await fetch(`${baseUrl}/api/status`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`测试服务启动超时：\n${logs}`);
}

try {
  await 起服务();
  const response = await fetch(`${baseUrl}/api/sessions`);
  const body = await response.json();
  const sessions = Array.isArray(body?.sessions) ? body.sessions : [];
  const ids = new Set(sessions.map((item) => item.id));

  assert.equal(ids.has(extractId), false, "泄漏的记忆抽取子会话不得进入会话列表");
  assert.equal(ids.has(normalId), true, "正常会话必须保留在会话列表");
  const normal = sessions.find((item) => item.id === normalId);
  assert.equal(normal.title, "请用三句话介绍交通规划四阶段法", "正常会话标题不受抽取签名影响");
  assert.ok(!sessions.some((item) => String(item.title || "").startsWith("你是记忆抽取器")), "列表不得出现抽取 prompt 劫持的标题");
  console.log("memory-extract session filter: ok");
} finally {
  await 停服务();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
