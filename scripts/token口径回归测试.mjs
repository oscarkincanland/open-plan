#!/usr/bin/env node
/**
 * Token 口径回归（2026-12-07，方案 2026-12-07-006 §4.1）
 *
 * 覆盖：
 *   1. sumUsageEvents 兼容真实嵌套 { tokens } 与历史扁平形状；
 *   2. 空/零值事件不虚增；
 *   3. usageFingerprint 稳定；
 *   4. 客户端 per-turn flush、三数展示、tooltip 口径与缓存写明细的源码契约；
 *   5. goal.mjs 使用统一归集、agent.mjs 按 message id 去重。
 *
 * 用法: node scripts/token口径回归测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sumUsageEvents, sumUsageBreakdown, usageFromEventData, usageFingerprint, usageDedupeKey } from "../server/token口径.mjs";
import { reduceTurnMetrics, summarizeTurnMetrics, turnMetricsText } from "../client/src/运行轨迹.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}

console.log("\n▶ 事件归集（真实形状 + 兼容形状）");

test("真实 stats 形状 { tokens: {...} } 能读出 totalTokens", () => {
  const usage = usageFromEventData({
    tokens: { inputTokens: 262, outputTokens: 292, cacheReadTokens: 183936, cacheWriteTokens: 1000, totalTokens: 185490 },
  });
  assert.equal(usage.input, 262);
  assert.equal(usage.output, 292);
  assert.equal(usage.cacheRead, 183936);
  assert.equal(usage.cacheWrite, 1000);
  assert.equal(usage.totalTokens, 185490);
});

test("扁平形状仍兼容（历史事件/旧测试数据）", () => {
  const usage = usageFromEventData({ inputTokens: 10, outputTokens: 20, cacheRead: 30, cacheWrite: 40 });
  assert.equal(usage.totalTokens, 100, "缺 totalTokens 时按分量求和");
});

test("sumUsageEvents 只累加 stats/usage，忽略其他事件", () => {
  const total = sumUsageEvents([
    { type: "stats", data: { tokens: { totalTokens: 100 } } },
    { type: "usage", data: { tokens: { totalTokens: 50 } } },
    { type: "tool_end", data: { tokens: { totalTokens: 999 } } },
    { type: "stats", data: {} },
    null,
  ]);
  assert.equal(total, 150);
});

test("零值/空对象不虚增；纯缓存也算用量", () => {
  assert.equal(sumUsageEvents([]), 0);
  assert.equal(sumUsageEvents([{ type: "stats", data: { tokens: {} } }]), 0);
  assert.equal(sumUsageEvents([{ type: "stats", data: { tokens: { cacheReadTokens: 42 } } }]), 42);
});

test("usageFingerprint 对相同数值稳定、对不同数值可区分", () => {
  const a = usageFingerprint({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 10 });
  const b = usageFingerprint({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 });
  assert.equal(a, b);
  assert.notEqual(a, usageFingerprint({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 5, totalTokens: 11 }));
});

test("显式 total=0 但分量非零时回退分量求和", () => {
  const usage = usageFromEventData({ tokens: { inputTokens: 2, outputTokens: 3, totalTokens: 0 } });
  assert.equal(usage.totalTokens, 5);
});

test("sumUsageBreakdown 汇总输入/输出/缓存明细（历史快照用）", () => {
  const totals = sumUsageBreakdown([
    { type: "stats", data: { tokens: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 4, totalTokens: 46 } } },
    { type: "stats", data: { tokens: { inputTokens: 5, outputTokens: 3, cacheReadTokens: 20, cacheWriteTokens: 0, totalTokens: 28 } } },
    { type: "tool_end", data: {} },
  ]);
  assert.equal(totals.input, 15);
  assert.equal(totals.output, 5);
  assert.equal(totals.cacheRead, 50);
  assert.equal(totals.cacheWrite, 4);
  assert.equal(totals.totalTokens, 74);
  assert.equal(totals.statsEvents, 2);
});

test("去重键不依赖 message.id（Pi AssistantMessage 没有 id）", () => {
  const message = { role: "assistant", timestamp: 1765000000000, usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 0 } };
  const keyA = usageDedupeKey({ message, usage: message.usage });
  const keyB = usageDedupeKey({ message, usage: message.usage });
  assert.ok(keyA && keyA.startsWith("msg:"), "无 id 但有 timestamp 时也必须生成键");
  assert.equal(keyA, keyB, "同一最终 message 的 message_end/agent_end 必须同键");
  const keyC = usageDedupeKey({ message: { ...message, timestamp: 1765000001000 }, usage: message.usage });
  assert.notEqual(keyA, keyC, "不同回合 timestamp 不同，不能误杀");
});

console.log("\n▶ 客户端口径（源码契约）");

const chat = read("client/src/components/ChatPanel.jsx");
const statusBar = read("client/src/components/输入区/ComposerStatusBar.jsx");

test("每个模型回合结束就 flush（turn_ended），而不是只等 agent_turn_end", () => {
  assert.match(chat, /case "turn_ended":[\s\S]{0,200}flushStatusTurn\(\);/);
  assert.match(chat, /case "agent_turn_end":[\s\S]{0,200}flushStatusTurn\(\);/);
});

test("本轮累计包含 cacheWrite，且显示拆成输入/输出/缓存", () => {
  assert.match(chat, /cacheWrite: Number\(tokens\.cacheWriteTokens \?\? tokens\.cacheWrite\) \|\| 0/);
  assert.match(chat, /turnInput=\{statusTurnInput\}/);
  assert.match(chat, /turnOutput=\{statusTurnOutput\}/);
  assert.match(chat, /turnTotal=\{statusTurnTotal\}/);
});

test("状态栏把 total 只放 tooltip，并注明含缓存、不等于生成量", () => {
  assert.match(statusBar, /含缓存/);
  assert.match(statusBar, /不等于生成量/);
  assert.match(statusBar, /整轮平均输出速度/);
  assert.match(statusBar, /输入 <b>\{input\}<\/b>/);
  assert.match(statusBar, /输出 <b>\{output\}<\/b>/);
});

test("结果卡明细补缓存写；缓存写合计与文案一致", () => {
  const turns = reduceTurnMetrics([
    { type: "turn_started", at: "2026-12-07T00:00:00.000Z", data: {} },
    { type: "stats", at: "2026-12-07T00:00:01.000Z", data: { tokens: { inputTokens: 10, outputTokens: 20, cacheWriteTokens: 30 } } },
    { type: "turn_ended", at: "2026-12-07T00:00:02.000Z", data: { toolCount: 0 } },
  ]);
  const totals = summarizeTurnMetrics(turns);
  assert.equal(totals.cacheWrite, 30);
  assert.match(turnMetricsText(totals), /缓存写 30 tokens/);
});

console.log("\n▶ 服务端接线（源码契约）");

const goal = read("server/goal.mjs");
const agent = read("server/agent.mjs");

test("Goal 改用统一归集函数（修掉扁平 data.totalTokens 恒 0）", () => {
  assert.match(goal, /import \{ sumUsageEvents \} from "\.\/token口径\.mjs"/);
  assert.match(goal, /function runTokens\(events = \[\]\) \{[\s\S]{0,260}return sumUsageEvents\(events\);/);
});

test("Run 终态落盘 usage 快照，前端历史回退优先用它", () => {
  const runs = read("server/runs.mjs");
  assert.match(runs, /import \{ sumUsageBreakdown \} from "\.\/token口径\.mjs"/);
  assert.match(runs, /const usage = sumUsageBreakdown\(run\.events \|\| \[\]\)/);
  assert.match(runs, /if \(usage\.statsEvents > 0\) run\.usage = usage/);
  assert.match(runs, /usage: view\.usage \|\| null/, "摘要视图必须带 usage");
  assert.match(chat, /const usage = item\?\.usage/);
  assert.match(chat, /if \(usage && Number\(usage\.totalTokens\) > 0\)/);
  assert.match(read("client/src/App.jsx"), /usage: run\.usage \|\| null/);
});

test("emitUsage 用 timestamp+指纹+对象引用去重，message_end 与 agent_end 不再双记", () => {
  assert.match(agent, /import \{ usageDedupeKey \} from "\.\/token口径\.mjs"/);
  assert.match(agent, /const usageSeen = new Set\(\)/);
  assert.match(agent, /const usageSeenMessages = new WeakSet\(\)/);
  assert.match(agent, /if \(key && usageSeen\.has\(key\)\) return false;/);
  assert.match(agent, /if \(message && typeof message === "object" && usageSeenMessages\.has\(message\)\) return false;/);
  // 不允许再依赖 Pi 不存在的 message.id。
  assert.doesNotMatch(agent, /ev\.message\?\.id \? `msg:/);
  assert.match(agent, /usageDedupeKey\(\{ message: ev\.message, usage, timestamp: ev\.message\?\.timestamp \}\)/);
  assert.match(agent, /usageDedupeKey\(\{ message, usage, timestamp: message\?\.timestamp \}\)/);
});

console.log(failed ? "\n✗ token 口径存在失败用例" : "\n✓ token 口径全部通过");
process.exit(failed);
