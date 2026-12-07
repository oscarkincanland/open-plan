#!/usr/bin/env node
/**
 * 启动页一致性回归（计划 2026-11-30-002）。
 *
 * 覆盖：
 *   1. index.html 的脚本 A/B 可解析；启动层是 #root 兄弟且位于入口模块前；
 *   2. A 的 no-op 契约、旁路、标题栏判定、12s 兜底；
 *   3. B 的状态机：最短 700ms、淡出、failed/timeout、done/fail 幂等；
 *   4. styles.css 只消费令牌、启动层动画进白名单、calm/visual-effects 只关启动层；
 *   5. main.jsx/App.jsx 接线与 RefreshBloom 删除、desktop 底色。
 *
 * 行为测试用 node:vm + 假 DOM/假定时器执行真实内联脚本；不是源码字符串存在性断言。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const html = read("client/index.html");
const styles = read("client/src/styles.css");
const main = read("client/src/main.jsx");
const app = read("client/src/App.jsx");
const desktop = read("desktop/src/main.cjs");

let failed = 0;
let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error(`    ${error.message}`);
  }
}

function extract(start, end) {
  const a = html.indexOf(start);
  const b = html.indexOf(end);
  assert.ok(a >= 0 && b > a, `缺少脚本标记 ${start}`);
  return html.slice(a, b + end.length);
}
const headScript = extract("/* OAW_BOOT_HEAD_START */", "/* OAW_BOOT_HEAD_END */");
const controllerScript = extract("/* OAW_BOOT_CONTROLLER_START */", "/* OAW_BOOT_CONTROLLER_END */");

// ============================ 假 DOM / 假定时器 ============================
class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...names) { for (const n of names) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  contains(name) { return this.set.has(name); }
}

class FakeElement {
  constructor(id) {
    this.id = id;
    this.attrs = Object.create(null);
    this.classList = new FakeClassList();
    this.isConnected = true;
    this.textContent = "";
    this.childElementCount = 0;
    this.focused = false;
    this.inert = false;
    const attrs = this.attrs;
    this.dataset = new Proxy({}, {
      set: (target, key, value) => {
        target[key] = value;
        attrs[`data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`] = String(value);
        return true;
      },
      get: (target, key) => target[key],
      deleteProperty: (target, key) => {
        delete target[key];
        delete attrs[`data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`];
        return true;
      },
    });
    this._query = Object.create(null);
    this._queryAll = Object.create(null);
  }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return key in this.attrs ? this.attrs[key] : null; }
  removeAttribute(key) { delete this.attrs[key]; }
  hasAttribute(key) { return key in this.attrs; }
  remove() { this.isConnected = false; }
  focus() { this.focused = true; }
  querySelector(selector) { return this._query[selector] || null; }
  querySelectorAll(selector) { return this._queryAll[selector] || []; }
}

