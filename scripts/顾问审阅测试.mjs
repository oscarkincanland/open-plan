#!/usr/bin/env node
/**
 * 跨模型顾问审阅测试（ADR 0064 / 方案 2026-12-19-001 §5.2.1 / R20）。
 *
 * 覆盖：节点判定纯函数（开关/模型/上限/重复节点）；写入类工具判定（元数据驱动）；
 * 消息组装与超限截断（纯文本、不含图片）；响应解析容错；
 * 扩展行为：写前拦截同 Run 注入、连续失败卡住、终稿前有异议修正一次、未启用零调用、
 * 超时/失败不阻塞、usage 记 actorKind=advisor；事件登记与默认关闭开关。
 *
 * 运行：node scripts/顾问审阅测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  ADVISOR_MAX_PER_RUN,
  createAdvisorRunState,
  shouldConsultAdvisor,
  isMutatingAdvisorTool,
  buildAdvisorMessages,
  parseAdvisorResponse,
  formatAdvisorAdvice,
  createAdvisorExtension,
} from "../server/顾问.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
}

console.log("▶ 1. 节点判定与工具判定（纯函数）");

await test("未启用 / 未选模型 / 超上限 / 同节点重复 均短路", () => {
  const state = createAdvisorRunState();
  assert.deepEqual(shouldConsultAdvisor({ node: "pre_write", enabled: false, modelKey: "a/b", state }), { ok: false, reason: "disabled" });
  assert.deepEqual(shouldConsultAdvisor({ node: "pre_write", enabled: true, modelKey: "", state }), { ok: false, reason: "no_model" });
  assert.equal(shouldConsultAdvisor({ node: "bad", enabled: true, modelKey: "a/b", state }).reason, "invalid_node");
  assert.equal(shouldConsultAdvisor({ node: "pre_write", enabled: true, modelKey: "a/b", state }).ok, true);
  state.consulted.pre_write = true;
  assert.equal(shouldConsultAdvisor({ node: "pre_write", enabled: true, modelKey: "a/b", state }).reason, "duplicate_node");
  state.count = ADVISOR_MAX_PER_RUN;
  assert.equal(shouldConsultAdvisor({ node: "final", enabled: true, modelKey: "a/b", state }).reason, "limit");
});

await test("写入类工具按工具元数据判定，不硬编码清单", () => {
  for (const name of ["write", "edit", "officecli", "bash", "map_edit", "map_fixate_layer", "canvas_delete", "chart_write"]) {
    assert.equal(isMutatingAdvisorTool(name), true, `${name} 应视为写入类`);
  }
  for (const name of ["read", "grep", "find", "ls", "ask_user", "todo", "memory_update", "team_spawn", "run_subagent", "tool_search", "browser_open", "web_search"]) {
    assert.equal(isMutatingAdvisorTool(name), false, `${name} 不应触发写前顾问`);
  }
});

console.log("▶ 2. 消息组装与解析");

await test("buildAdvisorMessages 含目标/节点/摘要/产物/上次建议，超限截断并标注 omitted", () => {
  const long = "x".repeat(9000);
  const messages = buildAdvisorMessages({
    node: "final",
    trigger: "final",
    goal: "整理可研报告第 3 章",
    transcriptDigest: long,
    artifacts: ["已生成 交付/可研.docx"],
    prevAdvice: ["上次建议：核对数据"],
  });
  assert.match(messages.system, /JSON/);
  assert.match(messages.prompt, /终稿前审阅/);
  assert.match(messages.prompt, /整理可研报告第 3 章/);
  assert.match(messages.prompt, /已生成 交付\/可研.docx/);
  assert.match(messages.prompt, /上次建议：核对数据/);
  assert.match(messages.prompt, /中间已省略/);
  assert.equal(messages.omitted, true);
  assert.ok(messages.prompt.length < long.length, "超限摘要应被截断");
  const short = buildAdvisorMessages({ node: "pre_write", trigger: "write", goal: "g", transcriptDigest: "短摘要" });
  assert.equal(short.omitted, false);
});

await test("parseAdvisorResponse 容错 fenced JSON / 裸 JSON / 非 JSON 文本", () => {
  const fenced = parseAdvisorResponse('```json\n{"verdict":"revise","summary":"缺数据","advice":"补充第 3 章数据来源"}\n```');
  assert.equal(fenced.verdict, "revise");
  assert.equal(fenced.advice, "补充第 3 章数据来源");
  const bare = parseAdvisorResponse('{"verdict":"ok","summary":"无问题","advice":""}');
  assert.equal(bare.verdict, "ok");
  assert.equal(bare.advice, "");
  const plain = parseAdvisorResponse("建议先核对 OD 数据记录数");
  assert.equal(plain.verdict, "ok");
  assert.match(plain.advice, /OD 数据/);
  const empty = parseAdvisorResponse("");
  assert.deepEqual(empty, { verdict: "ok", summary: "", advice: "" });
});

console.log("▶ 3. 扩展行为（同 Run 拦截）");

const LONG_ADVICE = `请先核对数据记录数并补充来源说明。${"核对第 3 章表格与附录数据一致性。".repeat(8)}`;

function setup({ enabled = true, modelKey = "adv/model", completeText = null, entryOverrides = {} } = {}) {
  const handlers = {};
  const pi = { on: (type, fn) => { handlers[type] = fn; } };
  const events = [];
  const usage = [];
  const calls = [];
  const entry = {
    activeRunId: "run_adv",
    runToolCount: 1,
    runSubstantiveToolCount: 1,
    turnCount: 2,
    advisorState: createAdvisorRunState(),
    ...entryOverrides,
  };
  const state = entry.advisorState;
  const factory = createAdvisorExtension({
    getEntry: () => entry,
    getState: () => state,
    isEnabled: () => enabled,
    getModelKey: () => modelKey,
    resolveModel: (key) => ({ provider: key.split("/")[0], id: key.split("/")[1] }),
    completeText: completeText || (async (args) => {
      calls.push(args);
      return {
        text: JSON.stringify({ verdict: "revise", summary: "有风险", advice: LONG_ADVICE }),
        response: { usage: { input: 120, output: 30, total: 150 } },
      };
    }),
    recordUsage: (input) => usage.push(input),
    emitEvent: (type, data) => events.push({ type, data }),
    buildContext: () => ({ goal: "目标", transcriptDigest: "user: 帮我整理报告\nassistant: 已读取数据", artifacts: [] }),
  });
  factory(pi);
  return { handlers, events, usage, calls, entry, state };
}

await test("未启用或未选模型：所有节点零外部调用", async () => {
  for (const options of [{ enabled: false }, { modelKey: "" }]) {
    const { handlers, calls, events } = setup(options);
    await handlers.tool_call({ toolName: "write", input: {} }, {});
    await handlers.tool_result({ toolName: "write", content: [{ type: "text", text: "ok" }], isError: false }, {});
    await handlers.agent_before_settle({ entries: [] }, {});
    assert.equal(calls.length, 0, "未启用/未选模型不得发起外部调用");
    assert.equal(events.length, 0);
  }
});

await test("写前拦截：tool_call 触发顾问，tool_result 把建议附到工具结果（同 Run 生效）", async () => {
  const { handlers, calls, events, usage, state } = setup();
  await handlers.tool_call({ toolName: "write", input: { path: "a.md" } }, {});
  assert.equal(calls.length, 1, "写入类工具前应调用顾问一次");
  assert.equal(calls[0].maxTokens, 1024);
  assert.equal(calls[0].timeoutMs, 60000);
  assert.equal(events[0].type, "advisor_started");
  assert.equal(events[1].type, "advisor_advice");
  assert.equal(events[1].data.verdict, "revise");
  assert.ok(events[1].data.length > 0);
  assert.ok(events[1].data.length > events[1].data.summary.length, "advisor_advice 事件只存长度与摘要");
  assert.ok(events[1].data.summary.length <= 121, `摘要应截断，实际 ${events[1].data.summary.length}`);
  assert.ok(!JSON.stringify(events[1].data).includes(LONG_ADVICE), "advisor_advice 事件不得存建议全文");
  assert.equal(usage.length, 1);
  assert.equal(usage[0].actorKind, "advisor");
  assert.equal(usage[0].querySource, "advisor_review");
  assert.equal(usage[0].provider, "adv");
  assert.equal(usage[0].model, "model");
  assert.ok(state.pendingAdvice.includes("顾问建议"));
  const result = await handlers.tool_result({ toolName: "write", content: [{ type: "text", text: "written" }], isError: false }, {});
  assert.ok(Array.isArray(result.content));
  assert.match(result.content[result.content.length - 1].text, /顾问建议/);
  assert.ok(result.content[result.content.length - 1].text.includes(LONG_ADVICE), "工具结果应附带顾问建议正文");
  assert.equal(state.pendingAdvice, "", "建议消费一次后清空");
  assert.equal(state.mutated, true);
  // 同一 Run 同一节点不重复咨询
  await handlers.tool_call({ toolName: "edit", input: {} }, {});
  assert.equal(calls.length, 1, "同一节点不应重复咨询");
});

await test("连续失败达 FAILURE_LIMIT 触发 stuck 节点；每 Run 上限 2 次", async () => {
  const { handlers, calls, events, state } = setup();
  // 先消耗 pre_write（1 次）
  await handlers.tool_call({ toolName: "write", input: {} }, {});
  state.pendingAdvice = "";
  assert.equal(calls.length, 1);
  for (let i = 1; i <= 3; i += 1) {
    const result = await handlers.tool_result({ toolName: "bash", content: [{ type: "text", text: "err" }], isError: true }, {});
    if (i < 3) assert.equal(calls.length, 1, `第 ${i} 次失败未达阈值不触发`);
    else {
      assert.equal(calls.length, 2, "第 3 次连续失败应触发 stuck 顾问");
      assert.ok(result && result.content.some((block) => String(block.text || "").includes("顾问建议")));
    }
  }
  assert.equal(events.filter((e) => e.type === "advisor_started").length, 2);
  // 第 3 次咨询被每 Run 上限拦截（final 节点）
  const settle = await handlers.agent_before_settle({ entries: [] }, {});
  assert.equal(settle, undefined, "超过每 Run 上限不应再调用");
  assert.equal(calls.length, 2);
});

await test("终稿前：有异议且本 Run 未修正 → 返回 custom_message + continue；已修正后不再续跑", async () => {
  const { handlers, calls, state } = setup();
  const first = await handlers.agent_before_settle({ entries: [] }, {});
  assert.equal(calls.length, 1);
  assert.ok(first && first.continue === true, "有异议应要求续跑一次");
  assert.equal(first.entries.length, 1);
  assert.equal(first.entries[0].type, "custom_message");
  assert.equal(first.entries[0].customType, "advisor_advice");
  assert.equal(first.entries[0].display, false);
  assert.match(first.entries[0].content, /顾问建议/);
  assert.equal(state.revised, true);
  // 再次到达：final 节点已咨询过 → 不重复
  const second = await handlers.agent_before_settle({ entries: [] }, {});
  assert.equal(second, undefined);
  assert.equal(calls.length, 1);
});

await test("终稿前无重大异议（verdict=ok）→ 不续跑", async () => {
  const { handlers, calls } = setup({
    completeText: async (args) => {
      calls.push(args);
      return { text: '{"verdict":"ok","summary":"无问题","advice":""}', response: {} };
    },
  });
  const result = await handlers.agent_before_settle({ entries: [] }, {});
  assert.equal(result, undefined);
  assert.equal(calls.length, 1);
});

await test("无实质工作（未写入且无工具调用）时终稿前不咨询", async () => {
  const { handlers, calls } = setup({ entryOverrides: { runToolCount: 0, runSubstantiveToolCount: 0 } });
  const result = await handlers.agent_before_settle({ entries: [] }, {});
  assert.equal(result, undefined);
  assert.equal(calls.length, 0);
});

await test("顾问超时/失败只记 advisor_failed 事件，不阻塞主流程", async () => {
  const { handlers, events, state } = setup({
    completeText: async () => { const error = new Error("timeout"); error.code = "ADVISOR_TIMEOUT"; throw error; },
  });
  await handlers.tool_call({ toolName: "write", input: {} }, {});
  assert.equal(events.some((e) => e.type === "advisor_started"), true);
  const failedEvent = events.find((e) => e.type === "advisor_failed");
  assert.ok(failedEvent, "应记 advisor_failed");
  assert.equal(failedEvent.data.code, "ADVISOR_TIMEOUT");
  assert.equal(state.pendingAdvice, "", "失败不注入建议");
  // 主流程继续：tool_result 正常返回（无建议追加）
  const result = await handlers.tool_result({ toolName: "write", content: [{ type: "text", text: "ok" }], isError: false }, {});
  assert.equal(result, undefined, "无建议时不应改写工具结果");
});

console.log("▶ 4. 事件登记、开关默认值与接线锚点");

await test("真实 DefaultResourceLoader 能加载顾问扩展并挂上三个钩子（无扩展错误）", async () => {
  const fsMod = await import("node:fs");
  const os = await import("node:os");
  const pathMod = await import("node:path");
  const { DefaultResourceLoader } = await import("../server/Pi运行时管理.mjs");
  const tmp = fsMod.mkdtempSync(pathMod.join(os.tmpdir(), "oaw-adv-loader-"));
  const ws = pathMod.join(tmp, "ws");
  const agentDir = pathMod.join(tmp, "agent");
  fsMod.mkdirSync(ws, { recursive: true });
  fsMod.mkdirSync(agentDir, { recursive: true });
  const loader = new DefaultResourceLoader({
    cwd: ws,
    agentDir,
    noSkills: true,
    extensionFactories: [createAdvisorExtension({
      getEntry: () => ({ advisorState: createAdvisorRunState() }),
      getState: () => createAdvisorRunState(),
    })],
  });
  await loader.reload();
  const extensions = loader.getExtensions();
  assert.equal(extensions.errors?.length || 0, 0, `扩展加载错误：${JSON.stringify(extensions.errors || [])}`);
  const handlers = [...(extensions.extensions?.[0]?.handlers?.keys?.() || [])];
  for (const name of ["tool_call", "tool_result", "agent_before_settle"]) {
    assert.ok(handlers.includes(name), `顾问扩展应注册钩子 ${name}，实际：${handlers.join(",")}`);
  }
});

await test("advisor 事件已登记；advisorReview 默认关（ADR 0043 例外）；设置页与扩展接线存在", () => {
  const registry = fs.readFileSync(path.join(ROOT, "server", "事件注册表.mjs"), "utf8");
  for (const type of ["advisor_started", "advisor_advice", "advisor_failed"]) {
    assert.match(registry, new RegExp(`type:\\s*"${type}"`), `${type} 应登记`);
  }
  const script = "import('./server/运行开关.mjs').then((m) => process.stdout.write(JSON.stringify({"
    + "value: m.RUNTIME_FLAGS.advisorReview, snap: m.runtimeFlagsSnapshot().advisorReview,"
    + "editable: m.USER_EDITABLE_FLAGS.some((f) => f.key === 'advisorReview') })));";
  const env = { ...process.env };
  delete env.OAW_ADVISOR_REVIEW;
  const result = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, env, encoding: "utf8" }));
  assert.equal(result.value, false, "顾问开关必须默认关闭");
  assert.equal(result.snap, false);
  assert.equal(result.editable, true);
  const agentSource = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(agentSource, /createAdvisorExtension\(\{/, "agent.mjs 应注册顾问扩展工厂");
  assert.match(agentSource, /writeEvent\("advisor_started"/, "事件发射点应在 agent.mjs");
  assert.match(agentSource, /writeEvent\("advisor_advice"/);
  assert.match(agentSource, /writeEvent\("advisor_failed"/);
  assert.match(agentSource, /entry\.advisorState = createAdvisorRunState\(\)/, "按 Run 重置顾问状态");
  const modelPage = fs.readFileSync(path.join(ROOT, "client", "src", "components", "模型设置页.jsx"), "utf8");
  assert.match(modelPage, /顾问（Beta）/);
  assert.match(modelPage, /完整对话（含工具结果文本）会发给该模型/);
});

console.log(failed ? "\n顾问审阅测试：存在失败" : "\n顾问审阅测试：全部通过");
process.exitCode = failed ? 1 : 0;
