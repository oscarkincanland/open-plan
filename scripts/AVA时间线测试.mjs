#!/usr/bin/env node
/**
 * AVA 时间线与运行态测试（v0.13.8）
 *
 * 守护：
 *   1) TurnRail 显示门槛：右侧栏展开显式隐藏（hidden prop）；用户轮次 ≥2 且容器 ≥640px（ResizeObserver）兜极窄屏；
 *   2) 未读计数：离开底部期间新助手回复累计，回底 chip 显示"N 条未读"，回底/滚到底/切会话清零；
 *   3) 会话行运行态旋转图标（icon-loading），prefers-reduced-motion 由统一闸门关闭；
 *   4) 命令面板搜索入口统一在品牌行（顶栏不再重复放搜索图标）。
 *   5) 导轨在对话区左侧、弹层向右展开（2026-12-15 用户拍板，替代 2026-11-11-007 的右侧方案）。
 *
 * 用法：node scripts/AVA时间线测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
const timeline = read("client/src/components/ChatTimeline.jsx");
const chatPanel = read("client/src/components/ChatPanel.jsx");
const sidebar = read("client/src/components/SessionSidebar.jsx");
const app = read("client/src/App.jsx");
const styles = read("client/src/styles.css");
const motionTest = read("scripts/动效治理测试.mjs");

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
};

test("TurnRail 门槛：右侧栏展开显式隐藏；用户轮次 ≥2 且容器 ≥640px（ResizeObserver）", () => {
  assert.match(timeline, /if \(hidden\) return null/, "hidden 为 true 时显式隐藏（右侧栏展开）");
  assert.match(chatPanel, /<ChatTimeline messages=\{visibleMessages\} containerRef=\{bodyRef\} hidden=\{Boolean\(canvasOpen\)\} \/>/, "ChatPanel 把右侧栏展开状态传给导轨");
  assert.match(app, /canvasOpen=\{canvasOpen\}/, "App 向 ChatPanel 传入右侧栏展开状态");
  assert.match(timeline, /entry\.contentRect\.width >= 640/, "ResizeObserver 回调按 640px 判定（只兜极窄屏）");
  assert.match(timeline, /observer\.observe\(root\)/);
  assert.match(timeline, /userTurnCount < 2 \|\| !wideEnough/, "双门槛判定");
  assert.match(timeline, /entries\.filter\(\(entry\) => entry\.role === "user"\)\.length/, "用户轮次数按 user 消息计");
});

test("TurnRail 左侧固定间距挤在一起，弹层向右展开", () => {
  // 2026-12-15：不再按百分比铺满整列，改为固定间距（24px）竖直居中。
  assert.match(timeline, /const gap = count > 1 \? Math\.max\(6, Math\.min\(24/, "刻度应按固定间距挤在一起");
  assert.match(timeline, /top: start \+ index \* gap/, "刻度位置 = 居中起点 + 序号 × 间距");
  assert.doesNotMatch(timeline, /top: \(\(entry\.idx/, "不应再按消息下标比例定位");
  assert.match(styles, /\.chat-timeline\.beads \{[\s\S]{0,80}?left: 2px;/, "导轨应在左侧");
  assert.match(styles, /\.timeline-popup \{[\s\S]{0,80}?left: 28px;/, "左侧导轨的弹层应向右展开");
});

test("未读计数：新助手回复累计、回底 chip 显示、多路清零", () => {
  assert.match(chatPanel, /const \[unreadBelow, setUnreadBelow\] = useState\(0\)/);
  assert.match(chatPanel, /assistantSeenCountRef\.current = lastId/, "以最后一条助手消息 id 为基准（历史分页不误增）");
  assert.match(chatPanel, /lastId !== previousId && !followLatestRef\.current/, "离开底部才累计");
  assert.match(chatPanel, /回到底部 · \$\{unreadBelow\} 条未读/, "回底 chip 文案");
  assert.match(chatPanel, /if \(atBottom\) setUnreadBelow\(0\)/, "滚到底清零");
  // 2026-11-15-003：回底按钮先清零未读，运行中走瞬时定位（避免平滑动画被新内容打断）。
  assert.match(chatPanel, /setUnreadBelow\(0\);[\s\S]{0,600}?(jumpScrollTo\(el, el\.scrollHeight\)|el\.scrollTo\(\{ top: el\.scrollHeight)/, "回底按钮清零并定位到底部");
  assert.match(chatPanel, /setUnreadBelow\(0\); \/\/ 切会话未读归零/, "切会话清零");
});

test("会话行运行态旋转图标", () => {
  assert.match(sidebar, /RUNNING_SESSION_STATUSES\.has\(s\.runStatus\) && <Icon name="loading" size=\{12\} className="session-running-icon icon-loading" \/>/);
  assert.match(styles, /\.session-running-icon \{[^}]*\}/, "旋转图标样式");
});

test("运行图标旋转受动效闸门约束（reduced-motion 静止）", () => {
  // 统一闸门的选择器清单会随新增动画增长，只要求 .icon-loading 出现在同一组 :is(...) 内。
  assert.match(styles, /:is\(\[data-reduce-motion="1"\], \[data-motion-level="off"\]\) :is\([\s\S]{0,1600}?\.icon-loading,/, "icon-loading 必须进统一闸门");
  assert.match(motionTest, /spin: \["\.loading-spinner", "\.icon-loading"\]/, "动效治理测试宿主清单同步");
});

test("命令面板搜索入口统一收敛到品牌行（方案 2026-12-27-003）", () => {
  const sidebar = read("client/src/components/SessionSidebar.jsx");
  assert.match(app, /onOpenCommandPalette=\{\(\) => setPaletteOpen\(true\)\}/, "侧栏命令面板回调仍打开同一 paletteOpen");
  assert.match(sidebar, /aria-label="打开命令面板"/, "品牌行保留搜索（命令面板）按钮");
  assert.doesNotMatch(app, /aria-label="搜索（打开命令面板）"/, "对话顶栏不再重复渲染第二个命令面板放大镜");
});

console.log(failed ? "\nAVA 时间线与运行态测试：存在失败项" : "\nAVA 时间线与运行态测试：全部通过（5 例）");
process.exit(failed ? 1 : 0);
