/**
 * 记忆语义召回（H2-1）
 *
 * 目标：不再每轮全量注入记忆摘要，而是：
 *   1) 列出 manifest（文件名/类型/描述/mtime，不含正文）；
 *   2) 由模型或确定性选择器挑选相关条目；
 *   3) 逐条注入并附“可能过时”的警告，总量受预算约束。
 *
 * 设计约束：
 *   - 不依赖向量库；选择结果可人工审计；
 *   - 模型选择失败时回退到关键词选择（fallback=true），不阻断主流程；
 *   - 只读工作区 memory/*.md，不写任何文件。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { normalizeWorkspace, AGENT_DIR } from "./workspace.mjs";
import { previewText } from "./工具结果外置.mjs";
import { annotateMemoryBody, isMemoryExpired, isMemoryStale, parseMemoryEntry, staleReason } from "./记忆元数据.mjs";

const CATEGORY_LABELS = {
  project_fact: "项目事实",
  work_rule: "工作规则",
  user_preference: "用户偏好",
  lesson: "经验教训",
  resource_index: "资料索引",
};

function parseFrontmatter(text) {
  const source = String(text || "");
  if (!source.startsWith("---")) return { data: {}, body: source };
  const end = source.indexOf("\n---", 3);
  if (end < 0) return { data: {}, body: source };
  const header = source.slice(3, end).trim();
  const body = source.slice(end + 4).replace(/^\r?\n/, "");
  const data = {};
  for (const line of header.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (match) data[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
  }
  return { data, body };
}

function inferType(file, frontmatter) {
  const type = String(frontmatter?.metadata?.type || frontmatter?.type || "").trim();
  if (CATEGORY_LABELS[type]) return type;
  const name = file.toLowerCase();
  if (/preference|偏好/.test(name)) return "user_preference";
  if (/rule|准则|规则/.test(name)) return "work_rule";
  if (/lesson|经验|教训/.test(name)) return "lesson";
  if (/resource|资料|索引/.test(name)) return "resource_index";
  return "project_fact";
}

function firstMeaningfulLine(body) {
  for (const line of String(body || "").split(/\r?\n/)) {
    const clean = line.replace(/^#+\s*/, "").trim();
    if (clean && clean !== "---") return clean.slice(0, 160);
  }
  return "";
}

/** 扫描 memory/*.md，生成 manifest（不含正文）。 */
export function scanMemoryManifest(workspace) {
  const root = normalizeWorkspace(workspace);
  if (!root) return [];
  const dir = path.join(root, "memory");
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".md")); } catch { return []; }
  const items = [];
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      const text = fs.readFileSync(file, "utf8");
      const { data, body } = parseFrontmatter(text);
      const type = inferType(name, data);
      items.push({
        file: name,
        path: file,
        source: "workspace.memory",
        type,
        label: CATEGORY_LABELS[type] || type,
        description: String(data.description || firstMeaningfulLine(body)).slice(0, 200),
        mtime: stat.mtime.toISOString(),
        size: stat.size,
        body,
      });
    } catch {}
  }
  return items;
}

export function formatManifest(manifest = []) {
  return manifest.map((item) => `- ${item.file} [${item.label || item.type}] ${item.description || "（无描述）"}（更新：${item.mtime}）`).join("\n");
}

function tokenize(query) {
  const text = String(query || "").toLowerCase();
  const latin = text.match(/[a-z0-9_]{2,}/g) || [];
  const cjk = [...text.matchAll(/[\u4e00-\u9fff]{2,}/g)].flatMap((match) => {
    const chars = [...match[0]];
    const grams = [];
    for (let i = 0; i < chars.length - 1; i += 1) grams.push(chars[i] + chars[i + 1]);
    return grams;
  });
  return [...new Set([...latin, ...cjk])];
}

/** 确定性关键词选择（模型不可用时的回退）。 */
export function selectMemoriesByKeyword(manifest = [], query = "", { limit = 12 } = {}) {
  const tokens = tokenize(query);
  if (!tokens.length) return manifest.slice(0, Math.max(0, limit));
  const scored = manifest.map((item) => {
    const haystack = `${item.file} ${item.description} ${item.type} ${item.body || ""}`.toLowerCase();
    let score = 0;
    for (const token of tokens) if (haystack.includes(token)) score += token.length >= 4 ? 3 : 1;
    return { item, score };
  }).filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || String(b.item.mtime).localeCompare(String(a.item.mtime)));
  return scored.slice(0, Math.max(0, limit)).map((entry) => entry.item);
}

export function parseSelection(text, manifest = []) {
  const source = String(text || "");
  const known = new Set(manifest.map((item) => item.file));
  const jsonMatch = source.match(/\{[\s\S]*?"selected"[\s\S]*?\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      const list = Array.isArray(parsed.selected) ? parsed.selected : [];
      return list.map(String).filter((name) => known.has(name));
    } catch {}
  }
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.map((line) => line.replace(/^[-*]\s*/, "")).filter((name) => known.has(name));
}

