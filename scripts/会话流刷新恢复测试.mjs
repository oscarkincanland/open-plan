#!/usr/bin/env node
/**
 * 运行中刷新 / 切回恢复的真实浏览器验收（2026-12-08）。
 *
 * 用户口径：
 *   运行中的任务刷新页面后，会话要保持刷新前的样子：
 *   · 每轮的旁白/工具/计数行仍按轮分块，不能全部挤成一块；
 *   · 终止按钮仍在，不能看起来像已经停止；
 *   · 会话里不能出现组件错误。
 *
 * 现场成因（复现固化为夹具）：
 *   刷新后历史水合与活跃 Run 探测并发，历史里只有按回合落盘的 assistant 消息；
 *   事件流只剩尾部（早期 turn_started/tool_start 被裁掉），轮次归属退化 → 挤成一块。
 *
 * 做法：真实浏览器 + 拦截 API，构造一个「8 轮、事件只剩最后 2 轮」的 running Run，
 * 直接打开页面（等价于刷新后的冷启动），断言渲染形态与终止按钮。
 *
 * 用法：node scripts/会话流刷新恢复测试.mjs
 * 依赖：服务已启动（默认 http://127.0.0.1:3002）+ playwright。
 */
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";
const CLIENT_ID = "refresh-recovery-test";
const RUN_ID = "run_refresh_recovery_test";
const TURN_COUNT = 8;
const SHOT = process.env.OAW_REFRESH_RECOVERY_SHOT || path.join(os.tmpdir(), `oaw-refresh-recovery-${Date.now()}.png`);

function loadChromium() {
  const candidates = [
    path.join(PROJECT_DIR, "node_modules"),
    path.join(PROJECT_DIR, "client", "node_modules"),
    path.join(PROJECT_DIR, "..", "pi-web"),
    path.join(process.env.APPDATA || "", "npm", "node_modules"),
  ];
  for (const dir of candidates) {
    try {
      const require = createRequire(path.join(dir, "noop.js"));
      return require("playwright").chromium;
    } catch {}
  }
  throw new Error("未找到 playwright：请先 npm i -D playwright（或在本机任意项目安装后重跑）");
}

try {
  const probe = await fetch(`${BASE}/api/status`).then((r) => r.json());
  if (!probe?.ok) throw new Error("status 非 ok");
} catch (error) {
  console.error(`[跳过] 服务不可达（${BASE}）：${String(error?.message || error)}`);
  process.exit(2);
}

const chromium = loadChromium();
let browser;
for (const opts of [{}, { channel: "msedge" }, { channel: "chrome" }]) {
  try { browser = await chromium.launch({ headless: true, ...opts }); break; } catch {}
}
if (!browser) {
  console.error("无法启动浏览器：请确认已安装 chromium / Edge / Chrome");
  process.exit(1);
}

const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
};

/** 历史条目：每条 assistant 消息 = 一个回合（与 Pi JSONL 落盘形态一致）。 */
function fixtureEntries(startedAtMs) {
  const entries = [];
  entries.push({
    type: "message",
    id: "entry-user",
    timestamp: new Date(startedAtMs - 60_000).toISOString(),
    message: { role: "user", content: [{ type: "text", text: "跑一个 8 轮刷新验收" }] },
  });
  for (let turn = 1; turn <= TURN_COUNT; turn += 1) {
    const at = startedAtMs + turn * 20_000;
    const toolId = `tc_${turn}`;
    entries.push({
      type: "message",
      id: `entry-assistant-${turn}`,
      timestamp: new Date(at).toISOString(),
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `ROUND_${turn}_THINK 第 ${turn} 轮先想一下。` },
          { type: "text", text: `ROUND_${turn} 第 ${turn} 轮先查资料。` },
          { type: "toolCall", id: toolId, name: "read", arguments: { file_path: `round-${turn}.md` } },
        ],
      },
    });
    entries.push({
      type: "message",
      id: `entry-tool-${turn}`,
      timestamp: new Date(at + 2_000).toISOString(),
      message: { role: "toolResult", toolCallId: toolId, content: [{ type: "text", text: "ok" }] },
    });
  }
  return entries;
}

