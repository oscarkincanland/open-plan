#!/usr/bin/env node
/**
 * Phase B 终稿提前呈现（2026-12-07-007）真实浏览器验收：
 *   1. agent_end(settledFinal) 后 ≤300ms 终稿进入固定答案槽，不等 run_finished；
 *   2. run_finished 到达时答案槽节点不迁移（同一 DOM 节点）；
 *   3. 收尾中不挂 RunFoldBar（过程区直铺）；run_finished 后才折叠；
 *   4. 底部跟尾保持贴底，向上阅读时锚点位移 ≤2px；
 *   5. agent_end(settledFinal) 后紧接 agent_retry（旧版多 settle）时撤销答案槽。
 *
 * 用法: node scripts/终稿提前呈现测试.mjs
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
  async function runScenario({ name, run, finalText, beforeEnd, during, after }) {
    const sessionId = await createSession(name);
    if (!sessionId) throw new Error(`${name}: 无法创建测试会话`);
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
    await context.addInitScript(({ id }) => {
      localStorage.setItem("oaw_client_id", "answer-slot-test");
      localStorage.setItem("oaw_thread_id", id);
    }, { id: sessionId });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));
    try {
      await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(7000);
      await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 15000 });
      await page.evaluate(({ finalText: text }) => {
        for (const event of [
          { type: "run_admitted", data: { runId: "run_phase_b" } },
          { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
          { type: "token", data: { text: "Phase B 过程内容\n\n" } },
          { type: "assistant_final", data: { text } },
        ]) window.__oawChatEvents.handle(event);
      }, { finalText });
      await page.waitForTimeout(300);
      if (beforeEnd) await beforeEnd(page);
      const timing = await page.evaluate(({ text }) => {
        window.__phaseB = { t0: performance.now(), seenAt: null, slot: null };
        const observer = new MutationObserver(() => {
          const slot = document.querySelector("[data-final-answer-slot]");
          if (slot && !window.__phaseB.seenAt) {
            window.__phaseB.seenAt = performance.now();
            window.__phaseB.slot = slot;
            observer.disconnect();
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        window.__oawChatEvents.handle({ type: "agent_end", data: { settledFinal: true, finalText: text } });
        return { t0: window.__phaseB.t0 };
      }, { text: finalText });
      await page.waitForSelector("[data-final-answer-slot]", { timeout: 3000 });
      const slotState = await page.evaluate(() => ({
        seenAt: window.__phaseB?.seenAt,
        t0: window.__phaseB?.t0,
        node: window.__phaseB?.slot,
        folds: document.querySelectorAll(".run-fold").length,
        count: (document.body.textContent || "").split("PHASE_B_FINAL_MARKER").length - 1,
      }));
      const elapsed = Number(slotState.seenAt) - Number(slotState.t0);
      check(`${name}：终稿槽 ≤300ms 出现`, Number.isFinite(elapsed) && elapsed <= 300, `${Math.round(elapsed)}ms`);
      check(`${name}：收尾中不挂 RunFoldBar`, slotState.folds === 0, `folds=${slotState.folds}`);
      if (during) await during(page, slotState);
      // 模拟 4s 收尾等待，再注入 run_finished。
      await page.waitForTimeout(4000);
      await page.evaluate(({ text }) => {
        window.__phaseBSlotBefore = document.querySelector("[data-final-answer-slot]");
        window.__oawChatEvents.handle({ type: "run_finished", data: { runId: "run_phase_b", status: "completed", finalText: text } });
      }, { text: finalText });
      await page.waitForTimeout(700);
      const afterState = await page.evaluate(() => {
        const slot = document.querySelector("[data-final-answer-slot]");
        return {
          sameNode: Boolean(window.__phaseBSlotBefore && slot && window.__phaseBSlotBefore === slot),
          folds: document.querySelectorAll(".run-fold").length,
          count: (document.body.textContent || "").split("PHASE_B_FINAL_MARKER").length - 1,
          errorBadge: document.querySelectorAll(".msg-error-badge, .err-badge").length,
        };
      });
      check(`${name}：run_finished 后答案槽仍是同一节点`, afterState.sameNode);
      check(`${name}：run_finished 后过程区已折叠`, afterState.folds > 0, `folds=${afterState.folds}`);
      check(`${name}：终稿只出现一次`, afterState.count === 1, `count=${afterState.count}`);
      check(`${name}：无错误徽记`, afterState.errorBadge === 0);
      if (after) await after(page);
      check(`${name}：无 pageerror`, pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
    } finally {
      try { await context.close(); } catch {}
      try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
    }
  }

  const finalText = [
    "## 结论",
    "PHASE_B_FINAL_MARKER 终稿已经生成，这是固定答案槽里的正文。",
    "## 依据",
    ...Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 条说明：这是用于制造可滚动高度的段落，内容不影响验收。`),
  ].join("\n\n");

  // 1. 底部跟尾：答案槽出现后仍贴底；run_finished 后节点不迁移。
  await runScenario({
    name: "bottom-follow",
    finalText,
    beforeEnd: async (page) => {
      await page.evaluate(() => {
        const body = document.querySelector(".chat-body");
        if (body) body.scrollTop = body.scrollHeight;
      });
    },
    during: async (page) => {
      await page.waitForTimeout(600);
      const gap = await page.evaluate(() => {
        const body = document.querySelector(".chat-body");
        return body ? body.scrollHeight - body.scrollTop - body.clientHeight : 999;
      });
      check("bottom-follow：答案槽出现后仍贴底", gap <= 2, `gap=${Math.round(gap)}`);
    },
  });

  // 2. 向上阅读：答案槽出现不应把阅读位置拽走（锚点位移 ≤2px）。
  await runScenario({
    name: "reading-up",
    finalText,
    beforeEnd: async (page) => {
      await page.evaluate(() => {
        const body = document.querySelector(".chat-body");
        if (body) body.scrollTop = 160;
      });
      await page.waitForTimeout(200);
    },
    during: async (page) => {
      const shift = await page.evaluate(() => {
        const body = document.querySelector(".chat-body");
        if (!body) return 999;
        const anchor = [...body.querySelectorAll(".msg.assistant")].pop();
        if (!anchor) return 999;
        const before = anchor.getBoundingClientRect().top;
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
          resolve(Math.abs(anchor.getBoundingClientRect().top - before));
        })));
      });
      check("reading-up：锚点位移 ≤2px", shift <= 2, `shift=${Math.round(shift)}px`);
    },
  });

  // 3. 多 settle 防护：settledFinal 后紧接 agent_retry，撤销答案槽。
  {
    const sessionId = await createSession("multi-settle");
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
    await context.addInitScript(({ id }) => {
      localStorage.setItem("oaw_client_id", "answer-slot-test");
      localStorage.setItem("oaw_thread_id", id);
    }, { id: sessionId });
    const page = await context.newPage();
    try {
      await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(7000);
      await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 15000 });
      await page.evaluate(() => {
        for (const event of [
          { type: "run_admitted", data: { runId: "run_phase_b_multi" } },
          { type: "agent_retry", data: { attempt: 1, maxAttempts: 1, category: "network" } },
          { type: "token", data: { text: "多 settle 过程\n\n" } },
          { type: "assistant_final", data: { text: "MULTI_SETTLE_FINAL" } },
        ]) window.__oawChatEvents.handle(event);
      });
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        window.__oawChatEvents.handle({ type: "agent_end", data: { settledFinal: true } });
        window.__oawChatEvents.handle({ type: "agent_retry", data: { attempt: 2, maxAttempts: 2, category: "network" } });
      });
      await page.waitForTimeout(500);
      const state = await page.evaluate(() => ({
        slots: document.querySelectorAll("[data-final-answer-slot]").length,
        folds: document.querySelectorAll(".run-fold").length,
      }));
      check("multi-settle：续跑时撤销答案槽", state.slots === 0, `slots=${state.slots}`);
    } finally {
      try { await context.close(); } catch {}
      try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
    }
  }
} catch (error) {
  console.error(`\n[native] ${error?.stack || error}`);
  exitCode = 1;
} finally {
  try { await browser.close(); } catch {}
}

if (failures.length) {
  console.error(`\n终稿提前呈现测试：失败（${failures.join("；")}）`);
  exitCode = 1;
} else if (exitCode === 0) {
  console.log("\n终稿提前呈现测试：通过");
}
process.exit(exitCode);
