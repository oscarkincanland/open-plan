#!/usr/bin/env node
/**
 * 第三批 v2 真实行为回归：LiveActivityStack 渲染/定时器/卸载。
 *
 * 覆盖（真实浏览器渲染 React 组件，不是源码正则）：
 *   1) 首次挂载不播离场动画；
 *   2) 快速切行 A→B→C（均在 280ms 内）动画结束后只留当前行，无滞留离场行；
 *   3) 切行后 280ms 内同 id 流式更新（分别早于首帧 rAF 的 5ms 窗口与 120ms 窗口）
 *      不能取消旧行离场定时器；结束后只留当前行且内容为最新流式文本；
 *   4) 同 id 更新不触发离场动画；
 *   5) 离场动画进行中卸载：DOM 清空且 280ms 定时器被 clearTimeout 清理；
 *   6) 全程无 pageerror / 未捕获异常。
 *
 * 用法: node scripts/批次三LiveActivity行为测试.mjs
 * 环境变量: OAW_SOURCE_ROOT（可选，默认脚本所在仓库根）；OAW_RESULT_OUT（可选，写 JSON）
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_ROOT = path.resolve(process.env.OAW_SOURCE_ROOT || ROOT);
const OUT = process.env.OAW_RESULT_OUT || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const clientRequire = createRequire(path.join(ROOT, "client", "node_modules", "noop.js"));
const esbuild = clientRequire("esbuild");
function loadChromium() {
  const candidates = [
    path.join(ROOT, "node_modules"),
    path.join(ROOT, "client", "node_modules"),
    path.join(ROOT, "..", "pi-web", "node_modules"),
    path.join(ROOT, "..", "pi-web"),
    path.join(process.env.APPDATA || "", "npm", "node_modules"),
  ];
  for (const dir of candidates) {
    try { return createRequire(path.join(dir, "noop.js"))("playwright").chromium; } catch {}
  }
  throw new Error("未找到 playwright：请确认可从相邻 pi-web 或全局 npm 加载");
}

const componentPath = path.join(SRC_ROOT, "client", "src", "components", "会话流", "LiveActivityStack.jsx");
const entry = `
import React from "react";
import { createRoot } from "react-dom/client";
import LiveActivityStack from ${JSON.stringify(componentPath.replace(/\\/g, "/"))};
const renderRow = (item) => React.createElement("span", { "data-row-text": "" }, String(item?.text || item?.id || ""));
let setState = null;
function App() {
  const [state, set] = React.useState({ items: [], reducedMotion: false });
  setState = set;
  return React.createElement("div", { id: "stack-host" }, React.createElement(LiveActivityStack, { items: state.items, renderRow, reducedMotion: state.reducedMotion }));
}
const root = createRoot(document.getElementById("root"));
root.render(React.createElement(App));
window.__setItems = (items, options = {}) => { setState({ items: Array.isArray(items) ? items : [], reducedMotion: Boolean(options.reducedMotion) }); };
window.__unmount = () => root.unmount();
const origSetTimeout = window.setTimeout.bind(window);
const origClearTimeout = window.clearTimeout.bind(window);
const pending280 = new Set();
window.setTimeout = (fn, ms, ...args) => {
  if (Number(ms) === 280) {
    let id;
    id = origSetTimeout(() => { pending280.delete(id); fn(...args); }, ms);
    pending280.add(id);
    return id;
  }
  return origSetTimeout(fn, ms, ...args);
};
window.clearTimeout = (id) => { pending280.delete(id); return origClearTimeout(id); };
window.__pending280 = () => pending280.size;
`;

const built = await esbuild.build({
  stdin: { contents: entry, resolveDir: path.join(ROOT, "client"), loader: "js" },
  bundle: true, format: "iife", write: false, platform: "browser",
  loader: { ".jsx": "jsx" }, jsx: "transform",
  nodePaths: [path.join(ROOT, "client", "node_modules")],
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "silent",
});
const bundle = built.outputFiles?.[0]?.text || "";

const report = { srcRoot: SRC_ROOT, checks: {}, pageErrors: [], consoleErrors: [] };
let failed = 0;
const check = (name, ok, details) => {
  report.checks[name] = { ok: Boolean(ok), ...(details ? { details } : {}) };
  if (!ok) failed = 1;
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${ok || !details ? "" : ` :: ${JSON.stringify(details)}`}`);
};

const chromium = loadChromium();
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true, args: ["--no-sandbox"] }).catch(() => chromium.launch({ headless: true, args: ["--no-sandbox"] }));
  const page = await browser.newPage({ viewport: { width: 900, height: 400 } });
  page.on("pageerror", (e) => report.pageErrors.push(String(e?.message || e)));
  page.on("console", (msg) => { if (msg.type() === "error") report.consoleErrors.push(msg.text()); });
  await page.setContent(`<!doctype html><html><body><div id="root"></div><script>${bundle.replace(/<\/script>/gi, "<\\/script>")}</script></body></html>`, { waitUntil: "load" });
  await page.waitForFunction(() => Boolean(window.__setItems), null, { timeout: 8000 });

  const snap = () => page.evaluate(() => {
    const rows = [...document.querySelectorAll(".tl-live-stack .tl-live-row")].map((el) => ({
      id: el.getAttribute("data-live-item-id"),
      hidden: el.getAttribute("aria-hidden") === "true",
      cls: el.className,
      text: (el.textContent || "").trim(),
      opacity: getComputedStyle(el).opacity,
    }));
    return { rows, rowCount: rows.length, leaving: rows.filter((r) => r.hidden || r.cls.includes("is-leaving")).length, entering: rows.filter((r) => r.cls.includes("is-entering")).length, pending280: window.__pending280() };
  });
  const reset = async () => {
    await page.evaluate(() => window.__setItems([]));
    await sleep(360);
  };
  const setItems = (items) => page.evaluate((list) => window.__setItems(list), items);

  // 1. 首次挂载不播动画
  await setItems([{ id: "mount", text: "mount-row" }]);
  await sleep(100);
  const first = await snap();
  check("首次挂载不播离场动画", first.rowCount === 1 && first.leaving === 0 && first.entering === 0 && first.rows[0].id === "mount" && first.pending280 === 0, first);

  // 2. 快速切行 A→B→C（间隔均 < 280ms），动画结束后只留 C
  await reset();
  await setItems([{ id: "A", text: "row-A" }]);
  await sleep(60);
  await setItems([{ id: "A", text: "row-A" }, { id: "B", text: "row-B" }]);
  await sleep(50);
  const midAB = await snap();
  await setItems([{ id: "A", text: "row-A" }, { id: "B", text: "row-B" }, { id: "C", text: "row-C" }]);
  await sleep(50);
  const midBC = await snap();
  await sleep(420);
  const afterABC = await snap();
  check("快速切行 A→B→C 动画结束只留当前行 C", afterABC.rowCount === 1 && afterABC.rows[0].id === "C" && afterABC.rows[0].text === "row-C" && afterABC.leaving === 0 && afterABC.entering === 0 && afterABC.pending280 === 0, { midAB, midBC, afterABC });

  // 3. 同 id 流式更新（5ms，早于首帧 rAF）位于离场窗口内：旧行仍应在 280ms 后退出
  await reset();
  await setItems([{ id: "A", text: "row-A" }]);
  await sleep(60);
  await setItems([{ id: "A", text: "row-A" }, { id: "B", text: "B-v1" }]);
  await sleep(5);
  await setItems([{ id: "A", text: "row-A" }, { id: "B", text: "B-v2" }]);
  await sleep(20);
  await setItems([{ id: "A", text: "row-A" }, { id: "B", text: "B-v3" }]);
  await sleep(430);
  const afterSameEarly = await snap();
  check("离场窗口内同 id 更新（5ms 早于 rAF）不阻塞旧行退出", afterSameEarly.rowCount === 1 && afterSameEarly.rows[0].id === "B" && afterSameEarly.rows[0].text === "B-v3" && afterSameEarly.leaving === 0 && afterSameEarly.entering === 0 && afterSameEarly.pending280 === 0, afterSameEarly);

  // 4. 同 id 流式更新（120ms，离场动画中段）：同样不阻塞旧行退出
  await reset();
  await setItems([{ id: "A", text: "row-A" }]);
  await sleep(60);
  await setItems([{ id: "A", text: "row-A" }, { id: "B", text: "B-mid-1" }]);
  await sleep(120);
  await setItems([{ id: "A", text: "row-A" }, { id: "B", text: "B-mid-2" }]);
  await sleep(360);
  const afterSameMid = await snap();
  check("离场动画中段（120ms）同 id 更新不阻塞旧行退出", afterSameMid.rowCount === 1 && afterSameMid.rows[0].id === "B" && afterSameMid.rows[0].text === "B-mid-2" && afterSameMid.leaving === 0 && afterSameMid.entering === 0 && afterSameMid.pending280 === 0, afterSameMid);

  // 5. 同 id 内容更新不触发动效（无离场行、无 is-entering、无 280ms 定时器）
  await reset();
  await setItems([{ id: "S", text: "stream-1" }]);
  await sleep(50);
  await setItems([{ id: "S", text: "stream-2" }]);
  await sleep(80);
  const streamOnly = await snap();
  check("同 id 更新不触发离场动画", streamOnly.rowCount === 1 && streamOnly.rows[0].id === "S" && streamOnly.rows[0].text === "stream-2" && streamOnly.leaving === 0 && streamOnly.entering === 0 && streamOnly.pending280 === 0, streamOnly);

  // 6. 离场动画进行中卸载：DOM 清空，280ms 定时器被清理
  await reset();
  await setItems([{ id: "U1", text: "row-U1" }]);
  await sleep(60);
  await setItems([{ id: "U1", text: "row-U1" }, { id: "U2", text: "row-U2" }]);
  await sleep(30);
  const beforeUnmount = await snap();
  await page.evaluate(() => window.__unmount());
  await sleep(80);
  const afterUnmount = await snap();
  await sleep(320);
  const afterUnmountWait = await snap();
  check("卸载清理：DOM 清空且离场定时器被清理", beforeUnmount.pending280 > 0 && afterUnmount.rowCount === 0 && afterUnmount.pending280 === 0 && afterUnmountWait.rowCount === 0 && afterUnmountWait.pending280 === 0, { beforeUnmount, afterUnmount, afterUnmountWait });

  check("无 pageErrors", report.pageErrors.length === 0, report.pageErrors);
  check("无未捕获 console error", report.consoleErrors.filter((text) => !/Failed to load resource|favicon/i.test(text)).length === 0, report.consoleErrors);
} catch (error) {
  report.error = String(error?.stack || error);
  failed = 1;
  console.error(report.error);
} finally {
  if (browser) await browser.close();
}
if (OUT) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2), "utf8");
}
console.log(failed ? "\n批次三 LiveActivity 行为测试：失败" : "\n批次三 LiveActivity 行为测试：全部通过");
process.exit(failed ? 1 : 0);
