/**
 * 统一文件身份与预览地址（D01）
 *
 * 目标：一个文件在「哪个工作区、哪个相对路径、哪个版本」上被打开时，
 * 所有预览请求（open / raw / text / html / comments / annotations / outline / watch）
 * 都显式携带同一份「文件身份」，避免不同工作区的同名文件互相串内容。
 *
 * 文件身份契约：
 *   {
 *     workspaceId: string,   // 工作区标识（解析后的工作区根路径，realpath）
 *     cwd: string,           // 发给服务端的工作区（通常与 workspaceId 相同）
 *     relativePath: string,  // 相对工作区的文件路径（统一用 "/"）
 *     revision: string,      // 服务端版本/哈希；空字符串表示服务端未提供
 *   }
 *
 * 地址形状（每条都带 cwd + wsid + v）：
 *   /api/doc/<rel>/raw?cwd=<ws>&wsid=<ws>&v=<rev>
 *   /api/doc/<rel>/html?cwd=<ws>&wsid=<ws>&v=<rev>
 *   /api/doc/<rel>/comments?cwd=<ws>&wsid=<ws>&v=<rev>
 *   /api/doc/<rel>/annotations?cwd=<ws>&wsid=<ws>&v=<rev>
 *   /api/doc/<rel>/outline?cwd=<ws>&wsid=<ws>&v=<rev>
 *   /api/doc/<rel>/watch?cwd=<ws>&wsid=<ws>&v=<rev>
 *   /api/doc/<rel>?cwd=<ws>&wsid=<ws>&v=<rev>            （open 元数据）
 *   /api/doc/<rel>/watch/stop?cwd=<ws>&wsid=<ws>          （POST）
 *   /api/doc/<rel>/raw-save?cwd=<ws>&wsid=<ws>            （POST）
 */

import { normalizeArtifactPath, normalizeLocalFileHref } from "./产物类型.js";

/** 共享预览状态：loading | ready | partial | unsupported | failed */
export const PREVIEW_STATE = Object.freeze({
  LOADING: "loading",
  READY: "ready",
  PARTIAL: "partial",
  UNSUPPORTED: "unsupported",
  FAILED: "failed",
});

export const PREVIEW_STATE_LABEL = Object.freeze({
  [PREVIEW_STATE.LOADING]: "加载中",
  [PREVIEW_STATE.READY]: "已就绪",
  [PREVIEW_STATE.PARTIAL]: "部分内容",
  [PREVIEW_STATE.UNSUPPORTED]: "不支持预览",
  [PREVIEW_STATE.FAILED]: "预览失败",
});

/** 归一化相对路径：统一分隔符、去掉前导 "./" 与 "/"。 */
export function normalizeRelativePath(value) {
  return String(value || "")
    .replace(/\\/g, "/")
    .replace(/^(?:\.?\/)+/, "");
}

/**
 * 当前预览（focusedPreview）是否就是输入区「当前打开文件」同一份文件。
 *
 * 2026-12-20：文件预览（doc 标签）的标题与当前打开文件同源，若两份都渲染会在输入栏
 * 出现两个同名文件 chip；meta 行只保留一个文件 chip。判定规则：
 * - doc 预览标签：标题等于当前文件相对路径或末段文件名即视为同一份；
 * - 其他预览：只在带工作区相对路径且与当前文件同路径时判定，避免同名误判；
 *   浏览器 / 画布 / 地图等没有文件路径的预览恒为 false。
 */
export function focusedPreviewMatchesFile(preview, contextFile) {
  if (!preview || !contextFile) return false;
  const contextPath = normalizeRelativePath(contextFile).toLowerCase();
  if (!contextPath) return false;
  const contextName = contextPath.split("/").pop();
  const title = normalizeRelativePath(preview.title).toLowerCase();
  if (preview.kind === "doc" && title && (title === contextPath || title === contextName)) return true;
  const rawPath = String(preview.path || "");
  const previewPath = normalizeRelativePath(rawPath.includes("::") ? rawPath.split("::").pop() : rawPath).toLowerCase();
  return Boolean(previewPath && previewPath === contextPath);
}

/**
 * 构造文件身份。relativePath 缺失时回退 name，便于旧调用点迁移。
 * workspaceId 缺失时回退 cwd。
 */
export function makeFileIdentity(input = {}) {
  const relativePath = normalizeRelativePath(input.relativePath ?? input.name ?? "");
  const cwd = String(input.cwd || input.workspaceId || "");
  const workspaceId = String(input.workspaceId || cwd || "");
  const revision = input.revision == null ? "" : String(input.revision);
  return { workspaceId, cwd: cwd || workspaceId, relativePath, revision };
}

/** 身份去重键：工作区 + 相对路径（不含版本，版本变化不应新建标签）。 */
export function fileIdentityKey(identity) {
  if (!identity) return "";
  const ws = String(identity.workspaceId || identity.cwd || "").replace(/\\/g, "/").toLowerCase();
  return `${ws}::${normalizeRelativePath(identity.relativePath).toLowerCase()}`;
}

