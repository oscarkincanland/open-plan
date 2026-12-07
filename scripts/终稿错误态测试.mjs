#!/usr/bin/env node
/**
 * 终稿错误态（A2-lite）真实浏览器回归：
 *   1. `agent_error → assistant_final`：复用错误气泡，不出现第二个终稿气泡，不显示生成失败；
 *   2. `assistant_final → agent_error`：终稿已交付，收尾错误不回红；
 *   3. 无终稿的 `agent_error → run_finished failed`：仍显示失败（真实失败不隐藏）。
 *
 * 每个场景使用全新空会话 + 全新页面，避免场景间 runId/ref 串扰；通过
 * `window.__oawChatEvents.handle` 在真实 ChatPanel 事件路径上注入。
 *
 * 用法: node scripts/终稿错误态测试.mjs
 * 依赖：服务已启动（http://127.0.0.1:3002）+ playwright（与 test:ui-smoke 同源）。
 */
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";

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

const chromium = loadChromium();

try {
  const probe = await fetch(`${BASE}/api/status`).then((r) => r.json());
  if (!probe?.ok) throw new Error("status 非 ok");
} catch (error) {
  console.error(`[跳过] 服务不可达（${BASE}）：${String(error?.message || error)}`);
  console.error("请先 npm start，再运行 node scripts/终稿错误态测试.mjs");
  process.exit(2);
}

async function createSession(label) {
  const created = await fetch(`${BASE}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label }),
  }).then((r) => r.json()).catch(() => null);
  return String(created?.id || "");
}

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

let exitCode = 0;
try {
  /**
   * 每个场景：新建会话 → 新页面（localStorage 指向该会话）→ 注入事件 → 读 DOM → 清理。
   */
  async function runScenario({ name, events, finishEvent, marker, during, after }) {
    const sessionId = await createSession(name);
    if (!sessionId) throw new Error(`${name}: 无法创建测试会话`);
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
    await context.addInitScript(({ id }) => {
      localStorage.setItem("oaw_client_id", "terminal-error-test");
      localStorage.setItem("oaw_thread_id", id);
    }, { id: sessionId });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));
    const readState = () => page.evaluate((text) => {
      const messages = [...document.querySelectorAll(".msg.assistant")].filter((node) => (node.textContent || "").includes(text));
      return {
        count: messages.length,
        errorBadge: messages.some((node) => node.querySelector(".msg-error-badge")),
        errBadge: messages.some((node) => node.querySelector(".err-badge")),
        errorClass: messages.some((node) => node.classList.contains("error")),
        text: messages.map((node) => (node.textContent || "").replace(/\s+/g, " ").slice(0, 180)),
      };
    }, marker);
    try {
      await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(7000);
      await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 15000 });
      // 先注入到 agent_end（不含 run_finished），覆盖 2.7–9s 收尾窗口。
      await page.evaluate((list) => {
        for (const event of list) window.__oawChatEvents.handle(event);
      }, events);
      await page.waitForTimeout(700);
      const duringState = await readState();
      check(`${name}（收尾窗口）：${during.label}`, during.ok(duringState), JSON.stringify(duringState));
      // 再注入 run_finished，断言终态不把错误态带回来。
      await page.evaluate((event) => window.__oawChatEvents.handle(event), finishEvent);
      await page.waitForTimeout(700);
      const afterState = await readState();
      check(`${name}（终态）：${after.label}`, after.ok(afterState), JSON.stringify(afterState));
      check(`${name}：无 pageerror`, pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
    } finally {
      try { await context.close(); } catch {}
      try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
    }
  }

  const runId = (name) => `run_a2_test_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  const noError = (s) => s.count === 1 && !s.errorBadge && !s.errBadge && !s.errorClass;

  await runScenario({
    name: "error→final",
    events: [
      { type: "run_admitted", data: { runId: runId("error_first") } },
      { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
      { type: "token", data: { text: "A2_ERROR_FIRST_PARTIAL" } },
      { type: "agent_error", data: { message: "Connection error: other side closed", category: "network", retryable: true } },
      { type: "assistant_final", data: { text: "A2_ERROR_FIRST_FINAL" } },
      { type: "agent_end", data: {} },
    ],
    finishEvent: { type: "run_finished", data: { status: "completed", finalText: "A2_ERROR_FIRST_FINAL" } },
    marker: "A2_ERROR_FIRST_FINAL",
    during: { label: "旧错误气泡已被终稿复用，无红字/error 类", ok: noError },
    after: { label: "终态仍无红字/error 类", ok: noError },
  });

  await runScenario({
    name: "final→error",
    events: [
      { type: "run_admitted", data: { runId: runId("final_first") } },
      { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
      { type: "token", data: { text: "A2_FINAL_FIRST_PARTIAL" } },
      { type: "assistant_final", data: { text: "A2_FINAL_FIRST_ANSWER" } },
      { type: "agent_error", data: { message: "Connection error: other side closed", category: "network", retryable: true } },
      { type: "agent_end", data: {} },
    ],
    finishEvent: { type: "run_finished", data: { status: "completed", finalText: "A2_FINAL_FIRST_ANSWER" } },
    marker: "A2_FINAL_FIRST_ANSWER",
    during: { label: "终稿先到，收尾错误不回红", ok: noError },
    after: { label: "终态仍无红字/error 类", ok: noError },
  });

  const hasError = (s) => s.count === 1 && (s.errorBadge || s.errBadge || s.errorClass);
  await runScenario({
    name: "failed-no-final",
    events: [
      { type: "run_admitted", data: { runId: runId("failed") } },
      { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
      { type: "token", data: { text: "A2_FAILED_PARTIAL" } },
      { type: "agent_error", data: { message: "Connection error: other side closed", category: "network", retryable: true } },
      { type: "agent_end", data: {} },
    ],
    finishEvent: { type: "run_finished", data: { status: "failed" } },
    marker: "A2_FAILED_PARTIAL",
    during: { label: "无终稿失败仍显示失败徽记", ok: hasError },
    after: { label: "终态仍显示失败徽记", ok: hasError },
  });
} catch (error) {
  console.error(`\n[native] ${error?.stack || error}`);
  exitCode = 1;
} finally {
  try { await browser.close(); } catch {}
}

if (failures.length) {
  console.error(`\n终稿错误态测试：失败（${failures.join("；")}）`);
  exitCode = 1;
} else if (exitCode === 0) {
  console.log("\n终稿错误态测试：通过");
}
process.exit(exitCode);
