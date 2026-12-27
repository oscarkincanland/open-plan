/**
 * 子 Agent 概览（方案 2026-12-15-005）。
 *
 * 输入框上方状态条的数据来源与展示文案都收在这里：
 *   - `collectSubagentStripItems(messages)` 纯函数，可直接单测；
 *   - `SUBAGENT_ROLE_LABELS` / `SUBAGENT_STATUS_LABELS` 是会话流卡片、子代理详情面板、
 *     状态条共用的**唯一**角色/状态字典（此前 ChatPanel 与详情面板各有一份）。
 *
 * 数据口径：只看**最后一条消息**（必须是助手侧）里的 subagent blocks。
 *   - 最后一条是用户消息（新轮已发出、助手占位还没建）→ 返回空数组，不残留上一轮 Agent；
 *   - 最后一条助手消息没有子代理 → 返回空数组（状态条不渲染）。
 */

export const SUBAGENT_ROLE_LABELS = Object.freeze({
  scout: "资料探索",
  reviewer: "审阅",
  planner: "方案拆解",
  verifier: "独立核验",
  worker: "执行",
  pipeline_planner: "规划结构",
  pipeline_writer: "撰写正文",
});

export const SUBAGENT_STATUS_LABELS = Object.freeze({
  planned: "已编排",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
});

/** 终态：不再占用执行中的状态点。 */
export function isSubagentTerminal(status = "") {
  return ["completed", "failed", "cancelled"].includes(String(status || ""));
}

/** 角色标签：未知角色回落到「只读任务」，与既有卡片文案一致。 */
export function subagentRoleLabel(role = "") {
  return SUBAGENT_ROLE_LABELS[String(role || "")] || "只读任务";
}

/** 状态标签：未知状态按「执行中」处理，避免状态条出现空白。 */
export function subagentStatusLabel(status = "") {
  return SUBAGENT_STATUS_LABELS[String(status || "")] || "执行中";
}

/**
 * 从消息列表取最后一条助手消息的子代理 blocks，转成状态条条目。
 * @param {Array<{role?:string, blocks?:Array}>} messages
 * @returns {Array<{id:string, block:object, role:string, name:string, status:string, activity:string, agentIcon:string, agentColor:string}>}
 */
export function collectSubagentStripItems(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  let index = list.length - 1;
  // 系统提示类消息不承载子代理，跳过它们再判断最后一条实体消息。
  while (index >= 0 && list[index]?.role === "system") index -= 1;
  const last = index >= 0 ? list[index] : null;
  if (!last || last.role === "user") return [];
  const blocks = Array.isArray(last.blocks) ? last.blocks : [];
  return blocks
    .filter((block) => block?.type === "subagent" && block.id)
    .map((block) => ({
      id: String(block.id),
      block,
      role: String(block.role || "scout"),
      name: String(block.agentName || "").trim(),
      status: String(block.status || "running"),
      activity: String(block.activity || "").trim(),
      agentIcon: String(block.agentIcon || ""),
      agentColor: String(block.agentColor || ""),
    }));
}
