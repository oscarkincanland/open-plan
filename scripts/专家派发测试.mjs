#!/usr/bin/env node
/**
 * 专家 Agent 派发回归（2026-12-07，方案 2026-12-07-006 §4.4）
 *
 * 覆盖：
 *   1. 内置专家角色与可派发清单；
 *   2. id/名称/包含匹配与歧义报错；
 *   3. 目录渲染、专家提示、技能/记忆摘要（只读、有界）；
 *   4. 数据/可视化专家获得图表工具，只读专家不获得；
 *   5. run_subagent 接线与能力计划声明（源码契约）。
 *
 * 用法: node scripts/专家派发测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_AGENTS,
  DISPATCH_ROLES,
  listDispatchAgents,
  resolveDispatchAgent,
} from "../server/智能体管理.mjs";
import {
  renderExpertCatalog,
  buildExpertPrompt,
  buildMemorySection,
  readMemoryDigest,
  readSkillDigest,
  expertChartTools,
  CHART_EXPERT_TOOLS,
} from "../server/专家派发.mjs";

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

console.log("\n▶ 专家定义与解析");

test("内置四类专家都有派发角色", () => {
  assert.equal(BUILTIN_AGENTS.length, 4);
  const byId = Object.fromEntries(BUILTIN_AGENTS.map((item) => [item.id, item]));
  assert.equal(byId["agent-review"].role, "reviewer");
  assert.equal(byId["agent-gongwen"].role, "worker");
  assert.equal(byId["agent-data"].role, "worker");
  assert.equal(byId["agent-map"].role, "worker");
  for (const item of BUILTIN_AGENTS) {
    assert.ok(DISPATCH_ROLES.includes(item.role), `${item.name} 角色不在派发角色表`);
    assert.equal(item.expert, true);
  }
});

test("可派发清单只含有指令的专家", () => {
  const agents = listDispatchAgents();
  assert.ok(agents.length >= 4);
  for (const item of agents) {
    assert.ok(String(item.prompt || "").trim(), `${item.name} 缺指令`);
    assert.notEqual(item.expert, false);
  }
});

test("id / 完整名称 / 包含匹配都能解析", () => {
  assert.equal(resolveDispatchAgent("agent-data").agent.id, "agent-data");
  assert.equal(resolveDispatchAgent("文本审查助手").agent.id, "agent-review");
  assert.equal(resolveDispatchAgent("数据分析").agent.id, "agent-data");
});

test("找不到与空值给出可读错误，不猜一个", () => {
  assert.equal(resolveDispatchAgent("").ok, false);
  const missing = resolveDispatchAgent("不存在的专家名");
  assert.equal(missing.ok, false);
  assert.match(missing.error, /没有找到/);
});

console.log("\n▶ 提示拼装与有界摘要");

test("目录包含四位专家、id、角色与使用规则", () => {
  const catalog = renderExpertCatalog(listDispatchAgents());
  assert.match(catalog, /<available_experts>/);
  for (const name of ["公文报告编制助手", "地图可视化助手", "文本审查助手", "数据分析及可视化助手"]) {
    assert.ok(catalog.includes(name), `目录缺 ${name}`);
  }
  assert.match(catalog, /run_subagent\(\{ agent:/);
});

test("专家提示包含身份、指令、技能与边界声明", () => {
  const agent = BUILTIN_AGENTS.find((item) => item.id === "agent-review");
  const prompt = buildExpertPrompt(agent, { skillDigest: "## 校对\n检查错别字", memoryDigest: "记忆索引" });
  assert.match(prompt, /文本审查助手/);
  assert.match(prompt, /专家指令/);
  assert.match(prompt, /检查错别字/);
  assert.match(prompt, /不写长期记忆/);
});

test("记忆摘要有界；不存在时返回空串", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-expert-"));
  try {
    fs.mkdirSync(path.join(dir, "memory"), { recursive: true });
    fs.writeFileSync(path.join(dir, "memory", "MEMORY.md"), "A".repeat(5000), "utf8");
    const digest = readMemoryDigest(dir, { maxChars: 200 });
    assert.ok(digest.length <= 260, "记忆摘要必须截断");
    assert.match(digest, /索引已截断/);
    assert.equal(readMemoryDigest(path.join(dir, "missing")), "");
    assert.equal(buildMemorySection(""), "");
    assert.match(buildMemorySection("记忆索引"), /只读/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("技能摘要按工作区 .claude/skills 读取，缺失只保留名称", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-skill-"));
  try {
    const skillDir = path.join(dir, ".claude", "skills", "demo-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Demo\n做演示用。", "utf8");
    const digest = readSkillDigest(dir, ["demo-skill", "missing-skill"], { maxChars: 500, perSkillChars: 100 });
    assert.match(digest, /demo-skill/);
    assert.match(digest, /做演示用/);
    assert.match(digest, /missing-skill/);
    assert.match(digest, /未找到 SKILL.md/);
    assert.equal(readSkillDigest(dir, []), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log("\n▶ 工具分级");

test("数据/可视化 worker 获得图表工具；只读专家不获得", () => {
  const dataAgent = BUILTIN_AGENTS.find((item) => item.id === "agent-data");
  assert.deepEqual(expertChartTools(dataAgent, { canWrite: true }), [...CHART_EXPERT_TOOLS]);
  assert.deepEqual(expertChartTools(dataAgent, { canWrite: false }), []);
  const reviewAgent = BUILTIN_AGENTS.find((item) => item.id === "agent-review");
  assert.deepEqual(expertChartTools(reviewAgent, { canWrite: true }), []);
});

console.log("\n▶ 接线（源码契约）");

test("run_subagent 暴露 agent 参数并按专家角色解析", () => {
  const agent = read("server/agent.mjs");
  assert.match(agent, /agent: Type\.Optional\(Type\.String\(/);
  assert.match(agent, /resolveDispatchAgent\(query\)/);
  assert.match(agent, /const role = resolveRole\(expertAgent\?\.role \|\| params\.role, \{ canWrite \}\)/);
  assert.match(agent, /expertTools/);
  assert.match(agent, /agentMeta/);
  // 对抗审查 P0-2：只读 verifier 不能继承 worker 的图表写工具。
  assert.match(agent, /return !effRoleSpec\.readOnly \|\| \/_read\$\/\.test\(tool\.name\);/);
  assert.match(agent, /chart_write: chartWriteTool/);
  assert.match(agent, /resolveChartWorkspace\(params\)/);
  // 真实 Run 验收：专家默认 120s 会被反复掐断，专家路径至少 240s。
  assert.match(agent, /timeoutMs: expertAgent \? Math\.max\(Number\(roleSpec\.timeoutMs\) \|\| 0, 240000\) : 0/);
  // 真实 Run 验收 P0：幂等缓存必须缓存带 content 的工具结果，不能把编排对象直接返回
  //（否则 Pi 的 toolResult 是 []，模型看到“专家空返回”）。
  assert.match(agent, /const buildToolResult = \(orchestration\) => \(\{/);
  assert.match(agent, /content: buildSubagentToolContent\(orchestration\)/);
  assert.match(agent, /subagentDelegationCache\.run\(dedupKey, async \(\) => buildToolResult\(await runOrchestration\(\)\)\)/);
  assert.match(agent, /return buildToolResult\(await runOrchestration\(\)\)/);
});

test("系统提示注入专家目录（仅 Chat/Work）且子代理注入记忆索引", () => {
  const agent = read("server/agent.mjs");
  assert.match(agent, /const expertCatalog = \(\(\) => \{[\s\S]{0,300}\["chat", "agent"\]\.includes/);
  assert.match(agent, /\.\.\.\(expertCatalog \? \[expertCatalog\] : \[\]\)/);
  assert.match(agent, /const childMemorySection = \(\(\) => \{[\s\S]{0,200}buildMemorySection\(readMemoryDigest\(workspace\)\)/);
});

test("能力计划声明 experts，且智能体编辑器支持派发角色", () => {
  assert.match(read("server/task.mjs"), /id: "experts"/);
  assert.match(read("client/src/components/AgentMarket.jsx"), /value=\{editor\.role \|\| "reviewer"\}/);
  assert.match(read("client/src/components/AgentMarket.jsx"), /worker（可写执行，仅 Work）/);
});

test("子代理卡片消费 agentName（专家来源可见）", () => {
  const chat = read("client/src/components/ChatPanel.jsx");
  assert.match(chat, /agentName: data\.agentName \|\| data\.agentId \|\| ""/);
  assert.match(chat, /const agentLabel = String\(b\.agentName \|\| ""\)\.trim\(\)/);
  assert.match(chat, /const expertText = String\(block\.agentName \|\| ""\)\.trim\(\)/);
});

console.log(failed ? "\n✗ 专家派发存在失败用例" : "\n✓ 专家派发全部通过");
process.exit(failed);