/** 两个身份是否指向同一文件（比较工作区 + 相对路径，大小写与分隔符归一）。 */
export function identityMatches(expected, actual) {
  if (!expected || !actual) return false;
  return fileIdentityKey(expected) === fileIdentityKey(actual);
}

/** 把服务端返回 identity 合并进本地身份（保留本地已知的 cwd 兜底）。 */
export function mergeFileIdentity(local, server) {
  if (!server) return makeFileIdentity(local || {});
  return makeFileIdentity({
    workspaceId: server.workspaceId || local?.workspaceId,
    cwd: server.cwd || local?.cwd,
    relativePath: server.relativePath || local?.relativePath,
    revision: server.revision != null ? server.revision : local?.revision,
  });
}

/** 从服务端 raw 响应头读取文件身份（服务端 URL 编码的 JSON）。 */
export function readIdentityHeader(response) {
  try {
    const raw = response?.headers?.get?.("x-oa-file-identity");
    if (!raw) return null;
    return JSON.parse(decodeURIComponent(raw));
  } catch {
    return null;
  }
}

function identityQuery(identity = {}) {
  const params = new URLSearchParams();
  const ws = String(identity.workspaceId || identity.cwd || "");
  if (ws) {
    params.set("cwd", ws);
    params.set("wsid", ws);
  }
  if (identity.revision) params.set("v", String(identity.revision));
  return params.toString();
}

function withQuery(url, query) {
  return query ? `${url}${url.includes("?") ? "&" : "?"}${query}` : url;
}

/**
 * 由文件身份生成全部预览地址。每条地址都携带同一份 cwd/wsid/v。
 */
export function buildDocUrls(identity) {
  const id = makeFileIdentity(identity || {});
  const rel = encodeURIComponent(id.relativePath);
  const base = `/api/doc/${rel}`;
  const query = identityQuery(id);
  const q = (suffix) => withQuery(`${base}${suffix}`, query);
  return {
    base,
    identity: id,
    open: q(""),
    raw: q("/raw"),
    text: q("/text"),
    html: q("/html"),
    comments: q("/comments"),
    annotations: q("/annotations"),
    outline: q("/outline"),
    watch: q("/watch"),
    watchStop: q("/watch/stop"),
    rawSave: q("/raw-save"),
    version: q("/version"),
    textSave: q("/text-save"),
  };
}

/** 用新的 revision 覆盖地址中的 v 参数（刷新时使用服务端最新版本）。 */
export function withRevision(url, revision) {
  if (!url) return url;
  const next = String(revision || "");
  if (!next) return url;
  const [head, search = ""] = String(url).split("?");
  const params = new URLSearchParams(search);
  params.set("v", next);
  return `${head}?${params.toString()}`;
}

/** 判断错误信息是否表示「格式不支持预览」。 */
export function looksUnsupported(message) {
  return /不支持|无法预览|unsupported|not supported|\.doc\b|\.wps\b/i.test(String(message || ""));
}

/** 依据错误归类预览状态。 */
export function previewStateFromError(error) {
  return looksUnsupported(error?.message || error) ? PREVIEW_STATE.UNSUPPORTED : PREVIEW_STATE.FAILED;
}

/** cwd 前缀剥离：模型可能写工作区绝对路径（D:\ws\回报\截图\x.png），
    剥掉 cwd（含收尾斜杠）得到相对路径；剥不掉（前缀不匹配）就按原样归一。 */
function stripWorkspacePrefix(path, cwd) {
  const normalized = normalizeArtifactPath(path);
  const root = String(cwd || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!root) return normalized;
  const lower = normalized.toLowerCase();
  const rootLower = root.toLowerCase();
  if (lower.startsWith(rootLower + "/")) return normalized.slice(root.length + 1);
  if (lower === rootLower) return "";
  return normalized;
}

/**
 * Markdown 图片 src → 可访问地址。
 *
 * 2026-12-15：mdast-util-to-hast 的 image handler 会先对 URL 做 normalizeUri（encodeURI），
 * 中文路径到达组件时已是 `%E5%9B%9E/...`；旧实现直接交给 buildDocUrls 再 encodeURIComponent，
 * 变成 `%25E5...%25...` 双重编码，/api/doc/.../raw 必然 404（结论内嵌截图全部裂图）。
 * 这里先还原一次再统一编码；外链 / data URL / 无 cwd 保持原样。
 */
export function resolveMarkdownImageSrc(src, cwd) {
  let value = String(src || "").trim();
  if (!value || /^(data:|https?:)/i.test(value)) return value;
  try { value = decodeURIComponent(value); } catch { /* 非合法转义序列按原样处理 */ }
  if (!cwd) return value;
  const relative = normalizeLocalFileHref(value);
  if (!relative) return value;
  const rel = stripWorkspacePrefix(relative, cwd);
  if (!rel) return value;
  return buildDocUrls({ cwd, relativePath: rel }).raw;
}
