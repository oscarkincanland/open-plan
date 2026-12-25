#!/usr/bin/env node
/**
 * 子代理详情流与主 SSE 一致性测试（方案 2026-12-08-002）。
 *
 * 背景：子代理的 transcript 之前在右侧详情面板走一套**独立实现**（自定义 <ol>/<li>、
 * 固定 tool 图标、固定「调用 xx」文案、无耗时/状态点/折叠），而主 SSE 流走
 * TimelineRow + toolIdentity + 统一动词表 —— 同一份 SSE 事件两套渲染，
 * 违反 AGENTS.md §4.2「不重复造轮子 / 同一能力出现第二份事实源」。
 *
 * 本测试守护「详情面板必须复用主流渲染，不许再写第二套」：
 *   1) 详情面板复用 TimelineRow（不是自定义 <li> 行）；
 *   2) 工具图标走 toolIdentity（不再固定 "tool"）；
 *   3) 动作词走过程分组.js 的统一动词表（不再固定「调用 xx」）；
 *   4) 思考行带跑马灯预览 + 字数耗时（与主流一致）；
 *   5) 动词表在过程分组.js 里只有一份（详情面板不自带动词表）；
 *   6) 旧的第二套实现类名已从样式表与字号下限块中清除。
 *
 * 本仓库没有 DOM 测试环境（无 jsdom/playwright），因此这里做源码/契约级断言，
 * 与 scripts/文件类型图标测试.mjs 同类。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
};

const 详情 = read("client/src/components/子代理详情面板.jsx");
const 样式 = read("client/src/styles.css");

console.log("\n▶ 子代理详情流与主 SSE 一致性");

test("详情面板复用主 SSE 的 TimelineRow 行组件", () => {
  assert.match(详情, /import TimelineRow from "\.\/会话流\/TimelineRow\.jsx"/, "详情面板应导入 TimelineRow");
  assert.match(详情, /<TimelineRow/, "详情面板应使用 TimelineRow 渲染行");
  // 旧的第二套实现：自定义 <ol>/<li> 行 + sa-detail-item 类名
  assert.doesNotMatch(详情, /<ol className="subagent-detail-timeline"/, "详情面板不应再渲染自定义 <ol> 列表");
  assert.doesNotMatch(详情, /sa-detail-item/, "详情面板不应再使用 sa-detail-item（第二套实现）类名");
});

test("工具图标走 toolIdentity，不再固定 tool 图标", () => {
  assert.match(详情, /import \{ toolIdentity \} from "\.\.\/事件展示\.js"/, "详情面板应导入 toolIdentity");
  assert.match(详情, /icon=\{toolIdentity\(toolName\)\.icon\}/, "工具行图标应取 toolIdentity");
  assert.doesNotMatch(详情, /<Icon name="tool" size=\{12\} \/>/, "工具行不应再固定用 tool 图标");
});

test("动作词走主流事实源 toolPhrase，详情面板不自带动词表", () => {
  // 2026-12-08-002 修正：此前误用 过程分组.js 的组头汇总词表（「已读取文件」），
  // 与主流工具行的事实源（工具展示.js 的 toolPhrase →「读取文件 <路径>」）不是一回事。
  assert.match(详情, /import \{ toolPhrase \} from "\.\.\/工具展示\.js"/, "详情面板应导入 toolPhrase");
  assert.match(详情, /toolVerbOf\(toolName, toolArgText\(item\.args\), done\)/, "工具行动词调用点应走 toolVerbOf 并传入参");
  assert.match(详情, /function toolVerbOf\(toolName, input, done\)[\s\S]*?toolPhrase\(toolName, input, done\)/, "toolVerbOf 应转调共享的 toolPhrase");
  // 详情面板内不得出现私有的动词映射表（第二份事实源）
  assert.doesNotMatch(详情, /const\s+\w*(LABEL|VERB)\w*\s*=\s*\{/, "详情面板不应自带动词/标签映射表");
  assert.doesNotMatch(详情, /DONE_LABELS|RUNNING_LABELS|toolCategory/, "详情面板不应再引组头汇总词表");
  // 主流与详情面板必须共用同一个 toolPhrase 实现
  const 展示 = read("client/src/工具展示.js");
  assert.match(展示, /export function toolPhrase\(/, "toolPhrase 应在 工具展示.js 中导出");
  assert.match(详情, /from "\.\.\/工具展示\.js"/, "详情面板应从 工具展示.js 引入");
});

test("toolPhrase 在 ChatPanel 与详情面板之间只有一份实现", () => {
  const 展示 = read("client/src/工具展示.js");
  const 面板 = read("client/src/components/ChatPanel.jsx");
  // ChatPanel 应直接引用共享实现（不留本地 switch，也不留转发包装层）。
  assert.match(面板, /import \{[^}]*toolPhrase[^}]*\} from "\.\.\/工具展示\.js"/, "ChatPanel 应从 工具展示.js 引入 toolPhrase");
  const 面板内定义 = [...面板.matchAll(/function toolPhrase\s*\(/g)].length;
  assert.equal(面板内定义, 0, "ChatPanel 不应再定义本地 toolPhrase");
  const 展示内定义 = [...展示.matchAll(/export function toolPhrase\s*\(/g)].length;
  assert.equal(展示内定义, 1, "工具展示.js 应恰好有一份 toolPhrase 实现");
});

test("思考行与主流一致：跑马灯预览 + 字数耗时 + brain 图标", () => {
  assert.match(详情, /import 跑马灯文本 from "\.\/跑马灯文本\.jsx"/, "详情面板应导入跑马灯文本");
  assert.match(详情, /<跑马灯文本/, "思考行应有跑马灯滚动预览");
  assert.match(详情, /icon="brain"/, "思考行应使用 brain 图标");
  assert.match(详情, /timeText=\{`\$\{text\.length\.toLocaleString\(\)\} 字`\}/, "思考行应带字数耗时");
});

test("工具调用与结果合并成一行（与主流工具行同构）", () => {
  // 折叠逻辑已抽到纯模块 client/src/会话流/子代理轨迹折叠.js（可单测），
  // 组件只调用它；行为用例见 scripts/子代理轨迹折叠测试.mjs。
  assert.match(详情, /import \{ foldToolPairs, toolArgText \} from "\.\.\/会话流\/子代理轨迹折叠\.js"/, "详情面板应从纯模块引入折叠逻辑");
  assert.doesNotMatch(详情, /function foldToolPairs\s*\(/, "折叠实现不应留在组件里（应抽成可单测的纯模块）");
  // 孤儿结果不能被静默丢弃
  assert.match(详情, /kind === "tool_result"/, "孤儿工具结果仍需渲染");
});

test("详情面板时间线复用 .tl-list / .tl-row 体系", () => {
  assert.match(详情, /className="tl-list sa-detail-timeline"/, "详情时间线应挂在 .tl-list 上");
  assert.match(样式, /\.sa-detail-timeline \{ margin: 0; \}/, "样式表应保留 .sa-detail-timeline 的轻量规则");
  assert.doesNotMatch(样式, /\.sa-detail-item\b/, "旧的第一套实现类名 .sa-detail-item 应从样式表清除");
  assert.doesNotMatch(样式, /\.sa-detail-label\b/, "旧的 .sa-detail-label 应从样式表清除");
  assert.doesNotMatch(样式, /\.subagent-detail-timeline\b/, "旧的 .subagent-detail-timeline 应从样式表清除");
});

test("字号下限块不再引用已删除的类名", () => {
  // 移动端可读性门禁按类名列表设下限；类名删除后必须同步，否则门禁仍在守护不存在的选择器。
  assert.doesNotMatch(样式, /\.sa-detail-label/, "字号下限块不应再引用 .sa-detail-label");
  assert.match(样式, /\.sa-detail-text, \.sa-detail-code, \.sa-detail-checklist/, "字号下限块应保留仍在使用的类名");
});

console.log(failed ? "\n✗ 子代理详情流一致性测试：存在失败" : "\n✓ 子代理详情流一致性测试全部通过");
process.exitCode = failed ? 1 : 0;
