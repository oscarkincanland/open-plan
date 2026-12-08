#!/usr/bin/env node
/**
 * 地图草稿可见与跟随行为测试（2026-12-07-009）
 *
 * 真实 Chromium + 运行中的服务（默认 http://127.0.0.1:3002）：
 *   B1 草稿 draftChanged 后地图层存在并按 bbox fit；
 *   B2 同一轮 fileChanged 含草稿路径 + operations.jsonl 时草稿层仍保留；
 *   B3 跨项目草稿事件切换项目并定位。
 *
 * 前置：npm start（或已有 3002 服务），workspace 内存在 zhejiang-map。
 * 用法：node scripts/地图草稿跟随浏览器测试.mjs
 */
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";

const BASE = process.env.OAW_BASE || "http://127.0.0.1:3002";
const ROOT = process.cwd();
function loadChromium() {
  for (const dir of [path.join(ROOT, "node_modules"), path.join(ROOT, "client", "node_modules"), path.join(ROOT, "..", "pi-web"), path.join(process.env.APPDATA || "", "npm", "node_modules")]) {
    try { return createRequire(path.join(dir, "noop.js"))("playwright").chromium; } catch {}
  }
  return null;
}
const chromium = loadChromium();
if (!chromium) {
  console.error("找不到 playwright；请把含 playwright 的 node_modules 放到仓库或 ../pi-web。");
  process.exit(1);
}
let browser;
const launchErrors = [];
for (const opts of [{}, { channel: "msedge" }, { channel: "chrome" }]) {
  try { browser = await chromium.launch({ headless: true, ...opts }); break; } catch (e) { launchErrors.push(String(e.message || e).slice(0, 160)); }
}
if (!browser) {
  console.error("Chromium 启动失败：\n" + launchErrors.join("\n"));
  process.exit(1);
}
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e.message || e)));
page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|favicon|ERR_/i.test(m.text())) errors.push(m.text()); });
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log("  ✓ " + name); }
  catch (e) { failed += 1; console.log("  ✗ " + name + "\n      " + (e.message || e)); }
}
const sleep = (ms) => page.waitForTimeout(ms);

