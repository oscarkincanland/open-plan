/**
 * 待办计划补建提醒判定（纯函数，可单测）。
 *
 * 背景（2026-12-16 二修）：复杂度预测 `simple` 只是预测、不是禁令——真实多步任务
 * 即使被标记为 simple 也应建计划。模型持续「实质多步执行」却没有 todo 计划时，
 * 给有限次数的补建提醒（有上限、不循环）；简单问答/单步/纯只读/无工具任务与终态 Run
 * 一律不提醒。
 *
 * 「实质多步」只统计非只读工具的真实调用次数（排除预置 workflow 步骤与合成 main 步骤）；
 * 三次 read 等纯只读检索绝不提醒。本模块只做判定，不接触 Run/SSE/会话；
 * 投递由 server/agent.mjs 的 maybeRemindTodoPlan 负责。
 */

import { isMutatingOfficecli } from "./office规范/OfficeCLI调用规约.mjs";

/** 只读工具：不构成「实质多步」，纯只读检索绝不触发补建提醒。 */
export const READ_ONLY_TOOL_NAMES = new Set([
  "read", "grep", "find", "ls", "ask_user",
  "kb_search", "kb_read", "context_read", "skills_search", "skills_read",
  "env_probe", "web_search", "web_fetch", "preview_read",
  "map_read", "map_read_state", "map_datasets", "map_layer_info", "map_analyze", "map_clear_analysis",
  "cad_read", "canvas_read", "chart_read", "board_read", "data_read",
  "job_status", "ui_state", "ui_action",
]);

/** 判断工具名是否为只读工具（不区分大小写）。 */
export function isReadOnlyTool(name) {
  const key = String(name || "").trim().toLowerCase();
  return key ? READ_ONLY_TOOL_NAMES.has(key) : false;
}

/**
 * 判断一次工具调用是否为「实质（非只读）」调用——用于补建提醒的实质工具计数。
 *
 * - 已知只读工具名（read/grep/find/ls/kb_* 与 map_* 等）→ 非实质；
 * - `officecli`：按子命令判定（get/query/view/validate/dump/help/watch/unwatch 等只读子命令非实质，
 *   add/set/batch/edit/import/remove/delete 等写命令计入；未知子命令按写处理）；
 * - MCP 工具：按服务端注解 `readOnlyHint===true && destructiveHint!==true` 判定（不按名字猜），
 *   传入 `mcpReadOnlyNames`（即 entry.mcpReadOnlyToolNames）；
 * - 其余工具视为实质。
 */
export function isSubstantiveToolCall({ name = "", args = "", mcpReadOnlyNames = [] } = {}) {
  const key = String(name || "").trim().toLowerCase();
  if (!key) return false;
  if (READ_ONLY_TOOL_NAMES.has(key)) return false;
  if (key === "officecli") {
    // ev.args 可能是字符串（单参数工具）或 { args: "..." } 对象；统一取命令文本后按只读白名单判定。
    const argText = typeof args === "string" ? args : (args && typeof args === "object" ? String(args.args ?? args.command ?? "") : "");
    return isMutatingOfficecli(argText);
  }
  const readOnlyMcp = mcpReadOnlyNames instanceof Set
    ? mcpReadOnlyNames.has(String(name))
    : Array.isArray(mcpReadOnlyNames) && mcpReadOnlyNames.some((n) => String(n) === String(name));
  if (readOnlyMcp) return false;
  return true;
}

/** 同 Run 无计划时最多提醒次数（有上限，避免刷屏/循环）。 */
export const TODO_PLAN_REMIND_MAX = 2;
/** 至少多少次「实质（非只读）工具调用」才视为持续多步执行。 */
export const TODO_PLAN_REMIND_MIN_TOOLS = 3;

/**
 * @param {object} options
 * @param {string} [options.mode] 运行模式（chat/office/agent/review）
 * @param {boolean} [options.terminal] Run 是否已进入终态/取消中
 * @param {boolean} [options.hasPlan] 是否有结构化计划（todos 非空；空清单一律视为无计划，不论旧 todoVersion 字段）
 * @param {number} [options.substantiveToolCount] 非只读工具的真实调用次数（排除预置/合成步骤）
 * @param {number} [options.reminderCount] 已提醒次数
 * @returns {{ remind: boolean, nextCount: number, reason: string }}
 */
export function evaluateTodoPlanReminder({
  mode = "agent",
  terminal = false,
  hasPlan = false,
  substantiveToolCount = 0,
  reminderCount = 0,
} = {}) {
  // Chat 没有 todo 工具；Review 有独立审查流程，不在此提醒。
  if (mode === "chat" || mode === "review") return { remind: false, nextCount: reminderCount, reason: "mode-excluded" };
  // 已完成/失败/取消/恢复中不再提醒。
  if (terminal) return { remind: false, nextCount: reminderCount, reason: "terminal" };
  // 已有计划：不提醒，并把计数归零（计划后续被清空时允许再次有限提醒）。
  if (hasPlan) return { remind: false, nextCount: 0, reason: "has-plan" };
  // 有上限：达到上限后不再重复注入，避免提醒本身形成循环。
  const count = Math.max(0, Number(reminderCount) || 0);
  if (count >= TODO_PLAN_REMIND_MAX) return { remind: false, nextCount: count, reason: "remind-limit" };
  // 简单问答/单步/无实质工具任务不打扰：实质工具调用不足阈值时静默。
  if (Number(substantiveToolCount) < TODO_PLAN_REMIND_MIN_TOOLS) return { remind: false, nextCount: count, reason: "not-enough-substantive-tools" };
  return { remind: true, nextCount: count + 1, reason: "no-plan-multi-step" };
}

/**
 * 该 prompt 是否触发「追加指令重评计划」：只有真实用户追加（执行句柄 admission 时以 steeringRun
 * 判定并显式传入 runContext.userAppended）才成立；内部 steer 通知（session.steer/followUp）不经
 * prompt 派发，不会带该标志。恢复续跑（index.mjs 的 continuation）不传 userAppended，恒为 false。
 */
export function shouldReevaluateTodoPlan(runContext) {
  return Boolean(runContext?.userAppended);
}

/** 追加指令时注入模型正文前的重评提示文案（真实 _promptEntry 使用，可单测）。 */
export function buildUserAppendPrompt(text) {
  return [
    "[系统提醒] 收到新的追加指令。请先评估当前结构化待办（todo）是否仍适用；若原计划不覆盖新要求、或尚无计划，请用 `todo` 补建/更新完整清单后再继续执行。",
    String(text ?? ""),
  ].join("\n");
}
