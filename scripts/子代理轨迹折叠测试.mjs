#!/usr/bin/env node
/**
 * 子代理轨迹折叠行为测试（方案 2026-12-08-002）。
 *
 * 守护 `client/src/会话流/子代理轨迹折叠.js` 的配对规则。这些是真实边界，
 * 当初「相邻两条配对」的写法正是在这里漏网：
 *   - 调用与结果之间夹着 thinking/text；
 *   - 结果先于调用到达；
 *   - 并行调用（两个不同 id 交错）；
 *   - 同一 id 重复调用（重试）；
 *   - 调用没有 result 字段；
 *   - 孤儿结果（找不到对应调用）。
 *
 * 本仓库没有 DOM 测试环境，但本模块是纯函数，可直接 import 做真实断言。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { foldToolPairs, toolArgText } = await import(
  pathToFileURL(path.join(ROOT, "client", "src", "会话流", "子代理轨迹折叠.js")).href
);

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

console.log("\n▶ 子代理轨迹折叠");

test("基本配对：调用 + 结果合并成一行", () => {
  const out = foldToolPairs([
    { kind: "tool_call", toolName: "read", toolCallId: "t1", args: "{}" },
    { kind: "tool_result", toolCallId: "t1", result: "内容" },
  ]);
  assert.equal(out.length, 1, "应只剩一行");
  assert.equal(out[0].result, "内容");
  assert.equal(out[0].done, true);
});

test("调用与结果之间夹着 thinking/text 仍能配对（相邻判定会漏）", () => {
  const out = foldToolPairs([
    { kind: "tool_call", toolName: "read", toolCallId: "t1", args: "{}" },
    { kind: "thinking", text: "想一下" },
    { kind: "text", text: "中间插一段" },
    { kind: "tool_result", toolCallId: "t1", result: "内容" },
  ]);
  const call = out.find((row) => row.kind === "tool_call");
  assert.equal(call.result, "内容", "结果应回填到调用行");
  assert.equal(call.done, true);
  assert.equal(out.filter((row) => row.kind === "tool_result").length, 0, "结果不应另起一行");
});

test("结果先于调用到达也能配对（先建索引、后回填）", () => {
  const out = foldToolPairs([
    { kind: "tool_result", toolCallId: "t9", result: "先到的结果" },
    { kind: "tool_call", toolName: "grep", toolCallId: "t9", args: "{}" },
  ]);
  const call = out.find((row) => row.kind === "tool_call");
  assert.equal(call.result, "先到的结果");
  assert.equal(call.done, true);
});

test("并行调用：两个不同 id 交错，各自配对", () => {
  const out = foldToolPairs([
    { kind: "tool_call", toolName: "read", toolCallId: "a", args: "{}" },
    { kind: "tool_call", toolName: "bash", toolCallId: "b", args: "{}" },
    { kind: "tool_result", toolCallId: "b", result: "B 结果" },
    { kind: "tool_result", toolCallId: "a", result: "A 结果" },
  ]);
  const read = out.find((row) => row.toolCallId === "a");
  const bash = out.find((row) => row.toolCallId === "b");
  assert.equal(read.result, "A 结果", "a 应配到 A 结果");
  assert.equal(bash.result, "B 结果", "b 应配到 B 结果");
  assert.equal(out.length, 2, "应只有两行");
});

test("同一 id 重复调用各自成行，args 与工具名不互相覆盖", () => {
  const out = foldToolPairs([
    { kind: "tool_call", toolName: "read", toolCallId: "x", args: '{"file_path":"a.md"}' },
    { kind: "tool_call", toolName: "read", toolCallId: "x", args: '{"file_path":"b.md"}' },
    { kind: "tool_result", toolCallId: "x", result: "重试结果" },
  ]);
  const calls = out.filter((row) => row.kind === "tool_call");
  assert.equal(calls.length, 2, "两次调用应各自成行");
  assert.equal(calls[0].args, '{"file_path":"a.md"}', "第一次调用的 args 不应被覆盖");
  assert.equal(calls[1].args, '{"file_path":"b.md"}', "第二次调用的 args 应保留");
  assert.equal(calls[1].result, "重试结果", "结果应落到最后一次未完成的调用");
  assert.equal(calls[0].result, undefined, "第一次调用不应凭空拿到结果");
});

test("调用没有 result 字段时不算已完成", () => {
  const out = foldToolPairs([
    { kind: "tool_call", toolName: "read", toolCallId: "z", args: "{}" },
  ]);
  assert.equal(out[0].done, false, "没有结果时不应标记为完成");
  assert.equal(out[0].result, undefined);
});

test("孤儿结果单独成行，不静默丢弃", () => {
  const out = foldToolPairs([
    { kind: "tool_result", toolCallId: "missing", result: "孤儿结果" },
  ]);
  assert.equal(out.length, 1, "孤儿结果应保留");
  assert.equal(out[0].kind, "tool_result");
  assert.equal(out[0].result, "孤儿结果");
});

test("isError 正确透传", () => {
  const out = foldToolPairs([
    { kind: "tool_call", toolName: "bash", toolCallId: "e", args: "{}" },
    { kind: "tool_result", toolCallId: "e", result: "报错", isError: true },
  ]);
  assert.equal(out[0].isError, true);
  assert.equal(out[0].done, true);
});

test("非工具条目原样保留且顺序不变", () => {
  const out = foldToolPairs([
    { kind: "thinking", text: "甲" },
    { kind: "tool_call", toolName: "read", toolCallId: "q", args: "{}" },
    { kind: "text", text: "乙" },
  ]);
  assert.equal(out[0].kind, "thinking");
  assert.equal(out[1].kind, "tool_call");
  assert.equal(out[2].kind, "text");
  assert.equal(out[2].text, "乙");
});

test("空输入不崩", () => {
  assert.deepEqual(foldToolPairs([]), []);
  assert.deepEqual(foldToolPairs(null), []);
  assert.deepEqual(foldToolPairs(undefined), []);
});

test("toolArgText：JSON 字符串解析为对象，非 JSON 原样返回", () => {
  assert.deepEqual(toolArgText('{"file_path":"a.md"}'), { file_path: "a.md" });
  assert.deepEqual(toolArgText({ file_path: "b.md" }), { file_path: "b.md" });
  assert.equal(toolArgText("不是 JSON"), "不是 JSON");
  assert.equal(toolArgText(""), "");
  assert.equal(toolArgText(null), "");
});

console.log(failed ? "\n✗ 子代理轨迹折叠测试：存在失败" : "\n✓ 子代理轨迹折叠测试全部通过");
process.exitCode = failed ? 1 : 0;
