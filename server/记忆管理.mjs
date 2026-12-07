import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { appendEvent } from "./事件存储.mjs";
import { getRun } from "./runs.mjs";
import { normalizeWorkspace, AGENT_DIR } from "./workspace.mjs";
import { atomicWriteFile, atomicWriteJson, ensureDirectory } from "./持久化工具.mjs";
import { acquireWriteLock, releaseWriteLock } from "./写入协调.mjs";
import { formatMemoryEntry, parseMemoryEntry, normalizeScope, isMemoryExpired, isMemoryStale } from "./记忆元数据.mjs";
import { evaluateMemoryCandidate } from "./记忆准入.mjs";

const PROJECT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PROPOSALS_FILE = process.env.OAW_MEMORY_PROPOSALS_FILE || path.join(PROJECT_DIR, ".oaw", "memory-proposals.json");
const ARCHIVE_DIR = process.env.OAW_MEMORY_ARCHIVE_DIR || path.join(PROJECT_DIR, ".oaw", "memory-archive");
const MAX_PROPOSALS = 300;
const MAX_CONTENT = 1200;
const MAX_HISTORY = 60;
const PENDING_TTL_DAYS = 14;

export const MEMORY_CATEGORIES = Object.freeze({
  project_fact: "项目事实",
  work_rule: "工作规则",
  user_preference: "用户偏好",
  lesson: "经验教训",
  resource_index: "资料索引",
});

const CATEGORY_BY_LABEL = new Map(Object.entries(MEMORY_CATEGORIES).map(([key, label]) => [label, key]));

function now() { return new Date().toISOString(); }

function cleanText(value, max = MAX_CONTENT) {
  return String(value ?? "").trim().slice(0, max);
}

function categoryFrom(value) {
  const raw = cleanText(value, 80);
  if (MEMORY_CATEGORIES[raw]) return raw;
  if (CATEGORY_BY_LABEL.has(raw)) return CATEGORY_BY_LABEL.get(raw);
  if (/项目信息|项目事实|project/i.test(raw)) return "project_fact";
  if (/规则|准则|工作规则|rule/i.test(raw)) return "work_rule";
  if (/偏好|preference/i.test(raw)) return "user_preference";
  if (/资料|索引|resource/i.test(raw)) return "resource_index";
  if (/经验|教训|lesson/i.test(raw)) return "lesson";
  const error = new Error(`不支持的记忆分类：${raw || "（空）"}`);
  error.code = "MEMORY_CATEGORY_INVALID";
  throw error;
}

function labelFor(category) {
  return MEMORY_CATEGORIES[categoryFrom(category)];
}

function requireWorkspace(workspace) {
  const root = normalizeWorkspace(workspace);
  if (!root) {
    const error = new Error("记忆所属工作区不存在或不是文件夹");
    error.code = "MEMORY_WORKSPACE_INVALID";
    throw error;
  }
  return root;
}

function proposalsFile() {
  ensureDirectory(path.dirname(PROPOSALS_FILE));
  return PROPOSALS_FILE;
}

/**
 * 读取候选库。
 * strict=true（所有写路径）时，损坏的 JSON 抛 MEMORY_STORE_CORRUPT，绝不返回空数组后覆盖整库。
 * 损坏文件会先复制一份 `.corrupt-<时间>` 备份，便于人工恢复。
 */
function readStoredProposals({ strict = false } = {}) {
  const file = proposalsFile();
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    if (strict) throw error;
    return [];
  }
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value)) throw new Error("proposals 不是数组");
    return value;
  } catch (error) {
    let backup = "";
    try {
      // 同一份损坏内容只备份一次，避免每次 GET 轮询都复制一份。
      const digest = crypto.createHash("sha1").update(String(raw || "")).digest("hex").slice(0, 10);
      backup = `${file}.corrupt-${digest}`;
      if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
    } catch {}
    const wrapped = new Error(`记忆候选库无法解析（已备份到 ${backup || "（备份失败）"}）：${error?.message || error}`);
    wrapped.code = "MEMORY_STORE_CORRUPT";
    wrapped.backup = backup || null;
    if (strict) throw wrapped;
    console.warn("[memory] 候选库损坏，本次读取按空处理：", wrapped.message);
    return [];
  }
}

/**
 * 保存候选库。
 * 规则（2026-11-23）：
 *  - pending 永不因上限被淘汰；
 *  - 超过上限时只把最旧的终态候选归档到 `.oaw/memory-archive/`，并写归档清单事件；
 *  - 归档文件保留全部内容，不丢数据。
 */
