#!/usr/bin/env node
/**
 * item 22「每步进度显示」全链路浏览器 E2E（隔离 mock 后端 + 真实 server/runs.mjs + SSE）。
 *
 * 生产默认 transcriptV3=true。独立端口（默认 3098，先确认空闲）、独立 OAW_RUNS_DIR /
 * workspace，绝不触碰 3002、不使用真实用户数据。
 *
 * 后端：真实 server/runs.mjs（beginRun/updateRunTodo/finishRun/getRun/listRuns）+
 * 真实 server/待办提醒.mjs + 隔离 mock（models/sessions/workspaces/projects/SSE）。
 * 前端为当前隔离工作区真实 vite 构建 client/dist（可用 OAW_E2E_DIST 指向别的构建，
 * 用于「修复前基线」与「修复后」前后对比截图）。
 *
 * 用法：node scripts/进度显示修复全链路E2E.mjs
 * 环境变量：OAW_E2E_PORT（默认 3098）、OAW_ARTIFACT_DIR、OAW_E2E_DIST（默认 client/dist）、
 *           OAW_E2E_SHOT_PREFIX（截图文件名前缀，如 before/after）。
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.OAW_E2E_PORT || 3098);
const ART = process.env.OAW_ARTIFACT_DIR || path.join(os.tmpdir(), "oaw-progress-fix", "artifacts");
const LOGDIR = path.join(ART, "logs");
const DIST = path.resolve(process.env.OAW_E2E_DIST || path.join(ROOT, "client", "dist"));
const SHOT_PREFIX = process.env.OAW_E2E_SHOT_PREFIX || "";
fs.mkdirSync(LOGDIR, { recursive: true });

// ---- 隔离运行时目录（必须早于 import server/runs.mjs）----
const base = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-e2e-"));
process.env.OAW_RUNS_DIR = path.join(base, "runs");
process.env.OAW_EVENT_DIR = path.join(base, "events");
process.env.OAW_INSTANCE_DIR = path.join(base, "instances");
process.env.OAW_WRITE_LOCK_DIR = path.join(base, "locks");
process.env.OAW_EVENT_MULTI_PROCESS = "0";
const WORKSPACE = path.join(base, "workspace");
fs.mkdirSync(WORKSPACE, { recursive: true });
fs.writeFileSync(path.join(WORKSPACE, "方案比选表.md"), "# 方案比选表\n");

const CLIENT_ID = "e2e-client";
const THREAD_A = "e2e-thread-A";
const THREAD_B = "e2e-thread-B";
const THREAD_C = "e2e-thread-C";
const SESSION_A = "sess-A";
const SESSION_B = "sess-B";
const SESSION_C = "sess-C";
const PROJECT_ID = "project-e2e";

// ---- 真实服务端模块 ----
const { beginRun, updateRunTodo, finishRun, getRun, listRuns, runSummaryView, materializeSkippedOf } = await import(pathToFileURL(path.join(ROOT, "server", "runs.mjs")).href);

// ---- 场景脚本 ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const todo = (id, title, status) => ({ id, title, status });
const PLAN4 = (s3, s4) => [
  todo("t1", "读取交通资料", "completed"),
  todo("t2", "分析现状问题", "completed"),
  todo("t3", "生成改善方案", s3),
  todo("t4", "输出规划报告", s4),
];
const PLAN2of4 = PLAN4("in_progress", "planned");
const PLAN3of4 = PLAN4("completed", "in_progress");
const PLAN4of4 = PLAN4("completed", "completed");

// 种子：运行中 Run（2/4）——用于 ①/⑤
const runningRun = beginRun({ clientId: CLIENT_ID, threadId: THREAD_A, sessionId: SESSION_A, cwd: WORKSPACE, snapshotMode: "none", task: { goal: "推进交通改善方案", mode: "agent" } });
updateRunTodo(runningRun.id, PLAN2of4);

// 种子：失败态 Run（2/4 + 1 failed）——会话 B（终态保留）
const failedRun = beginRun({ clientId: CLIENT_ID, threadId: THREAD_B, sessionId: SESSION_B, cwd: WORKSPACE, snapshotMode: "none", task: { goal: "生成失败示例", mode: "agent" } });
updateRunTodo(failedRun.id, [todo("t1", "读取交通资料", "completed"), todo("t2", "分析现状问题", "completed"), todo("t3", "生成改善方案", "failed"), todo("t4", "输出规划报告", "planned")]);
finishRun(failedRun.id, { status: "failed", error: "模型输出被中断", summary: "任务执行失败" });

// 种子：取消态 Run（2 完成 + 1 进行中）——会话 C（终态保留）
const cancelledRun = beginRun({ clientId: CLIENT_ID, threadId: THREAD_C, sessionId: SESSION_C, cwd: WORKSPACE, snapshotMode: "none", task: { goal: "取消示例", mode: "agent" } });
updateRunTodo(cancelledRun.id, [todo("t1", "读取交通资料", "completed"), todo("t2", "分析现状问题", "completed"), todo("t3", "生成改善方案", "in_progress"), todo("t4", "输出规划报告", "planned")]);
finishRun(cancelledRun.id, { status: "cancelled", error: "用户请求取消" });

// ---- 时间线：给 Run 与历史消息补真实时间戳，使 runSummary 关联（associateRunMessages）能正确归属 ----------------
// 真实会话里用户消息早于 Run 开始、assistant 落于 Run 期间；mock 若用瞬时/空时间戳会让
// mergeRunSummaries 把终态卡插到消息流最前、assistant 拿不到 runId（timelinePath=false）。
const T0 = Date.now();
function setRunTimes(runId, { startedAt, finishedAt }) {
  const file = path.join(process.env.OAW_RUNS_DIR, `${String(runId)}.json`);
  try {
    const run = JSON.parse(fs.readFileSync(file, "utf8"));
    if (startedAt) run.startedAt = startedAt;
    if (finishedAt) run.finishedAt = finishedAt;
    run.updatedAt = finishedAt || startedAt || run.updatedAt;
    fs.writeFileSync(file, JSON.stringify(run), "utf8");
  } catch {}
}
setRunTimes(runningRun.id, { startedAt: new Date(T0 - 5 * 60_000).toISOString() });
setRunTimes(failedRun.id, { startedAt: new Date(T0 - 5 * 60_000).toISOString(), finishedAt: new Date(T0 - 3 * 60_000).toISOString() });
setRunTimes(cancelledRun.id, { startedAt: new Date(T0 - 5 * 60_000).toISOString(), finishedAt: new Date(T0 - 3 * 60_000).toISOString() });
const USER_TS = new Date(T0 - 10 * 60_000).toISOString();
const ASSISTANT_TS = new Date(T0 - 4 * 60_000).toISOString();

// ---- SSE 广播（chat 流）----
const chatStreams = new Set();
let seq = 0;
function sseBroadcast(type, data) {
  const ev = { id: ++seq, type, at: new Date().toISOString(), streamId: "e2e-stream", protocolVersion: 3, data };
  const chunk = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of chatStreams) { try { res.write(chunk); } catch {} }
}

// ---- 会话历史（view=chat）----
function sessionEntries(sessionId) {
  return {
    entries: [
      { type: "message", id: `${sessionId}-u1`, timestamp: USER_TS, message: { role: "user", content: "帮我生成一份交通改善方案" } },
      { type: "message", id: `${sessionId}-a1`, timestamp: ASSISTANT_TS, message: { role: "assistant", content: "好的，我按结构化待办推进。" } },
    ],
    info: { historyHasMore: false, historyTotal: 2, historyStart: 0, historyEnd: 2 },
  };
}

// ---- 静态文件 ----
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2", ".ico": "image/x-icon", ".map": "application/json" };
// 与构建产物一致的 clientBuild（用于构建版本守卫不误报）。从 dist/index.html 读入口脚本名。
const clientBuildId = (() => {
  try {
    const html = fs.readFileSync(path.join(DIST, "index.html"), "utf8");
    const m = html.match(/src="[^"]*\/assets\/(index-[^"]+\.js)"/);
    return m ? m[1] : "";
  } catch { return ""; }
})();

function serveStatic(req, res) {
  let url = req.url.split("?")[0];
  // 中文/空格等静态资源经 encodeURIComponent 编码成 %E8%A7%84... 形式，必须先安全解码，
  // 否则 /规聚标志.svg 这类文件在 mock 下 404（独立验收已定位根因）。解码失败保留原样。
  try { url = decodeURIComponent(url); } catch { /* 非法编码路径保留原样，交由下面的目录穿越防护拦截 */ }
  if (url === "/" || url === "") url = "/index.html";
  const file = path.join(DIST, path.normalize(url).replace(/^(\.\.[/\\])+/, ""));
  if (!file.startsWith(DIST)) { res.writeHead(403); res.end(); return true; }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
  res.end(fs.readFileSync(file));
  return true;
}

