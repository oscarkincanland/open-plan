#!/usr/bin/env node
/**
 * 会话流逐轮渲染真实浏览器验收（2026-12-08，ZCode 1:1）。
 *
 * 用户口径：
 *   1. 每轮的小总结（旁白）必须和这一轮的工具/计数行放在一起，不能把整条消息的旁白堆到末尾；
 *   2. 旁白与「已查阅 N 项 · 已执行 N 命令」这行不做字重区分（都 400），
 *      只用颜色深浅区分（旁白 --text / 计数行 --muted）。
 *
 * 做法：走线上的 `window.__oawChatEvents.handle` 事件入口注入一个两轮 Run
 * （旁白 + 工具 + 无旁白续跑），在运行中与结束后分别读取真实 DOM 的
 * 文字顺序、字重、字号，断言与 ZCode 一致的层级。
 *
 * 用法: node scripts/会话流逐轮渲染测试.mjs
 * 依赖：服务已启动（默认 http://127.0.0.1:3002）+ playwright（与 test:ui-smoke 同源）。
 */
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";
const RUN_ID = "run_turn_render_test";
const SHOT = process.env.OAW_TURN_RENDER_SHOT || path.join(os.tmpdir(), `oaw-turn-render-${Date.now()}.png`);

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

const FINAL_TEXT = "FINAL_ANSWER_MARKER 结论：都市圈交通一体化政策口径已核对完毕。";

