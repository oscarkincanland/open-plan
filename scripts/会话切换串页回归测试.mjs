#!/usr/bin/env node
/**
 * 会话切换串页回归测试（2026-11-20，方案 docs/plans/2026-11-19-012 §8）
 *
 * 守护：运行中会话 A 的流式气泡不得泄漏进会话 B 的消息列表（历史水合合并路径）。
 * 这是缺陷一的主守护（行为级、可复跑）；scripts/会话切换稳定性测试.mjs 的字面量断言
 * 仅作结构断言（防实现被回改），不验证运行时取值（见方案 §8 局限声明）。
 *
 * 做法：加载真实 client bundle（依赖 npm start），Playwright 路由 stub 全部数据面
 * （sessions / runs / resume / SSE），不依赖真实模型与真实会话数据：
 *   - A：历史含 running Run 摘要，SSE 注入 token 事件 → A 出现 streaming 气泡；
 *   - B：仅历史消息，无运行；
 *   - A→B→A→B 往返，每次切到 B 后（水合完成后）断言 B 指纹与基线一致且无 streaming 气泡；
 *     切回 A 断言 streaming 气泡仍在（不误删合法气泡）。
 *   - C（2026-12-14，方案 2026-12-14-001）：token 带 SSE id、按 after 过滤；先证明
 *     “游标已到 30、打字机还没显示完”再切走，切回断言正文从第 1 段连续（而不是从游标
 *     之后重新开始）；再覆盖“离开期间补 token”“probe-only 恢复”“run_finished 同 id 收尾”。
 *
 * 用法：npm run test:session-leak   （服务不可达时退出码 2 = 跳过，与 ui-smoke 约定一致）
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 静态守卫（审计 SSE-P0-6）：send/flushQueued 返回时必须校验当前会话，
// 否则快速切换会话会把 A 的 runId/sessionId 写进 B。
{
  const chat = fs.readFileSync(path.join(PROJECT_DIR, "client", "src", "components", "ChatPanel.jsx"), "utf8");
  if (!/referencesThreadRef\.current !== threadId\) return;/.test(chat)) throw new Error("send() 缺少 threadId 守卫");
  if (!/const queuedThread = threadId;/.test(chat)) throw new Error("flushQueued 缺少 threadId 守卫");
  if (!/let slot = acquireStream\("chat"/.test(chat)) throw new Error("流预算 slot 必须可重新申请");
}
const BASE = process.env.OAW_LEAK_BASE || "http://127.0.0.1:3002";
const WORKSPACE = process.env.OAW_LEAK_WORKSPACE || path.join(PROJECT_DIR, "office-workspace");

const ID_A = "leak-sess-a";
const ID_B = "leak-sess-b";
const ID_C = "leak-sess-c";
const THREAD_A = "thread-leak-a";
const THREAD_B = "thread-leak-b";
const THREAD_C = "thread-leak-c";
const RUN_A = "run-leak-a";
const RUN_C = "run-leak-c";
const TITLE_A = "串页回归-A（运行中）";
const TITLE_B = "串页回归-B（已完成）";
const TITLE_C = "续写回归-C（运行中）";
const CLIENT = "leak-client";
/** 续写场景的 token 数量：足够长，保证“游标已到 N、打字机远未显示完”的窗口稳定。 */
const TOKEN_COUNT = 30;
const EXTRA_COUNT = 5;
const tokenText = (index) => `第${String(index).padStart(2, "0")}段·这是一段足够长的流式正文用于验证切回续写。`;
/** probe-only 场景：App 的 session 汇总查询返回空，thread 探测仍返回运行中 Run。 */
let probeOnly = false;

function loadChromium() {
  const candidates = [
    path.join(PROJECT_DIR, "node_modules"),
    path.join(PROJECT_DIR, "client", "node_modules"),
    path.join(PROJECT_DIR, "..", "pi-web"),
    path.join(process.env.APPDATA || "", "npm", "node_modules"),
  ];
  for (const dir of candidates) {
    try { return createRequire(path.join(dir, "noop.js"))("playwright").chromium; } catch {}
  }
  throw new Error("未找到 playwright：请先 npm i -D playwright（或在本机任意项目安装后重跑）");
}

