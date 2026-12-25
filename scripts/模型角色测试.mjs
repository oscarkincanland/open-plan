#!/usr/bin/env node
/**
 * 模型角色分层测试（ADR 0065 / 方案 2026-12-19-001 §5.5.1 / R20）。
 *
 * 覆盖：默认全部跟随主模型；回退链（显式 → 角色 → 主模型）；模型标识校验；
 * 不存在模型拒绝；配置读写不回显密钥；modelRoles 开关关闭时忽略角色配置；
 * 子代理/记忆抽取真实接线与用量 actorKind（源码锚点）。
 *
 * 运行：node scripts/模型角色测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-model-roles-"));
process.env.OAW_MODEL_ROLES_FILE = path.join(tmp, "model-roles.json");

const {
  MODEL_ROLE_KEYS,
  readModelRoleConfig,
  saveModelRoleConfig,
  publicModelRoleConfig,
  resolveRoleModel,
  findModelByKey,
  listConfiguredModelKeys,
} = await import("../server/模型角色.mjs");

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
}

console.log("▶ 默认配置与读写");

test("默认全部跟随主模型（三个角色 model=null，无密钥字段）", () => {
  const config = readModelRoleConfig();
  for (const role of MODEL_ROLE_KEYS) assert.equal(config.roles[role].model, null, `${role} 默认应为 null`);
  const pub = publicModelRoleConfig(config);
  assert.deepEqual(Object.keys(pub.roles).sort(), [...MODEL_ROLE_KEYS].sort());
  assert.equal(pub.defaults.subagent, "follow-main");
  assert.ok(!/key|token|secret|password/i.test(JSON.stringify(pub)), "对外投影不得含凭据字段");
});

test("保存角色模型并回读；未知角色/非法格式/不存在模型均拒绝", () => {
  const saved = saveModelRoleConfig({
    roles: {
      subagent: { model: "deepseek/deepseek-chat" },
      advisor: { model: "openai/gpt-4.1" },
      memory: { model: null },
    },
  });
  assert.equal(saved.ok, true, saved.error);
  const config = readModelRoleConfig();
  assert.equal(config.roles.subagent.model, "deepseek/deepseek-chat");
  assert.equal(config.roles.advisor.model, "openai/gpt-4.1");
  assert.equal(config.roles.memory.model, null);

  const unknown = saveModelRoleConfig({ roles: { main: { model: "a/b" } } });
  assert.equal(unknown.ok, false, "未知角色应拒绝");

  const invalid = saveModelRoleConfig({ roles: { subagent: { model: "bad model id" } } });
  assert.equal(invalid.ok, false, "非法模型标识应拒绝");

  const missingSlash = saveModelRoleConfig({ roles: { subagent: { model: "onlyid" } } });
  assert.equal(missingSlash.ok, false, "缺少 provider/model 斜线应拒绝");

  const notAvailable = saveModelRoleConfig({ roles: { subagent: { model: "ghost/not-exist" } } }, { availableModels: ["deepseek/deepseek-chat"] });
  assert.equal(notAvailable.ok, false, "不存在模型应拒绝");
  assert.match(notAvailable.error, /不存在或未启用/);

  const clear = saveModelRoleConfig({ roles: { subagent: { model: null } } });
  assert.equal(clear.ok, true);
  assert.equal(readModelRoleConfig().roles.subagent.model, null, "null 应清空为跟随主模型");
  // 恢复供后续用例
  saveModelRoleConfig({ roles: { subagent: { model: "deepseek/deepseek-chat" } } });
});

console.log("▶ 回退链 resolveRoleModel");

test("显式 → 角色配置 → 主模型 → none", () => {
  const config = { roles: { subagent: { model: "deepseek/deepseek-chat" }, advisor: { model: null }, memory: { model: "qwen/qwen-plus" } } };
  assert.deepEqual(
    resolveRoleModel("subagent", { explicit: "openai/gpt-4.1", config, mainModel: "main/model", enabled: true }),
    { modelKey: "openai/gpt-4.1", source: "explicit" },
  );
  assert.deepEqual(
    resolveRoleModel("subagent", { config, mainModel: "main/model", enabled: true }),
    { modelKey: "deepseek/deepseek-chat", source: "role" },
  );
  assert.deepEqual(
    resolveRoleModel("advisor", { config, mainModel: "main/model", enabled: true }),
    { modelKey: "main/model", source: "main" },
  );
  assert.deepEqual(
    resolveRoleModel("memory", { config, mainModel: "main/model", enabled: true }),
    { modelKey: "qwen/qwen-plus", source: "role" },
  );
  assert.deepEqual(resolveRoleModel("advisor", { config, mainModel: null, enabled: true }), { modelKey: null, source: "none" });
});

test("modelRoles 开关关闭时忽略角色配置，回退主模型", () => {
  const config = { roles: { subagent: { model: "deepseek/deepseek-chat" } } };
  assert.deepEqual(
    resolveRoleModel("subagent", { config, mainModel: "main/model", enabled: false }),
    { modelKey: "main/model", source: "main" },
  );
});

test("顾问未配置时不回退主模型（返回 none，避免未选模型也外发）", () => {
  const config = { roles: { advisor: { model: null } } };
  assert.deepEqual(resolveRoleModel("advisor", { config, enabled: true }), { modelKey: null, source: "none" });
});

test("findModelByKey 按 provider/model 找模型对象；listConfiguredModelKeys 汇总可用模型", () => {
  const runtime = { getModel: (provider, id) => (provider === "deepseek" && id === "deepseek-chat" ? { provider, id } : null) };
  assert.deepEqual(findModelByKey("deepseek/deepseek-chat", runtime, []), { provider: "deepseek", id: "deepseek-chat" });
  assert.equal(findModelByKey("missing/model", runtime, []), null);
  assert.equal(findModelByKey("bad", runtime, []), null);
  const stored = [{ provider: "qwen", id: "qwen-plus", enabled: true }];
  assert.equal(findModelByKey("qwen/qwen-plus", runtime, stored).id, "qwen-plus");
  const keys = listConfiguredModelKeys({
    modelsConfig: { providers: { deepseek: { enabled: true, models: [{ id: "deepseek-chat" }, { id: "off", enabled: false }] } } },
    modelsStore: { qwen: { models: [{ id: "qwen-plus" }] } },
  });
  assert.ok(keys.includes("deepseek/deepseek-chat"));
  assert.ok(keys.includes("qwen/qwen-plus"));
  assert.ok(!keys.includes("deepseek/off"));
});

console.log("▶ 接线与开关");

test("agent.mjs 真实接线：子代理模型解析、记忆抽取角色、用量 actorKind=memory/advisor", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(source, /resolveSubagentModelSelection\(\{ preferredModel, entry, modelRuntime \}\)/, "子会话创建应按角色解析模型");
  assert.match(source, /model: childModelSelection\.model \|\| entry\?\.session\?\.model \|\| initialModel/, "子会话应使用解析后的模型");
  assert.match(source, /preferredModel: expertAgent\?\.model \|\| params\?\.model \|\| ""/, "专家 Agent 的 model 应传入子代理 runner");
  assert.match(source, /resolveRoleModel\("memory", \{ config: readModelRoleConfig\(\), mainModel: mainSpec \}\)/, "记忆抽取应读取 memory 角色");
  assert.match(source, /actorKind: "memory"/, "记忆抽取用量应记 actorKind=memory");
  assert.match(source, /createAdvisorExtension\(\{/, "主会话应注册顾问扩展");
  const advisor = fs.readFileSync(path.join(ROOT, "server", "顾问.mjs"), "utf8");
  assert.match(advisor, /actorKind: "advisor"/, "顾问用量应记 actorKind=advisor");
});

test("运行开关 modelRoles 默认开；OAW_MODEL_ROLES=0 可关；runtimeFlagsSnapshot 暴露该键", () => {
  const script = "import('./server/运行开关.mjs').then((m) => process.stdout.write(JSON.stringify({"
    + "roles: m.RUNTIME_FLAGS.modelRoles, snap: m.runtimeFlagsSnapshot().modelRoles,"
    + "editable: m.USER_EDITABLE_FLAGS.some((f) => f.key === 'modelRoles') })));";
  const on = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, env: { ...process.env, OAW_MODEL_ROLES: "" }, encoding: "utf8" }));
  assert.equal(on.roles, true);
  assert.equal(on.snap, true);
  assert.equal(on.editable, true);
  const off = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, env: { ...process.env, OAW_MODEL_ROLES: "0" }, encoding: "utf8" }));
  assert.equal(off.roles, false);
});

test("设置接口路由存在且校验可用模型", () => {
  const index = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
  assert.match(index, /app\.get\("\/api\/model-roles"/);
  assert.match(index, /app\.post\("\/api\/model-roles"/);
  assert.match(index, /saveModelRoleConfig\(req\.body \|\| \{\}, \{ availableModels: availableRoleModelKeys\(\) \}\)/);
  const api = fs.readFileSync(path.join(ROOT, "client", "src", "api.js"), "utf8");
  assert.match(api, /modelRolesGet/);
  assert.match(api, /modelRolesSave/);
});

console.log(failed ? "\n模型角色测试：存在失败" : "\n模型角色测试：全部通过");
process.exitCode = failed ? 1 : 0;
