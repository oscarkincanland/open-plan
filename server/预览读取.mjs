/**
 * 聚焦预览只读读取（P0，2026-11-29，ADR 0050）。
 *
 * 路径守卫顺序：先 path.resolve(workspace, rel) + isInside，再 resolveReadablePath
 * （staging 失败会回退 raw 路径），最后再次 isInside；拒绝运行时/凭据目录。
 * 仅支持 HTML / Markdown / 文本；不写文件、不触发预览刷新。
 */

import fs from "node:fs";
import path from "node:path";
import { isInside } from "./workspace.mjs";
import { resolveReadablePath } from "./写入协调.mjs";
import { htmlToMarkdown } from "./网页读取.mjs";

export const PREVIEW_FORBIDDEN_SEGMENTS = Object.freeze([".oaw", ".sessions", ".规聚会话", "node_modules"]);
export const PREVIEW_SUPPORTED_EXTENSIONS = Object.freeze([".html", ".htm", ".md", ".markdown", ".txt"]);

export function previewReadError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

/** 归一化为工作区相对路径；绝对路径、盘符、`..` 与运行时目录一律拒绝。 */
export function normalizePreviewRelativePath(raw) {
  const rel = String(raw || "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!rel) throw previewReadError("PREVIEW_NO_PATH", "当前聚焦预览没有工作区文件路径");
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..")) {
    throw previewReadError("PREVIEW_PATH_REJECTED", `预览路径必须是工作区相对路径：${raw}`);
  }
  if (rel.split("/").some((segment) => PREVIEW_FORBIDDEN_SEGMENTS.includes(segment))) {
    throw previewReadError("PREVIEW_PATH_REJECTED", `拒绝读取运行时/凭据目录：${rel}`);
  }
  return rel;
}

/**
 * 读取当前预览正文。
 * @returns {Promise<{type:string, path:string, content:string, truncated:boolean, totalChars:number}>}
 */
export async function readPreviewText({ workspace, relativePath, maxChars = 12000, mode = "text", runId = null } = {}) {
  const ws = String(workspace || "").trim();
  if (!ws) throw previewReadError("PREVIEW_NO_WORKSPACE", "缺少当前工作区");
  const rel = normalizePreviewRelativePath(relativePath);
  const absolute = path.resolve(ws, rel);
  if (!isInside(ws, absolute)) throw previewReadError("PREVIEW_PATH_REJECTED", `预览路径不在当前工作区：${rel}`);
  let readable = absolute;
  try {
    readable = resolveReadablePath({ runId, workspace: ws, targetPath: absolute });
  } catch {}
  if (!isInside(ws, readable)) throw previewReadError("PREVIEW_PATH_REJECTED", `预览路径解析后不在当前工作区：${rel}`);

  const ext = path.extname(rel).toLowerCase();
  if (!PREVIEW_SUPPORTED_EXTENSIONS.includes(ext)) {
    throw previewReadError("PREVIEW_UNSUPPORTED", `P0 只支持 HTML / Markdown / 文本预览，当前为 ${ext || "无扩展名"}。`);
  }
  const limit = Math.min(30000, Math.max(1, Number(maxChars) || 12000));
  let raw = "";
  try {
    raw = await fs.promises.readFile(readable, "utf8");
  } catch (error) {
    throw previewReadError("PREVIEW_READ_FAILED", `读取预览失败：${String(error?.message || error).slice(0, 300)}`);
  }
  const type = ext === ".html" || ext === ".htm" ? "html" : (ext === ".md" || ext === ".markdown" ? "markdown" : "text");
  let convertedTruncated = false;
  let content = "";
  if (type === "html") {
    const converted = htmlToMarkdown(raw, limit);
    content = String(converted?.markdown ?? converted ?? "").slice(0, limit);
    convertedTruncated = converted?.truncated === true;
  } else {
    content = raw.slice(0, limit);
  }
  if (String(mode || "text").toLowerCase() === "outline") {
    const outline = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && (/^#{1,6}\s+/.test(line) || /^\*\*[^*]+\*\*$/.test(line)))
      .slice(0, 80);
    content = outline.length ? outline.join("\n") : content.split(/\r?\n/).filter(Boolean).slice(0, 40).join("\n");
  }
  return {
    type,
    path: rel,
    content,
    truncated: convertedTruncated || raw.length > limit || raw.length > content.length,
    totalChars: raw.length,
  };
}
