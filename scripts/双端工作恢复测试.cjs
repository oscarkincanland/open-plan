// 使用真实 EventSource 和两个独立窗口，所有模型和工作区响应只来自回环夹具。
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { createRequire } = require("node:module");
const { setTimeout: sleep } = require("node:timers/promises");

if (process.versions.electron) {
  const { app, BrowserWindow } = require("electron");
  app.setPath("userData", process.env.OAW_TEST_PROFILE);
  app.whenReady().then(() => {
    for (let i = 0; i < 2; i++) {
      const win = new BrowserWindow({ width: 1320, height: 900, show: false,
        webPreferences: { preload: process.env.OAW_TEST_PRELOAD, partition: "test" + i, backgroundThrottling: false } });
      win.loadURL(process.env.OAW_TEST_URL);
    }
  });
} else {
  run().catch((error) => { console.error(error); process.exitCode = 1; });
}

async function run() {
  const express = require("express");
  const app = express();
  const streams = new Map();
  const model = "deepseek/mock-v4.1-flash";
  const prompts = [];
  const desktop = process.argv.includes("--desktop");
  const shell = process.env.OAW_DESKTOP_ROOT || "D:/GuiJu-Desktop";
  const playwright = [process.cwd(), path.resolve("client"), path.resolve("../pi-web"), path.join(process.env.APPDATA || "", "npm")]
    .map((dir) => { try { return createRequire(path.join(dir, "noop.js"))("playwright"); } catch { return null; } }).find(Boolean);
  assert.ok(playwright, "需要 Playwright");
  app.use(express.static(path.resolve("client/dist")));
  app.use(express.json());
  app.get("/api/models", (_, res) => res.json({ models: [{ id: model, provider: "deepseek", name: "Flash 测试", available: true }], default: model }));
  app.get("/api/status", (_, res) => res.json({ ok: true, workspace: process.cwd(), runtimeFlags: { transcriptV3: true } }));
  app.post("/api/agent/prompt", (req, res) => {
    prompts.push(req.body.thread);
    res.json({ ok: true, accepted: true, runId: "mock-run", model });
  });
  app.get("/api/agent/stream", (req, res) => {
    const { thread, after } = req.query;
    const connections = streams.get(thread) || [];
    streams.set(thread, connections);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const send = (type, data, id) => res.write("data: " + JSON.stringify({ type, data, id, streamId: "gen", at: new Date().toISOString() }) + "\n\n");
    const pulse = setInterval(() => res.write("event: heartbeat\ndata: {}\n\n"), 5000);
    res.once("close", () => clearInterval(pulse));
    connections.push({ send, after, res });
    send("connected", { model, thread, streamId: "gen", cursor: Number(after || 0) });
  });
  app.use((req, res) => res.json({ ok: true, sessions: [], runs: [], files: [], projects: [], items: [], workspaces: [] }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  let browser;
  try {
    let pages;
    if (desktop) {
      browser = await playwright._electron.launch({ executablePath: path.join(shell, "node_modules/electron/dist/electron.exe"),
        args: [__filename], env: { ...process.env, OAW_TEST_PROFILE: fs.mkdtempSync(path.join(os.tmpdir(), "oaw-e2e-")),
          OAW_TEST_PRELOAD: path.join(shell, "apps/electron/dist/preload.cjs"), OAW_TEST_URL: url } });
      await browser.firstWindow();
      for (let i = 0; i < 100 && browser.windows().length < 2; i++) await sleep(100);
      pages = browser.windows();
    } else {
      for (const channel of [undefined, "msedge", "chrome"]) {
        try { browser = await playwright.chromium.launch({ channel }); break; } catch {}
      }
      pages = await Promise.all([browser.newPage(), browser.newPage()]);
      await Promise.all(pages.map(page => page.goto(url, { waitUntil: "domcontentloaded" })));
    }
    assert.equal(pages.length, 2);
    const [page, other] = pages;
    // 2026-12-27-003：手动强制重连入口收进顶栏工作区浮层的「运行与进度」分段。
    async function openReconnectButton(p) {
      const trig = p.locator('[data-ui-id="workspace-progress-trigger"]');
      await trig.waitFor();
      if ((await trig.getAttribute('aria-expanded')) !== 'true') await trig.click();
      await p.waitForSelector('.workspace-progress-popover button[data-section="run"]', { timeout: 10000 });
      await p.click('.workspace-progress-popover button[data-section="run"]');
      const btn = p.locator('.workspace-progress-popover [aria-label="恢复连接"]');
      await btn.waitFor();
      return btn;
    }
    for (const p of pages) {
      p.setDefaultTimeout(10000);
      await p.locator(".chat-compose textarea").first().waitFor();
      await p.locator('[data-ui-id="workspace-progress-trigger"]').waitFor();
      assert.equal(await p.locator('[aria-label="重新加载窗口"]').count(), desktop ? 1 : 0);
    }
    await sleep(700);
    assert.equal(streams.size, 2);
    const input = page.locator(".chat-compose textarea").first();
    await input.fill("离线测试");
    await input.press("Enter");
    for (let i = 0; !prompts.length && i < 100; i++) await sleep(100);
    assert.equal(prompts.length, 1);
    const connections = streams.get(prompts[0]);
    const background = [...streams.values()].find(list => list !== connections);
    const before = background.length;
    const first = connections.at(-1);
    const runId = "mock-run";
    first.send("run_admitted", { runId }, 1);
    first.send("token", { runId, text: "开头甲" }, 2);
    await page.getByText("开头甲", { exact: false }).first().waitFor();
    await input.fill("保留这段草稿");
    const count = connections.length;
    await openReconnectButton(page);
    await page.locator('[aria-label="恢复连接"]').evaluate(el => { el.click(); el.click(); });
    for (let i = 0; connections.length === count && i < 80; i++) await sleep(100);
    assert.equal(connections.length, count + 1);
    const next = connections.at(-1);
    assert.equal(next.after, "2");
    next.send("token", { runId, text: "开头甲" }, 2);
    next.send("token", { runId, text: "结尾乙" }, 3);
    await page.getByText("开头甲结尾乙", { exact: false }).first().waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /开头甲开头甲/);
    // 在相同的已连接窗口连续送入 20 个批次，计时包含本地 SSE、渲染和观察器。
    const times = [];
    console.log("浏览器调度", await page.evaluate(async () => {
      const start = performance.now();
      const [timer, frame] = await Promise.all([
        new Promise(done => setTimeout(() => done(Math.round(performance.now() - start)), 80)),
        Promise.race([new Promise(done => requestAnimationFrame(() => done(Math.round(performance.now() - start)))), new Promise(done => setTimeout(() => done("停帧"), 1500))]),
      ]);
      return { hidden: document.hidden, timer, frame };
    }));
    let finalText = "开头甲结尾乙";
    for (let i = 0; i < 20; i++) {
      const marker = "第" + i + "批结束";
      const text = "句子。".repeat(40) + marker;
      finalText += text;
      await page.evaluate((marker) => {
        window.seen = new Promise((resolve, reject) => {
          const root = document.querySelector(".chat-body");
          const timer = setTimeout(() => { observer.disconnect(); reject(Error("正文未追平")); }, 5000);
          const observer = new MutationObserver(() => {
            if (root.textContent.includes(marker)) {
              observer.disconnect();
              clearTimeout(timer);
              resolve(true);
            }
          });
          observer.observe(root, { characterData: true, childList: true, subtree: true });
        });
      }, marker);
      const start = performance.now();
      next.send("token", { runId, text }, i + 4);
      await page.evaluate(() => window.seen);
      times.push(Math.round(performance.now() - start));
    }
    times.sort((a, b) => a - b);
    console.log("20 批本地正文追平（ms）", { p50: times[9], p95: times[18] });
    assert.ok(times[18] < 1000, "本地重放不应因后台停帧每批等待一秒以上");
    assert.ok((await page.locator(".chat-body").textContent()).includes(finalText));
    next.send("run_finished", { runId, status: "completed", finalText }, 24);
    await page.locator(".stop-btn").waitFor({ state: "hidden" });
    assert.equal(await input.inputValue(), "保留这段草稿");
    assert.equal(background.length, before);
    assert.equal(background.at(-1).res.destroyed, false);
    assert.equal(prompts.length, 1);
    // 验证断流后的自动重连，旧任务不重发。
    next.res.destroy();
    for (let i = 0; connections.length === count + 1 && i < 80; i++) await sleep(100);
    assert.equal(connections.length, count + 2);
    assert.equal(connections.at(-1).after, "24");
    assert.equal(prompts.length, 1);
    assert.equal(background.length, before);
    assert.equal(await input.inputValue(), "保留这段草稿");
    for (const [theme, width] of [["light", 980], ["dark", 1440]]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(value => document.documentElement.setAttribute("data-theme", value), theme);
      const toggle = page.locator('[data-ui-id="sidebar-toggle"]').first();
      await toggle.waitFor();
      const button = await toggle.evaluate(el => ({
        width: el.offsetWidth, height: el.offsetHeight, size: el.querySelector("svg")?.getAttribute("width"),
      }));
      assert.deepEqual(button, { width: 28, height: 28, size: "14" });
      assert.ok(await (await openReconnectButton(page)).isVisible());
      await page.keyboard.press("Escape");
    }
    if (desktop) {
      await page.locator('[aria-label="重新加载窗口"]').click();
      await page.getByRole("alertdialog").getByText("取消", {exact:true}).click();
      assert.equal(await input.inputValue(), "保留这段草稿");
      await page.locator('[aria-label="重新加载窗口"]').click();
      await Promise.all([
        page.waitForEvent("domcontentloaded"),
        page.getByRole("alertdialog").getByText("确定", { exact: true }).click(),
      ]);
      await openReconnectButton(page);
      assert.equal(prompts.length, 1, "重载窗口不得重复提交");
    }
    console.log(desktop ? "Electron" : "Web", "双会话重连、游标回放、终态、草稿与防重通过");
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
  }
}
