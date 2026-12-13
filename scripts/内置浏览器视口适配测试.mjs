#!/usr/bin/env node
/**
 * 内置浏览器视口适配测试。
 *
 * 离线部分：验证预设、归一化、帧预算纯函数，不启动浏览器。
 * 加 --live（或 OAW_BROWSER_VIEWPORT_LIVE=1）时启动本地 HTTP 页面，验证：
 *   - 手机预设真的改变 window.innerWidth / maxTouchPoints / 媒体查询；
 *   - touch tap 能点击页面按钮；
 *   - 切换预设不重载页面、表单值保留；
 *   - 横竖屏交换尺寸。
 *
 * 用法: node scripts/内置浏览器视口适配测试.mjs [--live]
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 独立 profile：不触碰用户正在使用的浏览器，也保证 live 测试可重复。
process.env.OAW_BROWSER_PROFILE = path.join(os.tmpdir(), `oaw-browser-viewport-${Date.now().toString(36)}`);

const {
  BROWSER_DEVICE_PRESETS,
  browserClick,
  browserClose,
  browserOpen,
  browserSessionKey,
  browserSnapshot,
  browserTabs,
  browserUserInput,
  deviceFrameBudget,
  getBrowserSession,
  normalizeBrowserViewport,
  shutdownBrowsers,
  subscribeBrowser,
} = await import("../server/内置浏览器.mjs");
const { installEmbeddedBrowserHost } = await import("../server/平台/浏览器驱动.mjs");

const LIVE = process.argv.includes("--live") || process.env.OAW_BROWSER_VIEWPORT_LIVE === "1";
let failed = 0;
function ok(msg) { console.log(`  ✓ ${msg}`); }
function fail(msg) { console.error(`  ✗ ${msg}`); failed = 1; }
async function test(name, fn) {
  try { await fn(); ok(name); } catch (error) { fail(`${name}: ${error.message}`); }
}

console.log("\n▶ 视口预设与归一化（离线）");

await test("预设包含 responsive / desktop / tablet / mobile", () => {
  assert.deepEqual(BROWSER_DEVICE_PRESETS.map((item) => item.id), ["responsive", "desktop", "tablet", "mobile"]);
});

await test("手机竖屏 / 横屏尺寸与触控", () => {
  const portrait = normalizeBrowserViewport({ preset: "mobile" });
  assert.deepEqual(
    { width: portrait.width, height: portrait.height, dpr: portrait.dpr, mobile: portrait.mobile, touch: portrait.touch, orientation: portrait.orientation },
    { width: 390, height: 844, dpr: 2, mobile: true, touch: true, orientation: "portrait" },
  );
  const landscape = normalizeBrowserViewport({ preset: "mobile", orientation: "landscape" });
  assert.equal(landscape.width, 844);
  assert.equal(landscape.height, 390);
  assert.equal(landscape.orientation, "landscape");
});

await test("桌面 / 平板预设不串味", () => {
  const desktop = normalizeBrowserViewport({ preset: "desktop" });
  assert.deepEqual(
    { width: desktop.width, height: desktop.height, dpr: desktop.dpr, mobile: desktop.mobile, touch: desktop.touch },
    { width: 1440, height: 900, dpr: 1, mobile: false, touch: false },
  );
  const tablet = normalizeBrowserViewport({ preset: "tablet" });
  assert.deepEqual(
    { width: tablet.width, height: tablet.height, dpr: tablet.dpr, mobile: tablet.mobile, touch: tablet.touch },
    { width: 820, height: 1180, dpr: 2, mobile: true, touch: true },
  );
});

await test("responsive 按面板宽度决定 mobile，并保留 touch 上报", () => {
  const narrow = normalizeBrowserViewport({ preset: "responsive", width: 390, height: 800, touch: true });
  assert.equal(narrow.width, 390);
  assert.equal(narrow.height, 800);
  assert.equal(narrow.dpr, 1);
  assert.equal(narrow.mobile, true);
  assert.equal(narrow.touch, true);
  const wide = normalizeBrowserViewport({ preset: "responsive", width: 1000, height: 700 });
  assert.equal(wide.mobile, false);
  assert.equal(wide.touch, false);
});

await test("0 尺寸回退到 fallback，非法 preset 回退 responsive", () => {
  const fallback = normalizeBrowserViewport({ preset: "responsive", width: 0, height: 0 }, { width: 800, height: 600 });
  assert.equal(fallback.width, 800);
  assert.equal(fallback.height, 600);
  assert.equal(fallback.preset, "responsive");
  const invalid = normalizeBrowserViewport({ preset: "watch", width: 500, height: 500 });
  assert.equal(invalid.preset, "responsive");
});

await test("尺寸 clamp 到 320×240–2400×1600", () => {
  const small = normalizeBrowserViewport({ preset: "responsive", width: 100, height: 100 });
  assert.equal(small.width, 320);
  assert.equal(small.height, 240);
  const large = normalizeBrowserViewport({ preset: "responsive", width: 99999, height: 99999 });
  assert.equal(large.width, 2400);
  assert.equal(large.height, 1600);
});

console.log("\n▶ 帧预算（离线）");

await test("手机预算：DPR2 采样、everyNthFrame=1、交互/静止间隔", () => {
  const budget = deviceFrameBudget({ width: 390, height: 844, dpr: 2 });
  assert.equal(budget.maxWidth, 780);
  assert.equal(budget.maxHeight, 1600, "844×2 应被 1600 上限截断");
  assert.equal(budget.everyNthFrame, 1);
  assert.equal(budget.intervalMs, 60);
  assert.equal(budget.idleIntervalMs, 250);
  assert.equal(budget.quality, 55);
});

await test("桌面预算不被无谓放大", () => {
  const budget = deviceFrameBudget({ width: 1440, height: 900, dpr: 1 });
  assert.equal(budget.maxWidth, 1440);
  assert.equal(budget.maxHeight, 900);
});

await test("平板预算受 1600 上限约束", () => {
  const budget = deviceFrameBudget({ width: 820, height: 1180, dpr: 2 });
  assert.equal(budget.maxWidth, 1600);
  assert.equal(budget.maxHeight, 1600);
});

console.log("\n▶ 契约接线（离线）");

await test("服务端导出视口函数与预设；stateView 暴露 device/devices", async () => {
  const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server", "内置浏览器.mjs"), "utf8");
  assert.match(source, /export function normalizeBrowserViewport/, "应导出 normalizeBrowserViewport");
  assert.match(source, /export function deviceFrameBudget/, "应导出 deviceFrameBudget");
  assert.match(source, /export const BROWSER_DEVICE_PRESETS/, "应导出 BROWSER_DEVICE_PRESETS");
  assert.match(source, /device: this\.state\.device/, "stateView 应暴露 device");
  assert.match(source, /devices: BROWSER_DEVICE_PRESETS\.map/, "stateView 应暴露 devices");
  assert.match(source, /Emulation\.setDeviceMetricsOverride/, "resize 应应用 device metrics");
  assert.match(source, /Emulation\.setTouchEmulationEnabled/, "resize 应应用 touch emulation");
  assert.match(source, /Input\.dispatchTouchEvent/, "应支持触控注入");
  assert.match(source, /action === "touch"/, "用户输入应支持 action=touch");
  assert.match(source, /this\.state\.device\?\.touch/, "click 应按设备触控切换 tap");
});

await test("面板可见性同步覆盖模块页（设置/地图等），避免原生视图盖住 DOM", async () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const panel = fs.readFileSync(path.join(root, "client", "src", "components", "内置浏览器面板.jsx"), "utf8");
  assert.match(panel, /\.pending-modal-mask, \.fb-confirm-mask, \.module-view/, "遮挡选择器应包含 .module-view（模块页全屏时隐藏原生视图）");
  assert.match(panel, /设置视图可见\(会话键, visible && !hidden && !modal && state\.active\)/, "可见性应同时受 visible / hidden / 遮挡门禁约束");
});

function createMockHost() {
  const state = {
    tabs: new Map([["tab-1", { id: "tab-1", url: "about:blank", title: "Mock" }]]),
    active: "tab-1",
    detached: false,
  };
  const commands = [];
  let currentUrl = "about:blank";
  let origin = 1;
  const transport = {
    ready: Promise.resolve(),
    sessionId: null,
    on() { return () => {}; },
    close() {},
    async send(method, params = {}) {
      commands.push({ method, params });
      if (method === "Page.navigate") {
        currentUrl = String(params.url || currentUrl);
        origin += 1;
        return {};
      }
      if (method === "Page.getLayoutMetrics") {
        return { cssLayoutViewport: { clientWidth: 390, clientHeight: 844 } };
      }
      if (method === "Page.captureScreenshot") {
        return { data: Buffer.from("mock-jpeg").toString("base64") };
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression || "");
        if (expr.includes("document.readyState")) {
          return { result: { value: { ready: "complete", origin } } };
        }
        if (expr.includes("getElementsByTagName")) {
          return { result: { value: "stable:1" } };
        }
        if (expr.includes("rect.left")) {
          return { result: { value: { x: 10, y: 10, text: "ok" } } };
        }
        if (expr.includes("data-oaw-ref")) {
          return { result: { value: { url: currentUrl, title: "Mock", elements: ['[e1] button "ok"'], text: "mock" } } };
        }
        if (expr.includes("document.title")) {
          return { result: { value: { url: currentUrl, title: "Mock" } } };
        }
        if (expr.includes("href") && expr.includes("timeOrigin")) {
          return { result: { value: { origin, href: currentUrl } } };
        }
        if (expr.includes("timeOrigin")) {
          return { result: { value: origin } };
        }
        if (expr.includes("location.href")) {
          return { result: { value: currentUrl } };
        }
        if (expr.includes("window.scrollBy")) {
          return { result: { value: { y: 0, height: 1000 } } };
        }
        return { result: { value: true } };
      }
      return {};
    },
  };
  return {
    kind: "embedded",
    supportsScreencast: false,
    commands,
    state,
    async attach() { return transport; },
    async listTabs() {
      return [...state.tabs.values()].map((tab) => ({ ...tab, type: "page", active: tab.id === state.active }));
    },
    async newTab(_key, url) {
      const id = `tab-${state.tabs.size + 1}`;
      state.tabs.set(id, { id, url, title: "Mock" });
      state.active = id;
      return { tabId: id, url };
    },
    async switchTab(_key, id) {
      state.active = id;
      return { tabId: id, url: state.tabs.get(id)?.url || "about:blank" };
    },
    async closeTab(_key, id) {
      state.tabs.delete(id);
      if (state.active === id) state.active = [...state.tabs.keys()].pop() || "";
      return { closed: id, activeTabId: state.active };
    },
    async setBounds() { return true; },
    async setVisible() { return true; },
    async detach() { state.detached = true; },
  };
}

await test("embedded 服务端契约：mock host 下 driver/视口/touch/标签/detach", async () => {
  const mock = createMockHost();
  installEmbeddedBrowserHost(mock);
  process.env.OAW_BROWSER_DRIVER = "embedded";
  const key = browserSessionKey("mock", "embedded");
  try {
    const opened = await browserOpen(key, "https://mock.example/");
    assert.equal(opened.active, true);
    const session = getBrowserSession(key);
    assert.equal(session.stateView().driver, "embedded", "state.driver 应为 embedded");
    const resized = await browserUserInput(key, { action: "resize", preset: "mobile" });
    assert.equal(resized.viewport.width, 390, "mock 应收到手机视口");
    assert.ok(mock.commands.some(({ method, params }) => method === "Emulation.setDeviceMetricsOverride" && params.width === 390 && params.mobile === true), "应下发 mobile device metrics");
    assert.ok(mock.commands.some(({ method, params }) => method === "Emulation.setTouchEmulationEnabled" && params.enabled === true), "应启用 touch emulation");
    const tabs = await browserTabs(key, "list");
    assert.ok(tabs.tabs.length >= 1, "embedded 标签应来自 host.listTabs");
    assert.ok(!mock.commands.some(({ method }) => method === "Page.startScreencast"), "embedded 不应启动 screencast 帧流");
    const snapshot = await browserSnapshot(key);
    assert.ok(snapshot.elements.some((line) => /button/.test(line)), "快照应来自 mock 页面");
    const clicked = await browserClick(key, "e1");
    assert.ok(clicked.clicked, "embedded Agent 点击应返回成功");
    assert.ok(mock.commands.some(({ method }) => method === "Input.dispatchTouchEvent"), "touch 设备应走 dispatchTouchEvent");
    // 内嵌用户点击按 state.viewport 换算，不做 Page.getLayoutMetrics 往返（该命令可能无应答）。
    await browserUserInput(key, { action: "click", nx: 0.25, ny: 0.5, pointerType: "mouse" });
    assert.ok(!mock.commands.some(({ method }) => method === "Page.getLayoutMetrics"), "embedded 坐标换算不应依赖 Page.getLayoutMetrics");
    assert.ok(
      mock.commands.some(({ method, params }) => method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.x === 98),
      "embedded 归一化坐标应按 state.viewport（390×844）换算",
    );
  } finally {
    await browserClose(key, { force: true }).catch(() => {});
    assert.equal(mock.state.detached, true, "close 应调用 host.detach");
    process.env.OAW_BROWSER_DRIVER = "system";
  }
});

if (LIVE) {
  console.log("\n▶ 真实浏览器链路（本地 HTTP 页面）");
  const server = http.createServer((req, res) => {
    if (req.url === "/favicon.ico") { res.writeHead(204); res.end(); return; }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{margin:0;font:16px/1.5 sans-serif;padding:24px}button{width:240px;height:80px;font-size:20px}</style>
</head><body>
<h1 id="title">viewport</h1>
<button id="tap">tap</button>
<input id="name" value="">
<div style="height:4000px;background:linear-gradient(#ffffff,#dddddd)"></div>
<script>
  window.__tapCount = 0;
  window.__viewport = () => ({
    w: innerWidth,
    h: innerHeight,
    touch: navigator.maxTouchPoints,
    coarse: matchMedia('(pointer: coarse)').matches,
    mobileMedia: matchMedia('(max-width: 600px)').matches,
    origin: performance.timeOrigin,
  });
  document.getElementById('tap').addEventListener('click', () => { window.__tapCount += 1; });
</script>
</body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const key = browserSessionKey("live", "viewport");
  try {
    await test("启动并打开本地页面", async () => {
      const state = await browserOpen(key, `http://127.0.0.1:${port}/`);
      assert.equal(state.active, true);
      assert.match(state.url, new RegExp(`127\\.0\\.0\\.1:${port}`));
    });

    await test("手机预设真的改变 window.innerWidth / maxTouchPoints / 媒体查询", async () => {
      const result = await browserUserInput(key, { action: "resize", preset: "mobile" });
      assert.equal(result.viewport?.width, 390, "resize 返回值应带手机宽度");
      const session = getBrowserSession(key);
      const view = session.stateView();
      assert.equal(view.device?.preset, "mobile", "stateView.device 应为 mobile");
      assert.equal(view.device?.touch, true, "stateView.device.touch 应为 true");
      assert.equal(view.devices?.length, 4, "stateView.devices 应下发 4 个预设");
      const viewport = JSON.parse(await session.evaluate("JSON.stringify(window.__viewport())"));
      assert.equal(viewport.w, 390, `innerWidth 应为 390，实际 ${viewport.w}`);
      assert.equal(viewport.h, 844, `innerHeight 应为 844，实际 ${viewport.h}`);
      assert.ok(viewport.touch > 0, "maxTouchPoints 应大于 0");
      assert.equal(viewport.coarse, true, "应命中 pointer: coarse");
      assert.equal(viewport.mobileMedia, true, "应命中 max-width:600px");
    });

    await test("touch tap 能点击页面按钮", async () => {
      const snapshot = await browserSnapshot(key);
      const line = snapshot.elements.find((item) => /\[e\d+\] button "tap"/.test(item));
      assert.ok(line, `快照应包含 tap 按钮：${JSON.stringify(snapshot.elements.slice(0, 8))}`);
      const ref = line.match(/\[(e\d+)\]/)[1];
      const before = Number(await getBrowserSession(key).evaluate("window.__tapCount")) || 0;
      await browserClick(key, ref);
      const after = Number(await getBrowserSession(key).evaluate("window.__tapCount")) || 0;
      assert.ok(after > before, `tap 后计数应增加（${before} → ${after}）`);
    });

    await test("切换预设不重载页面，表单值保留", async () => {
      const session = getBrowserSession(key);
      const before = JSON.parse(await session.evaluate("JSON.stringify(window.__viewport())"));
      await session.evaluate("document.getElementById('name').value = 'kept'");
      await browserUserInput(key, { action: "resize", preset: "desktop" });
      const after = JSON.parse(await session.evaluate("JSON.stringify(window.__viewport())"));
      assert.equal(after.origin, before.origin, "切换预设不得重载页面（timeOrigin 应不变）");
      assert.equal(after.w, 1440, "桌面预设 innerWidth 应为 1440");
      assert.equal(await session.evaluate("document.getElementById('name').value"), "kept", "表单值应保留");
    });

    await test("横竖屏交换尺寸，不重载", async () => {
      const session = getBrowserSession(key);
      const beforeOrigin = Number(await session.evaluate("performance.timeOrigin"));
      await browserUserInput(key, { action: "resize", preset: "mobile", orientation: "landscape" });
      const viewport = JSON.parse(await session.evaluate("JSON.stringify(window.__viewport())"));
      assert.equal(viewport.w, 844);
      assert.equal(viewport.h, 390);
      assert.equal(viewport.origin, beforeOrigin, "横竖屏切换不得重载页面");
    });

    await test("帧流：交互期有帧、静止后降频（记录指标）", async () => {
      const frames = { count: 0, bytes: 0 };
      const off = subscribeBrowser(key, (type, data) => {
        if (type === "frame" && data?.data) {
          frames.count += 1;
          frames.bytes += data.data.length;
        }
      });
      const session = getBrowserSession(key);
      await session.noteSubscribers(1);
      try {
        for (let index = 0; index < 10; index += 1) {
          await browserUserInput(key, { action: "wheel", nx: 0.5, ny: 0.5, deltaY: 600 });
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
        const interactive = { ...frames };
        frames.count = 0;
        frames.bytes = 0;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        console.log(`  · frame metrics: interactive=${interactive.count} frames / ${Math.round(interactive.bytes / 1024)}KB in ~1.3s; idle=${frames.count} frames / ${Math.round(frames.bytes / 1024)}KB in 1s`);
        assert.ok(interactive.count > 0, "交互期应产生帧");
        assert.ok(interactive.bytes > 0, "交互期应产生帧字节");
      } finally {
        await session.noteSubscribers(0);
        off();
      }
    });
  } finally {
    await browserClose(key, { force: true }).catch(() => {});
    shutdownBrowsers();
    await new Promise((resolve) => server.close(resolve));
  }
} else {
  console.log("\n（跳过真实浏览器链路：加 --live 运行）");
}

console.log(failed ? "\n内置浏览器视口适配测试：失败" : "\n内置浏览器视口适配测试：通过");
process.exit(failed ? 1 : 0);
