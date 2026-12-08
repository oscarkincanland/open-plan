#!/usr/bin/env node
/**
 * 设置页竖向重构运行时测试（真实浏览器，2026-12-01-003）。
 *
 * 设计依据：docs/demos/2026-11-27-设置界面重构低保真.html Board A/B。
 * 验证的是用户真正看到的 DOM，而不是源码字符串：
 *   1) 设置窗口覆盖整个视口（含应用左栏）；
 *   2) 左侧竖向分组导航（常用 / Agent / 工作区 / 连接 / 系统）与默认「通用」页；
 *   3) 模型与推理为 master-detail：点供应商行切换右侧详情，不再出现右侧抽屉；
 *   4) Pi 内置供应商库 / 连接诊断作为右侧详情，一键体检有 4 步时间线；
 *   5) 导航搜索过滤、15 个设置页逐项可切换、无 pageerror。
 *
 * 用法：node scripts/设置页线框图测试.mjs [baseUrl]
 * 退出码：0 通过；1 断言失败；2 服务/浏览器不可达（跳过，不算通过）。
 */
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.argv[2] || process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";
const SHOT = path.join(os.tmpdir(), `oaw-settings-wireframe-${Date.now()}.png`);

const PAGE_TITLES = {
  general: "通用",
  appearance: "外观与交互",
  permission: "对话与权限",
  memory: "记忆与上下文",
  project: "项目与工作区",
  archive: "归档历史",
  network: "网络与搜索",
  basemap: "地图与底图",
  office: "Office 与运行环境",
  flags: "功能开关",
  advanced: "诊断与日志",
  about: "关于与更新",
};
const NAV_ITEMS = ["通用", "外观与交互", "模型与推理", "对话与权限", "记忆与上下文", "项目与工作区", "归档历史", "网络与搜索", "地图与底图", "Office 与运行环境", "功能开关", "诊断与日志", "关于与更新"];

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

async function reachable() {
  try {
    const response = await fetch(`${BASE}/api/agent/model-configs`, { signal: AbortSignal.timeout(5000) });
    return response.ok;
  } catch {
    return false;
  }
}

let failed = 0;
let passed = 0;
function check(name, condition, evidence = "") {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
    return;
  }
  failed += 1;
  console.log(`  ✗ ${name}${evidence ? `：${evidence}` : ""}`);
}

const chromium = loadChromium();
if (!chromium) {
  console.log("设置页线框图测试：跳过（未找到 playwright）");
  process.exit(2);
}
if (!(await reachable())) {
  console.log(`设置页线框图测试：跳过（服务不可达 ${BASE}；退出码 2 不算通过）`);
  process.exit(2);
}

let browser = null;
for (const opts of [{}, { channel: "msedge" }, { channel: "chrome" }]) {
  try { browser = await chromium.launch({ headless: true, ...opts }); break; } catch {}
}
if (!browser) {
  console.log("设置页线框图测试：跳过（浏览器启动失败）");
  process.exit(2);
}

const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(error.message));
page.on("console", (message) => { if (message.type() === "error") pageErrors.push(message.text()); });

const detailTitle = () => page.locator(".model-page-detail .model-detail-head h4").textContent().catch(() => "");

