/**
 * 子 Agent 状态条与专家图标验收（方案 2026-12-15-005）。
 *
 * 覆盖两段：
 *   1. 纯函数 `collectSubagentStripItems`：空列表 / 最后一条是用户消息 / 无子代理 / 正常返回；
 *   2. 真实浏览器：注入 planned/start/update 两个子代理（其中一个带专家图标），断言
 *      输入框上方状态条、chip 数量、专家图标 data 属性、点击打开右侧详情、结束后自动收起。
 *
 * 用法: node scripts/子代理状态条测试.mjs
 * 依赖：服务已启动（默认 http://127.0.0.1:3002）+ playwright。
 * 退出码：0 通过 / 1 失败 / 2 服务不可达跳过。
 */
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { collectSubagentStripItems } from "../client/src/会话流/子代理概览.js";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";
const RUN_ID = "run_subagent_strip_test";
const SHOT = process.env.OAW_SUBAGENT_STRIP_SHOT || path.join(os.tmpdir(), `oaw-subagent-strip-${Date.now()}.png`);

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? `：${detail}` : ""}`);
  if (!ok) failed = 1;
};

console.log("\n▶ 状态条数据来源（纯函数）");
{
  const empty = collectSubagentStripItems([]);
  check("空列表返回空", Array.isArray(empty) && empty.length === 0);
  const assistant = { role: "assistant", blocks: [{ type: "subagent", id: "s1", role: "scout", agentName: "资料助手", agentIcon: "search", agentColor: "#123456", status: "running", activity: "读取资料" }] };
  const items = collectSubagentStripItems([{ role: "user" }, assistant]);
  check("最后一条助手消息有子代理 → 返回 1 条", items.length === 1 && items[0].id === "s1");
  check("名称/图标/状态透传", items[0].name === "资料助手" && items[0].agentIcon === "search" && items[0].agentColor === "#123456" && items[0].status === "running");
  const lastUser = collectSubagentStripItems([assistant, { role: "user" }]);
  check("最后一条是用户消息 → 返回空（不残留上一轮）", lastUser.length === 0);
  const noSubagent = collectSubagentStripItems([{ role: "assistant", blocks: [{ type: "tool", id: "t1" }] }]);
  check("最后一条助手无子代理 → 返回空", noSubagent.length === 0);
}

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

let sessionId = "";
try {
  const created = await fetch(`${BASE}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: "subagent-strip-test" }),
  }).then((r) => r.json()).catch(() => null);
  sessionId = String(created?.id || "");
  if (!sessionId) throw new Error("无法创建测试会话");

  const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, reducedMotion: "reduce" });
  await context.addInitScript(({ id }) => {
    localStorage.setItem("oaw_client_id", "subagent-strip-test");
    localStorage.setItem("oaw_thread_id", id);
  }, { id: sessionId });
  await context.route("**/api/agent/prompt", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ accepted: true, runId: RUN_ID }),
  }));
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));
  const push = (type, data = {}) => page.evaluate(({ type, data }) => {
    window.__oawChatEvents.handle({ type, data });
  }, { type, data });

  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(7000);
  await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 15000 });
  await page.locator('[data-ui-id="composer-input"]').fill("验证子 Agent 状态条");
  await page.locator(".send-btn").click();
  await page.waitForFunction(() => document.querySelectorAll(".msg.assistant").length > 0, { timeout: 8000 });
  await page.waitForTimeout(300);

  await push("turn_started", { runId: RUN_ID });
  await push("token", { runId: RUN_ID, text: "我先派两个子 Agent 并行检查材料。\n\n" });
  await push("subagent_planned", {
    childId: "sa_expert",
    runId: RUN_ID,
    role: "reviewer",
    task: "审阅报告口径",
    agentId: "agent-review",
    agentName: "文本审查助手",
    agentIcon: "search",
    agentColor: "#5c7a1f",
    budget: { timeoutMs: 0, stallTimeoutMs: 600000 },
  });
  await push("subagent_planned", { childId: "sa_scout", runId: RUN_ID, role: "scout", task: "查数据文件" });
  await push("subagent_started", {
    childId: "sa_expert",
    runId: RUN_ID,
    role: "reviewer",
    agentName: "文本审查助手",
    agentIcon: "search",
    agentColor: "#5c7a1f",
  });
  await push("subagent_start", { childId: "sa_expert", runId: RUN_ID, role: "reviewer", agentName: "文本审查助手", agentIcon: "search", agentColor: "#5c7a1f" });
  await push("subagent_update", { childId: "sa_expert", runId: RUN_ID, role: "reviewer", status: "running", activity: "正在读取资料：read" });
  await page.waitForTimeout(600);

  const strip = await page.evaluate(() => {
    const root = document.querySelector(".subagent-strip");
    const input = document.querySelector(".chat-input");
    if (!root) return { exists: false };
    return {
      exists: true,
      beforeInput: input ? Boolean(root.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING) : false,
      chips: root.querySelectorAll(".subagent-chip").length,
      head: String(root.querySelector(".subagent-strip-title")?.innerText || "").trim(),
      expertIcon: root.querySelector('[data-subagent-id="sa_expert"]')?.getAttribute("data-agent-icon") || "",
      expertName: String(root.querySelector('[data-subagent-id="sa_expert"]')?.innerText || "").replace(/\s+/g, " ").trim(),
      expertStatus: root.querySelector('[data-subagent-id="sa_expert"]')?.getAttribute("data-status") || "",
      scoutIcon: root.querySelector('[data-subagent-id="sa_scout"]')?.getAttribute("data-agent-icon") || "",
    };
  });
  check("状态条出现在输入框上方", strip.exists && strip.beforeInput, JSON.stringify(strip));
  check("两个子 Agent 各一个 chip（不再只看到一个）", strip.chips === 2, `chips=${strip.chips}`);
  check("专家 chip 带专家图标 data-agent-icon=search", strip.expertIcon === "search", strip.expertIcon);
  check("专家 chip 显示专家名", /文本审查助手/.test(strip.expertName), strip.expertName);
  check("普通 chip 不伪造专家图标", strip.scoutIcon === "", strip.scoutIcon);
  check("运行中显示进行中计数", /进行中/.test(strip.head), strip.head);

  // 点击专家 chip → 右侧完整过程（复用现有子代理详情面板）。
  await page.locator('[data-subagent-id="sa_expert"]').click();
  await page.waitForSelector(".preview-subagent-panel", { timeout: 8000 });
  const detail = await page.evaluate(() => String(document.querySelector(".preview-subagent-panel")?.innerText || "").replace(/\s+/g, " ").trim());
  check("点击 chip 打开右侧子代理详情", /文本审查助手/.test(detail) && /子 Agent/.test(detail), detail.slice(0, 120));

  await push("subagent_end", { childId: "sa_expert", runId: RUN_ID, status: "completed", summary: "审阅完成" });
  await push("subagent_end", { childId: "sa_scout", runId: RUN_ID, status: "completed", summary: "数据文件已核对" });
  await push("run_finished", { runId: RUN_ID, status: "completed", finalText: "两个子 Agent 均已返回。" });
  await page.waitForTimeout(1200);
  const collapsed = await page.evaluate(() => {
    const root = document.querySelector(".subagent-strip");
    return {
      head: String(root?.querySelector(".subagent-strip-title")?.innerText || "").trim(),
      listVisible: Boolean(root?.querySelector(".subagent-strip-list")),
    };
  });
  check("全部结束后自动收起为一行", !collapsed.listVisible && /全部结束/.test(collapsed.head), JSON.stringify(collapsed));
  check("无 pageerror", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));

  await page.screenshot({ path: SHOT });
  console.log(`  [截图] ${SHOT}`);
} catch (error) {
  console.error(`  ✗ 验收失败：${String(error?.message || error)}`);
  failed = 1;
} finally {
  try { await browser?.close(); } catch {}
  if (sessionId) {
    try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
  }
}

console.log(failed ? "\n子代理状态条测试：存在失败" : "\n子代理状态条测试：全部通过");
process.exitCode = failed ? 1 : 0;
