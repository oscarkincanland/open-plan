#!/usr/bin/env node
/**
 * 对话区布局契约测试：
 * 消息、执行过程卡、任务卡共用 --msg-content-max（900px），内容列在对话区
 * 自身宽度内居中（a71cd950 口径），左右内边距对称取 --chat-gutter；
 * 2026-12-08 起输入区外壳与消息列共用 900px 上限（calc(100% - 16px) 兜底），task-orb 用 left:calc(50% - 4px) 补偿 scrollbar-gutter；
 * 正文与代码字号符合 DESIGN（14/1.75，代码 12/1.65）。
 *
 * 用法: node scripts/对话区布局测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const css = fs.readFileSync(path.join(ROOT, "client/src/styles.css"), "utf8").replace(/\r\n/g, "\n");

let failed = 0;
function ok(message) { console.log(`  ✓ ${message}`); }
function bad(message) { console.error(`  ✗ ${message}`); failed = 1; }
function test(name, fn) {
  try { fn(); ok(name); } catch (error) { bad(`${name}: ${error.message}`); }
}

console.log("\n▶ 对话内容列令牌");

test("内容列与左右留白使用统一令牌", () => {
  assert.match(css, /--msg-content-max:\s*min\(100%,\s*900px\);/);
  assert.match(css, /--chat-gutter:\s*clamp\(20px,\s*5vw,\s*72px\);/);
  assert.match(css, /--scrollbar-w:\s*8px;/);
});

test("消息列与输入区共用 900px 上限", () => {
  // 列在对话区自身宽度内居中：margin auto 左右对称，宽度吃满 --msg-content-max。
  assert.match(css, /\.center-chat-slot \.chat-body > \.msg,[\s\S]{0,160}?max-width: var\(--msg-content-max\)/);
  assert.match(css, /\.msg \.msg-main \{ max-width: min\(var\(--msg-content-max\), 100%\); \}/);
  // 2026-12-07-008：输入区外壳与消息列共用 900px 上限，窄屏用 calc(100% - 16px) 兜底；
  // 用 :not(.map-mode) 覆盖，避免改到地图紧凑栏。
  const flatCompose = /\.center-chat-slot:not\(\.map-mode\) \.chat-compose\s*\{([\s\S]*?)\}/.exec(css);
  assert.ok(flatCompose, "缺少平铺后的 .chat-compose 覆盖规则");
  assert.match(flatCompose[1], /width:\s*min\(var\(--msg-content-max\), calc\(100% - 16px\)\);/, "输入区外壳应与消息列共用 900px 上限");
  assert.match(flatCompose[1], /margin:\s*0 auto 10px;/, "输入区外壳底部外边距应收紧到 10px");
  assert.match(flatCompose[1], /transform:\s*none;/, "平铺后不再需要 translateX(-4px)");
  assert.match(css, /\.center-chat-slot \.chat-compose \.chat-input \{[^}]*width: 100%;/, "输入框本体占满外壳");
  assert.match(css, /\.center-chat-slot:not\(\.map-mode\) \.chat-compose > \.task-orb \{[\s\S]{0,80}?left: calc\(50% - 4px\);/, "任务圆环应补偿 scrollbar-gutter 的 4px");
});

test("对话区 padding 只由 --chat-gutter 控制", () => {
  assert.match(css, /\.center-chat-slot \.chat-body \{[\s\S]{0,240}?padding: 24px var\(--chat-gutter\) 18px;/);
  assert.doesNotMatch(css, /\.center-chat-slot \.chat-body \{ padding: 28px clamp\(28px, 7vw, 104px\) 20px; \}/);
});

test("旧的 820/880 消息列与 104px 留白不再残留", () => {
  assert.doesNotMatch(css, /\.center-chat-slot \.msg-main \{ min-width: 0; max-width: 820px; \}/);
  assert.doesNotMatch(css, /\.center-chat-slot \.msg-main \{ width: min\(100%, 880px\); max-width: 880px; \}/);
  assert.doesNotMatch(css, /max-width: 880px;\s*margin-left: auto;\s*margin-right: auto;/);
});

test("窄屏取消补偿，头像让位正文", () => {
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.center-chat-slot \.chat-compose \{ transform: none; \}/);
});

console.log("\n▶ 字号与可读性");

test("助手与用户正文 14/1.75，代码 12/1.65（v0.13.26 归一档）", () => {
  assert.match(css, /\.center-chat-slot \.flow-markdown,[\s\S]{0,220}?font-size: 14px; line-height: 1\.75;/);
  assert.match(css, /\.center-chat-slot \.msg\.user \.flow-markdown,[\s\S]{0,220}?font-size: 14px; line-height: 1\.75;/);
  assert.match(css, /\.center-chat-slot \.markdown-body pre,\s*\n\.center-chat-slot \.markdown-body code \{ font-size: 12px; line-height: 1\.65; \}/);
});

test("任务进度改为输入框上方的居中浮动圆环", () => {
  assert.match(css, /\.center-chat-slot \.chat-compose > \.task-orb \{\s*width: 38px;\s*max-width: 38px;\s*margin: 0;/);
  assert.match(css, /\.chat-compose > \.task-orb \{[\s\S]{0,260}?left: 50%;[\s\S]{0,260}?transform: translateX\(-50%\);/);
  assert.match(css, /\.task-orb\.running \.task-orb-ring \{ animation: task-orb-spin/);
  assert.doesNotMatch(css, /\.chat-compose > \.task-card \{\s*width: min\(380px, 100%\);/, "旧的整行任务卡不应再占位");
});

test("画布标签关闭按钮贴右", () => {
  const main = /\.canvas-tab-main \{([\s\S]*?)\}/.exec(css);
  assert.ok(main, "缺少 .canvas-tab-main 规则");
  assert.match(main[1], /flex:\s*1 1 auto;/, "标签主按钮应撑开，把关闭按钮推到右缘");
});

console.log("\n▶ 三栏布局契约（2026-11-25）");

const appSource = fs.readFileSync(path.join(ROOT, "client/src/App.jsx"), "utf8").replace(/\r\n/g, "\n");

test("侧栏宽度令牌与 Resizer 上下限一致", () => {
  assert.match(css, /--sidebar-w: 300px;\s*\n\s*--sidebar-min: 236px;\s*\n\s*--sidebar-max: 440px;/);
  assert.match(appSource, /<Resizer side="left" min=\{236\} max=\{440\} cssVar="--sidebar-w" \/>/, "Resizer 范围必须与 CSS 令牌一致");
  // 宽度回落到 :root（不能写 .app，否则内联的拖拽结果被覆盖）
  assert.match(css, /:root \{[^}]*--sidebar-min: 180px; --sidebar-w: 274px;/, "≤1280 应在 :root 回落 274px");
  assert.doesNotMatch(css, /\.app \{ --sidebar-w: 274px/, "≤1280 不得在 .app 上声明侧栏宽度（会让拖动失效）");
});

test("画布槽高度跟随 .app（不用 100vh）", () => {
  // 以基块内独有注释定位（避开全屏态 position:fixed 的合法 100vh 与同名子串选择器）
  const mark = css.indexOf("槽位用版面底色承托卡片");
  assert.ok(mark > 0, "缺少画布槽基块");
  const open = css.lastIndexOf(".app-canvas-slot {", mark);
  const base = css.slice(open, css.indexOf("\n}", open));
  assert.match(base, /height: 100%;/, "三栏底部对齐依赖 height:100%");
  assert.doesNotMatch(base, /height: 100vh;/, "桌面壳 34px 标题栏下 100vh 会把卡片底边裁到窗外");
  assert.match(css, /--resizer-w: 3px;/);
});

test("文字投影：亮色关闭，亮底/渐变/文档不吃投影", () => {
  assert.match(css, /--text-shadow-ui: 0 1px 2px color-mix\(in srgb, var\(--pure-black\) 42%, transparent\);/);
  assert.match(css, /\[data-theme="light"\] \{[\s\S]{0,600}?--text-shadow-ui: none;/, "亮色主题必须关闭投影");
  for (const sel of [".msg.user .bubble", ".marquee-text", ".tl-shimmer", ".chat-body pre"]) {
    assert.ok(css.includes(sel), `投影 reset 缺少 ${sel}`);
  }
});

console.log(failed ? "\n✗ 对话区布局测试存在失败" : "\n✓ 对话区布局测试全部通过");
process.exitCode = failed ? 1 : 0;
