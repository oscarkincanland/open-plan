#!/usr/bin/env node
/**
 * Goal 预算 80% 提示测试（方案 2026-12-19-001 §5.5.2 / R20）。
 * 覆盖：goalBudgetProgress 纯函数（无预算/正常/80%/用尽）；goalPromptContext 注入提示；
 * GoalBar 展示与 taskSummary 提示锚点；不重写 budgetTokens/runTokens 累加。
 *
 * 运行：node scripts/Goal预算提示测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-goal-budget-"));
process.env.OAW_GOAL_DIR = path.join(tmp, "goals");

const { goalBudgetProgress, setGoal, readGoal, goalPromptContext } = await import(pathToFileURL(path.join(ROOT, "server", "goal.mjs")).href);

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
}

test("goalBudgetProgress：无预算/正常/80% 警告/用尽", () => {
  assert.deepEqual(goalBudgetProgress(null), { hasBudget: false, ratio: 0, percent: 0, level: "none", hint: "" });
  assert.equal(goalBudgetProgress({ budgetTokens: 1000, usedTokens: 500 }).level, "ok");
  assert.equal(goalBudgetProgress({ budgetTokens: 1000, usedTokens: 500 }).hint, "");
  const warn = goalBudgetProgress({ budgetTokens: 1000, usedTokens: 820 });
  assert.equal(warn.level, "warn");
  assert.equal(warn.percent, 82);
  assert.match(warn.hint, /82%/);
  const limit = goalBudgetProgress({ budgetTokens: 1000, usedTokens: 1000 });
  assert.equal(limit.level, "limit");
  assert.match(limit.hint, /已用尽/);
});

test("goalPromptContext 携带 budgetHint（达 80% 时出现）", () => {
  const sessionId = "goal-budget-session";
  const created = setGoal(sessionId, { text: "完成报告", budgetTokens: 1000 });
  assert.equal(created.ok, true);
  assert.equal(goalPromptContext(sessionId).budgetHint, "");
  // 直接写入已用量模拟 Run 累计后的状态（不重写累加逻辑）
  const goalFile = path.join(tmp, "goals", `${sessionId}.json`);
  const raw = JSON.parse(fs.readFileSync(goalFile, "utf8"));
  raw.usedTokens = 850;
  fs.writeFileSync(goalFile, JSON.stringify(raw), "utf8");
  assert.equal(readGoal(sessionId).usedTokens, 850);
  const context = goalPromptContext(sessionId);
  assert.match(context.budgetHint, /85%/);
});

test("前端 GoalBar 展示 80% 提示；taskSummary 透传 budgetHint；未重写累加逻辑", () => {
  const goalBar = fs.readFileSync(path.join(ROOT, "client", "src", "components", "GoalBar.jsx"), "utf8");
  assert.match(goalBar, /budgetPercent >= 80/, "GoalBar 应在 >=80% 显示提示");
  assert.match(goalBar, /预算已用/);
  assert.match(goalBar, /预算进度/);
  const task = fs.readFileSync(path.join(ROOT, "server", "task.mjs"), "utf8");
  assert.match(task, /目标预算提示：\$\{longTerm\.budgetHint\}/);
  const goal = fs.readFileSync(path.join(ROOT, "server", "goal.mjs"), "utf8");
  assert.match(goal, /usedTokens: \(goal\.usedTokens \|\| 0\) \+ runTokens\(events\)/, "保持既有 runTokens 累加口径");
});

console.log(failed ? "\nGoal 预算提示测试：存在失败" : "\nGoal 预算提示测试：全部通过");
process.exitCode = failed ? 1 : 0;
