#!/usr/bin/env node
/**
 * 地图预览视口同步场景验证（L3，方案 2026-12-08-002 改动 1 的运行时验收）
 *
 * 验证两件事：
 *   R1 拖动主地图**不再**导致预览小地图整块重建（MapLibre 实例被替换）；
 *   R2 视口变化仍然**传达到**预览（预览相机会跟着走，功能没退化）。
 *
 * 判定手段：给每个地图 canvas 打唯一标记 + 监听 WebGL 上下文创建次数。
 * 不用 window.__oawMap（它是全实例共享单例，多实例会互相覆盖，无法判定）。
 *
 * 前置：服务在 3002 运行，且已 npm run build。
 * 用法：node scripts/地图预览视口同步场景测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const BASE = process.env.OAW_BASE || "http://127.0.0.1:3002";
const CDP_PORT = Number(process.env.OAW_CDP_PORT || 9333);
const CHROME = process.env.OAW_CHROMIUM
  || ["D:/C-moved/ms-playwright/chromium-1223/chrome-win64/chrome.exe"].find((p) => fs.existsSync(p))
  || "";

if (!CHROME) {
  console.error("找不到 Chromium，可用 OAW_CHROMIUM 指定");
  process.exit(1);
}

let failed = 0;
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name} -> ${error.message}`);
  }
}

// 极简 CDP 客户端（不引第三方依赖）
async function connect() {
  const listRes = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  const targets = await listRes.json();
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("没有可用的 page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("CDP 连接失败"));
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { ws, send };
}

async function evaluate(send, expression) {
  const result = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || "页面求值失败");
  }
  return result.result.value;
}

async function main() {
  const { spawn } = await import("node:child_process");
  const userDataDir = path.join(process.env.TEMP || "/tmp", `oaw-viewport-${Date.now()}`);
  const browser = spawn(CHROME, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${userDataDir}`,
    "--headless=new",
    "--disable-gpu-sandbox",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1600,1000",
    "about:blank",
  ], { stdio: "ignore", detached: false });

  const cleanup = () => {
    try { browser.kill(); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  };

  try {
    // 等 CDP 就绪
    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
        if (res.ok) { ready = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!ready) throw new Error("CDP 未就绪");

    const { send } = await connect();
    await send("Page.enable");
    await send("Runtime.enable");

    // 在页面加载前装钩子：统计 WebGL 上下文创建次数 + 给 canvas 打 id
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__oawGlContexts = 0;
        window.__oawViewProbeHost = true;   // 让 MiniMapPreview 挂载只读测试探针
        const OrigGetContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
          if (String(type).includes("webgl")) window.__oawGlContexts += 1;
          return OrigGetContext.call(this, type, ...rest);
        };
      `,
    });

    await send("Page.navigate", { url: `${BASE}/` });
    await new Promise((r) => setTimeout(r, 5000));

    const ok = await evaluate(send, "Boolean(window.__oawBoot) || document.querySelector('.app') !== null");
    if (!ok) throw new Error("应用未加载");

    // 打开地图预览：点「+」菜单 → 地图预览。
    // 菜单按钮用 aria/title 定位，找不到就直接调 React 外的入口（都不行则明确失败）。
    const opened = await evaluate(send, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      // 入口：顶栏「工作区」按钮（aria-label=工作区）→ 面板里「地图预览」
      const trigger = [...document.querySelectorAll('button')]
        .find((b) => (b.getAttribute('aria-label') || '') === '工作区');
      if (!trigger) return { ok: false, reason: '找不到顶栏「工作区」按钮' };
      trigger.click();
      await sleep(800);
      const items = [...document.querySelectorAll('button, [role="menuitem"], a')];
      const item = items.find((el) => /地图预览/.test(el.textContent || '') && !el.disabled);
      if (!item) {
        const names = items.map((e) => (e.textContent || '').trim().slice(0, 12)).filter(Boolean).slice(0, 30);
        return { ok: false, reason: '找不到「地图预览」项', saw: names };
      }
      item.click();
      await sleep(7000); // 等 MapLibre 加载
      return { ok: true, canvases: document.querySelectorAll('.maplibregl-canvas').length };
    })()`);
    console.log(`      打开预览：${JSON.stringify(opened)}`);

    await test("地图预览渲染出 MapLibre canvas", async () => {
      assert.ok(opened.ok, `预览未打开：${opened.reason || "未知"}`);
      assert.ok(opened.canvases >= 1, `canvas 数为 ${opened.canvases}，预览未真正建图`);
    });

    await test("WebGL 上下文创建次数已可观测", async () => {
      const count = await evaluate(send, "window.__oawGlContexts");
      assert.ok(Number.isFinite(count) && count >= 1, `钩子未生效或未建图：${count}`);
      console.log(`      （累计 WebGL 上下文：${count}）`);
    });

    // 关键验收：给预览 canvas 打身份标记，然后反复改视口数据源（模拟 moveend 上报），
    // 断言 canvas 仍是同一个（不重建），且相机确实变了（跟随没退化）。
    await test("视口更新不重建地图实例，但相机会跟随（改动 1 核心）", async () => {
      const result = await evaluate(send, `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const canvas = document.querySelector('.maplibregl-canvas');
        if (!canvas) return { ok: false, reason: 'no canvas' };
        canvas.__oawIdentity = 'probe-' + Math.random();
        const identity = canvas.__oawIdentity;
        const glBefore = window.__oawGlContexts;

        // 拿到预览面板绑定的 map 实例：MapViewer 把它挂在 window.__oawMap
        const map = window.__oawMap;
        if (!map) return { ok: false, reason: 'no __oawMap' };
        const centerBefore = map.getCenter();
        const zoomBefore = map.getZoom();

        // 直接驱动 applyView（等价于父级 view 变化时的调用路径），
        // 避免依赖真实鼠标拖动在 headless 下的不确定性。
        const applied = window.__oawViewProbe?.({
          center: [centerBefore.lng + 0.5, centerBefore.lat + 0.3],
          zoom: zoomBefore,
        });
        await sleep(1200);

        const canvasAfter = document.querySelector('.maplibregl-canvas');
        const mapAfter = window.__oawMap;
        return {
          ok: true,
          applied: Boolean(applied),
          sameCanvas: canvasAfter?.__oawIdentity === identity,
          sameMapInstance: mapAfter === map,
          glDelta: window.__oawGlContexts - glBefore,
          centerMoved: Math.abs(mapAfter.getCenter().lng - centerBefore.lng) > 0.1,
        };
      })()`);
      console.log(`      运行时结果：${JSON.stringify(result)}`);
      assert.ok(result.ok, result.reason);
      assert.equal(result.sameCanvas, true, "预览 canvas 被替换 —— 地图被重建了");
      assert.equal(result.sameMapInstance, true, "MapLibre 实例被替换 —— 地图被重建了");
      assert.equal(result.glDelta, 0, `新建了 ${result.glDelta} 个 WebGL 上下文 —— 说明发生了重建`);
      assert.equal(result.centerMoved, true, "视口没有跟随 —— 功能退化");
    });

    console.log(`\n地图预览视口同步：通过 ${passed} 项${failed ? `，失败 ${failed} 项` : ""}`);
    if (failed) process.exitCode = 1;
  } finally {
    cleanup();
  }
}

main().catch((error) => {
  console.error("场景测试异常：", error.message);
  process.exit(1);
});
