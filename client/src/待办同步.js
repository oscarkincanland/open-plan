/**
 * 待办（todo）快照同步判定 —— 纯函数，ChatPanel 与运行轨迹共用。
 *
 * 版本/序号规则（2026-12-16 二修）：
 * - 新服务端在事件与 Run 快照上带 `todoSeq`（0 起步、每次变更 +1），用于排序与版本门闩；
 *   同时保留 `todoVersion` 恒为 1（旧客户端据此永远走 todos 分支，不回退 steps 伪进度）。
 * - 新客户端按 `runId + todoSeq` 隔离不同 Run 的基线；同一 Run 内只认不旧于当前序号的快照；
 *   更高序号的空清单（清空）必须覆盖旧计划；更低序号（迟到）不得覆盖；同序号幂等。
 * - 无序号（旧服务端/旧事件）在尚未建立版本基线时可降级兼容接受，但已有基线后不得覆盖新状态。
 */

/** 解析序号：有限非负数字返回数值，否则返回 null（表示「无序号」）。 */
export function todoSeqOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** 从快照/事件 data 里取序号：优先 todoSeq；恒为 1 的 todoVersion 无排序意义，仅 >1 时降级为序号。 */
export function snapshotSeqOf(snapshot = {}) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const seq = todoSeqOf(snapshot.todoSeq);
  if (seq != null) return seq;
  const tv = todoSeqOf(snapshot.todoVersion);
  return tv != null && tv > 1 ? tv : null;
}

/**
 * 判定是否接受一条 todo 快照（HTTP listRuns/getRun 或 SSE todo_updated 事件）。
 *
 * @param {{runId: string|null, seq: number}|null} current 本地基线（null = 尚未建立基线）
 * @param {{runId: string|null, seq: number|null, todos?: any[]|undefined}} incoming 入站快照
 *   - seq 为 null 表示无序号（旧服务端/旧事件）；
 *   - todos 为数组表示「显式携带 todos」（含空数组 = 显式清空）；undefined 表示缺字段。
 * @param {{currentRunId?: string|null}} [options] currentRunId = 当前权威 Run（activeRunIdRef），
 *   用于拦截迟到旧 Run 的跨 Run HTTP 回写；为空表示尚未锚定。
 * @returns {{accept: boolean, runId: string|null, seq: number, authoritative: boolean}}
 *   authoritative = 快照可据此把空清单当作「计划已清空」覆盖旧计划（带正序号，或旧服务端显式携带 todos）。
 */
/**
 * 空清单状态判定：区分「从未创建计划」与「计划已清空」。
 * - todos 非空 → "has-plan"；
 * - todos 空且 todoSeq>0（曾创建/更新过）→ "cleared"（计划已清空）；
 * - todos 空且无序号/序号 0（旧 run 空 v1 或从未创建）→ "never-created"。
 */
export function todoEmptyStateLabel({ todos = [], todoSeq } = {}) {
  if (Array.isArray(todos) && todos.length > 0) return "has-plan";
  const seq = todoSeqOf(todoSeq);
  return seq != null && seq > 0 ? "cleared" : "never-created";
}

export function resolveTodoSnapshot(current, incoming, { currentRunId = null } = {}) {
  const curRunId = current?.runId ?? null;
  const curSeq = Number(current?.seq) || 0;
  const inRunId = incoming?.runId ?? null;
  const inSeq = incoming?.seq ?? null;
  const hasTodos = Array.isArray(incoming?.todos);

  // 当前权威 Run 已锚定：其他 Run 的迟到快照（含旧 Run 延迟 HTTP 回写）一律拒绝，
  // 避免把新 Run 的空/新计划覆盖回旧 Run。正常新 Run 切换会先重置基线（currentRunId 置空），
  // 由下方「跨 Run 换基线」分支接受其首包。
  if (inRunId && currentRunId && inRunId !== currentRunId) {
    return { accept: false, runId: currentRunId, seq: current?.seq ?? 0, authoritative: false };
  }

  // 跨 Run：基线 runId 与入站不同（尚未锚定权威 Run，或首包建立基线）。
  // 新 Run 的序号从自身起步，不被上一 Run 的高版本拒绝。
  if (inRunId && curRunId && inRunId !== curRunId) {
    const seq = inSeq ?? 0;
    return { accept: true, runId: inRunId, seq, authoritative: seq > 0 || (hasTodos && seq === 0) };
  }

  // 无序号（旧服务端/旧事件）：仅在尚未建立序号基线时降级兼容接受；有基线后不得覆盖新状态。
  // 旧服务端「显式携带 todos（含空数组 = 显式清空）」必须被接受并清空；缺 todos 字段的旧快照不得清空。
  if (inSeq == null) {
    if (curSeq <= 0) return { accept: true, runId: inRunId ?? curRunId, seq: 0, authoritative: hasTodos };
    return { accept: false, runId: curRunId, seq: curSeq, authoritative: curSeq > 0 };
  }
  if (inSeq > curSeq) return { accept: true, runId: inRunId ?? curRunId, seq: inSeq, authoritative: inSeq > 0 };
  if (inSeq === curSeq) return { accept: true, runId: inRunId ?? curRunId, seq: curSeq, authoritative: curSeq > 0 };
  // 更低序号（迟到旧快照）：拒绝。
  return { accept: false, runId: curRunId, seq: curSeq, authoritative: curSeq > 0 };
}
