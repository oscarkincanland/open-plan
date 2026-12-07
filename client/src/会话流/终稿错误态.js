/**
 * 终稿错误态判定（2026-12-07-004 A2-lite）。
 *
 * 背景：服务端标准错误收尾是 `agent_error → assistant_final`。旧实现里
 * `agent_error` 把当前气泡置 error 并清空 assistantIdRef，随后 `assistant_final`
 * 新建第二个气泡；旧气泡没有权威终稿，头部“生成失败”一直留着。
 *
 * 这里把四个判定抽成纯函数，ChatPanel 与单测共用，避免分支条件散落在事件处理器里。
 */

/** assistant_final 到达时，最后一条 assistant 气泡是否可复用（error/streaming）。 */
export function canReuseFailedAssistantBubble(message) {
  if (!message || message.role !== "assistant") return false;
  return message.status === "error" || message.status === "streaming";
}

/** 消息级红字（头部徽记 / 正文 err-badge）：有展示终稿时不显示。
 *  展示终稿可能来自 m.authoritativeFinalText，也可能来自 runSummary/事件兜底，
 *  因此调用方应传入 Message 里最终的 authoritativeFinalText，而不是只看消息字段。 */
export function shouldShowGenerationError(message, finalText = message?.authoritativeFinalText) {
  return Boolean(message) && message.status === "error" && !String(finalText || "").trim();
}

/** agent_end 时本轮是否按失败收尾：已有权威终稿则不算失败。 */
export function shouldEndRunWithError({ agentError = false, hasFinalText = false } = {}) {
  return Boolean(agentError) && !hasFinalText;
}

/**
 * run_finished 时的错误态：
 * - completed：清错误；
 * - failed：无终稿保留错误，有终稿清错误（真实失败交给结果卡）；
 * - 其他状态：保持现状。
 * @returns {{ keepError: boolean, clearError: boolean }}
 */
export function resolveRunFinishedErrorState({ finalStatus = "", hasFinalText = false } = {}) {
  if (finalStatus === "completed") return { keepError: false, clearError: true };
  if (finalStatus === "failed") return hasFinalText
    ? { keepError: false, clearError: true }
    : { keepError: true, clearError: false };
  return { keepError: false, clearError: false };
}
