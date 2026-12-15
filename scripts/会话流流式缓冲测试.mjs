#!/usr/bin/env node
/**
 * 流式缓冲暂存/续写纯函数回归（方案 2026-12-14-001）。
 *
 * 守护：切会话时“已收到未显示”的正文/思考/工具输出必须能并回消息，
 * 切回时按同 runId 缓存气泡去重续写；同时保证纯函数不修改入参。
 *
 * 用法：node scripts/会话流流式缓冲测试.mjs（或 npm run test:session-stream-freeze）
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const moduleUrl = pathToFileURL(path.join(ROOT, "client", "src", "components", "会话流", "流式缓冲.js")).href;
const {
  合并思考块,
  应用工具输出,
  暂存流式缓冲,
  查找运行中气泡,
  过滤可续写块,
} = await import(moduleUrl);

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
};

const bubble = (overrides = {}) => ({
  id: "m1",
  role: "assistant",
  status: "streaming",
  runId: "run-1",
  threadId: "thread-1",
  blocks: [{ type: "text", text: "已显示" }],
  ...overrides,
});

await test("合并思考块：末块合并且保留 startTime", async () => {
  const blocks = [{ type: "thinking", text: "思考", startTime: 1 }];
  const next = 合并思考块(blocks, "继续");
  assert.equal(next[0].text, "思考继续");
  assert.equal(next[0].startTime, 1);
  assert.equal(blocks[0].text, "思考", "不得修改入参");
  const fresh = 合并思考块([{ type: "text", text: "正文" }], "新思考");
  assert.equal(fresh.length, 2);
  assert.equal(fresh[1].type, "thinking");
  assert.ok(fresh[1].startTime);
});

await test("应用工具输出：按 toolCallId 与末尾未完成工具合并，不修改入参", async () => {
  const messages = [{
    id: "m1",
    role: "assistant",
    blocks: [
      { type: "tool", id: "call-1", name: "read", output: "A", done: false },
      { type: "tool", id: "call-2", name: "write", output: "", done: false },
    ],
  }];
  const next = 应用工具输出(messages, [
    { messageId: "m1", toolCallId: "call-1", output: "B", replace: false },
    { messageId: "m1", name: "write", output: "C", replace: false },
  ]);
  assert.equal(next[0].blocks[0].output, "AB");
  assert.equal(next[0].blocks[1].output, "C");
  assert.equal(messages[0].blocks[0].output, "A", "不得修改入参");
  assert.equal(应用工具输出(messages, []), messages, "无更新应返回原引用");
});

await test("暂存流式缓冲：pending + thinking + 工具输出并入，且不修改入参", async () => {
  const messages = [bubble({ blocks: [{ type: "text", text: "头部" }, { type: "tool", id: "call-9", name: "read", output: "", done: false }] })];
  const frozen = 暂存流式缓冲({
    messages,
    reveal: { id: "m1", pending: "待显示" },
    streamBuffer: { id: "m1", text: "", thinking: "思考中" },
    toolOutputs: [{ messageId: "m1", name: "read", output: "结果" }],
    getDisplayedText: () => "",
  });
  const next = frozen.messages[0];
  assert.equal(next.blocks[0].text, "头部待显示");
  assert.equal(next.blocks[1].output, "结果");
  assert.equal(next.blocks[2].type, "thinking");
  assert.equal(next.blocks[2].text, "思考中");
  assert.equal(messages[0].blocks[0].text, "头部", "不得修改入参");
  assert.equal(frozen.textById.get("m1"), "头部待显示");
});

await test("暂存流式缓冲：displayedText 领先 blocks 时只补最后 text 块后缀", async () => {
  const messages = [bubble({ blocks: [{ type: "text", text: "第一段" }, { type: "tool", id: "c1", name: "read", done: true }, { type: "text", text: "第二段" }] })];
  const frozen = 暂存流式缓冲({
    messages,
    reveal: { id: "m1", pending: "" },
    getDisplayedText: () => "第一段第二段补一帧",
  });
  const blocks = frozen.messages[0].blocks;
  assert.equal(blocks[0].text, "第一段");
  assert.equal(blocks[2].text, "第二段补一帧");
  assert.equal(blocks.filter((b) => b.type === "text").length, 2, "不得新增或拆出第三段");
});

await test("暂存流式缓冲：缓冲清空后二次调用不再追加（幂等）", async () => {
  const first = 暂存流式缓冲({ messages: [bubble()], reveal: { id: "m1", pending: "追加" }, getDisplayedText: () => "" });
  const second = 暂存流式缓冲({ messages: first.messages, reveal: null, streamBuffer: null, toolOutputs: [], getDisplayedText: () => "已显示追加" });
  assert.equal(second.messages, first.messages, "无缓冲时返回原引用");
  assert.equal(second.messages[0].blocks[0].text, "已显示追加");
});

await test("查找运行中气泡：只认同 runId 的 streaming", async () => {
  const list = [bubble(), bubble({ id: "m2", runId: "run-2" }), bubble({ id: "m3", status: "done" })];
  assert.equal(查找运行中气泡(list, "run-1")?.id, "m1");
  assert.equal(查找运行中气泡(list, "run-3"), null);
  assert.equal(查找运行中气泡(list, ""), null);
});

await test("过滤可续写块：已落盘 toolCallId/文本去重，空结果返回 null", async () => {
  const cached = bubble({
    blocks: [
      { type: "text", text: "已落盘正文" },
      { type: "text", text: "未落盘正文" },
      { type: "tool", toolCallId: "call-1", name: "read" },
      { type: "tool", toolCallId: "call-2", name: "write" },
    ],
  });
  const picked = 过滤可续写块({
    cachedBubble: cached,
    existingIds: new Set(["other"]),
    hydratedToolIds: new Set(["call-1"]),
    hydratedTextBlob: "已落盘正文\n",
  });
  assert.deepEqual(picked.blocks.map((b) => b.text || b.toolCallId), ["未落盘正文", "call-2"]);
  const empty = 过滤可续写块({ cachedBubble: cached, hydratedToolIds: new Set(["call-1", "call-2"]), hydratedTextBlob: "已落盘正文\n未落盘正文\n" });
  assert.equal(empty, null);
});

await test("过滤可续写块：id 已在列表时幂等复用，不追加第二份", async () => {
  const cached = bubble();
  const picked = 过滤可续写块({ cachedBubble: cached, existingIds: new Set(["m1"]) });
  assert.equal(picked.existing, true);
  assert.equal(picked.id, "m1");
});

console.log(failed ? "✗ 流式缓冲纯函数测试存在失败项" : "✓ 流式缓冲纯函数测试通过");
process.exit(failed ? 1 : 0);