/** Run 事件只保留最后两轮（模拟 800 条上限 / 回放窗口裁剪）。 */
function fixtureEvents(startedAtMs) {
  const at = (offset) => new Date(startedAtMs + offset).toISOString();
  const base = { data: {} };
  return [
    { seq: 1, type: "run_started", data: base.data, at: at(0) },
    { seq: 2, type: "capability_plan", data: {}, at: at(1_000) },
    { seq: 3, type: "model_request_started", data: {}, at: at(2_000) },
    { seq: 4, type: "agent_started", data: {}, at: at(3_000) },
    { seq: 5, type: "turn_started", data: { turnIndex: TURN_COUNT - 1 }, at: at(120_000) },
    { seq: 6, type: "tool_start", data: { toolCallId: `tc_${TURN_COUNT - 1}`, name: "read", input: "{}", turnIndex: TURN_COUNT - 1 }, at: at(121_000) },
    { seq: 7, type: "tool_end", data: { toolCallId: `tc_${TURN_COUNT - 1}`, name: "read" }, at: at(122_000) },
    { seq: 8, type: "turn_ended", data: { turnIndex: TURN_COUNT - 1, toolCount: 1 }, at: at(123_000) },
    { seq: 9, type: "turn_started", data: { turnIndex: TURN_COUNT }, at: at(140_000) },
    { seq: 10, type: "tool_start", data: { toolCallId: `tc_${TURN_COUNT}`, name: "read", input: "{}", turnIndex: TURN_COUNT }, at: at(141_000) },
    { seq: 11, type: "tool_end", data: { toolCallId: `tc_${TURN_COUNT}`, name: "read" }, at: at(142_000) },
  ];
}

const startedAtMs = Date.now() - 10 * 60_000;
const startedAt = new Date(startedAtMs).toISOString();
const runSummary = {
  id: RUN_ID,
  status: "running",
  mode: "agent",
  model: "",
  clientId: CLIENT_ID,
  task: { goal: "刷新恢复验收", title: "刷新恢复验收" },
  summary: "",
  finalText: "",
  sessionId: "",
  threadId: "",
  cwd: "",
  startedAt,
  finishedAt: null,
  durationMs: 0,
  artifacts: [
    { path: "out/刷新验收报告.docx", relativePath: "out/刷新验收报告.docx", size: 2048, changeType: "created", status: "created", source: "agent", deliverable: true, confirmed: true, acceptanceStatus: "passed" },
    { path: "out/刷新验收数据.xlsx", relativePath: "out/刷新验收数据.xlsx", size: 4096, changeType: "created", status: "created", source: "agent", deliverable: true, confirmed: true, acceptanceStatus: "passed" },
  ],
  progress: null,
  actions: { canCancel: true },
};
const runDetail = {
  ...runSummary,
  events: fixtureEvents(startedAtMs),
};