// ---- mock API ----
const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  const q = new URLSearchParams(req.url.split("?")[1] || "");
  const json = (obj, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  const readBody = () => new Promise((r) => { let b = ""; req.on("data", (c) => b += c); req.on("end", () => { try { r(JSON.parse(b || "{}")); } catch { r({}); } }); });

  if (serveStatic(req, res)) return;

  // SSE：chat 流
  if (url === "/api/agent/stream") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`data: ${JSON.stringify({ id: 0, type: "connected", at: new Date().toISOString(), streamId: "e2e-stream", protocolVersion: 3, data: { cursor: 0, latest: 0 } })}\n\n`);
    chatStreams.add(res);
    const hb = setInterval(() => { try { res.write(`event: heartbeat\ndata: {"at":"${new Date().toISOString()}"}\n\n`); } catch {} }, 5000);
    req.on("close", () => { chatStreams.delete(res); clearInterval(hb); });
    return;
  }
  // SSE：全局事件流
  if (url === "/api/agent/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`event: open\ndata: ${JSON.stringify({ cursor: 0, latest: 0, earliest: 0, truncated: false })}\n\n`);
    const hb = setInterval(() => { try { res.write(`event: heartbeat\ndata: {"at":"${new Date().toISOString()}"}\n\n`); } catch {} }, 5000);
    req.on("close", () => clearInterval(hb));
    return;
  }
  if (url === "/api/agent/events/state") return json({ latest: 0 });

  // ---- 控制端点（E2E 脚本直接调用，非页面）----
  if (url === "/__e2e/todo-3of4") {
    updateRunTodo(runningRun.id, PLAN3of4);
    const r = getRun(runningRun.id);
    sseBroadcast("todo_updated", { runId: runningRun.id, todos: r.todos, todoSeq: r.todoSeq, todoProgress: r.todoProgress });
    return json({ ok: true, todoSeq: r.todoSeq });
  }
  // 迟到旧状态：广播 todoSeq 更低的旧快照，不得覆盖新状态（⑩）
  if (url === "/__e2e/stale-2of4") {
    sseBroadcast("todo_updated", { runId: runningRun.id, todos: PLAN2of4, todoSeq: 1 });
    return json({ ok: true });
  }
  // 收尾中（finishing）：assistant_final 先落终稿正文，agent_end(settledFinal) 触发 Phase B 收尾态。
  // 前端 200ms 后落 m.finalSettled，进入「正在收尾」分支；不广播 run_finished，停在收尾态供断言。
  if (url === "/__e2e/finishing") {
    sseBroadcast("assistant_final", { runId: runningRun.id, text: "已完成交通改善方案，产出方案比选表。" });
    sseBroadcast("agent_end", { runId: runningRun.id, settledFinal: true, source: "e2e" });
    return json({ ok: true });
  }
  if (url === "/__e2e/finish-running") {
    updateRunTodo(runningRun.id, PLAN4of4);
    const r4 = getRun(runningRun.id);
    sseBroadcast("todo_updated", { runId: runningRun.id, todos: r4.todos, todoSeq: r4.todoSeq, todoProgress: r4.todoProgress });
    finishRun(runningRun.id, { status: "completed", summary: "已完成交通改善方案" });
    const r = getRun(runningRun.id);
    sseBroadcast("run_finished", { runId: runningRun.id, status: "completed", finalText: "已完成交通改善方案，产出方案比选表。", artifacts: [], references: [], completion: { status: "success", source: "inferred" }, todos: r.todos, todoSeq: r.todoSeq });
    return json({ ok: true });
  }
  // 新一轮发送：清空上一轮（⑧）——模拟发送后服务端起新 Run（无计划），
  // 广播 run_admitted 建立新锚点，并广播 todo_updated 空清单（新 Run 无计划），清掉上一轮清单。
  if (url === "/__e2e/new-round-no-plan") {
    const newRun = beginRun({ clientId: CLIENT_ID, threadId: THREAD_A, sessionId: SESSION_A, cwd: WORKSPACE, snapshotMode: "none", task: { goal: "新一轮无计划任务", mode: "agent" } });
    sseBroadcast("run_admitted", { runId: newRun.id, status: "running", task: newRun.task });
    sseBroadcast("todo_updated", { runId: newRun.id, todos: [], todoSeq: 0, todoProgress: { completed: 0, total: 0, running: 0, blocked: 0, failed: 0 } });
    return json({ ok: true, runId: newRun.id });
  }

  // 常规 API
  if (url === "/api/status") {
    return json({ ok: true, version: "0.13.30", clientBuild: clientBuildId, runtimeFlags: { transcriptV3: true, composerUnified: false, replayRecover: false }, officecli: "", officecliSource: null, piPackageVersion: "1.7.0", constitutionVersion: 1, eventLoopLagMs: 0 });
  }
  if (url === "/api/models") return json({ models: [{ id: "mock/deepseek", name: "DeepSeek Mock", provider: "mock", thinkingLevels: ["default", "high", "medium"] }] });
  if (url === "/api/workspaces") return json({ workspaces: [{ name: "隔离工作区", path: WORKSPACE }] });
  if (url === "/api/workspace/switch") return readBody().then((b) => json({ workspace: b.path || WORKSPACE, files: [], dirs: [] }));
  if (url === "/api/projects") return json({ projects: [
    { id: PROJECT_ID, name: "隔离项目", type: "综合项目", status: "进行中", rootPath: WORKSPACE, description: "", pinned: false, settings: {}, archivedAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), sessionCount: 2, runCount: 4, artifactCount: 0, unresolvedRunCount: 1, pendingMemoryCount: 0, approvedMemoryCount: 0, lastMemoryAt: null, rootMissing: false },
  ] });
  if (url === "/api/agent/runtimes") return json([]);
  if (url === "/api/agent/runtime") return json({ runtime: { ready: true, status: "ready" }, usage: { usageState: "known", contextTokens: 0, context: null, contextSource: "unknown" } });
  if (url === "/api/agent/config-status") return json({ configured: true, model: "mock/deepseek" });
  if (url === "/api/runtime-flags") return json({ flags: { transcriptV3: true } });
  if (url === "/api/connectors") return json({ connectors: [] });
  if (url === "/api/agents") return json({ agents: [] });
  if (url === "/api/workflows") return json({ workflows: [] });
  if (url === "/api/skills") return json({ skills: [] });
  if (url === "/api/kb/status") return json({ ok: true, indexed: 0 });
  if (url === "/api/kb/roots") return json({ roots: [] });
  if (url === "/api/files") return json({ files: [], dirs: [], cwd: WORKSPACE });
  if (url === "/api/context/resolve") return json({ resolved: [], notes: [] });
  if (url === "/api/context/read") return json({ text: "" });
  if (url === "/api/agent/approval-mode") return json({ mode: "manual" });
  if (url === "/api/harness/tools") return json({ tools: [] });
  if (url === "/api/map/projects") return json({ projects: [] });

  // 会话列表
  if (url === "/api/sessions") {
    return json({ sessions: [
      { id: SESSION_A, threadId: THREAD_A, cwd: WORKSPACE, title: "会话A-运行中", label: "会话A", runStatus: "running", runId: runningRun.id, mode: "agent", lastRunAt: new Date().toISOString(), pinned: false, frozen: false, archived: false, projectId: PROJECT_ID, projectName: "隔离项目", projectType: "综合项目", projectStatus: "进行中", created: new Date().toISOString(), modified: new Date().toISOString(), artifactCount: 0 },
      { id: SESSION_B, threadId: THREAD_B, cwd: WORKSPACE, title: "会话B-失败", label: "会话B", runStatus: "failed", runId: failedRun.id, mode: "agent", lastRunAt: new Date().toISOString(), pinned: false, frozen: false, archived: false, projectId: PROJECT_ID, projectName: "隔离项目", projectType: "综合项目", projectStatus: "进行中", created: new Date().toISOString(), modified: new Date().toISOString(), artifactCount: 0 },
      { id: SESSION_C, threadId: THREAD_C, cwd: WORKSPACE, title: "会话C-取消", label: "会话C", runStatus: "cancelled", runId: cancelledRun.id, mode: "agent", lastRunAt: new Date().toISOString(), pinned: false, frozen: false, archived: false, projectId: PROJECT_ID, projectName: "隔离项目", projectType: "综合项目", projectStatus: "进行中", created: new Date().toISOString(), modified: new Date().toISOString(), artifactCount: 0 },
    ] });
  }
  // 会话历史
  if (url.startsWith("/api/sessions/") && !url.includes("/goal") && !url.includes("/map-context") && !url.includes("/canvas-context") && !url.includes("/archive") && !url.includes("/rename") && !url.includes("/pin") && !url.includes("/freeze") && !url.includes("/fork") && !url.includes("/message-versions")) {
    const id = decodeURIComponent(url.split("/")[3] || "");
    return json(sessionEntries(id));
  }
  // runs
  if (url === "/api/runs") {
    const summaryOnly = q.get("fields") === "summary";
    const includeEvents = summaryOnly ? "none" : (["all", "none", "latest"].includes(q.get("includeEvents")) ? q.get("includeEvents") : "latest");
    const runs = listRuns({ threadId: q.get("thread") || "", sessionId: q.get("session") || "", cwd: q.get("cwd") || "", limit: Number(q.get("limit") || 50), includeEvents });
    const payload = summaryOnly ? { runs: runs.map(runSummaryView) } : { runs: runs.map((run) => ({ ...run, materializeSkipped: materializeSkippedOf(run) })) };
    return json(payload);
  }
  const runMatch = url.match(/^\/api\/runs\/([^/]+)$/);
  if (runMatch) {
    const run = getRun(runMatch[1]);
    if (!run) return json({ error: "run not found" }, 404);
    return json({ run });
  }

  // 其余 /api/* 兜底
  if (url.startsWith("/api/")) return json({});
  res.writeHead(404); res.end();
});