function saveStoredProposals(items) {
  const list = (Array.isArray(items) ? items : []).filter(Boolean);
  if (list.length <= MAX_PROPOSALS) {
    atomicWriteJson(proposalsFile(), list);
    return list;
  }
  const overflow = list.length - MAX_PROPOSALS;
  const terminal = list
    .filter((item) => String(item?.status || "") !== "pending")
    .sort((a, b) => String(a?.createdAt || "").localeCompare(String(b?.createdAt || "")));
  const archived = terminal.slice(0, overflow);
  if (!archived.length) {
    // 全是 pending：宁可超过上限，也不静默删除用户待审内容。
    atomicWriteJson(proposalsFile(), list);
    return list;
  }
  try {
    ensureDirectory(ARCHIVE_DIR);
    const archiveFile = path.join(
      ARCHIVE_DIR,
      `proposals-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 8)}.json`,
    );
    atomicWriteJson(archiveFile, {
      archivedAt: new Date().toISOString(),
      reason: `候选库超过 ${MAX_PROPOSALS} 条，归档最旧终态候选`,
      items: archived,
    });
    const archivedRefs = new Set(archived);
    const kept = list.filter((item) => !archivedRefs.has(item));
    atomicWriteJson(proposalsFile(), kept);
    appendEvent({
      type: "memory_proposals_archived",
      data: {
        count: archived.length,
        file: path.relative(PROJECT_DIR, archiveFile).replace(/\\/g, "/"),
        remaining: kept.length,
        pending: kept.filter((item) => item.status === "pending").length,
      },
    });
    return kept;
  } catch (error) {
    // 归档失败时不能“静默不落盘”：退回把完整列表写回主文件（宁可超限也不丢新候选）。
    console.warn("[memory] 候选库归档失败，退回写主文件：", error?.message || error);
    try {
      atomicWriteJson(proposalsFile(), list);
      return list;
    } catch (writeError) {
      const fatal = new Error(`记忆候选库写入失败：${writeError?.message || writeError}`);
      fatal.code = "MEMORY_STORE_WRITE_FAILED";
      throw fatal;
    }
  }
}

/** pending 超过 14 天自动过期（只改状态，不删除；由读取时惰性执行）。 */
function expirePendingProposals(items = []) {
  const cutoff = Date.now() - PENDING_TTL_DAYS * 86400000;
  let changed = false;
  const expiredIds = [];
  const next = (Array.isArray(items) ? items : []).map((item) => {
    if (String(item?.status || "") !== "pending") return item;
    const created = Date.parse(String(item?.createdAt || ""));
    if (!Number.isFinite(created) || created > cutoff) return item;
    changed = true;
    const proposal = normalizeProposal(item);
    proposal.status = "expired";
    proposal.expiredAt = now();
    proposal.rejectionReason = proposal.rejectionReason || `超过 ${PENDING_TTL_DAYS} 天未审核，自动过期`;
    appendHistory(proposal, "expired", { reason: proposal.rejectionReason });
    expiredIds.push(proposal.id);
    return proposal;
  });
  if (expiredIds.length) {
    // 批量过期只发一条事件，避免首次列 300 条时写 300 条持久事件。
    appendEvent({
      type: "memory_proposal_expired",
      data: { id: "batch", status: "expired", count: expiredIds.length, ids: expiredIds, reason: `超过 ${PENDING_TTL_DAYS} 天未审核` },
    });
  }
  return { items: next, changed };
}

function normalizeProposal(item) {
  const category = categoryFrom(item.category || item.section || "经验教训");
  const workspace = item.workspace ? normalizeWorkspace(item.workspace) || item.workspace : null;
  const threadKey = item.threadKey || item.threadId || null;
  return {
    ...item,
    version: Number(item.version) || 1,
    category,
    section: labelFor(category),
    workspace,
    threadKey,
    content: cleanText(item.content),
    status: String(item.status || "pending"),
    source: item.source || { type: "agent", runId: item.runId || null, threadId: item.threadId || null },
    history: Array.isArray(item.history) ? item.history.slice(-MAX_HISTORY) : [],
  };
}

function eventDetails(proposal) {
  return {
    id: proposal.id,
    category: proposal.category,
    section: proposal.section,
    workspace: proposal.workspace,
    projectId: proposal.projectId || null,
    runId: proposal.runId || null,
    threadId: proposal.threadId || null,
    status: proposal.status,
    version: proposal.version,
  };
}

function appendHistory(proposal, action, details = {}) {
  proposal.version = Number(proposal.version || 0) + 1;
  proposal.updatedAt = now();
  proposal.history = [...(Array.isArray(proposal.history) ? proposal.history : []), {
    version: proposal.version,
    action,
    at: proposal.updatedAt,
    ...details,
  }].slice(-MAX_HISTORY);
}

function findStoredProposal(items, id) {
  const proposal = items.find((item) => item.id === String(id || ""));
  return proposal ? normalizeProposal(proposal) : null;
}

function conflict(message, details = {}) {
  const error = new Error(message);
  error.code = "MEMORY_PROPOSAL_CONFLICT";
  error.details = details;
  return error;
}

export function listMemoryProposals({ threadKey = "", workspace = "", projectId = "", category = "", status = "" } = {}) {
  const normalizedWorkspace = workspace ? normalizeWorkspace(workspace) || String(workspace) : "";
  const normalizedCategory = category ? categoryFrom(category) : "";
  const stored = readStoredProposals();
  const expired = expirePendingProposals(stored);
  if (expired.changed) {
    try { saveStoredProposals(expired.items); } catch {}
  }
  return expired.items.map(normalizeProposal).filter((proposal) =>
    (!threadKey || proposal.threadKey === threadKey || proposal.threadId === threadKey) &&
    (!normalizedWorkspace || proposal.workspace === normalizedWorkspace) &&
    (!projectId || proposal.projectId === projectId) &&
    (!normalizedCategory || proposal.category === normalizedCategory) &&
    (!status || status === "all" || proposal.status === status)
  );
}

