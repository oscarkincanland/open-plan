#!/usr/bin/env node
/**
 * UI 自操作 L0/L1（P0，2026-11-29）：
 * 1. 动作白名单 / 禁止动作 / 参数校验；
 * 2. pending 队列按 client + tab + thread 定向，requestId 只消费一次；
 * 3. 回传不一致 / 重复返回 409；超时返回 UI_ACTION_TIMEOUT；
 * 4. 限流 30/min；审计文件写入；
 * 5. 默认关闭 + 工具元数据 + 只在 Work 白名单。
 */
process.env.OAW_UI_SELF_OPERATION = "1";

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), "utf8");

const {
  validateUiAction,
  requestUiAction,
  takePendingUiAction,
  settleUiAction,
  resetUiActionState,
  UI_ACTION_NAMES,
} = await import("../server/界面操作.mjs");
const { toolPolicyForMode } = await import("../server/task.mjs");
const { getToolMetadata } = await import("../server/工具元数据.mjs");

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

console.log("▶ 动作白名单");
check("允许的动作与参数归一化", () => {
  assert.ok(UI_ACTION_NAMES.includes("state.read"));
  assert.deepEqual(validateUiAction("module.open", { module: "settings" }).params, { module: "settings" });
  assert.deepEqual(validateUiAction("settings.open", { section: "flags" }).params, { section: "flags" });
  assert.deepEqual(validateUiAction("canvas.tab.open", { kind: "browser", payload: { evil: 1 } }).params, { kind: "browser", payload: {} });
  assert.deepEqual(validateUiAction("canvas.tab.open", { kind: "doc", payload: { path: "docs/a.html", title: "A" } }).params, { kind: "doc", payload: { path: "docs/a.html", title: "A" } });
  assert.deepEqual(validateUiAction("ui.highlight", { targetId: "nav-settings" }).params, { targetId: "nav-settings" });
  assert.deepEqual(validateUiAction("ui.toast", { message: "hi", tone: "warn" }).params, { message: "hi", tone: "warn" });
});
check("禁止动作与危险参数被拒绝", () => {
  assert.throws(() => validateUiAction("canvas.tab.close", {}), /不支持/);
  assert.throws(() => validateUiAction("theme.set", {}), /不支持/);
  assert.throws(() => validateUiAction("module.open", { module: "map" }), /不允许.*地图/);
  assert.throws(() => validateUiAction("canvas.tab.open", { kind: "mapPreview" }), /不允许/);
  assert.throws(() => validateUiAction("canvas.tab.open", { kind: "design" }), /不允许/);
  assert.throws(() => validateUiAction("canvas.tab.open", { kind: "chartWorkbench" }), /不允许/);
  assert.throws(() => validateUiAction("canvas.tab.open", { kind: "doc", payload: { path: "../secret.html" } }), /\.\./);
  assert.throws(() => validateUiAction("canvas.tab.open", { kind: "doc", payload: { path: "C:/secret.html" } }), /工作区相对路径/);
  assert.throws(() => validateUiAction("canvas.tab.open", { kind: "doc", payload: { path: ".oaw/x.html" } }), /运行时目录/);
  assert.throws(() => validateUiAction("ui.highlight", { targetId: "#any" }), /高亮白名单/);
  assert.throws(() => validateUiAction("ui.toast", { message: "   " }), /message/);
  assert.throws(() => validateUiAction("state.read", []), /params 必须是对象/);
});

console.log("▶ pending 队列");
resetUiActionState();
await checkAsync("按 client+tab+thread 定向，且只消费一次", async () => {
  const promise = requestUiAction({ clientId: "c1", threadId: "t1", tabId: "tabA", action: "state.read" });
  const wrongTab = takePendingUiAction({ client: "c1", tab: "tabB", thread: "t1" });
  assert.equal(wrongTab.pending, null, "非目标标签不应取到 pending");
  const wrongThread = takePendingUiAction({ client: "c1", tab: "tabA", thread: "t2" });
  assert.equal(wrongThread.pending, null);
  const first = takePendingUiAction({ client: "c1", tab: "tabA", thread: "t1" });
  assert.ok(first.pending?.requestId, "目标标签应取到 pending");
  assert.equal(first.pending.action, "state.read");
  const second = takePendingUiAction({ client: "c1", tab: "tabA", thread: "t1" });
  assert.equal(second.pending, null, "同一 requestId 只能取一次");
  const mismatch = settleUiAction({ requestId: first.pending.requestId, client: "c1", tab: "tabB", ok: true, result: {} });
  assert.equal(mismatch.status, 409);
  const settled = settleUiAction({ requestId: first.pending.requestId, client: "c1", tab: "tabA", ok: true, result: { mode: "agent" } });
  assert.equal(settled.ok, true);
  const result = await promise;
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { mode: "agent" });
  const duplicate = settleUiAction({ requestId: first.pending.requestId, client: "c1", tab: "tabA", ok: true, result: {} });
  assert.equal(duplicate.status, 409);
});

