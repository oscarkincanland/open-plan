/**
 * Event Protocol V2：统一事件信封、通道代际与生命周期/增量分层。
 *
 * 背景：Runtime/会话重建会创建新的 event channel，其序号从 1 重新开始。
 * 前端若继续携带旧代际游标，新通道的前 N 个事件会在 SSE 出口被整段过滤。
 * 因此每个通道带有独立 streamId，前端按 thread + streamId 保存游标。
 *
 * 同时：token/thinking/tool_output 属于高频增量，历史窗口溢出时它们应
 * 先被淘汰；工具边界、错误、终态等生命周期事件必须保留，保证断线回放
 * 能重建完整执行轨迹。
 *
 * 事件清单本身来自 ./事件注册表.mjs（唯一事实来源），本文件只保留协议逻辑。
 */
import crypto from "node:crypto";
import { DELTA_EVENT_TYPES, LIFECYCLE_EVENT_TYPES } from "./事件注册表.mjs";

export const PROTOCOL_VERSION = 2;

export { DELTA_EVENT_TYPES, LIFECYCLE_EVENT_TYPES };

/** 通道历史默认上限（生命周期为主，增量可淘汰）。 */
export const CHANNEL_HISTORY_LIMIT = 4000;

export function createStreamId() {
  return `stream_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

/**
 * 计算 SSE 回放起始游标。
 *
 * - 客户端携带的 streamId 与服务端通道代际不一致（Runtime/会话重建）→ 清零；
 * - 客户端未携带代际但游标超过当前通道序号（旧代际遗留）→ 清零；
 * - 否则取请求游标。
 */
export function resolveReplayCursor({ clientStreamId = "", channelStreamId = "", lastId = 0, channelSeq = 0 } = {}) {
  const normalizedLastId = Number(lastId) > 0 ? Number(lastId) : 0;
  const generationChanged = Boolean(clientStreamId) && Boolean(channelStreamId) && clientStreamId !== channelStreamId;
  const unknownGeneration = !clientStreamId && normalizedLastId > Number(channelSeq || 0);
  if (generationChanged || unknownGeneration) return 0;
  return normalizedLastId;
}

/**
 * 通道历史内部状态（F-IV-2）：
 * 用生命周期 FIFO + 增量 FIFO 两个队列分别保存，再按进入顺序合并成对外的 history 视图。
 * 旧实现每写入一条事件都在 history 数组里 findIndex + splice，超 4000 条后
 * 最坏变成 O(n²)（审计实测 10,000 条增量 ≈99ms）。双队列淘汰是 O(1)，
 * 只在读取 channel.history 时惰性合并成普通数组，语义与旧实现一致：
 * 溢出时优先淘汰最早的增量事件，只有不存在增量时才 FIFO 淘汰生命周期事件。
 */
const historyStates = new WeakMap();

function resetHistoryState(channel, initial = []) {
  const state = {
    delta: [],
    deltaHead: 0,
    protected: [],
    protectedHead: 0,
    nextOrder: 0,
    version: 0,
    cache: null,
    cacheVersion: -1,
  };
  for (const event of Array.isArray(initial) ? initial : []) {
    const entry = { event, order: state.nextOrder++ };
    if (DELTA_EVENT_TYPES.has(event?.type)) state.delta.push(entry);
    else state.protected.push(entry);
  }
  state.version += 1;
  historyStates.set(channel, state);
  return state;
}

function compactQueue(queue, head) {
  if (head < 1024 || head * 2 < queue.length) return head;
  queue.splice(0, head);
  return 0;
}

function materializeHistory(channel) {
  const state = historyStates.get(channel);
  if (!state) return [];
  if (state.cache && state.cacheVersion === state.version) return state.cache;
  const merged = [];
  let deltaIndex = state.deltaHead;
  let protectedIndex = state.protectedHead;
  while (deltaIndex < state.delta.length || protectedIndex < state.protected.length) {
    const left = state.delta[deltaIndex];
    const right = state.protected[protectedIndex];
    if (!right || (left && left.order < right.order)) {
      merged.push(left.event);
      deltaIndex += 1;
    } else {
      merged.push(right.event);
      protectedIndex += 1;
    }
  }
  state.cache = merged;
  state.cacheVersion = state.version;
  return state.cache;
}

function legacyPushChannelEvent(channel, event) {
  const history = Array.isArray(channel.history) ? channel.history : (channel.history = []);
  history.push(event);
  const limit = Number(channel.historyLimit) > 0 ? Number(channel.historyLimit) : CHANNEL_HISTORY_LIMIT;
  const evictAt = (index) => {
    const [removed] = history.splice(index, 1);
    const removedId = Number(removed?.id || 0);
    if (removedId > Number(channel.maxEvictedId || 0)) channel.maxEvictedId = removedId;
  };
  while (history.length > limit) {
    const deltaIndex = history.findIndex((item) => DELTA_EVENT_TYPES.has(item?.type));
    if (deltaIndex >= 0) evictAt(deltaIndex);
    else evictAt(0);
  }
}

export function pushChannelEvent(channel, event) {
  let state = historyStates.get(channel);
  if (!state) {
    const initial = Array.isArray(channel.history) ? channel.history : [];
    state = resetHistoryState(channel, initial);
    // 将 channel.history 变成惰性物化视图；保留普通数组形态（Array.isArray / length / slice / 遍历均兼容）。
    try {
      Object.defineProperty(channel, "history", {
        configurable: true,
        enumerable: true,
        get() { return materializeHistory(channel); },
        set(value) { resetHistoryState(channel, Array.isArray(value) ? value : []); },
      });
    } catch {
      historyStates.delete(channel);
      return legacyPushChannelEvent(channel, event);
    }
  }
  const entry = { event, order: state.nextOrder++ };
  if (DELTA_EVENT_TYPES.has(event?.type)) state.delta.push(entry);
  else state.protected.push(entry);
  state.version += 1;
  const limit = Number(channel.historyLimit) > 0 ? Number(channel.historyLimit) : CHANNEL_HISTORY_LIMIT;
  const evict = (removedEntry) => {
    const removedId = Number(removedEntry?.event?.id || 0);
    if (removedId > Number(channel.maxEvictedId || 0)) channel.maxEvictedId = removedId;
  };
  while ((state.delta.length - state.deltaHead) + (state.protected.length - state.protectedHead) > limit) {
    if (state.deltaHead < state.delta.length) {
      evict(state.delta[state.deltaHead]);
      state.delta[state.deltaHead] = undefined;
      state.deltaHead += 1;
      state.deltaHead = compactQueue(state.delta, state.deltaHead);
    } else {
      evict(state.protected[state.protectedHead]);
      state.protected[state.protectedHead] = undefined;
      state.protectedHead += 1;
      state.protectedHead = compactQueue(state.protected, state.protectedHead);
    }
  }
}

/** 历史窗口是否已无法覆盖请求游标之后的事件（需要 stream_resync）。 */
export function isHistoryTruncated({ lastId = 0, earliestId = 0 } = {}) {
  const cursor = Number(lastId) || 0;
  const earliest = Number(earliestId) || 0;
  return cursor > 0 && earliest > 0 && cursor + 1 < earliest;
}
