/**
 * 子代理「单次派发内的尝试时间线」（批次 4 / B3 缩小范围，方案 docs/plans/2026-12-12-003）。
 *
 * 范围：只覆盖同一个 childId 内部的重跑（对抗式核验判定 revise 后的回环）。
 * 跨派发（模型换通道重派会得到新的 toolCallId → 新 childId）需要显式身份，本批不做。
 *
 * 数据来源：subagent_result.toolStats.rounds（实际执行次数）与 subagent_progress 的修订阶段。
 * 只展示能证明的事实：第一次「核验未通过，要求修订」由 rounds>1 推出；后续轮次按修订事件补齐。
 */
export function buildSubagentAttempts(block = {}) {
  const rounds = Math.max(0, Number(block?.rounds) || 0);
  if (rounds <= 1) return []; // 单次成功/失败不显示「第 1 次」冗余字样
  const notes = Array.isArray(block?.attemptNotes) ? block.attemptNotes : [];
  const status = String(block?.status || "");
  const rows = [{ index: 1, text: "核验未通过，要求修订" }];
  for (let index = 2; index <= rounds; index += 1) {
    const note = String(notes[index - 2] || "").trim() || "按核验意见修订重跑";
    const tail = index === rounds
      ? (status === "failed" ? "（失败）" : status === "completed" ? "（完成）" : status === "cancelled" ? "（已取消）" : "")
      : "";
    rows.push({ index, text: `${note}${tail}` });
  }
  return rows;
}