/** 模型选择 seam：调用方注入 complete(prompt) -> text。 */
export async function selectMemoriesWithModel(manifest, query, complete, options = {}) {
  const prompt = [
    "你是记忆召回选择器。只选择与当前用户请求相关的记忆文件；不确定时宁少勿多。",
    `用户请求：${String(query || "").slice(0, 2000)}`,
    "可用记忆：",
    formatManifest(manifest),
    '只输出 JSON：{"selected":["文件名1","文件名2"]}，不要输出其他内容。',
  ].join("\n");
  const text = await complete(prompt);
  const selected = parseSelection(text, manifest);
  return selected.slice(0, Math.max(1, Number(options.limit) || 12));
}

/**
 * 构建召回上下文。
 * @param {object} input
 * @param {string} input.workspace
 * @param {string} input.query
 * @param {(manifest:Array, query:string)=>Promise<string[]>} [input.selector]
 * @param {number} [input.maxBytes] 总预算
 * @param {number} [input.perFileBytes] 单文件预算
 */
export async function buildRecallContext({
  workspace,
  query = "",
  selector = null,
  maxBytes = 60 * 1024,
  perFileBytes = 8 * 1024,
} = {}) {
  const manifest = scanMemoryManifest(workspace);
  if (!manifest.length) {
    return { manifest: [], manifestText: "", selected: [], text: "", injectedBytes: 0, truncated: false, fallback: false };
  }
  let fallback = false;
  let selectedFiles = [];
  if (typeof selector === "function") {
    try {
      selectedFiles = await selector(manifest, query);
    } catch {
      fallback = true;
    }
  } else {
    fallback = true;
  }
  if (!Array.isArray(selectedFiles) || !selectedFiles.length) {
    selectedFiles = selectMemoriesByKeyword(manifest, query).map((item) => item.file);
    if (typeof selector === "function" && !selectedFiles.length) fallback = true;
  }
  return assembleRecall(manifest, selectedFiles, { maxBytes, perFileBytes, fallback });
}

const CATEGORY_BY_TITLE = [
  [/规则|准则/, "work_rule"],
  [/偏好|preference/i, "user_preference"],
  [/项目信息|项目事实|项目状态|project/i, "project_fact"],
  [/经验|教训|lesson/i, "lesson"],
  [/资料|索引|resource/i, "resource_index"],
];

/** 索引行：`- [mem_ab12cd34] 摘要（→ project_fact.md）`，不参与条目召回。 */
const INDEX_LINE = /^-\s*\[([A-Za-z][A-Za-z0-9_-]{2,40})\]\s*(.*?)（→\s*([^）]+)）\s*$/;

function categoryFromTitle(title = "", file = "") {
  const text = String(title || "");
  for (const [pattern, category] of CATEGORY_BY_TITLE) if (pattern.test(text)) return category;
  return inferType(file, {});
}

function userMemoryFile() {
  return process.env.OAW_MEMORY_USER_FILE || path.join(AGENT_DIR, "memory", "USER.md");
}

function legacyId(content) {
  // 只按内容生成，保证条目从 MEMORY.md 迁移到分类文件后 id 不变。
  const hash = crypto.createHash("sha1").update(String(content || "")).digest("hex").slice(0, 8);
  return `legacy_${hash}`;
}

/**
 * 从一段 Markdown 中抽取条目（只认 `- ` 列表项，跳过索引行与「可能过时」提示行）。
 * @returns {Array<object>}
 */
export function extractEntriesFromText(text, { file = "", source = "workspace.memory", category = "" } = {}) {
  const entries = [];
  let section = "";
  let sawIndexLine = false;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) { section = heading[1]; continue; }
    if (!/^\s*[-*]\s+\S/.test(line)) continue;
    if (INDEX_LINE.test(line.trim())) { sawIndexLine = true; continue; }
    if (line.includes("（可能过时：")) continue;
    const parsed = parseMemoryEntry(line);
    if (!parsed.content) continue;
    const resolvedCategory = categoryFromTitle(section, file) || category || "project_fact";
    entries.push({
      ...parsed,
      id: parsed.id || legacyId(parsed.content),
      category: resolvedCategory,
      file,
      source,
      section: section || "",
      stale: isMemoryExpired(parsed) || isMemoryStale(parsed),
    });
  }
  // 兼容非列表形态的记忆文件（例如早期 frontmatter + 一段散文）：整段作为一条记忆。
  // 纯索引文件（只有 `- [id] ...（→ ...）` 行）不生成兜底条目。
  if (!entries.length && !sawIndexLine) {
    const body = String(text || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
    if (body) {
      const parsed = parseMemoryEntry(body.startsWith("-") ? body : `- ${body}`);
      entries.push({
        ...parsed,
        id: parsed.id || legacyId(parsed.content),
        category: categoryFromTitle("", file) || category || "project_fact",
        file,
        source,
        section: "",
        stale: isMemoryExpired(parsed) || isMemoryStale(parsed),
      });
    }
  }
  return entries;
}

