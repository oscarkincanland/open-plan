#!/usr/bin/env node
/**
 * 浏览器体验 P0（2026-11-29）源码契约：
 * 1. 呼吸光只依赖 agent-action，1.2s 熄灭，用户接管时不亮；
 * 2. 弹窗新标签：attach 前 Target.setDiscoverTargets、targetCreated 取 openerId、按 targetId 去重；
 * 3. 焦点恢复：面板派发 oaw:focus-composer，ChatPanel 在用户空闲时才聚焦；
 * 4. 捏合缩放：Ctrl/Cmd+滚轮 0.5–2.0、按标签记忆、Ctrl/Cmd+0 重置。
 *
 * 这是 L1 静态契约（不启动浏览器）；运行时另有 test:browser / test:browser:live。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), "utf8");

const server = read("server/内置浏览器.mjs");
const panel = read("client/src/components/内置浏览器面板.jsx");
const chat = read("client/src/components/ChatPanel.jsx");
const css = read("client/src/styles.css");

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name}: ${error.message}`);
  }
}

console.log("▶ 呼吸光");
check("只依赖 agent-action，1.2s 熄灭，接管时不亮", () => {
  assert.match(panel, /setAgentOperating\(true\)/);
  assert.match(panel, /setTimeout\(\(\) => \{\s*setAgentOperating\(false\)/, "缺少 1.2s 熄灭定时器");
  assert.match(panel, /\}, 1200\);/);
  assert.match(panel, /agentOperating && !userOwns \? "agent-active"/);
  assert.match(panel, /browser-agent-pill/);
  assert.match(css, /\.browser-panel\.agent-active/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*browser-panel\.agent-active/);
});
check("面板不消费 browser_step_* 事件流", () => {
  assert.doesNotMatch(panel, /payload\.type === "browser_step_end"/);
  assert.doesNotMatch(panel, /on\("browser_step/);
});

console.log("▶ 弹窗新标签");
check("attach 前用 browser 级 setDiscoverTargets，失败退轮询", () => {
  assert.match(server, /sendBrowser\(method/);
  assert.match(server, /installTargetWatcher\(\);/);
  assert.match(server, /sendBrowser\("Target\.setDiscoverTargets", \{ discover: true \}/);
  assert.match(server, /this\.targetWatcher = false;/, "失败时需清除 watcher 标记");
});
check("targetCreated 取 openerId，按 targetId 去重", () => {
  assert.match(server, /Target\.targetCreated/);
  assert.match(server, /info\.openerId/);
  assert.match(server, /targetOpeners\.set/);
  assert.match(server, /seen\.has\(item\.id\)/);
  assert.match(server, /openerId: this\.targetOpeners\.get\(item\.id\)/);
  assert.match(panel, /tab\.openerId && <span className="browser-tab-newbadge"/);
});

console.log("▶ 焦点恢复");
check("面板派发 oaw:focus-composer，且用户输入时不派发", () => {
  assert.match(panel, /"oaw:focus-composer"/);
  assert.match(panel, /\["input", "textarea", "select"\]\.includes\(tag\)/);
  assert.match(panel, /window\.getSelection/);
});
check("ChatPanel 监听并只在用户空闲时聚焦", () => {
  assert.match(chat, /addEventListener\("oaw:focus-composer"/);
  assert.match(chat, /textareaRef\.current\?\.focus\?\.\(\{ preventScroll: true \}\)/);
  assert.match(chat, /\["input", "textarea", "select"\]\.includes\(tag\)/);
});

console.log("▶ 捏合缩放");
check("Ctrl/Cmd+滚轮缩放 0.5–2.0，按标签记忆", () => {
  assert.match(panel, /event\.ctrlKey \|\| event\.metaKey/);
  assert.match(panel, /Math\.min\(2, Math\.max\(0\.5/);
  assert.match(panel, /zoomByTab/);
  assert.match(panel, /const zoomKey = activeTabId/);
  assert.match(panel, /browser-zoom-badge/);
  assert.match(css, /\.browser-zoom-badge/);
});
check("Ctrl/Cmd+0 重置", () => {
  assert.match(panel, /event\.key === "0" \|\| event\.code === "Digit0"/);
  assert.match(panel, /setZoom\(1\)/);
});
check("坐标按缩放后的元素矩形反算（不写死 frameSize 比例）", () => {
  assert.match(panel, /img\.getBoundingClientRect\(\)/);
  assert.match(panel, /localX \/ renderedWidth/);
});

if (failed) {
  console.error(`\n内置浏览器策略测试：存在 ${failed} 项失败`);
  process.exit(1);
}
console.log("\n内置浏览器策略测试：全部通过");
