import path from "node:path";
import { stagedEntryFor } from "./写入协调.mjs";

/**
 * write / edit / read 的可信回执（批次 1 阶段 1，方案 docs/plans/2026-12-11-003）。
 *
 * 背景：Pi SDK 的 write/edit 回执是硬编码文案（"Successfully wrote to …"），而项目侧写的是
 * 暂存层（ADR 0022），磁盘要到 Run 收尾才发布——「工具说成功、磁盘没变」会让模型误判失败。
 * 这里在项目侧包一层 execute，只追加事实说明与 details：不改 SDK、不改事件契约、不改暂存/发布模型。
 *
 * 包装点必须唯一：做在 customTools 交给 wrapCustomTool 之前（wrapCustomTool 带
 * HARNESS_WRAPPED 标记，重复包装会被跳过）。
 */
export const RECEIPT_WRAPPED = Symbol("writeReceiptWrapped");

function formatReceiptSize(bytes) {
  const size = Number(bytes) || 0;
  return size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`;
}

function receiptStatusText(status) {
  return ({ added: "新增", modified: "修改" })[status] || String(status || "写入");
}

/** write/edit 回执：在 SDK 原文末尾追加一段落盘说明，并补 details.writeReceipt。 */
export function appendWriteReceipt(result, { kind, relative, entry }) {
  const action = kind === "edit" ? "修改已写入" : "已写入";
  const note = `\n[落盘状态] ${action}本轮暂存区（${relative}，${receiptStatusText(entry.status)}，${formatReceiptSize(entry.size)}）。`
    + "本轮任务结束时才统一发布到磁盘，当前磁盘内容尚未改变；不要因此重复写入，也不要用 bash 去核对磁盘。";
  const content = Array.isArray(result.content) ? [...result.content] : [];
  const textIndex = content.findIndex((part) => part?.type === "text" && typeof part.text === "string");
  if (textIndex >= 0) content[textIndex] = { ...content[textIndex], text: `${content[textIndex].text}${note}` };
  else content.push({ type: "text", text: note.trim() });
  return {
    ...result,
    content,
    details: {
      ...(result.details && typeof result.details === "object" ? result.details : {}),
      writeReceipt: {
        state: "staged",
        kind,
        path: relative,
        stagedPath: entry.stagedPath || null,
        size: Number(entry.size) || 0,
        status: entry.status || null,
      },
    },
  };
}

/** 与 Pi read.js 的 toReadOutput 同口径：改过 content 必须同步重算 structuredContent。 */
export function readStructuredContent(content) {
  const text = content.find((block) => block?.type === "text")?.text ?? "";
  const image = content.find((block) => block?.type === "image");
  return image ? { type: "image", data: image.data, mimeType: image.mimeType, note: text } : text;
}

/** read 来源说明：命中暂存副本时前置一行来源（read 结果按 head 截断，放末尾会被截掉）。 */
export function withReadSourceNote(result, { relative, stagedPath }) {
  const note = `[读取来源] 本次内容来自本轮暂存区（${relative} 的未发布版本），磁盘上可能仍是旧内容。\n\n`;
  const content = Array.isArray(result.content) ? [...result.content] : [];
  const textIndex = content.findIndex((part) => part?.type === "text" && typeof part.text === "string");
  if (textIndex < 0) return result;
  content[textIndex] = { ...content[textIndex], text: `${note}${content[textIndex].text}` };
  return {
    ...result,
    content,
    structuredContent: readStructuredContent(content),
    details: {
      ...(result.details && typeof result.details === "object" ? result.details : {}),
      readSource: { source: "staging", path: relative, stagedPath: stagedPath || null },
    },
  };
}

/** 给 write / edit / read 包一层可信回执。getContext() 返回当前 { runId, workspace }。 */
export function withWriteReceipt(tool, { kind, getContext } = {}) {
  if (!tool || typeof tool.execute !== "function" || tool[RECEIPT_WRAPPED]) return tool;
  const original = tool.execute;
  const wrapped = {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const result = await original(toolCallId, params, signal, onUpdate, ctx);
      try {
        if (!result || typeof result !== "object" || result.isError === true) return result;
        const targetPath = String(params?.path || "");
        if (!targetPath) return result;
        const { runId, workspace } = getContext?.() || {};
        if (!runId || !workspace) return result;
        const staged = stagedEntryFor({ runId, workspace, targetPath: path.resolve(workspace, targetPath) });
        if (!staged?.entry) return result;
        if (kind === "read") {
          return withReadSourceNote(result, { relative: staged.relative, stagedPath: staged.entry.stagedPath || null });
        }
        return appendWriteReceipt(result, { kind, relative: staged.relative, entry: staged.entry });
      } catch {
        return result;
      }
    },
  };
  try { Object.defineProperty(wrapped, RECEIPT_WRAPPED, { value: true }); } catch {}
  return wrapped;
}
