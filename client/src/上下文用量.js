/**
 * 上下文用量展示口径（2026-12-16 F-II）：真零 / 未知 / 已知 / 旧值。
 *
 * 旧实现用 `Number(x) || 0` 把"未知"和"真零"压成同一个 0%，导致冷启/发送/
 * 压缩/仅 output 的 stats 都把占用圈打回 0% 0。这里用纯函数统一四态与数值，
 * ChatPanel 与回归测试共用，避免多处各自计算。
 */
export const USAGE_STATE = Object.freeze({
  KNOWN: "known",
  ZERO: "zero",
  UNKNOWN: "unknown",
  STALE: "stale",
});
const VALID_STATES = new Set(Object.values(USAGE_STATE));

export function normalizeUsageState(value) {
  const state = String(value || "");
  return VALID_STATES.has(state) ? state : "";
}

/** 解析展示态；历史数据没有 usageState 时按是否真的算得出上下文来推断，不再默认 0。 */
export function resolveContextUsageState(usage, fallback = USAGE_STATE.UNKNOWN) {
  if (!usage || typeof usage !== "object") return fallback;
  const explicit = normalizeUsageState(usage.usageState);
  if (explicit) return explicit;
  const raw = usage.contextTokens ?? usage.context;
  if (raw !== null && raw !== undefined && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n > 0 ? USAGE_STATE.KNOWN : USAGE_STATE.UNKNOWN;
  }
  const input = Number(usage.inputTokens ?? usage.input ?? 0) || 0;
  const cacheRead = Number(usage.cacheReadTokens ?? usage.cacheRead ?? usage.cache_read ?? 0) || 0;
  const cacheWrite = Number(usage.cacheWriteTokens ?? usage.cacheWrite ?? usage.cache_write ?? 0) || 0;
  if (input + cacheRead + cacheWrite > 0) return USAGE_STATE.KNOWN;
  return fallback;
}

export function usageDetails(usage) {
  const input = Number(usage?.inputTokens ?? usage?.input ?? 0) || 0;
  const output = Number(usage?.outputTokens ?? usage?.output ?? 0) || 0;
  const cacheRead = Number(usage?.cacheReadTokens ?? usage?.cacheRead ?? usage?.cache_read ?? 0) || 0;
  const cacheWrite = Number(usage?.cacheWriteTokens ?? usage?.cacheWrite ?? usage?.cache_write ?? 0) || 0;
  const rawContext = usage?.contextTokens ?? usage?.context;
  const context = Number(rawContext ?? 0) || input + cacheRead + cacheWrite;
  const state = resolveContextUsageState(usage);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    context: state === USAGE_STATE.UNKNOWN ? 0 : context,
    state,
    contextKnown: state !== USAGE_STATE.UNKNOWN,
  };
}

/** 服务端 `/api/agent/runtime` 的 usage 快照 → 前端 usage 对象（含三态与窗口/压缩元数据）。 */
export function buildUsageFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const base = snapshot.usage && typeof snapshot.usage === "object" ? { ...snapshot.usage } : {};
  const snapshotTokensRaw = snapshot.contextTokens;
  const snapshotTokens = snapshotTokensRaw !== null && snapshotTokensRaw !== undefined && Number.isFinite(Number(snapshotTokensRaw))
    ? Number(snapshotTokensRaw)
    : null;
  let state = normalizeUsageState(snapshot.usageState);
  if (!state) {
    // 兼容旧服务端/夹具：没有 usageState 时按字段推断。
    const usageContext = Number(snapshot.usage?.contextTokens ?? snapshot.usage?.context ?? NaN);
    if (snapshot.usage && ((Number.isFinite(usageContext) && usageContext > 0) || (snapshotTokens !== null && snapshotTokens > 0))) state = USAGE_STATE.KNOWN;
    else if (Number(snapshot.estimatedContextTokens) > 0) state = USAGE_STATE.KNOWN;
    else if (!snapshot.usage && Number(snapshot.contextChars) === 0) state = USAGE_STATE.ZERO;
    else state = USAGE_STATE.UNKNOWN;
  }
  if (state === USAGE_STATE.UNKNOWN) {
    base.contextTokens = null;
    base.context = null;
  } else if (snapshotTokens !== null) {
    base.contextTokens = snapshotTokens;
    base.context = snapshotTokens;
  } else if (state === USAGE_STATE.ZERO) {
    base.contextTokens = 0;
    base.context = 0;
  }
  base.usageState = state;
  base.contextSource = snapshot.contextSource
    || (state === USAGE_STATE.ZERO ? "empty" : state === USAGE_STATE.UNKNOWN ? "unknown" : "estimated");
  base.contextWindow = snapshot.contextWindow;
  base.compactThreshold = snapshot.compactThreshold;
  base.compactionMode = snapshot.compactionMode;
  base.compactThresholdSource = snapshot.compactThresholdSource;
  base.compactionReserveTokens = snapshot.compactionReserveTokens;
  base.compactionKeepRecentTokens = snapshot.compactionKeepRecentTokens;
  return base;
}

/**
 * 收到 SSE `stats` 时合并上下文占用：
 * 优先用服务端显式 `contextTokens`；其次 tokens 内的 context/contextTokens；
 * 再次输入+缓存求和；仅 output 的残缺 stats 不得把已知值压成 0 —— 保留上一已知值并标 stale，
 * 上一值也没有则置 unknown。
 */
