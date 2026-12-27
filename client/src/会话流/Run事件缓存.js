/**
 * Run 事件缓存（2026-12-08，会话持久化方案 A）。
 *
 * 背景：历史首屏为省流量用 `listRuns(fields=summary)`，服务端不返回 events；
 * 切回已结束会话时没有 `turn_started`，逐轮旁白/计数行会退化成一块。
 * 服务端已把 Run 事件完整落盘（`.oaw/runs/<id>.json`），这里只做：
 *   - 按 runId 懒加载 `GET /api/runs/:id` 的 events；
 *   - 同 runId 并发去重（pending）；
 *   - LRU 缓存（条数 + 粗略字节上限），切会话/重挂载命中缓存不再请求；
 *   - 失败返回 null，调用方降级为现有“无事件”渲染，不阻塞消息。
 *
 * 纯浏览器/Node 均可运行；loader 由调用方注入（便于单测，不直接依赖 api.js）。
 */

/** 缓存上限：条数与粗略字节（按 JSON 字符数估算，偏保守）。 */
export const RUN_EVENTS_CACHE_LIMITS = Object.freeze({ maxEntries: 20, maxChars: 4 * 1024 * 1024 });

const cache = new Map(); // runId -> { events, chars, at }
const pending = new Map(); // runId -> Promise<events|null>
let totalChars = 0;

function estimateChars(events) {
  try { return JSON.stringify(events || []).length; } catch { return 0; }
}

function evictOldest() {
  const first = cache.keys().next();
  if (first.done) return;
  const entry = cache.get(first.value);
  cache.delete(first.value);
  totalChars -= Number(entry?.chars || 0);
}

/** 写入缓存并执行 LRU 淘汰；返回写入的 events。 */
export function rememberRunEvents(runId, events) {
  const id = String(runId || "");
  if (!id) return events;
  const value = Array.isArray(events) ? events : [];
  const existing = cache.get(id);
  if (existing) {
    cache.delete(id);
    totalChars -= Number(existing.chars || 0);
  }
  const chars = estimateChars(value);
  cache.set(id, { events: value, chars, at: Date.now() });
  totalChars += chars;
  while (cache.size > RUN_EVENTS_CACHE_LIMITS.maxEntries || totalChars > RUN_EVENTS_CACHE_LIMITS.maxChars) {
    evictOldest();
  }
  return value;
}

/** 读取缓存（命中即刷新 LRU 顺序）；未命中返回 null。 */
export function peekRunEvents(runId) {
  const id = String(runId || "");
  if (!id) return null;
  const hit = cache.get(id);
  if (!hit) return null;
  // 命中刷新 LRU：重新插入到队尾。
  cache.delete(id);
  cache.set(id, hit);
  return hit.events;
}

/**
 * 懒加载 Run 事件：
 *   loader(runId) 可返回 events 数组或 `{ events }` 的 Run 对象；
 *   同一 runId 并发只发一次请求；成功写缓存，失败返回 null（不缓存失败）。
 */
export function loadRunEvents(runId, loader) {
  const id = String(runId || "");
  if (!id || typeof loader !== "function") return Promise.resolve(null);
  const cached = peekRunEvents(id);
  if (cached) return Promise.resolve(cached);
  if (pending.has(id)) return pending.get(id);
  const task = Promise.resolve()
    .then(() => loader(id))
    .then((raw) => {
      // 2026-12-10（审计 SSE-P1-6）：null 表示“当前不可加载”（运行中/请求失败），
      // 不能把它缓存成空数组，否则首次失败会永久锁死为“无事件”。
      if (raw == null) return null;
      const events = Array.isArray(raw) ? raw : (Array.isArray(raw?.events) ? raw.events : []);
      rememberRunEvents(id, events);
      return events;
    })
    .catch(() => null)
    .finally(() => { pending.delete(id); });
  pending.set(id, task);
  return task;
}

/** 清空缓存（切工作区/测试用）。 */
export function clearRunEventsCache() {
  cache.clear();
  pending.clear();
  totalChars = 0;
}

/** 缓存统计（测试/诊断用）。 */
export function runEventsCacheStats() {
  return { entries: cache.size, chars: totalChars, pending: pending.size };
}
