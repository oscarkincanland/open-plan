#!/usr/bin/env node
/**
 * 重试计数与子代理尝试时间线测试（批次 4，方案 docs/plans/2026-12-12-003）。
 *
 * 覆盖：同工具同参数连续调用且前次失败才计重试；回放重复帧/开始事件缺失不计数；
 * 参数指纹与 server/运行预算.mjs 同口径（键顺序无关）；子代理 rounds 尝试行。
 *
 * 用法：node scripts/重试与尝试时间线测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { stableStringify, countToolRetries, formatRetryText } from "../client/src/会话流/重试计数.js";
import { buildSubagentAttempts } from "../client/src/会话流/子代理尝试.js";

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); } catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
};

let seq = 0;
const start = (name, input) => ({ type: "tool_start", data: { toolCallId: `c${++seq}`, name, input: typeof input === "string" ? input : JSON.stringify(input) } });
const end = (s, isError, name = s.data.name) => ({ type: "tool_end", data: { toolCallId: s.data.toolCallId, name, isError } });
const call = (name, input, isError) => { const s = start(name, input); return [s, end(s, isError)]; };

test("指纹口径：键顺序无关（与 fingerprintArgs 同一相等性判据）", () => {
  assert.equal(stableStringify({ a: 1, b: [2, 3] }), stableStringify({ b: [2, 3], a: 1 }));
  assert.notEqual(stableStringify({ a: 1 }), stableStringify({ a: 2 }));
});

test("同工具同参数失败后重试一次 → 计 1 次", () => {
  const events = [...call("read", { path: "a.md" }, true), ...call("read", { path: "a.md" }, false)];
  assert.equal(countToolRetries(events), 1);
});

test("连续三次同参失败 → 计 2 次", () => {
  const events = [
    ...call("bash", { command: "npm test" }, true),
    ...call("bash", { command: "npm test" }, true),
    ...call("bash", { command: "npm test" }, false),
  ];
  assert.equal(countToolRetries(events), 2);
});

test("参数不同 / 工具不同 / 成功后同参再调 → 不计数", () => {
  assert.equal(countToolRetries([...call("read", { path: "a.md" }, true), ...call("read", { path: "b.md" }, true)]), 0);
  assert.equal(countToolRetries([...call("read", { path: "a.md" }, true), ...call("grep", { path: "a.md" }, true)]), 0);
  assert.equal(countToolRetries([...call("read", { path: "a.md" }, false), ...call("read", { path: "a.md" }, true)]), 0);
});

test("键顺序不同的同参仍算重试（顺序无关）", () => {
  const first = start("write", { path: "a.md", content: "x" });
  const second = start("write", { content: "x", path: "a.md" });
  assert.equal(countToolRetries([first, end(first, true), second, end(second, false)]), 1);
});

test("重连回放的重复终帧不重复计数", () => {
  const s = start("read", { path: "a.md" });
  const again = start("read", { path: "a.md" });
  assert.equal(countToolRetries([s, end(s, true), end(s, true), again, end(again, false)]), 1);
});

test("开始事件缺失时不猜（不计入链）", () => {
  const s = start("read", { path: "a.md" });
  const orphanEnd = { type: "tool_end", data: { toolCallId: "missing", name: "read", isError: true } };
  assert.equal(countToolRetries([orphanEnd, s, end(s, false)]), 0);
});

test("无重试文案为空，有重试给「重试 k 次」", () => {
  assert.equal(formatRetryText(0), "");
  assert.equal(formatRetryText(undefined), "");
  assert.equal(formatRetryText(2), "重试 2 次");
});

test("子代理尝试：单次执行不显示（rounds <= 1）", () => {
  assert.deepEqual(buildSubagentAttempts({ rounds: 0 }), []);
  assert.deepEqual(buildSubagentAttempts({ rounds: 1, status: "completed" }), []);
  assert.deepEqual(buildSubagentAttempts({}), []);
});

test("子代理尝试：rounds=2 给出两次尝试与最终状态", () => {
  const rows = buildSubagentAttempts({ rounds: 2, status: "completed" });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].text, "核验未通过，要求修订");
  assert.match(rows[1].text, /按核验意见修订重跑（完成）/);
  const failedRows = buildSubagentAttempts({ rounds: 2, status: "failed" });
  assert.match(failedRows[1].text, /（失败）/);
});

test("子代理尝试：修订阶段备注优先于默认文案", () => {
  const rows = buildSubagentAttempts({ rounds: 3, status: "completed", attemptNotes: ["按核验意见修订重跑", "按核验意见修订重跑"] });
  assert.equal(rows.length, 3);
  assert.match(rows[2].text, /（完成）/);
});

test("接线：ChatPanel 消费 rounds / 修订阶段并显示重试计数（静态契约）", () => {
  const src = fs.readFileSync(new URL("../client/src/components/ChatPanel.jsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /block\.rounds = Number\(data\.toolStats\.rounds\)/, "subagent_result 应消费 toolStats.rounds");
  assert.match(src, /block\.rounds = Number\(data\.rounds\)/, "subagent_closed 应兜底消费 rounds");
  assert.match(src, /attemptNotes/, "修订回环应记入 attemptNotes");
  assert.match(src, /buildSubagentAttempts\(block\)/, "子代理卡应渲染尝试时间线");
  assert.match(src, /formatRetryText\(countToolRetries\(timelineEventsSource\)\)/, "折叠页脚应追加重试计数");
});

console.log(failed ? "重试与尝试时间线测试失败" : "重试与尝试时间线测试通过");
process.exit(failed);
