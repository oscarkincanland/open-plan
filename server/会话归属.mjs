/**
 * 会话归属与 Runtime 重建恢复（2026-12-20）。
 *
 * 背景：空闲淘汰 / SSE 重连 / 服务重启后重建 Runtime 时，如果直接调用
 * SessionManager.create() 会为同一个 thread 新建空会话，导致上下文归零、
 * 模型看不到历史。本模块只做纯解析：给定 client/thread/workspace，找到该会话
 * 原来对应的 Pi 会话 JSONL 文件，供 agent.mjs 以 SessionManager.open 恢复。
 */
import fs from "node:fs";
import path from "node:path";

export const THREAD_SESSION_MAP_LIMIT = 500;
const SESSION_HEADER_READ_BYTES = 16 * 1024;

function normalizePathForCompare(value) {
  let resolved = String(value || "").trim();
  if (!resolved) return "";
  try { resolved = fs.realpathSync(resolved); } catch {}
  resolved = path.resolve(resolved).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function sameWorkspacePath(left, right) {
  const a = normalizePathForCompare(left);
  const b = normalizePathForCompare(right);
  return Boolean(a && b && a === b);
}

/** 读取 Pi 会话文件首行头（只读前 16KB，不整读大文件）。 */
export function readPiSessionHeader(filePath) {
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return null;
    const size = Math.min(SESSION_HEADER_READ_BYTES, stat.size);
    const buffer = Buffer.alloc(size);
    fd = fs.openSync(filePath, "r");
    const read = fs.readSync(fd, buffer, 0, size, 0);
    const firstLine = buffer.subarray(0, read).toString("utf8").split(/\r?\n/, 1)[0];
    const header = JSON.parse(firstLine);
    return header && typeof header === "object" ? header : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/** 递归扫描会话目录下的 Pi 会话文件（只保留合法 session 头）。 */
export function scanPiSessionFiles(sessionStore, { maxDepth = 4 } = {}) {
  const root = String(sessionStore || "").trim();
  if (!root || !fs.existsSync(root)) return [];
  const files = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !/\.jsonl$/i.test(entry.name)) continue;
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(fullPath).mtimeMs; } catch {}
      const header = readPiSessionHeader(fullPath);
      if (!header || header.type !== "session") continue;
      files.push({ fullPath, fileName: entry.name, mtimeMs, header });
    }
  };
  walk(root, 0);
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function threadSessionMapKey(clientId, workspace) {
  return `${String(clientId || "")}::${normalizePathForCompare(workspace)}`;
}

export function loadThreadSessionMap(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (raw && typeof raw === "object" && raw.entries && typeof raw.entries === "object") return raw.entries;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  } catch {}
  return {};
}

export function upsertThreadSessionEntry(entries, key, patch = {}, { limit = THREAD_SESSION_MAP_LIMIT, now = new Date().toISOString() } = {}) {
  const next = { ...(entries && typeof entries === "object" ? entries : {}) };
  const previous = next[key] && typeof next[key] === "object" ? next[key] : {};
  next[key] = { ...previous, ...patch, updatedAt: patch.updatedAt || now };
  const keys = Object.keys(next);
  if (keys.length > limit) {
    keys.sort((a, b) => String(next[a]?.updatedAt || "").localeCompare(String(next[b]?.updatedAt || "")));
    for (const stale of keys.slice(0, keys.length - limit)) delete next[stale];
  }
  return next;
}

function workspaceMatches(workspace, headerCwd) {
  if (!workspace) return true;
  if (!headerCwd) return true;
  return sameWorkspacePath(workspace, headerCwd);
}

/**
 * 解析 Runtime 重建时应恢复的 Pi 会话文件。
 * 优先级：显式映射 → 运行时记录（同 key/thread 最近 sessionId）→ 会话头 threadId。
 * 返回 { fullPath, sessionId, source } 或 null。
 */
export function resolveThreadSessionFile({
  sessionStore,
  clientId = "",
  threadId = "",
  workspace = "",
  mappingEntry = null,
  runtimeRecords = [],
} = {}) {
  const resolveMapped = () => {
    if (!mappingEntry || typeof mappingEntry !== "object") return null;
    if (mappingEntry.sessionFile) {
      const resolved = path.resolve(String(mappingEntry.sessionFile));
      if (fs.existsSync(resolved)) {
        const header = readPiSessionHeader(resolved);
        if (header?.type === "session" && workspaceMatches(workspace, header.cwd)) {
          return { fullPath: resolved, sessionId: String(header.id || mappingEntry.sessionId || ""), source: "thread-map" };
        }
      }
    }
    if (mappingEntry.sessionId) {
      const files = scanPiSessionFiles(sessionStore);
      const matched = files.find((file) => String(file.header?.id || "") === String(mappingEntry.sessionId));
      if (matched && workspaceMatches(workspace, matched.header?.cwd)) {
        return { fullPath: matched.fullPath, sessionId: String(matched.header.id || mappingEntry.sessionId), source: "thread-map" };
      }
    }
    return null;
  };

  const mapped = resolveMapped();
  if (mapped) return mapped;

  const files = scanPiSessionFiles(sessionStore);
  const byId = new Map();
  for (const file of files) {
    const id = String(file.header?.id || "");
    if (id) byId.set(id, file);
  }

  // 运行时记录：空闲淘汰/重启后 Runtime 记录里仍保留 key + sessionId。
  const records = [...(Array.isArray(runtimeRecords) ? runtimeRecords : [])]
    .filter((record) => record
      && record.sessionId
      && ((clientId && record.key === clientId) || (threadId && record.threadId === threadId)))
    .sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")));
  for (const record of records) {
    const matched = byId.get(String(record.sessionId));
    if (matched && workspaceMatches(workspace, matched.header?.cwd)) {
      return { fullPath: matched.fullPath, sessionId: String(record.sessionId), source: "runtime-record" };
    }
  }

  // 会话头标注过 threadId 的旧会话（/api/agent/new 与 /api/agent/resume 会写入）。
  if (threadId) {
    const matched = files
      .filter((file) => String(file.header?.threadId || "") === String(threadId) && workspaceMatches(workspace, file.header?.cwd))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (matched[0]) {
      return { fullPath: matched[0].fullPath, sessionId: String(matched[0].header?.id || ""), source: "session-header" };
    }
  }
  return null;
}
