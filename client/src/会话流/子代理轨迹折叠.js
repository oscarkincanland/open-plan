/**
 * 子代理轨迹折叠（纯逻辑，方案 2026-12-08-002）。
 *
 * 把子代理会话的扁平 transcript 折成「工具调用 + 结果」合并成一条：
 * 一次调用占一行，参数与结果都在展开明细里（与主流工具行同构）。
 *
 * 为什么单独成文件：折叠有真实边界（结果先于调用到达、调用与结果之间夹着
 * thinking/text、并行调用、同 id 重试、无 result 的调用、孤儿结果），
 * 放在 JSX 里就没法单测 —— 而这些边界正是当初「相邻配对」写法的漏网之处。
 */

/**
 * 按 toolCallId 配对「工具调用」与「工具结果」。
 *
 * 规则（2026-12-08-002 修正）：
 *   - 按 **toolCallId** 配对，不是「相邻两条」——调用与结果之间可能夹着 thinking/text
 *     或并行的另一次调用；相邻判定会让结果降级成孤儿行、调用行永远停在「正在…」；
 *   - 结果先于调用到达时也能配对（先建索引、后回填到尚未收到结果的调用行）；
 *   - 同一 id 的重复调用各自成行，不互相覆盖（args 与工具名都要保留）；
 *   - 找不到对应调用的结果作为**孤儿结果**单独成行，不静默丢弃。
 *
 * @param {Array} entries 扁平 transcript（kind: thinking / text / tool_call / tool_result）
 * @returns {Array} 折叠后的条目数组（tool_call 行会带上 result / isError / done）
 */
export function foldToolPairs(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const out = [];
  const byCallId = new Map();
  // 结果先于调用到达时的待配对结果（按 toolCallId 暂存，遇到同 id 调用即回填）。
  const pendingResults = new Map();
  for (const entry of list) {
    const kind = entry?.kind;
    if (kind === "tool_call") {
      const row = { ...entry, done: entry.done === true };
      out.push(row);
      const id = entry.toolCallId;
      if (id != null && id !== "") {
        if (!byCallId.has(id)) byCallId.set(id, []);
        byCallId.get(id).push(row);
        // 回填先到的结果：取该 id 下尚未收到结果的那条调用。
        const waiting = pendingResults.get(id);
        if (waiting && waiting.length) {
          const target = [...waiting].reverse().find((item) => !item.__filled);
          if (target) {
            target.__filled = true;
            row.result = target.result;
            row.isError = target.isError === true;
            row.done = true;
          }
          pendingResults.delete(id);
        }
      }
      continue;
    }
    if (kind === "tool_result") {
      const id = entry.toolCallId;
      const rows = id != null && id !== "" ? byCallId.get(id) : null;
      // 取该 id 下**最后一个**尚未收到结果的调用行。
      const target = rows ? [...rows].reverse().find((row) => row.result === undefined) : null;
      if (target) {
        target.result = entry.result;
        target.isError = entry.isError === true;
        target.done = true;
      } else if (id != null && id !== "") {
        // 还没有同 id 的调用行：暂存，等调用到达时回填；真的没有则由收尾阶段补孤儿行。
        if (!pendingResults.has(id)) pendingResults.set(id, []);
        pendingResults.get(id).push({ ...entry });
      } else {
        out.push({ ...entry, done: true });
      }
      continue;
    }
    out.push({ ...entry });
  }
  // 收尾：始终没有对应调用的结果，作为孤儿行保留（不静默丢弃）。
  for (const [, waiting] of pendingResults) {
    for (const item of waiting) out.push({ ...item, done: true });
  }
  return out;
}

/**
 * 从工具入参里取出可读摘要。服务端 transcript 的 args 形态是 JSON 字符串
 * （`server/agent.mjs` 的 `trimToolText` 截断到 4000 字符），也可能是对象。
 */
export function toolArgText(args) {
  if (args == null) return "";
  if (typeof args === "object") return args;
  const text = String(args);
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : text;
  } catch {
    return text;
  }
}