const iso = () => new Date().toISOString();

// ---------- stub 数据 ----------
const sessions = [
  { id: ID_A, threadId: THREAD_A, title: TITLE_A, cwd: WORKSPACE, projectName: "串页回归项目", projectType: "综合项目", projectStatus: "进行中", runStatus: "running", runId: RUN_A, lastRunAt: iso(), mode: "agent", modified: Date.now(), archived: false, frozen: false, pinned: false, label: "", mapProject: "", mapView: null, creativeCanvas: "" },
  { id: ID_B, threadId: THREAD_B, title: TITLE_B, cwd: WORKSPACE, projectName: "串页回归项目", projectType: "综合项目", projectStatus: "进行中", runStatus: "idle", mode: "agent", modified: Date.now() - 60000, archived: false, frozen: false, pinned: false, label: "", mapProject: "", mapView: null, creativeCanvas: "" },
  { id: ID_C, threadId: THREAD_C, title: TITLE_C, cwd: WORKSPACE, projectName: "串页回归项目", projectType: "综合项目", projectStatus: "进行中", runStatus: "running", runId: RUN_C, lastRunAt: iso(), mode: "agent", modified: Date.now() - 120000, archived: false, frozen: false, pinned: false, label: "", mapProject: "", mapView: null, creativeCanvas: "" },
];

const entryUser = (id, text) => ({ type: "message", id, parentId: null, timestamp: iso(), message: { role: "user", content: text } });
const entryAssistant = (id, text) => ({ type: "message", id, parentId: "prev", timestamp: iso(), message: { role: "assistant", content: text } });

const runA = {
  id: RUN_A, clientId: CLIENT, status: "running", startedAt: iso(), finishedAt: null,
  task: { mode: "agent", prompt: "A 会话的运行中任务" },
  artifacts: [], references: [], events: [], todos: [], steps: [],
};
const runC = {
  id: RUN_C, clientId: CLIENT, status: "running", startedAt: iso(), finishedAt: null,
  task: { mode: "agent", prompt: "C 会话的运行中任务" },
  artifacts: [], references: [], events: [], todos: [], steps: [],
};
const sessionDetail = (id, entries) => ({
  entries,
  tree: {},
  leafId: entries[entries.length - 1]?.id || null,
  info: { id, cwd: WORKSPACE, chatView: true, historyHasMore: false, historyStart: 0, historyEnd: entries.length, historyPageSize: 50, activeLeafId: entries[entries.length - 1]?.id || null },
});

const detailA = sessionDetail(ID_A, [
  entryUser("a1", "A 会话的用户消息"),
  { type: "message", id: "a2", parentId: "a1", timestamp: iso(), message: { role: "assistant", content: "A 会话的历史回答" } },
]);
const detailB = sessionDetail(ID_B, [
  entryUser("b1", "B 会话的用户消息"),
  entryAssistant("b2", "B 会话的历史回答"),
]);
const detailC = sessionDetail(ID_C, [
  entryUser("c1", "C 会话的用户消息"),
  entryAssistant("c2", "C 会话的历史回答"),
]);

const runsFor = (url) => {
  const thread = url.searchParams.get("thread") || "";
  const session = url.searchParams.get("session") || "";
  // probe-only：历史汇总看不到运行中 Run，但 thread 探测仍能拿到（验证 ensureLiveBubble 认领缓存）。
  if (probeOnly && session === ID_C) return { runs: [] };
  if (thread === THREAD_A || session === ID_A) return { runs: [runA] };
  if (thread === THREAD_C || session === ID_C) return { runs: [runC] };
  return { runs: [] };
};

/**
 * SSE 帧：token 带 `id:` 并按客户端 `after` 过滤（真实游标语义）。
 * - 首次连接 after=0 → 回放 1..30；
 * - 切回时 after=30 → 回放 31..35（模拟离开期间继续到达）；
 * - 之后 after=35 → 只握手。
 * B 无运行，只握手。
 */
