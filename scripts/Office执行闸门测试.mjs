#!/usr/bin/env node
/**
 * Office 执行闸门测试（计划 008 / P0-1、P0-2）。
 * 覆盖：写作路由拦截、只读放行、澄清前置、逃逸阀、非写作路由放行。
 *
 * 用法: node scripts/Office执行闸门测试.mjs
 * 退出码: 0 通过，1 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyToolCall, isDocxGenerationCommand, isReadonlyBash } from "../server/office规范/执行闸门.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const AGENT_SOURCE = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
};

const ctx = (over = {}) => ({
  route: "template",
  officeFormat: true,
  clarificationPending: null,
  mode: "agent",
  ...over,
});
const call = (tool, input = {}, over = {}) => classifyToolCall({ tool, input, context: ctx(over) });

console.log("\n▶ 开关与路由放行（5 例）");
test("开关关闭 → 全部放行", () => {
  assert.equal(call("bash", { command: "node build/build.mjs" }, { officeFormat: false }).blocked, false);
});
test("只读路由 → 放行", () => assert.equal(call("bash", { command: "node build/build.mjs" }, { route: "read" }).blocked, false));
test("编辑路由 → officecli 写放行", () => assert.equal(call("officecli", { args: "set a.docx /body/p[1] --prop bold=true" }, { route: "edit" }).blocked, false));
test("Chat 模式 → 放行", () => assert.equal(call("bash", { command: "node build/build.mjs" }, { mode: "chat" }).blocked, false));
test("Review 模式 → 放行", () => assert.equal(call("bash", { command: "node build/build.mjs" }, { mode: "review" }).blocked, false));

console.log("\n▶ bash 生成拦截（D1 收窄后）");
test("普通 node 构建脚本 → 放行（不再一律当 Office 生成）", () => {
  const r = call("bash", { command: "node build/build.mjs" });
  assert.equal(r.blocked, false);
});
test("python-docx → 拦截", () => assert.equal(call("bash", { command: "python build.py # docx" }).blocked, true));
test("文件名含 ppt 的脚本 → 拦截", () => assert.equal(call("bash", { command: "python build_ppt.py" }).blocked, true));
test("普通 python 数据分析脚本 → 放行", () => assert.equal(call("bash", { command: "python tools/analyze_data.py --input a.csv" }).blocked, false));
test("技能白名单通道：显式技能目录下的 Office 脚本 → 放行", () => {
  const root = "/proj/.claude/skills/ultimate-ppt-master-skill";
  const r = call("bash", { command: `python ${root}/scripts/svg_to_pptx.py` }, { skillExec: { allowed: true, roots: [root] } });
  assert.equal(r.blocked, false);
  assert.equal(r.skillExec, true);
});
test("未显式调用技能时，同名脚本仍按 Office 生成拦截", () => {
  const r = call("bash", { command: "python /proj/.claude/skills/ultimate-ppt-master-skill/scripts/svg_to_pptx.py" });
  assert.equal(r.blocked, true);
});
test("pandoc 转 docx → 拦截", () => assert.equal(call("bash", { command: "pandoc a.md -o a.docx" }).blocked, true));
test("重定向写 docx → 拦截", () => assert.equal(call("bash", { command: "echo x > 报告.docx" }).blocked, true));
test("officecli via bash → 拦截", () => assert.equal(call("bash", { command: "officecli create a.docx --type docx" }).blocked, true));
test("unzip -p 只读 → 放行", () => assert.equal(call("bash", { command: "unzip -p a.docx word/document.xml" }).blocked, false));
test("grep 只读 → 放行", () => assert.equal(call("bash", { command: "grep -n 标题 a.docx" }).blocked, false));
test("node -e 只读检查 → 放行", () => {
  assert.equal(call("bash", { command: "node -e \"const fs=require('fs');console.log(fs.readFileSync('a.docx'))\"" }).blocked, false);
});

console.log("\n▶ officecli 能力层（写作路由放行 + 软引导）与安全层（11 例）");
test("view → 放行", () => assert.equal(call("officecli", { args: "view a.docx text" }).blocked, false));
test("get → 放行", () => assert.equal(call("officecli", { args: "get a.docx /body --depth 2 --json" }).blocked, false));
test("写作路由 create → 放行并带软引导（不再要求管线先产出）", () => {
  const r = call("officecli", { args: "create a.docx --type docx" });
  assert.equal(r.blocked, false);
  assert.ok(r.advisory.includes("editorial_pipeline"));
});
test("写作路由 set → 放行并带软引导", () => {
  const r = call("officecli", { args: "set a.docx /body/p[1] --prop bold=true" });
  assert.equal(r.blocked, false);
  assert.ok(r.advisory.includes("editorial_pipeline"));
});
test("写作路由 add --type markdown → 放行并提示优先走 sourceMarkdown", () => {
  const r = call("officecli", { args: "add a.docx / --type markdown --prop src=a.md" });
  assert.equal(r.blocked, false);
  assert.ok(r.advisory.includes("sourceMarkdown"));
});
test("未知命令按写处理 → 放行并返回可用命令清单", () => {
  const r = call("officecli", { args: "summarize a.docx" });
  assert.equal(r.blocked, false);
  assert.ok(r.advisory.includes("未知子命令") && r.advisory.includes("view/get/query"));
});
test("read 路由 create → 拒绝 OFFICE_READONLY_ONLY", () => {
  const r = call("officecli", { args: "create b.docx --type docx" }, { route: "read" });
  assert.equal(r.blocked, true);
  assert.equal(r.code, "OFFICE_READONLY_ONLY");
});
test("save/close 按写处理：写作路由放行，read 路由 save 仍拒、close 放行", () => {
  assert.equal(call("officecli", { args: "save a.docx" }).blocked, false);
  assert.equal(call("officecli", { args: "close a.docx" }).blocked, false);
  assert.equal(call("officecli", { args: "save a.docx" }, { route: "read" }).blocked, true);
  assert.equal(call("officecli", { args: "close a.docx" }, { route: "read" }).blocked, false);
});
test("read 路由写命令 → 拒绝 OFFICE_READONLY_ONLY", () => {
  const r = call("officecli", { args: "set a.docx /body/p[1] --prop bold=true" }, { route: "read", officeFormat: false });
  assert.equal(r.blocked, true);
  assert.equal(r.code, "OFFICE_READONLY_ONLY");
});
test("安全层：Chat 模式 officecli 写命令仍拒绝", () => {
  const r = call("officecli", { args: "set a.docx /body/p[1] --prop bold=true" }, { mode: "chat" });
  assert.equal(r.blocked, true);
  assert.equal(r.code, "OFFICE_TOOL_UNAVAILABLE");
});
test("安全层：澄清待回答时 officecli 写命令仍拦截", () => {
  const r = call("officecli", { args: "set a.docx /body/p[1] --prop bold=true" }, { clarificationPending: { question: { text: "篇幅？", options: [] } } });
  assert.equal(r.blocked, true);
  assert.equal(r.code, "CLARIFICATION_REQUIRED");
});

console.log("\n▶ 复制/打包不算生成（2 例）");
test("cp docx 不再被当作生成 docx", () => {
  assert.equal(isDocxGenerationCommand("cp 报告.docx 副本.docx"), false);
});
test("mv docx 不再被当作生成 docx", () => {
  assert.equal(isDocxGenerationCommand("mv 旧.docx 新.docx"), false);
});

console.log("\n▶ write/edit 与澄清前置（7 例）");
test("write .docx → 拦截", () => assert.equal(call("write", { path: "/ws/a.docx" }).blocked, true));
test("write .md → 放行", () => assert.equal(call("write", { path: "/ws/a.md" }).blocked, false));
test("澄清待回答 + write → 拦截", () => {
  const r = call("write", { path: "/ws/a.md" }, { clarificationPending: { question: { text: "篇幅？", options: ["1-3 页"] } } });
  assert.equal(r.blocked, true);
  assert.equal(r.code, "CLARIFICATION_REQUIRED");
});
test("澄清待回答 + ask_user → 放行", () => assert.equal(call("ask_user", { question: "篇幅？" }, { clarificationPending: { question: { text: "篇幅？" } } }).blocked, false));
test("澄清待回答 + bash 只读 → 放行", () => assert.equal(call("bash", { command: "ls -la" }, { clarificationPending: { question: { text: "篇幅？" } } }).blocked, false));
test("澄清待回答 + pipeline → 拦截", () => assert.equal(call("editorial_pipeline", {}, { clarificationPending: { question: { text: "篇幅？" } } }).blocked, true));
test("澄清待回答 + officecli view → 放行", () => assert.equal(call("officecli", { args: "view a.docx text" }, { clarificationPending: { question: { text: "篇幅？" } } }).blocked, false));

console.log("\n▶ 脚本绕过拦截（6 例）");
test("node .cjs 生成脚本 → 拦截", () => assert.equal(call("bash", { command: "node build_ppt_demo.cjs" }).blocked, true));
test("python .py 生成脚本 → 拦截", () => assert.equal(call("bash", { command: "python build_ppt.py" }).blocked, true));
test("node -e pptxgenjs → 拦截", () => assert.equal(call("bash", { command: "node -e \"const P=require('pptxgenjs')\"" }).blocked, true));
test("python -c import pptx → 拦截", () => assert.equal(call("bash", { command: "python -c \"import pptx\"" }).blocked, true));
test("write .cjs → 拦截", () => assert.equal(call("write", { path: "/ws/build.cjs" }).blocked, true));
test("用户明确要脚本（manualAllowed）→ 放行", () => assert.equal(call("bash", { command: "node build.cjs" }, { manualAllowed: true }).blocked, false));

console.log("\n▶ 逃逸阀与判定函数（4 例）");
test("bash --allow-manual → 放行并剥离标记", () => {
  const r = call("bash", { command: "node build/build.mjs --allow-manual" });
  assert.equal(r.blocked, false);
  assert.equal(r.sanitizedInput.command.includes("--allow-manual"), false);
});
test("officecli --allow-manual → 放行并剥离", () => {
  const r = call("officecli", { args: "create a.docx --type docx --allow-manual" });
  assert.equal(r.blocked, false);
  assert.equal(r.sanitizedInput.args.includes("--allow-manual"), false);
});
test("isDocxGenerationCommand 识别生成、放过只读", () => {
  assert.equal(isDocxGenerationCommand("node make_ppt.mjs"), true);
  assert.equal(isDocxGenerationCommand("node build/build.mjs"), false);
  assert.equal(isDocxGenerationCommand("unzip -p a.docx word/document.xml"), false);
});
test("isReadonlyBash 识别只读", () => {
  assert.equal(isReadonlyBash("ls -la"), true);
  assert.equal(isReadonlyBash("node build/build.mjs"), false);
});

console.log("\n▶ agent 接线（3 例）");
test("bash/officecli/write/edit 均调用执行闸门", () => {
  for (const tool of ["bash", "officecli", "write", "edit"]) {
    assert.ok(AGENT_SOURCE.includes(`enforceOfficeGate("${tool}"`), `${tool} 未接入执行闸门`);
  }
});
test("Run 级状态重置与 pipeline 置位", () => {
  assert.ok(AGENT_SOURCE.includes("entry.pipelineProduced = false"));
  assert.ok(AGENT_SOURCE.includes("entry.pipelineProduced = true"));
  assert.ok(AGENT_SOURCE.includes("entry.clarificationPending"));
});
test("ask_user 解除澄清闸门", () => {
  assert.ok(AGENT_SOURCE.includes("entry.clarificationPending = null"));
});

console.log("\n▶ 并发锁与草稿预览接线（4 例）");
test("bash 只读命令不占写锁", () => {
  assert.ok(AGENT_SOURCE.includes("const readonlyBash = isReadonlyBash(effectiveCommand);"));
  assert.match(AGENT_SOURCE, /const operationPromise = readonlyBash\s*\? runBash\(\)\s*: withBashWriteLocks/);
  assert.match(AGENT_SOURCE, /bashWritePlan\(command, \{ cwd: cwd \|\| ctx\.workspace, workspace: ctx\.workspace \}\)/);
});
test("officecli 按目标文件加锁", () => assert.ok(AGENT_SOURCE.includes("targetPath: parsed.path || ctx.workspace")));
test("pipeline 按交付文件加锁", () => assert.ok(AGENT_SOURCE.includes("targetPath: lockTarget")));
test("ask_user 支持 previewFile", () => {
  assert.ok(AGENT_SOURCE.includes("previewFile: Type.Optional"));
  assert.ok(AGENT_SOURCE.includes("...(previewFile ? { previewFile } : {})"));
});
test("bash 执行前物化暂存文件", () => assert.ok(AGENT_SOURCE.includes('reason: "bash_visibility"')));
test("ask_user 预览前物化暂存文件", () => assert.ok(AGENT_SOURCE.includes('reason: "ask_preview"')));

test("工具描述覆盖高级命令", () => {
  for (const command of ["batch", "dump", "raw-set", "add-part", "validate", "refresh", "merge", "import", "get-marks"]) {
    assert.ok(AGENT_SOURCE.includes(command), `工具描述缺少 ${command}`);
  }
});

process.exitCode = failed ? 1 : 0;
