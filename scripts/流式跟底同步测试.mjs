#!/usr/bin/env node
/**
 * SSE 流式自动跟底同步（2026-12-11，方案 2026-12-11-002）。
 *
 * 真实浏览器验证：motion 开启时，流式内容持续增长，视口必须持续贴底，
 * 不能因 `.chat-body` 的 scroll-behavior:smooth 落后于文字或把跟尾意图误判成阅读。
 *
 * 做法：用 ChatPanel 暴露的 `window.__oawChatEvents` 注入 run_admitted 与连续 token，
 * 每 5 个 token 采样一次 scroll gap。
 *
 * 判据（任一不满足即 FAIL，退出码 1）：
 *   1) 内容确实增长到可滚动；
 *   2) 采样期间 gap 最大值 ≤ 8px（修复前实测最大 49px）；
 *   3) 流结束后 gap ≤ 2px；
 *   4) 采样期间不出现「回到底部」（意图未被翻成阅读）；
 *   5) 无 pageerror。
 *
 * 用法：node scripts/流式跟底同步测试.mjs
 * 依赖：服务已启动（默认 http://127.0.0.1:3002）+ playwright（与 test:ui-smoke 同源）。
 */
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";
const MAX_GAP = 8;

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
  console.error("请先 npm start，再运行 npm run test:scroll-follow");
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

const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
};

const sessionId = await fetch(`${BASE}/api/sessions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ label: "scroll-follow-test" }),
}).then((r) => r.json()).then((d) => String(d?.id || "")).catch(() => "");

let exitCode = 0;
try {
  if (!sessionId) throw new Error("无法创建测试会话");
  // 不传 reducedMotion：本用例只测 motion 开启时的 smooth 竞态。
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await context.addInitScript(({ id }) => {
    localStorage.setItem("oaw_client_id", "scroll-follow-test");
    localStorage.setItem("oaw_thread_id", id);
  }, { id: sessionId });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error)));
  try {
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(7000);
    await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 15000 });
    const v3 = await page.evaluate(() => document.querySelector(".chat-body")?.getAttribute("data-transcript-v3"));
    if (v3 !== "1") {
      console.error("[跳过] transcriptV3 未开启，本用例只覆盖 v3 行式过程区");
      await context.close();
      await browser.close();
      try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
      process.exit(2);
    }

    // 先用一条 assistant_final 建出流式气泡（真实 SSE 也会先有 run_admitted/agent_started）；
    // 随后连续 token 走同一套打字机与跟底逻辑。
    await page.evaluate(() => {
      window.__oawChatEvents.handle({ type: "run_admitted", data: { runId: "run_scroll_follow" } });
      window.__oawChatEvents.handle({ type: "assistant_final", data: { runId: "run_scroll_follow", text: "初始占位" } });
    });
    await page.waitForTimeout(300);

    const chunks = [
      "这是用于验证流式跟底的段落，模型正在逐条输出内容。",
      "每一行都会让会话流的高度增长；如果自动跟随被平滑滚动拖住，视口就会落后。",
      "我们继续输出第二段内容，观察滚动条是否仍然贴住底部。",
    ];
    const samples = [];
    for (let i = 0; i < 160; i += 1) {
      const text = (i % 12 === 0 ? "\n\n" : "") + chunks[i % chunks.length];
      await page.evaluate(({ text }) => {
        window.__oawChatEvents.handle({ type: "token", data: { text } });
      }, { text });
      await page.waitForTimeout(45);
      if (i % 5 === 0) {
        // 等两帧：让本次 reveal/pin 的 rAF 落定，采样测的是稳态 gap，
        // 而不是“文字刚长高、下一帧才跟底”的单帧瞬态。
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const state = await page.evaluate(() => {
          const body = document.querySelector(".chat-body");
          return {
            gap: body ? Math.round(body.scrollHeight - body.scrollTop - body.clientHeight) : -1,
            scrollable: body ? body.scrollHeight - body.clientHeight : 0,
            button: Boolean(document.querySelector(".chat-scroll-latest")),
          };
        });
        samples.push(state);
      }
    }
    await page.waitForTimeout(800);
    const final = await page.evaluate(() => {
      const body = document.querySelector(".chat-body");
      return { gap: body ? Math.round(body.scrollHeight - body.scrollTop - body.clientHeight) : -1 };
    });

    const gaps = samples.map((item) => item.gap);
    const maxGap = gaps.length ? Math.max(...gaps) : 999;
    const grew = samples.some((item) => item.scrollable > 300);
    const buttonVisible = samples.some((item) => item.button);
    check("流式内容增长到可滚动", grew, `可滚动高度 ${Math.max(0, ...samples.map((s) => s.scrollable))}px`);
    check(`跟底 gap 最大 ≤ ${MAX_GAP}px（采样 ${samples.length} 次）`, maxGap <= MAX_GAP, `最大 ${maxGap}px / 平均 ${Math.round(gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length))}px`);
    check("流结束后贴底 ≤2px", final.gap <= 2, `gap=${final.gap}px`);
    check("采样期间不出现「回到底部」", !buttonVisible);
    check("无 pageerror", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  } finally {
    try { await context.close(); } catch {}
  }
} catch (error) {
  console.error(`  ✗ 用例异常：${String(error?.message || error)}`);
  failures.push("用例异常");
} finally {
  try { await browser.close(); } catch {}
  try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
}

if (failures.length) {
  console.error(`\n✗ 流式跟底同步存在失败项（${failures.length}）：${failures.join("、")}\n`);
  exitCode = 1;
} else {
  console.log("\n✓ 流式跟底同步通过（motion 开启、连续增长、视口贴底、意图不翻转）\n");
}
process.exit(exitCode);