export function createMemoryProposal({ clientId = null, threadId = null, threadKey = null, workspace, projectId = null, runId = null, category, section, content, scope = "workspace", confidence = null, supersedes = "", expiresAt = null, source = {} } = {}) {
  const root = requireWorkspace(workspace);
  const body = cleanText(content);
  if (!body) {
    const error = new Error("记忆建议内容不能为空");
    error.code = "MEMORY_CONTENT_EMPTY";
    throw error;
  }
  const run = runId ? getRun(runId) : null;
  const normalizedCategory = categoryFrom(category || section || "经验教训");
  const createdAt = now();
  const proposal = {
    id: `memory_${crypto.randomUUID()}`,
    version: 1,
    clientId: clientId || null,
    threadId: threadId || null,
    threadKey: threadKey || threadId || null,
    workspace: root,
    projectId: projectId || run?.projectId || null,
    runId: runId || null,
    category: normalizedCategory,
    section: labelFor(normalizedCategory),
    content: body,
    // 2026-11-19-001 批次 C：元数据随建议一起进入待审核队列，批准时原样落盘。
    scope,
    confidence,
    supersedes: String(supersedes || "").slice(0, 80),
    expiresAt: /^\d{4}-\d{2}-\d{2}$/.test(String(expiresAt || "")) ? String(expiresAt) : null,
    status: "pending",
    source: {
      type: source.type || "agent",
      label: source.label || "Agent 建议",
      runId: runId || null,
      threadId: threadId || null,
      clientId: clientId || null,
      ...source,
    },
    createdAt,
    updatedAt: createdAt,
    history: [{ version: 1, action: "created", at: createdAt, content: body }],
  };
  const items = readStoredProposals({ strict: true });
  items.push(proposal);
  saveStoredProposals(items);
  appendEvent({ clientId, threadId, runId, type: "memory_proposal_created", data: eventDetails(proposal) });
  return proposal;
}

export function editMemoryProposal(id, { content, category, section } = {}) {
  const items = readStoredProposals({ strict: true });
  const index = items.findIndex((item) => item.id === String(id || ""));
  if (index < 0) return { ok: false, status: 404, error: "proposal not found" };
  const proposal = normalizeProposal(items[index]);
  if (proposal.status !== "pending") return { ok: false, status: 409, code: "MEMORY_PROPOSAL_CONFLICT", error: "只有待审核建议可以编辑" };
  const nextContent = content === undefined ? proposal.content : cleanText(content);
  if (!nextContent) return { ok: false, status: 400, code: "MEMORY_CONTENT_EMPTY", error: "记忆建议内容不能为空" };
  const nextCategory = category || section ? categoryFrom(category || section) : proposal.category;
  const previous = { content: proposal.content, category: proposal.category };
  proposal.content = nextContent;
  proposal.category = nextCategory;
  proposal.section = labelFor(nextCategory);
  appendHistory(proposal, "edited", { previous, content: nextContent, category: nextCategory });
  items[index] = proposal;
  saveStoredProposals(items);
  appendEvent({ clientId: proposal.clientId, threadId: proposal.threadId, runId: proposal.runId, type: "memory_proposal_edited", data: eventDetails(proposal) });
  return { ok: true, proposal };
}

export function rejectMemoryProposal(id, reason = "用户拒绝该记忆建议") {
  const items = readStoredProposals({ strict: true });
  const index = items.findIndex((item) => item.id === String(id || ""));
  if (index < 0) return { ok: false, status: 404, error: "proposal not found" };
  const proposal = normalizeProposal(items[index]);
  if (proposal.status !== "pending") return { ok: false, status: 409, code: "MEMORY_PROPOSAL_CONFLICT", error: "只有待审核建议可以拒绝" };
  proposal.status = "rejected";
  proposal.rejectionReason = cleanText(reason, 300) || "用户拒绝该记忆建议";
  proposal.rejectedAt = now();
  appendHistory(proposal, "rejected", { reason: proposal.rejectionReason });
  items[index] = proposal;
  saveStoredProposals(items);
  appendEvent({ clientId: proposal.clientId, threadId: proposal.threadId, runId: proposal.runId, type: "memory_proposal_rejected", data: { ...eventDetails(proposal), reason: proposal.rejectionReason } });
  return { ok: true, proposal };
}

function memoryFile(workspace) {
  return path.join(requireWorkspace(workspace), "memory", "MEMORY.md");
}

/** 索引行：`- [mem_x] 摘要（→ category.md）`，健康度/召回都跳过。 */
const MEMORY_INDEX_LINE = /^-\s*\[([A-Za-z][A-Za-z0-9_-]{2,40})\]\s*(.*?)（→\s*([^）]+)）\s*$/;
const MEMORY_CATEGORY_BY_TITLE = [
  [/规则|准则/, "work_rule"],
  [/偏好|preference/i, "user_preference"],
  [/项目信息|项目事实|项目状态|project/i, "project_fact"],
  [/经验|教训|lesson/i, "lesson"],
  [/资料|索引|resource/i, "resource_index"],
];

function categoryFromSection(title = "", file = "") {
  const text = String(title || "");
  for (const [pattern, category] of MEMORY_CATEGORY_BY_TITLE) {
    if (pattern.test(text)) return category;
  }
  const base = path.basename(String(file || "")).toLowerCase();
  for (const category of Object.keys(MEMORY_CATEGORIES)) {
    if (base.startsWith(category)) return category;
  }
  return "project_fact";
}

function legacyMemoryId(content = "") {
  return `legacy_${crypto.createHash("sha1").update(String(content || "")).digest("hex").slice(0, 8)}`;
}