await new Promise((r, j) => { server.once("error", j); server.listen(PORT, "127.0.0.1", r); });
console.log(`[e2e] mock server on http://127.0.0.1:${PORT}  dist=${DIST}  clientBuild=${clientBuildId}`);

// ---- Playwright ----
function loadChromium() {
  const candidates = [
    path.join(ROOT, "node_modules"),
    path.join(ROOT, "client", "node_modules"),
    path.join(ROOT, "..", "pi-web", "node_modules"),
    path.join(ROOT, "..", "pi-web"),
    process.env.OAW_PIWEB_NODE_MODULES || "",
    path.join(process.env.APPDATA || "", "npm", "node_modules"),
  ].filter(Boolean);
  for (const dir of candidates) {
    try { return createRequire(path.join(dir, "noop.js"))("playwright").chromium; } catch {}
  }
  throw new Error("未找到 playwright");
}

const report = { port: PORT, dist: DIST, clientBuild: clientBuildId, checks: {}, pageErrors: [], consoleErrors: [], shots: {}, scenarioLogs: [] };
let failed = 0;
function check(name, ok, details) {
  report.checks[name] = { ok: Boolean(ok), ...(details !== undefined ? { details } : {}) };
  if (!ok) failed = 1;
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${ok || details === undefined ? "" : ` :: ${JSON.stringify(details).slice(0, 300)}`}`);
}
const chromium = loadChromium();
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true, args: ["--no-sandbox"] }).catch(() => chromium.launch({ headless: true, args: ["--no-sandbox"] }));
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  await ctx.addInitScript(() => { localStorage.setItem("oaw_client_id", "e2e-client"); });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => report.pageErrors.push(String(e?.message || e)));
  page.on("console", (msg) => { if (msg.type() === "error") report.consoleErrors.push(msg.text()); });

  const stepHead = () => page.evaluate(() => document.querySelector(".tl-todo-steps-head")?.textContent?.trim() || "");
  const stepItems = () => page.evaluate(() => [...document.querySelectorAll(".tl-todo-step")].map((el) => ({ text: el.querySelector(".tl-todo-step-text")?.textContent?.trim() || "", cls: el.className })));
  // 真实可见性检测（非 textContent/DOM 存在判断）：测元素及祖先裁剪/可见性。
  // 输出 exists / trulyVisible / clippedByAncestor / inFoldInner 等证据，供断言与截图核验。
  const stepVisibility = () => page.evaluate(() => {
    const root = document.querySelector(".tl-todo-steps");
    if (!root) return { exists: false };
    const headEl = root.querySelector(".tl-todo-steps-head");
    const r = root.getBoundingClientRect();
    const style = window.getComputedStyle(root);
    const inFoldInner = Boolean(root.closest(".run-fold-inner"));
    const inFold = Boolean(root.closest(".run-fold"));
    // 祖先裁剪：向上找 overflow hidden/clip 且几何尺寸近 0 的祖先（折叠体 run-fold-body/run-fold-inner）。
    let clippedByAncestor = false;
    let clipAncestorClass = "";
    let el = root.parentElement;
    while (el && el !== document.body && el !== document.documentElement) {
      const s = window.getComputedStyle(el);
      const ox = s.overflowX || s.overflow || "";
      const oy = s.overflowY || s.overflow || "";
      if (ox === "hidden" || ox === "clip" || oy === "hidden" || oy === "clip") {
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0.5 || rect.width <= 0.5) { clippedByAncestor = true; clipAncestorClass = `${el.className || el.tagName}(h=${Math.round(rect.height * 10) / 10})`; break; }
      }
      el = el.parentElement;
    }
    const display = style.display;
    const visibility = style.visibility;
    const opacity = Number(style.opacity);
    const count = document.querySelectorAll(".tl-todo-steps").length;
    let elementFromPointMatches = false;
    try {
      const cx = Math.round(r.left + Math.max(1, r.width) / 2);
      const cy = Math.round(r.top + Math.max(1, r.height) / 2);
      const hit = document.elementFromPoint(cx, cy);
      elementFromPointMatches = Boolean(hit && (root === hit || root.contains(hit)));
    } catch {}
    const trulyVisible = r.width > 1 && r.height > 1 && display !== "none" && visibility !== "hidden" && opacity > 0 && !clippedByAncestor && !inFoldInner;
    return {
      exists: true,
      head: headEl ? headEl.textContent.trim() : "",
      itemCount: root.querySelectorAll(".tl-todo-step").length,
      items: [...root.querySelectorAll(".tl-todo-step")].map((i) => ({ text: i.querySelector(".tl-todo-step-text")?.textContent?.trim() || "", cls: i.className })),
      count,
      trulyVisible,
      clippedByAncestor,
      clipAncestorClass,
      inFoldInner,
      inFold,
      rect: { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 },
      display, visibility, opacity,
      elementFromPointMatches,
    };
  });
  // 折叠头状态：折叠/展开 + 是否存在。
  const foldState = () => page.evaluate(() => {
    const fold = document.querySelector(".run-fold");
    const head = document.querySelector(".run-fold-head");
    if (!fold) return { exists: false };
    return { exists: true, open: fold.classList.contains("open"), headText: head?.textContent?.trim() || "" };
  });
  // 收尾中提示行是否存在（finishing 分支的 .tl-finishing-hint）。
  const finishingHint = () => page.evaluate(() => document.querySelector(".tl-finishing-hint")?.textContent?.trim() || "");
  const waitStep = async (expect, timeout = 15000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const head = await stepHead();
      if (head.includes(expect)) return head;
      await sleep(200);
    }
    return stepHead();
  };
  const shot = async (name) => { const p = path.join(ART, `${SHOT_PREFIX}${name}`); await page.screenshot({ path: p }); report.shots[name] = p; return p; };
  // 断言：清单真实可见（宽高>0、非 display:none/visibility:hidden/opacity:0、无祖先裁剪、不在折叠体内）且唯一一份。
  const assertStepVisibleSingle = async (label, expectHead = "") => {
    const v = await stepVisibility();
    const ok = v.exists && v.trulyVisible && !v.clippedByAncestor && !v.inFoldInner && v.count === 1 && (expectHead ? (v.head || "").includes(expectHead) : true);
    check(label, ok, v);
    return v;
  };
  const openSession = async (title) => {
    // 项目卡里的「最近会话」入口（项目归属后的会话导航）
    const clicked = await page.evaluate((t) => {
      const nodes = [...document.querySelectorAll(".project-session-open, .session-item, button, [role=button]")]
        .filter((el) => (el.textContent || "").includes(t));
      const target = nodes[nodes.length - 1];
      if (!target) return false;
      (target.closest("button") || target).click();
      return true;
    }, title);
    if (!clicked) return false;
    await sleep(2500);
    return true;
  };

  // ===== 启动 =====
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await sleep(4000);
  await page.waitForSelector(".project-session-open", { timeout: 20000 }).catch(() => {});
  await shot("01-启动-项目与会话入口.png");

  // ① 运行中 2/4
  await openSession("会话A-运行中");
  const headA = await waitStep("2/4");
  check("① 运行中主对话直接可见分步清单（2/4，无需点击圆环/浮层）", headA.includes("2/4"), headA);
  await assertStepVisibleSingle("① 运行中清单默认直接可见/唯一/无祖先裁剪", "2/4");
  const itemsA = await stepItems();
  check("① 完整清单 4 步 + 当前高亮 1 项", itemsA.length === 4 && itemsA.filter((i) => i.cls.includes("current")).length === 1, itemsA);
  await shot("02-运行中-2of4.png");

  // ① 推进 3/4（SSE todo_updated）
  await fetch(`http://127.0.0.1:${PORT}/__e2e/todo-3of4`).then((r) => r.json());
  await sleep(1200);
  const headA3 = await stepHead();
  check("① 运行中 2/4 → 3/4 实时推进", headA3.includes("3/4"), headA3);
  await assertStepVisibleSingle("① 3/4 实时更新后清单可见/唯一/无裁剪", "3/4");
  await shot("03-运行中-3of4.png");

  // ⑩ 迟到旧状态不覆盖新状态
  await fetch(`http://127.0.0.1:${PORT}/__e2e/stale-2of4`).then((r) => r.json());
  await sleep(800);
  const headStale = await stepHead();
  check("⑩ 迟到旧状态（todoSeq=1）不覆盖新状态（3/4）", headStale.includes("3/4") && !headStale.includes("2/4"), headStale);

  // ⑤ 运行中刷新恢复
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(4000);
  await page.waitForSelector(".project-session-open", { timeout: 20000 }).catch(() => {});
  await openSession("会话A-运行中");
  const headRefreshRun = await waitStep("3/4");
  check("⑤ 运行中刷新恢复清单（3/4）", headRefreshRun.includes("3/4"), headRefreshRun);
  await assertStepVisibleSingle("⑤ 运行中刷新后清单可见/唯一/无裁剪", "3/4");
  await shot("05-运行中刷新-3of4.png");

  // ⓕ finishing（收尾中）阶段：assistant_final 先落终稿，agent_end(settledFinal) 触发 Phase B 收尾。
  await fetch(`http://127.0.0.1:${PORT}/__e2e/finishing`).then((r) => r.json());
  const finishHint = await (async () => {
    const start = Date.now();
    while (Date.now() - start < 8000) {
      const h = await finishingHint();
      if (h.includes("正在收尾")) return h;
      await sleep(200);
    }
    return finishingHint();
  })();
  check("ⓕ finishing 阶段进入收尾分支（.tl-finishing-hint）", finishHint.includes("正在收尾"), finishHint);
  await assertStepVisibleSingle("ⓕ finishing 阶段清单仍可见/唯一/无裁剪", "3/4");
  await shot("11-收尾中-finishing.png");

  // ② 完成态保留（4/4）
  await fetch(`http://127.0.0.1:${PORT}/__e2e/finish-running`).then((r) => r.json());
  await sleep(1500);
  const headDone = await stepHead();
  check("② 完成态保留清单（4/4）", headDone.includes("4/4"), headDone);
  const itemsDone = await stepItems();
  check("② 完成态 4 步全部完成", itemsDone.length === 4 && itemsDone.filter((i) => i.cls.includes("done")).length === 4, itemsDone);
  await assertStepVisibleSingle("② 完成态清单默认直接可见（不点折叠头）/唯一/折叠区外", "4/4");
  await shot("04-完成态-4of4.png");

  // ⓣ 过程折叠切换：点击折叠头收起/展开过程区，验证折叠功能仍有效，清单两种状态均可见/唯一/无裁剪。
  const foldClosed = await foldState();
  check("ⓣ 完成态默认过程区折叠（.run-fold 无 open）", foldClosed.exists && !foldClosed.open, foldClosed);
  await page.evaluate(() => { const h = document.querySelector(".run-fold-head"); if (h) h.click(); });
  await sleep(700);
  const foldOpen = await foldState();
  check("ⓣ 点击折叠头展开过程区（.run-fold open）", foldOpen.exists && foldOpen.open, foldOpen);
  await assertStepVisibleSingle("ⓣ 展开过程区后清单仍可见/唯一/无裁剪", "4/4");
  await shot("12-折叠头展开-4of4.png");
  await page.evaluate(() => { const h = document.querySelector(".run-fold-head"); if (h) h.click(); });
  await sleep(700);
  const foldClosedAgain = await foldState();
  check("ⓣ 再次点击折叠头收起过程区", foldClosedAgain.exists && !foldClosedAgain.open, foldClosedAgain);
  await assertStepVisibleSingle("ⓣ 收起过程区后清单仍可见/唯一/无裁剪", "4/4");
  await shot("13-折叠头收起-4of4.png");

  // ⑥ 完成后刷新仍保留
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(4000);
  await page.waitForSelector(".project-session-open", { timeout: 20000 }).catch(() => {});
  await openSession("会话A-运行中");
  const headRefreshDone = await waitStep("4/4");
  check("⑥ 完成后刷新仍保留终态清单（4/4）", headRefreshDone.includes("4/4"), headRefreshDone);
  await assertStepVisibleSingle("⑥ 完成后刷新清单默认直接可见/唯一/折叠区外", "4/4");
  await shot("06-完成后刷新-4of4.png");

  // ③ 失败态保留（会话 B）
  await openSession("会话B-失败");
  const headB = await stepHead();
  const itemsB = await stepItems();
  check("③ 失败态保留并按真实状态显示（2 完成 + 1 失败）", headB.includes("2/4") && itemsB.filter((i) => i.cls.includes("failed")).length === 1, { headB, itemsB });
  await assertStepVisibleSingle("③ 失败态清单默认直接可见/唯一/折叠区外", "2/4");
  await shot("07-失败态.png");

  // ④ 取消态保留（会话 C）
  await openSession("会话C-取消");
  await sleep(1500);
  const headCancel = await stepHead();
  const itemsCancel = await stepItems();
  check("④ 取消态保留并按真实状态显示（2 完成 + 1 进行中）", headCancel.includes("2/4") && itemsCancel.length === 4, { headCancel, itemsCancel });
  await assertStepVisibleSingle("④ 取消态清单默认直接可见/唯一/折叠区外", "2/4");
  await shot("09-取消态.png");

  // ⑦ 会话 C→A 切回同步（A 仍 4/4，隔离）
  await openSession("会话A-运行中");
  const headBackA = await waitStep("4/4");
  check("⑦ 会话 C→A 切回同步（A 仍 4/4）", headBackA.includes("4/4"), headBackA);
  await assertStepVisibleSingle("⑦ 切回 A 清单可见/唯一/无裁剪", "4/4");
  await shot("08-切回A-4of4.png");

  // ⑧ 发送新一轮清空上一轮且新轮正确（无计划 → 不虚构步骤）
  await fetch(`http://127.0.0.1:${PORT}/__e2e/new-round-no-plan`).then((r) => r.json());
  await sleep(1500);
  const headNewRound = await stepHead();
  check("⑧ 发送新一轮清空上一轮（无计划新轮不显示旧清单）", !headNewRound.includes("2/4") && !headNewRound.includes("4/4"), headNewRound);

  // ⑨ 无计划任务不虚构步骤、不出现「插入新指令」内部提醒气泡
  const stepsNoPlan = await stepItems();
  check("⑨ 无计划任务不虚构步骤", stepsNoPlan.length === 0, stepsNoPlan);
  const noPlanVis = await stepVisibility();
  check("⑨ 无计划任务不渲染清单（exists=false）", noPlanVis.exists === false, noPlanVis);
  check("⑨ 不出现内部提醒气泡（插入新指令）", !(await page.evaluate(() => document.body.textContent.includes("插入新指令"))), await page.evaluate(() => document.body.textContent.includes("插入新指令")));
  await shot("10-无计划新轮.png");

  check("无 pageErrors", report.pageErrors.length === 0, report.pageErrors);
  // 静态资源 404：serveStatic 已补 decodeURIComponent，/规聚标志.svg 等中文资源应返回 200，不再产生 404。
  const static404 = report.consoleErrors.filter((t) => /Failed to load resource|404/i.test(t));
  check("无静态资源 404（含 /规聚标志.svg）", static404.length === 0, static404);
  const noiseFree = report.consoleErrors.filter((t) => !/favicon|net::ERR|EventSource/i.test(t));
  check("无未捕获 console.error", noiseFree.length === 0, { noiseFree, all: report.consoleErrors });
} catch (error) {
  report.error = String(error?.stack || error);
  failed = 1;
  console.error(report.error);
} finally {
  if (browser) await browser.close();
  server.close();
}

const reportPath = path.join(LOGDIR, `e2e-report${SHOT_PREFIX ? `-${SHOT_PREFIX}` : ""}.json`);
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
console.log(`[e2e] report -> ${reportPath}`);
console.log(failed ? "\n全链路 E2E：存在失败" : "\n全链路 E2E：全部通过");
process.exit(failed ? 1 : 0);