export function usageFromStatsEvent(previousUsage, data = {}) {
  const tokens = data?.tokens && typeof data.tokens === "object" ? data.tokens : {};
  const serverRaw = data?.contextTokens;
  const serverTokens = serverRaw !== null && serverRaw !== undefined && serverRaw !== "" && Number.isFinite(Number(serverRaw))
    ? Number(serverRaw)
    : null;
  const tokensRaw = tokens.contextTokens ?? tokens.context;
  const tokensContext = tokensRaw !== null && tokensRaw !== undefined && tokensRaw !== "" && Number.isFinite(Number(tokensRaw))
    ? Number(tokensRaw)
    : null;
  const breakdown = (Number(tokens.inputTokens ?? tokens.input ?? 0) || 0)
    + (Number(tokens.cacheReadTokens ?? tokens.cacheRead ?? 0) || 0)
    + (Number(tokens.cacheWriteTokens ?? tokens.cacheWrite ?? 0) || 0);
  const prevState = resolveContextUsageState(previousUsage);
  const prevTokens = Number(previousUsage?.contextTokens ?? previousUsage?.context ?? 0) || 0;
  const hasPrev = (prevState === USAGE_STATE.KNOWN || prevState === USAGE_STATE.STALE) && prevTokens > 0;
  let next;
  if (serverTokens !== null && serverTokens > 0) {
    next = { context: serverTokens, contextTokens: serverTokens, usageState: USAGE_STATE.KNOWN, contextSource: data?.contextSource || "pi-sdk" };
  } else if (tokensContext !== null && tokensContext > 0) {
    next = { context: tokensContext, contextTokens: tokensContext, usageState: USAGE_STATE.KNOWN, contextSource: data?.contextSource || "last-usage" };
  } else if (breakdown > 0) {
    next = { context: breakdown, contextTokens: breakdown, usageState: USAGE_STATE.KNOWN, contextSource: data?.contextSource || "last-usage" };
  } else if (hasPrev) {
    next = { context: prevTokens, contextTokens: prevTokens, usageState: USAGE_STATE.STALE, contextSource: "stale" };
  } else {
    next = { context: null, contextTokens: null, usageState: USAGE_STATE.UNKNOWN, contextSource: "unknown" };
  }
  return {
    ...tokens,
    ...next,
    contextWindow: previousUsage?.contextWindow,
    compactThreshold: previousUsage?.compactThreshold,
    compactionMode: previousUsage?.compactionMode,
    compactThresholdSource: previousUsage?.compactThresholdSource,
    compactionReserveTokens: previousUsage?.compactionReserveTokens,
    compactionKeepRecentTokens: previousUsage?.compactionKeepRecentTokens,
  };
}

/** 收到 SSE `context_usage`（回合边界 Pi SDK 精确值）时合并；null/0 视为无信息，忽略。 */
export function usageFromContextUsageEvent(previousUsage, data = {}) {
  const raw = data?.contextTokens;
  const tokens = raw !== null && raw !== undefined && raw !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(tokens) || tokens <= 0) return previousUsage || null;
  const base = previousUsage && typeof previousUsage === "object" ? { ...previousUsage } : {};
  const source = String(data?.source || "");
  return {
    ...base,
    context: tokens,
    contextTokens: tokens,
    usageState: USAGE_STATE.KNOWN,
    contextSource: source && source !== "unavailable" ? source : "pi-sdk",
    ...(Number(data?.contextWindow) > 0 ? { contextWindow: Number(data.contextWindow) } : {}),
  };
}

/** 收到 SSE `context_compacted`：失败/中止保留旧值；成功用 estimatedTokensAfter；估算缺失标未知。 */
export function usageFromCompactionEvent(previousUsage, data = {}) {
  const base = previousUsage && typeof previousUsage === "object" ? { ...previousUsage } : {};
  if (data?.aborted === true) {
    if (base.usageState) return base;
    return { ...base, contextTokens: null, context: null, usageState: USAGE_STATE.UNKNOWN, contextSource: "unknown_after_compaction" };
  }
  const estimated = Number(data?.estimatedTokensAfter || 0) || 0;
  if (estimated > 0) {
    return {
      ...base,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      context: estimated,
      contextTokens: estimated,
      usageState: USAGE_STATE.KNOWN,
      contextSource: "compaction-estimate",
    };
  }
  return {
    ...base,
    context: null,
    contextTokens: null,
    usageState: USAGE_STATE.UNKNOWN,
    contextSource: "unknown_after_compaction",
  };
}


/** 2026-12-16 返工：stats 是否带有真实用量信号（空 stats / 全零不视为新用量事件，不推进版本）。 */
export function statsEventHasUsageSignal(data = {}) {
  const tokens = data?.tokens && typeof data.tokens === "object" ? data.tokens : {};
  const values = [
    tokens.inputTokens, tokens.input, tokens.outputTokens, tokens.output,
    tokens.cacheReadTokens, tokens.cacheRead, tokens.cacheWriteTokens, tokens.cacheWrite,
    tokens.contextTokens, tokens.context, tokens.totalTokens, tokens.total, data?.contextTokens,
  ];
  return values.some((value) => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value)) && Number(value) > 0);
}

/** 2026-12-16 返工：context_usage 是否带有可用的精确上下文值（null/0 不推进版本、不改状态）。 */
export function contextUsageEventHasSignal(data = {}) {
  const raw = data?.contextTokens;
  return raw !== null && raw !== undefined && raw !== "" && Number.isFinite(Number(raw)) && Number(raw) > 0;
}
