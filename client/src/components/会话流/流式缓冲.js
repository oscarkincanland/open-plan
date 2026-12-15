/**
 * 流式缓冲暂存与续写（2026-12-14，方案 2026-12-14-001）。
 *
 * 背景：SSE 游标在事件处理器返回后立即推进，而打字机是限速异步揭示。
 * 切会话时若直接清空 textReveal/streamBuf，已收到但未显示的正文会永久丢失，
 * 切回后只能从游标之后回放——表现为正文从中间开始或缺段。
 *
 * 这里把「把流式缓冲并回消息」与「从缓存气泡恢复可续写块」抽成纯函数：
 *   - 实时路径（flushToolOutput / flushNow）与切走暂存共用同一套合并规则；
 *   - 便于 Node 单测覆盖深拷贝、去重、幂等等行为，而不是只做源码字符串断言。
 *
 * 约定：所有函数不得原地修改入参 messages/blocks。
 */
import { 追加流式文本块, 提取消息展示文本 } from "../流式文本队列.js";

/** 合并思考块（从 ChatPanel 上移，保持末块合并与 startTime 语义）。 */
export function 合并思考块(blocks = [], text = "") {
  const arr = [...(blocks || [])];
  const value = String(text || "");
  if (!value) return arr;
  const last = arr[arr.length - 1];
  if (last && last.type === "thinking") {
    // 复制末块再写，保持纯函数（调用方可能直接传 React state 的 blocks）。
    arr[arr.length - 1] = { ...last, text: (last.text || "") + value };
    return arr;
  }
  arr.push({ type: "thinking", text: value, startTime: Date.now() });
  return arr;
}

function cloneMessage(message) {
  if (!message) return message;
  return {
    ...message,
    blocks: Array.isArray(message.blocks) ? message.blocks.map((block) => ({ ...block })) : message.blocks,
  };
}

/**
 * 把尚未落地的工具输出合并进消息（纯函数）。
 *
 * @param {Array} messages 当前消息列表
 * @param {Array} updates  [{ messageId, toolCallId, name, output, replace }]
 * @returns {Array} 原列表（无变化）或新列表
 */
export function 应用工具输出(messages = [], updates = []) {
  const list = Array.isArray(messages) ? messages : [];
  const edits = Array.isArray(updates) ? updates.filter(Boolean) : [];
  if (!list.length || !edits.length) return messages;
  const byMessage = new Map();
  for (const edit of edits) {
    if (!edit.messageId) continue;
    if (!byMessage.has(edit.messageId)) byMessage.set(edit.messageId, []);
    byMessage.get(edit.messageId).push(edit);
  }
  if (!byMessage.size) return messages;
  const next = list.map((message) => (byMessage.has(message.id) ? cloneMessage(message) : message));
  let changed = false;
  for (let index = 0; index < next.length; index += 1) {
    const message = next[index];
    if (!byMessage.has(message.id)) continue;
    const blocks = [...(message.blocks || [])];
    let messageChanged = false;
    for (const edit of byMessage.get(message.id)) {
      let blockIndex = edit.toolCallId
        ? blocks.findIndex((block) => block.type === "tool" && block.id === edit.toolCallId)
        : -1;
      if (!edit.toolCallId) {
        for (let cursor = blocks.length - 1; cursor >= 0; cursor -= 1) {
          const block = blocks[cursor];
          if (block.type === "tool" && !block.done && (!edit.name || block.name === edit.name)) {
            blockIndex = cursor;
            break;
          }
        }
      }
      if (blockIndex < 0) continue;
      const block = blocks[blockIndex];
      const output = edit.replace ? edit.output : `${block.output || ""}${edit.output}`;
      if (output === block.output) continue;
      blocks[blockIndex] = { ...block, output };
      messageChanged = true;
    }
    if (messageChanged) {
      next[index] = { ...message, blocks };
      changed = true;
    }
  }
  return changed ? next : messages;
}

/**
 * 把切走瞬间尚未显示的内容并回消息（纯函数，不修改入参）。
 *
 * @param {object} options
 * @param {Array} options.messages       当前消息列表（通常是 messagesRef.current）
 * @param {object|null} options.reveal   { id, pending } 打字机待揭示文本
 * @param {object|null} options.streamBuffer { id, text, thinking } 流式缓冲
 * @param {Array} options.toolOutputs    未落地的工具输出队列
 * @param {(id:string)=>string} options.getDisplayedText 取已显示文本（整条消息）
 * @returns {{ messages: Array, textById: Map<string,string> }}
 */
