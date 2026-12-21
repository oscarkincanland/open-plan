#!/usr/bin/env node
/**
 * 聚焦预览上下文（P0，2026-11-29）：
 * 1. createTaskEnvelope 显式放行 focusedPreview（白名单信封）；
 * 2. planTaskCapabilities 只在 Work + 有路径时声明 preview；
 * 3. 客户端以 activeCanvasTab + previewContexts 合成元数据，选区截断 2000；
 * 4. DocViewer 去抖上报；ChatPanel 写入 task 并显示 chip。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTaskEnvelope, planTaskCapabilities } from "../server/task.mjs";
import { focusedPreviewMatchesFile } from "../client/src/文件地址.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), "utf8");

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

const focusedPreview = {
  tabId: "doc:report.html",
  kind: "doc",
  title: "report.html",
  path: "report.html",
  page: 2,
  scroll: { top: 120, left: 0 },
  selection: { text: "选中文字" },
  updatedAt: "2026-11-29T12:00:00.000Z",
};

console.log("▶ 任务信封");
check("focusedPreview 被显式放行，未知字段仍被丢弃", () => {
  const task = createTaskEnvelope({
    mode: "agent",
    goal: "看看当前预览",
    focusedPreview,
    unexpectedField: "should-drop",
  });
  assert.deepEqual(task.focusedPreview, focusedPreview);
  assert.equal("unexpectedField" in task, false);
});
check("无预览时为 null", () => {
  const task = createTaskEnvelope({ mode: "agent", goal: "x" });
  assert.equal(task.focusedPreview, null);
});

console.log("▶ 能力计划");
check("Work + focusedPreview.path 声明 preview", () => {
  const plan = planTaskCapabilities({ text: "看看当前预览", task: { mode: "agent", focusedPreview } });
  assert.ok(plan.capabilities.some((item) => item.id === "preview"), "缺少 preview 能力");
});
check("Chat 不声明 preview", () => {
  const plan = planTaskCapabilities({ text: "看看当前预览", task: { mode: "chat", focusedPreview } });
  assert.equal(plan.capabilities.some((item) => item.id === "preview"), false);
});
check("没有路径（浏览器/画布）不声明 preview", () => {
  const plan = planTaskCapabilities({ text: "看看", task: { mode: "agent", focusedPreview: { ...focusedPreview, path: "" } } });
  assert.equal(plan.capabilities.some((item) => item.id === "preview"), false);
});

console.log("▶ 客户端契约");
const app = read("client/src/App.jsx");
const chat = read("client/src/components/ChatPanel.jsx");
const doc = read("client/src/components/DocViewer.jsx");
check("App 以 activeCanvasTab + previewContexts 合成并清理", () => {
  assert.match(app, /const \[previewContexts, setPreviewContexts\] = useState\(\{\}\)/);
  assert.match(app, /const focusedPreview = useMemo\(/);
  assert.match(app, /activeCanvasTab\.id/);
  assert.match(app, /\.slice\(0, 2000\)/);
  assert.match(app, /Object\.entries\(previous\)\.filter\(\(\[key\]\) => ids\.has\(key\)\)/);
  assert.match(app, /focusedPreview=\{focusedPreview\}/);
  assert.match(app, /onPreviewContext=\{\(patch\) =>/);
});
check("ChatPanel 写入 task.focusedPreview 并显示 chip", () => {
  assert.match(chat, /focusedPreview = null/);
  assert.match(chat, /focusedPreview: focusedPreview \|\| null/);
  assert.match(chat, /composer-preview-chip/);
  assert.match(chat, /当前预览：/);
});
check("DocViewer 去抖 300ms 上报滚动/选区", () => {
  assert.match(doc, /const reportPreviewContext = useCallback/);
  assert.match(doc, /\}, 300\);/);
  assert.match(doc, /selectionchange/);
  assert.match(doc, /scroll: \{ top: Math\.round\(win\.scrollY/);
});

console.log("▶ 输入栏去重（2026-12-20）");
check("同一份文件的当前预览与当前文件判定为重复", () => {
  assert.equal(focusedPreviewMatchesFile({ kind: "doc", title: "报告.docx", path: "" }, "报告.docx"), true, "同名 doc 预览应判重");
  assert.equal(focusedPreviewMatchesFile({ kind: "doc", title: "docs/报告.docx", path: "" }, "docs/报告.docx"), true, "同相对路径 doc 预览应判重");
  assert.equal(focusedPreviewMatchesFile({ kind: "doc", title: "报告.docx", path: "d:/ws::报告.docx" }, "报告.docx"), true, "带工作区身份键的 path 也应判重");
  assert.equal(focusedPreviewMatchesFile({ kind: "doc", title: "报告.DOCX", path: "" }, "报告.docx"), true, "大小写差异不应漏判");
});
check("不同文件与非文件预览不判重", () => {
  assert.equal(focusedPreviewMatchesFile({ kind: "doc", title: "A/报告.docx", path: "" }, "B/报告.docx"), false, "不同目录的同名文件不得误判");
  assert.equal(focusedPreviewMatchesFile({ kind: "doc", title: "", path: "docs/报告.docx" }, "其他/报告.docx"), false, "仅路径且不同路径不得判重");
  assert.equal(focusedPreviewMatchesFile({ kind: "browser", title: "报告.docx", path: "" }, "报告.docx"), false, "浏览器预览即使同名也不是文件上下文");
  assert.equal(focusedPreviewMatchesFile({ kind: "design", title: "画布" }, "报告.docx"), false, "画布预览不判重");
  assert.equal(focusedPreviewMatchesFile(null, "报告.docx"), false, "无预览不判重");
  assert.equal(focusedPreviewMatchesFile({ kind: "doc", title: "报告.docx" }, ""), false, "无当前文件不判重");
});
check("ChatPanel 同文件只渲染文件 chip，非文件预览仍渲染当前预览 chip", () => {
  assert.match(chat, /const previewIsContextFile = Boolean\(focusedPreview && focusedPreviewMatchesFile\(focusedPreview, currentDoc\)\)/);
  assert.match(chat, /const showPreviewMetaChip = showPreviewChip && !previewIsContextFile/);
  assert.match(chat, /\{targetContextFile && \([\s\S]{0,900}?previewIsContextFile && focusedPreview\?\.selection\?\.text/);
  assert.match(chat, /\{showPreviewMetaChip && \(/);
  assert.doesNotMatch(chat, /\{showPreviewChip && \(\s*<span className="composer-preview-chip"/, "不得再直接渲染重复的预览 chip");
});

if (failed) {
  console.error(`\n预览上下文测试：存在 ${failed} 项失败`);
  process.exit(1);
}
console.log("\n预览上下文测试：全部通过");
