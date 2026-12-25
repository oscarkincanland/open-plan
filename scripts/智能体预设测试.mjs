#!/usr/bin/env node
/**
 * Agent 预设字段扩展测试（方案 2026-12-19-001 §5.2.2 / R20）。
 *
 * 覆盖：复用既有 /api/agents CRUD 与 智能体管理.mjs；tools 限角色白名单子集；
 * model 必须是存在模型或 null；越权工具/不存在模型拒绝；内置专家不可删；
 * 派发接线（agent.mjs 子代理 preferredModel 与 profile.model）；开关 agentPresets 默认开。
 *
 * 运行：node scripts/智能体预设测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-agent-presets-"));
process.env.OAW_AGENTS_FILE = path.join(tmp, "agents.json");

const { createAgent, updateAgent, deleteAgent, listAgents, resolveDispatchAgent } = await import("../server/智能体管理.mjs");

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
}

const AVAILABLE = ["deepseek/deepseek-chat", "qwen/qwen-plus"];

console.log("▶ 1. CRUD 字段校验（复用既有 /api/agents）");

test("创建自定义 Agent：默认 tools=[]、model=null、defaultWorkspace=null", () => {
  const result = createAgent({ name: "测试预设", prompt: "你是测试助手", role: "reviewer" }, { availableModels: AVAILABLE });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.agent.tools, []);
  assert.equal(result.agent.model, null);
  assert.equal(result.agent.defaultWorkspace, null);
});

test("tools 限角色白名单：reviewer 允许只读工具；写入工具越权拒绝", () => {
  const ok = createAgent({ name: "只读预设", prompt: "只读", role: "reviewer", tools: ["read", "grep", "read"] }, { availableModels: AVAILABLE });
  assert.equal(ok.ok, true, ok.error);
  assert.deepEqual(ok.agent.tools, ["read", "grep"], "tools 应去重");
  const bad = createAgent({ name: "越权预设", prompt: "越权", role: "reviewer", tools: ["read", "write"] }, { availableModels: AVAILABLE });
  assert.equal(bad.ok, false, "reviewer 不得配置 write");
  assert.match(bad.error, /超出角色 reviewer 白名单/);
  const worker = createAgent({ name: "执行预设", prompt: "执行", role: "worker", tools: ["read", "write", "officecli"] }, { availableModels: AVAILABLE });
  assert.equal(worker.ok, true, worker.error);
  const workerBad = createAgent({ name: "执行越权", prompt: "执行", role: "worker", tools: ["bash"] }, { availableModels: AVAILABLE });
  assert.equal(workerBad.ok, false, "worker 白名单不含 bash");
});

test("model 校验：合法存在模型通过；格式错误/不存在模型拒绝；null 表示跟随角色/主模型", () => {
  const ok = createAgent({ name: "指定模型", prompt: "模型", role: "reviewer", model: "deepseek/deepseek-chat" }, { availableModels: AVAILABLE });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.agent.model, "deepseek/deepseek-chat");
  const badFormat = createAgent({ name: "坏模型", prompt: "模型", role: "reviewer", model: "bad id" }, { availableModels: AVAILABLE });
  assert.equal(badFormat.ok, false);
  const noSlash = createAgent({ name: "无斜线", prompt: "模型", role: "reviewer", model: "deepseek-chat" }, { availableModels: AVAILABLE });
  assert.equal(noSlash.ok, false);
  const missing = createAgent({ name: "不存在", prompt: "模型", role: "reviewer", model: "ghost/model" }, { availableModels: AVAILABLE });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /不存在或未启用/);
  const cleared = createAgent({ name: "跟随", prompt: "模型", role: "reviewer", model: null }, { availableModels: AVAILABLE });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.agent.model, null);
});

test("更新保留未提交字段；内置专家不可删；派发解析返回 tools/model", () => {
  const created = createAgent({ name: "可更新预设", prompt: "初始", role: "reviewer", tools: ["read"], model: "qwen/qwen-plus" }, { availableModels: AVAILABLE });
  assert.equal(created.ok, true);
  const updated = updateAgent(created.agent.id, { description: "新简介" }, { availableModels: AVAILABLE });
  assert.equal(updated.ok, true, updated.error);
  assert.deepEqual(updated.agent.tools, ["read"], "未提交 tools 应保留");
  assert.equal(updated.agent.model, "qwen/qwen-plus", "未提交 model 应保留");
  const badUpdate = updateAgent(created.agent.id, { tools: ["write"] }, { availableModels: AVAILABLE });
  assert.equal(badUpdate.ok, false);
  const builtinDelete = deleteAgent("agent-gongwen");
  assert.equal(builtinDelete.ok, false);
  const resolved = resolveDispatchAgent(created.agent.id);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.agent.model, "qwen/qwen-plus");
  assert.deepEqual(resolved.agent.tools, ["read"]);
  assert.ok(listAgents().some((item) => item.id === created.agent.id));
});

console.log("▶ 2. 派发接线、开关与界面");

test("agent.mjs 派发按 model 解析模型并冻结 profile.model；index 路由传入可用模型", () => {
  const agent = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(agent, /preferredModel: expertAgent\?\.model \|\| params\?\.model \|\| ""/, "专家 model 应作为 preferredModel 传入 runner");
  assert.match(agent, /const childModelSelection = resolveSubagentModelSelection\(\{ preferredModel, entry, modelRuntime \}\)/, "子会话按 preferredModel 解析");
  assert.match(agent, /model: childModelSelection\.model \|\| entry\?\.session\?\.model \|\| initialModel/, "解析结果真正传给子会话");
  assert.match(agent, /const frozenModelKey = resolveSubagentModelSelection\(\{[\s\S]{0,200}?preferredModel: expertAgent\?\.model/, "profile.model 应写解析结果");
  const index = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
  assert.match(index, /createAgent\(req\.body \|\| \{\}, \{ availableModels: availableRoleModelKeys\(\) \}\)/, "POST /api/agents 应校验模型");
  assert.match(index, /updateAgent\(req\.params\.id, req\.body \|\| \{\}, \{ availableModels: availableRoleModelKeys\(\) \}\)/, "PATCH /api/agents 应校验模型");
  const ui = fs.readFileSync(path.join(ROOT, "client", "src", "components", "AgentMarket.jsx"), "utf8");
  assert.match(ui, /ROLE_TOOL_OPTIONS/, "界面应按角色白名单提示可选工具");
  assert.match(ui, /模型：跟随子代理角色 \/ 主模型/, "界面应提供模型下拉（留空跟随）");
});

test("运行开关 agentPresets 默认开启且可回退", () => {
  const script = "import('./server/运行开关.mjs').then((m) => process.stdout.write(JSON.stringify({"
    + "value: m.RUNTIME_FLAGS.agentPresets, snap: m.runtimeFlagsSnapshot().agentPresets,"
    + "editable: m.USER_EDITABLE_FLAGS.some((f) => f.key === 'agentPresets') })));";
  const env = { ...process.env };
  delete env.OAW_AGENT_PRESETS;
  const result = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, env, encoding: "utf8" }));
  assert.equal(result.value, true);
  assert.equal(result.snap, true);
  assert.equal(result.editable, true);
});

console.log(failed ? "\n智能体预设测试：存在失败" : "\n智能体预设测试：全部通过");
process.exitCode = failed ? 1 : 0;
