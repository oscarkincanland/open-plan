#!/usr/bin/env node
/**
 * 批量追问测试（2026-11-24-005，方案 docs/plans/2026-11-24-005 §8）
 *
 * 守护：
 *   1) 服务端归一化：单问退化、批量、空、超限、重复 id（全部**拒绝不截断**）；
 *   2) 答案组装：跳过 = 缺键；多选 = 数组（与既有 values 序列化对齐）；
 *   3) 长度预算：`执行句柄.mjs:626` 的 2000 字硬截断被主动接管并注明；
 *   4) 前端分页纯函数：第 n/N 题、按钮文案、旧回放兼容、首帧空题；
 *   5) 源码契约：agent 三处回填 question、InteractionCard 分流、开关进单一管道。
 *
 * 为什么打纯函数而不是工具行为：`ask_user.execute` 在 AgentManager._create() 闭包内不可
 * import，启动需真实 Pi runtime；仓库无 DOM 环境。纯函数是唯一能真执行逻辑的断言面。
 *
 * 用法：node scripts/问答批次测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ASK_BATCH_MAX,
  ASK_BATCH_CODES,
  normalizeAskItems,
  buildBatchValues,
  batchSummary,
  fitAnswerBudget,
  describeWarnings,
} from "../server/问答批次.mjs";
import {
  interactionQuestions,
  pageLabel,
  pageActionLabel,
  batchDraftValues,
  batchSummary as clientBatchSummary,
  hasAnyBatchAnswer,
  normalizeInteraction,
} from "../client/src/components/交互/交互模型.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
};

// ─────────────────────────── 服务端归一化 ───────────────────────────
test("T1 批量 3 题：全部保留、无告警、不阻断", () => {
  const result = normalizeAskItems({ questions: [
    { id: "a", question: "A?" }, { id: "b", question: "B?" }, { id: "c", question: "C?" },
  ] });
  assert.equal(result.blocked, false);
  assert.equal(result.questions.length, 3);
  assert.deepEqual(result.questions.map((q) => q.id), ["a", "b", "c"]);
});

test("T2 questions 与 question 同时传：以 questions 为准（单问折叠为首题）", () => {
  const result = normalizeAskItems({ question: "单问?", questions: [
    { id: "x", question: "X?" }, { id: "y", question: "Y?" },
  ] });
  assert.equal(result.blocked, false);
  assert.equal(result.questions.length, 2);
  assert.equal(result.questions[0].question, "X?");
});

test("T3 全空：返回 EMPTY 且不阻断创建交互（可读文本由调用方拼）", () => {
  const result = normalizeAskItems({});
  assert.equal(result.blocked, true);
  assert.equal(result.questions.length, 0);
  assert.equal(result.warnings[0].code, ASK_BATCH_CODES.EMPTY);
  assert.match(describeWarnings(result.warnings), /至少提供一个问题/);
});

test("T4 超过上限：拒绝而不截断（被丢掉的可能是阻塞项）", () => {
  const six = Array.from({ length: 6 }, (_, i) => ({ id: `q${i}`, question: `Q${i}?` }));
  const result = normalizeAskItems({ questions: six });
  assert.equal(result.blocked, true);
  assert.equal(result.questions.length, 0);
  assert.equal(result.warnings[0].code, ASK_BATCH_CODES.TOO_MANY);
  assert.equal(result.warnings[0].detail.max, ASK_BATCH_MAX);
  assert.match(describeWarnings(result.warnings), new RegExp(`最多问 ${ASK_BATCH_MAX} 题`));
});

test("T5 重复 id：拒绝而不自动改名（回传 id 必须与模型写的一致）", () => {
  const result = normalizeAskItems({ questions: [
    { id: "dup", question: "A?" }, { id: "dup", question: "B?" },
  ] });
  assert.equal(result.blocked, true);
  assert.equal(result.warnings[0].code, ASK_BATCH_CODES.DUP_ID);
  assert.deepEqual(result.warnings[0].detail.ids, ["dup"]);
});

test("T5b questions 与 fields 同时传：忽略 fields 并告警（防双层 UI）", () => {
  const result = normalizeAskItems({
    questions: [{ id: "a", question: "A?" }, { id: "b", question: "B?" }],
    fields: [{ id: "f1", label: "F1", type: "text" }],
  });
  assert.equal(result.blocked, false);
  assert.equal(result.questions.length, 2);
  assert.ok(result.warnings.some((w) => w.code === ASK_BATCH_CODES.FIELDS_IGNORED));
});

test("T5c 批量开关关闭：多题返回 BATCH_DISABLED，单题仍可用", () => {
  const multi = normalizeAskItems({
    questions: [{ id: "a", question: "A?" }, { id: "b", question: "B?" }],
  }, { batchEnabled: false });
  assert.equal(multi.blocked, true);
  assert.equal(multi.warnings[0].code, ASK_BATCH_CODES.BATCH_DISABLED);
  const single = normalizeAskItems({ question: "只有一个?" }, { batchEnabled: false });
  assert.equal(single.blocked, false);
  assert.equal(single.questions.length, 1);
});

// ─────────────────────────── 答案组装 ───────────────────────────
test("T6 跳过 = 缺键（不产生空值），可据此算出题数", () => {
  const questions = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const values = buildBatchValues(questions, { a: { selected: ["1"] }, c: { selected: ["3"] } });
  assert.deepEqual(values, { a: "1", c: "3" });
  assert.equal(Object.prototype.hasOwnProperty.call(values, "b"), false);
});

test("T7 batchSummary 统计 3 题中 2 题已答", () => {
  const questions = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const values = buildBatchValues(questions, { a: { selected: ["1"] }, c: { selected: ["3"] } });
  assert.deepEqual(batchSummary(questions, values), { total: 3, answered: 2, skipped: 1, unansweredIds: ["b"] });
});

test("T9 多选产出数组，能被既有 values 序列化（「、」连接）正确渲染", () => {
  const questions = [{ id: "m", multiSelect: true }];
  const values = buildBatchValues(questions, { m: { selected: ["x", "y"] } });
  assert.deepEqual(values, { m: ["x", "y"] });
  // 与 server/index.mjs:5203-5208 完全相同的表达式
  const answerText = Object.entries(values)
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join("、") : value ?? ""}`)
    .join("\n");
  assert.equal(answerText, "m: x、y");
});

test("T9b 单选自定义文本覆盖选项；多选自定义文本补充选项", () => {
  const single = buildBatchValues([{ id: "s" }], { s: { selected: ["opt"], custom: "自定义" } });
  assert.equal(single.s, "自定义");
  const multi = buildBatchValues([{ id: "m", multiSelect: true }], { m: { selected: ["opt"], custom: "追加" } });
  assert.deepEqual(multi.m, ["opt", "追加"]);
});

// ─────────────────────────── 长度预算 ───────────────────────────
test("T8 超出 2000 字：按题均分截断且注明，长度不越界", () => {
  const long = "答".repeat(3000);
  const questions = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const values = { a: long, b: long, c: long };
  // 传入规范序列化文本（与 index.mjs:5203-5208 同一表达式），模拟真实调用链。
  const serialized = Object.entries(values)
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join("、") : value ?? ""}`)
    .join("\n");
  const fitted = fitAnswerBudget(serialized, values, questions);
  assert.equal(fitted.truncated, true);
  assert.ok(fitted.text.length <= 2000, `长度 ${fitted.text.length} 应 ≤2000`);
  assert.deepEqual(fitted.truncatedIds, ["a", "b", "c"]);
  assert.match(fitted.text, /答案过长已截断/);
});

test("T8c 入参文本偏短但 values 超长：仍按 values 判定并截断（不静默放过）", () => {
  const long = "答".repeat(3000);
  const questions = [{ id: "a" }, { id: "b" }];
  const fitted = fitAnswerBudget("a: 短", { a: long, b: long }, questions);
  assert.equal(fitted.truncated, true);
  assert.ok(fitted.text.length <= 2000);
});

test("T8b 未超限：原样返回、不标记截断", () => {
  const fitted = fitAnswerBudget("a: 1\nb: 2", { a: "1", b: "2" }, [{ id: "a" }, { id: "b" }]);
  assert.equal(fitted.truncated, false);
  assert.equal(fitted.text, "a: 1\nb: 2");
});

// ─────────────────────────── 前端分页纯函数 ───────────────────────────
test("F1 分页标签用「题」不用「个」（与 Dock 的跨交互「第 n/m 个」区分）", () => {
  assert.equal(pageLabel(0, 3), "第 1/3 题");
  assert.equal(pageLabel(2, 3), "第 3/3 题");
  assert.equal(pageLabel(5, 3), "第 3/3 题"); // 越界夹取
});

test("F2 按钮文案：非最后一题「下一个」，最后一题「提交全部」", () => {
  assert.equal(pageActionLabel(0, 3), "下一个");
  assert.equal(pageActionLabel(1, 3), "下一个");
  assert.equal(pageActionLabel(2, 3), "提交全部");
  assert.equal(pageActionLabel(0, 1), "提交全部");
});

test("F3 旧回放：只有 question 时合成单元素数组（历史会话不崩）", () => {
  const questions = interactionQuestions({ question: "老的单个问题?" });
  assert.equal(questions.length, 1);
  assert.equal(questions[0].question, "老的单个问题?");
  assert.equal(questions[0].multiSelect, false);
});

test("F4 首帧空题：interaction_open 不带 payload 时返回空数组（卡片显示加载态）", () => {
  assert.equal(interactionQuestions({}).length, 0);
  assert.equal(interactionQuestions({ question: "" }).length, 0);
});

test("F5 前端 values 组装跳过 = 缺键，与后端同构", () => {
  const questions = [{ id: "a" }, { id: "b" }, { id: "c", multiSelect: true }];
  const values = batchDraftValues(questions, {
    a: { selected: ["1"] },
    b: { selected: [] },
    c: { selected: ["x", "y"] },
  });
  assert.deepEqual(values, { a: "1", c: ["x", "y"] });
  assert.deepEqual(clientBatchSummary(questions, values), { total: 3, answered: 2, skipped: 1 });
});

test("F6 全空草稿：hasAnyBatchAnswer=false（走整卡跳过，不提交空 values）", () => {
  const questions = [{ id: "a" }, { id: "b" }];
  assert.equal(hasAnyBatchAnswer(questions, {}), false);
  assert.equal(hasAnyBatchAnswer(questions, { a: { selected: [], custom: "" } }), false);
  assert.equal(hasAnyBatchAnswer(questions, { a: { selected: ["1"] } }), true);
});

test("F7 normalizeInteraction 带出 questions，回执按题数结算", () => {
  const questions = [{ id: "a", question: "A?" }, { id: "b", question: "B?" }];
  const item = normalizeInteraction({ interactionId: "i1", kind: "clarify", payload: { questions, question: "A?" } });
  assert.equal(item.questions.length, 2);
  assert.equal(interactionQuestions(item).length, 2);
});

// ─────────────────────────── 源码契约（辅助，不作主证据） ───────────────────────────
test("S1 agent.mjs：三处 question 回填都指向首题（不再读 params.question）", () => {
  const agent = read("server/agent.mjs");
  const start = agent.indexOf('name: "ask_user"');
  assert.ok(start > 0, "缺少 ask_user 工具");
  // 窗口需覆盖到 askPayload（工具定义到它约 12KB）。
  const body = agent.slice(start, start + 16000);
  assert.match(body, /const askPayload = \{/, "窗口未覆盖 askPayload，断言无效");
  assert.equal(/params\.question/.test(body), false, "ask_user 内不应再直接读 params.question");
  assert.match(body, /question: String\(primary\.question \|\| ""\)/, "createInteraction/persistPendingAsk 需回填首题");
  assert.match(body, /question: primary\.question,/, "askPayload 必须回填 question（事件 schema required）");
  assert.match(body, /normalizeAskItems\(params, \{ batchEnabled: RUNTIME_FLAGS\.askBatch \}\)/);
});

test("S2 运行开关：askBatch 进单一管道 + 设置页白名单 + 快照", () => {
  const flags = read("server/运行开关.mjs");
  assert.match(flags, /askBatch: readFlagDefault\("OAW_ASK_BATCH", true\)/, "默认应按 2026-11-19 决策打开");
  assert.match(flags, /key: "askBatch", env: "OAW_ASK_BATCH"/, "缺设置页白名单条目");
  assert.match(flags, /askBatch: RUNTIME_FLAGS\.askBatch/, "缺快照出口");
});

test("S3 事件注册表：ask_user 声明 questions 且 required 仍含 question", () => {
  const registry = read("server/事件注册表.mjs");
  const line = registry.split("\n").find((item) => item.includes('type: "ask_user"')) || "";
  assert.match(line, /required: \["askId", "question"\]/, "required 不得删掉 question");
  assert.match(line, /questions: "array"/, "应声明 questions 类型");
});

test("S4 InteractionCard：多题走分页器、单题走原路（回归保护）", () => {
  const card = read("client/src/components/交互/InteractionCard.jsx");
  assert.match(card, /const isBatch = questions\.length > 1;/, "缺少分流判定");
  assert.match(card, /\) : isBatch \? \(/, "缺少分页器分支");
  assert.match(card, /<问题分页器/, "未接入问题分页器");
  assert.match(card, /!isApproval && !isBatch && \(/, "批量时不应渲染旧操作条（避免双提交）");
});

test("S5 分页器：键盘翻页不抢输入框光标", () => {
  const pager = read("client/src/components/交互/问题分页器.jsx");
  assert.match(pager, /tag === "input" \|\| tag === "textarea" \|\| tag === "select"/, "焦点在输入控件时必须让出方向键");
  assert.match(pager, /isComposing/, "IME 组字期间 Enter 不得提交");
});

test("S6 路由：批次答案走 values 通道且做长度预算（answer 旧路径不变）", () => {
  const index = read("server/index.mjs");
  assert.match(index, /fromValues && batchQuestions\.length > 1/, "缺批次长度预算闸门");
  assert.match(index, /fitAnswerBudget\(answerText, values, batchQuestions\)/);
});

process.exit(failed);
