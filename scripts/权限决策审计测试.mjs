#!/usr/bin/env node
/**
 * 权限决策审计测试
 * 覆盖：ruleId / 默认规则 / 敏感文件 deny / 共享图层 deny / 最后匹配生效 / 拒绝错误带 ruleId
 */
import assert from "node:assert/strict";
import {
  addUserRule,
  getApprovalMode,
  listPermissionRules,
  matchToolAction,
  matchToolDecision,
  removeUserRule,
  requireToolApproval,
  setApprovalMode,
} from "../server/审批策略.mjs";

const originalMode = getApprovalMode();
setApprovalMode("ask");

// 守卫测试必须基于默认规则集断言：真实运行时 .oaw/permissions.json 里可能存在
// 用户“总是允许”产生的规则（如 officecli set * → allow），用户规则最后匹配生效，
// 会覆盖默认 ask 导致断言失真。因此在所有 matchToolDecision 用例前快照并清空，
// 进程退出时按原顺序与原 action 逐条恢复，不污染真实权限配置。
const userRulesSnapshot = [...listPermissionRules().user];
for (const rule of userRulesSnapshot) {
  removeUserRule(rule);
}
// 注意注册顺序：exit 处理器按注册顺序执行，先恢复用户规则，
// 再由下方的模式恢复把 mode 写回（setApprovalMode 会保留当前规则）。
process.on("exit", () => {
  try {
    for (const rule of userRulesSnapshot) {
      addUserRule(rule.tool, rule.pattern, rule.action);
    }
  } catch {}
});
process.on("exit", () => { try { setApprovalMode(originalMode); } catch {} });

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
}

test("Office 写入默认 ask 且返回 ruleId", () => {
  const decision = matchToolDecision("officecli", "set report.docx /body/p[1] --prop bold=true");
  assert.equal(decision.action, "ask");
  assert.ok(decision.ruleId.startsWith("default."));
  assert.equal(decision.ruleSource, "default");
  assert.equal(decision.matchedPattern, "set *");
});

test("bash 删除默认 ask", () => {
  const decision = matchToolDecision("bash", "rm -rf build");
  assert.equal(decision.action, "ask");
  assert.ok(decision.ruleId.includes("bash"));
});

test("敏感文件写入 deny", () => {
  const decision = matchToolDecision("write", "C:/workspace/.env");
  assert.equal(decision.action, "deny");
  assert.equal(matchToolAction("write", "C:/workspace/.env"), "deny");
});

test("共享图层导入 deny，workspace 编辑 allow", () => {
  assert.equal(matchToolAction("map_import", "shared/highway.geojson"), "deny");
  assert.equal(matchToolAction("map_edit", "workspace/own.geojson"), "allow");
});

test("MCP 默认 ask", () => {
  const decision = matchToolDecision("mcp", "weather/get");
  assert.equal(decision.action, "ask");
});

test("auto 模式只提升 ask，保留 originalAction 与 ruleId", () => {
  setApprovalMode("auto");
  try {
    // 提升机制守卫：mcp 默认 ask 且非强制确认工具，auto 模式应提升为 allow，
    // 并保留 originalAction 与 auto. 前缀 ruleId。
    // （officecli 元数据 destructive=true，按 ADR-0025 即使 auto 也不提升，见下方断言。）
    const decision = matchToolDecision("mcp", "weather/get");
    assert.equal(decision.action, "allow");
    assert.equal(decision.originalAction, "ask");
    assert.ok(decision.ruleId.startsWith("auto."));
    // 正式写边界：officecli 属破坏性写，auto 模式不得自动放行，保持 ask。
    const office = matchToolDecision("officecli", "set report.docx /body/p[1] --prop bold=true");
    assert.equal(office.action, "ask");
    assert.ok(office.ruleId.startsWith("default."));
  } finally {
    setApprovalMode("ask");
  }
});

test("拒绝错误带 ruleId", async () => {
  let error = null;
  try {
    await requireToolApproval({ entry: null, tool: "write", input: "C:/workspace/.env" });
  } catch (value) {
    error = value;
  }
  assert.ok(error, "应当拒绝");
  assert.equal(error.code, "APPROVAL_DENIED");
  assert.ok(error.ruleId);
  assert.equal(error.action, "deny");
});

process.exitCode = 0;
setTimeout(() => { process.exitCode = failed ? 1 : 0; }, 50);
