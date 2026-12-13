/**
 * 工具卡落盘四态（批次 1 阶段 2，方案 docs/plans/2026-12-11-003-写入可信回执与工具卡落盘状态方案.md）。
 *
 * artifact_staged / artifact_materialized / artifact_conflict / write_cleaned 的 data 只有
 * runId + 工作区相对路径（服务端 eventData() 不含 toolCallId），所以只能按「路径后缀 + 同一 run」
 * 关联 write/edit 工具卡。命中不到就不猜——保持缺省态，历史会话渲染与改动前一致。
 *
 * 纯函数模块：不依赖 React，pathOf(block) 由调用方注入（ChatPanel 传它的 toolPathOf/toolKindOf）。
 */

export const PUBLISH_STATE_CHIP = { staged: "已暂存", published: "已发布", conflict: "冲突副本", discarded: "未发布" };

export function normalizeToolPath(value) {
  return String(value || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/** 工具输入里的路径可能是相对路径或绝对路径，事件里的是工作区相对路径：按后缀对齐。 */
export function toolPathMatchesEvent(toolPath, eventPath) {
  const left = normalizeToolPath(toolPath);
  const right = normalizeToolPath(eventPath);
  if (!left || !right) return false;
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

/** 落盘事件 → 卡片状态；不属于四态的事件返回 null。 */
export function publishStateFromEvent(type, data) {
  if (type === "artifact_staged") {
    const stagedPath = String(data?.stagedPath || "");
    return { state: "staged", note: `已写入本轮暂存区${stagedPath ? `（${stagedPath}）` : ""}，任务结束后统一发布到磁盘` };
  }
  if (type === "artifact_materialized") return { state: "published", note: "已发布到磁盘" };
  if (type === "artifact_conflict") {
    return { state: "conflict", note: `目标已被其他会话修改，内容存为 ${String(data?.conflictPath || "冲突副本")}` };
  }
  if (type === "write_cleaned") {
    return {
      state: "discarded",
      note: data?.reason === "publish_failed" ? "发布失败，未写入磁盘" : "任务结束，未发布",
    };
  }
  return null;
}

function eligible(block, runId) {
  if (block?.type !== "tool" || !/^(write|edit)$/.test(String(block.name || ""))) return false;
  if (block.isError) return false;
  if (runId && block.runId && block.runId !== runId) return false;
  return true;
}

function stamp(block, state, runId) {
  return { ...block, publishState: { ...state, runId: runId || block.publishState?.runId || "" } };
}

/**
 * 落盘事件回填。
 * - write_cleaned 清整轮「已暂存」卡（发布失败/任务丢弃都是批量语义）；
 * - 其余事件按路径只命中最近一张匹配卡（历史卡也可能同路径，取最新即本轮那张）。
 */
export function applyPublishStateToMessages(messages, { type, data, pathOf } = {}) {
  const next = publishStateFromEvent(type, data);
  if (!next || !Array.isArray(messages)) return messages;
  const runId = String(data?.runId || "");
  const eventPath = normalizeToolPath(data?.path);
  const clearStaged = type === "write_cleaned";
  if (!clearStaged && !eventPath) return messages;

  if (clearStaged) {
    let changed = false;
    const nextMessages = messages.map((message) => {
      let touched = false;
      const nextBlocks = (message.blocks || []).map((block) => {
        if (!eligible(block, runId) || block.publishState?.state !== "staged") return block;
        if (runId && block.publishState?.runId && block.publishState.runId !== runId) return block;
        touched = true;
        return stamp(block, next, runId);
      });
      if (!touched) return message;
      changed = true;
      return { ...message, blocks: nextBlocks };
    });
    return changed ? nextMessages : messages;
  }

  for (let m = messages.length - 1; m >= 0; m -= 1) {
    const blocks = messages[m].blocks || [];
    for (let b = blocks.length - 1; b >= 0; b -= 1) {
      const block = blocks[b];
      if (!eligible(block, runId)) continue;
      const toolPath = typeof pathOf === "function" ? pathOf(block) : block.path;
      if (!toolPathMatchesEvent(toolPath, eventPath)) continue;
      const nextBlocks = blocks.map((item, index) => (index === b ? stamp(item, next, runId) : item));
      return messages.map((item, index) => (index === m ? { ...item, blocks: nextBlocks } : item));
    }
  }
  return messages;
}

/** run_finished：仍是「已暂存」的卡片说明本轮没发布成功，统一落到「未发布」。 */
export function discardStagedOnRunFinish(messages, runId) {
  if (!Array.isArray(messages)) return messages;
  const target = String(runId || "");
  let changed = false;
  const nextMessages = messages.map((message) => {
    let touched = false;
    const nextBlocks = (message.blocks || []).map((block) => {
      if (block?.type !== "tool" || block.publishState?.state !== "staged") return block;
      if (target && block.runId && block.runId !== target) return block;
      if (target && block.publishState?.runId && block.publishState.runId !== target) return block;
      touched = true;
      return {
        ...block,
        publishState: { ...block.publishState, state: "discarded", note: "任务结束，未发布", runId: block.publishState.runId || target },
      };
    });
    if (!touched) return message;
    changed = true;
    return { ...message, blocks: nextBlocks };
  });
  return changed ? nextMessages : messages;
}