function memoryEntryFiles(root) {
  const files = [];
  const dir = path.join(root, "memory");
  const walk = (current, prefix = "") => {
    let list = [];
    try { list = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of list.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isFile() && !entry.name.startsWith(".") && /\.(md|txt)$/i.test(entry.name)) {
        files.push({ file: path.join(current, entry.name), relative: `memory/${rel}`, global: false });
      } else if (entry.isDirectory() && !entry.name.startsWith(".")) {
        walk(path.join(current, entry.name), rel);
      }
    }
  };
  walk(dir);
  const globalFile = userMemoryFile();
  if (fs.existsSync(globalFile)) files.push({ file: globalFile, relative: "USER.md（全局）", global: true });
  return files;
}

/** 列出正式记忆条目（给健康度/复核/撤回用），含行号与稳定 id。 */
export function inspectMemoryEntries(workspace) {
  const root = requireWorkspace(workspace);
  const out = [];
  for (const item of memoryEntryFiles(root)) {
    let text = "";
    try { text = fs.readFileSync(item.file, "utf8"); } catch { continue; }
    let section = "";
    text.split(/\r?\n/).forEach((line, lineIndex) => {
      const heading = line.match(/^##\s+(.+?)\s*$/);
      if (heading) { section = heading[1]; return; }
      if (!/^\s*[-*]\s+\S/.test(line)) return;
      if (MEMORY_INDEX_LINE.test(line.trim())) return;
      if (line.includes("（可能过时：")) return;
      const parsed = parseMemoryEntry(line);
      if (!parsed.content) return;
      const id = parsed.id || legacyMemoryId(parsed.content);
      out.push({
        ...parsed,
        id,
        category: categoryFromSection(section, item.file),
        file: item.relative,
        absoluteFile: item.file,
        global: item.global,
        lineIndex,
        stale: isMemoryExpired(parsed) || isMemoryStale(parsed),
      });
    });
  }
  // 同 id / 同内容只保留一条（分类文件与旧 MEMORY.md 并存期间可能重复）。
  const byId = new Map();
  for (const entry of out) {
    const key = entry.id || normalizeContentText(entry.content);
    if (!byId.has(key)) byId.set(key, entry);
  }
  return [...byId.values()];
}

function lockForMemoryFile(root, file) {
  const workspace = path.resolve(file).startsWith(path.resolve(root)) ? root : path.dirname(path.dirname(file));
  return acquireWriteLock({
    workspace,
    targetPath: file,
    runId: `memory_entry_${crypto.randomUUID()}`,
    kind: "memory_approval",
  });
}

/** 复核条目：只更新 lastVerified，不改变内容/scope/置信度/到期。 */
function findEntryLineIndex(lines = [], { id = "", content = "" } = {}) {
  const targetId = String(id || "").trim();
  const targetContent = normalizeContentText(content);
  return lines.findIndex((line) => lineMatchesTarget(line, targetId, targetContent));
}

export function verifyMemoryEntry({ workspace, id = "", content = "", file = "" } = {}) {
  const root = requireWorkspace(workspace);
  const entries = inspectMemoryEntries(root);
  const target = entries.find((entry) => (file ? entry.file === file : true)
    && (id ? entry.id === id : normalizeContentText(entry.content) === normalizeContentText(content)));
  if (!target) return { ok: false, status: 404, error: "记忆条目不存在（可能已被撤回）" };
  const lock = lockForMemoryFile(root, target.absoluteFile);
  try {
    const text = fs.readFileSync(target.absoluteFile, "utf8");
    const lines = text.split(/\r?\n/);
    // 锁内重读并按 id/内容重新定位，避免 inspect 之后有人插入/删除导致改错行。
    const lineIndex = findEntryLineIndex(lines, { id: target.id, content: target.content });
    if (lineIndex < 0) return { ok: false, status: 409, code: "MEMORY_ENTRY_STALE", error: "记忆条目已变化，请刷新后重试" };
    const parsed = parseMemoryEntry(lines[lineIndex] || "");
    lines[lineIndex] = formatMemoryEntry({
      content: parsed.content,
      scope: parsed.scope,
      confidence: parsed.confidence,
      lastVerified: new Date().toISOString().slice(0, 10),
      id: target.id,
      expiresAt: parsed.expiresAt,
    });
    atomicWriteFile(target.absoluteFile, lines.join("\n"), "utf8");
    appendEvent({
      type: "memory_verified",
      data: { workspace: root, id: target.id, file: target.file },
    });
    return { ok: true, id: target.id, file: target.file, lastVerified: new Date().toISOString().slice(0, 10) };
  } finally {
    releaseWriteLock(lock);
  }
}

/** 撤回条目：从正式文件删除，不再参与召回。 */
export function revokeMemoryEntry({ workspace, id = "", content = "", file = "", reason = "" } = {}) {
  const root = requireWorkspace(workspace);
  const entries = inspectMemoryEntries(root);
  const target = entries.find((entry) => (file ? entry.file === file : true)
    && (id ? entry.id === id : normalizeContentText(entry.content) === normalizeContentText(content)));
  if (!target) return { ok: false, status: 404, error: "记忆条目不存在（可能已被撤回）" };
  const indexFile = memoryFile(root);
  const targets = target.global ? [target.absoluteFile] : [...new Set([target.absoluteFile, indexFile])].sort();
  const locks = targets.map((file) => lockForMemoryFile(root, file));
  try {
    const text = fs.readFileSync(target.absoluteFile, "utf8");
    const lines = text.split(/\r?\n/);
    const lineIndex = findEntryLineIndex(lines, { id: target.id, content: target.content });
    if (lineIndex < 0) return { ok: false, status: 409, code: "MEMORY_ENTRY_STALE", error: "记忆条目已变化，请刷新后重试" };
    lines.splice(lineIndex, 1);
    atomicWriteFile(target.absoluteFile, lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n", "utf8");
    if (!target.global) removeIndexLines(root, target.id);
    appendEvent({
      type: "memory_revoked",
      data: { workspace: root, id: target.id, file: target.file, reason: cleanText(reason, 200) || "用户撤回" },
    });
    return { ok: true, id: target.id, file: target.file };
  } finally {
    for (const lock of locks.reverse()) releaseWriteLock(lock);
  }
}

/** 记忆健康度（面板展示；只读）。 */
export function memoryHealth(workspace) {
  const root = requireWorkspace(workspace);
  const entries = inspectMemoryEntries(root);
  const withConfidence = entries.filter((entry) => entry.confidence !== null);
  const stale = entries.filter((entry) => isMemoryStale(entry));
  const expired = entries.filter((entry) => isMemoryExpired(entry));
  const byCategory = {};
  for (const entry of entries) byCategory[entry.category] = (byCategory[entry.category] || 0) + 1;
  const files = memoryEntryFiles(root).map((item) => ({
    file: item.relative,
    global: item.global,
    entries: entries.filter((entry) => entry.file === item.relative).length,
  }));
  return {
    workspace: root,
    total: entries.length,
    stale: stale.length,
    expired: expired.length,
    global: entries.filter((entry) => entry.global).length,
    withMeta: entries.filter((entry) => entry.hasMeta).length,
    withId: entries.filter((entry) => entry.id && !String(entry.id).startsWith("legacy_")).length,
    avgConfidence: withConfidence.length
      ? Math.round((withConfidence.reduce((sum, entry) => sum + entry.confidence, 0) / withConfidence.length) * 100) / 100
      : null,
    byCategory,
    files,
    entries: [...entries].sort((a, b) => Number(b.stale) - Number(a.stale)).slice(0, 100).map((entry) => ({
      id: entry.id,
      content: entry.content.slice(0, 160),
      category: entry.category,
      file: entry.file,
      scope: entry.scope,
      confidence: entry.confidence,
      lastVerified: entry.lastVerified,
      expiresAt: entry.expiresAt,
      stale: entry.stale,
      expired: isMemoryExpired(entry),
    })),
  };
}

/**
 * 旧布局迁移：MEMORY.md 里的 `- ` 旧条目复制到分类文件，并在 MEMORY.md 留索引行。
 * 备份原文件；幂等；不删除旧内容以外的任何东西。
 */
export function migrateMemoryLayout(workspace) {
  const root = requireWorkspace(workspace);
  const indexFile = memoryFile(root);
  let text = "";
  try { text = fs.readFileSync(indexFile, "utf8"); } catch {
    return { ok: true, migrated: 0, skipped: 0, backup: null };
  }
  const lines = text.split(/\r?\n/);
  let section = "";
  let migrated = 0;
  let skipped = 0;
  const byCategory = new Map();
  const nextLines = lines.map((line) => {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) { section = heading[1]; return line; }
    if (!/^\s*[-*]\s+\S/.test(line)) return line;
    if (MEMORY_INDEX_LINE.test(line.trim())) return line;
    const parsed = parseMemoryEntry(line);
    if (!parsed.content) return line;
    const category = categoryFromSection(section, indexFile);
    const entries = byCategory.get(category) || [];
    if (entries.some((item) => normalizeContentText(item.content) === normalizeContentText(parsed.content))) {
      skipped += 1;
      return line;
    }
    const id = parsed.id || legacyMemoryId(parsed.content);
    // 迁移不得丢元数据：有元数据的条目原样保留 置信度/核验/适用/id/到期；
    // 旧的无元数据条目保持原样（不伪造“今天核验”）。
    const entryLine = parsed.hasMeta
      ? formatMemoryEntry({
        content: parsed.content,
        scope: parsed.scope,
        confidence: parsed.confidence,
        lastVerified: parsed.lastVerified,
        id,
        expiresAt: parsed.expiresAt,
      })
      : `- ${parsed.content}`;
    entries.push({ content: parsed.content, line: entryLine });
    byCategory.set(category, entries);
    migrated += 1;
    return `- [${id}] ${summaryOf(parsed.content)}（→ ${category}.md）`;
  });
  if (!migrated) return { ok: true, migrated: 0, skipped, backup: null };

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = path.join(root, "memory", `MEMORY.md.bak-${stamp}`);
  atomicWriteFile(backup, text, "utf8");

  const locks = [];
  try {
    const targets = [indexFile, ...[...byCategory.keys()].map((category) => categoryFile(root, category))].sort();
    for (const target of targets) {
      locks.push(acquireWriteLock({
        workspace: root,
        targetPath: target,
        runId: `memory_migrate_${crypto.randomUUID()}`,
        kind: "memory_approval",
      }));
    }
    // 拿到锁后确认 MEMORY.md 没被面板/审批改过，避免用旧快照覆盖新内容。
    let current = "";
    try { current = fs.readFileSync(indexFile, "utf8"); } catch {}
    if (current !== text) {
      return { ok: false, status: 409, code: "MEMORY_ENTRY_STALE", error: "记忆文件已变化，请刷新后重试迁移" };
    }
    for (const [category, entries] of byCategory.entries()) {
      const file = categoryFile(root, category);
      let targetText = "";
      try { targetText = fs.readFileSync(file, "utf8"); } catch {}
      if (!targetText) targetText = `# 记忆 · ${labelFor(category)}\n`;
      for (const entry of entries) {
        targetText = upsertSectionEntry(targetText, `## ${labelFor(category)}`, entry.line);
      }
      atomicWriteFile(file, targetText, "utf8");
    }
    atomicWriteFile(indexFile, nextLines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n", "utf8");
    appendEvent({
      type: "memory_layout_migrated",
      data: { workspace: root, migrated, skipped, backup: path.basename(backup) },
    });
    return { ok: true, migrated, skipped, backup: path.basename(backup) };
  } finally {
    for (const lock of locks.reverse()) releaseWriteLock(lock);
  }
}

/** 全局用户级记忆文件（scope=user）。测试可用 OAW_MEMORY_USER_FILE 隔离。 */
function userMemoryFile() {
  return process.env.OAW_MEMORY_USER_FILE || path.join(AGENT_DIR, "memory", "USER.md");
}

function categoryFile(root, category) {
  return path.join(root, "memory", `${category}.md`);
}


function normalizeContentText(value = "") {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function summaryOf(content = "", max = 60) {
  const text = normalizeContentText(content);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function upsertSectionEntry(text, title, entryLine) {
  const source = String(text || "").replace(/\r\n/g, "\n");
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line.trim() === title);
  if (start < 0) {
    const base = source.trim();
    return base ? `${base}\n\n${title}\n${entryLine}\n` : `# 记忆索引\n\n${title}\n${entryLine}\n`;
  }
  let end = start + 1;
  while (end < lines.length && !/^##\s+/.test(lines[end])) end += 1;
  // 插到本节末尾的最后一个非空行之后，避免每次新增都多出一行空白。
  while (end > start + 1 && lines[end - 1].trim() === "") end -= 1;
  lines.splice(end, 0, entryLine);
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

function removeEntriesFromText(text, { id, content } = {}) {
  const targetId = String(id || "").trim();
  const targetContent = normalizeContentText(content);
  let removed = 0;
  const kept = String(text || "").split(/\r?\n/).filter((line) => {
    if (!/^\s*[-*]\s+\S/.test(line)) return true;
    const parsed = parseMemoryEntry(line);
    const hit = targetId ? parsed.id === targetId : (targetContent && normalizeContentText(parsed.content) === targetContent);
    if (hit) { removed += 1; return false; }
    return true;
  });
  return { text: kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n", removed };
}

/** 删除 MEMORY.md 中指向某 id 的索引行（撤回/取代后避免留下死索引）。 */
function removeIndexLines(root, id) {
  const targetId = String(id || "").trim();
  if (!targetId) return 0;
  const indexFile = memoryFile(root);
  let text = "";
  try { text = fs.readFileSync(indexFile, "utf8"); } catch { return 0; }
  let removed = 0;
  const kept = text.split(/\r?\n/).filter((line) => {
    const match = MEMORY_INDEX_LINE.exec(line.trim());
    if (match && match[1] === targetId) { removed += 1; return false; }
    return true;
  });
  if (removed) {
    atomicWriteFile(indexFile, kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n", "utf8");
  }
  return removed;
}

/** 按 scope 选择判重/取代范围：user 只看全局 USER.md，其余只看工作区文件。 */
function scopeMemoryFiles(root, isUserScope) {
  return memoryEntryFiles(root)
    .filter((item) => (isUserScope ? item.global : !item.global))
    .map((item) => item.file);
}

function lineMatchesTarget(line, targetId, targetContent) {
  if (!/^\s*[-*]\s+\S/.test(line)) return false;
  if (MEMORY_INDEX_LINE.test(line.trim())) return false;
  const parsed = parseMemoryEntry(line);
  return targetId ? parsed.id === targetId : (targetContent && normalizeContentText(parsed.content) === targetContent);
}

/** 在文本中找重复内容；忽略 supersedes 指定的旧条目。 */
function textHasDuplicate(text, body, { targetId = "", targetContent = "" } = {}) {
  const normalized = normalizeContentText(body);
  return String(text || "").split(/\r?\n/).some((line) => {
    if (!/^\s*[-*]\s+\S/.test(line)) return false;
    if (MEMORY_INDEX_LINE.test(line.trim())) return false;
    const parsed = parseMemoryEntry(line);
    if (targetId && parsed.id === targetId) return false;
    if (targetContent && normalizeContentText(parsed.content) === targetContent) return false;
    return normalizeContentText(parsed.content) === normalized;
  });
}

/**
 * 写入一条正式记忆（2026-11-23 布局）：
 *  - scope=user → 全局 `AGENT_DIR/memory/USER.md`；
 *  - 其余 → `memory/<category>.md` 存完整条目，`MEMORY.md` 只写索引行（兼容旧条目）。
 *  - `supersedes` 可按 id 或内容移除旧条目（先写新条目，成功后再删旧条目）。
 */
export function writeMemoryEntry({
  workspace,
  category,
  content,
  scope = "workspace",
  confidence = null,
  expiresAt = null,
  supersedes = "",
  runId = null,
  threadId = null,
  clientId = null,
  proposalId = null,
} = {}) {
  const root = requireWorkspace(workspace);
  const normalizedCategory = categoryFrom(category || "经验教训");
  const body = cleanText(content);
  if (!body) return { ok: false, code: "MEMORY_CONTENT_EMPTY", error: "记忆内容不能为空" };
  const isUserScope = normalizeScope(scope) === "user";
  const target = isUserScope ? userMemoryFile() : categoryFile(root, normalizedCategory);
  const indexFile = memoryFile(root);
  const lockWorkspace = isUserScope ? path.dirname(path.dirname(target)) : root;
  const id = `mem_${crypto.randomBytes(4).toString("hex")}`;
  const targetId = String(supersedes || "").trim();
  const targetContent = targetId ? "" : normalizeContentText(supersedes);
  const scopeFiles = scopeMemoryFiles(root, isUserScope);

  // 先找出 supersede 可能触及的文件，把它们都纳入锁集合（排序防死锁）。
  const filesToTouch = new Set(isUserScope ? [target] : [target, indexFile]);
  if (targetId || targetContent) {
    for (const file of scopeFiles) {
      try {
        if (fs.readFileSync(file, "utf8").split(/\r?\n/).some((line) => lineMatchesTarget(line, targetId, targetContent))) {
          filesToTouch.add(file);
        }
      } catch {}
    }
  }
  const lockTargets = [...filesToTouch].sort();
  const locks = [];
  try {
    ensureDirectory(path.dirname(target));
    for (const lockTarget of lockTargets) {
      locks.push(acquireWriteLock({
        workspace: lockWorkspace,
        targetPath: lockTarget,
        runId: runId || `memory_approval_${crypto.randomUUID()}`,
        threadId,
        kind: "memory_approval",
      }));
    }

    // 判重只在同一 scope 内进行；supersede 的旧条目本身不算重复。
    let duplicate = false;
    for (const file of scopeFiles) {
      try {
        if (textHasDuplicate(fs.readFileSync(file, "utf8"), body, { targetId, targetContent })) {
          duplicate = true;
          break;
        }
      } catch {}
    }

    let superseded = 0;
    const entryLine = formatMemoryEntry({ content: body, scope, confidence, id, expiresAt });
    if (!duplicate) {
      // 先写新条目；写成功后才删旧条目，避免「先删后写失败」造成不可回滚的数据丢失。
      let targetText = "";
      try { targetText = fs.readFileSync(target, "utf8"); } catch {}
      if (!targetText) targetText = `# 记忆 · ${labelFor(normalizedCategory)}\n`;
      atomicWriteFile(target, upsertSectionEntry(targetText, `## ${labelFor(normalizedCategory)}`, entryLine), "utf8");
      if (!isUserScope) {
        let indexText = "";
        try { indexText = fs.readFileSync(indexFile, "utf8"); } catch {}
        const indexLine = `- [${id}] ${summaryOf(body)}（→ ${normalizedCategory}.md）`;
        atomicWriteFile(indexFile, upsertSectionEntry(indexText, `## ${labelFor(normalizedCategory)}`, indexLine), "utf8");
      }
      if (targetId || targetContent) {
        for (const file of scopeFiles) {
          try {
            const before = fs.readFileSync(file, "utf8");
            const { text, removed } = removeEntriesFromText(before, targetId ? { id: targetId } : { content: supersedes });
            if (removed) { atomicWriteFile(file, text, "utf8"); superseded += removed; }
          } catch {}
        }
        if (!isUserScope && targetId) removeIndexLines(root, targetId);
      }
    }
    appendEvent({
      clientId, threadId, runId, type: "memory_written",
      data: {
        proposalId, id, category: normalizedCategory, section: labelFor(normalizedCategory),
        workspace: root, scope: normalizeScope(scope), file: path.relative(root, target).replace(/\\/g, "/"),
        duplicate, written: !duplicate, superseded,
      },
    });
    return {
      ok: true, duplicate, written: !duplicate, superseded, id, category: normalizedCategory, section: labelFor(normalizedCategory),
      scope, confidence, expiresAt: expiresAt || null,
      file: isUserScope ? "USER.md（全局）" : `memory/${normalizedCategory}.md`,
    };
  } finally {
    for (const lock of locks.reverse()) releaseWriteLock(lock);
  }
}

export function approveMemoryProposal(id, { content, category, section, reviewer = "user" } = {}) {
  const edited = content !== undefined || category !== undefined || section !== undefined
    ? editMemoryProposal(id, { content, category, section })
    : { ok: true };
  if (!edited.ok) return edited;
  const items = readStoredProposals({ strict: true });
  const index = items.findIndex((item) => item.id === String(id || ""));
  if (index < 0) return { ok: false, status: 404, error: "proposal not found" };
  const proposal = normalizeProposal(items[index]);
  if (proposal.status === "approved") return { ok: true, proposal };
  if (proposal.status !== "pending") return { ok: false, status: 409, code: "MEMORY_PROPOSAL_CONFLICT", error: "只有待审核建议可以批准" };
  // 2026-11-23：审批前重跑准入——面板编辑/合并也不能绕过敏感信息与 220 字原子事实规则。
  // 若本条声明要取代旧条目，去重比较时排除被取代者，否则「新事实包含旧事实」会被误判重复。
  const supersedesTarget = String(proposal.supersedes || "").trim();
  const existing = items
    .map(normalizeProposal)
    .filter((item) => item.id !== proposal.id && ["pending", "approved"].includes(item.status))
    .filter((item) => !supersedesTarget || (item.id !== supersedesTarget
      && normalizeContentText(item.content) !== normalizeContentText(supersedesTarget)));
  const verdict = evaluateMemoryCandidate({
    content: proposal.content,
    category: proposal.category,
    workspace: proposal.workspace,
    existing,
  });
  if (!verdict.ok) {
    return {
      ok: false,
      status: 400,
      code: "MEMORY_ADMISSION_REJECTED",
      admission: verdict.code,
      error: `这条记忆未通过准入（${verdict.code}）：${verdict.reason}。请编辑后再批准。`,
      proposal,
    };
  }
  let result;
  try {
    result = writeMemoryEntry({
      workspace: proposal.workspace,
      category: proposal.category,
      content: proposal.content,
      scope: proposal.scope || "workspace",
      confidence: proposal.confidence ?? null,
      supersedes: proposal.supersedes || "",
      expiresAt: proposal.expiresAt || null,
      runId: proposal.runId,
      threadId: proposal.threadId,
      clientId: proposal.clientId,
      proposalId: proposal.id,
    });
  } catch (error) {
    if (error?.code === "WRITE_CONFLICT" || error?.name === "WriteConflictError") {
      // 2026-11-23：Run 正在写工作区时不再 500；返回可重试语义，候选保持 pending。
      return {
        ok: false,
        status: 409,
        code: "MEMORY_WRITE_CONFLICT",
        retryable: true,
        error: "文件正在被其他任务写入，请稍后重试",
        proposal,
      };
    }
    if (error?.code === "MEMORY_WORKSPACE_INVALID") {
      return {
        ok: false,
        status: 410,
        code: "MEMORY_WORKSPACE_INVALID",
        error: "这条建议所属工作区已不存在，无法写入；请删除或迁移该建议",
        proposal,
      };
    }
    throw error;
  }
  if (!result.ok) {
    proposal.status = "failed";
    proposal.error = result.error;
    appendHistory(proposal, "failed", { error: result.error });
    items[index] = proposal;
    saveStoredProposals(items);
    appendEvent({ clientId: proposal.clientId, threadId: proposal.threadId, runId: proposal.runId, type: "memory_proposal_failed", data: { ...eventDetails(proposal), error: result.error } });
    return { ok: false, status: 500, code: result.code || "MEMORY_WRITE_FAILED", error: result.error, proposal };
  }
  proposal.status = "approved";
  proposal.reviewer = reviewer;
  proposal.approvedAt = now();
  appendHistory(proposal, "approved", { reviewer, duplicate: result.duplicate });
  items[index] = proposal;
  saveStoredProposals(items);
  appendEvent({ clientId: proposal.clientId, threadId: proposal.threadId, runId: proposal.runId, type: "memory_proposal_approved", data: { ...eventDetails(proposal), duplicate: result.duplicate } });
  return { ok: true, proposal, write: result };
}

export function mergeMemoryProposals(targetId, sourceIds = []) {
  const ids = [...new Set((Array.isArray(sourceIds) ? sourceIds : []).map(String).filter(Boolean))].filter((id) => id !== String(targetId || ""));
  const items = readStoredProposals({ strict: true });
  const targetIndex = items.findIndex((item) => item.id === String(targetId || ""));
  if (targetIndex < 0) return { ok: false, status: 404, error: "target proposal not found" };
  const target = normalizeProposal(items[targetIndex]);
  if (target.status !== "pending") return { ok: false, status: 409, code: "MEMORY_PROPOSAL_CONFLICT", error: "只有待审核建议可以合并" };
  const sources = ids.map((id) => ({ id, index: items.findIndex((item) => item.id === id) })).filter((item) => item.index >= 0).map((item) => ({ ...item, proposal: normalizeProposal(items[item.index]) }));
  if (!sources.length) return { ok: false, status: 400, error: "至少选择一条待合并建议" };
  if (sources.some(({ proposal }) => proposal.status !== "pending" || proposal.workspace !== target.workspace || proposal.category !== target.category)) {
    return { ok: false, status: 409, code: "MEMORY_PROPOSAL_CONFLICT", error: "只能合并同一工作区、同一分类下的待审核建议" };
  }
  const contents = [...new Set([target.content, ...sources.map(({ proposal }) => proposal.content)])];
  target.content = contents.join("；").slice(0, MAX_CONTENT);
  appendHistory(target, "merged", { sourceIds: sources.map(({ id }) => id), content: target.content });
  items[targetIndex] = target;
  for (const { index, id } of sources) {
    const source = normalizeProposal(items[index]);
    source.status = "merged";
    source.mergedInto = target.id;
    appendHistory(source, "merged_into", { targetId: target.id });
    items[index] = source;
  }
  saveStoredProposals(items);
  appendEvent({ clientId: target.clientId, threadId: target.threadId, runId: target.runId, type: "memory_proposal_merged", data: { ...eventDetails(target), sourceIds: sources.map(({ id }) => id) } });
  return { ok: true, proposal: target, merged: sources.map(({ id }) => id) };
}

export function getMemoryProposalHistory(id) {
  const proposal = findStoredProposal(readStoredProposals(), id);
  if (!proposal) return { ok: false, status: 404, error: "proposal not found" };
  return { ok: true, id: proposal.id, history: proposal.history, proposal };
}

export function memoryProposalStoreInfo() {
  return { file: PROPOSALS_FILE, count: readStoredProposals().length, categories: MEMORY_CATEGORIES };
}