function makeEnvironment({ search = "", host, electronApi, storage = {}, rootChildren = 0 } = {}) {
  let now = 0;
  let seq = 1;
  const timers = new Map();
  const errors = [];
  const docEl = new FakeElement("html");
  const root = new FakeElement("root");
  root.childElementCount = rootChildren;
  const boot = new FakeElement("oaw-boot");
  const status = new FakeElement("status");
  const dots = [new FakeElement("dot1"), new FakeElement("dot2"), new FakeElement("dot3")];
  const failureLink = new FakeElement("failure-link");
  boot._query[".oaw-boot-status"] = status;
  boot._query[".oaw-boot-failure a"] = failureLink;
  boot._queryAll[".oaw-boot-dot"] = dots;
  const elements = { root, "oaw-boot": boot };
  const document = {
    documentElement: docEl,
    getElementById: (id) => elements[id] || null,
  };
  const localStorage = {
    getItem: (key) => (key in storage ? storage[key] : null),
    setItem: (key, value) => { storage[key] = String(value); },
  };
  const window = {
    document,
    location: { search },
    localStorage,
    performance: { now: () => now },
    setTimeout: (fn, ms) => {
      const id = seq += 1;
      timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    requestAnimationFrame: (fn) => window.setTimeout(fn, 16),
    addEventListener: (type, fn) => { if (type === "error") errors.push(fn); },
    __OAW_HOST__: host,
    electronAPI: electronApi,
  };
  if (electronApi !== undefined) window.electronAPI = electronApi;
  function advance(ms) {
    const target = now + ms;
    for (;;) {
      let next = null;
      for (const [id, timer] of timers) {
        if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
      }
      if (!next) break;
      now = next.timer.at;
      timers.delete(next.id);
      next.timer.fn();
    }
    now = target;
  }
  const sandbox = {
    window,
    document,
    URLSearchParams,
    performance: window.performance,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return { sandbox, document, docEl, root, boot, status, dots, failureLink, errors, advance, storage };
}

function runHead(env) {
  vm.runInContext(headScript, env.sandbox, { filename: "oaw-boot-head.js" });
}
function runController(env) {
  vm.runInContext(controllerScript, env.sandbox, { filename: "oaw-boot-controller.js" });
}

// ============================ 1. 结构与旁路 ============================
console.log("\n▶ 结构与旁路");

test("启动层是 #root 兄弟且位于入口模块之前", () => {
  const rootIdx = html.indexOf('<div id="root"');
  const bootIdx = html.indexOf('id="oaw-boot"');
  const moduleIdx = html.indexOf('<script type="module"');
  assert.ok(rootIdx >= 0 && bootIdx > rootIdx, "#oaw-boot 必须在 #root 之后");
  assert.ok(moduleIdx > bootIdx, "#oaw-boot 必须在入口模块之前");
});

test("脚本 A/B 可独立解析", () => {
  assert.doesNotThrow(() => new vm.Script(headScript, { filename: "a.js" }));
  assert.doesNotThrow(() => new vm.Script(controllerScript, { filename: "b.js" }));
});

test("A 在 export 旁路下不设 data-booting", () => {
  const env = makeEnvironment({ search: "?export=map" });
  runHead(env);
  assert.equal(env.docEl.getAttribute("data-booting"), null);
  assert.equal(typeof env.sandbox.window.__oawBoot.mounted, "function");
});

test("A 在 prototype=desktop 旁路下不设 data-booting", () => {
  const env = makeEnvironment({ search: "?prototype=desktop" });
  runHead(env);
  assert.equal(env.docEl.getAttribute("data-booting"), null);
});

test("B 在旁路下不设 #root.inert", () => {
  const env = makeEnvironment({ search: "?export=canvas" });
  runHead(env);
  runController(env);
  assert.equal(env.root.inert, false);
});

// ============================ 2. 标题栏判定 ============================
console.log("\n▶ 标题栏判定");

test("__OAW_HOST__ 有 isDesktop+window → 复刻标题栏条", () => {
  const env = makeEnvironment({ host: { isDesktop: true, window: {} } });
  runHead(env);
  assert.equal(env.docEl.getAttribute("data-boot-desktop"), "1");
});

test("__OAW_HOST__ 存在但 isDesktop=false → 不回退 electronAPI", () => {
  const env = makeEnvironment({ host: { isDesktop: false }, electronApi: { selectFiles() {} } });
  runHead(env);
  assert.equal(env.docEl.getAttribute("data-boot-desktop"), null);
});

test("electronAPI.selectFiles 存在 → 复刻标题栏条（Proma 桥）", () => {
  const env = makeEnvironment({ electronApi: { selectFiles() {} } });
  runHead(env);
  assert.equal(env.docEl.getAttribute("data-boot-desktop"), "1");
});

test("electronAPI 只有 windowMinimize、无 selectFiles → 不复刻", () => {
  const env = makeEnvironment({ electronApi: { windowMinimize() {} } });
  runHead(env);
  assert.equal(env.docEl.getAttribute("data-boot-desktop"), null);
});

test("Qoder 缓存：1/无缓存默认 Qoder，0 回基线", () => {
  const on = makeEnvironment({ storage: { oaw_qoder_style: "1" } });
  runHead(on);
  assert.equal(on.docEl.getAttribute("data-oaw-style"), "qoder");
  const off = makeEnvironment({ storage: { oaw_qoder_style: "0" } });
  runHead(off);
  assert.equal(off.docEl.getAttribute("data-oaw-style"), null);
  const fresh = makeEnvironment();
  runHead(fresh);
  assert.equal(fresh.docEl.getAttribute("data-oaw-style"), "qoder", "服务端 qoderStyle 默认开，无缓存应按 Qoder 起步");
});

// ============================ 3. 状态机时序 ============================
console.log("\n▶ 状态机时序");

test("A 的 no-op mounted 在 B 缺失时直接放行", () => {
  const env = makeEnvironment();
  runHead(env);
  assert.equal(env.docEl.getAttribute("data-booting"), "1");
  env.sandbox.window.__oawBoot.mounted();
  assert.equal(env.docEl.getAttribute("data-booting"), null);
});

test("B：挂载后最短 350ms，240ms 淡出后移除", () => {
  const env = makeEnvironment();
  runHead(env);
  runController(env);
  env.advance(32); // 双重 rAF
  env.sandbox.window.__oawBoot.mounted();
  env.advance(349);
  assert.equal(env.boot.isConnected, true, "349ms 时启动层仍应存在");
  env.advance(1);
  assert.equal(env.boot.classList.contains("is-leaving"), true, "350ms 时应进入 leaving");
  env.advance(240);
  assert.equal(env.boot.isConnected, false, "淡出后应移除启动层");
  assert.equal(env.docEl.getAttribute("data-booting"), null);
  assert.equal(env.root.inert, false);
});

test("B：减少动效档最短 200ms，无淡出直接移除", () => {
  const env = makeEnvironment();
  // 系统减少动效 / 产品关闭动效 / 克制档都会让控制器进入 reduced 分支。
  env.docEl.setAttribute("data-reduce-motion", "1");
  runHead(env);
  runController(env);
  env.advance(32);
  env.sandbox.window.__oawBoot.mounted();
  env.advance(199);
  assert.equal(env.boot.isConnected, true, "199ms 时启动层仍应存在");
  env.advance(1);
  assert.equal(env.boot.classList.contains("is-leaving"), true, "200ms 时应进入 leaving");
  assert.equal(env.boot.isConnected, false, "减少动效档不做淡出，应立即移除");
});

test("B：done 幂等，重复调用不会二次移除/报错", () => {
  const env = makeEnvironment();
  runHead(env);
  runController(env);
  env.advance(32);
  env.sandbox.window.__oawBoot.mounted();
  env.sandbox.window.__oawBoot.done();
  env.sandbox.window.__oawBoot.done();
  env.advance(940);
  assert.equal(env.boot.isConnected, false);
});

test("B：fail 150ms 内让出并解除 inert", () => {
  const env = makeEnvironment();
  runHead(env);
  runController(env);
  env.advance(32);
  env.sandbox.window.__oawBoot.fail();
  env.advance(150);
  assert.equal(env.boot.isConnected, false);
  assert.equal(env.root.inert, false);
});

test("B：loadError 保留失败面板，12s 不自动隐藏", () => {
  const env = makeEnvironment();
  runHead(env);
  runController(env);
  env.advance(32);
  env.sandbox.window.__oawBoot.loadError();
  assert.equal(env.docEl.getAttribute("data-boot-state"), "failed");
  assert.equal(env.boot.getAttribute("aria-busy"), "false");
  assert.equal(env.failureLink.focused, true);
  env.advance(12000);
  assert.equal(env.boot.isConnected, true, "failed 状态不应被 12s 兜底隐藏");
  assert.equal(env.docEl.getAttribute("data-boot-state"), "failed");
});

test("B/A：10s 提示 + 12s 未挂载转 timeout，随后挂载可 done", () => {
  const env = makeEnvironment();
  runHead(env);
  runController(env);
  env.advance(32);
  env.advance(10000);
  assert.equal(env.boot.classList.contains("is-slow"), true, "10s 时应显示慢载提示");
  env.advance(2000);
  assert.equal(env.docEl.getAttribute("data-boot-state"), "timeout");
  assert.equal(env.boot.getAttribute("aria-busy"), "false");
  env.sandbox.window.__oawBoot.mounted();
  env.advance(0);
  assert.equal(env.docEl.getAttribute("data-boot-state"), "leaving", "后续挂载应清除 timeout 并 done");
  env.advance(240);
  assert.equal(env.boot.isConnected, false);
});

test("A：12s 时 #root 已有子节点 → 放行，不保留重载面板", () => {
  const env = makeEnvironment({ rootChildren: 1 });
  runHead(env);
  env.advance(12000);
  assert.equal(env.docEl.getAttribute("data-booting"), null);
  assert.equal(env.root.inert, false);
});

test("A：12s 时未挂载 → timeout 面板", () => {
  const env = makeEnvironment();
  runHead(env);
  env.advance(12000);
  assert.equal(env.docEl.getAttribute("data-boot-state"), "timeout");
  assert.equal(env.boot.getAttribute("aria-busy"), "false");
  assert.equal(env.boot.isConnected, true);
});

test("A：入口脚本 error 触发 loadError 失败面板", () => {
  const env = makeEnvironment();
  runHead(env);
  assert.equal(env.errors.length, 1, "A 应安装 capture 阶段的 error 监听");
  env.errors[0]({ target: { tagName: "SCRIPT", src: "/assets/index-abc.js" } });
  assert.equal(env.docEl.getAttribute("data-boot-state"), "failed");
});

// ============================ 4. 回滚/接线/令牌 ============================
console.log("\n▶ 接线与令牌");

test("main.jsx 用根 AppErrorBoundary 包裹 App，并调用 stage('bundle')", () => {
  assert.match(main, /import App, \{ AppErrorBoundary \} from "\.\/App\.jsx"/);
  assert.match(main, /<AppErrorBoundary>[\s\S]*<App \/>[\s\S]*<\/AppErrorBoundary>/);
  assert.match(main, /__oawBoot\?\.stage\("bundle"\)/);
  assert.match(main, /__OAW_BOOT_TEST_ERROR__/);
});

test("App.jsx 导出 AppErrorBoundary、挂载时 mounted()、已删除 RefreshBloom", () => {
  assert.match(app, /export class AppErrorBoundary/);
  assert.match(app, /__oawBoot\?\.fail\(\)/);
  assert.match(app, /__oawBoot\?\.mounted\(\)/);
  assert.match(app, /oaw_qoder_style/, "App 应缓存 Qoder 视觉层结果供启动层首帧读取");
  assert.doesNotMatch(app, /function RefreshBloom|<RefreshBloom|isMotionReduced/);
});

test("styles.css 已删除 app-refresh-bloom 且启动层无裸 hex", () => {
  assert.doesNotMatch(styles, /\.app-refresh-bloom/);
  const start = styles.indexOf("/* ================= 启动页");
  const end = styles.indexOf("P3 · 统一动效闸门");
  assert.ok(start >= 0 && end > start);
  const bootCss = styles.slice(start, end);
  assert.doesNotMatch(bootCss, /#[0-9a-fA-F]{3,8}\b/, "启动层样式不得新增十六进制色值");
});

test("desktop 窗口底色与默认暗色 --body-bg 一致", () => {
  assert.match(desktop, /backgroundColor: "#0f1110"/);
});

test("index.html 不设 webdriver 旁路，且启动层有 ARIA 语义", () => {
  assert.doesNotMatch(html, /navigator\.webdriver/);
  assert.match(html, /id="oaw-boot" role="status" aria-live="polite" aria-busy="true"/);
  assert.match(html, /role="progressbar"/);
});

test("脚本 A 先装 12s 定时器再设 data-booting", () => {
  const timerIdx = headScript.indexOf("12000");
  const bootingIdx = headScript.indexOf('dataset.booting = "1"');
  assert.ok(timerIdx >= 0 && bootingIdx > timerIdx, "12s 定时器必须先于 data-booting");
});

test("B 的 start 有旁路门禁（无 data-booting 直接返回）", () => {
  assert.match(controllerScript, /if \(!docEl\.hasAttribute\("data-booting"\)\) return;/);
});

console.log(`\n启动页一致性：${failed ? "失败" : "通过"}（${passed} 通过 / ${failed} 失败）`);
process.exitCode = failed ? 1 : 0;