/**
 * 扫描工作区 + 全局用户记忆，返回条目级清单（不返回索引行）。
 * 同一内容/同 id 去重，优先保留带元数据、带 id 的版本。
 */
export function scanMemoryEntries(workspace) {
  const root = normalizeWorkspace(workspace);
  const entries = [];
  const pushFile = (file, source, label = "") => {
    let text = "";
    try { text = fs.readFileSync(file, "utf8"); } catch { return; }
    entries.push(...extractEntriesFromText(text, { file: label || path.basename(file), source }));
  };
  if (root) {
    const dir = path.join(root, "memory");
    const files = [];
    const walk = (current, prefix = "") => {
      let list = [];
      try { list = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
      for (const entry of list.sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isFile() && !entry.name.startsWith(".") && /\.(md|txt)$/i.test(entry.name)) files.push({ abs: path.join(current, entry.name), rel });
        else if (entry.isDirectory() && !entry.name.startsWith(".")) walk(path.join(current, entry.name), rel);
      }
    };
    walk(dir);
    for (const file of files) pushFile(file.abs, "workspace.memory", file.rel);
  }
  const globalFile = userMemoryFile();
  if (globalFile && fs.existsSync(globalFile)) pushFile(globalFile, "global.memory", "USER.md（全局）");
  const byKey = new Map();
  for (const entry of entries) {
    const key = entry.id && !String(entry.id).startsWith("legacy_")
      ? `id:${entry.id}`
      : `text:${normalizeForMatch(entry.content)}`;
    const previous = byKey.get(key);
    if (!previous || (!previous.hasMeta && entry.hasMeta)) byKey.set(key, entry);
  }
  return [...byKey.values()];
}