let sessionId = "";
try {
  const created = await fetch(`${BASE}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: "refresh-recovery-test" }),
  }).then((r) => r.json()).catch(() => null);
  sessionId = String(created?.id || "");
  if (!sessionId) throw new Error("无法创建测试会话");
  const sessionList = await fetch(`${BASE}/api/sessions?limit=50`).then((r) => r.json()).catch(() => null);
  const createdSession = (sessionList?.sessions || []).find((item) => item.id === sessionId) || null;
  const threadId = String(createdSession?.threadId || "");
  if (!threadId) throw new Error("测试会话缺少 threadId");
  runSummary.threadId = threadId;
  runSummary.sessionId = sessionId;
  runSummary.cwd = createdSession.cwd || "";
  runDetail.threadId = threadId;
  runDetail.sessionId = sessionId;
  runDetail.cwd = runSummary.cwd;

  const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, reducedMotion: "reduce" });
  await context.addInitScript(({ session, thread }) => {
    localStorage.setItem("oaw_client_id", "refresh-recovery-test");
    // App 的“运行中刷新”探测/恢复都以 thread 为键（oaw_thread_id 存的是 thread）。
    localStorage.setItem("oaw_thread_id", thread);
    localStorage.setItem("oaw_last_session", session);
  }, { session: sessionId, thread: threadId });

  // 仅在本测试的浏览器上下文启用运行中刷新探测，不依赖本机开关。
  await context.route("**/api/status", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    await route.fulfill({ response, json: { ...payload, runtimeFlags: { ...payload.runtimeFlags, replayRecover: true } } });
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));
  page.on("console", (message) => {
    if (process.env.OAW_REFRESH_DEBUG) console.log(`  [console.${message.type()}] ${message.text()}`);
  });

  // 会话历史：按回合落盘的 assistant 消息（运行中的内容已经部分落盘）。
  await context.route(`**/api/sessions/${sessionId}*`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      entries: fixtureEntries(startedAtMs),
      tree: [],
      leafId: "entry-tool-8",
      info: { id: sessionId, historyTotal: TURN_COUNT * 2 + 1, historyStart: 0, historyEnd: TURN_COUNT * 2 + 1, historyHasMore: false, historyPageSize: 20 },
    }),
  }));
  // Run 列表/详情：状态 running；事件只有尾部两轮。
  await context.route("**/api/runs?*", (route) => {
    const url = route.request().url();
    const summaryOnly = /fields=summary/.test(url);
    const includeAll = /includeEvents=all/.test(url);
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(summaryOnly && !includeAll
        ? { runs: [runSummary] }
        : { runs: [runDetail] }),
    });
  });
  await context.route(`**/api/runs/${RUN_ID}`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ run: runDetail }),
  }));
  await context.route(`**/api/runs/${RUN_ID}/cancel`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ok: true }),
  }));
  // Agent 恢复：运行中刷新后恢复成功（真实服务会返回 busy，这里只验收界面）。
  await context.route("**/api/agent/resume", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ok: true, resumed: true }),
  }));
  // SSE：直接回一个已连接握手后关闭，避免测试去真实启动 runtime。
  await context.route("**/api/agent/events*", (route) => route.fulfill({
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    body: `data: ${JSON.stringify({ type: "connected", data: { streamId: "stream_refresh_test", cursor: 0, model: "" } })}\n\n`,
  }));

  try {
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 20000 });
    // 刷新后的真实入口：横幅提示 → 加载完整历史（不自动恢复是既定规则）。
    const loadButton = page.getByRole("button", { name: "加载完整历史" });
    await loadButton.waitFor({ timeout: 20000 });
    await loadButton.click();
    await page.waitForTimeout(4500);

    const state = await page.evaluate(() => ({
      blocks: [...document.querySelectorAll(".tl-turn-block")].map((block) => ({
        text: String(block.innerText || "").replace(/\s+/g, " ").trim(),
        summary: String(block.querySelector(".tl-turn-summary")?.innerText || "").replace(/\s+/g, " ").trim(),
        narration: String(block.querySelector(".tl-turn-narration")?.innerText || "").replace(/\s+/g, " ").trim(),
      })),
      stopButton: Boolean(document.querySelector(".stop-btn")),
      sendButton: Boolean(document.querySelector(".send-btn")),
      appError: Boolean(document.querySelector(".app-error")),
      liveRows: document.querySelectorAll(".tl-live-row").length,
      headers: document.querySelectorAll(".msg.assistant .msg-header").length,
    }));
    const detail = JSON.stringify({ blocks: state.blocks.length, stopButton: state.stopButton, sendButton: state.sendButton });
    check("刷新后恢复为 8 个轮次块（不是挤成一块）", state.blocks.length === TURN_COUNT, detail);
    check("每轮摘要只统计本轮的思考/查阅", state.blocks.length > 0
      && state.blocks.every((block) => block.summary.includes("思考 1 次") && block.summary.includes("已查阅 1 项")), JSON.stringify(state.blocks.map((b) => b.summary)));
    check("每轮旁白留在自己的块里（ROUND_N 各就各位）", state.blocks.every((block, index) => block.narration.includes(`ROUND_${index + 1} `)));
    check("运行中终止按钮仍在（没有退化成发送按钮）", state.stopButton && !state.sendButton, detail);
    check("不显示消息头", state.headers === 0, String(state.headers));
    check("没有组件错误页 / pageerror", !state.appError && pageErrors.length === 0, JSON.stringify(pageErrors));

    // 刷新后成果面板仍要能看到本轮/会话产物（用户反馈：刷新后整个会话与本轮产物都不显示）。
    await page.locator('[data-ui-id="nav-artifacts"]').click();
    await page.waitForTimeout(1800);
    const artifacts = await page.evaluate(() => {
      const body = document.querySelector(".module-artifacts-body");
      return {
        open: Boolean(body),
        text: String(body?.innerText || "").replace(/\s+/g, " ").trim(),
      };
    });
    check("刷新后成果面板显示本轮/会话产物", artifacts.open
      && /刷新验收报告\.docx/.test(artifacts.text)
      && /刷新验收数据\.xlsx/.test(artifacts.text), artifacts.text.slice(0, 260));

    await page.screenshot({ path: SHOT, fullPage: false }).catch(() => {});
    console.log(`  · 截图：${SHOT}`);
  } finally {
    await context.close().catch(() => {});
  }
} catch (error) {
  console.error(`✗ 刷新恢复测试异常：${String(error?.message || error)}`);
  failures.push("exception");
} finally {
  if (sessionId) {
    await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
  }
  await browser.close().catch(() => {});
}

if (failures.length) {
  console.error(`\n✗ 刷新恢复测试失败（${failures.length} 项）：${failures.join("；")}`);
  process.exit(1);
}
console.log("\n✓ 刷新恢复测试全部通过");
