/**
 * 记忆元数据（计划 2026-11-19-001 批次 C）
 *
 * 背景：MEMORY.md 自己标着"记忆可能过时"，但每条记忆没有**置信度 / 最后核验时间 / 适用范围**，
 * 模型只能靠比对判断新旧，越攒越乱。
 *
 * 约定：
 *   - 条目仍是一行 Markdown 列表项，元数据以固定后缀写在行尾，人读友好、机器可解析：
 *       - 内容（置信度 0.7 · 核验 2026-11-19 · 适用 workspace）
 *   - 没有后缀的旧条目视为"未核验"（stale），召回时加提示但不删除——迁移不破坏历史数据；
 *   - 纯函数、无 IO，Node 可直测。
 */

/** 适用范围枚举：工作区通用 / 项目专属 / 用户个人偏好。 */
export const MEMORY_SCOPES = Object.freeze(["workspace", "project", "user"]);

export const MEMORY_META_DEFAULTS = Object.freeze({
  scope: "workspace",
  confidence: null,
  lastVerified: null,
  id: null,
  expiresAt: null,
});

// 行尾元数据：允许「置信度 / 核验 / 适用 / id / 到期」以 · 分隔，顺序固定但后两项可缺省。
// 旧条目（无元数据）不匹配，按未核验处理。
const META_PATTERN = /（([^（）]*核验\s*\d{4}-\d{2}-\d{2}[^（）]*)）\s*$/;
const META_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{2,40}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseMetaFields(inner = "") {
  const fields = { confidence: null, lastVerified: null, scope: "workspace", id: null, expiresAt: null };
  for (const raw of String(inner || "").split("·")) {
    const part = raw.trim();
    if (!part) continue;
    let match = part.match(/^置信度\s*(0(?:\.\d+)?|1(?:\.0+)?)$/);
    if (match) { fields.confidence = match[1]; continue; }
    match = part.match(/^核验\s*(\d{4}-\d{2}-\d{2})$/);
    if (match) { fields.lastVerified = match[1]; continue; }
    match = part.match(/^适用\s*([A-Za-z_-]+)$/);
    if (match) { fields.scope = match[1]; continue; }
    match = part.match(/^id\s*([A-Za-z][A-Za-z0-9_-]{2,40})$/i);
    if (match) { fields.id = match[1]; continue; }
    match = part.match(/^到期\s*(\d{4}-\d{2}-\d{2})$/);
    if (match) { fields.expiresAt = match[1]; continue; }
  }
  return fields;
}