export function 暂存流式缓冲({
  messages = [],
  reveal = null,
  streamBuffer = null,
  toolOutputs = [],
  getDisplayedText = null,
} = {}) {
  let next = Array.isArray(messages) ? messages : [];
  if (Array.isArray(toolOutputs) && toolOutputs.length) {
    next = 应用工具输出(next, toolOutputs);
  }

  const targets = new Map();
  const addTarget = (id, patch) => {
    const key = String(id || "");
    if (!key) return;
    const current = targets.get(key) || { text: "", thinking: "" };
    if (patch.text) current.text += String(patch.text);
    if (patch.thinking) current.thinking += String(patch.thinking);
    targets.set(key, current);
  };
  if (reveal?.id) addTarget(reveal.id, { text: reveal.pending || "" });
  if (streamBuffer?.id && (streamBuffer.text || streamBuffer.thinking)) {
    addTarget(streamBuffer.id, { text: streamBuffer.text || "", thinking: streamBuffer.thinking || "" });
  }

  if (targets.size) {
    next = next.map((message) => {
      const target = targets.get(String(message?.id || ""));
      if (!target) return message;
      const copied = cloneMessage(message);
      let blocks = [...(copied.blocks || [])];
      if (target.text) blocks = 追加流式文本块(blocks, target.text);
      if (target.thinking) blocks = 合并思考块(blocks, target.thinking);
      // displayedText 是整条消息的展示文本；只在它是当前 blocks 的超集时补最后一段后缀，
      // 避免 text→tool→text 多块场景把同一段文字重复回填。
      const displayed = typeof getDisplayedText === "function" ? String(getDisplayedText(copied.id) || "") : "";
      const blockText = 提取消息展示文本({ blocks });
      if (displayed && blockText && displayed.startsWith(blockText) && displayed.length > blockText.length) {
        const suffix = displayed.slice(blockText.length);
        if (suffix) blocks = 追加流式文本块(blocks, suffix);
      }
      return { ...copied, blocks };
    });
  }

  const textById = new Map();
  for (const message of next) {
    if (message?.role === "assistant" && message?.id) {
      textById.set(message.id, 提取消息展示文本(message));
    }
  }
  return { messages: next, textById };
}

/** 在消息列表中查找同一 Run 的运行中气泡。 */
export function 查找运行中气泡(messages = [], runId = "") {
  const id = String(runId || "");
  if (!id) return null;
  return (Array.isArray(messages) ? messages : []).find((message) => (
    message?.role === "assistant"
    && message?.status === "streaming"
    && String(message?.runId || "") === id
  )) || null;
}

/**
 * 从缓存气泡中筛出仍可续写的块。
 *
 * - id 已在当前消息列表中：返回 { id, blocks, existing: true }，调用方只复用、不追加；
 * - 已落盘的 toolCallId / 文本前缀按水合规则去重；
 * - 没有剩余块返回 null（调用方回退空锚点）。
 */
export function 过滤可续写块({
  cachedBubble = null,
  existingIds = new Set(),
  hydratedToolIds = new Set(),
  hydratedTextBlob = "",
} = {}) {
  if (!cachedBubble?.id) return null;
  const id = String(cachedBubble.id);
  const ids = existingIds instanceof Set ? existingIds : new Set(existingIds || []);
  if (ids.has(id)) {
    return { id, blocks: Array.isArray(cachedBubble.blocks) ? cachedBubble.blocks : [], existing: true };
  }
  const tools = hydratedToolIds instanceof Set ? hydratedToolIds : new Set(hydratedToolIds || []);
  const textBlob = String(hydratedTextBlob || "");
  const kept = (Array.isArray(cachedBubble.blocks) ? cachedBubble.blocks : []).filter((block) => {
    if (!block) return false;
    if (block.type === "tool") return !tools.has(String(block.toolCallId || block.id || ""));
    if (block.type === "text" || block.type === "thinking") {
      const text = String(block.text || "").trim();
      if (!text) return false;
      return !textBlob.includes(text.slice(0, Math.min(80, text.length)));
    }
    return true;
  });
  if (!kept.length) return null;
  return { id, blocks: kept, existing: false };
}