function normalizeForMatch(text = "") {
  return String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** 条目级关键词选择：查询为空时取最近核验的条目，不再整库注入。 */
export function selectMemoryEntriesByKeyword(entries = [], query = "", { limit = 8, maxEntriesPerFile = 3 } = {}) {
  const tokens = tokenize(query);
  const pool = (Array.isArray(entries) ? entries : []).filter((entry) => !isMemoryExpired(entry));
  if (!pool.length) return [];
  const scored = pool.map((entry) => {
    const haystack = `${entry.file} ${entry.category} ${entry.content}`.toLowerCase();
    let score = 0;
    for (const token of tokens) if (haystack.includes(token)) score += token.length >= 4 ? 3 : 1;
    return { entry, score };
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(b.entry.lastVerified || "").localeCompare(String(a.entry.lastVerified || ""));
  });
  const matched = tokens.length ? scored.filter((item) => item.score > 0) : scored;
  const perFile = new Map();
  const out = [];
  for (const { entry } of matched) {
    const count = perFile.get(entry.file) || 0;
    if (count >= maxEntriesPerFile) continue;
    perFile.set(entry.file, count + 1);
    out.push(entry);
    if (out.length >= Math.max(1, Number(limit) || 8)) break;
  }
  return out;
}

/** 组装条目级召回文本，附过时/到期标注。 */
export function assembleRecallEntries(entries = [], { maxBytes = 60 * 1024, perEntryBytes = 600 } = {}) {
  const limit = Math.max(1, Number(maxBytes) || 60 * 1024);
  const perEntry = Math.max(1, Number(perEntryBytes) || 600);
  let budget = limit;
  let truncated = false;
  const chunks = [];
  const items = [];
  for (const entry of entries) {
    if (budget <= 0) { truncated = true; break; }
    const label = CATEGORY_LABELS[entry.category] || entry.category || "记忆";
    const suffix = entry.stale ? `（可能过时：${staleReason(entry)}）` : "";
    const raw = `- ${entry.content}${suffix}`;
    const allowed = Math.min(perEntry, budget);
    const content = previewText(raw, allowed, "head");
    if (Buffer.byteLength(content, "utf8") < Buffer.byteLength(raw, "utf8")) truncated = true;
    budget -= Buffer.byteLength(content, "utf8");
    chunks.push(`### ${label} · ${entry.source === "global.memory" ? "用户级" : entry.file}\n${content}`);
    items.push({
      id: entry.id,
      category: entry.category,
      file: entry.source === "global.memory" ? "USER.md（全局）" : entry.file,
      scope: entry.scope,
      content: entry.content.slice(0, 80),
      stale: Boolean(entry.stale),
    });
  }
  const staleCount = items.filter((item) => item.stale).length;
  const health = items.length ? `，${staleCount}/${items.length} 条待复核` : "";
  const text = chunks.length
    ? `## 记忆召回（条目级选择）\n\n${chunks.join("\n\n")}\n\n[提示：记忆可能过时${health}；请对照当前代码/文件验证后再引用。]`
    : "";
  return {
    text,
    items,
    selected: [...new Set(items.map((item) => item.file))],
    injectedBytes: Buffer.byteLength(text, "utf8"),
    truncated,
    fallback: true,
  };
}

/**
 * 计算「实际注入」的记忆文本与记账（纯函数，便于测试）。
 * 先按 1500/800 字符闸切片，再确保不超过 dynamic-context 段的剩余字节预算。
 */
export function composeMemoryInjection({
  memCtx = "",
  recall = null,
  mode = "agent",
  fixedText = "",
  reservedBytes = 0,
  sectionBudget = 6000,
  chatLimit = 800,
  defaultLimit = 1500,
} = {}) {
  const limit = mode === "chat" ? chatLimit : defaultLimit;
  const fixedBytes = Buffer.byteLength(String(fixedText || ""), "utf8");
  const reserve = Math.max(0, Number(reservedBytes) || 0);
  const maxMemBytes = Math.max(0, Number(sectionBudget) - fixedBytes - reserve - 64);
  let text = memCtx ? String(memCtx).slice(0, limit) : "";
  if (text && Buffer.byteLength(text, "utf8") > maxMemBytes) {
    text = previewText(text, maxMemBytes, "head");
  }
  const droppedChars = memCtx ? Math.max(0, String(memCtx).length - text.length) : 0;
  const metrics = {
    assembledBytes: recall ? Number(recall.injectedBytes) || 0 : 0,
    injectedChars: text.length,
    injectedBytes: Buffer.byteLength(text, "utf8"),
    droppedChars,
    truncated: Boolean(recall?.truncated || droppedChars > 0),
  };
  return { text, metrics };
}

/**
 * 同步召回（供每轮 prompt 组装使用）：条目级关键词选择，不额外调用模型。
 * 返回兼容字段 selected（文件名）+ 新字段 items（条目）。
 */
export function buildRecallContextSync({
  workspace,
  query = "",
  maxBytes = 60 * 1024,
  perEntryBytes = 600,
  limit = 8,
} = {}) {
  const entries = scanMemoryEntries(workspace);
  if (!entries.length) {
    return { manifest: [], manifestText: "", selected: [], items: [], text: "", injectedBytes: 0, truncated: false, fallback: false };
  }
  const selectedEntries = selectMemoryEntriesByKeyword(entries, query, { limit });
  const assembled = assembleRecallEntries(selectedEntries, { maxBytes, perEntryBytes });
  return {
    ...assembled,
    manifest: [...new Set(entries.map((entry) => entry.file))],
    manifestText: "",
    entries,
  };
}

function assembleRecall(manifest, selectedFiles, { maxBytes = 60 * 1024, perFileBytes = 8 * 1024, fallback = false } = {}) {
  const byFile = new Map(manifest.map((item) => [item.file, item]));
  const selected = (Array.isArray(selectedFiles) ? selectedFiles : []).map((name) => byFile.get(name)).filter(Boolean);
  const limit = Math.max(1, Number(maxBytes) || 60 * 1024);
  const perFile = Math.max(1, Number(perFileBytes) || 8 * 1024);
  let budget = limit;
  let truncated = false;
  const chunks = [];
  for (const item of selected) {
    const raw = String(item.body || "").trim();
    if (!raw) continue;
    const allowed = Math.min(perFile, Math.max(0, budget));
    if (allowed <= 0) { truncated = true; break; }
    const content = previewText(raw, allowed, "head");
    if (Buffer.byteLength(content, "utf8") < Buffer.byteLength(raw, "utf8")) truncated = true;
    budget -= Buffer.byteLength(content, "utf8");
    // 2026-11-19-001 批次 C：逐条标注"可能过时"（未核验 / 超过 90 天），不再只给一句总提示。
    const 标注 = annotateMemoryBody(content);
    const 健康 = 标注.total ? `，${标注.stale}/${标注.total} 条待复核` : "";
    chunks.push(`### ${item.file}（${item.label || item.type}）\n${标注.text}\n[提示：记忆可能过时${健康}；请对照当前代码/文件验证后再引用。]`);
  }
  const text = chunks.length ? `## 记忆召回（按相关性选择）\n\n${chunks.join("\n\n")}` : "";
  return {
    manifest,
    manifestText: formatManifest(manifest),
    selected: selected.map((item) => item.file),
    text,
    injectedBytes: Buffer.byteLength(text, "utf8"),
    truncated,
    fallback,
  };
}