try {
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  await page.locator('[data-ui-id="nav-settings"]').first().click().catch(async () => {
    await page.getByText("设置", { exact: true }).last().click();
  });
  await page.waitForSelector('[data-ui-id="settings-window"]', { timeout: 15000 });
  await page.waitForTimeout(500);

  console.log("▶ 设置窗口");
  const shell = await page.evaluate(() => {
    const windowEl = document.querySelector('[data-ui-id="settings-window"]');
    const rect = windowEl?.getBoundingClientRect();
    const topElement = document.elementFromPoint(8, 300);
    return {
      rect: rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null,
      coversSidebar: Boolean(topElement?.closest('[data-ui-id="settings-window"]')),
      groups: [...document.querySelectorAll(".settings-nav-title")].map((el) => el.textContent.trim()),
      items: [...document.querySelectorAll(".settings-nav-item")].map((el) => el.textContent.trim()),
      title: document.querySelector(".settings-page-head h2")?.textContent?.trim() || "",
      hasHorizontalTabs: Boolean(document.querySelector(".settings-tabs")),
      hasWindowDots: Boolean(document.querySelector(".settings-window-dots")),
    };
  });
  check("设置窗口覆盖整个视口（含应用左栏）", shell.rect?.left === 0 && shell.rect?.top === 0 && shell.rect?.width === 1500, JSON.stringify(shell.rect));
  check("左侧应用目录被设置窗口盖住", shell.coversSidebar === true);
  check("竖向 5 组导航齐全", ["常用", "Agent", "工作区", "连接", "系统"].every((label) => shell.groups.includes(label)), shell.groups.join(" / "));
  check("设置页为精简后的 13 项（无纯展示页）", shell.items.length === NAV_ITEMS.length && NAV_ITEMS.every((label) => shell.items.includes(label)), shell.items.join(" / "));
  check("默认落在「通用」", shell.title === "通用", shell.title || "未渲染");
  check("背板返回键存在", (await page.locator('.settings-titlebar-back[aria-label="返回"]').count()) > 0);
  check("顶部不再有空的三个圆点", shell.hasWindowDots === false);
  check("不再渲染横向标签页", shell.hasHorizontalTabs === false);

  console.log("▶ 模型与推理 master-detail");
  await page.locator('[data-ui-id="settings-nav-providers"]').click();
  await page.waitForTimeout(700);
  const modelPage = await page.evaluate(() => ({
    title: document.querySelector(".model-page-head h3")?.textContent?.trim() || "",
    listCount: document.querySelectorAll(".model-page-nav .model-nav-item").length,
    detailTitle: document.querySelector(".model-page-detail .model-detail-head h4")?.textContent?.trim() || "",
    drawers: document.querySelectorAll(".model-detail-drawer").length,
  }));
  check("模型页标题为「模型与推理」", modelPage.title === "模型与推理", modelPage.title || "未渲染");
  check("左侧供应商列表非空", modelPage.listCount >= 2, String(modelPage.listCount));
  check("右侧默认显示供应商详情", Boolean(modelPage.detailTitle), modelPage.detailTitle || "未渲染");
  check("不再使用右侧抽屉", modelPage.drawers === 0, String(modelPage.drawers));

  const beforeTitle = await detailTitle();
  const candidates = ["DeepSeek", "MiniMax", "zjic", "Command Code", "Pi 内置供应商库"];
  let switched = false;
  let switchedTo = "";
  for (const name of candidates) {
    if (beforeTitle.includes(name)) continue;
    const item = page.locator(".model-page-nav .model-nav-item", { hasText: name }).first();
    if (!(await item.count())) continue;
    await item.click();
    await page.waitForTimeout(500);
    const afterTitle = await detailTitle();
    if (afterTitle && afterTitle !== beforeTitle) { switched = true; switchedTo = afterTitle; break; }
  }
  check("点击供应商行切换右侧详情", switched, `${beforeTitle || "空"} -> ${switchedTo || "未变化"}`);
  check("切换后仍无右侧抽屉", (await page.locator(".model-detail-drawer").count()) === 0);

  console.log("▶ Pi 内置库与连接诊断");
  await page.locator(".model-page-nav .model-nav-item", { hasText: "Pi 内置供应商库" }).first().click();
  await page.waitForTimeout(900);
  const libraryText = await page.locator(".model-page-detail").textContent().catch(() => "");
  check("Pi 内置供应商库在右侧详情展开", /供应商库/.test(libraryText) && /个供应商/.test(libraryText), libraryText.slice(0, 80));
  await page.locator(".model-page-nav .model-nav-item", { hasText: "连接诊断" }).first().click();
  await page.waitForTimeout(500);
  check("连接诊断在右侧详情展开", (await detailTitle()) === "连接诊断");
  await page.getByRole("button", { name: "一键体检" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".model-wire-timeline .model-wire-step").length >= 4, null, { timeout: 60000 });
  const steps = await page.evaluate(() => [...document.querySelectorAll(".model-wire-step")].map((el) => el.textContent.replace(/\s+/g, " ").trim()));
  check("体检时间线 4 步：DNS → 代理 → Base URL → 首个模型", steps.length >= 4 && ["DNS", "代理", "Base URL", "首个模型"].every((label, index) => steps[index]?.includes(label)), steps.join(" || "));

  console.log("▶ 设置搜索与逐页切换");
  const searchInput = page.locator('.settings-titlebar-search input');
  await searchInput.fill("代理");
  await page.waitForTimeout(300);
  const filtered = await page.evaluate(() => [...document.querySelectorAll(".settings-nav-item")].map((el) => el.textContent.trim()));
  check("搜索「代理」过滤导航项", filtered.length < NAV_ITEMS.length && filtered.some((item) => item.includes("网络与搜索")), filtered.join(" / "));
  await searchInput.fill("");
  await page.waitForTimeout(300);
  const restored = await page.locator(".settings-nav-item").count();
  check("清空搜索恢复全部设置页", restored === NAV_ITEMS.length, String(restored));

  for (const [id, title] of Object.entries(PAGE_TITLES)) {
    const button = page.locator(`[data-ui-id="settings-nav-${id}"]`);
    if (!(await button.count())) { check(`页面 ${id} 可切换`, false, "导航项缺失"); continue; }
    await button.click();
    await page.waitForTimeout(300);
    const current = await page.locator(".settings-page-head h2").textContent().catch(() => "");
    check(`页面 ${title} 可切换`, current === title, current || "未渲染");
  }

  console.log("▶ 对话模型选择器过滤");
  await page.locator('.settings-titlebar-back[aria-label="返回"]').click();
  await page.waitForTimeout(800);
  await page.locator(".model-control-trigger").first().click();
  await page.waitForTimeout(500);
  const allModelsToggle = page.locator(".model-control-pop .model-all-toggle");
  if (await allModelsToggle.count()) await allModelsToggle.click();
  await page.waitForTimeout(400);
  const chatRows = await page.evaluate(() => [...document.querySelectorAll(".model-control-pop .model-option-row")].map((el) => el.textContent.replace(/\s+/g, " ").trim()));
  check("对话模型选择器不显示不可用模型", chatRows.length > 0 && chatRows.every((text) => !text.includes("不可用")), `${chatRows.length} 行`);
  const chatIds = await page.evaluate(() => [...document.querySelectorAll(".model-control-pop .model-provider-group .model-option")]
    .map((el) => el.getAttribute("title") || "")
    .filter(Boolean));
  check("全部模型列表无重复模型 ID", chatIds.length > 0 && chatIds.length === new Set(chatIds).size, `${chatIds.length} 个`);
  await page.keyboard.press("Escape");

  console.log("▶ 运行时错误");
  check("无 pageerror / 错误边界", pageErrors.length === 0 && !(await page.getByText("组件出错，请刷新页面").count()), pageErrors.slice(0, 3).join(" | "));

  await page.screenshot({ path: SHOT });
  console.log(`\n截图：${SHOT}`);
} finally {
  await browser.close().catch(() => {});
}

console.log(`\n设置页线框图测试：${passed} 项通过 / ${failed} 项失败`);
if (failed) {
  console.error("RESULT: FAIL");
  process.exit(1);
}
console.log("RESULT: PASS");
