#!/usr/bin/env node
/**
 * 工具按需检索契约测试（ADR 0063 / 方案 2026-12-19-001 §5.1.5）。
 *
 * 覆盖：
 *   1. 白名单边界：tool_search 只在 Work；Chat/Office/Review 不含；OAW_TOOL_SEARCH=0 回退；
 *   2. 越权拒绝：Chat 白名单下搜 write/bash 无命中；scoped.setActiveTools 越权抛 TOOL_SEARCH_ESCALATION；
 *   3. 检索命中：中文（地图 图层）、英文名（screenshot）、精确名（map_read 第一）；
 *   4. 策略重置不丢（M1/M2 回归）：加载 map_read 后域激活重算仍保留；恢复会话首轮不把全量带进正式集合；
 *   5. 开关回退与源码接线锚点。
 *
 * 运行：node scripts/工具检索契约测试.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  createScopedExtensionApi,
  createToolSearchBridge,
  computeActiveToolsAfterPolicy,
  replayActiveToolsFromBranch,
  TOOL_SEARCH_ESCALATION,
} from "../server/工具检索.mjs";
import { AGENT_TOOL_DOMAINS, toolPolicyForMode, resolveActiveAgentTools } from "../server/task.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
}

function makeFakeTools() {
  return [
    { name: "read", description: "Read a file from the workspace", parameters: {} },
    { name: "write", description: "Write content to a file in the workspace", parameters: {} },
    { name: "bash", description: "Execute a shell command in the terminal", parameters: {} },
    { name: "map_read", description: "读取地图项目状态与图层清单", parameters: {} },
    { name: "map_draft_layer", description: "生成地图草稿图层，不落正式库", parameters: {} },
    { name: "map_edit", description: "修改地图正式图层样式（需审批）", parameters: {} },
    { name: "browser_screenshot", description: "对当前浏览器页面截图", parameters: {} },
    { name: "chart_write", description: "写入图表工作台配置", parameters: {} },
    { name: "tool_search", description: "Search for deferred tools and load the matches", parameters: {} },
  ];
}

function makeFakePi(tools, initialActive = ["tool_search"]) {
  let active = [...initialActive];
  const registered = new Map();
  const appended = [];
  return {
    pi: {
      getAllTools: () => tools.map((tool) => ({ ...tool })),
      getActiveTools: () => [...active],
      setActiveTools: (names) => { active = [...new Set(names)]; },
      registerTool: (tool) => { registered.set(tool.name, tool); },
      appendEntry: (customType, data) => { appended.push({ type: "custom", customType, data }); return `entry-${appended.length}`; },
    },
    getActive: () => [...active],
    registered,
    appended,
  };
}

console.log("▶ 1. 白名单边界");

await test("tool_search 仅在 Work 白名单；Chat/Office/Review 不含", () => {
  assert.ok(toolPolicyForMode("agent").tools.includes("tool_search"), "Work 应包含 tool_search");
  for (const mode of ["chat", "office", "review"]) {
    assert.ok(!toolPolicyForMode(mode).tools.includes("tool_search"), `${mode} 不应包含 tool_search`);
  }
  // tool_search 不在任何域 → 自动进核心常驻组（23→24，仍 <=25）
  const domainTools = new Set(Object.values(AGENT_TOOL_DOMAINS).flat());
  assert.ok(!domainTools.has("tool_search"), "tool_search 不应登记进 AGENT_TOOL_DOMAINS");
  const plain = resolveActiveAgentTools({ mode: "agent", text: "你好" });
  assert.ok(plain.includes("tool_search"), "普通问答的核心常驻组应包含 tool_search");
  const policy = toolPolicyForMode("agent");
  const core = policy.tools.filter((name) => !domainTools.has(name));
  assert.ok(core.length <= 25, `核心常驻组应 <=25，实际 ${core.length}`);
});

await test("OAW_TOOL_SEARCH=0 时 Work 白名单也不含 tool_search（子进程）", () => {
  const script = "import('./server/task.mjs').then((m) => process.stdout.write(JSON.stringify({"
    + "agent: m.toolPolicyForMode('agent').tools.includes('tool_search'),"
    + "chat: m.toolPolicyForMode('chat').tools.includes('tool_search') })));";
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    env: { ...process.env, OAW_TOOL_SEARCH: "0" },
    encoding: "utf8",
  });
  const result = JSON.parse(stdout);
  assert.equal(result.agent, false, "开关关闭后 Work 不应包含 tool_search");
  assert.equal(result.chat, false);
});

console.log("▶ 2. 越权拒绝");

await test("Chat 白名单（强制暴露 tool_search）下搜 write/bash 无命中", async () => {
  const tools = makeFakeTools();
  const allowed = new Set(["tool_search", ...toolPolicyForMode("chat").tools]);
  const fake = makeFakePi(tools);
  const loadedEvents = [];
  const bridge = createToolSearchBridge({ getAllowedTools: () => allowed, onLoaded: (payload) => loadedEvents.push(payload) });
  bridge(fake.pi);
  const searchTool = fake.registered.get("tool_search");
  assert.ok(searchTool, "扩展应注册 tool_search");
  for (const query of ["write", "bash"]) {
    const result = await searchTool.execute("call-1", { query });
    assert.deepEqual(result.details.loaded, [], `Chat 白名单不应搜出 ${query}`);
    assert.match(result.content[0].text, /No matching tools found\./, "越权工具应无命中");
  }
  assert.equal(fake.getActive().includes("write"), false, "write 不得被激活");
  assert.equal(fake.getActive().includes("bash"), false, "bash 不得被激活");
  assert.equal(loadedEvents.length, 2, "每次调用都应回调 onLoaded（loaded 为空）");
  assert.deepEqual(loadedEvents[0].loaded, []);
});

await test("scoped.setActiveTools 越权名称抛 TOOL_SEARCH_ESCALATION", () => {
  const fake = makeFakePi(makeFakeTools(), ["tool_search", "read"]);
  const allowed = new Set(["tool_search", "read"]);
  const scoped = createScopedExtensionApi(fake.pi, { getAllowedTools: () => allowed });
  assert.throws(() => scoped.setActiveTools(["tool_search", "read", "write"]), new RegExp(TOOL_SEARCH_ESCALATION));
  // 已在 active 中的名称不视为越权（用于收缩/保持）
  assert.doesNotThrow(() => scoped.setActiveTools(["read"]));
  assert.deepEqual(fake.getActive(), ["read"]);
});

console.log("▶ 3. 检索命中");

await test("中文（地图 图层）、英文名（screenshot）、精确名（map_read 第一）可加载并触发 onLoaded", async () => {
  const tools = makeFakeTools();
  const workTools = toolPolicyForMode("agent").tools;
  const allowed = new Set(workTools);
  const makeSearcher = () => {
    const fake = makeFakePi(tools, ["tool_search", "read"]);
    const loadedEvents = [];
    const bridge = createToolSearchBridge({ getAllowedTools: () => allowed, onLoaded: (payload) => loadedEvents.push(payload) });
    bridge(fake.pi);
    return { fake, loadedEvents, searchTool: fake.registered.get("tool_search") };
  };

  // 中文查询（每次用独立实例，避免前一次加载影响候选集）
  {
    const { fake, loadedEvents, searchTool } = makeSearcher();
    const cn = await searchTool.execute("c1", { query: "地图 图层" });
    for (const name of ["map_read", "map_draft_layer", "map_edit"]) {
      assert.ok(cn.details.loaded.includes(name), `中文检索应命中 ${name}，实际 ${cn.details.loaded.join(",")}`);
      assert.ok(fake.getActive().includes(name), `${name} 应被激活`);
    }
    assert.equal(loadedEvents[0].query, "地图 图层");
    assert.ok(Array.isArray(loadedEvents[0].loaded) && loadedEvents[0].loaded.length > 0);
  }

  // 英文名
  {
    const { searchTool } = makeSearcher();
    const en = await searchTool.execute("c2", { query: "screenshot" });
    assert.deepEqual(en.details.loaded.slice(0, 1), ["browser_screenshot"], "英文名应命中 browser_screenshot");
  }

  // 精确名优先 + 已加载不重复
  {
    const { searchTool } = makeSearcher();
    const exact = await searchTool.execute("c3", { query: "map_read" });
    assert.equal(exact.details.loaded[0], "map_read", "精确名应排第一");
    const again = await searchTool.execute("c4", { query: "map_read" });
    assert.deepEqual(again.details.loaded, [], "已加载工具不应重复返回");
  }
});

await test("非白名单工具（chart_write 不在 Chat 白名单）不会被检索到", async () => {
  const tools = makeFakeTools();
  const allowed = new Set(["tool_search", ...toolPolicyForMode("chat").tools]);
  const fake = makeFakePi(tools);
  const bridge = createToolSearchBridge({ getAllowedTools: () => allowed });
  bridge(fake.pi);
  const result = await fake.registered.get("tool_search").execute("x", { query: "chart_write" });
  assert.deepEqual(result.details.loaded, []);
});

await test("检索加载结果写入会话自定义条目，供跨进程恢复重放", async () => {
  const tools = makeFakeTools();
  const allowed = new Set(toolPolicyForMode("agent").tools);
  const fake = makeFakePi(tools);
  const bridge = createToolSearchBridge({ getAllowedTools: () => allowed });
  bridge(fake.pi);
  const result = await fake.registered.get("tool_search").execute("p1", { query: "screenshot" });
  assert.deepEqual(result.details.loaded.slice(0, 1), ["browser_screenshot"]);
  const custom = fake.appended.find((entry) => entry.customType === "oaw_tool_search_loaded");
  assert.ok(custom, "应写入 oaw_tool_search_loaded 自定义条目");
  assert.deepEqual(custom.data.loaded, ["browser_screenshot"]);
  // 模拟跨进程恢复：系统消息只有 Run 起点声明集（不含 browser_screenshot），自定义条目补回已加载工具
  const branch = [
    { type: "message", message: { role: "system", toolsAdded: ["read", "tool_search"].map((name) => ({ name })) } },
    custom,
  ];
  const restored = replayActiveToolsFromBranch(branch);
  assert.ok(restored.includes("browser_screenshot"), "恢复集应包含上次检索加载的工具");
  assert.ok(restored.includes("tool_search"));
});

console.log("▶ 4. 策略重置不丢（M1/M2 回归）");

await test("加载 map_read 后域激活重算仍保留；切到 chat 丢弃", () => {
  const workPolicy = toolPolicyForMode("agent").tools;
  const corePlusMap = resolveActiveAgentTools({ mode: "agent", text: "看看地图图层" });
  const activeAfterLoad = [...new Set([...corePlusMap, "map_read", "map_edit"])];
  // 下一轮意图只命中核心 + 浏览器域，previousTools 不含 map_read（模拟 tool_search 加载的工具不在 activatedAgentTools）
  const nextTools = resolveActiveAgentTools({ mode: "agent", text: "打开网页" });
  assert.ok(!nextTools.includes("map_read"), "前提：nextTools 不含 map_read");
  const merged = computeActiveToolsAfterPolicy({
    nextTools,
    baseActive: activeAfterLoad,
    allowedTools: workPolicy,
    sameMode: true,
  });
  assert.ok(merged.includes("map_read"), "策略重算后 map_read 不应被抹掉");
  assert.ok(merged.includes("map_edit"), "策略重算后 map_edit 不应被抹掉");
  // 模式切换：不合并旧模式工具
  const switched = computeActiveToolsAfterPolicy({
    nextTools: toolPolicyForMode("chat").tools,
    baseActive: activeAfterLoad,
    allowedTools: toolPolicyForMode("chat").tools,
    sameMode: false,
  });
  assert.ok(!switched.includes("map_read"), "切到 chat 后不应保留 map_read");
});

await test("恢复会话首轮：restoredActiveTools 来自 transcript，不把创建期全量 80 个带进正式集合", () => {
  const workPolicy = toolPolicyForMode("agent").tools;
  // 模拟上一会话 transcript：先全量声明，再收缩到核心 + 地图域 + tool_search 加载的 map_edit
  const previousActive = [...new Set([
    ...resolveActiveAgentTools({ mode: "agent", text: "看看地图" }),
    "map_edit",
  ])];
  const branch = [
    { type: "message", message: { role: "system", toolsAdded: workPolicy.map((name) => ({ name })) } },
    { type: "message", message: { role: "system", toolsRemoved: workPolicy.filter((name) => !previousActive.includes(name)).map((name) => ({ name })) } },
  ];
  const restored = replayActiveToolsFromBranch(branch);
  assert.deepEqual([...restored].sort(), [...previousActive].sort(), "重放应还原上次声明的激活集");
  // 模拟创建期全量激活污染（session.getActiveToolNames() 为全量）
  const pollutedActive = [...workPolicy];
  const firstApplyBase = restored; // 首次应用以 restored 为基线，而不是 pollutedActive
  const nextTools = resolveActiveAgentTools({ mode: "agent", text: "你好" });
  const merged = computeActiveToolsAfterPolicy({
    nextTools,
    baseActive: firstApplyBase,
    allowedTools: workPolicy,
    sameMode: true,
  });
  assert.ok(merged.length < pollutedActive.length, "首次策略应用结果不应等于全量");
  assert.ok(merged.includes("map_edit"), "上次检索加载的 map_edit 应保留");
  assert.ok(!merged.includes("browser_open"), "未激活域不应被带回");
  assert.equal(replayActiveToolsFromBranch([]).length, 0, "新建会话空分支 → []");
});

console.log("▶ 5. 源码接线锚点与开关回退");

await test("agent.mjs 接线：扩展工厂、恢复集重放、策略保留与开关条件", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(source, /createToolSearchBridge\(\{/, "应使用白名单过滤桥接");
  assert.match(source, /RUNTIME_FLAGS\.toolSearch \? \[createToolSearchBridge\(\{/, "开关关闭时不注册 tool_search 扩展工厂");
  assert.match(source, /extensionFactories:\s*\[/, "应通过 extensionFactories 注册内部扩展工厂");
  assert.match(source, /replayActiveToolsFromBranch\(sessionManager\?\.getBranch\?\.\(\) \|\| \[\]\)/, "恢复会话从 transcript 重放激活集");
  assert.match(source, /computeActiveToolsAfterPolicy\(\{/, "策略重算应调用纯函数保留已加载工具");
  assert.match(source, /emitChannelSafe\(entry, "tool_search_loaded"/, "检索加载应发 tool_search_loaded");
  assert.match(source, /entry\.policyAppliedOnce = true;/, "初始模式状态应用后应标记 policyAppliedOnce");
  assert.match(source, /工具按需检索（tool_search）/, "Work 系统提示应包含 tool_search 指引");
});

await test("运行开关与事件登记存在", () => {
  const flags = fs.readFileSync(path.join(ROOT, "server", "运行开关.mjs"), "utf8");
  assert.match(flags, /toolSearch:\s*readFlagDefault\("OAW_TOOL_SEARCH",\s*true\)/);
  const registry = fs.readFileSync(path.join(ROOT, "server", "事件注册表.mjs"), "utf8");
  assert.match(registry, /type:\s*"tool_search_loaded"/);
  const metadata = fs.readFileSync(path.join(ROOT, "server", "工具元数据.mjs"), "utf8");
  assert.match(metadata, /meta\("tool_search"/);
});

await test("真实 DefaultResourceLoader 能加载桥接扩展并注册 tool_search（无扩展错误）", async () => {
  const fsMod = await import("node:fs");
  const os = await import("node:os");
  const pathMod = await import("node:path");
  const { DefaultResourceLoader } = await import("../server/Pi运行时管理.mjs");
  const tmp = fsMod.mkdtempSync(pathMod.join(os.tmpdir(), "oaw-ts-loader-"));
  const ws = pathMod.join(tmp, "ws");
  const agentDir = pathMod.join(tmp, "agent");
  fsMod.mkdirSync(ws, { recursive: true });
  fsMod.mkdirSync(agentDir, { recursive: true });
  const loader = new DefaultResourceLoader({
    cwd: ws,
    agentDir,
    noSkills: true,
    extensionFactories: [createToolSearchBridge({ getAllowedTools: () => new Set(toolPolicyForMode("agent").tools) })],
  });
  await loader.reload();
  const extensions = loader.getExtensions();
  assert.equal(extensions.errors?.length || 0, 0, `扩展加载错误：${JSON.stringify(extensions.errors || [])}`);
  const tools = extensions.extensions.flatMap((ext) => [...(ext.tools?.keys?.() || [])]);
  assert.ok(tools.includes("tool_search"), `真实加载器应注册 tool_search，实际：${tools.join(",")}`);
});

console.log(failed ? "\n工具检索契约测试：存在失败" : "\n工具检索契约测试：全部通过");
process.exitCode = failed ? 1 : 0;