let sessionId = "";
try {
  const created = await fetch(`${BASE}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: "turn-render-test" }),
  }).then((r) => r.json()).catch(() => null);
  sessionId = String(created?.id || "");
  if (!sessionId) throw new Error("无法创建测试会话");

  const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, reducedMotion: "reduce" });
  await context.addInitScript(({ id }) => {
    localStorage.setItem("oaw_client_id", "turn-render-test");
    localStorage.setItem("oaw_thread_id", id);
  }, { id: sessionId });
  // 走真实发送链路建立带 runId 的运行中气泡，但把 /api/agent/prompt 拦成假受理：
  // 不调用真实模型，后续时间线全部由 __oawChatEvents 注入（与 SSE 同一条事件处理器）。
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
  const readBlocks = () => page.evaluate(() => [...document.querySelectorAll(".tl-turn-block")].map((block) => {
    const narration = block.querySelector(".tl-turn-narration");
    const summary = block.querySelector(".tl-turn-summary");
    const narrationBody = narration?.querySelector(".markdown-body") || narration;
    const nStyle = narrationBody ? getComputedStyle(narrationBody) : null;
    const sStyle = summary ? getComputedStyle(summary) : null;
    return {
      text: String(block.innerText || "").replace(/\s+/g, " ").trim(),
      narrationText: String(narration?.innerText || "").replace(/\s+/g, " ").trim(),
      summaryText: String(summary?.innerText || "").replace(/\s+/g, " ").trim(),
      narrationBeforeSummary: narration && summary
        ? Boolean(narration.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING)
        : null,
      narrationWeight: nStyle?.fontWeight || "",
      narrationSize: nStyle?.fontSize || "",
      narrationColor: nStyle?.color || "",
      narrationPaddingBottom: nStyle ? getComputedStyle(narrationBody.parentElement || narrationBody).paddingBottom : "",
      marginTop: getComputedStyle(block).marginTop,
      hasNarration: block.classList.contains("has-narration"),
      summaryWeight: sStyle?.fontWeight || "",
      summarySize: sStyle?.fontSize || "",
      summaryColor: sStyle?.color || "",
    };
  }));

  try {
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(7000);
    await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), { timeout: 15000 });

    // 用真实发送链路建立运行中气泡（runId 由假受理响应写回），不再依赖测试专用状态。
    await page.locator('[data-ui-id="composer-input"]').fill("跑一个逐轮渲染验收");
    await page.locator(".send-btn").click();
    await page.waitForFunction(() => document.querySelectorAll(".msg.assistant").length > 0, { timeout: 8000 });
    await page.waitForTimeout(300);

    // 第 1 轮：旁白 + read。第 2 轮：旁白 + bash。第 3 轮：只补一个 write，无旁白（应并入第 2 块）。
    const send = (type, data = {}) => push(type, data);
    await send("turn_started", { runId: RUN_ID });
    await send("thinking", { runId: RUN_ID, text: "ROUND_ONE_THINK 先想一下政策检索词。" });
    await send("token", { runId: RUN_ID, text: "ROUND_ONE 第一轮：先查一下政策原文。\n\n" });
    await page.waitForTimeout(350);
    // 模拟 write 工具参数还在流式（tool_start 之前）：活动行应显示“正在写入文件 +N 字符”。
    await send("tool_call_progress", { runId: RUN_ID, phase: "start", toolCallId: "tc_write_stream", name: "write" });
    await send("tool_call_progress", { runId: RUN_ID, phase: "delta", toolCallId: "tc_write_stream", name: "write", deltaLength: 600 });
    await send("tool_call_progress", { runId: RUN_ID, phase: "delta", toolCallId: "tc_write_stream", name: "write", deltaLength: 800 });
    await page.waitForTimeout(220);
    const pendingWrite = await page.evaluate(() => ({
      text: String(document.querySelector(".tl-live-activity")?.innerText || "").replace(/\s+/g, " ").trim(),
      size: String(document.querySelector(".tl-live-activity-size")?.innerText || "").trim(),
    }));
    check("写入参数流式：活动行显示正在写入 +N 字符", /正在写入文件/.test(pendingWrite.text) && /\+1,400/.test(pendingWrite.text), JSON.stringify(pendingWrite));
    await send("tool_start", { runId: RUN_ID, toolCallId: "tc_read_1", name: "read", input: { file_path: "policy.md" } });
    await page.waitForTimeout(250);

    // 当前轮只保留一条活动行扫描（工具卡默认收起）；轮摘要行给出思考/查询/执行/修改计数。
    const whileRunning = await page.evaluate(() => ({
      rows: document.querySelectorAll(".tl-live-row").length,
      running: document.querySelectorAll(".tl-live-row.is-running").length,
      runLevel: document.querySelectorAll(".tl-list > .tl-live-stack").length,
      blockLevel: document.querySelectorAll(".tl-turn-block .tl-live-stack").length,
      headers: document.querySelectorAll(".msg.assistant .msg-header").length,
      elapsed: document.querySelectorAll(".msg.assistant .msg-run-elapsed").length,
      hasElapsedText: /已运行/.test(String(document.querySelector(".msg.assistant")?.innerText || "")),
    }));
    check("运行中：当前轮用一条 Run 级活动行表达", whileRunning.rows === 1 && whileRunning.running === 1 && whileRunning.runLevel === 1 && whileRunning.blockLevel === 0, JSON.stringify(whileRunning));
    check("运行中：不显示消息头 / 已运行行", whileRunning.headers === 0 && whileRunning.elapsed === 0 && whileRunning.hasElapsedText === false, JSON.stringify(whileRunning));
    const align = await page.evaluate(() => {
      const left = (sel) => {
        const el = document.querySelector(sel);
        return el ? Math.round(el.getBoundingClientRect().left) : null;
      };
      return {
        narration: left(".tl-turn-narration .markdown-body p") ?? left(".tl-turn-narration .markdown-body"),
        summaryIcon: left(".tl-turn-summary .tl-turn-stat-icon"),
        summaryText: left(".tl-turn-summary .tl-turn-stat-text"),
        liveIcon: left(".tl-live-activity-icon"),
        liveText: left(".tl-live-activity-label"),
      };
    });
    check(
      "运行中：轮旁白贴容器左缘，活动行与轮摘要文字同轴（2026-12-21 左对齐口径）",
      Math.abs(align.narration - align.summaryIcon) <= 1
        && Math.abs(align.liveIcon - align.summaryIcon) <= 1
        && Math.abs(align.liveText - align.summaryText) <= 1,
      JSON.stringify(align),
    );
    const activeSummary = await page.evaluate(() => {
      const blocks = [...document.querySelectorAll(".tl-turn-block")];
      const active = blocks[blocks.length - 1];
      return String(active?.querySelector(".tl-turn-summary")?.innerText || "").replace(/\s+/g, " ").trim();
    });
    check("运行中：轮摘要含思考次数（思考 1 次）", /思考 1 次/.test(activeSummary), activeSummary);
    check("运行中：轮摘要含查询次数（已查阅 1 项）", /已查阅 1 项/.test(activeSummary), activeSummary);
    const readActiveDetail = () => page.evaluate(() => {
      const blocks = [...document.querySelectorAll(".tl-turn-block")];
      const active = blocks[blocks.length - 1];
      const turn = active?.querySelector(".tl-turn");
      const body = active?.querySelector(".tl-turn-body");
      return {
        open: Boolean(turn?.classList.contains("open")),
        hidden: Boolean(body?.hasAttribute("hidden")),
        toolCards: active?.querySelectorAll(".tool-card").length || 0,
        rows: document.querySelectorAll(".tl-live-row").length,
        running: document.querySelectorAll(".tl-live-row.is-running").length,
        runLevel: document.querySelectorAll(".tl-list > .tl-live-stack").length,
      };
    });
    const collapsed = await readActiveDetail();
    check("运行中：已完成轮默认完整折叠（工具卡隐藏）", collapsed.open === false && collapsed.hidden === true, JSON.stringify(collapsed));
    // 用户手动展开明细 → 工具卡可见，活动行隐藏（同一时刻只保留一种“当前活动”表达）。
    await page.evaluate(() => {
      const blocks = [...document.querySelectorAll(".tl-turn-block")];
      blocks[blocks.length - 1]?.querySelector(".tl-turn-summary")?.click();
    });
    await page.waitForTimeout(400);
    const expanded = await readActiveDetail();
    check("展开明细后：工具卡可见、活动行隐藏", expanded.open === true && expanded.hidden === false && expanded.toolCards > 0 && expanded.rows === 0, JSON.stringify(expanded));
    await page.evaluate(() => {
      const blocks = [...document.querySelectorAll(".tl-turn-block")];
      blocks[blocks.length - 1]?.querySelector(".tl-turn-summary")?.click();
    });
    await page.waitForTimeout(400);
    const reCollapsed = await readActiveDetail();
    check("再次收起：活动行恢复", reCollapsed.open === false && reCollapsed.running === 1 && reCollapsed.rows === 1, JSON.stringify(reCollapsed));
    const runningShot = SHOT.replace(/\.png$/i, "-running.png");
    await page.screenshot({ path: runningShot });
    console.log(`  [截图] ${runningShot}`);

    await send("tool_end", { runId: RUN_ID, toolCallId: "tc_read_1", name: "read", result: "ok" });
    await page.waitForTimeout(520);
    const afterToolEnd = await page.evaluate(() => ({
      rows: document.querySelectorAll(".tl-live-row").length,
      running: document.querySelectorAll(".tl-live-row.is-running").length,
    }));
    check("工具结束后：活动行保留静态完成态、不再扫光", afterToolEnd.rows === 1 && afterToolEnd.running === 0, JSON.stringify(afterToolEnd));

    // 下一轮开始：新的思考/工具按时间顺序滚动替换上一行（不是静默消失）。
    await send("turn_started", { runId: RUN_ID });
    await send("thinking", { runId: RUN_ID, text: "ROUND_TWO_THINK 换一个检索词。" });
    await send("token", { runId: RUN_ID, text: "ROUND_TWO 第二轮：第一轮没搜到关键条款，换个检索词再来一次。\n\n" });
    await page.waitForTimeout(400);
    const whileText = await page.evaluate(() => ({
      rows: document.querySelectorAll(".tl-live-row").length,
      running: document.querySelectorAll(".tl-live-row.is-running").length,
      text: String(document.querySelector(".tl-live-row")?.innerText || "").replace(/\s+/g, " ").trim(),
    }));
    check("下一轮：活动行被新的思考替换（按时间顺序）", whileText.rows === 1 && /ROUND_TWO_THINK/.test(whileText.text), JSON.stringify(whileText));

    await send("tool_start", { runId: RUN_ID, toolCallId: "tc_bash_2", name: "bash", input: { command: "rg 都市圈 policy/" } });
    await send("tool_end", { runId: RUN_ID, toolCallId: "tc_bash_2", name: "bash", result: "ok" });
    await page.waitForTimeout(450);

    await send("turn_started", { runId: RUN_ID });
    // write 参数流式：活动行先显示“正在写入文件 +N 字符”，tool_start 后切到路径 + 内容长度。
    await send("tool_call_progress", { runId: RUN_ID, phase: "start", toolCallId: "tc_write_3", name: "write" });
    await send("tool_call_progress", { runId: RUN_ID, phase: "delta", toolCallId: "tc_write_3", name: "write", deltaLength: 400 });
    await send("tool_call_progress", { runId: RUN_ID, phase: "delta", toolCallId: "tc_write_3", name: "write", deltaLength: 600 });
    await page.waitForTimeout(220);
    const pendingWrite2 = await page.evaluate(() => ({
      text: String(document.querySelector(".tl-live-activity")?.innerText || "").replace(/\s+/g, " ").trim(),
      size: String(document.querySelector(".tl-live-activity-size")?.innerText || "").trim(),
    }));
    check("写入参数流式：第二轮累计 +1,000 字符", /正在写入文件/.test(pendingWrite2.text) && /\+1,000/.test(pendingWrite2.text), JSON.stringify(pendingWrite2));
    const pendingShot = SHOT.replace(/\.png$/i, "-write-pending.png");
    await page.screenshot({ path: pendingShot });
    console.log(`  [截图] ${pendingShot}`);
    await send("tool_start", { runId: RUN_ID, toolCallId: "tc_write_3", name: "write", input: { file_path: "outline.md", content: "x".repeat(2400) } });
    await page.waitForTimeout(220);
    const writeRow = await page.evaluate(() => ({
      text: String(document.querySelector(".tl-live-activity")?.innerText || "").replace(/\s+/g, " ").trim(),
      size: String(document.querySelector(".tl-live-activity-size")?.innerText || "").trim(),
    }));
    check("写入工具开始后：活动行显示路径与行级统计 +N -M", /正在写入/.test(writeRow.text) && /outline\.md/.test(writeRow.text) && /\+1\b/.test(writeRow.text) && /-0\b/.test(writeRow.text), JSON.stringify(writeRow));
    // 2026-12-21：展开写入工具卡 → 标题 +N -M 与着色 diff 视图（绿色新增行）
    await page.evaluate(() => {
      const blocks = [...document.querySelectorAll(".tl-turn-block")];
      blocks[blocks.length - 1]?.querySelector(".tl-turn-summary")?.click();
    });
    await page.waitForTimeout(350);
    await page.evaluate(() => {
      const blocks = [...document.querySelectorAll(".tl-turn-block")];
      const last = blocks[blocks.length - 1];
      const cards = [...(last?.querySelectorAll(".tool-card") || [])];
      const writeCard = [...cards].reverse().find((card) => /正在写入|已写入/.test(card.querySelector(".tool-phrase")?.textContent || ""));
      writeCard?.querySelector(".tool-header")?.click();
    });
    await page.waitForTimeout(300);
    const writeDiff = await page.evaluate(() => {
      const blocks = [...document.querySelectorAll(".tl-turn-block")];
      const last = blocks[blocks.length - 1];
      const statEl = last?.querySelector(".tool-header-diff");
      const lineEl = last?.querySelector(".tool-diff-line.insert");
      const codeEl = lineEl?.querySelector("code");
      return {
        stat: String(statEl?.textContent || "").replace(/\s+/g, " ").trim(),
        insertLines: last?.querySelectorAll(".tool-diff-line.insert").length || 0,
        deleteLines: last?.querySelectorAll(".tool-diff-line.delete").length || 0,
        text: String(last?.querySelector(".tool-diff")?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60),
        codeColor: codeEl ? getComputedStyle(codeEl).color : "",
      };
    });
    check("展开写入工具卡：显示 +N -M 与绿色着色 diff 行", /\+1\s*-0/.test(writeDiff.stat) && writeDiff.insertLines >= 1 && writeDiff.deleteLines === 0 && /\+/.test(writeDiff.text) && writeDiff.codeColor !== "", JSON.stringify(writeDiff));
    await page.evaluate(() => {
      const blocks = [...document.querySelectorAll(".tl-turn-block")];
      blocks[blocks.length - 1]?.querySelector(".tl-turn-summary")?.click();
    });
    await page.waitForTimeout(250);
    const writeShot = SHOT.replace(/\.png$/i, "-write-progress.png");
    await page.screenshot({ path: writeShot });
    console.log(`  [截图] ${writeShot}`);
    await send("tool_end", { runId: RUN_ID, toolCallId: "tc_write_3", name: "write", result: "ok" });
    await page.waitForTimeout(500);

    const live = await readBlocks();
    check("运行中：旁白按轮分块（2 块，不是整条消息 1 块）", live.length === 2, `blocks=${live.length}`);
    check("运行中：第 1 块只含第 1 轮旁白", /ROUND_ONE/.test(live[0]?.narrationText || "") && !/ROUND_TWO/.test(live[0]?.narrationText || ""), live[0]?.narrationText || "");
    check("运行中：第 1 轮旁白在计数行上方", live[0]?.narrationBeforeSummary === true);
    check("运行中：第 1 轮旁白与「已查阅 1 项」同块", /已查阅 1 项/.test(live[0]?.summaryText || ""), live[0]?.summaryText || "");
    check("运行中：第 2 块只含第 2 轮旁白", /ROUND_TWO/.test(live[1]?.narrationText || "") && !/ROUND_ONE/.test(live[1]?.narrationText || ""), live[1]?.narrationText || "");
    check("运行中：第 2 轮旁白在计数行上方", live[1]?.narrationBeforeSummary === true);
    check("运行中：无旁白的第 3 轮工具并入第 2 块计数行", /已执行 1 命令/.test(live[1]?.summaryText || "") && /已修改 1 文件/.test(live[1]?.summaryText || ""), live[1]?.summaryText || "");
    check("运行中：旁白与计数行同字重（400）", live.every((block) => block.narrationWeight === "400" && block.summaryWeight === "400"), live.map((block) => `${block.narrationWeight}/${block.summaryWeight}`).join(" "));
    check("运行中：仅用颜色深浅区分层级", live.every((block) => block.narrationColor && block.summaryColor && block.narrationColor !== block.summaryColor), live.map((block) => `${block.narrationColor} vs ${block.summaryColor}`).join(" | "));
    check("运行中：每轮旁白 14px（高于计数行）", live.every((block) => block.narrationSize === "14px"), live.map((block) => block.narrationSize).join("/"));
    check("运行中：计数行 13px（低于旁白一档）", live.every((block) => block.summarySize === "13px"), live.map((block) => block.summarySize).join("/"));
    await page.screenshot({ path: SHOT });
    console.log(`  [截图] ${SHOT}`);

    // 终稿 + Run 结束：确认逐轮结构仍在（结束后 live 事件作为回退保留轮次信息），
    // 且旁白落回常规字重。
    await push("run_finished", { runId: RUN_ID, status: "completed", finalText: FINAL_TEXT });
    await page.waitForFunction((marker) => document.body.innerText.includes(marker), FINAL_TEXT.split(" ")[0], { timeout: 8000 });
    await page.waitForTimeout(900);
    const folds = await page.locator(".run-fold").count();
    check("结束后：过程区收进 RunFoldBar", folds > 0, `folds=${folds}`);
    if (folds > 0) {
      await page.locator(".run-fold-head").first().click();
      await page.waitForTimeout(500);
    }
    const settled = await readBlocks();
    check("结束后：逐轮分块仍是 2 块", settled.length === 2, `blocks=${settled.length}`);
    check("结束后：第 2 轮旁白仍在计数行上方", settled[1]?.narrationBeforeSummary === true);
    check("结束后：含旁白的轮块之间 12px（不再挤成一片）", settled.slice(1).every((block) => block.hasNarration && block.marginTop === "12px"), settled.map((block) => `${block.hasNarration}/${block.marginTop}`).join(" "));
    check("结束后：旁白块底部留 6px", settled.every((block) => block.narrationPaddingBottom === "6px"), settled.map((block) => block.narrationPaddingBottom).join("/"));
    check("结束后：旁白保持 400", settled.every((block) => block.narrationWeight === "400"), settled.map((block) => block.narrationWeight).join("/"));
    check("结束后：计数行保持 400", settled.every((block) => block.summaryWeight === "400"), settled.map((block) => block.summaryWeight).join("/"));
    const finalCount = await page.evaluate((marker) => (document.body.innerText || "").split(marker).length - 1, FINAL_TEXT.split(" ")[0]);
    check("结束后：终稿只出现一次", finalCount === 1, `count=${finalCount}`);
    const settledHeader = await page.evaluate(() => ({
      headers: document.querySelectorAll(".msg.assistant .msg-header").length,
      elapsed: document.querySelectorAll(".msg.assistant .msg-run-elapsed").length,
      hasElapsedText: /已运行/.test(String(document.querySelector(".msg.assistant")?.innerText || "")),
    }));
    check("结束后：仍不显示消息头 / 已运行行", settledHeader.headers === 0 && settledHeader.elapsed === 0 && settledHeader.hasElapsedText === false, JSON.stringify(settledHeader));
    const settledShot = SHOT.replace(/\.png$/i, "-settled.png");
    await page.screenshot({ path: settledShot });
    console.log(`  [截图] ${settledShot}`);
    check("无 pageerror", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  } finally {
    try { await context.close(); } catch {}
  }
} catch (error) {
  console.error(`  ✗ 执行失败：${String(error?.message || error)}`);
  failures.push("执行失败");
} finally {
  try { await browser.close(); } catch {}
  if (sessionId) {
    try { await fetch(`${BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }); } catch {}
  }
}

console.log(failures.length ? `\n✗ 会话流逐轮渲染测试存在失败项（${failures.length}）\n` : "\n✓ 会话流逐轮渲染测试全部通过\n");
process.exit(failures.length ? 1 : 0);
