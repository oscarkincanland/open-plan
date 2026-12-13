#!/usr/bin/env node
/**
 * 写入可信回执测试（批次 1 阶段 1，方案 docs/plans/2026-12-11-003）。
 *
 * 覆盖：write/edit 回执追加与 details.writeReceipt；read 命中暂存副本时前置来源说明
 * 并同步重算 structuredContent；未命中暂存 / 无活动 Run / 错误结果一律原样返回。
 *
 * 用法：node scripts/写入回执测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-receipt-test-"));
process.env.OAW_WRITE_LOCK_DIR = path.join(workspace, ".locks");
process.env.OAW_RUNS_DIR = path.join(workspace, "runs");

const { stageWriteWithRetry } = await import("../server/写入协调.mjs");
const { withWriteReceipt, RECEIPT_WRAPPED, readStructuredContent } = await import("../server/写入回执.mjs");

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
};

const runId = "run_receipt_001";
const context = { runId, workspace };
const fakeTool = (name, result) => ({
  name,
  execute: async () => result,
});
const textOf = (result) => (result.content || []).filter((part) => part.type === "text").map((part) => part.text).join("\n");

// 先暂存两个文件：一个新增、一个修改（磁盘上已有旧内容）。
fs.writeFileSync(path.join(workspace, "已有.md"), "旧内容", "utf8");
const stagedAdded = await stageWriteWithRetry({ runId, workspace, targetPath: path.join(workspace, "新建.md"), content: "新内容", kind: "write" });
const stagedModified = await stageWriteWithRetry({ runId, workspace, targetPath: path.join(workspace, "已有.md"), content: "新内容（改）", kind: "edit" });

await test("write 回执：追加暂存说明并补 details.writeReceipt", async () => {
  const tool = withWriteReceipt(fakeTool("write", {
    content: [{ type: "text", text: "Successfully wrote to 新建.md" }],
    details: undefined,
  }), { kind: "write", getContext: () => context });
  const result = await tool.execute("call_1", { path: path.join(workspace, "新建.md"), content: "新内容" });
  const text = textOf(result);
  assert.match(text, /^Successfully wrote to 新建\.md/, "SDK 原文必须保留在最前");
  assert.match(text, /\[落盘状态\] 已写入本轮暂存区（新建\.md，新增，/);
  assert.match(text, /本轮任务结束时才统一发布到磁盘/);
  assert.equal(result.details?.writeReceipt?.state, "staged");
  assert.equal(result.details.writeReceipt.path, stagedAdded.path);
  assert.equal(result.details.writeReceipt.status, "added");
  assert.equal(result.details.writeReceipt.size, Buffer.byteLength("新内容", "utf8"));
  assert.ok(result.details.writeReceipt.stagedPath, "应给出暂存相对路径");
});

await test("edit 回执：文案区分修改，且保留 SDK 的 details", async () => {
  const tool = withWriteReceipt(fakeTool("edit", {
    content: [{ type: "text", text: "Successfully replaced 1 block(s) in 已有.md." }],
    details: { diff: "…" },
  }), { kind: "edit", getContext: () => context });
  const result = await tool.execute("call_2", { path: path.join(workspace, "已有.md"), oldText: "旧", newText: "新" });
  const text = textOf(result);
  assert.match(text, /\[落盘状态\] 修改已写入本轮暂存区（已有\.md，修改，/);
  assert.equal(result.details?.diff, "…", "既有 details 不能被覆盖");
  assert.equal(result.details.writeReceipt.kind, "edit");
  assert.equal(result.details.writeReceipt.status, "modified");
  assert.equal(result.details.writeReceipt.path, stagedModified.path);
});

await test("read 命中暂存：前置来源说明且 structuredContent 与 content 一致", async () => {
  const tool = withWriteReceipt(fakeTool("read", {
    content: [{ type: "text", text: "新内容" }],
    structuredContent: "新内容",
  }), { kind: "read", getContext: () => context });
  const result = await tool.execute("call_3", { path: path.join(workspace, "新建.md") });
  const text = textOf(result);
  assert.match(text, /^\[读取来源\] 本次内容来自本轮暂存区（新建\.md 的未发布版本）/);
  assert.ok(text.endsWith("新内容"), "原内容必须保留");
  assert.equal(result.structuredContent, text, "structuredContent 必须按 content 重算");
  assert.deepEqual(result.structuredContent, readStructuredContent(result.content));
  assert.equal(result.details?.readSource?.source, "staging");
});

await test("read 未命中暂存：结果原样返回，不加来源、不改 structuredContent", async () => {
  fs.writeFileSync(path.join(workspace, "未暂存.md"), "磁盘内容", "utf8");
  const original = { content: [{ type: "text", text: "磁盘内容" }], structuredContent: "磁盘内容" };
  const tool = withWriteReceipt(fakeTool("read", original), { kind: "read", getContext: () => context });
  const result = await tool.execute("call_4", { path: path.join(workspace, "未暂存.md") });
  assert.equal(result, original, "未命中暂存必须原引用返回");
  assert.equal(result.details, undefined);
});

await test("无活动 Run：不追加、不抛错", async () => {
  const original = { content: [{ type: "text", text: "Successfully wrote to 新建.md" }] };
  const tool = withWriteReceipt(fakeTool("write", original), { kind: "write", getContext: () => ({ runId: null, workspace }) });
  const result = await tool.execute("call_5", { path: path.join(workspace, "新建.md"), content: "x" });
  assert.equal(result, original);
});

await test("错误结果不追加回执", async () => {
  const original = { content: [{ type: "text", text: "写失败" }], isError: true };
  const tool = withWriteReceipt(fakeTool("write", original), { kind: "write", getContext: () => context });
  const result = await tool.execute("call_6", { path: path.join(workspace, "新建.md"), content: "x" });
  assert.equal(result, original);
});

await test("重复包装被跳过（包装点唯一）", () => {
  const once = withWriteReceipt(fakeTool("write", { content: [] }), { kind: "write", getContext: () => context });
  const twice = withWriteReceipt(once, { kind: "write", getContext: () => context });
  assert.equal(twice, once);
  assert.equal(once[RECEIPT_WRAPPED], true);
});

await test("接线：主会话与子代理的 read/write/edit 都过回执包装（静态契约）", () => {
  const src = fs.readFileSync(new URL("../server/agent.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /import \{ withWriteReceipt \} from "\.\/写入回执\.mjs"/, "agent.mjs 应引用回执模块");
  // 主会话：三个工具都包一层，且包装后的变量真的进了 customTools（包装点唯一）。
  for (const [raw, wrapped] of [["managedReadTool", "receiptReadTool"], ["managedEditTool", "receiptEditTool"], ["managedWriteTool", "receiptWriteTool"]]) {
    assert.match(src, new RegExp(`const ${wrapped} = withWriteReceipt\\(${raw},`), `缺少 ${wrapped} 包装`);
  }
  assert.match(src, /customTools: \[receiptReadTool, managedGrepTool/, "customTools 应使用包装后的 read");
  assert.match(src, /managedBashTool, receiptEditTool, receiptWriteTool,/, "customTools 应使用包装后的 edit/write");
  // 子代理：同一口径
  for (const [kind, raw] of [["read", "childReadTool"], ["write", "childWriteTool"], ["edit", "childEditTool"]]) {
    assert.match(src, new RegExp(`withWriteReceipt\\(${raw}, \\{ kind: "${kind}"`), `子代理 ${raw} 缺少回执包装`);
  }
  assert.match(src, /const childCustomTools = \[\n\s+withWriteReceipt\(childReadTool/, "子代理 customTools 应使用包装后的工具");
});

console.log(failed ? "写入可信回执测试失败" : "写入可信回执测试通过");
process.exit(failed);
