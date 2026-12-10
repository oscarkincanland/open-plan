#!/usr/bin/env node
/**
 * 地图模块窄窗口布局回归（L3，真实浏览器）。
 *
 * 背景（方案 2026-12-08-001）：606px 下地图中栏被固定对话栏 + 左栏挤到 0，
 * 顶栏换行溢出后被图层栏覆盖，数据/视图/导出/返回点不到。本脚本验证：
 *   A 缩放场景：1440 → 1024/900/768/606，中栏有宽度、画布不横向溢出、
 *     顶栏高 ≤78 且末行按钮在 .mp-body 之上、按钮 elementFromPoint 命中自身；
 *   B 窄屏首开：606 新开页面，对话栏默认隐藏；从视图菜单打开后为顶栏下方浮层。
 *
 * 前置：服务已运行（默认 http://127.0.0.1:3002）、已 npm run build、至少 1 个地图项目。
 * 用法：node scripts/地图窄窗口布局测试.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OAW_BASE || "http://127.0.0.1:3002";
const SHOT_DIR = path.join(os.tmpdir(), "oaw-map-narrow");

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
  return null;
}

const chromium = loadChromium();
if (!chromium) {
  console.error("未找到 playwright：请先安装 playwright（或在本机任意项目安装后重跑）");
  process.exit(1);
}

const projects = await fetch(`${BASE}/api/map/projects`).then((r) => r.json()).catch(() => null);
const projectList = Array.isArray(projects?.projects) ? projects.projects : [];
if (!projectList.length) {
  console.error("前置不满足：/api/map/projects 为空，请先创建一个地图项目");
  process.exit(2);
}

let browser;
for (const opts of [{}, { channel: "msedge" }, { channel: "chrome" }]) {
  try { browser = await chromium.launch({ headless: true, ...opts }); break; } catch {}
}
if (!browser) {
  console.error("无法启动浏览器：请确认已安装 chromium / Edge / Chrome");
  process.exit(1);
}

fs.mkdirSync(SHOT_DIR, { recursive: true });
const pageErrors = [];
let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed += 1; console.error(`  ✗ ${name}: ${error.message}`); }
}

function bindErrors(page) {
  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));
}

async function waitAppReady(page) {
  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
  // 启动页会盖住侧栏，先等它消失；再等 UI 恢复落定（恢复 effect 末尾会清模块状态）。
  await page.waitForFunction(() => !document.querySelector("#oaw-boot"), { timeout: 20000 }).catch(() => {});
  await page.waitForSelector(".app.sidebar-expanded, .app.sidebar-collapsed", { timeout: 20000 });
  await page.waitForFunction(() => document.body.innerText.includes("最近会话"), { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(600);
}

async function openMapViaSidebar(page) {
  if (await page.locator(".app.sidebar-collapsed").count()) {
    const toggle = page.locator('[data-ui-id="sidebar-toggle"]').first();
    if (await toggle.count()) await toggle.click({ timeout: 10000 }).catch(() => {});
  }
  await page.waitForFunction(
    () => [...document.querySelectorAll("button")].some((btn) => (btn.textContent || "").trim() === "能力"),
    { timeout: 20000 },
  );
  await page.locator("button", { hasText: "能力" }).first().click({ timeout: 15000 });
  await page.waitForSelector(".sidebar-capabilities", { timeout: 15000 });
  const mapBtn = page.locator(".sidebar-capabilities button", { hasText: "地图" }).first();
  if (!(await mapBtn.count())) throw new Error("未找到侧栏「能力 → 地图」入口");
  await mapBtn.click({ timeout: 15000 });
}

async function openMapViaPalette(page) {
  const searchBtn = page.locator('button[aria-label*="搜索"]').first();
  if (!(await searchBtn.count())) throw new Error("未找到命令面板入口");
  await searchBtn.click({ timeout: 15000 });
  await page.waitForSelector(".cmd-input", { timeout: 15000 });
  // 不输入关键词：地图项目名通常不含「地图」，过滤会把地图分组筛空。
  const item = page.locator('.cmd-group[aria-label="地图"] .cmd-item').first();
  await item.waitFor({ state: "visible", timeout: 20000 });
  await item.click({ timeout: 15000 });
}

async function openMap(page) {
  await waitAppReady(page);
  const width = page.viewportSize()?.width || 1440;
  // 窄屏侧栏是抽屉，入口按钮可能在视口外；改用命令面板的「地图」分组（同一 onMap 入口）。
  if (width <= 768) await openMapViaPalette(page);
  else await openMapViaSidebar(page);
  await page.waitForSelector(".mp-topbar", { timeout: 30000 });
  await page.waitForSelector(".mp-center", { timeout: 15000 });
  await page.waitForTimeout(700);
}

function measure(page) {
  return page.evaluate(() => {
    const q = (selector) => document.querySelector(selector);
    const rect = (el) => {
      if (!el) return null;
      const box = el.getBoundingClientRect();
      return { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height), top: Math.round(box.top), bottom: Math.round(box.bottom) };
    };
    const topbar = q(".mp-topbar");
    const body = q(".mp-body");
    const keys = ["数据", "视图", "导出", "返回"].map((text) => {
      const btn = topbar ? [...topbar.querySelectorAll("button")].find((item) => (item.textContent || "").trim().startsWith(text)) : null;
      if (!btn) return { text, missing: true };
      const box = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return { text, ...rect(btn), ok: hit === btn || btn.contains(hit) };
    });
    const viewer = q(".mp-center .map-viewer");
    const chart = q(".center-chat-slot.map-mode");
    return {
      win: { w: innerWidth, h: innerHeight },
      center: rect(q(".mp-center")),
      topbar: rect(topbar),
      body: rect(body),
      viewer: viewer ? { clientW: viewer.clientWidth, scrollW: viewer.scrollWidth } : null,
      chat: rect(chart),
      chatHidden: Boolean(q(".center-chat-slot.map-mode.map-chat-hidden")),
      keys,
    };
  });
}

async function assertLayout(page, label, screenshot) {
  const data = await measure(page);
  if (screenshot) await page.screenshot({ path: path.join(SHOT_DIR, screenshot) }).catch(() => {});
  check(`${label} 中栏宽度 > 0`, () => assert.ok((data.center?.w || 0) > 0, `实际 ${data.center?.w}`));
  check(`${label} 画布不横向溢出`, () => assert.ok(data.viewer && data.viewer.scrollW <= data.viewer.clientW + 1, `scrollW=${data.viewer?.scrollW} clientW=${data.viewer?.clientW}`));
  check(`${label} 顶栏高 ≤ 78px`, () => assert.ok((data.topbar?.h || 999) <= 79, `实际 ${data.topbar?.h}`));
  for (const key of data.keys) {
    check(`${label} ${key.text} 可点且在主体之上`, () => {
      assert.ok(!key.missing, "按钮不存在");
      assert.ok(key.ok, `elementFromPoint 未命中按钮（命中 ${key.hit}）`);
      assert.ok(key.bottom <= (data.body?.top || 0) + 1, `按钮 bottom=${key.bottom} 越过 .mp-body.top=${data.body?.top}`);
    });
  }
  return data;
}

try {
  console.log("\n▶ A 缩放场景（1440 → 1024/900/768/606）");
  const contextA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pageA = await contextA.newPage();
  bindErrors(pageA);
  await pageA.addInitScript(() => localStorage.setItem("oaw_ui_state_v1", JSON.stringify({ sidebarOpen: true })));
  await openMap(pageA);
  await assertLayout(pageA, "1440x900", "a-1440x900.png");
  for (const [width, height] of [[1024, 768], [900, 700], [768, 700], [606, 648]]) {
    await pageA.setViewportSize({ width, height });
    await pageA.waitForTimeout(700);
    await assertLayout(pageA, `${width}x${height}`, `a-${width}x${height}.png`);
  }
  await contextA.close();

  console.log("\n▶ B 窄屏首开（606×648）");
  const contextB = await browser.newContext({ viewport: { width: 606, height: 648 } });
  const pageB = await contextB.newPage();
  bindErrors(pageB);
  await pageB.addInitScript(() => localStorage.setItem("oaw_ui_state_v1", JSON.stringify({ sidebarOpen: true })));
  await openMap(pageB);
  const first = await assertLayout(pageB, "606x648 首开", "b-606x648.png");
  check("606 首开对话栏默认隐藏", () => assert.equal(first.chatHidden, true, "应带 map-chat-hidden"));
  check("606 首开中栏宽度 > 0", () => assert.ok((first.center?.w || 0) > 0, `实际 ${first.center?.w}`));

  const viewBtn = pageB.locator(".mp-topbar button", { hasText: "视图" }).first();
  await viewBtn.click({ timeout: 10000 });
  const showChat = pageB.locator(".mp-analysis-menu button", { hasText: "显示 Agent 对话" }).first();
  await showChat.click({ timeout: 10000 });
  await pageB.waitForTimeout(500);
  const opened = await measure(pageB);
  check("606 打开对话后浮层可见", () => assert.ok(opened.chat && !opened.chatHidden, "浮层未出现"));
  check("606 对话浮层在顶栏下方", () => assert.ok((opened.chat?.top || 0) >= 78, `top=${opened.chat?.top}`));
  await pageB.screenshot({ path: path.join(SHOT_DIR, "b-606-chat-open.png") }).catch(() => {});

  await viewBtn.click({ timeout: 10000 });
  const hideChat = pageB.locator(".mp-analysis-menu button", { hasText: "隐藏 Agent 对话" }).first();
  await hideChat.click({ timeout: 10000 });
  await pageB.waitForTimeout(400);
  const closed = await measure(pageB);
  check("606 关闭对话后恢复隐藏", () => assert.equal(closed.chatHidden, true, "应重新带 map-chat-hidden"));
  await contextB.close();
} catch (error) {
  failed += 1;
  console.error(`  ✗ 场景执行失败: ${error?.message || error}`);
}

await browser.close();

if (pageErrors.length) {
  failed += 1;
  console.error("\npageerror:");
  for (const message of pageErrors.slice(0, 5)) console.error("  " + message);
}

console.log(`\n截图目录：${SHOT_DIR}`);
console.log(failed ? `地图窄窗口布局测试：失败（${failed} 项）` : "地图窄窗口布局测试：通过");
process.exit(failed ? 1 : 0);