await page.goto(BASE, { waitUntil: "domcontentloaded" });
await sleep(5000);
await page.locator('[aria-label="打开命令面板"]').first().click().catch(() => {});
await sleep(500);
await page.locator(".cmd-input").first().fill("浙江");
await sleep(600);
const option = page.locator('[role="option"]').filter({ hasText: "项目 · zhejiang-map" }).first();
assert.ok(await option.count(), "命令面板没有 zhejiang-map 项目项");
await option.click();
await sleep(1500);
await page.keyboard.press("Escape").catch(() => {});
await sleep(6500);
assert.ok(await page.locator(".mp").count(), "地图模块未打开");
assert.match((await page.locator(".mp-title").locator("xpath=..").innerText()).replace(/\s+/g, " "), /浙江省交通路网与区划图/, "地图未切到 zhejiang-map");
const project = "zhejiang-map";
const name = `诊断-跟随-${Date.now()}`;
let draftId = "";
try {
  const before = await page.evaluate(() => {
    const c = window.__oawMap?.getCenter?.();
    return c ? [Number(c.lng.toFixed(4)), Number(c.lat.toFixed(4))] : null;
  });
  const created = await page.evaluate(async ({ project, name }) => {
    const fc = { type: "FeatureCollection", features: [{ type: "Feature", properties: { name }, geometry: { type: "Point", coordinates: [121.5, 30.8] } }] };
    const res = await fetch(`/api/map/project/${project}/drafts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, geometryType: "point", geojson: JSON.stringify(fc), actor: "browser-test" }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }, { project, name });
  assert.equal(created.status, 201, "草稿创建失败");
  draftId = created.body?.draft?.id || "";
  assert.ok(draftId, "草稿 id 为空");

  await test("草稿 draftChanged 后渲染并按 bbox 定位", async () => {
    await page.evaluate(({ project, draftId, name }) => window.__oawMapBridge?.draftChanged?.({ project, draftId, action: "create", name, features: 1, bbox: [121.5, 30.8, 121.5, 30.8] }), { project, draftId, name });
    await sleep(7000);
    const state = await page.evaluate(() => {
      const m = window.__oawMap;
      const c = m?.getCenter?.();
      return { center: c ? [Number(c.lng.toFixed(4)), Number(c.lat.toFixed(4))] : null, zoom: m?.getZoom?.() ?? null, layers: (m?.getStyle?.().layers || []).map((l) => String(l.id)) };
    });
    assert.ok(state.layers.includes(draftId.startsWith("draft-") ? draftId : `draft-${draftId}`), "草稿层未渲染");
    assert.ok(state.center && Math.abs(state.center[0] - 121.5) < 0.05 && Math.abs(state.center[1] - 30.8) < 0.05, `地图未定位到草稿：${JSON.stringify(state.center)}`);
    assert.ok(state.zoom >= 12, `定位缩放不足：${state.zoom}`);
  });

  await test("fileChanged 含草稿与 operations.jsonl 时草稿层仍保留", async () => {
    await page.evaluate(({ project, draftId }) => window.__oawMapBridge?.fileChanged?.([`maps/${project}/agent/drafts/${draftId}.json`, `maps/${project}/operations.jsonl`]), { project, draftId });
    await sleep(7000);
    const layers = await page.evaluate(() => (window.__oawMap?.getStyle?.().layers || []).map((l) => String(l.id)));
    assert.ok(layers.includes(draftId.startsWith("draft-") ? draftId : `draft-${draftId}`), "fileChanged 后草稿层被清掉");
  });

  await test("跨项目草稿事件切换项目并定位", async () => {
    const projects = await fetch(`${BASE}/api/map/projects`).then((r) => r.json()).catch(() => null);
    const otherEntry = (projects?.projects || []).find((p) => p && p.project && p.project !== project);
    assert.ok(otherEntry, "需要至少两个地图项目才能验证跨项目跟随");
    const other = String(otherEntry.project);
    const otherName = String(otherEntry.name || other);
    await page.evaluate(({ other }) => window.__oawMapBridge?.draftChanged?.({ project: other, draftId: "browser-test-cross", action: "create", name: "跨项目", features: 1, bbox: [120.7, 29.9, 121.0, 30.2] }), { other });
    await sleep(7000);
    const state = await page.evaluate(() => {
      const c = window.__oawMap?.getCenter?.();
      return { center: c ? [Number(c.lng.toFixed(4)), Number(c.lat.toFixed(4))] : null, title: (document.querySelector(".mp-title")?.parentElement?.innerText || "").replace(/\s+/g, " ") };
    });
    assert.ok(state.title.includes(otherName) || state.title.includes(other), `面板未切到目标项目 ${other}/${otherName}：${state.title}`);
    assert.ok(state.center && Math.abs(state.center[0] - 120.85) < 0.2 && Math.abs(state.center[1] - 30.05) < 0.2, `跨项目未定位：${JSON.stringify(state.center)}`);
  });
  console.log(`  起始中心：${JSON.stringify(before)}（用于对照）`);
} finally {
  if (draftId) {
    await page.evaluate(async ({ project, draftId }) => {
      await fetch(`/api/map/project/${project}/drafts/${encodeURIComponent(draftId)}`, { method: "DELETE" });
    }, { project, draftId }).catch(() => {});
  }
  if (errors.length) console.log("  pageerror/console.error：" + errors.slice(0, 3).join(" | "));
  await browser.close();
}
console.log(failed ? `\n地图草稿跟随行为测试：失败 ${failed} 项` : "\n地图草稿跟随行为测试：通过");
process.exit(failed ? 1 : 0);
