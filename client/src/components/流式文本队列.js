/**
 * 计算一次展示帧应揭示的字符数。
 * 常规流式保持可感知的逐字节奏；当供应商只在结束时给出整段文本时，
 * 自动追赶积压，避免动画反而拖慢任务完成。
 *
 * 拟人节奏（方案 docs/plans/2026-11-20-001 §3 E1，拍板点 3 开启）：
 * 传入 state（调用方持有的可变对象）与 pending（剩余待揭示文本）时，
 * 上一帧揭示停在句末标点 → 本帧预算先扣「停顿债」——标点后短暂停半拍再继续。
 * 积压追赶（catchUp ≥ 常速）时自动关闭停顿，动画永不拖慢任务完成；
 * reduced-motion 与动效闸门照旧由调用方先落定，不经过本函数。
 * 不传 state 时行为与旧版逐字等价（既有测试与调用方不受影响）。
 */
// 2026-12-15-005 H2：取消 120ms/50ms 标点人为停顿，文字紧跟真实 token 到达节奏。
export const RHYTHM_PAUSE = Object.freeze({ strong: 0, soft: 0 });
const RHYTHM_STRONG_STOP = /[。！？!?…]/u;
const RHYTHM_SOFT_STOP = /[，,、；;：:]/u;

/**
 * 逐字节奏参数（2026-12-15-005 H2 提速基线，替代 2026-12-08 的 55 字/秒 + 0.6s 窗口）。
 *
 * 用户反馈 Agent 输出偏慢、流式不跟手；新基线：
 *   - 常速 180 字/秒（覆盖模型常见 100+ 字/秒输出）；
 *   - 追赶窗口 0.15s：小幅积压也会很快追平，不再人为层层落后；
 *   - 去掉标点停顿（RHYTHM_PAUSE=0），不再用拟人停顿拖慢正文。
 * 减少动效（reducedMotion）仍直接揭示全文。
 */
export const TYPEWRITER_NORMAL_PER_SECOND = 180;
export const TYPEWRITER_CATCH_UP_WINDOW_SECONDS = 0.15;
// 2026-12-21（方案 2026-12-21-003 / ADR 0071）：结论区恢复可感知的打字机节奏。
// 流式正文仍紧跟 token（180 字/秒 + 0.15s 追赶）；终稿结论槽按 60 字/秒常速 + 2.0s 追赶窗口：
// 短结论约 1–1.5 秒逐字出现，长结论最多约 2 秒内打完，不再 0.15s 整段弹出，也不回到 12 秒匀速拖满。
export const TYPEWRITER_CONCLUSION_NORMAL_PER_SECOND = 60;
export const TYPEWRITER_CONCLUSION_CATCH_UP_WINDOW_SECONDS = 2.0;

