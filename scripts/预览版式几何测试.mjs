#!/usr/bin/env node
/**
 * 文档预览版式几何测试（2026-12-13，方案 2026-12-13-002）。
 *
 * 真实浏览器验收四件事：
 *   1) Markdown 阅读列在宽画布水平居中；
 *   2) Markdown 目录在窄画布默认收起、不压正文；
 *   3) Word 默认状态无横向溢出（适应宽度按 host 视觉宽度 + wrapper 实际宽度计算）；
 *   4) 画布最大化后 Word 自动重新适配，页面变大且仍不溢出。
 * 另验证暗/亮主题的桌布/纸张走设计令牌（不再是写死 gray）。
 *
 * 用法：node scripts/预览版式几何测试.mjs
 * 依赖：服务已启动（默认 http://127.0.0.1:3002）+ playwright（与 test:ui-smoke 同源）。
 * 退出码：0 通过；1 断言失败/依赖缺失；2 服务不可达。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";
const WORKSPACE = process.env.OAW_TEST_WORKSPACE || path.join(ROOT, "office-workspace");
const CLIENT_ID = "preview-layout-test";
const MD_FILE = "_test-preview-layout.md";
const DOCX_FILE = "_test-preview-layout.docx";
const STAMP = Date.now().toString(36);
const LABEL = `preview-layout-${STAMP}`;
const VIEWPORT = { width: 1800, height: 1000 };

function loadChromium() {
  const candidates = [
    path.join(ROOT, "node_modules"),
    path.join(ROOT, "client", "node_modules"),
    path.join(ROOT, "..", "pi-web", "node_modules"),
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

async function createSession(label) {
  const result = await fetch(`${BASE}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: WORKSPACE, label }),
  }).then((r) => r.json());
  if (!result?.id) throw new Error(`创建会话失败：${JSON.stringify(result).slice(0, 200)}`);
  return { sessionId: String(result.id), threadId: String(result.id) };
}

const startedAt = new Date(Date.now() - 3 * 60_000).toISOString();
const run = {
  id: "run_preview_layout",
  status: "completed",
  mode: "agent",
  model: "",
  clientId: CLIENT_ID,
  task: { goal: "预览版式几何验收", title: "预览版式几何验收" },
  summary: "",
  finalText: "",
  sessionId: "",
  threadId: "",
  cwd: WORKSPACE,
  startedAt,
  finishedAt: new Date(Date.now() - 60_000).toISOString(),
  durationMs: 120000,
  artifacts: [
    { path: MD_FILE, relativePath: MD_FILE, size: 256, changeType: "created", status: "created", source: "agent", deliverable: true, confirmed: true },
    { path: DOCX_FILE, relativePath: DOCX_FILE, size: 1024, changeType: "created", status: "created", source: "agent", deliverable: true, confirmed: true },
  ],
  progress: null,
  actions: {},
};

const entries = () => [
  { type: "message", id: "layout-user", timestamp: startedAt, message: { role: "user", content: [{ type: "text", text: "打开预览版式验收文件" }] } },
  {
    type: "message",
    id: "layout-assistant",
    timestamp: new Date(Date.parse(startedAt) + 20_000).toISOString(),
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "准备两个预览文件。" },
        { type: "text", text: `[打开 MD](${MD_FILE}) 和 [打开 Word](${DOCX_FILE}) 用于版式验收。` },
      ],
    },
  },
];

let session = null;
const createdFiles = [];
try {
  fs.mkdirSync(WORKSPACE, { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, MD_FILE), [
    "# 预览版式测试",
    "",
    "## 第一节",
    "",
    "这是 Markdown 阅读列居中的验收段落。",
    "",
    "## 第二节",
    "",
    "这是目录默认收起的验收段落。",
    "",
    "## 第三节",
    "",
    "这是最大化画布后重新测量的验收段落。",
    "",
  ].join("\n"));
  createdFiles.push(path.join(WORKSPACE, MD_FILE));

  const { buildDocxFromBlocks } = await import(pathToFileURL(path.join(ROOT, "server/文档引擎.mjs")).href);
  await buildDocxFromBlocks(path.join(WORKSPACE, DOCX_FILE), [
    { type: "heading", level: 1, text: "预览版式测试" },
    { type: "paragraph", text: "这是 Word 预览适应宽度的验收段落。" },
    { type: "heading", level: 2, text: "第一节" },
    { type: "paragraph", text: "窄栏首次打开时目录应默认收起。" },
    { type: "heading", level: 2, text: "第二节" },
    { type: "paragraph", text: "最大化画布后页面应重新适配。" },
  ]);
  createdFiles.push(path.join(WORKSPACE, DOCX_FILE));

  session = await createSession(LABEL);
  run.sessionId = session.sessionId;
  run.threadId = session.threadId;

  const context = await browser.newContext({ viewport: VIEWPORT, reducedMotion: "reduce" });
  await context.addInitScript(({ client, workspace }) => {
    localStorage.setItem("oaw_client_id", client);
    localStorage.setItem("oaw_ui_state_v1", JSON.stringify({ workspace }));
  }, { client: CLIENT_ID, workspace: WORKSPACE });

  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));

  await context.route(`**/api/sessions/${session.sessionId}*`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ entries: entries(), tree: [], leafId: "layout-assistant", info: { id: session.sessionId, historyTotal: 2, historyStart: 0, historyEnd: 2, historyHasMore: false, historyPageSize: 20 } }),
  }));
  await context.route("**/api/runs?*", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ runs: [run] }),
  }));
  await context.route(`**/api/runs/${run.id}*`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ run }),
  }));
  await context.route("**/api/agent/resume", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ok: true, resumed: true }),
  }));
  await context.route("**/api/agent/events*", (route) => route.fulfill({
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    body: `data: ${JSON.stringify({ type: "connected", data: { streamId: "stream_preview_layout", cursor: 0, model: "" } })}\n\n`,
  }));
  // 批注查询会拉起 OfficeCLI：本测试只验收版式，统一返回空批注。
  await context.route("**/comments*", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ comments: [] }),
  }));

  const tabTitles = () => page.evaluate(() => [...document.querySelectorAll(".canvas-tab-title")].map((node) => String(node.textContent || "").trim()));
  const waitTab = async (name, timeout = 15000) => {
    await page.waitForFunction((target) => [...document.querySelectorAll(".canvas-tab-title")].some((node) => String(node.textContent || "").includes(target)), name, { timeout });
  };
  const clickTab = async (name) => {
    await page.locator(".canvas-tab-title", { hasText: name }).first().click();
    await page.waitForTimeout(400);
  };

  try {
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 20000 });
    await page.waitForTimeout(4000);

    await page.locator(".marquee-text", { hasText: LABEL }).first().click();
    await page.getByText("打开 MD").waitFor({ timeout: 15000 });

    // 先打开两个文件（默认画布宽度），再统一测量。
    await page.getByText("打开 MD").click();
    await waitTab(MD_FILE);
    await page.getByText("打开 Word").click();
    await waitTab(DOCX_FILE);
    await page.waitForFunction(() => Boolean(document.querySelector("section.oaw-docx")), { timeout: 30000 });
    await page.waitForTimeout(800);

    // ── 用例 1：Word 默认无横向溢出 + 目录一次性收起 ─────────────────────
    const wordDefault = await page.evaluate(() => {
      const host = document.querySelector(".oaw-docx-host");
      const wrapper = host?.querySelector(".oaw-docx-wrapper");
      return {
        outlineButton: Boolean(document.querySelector('button[aria-label="目录导航"]')),
        outlineOpen: Boolean(document.querySelector(".oaw-docx-outline")),
        overflow: host ? host.scrollWidth - host.clientWidth : null,
        wrapperWidth: wrapper ? wrapper.getBoundingClientRect().width : null,
      };
    });
    check("Word 大纲已解析（目录按钮存在）", wordDefault.outlineButton, JSON.stringify(wordDefault));
    check("窄栏首次打开目录默认收起", wordDefault.outlineButton && !wordDefault.outlineOpen, JSON.stringify(wordDefault));
    check("Word 默认状态无横向溢出", wordDefault.overflow !== null && wordDefault.overflow <= 1, `scrollWidth-clientWidth=${wordDefault.overflow}`);
    const wrapperWidthBefore = wordDefault.wrapperWidth || 0;

    // ── 用例 2：Markdown 目录默认收起且不压正文 ──────────────────────────
    await clickTab(MD_FILE);
    await page.waitForFunction(() => Boolean(document.querySelector(".mdview .markdown-body")), { timeout: 15000 });
    const tocDefault = await page.evaluate(() => {
      const toc = document.querySelector(".md-toc-panel");
      const body = document.querySelector(".mdview .markdown-body");
      return {
        open: Boolean(toc?.classList.contains("open")),
        tocRight: toc ? toc.getBoundingClientRect().right : null,
        bodyLeft: body ? body.getBoundingClientRect().left : null,
      };
    });
    check("Markdown 目录窄栏默认收起", tocDefault.open === false, JSON.stringify(tocDefault));
    check("收起竖条不压正文", tocDefault.tocRight !== null && tocDefault.bodyLeft !== null && tocDefault.tocRight <= tocDefault.bodyLeft + 1, JSON.stringify(tocDefault));

    // ── 用例 3：最大化后 Markdown 阅读列居中 ────────────────────────────
    await page.locator('[data-ui-id="canvas-maximize"]').click();
    await page.waitForFunction(() => document.querySelector(".app")?.classList.contains("canvas-maximized"), { timeout: 5000 });
    await page.waitForTimeout(600);
    const mdCenter = await page.evaluate(() => {
      const view = document.querySelector(".mdview");
      const body = document.querySelector(".mdview .markdown-body");
      if (!view || !body) return null;
      const cs = getComputedStyle(view);
      const padL = parseFloat(cs.paddingLeft) || 0;
      const padR = parseFloat(cs.paddingRight) || 0;
      const vr = view.getBoundingClientRect();
      const br = body.getBoundingClientRect();
      const contentWidth = view.clientWidth - padL - padR;
      const contentLeft = vr.left + padL;
      const leftGap = br.left - contentLeft;
      const rightGap = contentWidth - leftGap - br.width;
      return { contentWidth, bodyWidth: br.width, leftGap, rightGap };
    });
    check("最大化后 Markdown 容器足够宽（前置条件）", Boolean(mdCenter) && mdCenter.contentWidth > 840, JSON.stringify(mdCenter));
    check("Markdown 阅读列水平居中（左右留白差 ≤ 2px）", Boolean(mdCenter) && Math.abs(mdCenter.leftGap - mdCenter.rightGap) <= 2, JSON.stringify(mdCenter));

    // ── 用例 4：最大化后 Word 自动重新适配 ──────────────────────────────
    await clickTab(DOCX_FILE);
    await page.waitForFunction(() => Boolean(document.querySelector("section.oaw-docx")), { timeout: 20000 });
    await page.waitForTimeout(900);
    const wordMax = await page.evaluate(() => {
      const host = document.querySelector(".oaw-docx-host");
      const wrapper = host?.querySelector(".oaw-docx-wrapper");
      return {
        overflow: host ? host.scrollWidth - host.clientWidth : null,
        wrapperWidth: wrapper ? wrapper.getBoundingClientRect().width : null,
      };
    });
    check("最大化后 Word 页面变大（自动重适配）", Boolean(wordMax.wrapperWidth) && wordMax.wrapperWidth > wrapperWidthBefore + 2, `before=${wrapperWidthBefore}, after=${wordMax.wrapperWidth}`);
    check("最大化后 Word 仍无横向溢出", wordMax.overflow !== null && wordMax.overflow <= 1, `scrollWidth-clientWidth=${wordMax.overflow}`);

    // ── 用例 4b：宽画布首次挂载时 MD 目录展开 ────────────────────────────
    await clickTab(MD_FILE);
    await page.waitForFunction(() => Boolean(document.querySelector(".mdview .markdown-body")), { timeout: 15000 });
    const tocWide = await page.evaluate(() => Boolean(document.querySelector(".md-toc-panel")?.classList.contains("open")));
    check("宽画布首次挂载时目录展开", tocWide === true, String(tocWide));

    // ── 用例 5：暗/亮主题桌布与纸张走令牌 ────────────────────────────────
    await clickTab(DOCX_FILE);
    await page.waitForFunction(() => Boolean(document.querySelector("section.oaw-docx")), { timeout: 20000 });
    await page.waitForTimeout(400);
    const themeGeom = () => page.evaluate(() => {
      const wrapper = document.querySelector(".oaw-docx-wrapper");
      const section = document.querySelector("section.oaw-docx");
      return {
        theme: document.documentElement.dataset.theme || "",
        desk: wrapper ? getComputedStyle(wrapper).backgroundColor : "",
        paper: section ? getComputedStyle(section).backgroundColor : "",
      };
    });
    const darkTheme = await themeGeom();
    check("暗色桌布不是写死 gray", darkTheme.desk !== "rgb(128, 128, 128)", JSON.stringify(darkTheme));
    check("暗色纸张为白色", darkTheme.paper === "rgb(255, 255, 255)", JSON.stringify(darkTheme));
    await page.locator('button[aria-label="切换到亮色主题"]').click();
    await page.waitForTimeout(500);
    const lightTheme = await themeGeom();
    check("亮色桌布不是写死 gray", lightTheme.desk !== "rgb(128, 128, 128)", JSON.stringify(lightTheme));
    check("亮色纸张为白色", lightTheme.paper === "rgb(255, 255, 255)", JSON.stringify(lightTheme));

    check("无 pageerror", pageErrors.length === 0, JSON.stringify(pageErrors));
  } finally {
    await context.close().catch(() => {});
  }
} catch (error) {
  console.error(`✗ 预览版式几何测试异常：${String(error?.message || error)}`);
  failures.push("exception");
} finally {
  for (const file of createdFiles) {
    try { fs.unlinkSync(file); } catch {}
  }
  if (session?.sessionId) {
    await fetch(`${BASE}/api/sessions/${encodeURIComponent(session.sessionId)}`, { method: "DELETE" }).catch(() => {});
  }
  await browser.close().catch(() => {});
}

if (failures.length) {
  console.error(`\n✗ 预览版式几何测试失败（${failures.length} 项）：${failures.join("；")}`);
  process.exit(1);
}
console.log("\n✓ 预览版式几何测试全部通过");
