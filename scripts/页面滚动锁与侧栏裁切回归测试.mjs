#!/usr/bin/env node
/**
 * 页面滚动锁与侧栏裁切回归测试（2026-12-21）。
 *
 * 锁定：应用是固定视口工作台，根容器与主布局/侧栏不得被滚动或裁剪；
 * 模型浮层 portal 首帧不得以 absolute 挂到 body；App/Sidebar 必须有滚动复位兜底。
 *
 * 用法: node scripts/页面滚动锁与侧栏裁切回归测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const css = read("client/src/styles.css");
const app = read("client/src/App.jsx");
const sidebar = read("client/src/components/SessionSidebar.jsx");
const chat = read("client/src/components/ChatPanel.jsx");

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

test("根容器、主布局与侧栏禁止滚动（overflow: clip）", () => {
  assert.match(css, /html,\s*body,\s*#root\s*\{[^}]*overflow:\s*hidden;\s*overflow:\s*clip;/, "html/body/#root 必须 overflow hidden + clip");
  assert.match(css, /\.app\s*\{[^}]*overflow:\s*hidden;\s*overflow:\s*clip;/, ".app 必须 overflow hidden + clip");
  assert.match(css, /\.sidebar\s*\{[^}]*overflow:\s*hidden;\s*overflow:\s*clip;/, ".sidebar 必须 overflow hidden + clip");
});

test("侧栏模式切换行不会横向溢出裁切侧栏", () => {
  assert.match(css, /\.sidebar-mode-row\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/, "sidebar-mode-row 需限制宽度");
  assert.match(css, /\.sidebar-mode-row \.sidebar-mode-switch\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0;/, "sidebar-mode-switch 需可收缩");
  assert.match(css, /\.sidebar-mode-row \.conversation-mode-option\s*\{[^}]*overflow:\s*hidden;/, "模式按钮需裁剪内部溢出");
  assert.match(css, /\.sidebar-mode-row \.conversation-mode-option > span\s*\{[^}]*text-overflow:\s*ellipsis;/, "模式按钮文字需省略号");
});

test("模型选择浮层首帧即 fixed，不向 body 注入 absolute 溢出元素", () => {
  assert.match(chat, /\{ position: "fixed", left: 0, top: 0, visibility: "hidden" \}/, "模型浮层测量前也必须 fixed 定位");
  assert.doesNotMatch(chat, /\} : \{ visibility: "hidden" \}/, "不得保留仅 visibility:hidden 的 absolute 首帧");
});

test("App 与侧栏具备滚动复位兜底", () => {
  assert.match(app, /window\.scrollX !== 0 \|\| window\.scrollY !== 0\) window\.scrollTo\(0, 0\)/, "App 需复位 window 滚动");
  assert.match(app, /window\.addEventListener\("scroll", reset, \{ passive: true \}\)/, "App 需监听 scroll 并复位");
  assert.match(sidebar, /const sidebarRef = useRef\(null\);/, "侧栏需持有容器 ref");
  assert.match(sidebar, /el\.addEventListener\("scroll", reset, \{ passive: true \}\)/, "侧栏需监听 scroll 并复位");
  assert.match(sidebar, /<div className="sidebar" ref=\{sidebarRef\}>/, "sidebar 根节点需绑定 ref");
});

console.log(failed ? "\n✗ 页面滚动锁与侧栏裁切回归测试存在失败" : "\n✓ 页面滚动锁与侧栏裁切回归测试全部通过");
process.exit(failed ? 1 : 0);
