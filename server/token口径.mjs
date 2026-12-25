/**
 * Token 用量事件归集（2026-12-07，方案 2026-12-07-006 §4.1）
 *
 * 背景：`stats` 事件的真实形状是 `{ tokens: {...}, cost, contextUsage }`，
 * 历史 Goal 聚合却读扁平 `data.totalTokens`，导致 token 预算恒为 0；
 * 测试又用扁平假数据，掩盖了差异。这里把「从事件读用量」收敛成一个纯函数，
 * 字段映射复用 `用量归集.normalizeUsageRecord`，避免再维护第三份别名表。
 */
import { normalizeUsageRecord } from "./用量归集.mjs";

/**
 * 从一条 stats/usage 事件的 data 中解析用量。
 * 兼容：真实嵌套 `{ tokens: {...} }`、`{ usage: {...} }` 与历史扁平形状。
 * @returns {{input:number, output:number, cacheRead:number, cacheWrite:number, totalTokens:number}|null}
 */
export function usageFromEventData(data = {}) {
  if (!data || typeof data !== "object") return null;
  const source = data.tokens && typeof data.tokens === "object"
    ? data.tokens
    : (data.usage && typeof data.usage === "object" ? data.usage : data);
  const record = normalizeUsageRecord({ usage: source });
  const input = Number(record.inputTokens) || 0;
  const output = Number(record.outputTokens) || 0;
  const cacheRead = Number(record.cacheReadTokens) || 0;
  const cacheWrite = Number(record.cacheWriteTokens) || 0;
  const componentTotal = input + output + cacheRead + cacheWrite;
  const explicitTotal = Number(record.totalTokens);
  // 显式 total 为 0 但分量非零时回退分量求和（provider 偶发只给 0）。
  const totalTokens = Number.isFinite(explicitTotal) && explicitTotal > 0 ? explicitTotal : componentTotal;
  if (!(input || output || cacheRead || cacheWrite || totalTokens)) return null;
  return { input, output, cacheRead, cacheWrite, totalTokens };
}

/**
 * 汇总事件流里的 stats/usage 事件，返回本轮累计 token。
 * 只做求和，不去重——去重由发射端（agent.mjs emitUsage）按消息身份完成，
 * 避免同一最终 assistant message 在 message_end 与 agent_end 各记一次。
 */
export function sumUsageEvents(events = []) {
  return sumUsageBreakdown(events).totalTokens;
}

/**
 * 汇总输入/输出/缓存明细，供 Run 终态落盘一份「历史可回放」的用量快照。
 * 列表接口会按字节预算裁剪 events，只有 events 里的 stats 无法保证刷新后完整；
 * 这份快照与 events 一起保存，前端历史回退优先用它。
 */
export function sumUsageBreakdown(events = []) {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, statsEvents: 0 };
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || (event.type !== "stats" && event.type !== "usage")) continue;
    const usage = usageFromEventData(event.data || {});
    if (!usage) continue;
    totals.input += usage.input;
    totals.output += usage.output;
    totals.cacheRead += usage.cacheRead;
    totals.cacheWrite += usage.cacheWrite;
    totals.totalTokens += usage.totalTokens;
    totals.statsEvents += 1;
  }
  return totals;
}

/**
 * 用量指纹：用于测试与诊断（不单独参与去重决策）。
 */
export function usageFingerprint(usage = {}) {
  const record = normalizeUsageRecord({ usage });
  return [
    Number(record.inputTokens) || 0,
    Number(record.outputTokens) || 0,
    Number(record.cacheReadTokens) || 0,
    Number(record.cacheWriteTokens) || 0,
    Number(record.totalTokens) || 0,
  ].join(":");
}

/**
 * 去重键：Pi 的 AssistantMessage **没有 id 字段**（types.d.ts 只给 role/content/usage/
 * stopReason/timestamp）。所以不能用 `message.id`；这里用「id/responseId + timestamp +
 * 用量指纹」。message_end 与 agent_end 指向同一最终 assistant message 时键一致；
 * 不同回合 timestamp 不同，不会误杀。
 *
 * @returns {string} 空串表示无法构造稳定键（此时不去重，宁多记不误杀）。
 */
export function usageDedupeKey({ message = null, usage = null, timestamp = "" } = {}) {
  const id = String(message?.id || message?.responseId || message?.messageId || "");
  const stamp = String(timestamp || message?.timestamp || message?.createdAt || "");
  if (!id && !stamp) return "";
  const fingerprint = usageFingerprint(usage || message?.usage || {});
  return `msg:${id}:${stamp}:${fingerprint}`;
}
