#!/usr/bin/env node
/**
 * 批次四回归测试（F-V-3、F-VI-2、F-VI-3）。
 *
 * 覆盖：
 *   - 4×6000 字含尾标完整汇总/按 childId 取回；超预算均分预算并明确标注；
 *   - 子代理核验异常 → unverified、部分失败统计、乱序完成顺序稳定；
 *   - TeamService 续跑注入上轮结果、队友崩溃释放任务（行为用例在 团队编排器测试）；
 *   - 技能显式优先 + workspace>project>user + usage 排序去重；
 *   - 同名技能跨作用域目录不误跳过；显式缺失给出 missing + 相近建议；
 *   - skills_read 读取失败回退、依赖预检 unknown 非阻塞、pip freeze 异步非阻塞；
 *   - API/前端工作区参数接线。
 *
 * 用法：node scripts/批次四回归测试.mjs
 * 退出码：0 = 全部通过，1 = 存在失败。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SUBAGENT_ROLES,
  orchestrateSubagents,
  summarizeResults,
  buildSubagentResultIndex,
  findSubagentResult,
  paginateSubagentResult,
  SUBAGENT_SUMMARY_BUDGET,
  SUBAGENT_RESULT_PAGE_MAX_BYTES,
} from "../server/子代理编排器.mjs";
import { normalizePreferredSkillNames, sortSkillsForPrompt } from "../server/技能排序.mjs";
import { selectWritingSkills } from "../server/写作技能筛选.mjs";
import { selectSkillsForDomain } from "../server/上下文分域.mjs";
import { listSkillCatalog, clearSkillCatalogCache } from "../server/技能目录.mjs";
import { applyExplicitSkillReferences, preferredSkillNamesFromResolved } from "../server/技能引用.mjs";
import { readSkillFile, formatSkillUnknownDepsNotice } from "../server/技能读取.mjs";
import { buildSkillCatalog } from "../server/Skill注入.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-batch4-"));
let failed = 0;
const test = (name, fn) => Promise.resolve().then(fn).then(
  () => console.log(`  ✓ ${name}`),
  (error) => { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); },
);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

console.log("\n▶ F-V-3：完整成果与结构化摘要");
await test("4×6000 汉字汇总在预算内输出紧凑索引，resultOf 分页逐字取回", () => {
  const results = Array.from({ length: 4 }, (_, index) => {
    const tail = `<<B4-TAIL-${index + 1}>>`;
    return {
      childId: `subagent_b4_${index + 1}`,
      task: `任务${index + 1}`,
      text: `结果${index + 1}`.padEnd(6000 - tail.length, "甲") + tail,
      isError: false,
      status: "completed",
      verify: { verdict: "pass" },
    };
  });
  const text = summarizeResults(results);
  assert.ok(Buffer.byteLength(text, "utf8") <= SUBAGENT_SUMMARY_BUDGET, "紧凑索引必须在 12KB 预算内");
  assert.match(text, /成功 4\/4，失败 0\/4/);
  for (let index = 1; index <= 4; index += 1) {
    assert.ok(text.includes(`childId=subagent_b4_${index}`), `第 ${index} 份结果的 childId 必须在索引中`);
    assert.ok(text.includes("状态=completed"), "状态必须在紧凑索引中");
  }
  assert.match(text, /offset: 0, limit: 4000/);
  const store = buildSubagentResultIndex(results);
  for (let index = 1; index <= 4; index += 1) {
    const item = findSubagentResult(store, `subagent_b4_${index}`);
    assert.equal(item.text.length, 6000);
    let offset = 0;
    let rebuilt = "";
    while (offset !== null) {
      const page = paginateSubagentResult(item, { offset });
      assert.ok(Buffer.byteLength(page.text, "utf8") <= SUBAGENT_RESULT_PAGE_MAX_BYTES, "单页不得超过 16KB 外置阈值");
      rebuilt += page.body;
      offset = page.nextOffset;
    }
    assert.equal(rebuilt, item.text, "分页拼接必须逐字一致且保留尾标");
  }
  assert.equal(findSubagentResult(store, "SUBAGENT_B4_2").text.length, 6000, "childId 取回不区分大小写");
});

await test("超预算保留全部 childId/状态与失败统计；UTF-8 分页安全", () => {
  const text = summarizeResults([
    { childId: "a", text: "甲".repeat(800), isError: false, status: "completed", verify: { verdict: "pass" } },
    { childId: "b", text: "乙".repeat(800), isError: false, status: "completed", verify: { verdict: "unverified" } },
    { childId: "c", text: "丙".repeat(800), isError: true, status: "failed" },
    { childId: "d", text: "丁".repeat(800), isError: true, status: "failed" },
  ], { maxBytes: 1000 });
  assert.match(text, /成功 2\/4，失败 2\/4/);
  for (const id of ["a", "b", "c", "d"]) assert.match(text, new RegExp(`childId=${id}`));
  assert.match(text, /核验=未核验/);
  assert.match(text, /resultOf/);
  const emojiText = "开头😀🚀" + "汉字".repeat(1500) + "尾部🎯";
  let offset = 0;
  let joined = "";
  while (offset !== null) {
    const page = paginateSubagentResult({ childId: "utf8", text: emojiText }, { offset, limit: 9999, maxBytes: 1024 });
    assert.ok(Buffer.byteLength(page.text, "utf8") <= 1024);
    assert.ok(!page.body.includes("\uFFFD"), "UTF-8 分页不得出现替换字符");
    joined += page.body;
    offset = page.nextOffset;
  }
  assert.equal(joined, emojiText);
});

await test("乱序完成仍按派发顺序汇总；部分失败 partialFailure/isError 正确", async () => {
  const result = await orchestrateSubagents({
    tasks: ["甲任务", "乙任务", "丙任务"],
    role: "scout",
    roleSpec: SUBAGENT_ROLES.scout,
    toolKey: "b4_order",
    emit: () => {},
    runTask: async (task, ctx) => {
      await new Promise((resolve) => setTimeout(resolve, task === "甲任务" ? 25 : task === "乙任务" ? 10 : 0));
      return { text: `${task}完成`, isError: task === "乙任务", childId: ctx.childId };
    },
  });
  assert.deepEqual(result.results.map((item) => item.task), ["甲任务", "乙任务", "丙任务"]);
  assert.equal(result.successCount, 2);
  assert.equal(result.failedCount, 1);
  assert.equal(result.partialFailure, true);
  assert.equal(result.isError, true);
  assert.match(result.text, /成功 2\/3，失败 1\/3/);
});

await test("verifier 异常 → unverified，worker 结果保留且关账 completed", async () => {
  const verified = [];
  const closed = [];
  const result = await orchestrateSubagents({
    tasks: ["写结论"],
    role: "worker",
    roleSpec: SUBAGENT_ROLES.worker,
    toolKey: "b4_verify_error",
    verify: true,
    emit: (type, data) => {
      if (type === "subagent_verified") verified.push(data.verdict);
      if (type === "subagent_closed") closed.push(data.finalStatus);
    },
    runTask: async (task, ctx) => {
      if (ctx.roleOverride === "verifier") throw new Error("核验会话崩溃");
      return { text: "worker 结果完整保留", isError: false, childId: ctx.childId };
    },
  });
  assert.equal(result.results[0].verify.verdict, "unverified");
  assert.match(result.text, /worker 结果完整保留/);
  assert.match(result.text, /未核验/);
  assert.deepEqual(verified, ["unverified"]);
  assert.deepEqual(closed, ["completed"]);
  assert.equal(result.isError, false);
});

console.log("\n▶ F-VI-2：技能显式优先与作用域去重");
await test("15 个用户级技能 + 1 个工作区技能，workspace 技能排首位且不被 limit 裁掉", () => {
  const userSkills = Array.from({ length: 15 }, (_, index) => ({
    name: `a-doc-${String(index).padStart(2, "0")}`,
    description: "文档写作与报告排版",
    sourceScope: "user",
  }));
  const workspaceSkill = { name: "z-交通规划写作", description: "交通规划专项写作", sourceScope: "workspace" };
  const picked = selectWritingSkills([...userSkills, workspaceSkill], { limit: 12, usage: {} });
  assert.equal(picked.skills[0].name, "z-交通规划写作");
  assert.ok(picked.skills.some((item) => item.name === "z-交通规划写作"));
});

await test("显式点名优先：即使不命中写作/领域关键词也不被筛掉，且排首位", () => {
  const skills = [
    { name: "doc-common", description: "文档写作", sourceScope: "user" },
    { name: "special-tool", description: "通用工程计算器", sourceScope: "user" },
  ];
  const document = selectWritingSkills(skills, { limit: 1, preferred: ["special-tool"] });
  assert.equal(document.skills[0].name, "special-tool");
  const domain = selectSkillsForDomain(skills, "document", { limit: 1, minHit: 1, preferred: ["special-tool"] });
  assert.equal(domain.skills[0].name, "special-tool");
  const catalog = buildSkillCatalog({ skills, preferred: ["special-tool"], budgetBytes: 64 * 1024 });
  assert.ok(catalog.text.indexOf("special-tool") < catalog.text.indexOf("doc-common"), "目录注入也应显式优先");
});

await test("同名/别名归一、scope 优先、usage 排序且去重", () => {
  assert.deepEqual(normalizePreferredSkillNames(["PPT", { name: "ppt" }, { target: "Docx" }, ""]), ["ppt", "docx"]);
  const sorted = sortSkillsForPrompt([
    { name: "dup", sourceScope: "user" },
    { name: "dup", sourceScope: "workspace" },
    { name: "frequent", sourceScope: "project" },
    { name: "cold", sourceScope: "project" },
  ], { usage: { frequent: 9, cold: 1 }, preferred: ["cold"] });
  assert.deepEqual(sorted.map((item) => `${item.name}:${item.sourceScope}`), ["cold:project", "dup:workspace", "frequent:project"]);
});

await test("同名技能跨作用域：目录名与 frontmatter.name 冲突不误跳过无关技能", () => {
  clearSkillCatalogCache();
  const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
  const project = fs.mkdtempSync(path.join(tmp, "project-"));
  const user = fs.mkdtempSync(path.join(tmp, "user-"));
  const writeSkill = (root, dir, name, description = "") => {
    const target = path.join(root, ".claude", "skills", dir);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n`, "utf8");
  };
  writeSkill(workspace, "foo", "bar", "工作区高优先级技能");
  writeSkill(project, "bar", "baz", "项目级无关技能");
  const items = listSkillCatalog({ workspace, projectDir: project, userProfile: user, agentDir: "" });
  const names = items.map((item) => item.name);
  assert.ok(names.includes("bar"));
  assert.ok(names.includes("baz"), "低优先级目录名 bar 不能被高优先级 frontmatter.name=bar 提前跳过");
  assert.equal(items.find((item) => item.name === "bar")?.sourceScope, "workspace");
  clearSkillCatalogCache();
});

console.log("\n▶ F-VI-3：显式缺失、读取失败与依赖未知状态");
await test("显式 #技能[不存在] 标 missing 并附相近建议；命中技能标 resolved", () => {
  const catalog = [
    { name: "ppt-master", aliases: ["ppt"], path: "skills/ppt-master/SKILL.md", sourceScope: "project", source: "project.claude" },
    { name: "docx", aliases: [], path: "skills/docx/SKILL.md", sourceScope: "project", source: "project.claude" },
  ];
  const refs = [
    { id: "r1", kind: "skill", target: "ppt制作" },
    { id: "r2", kind: "skill", target: "ppt" },
  ];
  const result = applyExplicitSkillReferences(refs, { catalog });
  assert.equal(result.missing.length, 1);
  assert.equal(refs[0].status, "missing");
  assert.match(refs[0].message, /未找到技能/);
  assert.ok(Array.isArray(refs[0].suggestions) && refs[0].suggestions.includes("ppt-master"));
  assert.equal(refs[1].status, "resolved");
  assert.equal(refs[1].metadata.name, "ppt-master");
  assert.deepEqual(preferredSkillNamesFromResolved(result.resolved), ["ppt-master"]);
});

await test("skills_read 读取失败返回可读错误（不抛 ENOENT）", () => {
  const missing = readSkillFile({ name: "gone", path: path.join(tmp, "not-exist", "SKILL.md") });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /读取 Skill「gone」失败/);
  assert.ok(missing.code);
  const empty = readSkillFile({ name: "empty", path: "" });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, "SKILL_PATH_MISSING");
});

await test("依赖预检异常 → unknown 提示，不阻断正文、不伪装 ready", () => {
  const notice = formatSkillUnknownDepsNotice("probe boom");
  assert.match(notice, /status="unknown"/);
  assert.match(notice, /probe boom/);
  assert.match(notice, /不阻断/);
  assert.doesNotMatch(notice, /status="ready"/);
});

await test("pip freeze 已改异步（无 execFileSync 阻塞）", () => {
  const src = read("server/技能安装.mjs");
  assert.match(src, /import \{ spawn, execFile \} from "node:child_process"/);
  assert.match(src, /await execFileAsync\(pythonPath, \["-m", "pip", "freeze"\]/);
  assert.match(src, /await pipFreezeLines\(pythonPathUsed\)/);
  assert.doesNotMatch(src, /execFileSync\(pythonPath, \["-m", "pip", "freeze"\]/);
});

console.log("\n▶ 接线守护（API / 前端 / agent）");
await test("GET /api/skills 读取并校验 workspace；前端三处透传 workspace", () => {
  const index = read("server/index.mjs");
  assert.match(index, /app\.get\("\/api\/skills", \(req, res\) => \{/);
  assert.match(index, /req\.query\?\.workspace/);
  assert.match(index, /return res\.status\(409\)\.json\(\{ error: "unknown workspace", workspace: requested \}\)/);
  assert.match(read("client/src/api.js"), /listSkills = \(workspace = ""\)/);
  assert.match(read("client/src/components/SkillsManager.jsx"), /listSkills\(workspace\)/);
  const chatPanel = read("client/src/components/ChatPanel.jsx");
  assert.match(chatPanel, /\/api\/skills\$\{requestWorkspace \? `\?workspace=\$\{encodeURIComponent\(requestWorkspace\)\}` : ""\}/);
  assert.match(chatPanel, /skillCatalogRequestSeqRef/);
  assert.match(chatPanel, /\[composerUnified, unifiedComposer\.menu\?\.group, workspace\]/);
});

await test("agent 接线：显式引用解析、读取回退、unknown 依赖、显式优先目录、resultOf 完整取回", () => {
  const agent = read("server/agent.mjs");
  assert.match(agent, /applyExplicitSkillReferences\(entry\.references/);
  assert.match(agent, /preferredSkillNamesFromResolved\(explicitSkills\.resolved\)/);
  assert.match(agent, /readSkillFile\(skill\)/);
  assert.match(agent, /formatSkillUnknownDepsNotice\(depsReason\)/);
  assert.match(agent, /depsStatus = "unknown"/);
  assert.match(agent, /clearSkillCatalogCache\(\)/);
  assert.match(agent, /selectSkillsForDomain\(catalogSkills, contextDomain, \{ usage: catalogUsage, preferred: preferredSkills \}\)/);
  assert.match(agent, /buildSubagentResultIndex\(/);
  assert.match(agent, /findSubagentResult\(entry\?\.subagentResults, resultOf\)/);
  assert.match(agent, /resultOf: Type\.Optional/);
  assert.match(agent, /offset: Type\.Optional\(Type\.Number/);
  assert.match(agent, /limit: Type\.Optional\(Type\.Number/);
  assert.match(agent, /paginateSubagentResult\(stored, \{ offset: rawOffset, limit: rawLimit \}\)/);
  assert.match(agent, /storeSubagentResults/);
});

console.log(failed ? "\n批次四回归测试：存在失败" : "\n批次四回归测试：全部通过");
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
