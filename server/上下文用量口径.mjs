/**
 * 上下文用量的服务端口径（真正空 / 未知 / 已知）与数值提取。
 *
 * 2026-12-16 F-II：把"真实 0 / 未知 / 过期"从散落的 `Number(x) || 0` 里抽出来，
 * 由纯函数统一判定，agent.mjs 的 usageSnapshot / stats / context_usage 共用，
 * 回归测试直接导入本模块验证，不再依赖服务进程。
 */
export const USAGE_STATE = Object.freeze({
  KNOWN: "known",
  ZERO: "zero",
  UNKNOWN: "unknown",
});

function finiteNonNegative(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 从规范化 usage 提取上下文占用：优先显式 contextTokens/context，其次输入 + 缓存读写，
 * 不含输出 token（输出不是上下文占用）。
 */
export function contextTokensFromNormalizedUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const explicit = finiteNonNegative(usage.contextTokens ?? usage.context);
  const input = finiteNonNegative(usage.inputTokens ?? usage.input) ?? 0;
  const cacheRead = finiteNonNegative(usage.cacheReadTokens ?? usage.cacheRead ?? usage.cache_read) ?? 0;
  const cacheWrite = finiteNonNegative(usage.cacheWriteTokens ?? usage.cacheWrite ?? usage.cache_write) ?? 0;
  const sum = input + cacheRead + cacheWrite;
  if (explicit !== null && explicit > 0) return explicit;
  if (sum > 0) return sum;
  if (explicit === 0) return 0;
  return null;
}

/**
 * 解析会话快照的用量三态。
 * 优先级：Pi SDK getContextUsage 精确值（>0）→ 最后一次规范化 usage（输入+缓存）→
 * 最近一次压缩成功后的估计值 → 恢复/导入的字符估算；以上都没有时，
 * 只有"没有任何消息也没有恢复字符数"才判定为真实空会话（zero），否则是未知（unknown）。
 */
export function resolveUsageSnapshotState({
  sdkTokens = null,
  lastUsageContext = null,
  compactedTokens = null,
  estimatedTokens = 0,
  contextChars = 0,
  messageCount = 0,
} = {}) {
  const sdk = finiteNonNegative(sdkTokens);
  const last = finiteNonNegative(lastUsageContext);
  const compacted = finiteNonNegative(compactedTokens);
  const estimated = Math.max(0, Math.ceil(Number(estimatedTokens) || 0));
  if (sdk !== null && sdk > 0) {
    return { usageState: USAGE_STATE.KNOWN, contextTokens: sdk, contextSource: "pi-sdk" };
  }
  if (last !== null && last > 0) {
    return { usageState: USAGE_STATE.KNOWN, contextTokens: last, contextSource: "last-usage" };
  }
  if (compacted !== null && compacted > 0) {
    return { usageState: USAGE_STATE.KNOWN, contextTokens: compacted, contextSource: "compaction-estimate" };
  }
  if (estimated > 0) {
    return { usageState: USAGE_STATE.KNOWN, contextTokens: estimated, contextSource: "char-estimate" };
  }
  if (Number(messageCount) === 0 && Number(contextChars) === 0) {
    return { usageState: USAGE_STATE.ZERO, contextTokens: 0, contextSource: "empty" };
  }
  return { usageState: USAGE_STATE.UNKNOWN, contextTokens: null, contextSource: "unknown" };
}

/**
 * 解析 Pi SDK 的 compaction_end 事件载荷。真实成功事件的 tokensBefore/estimatedTokensAfter
 * 挂在 ev.result 下；失败/中止时 ev.result === undefined。
 */
export function parseCompactionEndEvent(ev = {}) {
  const result = ev?.result && typeof ev.result === "object" ? ev.result : null;
  const aborted = ev?.aborted === true || !result;
  const tokensBefore = Number(result?.tokensBefore ?? ev?.tokensBefore ?? 0) || 0;
  const estimatedTokensAfter = Number(result?.estimatedTokensAfter ?? ev?.estimatedTokensAfter ?? 0) || 0;
  return {
    aborted,
    tokensBefore,
    estimatedTokensAfter: aborted ? 0 : estimatedTokensAfter,
    messageCount: Number(ev?.messagesBefore ?? ev?.messageCount ?? 0) || 0,
    errorMessage: aborted ? String(ev?.errorMessage || "").slice(0, 300) || null : null,
  };
}
