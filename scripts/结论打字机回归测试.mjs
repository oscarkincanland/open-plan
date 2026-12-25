#!/usr/bin/env node
/**
 * 结论区打字机回归测试（2026-12-21，方案 2026-12-21-003 / ADR 0071）
 *
 * 覆盖：
 *   A. 纯函数：结论节奏常量（60 字/秒 + 2.0s 追赶）、按时间累计余数（刷新率无关）、
 *      无 state 旧语义不变、已揭示终稿前缀长度（原样/trim/空白归一化/失配/clamp）。
 *   B. 浏览器（真实服务 + mock POST 进入 busy + window.__oawChatEvents 注入）：
 *      1) 仅终稿 93 字：agent_end 当刻冻结、结论槽从已显示前缀续播，跨度 ≥1.1s 且逐字增长；
 *      2) 流式已完整显示：结论槽直接静态、不重播、终稿只出现一份；
 *      3) 长终稿（约 600 字）：约 2s 内打完，仍明显逐字；
 *      4) run_finished(completed) 无 agent_end：结论槽立即交接并逐字打完；
 *      5) run_finished 早于 200ms 定时器且 finalText 长 1 字：续播不瞬显；
 *      6) reducedMotion：结论槽立即全文。
 *
 * 用法: node scripts/结论打字机回归测试.mjs
 * 依赖：服务已启动（默认 http://127.0.0.1:3002，可用 OAW_SMOKE_BASE 覆盖）+ playwright。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as queue from "../client/src/components/流式文本队列.js";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? `：${detail}` : ""}`);
  if (!ok) failed += 1;
}

// ───────────── A. 纯函数 ─────────────
console.log("\n▶ A. 纯函数：结论节奏与已揭示前缀");
{
  check("流式正文基线保持不变（180 字/秒 + 0.15s）",
    queue.TYPEWRITER_NORMAL_PER_SECOND === 180 && queue.TYPEWRITER_CATCH_UP_WINDOW_SECONDS === 0.15);
  check("结论区常量（60 字/秒 + 2.0s）",
    queue.TYPEWRITER_CONCLUSION_NORMAL_PER_SECOND === 60 && queue.TYPEWRITER_CONCLUSION_CATCH_UP_WINDOW_SECONDS === 2.0);

  const simulate = (length, stepMs) => {
    const state = {};
    let remaining = length;
    let elapsed = 0;
    while (remaining > 0 && elapsed < 10000) {
      remaining -= queue.计算展示字符数({
        remaining,
        elapsedMs: stepMs,
        state,
        normalPerSecond: queue.TYPEWRITER_CONCLUSION_NORMAL_PER_SECOND,
        catchUpWindowSeconds: queue.TYPEWRITER_CONCLUSION_CATCH_UP_WINDOW_SECONDS,
      });
      elapsed += stepMs;
    }
    return elapsed;
  };
  const ms93 = simulate(93, 16);
  const ms500 = simulate(500, 16);
  const ms1000 = simulate(1000, 16);
  check("93 字结论 1.3–2.2s 匀速逐字", ms93 >= 1300 && ms93 <= 2200, `${ms93}ms`);
  check("500 字结论 ≤2.2s（2s 追赶窗口）", ms500 >= 1500 && ms500 <= 2200, `${ms500}ms`);
  check("1000 字结论 ≤2.2s（长大段不拖满 12 秒）", ms1000 >= 1500 && ms1000 <= 2200, `${ms1000}ms`);
  const ms93At8 = simulate(93, 8);
  check("16ms / 8ms 帧间隔总耗时偏差 <15%（刷新率无关）", Math.abs(ms93 - ms93At8) <= ms93 * 0.15, `16ms=${ms93}ms 8ms=${ms93At8}ms`);

  // 子字帧允许 0 字，靠余数累计在后续帧补齐。
  const state = {};
  const seq = [0, 0, 0].map(() => queue.计算展示字符数({
    remaining: 100,
    elapsedMs: 8,
    state,
    normalPerSecond: queue.TYPEWRITER_CONCLUSION_NORMAL_PER_SECOND,
    catchUpWindowSeconds: queue.TYPEWRITER_CONCLUSION_CATCH_UP_WINDOW_SECONDS,
  }));
  check("子字帧可为 0，余数累计后补齐 1 字", seq[0] === 0 && seq[1] === 0 && seq[2] === 1 && state.charCarry > 0 && state.charCarry < 1, JSON.stringify(seq));

  // 不传 state：保持 180 字/秒的 ceil 旧语义（既有契约测试口径）。
  check("不传 state 旧语义不变", queue.计算展示字符数({ remaining: 10, elapsedMs: 16 }) === 3 && queue.计算展示字符数({ remaining: 10, elapsedMs: 16, reducedMotion: true }) === 10);
  check("结论节奏 reducedMotion 立即全文", queue.计算展示字符数({ remaining: 93, elapsedMs: 16, reducedMotion: true, state: {}, normalPerSecond: 60, catchUpWindowSeconds: 2 }) === 93);

  const prefix = queue.已揭示终稿前缀长度;
  const txt = (text) => [{ type: "text", text }];
  check("前缀：原样前缀", prefix([{ type: "thinking", thinking: "x", }, ...txt("已显示前缀")], "已显示前缀后面还有") === 5);
  check("前缀：trim 后匹配终稿", prefix(txt("  已显示  "), "已显示后面") === 3);
  check("前缀：空白归一化完全相等", prefix(txt("abc   def"), "abc def") === 7);
  check("前缀：失配返回 0", prefix(txt("完全不同的内容"), "另一段终稿") === 0);
  check("前缀：空输入/空终稿返回 0", prefix([], "abc") === 0 && prefix(txt("abc"), "") === 0);
  check("前缀：结果 clamp 到终稿长度", prefix(txt("abc"), "abc") === 3 && prefix(txt("abc"), "ab") === 0 && prefix(txt("abcdef"), "abc") === 0);
  check("前缀：取末个 text 块", prefix(txt("前面的进展"), "终稿正文") === 0 && prefix([...txt("前面的进展"), ...txt("终稿")], "终稿正文") === 2);
}

// ───────────── B. 浏览器 ─────────────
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
  throw new Error("未找到 playwright");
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
  console.error("无法启动浏览器");
  process.exit(1);
}

async function createSession(label) {
  const created = await fetch(`${BASE}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label }),
  }).then((r) => r.json()).catch(() => null);
  return String(created?.id || "");
}

async function openPage({ reducedMotion = false, runId }) {
  const sessionId = await createSession(`tw-${runId}`);
  if (!sessionId) throw new Error(`无法创建测试会话：${runId}`);
  const context = await browser.newContext({
    viewport: { width: 1400, height: 900 },
    ...(reducedMotion ? { reducedMotion: "reduce" } : {}),
  });
  await context.addInitScript(({ id }) => {
    localStorage.setItem("oaw_client_id", "tw-test");
    localStorage.setItem("oaw_thread_id", id);
  }, { id: sessionId });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(String(err?.message || err)));
  await page.route("**/api/agent/prompt", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ accepted: true, runId }),
    });
  });
  const replayProbe = page.waitForResponse(
    (r) => r.url().includes("/api/runs?") && r.url().includes("includeEvents=all"),
    { timeout: 15000 },
  ).catch(() => null);
  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 15000 });
  await replayProbe;
  await sleep(250);
  await page.evaluate(() => {
    window.__twState = () => {
      const norm = (s) => String(s || "").replace(/\s+/g, "");
      const slot = document.querySelector('[data-final-answer-slot="true"]');
      const msg = [...document.querySelectorAll(".msg.assistant")].pop();
      const blocks = [...document.querySelectorAll(".msg.assistant .textblock")].map((el) => norm(el.textContent).length);
      return {
        slotLen: norm(slot?.innerText).length,
        revealing: Boolean(slot?.querySelector('[data-final-revealing="true"]')),
        msgLen: norm(msg?.innerText).length,
        msgClass: msg?.className || "",
        blocks,
        runFold: document.querySelectorAll(".run-fold").length,
      };
    };
  });
  const close = async () => {
    try { await context.close(); } catch {}
    try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
  };
  return { page, close, pageErrors };
}

