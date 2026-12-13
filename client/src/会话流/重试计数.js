/**
 * 重试计数（批次 4 / C1，方案 docs/plans/2026-12-12-003）。
 *
 * 口径：同一工具、同参数指纹、连续调用且前次失败 → 计 1 次重试；只看本轮（调用方只喂本轮事件）。
 * 指纹与 server/运行预算.mjs 的 fingerprintArgs 同口径（键排序 + 稳定序列化）——
 * 这里不取 sha1：相等性判据相同即可，避免在前端引入同步哈希；两处「同参数」判定不会分叉。
 */
export function stableStringify(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item, seen)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key], seen)}`).join(",")}}`;
}

/** 工具参数在事件里可能是对象或 JSON 字符串；解析失败按原文比较。 */
function parseArgs(args) {
  if (args && typeof args === "object") return args;
  const text = String(args ?? "").trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

/**
 * 从本轮事件里数出重试次数。
 * 只信 tool_start + tool_end 的配对：开始事件被回放窗口裁掉时无法证明「同参数」，不计数。
 */
export function countToolRetries(events = []) {
  const starts = new Map();
  const ended = new Set();
  let retries = 0;
  let last = null;
  for (const event of Array.isArray(events) ? events : []) {
    const type = String(event?.type || "");
    const data = event?.data || {};
    if (type === "tool_start") {
      const id = String(data.toolCallId || "");
      if (id) starts.set(id, { name: String(data.name || ""), fingerprint: stableStringify(parseArgs(data.input)) });
      continue;
    }
    if (type !== "tool_end") continue;
    const id = String(data.toolCallId || "");
    if (id && ended.has(id)) continue; // 重连回放的重复终帧不重复计数
    if (id) ended.add(id);
    const start = id ? starts.get(id) : null;
    if (!start) continue;
    const failed = data.isError === true;
    if (last && last.name === start.name && last.fingerprint === start.fingerprint && last.failed) retries += 1;
    last = { name: start.name, fingerprint: start.fingerprint, failed };
  }
  return retries;
}

/** 折叠页脚文案：无重试时返回空串（不显示 0 次）。 */
export function formatRetryText(count) {
  const value = Number(count) || 0;
  return value > 0 ? `重试 ${value} 次` : "";
}
