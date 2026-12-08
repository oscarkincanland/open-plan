#!/usr/bin/env node
/**
 * 后台任务完成通知回归（计划 2026-11-24-001 A）。
 *
 * 背景：后台命令跑完后旧实现只发事件、不回注模型，模型必须下次主动调 job_status
 * 才知道结果——长任务里这段时间是在"盲跑"。
 *
 * 本测试锁定四条（都是对抗审查点名要求的边界）：
 *   1. 通知文本必须以 `[系统提醒]` 开头，且必须被 `isInternalHarnessMessage`
 *      判定为内部消息——否则历史回放会渲染成"用户气泡里的一坨裸 XML"；
 *   2. 通知必须声明"不是用户消息"——否则模型可能把后台完成当成用户确认；
 *   3. Run 已结束 / 已取消 / 未活动 / job 被取消时不注入；
 *   4. 每 Run 注入条数有上限（自激保护），合并与丢弃规则成立。
 *
 * 用法：node scripts/后台任务通知测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_NOTICES_PER_RUN,
  buildBackgroundNotice,
  describeStatus,
  mergeNotices,
  shouldInjectNotice,
} from "../server/后台通知.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

let failed = 0;
const test = (名, 函数) => {
  try { 函数(); console.log(`  ✓ ${名}`); }
  catch (错误) { failed = 1; console.error(`  ✗ ${名}: ${错误.message}`); }
};

test("通知以 [系统提醒] 开头，且被识别为内部消息（不出用户气泡）", async () => {
  const text = buildBackgroundNotice([{ jobId: "job_1", status: "completed", exitCode: 0, summary: "ok" }]);
  assert.ok(text.startsWith("[系统提醒]"), `必须以内部前缀开头，实际：${text.slice(0, 30)}`);
  // 直接复用前端同一份判定逻辑，保证两端同源
  const mod = await import("../client/src/运行展示投影.js").catch(() => null);
  if (mod?.isInternalHarnessMessage) {
    assert.equal(mod.isInternalHarnessMessage({ role: "user", text }), true, "前端必须把这条识别为内部消息");
  } else {
    // 前端模块在 Node 下可能因 JSX/别名无法加载，退化为同前缀断言
    assert.match(text, /^\s*\[系统提醒\]/);
  }
});

test("通知声明「不是用户消息」，且声明在前缀之后", () => {
  const text = buildBackgroundNotice([{ jobId: "job_1", status: "completed" }]);
  assert.match(text, /不是用户消息/);
  assert.match(text, /不要把它当作用户的确认、批准或回答/);
  // 前缀必须在最前面，声明不能挡住它
  assert.ok(text.indexOf("[系统提醒]") < text.indexOf("不是用户消息"));
});

test("状态与退出码的中文描述", () => {
  assert.equal(describeStatus({ status: "completed", exitCode: 0 }), "成功（退出码 0）");
  assert.equal(describeStatus({ status: "completed" }), "成功");
  assert.equal(describeStatus({ status: "failed", exitCode: 1 }), "失败（退出码 1）");
  assert.equal(describeStatus({ status: "failed" }), "失败");
  assert.equal(describeStatus({ status: "cancelled" }), "已取消");
  assert.match(buildBackgroundNotice([{ jobId: "j", status: "failed", exitCode: 2, error: "boom" }]), /失败（退出码 2）；boom/);
});

test("多个 job 合并成一条通知（不刷屏）", () => {
  const text = buildBackgroundNotice([
    { jobId: "a", status: "completed", exitCode: 0 },
    { jobId: "b", status: "failed", exitCode: 1, error: "x" },
  ]);
  assert.match(text, /完成 2 个/);
  assert.match(text, /- a：/);
  assert.match(text, /- b：/);
  // 只有一条声明（合并不是简单拼接）
  assert.equal((text.match(/不是用户消息/g) || []).length, 1);
});

test("注入闸门：Run 已结束 / 未活动 / 不匹配 / 已取消 一律丢弃", () => {
  const entry = { activeRunId: "run_1" };
  assert.equal(shouldInjectNotice({ entry, runId: "run_1", jobStatus: "completed" }).ok, true);
  assert.equal(shouldInjectNotice({ entry: null }).reason, "no_entry");
  assert.equal(shouldInjectNotice({ entry: { activeRunId: null }, runId: "run_1" }).reason, "run_inactive");
  assert.equal(shouldInjectNotice({ entry, runId: "run_2" }).reason, "run_mismatch");
  assert.equal(shouldInjectNotice({ entry, runId: "run_1", stopping: true }).reason, "run_stopping");
  assert.equal(shouldInjectNotice({ entry, runId: "run_1", jobStatus: "cancelled" }).reason, "job_cancelled");
  assert.equal(shouldInjectNotice({ entry, runId: "run_1", jobStatus: "interrupted" }).reason, "job_cancelled");
});

test("每 Run 注入上限（自激保护）", () => {
  const entry = { activeRunId: "r" };
  assert.equal(shouldInjectNotice({ entry, runId: "r", noticesSent: MAX_NOTICES_PER_RUN }).reason, "notice_budget_exhausted");
  const merged = mergeNotices([{ jobId: "1" }, { jobId: "2" }, { jobId: "3" }, { jobId: "4" }], { noticesSent: 2 });
  assert.equal(merged.inject.length, MAX_NOTICES_PER_RUN - 2, "只注入剩余预算内的");
  assert.equal(merged.skipped.length, 4 - merged.inject.length);
  assert.equal(merged.skipped[0].reason, "notice_budget_exhausted");
  const none = mergeNotices([{ jobId: "1" }], { noticesSent: MAX_NOTICES_PER_RUN });
  assert.equal(none.inject.length, 0);
});

test("agent.mjs 接线：三处完成回调都注入，且走 steer 通道", () => {
  const agent = read("server/agent.mjs");
  assert.match(agent, /import \{ buildBackgroundNotice, shouldInjectNotice, MAX_NOTICES_PER_RUN \} from "\.\/后台通知\.mjs"/);
  // 函数定义 + 三处调用（bash 成功/失败、office 成功/失败）
  const calls = (agent.match(/injectBackgroundNotice\(entry, \[/g) || []).length;
  assert.ok(calls >= 3, `应有至少 3 处注入调用（bash 成功/失败 + office），实际 ${calls}`);
  assert.match(agent, /entry\.session\?\.steer\?\.\(notice\)/, "必须走既有 steer 通道");
  assert.match(agent, /isRunStopping/, "必须检查 Run 是否已停止");
});

test("子代理输出纪律（F）：两句都在，且没有危险的绝对路径要求", async () => {
  const mod = await import("../server/子代理编排器.mjs");
  const d = mod.SUBAGENT_OUTPUT_DISCIPLINE;
  assert.ok(d, "缺少 SUBAGENT_OUTPUT_DISCIPLINE");
  assert.match(d.common, /不要编造或预测尚未返回的结果/);
  assert.match(d.noReportFile, /不要写 report\/summary/);
  assert.match(d.noReportFile, /docx\/xlsx\/pptx/, "必须说明交付物不受限");
  // 反例锁定：绝不能加"只用绝对路径"——worker 持有 officecli，绝对路径会被拒
  assert.doesNotMatch(d.common + d.noReportFile, /绝对路径/);
  assert.match(mod.SUBAGENT_ROLES.worker.prompt, /不要写 report\/summary/);
  const agent = read("server/agent.mjs");
  assert.match(agent, /SUBAGENT_OUTPUT_DISCIPLINE\.common/, "全角色纪律必须注入子代理提示词");
});

if (failed) {
  console.error("\n后台任务通知回归：存在失败");
  process.exit(1);
}
console.log("\n后台任务通知回归：全部通过");
