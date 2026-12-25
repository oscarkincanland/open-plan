/**
 * 取消看门狗（2026-12-16 F-IV-3 返工，从 index.mjs 抽出可测）。
 *
 * 用户点了中断、Run 已进入 cancel_requested，但底层工具/模型卡住不响应 abort 时：
 * 静默超过阈值后按中断强制收尾，并复位旧 promptChain/代际，避免旧链永挂卡死下一条消息。
 * index.mjs 每 5 秒调用一次本模块导出的 sweep 函数；本文件不直接启动计时器，便于隔离实跑。
 */
export const CANCEL_STALL_MS = Math.max(8000, Number.parseInt(process.env.OAW_CANCEL_STALL_MS || "15000", 10) || 15000);

export function 创建取消看门狗({
  agentManager,
  listPendingCancellations,
  clearPendingCancellation,
  getRun,
  finishRun,
  resolveRunCompletion,
  agentKey,
  emitChannel,
  getRunFinalText,
  now = () => Date.now(),
}) {
  return function sweepCancelWatchdog() {
    for (const pending of listPendingCancellations()) {
      try {
        const run = getRun(pending.id);
        if (!run || run.status !== "cancel_requested") { clearPendingCancellation(pending.id); continue; }
        const cancelAt = Date.parse(run.cancelRequestedAt || pending.cancelRequestedAt || "") || 0;
        const lastEventAt = Date.parse(run.events?.[run.events.length - 1]?.at || pending.lastEventAt || "") || 0;
        const currentNow = Number(now()) || Date.now();
        if (!cancelAt || currentNow - cancelAt < CANCEL_STALL_MS) continue;
        if (lastEventAt && currentNow - lastEventAt < CANCEL_STALL_MS) continue;
        const pendingKey = agentKey(run.clientId, run.threadId);
        // 2026-12-15-004 B1：先解析 entry 并判定旧 Run 是否仍是当前活跃 Run。
        // 只有 isActiveOnEntry 为真时才允许结算 ask_user、改 busy/activeRunId 与广播 run_finished，
        // 绝不误伤同会话正在运行的新 Run。
        const entry = agentManager.resolveLiveEntry(pendingKey, { runId: run.id });
        const isActiveOnEntry = Boolean(entry && entry.activeRunId === run.id);
        if (isActiveOnEntry) {
          // 兜底结算：正常 abort 路径已经结算过；若中断来自其他入口（例如任务中心取消），
          // 这里再结算一次，避免 ask_user 继续挂到 5 分钟超时后 promptChain 才排空。
          agentManager.settlePendingAsk?.(pendingKey, {
            status: "cancelled",
            answer: "[系统提醒] 本轮任务已被用户取消，请立即停止执行，不要再调用工具，直接在正文里说明本轮已取消。",
          });
        }
        // 审查 P2-2：旧 Run 不再是活跃 Run 时不得借用同会话新 Run 的 entry。
        const completion = resolveRunCompletion(isActiveOnEntry ? entry : null, "cancelled", { artifacts: 0, runId: run.id });
        const finished = finishRun(run.id, {
          status: "cancelled",
          sessionId: run.sessionId || (isActiveOnEntry ? entry?.session?.sessionId : null) || null,
          error: "用户请求中断（等待模型收尾超时，已按中断收尾）",
          summary: "任务已中断",
          completion,
        });
        clearPendingCancellation(pending.id);
        if (isActiveOnEntry) {
          // 让活跃会话也回到空闲：否则下一条消息会被判定为 steer 插进这个已收尾的回合。
          entry.cancelRequested = false;
          entry.busy = false;
          entry.activeRunId = null;
          emitChannel(entry, "run_finished", {
            runId: run.id,
            task: run.task || null,
            artifacts: finished?.artifacts || [],
            references: run.references || [],
            reviewSources: entry.reviewSources || [],
            status: finished?.status || "cancelled",
            verificationStatus: finished?.verificationStatus || "not_checked",
            completion: finished?.completion || completion,
            finalText: getRunFinalText(getRun(run.id)),
            model: getRun(run.id)?.model || null,
            finalMessageId: getRun(run.id)?.finalMessageId || null,
          });
          // 2026-12-16 F-IV-3 返工：同步复位旧链与代际（promptChain/chainDepth/queuedCount/
          // activePromptToken/runEntryKeys），否则旧提示词永不 resolve 会卡死下一条消息，旧 finally 也可能误认归属。
          agentManager.resetStuckEntry?.(pendingKey, entry, currentNow, 0, { silent: true, stuckRunId: run.id });
        }
        console.log(`[runs] 中断后静默超时，已按中断收尾：${run.id}`);
      } catch (error) {
        console.warn(`[runs] 中断看门狗处理失败：${String(error?.message || error).slice(0, 200)}`);
      }
    }
  };
}