await checkAsync("失败结果返回结构化错误", async () => {
  const promise = requestUiAction({ clientId: "c2", threadId: "t1", tabId: "tabA", action: "ui.highlight", params: { targetId: "nav-settings" } });
  const pending = takePendingUiAction({ client: "c2", tab: "tabA", thread: "t1" }).pending;
  settleUiAction({ requestId: pending.requestId, client: "c2", tab: "tabA", ok: false, error: { code: "UI_TARGET_NOT_FOUND", message: "控件未找到" } });
  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.code, "UI_TARGET_NOT_FOUND");
});

await checkAsync("缺少 tab 返回 UI_TARGET_TAB_MISSING", async () => {
  await assert.rejects(
    () => requestUiAction({ clientId: "c3", threadId: "t1", tabId: "", action: "state.read" }),
    /目标标签页/,
  );
});

console.log("▶ 超时与限流");
await checkAsync("3 秒超时返回 UI_ACTION_TIMEOUT", async () => {
  const result = await requestUiAction({ clientId: "c4", threadId: "t1", tabId: "tabA", action: "state.read" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "UI_ACTION_TIMEOUT");
});

await checkAsync("每分钟 30 次限流", async () => {
  resetUiActionState();
  for (let index = 0; index < 30; index += 1) {
    const promise = requestUiAction({ clientId: "c5", threadId: "t1", tabId: "tabA", action: "state.read" });
    const pending = takePendingUiAction({ client: "c5", tab: "tabA", thread: "t1" }).pending;
    settleUiAction({ requestId: pending.requestId, client: "c5", tab: "tabA", ok: true, result: {} });
    await promise;
  }
  await assert.rejects(
    () => requestUiAction({ clientId: "c5", threadId: "t1", tabId: "tabA", action: "state.read" }),
    /过于频繁/,
  );
});

console.log("▶ 审计与默认关闭");
check("审计文件记录动作（不含正文）", () => {
  const file = path.join(ROOT, ".oaw", "ui-actions.jsonl");
  assert.ok(fs.existsSync(file), "缺少 .oaw/ui-actions.jsonl");
  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length > 0);
  const last = JSON.parse(lines[lines.length - 1]);
  assert.ok("action" in last && "ok" in last && "at" in last);
  assert.equal("result" in last, false);
});
check("uiSelfOperation 默认 false 且可热更", () => {
  const flags = read("server/运行开关.mjs");
  assert.match(flags, /uiSelfOperation: readFlag\("OAW_UI_SELF_OPERATION"\)/);
  assert.match(flags, /key: "uiSelfOperation", env: "OAW_UI_SELF_OPERATION", group: "高级"/);
  assert.match(flags, /uiSelfOperation: RUNTIME_FLAGS\.uiSelfOperation/);
});
check("ui_* 只在 Work；元数据 sideEffectScope=userInteraction", () => {
  assert.ok(toolPolicyForMode("agent").tools.includes("ui_state"));
  assert.ok(toolPolicyForMode("agent").tools.includes("ui_action"));
  assert.equal(toolPolicyForMode("chat").tools.includes("ui_action"), false);
  assert.equal(toolPolicyForMode("review").tools.includes("ui_action"), false);
  const state = getToolMetadata("ui_state");
  assert.equal(state.readOnly, true);
  assert.equal(state.sideEffectScope, "none");
  const action = getToolMetadata("ui_action");
  assert.equal(action.readOnly, false);
  assert.equal(action.sideEffectScope, "userInteraction");
  assert.equal(action.riskLevel, "low");
});
check("不新增 SSE 事件", () => {
  const registry = read("server/事件注册表.mjs");
  assert.doesNotMatch(registry, /ui_action|ui_state/);
});
check("客户端总线只在开关开启 + 活跃 Run + 可见时轮询", () => {
  const bus = read("client/src/界面操作总线.js");
  assert.match(bus, /flag\("uiSelfOperation"\)/);
  assert.match(bus, /!document\.hidden/);
  assert.match(bus, /UI_ACTION_POLL_INTERVAL_MS = 400/);
  assert.match(bus, /visibilitychange/);
  const app = read("client/src/App.jsx");
  const chat = read("client/src/components/ChatPanel.jsx");
  assert.match(app, /createUiActionBus\(\{/);
  assert.match(app, /bus\.setActive\(Boolean\(conversationPhase/);
  assert.match(app, /"ui.highlight"/);
  assert.match(chat, /data-ui-id="composer-input"/);
});

resetUiActionState();

if (failed) {
  console.error(`\n界面操作测试：存在 ${failed} 项失败`);
  process.exit(1);
}
console.log("\n界面操作测试：全部通过");