export function 计算展示字符数({
  remaining = 0,
  elapsedMs = 16,
  reducedMotion = false,
  pending = "",
  state = null,
  normalPerSecond = TYPEWRITER_NORMAL_PER_SECOND,
  catchUpWindowSeconds = TYPEWRITER_CATCH_UP_WINDOW_SECONDS,
} = {}) {
  const total = Math.max(0, Number(remaining) || 0);
  if (!total) return 0;
  if (reducedMotion) return total;
  const normalRate = Number(normalPerSecond) > 0 ? Number(normalPerSecond) : TYPEWRITER_NORMAL_PER_SECOND;
  const windowSeconds = Number(catchUpWindowSeconds) > 0 ? Number(catchUpWindowSeconds) : TYPEWRITER_CATCH_UP_WINDOW_SECONDS;
  const catchUpPerSecond = Math.ceil(total / windowSeconds);
  // 每一批积压维持首次测得的追赶速度，避免剩余量逐帧变小导致指数减速。
  if (state) state.catchUpRate = Math.max(state.catchUpRate || 0, catchUpPerSecond);
  const rate = Math.max(normalRate, catchUpPerSecond, state?.catchUpRate || 0);
  const catchingUp = catchUpPerSecond > normalRate;
  let budgetMs = Math.max(1, elapsedMs);
  if (state && !catchingUp) {
    const debt = Math.max(0, Number(state.pauseDebtMs) || 0);
    if (debt >= budgetMs) {
      // 整帧都在停顿内：0 字，余债顺延到下一帧。
      state.pauseDebtMs = debt - budgetMs;
      return 0;
    }
    budgetMs -= debt;
  }
  let count;
  if (state) {
    // 2026-12-21（ADR 0071）：带 state 时按时间累计、余数进位求 floor。
    // 逐帧 ceil 会把 60 字/秒 × 16.67ms=1.0002 抬成 2 字/帧，且随刷新率抖动（120Hz 翻倍）。
    // 子字帧允许 0 字并继续调度下一帧，因此不设 Math.max(1,…) 保底。
    const raw = Math.max(0, rate * budgetMs / 1000);
    const carry = (Number(state.charCarry) || 0) + raw;
    count = Math.floor(carry + 1e-9);
    state.charCarry = count >= total ? 0 : Math.max(0, carry - count);
  } else {
    // 不传 state 的既有调用保持原 ceil 行为（契约测试不受影响）。
    count = Math.max(1, Math.ceil(rate * budgetMs / 1000));
  }
  count = Math.min(total, count);
  if (state) {
    if (count === total) {
      state.catchUpRate = 0;
      state.charCarry = 0;
    }
    if (catchingUp) {
      state.pauseDebtMs = 0;
    } else {
      const lastChar = String(pending || "").charAt(Math.min(total, count) - 1);
      state.pauseDebtMs = RHYTHM_STRONG_STOP.test(lastChar) ? RHYTHM_PAUSE.strong
        : RHYTHM_SOFT_STOP.test(lastChar) ? RHYTHM_PAUSE.soft
        : 0;
    }
  }
  return count;
}

/**
 * 从一条历史消息中提取真正显示在回复气泡里的文本。
 * Pi 历史可能把正文放在 blocks，也可能只保留旧版 text 字段；两者不能叠加，
 * 否则 run_finished 用权威全文补齐时会把同一结论再次追加一遍。
 */
export function 提取消息展示文本(message) {
  const blockText = (Array.isArray(message?.blocks) ? message.blocks : [])
    .filter((block) => block?.type === "text")
    .map((block) => String(block?.text || ""))
    .join("");
  return blockText || String(message?.text || "");
}

/**
 * 已揭示终稿前缀长度（2026-12-21，方案 2026-12-21-003 / ADR 0071）：结论槽续播起点。
 * 流式阶段已把终稿前缀逐字写进末个 text 块；结论槽接管终稿时从该前缀长度继续，
 * 不从 0 重播。终稿在渲染层经过 trim（可能还有工具标记清洗），因此按
 * 「原样前缀 → trim 后前缀 → 空白归一化完全相等」依次匹配；失配返回 0（由结论槽
 * 从 0 按结论节奏揭示），结果始终 clamp 到 [0, finalText.length]。
 */
export function 已揭示终稿前缀长度(blocks = [], finalText = "") {
  const final = String(finalText || "");
  if (!final) return 0;
  const list = Array.isArray(blocks) ? blocks : [];
  let lastText = "";
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const block = list[index];
    if (block?.type === "text") {
      lastText = String(block.text || "");
      break;
    }
  }
  if (!lastText) return 0;
  const clamp = (value) => Math.max(0, Math.min(final.length, Math.floor(Number(value) || 0)));
  if (lastText.length <= final.length && final.startsWith(lastText)) return clamp(lastText.length);
  const trimmed = lastText.trim();
  if (trimmed && trimmed.length <= final.length && final.startsWith(trimmed)) return clamp(trimmed.length);
  const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
  if (normalize(lastText) && normalize(lastText) === normalize(final)) return final.length;
  return 0;
}

