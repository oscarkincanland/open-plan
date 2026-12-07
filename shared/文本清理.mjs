/**
 * 终稿文本清理（server / client 共用，零依赖纯 ESM）。
 *
 * 背景（方案 2026-12-01-004 第 2 层 + 第 3 层）：
 * 实测历史 336 轮终稿里 4 轮出现 `<think>The user is asking…` 这类英文思考块
 * 直接进入用户可见结论。这类内容不属于答复，必须在渲染前剥离。
 *
 * 为什么单独放 shared/：
 * 同一规则要同时被 `server/runs.mjs`（落盘前清理，历史会话重开也干净）和
 * `client/src/工具标签清洗.js`（渲染前兜底）使用。若两端各写一份正则，就是
 * 「同一规则两处实现」（违反 AGENTS.md §4.2 重复造轮子），因此抽成单一定义。
 *
 * 保守口径（对抗审查 2026-12-01 修订，勿放宽）：
 *   1. **只剔除成对标签** `<think>…</think>` / `<thinking>…</thinking>`；
 *   2. **未闭合的 `<think>` 一律不删**——旧方案曾写 `[\s\S]*$` 截断到文末，
 *      会把标签之后整篇正文删光，属不可逆内容丢失，已废弃。
 *      未闭合只计数（返回值里的 unterminated 字段），交调用方决定是否提示；
 *   3. **围栏代码块内不动**——用户让模型讲解 `<think>` 标签、或示例写在
 *      ``` / ~~~ 代码块里时，必须原样保留。这也是不能用整段正则的原因。
 */

/** 围栏代码块标记（``` 或 ~~~，允许缩进）。与 markdown规范化.js 的 FENCE 同口径。 */
const FENCE = /^\s*(```|~~~)/;

/** 成对 think 块（同一行或跨行）。非贪婪，避免吞掉中间的正文。 */
const THINK_BLOCK = /<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi;

/** 任意 think 开标签；用于识别「未闭合」并计数（不做删除）。 */
const THINK_OPEN = /<think(?:ing)?\b[^>]*>/i;

/** 任意 think 闭标签；配合开标签判断是否成对。 */
const THINK_CLOSE = /<\/think(?:ing)?>/i;

/**
 * 剔除终稿里的 `<think>` / `<thinking>` 块。
 *
 * @param {string} source 原始文本
 * @returns {{ text: string, removed: number, unterminated: number }}
 *   - text：清理后的文本（未闭合块保持原样）
 *   - removed：剔除的成对块数量
 *   - unterminated：检测到的未闭合 think 开标签数量（>0 表示有残留，未删）
 */
export function stripThinkBlocks(source) {
  const text = String(source ?? "");
  if (!text) return { text: "", removed: 0, unterminated: 0 };
  // 快路径：完全没有 think 标签时原样返回，避免无谓的行扫描。
  if (!/<think/i.test(text)) return { text, removed: 0, unterminated: 0 };

  const lines = text.split("\n");
  const output = [];
  let inFence = false;
  let removed = 0;
  let unterminated = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    // 围栏切换：代码块内的一切原样保留（包括看起来像 think 的标签）。
    if (FENCE.test(line)) {
      inFence = !inFence;
      output.push(line);
      continue;
    }
    if (inFence) {
      output.push(line);
      continue;
    }

    if (!/<think/i.test(line)) {
      output.push(line);
      continue;
    }

    // 同一行内成对闭合：直接剔除该块（可能一行里有多个）。
    if (THINK_CLOSE.test(line)) {
      let next = line;
      let matched = true;
      while (matched) {
        const before = next;
        next = next.replace(THINK_BLOCK, () => {
          removed += 1;
          return "";
        });
        matched = next !== before;
      }
      // 剔除后整行变空（只含空白）就丢掉，避免留下空行堆积。
      if (next.trim()) output.push(next);
      continue;
    }

    // 跨行块：向后找最近的闭合行。找到才删；找不到（未闭合）一律保留原样。
    const openMatch = THINK_OPEN.test(line);
    if (!openMatch) {
      output.push(line);
      continue;
    }
    let closeIndex = -1;
    for (let scan = index + 1; scan < lines.length; scan += 1) {
      if (THINK_CLOSE.test(lines[scan])) {
        closeIndex = scan;
        break;
      }
    }
    if (closeIndex === -1) {
      // 未闭合：不删。只计数，整行原样保留（含后续所有行）。
      unterminated += 1;
      output.push(line);
      continue;
    }

    // 跨行成对：把首行 think 之后的内容与闭合行之前的残留部分拼起来保留。
    const head = line.replace(/<think(?:ing)?\b[^>]*>[\s\S]*$/i, "");
    const tail = String(lines[closeIndex]).replace(/^[\s\S]*?<\/think(?:ing)?>/i, "");
    const merged = `${head}${tail}`;
    if (merged.trim()) output.push(merged);
    removed += 1;
    index = closeIndex; // 跳过整块
  }

  const cleaned = output.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text: cleaned, removed, unterminated };
}

/** 便捷版本：只要清理后的文本。 */
export function cleanThinkBlocks(source) {
  return stripThinkBlocks(source).text;
}
