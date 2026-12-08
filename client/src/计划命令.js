/**
 * `/plan` 命令解析与忙态/只读边界决策（2026-12-07-005）。
 *
 * 纯函数、零 React：ChatPanel 只负责把决策落到 UI 与 send；
 * 这里保证命令解析、忙碌拦截、forcedMode 边界可被单测直接覆盖。
 */

const PLAN_COMMAND_RE = /^\/plan(?:\s|$)/i;

/**
 * @param {string} text 用户输入原文（可含前后空白）
 * @returns {{kind:"none"|"help"|"cancel"|"run"|"task", task?:string}}
 */
export function parsePlanCommand(text) {
  const raw = String(text || "").trim();
  if (!PLAN_COMMAND_RE.test(raw)) return { kind: "none" };
  const rest = raw.replace(PLAN_COMMAND_RE, "").trim();
  if (!rest) return { kind: "help" };
  if (/^(?:cancel|取消)$/i.test(rest)) return { kind: "cancel" };
  if (/^(?:run|go|执行)$/i.test(rest)) return { kind: "run" };
  return { kind: "task", task: rest };
}

/**
 * 生成计划前的忙态判断：忙碌时不能把计划丢进普通队列/上下文注入。
 * @param {{busy?:boolean}} input
 */
export function decidePlanGenerate({ busy = false } = {}) {
  return busy ? { action: "busy" } : { action: "generate" };
}

/**
 * 执行计划前的边界判断。
 * @param {{planPending?:boolean, forcedMode?:string, busy?:boolean, editMode?:string}} input
 * @returns {{action:"empty"|"readonly"|"busy"|"execute", nextMode?:string, switchToWork?:boolean}}
 */
export function decidePlanRun({ planPending = false, forcedMode = "", busy = false, editMode = "" } = {}) {
  if (!planPending) return { action: "empty" };
  const forced = String(forcedMode || "").toLowerCase();
  if (forced && forced !== "agent") return { action: "readonly" };
  if (busy) return { action: "busy" };
  return {
    action: "execute",
    nextMode: forced || "agent",
    switchToWork: !forced && String(editMode || "").toLowerCase() !== "agent",
  };
}
