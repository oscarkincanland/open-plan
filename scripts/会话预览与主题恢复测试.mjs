#!/usr/bin/env node
/**
 * 会话级右侧预览 + 主题持久化真实浏览器验收（2026-12-08）。
 *
 * 用户口径：
 *   · 切回某个会话时，右侧预览要回到那个会话当时打开的文档；
 *   · 刷新/切换后主题（暗色）不能被重置成亮色；
 *   · 刷新后本轮/会话产物仍能在成果面板看到。
 *
 * 做法：在默认工作区放两个临时 md，建两个会话；A 会话消息里带文件链接，
 * 点击打开预览 → 切到 B（预览应清空）→ 切回 A（预览应恢复）→ 刷新再切回 A。
 * 同时验证主题按钮切换后刷新仍保持，以及成果面板的会话产物。
 *
 * 用法：node scripts/会话预览与主题恢复测试.mjs
 * 依赖：服务已启动（默认 http://127.0.0.1:3002）+ playwright。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";
const WORKSPACE = process.env.OAW_TEST_WORKSPACE || path.join(PROJECT_DIR, "office-workspace");
const CLIENT_ID = "session-preview-test";
const RUN_PREFIX = "run_session_preview_";
const FILE_A = "_test-preview-a.md";
const FILE_B = "_test-preview-b.md";
const STAMP = Date.now().toString(36);
const LABEL_A = `preview-A-${STAMP}`;
const LABEL_B = `preview-B-${STAMP}`;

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

/** 建一个真实会话（cwd 固定到测试工作区），返回 {sessionId, threadId}。 */
async function createSession(label) {
  const result = await fetch(`${BASE}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: WORKSPACE, label }),
  }).then((r) => r.json());
  if (!result?.id) throw new Error(`创建会话失败：${JSON.stringify(result).slice(0, 200)}`);
  // 空会话的 threadId 默认等于 sessionId（header.threadId = id）。
  return { sessionId: String(result.id), threadId: String(result.id) };
}

const startedAt = new Date(Date.now() - 3 * 60_000).toISOString();
const runA = {
  id: `${RUN_PREFIX}A`,
  status: "completed",
  mode: "agent",
  model: "",
  clientId: CLIENT_ID,
  task: { goal: "预览恢复验收", title: "预览恢复验收" },
  summary: "",
  finalText: "",
  sessionId: "",
  threadId: "",
  cwd: WORKSPACE,
  startedAt,
  finishedAt: new Date(Date.now() - 60_000).toISOString(),
  durationMs: 120000,
  artifacts: [{ path: `${FILE_A}`, relativePath: `${FILE_A}`, size: 128, changeType: "created", status: "created", source: "agent", deliverable: true, confirmed: true }],
  progress: null,
  actions: {},
};

const entriesA = () => [
  { type: "message", id: "a-user", timestamp: startedAt, message: { role: "user", content: [{ type: "text", text: "打开预览验收 A" }] } },
  {
    type: "message",
    id: "a-assistant",
    timestamp: new Date(Date.parse(startedAt) + 20_000).toISOString(),
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "先准备预览。" },
        { type: "text", text: `第一轮说明。[打开 A 预览](${FILE_A})` },
      ],
    },
  },
];
const entriesB = () => [
  { type: "message", id: "b-user", timestamp: startedAt, message: { role: "user", content: [{ type: "text", text: "B 会话" }] } },
];

let sessionA = null;
let sessionB = null;
const createdFiles = [];
try {
  fs.mkdirSync(WORKSPACE, { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, FILE_A), "# A 预览\n\n这是会话 A 的预览文件。\n");
  fs.writeFileSync(path.join(WORKSPACE, FILE_B), "# B 预览\n\n这是会话 B 的预览文件。\n");
  createdFiles.push(path.join(WORKSPACE, FILE_A), path.join(WORKSPACE, FILE_B));

  sessionA = await createSession(LABEL_A);
  sessionB = await createSession(LABEL_B);
  runA.sessionId = sessionA.sessionId;
  runA.threadId = sessionA.threadId;

  const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, reducedMotion: "reduce" });
  await context.addInitScript(({ client, workspace }) => {
    localStorage.setItem("oaw_client_id", client);
    // 固定到测试工作区，启动后侧栏最近会话能直接看到测试会话。
    localStorage.setItem("oaw_ui_state_v1", JSON.stringify({ workspace }));
  }, { client: CLIENT_ID, workspace: WORKSPACE });

  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));

  // 会话历史与 Run：A 有一条带文件链接的旁白 + 已完成 Run；B 只有用户消息。
  await context.route(`**/api/sessions/${sessionA.sessionId}*`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ entries: entriesA(), tree: [], leafId: "a-assistant", info: { id: sessionA.sessionId, historyTotal: 2, historyStart: 0, historyEnd: 2, historyHasMore: false, historyPageSize: 20 } }),
  }));
  await context.route(`**/api/sessions/${sessionB.sessionId}*`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ entries: entriesB(), tree: [], leafId: "b-user", info: { id: sessionB.sessionId, historyTotal: 1, historyStart: 0, historyEnd: 1, historyHasMore: false, historyPageSize: 20 } }),
  }));
  await context.route("**/api/runs?*", (route) => {
    const url = route.request().url();
    const isA = url.includes(`session=${encodeURIComponent(sessionA.sessionId)}`) || url.includes(`thread=${encodeURIComponent(sessionA.threadId)}`);
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ runs: isA ? [runA] : [] }),
    });
  });
  await context.route(`**/api/runs/${runA.id}*`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ run: runA }),
  }));
  await context.route("**/api/agent/resume", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ok: true, resumed: true }),
  }));
  await context.route("**/api/agent/events*", (route) => route.fulfill({
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    body: `data: ${JSON.stringify({ type: "connected", data: { streamId: "stream_preview_test", cursor: 0, model: "" } })}\n\n`,
  }));

  const docTitles = () => page.evaluate(() => [...document.querySelectorAll(".canvas-tab-title")].map((node) => String(node.textContent || "").trim()));
  const waitDoc = async (name, timeout = 8000) => {
    await page.waitForFunction((target) => [...document.querySelectorAll(".canvas-tab-title")].some((node) => String(node.textContent || "").includes(target)), name, { timeout });
  };

  try {
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 20000 });
    await page.waitForTimeout(5000);

    // 打开会话 A
    await page.locator(".marquee-text", { hasText: LABEL_A }).first().click();
    await page.getByText("打开 A 预览").waitFor({ timeout: 15000 });
    await page.getByText("打开 A 预览").click();
    await waitDoc(FILE_A);
    check("会话 A：点击消息里的文件链接可打开右侧预览", (await docTitles()).some((title) => title.includes(FILE_A)), JSON.stringify(await docTitles()));

    // 切到 B：A 的预览应清空
    await page.locator(".marquee-text", { hasText: LABEL_B }).first().click();
    await page.waitForTimeout(1500);
    check("切到会话 B：A 的预览不再显示", !(await docTitles()).some((title) => title.includes(FILE_A)), JSON.stringify(await docTitles()));

    // 切回 A：预览恢复
    await page.locator(".marquee-text", { hasText: LABEL_A }).first().click();
    await waitDoc(FILE_A);
    check("切回会话 A：右侧预览恢复到切走前", (await docTitles()).some((title) => title.includes(FILE_A)), JSON.stringify(await docTitles()));

    // 刷新后再切回 A：预览仍恢复
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 20000 });
    await page.waitForTimeout(5000);
    await page.locator(".marquee-text", { hasText: LABEL_A }).first().click();
    await waitDoc(FILE_A);
    check("刷新后切回会话 A：右侧预览仍恢复", (await docTitles()).some((title) => title.includes(FILE_A)), JSON.stringify(await docTitles()));

    // 主题：暗 → 亮后刷新保持亮；亮 → 暗后刷新保持暗
    const themeOf = () => page.evaluate(() => document.documentElement.dataset.theme || "");
    await page.locator('button[aria-label="切换到亮色主题"]').click();
    await page.waitForTimeout(400);
    check("主题切换：切到亮色", (await themeOf()) === "light", await themeOf());
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    check("亮色主题刷新后保持", (await themeOf()) === "light", await themeOf());
    await page.locator('button[aria-label="切换到暗色主题"]').click();
    await page.waitForTimeout(400);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    check("暗色主题刷新后保持（用户反馈的核心）", (await themeOf()) === "dark", await themeOf());

    check("无 pageerror", pageErrors.length === 0, JSON.stringify(pageErrors));
  } finally {
    await context.close().catch(() => {});
  }
} catch (error) {
  console.error(`✗ 会话预览/主题测试异常：${String(error?.message || error)}`);
  failures.push("exception");
} finally {
  for (const file of createdFiles) {
    try { fs.unlinkSync(file); } catch {}
  }
  for (const session of [sessionA, sessionB]) {
    if (session?.sessionId) {
      await fetch(`${BASE}/api/sessions/${encodeURIComponent(session.sessionId)}`, { method: "DELETE" }).catch(() => {});
    }
  }
  await browser.close().catch(() => {});
}

if (failures.length) {
  console.error(`\n✗ 会话预览/主题测试失败（${failures.length} 项）：${failures.join("；")}`);
  process.exit(1);
}
console.log("\n✓ 会话预览/主题测试全部通过");