async function startRun(page, runId) {
  const input = page.locator('[data-ui-id="composer-input"]').first();
  await input.click();
  await input.fill("结论打字机回归");
  await input.press("Enter");
  await sleep(120);
  await page.evaluate((id) => window.__oawChatEvents.handle({ type: "run_admitted", data: { runId: id } }), runId);
  await sleep(60);
}

const makeText = (length, suffix = "") => {
  const base = "这是一段用于验证结论区打字机效果的终稿文本，应该逐字出现而不是瞬间整段弹出。";
  let out = "";
  while (out.length < length) out += base;
  return `${out.slice(0, length)}${suffix}`;
};
const normLen = (s) => String(s || "").replace(/\s+/g, "").length;

try {
  console.log("\n▶ B. 浏览器：结论区逐字揭示");

  // 1) 仅终稿 93 字：冻结交接 + 结论槽续播。
  {
    const runId = "run_tw_93";
    const { page, close, pageErrors } = await openPage({ runId });
    await startRun(page, runId);
    const finalText = makeText(93);
    await page.evaluate((text) => window.__oawChatEvents.handle({ type: "assistant_final", data: { text, runId: "run_tw_93" } }), finalText);
    await sleep(30);
    const beforeEnd = await page.evaluate(() => window.__twState());
    await page.evaluate(() => window.__oawChatEvents.handle({ type: "agent_end", data: { turns: 1, tools: 0, durationMs: 2000, settledFinal: true } }));
    await sleep(60);
    const afterEnd = await page.evaluate(() => window.__twState());
    await sleep(90);
    const frozen = await page.evaluate(() => window.__twState());
    // 采样与事件注入之间允许有 1 帧余量（≤ beforeEnd+一帧），但 agent_end 之后必须保持冻结、不 flush 到全文。
    check("agent_end 当刻冻结 live 揭示（不 flush、不继续增长）", afterEnd.blocks[0] === frozen.blocks[0] && afterEnd.blocks[0] < normLen(finalText) && frozen.blocks[0] < normLen(finalText), `before=${beforeEnd.blocks[0]} after=${afterEnd.blocks[0]} frozen=${frozen.blocks[0]}/${normLen(finalText)}`);

    // 等结论槽出现并采样到全文。
    const t0 = Date.now();
    let appearAt = null;
    let fullAt = null;
    let previous = 0;
    let monotonic = true;
    let midOk = false;
    const target = normLen(finalText);
    while (Date.now() - t0 < 6000) {
      const s = await page.evaluate(() => window.__twState());
      const now = Date.now() - t0;
      if (appearAt === null && s.slotLen >= 0 && s.revealing) { appearAt = now; previous = s.slotLen; }
      if (appearAt !== null) {
        if (s.slotLen < previous) monotonic = false;
        previous = s.slotLen;
        if (now - appearAt >= 450 && s.slotLen > 0 && s.slotLen < target) midOk = true;
        if (s.slotLen >= target) { fullAt = now; break; }
      }
      await sleep(40);
    }
    const span = appearAt !== null && fullAt !== null ? fullAt - appearAt : -1;
    // 结论槽从 live 已揭示前缀续播：93 字在 30ms 冻结时通常已显示 10–30 字，剩余部分按 60 字/秒约 1.0–1.4s。
    check("结论槽挂载后逐字揭示（≥0.9s 且非瞬显）", span >= 900 && span <= 1900, `跨度 ${span}ms（挂载 ${appearAt}ms / 完成 ${fullAt}ms）`);
    check("揭示过程中字数单调不减且中途未铺满", monotonic && midOk, `monotonic=${monotonic} midOk=${midOk}`);
    check("终稿全文完整", fullAt !== null);
    check("无 pageerror", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));
    await close();
  }

  // 2) 流式已完整显示：结论槽直接静态、不重播、只出现一份。
  {
    const runId = "run_tw_static";
    const { page, close } = await openPage({ runId });
    await startRun(page, runId);
    const finalText = `STATIC_TW_MARKER ${makeText(40)}`;
    await page.evaluate((text) => window.__oawChatEvents.handle({ type: "assistant_final", data: { text, runId: "run_tw_static" } }), finalText);
    await sleep(600);
    const live = await page.evaluate(() => window.__twState());
    await page.evaluate(() => window.__oawChatEvents.handle({ type: "agent_end", data: { turns: 1, tools: 0, durationMs: 2000, settledFinal: true } }));
    await page.waitForSelector('[data-final-answer-slot="true"]', { timeout: 4000 });
    await sleep(120);
    const s = await page.evaluate(() => window.__twState());
    const copies = await page.evaluate(() => (document.body.textContent || "").split("STATIC_TW_MARKER").length - 1);
    check("流式提前显示完整（lib）", live.blocks[0] >= normLen(finalText), `live=${live.blocks[0]}/${normLen(finalText)}`);
    check("结论槽不重播（无 data-final-revealing）", !s.revealing);
    check("结论槽直接完整", s.slotLen >= normLen(finalText) - 2, `slot=${s.slotLen}/${normLen(finalText)}`);
    check("流式区与结论槽只出现一份终稿", copies === 1, `copies=${copies}`);
    await close();
  }

  // 3) 长终稿约 600 字：约 2s 内打完，仍明显逐字。
  {
    const runId = "run_tw_long";
    const { page, close } = await openPage({ runId });
    await startRun(page, runId);
    const finalText = makeText(600);
    await page.evaluate((text) => window.__oawChatEvents.handle({ type: "assistant_final", data: { text, runId: "run_tw_long" } }), finalText);
    await sleep(30);
    await page.evaluate(() => window.__oawChatEvents.handle({ type: "agent_end", data: { turns: 1, tools: 0, durationMs: 2000, settledFinal: true } }));
    const t0 = Date.now();
    let appearAt = null;
    let fullAt = null;
    const target = normLen(finalText);
    while (Date.now() - t0 < 7000) {
      const s = await page.evaluate(() => window.__twState());
      const now = Date.now() - t0;
      if (appearAt === null && s.revealing) appearAt = now;
      if (appearAt !== null && s.slotLen >= target) { fullAt = now; break; }
      await sleep(50);
    }
    const span = appearAt !== null && fullAt !== null ? fullAt - appearAt : -1;
    check("600 字结论：2.8s 内打完", span > 0 && span <= 2800, `跨度 ${span}ms`);
    check("600 字结论：仍是逐字（≥1.5s）", span >= 1500, `跨度 ${span}ms`);
    await close();
  }

  // 4) run_finished(completed) 无 agent_end：结论槽立即交接并逐字打完。
  {
    const runId = "run_tw_nofinalend";
    const { page, close } = await openPage({ runId });
    await startRun(page, runId);
    const finalText = makeText(120);
    await page.evaluate((text) => window.__oawChatEvents.handle({ type: "token", data: { text: "过程进展\n\n" } }), null);
    await page.evaluate((text) => window.__oawChatEvents.handle({ type: "assistant_final", data: { text, runId: "run_tw_nofinalend" } }), finalText);
    await sleep(30);
    // 先发 token 建气泡并短暂流式，再发 completed 的 run_finished（不带 agent_end）。
    await page.evaluate((text) => {
      window.__oawChatEvents.handle({ type: "run_admitted", data: { runId: "run_tw_nofinalend" } });
      window.__oawChatEvents.handle({ type: "run_finished", data: { runId: "run_tw_nofinalend", status: "completed", finalText: text, artifacts: [] } });
    }, finalText);
    const t0 = Date.now();
    let appearAt = null;
    let fullAt = null;
    let immediateFull = false;
    const target = normLen(finalText);
    while (Date.now() - t0 < 5000) {
      const s = await page.evaluate(() => window.__twState());
      const now = Date.now() - t0;
      if (appearAt === null && s.revealing) { appearAt = now; if (s.slotLen >= target) immediateFull = true; }
      if (appearAt !== null && s.slotLen >= target) { fullAt = now; break; }
      await sleep(40);
    }
    const span = appearAt !== null && fullAt !== null ? fullAt - appearAt : -1;
    const done = await page.evaluate(() => window.__twState());
    check("无 agent_end 的 completed：消息立即收口（非 streaming）", !/streaming/.test(done.msgClass || ""), done.msgClass);
    check("无 agent_end 的 completed：结论槽逐字而非瞬显", appearAt !== null && !immediateFull && span >= 900, `跨度 ${span}ms`);
    await close();
  }

  // 5) run_finished 早于 200ms 定时器且 finalText 长 1 字：续播不瞬显。
  {
    const runId = "run_tw_plus1";
    const { page, close } = await openPage({ runId });
    await startRun(page, runId);
    const baseText = makeText(100);
    await page.evaluate((text) => window.__oawChatEvents.handle({ type: "assistant_final", data: { text, runId: "run_tw_plus1" } }), baseText);
    await sleep(30);
    await page.evaluate(() => window.__oawChatEvents.handle({ type: "agent_end", data: { turns: 1, tools: 0, durationMs: 2000, settledFinal: true } }));
    await sleep(80);
    await page.evaluate((text) => window.__oawChatEvents.handle({ type: "run_finished", data: { runId: "run_tw_plus1", status: "completed", finalText: text, artifacts: [] } }), `${baseText}补`);
    const target = normLen(`${baseText}补`);
    // 等待结论槽出现并采样：出现后 200ms 内不应整段铺满（含 +1 字变化）。
    let sawSlot = false;
    let snapped = false;
    const samples = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 2500) {
      const s = await page.evaluate(() => window.__twState());
      if (s.revealing || s.slotLen > 0) {
        sawSlot = true;
        samples.push(s.slotLen);
        if (s.slotLen >= target && samples.length <= 2) snapped = true;
      }
      if (sawSlot && s.slotLen >= target) break;
      await sleep(40);
    }
    check("早到 run_finished：结论槽立即出现（不等 200ms 定时器）", sawSlot, JSON.stringify(samples.slice(0, 6)));
    check("finalText +1 字：续播不瞬显、不从 0 重播", !snapped, JSON.stringify(samples.slice(0, 8)));
    check("最终达到完整终稿", samples[samples.length - 1] >= target, `末样本 ${samples[samples.length - 1]}/${target}`);
    await close();
  }

  // 6) reducedMotion：立即全文。
  {
    const runId = "run_tw_reduced";
    const { page, close } = await openPage({ runId, reducedMotion: true });
    await startRun(page, runId);
    const finalText = makeText(93);
    await page.evaluate((text) => window.__oawChatEvents.handle({ type: "assistant_final", data: { text, runId: "run_tw_reduced" } }), finalText);
    await sleep(30);
    await page.evaluate(() => window.__oawChatEvents.handle({ type: "agent_end", data: { turns: 1, tools: 0, durationMs: 2000, settledFinal: true } }));
    await page.waitForSelector('[data-final-answer-slot="true"]', { timeout: 4000 });
    await sleep(80);
    const s = await page.evaluate(() => window.__twState());
    check("reducedMotion：结论槽直接全文（无逐字）", !s.revealing && s.slotLen >= normLen(finalText) - 2, `revealing=${s.revealing} slot=${s.slotLen}/${normLen(finalText)}`);
    await close();
  }
} catch (error) {
  failed += 1;
  console.error(`\n[异常] ${String(error?.stack || error)}`);
} finally {
  try { await browser.close(); } catch {}
}

if (failed) {
  console.error(`\n✗ 结论打字机回归测试失败 ${failed} 项`);
  process.exit(1);
}
console.log("\n✓ 结论打字机回归测试全部通过");
