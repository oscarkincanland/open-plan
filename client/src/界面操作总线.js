/**
 * UI 自操作客户端总线（2026-11-29 P0，ADR 0049）。
 *
 * 职责：在「开关开启 + 当前 thread 有活跃 Run + 页面可见」时每 400ms 拉取一次
 * pending UI 动作，调用 App 注册的处理器执行，再回传结果；其余时间不发起请求。
 *
 * 不新增 SSE 事件；不直接操作 DOM（高亮/打开模块等由 App 的处理器实现）。
 */

import { flag } from "./运行开关.js";
import { getUiPending, postUiActionResult } from "./api.js";

export const UI_ACTION_POLL_INTERVAL_MS = 400;

export function createUiActionBus({ clientId, threadId, tabId, handlers = {} } = {}) {
  let stopped = true;
  let active = false;
  let timer = null;
  let inFlight = false;

  const canPoll = () => !stopped && active && flag("uiSelfOperation") && !document.hidden && Boolean(clientId && tabId);

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const schedule = () => {
    if (stopped || timer || !canPoll()) return;
    timer = window.setTimeout(tick, UI_ACTION_POLL_INTERVAL_MS);
  };

  const execute = async (pending) => {
    const handler = handlers[pending.action];
    if (typeof handler !== "function") {
      return { ok: false, error: { code: "UI_ACTION_UNSUPPORTED", message: `客户端不支持动作 ${pending.action}` } };
    }
    try {
      const value = await handler(pending.params || {});
      return { ok: true, result: value && typeof value === "object" ? value : { value } };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: String(error?.code || "UI_ACTION_FAILED"),
          message: String(error?.message || error || "执行失败").slice(0, 300),
        },
      };
    }
  };

  async function tick() {
    timer = null;
    if (!canPoll() || inFlight) {
      schedule();
      return;
    }
    inFlight = true;
    try {
      const result = await getUiPending({ client: clientId, tab: tabId, thread: threadId });
      const pending = result?.pending;
      if (!pending || stopped) return;
      const outcome = await execute(pending);
      await postUiActionResult({
        requestId: pending.requestId,
        client: clientId,
        tab: tabId,
        ok: outcome.ok === true,
        ...(outcome.ok === true ? { result: outcome.result || {} } : { error: outcome.error }),
      }).catch(() => {});
    } catch {
      // 网络失败/服务端关闭开关：不重试风暴，下一轮由 canPoll 再判断。
    } finally {
      inFlight = false;
      schedule();
    }
  }

  const onVisibility = () => {
    if (document.hidden) {
      clearTimer();
      return;
    }
    schedule();
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      document.addEventListener("visibilitychange", onVisibility);
      schedule();
    },
    stop() {
      stopped = true;
      clearTimer();
      document.removeEventListener("visibilitychange", onVisibility);
    },
    setActive(value) {
      const next = Boolean(value);
      if (next === active) return;
      active = next;
      if (!active) {
        clearTimer();
        return;
      }
      schedule();
    },
  };
}