function 今天(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const base = Number.isNaN(d.getTime()) ? new Date() : d;
  // 本地日期（与 isMemoryExpired 的本地 23:59:59 口径一致），避免中国时区凌晨记成前一天。
  const y = base.getFullYear();
  const m = String(base.getMonth() + 1).padStart(2, "0");
  const day = String(base.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 归一化置信度：非法值返回 null（表示未标注），合法值夹在 0~1。 */
export function normalizeConfidence(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.min(1, Math.max(0, Math.round(num * 100) / 100));
}

export function normalizeScope(value) {
  const scope = String(value || "").trim().toLowerCase();
  return MEMORY_SCOPES.includes(scope) ? scope : MEMORY_META_DEFAULTS.scope;
}

/**
 * 格式化一条记忆（带元数据后缀）。
 * @param {{content:string, scope?:string, confidence?:number|null, lastVerified?:string|null, id?:string|null, expiresAt?:string|null, now?:Date}} input
 */
export function formatMemoryEntry({ content, scope, confidence, lastVerified, id, expiresAt, now } = {}) {
  const body = String(content || "").replace(/\s+/g, " ").trim();
  if (!body) return "";
  const conf = normalizeConfidence(confidence);
  const verified = DATE_PATTERN.test(String(lastVerified || "")) ? String(lastVerified) : 今天(now);
  const scopeValue = normalizeScope(scope);
  const idValue = META_ID_PATTERN.test(String(id || "")) ? String(id) : "";
  const expiresValue = DATE_PATTERN.test(String(expiresAt || "")) ? String(expiresAt) : "";
  // 无置信度时不写"置信度"字段，避免伪造精度（只在有值时出现）。
  const fields = [];
  if (conf !== null) fields.push(`置信度 ${conf}`);
  fields.push(`核验 ${verified}`);
  fields.push(`适用 ${scopeValue}`);
  if (idValue) fields.push(`id ${idValue}`);
  if (expiresValue) fields.push(`到期 ${expiresValue}`);
  return `- ${body}（${fields.join(" · ")}）`;
}

/**
 * 解析一行记忆。
 * @returns {{content:string, scope:string, confidence:number|null, lastVerified:string|null, id:string|null, expiresAt:string|null, hasMeta:boolean, raw:string}}
 */
export function parseMemoryEntry(line) {
  const raw = String(line || "").trim();
  const body = raw.replace(/^[-*]\s*/, "");
  const hit = META_PATTERN.exec(body);
  if (!hit) {
    return { content: body, ...MEMORY_META_DEFAULTS, hasMeta: false, raw: body };
  }
  const content = body.slice(0, hit.index).trim();
  const fields = parseMetaFields(hit[1]);
  return {
    content,
    scope: normalizeScope(fields.scope),
    confidence: normalizeConfidence(fields.confidence),
    lastVerified: fields.lastVerified,
    id: fields.id,
    expiresAt: fields.expiresAt,
    hasMeta: true,
    raw: body,
  };
}

/** 距最后核验的天数；未标注返回 null。 */
export function memoryAgeDays(entry, now = new Date()) {
  const verified = String(entry?.lastVerified || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(verified)) return null;
  const then = Date.parse(`${verified}T00:00:00`);
  if (!Number.isFinite(then)) return null;
  const base = now instanceof Date ? now : new Date(now);
  const diff = base.getTime() - then;
  if (!Number.isFinite(diff)) return null;
  return Math.max(0, Math.floor(diff / 86400000));
}

/** 是否已到期（显式 到期 日期早于今天）。 */
export function isMemoryExpired(entry, { now = new Date() } = {}) {
  const expiresAt = String(entry?.expiresAt || "");
  if (!DATE_PATTERN.test(expiresAt)) return false;
  const expire = Date.parse(`${expiresAt}T23:59:59`);
  if (!Number.isFinite(expire)) return false;
  const base = now instanceof Date ? now : new Date(now);
  return Number.isFinite(base.getTime()) && base.getTime() > expire;
}

/**
 * 是否"可能过时"：未标注核验时间，或超过 maxAgeDays 未核验。
 * @param {object} entry parseMemoryEntry 的结果
 * @param {{now?:Date, maxAgeDays?:number}} [options]
 */
export function isMemoryStale(entry, { now = new Date(), maxAgeDays = 90 } = {}) {
  const age = memoryAgeDays(entry, now);
  if (age === null) return true;
  return age > Math.max(1, Number(maxAgeDays) || 90);
}

/** 过时原因（人类可读，用于召回提示）。 */
export function staleReason(entry, { now = new Date(), maxAgeDays = 90 } = {}) {
  if (isMemoryExpired(entry, { now })) return `已到期（${entry.expiresAt}）`;
  const age = memoryAgeDays(entry, now);
  if (age === null) return "未标注核验时间";
  if (age <= Math.max(1, Number(maxAgeDays) || 90)) return "";
  return `已 ${age} 天未核验`;
}

/**
 * 给 MEMORY.md 正文加"可能过时"标注（不删除、不改写原条目文本）。
 * 只处理 `- ` 列表项；小节标题与正文段落原样保留。
 * @returns {{text:string, total:number, stale:number, staleContents:string[]}}
 */
export function annotateMemoryBody(text, { now = new Date(), maxAgeDays = 90 } = {}) {
  const lines = String(text || "").split(/\r?\n/);
  let total = 0;
  let stale = 0;
  let expired = 0;
  const staleContents = [];
  const 已标注 = "（可能过时：";
  const out = lines.map((line) => {
    if (!/^\s*[-*]\s+\S/.test(line)) return line;
    if (line.includes(已标注)) return line;
    total += 1;
    const entry = parseMemoryEntry(line);
    const isExpired = isMemoryExpired(entry, { now });
    if (!isExpired && !isMemoryStale(entry, { now, maxAgeDays })) return line;
    stale += 1;
    if (isExpired) expired += 1;
    staleContents.push(entry.content.slice(0, 60));
    return `${line.trimEnd()}（可能过时：${staleReason(entry, { now, maxAgeDays })}）`;
  });
  return { text: out.join("\n"), total, stale, expired, staleContents };
}

/** 记忆健康度摘要（供诊断/前端展示）。 */
export function summarizeMemoryHealth(text, { now = new Date(), maxAgeDays = 90 } = {}) {
  const entries = String(text || "").split(/\r?\n/).filter((line) => /^\s*[-*]\s+\S/.test(line)).map(parseMemoryEntry);
  const withConfidence = entries.filter((entry) => entry.confidence !== null);
  const stale = entries.filter((entry) => isMemoryStale(entry, { now, maxAgeDays }));
  const expired = entries.filter((entry) => isMemoryExpired(entry, { now }));
  return {
    total: entries.length,
    stale: stale.length,
    expired: expired.length,
    fresh: entries.length - stale.length,
    withMeta: entries.filter((entry) => entry.hasMeta).length,
    withId: entries.filter((entry) => entry.id).length,
    avgConfidence: withConfidence.length
      ? Math.round((withConfidence.reduce((sum, entry) => sum + entry.confidence, 0) / withConfidence.length) * 100) / 100
      : null,
    maxAgeDays,
  };
}
