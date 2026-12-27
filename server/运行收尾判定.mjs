/**
 * Run 收尾判定（2026-12-01）。
 *
 * 两个纯函数，供 agent.mjs（断线续跑）与 runs.mjs（完成度降级）共用，并可直接单测：
 *
 * 1. `shouldContinueAfterError`：模型连接中断后要不要自动续跑。
 *    实测 run_a318a782（2026-12-01）：模型在 02:50:02 已发出 assistant_final（终稿）并 agent_end，
 *    随后 socket 错误仍触发 workbench-continuation，又跑了 20 轮、产出第二段结论——
 *    用户看到的就是"本来都结束了，还在生成一轮、结论生成来生成去"。
 *    规则：**已经产出终稿就不再续跑**（终稿后的连接错误属于收尾噪声，按已交付收尾）。
 *
 * 2. `shouldDowngradeCompletionForTodos`：收尾时还有未勾选的待办，要不要把完成度降为 partial。
 *    待办由模型自己维护，常在交付后忘记回写状态；实测同一 run 两项 docx 均已交付且 validate 通过，
 *    仅因 3 项 todo 仍停在 in_progress/planned 就被判"未完成"。
 *    规则：有终稿且没有校验失败的产物时，未勾待办只记提示（todoNote/incomplete），不降级；
 *    没有终稿、或有产物校验失败时，仍按原口径降级，避免"计划没做完却报成功"。
 */

/**
 * @param {object} input
 * @param {boolean} input.retryable 错误是否可重试（classifyAgentError）
 * @param {boolean} input.continuationAttempted 本次 Run 是否已经续跑过
 * @param {number} input.activeToolCount 当前在跑的工具数
 * @param {boolean} input.toolStarted 本轮是否执行过工具
 * @param {boolean} input.turnStarted 本轮是否已开始
 * @param {string} input.lastAssistantText 当前累计的助手文本（可能只是流式片段）
 * @param {string} input.lastFinalText 已发出的终稿文本（assistant_final）
 * @returns {boolean}
 */
export function shouldContinueAfterError({
  retryable = false,
  continuationAttempted = false,
  activeToolCount = 0,
  toolStarted = false,
  turnStarted = false,
  lastAssistantText = "",
  lastFinalText = "",
} = {}) {
  if (!retryable || continuationAttempted) return false;
  if (Number(activeToolCount) > 0) return false;
  // 终稿已交付：不再续跑，交给收尾按"已交付"处理。
  if (String(lastFinalText || "").trim()) return false;
  return Boolean(toolStarted || turnStarted || String(lastAssistantText || "").trim());
}

/**
 * @param {object} input
 * @param {string} input.finalText 本次 Run 的权威终稿
 * @param {Array<{status?:string}>} input.validations 产物校验结果
 * @param {number} input.unfinished 未勾选待办数量
 * @returns {boolean} true = 仍把 completion 降为 partial
 */
export function shouldDowngradeCompletionForTodos({ finalText = "", validations = [], unfinished = 0 } = {}) {
  if (!Number(unfinished)) return false;
  const failedValidation = (Array.isArray(validations) ? validations : []).some((item) => String(item?.status || "") === "failed");
  if (failedValidation) return true;
  return !String(finalText || "").trim();
}

/**
 * 3. `isTrailingFinalError`（2026-12-21，ADR 0069 / 方案 2026-12-21-001）：终稿已交付后的尾随连接错误是否忽略。
 *
 * 与 `shouldContinueAfterError` 同源口径（ADR 0052）：**已经产出终稿就不再续跑；终稿后的连接/超时错误属于收尾噪声**。
 * 规则：终稿文本非空 + 错误可重试（classifyAgentError().retryable）→ true：
 *   - 不判 failed、不写 runtime_error，按已交付（completed）收尾；
 *   - 没有终稿或错误不可重试（鉴权/配置/参数/校验失败等）→ false，仍按原口径失败（真实失败不隐藏）。
 *
 * @param {object} input
 * @param {string} input.finalText 本次 Run 已交付的权威终稿（entry.lastFinalText）
 * @param {boolean} input.retryable 错误是否可重试（classifyAgentError）
 * @returns {boolean}
 */
export function isTrailingFinalError({ finalText = "", retryable = false } = {}) {
  return Boolean(String(finalText || "").trim()) && Boolean(retryable);
}