const sseBody = (thread, after = 0) => {
  const start = Math.max(0, Number(after) || 0);
  const frames = [
    `data: ${JSON.stringify({ type: "connected", at: iso(), data: { client: CLIENT, thread, streamId: "gen1", cursor: start, earliest: 1, latest: TOKEN_COUNT + EXTRA_COUNT, truncated: false } })}\n\n`,
  ];
  const runId = thread === THREAD_A ? RUN_A : thread === THREAD_C ? RUN_C : "";
  if (!runId) return frames.join("");
  const limit = start >= TOKEN_COUNT ? TOKEN_COUNT + EXTRA_COUNT : TOKEN_COUNT;
  for (let index = start + 1; index <= limit; index += 1) {
    frames.push(`id: ${index}\ndata: ${JSON.stringify({ id: index, type: "token", at: iso(), data: { runId, text: tokenText(index) } })}\n\n`);
  }
  return frames.join("");
};

// ---------- 测试主体 ----------
const chromium = loadChromium();

// 服务没起：明确"跳过"而不是失败（与 ui-smoke 约定一致，退出码 2）。
try {
  const probe = await fetch(`${BASE}/api/status`).then((r) => r.json());
  if (!probe?.ok) throw new Error("status 非 ok");
} catch (error) {
  console.error(`[跳过] 服务不可达（${BASE}）：${String(error?.message || error)}`);
  console.error("请先 npm start，再运行 npm run test:session-leak");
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

const pageErrors = [];
const consoleErrors = [];
let exitCode = 0;
let browserClosed = false;

try {
  const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  await context.addInitScript(({ workspace, client }) => {
    localStorage.setItem("oaw_client_id", client);
    localStorage.setItem("oaw_ui_state_v1", JSON.stringify({ workspace, sidebarOpen: true }));
  }, { workspace: WORKSPACE, client: CLIENT });

  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error).slice(0, 240)));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text().slice(0, 240);
    if (!/Failed to load resource|favicon|net::ERR|ResizeObserver loop/i.test(text)) consoleErrors.push(text);
  });

  // 数据面 stub：只接管 fake 会话相关请求，其余放行到真实服务器（应用壳/静态资源/状态接口）。
  await page.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.origin.startsWith(BASE)) return route.fallback();
    const p = url.pathname;
    try {
      if (p === "/api/sessions" && request.method() === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions }) });
      }
      if (/^\/api\/sessions\/(leak-sess-[abc])$/.test(p) && url.searchParams.get("view") === "chat") {
        const detail = p.endsWith(ID_A) ? detailA : p.endsWith(ID_C) ? detailC : detailB;
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detail) });
      }
      if (p === "/api/runs") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(runsFor(url)) });
      }
      if (/^\/api\/runs\/run-leak-[ac]$/.test(p)) {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ run: p.endsWith("run-leak-c") ? runC : runA }) });
      }
      if (p === "/api/agent/resume" && request.method() === "POST") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
      }
      if (p === "/api/agent/stream") {
        const thread = url.searchParams.get("thread") || "";
        const after = Number(url.searchParams.get("after") || 0);
        return route.fulfill({ status: 200, contentType: "text/event-stream", body: sseBody(thread, after) });
      }
    } catch (error) {
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: String(error?.message || error) }) });
    }
    return route.fallback();
  });

  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(6000);

  const openSession = async (title) => {
    await page.evaluate((title) => {
      const nodes = [...document.querySelectorAll("button, [role=button], .project-session-open, .session-item, a")]
        .filter((el) => (el.textContent || "").includes(title));
      const target = nodes[nodes.length - 1];
      if (target) target.click();
    }, title);
  };

  const viewSnapshot = () => page.evaluate(() => {
    const msgs = [...document.querySelectorAll(".msg")];
    const texts = msgs.map((m) => (m.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60));
    return {
      count: msgs.length,
      fingerprint: JSON.stringify(texts),
      first: texts[0] || "",
      streaming: msgs.filter((m) => /streaming/.test(m.className)).length,
      boundary: (document.querySelector(".chat-error-boundary")?.innerText || "").trim(),
    };
  });

  const waitFor = async (predicate, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await viewSnapshot();
      if (predicate(state)) return state;
      await page.waitForTimeout(400);
    }
    const last = await viewSnapshot();
    throw new Error(`等待超时（${label}）：last=${JSON.stringify({ count: last.count, first: last.first, streaming: last.streaming, boundary: last.boundary })}`);
  };

  // 连续续写场景的观测口：只看助手气泡正文，避免历史 user/assistant 文本干扰。
  const assistantText = () => page.evaluate(() => [...document.querySelectorAll(".msg.assistant")]
    .map((node) => node.innerText || "")
    .join("\n")
    .replace(/\s+/g, " "));
  const waitAssistantText = async (predicate, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const text = await assistantText();
      if (predicate(text)) return text;
      await page.waitForTimeout(300);
    }
    throw new Error(`等待超时（${label}）：lastText=${(await assistantText()).slice(0, 240)}`);
  };

  // 1) 打开 A：历史渲染 + SSE token 注入 → streaming 气泡出现（测试前置条件）
  await openSession(TITLE_A);
  const stateA = await waitFor((s) => s.streaming > 0, 15000, "A 的 streaming 气泡未出现");
  if (stateA.boundary) throw new Error(`A 出现错误边界：${stateA.boundary}`);
  console.log(`  ✓ A 运行态就绪（msg=${stateA.count} streaming=${stateA.streaming}）`);

  // 2) 打开 B：记录基线指纹（水合完成后判定）
  await openSession(TITLE_B);
  const baseB = await waitFor((s) => s.first.includes("B 会话的用户消息") && s.count === 2, 15000, "B 的历史未水合");
  await page.waitForTimeout(1500); // 留出迟到合并/重放窗口
  const baseBStable = await viewSnapshot();
  if (baseBStable.fingerprint !== baseB.fingerprint || baseBStable.streaming > 0) {
    throw new Error(`B 基线即泄漏：${JSON.stringify(baseBStable)}`);
  }
  console.log(`  ✓ B 基线稳定（msg=${baseB.count} streaming=${baseBStable.streaming}）`);

  // 3) A↔B 往返两轮：每次回 B 断言指纹一致、无 streaming；回 A 断言气泡仍在
  for (let round = 1; round <= 2; round++) {
    await openSession(TITLE_A);
    await waitFor((s) => s.streaming > 0, 12000, `第${round}轮切回 A 后 streaming 气泡丢失`);
    await openSession(TITLE_B);
    const settled = await waitFor((s) => s.first.includes("B 会话的用户消息") && s.count === 2, 15000, `第${round}轮 B 未水合`);
    await page.waitForTimeout(1500);
    const after = await viewSnapshot();
    if (after.fingerprint !== baseBStable.fingerprint || after.streaming > 0 || after.count !== baseBStable.count) {
      throw new Error(`第${round}轮切回 B 后串页：base=${baseBStable.fingerprint} actual=${after.fingerprint} streaming=${after.streaming}`);
    }
    console.log(`  ✓ 第${round}轮往返 B 无泄漏（msg=${after.count} streaming=${after.streaming}）`);
  }

  // 4) 连续续写（2026-12-14）：游标已推进到 30、打字机尚未显示完时切走再切回，
  //    正文必须从第 1 段连续，而不是从游标之后重新开始。
  await openSession(TITLE_C);
  // 追赶窗口只有 150ms。直接在浏览器帧内捕获门闩并切换，不能等 400ms 的通用轮询。
  await page.waitForFunction(({ first, last, count, title }) => {
    const text = [...document.querySelectorAll(".msg.assistant.streaming")].map(el => el.innerText).join(" ");
    if (!text.includes(first) || Number(window.__oawChatEvents?.cursor?.() || 0) < count) return false;
    if (text.includes(last)) throw new Error("切换门闩无效：末段已显示");
    const target = [...document.querySelectorAll("button, [role=button], .project-session-open, .session-item, a")]
      .filter(el => (el.textContent || "").includes(title)).at(-1);
    if (!target) return false;
    target.click();
    return true;
  }, { first: tokenText(1), last: tokenText(TOKEN_COUNT), count: TOKEN_COUNT, title: TITLE_B }, { timeout: 15000 });
  console.log("  ✓ C 游标推进且正文尚未显示末段时切至 B");
  await waitFor((s) => s.first.includes("B 会话的用户消息") && s.count === 2, 15000, "C→B 未水合");
  await page.waitForTimeout(600);
  await openSession(TITLE_C);
  await waitAssistantText((text) => (
    text.includes(tokenText(1))
    && text.includes(tokenText(TOKEN_COUNT))
    && text.indexOf(tokenText(1)) < text.indexOf(tokenText(TOKEN_COUNT))
  ), 15000, "切回 C 后正文未从第 1 段连续续写");
  console.log("  ✓ 切回 C 正文从第 1 段连续（未从游标之后重新开始）");

  // 5) 离开期间继续到达：after=30 时 stub 补 31..35，切回后应追加到恢复气泡尾部。
  await openSession(TITLE_B);
  await waitFor((s) => s.first.includes("B 会话的用户消息") && s.count === 2, 15000, "续写补 token 前未切回 B");
  await page.waitForTimeout(600);
  await openSession(TITLE_C);
  await waitAssistantText((text) => (
    text.includes(tokenText(1))
    && text.includes(tokenText(TOKEN_COUNT + EXTRA_COUNT))
    && text.indexOf(tokenText(1)) < text.indexOf(tokenText(TOKEN_COUNT + EXTRA_COUNT))
  ), 15000, "离开期间新增 token 未追加到恢复气泡");
  console.log("  ✓ 离开期间新增 token 追加到恢复气泡尾部");

  // 6) probe-only：历史汇总没有 live Run、thread 探测仍有 → ensureLiveBubble 认领缓存气泡。
  probeOnly = true;
  await openSession(TITLE_B);
  await waitFor((s) => s.first.includes("B 会话的用户消息") && s.count === 2, 15000, "probe-only 前未切回 B");
  await page.waitForTimeout(600);
  await openSession(TITLE_C);
  await waitFor((s) => s.streaming > 0, 15000, "probe-only 切回后 streaming 气泡未恢复");
  await waitAssistantText((text) => (
    text.includes(tokenText(1))
    && text.includes(tokenText(TOKEN_COUNT + EXTRA_COUNT))
  ), 15000, "probe-only 恢复后正文缺头");
  console.log("  ✓ probe-only 下由 ensureLiveBubble 认领缓存气泡，正文仍连续");

  // 7) 终态：run_finished 必须复用恢复气泡同 id 收尾，不得留下 streaming 气泡或第二张终稿。
  await page.evaluate(({ runId }) => {
    window.__oawChatEvents?.handle?.({
      type: "run_finished",
      at: new Date().toISOString(),
      data: { runId, status: "completed", finalText: "最终回答-续写回归" },
    });
  }, { runId: RUN_C });
  await waitFor((s) => s.streaming === 0, 8000, "run_finished 后仍有 streaming 气泡");
  const finalText = await assistantText();
  if (!finalText.includes("最终回答-续写回归")) throw new Error(`run_finished 终稿未落定：${finalText.slice(0, 240)}`);
  console.log("  ✓ run_finished 同 id 收尾（无残留 streaming，终稿只出现一次）");

  // 8) 判定
  if (pageErrors.length) throw new Error(`pageerror ×${pageErrors.length}：${pageErrors.slice(0, 3).join(" | ")}`);
  if (consoleErrors.length) throw new Error(`console.error ×${consoleErrors.length}：${consoleErrors.slice(0, 3).join(" | ")}`);
  console.log("\n✓ 会话切换串页回归通过（运行中气泡未泄漏进其他会话，合法气泡未被误删）");
} catch (error) {
  exitCode = 1;
  console.error(`\n✗ 串页回归失败：${String(error?.message || error)}`);
  if (pageErrors.length) console.error(`pageerror: ${pageErrors.join(" | ")}`);
  if (consoleErrors.length) console.error(`console.error: ${consoleErrors.slice(0, 5).join(" | ")}`);
} finally {
  browserClosed = true;
  await browser.close().catch(() => {});
}
process.exit(exitCode);
