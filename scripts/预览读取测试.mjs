#!/usr/bin/env node
/**
 * 聚焦预览只读读取（P0，2026-11-29）：
 * - HTML / Markdown / 文本可读，outline 只返回标题；
 * - 路径穿越、绝对路径、运行时目录、工作区外路径被拒绝；
 * - 不支持的格式给出明确提示；
 * - preview_read 只进 Work 白名单且元数据存在。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPreviewText, normalizePreviewRelativePath } from "../server/预览读取.mjs";
import { toolPolicyForMode } from "../server/task.mjs";
import { getToolMetadata } from "../server/工具元数据.mjs";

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
async function checkAsync(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name}: ${error.message}`);
  }
}

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-preview-"));
fs.writeFileSync(path.join(workspace, "note.html"), "<html><body><h1>标题一</h1><p>正文段落</p></body></html>", "utf8");
fs.writeFileSync(path.join(workspace, "readme.md"), "# 一级标题\n\n正文内容\n", "utf8");
fs.writeFileSync(path.join(workspace, "plain.txt"), "纯文本内容", "utf8");
fs.writeFileSync(path.join(workspace, "data.docx"), "PK", "utf8");
fs.mkdirSync(path.join(workspace, ".oaw"), { recursive: true });
fs.writeFileSync(path.join(workspace, ".oaw", "secret.json"), "{}", "utf8");

console.log("▶ 读取");
await checkAsync("HTML 转 Markdown", async () => {
  const result = await readPreviewText({ workspace, relativePath: "note.html" });
  assert.equal(result.type, "html");
  assert.match(result.content, /标题一/);
  assert.match(result.content, /正文段落/);
});
await checkAsync("Markdown 原文", async () => {
  const result = await readPreviewText({ workspace, relativePath: "readme.md" });
  assert.equal(result.type, "markdown");
  assert.match(result.content, /# 一级标题/);
});
await checkAsync("文本原文", async () => {
  const result = await readPreviewText({ workspace, relativePath: "plain.txt" });
  assert.equal(result.type, "text");
  assert.equal(result.content, "纯文本内容");
});
await checkAsync("outline 只返回标题/段落摘要", async () => {
  const result = await readPreviewText({ workspace, relativePath: "readme.md", mode: "outline" });
  assert.match(result.content, /# 一级标题/);
  assert.doesNotMatch(result.content, /正文内容/);
});
await checkAsync("maxChars 截断", async () => {
  const result = await readPreviewText({ workspace, relativePath: "plain.txt", maxChars: 2 });
  assert.equal(result.totalChars, 5);
  assert.equal(result.truncated, true);
  assert.ok(result.content.length <= 2);
});

console.log("▶ 安全边界");
await checkAsync("路径穿越被拒绝", async () => {
  await assert.rejects(() => readPreviewText({ workspace, relativePath: "../secret.txt" }), /工作区相对路径|\.\./);
});
await checkAsync("绝对路径被拒绝", async () => {
  await assert.rejects(() => readPreviewText({ workspace, relativePath: path.join(workspace, "plain.txt") }), /工作区相对路径/);
});
await checkAsync("运行时目录被拒绝", async () => {
  await assert.rejects(() => readPreviewText({ workspace, relativePath: ".oaw/secret.json" }), /运行时\/凭据目录/);
});
await checkAsync("工作区外路径（符号链接/前缀混淆）被拒绝", async () => {
  assert.throws(() => normalizePreviewRelativePath("..\\outside.txt"), /工作区相对路径|\.\./);
});
await checkAsync("不支持格式给出 P0 提示", async () => {
  await assert.rejects(() => readPreviewText({ workspace, relativePath: "data.docx" }), /P0 只支持 HTML \/ Markdown \/ 文本/);
});

console.log("▶ 白名单与元数据");
check("preview_read 只在 Work", () => {
  assert.ok(toolPolicyForMode("agent").tools.includes("preview_read"));
  assert.equal(toolPolicyForMode("chat").tools.includes("preview_read"), false);
  assert.equal(toolPolicyForMode("review").tools.includes("preview_read"), false);
});
check("元数据为只读 / none / low / 16KB", () => {
  const meta = getToolMetadata("preview_read");
  assert.equal(meta.readOnly, true);
  assert.equal(meta.sideEffectScope, "none");
  assert.equal(meta.riskLevel, "low");
  assert.equal(meta.resultBudget.maxInlineBytes, 16 * 1024);
});
check("不新增 SSE 事件", () => {
  const registry = read("server/事件注册表.mjs");
  assert.doesNotMatch(registry, /preview_read/);
});
check("工具实现先 resolve + isInside，再 resolveReadablePath，再次 isInside", () => {
  const source = read("server/预览读取.mjs");
  assert.match(source, /const absolute = path\.resolve\(ws, rel\)/);
  assert.match(source, /if \(!isInside\(ws, absolute\)\)/);
  assert.match(source, /resolveReadablePath\(\{ runId, workspace: ws, targetPath: absolute \}\)/);
  assert.match(source, /if \(!isInside\(ws, readable\)\)/);
});

fs.rmSync(workspace, { recursive: true, force: true });

if (failed) {
  console.error(`\n预览读取测试：存在 ${failed} 项失败`);
  process.exit(1);
}
console.log("\n预览读取测试：全部通过");
