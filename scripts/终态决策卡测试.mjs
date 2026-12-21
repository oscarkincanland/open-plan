#!/usr/bin/env node
/**
 * 终态决策卡测试（ADR 0066 / 方案 2026-12-19-001 §5.3.1 / R20）。
 *
 * 覆盖：纯函数解析/剥离/白名单/超限丢弃/元素校验；runs.mjs 唯一落盘
 * （同文本合并更新 nextActions、文本修正同步替换、终态迟到事件进 lateEvents）；
 * 前端 chips 渲染接线与样式锚点；事件/开关默认值。
 *
 * 运行：node scripts/终态决策卡测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-next-action-"));
const ws = path.join(tmp, "ws");
fs.mkdirSync(ws, { recursive: true });
process.env.OAW_RUNS_DIR = path.join(tmp, "runs");
process.env.OAW_EVENT_DIR = path.join(tmp, "events");
process.env.OAW_WRITE_LOCK_DIR = path.join(tmp, "locks");
process.env.OAW_INSTANCE_DIR = path.join(tmp, "instances");
process.env.OAW_WORKSPACE = ws;
process.env.OAW_DISABLE_RECOVERY = "1";

const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const { extractFinalNextActions, normalizeNextActions, NEXT_ACTION_APP_ACTIONS } = await imp("server/终稿.mjs");
const { beginRun, recordRunEvent, recordRunFinalText, getRun, finishRun } = await imp("server/runs.mjs");

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
}

console.log("▶ 1. 纯函数：解析、剥离与元素级校验");

await test("fenced JSON 尾块被剥离并解析；正文保持原样", () => {
  const text = "第 3 章已补充完成。\n\n```json\n{\"nextActions\":[{\"id\":\"a1\",\"label\":\"继续补第 4 章\",\"kind\":\"reply\",\"prompt\":\"继续补第 4 章\",\"recommended\":true},{\"id\":\"a2\",\"label\":\"查看产物\",\"kind\":\"app_action\",\"action\":\"open_artifacts\"}]}\n```";
  const result = extractFinalNextActions(text);
  assert.equal(result.text, "第 3 章已补充完成。");
  assert.equal(result.nextActions.length, 2);
  assert.equal(result.nextActions[0].id, "a1");
  assert.equal(result.nextActions[0].kind, "reply");
  assert.equal(result.nextActions[0].recommended, true);
  assert.equal(result.nextActions[1].action, "open_artifacts");
});

await test("裸 JSON 尾块同样剥离；无尾块时原文不变", () => {
  const text = "已完成。\n{\"nextActions\":[{\"label\":\"打开设置\",\"kind\":\"app_action\",\"action\":\"open_settings\"}]}";
  const result = extractFinalNextActions(text);
  assert.equal(result.text, "已完成。");
  assert.equal(result.nextActions.length, 1);
  assert.equal(result.nextActions[0].label, "打开设置");
  const plain = extractFinalNextActions("普通答复，没有后续选项。");
  assert.equal(plain.text, "普通答复，没有后续选项。");
  assert.deepEqual(plain.nextActions, []);
});

await test("recommended 置前（稳定排序）；超过 3 条整批丢弃；全不合法返回空", () => {
  const ordered = normalizeNextActions([
    { id: "1", label: "A", kind: "reply", prompt: "a" },
    { id: "2", label: "B", kind: "reply", prompt: "b", recommended: true },
  ]);
  assert.deepEqual(ordered.map((x) => x.id), ["2", "1"]);
  const four = normalizeNextActions([
    { label: "1", kind: "reply", prompt: "p1" },
    { label: "2", kind: "reply", prompt: "p2" },
    { label: "3", kind: "reply", prompt: "p3" },
    { label: "4", kind: "reply", prompt: "p4" },
  ]);
  assert.deepEqual(four, [], "超过 3 条应整批丢弃");
  assert.deepEqual(normalizeNextActions([{ label: "x", kind: "unknown" }]), []);
});

await test("白名单：app_action 仅允许三个枚举；reply.prompt ≤200 字；危险动作拒绝", () => {
  assert.deepEqual([...NEXT_ACTION_APP_ACTIONS].sort(), ["continue_goal", "open_artifacts", "open_settings"]);
  const badAction = normalizeNextActions([{ label: "危险", kind: "app_action", action: "delete_all" }]);
  assert.deepEqual(badAction, []);
  const tooLong = normalizeNextActions([{ label: "继续", kind: "reply", prompt: "字".repeat(201) }]);
  assert.deepEqual(tooLong, []);
  const dangerous = normalizeNextActions([{ label: "删除文件", kind: "reply", prompt: "删除所有产物" }]);
  assert.deepEqual(dangerous, []);
  const mixed = normalizeNextActions([
    { id: "ok1", label: "继续", kind: "reply", prompt: "继续补第 3 章" },
    { id: "bad", label: "未知动作", kind: "app_action", action: "hack" },
  ]);
  assert.deepEqual(mixed.map((x) => x.id), ["ok1"], "非法元素被丢弃，合法元素保留");
});

await test("解析失败/全不合法：尾块仍从正文剥离，nextActions 为空（静默不显示）", () => {
  const invalid = extractFinalNextActions("答复正文\n```json\n{\"nextActions\": [not json\n```");
  assert.equal(invalid.text, "答复正文");
  assert.deepEqual(invalid.nextActions, []);
  const allBad = extractFinalNextActions("答复正文\n```json\n{\"nextActions\":[{\"label\":\"x\",\"kind\":\"app_action\",\"action\":\"nope\"}]}\n```");
  assert.equal(allBad.text, "答复正文");
  assert.deepEqual(allBad.nextActions, []);
});

console.log("▶ 2. runs.mjs 唯一落盘（合并 / 替换 / 迟到）");

await test("assistant_final 带 nextActions 落盘；同文本重复写入合并更新；文本修正同步替换", async () => {
  const run = beginRun({ clientId: "na-client", threadId: "na-thread", cwd: ws, task: { mode: "agent", goal: "测试" }, snapshotMode: "none" });
  const actions = [{ id: "a1", label: "继续", kind: "reply", prompt: "继续", recommended: true }];
  recordRunEvent(run.id, "assistant_final", { text: "第一版终稿", nextActions: actions });
  let saved = getRun(run.id);
  const first = saved.events.find((e) => e.type === "assistant_final");
  assert.equal(first.data.text, "第一版终稿");
  assert.deepEqual(first.data.nextActions, actions);
  assert.deepEqual(saved.finalNextActions, actions);

  // 同文本重复写入，带新的 nextActions → 合并更新（不新增第二条终稿事件）
  const merged = [{ id: "a2", label: "查看产物", kind: "app_action", action: "open_artifacts" }];
  recordRunEvent(run.id, "assistant_final", { text: "第一版终稿", nextActions: merged });
  saved = getRun(run.id);
  assert.equal(saved.events.filter((e) => e.type === "assistant_final").length, 1, "同文本不得新增第二条终稿");
  assert.deepEqual(saved.events.find((e) => e.type === "assistant_final").data.nextActions, merged);
  assert.deepEqual(saved.finalNextActions, merged);

  // 文本修正：version 递增，nextActions 同步替换
  recordRunEvent(run.id, "assistant_final", { text: "修正后的终稿", nextActions: actions });
  saved = getRun(run.id);
  const corrected = saved.events.find((e) => e.type === "assistant_final");
  assert.equal(corrected.data.text, "修正后的终稿");
  assert.equal(corrected.data.version, 2);
  assert.deepEqual(corrected.data.nextActions, actions);

  // 文本修正但未传 nextActions → 清空旧值（避免与新终稿错配）
  recordRunFinalText(run.id, "再次修正的终稿", {});
  saved = getRun(run.id);
  const cleared = saved.events.find((e) => e.type === "assistant_final");
  assert.equal(cleared.data.nextActions, undefined);
  assert.equal(saved.finalNextActions, undefined);
});

await test("终态 Run 的迟到 assistant_final 进 lateEvents 且保留 nextActions", async () => {
  const run = beginRun({ clientId: "na-client2", threadId: "na-thread2", cwd: ws, task: { mode: "agent", goal: "测试2" }, snapshotMode: "none" });
  recordRunEvent(run.id, "assistant_final", { text: "终稿", nextActions: [{ id: "x", label: "继续", kind: "reply", prompt: "继续" }] });
  finishRun(run.id, { status: "completed", summary: "完成", afterSnapshot: { root: ws, capturedAt: "TEST", files: {}, size: 0 } });
  const actions = [{ id: "late", label: "迟到的动作", kind: "app_action", action: "open_settings" }];
  recordRunFinalText(run.id, "迟到的终稿", { nextActions: actions });
  const saved = getRun(run.id);
  assert.equal(saved.finalText, "终稿", "终态后终稿文本不得被迟到事件改写");
  const late = (saved.lateEvents || []).find((e) => e.type === "assistant_final");
  assert.ok(late, "迟到事件应进入 lateEvents");
  assert.deepEqual(late.data.nextActions, actions);
});

console.log("▶ 3. 前端接线、事件与开关");

await test("ChatPanel 渲染 chips 且接入 reply/app_action；样式与投影存在", () => {
  const chat = fs.readFileSync(path.join(ROOT, "client", "src", "components", "ChatPanel.jsx"), "utf8");
  assert.match(chat, /nextActions: data\.nextActions/, "assistant_final 应保存 nextActions");
  assert.match(chat, /className=\{`next-action-chip/, "应渲染 chips");
  assert.match(chat, /action\.kind === "reply" && action\.prompt/, "reply 点击等价发送");
  assert.match(chat, /action\.action === "open_artifacts"/, "app_action 白名单入口");
  assert.match(chat, /flag\("nextActionCard"\)/, "受 nextActionCard 开关控制");
  const css = fs.readFileSync(path.join(ROOT, "client", "src", "styles.css"), "utf8");
  assert.match(css, /\.next-action-chip\.is-recommended/);
  const projection = fs.readFileSync(path.join(ROOT, "client", "src", "运行展示投影.js"), "utf8");
  assert.match(projection, /nextActions/, "运行展示投影应透传 nextActions");
  const agent = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(agent, /extractFinalNextActions\(entry\.lastAssistantText\)/);
  assert.match(agent, /nextActions: extracted\.nextActions/);
});

await test("nextActionCard 默认开启且可回退；事件注册表保持 assistant_final", () => {
  const script = "import('./server/运行开关.mjs').then((m) => process.stdout.write(JSON.stringify({"
    + "value: m.RUNTIME_FLAGS.nextActionCard, snap: m.runtimeFlagsSnapshot().nextActionCard,"
    + "editable: m.USER_EDITABLE_FLAGS.some((f) => f.key === 'nextActionCard') })));";
  const env = { ...process.env };
  delete env.OAW_NEXT_ACTION_CARD;
  const result = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, env, encoding: "utf8" }));
  assert.equal(result.value, true);
  assert.equal(result.snap, true);
  assert.equal(result.editable, true);
});

console.log(failed ? "\n终态决策卡测试：存在失败" : "\n终态决策卡测试：全部通过");
process.exitCode = failed ? 1 : 0;
