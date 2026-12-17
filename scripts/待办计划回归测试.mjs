#!/usr/bin/env node
/**
 * 待办计划（todo）持久化 / 版本 / 投影 / 补建提醒 / 广播去重 / 排队追加重评 回归测试（三修）。
 *
 * 用法: node scripts/待办计划回归测试.mjs
 * 退出码: 0 = 全部通过, 1 = 有失败
 *
 * 覆盖 Bug 调查二审反例：
 *   1) 排队追加重评：真实 _enqueuePrompt 保留 userAppended，排队后 busy 释放仍能重评/重置；
 *   2) 未变化 todo 广播跳过：真实 updateRunTodo(changed) + recordRunEvent，空→A→A→清空→清空 只 2 条；
 *   3) 旧服务端显式清空 / 缺字段快照区分（resolveTodoSnapshot hasTodos + 无序号清空）；
 *   4) 跨 Run 迟到 HTTP 回写拦截（resolveTodoSnapshot currentRunId 门闩）；
 *   5) officecli 只读子命令 / 只读 MCP 不凑实质多步；
 *   6) 回归：旧客户端判定、运行轨迹 v2 清空→迟到 v1 不复活、skipped 口径、任务中心清空文案、Review/Chat 工具边界。
 *
 * 隔离：import 服务端模块前把 OAW_RUNS_DIR / OAW_EVENT_DIR / OAW_INSTANCE_DIR /
 * OAW_WRITE_LOCK_DIR 指到 os.tmpdir() 下的临时目录，绝不触碰线上 .oaw 或工作区。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

let failed = 0;
function ok(msg) { console.log(`  ✓ ${msg}`); }
function fail(msg) { console.error(`  ✗ ${msg}`); failed = 1; }
function test(name, fn) {
  try { fn(); ok(name); } catch (e) { fail(`${name}: ${e.message}`); }
}
async function testAsync(name, fn) {
  try { await fn(); ok(name); } catch (e) { fail(`${name}: ${e.message}`); }
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), "待办计划回归-"));
process.env.OAW_RUNS_DIR = path.join(base, "runs");
process.env.OAW_EVENT_DIR = path.join(base, "events");
process.env.OAW_INSTANCE_DIR = path.join(base, "instances");
process.env.OAW_WRITE_LOCK_DIR = path.join(base, "locks");
process.env.OAW_EVENT_MULTI_PROCESS = "0";
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "待办计划工作区-"));

const [
  { beginRun, updateRunTodo, getRun, normalizeTodoItems, recordRunEvent, finishRun, listRuns },
  { listEvents },
  { evaluateTodoPlanReminder, isReadOnlyTool, isSubstantiveToolCall, shouldReevaluateTodoPlan, buildUserAppendPrompt, TODO_PLAN_REMIND_MIN_TOOLS, TODO_PLAN_REMIND_MAX },
  运行轨迹,
  { resolveTodoSnapshot, snapshotSeqOf, todoEmptyStateLabel, todoSeqOf },
] = await Promise.all([
  import("../server/runs.mjs"),
  import("../server/事件存储.mjs"),
  import("../server/待办提醒.mjs"),
  import("../client/src/运行轨迹.js"),
  import("../client/src/待办同步.js"),
]);
const { reduceRunTrace, summarizeRunTrace } = 运行轨迹;

const createdRunIds = [];
function newRun(task = {}) {
  const run = beginRun({
    clientId: "client_todo_test",
    threadId: "thread_todo_test",
    cwd: workspace,
    task,
    snapshotMode: "none",
  });
  createdRunIds.push(run.id);
  return run;
}
function todoEventsOf(runId) {
  return listEvents({ runId }).events.filter((event) => event.type === "todo_updated");
}
function runTodoEvents(runId) {
  return (getRun(runId)?.events || []).filter((event) => event.type === "todo_updated");
}

// ---------- 1. updateRunTodo 持久化 / 版本 / changed 标志 ----------
console.log("\n▶ updateRunTodo 单元回归（返回 { run, changed }）");
{
  const run = newRun({ goal: "结构化待办测试" });
  test("新建 Run 初始 todoVersion=1、todoSeq=0、todos=[]", () => {
    const view = getRun(run.id);
    assert.equal(view.todoVersion, 1, "wire 字段 todoVersion 恒为 1（旧客户端兼容）");
    assert.equal(view.todoSeq, 0);
    assert.deepEqual(view.todos, []);
  });

  test("初始空清单 → 空清单：changed=false、todoSeq 不涨、无事件", () => {
    const result = updateRunTodo(run.id, []);
    assert.equal(result.changed, false);
    assert.equal(result.run.todoSeq, 0);
    assert.equal(todoEventsOf(run.id).length, 0);
  });

  const first = [{ title: "读取资料", status: "planned" }, { title: "形成结论", status: "planned" }];
  test("首次建立计划：changed=true、todoSeq 升到 1、todoVersion 恒为 1", () => {
    const result = updateRunTodo(run.id, first);
    assert.equal(result.changed, true);
    assert.equal(result.run.todoSeq, 1);
    assert.equal(result.run.todoVersion, 1);
    assert.equal(result.run.todos.length, 2);
  });

  test("相同清单再次提交：changed=false、todoSeq 不涨", () => {
    const result = updateRunTodo(run.id, first);
    assert.equal(result.changed, false);
    assert.equal(result.run.todoSeq, 1);
  });

  test("变更（状态推进）：changed=true、todoSeq 递增到 2", () => {
    const result = updateRunTodo(run.id, [
      { title: "读取资料", status: "completed" },
      { title: "形成结论", status: "in_progress" },
    ]);
    assert.equal(result.changed, true);
    assert.equal(result.run.todoSeq, 2);
    assert.equal(result.run.todoProgress.completed, 1);
  });

  test("清空计划：changed=true、todoSeq 递增到 3、todos 置空", () => {
    const result = updateRunTodo(run.id, []);
    assert.equal(result.changed, true);
    assert.equal(result.run.todoSeq, 3);
    assert.deepEqual(result.run.todos, []);
  });

  test("不存在的 Run：返回 null", () => {
    assert.equal(updateRunTodo("run_does_not_exist", first), null);
  });

  test("状态归一化：running/done 归一为 in_progress/completed", () => {
    const normalized = normalizeTodoItems([
      { title: "a", status: "running" },
      { title: "b", status: "done" },
    ]);
    assert.equal(normalized[0].status, "in_progress");
    assert.equal(normalized[1].status, "completed");
  });
}

// ---------- 2. 补建提醒判定（纯函数 + 实质工具判定） ----------
console.log("\n▶ 补建提醒判定");
{
  test("chat / review 模式不提醒", () => {
    assert.equal(evaluateTodoPlanReminder({ mode: "chat", substantiveToolCount: 10 }).remind, false);
    assert.equal(evaluateTodoPlanReminder({ mode: "review", substantiveToolCount: 10 }).remind, false);
  });
  test("终态 Run 不提醒", () => {
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", terminal: true, substantiveToolCount: 10 }).remind, false);
  });
  test("已有计划不提醒且计数归零", () => {
    const decision = evaluateTodoPlanReminder({ mode: "agent", hasPlan: true, substantiveToolCount: 10, reminderCount: 5 });
    assert.equal(decision.remind, false);
    assert.equal(decision.nextCount, 0);
  });

  // —— 只读工具不得凑成多步 ——
  test("read/grep/find/ls 是只读工具；bash/write/officecli(写) 不是", () => {
    for (const name of ["read", "grep", "find", "ls", "kb_read", "kb_search", "skills_search", "skills_read"]) {
      assert.equal(isReadOnlyTool(name), true, `${name} 应判为只读`);
    }
    for (const name of ["bash", "write", "edit", "todo", "map_draft_layer", "map_fixate_layer"]) {
      assert.equal(isReadOnlyTool(name), false, `${name} 不应判为只读`);
    }
  });
  test("officecli 只读子命令非实质；写子命令/未知子命令实质", () => {
    for (const args of ["get file.docx /body", "query file.docx paragraph", "view file.docx", "validate file.docx", "dump file.docx"]) {
      assert.equal(isSubstantiveToolCall({ name: "officecli", args }), false, `officecli ${args} 应为只读`);
    }
    for (const args of ["add file.docx /body/p1 --type paragraph", "set file.docx /body/p1 --prop a=b", "batch file.docx --commands []", "edit file.docx", "import file.docx", "remove file.docx /body/p1"]) {
      assert.equal(isSubstantiveToolCall({ name: "officecli", args }), true, `officecli ${args} 应计入实质`);
    }
    assert.equal(isSubstantiveToolCall({ name: "officecli", args: "frobnicate file.docx" }), true, "未知子命令按写处理");
  });
  test("只读 MCP（按注解）非实质；写 MCP 实质", () => {
    assert.equal(isSubstantiveToolCall({ name: "mcp_srv_tool", mcpReadOnlyNames: ["mcp_srv_tool"] }), false);
    assert.equal(isSubstantiveToolCall({ name: "mcp_srv_tool2", mcpReadOnlyNames: ["mcp_srv_tool"] }), true);
    assert.equal(isSubstantiveToolCall({ name: "mcp_srv_tool", mcpReadOnlyNames: new Set(["mcp_srv_tool"]) }), false);
  });

  test("3 次 read（实质工具计数 0）→ 0 提醒", () => {
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: 0, reminderCount: 0 }).remind, false);
  });
  test("4 预置步骤但 0 实质工具调用 → 0 提醒", () => {
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: 0, reminderCount: 0 }).remind, false);
  });
  test("旧空 v1（todos=[]）视为无计划：hasPlan 只看 todos 非空", () => {
    const hasPlan = Array.isArray([]) && [].length > 0;
    assert.equal(hasPlan, false);
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", hasPlan, substantiveToolCount: 4, reminderCount: 0 }).remind, true, "旧空 v1 应能触发补建提醒");
  });
  test("简单问答/单步/无工具（实质工具不足阈值）不提醒", () => {
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: 1 }).remind, false);
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: TODO_PLAN_REMIND_MIN_TOOLS - 1 }).remind, false);
  });
  test("多步无计划：提醒并计数 +1", () => {
    const decision = evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: TODO_PLAN_REMIND_MIN_TOOLS });
    assert.equal(decision.remind, true);
    assert.equal(decision.nextCount, 1);
  });
  test("提醒次数有上限：达上限后不再提醒（不循环）", () => {
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: 20, reminderCount: TODO_PLAN_REMIND_MAX }).remind, false);
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: 200, reminderCount: TODO_PLAN_REMIND_MAX }).remind, false);
  });
  test("追加指令重评有界：计数重置为 0 后可再次提醒，仍受上限约束", () => {
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: 5, reminderCount: 0 }).remind, true, "重置后可再次提醒");
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: 5, reminderCount: TODO_PLAN_REMIND_MAX }).remind, false, "仍受上限约束");
  });
  test("simple 只是预测：纯看「是否有计划 + 是否实质多步」", () => {
    assert.equal(evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: 6, hasPlan: false }).remind, true);
  });
  test("追加重评判定：userAppended 为真才重评；恢复/普通轮不重评", () => {
    assert.equal(shouldReevaluateTodoPlan({ userAppended: true }), true);
    assert.equal(shouldReevaluateTodoPlan({ userAppended: false }), false);
    assert.equal(shouldReevaluateTodoPlan(null), false);
    assert.equal(shouldReevaluateTodoPlan({ runId: "R" }), false, "无 userAppended 标志不重评");
  });
  test("重评提示文案含 todo 补建要求", () => {
    const prompt = buildUserAppendPrompt("继续做第二部分");
    assert.ok(prompt.includes("追加指令"), "提示应含追加指令语义");
    assert.ok(prompt.includes("todo"), "提示应含 todo 补建要求");
    assert.ok(prompt.includes("继续做第二部分"), "提示应保留用户原文");
  });
}

// ---------- 3. 版本/序号判定（resolveTodoSnapshot / snapshotSeqOf） ----------
console.log("\n▶ 版本/序号判定（含旧服务端显式清空 / 缺字段 / 跨 Run 门闩）");
{
  test("snapshotSeqOf：todoSeq 优先；todoVersion=1 → null；todoVersion>1 降级；无字段 → null", () => {
    assert.equal(snapshotSeqOf({ todoSeq: 2, todoVersion: 1 }), 2);
    assert.equal(snapshotSeqOf({ todoSeq: 0, todoVersion: 1 }), 0);
    assert.equal(snapshotSeqOf({ todoVersion: 1 }), null);
    assert.equal(snapshotSeqOf({ todoVersion: 3 }), 3);
    assert.equal(snapshotSeqOf({}), null);
    assert.equal(snapshotSeqOf(null), null);
  });

  test("同 run 内 v3 → v4 空清单：接受且 authoritative（清空旧计划）", () => {
    const r = resolveTodoSnapshot({ runId: "A", seq: 3 }, { runId: "A", seq: 4, todos: [] });
    assert.equal(r.accept, true);
    assert.equal(r.authoritative, true);
  });
  test("同 run 内迟到 v2：拒绝", () => {
    assert.equal(resolveTodoSnapshot({ runId: "A", seq: 3 }, { runId: "A", seq: 2 }).accept, false);
  });
  test("同 run 内无序号旧事件在已有版本后：拒绝", () => {
    assert.equal(resolveTodoSnapshot({ runId: "A", seq: 3 }, { runId: "A", seq: null }).accept, false);
  });
  test("无序号首包（旧服务端）：兼容接受，缺 todos 字段不 authoritative", () => {
    const r = resolveTodoSnapshot(null, { runId: "A", seq: null, todos: undefined });
    assert.equal(r.accept, true);
    assert.equal(r.authoritative, false, "缺 todos 字段不得清空");
  });

  // —— 旧服务端「显式清空」vs「缺字段」 ——
  test("旧服务端显式 todos=[]（无序号）：接受且 authoritative（清空显示空态）", () => {
    // old1 → old2 建立基线后（无序号，基线 seq 仍 0），显式空数组必须清空。
    const r = resolveTodoSnapshot({ runId: "A", seq: 0 }, { runId: "A", seq: null, todos: [] });
    assert.equal(r.accept, true);
    assert.equal(r.authoritative, true, "显式空数组应视为「计划已清空」");
  });
  test("旧服务端缺 todos 字段（非数组/undefined）：不得清空当前计划", () => {
    const r = resolveTodoSnapshot({ runId: "A", seq: 0 }, { runId: "A", seq: null, todos: undefined });
    assert.equal(r.accept, true);
    assert.equal(r.authoritative, false);
    const r2 = resolveTodoSnapshot({ runId: "A", seq: 0 }, { runId: "A", seq: null, todos: "not-array" });
    assert.equal(r2.accept, true);
    assert.equal(r2.authoritative, false);
  });
  test("新服务已有正序号基线：迟到无序号快照不得覆盖（即便显式 todos）", () => {
    const r = resolveTodoSnapshot({ runId: "A", seq: 2 }, { runId: "A", seq: null, todos: [{ title: "旧" }] });
    assert.equal(r.accept, false);
  });

  // —— 跨 Run 门闩 ——
  test("跨 Run 迟到旧 HTTP：已锚定当前 Run 后，旧 Run 快照被拒绝", () => {
    const r = resolveTodoSnapshot({ runId: "B", seq: 0 }, { runId: "A", seq: 9, todos: [{ title: "A9" }] }, { currentRunId: "B" });
    assert.equal(r.accept, false, "旧 Run A9 不得覆盖当前 Run B");
  });
  test("跨 Run 正常切换：尚未锚定（currentRunId 空）时接受新 Run 首包", () => {
    const r = resolveTodoSnapshot(null, { runId: "B", seq: 1, todos: [{ title: "B 计划" }] }, { currentRunId: null });
    assert.equal(r.accept, true);
    assert.equal(r.runId, "B");
  });
  test("新 run B v1 被接受（不拿上一 run A 的高版本拒绝，且 currentRunId 与入站一致）", () => {
    const r = resolveTodoSnapshot({ runId: "A", seq: 3 }, { runId: "B", seq: 1, todos: [{ title: "B" }] }, { currentRunId: "B" });
    assert.equal(r.accept, true);
    assert.equal(r.runId, "B");
    assert.equal(r.seq, 1);
  });
  test("同 seq 幂等：重复快照接受且不改变基线", () => {
    const r = resolveTodoSnapshot({ runId: "A", seq: 2 }, { runId: "A", seq: 2, todos: [] });
    assert.equal(r.accept, true);
    assert.equal(r.seq, 2);
    assert.equal(r.runId, "A");
  });
}

// ---------- 4. 旧客户端判定逻辑对新服务输出不回退 steps ----------
console.log("\n▶ 旧客户端兼容判定");
{
  const legacyProjectTodo = (todoVersion, todos, steps) => (todoVersion === 1 && Array.isArray(todos) ? todos : steps);
  const steps = [{ name: "执行 Agent 任务" }, { name: "执行 Agent 任务" }];
  test("新服务 todoVersion=1 + todos=[]：旧客户端走 todos 分支（空显示为空）", () => {
    assert.deepEqual(legacyProjectTodo(1, [], steps), []);
  });
  test("新服务 todoVersion=1 + todos=[计划]：旧客户端正常显示", () => {
    const plan = [{ id: "t1", title: "读", status: "completed" }];
    assert.deepEqual(legacyProjectTodo(1, plan, steps), plan);
  });
  test("旧服务 todoVersion=0：旧客户端回退 steps（证明恒 1 是关键）", () => {
    assert.deepEqual(legacyProjectTodo(0, [], steps), steps);
  });
  test("新服务所有快照 todoVersion 恒为 1", () => {
    const run = newRun({ goal: "兼容测试" });
    assert.equal(getRun(run.id).todoVersion, 1);
    updateRunTodo(run.id, [{ title: "读", status: "planned" }]);
    assert.equal(getRun(run.id).todoVersion, 1);
    updateRunTodo(run.id, []);
    assert.equal(getRun(run.id).todoVersion, 1);
  });
}

// ---------- 5. 运行轨迹投影 ----------
console.log("\n▶ 运行轨迹投影");
const at = (n) => new Date(Date.UTC(2026, 8, 17, 10, 0, n)).toISOString();
function ev(type, data = {}, second = 0) { return { type, at: at(second), data }; }
{
  test("v2 清空后迟到 v1 不得让旧计划复活", () => {
    const trace = reduceRunTrace([
      ev("todo_updated", { todos: [{ id: "a", title: "读", status: "completed" }], todoSeq: 1 }, 0),
      ev("todo_updated", { todos: [], todoSeq: 2 }, 1),
      ev("todo_updated", { todos: [{ id: "a", title: "读", status: "completed" }], todoSeq: 1 }, 2),
    ]);
    assert.equal(trace.todos.length, 0);
    assert.equal(trace.todoSeq, 2);
  });
  test("无序号旧事件在已有序号基线后不得覆盖", () => {
    const trace = reduceRunTrace([
      ev("todo_updated", { todos: [{ id: "a", title: "读", status: "completed" }], todoSeq: 2 }, 0),
      ev("todo_updated", { todos: [{ id: "b", title: "旧", status: "planned" }] }, 1),
    ]);
    assert.equal(trace.todos.length, 1);
    assert.equal(trace.todos[0].id, "a");
  });
  test("skipped 计数一致：completed + skipped 都算完成", () => {
    const trace = reduceRunTrace([
      ev("todo_updated", { todos: [
        { id: "a", title: "完成", status: "completed" },
        { id: "b", title: "跳过", status: "skipped" },
        { id: "c", title: "进行中", status: "in_progress" },
      ], todoSeq: 1 }, 0),
    ]);
    const summary = summarizeRunTrace(trace);
    assert.equal(summary.todoDone, 2);
    assert.equal(summary.todoUnfinished, 1);
    assert.equal(summary.todoTotal, 3);
  });
  test("结束状态保留计划：run_finished 不清空已有 todos", () => {
    for (const status of ["completed", "failed", "cancelled"]) {
      const trace = reduceRunTrace([
        ev("todo_updated", { todos: [{ id: "a", title: "读", status: "completed" }], todoSeq: 1 }, 0),
        ev("run_finished", { status }, 1),
      ]);
      assert.equal(trace.todos.length, 1, `status=${status} 应保留计划`);
    }
  });
}

// ---------- 6. 任务中心清空文案区分 ----------
console.log("\n▶ 任务中心清空文案区分");
{
  test("todos 非空 → has-plan；todos 空 + todoSeq>0 → cleared；todoSeq=0/缺失 → never-created", () => {
    assert.equal(todoEmptyStateLabel({ todos: [{ id: "a", title: "读" }], todoSeq: 1 }), "has-plan");
    assert.equal(todoEmptyStateLabel({ todos: [], todoSeq: 2 }), "cleared");
    assert.equal(todoEmptyStateLabel({ todos: [], todoSeq: 0 }), "never-created");
    assert.equal(todoEmptyStateLabel({ todos: [] }), "never-created");
    assert.equal(todoEmptyStateLabel({ todos: [], todoSeq: undefined }), "never-created");
  });
  test("todoSeqOf 解析：有限非负数字返回数值，其余 null", () => {
    assert.equal(todoSeqOf(3), 3);
    assert.equal(todoSeqOf(0), 0);
    assert.equal(todoSeqOf("2"), 2);
    assert.equal(todoSeqOf(-1), null);
    assert.equal(todoSeqOf(undefined), null);
    assert.equal(todoSeqOf("abc"), null);
  });
}

// ---------- 7. Review/Chat 工具边界（todo） ----------
console.log("\n▶ Review/Chat 工具边界（todo）");
{
  const { toolPolicyForMode } = await import("../server/task.mjs");
  test("Review 白名单含 todo；Chat 不含 todo；Work 含 todo", () => {
    assert.equal(toolPolicyForMode("review").tools.includes("todo"), true);
    assert.equal(toolPolicyForMode("chat").tools.includes("todo"), false);
    assert.equal(toolPolicyForMode("agent").tools.includes("todo"), true);
  });
  test("Review 动态上下文含待办提示文案", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "server", "agent.mjs"), "utf8");
    assert.ok(src.includes("复杂审查可用 `todo` 维护"), "Review 提示应存在");
  });
}

// ---------- 8. 真实路径：todo 广播去重（updateRunTodo changed + recordRunEvent） ----------
console.log("\n▶ 真实路径：todo 广播去重（空→A→A→清空→清空 只 2 条）");
{
  // 镜像 todo 工具 execute 的新逻辑：updateRunTodo 返回 { run, changed }，changed 才广播；
  // 广播的持久化路径（emitChannelSafe persist:true）就是 recordRunEvent（真实事件存储）。
  const run = newRun({ goal: "广播去重" });
  const seqTrace = [];
  const submitTodo = (items) => {
    const result = updateRunTodo(run.id, items, { source: "agent" });
    if (!result?.run) throw new Error("RUN_NOT_FOUND");
    if (result.changed) {
      recordRunEvent(run.id, "todo_updated", {
        runId: run.id, source: "agent", todos: result.run.todos,
        todoVersion: result.run.todoVersion, todoSeq: result.run.todoSeq, todoProgress: result.run.todoProgress,
      });
    }
    seqTrace.push(result.run.todoSeq);
    return result.run;
  };
  test("空→A→A→清空→清空：todoSeq 0→1→1→2→2，全局与 Run 事件流各 2 条", () => {
    submitTodo([]);
    submitTodo([{ title: "A", status: "planned" }]);
    submitTodo([{ title: "A", status: "planned" }]);
    submitTodo([]);
    submitTodo([]);
    assert.deepEqual(seqTrace, [0, 1, 1, 2, 2], "todoSeq 应 0→1→1→2→2");
    assert.equal(todoEventsOf(run.id).length, 2, "全局事件流应恰好 2 条 todo_updated");
    assert.equal(runTodoEvents(run.id).length, 2, "Run 事件流应恰好 2 条 todo_updated");
    assert.equal(getRun(run.id).todoVersion, 1, "wire todoVersion 恒为 1");
  });
  test("单次变更只有一次持久化（无重复双发）", () => {
    const beforeGlobal = todoEventsOf(run.id).length;
    const beforeRun = runTodoEvents(run.id).length;
    submitTodo([{ title: "B", status: "planned" }]);
    assert.equal(todoEventsOf(run.id).length, beforeGlobal + 1);
    assert.equal(runTodoEvents(run.id).length, beforeRun + 1);
  });
}

// ---------- 9. 真实路径：排队追加重评（agentManager._enqueuePrompt） ----------
console.log("\n▶ 真实路径：排队追加重评（_enqueuePrompt 保留 userAppended）");
{
  const { agentManager } = await import("../server/agent.mjs");
  const captured = [];
  const orig = {
    promptEntry: agentManager._promptEntry,
    maybeCompact: agentManager._maybeCompact,
    settlePendingAsk: agentManager.settlePendingAsk,
  };
  agentManager.settlePendingAsk = () => false;
  agentManager._maybeCompact = async () => {};
  agentManager._promptEntry = async (entry, text, images, effort, references, runContext) => {
    captured.push({ runContext, busy: entry.busy, text });
    return undefined;
  };
  const makeEntry = () => ({
    clientId: "queue_test",
    busy: false, compacting: false, queuedCount: 0, chainDepth: 0, chainGeneration: 0,
    promptChain: Promise.resolve(), compactionPromise: null,
    channel: { seq: 0, history: [], emitter: new EventEmitter(), streamId: "s", historyLimit: 0, lastEmitAt: 0 },
    session: { steer() {} },
  });
  try {
    const entryAppend = makeEntry();
    await agentManager._enqueuePrompt(entryAppend, { text: "继续做第二部分", images: [], effort: null, references: [], runContext: { runId: "R", userAppended: true } });
    test("排队追加（前链已空、busy 释放后执行）仍保留 userAppended 到派发层", () => {
      assert.equal(captured.length, 1);
      assert.equal(captured[0].runContext.userAppended, true, "排队后标志不得丢失");
      assert.equal(captured[0].busy, false, "排队场景派发时 busy 已释放（旧 isStreaming=false 会漏判）");
    });

    const entryNormal = makeEntry();
    await agentManager._enqueuePrompt(entryNormal, { text: "新任务", images: [], effort: null, references: [], runContext: { runId: "R2", userAppended: false } });
    test("非追加普通新轮：userAppended=false，不误标为追加", () => {
      assert.equal(captured[1].runContext.userAppended, false);
    });

    test("追加后重评有界：重置后再次有限提醒，内部提醒不无限循环", () => {
      // 追加会把计数归零（entry.todoPlanReminderCount = 0），随后 evaluateTodoPlanReminder 有上限约束。
      const afterAppend = evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: 5, reminderCount: 0 });
      assert.equal(afterAppend.remind, true, "追加后可再次提醒");
      const atCap = evaluateTodoPlanReminder({ mode: "agent", substantiveToolCount: 5, reminderCount: TODO_PLAN_REMIND_MAX });
      assert.equal(atCap.remind, false, "连续内部提醒在达到上限后停止，不循环");
    });
  } finally {
    agentManager._promptEntry = orig.promptEntry;
    agentManager._maybeCompact = orig.maybeCompact;
    agentManager.settlePendingAsk = orig.settlePendingAsk;
  }
}

// ---------- 10. 真实路径：同 Run 排队追加收尾（执行句柄，只有最后一轮终态一次） ----------
console.log("\n▶ 真实路径：同 Run 排队追加收尾");
{
  const { 创建执行句柄 } = await import("../server/执行句柄.mjs");
  const tick = () => new Promise((r) => setTimeout(r, 15));

  const makeHandle = (emitted) => {
    const promptCalls = [];
    const resolvers = [];
    const manager = {
      promptWithContext(key, text, images, effort, references, runContext) {
        const idx = promptCalls.length;
        promptCalls.push({ key, text, runContext });
        return new Promise((resolve) => { resolvers[idx] = resolve; });
      },
      runtimeHealth: () => null,
      runtimeSnapshot: () => null,
      abort: async () => ({ ok: true, cancelled: true, runtimeAborted: true }),
      resolveLiveEntry: () => null,
    };
    const handle = 创建执行句柄({
      agentManager: manager,
      runs: {
        beginRun, recordRunEvent, finishRun, getRun, listRuns,
        listRunArtifacts: () => [],
        validatableRunArtifacts: () => [],
        requestRunCancellation: () => {},
        snapshotWorkspace: async () => [],
      },
      waitForFlush: async () => {},
      validateArtifacts: () => [],
      validateStagedArtifacts: () => [],
      timing: { markRunTiming() {}, attachRunTimingMeta() {}, attachRunTimingSpans() {} },
      emit: (entry, type, data) => { emitted.push({ type, runId: data?.runId || null }); },
    });
    return { handle, manager, promptCalls, resolvers };
  };

  await testAsync("同 Run 两轮排队追加：第一轮结束不终态、第二轮收尾只发一次 run_finished", async () => {
    const emitted = [];
    const { handle, resolvers } = makeHandle(emitted);
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "排队收尾工作区-"));
    const entry = { busy: false, activeRunId: null, clientId: "C", threadId: "T", workspace: ws, session: { sessionId: "S" } };
    const ctx = { key: "C", client: "C", thread: "T", runWorkspace: ws, task: { mode: "agent", goal: "demo" }, resolved: [] };

    const one = await handle.执行("one", { ...ctx, entry });
    // 第二轮：同一会话忙中追加（steer 复用同一 Run）。
    const two = await handle.执行("two", { ...ctx, entry: { ...entry, busy: true, activeRunId: one.runId } });
    assert.equal(one.runId, two.runId, "追加应并入同一 Run");

    // 第一轮 prompt 先完成：应检测到更晚的追加轮而「不收尾」；Run 保持非终态、零 run_finished。
    resolvers[0]();
    await tick();
    assert.ok(!["completed", "failed", "cancelled", "aborted"].includes(getRun(one.runId).status), "第一轮结束不得把 Run 标成终态");
    assert.equal(emitted.filter((e) => e.type === "run_finished").length, 0, "第一轮结束不得 emit run_finished");

    // 追加轮写入待办（真实 updateRunTodo + recordRunEvent，等价 todo 工具执行）。
    const tr = updateRunTodo(one.runId, [{ title: "after", status: "planned" }], { source: "agent" });
    assert.equal(tr.changed, true);
    recordRunEvent(one.runId, "todo_updated", { runId: one.runId, source: "agent", todos: tr.run.todos, todoVersion: tr.run.todoVersion, todoSeq: tr.run.todoSeq, todoProgress: tr.run.todoProgress });

    // 第二轮放行后统一收尾：completed、todos 含 after、run_finished 只 1 次。
    resolvers[1]();
    await tick();
    const view = getRun(one.runId);
    assert.equal(view.status, "completed", "最终 Run 应 completed");
    assert.ok(view.todos.some((t) => t.title === "after"), "追加轮写入的待办应持久化并可展示");
    assert.equal(emitted.filter((e) => e.type === "run_finished").length, 1, "整个 Run 只 emit 一次 run_finished");
    try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}
  });

  await testAsync("普通独立新 Run：一次执行只终态一次", async () => {
    const emitted = [];
    const { handle, resolvers } = makeHandle(emitted);
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "独立收尾工作区-"));
    const entry = { busy: false, activeRunId: null, clientId: "D", threadId: "T2", workspace: ws, session: { sessionId: "S2" } };
    const ctx = { key: "D", client: "D", thread: "T2", runWorkspace: ws, task: { mode: "agent", goal: "solo" }, resolved: [] };
    const one = await handle.执行("solo", { ...ctx, entry });
    resolvers[0]();
    await tick();
    assert.equal(getRun(one.runId).status, "completed");
    assert.equal(emitted.filter((e) => e.type === "run_finished").length, 1, "独立新 Run 只终态一次");
    try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}
  });
}

// ---------- 11. 取消边界：取消后同 Run 追加不再派发 / 不写待办 ----------
console.log("\n▶ 取消边界（同 Run 追加 / 待办写入）");
{
  const { requestRunCancellation } = await import("../server/runs.mjs");

  test("取消中/终态 Run 的 updateRunTodo 返回 changed=false、不写待办", () => {
    const run = newRun({ goal: "取消待办测试" });
    updateRunTodo(run.id, [{ title: "计划", status: "planned" }]);
    assert.equal(getRun(run.id).todoSeq, 1);
    requestRunCancellation(run.id, "测试取消");
    const result = updateRunTodo(run.id, [{ title: "取消后写入", status: "planned" }]);
    assert.equal(result.changed, false, "取消中 Run 不得写入待办");
    assert.equal(getRun(run.id).todoSeq, 1, "todoSeq 不得变化");
    assert.equal(getRun(run.id).todos[0].title, "计划", "todos 不得被覆盖");
    finishRun(run.id, { status: "cancelled", summary: "取消" });
    const result2 = updateRunTodo(run.id, [{ title: "终态后写入", status: "planned" }]);
    assert.equal(result2.changed, false, "终态 Run 也不得写入待办");
    assert.equal(getRun(run.id).todoSeq, 1);
  });

  await testAsync("取消 Run 后同 Run 排队追加：_enqueuePrompt 出队跳过派发", async () => {
    const { agentManager } = await import("../server/agent.mjs");
    const origPrompt = agentManager._promptEntry, origCompact = agentManager._maybeCompact, origSettle = agentManager.settlePendingAsk;
    let dispatched = 0;
    agentManager.settlePendingAsk = () => false;
    agentManager._maybeCompact = async () => {};
    agentManager._promptEntry = async () => { dispatched += 1; };
    const makeEntry = () => ({
      clientId: "cancel_test", busy: false, compacting: false, queuedCount: 0, chainDepth: 0, chainGeneration: 0,
      promptChain: Promise.resolve(), compactionPromise: null,
      channel: { seq: 0, history: [], emitter: new EventEmitter(), streamId: "s", historyLimit: 0, lastEmitAt: 0 },
      session: { steer() {} },
    });
    try {
      const cancelledRun = newRun({ goal: "被取消的 A" });
      requestRunCancellation(cancelledRun.id, "取消");
      await agentManager._enqueuePrompt(makeEntry(), { text: "追加", images: [], effort: null, references: [], runContext: { runId: cancelledRun.id, userAppended: true } });
      assert.equal(dispatched, 0, "取消 Run 的排队追加不得派发 _promptEntry");

      const freshRun = newRun({ goal: "独立新 B" });
      await agentManager._enqueuePrompt(makeEntry(), { text: "新任务", images: [], effort: null, references: [], runContext: { runId: freshRun.id, userAppended: false } });
      assert.equal(dispatched, 1, "独立新 Run（不同 runId）照常派发，不受取消 Run 影响");
    } finally {
      agentManager._promptEntry = origPrompt;
      agentManager._maybeCompact = origCompact;
      agentManager.settlePendingAsk = origSettle;
    }
  });

  await testAsync("取消单条 Run：只收尾一次（cancelled + 一次 run_finished）", async () => {
    const emitted = [];
    const { 创建执行句柄 } = await import("../server/执行句柄.mjs");
    const promptCalls = [];
    const resolvers = [];
    const manager = {
      promptWithContext(key, text, images, effort, references, runContext) {
        promptCalls.push({ runContext });
        return new Promise((resolve) => { resolvers[promptCalls.length - 1] = resolve; });
      },
      runtimeHealth: () => null,
      runtimeSnapshot: () => null,
      abort: async () => ({ ok: true, cancelled: true, runtimeAborted: true }),
      resolveLiveEntry: () => null,
    };
    const handle = 创建执行句柄({
      agentManager: manager,
      runs: { beginRun, recordRunEvent, finishRun, getRun, listRuns, requestRunCancellation, listRunArtifacts: () => [], validatableRunArtifacts: () => [], snapshotWorkspace: async () => [] },
      waitForFlush: async () => {},
      validateArtifacts: () => [],
      validateStagedArtifacts: () => [],
      timing: { markRunTiming() {}, attachRunTimingMeta() {}, attachRunTimingSpans() {} },
      emit: (entry, type, data) => { emitted.push({ type, runId: data?.runId || null }); },
    });
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "取消收尾工作区-"));
    const entry = { busy: false, activeRunId: null, clientId: "E", threadId: "T3", workspace: ws, session: { sessionId: "S3" } };
    const ctx = { key: "E", client: "E", thread: "T3", runWorkspace: ws, task: { mode: "agent", goal: "cancel" }, resolved: [] };
    const one = await handle.执行("solo-cancel", { ...ctx, entry });
    requestRunCancellation(one.runId, "取消");
    resolvers[0]();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getRun(one.runId).status, "cancelled", "单条 Run 取消应终态为 cancelled");
    assert.equal(emitted.filter((e) => e.type === "run_finished").length, 1, "取消只发一次 run_finished");
    try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}
  });

  await testAsync("压缩等待期间取消：压缩返回后跳过派发（不进入 _promptEntry）", async () => {
    const { agentManager } = await import("../server/agent.mjs");
    const origPrompt = agentManager._promptEntry, origCompact = agentManager._maybeCompact, origSettle = agentManager.settlePendingAsk;
    let dispatched = 0;
    let releaseCompact;
    const compactGate = new Promise((r) => { releaseCompact = r; });
    agentManager.settlePendingAsk = () => false;
    agentManager._maybeCompact = async () => { await compactGate; }; // 挂起压缩
    agentManager._promptEntry = async () => { dispatched += 1; };
    const makeEntry = () => ({
      clientId: "compact_cancel", busy: false, compacting: false, queuedCount: 0, chainDepth: 0, chainGeneration: 0,
      promptChain: Promise.resolve(), compactionPromise: null,
      channel: { seq: 0, history: [], emitter: new EventEmitter(), streamId: "s", historyLimit: 0, lastEmitAt: 0 },
      session: { steer() {} },
    });
    try {
      const run = newRun({ goal: "压缩挂起取消" });
      const entry = makeEntry();
      // 入队：出队后第一次检查通过（未取消），进入 _maybeCompact 挂起。
      const op = agentManager._enqueuePrompt(entry, { text: "追加", images: [], effort: null, references: [], runContext: { runId: run.id, userAppended: true } });
      await new Promise((r) => setTimeout(r, 20)); // 等 _maybeCompact 进入挂起
      requestRunCancellation(run.id, "压缩期间取消");
      releaseCompact();
      await op;
      assert.equal(dispatched, 0, "压缩期间取消后不得派发 _promptEntry");
    } finally {
      agentManager._promptEntry = origPrompt;
      agentManager._maybeCompact = origCompact;
      agentManager.settlePendingAsk = origSettle;
    }
  });
}

// ---------- 清理 ----------
try {
  for (const id of createdRunIds) {
    try { fs.rmSync(path.join(base, "runs", `${id}.json`), { force: true }); } catch {}
  }
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
} catch {}

if (failed) {
  console.error("\n待办计划回归：有失败");
  process.exit(1);
}
console.log("\n待办计划回归：全部通过");
