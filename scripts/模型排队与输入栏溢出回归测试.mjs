#!/usr/bin/env node
/**
 * 模型排队与输入栏溢出回归测试（2026-12-15-003）。
 *
 * A. Node 行为单测：服务端 _drainPendingModel / compact 收尾（不依赖浏览器）
 *    1) applyModelSpec 期间二次切模型 → 循环排空（最多 8 轮）；
 *    2) applied.fallback === true → 广播 reason: "fallback"；
 *    3) applyModelSpec 失败 → 带 from（当前模型）与 failed 终态，不阻塞 compact 释放 compacting；
 *    4) compact() 结束消费排队模型并释放 compacting。
 * B. Playwright 浏览器验证（服务不可达退出码 2）：
 *    - 宽视口（.chat-compose > 600px）下模型按钮副标题单行省略、不溢出工具条；
 *    - 运行中切换返回 pending：显示旧模型、不写 oaw_model、只在输入卡顶部 .chat-input-notices .model-msg 单处展示；
 *    - failed 事件还原 data.from 并持久展示失败提示；
 *    - 短提示到期恢复持久提示而非清空；
 *    - 超过 8s 后自身排队的成功事件不误报 external，并真正写入 oaw_model。
 *
 * 用法: npm run test:model-queue-ui
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(PROJECT_DIR, rel), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

// ---------- A. 服务端行为单测 ----------
const { agentManager } = await import(pathToFileURL(path.join(PROJECT_DIR, "server/agent.mjs")).href);
const { piRuntimeManager } = await import(pathToFileURL(path.join(PROJECT_DIR, "server/Pi运行时管理.mjs")).href);

const makeEntry = (overrides = {}) => ({
  runtimeId: "rt-test",
  threadId: "thread-test",
  busy: false,
  compacting: false,
  queuedCount: 0,
  chainDepth: 0,
  activeRunId: null,
  pendingModelSpec: "",
  session: { sessionId: "s1", isIdle: () => true, model: { provider: "prov", id: "current" } },
  channel: { seq: 0, streamId: "test-stream", history: [], historyLimit: 30, emitter: new EventEmitter() },
  ...overrides,
});
const switchedEvents = (entry) => {
  const list = [];
  entry.channel.emitter.on("event", (ev) => { if (ev.type === "model_switched") list.push(ev.data); });
  return list;
};

console.log("\n▶ A. 服务端模型排队收尾（_drainPendingModel）");

await test("applyModelSpec 期间再次切模型 → 循环排空（最多 8 轮）", async () => {
  const entry = makeEntry({ pendingModelSpec: "prov/first" });
  const events = switchedEvents(entry);
  const calls = [];
  const original = agentManager.applyModelSpec;
  agentManager.applyModelSpec = async (target, spec) => {
    calls.push(spec);
    if (calls.length === 1) target.pendingModelSpec = "prov/second";
    return { ok: true, model: spec, from: "prov/current" };
  };
  try {
    await agentManager._drainPendingModel(entry);
  } finally {
    agentManager.applyModelSpec = original;
  }
  assert.deepEqual(calls, ["prov/first", "prov/second"]);
  assert.equal(entry.pendingModelSpec, "");
  assert.equal(events.length, 2);
  assert.equal(events[0].effective, "now");
  assert.equal(events[0].reason, "queued");
  assert.equal(events[1].to, "prov/second");
});

await test("applied.fallback === true → 广播 reason: \"fallback\"", async () => {
  const entry = makeEntry({ pendingModelSpec: "prov/bad" });
  const events = switchedEvents(entry);
  const original = agentManager.applyModelSpec;
  agentManager.applyModelSpec = async () => ({ ok: true, model: "prov/fallback", from: "prov/current", fallback: true });
  try {
    await agentManager._drainPendingModel(entry);
  } finally {
    agentManager.applyModelSpec = original;
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, "fallback");
  assert.equal(events[0].to, "prov/fallback");
  assert.equal(events[0].effective, "now");
});

await test("applyModelSpec 失败 → 带 from 的 failed 事件，循环继续不抛出", async () => {
  const entry = makeEntry({ pendingModelSpec: "prov/missing" });
  const events = switchedEvents(entry);
  const original = agentManager.applyModelSpec;
  agentManager.applyModelSpec = async () => { throw new Error("model not found"); };
  try {
    await agentManager._drainPendingModel(entry);
  } finally {
    agentManager.applyModelSpec = original;
  }
  assert.equal(entry.pendingModelSpec, "");
  assert.equal(events.length, 1);
  assert.equal(events[0].effective, "failed");
  assert.equal(events[0].from, "prov/current");
  assert.equal(events[0].to, "prov/missing");
  assert.match(String(events[0].message || ""), /model not found/);
});

await test("compact() 结束消费排队模型并释放 compacting（含异常路径）", async () => {
  const origGetOrCreate = agentManager.getOrCreate;
  const origCompact = piRuntimeManager.compact;
  const origApply = agentManager.applyModelSpec;
  const entry = makeEntry({ pendingModelSpec: "prov/queued" });
  const events = switchedEvents(entry);
  let compactCalls = 0;
  agentManager.getOrCreate = async () => entry;
  piRuntimeManager.compact = async () => { compactCalls += 1; return { tokensBefore: 123, messagesBefore: 4, estimatedTokensAfter: 60 }; };
  agentManager.applyModelSpec = async (target, spec) => {
    if (spec === "prov/throw") throw new Error("boom");
    return { ok: true, model: spec, from: "prov/current" };
  };
  try {
    const result = await agentManager.compact("client-test", "");
    assert.equal(result.ok, true);
    assert.equal(compactCalls, 1);
    assert.equal(entry.compacting, false, "compact 结束后必须释放 compacting");
    assert.equal(entry.pendingModelSpec, "");
    assert.equal(events.length, 1);
    assert.equal(events[0].to, "prov/queued");
    assert.equal(events[0].reason, "queued");

    // 异常路径：排队模型应用失败也不能卡住 compacting。
    entry.pendingModelSpec = "prov/throw";
    await agentManager.compact("client-test", "");
    assert.equal(entry.compacting, false, "applyModelSpec 失败后 compacting 仍必须释放");
    assert.equal(events[1]?.effective, "failed");
    assert.equal(events[1]?.from, "prov/current");
  } finally {
    agentManager.getOrCreate = origGetOrCreate;
    piRuntimeManager.compact = origCompact;
    agentManager.applyModelSpec = origApply;
  }
});

await test("结构守卫：_promptEntry finally 先消费 pending 再释放 busy（try/finally）", () => {
  const source = read("server/agent.mjs");
  assert.match(source, /try \{\n        if \(entry\.pendingModelSpec\) await this\._drainPendingModel\(entry\);\n      \} finally \{\n        if \(isOwner\(\)\) entry\.busy = false;/, "本轮结束必须先消费排队模型再释放 busy");
  assert.match(source, /for \(let i = 0; i < 8 && entry\.pendingModelSpec; i \+= 1\) \{/, "_drainPendingModel 必须有 8 轮上限");
  const chat = read("client/src/components/ChatPanel.jsx");
  assert.match(chat, /const clearModelMsgTimer = \(\) => \{/, "前端应有统一 modelMsg 定时器管理");
  assert.match(chat, /persistentModelMsgRef\.current = value;/, "持久提示必须登记到 ref，短提示到期后才能恢复");
  assert.match(chat, /setModelMsg\(persistentModelMsgRef\.current \|\| ""\);/, "短提示到期应恢复持久提示而不是直接清空");
});

// ---------- B. Playwright 浏览器验证 ----------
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

const BASE = process.env.OAW_QUEUE_BASE || "http://127.0.0.1:3002";
const WORKSPACE = process.env.OAW_QUEUE_WORKSPACE || path.join(PROJECT_DIR, "office-workspace");
const CLIENT = "mq-ui-client";
const THREAD = "thread-mq-ui";
let activeThread = "";
const OLD_MODEL = "deepseek/mq-old-model";
let serverModel = OLD_MODEL;
const NEW_MODEL = "deepseek/mq-new-model-with-a-very-long-name";
const OLD_NAME = "MQ Old Chat";
const NEW_NAME = "MQ New Reasoning Model With Very Long Name";
const MODELS = [
  { id: OLD_MODEL, provider: "deepseek", name: OLD_NAME, available: true, vision: false, contextWindow: 64000 },
  { id: NEW_MODEL, provider: "deepseek", name: NEW_NAME, available: true, vision: false, contextWindow: 128000 },
];

console.log("\n▶ B. Playwright 输入栏溢出与模型排队状态");

let browser = null;
try {
  const probe = await fetch(`${BASE}/api/status`).then((r) => r.json());
  if (!probe?.ok) throw new Error("status 非 ok");
} catch (error) {
  console.error(`[跳过] 服务不可达（${BASE}）：${String(error?.message || error)}`);
  console.error("请先 npm start 并 npm run build，再运行 npm run test:model-queue-ui");
  console.log(`\nA. 服务端行为单测结果：${failed ? "存在失败" : "全部通过"}（浏览器部分跳过）`);
  process.exit(2);
}

try {
  const chromium = loadChromium();
  for (const opts of [{}, { channel: "msedge" }, { channel: "chrome" }]) {
    try { browser = await chromium.launch({ headless: true, ...opts }); break; } catch {}
  }
  if (!browser) throw new Error("无法启动浏览器：请确认已安装 chromium / Edge / Chrome");

  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  await context.addInitScript(({ workspace, client, thread, oldModel }) => {
    localStorage.setItem("oaw_client_id", client);
    localStorage.setItem("oaw_ui_state_v1", JSON.stringify({ workspace, sidebarOpen: true }));
    localStorage.setItem("oaw_thread_id", thread);
    localStorage.setItem("oaw_model", oldModel);
    localStorage.setItem("oaw_recent_models", JSON.stringify([oldModel]));
    try { sessionStorage.setItem("oaw_thread_model_v1", JSON.stringify({ [thread]: oldModel })); } catch {}
  }, { workspace: WORKSPACE, client: CLIENT, thread: THREAD, oldModel: OLD_MODEL });

  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error).slice(0, 240)));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text().slice(0, 240);
    if (!/Failed to load resource|favicon|net::ERR|ResizeObserver loop/i.test(text)) consoleErrors.push(text);
  });
  const modelRequests = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.origin.startsWith(BASE)) return route.fallback();
    const p = url.pathname;
    try {
      if (p === "/api/models" && request.method() === "GET") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ models: MODELS, default: OLD_MODEL, counts: { available: 2, configured: 2 } }),
        });
      }
      if (p === "/api/agent/model" && request.method() === "POST") {
        const body = JSON.parse(request.postData() || "{}");
        modelRequests.push(body);
        await new Promise((resolve) => setTimeout(resolve, 80));
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, pending: true, current: OLD_MODEL, model: body.model || NEW_MODEL }),
        });
      }
      if (p === "/api/agent/compact" && request.method() === "POST") {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, messageCount: 3, tokensBefore: 12345, estimatedTokensAfter: 3456 }),
        });
      }
      if (p === "/api/agent/stream") {
        const thread = url.searchParams.get("thread") || THREAD;
        activeThread = thread;
        const body = `data: ${JSON.stringify({
          type: "connected",
          at: new Date().toISOString(),
          data: {
            client: CLIENT,
            thread,
            streamId: "mq-gen1",
            sessionId: "mq-session-1",
            model: serverModel,
            modelFallbackFrom: null,
            cursor: 0,
            earliest: 0,
            latest: 0,
            truncated: false,
          },
        })}\n\n`;
        return route.fulfill({ status: 200, contentType: "text/event-stream", body });
      }
    } catch (error) {
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: String(error?.message || error) }) });
    }
    return route.fallback();
  });

  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector(".chat-compose .model-control-trigger", { timeout: 30000 });
  await page.waitForTimeout(1500);

  const composeWidth = await page.evaluate(() => document.querySelector(".chat-compose")?.getBoundingClientRect().width || 0);
  if (composeWidth <= 600) throw new Error(`测试视口不满足宽视口前提：.chat-compose 宽度=${composeWidth}（需 > 600 才能显示模型副标题）`);

  // 等待模型初始化到 OLD_MODEL
  await page.waitForFunction((oldModel) => {
    const saved = localStorage.getItem("oaw_model") || "";
    const title = document.querySelector(".model-control-trigger")?.getAttribute("title") || "";
    return saved === oldModel && title.includes("MQ Old Chat");
  }, OLD_MODEL, { timeout: 15000 });

  const getToolbarGeometry = () => page.evaluate(() => {
    const small = document.querySelector(".model-control-current small");
    const trigger = document.querySelector(".model-control-trigger");
    const toolbar = document.querySelector(".chat-toolbar");
    const msg = document.querySelector(".chat-input-notices .model-msg");
    const rect = (el) => (el ? el.getBoundingClientRect() : null);
    const smallRect = rect(small);
    const triggerRect = rect(trigger);
    const toolbarRect = rect(toolbar);
    const msgRect = rect(msg);
    return {
      smallText: small?.textContent || "",
      smallHeight: smallRect?.height || 0,
      smallDisplay: small ? getComputedStyle(small).display : "",
      triggerHeight: triggerRect?.height || 0,
      triggerTop: triggerRect?.top ?? null,
      triggerBottom: triggerRect?.bottom ?? null,
      toolbarTop: toolbarRect?.top ?? null,
      toolbarBottom: toolbarRect?.bottom ?? null,
      msgText: msg?.textContent || "",
      msgHeight: msgRect?.height || 0,
      msgWidth: msgRect?.width || 0,
      msgTitle: msg?.getAttribute("title") || "",
      modelStrong: document.querySelector(".model-control-current strong")?.textContent || "",
      smallDuplicatesMsg: Boolean(small && msg && (small.textContent || "").trim() === (msg.textContent || "").trim()),
      externalChip: Boolean(document.querySelector(".model-fallback-chip")),
    };
  });

  console.log("  · 点击模型选择器并切换到目标模型（pending）");
  await page.click(".model-control-trigger");
  await page.waitForSelector(".model-control-pop", { timeout: 5000 });
  const searchInput = page.locator(".model-control-pop .ct-pop-search");
  if (await searchInput.count()) await searchInput.fill("mq-new-model");
  await page.waitForSelector('.model-option[title*="mq-new-model"]', { timeout: 5000 });
  await page.click('.model-option[title*="mq-new-model"]');
  await page.waitForFunction(() => /已排队/.test(document.querySelector(".chat-input-notices .model-msg")?.textContent || ""), null, { timeout: 8000 });
  await page.waitForTimeout(300);

  const pendingState = await getToolbarGeometry();
  const pendingCapturedAt = Date.now();
  assert.ok(pendingState.triggerHeight > 0 && pendingState.triggerHeight <= 30, `模型按钮高度应 <=30：${pendingState.triggerHeight}`);
  assert.ok(pendingState.triggerTop >= pendingState.toolbarTop - 0.5 && pendingState.triggerBottom <= pendingState.toolbarBottom + 0.5, "模型按钮不得超出工具条上下边界");
  assert.ok(pendingState.smallDisplay !== "none" && pendingState.smallHeight > 0 && pendingState.smallHeight <= 20, `模型副标题应可见且单行（0 < height <= 20）：display=${pendingState.smallDisplay} height=${pendingState.smallHeight}`);
  assert.ok(!pendingState.smallText.includes("已排队"), "副标题不应再承载 modelMsg（必须单处展示）");
  assert.match(pendingState.smallText, /·/, "副标题应显示 供应商 · 思考深度");
  assert.ok(pendingState.msgText.includes("已排队"), "输入卡顶部 .model-msg 应展示排队提示");
  assert.ok(pendingState.msgHeight > 0 && pendingState.msgHeight <= 24, `顶部 model-msg 应单行（height<=24）：${pendingState.msgHeight}`);
  assert.ok(pendingState.msgWidth > 0 && pendingState.msgWidth <= 600, `.model-msg 宽度应受限且可见：${pendingState.msgWidth}`);
  assert.ok(pendingState.msgTitle.includes("已排队"), "截断时 title 应可悬浮看全文");
  assert.equal(pendingState.smallDuplicatesMsg, false, "同一文案不得在两处同时渲染");
  assert.ok(pendingState.modelStrong.includes("Old") || pendingState.modelStrong.includes("MQ Old"), `pending 时按钮仍显示本轮实际执行的旧模型：${pendingState.modelStrong}`);
  const storedAfterPending = await page.evaluate(() => localStorage.getItem("oaw_model"));
  assert.equal(storedAfterPending, OLD_MODEL, "pending 返回后不得提前写 oaw_model");
  assert.ok(modelRequests.length === 1 && modelRequests[0].model === NEW_MODEL, "应真实调用 /api/agent/model 请求目标模型");
  console.log("  ✓ pending 状态：副标题单行单处展示、旧模型保持不变、oaw_model 未被污染");

  // failed 事件：还原 data.from 并持久提示
  await page.evaluate(({ oldModel, newModel }) => {
    window.__oawChatEvents?.handle?.({
      type: "model_switched",
      at: new Date().toISOString(),
      data: { from: oldModel, to: newModel, reason: "queued", effective: "failed", message: "模拟切换失败" },
    });
  }, { oldModel: OLD_MODEL, newModel: NEW_MODEL });
  await page.waitForFunction(() => /模型切换失败/.test(document.querySelector(".chat-input-notices .model-msg")?.textContent || ""), null, { timeout: 5000 });
  const failedState = await getToolbarGeometry();
  assert.ok(failedState.modelStrong.includes("Old") || failedState.modelStrong.includes("MQ Old"), `failed 后显示模型应还原为 data.from：${failedState.modelStrong}`);
  assert.ok(!failedState.smallText.includes("模型切换失败"), "失败提示不得回到副标题");
  assert.equal(await page.evaluate(() => localStorage.getItem("oaw_model")), OLD_MODEL);
  console.log("  ✓ failed 事件：显示模型还原 data.from、失败提示持久展示在工具栏单处");

  // 短提示（/compact 完成提示 durationMs=2800）到期后应恢复持久提示而不是清空
  const textarea = page.locator(".chat-compose textarea").first();
  await textarea.fill("/compact");
  await page.locator(".chat-toolbar .send-btn").click();
  await page.waitForFunction(() => {
    const text = document.querySelector(".chat-input-notices .model-msg")?.textContent || "";
    return text.length > 0 && !text.includes("模型切换失败");
  }, null, { timeout: 6000 });
  const duringShort = await page.evaluate(() => document.querySelector(".chat-input-notices .model-msg")?.textContent || "");
  assert.ok(!duringShort.includes("模型切换失败"), "短提示期间应暂时展示新提示");
  await page.waitForTimeout(3300);
  const afterShort = await page.evaluate(() => document.querySelector(".chat-input-notices .model-msg")?.textContent || "");
  assert.ok(afterShort.includes("模型切换失败"), `短提示到期后应恢复持久提示（实际：${afterShort.slice(0, 60)}）`);
  console.log("  ✓ 短提示到期后恢复持久失败提示（不再被定时器清空）");

  // 超过 8s 后注入本窗口排队的成功事件：不得误报 external，并写入 oaw_model
  const elapsed = Date.now() - pendingCapturedAt;
  const remaining = 8400 - elapsed;
  if (remaining > 0) await page.waitForTimeout(remaining);
  serverModel = NEW_MODEL;
  await page.evaluate(({ oldModel, newModel }) => {
    window.__oawChatEvents?.handle?.({
      type: "model_switched",
      at: new Date().toISOString(),
      data: { from: oldModel, to: newModel, reason: "queued", effective: "now" },
    });
  }, { oldModel: OLD_MODEL, newModel: NEW_MODEL });
  await page.waitForFunction(() => (document.querySelector(".model-control-current strong")?.textContent || "").includes("MQ New"), null, { timeout: 5000 });
  const successState = await getToolbarGeometry();
  assert.equal(successState.externalChip, false, "本窗口排队切换超过 8s 生效不得误报外部切换");
  assert.match(successState.msgText, /已切换为/, "生效后应短时提示已切换为");
  assert.equal(await page.evaluate(() => localStorage.getItem("oaw_model")), NEW_MODEL, "排队切换真正生效后才写入 oaw_model");
  const threadCache = await page.evaluate((thread) => {
    try { return JSON.parse(sessionStorage.getItem("oaw_thread_model_v1") || "{}")[thread] || ""; } catch { return ""; }
  }, activeThread);
  assert.ok(activeThread && activeThread !== THREAD, "新会话需使用新线程");
  assert.equal(await page.evaluate((id) => JSON.parse(sessionStorage.getItem("oaw_thread_model_v1"))[id], THREAD), OLD_MODEL, "旧会话模型不受影响");
  assert.equal(threadCache, NEW_MODEL, "生效后应写入会话模型缓存");
  console.log("  ✓ >8s 排队切换生效：不误报 external、按钮切到新模型、oaw_model 与会话缓存持久化");

  if (pageErrors.length) throw new Error(`pageerror ×${pageErrors.length}：${pageErrors.slice(0, 3).join(" | ")}`);
  if (consoleErrors.length) throw new Error(`console.error ×${consoleErrors.length}：${consoleErrors.slice(0, 3).join(" | ")}`);
} catch (error) {
  failed = 1;
  console.error(`\n✗ 模型排队与输入栏溢出回归失败：${String(error?.message || error)}`);
} finally {
  await browser?.close().catch(() => {});
}

console.log(failed ? "\n✗ 模型排队与输入栏溢出回归存在失败" : "\n✓ 模型排队与输入栏溢出回归全部通过");
process.exit(failed ? 1 : 0);
