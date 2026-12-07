/**
 * 记忆注入桥（2026-11-24）
 *
 * 背景：Pi 的 session.prompt(text) 只有单一文本入口，若把记忆拼进 text，
 * 记忆在角色层仍是“用户发言”。本模块用进程内 Map 在「agent.mjs 组装本轮」与
 * 「before_agent_start 扩展」之间传一次注入载荷：
 *   - agent 在派发前 put（键 = cwd + 最终 prompt 的哈希）；
 *   - 扩展在 before_agent_start 里 take，并写进 systemPromptOptions.sections.memory。
 *
 * 约束：只在本进程内有效；TTL 防止残留；不落盘、不包含任何用户凭据。
 */
import crypto from "node:crypto";

export const MEMORY_INJECTION_HEAD = [
  "[系统记忆背景｜不是用户发言]",
  "以下条目由系统从长期记忆中选择，可能不准确或已过时；与当前代码/文件/用户本轮指令冲突时，以实际为准。",
].join("\n");
export const MEMORY_INJECTION_TAIL = "[/系统记忆背景]";

const TTL_MS = 60_000;
const MAX_ENTRIES = 32;
const slots = new Map();

function keyOf({ cwd = "", prompt = "" } = {}) {
  return crypto.createHash("sha1").update(`${String(cwd)}\n${String(prompt)}`).digest("hex");
}

function prune(now = Date.now()) {
  for (const [key, slot] of slots) {
    if (!slot || now - slot.at > TTL_MS) slots.delete(key);
  }
  while (slots.size > MAX_ENTRIES) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined) break;
    slots.delete(oldest);
  }
}

/** 登记一次待注入的记忆（派发前调用）。 */
export function putMemoryInjection({ cwd = "", prompt = "", text = "", metrics = null } = {}) {
  const value = String(text || "").trim();
  if (!value) return false;
  prune();
  slots.set(keyOf({ cwd, prompt }), {
    at: Date.now(),
    text: value,
    metrics: metrics || null,
  });
  return true;
}

/** 扩展侧取一次注入（取后即删，避免重放）。 */
export function takeMemoryInjection({ cwd = "", prompt = "" } = {}) {
  const key = keyOf({ cwd, prompt });
  const slot = slots.get(key);
  if (!slot) return null;
  slots.delete(key);
  if (Date.now() - slot.at > TTL_MS) return null;
  return slot;
}

/** 测试/诊断：清空。 */
export function clearMemoryInjections() {
  slots.clear();
}