/**
 * 把流式文本块追加到 blocks 序列尾部。
 *
 * 尾部若已是 text 块就并入该块，否则新开一块。
 */
export function 追加文本块(blocks = [], text = "") {
  const arr = [...(blocks || [])];
  const value = String(text || "");
  if (!value) return arr;
  const last = arr[arr.length - 1];
  if (last && last.type === "text") {
    last.text = (last.text || "") + value;
    return arr;
  }
  // 纯空白增量不新开文本块：否则时间流会多出一块看不见的 .textblock，
  // 在工具卡与下一条之间撑出空白（2026-11-07 实测）。
  if (!value.trim()) return arr;
  arr.push({ type: "text", text: value });
  return arr;
}

/**
 * 把尚未落定的流式文本并回**上一段**文本块（跨越中间的工具卡）。
 *
 * 模型的一次连续输出会被工具调用切成多段（text → tool → text）。
 * 若第二段因尾部已是 tool 块而新开 text 块，同一句话会在界面上裂成几截
 * （末段常常只剩一两个字）。工具边界让路时先把未落定的文本并回上一段，
 * 句子保持完整，工具卡仍留在文本之间。
 */
export function 并回上一段文本块(blocks = [], text = "") {
  const arr = [...(blocks || [])];
  const value = String(text || "");
  if (!value) return arr;
  for (let index = arr.length - 1; index >= 0; index -= 1) {
    const block = arr[index];
    if (block?.type !== "text") continue;
    arr[index] = { ...block, text: (block.text || "") + value };
    return arr;
  }
  // 没有可并回的文本块且增量只有空白：不新开空块。
  if (!value.trim()) return arr;
  arr.push({ type: "text", text: value });
  return arr;
}

/**
 * 追加一段流式文本：尾部是 text 块就并入；尾部不是 text 块（如工具卡）时，
 * 若「工具卡之前那段 text」与新文本仍属同一句话，就并回那一段，
 * 否则新开一段。
 *
 * 这是「同一句话被工具卡切成两截」的修复点：SSE 事件流里 tool_start
 * 可能早于最后几个 text token 到达，工具卡插进句子中间；
 * 随后来到的 token 必须并回原句，而不是在工具卡后另起一段。
 */
export function 追加流式文本块(blocks = [], text = "") {
  const arr = [...(blocks || [])];
  const value = String(text || "");
  if (!value) return arr;
  const last = arr[arr.length - 1];
  if (last && last.type === "text") {
    last.text = (last.text || "") + value;
    return arr;
  }
  // 尾部不是 text 块且增量只有空白：属于轮次之间的换行/缩进，不构成可见正文。
  // 新开一块会渲染成空的 .textblock（有 padding 却无内容），表现为工具卡后的空白。
  if (!value.trim()) return arr;
  // 尾部不是 text 块：向前找最近的一段 text，判断新文本是否它的同句延续。
  for (let index = arr.length - 1; index >= 0; index -= 1) {
    const block = arr[index];
    if (block?.type !== "text") continue;
    if (属于同一句话(block.text || "", value)) {
      arr[index] = { ...block, text: (block.text || "") + value };
      return arr;
    }
    break;
  }
  arr.push({ type: "text", text: value });
  return arr;
}

/**
 * 计算一段权威全文相对「已入队文本」的缺口。
 *
 * `queued` 是本轮已入队的原始文本累积（= 已揭示 + 待揭示）。
 * 权威全文 `text` 与它粒度相同（同一轮的完整文本），
 * 因此缺口必须相对 queued 定位——用已揭示长度去裁剪会落到错误偏移，
 * 在多块场景下造成内容丢失或重复。
 *
 * 返回 mode：
 *   - none     两者一致，无需追加
 *   - suffix   权威全文以 queued 为前缀，缺失段为 missing
 *   - replay   尚未入队任何文本，允许从权威全文清空重播
 *   - conflict 权威全文不包含 queued（多回合累积），保留已显示内容不动
 */
