#!/usr/bin/env node
/**
 * 会话/画布并发竞态回归测试（2026-12-15-004 B6–B11）。
 *
 * 结构守卫（Node，始终运行）+ Playwright 路由 stub 行为测试（服务不可达退出码 2）：
 *   1) B6：刷新/同路径重载时，工作区已保存的文档标签不被持久化 effect 抹掉，且右栏首帧收起；
 *   2) B6/B11：A→B 工作区切换不覆盖 B 的 oaw_canvas_v2 标签，文件请求携带新工作区；
 *   3) B9：快速切会话时旧会话的延迟文档不串入新会话、不抢激活；
 *   4) B7：450ms 自动发送窗口内切会话，队首消息保留在原会话队列不丢失；双触发 run_finished 不并发双发；
 *   5) B8/B10/B11：跨会话守卫与图表活动定时器按线程隔离（结构守卫）。
 *
 * 用法: npm run test:session-canvas-race
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(PROJECT_DIR, rel), "utf8").replace(/\r\n/g, "\n");
const appSource = read("client/src/App.jsx");
const chatSource = read("client/src/components/ChatPanel.jsx");
const count = (source, pattern) => (source.match(pattern) || []).length;

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

console.log("\n▶ A. 结构守卫（B6–B11）");

await test("B6 App：工作区真实变化才重置 canvasBooted / 恢复归属，持久化受文档恢复锁保护", () => {
  assert.match(appSource, /if \(!canvasBooted \|\| !currentWorkspace\) return;\s*\n\s*if \(canvasRestoreRef\.current !== currentWorkspace \|\| docRestoringRef\.current\) return;/, "持久化 effect 必须受 canvasRestoreRef 与 docRestoringRef 双守卫");
  assert.match(appSource, /docRestoringRef\.current = savedDocs\.length > 0;/, "restore() 发现待恢复文档时必须上锁");
  assert.ok(count(appSource, /if \(!sameWorkspacePath\([^)]*currentWorkspaceRef\.current\)\) \{/g) >= 3, "refreshWorkspaces / handleSelectSession / 启动恢复必须按真实工作区变化重置");
  assert.match(appSource, /const seq = \+\+docRestoreSeqRef\.current;/, "启动文档恢复需要代际号");
  assert.match(appSource, /if \(docRestoreSeqRef\.current === seq\) \{/, "恢复 finally 只由当前代际解锁");
  assert.match(appSource, /const targetWorkspace = currentWorkspace;/, "恢复循环必须校验目标工作区");
});

await test("B9 restoreSessionDocs 增加代际校验，旧会话文档不再串入新会话", () => {
  const start = appSource.indexOf("const restoreSessionDocs = useCallback");
  const end = appSource.indexOf("const handleChatOpenFile", start);
  const block = appSource.slice(start, end);
  assert.match(block, /const stale = \(\) => loadSeq != null && loadSeq !== sessionLoadSeqRef\.current;/, "缺少代际校验");
  assert.ok(count(block, /if \(stale\(\)\) return;/g) >= 4, "每次 await 前后与最终激活前都要校验代际");
  assert.match(appSource, /restoreSessionDocs\(session, resumedWorkspace, conversationId, loadSeq\)/, "handleSelectSession 应传入本次 loadSeq");
});

await test("B10 chartActivityClearRef 按线程隔离并补齐 effect 清理", () => {
  assert.match(appSource, /chartActivityClearRef\.current\.set\(clearKey, \{ timer, threadId: tid \}\);/, "定时器条目必须携带 threadId");
  assert.match(appSource, /if \(entry\?\.threadId === finishedThreadId\) \{/, "run_finished 只清理本线程的图表活动定时器");
  const cleanupStart = appSource.indexOf("if (canvasRefreshTimerRef.current) {");
  const cleanupBlock = appSource.slice(cleanupStart, cleanupStart + 700);
  assert.match(cleanupBlock, /if \(chartRefreshTimerRef\.current\) \{\s*\n\s*clearTimeout\(chartRefreshTimerRef\.current\);/, "effect cleanup 应清理 chartRefreshTimerRef");
  assert.match(cleanupBlock, /for \(const entry of chartActivityClearRef\.current\.values\(\)\) \{\s*\n\s*clearTimeout\(entry\?\.timer \?\? entry\);/, "effect cleanup 应遍历清理 chartActivityClearRef");
});

await test("B11 三处切工作区同步 currentWorkspaceRef", () => {
  for (const marker of ["const refreshWorkspaces = useCallback", "const handleSelectSession = useCallback", "if (uiRestored) return;"]) {
    const start = appSource.indexOf(marker);
    assert.ok(start >= 0, `未找到 ${marker}`);
    const block = appSource.slice(start, start + 7000);
    assert.match(block, /currentWorkspaceRef\.current = [^;]+;/, `${marker} 附近应同步 currentWorkspaceRef`);
  }
});

await test("B7 ChatPanel：flushQueued 防重入 + 延时后校验，clearQueue/切会话/卸载清理定时器", () => {
  assert.match(chatSource, /if \(flushingQueueRef\.current\) return;/, "缺少防重入锁");
  assert.match(chatSource, /const queuedThread = threadId;/, "保留 queuedThread 守卫字面量");
  assert.match(chatSource, /if \(referencesThreadRef\.current !== queuedThread\) return;/, "定时器触发必须校验会话");
  const flushStart = chatSource.indexOf("const flushQueued = (force = false) => {");
  const flushBlock = chatSource.slice(flushStart, flushStart + 1300);
  assert.ok(flushBlock.indexOf("flushingQueueRef.current = true") < flushBlock.indexOf("window.setTimeout"), "必须先占锁再延时");
  assert.ok(flushBlock.indexOf("const [next, ...rest] = queueRef.current;") > flushBlock.indexOf("window.setTimeout"), "弹队首必须发生在定时器触发且校验通过之后");
  for (const marker of ["const clearQueue = useCallback", "const previous = previousThreadRef.current;"]) {
    const start = chatSource.indexOf(marker);
    assert.ok(start >= 0, `未找到 ${marker}`);
    const block = chatSource.slice(start, start + 1300);
    assert.match(block, /clearTimeout\(flushTimerRef\.current\)|window\.clearTimeout\(flushTimerRef\.current\)/, `${marker} 附近应清理 flushTimerRef`);
  }
  assert.match(chatSource, /clearTimeout\(flushTimerRef\.current\);|window\.clearTimeout\(flushTimerRef\.current\);/, "卸载清理应包含 flushTimerRef");
});

await test("B8 send/stop/armStopConfirm/reconnect 跨会话守卫与状态收口", () => {
  assert.match(chatSource, /const sendThread = threadId;/, "send 应记录发送所属会话");
  assert.match(chatSource, /const reqThread = threadId;/, "stop 应记录停止所属会话");
  const sendStart = chatSource.indexOf("const send = async (overrideText");
  const sendBlock = chatSource.slice(sendStart, chatSource.indexOf("// 中止当前 agent 运行", sendStart));
  assert.ok(count(sendBlock, /runInProgressRef\.current = false;/g) >= 2, "send 的 !res.ok 与 catch 分支都必须收口 runInProgressRef");
  assert.ok(count(sendBlock, /const sameThread = referencesThreadRef\.current === threadId;/g) >= 2, "!res.ok 与 catch 分支必须校验 sameThread 字面量");
  assert.match(sendBlock, /if \(referencesThreadRef\.current !== sendThread\) return;/, "10s 强制重连回调必须校验发送会话");
  assert.match(chatSource, /forceReconnectTimerRef\.current = window\.setTimeout/, "10s 强制重连定时器必须存 ref");
  const stopStart = chatSource.indexOf("const stop = async");
  const stopBlock = chatSource.slice(stopStart, chatSource.indexOf("const updateQueue = useCallback", stopStart));
  assert.ok(count(stopBlock, /if \(referencesThreadRef\.current !== reqThread\) return;/g) >= 3, "stop 异步返回/catch/超时确认均需校验 reqThread");
  assert.match(chatSource, /let handshakeTimer = null;/, "SSE 50s 握手定时器必须存句柄");
  assert.match(chatSource, /if \(handshakeTimer\) clearTimeout\(handshakeTimer\);/, "SSE effect cleanup 必须清理握手定时器");
});

// ---------- B. 浏览器行为测试 ----------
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

const BASE = process.env.OAW_RACE_BASE || "http://127.0.0.1:3002";
const WS_A = process.env.OAW_RACE_WORKSPACE || path.join(PROJECT_DIR, "office-workspace");
const WS_B = path.join(os.tmpdir(), "oaw-race-workspace-b");
const CLIENT = "race-client";
const iso = () => new Date().toISOString();

console.log("\n▶ B. Playwright 路由 stub 行为测试");

let browser = null;
try {
  const probe = await fetch(`${BASE}/api/status`).then((r) => r.json());
  if (!probe?.ok) throw new Error("status 非 ok");
} catch (error) {
  console.error(`[跳过] 服务不可达（${BASE}）：${String(error?.message || error)}`);
  console.error("请先 npm start 并 npm run build，再运行 npm run test:session-canvas-race");
  console.log(`\nA. 结构守卫结果：${failed ? "存在失败" : "全部通过"}（浏览器部分跳过）`);
  process.exit(2);
}

const docTab = (name) => ({
  id: `doc:${name}`,
  kind: "doc",
  docId: name,
  title: name,
  icon: "file",
  closable: true,
  payload: { docId: name, name },
});
const makeDocTabStored = (name) => ({
  id: `doc:${name}`,
  kind: "doc",
  docId: name,
  title: name,
  payload: { name },
});
const sessionStub = (id, threadId, title, extra = {}) => ({
  id,
  threadId,
  title,
  cwd: WS_A,
  projectName: "并发回归项目",
  projectType: "综合项目",
  projectStatus: "进行中",
  runStatus: "idle",
  mode: "agent",
  modified: Date.now(),
  archived: false,
  frozen: false,
  pinned: false,
  label: "",
  mapProject: "",
  mapView: null,
  creativeCanvas: "",
  ...extra,
});
const entryUser = (id, text) => ({ type: "message", id, parentId: null, timestamp: iso(), message: { role: "user", content: text } });
const entryAssistant = (id, text) => ({ type: "message", id, parentId: "prev", timestamp: iso(), message: { role: "assistant", content: text } });
const sessionDetail = (id, entries) => ({
  entries,
  tree: {},
  leafId: entries[entries.length - 1]?.id || null,
  info: {
    id,
    cwd: WS_A,
    chatView: true,
    historyHasMore: false,
    historyStart: 0,
    historyEnd: entries.length,
    historyPageSize: 50,
    activeLeafId: entries[entries.length - 1]?.id || null,
  },
});

async function openStubApp({ storage = {}, sessions = [], details = {}, runsFor = () => ({ runs: [] }), docDelayMs = {}, onPrompt = null, sseBody = null, projects = [] } = {}) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  await context.addInitScript(({ storageData, client }) => {
    // 仅在首次导航初始化一次种子；后续 reload 保留页面自行持久化的真实状态。
    if (localStorage.getItem("__oaw_race_inited") === "1") return;
    localStorage.setItem("__oaw_race_inited", "1");
    localStorage.setItem("oaw_client_id", client);
    for (const [key, value] of Object.entries(storageData)) {
      if (key === "__sessionStorage") continue;
      localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
    }
    for (const [key, value] of Object.entries(storageData.__sessionStorage || {})) {
      sessionStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
    }
  }, { storageData: storage, client: CLIENT });

  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error).slice(0, 240)));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text().slice(0, 240);
    if (!/Failed to load resource|favicon|net::ERR|ResizeObserver loop/i.test(text)) consoleErrors.push(text);
  });
  const requests = { prompts: [], switches: [], files: [] };

  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.origin.startsWith(BASE)) return route.fallback();
    const p = url.pathname;
    const method = request.method();
    try {
      if (p === "/api/workspaces" && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ workspaces: [
          { path: WS_A, name: "工作区A" },
          { path: WS_B, name: "工作区B" },
        ] }) });
      }
      if (p === "/api/projects" && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ projects }) });
      }
      if (p === "/api/workspace/switch" && method === "POST") {
        const body = JSON.parse(request.postData() || "{}");
        requests.switches.push(body.path || "");
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, workspace: body.path || WS_A, files: [] }) });
      }
      if (p === "/api/files" && method === "GET") {
        const cwd = url.searchParams.get("workspace") || url.searchParams.get("cwd") || "";
        requests.files.push(cwd);
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ files: [], workspace: cwd, dir: "" }) });
      }
      if (p === "/api/sessions" && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions }) });
      }
      if (/^\/api\/sessions\/[^/]+$/.test(p) && method === "GET" && url.searchParams.get("view") === "chat") {
        const id = decodeURIComponent(p.split("/").pop());
        const detail = details[id] || sessionDetail(id, []);
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detail) });
      }
      if (p === "/api/runs" && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(runsFor(url)) });
      }
      if (p === "/api/agent/resume" && method === "POST") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
      }
      if (p === "/api/agent/prompt" && method === "POST") {
        const body = JSON.parse(request.postData() || "{}");
        requests.prompts.push(body);
        const runId = `run-race-prompt-${requests.prompts.length}`;
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, accepted: true, runId, sessionId: "race-session-c", queued: false }) });
      }
      if (p === "/api/agent/stream" && method === "GET") {
        const thread = url.searchParams.get("thread") || "";
        const body = sseBody ? sseBody(thread, url) : `data: ${JSON.stringify({
          type: "connected",
          at: iso(),
          data: { client: CLIENT, thread, streamId: "race-gen1", sessionId: "race-session-c", model: null, modelFallbackFrom: null, cursor: 0, earliest: 0, latest: 0, truncated: false },
        })}\n\n`;
        return route.fulfill({ status: 200, contentType: "text/event-stream", body });
      }
      if (p.startsWith("/api/doc/")) {
        const tail = p.slice("/api/doc/".length);
        const suffixMatch = tail.match(/\/(raw|text|html|outline|comments|annotations|watch|watch\/stop|raw-save)$/);
        const rel = decodeURIComponent(suffixMatch ? tail.slice(0, tail.length - suffixMatch[0].length) : tail);
        if (suffixMatch) {
          const sub = suffixMatch[1];
          if (sub === "comments" || sub === "annotations") {
            return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
          }
          if (sub === "outline") {
            return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
          }
          if (sub === "text" || sub === "raw" || sub === "html") {
            return route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body: "" });
          }
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
        }
        const cwd = url.searchParams.get("cwd") || WS_A;
        const wsid = url.searchParams.get("wsid") || cwd;
        const delay = docDelayMs[rel] || 0;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        // 请求可能在延迟期间被前端 AbortController 中止：fulfill 失败不影响其它路由。
        return await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            kind: "text",
            name: rel,
            url: "about:blank",
            identity: { workspaceId: wsid, cwd, relativePath: rel, revision: "r1" },
          }),
        }).catch(() => {});
      }
    } catch (error) {
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: String(error?.message || error) }) });
    }
    return route.fallback();
  });

  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
  return { context, page, pageErrors, consoleErrors, requests };
}

const clickSession = async (page, title) => {
  await page.evaluate((targetTitle) => {
    // 程序化点击不会触发真实 pointerdown/keydown：先释放启动画布守卫，模拟真实用户交互。
    window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    const nodes = [...document.querySelectorAll("button, [role=button], .project-session-open, .session-item, a, .start-recent-item")]
      .filter((el) => (el.textContent || "").includes(targetTitle));
    const target = nodes[nodes.length - 1];
    if (target) target.click();
  }, title);
};

try {
  const chromium = loadChromium();
  for (const opts of [{}, { channel: "msedge" }, { channel: "chrome" }]) {
    try { browser = await chromium.launch({ headless: true, ...opts }); break; } catch {}
  }
  if (!browser) throw new Error("无法启动浏览器：请确认已安装 chromium / Edge / Chrome");

  // ---------- 场景 1：B6 启动文档恢复 + 同路径重载 ----------
  console.log("  · 场景 1：刷新/同路径重载保留工作区保存的文档标签，右栏首帧收起");
  {
    const initDoc = makeDocTabStored("启动文档.md");
    const storage = {
      oaw_ui_state_v1: { workspace: WS_A, sidebarOpen: true },
      oaw_canvas_v2: {
        [WS_A]: { tabs: [initDoc], activeId: initDoc.id, maximized: false, side: { kind: null, width: 260 } },
      },
      oaw_thread_id: "race-thread-blank",
    };
    const { context, page, pageErrors, consoleErrors } = await openStubApp({ storage });
    try {
      for (let round = 0; round < 2; round += 1) {
        if (round > 0) await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector('[data-ui-id="workspace-progress-trigger"]', { timeout: 15000 });
        await page.waitForFunction((ws) => {
          const all = JSON.parse(localStorage.getItem("oaw_canvas_v2") || "{}");
          const tabs = all?.[ws]?.tabs || [];
          return tabs.some((tab) => tab.kind === "doc" && String(tab.payload?.name || tab.title || "").includes("启动文档.md"));
        }, WS_A, { timeout: 15000 });
        await page.waitForTimeout(500);
        const state = await page.evaluate((ws) => {
          const all = JSON.parse(localStorage.getItem("oaw_canvas_v2") || "{}");
          const tabs = all?.[ws]?.tabs || [];
          return {
            kinds: tabs.map((tab) => tab.kind),
            names: tabs.map((tab) => tab.payload?.name || tab.title || ""),
            canvasSlot: Boolean(document.querySelector(".app-canvas-slot")),
            expandButton: Boolean(document.querySelector('[data-ui-id="canvas-expand"]')),
            mapPreviews: tabs.filter((tab) => tab.kind === "mapPreview").length,
          };
        }, WS_A);
        assert.ok(state.names.some((name) => name.includes("启动文档.md")), `第${round + 1}次加载后保存的文档标签被覆盖：${JSON.stringify(state.names)}`);
        assert.equal(state.canvasSlot, false, "刷新后右栏首帧应保持收起（不应自动出现 .app-canvas-slot）");
        assert.equal(state.mapPreviews, 0, "不得自动恢复/兜底创建地图预览标签");
      }
      if (pageErrors.length) throw new Error(`pageerror：${pageErrors.slice(0, 2).join(" | ")}`);
      if (consoleErrors.length) throw new Error(`console.error：${consoleErrors.slice(0, 2).join(" | ")}`);
      console.log("  ✓ 启动/同路径重载：文档标签保留、右栏首帧收起、无自动地图预览");
    } finally {
      await context.close().catch(() => {});
    }
  }

  // ---------- 场景 2：B6/B11 A→B 工作区切换不覆盖 B 保存的标签 ----------
  console.log("  · 场景 2：A→B 工作区切换不覆盖 B 的 oaw_canvas_v2，文件请求带新工作区");
  {
    const aTab = makeDocTabStored("A文档.md");
    const bTab = makeDocTabStored("B文档.md");
    const storage = {
      oaw_ui_state_v1: { workspace: WS_A, sidebarOpen: true },
      oaw_canvas_v2: {
        [WS_A]: { tabs: [aTab], activeId: aTab.id, maximized: false, side: { kind: null, width: 260 } },
        [WS_B]: { tabs: [bTab], activeId: bTab.id, maximized: false, side: { kind: null, width: 260 } },
      },
      oaw_thread_id: "race-thread-2",
    };
    const projects = [
      { id: "proj-a", name: "项目A", rootPath: WS_A, status: "进行中" },
      { id: "proj-b", name: "项目B", rootPath: WS_B, status: "进行中" },
    ];
    const { context, page, pageErrors, consoleErrors, requests } = await openStubApp({ storage, projects });
    try {
      await page.waitForFunction(() => Boolean(document.querySelector(".sidebar-project-card")), null, { timeout: 15000 });
      const card = page.locator(".sidebar-project-card", { hasText: "项目B" }).first();
      assert.ok(await card.count(), "侧栏应渲染项目B卡片");
      await card.click();
      // 先等真实切换完成（DOM 出现新工作区名 + 文件请求带新工作区 + B 文档恢复可见），再断言持久化结果。
      await page.waitForFunction(() => document.body.innerText.includes("oaw-race-workspace-b"), null, { timeout: 15000 });
      const fileDeadline = Date.now() + 10000;
      while (Date.now() < fileDeadline && !requests.files.some((cwd) => String(cwd || "").replace(/\\/g, "/").toLowerCase().endsWith("oaw-race-workspace-b"))) {
        await page.waitForTimeout(100);
      }
      await page.waitForFunction(() => (document.querySelector(".app-canvas-slot")?.innerText || document.body.innerText).includes("B文档.md"), null, { timeout: 15000 });
      await page.waitForTimeout(500);
      const bState = await page.evaluate((ws) => {
        const all = JSON.parse(localStorage.getItem("oaw_canvas_v2") || "{}");
        const tabs = all?.[ws]?.tabs || [];
        return {
          names: tabs.map((tab) => tab.payload?.name || tab.title || ""),
          canvasSlot: Boolean(document.querySelector(".app-canvas-slot")),
          expandButton: Boolean(document.querySelector('[data-ui-id="canvas-expand"]')),
          mapPreviews: tabs.filter((tab) => tab.kind === "mapPreview").length,
        };
      }, WS_B);
      assert.ok(bState.names.some((name) => name.includes("B文档.md")), `切换后 B 保存的文档标签被覆盖：${JSON.stringify(bState.names)}`);
      assert.equal(bState.mapPreviews, 0, "切工作区不得凭空塞入地图预览标签");
      const bTabShown = await page.evaluate(() => (document.querySelector(".app-canvas-slot")?.innerText || document.body.innerText).includes("B文档.md"));
      assert.equal(bTabShown, true, "切换后 B 的文档标签应已恢复（画布或标签状态可见）");
      assert.ok(requests.switches.includes(WS_B), "应真实触发到 B 的工作区切换");
      assert.ok(requests.files.some((cwd) => cwd && cwd.replace(/\\/g, "/").toLowerCase().endsWith("oaw-race-workspace-b")), `切换后的文件请求应携带新工作区：${JSON.stringify(requests.files.slice(-5))}`);
      if (pageErrors.length) throw new Error(`pageerror：${pageErrors.slice(0, 2).join(" | ")}`);
      if (consoleErrors.length) throw new Error(`console.error：${consoleErrors.slice(0, 2).join(" | ")}`);
      console.log("  ✓ A→B 切换：B 保存的标签未被覆盖，文件请求已带新工作区");
    } finally {
      await context.close().catch(() => {});
    }
  }

  // ---------- 场景 3：B9 快速切会话文档不串页 ----------
  console.log("  · 场景 3：快速切会话，旧会话延迟文档不串入新会话");
  {
    const ID_A = "race-sess-doc-a";
    const ID_B = "race-sess-doc-b";
    const TITLE_A = "快速切换-A";
    const TITLE_B = "快速切换-B";
    const sessions = [
      sessionStub(ID_A, "race-thread-doc-a", TITLE_A),
      sessionStub(ID_B, "race-thread-doc-b", TITLE_B, { modified: Date.now() - 1000 }),
    ];
    const details = {
      [ID_A]: sessionDetail(ID_A, [entryUser("da1", "A 会话消息"), entryAssistant("da2", "A 回答")]),
      [ID_B]: sessionDetail(ID_B, [entryUser("db1", "B 会话消息"), entryAssistant("db2", "B 回答")]),
    };
    const storage = {
      oaw_ui_state_v1: { workspace: WS_A, sidebarOpen: true },
      oaw_canvas_v2: {},
      oaw_thread_id: "race-thread-doc-init",
      oaw_session_canvas_v1: {
        [ID_A]: { docs: [{ name: "慢文档A.md", title: "慢文档A.md", tabId: "doc:慢文档A.md" }], activeId: "doc:慢文档A.md", savedAt: 2 },
        [ID_B]: { docs: [{ name: "快文档B.md", title: "快文档B.md", tabId: "doc:快文档B.md" }], activeId: "doc:快文档B.md", savedAt: 1 },
      },
    };
    const { context, page, pageErrors, consoleErrors } = await openStubApp({
      storage, sessions, details,
      projects: [{ id: "proj-a", name: "项目A", rootPath: WS_A, status: "进行中" }],
      docDelayMs: { "慢文档A.md": 700, "快文档B.md": 20 },
    });
    try {
      await page.waitForFunction(() => document.body.innerText.includes("快速切换-A") && document.body.innerText.includes("快速切换-B"), null, { timeout: 15000 });
      // 真实鼠标点击一次释放启动画布守卫（与真实用户交互一致）。
      await page.mouse.click(4, 4);
      await clickSession(page, TITLE_A);
      await page.waitForTimeout(120);
      await clickSession(page, TITLE_B);
      await page.waitForFunction(() => {
        const slot = document.querySelector(".app-canvas-slot");
        return Boolean(slot) && (slot.innerText || "").includes("快文档B.md");
      }, null, { timeout: 8000 });
      await page.waitForTimeout(1000);
      const state = await page.evaluate(() => {
        const slot = document.querySelector(".app-canvas-slot");
        return {
          slotText: slot?.innerText || "",
          bodyText: document.body.innerText,
          hasA: Boolean(slot) && (slot.innerText || "").includes("慢文档A.md"),
          hasB: Boolean(slot) && (slot.innerText || "").includes("快文档B.md"),
        };
      });
      assert.ok(state.hasB, `新会话 B 的文档应正常打开：${String(state.slotText).slice(0, 160)}`);
      assert.equal(state.hasA, false, `旧会话 A 的延迟文档串入了会话 B：${state.slotText.slice(0, 120)}`);
      if (pageErrors.length) throw new Error(`pageerror：${pageErrors.slice(0, 2).join(" | ")}`);
      if (consoleErrors.length) throw new Error(`console.error：${consoleErrors.slice(0, 2).join(" | ")}`);
      console.log("  ✓ 快速 A→B 切换：只保留 B 的文档，旧会话延迟文档未串入");
    } finally {
      await context.close().catch(() => {});
    }
  }

  // ---------- 场景 4：B7 450ms 窗口切会话不丢队列 + 防重入 ----------
  console.log("  · 场景 4：450ms 自动发送窗口内切会话不丢队首；双 run_finished 不并发双发");
  {
    const ID_C = "race-sess-running-c";
    const ID_B = "race-sess-idle-b";
    const THREAD_C = "race-thread-c";
    const THREAD_B = "race-thread-b";
    const RUN_C = "run-race-c";
    const TITLE_C = "并发回归-C（运行中）";
    const TITLE_B = "并发回归-B（空闲）";
    const runC = {
      id: RUN_C, clientId: CLIENT, status: "running", startedAt: iso(), finishedAt: null,
      task: { mode: "agent", prompt: "运行中任务" }, artifacts: [], references: [], events: [], todos: [], steps: [],
    };
    const sessions = [
      sessionStub(ID_C, THREAD_C, TITLE_C, { runStatus: "running", runId: RUN_C, lastRunAt: iso() }),
      sessionStub(ID_B, THREAD_B, TITLE_B, { modified: Date.now() - 1000 }),
    ];
    const details = {
      [ID_C]: sessionDetail(ID_C, [entryUser("c1", "C 会话用户消息"), entryAssistant("c2", "C 会话历史回答")]),
      [ID_B]: sessionDetail(ID_B, [entryUser("b1", "B 会话用户消息"), entryAssistant("b2", "B 会话历史回答")]),
    };
    const storage = {
      oaw_ui_state_v1: { workspace: WS_A, sidebarOpen: true },
      oaw_canvas_v2: {},
      oaw_thread_id: "race-thread-init",
      oaw_session_canvas_v1: {},
    };
    const sseBody = (thread) => {
      const frames = [`data: ${JSON.stringify({
        type: "connected",
        at: iso(),
        data: { client: CLIENT, thread, streamId: `race-gen-${thread}`, sessionId: ID_C, model: null, modelFallbackFrom: null, cursor: 0, earliest: 0, latest: 1, truncated: false },
      })}\n\n`];
      if (thread === THREAD_C) {
        frames.push(`id: 1\ndata: ${JSON.stringify({ id: 1, type: "token", at: iso(), data: { runId: RUN_C, text: "运行中的正文" } })}\n\n`);
      }
      return frames.join("");
    };
    const { context, page, pageErrors, consoleErrors, requests } = await openStubApp({
      storage, sessions, details, sseBody,
      projects: [{ id: "proj-a", name: "项目A", rootPath: WS_A, status: "进行中" }],
      runsFor: (url) => {
        const thread = url.searchParams.get("thread") || "";
        const session = url.searchParams.get("session") || "";
        if (thread === THREAD_C || session === ID_C) return { runs: [runC] };
        return { runs: [] };
      },
    });
    try {
      await page.waitForFunction(() => document.body.innerText.includes("并发回归-C（运行中）"), null, { timeout: 15000 });
      await clickSession(page, TITLE_C);
      await page.waitForSelector(".chat-compose .stop-btn", { timeout: 15000 });
      await page.waitForFunction(() => document.body.innerText.includes("C 会话历史回答"), null, { timeout: 15000 });
      await page.waitForTimeout(300);
      const textarea = page.locator(".chat-compose textarea").first();
      const enqueue = async (text, expectedDock = text) => {
        const pendingBtn = page.locator(".chat-compose .pending-send-btn");
        let ready = false;
        for (let attempt = 0; attempt < 5 && !ready; attempt += 1) {
          await textarea.fill(text);
          await page.waitForTimeout(150);
          ready = (await textarea.inputValue()) === text && (await pendingBtn.count()) > 0;
        }
        if (!ready) throw new Error(`输入框未能稳定接受草稿：${text}`);
        await pendingBtn.click({ timeout: 5000 });
        await page.waitForFunction((expected) => {
          const dock = document.querySelector(".chat-queue-dock");
          return Boolean(dock) && (dock.innerText || "").includes(expected);
        }, expectedDock, { timeout: 8000 });
      };
      await enqueue("排队消息-1");
      await page.waitForFunction(() => (document.querySelector(".chat-queue-dock")?.innerText || "").includes("1 条排队消息"), null, { timeout: 5000 });

      // 触发 run_finished 后 100ms 内切到 B（450ms 自动发送窗口内）
      await page.evaluate(({ runId }) => {
        window.__oawChatEvents?.handle?.({ type: "run_finished", at: new Date().toISOString(), data: { runId, status: "completed", finalText: "完成" } });
      }, { runId: RUN_C });
      await page.waitForTimeout(80);
      await clickSession(page, TITLE_B);
      await page.waitForTimeout(900);
      const sentAfterSwitch = requests.prompts.filter((item) => String(item.text || "").includes("排队消息-1"));
      assert.equal(sentAfterSwitch.length, 0, "切走后旧会话的 450ms 定时器不得继续发送队列消息");

      // 切回 C：队首消息应完整保留在队列缓存
      await clickSession(page, TITLE_C);
      await page.waitForFunction(() => (document.querySelector(".chat-queue-dock")?.innerText || "").includes("排队消息-1"), null, { timeout: 15000 });
      await page.waitForSelector(".chat-compose .stop-btn", { timeout: 15000 });
      await page.waitForTimeout(400);
      const dockAfterReturn = await page.evaluate(() => document.querySelector(".chat-queue-dock")?.innerText || "");
      assert.ok(dockAfterReturn.includes("排队消息-1"), `切回原会话后队首消息丢失：${dockAfterReturn.slice(0, 120)}`);
      console.log("  ✓ 450ms 窗口内切走：不误发、不丢失，切回后队首仍在原会话队列");

      await enqueue("排队消息-2", "2 条排队消息");
      await page.waitForFunction(() => (document.querySelector(".chat-queue-dock")?.innerText || "").includes("2 条排队消息"), null, { timeout: 5000 });
      // 连续两次 run_finished：flushQueued 应防重入，只启动一个 450ms 定时器、只发队首一条
      await page.evaluate(({ runId }) => {
        window.__oawChatEvents?.handle?.({ type: "run_finished", at: new Date().toISOString(), data: { runId, status: "completed", finalText: "完成" } });
        window.__oawChatEvents?.handle?.({ type: "run_finished", at: new Date().toISOString(), data: { runId, status: "completed", finalText: "完成" } });
      }, { runId: RUN_C });
      await page.waitForTimeout(1000);
      const firstSent = requests.prompts.filter((item) => String(item.text || "").includes("排队消息-1"));
      const secondSent = requests.prompts.filter((item) => String(item.text || "").includes("排队消息-2"));
      assert.equal(firstSent.length, 1, `双触发后队首消息应只发送一次（实际 ${firstSent.length}）`);
      assert.equal(secondSent.length, 0, "一次 flush 只能启动队首一条，不得并发发送第二条");
      const dockAfterFlush = await page.evaluate(() => document.querySelector(".chat-queue-dock")?.innerText || "");
      assert.ok(dockAfterFlush.includes("1 条排队消息") && dockAfterFlush.includes("排队消息-2"), `发送一条后队列应剩下第二条：${dockAfterFlush.slice(0, 120)}`);
      console.log("  ✓ 双触发 run_finished：仅发送队首一次，第二条仍安全留在队列");
      if (pageErrors.length) throw new Error(`pageerror：${pageErrors.slice(0, 2).join(" | ")}`);
      if (consoleErrors.length) throw new Error(`console.error：${consoleErrors.slice(0, 2).join(" | ")}`);
    } finally {
      await context.close().catch(() => {});
    }
  }

  console.log(failed ? "\n✗ 会话/画布并发竞态回归存在失败" : "\n✓ 会话/画布并发竞态回归全部通过");
} catch (error) {
  failed = 1;
  console.error(`\n✗ 会话/画布并发竞态回归失败：${String(error?.message || error)}`);
} finally {
  await browser?.close().catch(() => {});
}

process.exit(failed ? 1 : 0);
