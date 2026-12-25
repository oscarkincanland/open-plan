#!/usr/bin/env node
/**
 * 终态决策卡真实浏览器行为测试（ADR 0066 / 方案 §5.3.1）。
 *
 * 复用「终稿提前呈现测试」的事件注入方式（window.__oawChatEvents.handle）：
 *   1. 带 nextActions 的 assistant_final → 终稿下方渲染 chips，recommended 置前高亮；
 *   2. 点击 reply chip → 等价发送（拦截 POST /api/agent/prompt 校验 prompt 文本，不真实调用模型）；
 *   3. 无 nextActions 的旧事件 → 不渲染 chips；
 *   4. 无 pageerror / 无错误边界。
 *
 * 用法：node scripts/终态决策卡行为测试.mjs [baseUrl]
 * 依赖：服务已启动（默认 http://127.0.0.1:3002）+ playwright（与 test:ui-smoke 同源）。
 * 服务不可达时退出码 2（跳过，不算通过）。
 */
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.argv[2] || process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";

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

try {
  // ---- 场景 1：带 nextActions 的终稿 ----
  {
    const sessionId = await createSession("next-action-ui-1");
    if (!sessionId) throw new Error("无法创建测试会话");
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, reducedMotion: "reduce" });
    await context.addInitScript(({ id }) => {
      localStorage.setItem("oaw_client_id", "next-action-test");
      localStorage.setItem("oaw_thread_id", id);
    }, { id: sessionId });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));
    const promptBodies = [];
    await page.route("**/api/agent/prompt", async (route) => {
      try {
        const body = JSON.parse(route.request().postData() || "{}");
        promptBodies.push(body);
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ accepted: true, queued: true, queuePosition: 1 }) });
      } catch {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ accepted: true, queued: true, queuePosition: 1 }) });
      }
    });
    try {
      const replayProbe = page.waitForResponse((response) => {
        const url = String(response.url());
        return url.includes("/api/runs?") && url.includes("includeEvents=all");
      }, { timeout: 30000 }).catch(() => null);
      await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 15000 });
      // 2026-12-20：先等回放探测（/api/runs?...includeEvents=all，includeEvents=all 是探测特征）返回再注入。
      // 探测 pending 期间 ChatPanel 会缓冲并丢弃带 runId 的事件（run_admitted/run_finished），
      // 慢/冷服务上探测会晚于固定等待，导致注入气泡永久停在 streaming、chips 不渲染。
      await replayProbe;
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        const nextActions = [
          { id: "a1", label: "继续补第 3 章", kind: "reply", prompt: "继续补第 3 章内容", recommended: true },
          { id: "a2", label: "查看产物", kind: "app_action", action: "open_artifacts" },
        ];
        for (const event of [
          { type: "run_admitted", data: { runId: "run_next_action" } },
          { type: "token", data: { text: "第 3 章已补充完成。\n\n" } },
          { type: "assistant_final", data: { text: "第 3 章已补充完成。", nextActions } },
          { type: "agent_end", data: { settledFinal: true, finalText: "第 3 章已补充完成。" } },
          { type: "run_finished", data: { runId: "run_next_action", status: "completed", finalText: "第 3 章已补充完成。" } },
        ]) window.__oawChatEvents.handle(event);
      });
      await page.waitForSelector(".next-action-chips .next-action-chip", { timeout: 5000 });
      const chips = await page.evaluate(() => [...document.querySelectorAll(".next-action-chips .next-action-chip")].map((el) => ({
        text: (el.textContent || "").trim(),
        recommended: el.classList.contains("is-recommended"),
      })));
      check("渲染 2 个 chips", chips.length === 2, JSON.stringify(chips));
      check("recommended 置前并高亮", chips[0]?.text === "继续补第 3 章" && chips[0]?.recommended === true && chips[1]?.recommended === false, JSON.stringify(chips));

      await page.evaluate(() => {
        const chip = [...document.querySelectorAll(".next-action-chips .next-action-chip")].find((el) => (el.textContent || "").includes("继续补第 3 章"));
        chip?.click();
      });
      for (let i = 0; i < 30 && promptBodies.length === 0; i += 1) await page.waitForTimeout(200);
      const sent = promptBodies[0] || {};
      check("点击 reply chip 等价发送 prompt", promptBodies.length > 0 && String(sent.text || "").includes("继续补第 3 章内容"), JSON.stringify(sent).slice(0, 200));
      check("无 pageerror", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
    } finally {
      try { await context.close(); } catch {}
      try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
    }
  }

  // ---- 场景 2：无 nextActions 的旧事件不渲染 chips ----
  {
    const sessionId = await createSession("next-action-ui-2");
    if (!sessionId) throw new Error("无法创建测试会话");
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, reducedMotion: "reduce" });
    await context.addInitScript(({ id }) => {
      localStorage.setItem("oaw_client_id", "next-action-test");
      localStorage.setItem("oaw_thread_id", id);
    }, { id: sessionId });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));
    try {
      const replayProbe = page.waitForResponse((response) => {
        const url = String(response.url());
        return url.includes("/api/runs?") && url.includes("includeEvents=all");
      }, { timeout: 30000 }).catch(() => null);
      await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 15000 });
      await replayProbe;
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        for (const event of [
          { type: "run_admitted", data: { runId: "run_legacy_final" } },
          { type: "token", data: { text: "旧版终稿没有后续选项。\n\n" } },
          { type: "assistant_final", data: { text: "旧版终稿没有后续选项。" } },
          { type: "run_finished", data: { runId: "run_legacy_final", status: "completed", finalText: "旧版终稿没有后续选项。" } },
        ]) window.__oawChatEvents.handle(event);
      });
      await page.waitForTimeout(1500);
      const chipCount = await page.evaluate(() => document.querySelectorAll(".next-action-chips .next-action-chip").length);
      check("无 nextActions 的旧事件不渲染 chips", chipCount === 0, `chips=${chipCount}`);
      check("旧事件场景无 pageerror", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
    } finally {
      try { await context.close(); } catch {}
      try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
    }
  }
} catch (error) {
  failures.push(String(error?.message || error));
  console.error("行为测试异常：", error);
} finally {
  try { await browser.close(); } catch {}
}

if (failures.length) {
  console.error(`\n终态决策卡行为测试：存在失败（${failures.length}）`);
  process.exit(1);
}
console.log("\n终态决策卡行为测试：全部通过");
