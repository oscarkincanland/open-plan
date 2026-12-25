#!/usr/bin/env node
/**
 * 工具卡落盘四态测试（批次 1 阶段 2，方案 docs/plans/2026-12-11-003）。
 *
 * 覆盖：artifact_staged / artifact_materialized / artifact_conflict / write_cleaned 与
 * run_finished 对工具卡的归约——按路径、按 runId、只命中 write/edit、错误卡不参与、
 * 未命中一律原样返回（不猜测）。
 *
 * 用法：node scripts/落盘状态测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  PUBLISH_STATE_CHIP,
  normalizeToolPath,
  toolPathMatchesEvent,
  applyPublishStateToMessages,
  discardStagedOnRunFinish,
} from "../client/src/会话流/落盘状态.js";

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); } catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
};

const pathOf = (block) => {
  try { return JSON.parse(String(block.input || "{}")).path || ""; } catch { return ""; }
};
const range = (state, runId = "run_A") => ({ publishState: { state, note: "x", runId } });
const toolBlock = (overrides = {}) => ({ type: "tool", name: "write", input: JSON.stringify({ path: "/ws/回报/a.md" }), done: true, isError: false, runId: "run_A", ...overrides });
const messagesOf = (blocks) => [{ id: "m1", role: "assistant", blocks }];
const stateOf = (messages, index = 0, blockIndex = 0) => messages[index].blocks[blockIndex].publishState?.state;

test("路径对齐：相对/绝对路径都能匹配工作区相对事件路径", () => {
  assert.equal(toolPathMatchesEvent("D:\\ws\\回报\\a.md", "回报/a.md"), true);
  assert.equal(toolPathMatchesEvent("/ws/回报/a.md", "回报/a.md"), true);
  assert.equal(toolPathMatchesEvent("./回报/a.md", "回报/a.md"), true);
  assert.equal(toolPathMatchesEvent("回报/b.md", "回报/a.md"), false);
  assert.equal(toolPathMatchesEvent("", "回报/a.md"), false);
  assert.equal(normalizeToolPath(" D:\\ws\\a.md "), "D:/ws/a.md");
});

test("四态文案齐全", () => {
  assert.deepEqual(PUBLISH_STATE_CHIP, { staged: "已暂存", published: "已发布", conflict: "冲突副本", discarded: "未发布" });
});

test("artifact_staged → 已暂存（同一 run 内按路径命中，note 带暂存路径）", () => {
  const messages = messagesOf([toolBlock()]);
  const next = applyPublishStateToMessages(messages, {
    type: "artifact_staged",
    data: { runId: "run_A", path: "回报/a.md", stagedPath: "staging/回报/a.md" },
    pathOf,
  });
  assert.equal(stateOf(next), "staged");
  assert.equal(next[0].blocks[0].publishState.runId, "run_A");
  assert.match(next[0].blocks[0].publishState.note, /暂存区/);
  assert.match(next[0].blocks[0].publishState.note, /staging\/回报\/a\.md/);
});

test("artifact_materialized → 已发布；覆盖此前的已暂存", () => {
  let messages = messagesOf([toolBlock(range("staged"))]);
  messages = applyPublishStateToMessages(messages, { type: "artifact_materialized", data: { runId: "run_A", path: "回报/a.md" }, pathOf });
  assert.equal(stateOf(messages), "published");
});

test("artifact_conflict → 冲突副本，note 带上冲突路径", () => {
  const messages = applyPublishStateToMessages(messagesOf([toolBlock(range("staged"))]), {
    type: "artifact_conflict",
    data: { runId: "run_A", path: "回报/a.md", conflictPath: "回报/a.conflict-run_A.md" },
    pathOf,
  });
  assert.equal(stateOf(messages), "conflict");
  assert.match(messages[0].blocks[0].publishState.note, /a\.conflict-run_A\.md/);
});

test("路径不匹配的事件不改任何卡片（不猜测）", () => {
  const messages = messagesOf([toolBlock()]);
  const next = applyPublishStateToMessages(messages, { type: "artifact_staged", data: { runId: "run_A", path: "回报/别的.md" }, pathOf });
  assert.equal(next, messages, "未命中应原引用返回");
});

test("runId 不同的卡片不参与匹配", () => {
  const messages = messagesOf([toolBlock({ runId: "run_B" })]);
  const next = applyPublishStateToMessages(messages, { type: "artifact_staged", data: { runId: "run_A", path: "回报/a.md" }, pathOf });
  assert.equal(next, messages);
});

test("错误卡不参与（失败后重写成功的场景只标记成功那张）", () => {
  const messages = messagesOf([
    toolBlock({ isError: true }),
    toolBlock({ runId: "run_A" }),
  ]);
  const next = applyPublishStateToMessages(messages, { type: "artifact_staged", data: { runId: "run_A", path: "回报/a.md" }, pathOf });
  assert.equal(stateOf(next, 0, 0), undefined);
  assert.equal(stateOf(next, 0, 1), "staged");
});

test("bash/officecli 卡片不参与（它们不发 artifact_staged）", () => {
  const messages = messagesOf([toolBlock({ name: "bash", input: JSON.stringify({ command: "echo 回报/a.md" }) })]);
  const next = applyPublishStateToMessages(messages, { type: "artifact_staged", data: { runId: "run_A", path: "回报/a.md" }, pathOf });
  assert.equal(next, messages);
});

test("write_cleaned → 本轮仍在暂存的卡全部未发布，已发布/冲突卡不动", () => {
  const messages = messagesOf([
    toolBlock(range("staged")),
    toolBlock({ input: JSON.stringify({ path: "/ws/回报/b.md" }), ...range("published") }),
    toolBlock({ input: JSON.stringify({ path: "/ws/回报/c.md" }), ...range("conflict") }),
  ]);
  const next = applyPublishStateToMessages(messages, { type: "write_cleaned", data: { runId: "run_A", count: 1, reason: "run_not_completed" }, pathOf });
  assert.equal(stateOf(next, 0, 0), "discarded");
  assert.equal(stateOf(next, 0, 1), "published");
  assert.equal(stateOf(next, 0, 2), "conflict");
  assert.match(next[0].blocks[0].publishState.note, /任务结束，未发布/);
});

test("write_cleaned（publish_failed）文案区分发布失败", () => {
  const next = applyPublishStateToMessages(messagesOf([toolBlock(range("staged"))]), {
    type: "write_cleaned",
    data: { runId: "run_A", count: 1, reason: "publish_failed" },
    pathOf,
  });
  assert.match(next[0].blocks[0].publishState.note, /发布失败/);
});

test("write_cleaned 不跨 run 清理", () => {
  const messages = messagesOf([toolBlock(range("staged", "run_B"))]);
  const next = applyPublishStateToMessages(messages, { type: "write_cleaned", data: { runId: "run_A", reason: "run_not_completed" }, pathOf });
  assert.equal(next, messages);
});

test("run_finished：仍是已暂存的卡落到未发布，其余不动", () => {
  const messages = messagesOf([
    toolBlock(range("staged")),
    toolBlock({ input: JSON.stringify({ path: "/ws/回报/b.md" }), ...range("published") }),
  ]);
  const next = discardStagedOnRunFinish(messages, "run_A");
  assert.equal(stateOf(next, 0, 0), "discarded");
  assert.match(next[0].blocks[0].publishState.note, /任务结束，未发布/);
  assert.equal(stateOf(next, 0, 1), "published");
});

test("run_finished 不碰其它 run 的暂存卡", () => {
  const messages = messagesOf([toolBlock(range("staged", "run_B"))]);
  assert.equal(discardStagedOnRunFinish(messages, "run_A"), messages);
});

test("历史卡片（无 publishState、无 runId）不被 run_finished 标记", () => {
  const messages = messagesOf([toolBlock({ runId: null })]);
  assert.equal(discardStagedOnRunFinish(messages, "run_A"), messages);
});

test("接线：ChatPanel 订阅四类落盘事件并在 run_finished 收尾（静态契约）", () => {
  const src = fs.readFileSync(new URL("../client/src/components/ChatPanel.jsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  for (const type of ["artifact_staged", "artifact_materialized", "artifact_conflict", "write_cleaned"]) {
    assert.match(src, new RegExp(`case "${type}":`), `ChatPanel 缺少 ${type} 事件分支`);
  }
  assert.match(src, /applyPublishStateToMessages\(ms, \{\n\s+type,/, "事件分支应调用归约函数");
  assert.match(src, /pathOf: \(block\) => toolPathOf\(block\.input, toolKindOf\(block\.name\)\)/, "归约应复用工具卡的路径解析");
  assert.match(src, /setMessages\(\(ms\) => discardStagedOnRunFinish\(ms, String\(data\?\.runId/, "run_finished 应把残留暂存卡落到未发布");
  // 四态渲染必须存在，且只在有事件时出现（缺省不猜）。
  assert.match(src, /PUBLISH_STATE_CHIP\[publishState\]/, "工具卡应消费四态文案");
  assert.match(src, /publish-\$\{publishState\}/, "工具卡/摘要应挂四态样式类");
});

console.log(failed ? "工具卡落盘四态测试失败" : "工具卡落盘四态测试通过");
process.exit(failed);