export function 计算权威文本缺口(text = "", queued = "") {
  const full = String(text || "");
  const base = String(queued || "");
  if (!full) return { mode: "none", missing: "" };
  if (!base) return { mode: "replay", missing: full };
  if (full === base) return { mode: "none", missing: "" };
  if (full.startsWith(base)) return { mode: "suffix", missing: full.slice(base.length) };
  if (base.startsWith(full)) return { mode: "none", missing: "" };
  const at = full.indexOf(base);
  if (at >= 0) return { mode: "suffix", missing: full.slice(at + base.length) };
  return { mode: "conflict", missing: "" };
}

/**
 * 判断一段待揭示文本是否属于**前一段** text 块的同一句话。
 *
 * 判据：前一段以未闭合的句子结束（不以句号等终止标点收尾），
 * 待揭示文本是它的自然延续。典型形态是「先说了一半，工具卡插进来，
 * 剩下几个字补完」——服务端 content 里这段文字是完整的，但 SSE 事件流里
 * tool_start 可能早于最后几个 text token 到达，工具卡就插进了句子中间。
 *
 * 若前一段已以终止标点收尾，说明那是一句完整的话，
 * 待揭示文本属于模型新的一段输出，不应并入。
 */
export function 属于同一句话(previous = "", pending = "") {
  const prev = String(previous || "").trimEnd();
  const next = String(pending || "");
  if (!prev || !next) return false;
  // 前一段已完整收尾（新段落），不是同一句话。
  if (/[。！？!?…；;：:，,、）)\]】」》]$/u.test(prev)) return false;
  return true;
}

/**
 * 按事件顺序构建一条 assistant 消息的 blocks 序列。
 *
 * 复现并修掉「同一句话被工具卡切成两截」：
 * SSE 事件流里 tool_start 可能早于最后几个 text token 到达，
 * 工具卡就插进了句子中间；随后到达的 token 因为尾部已是工具卡，
 * 只能新开一段，同一句话在界面上就裂成几截（末段常只剩一两个字）。
 *
 * 本函数按组件的真实时序建模：
 *   - 文本事件逐个到达（与组件里 token 逐帧揭示一致）；
 *   - 非文本事件插队时，把已到达的文本落定在工具卡之前；
 *   - 工具卡之后到达的文本，用追加流式文本块判断是并回原句还是另起一段。
 *
 * @param {Array} blocks 现有 blocks 序列
 * @param {Array} events 事件序列，每项为 { kind: "text"|"block", text?, block? }
 * @returns {Array} 新的 blocks 序列
 */
export function 构建流式块序列(blocks = [], events = []) {
  let current = [...(blocks || [])];
  let pending = "";
  for (const event of events || []) {
    if (!event || event.kind === "text") {
      // 文本逐帧到达：先攒进 pending，再按帧揭示（与组件的 reveal 一致）。
      pending += String(event?.text || "");
      continue;
    }
    // 非文本块插队：先把缓冲里的文本落定在工具卡之前（组件的 flushTextReveal）。
    if (pending) {
      current = 追加流式文本块(current, pending);
      pending = "";
    }
    if (event.block) current = [...current, event.block];
  }
  if (pending) current = 追加流式文本块(current, pending);
  return current;
}

// Electron 窗口遮挡或最小化时 rAF 可能降到 1Hz。超时只补当前帧，空闲时不轮询。
// 返回统一取消函数，保证超时与帧回调至多一次，切会话后不再写旧消息。
export function 调度流式帧(callback) {
  let pending = true;
  const cancel = () => {
    if (!pending) return;
    pending = false;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
  const deliver = (now) => {
    if (!pending) return;
    cancel();
    callback(now);
  };
  const frame = requestAnimationFrame(deliver);
  const timer = setTimeout(() => deliver(performance.now()), 80);
  return cancel;
}
