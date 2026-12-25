/**
 * 声明式模板契约引擎（Phase 1，调研报告 §5.2）。
 *
 * 把「报告应该怎么规划、怎么写、怎么排、怎么审」从分散在 7 个模块的硬编码分支里抽离，
 * 收敛为一份声明式 Template Profile（Schema v1）。本模块是全链路唯一事实源：
 *
 *   - 扫描内置目录 server/office规范/profiles/*.profile.json；
 *   - 扫描可选工作区目录 <workspace>/.oaw/template-profiles/*.profile.json（同名 id 覆盖内置，
 *     可 extends 内置/其他工作区底座）；
 *   - `extends` 单继承深度合并（对象深度合并、数组整段替换、null 视为有效覆盖值）；
 *   - 循环/自继承检测、Schema 校验、`identity.sourceDoc` 路径存在性校验；
 *   - 缓存按目录 + 每个文件 mtime+size 自动失效，按 workspace 维度隔离；
 *   - `resolveTemplateProfile({ template, text, references, scene, format, workspace })` 统一解析。
 *
 * 本模块不 import Pi SDK / Electron / 服务端启动，纯函数可被 Node 直接 import 单测。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

export const BUILTIN_PROFILES_DIR = path.join(__dirname, "profiles");
export const WORKSPACE_PROFILES_SUBDIR = ".oaw/template-profiles";
export const PROFILE_SCHEMA_VERSION = 1;
export const VALID_FORMATS = Object.freeze(["docx", "pptx", "html", "md"]);
/** 通用场景 Profile id（未命中专项模板时的兜底族）。 */
export const GENERIC_SCENE_IDS = Object.freeze(["report", "official-doc", "academic", "contract", "resume", "exam", "copywriting"]);
/** 兜底 Profile id（Q2：未命中专项模板时使用通用 report 版式）。 */
export const FALLBACK_PROFILE_ID = "report";
/** 匹配优先级权重（供下游与测试理解；resolveTemplateProfile 内部已按此排序）。 */
export const MATCHED_BY = Object.freeze({ explicit: "explicit", keyword: "keyword", scene: "scene", fallback: "fallback" });

/** 版式档预设 → 可读标签（前端阶段条 / 事件 / 模板库展示共用，单一事实源，避免各模块各写一份映射）。 */
export const PRESET_LABELS = Object.freeze({
  "official-doc": "公文档",
  "report-doc": "报告档",
  "presentation": "PPT 主题",
});

/**
 * 从 ResolvedTemplateProfile 读取版式档标签。
 * 无 profile 返回空串；format=pptx 优先读 layout.pptx.preset，否则读 layout.docx.preset，再回退 pptx。
 */
export function presetLabelOf(profile, format = "") {
  if (!profile) return "";
  const layout = profile.layout || {};
  const preset = (format === "pptx" ? (layout.pptx?.preset || layout.docx?.preset) : (layout.docx?.preset || layout.pptx?.preset)) || "";
  return PRESET_LABELS[preset] || "";
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeFormat(format) {
  const f = String(format || "").toLowerCase();
  return VALID_FORMATS.includes(f) ? f : null;
}

function fileSignature(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}|${stat.size}`;
  } catch {
    return "missing";
  }
}

/** 目录签名：文件名 + 每个文件 mtime+size；目录不存在返回 "missing"。 */
function dirSignature(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".profile.json")).sort();
  } catch {
    return "missing";
  }
  return names.map((name) => `${name}:${fileSignature(path.join(dir, name))}`).join(",");
}

/**
 * 深度合并（extends）：对象递归合并；数组整段替换（子覆盖父）；null 视为有效值替换父级；
 * undefined 视为未声明、保留父级。语义自洽且已在 scripts/模板契约测试.mjs 锁定。
 */
export function deepMergeProfiles(base, child) {
  if (child === undefined) return base === undefined ? {} : base;
  if (!isPlainObject(base)) return isPlainObject(child) ? { ...child } : child;
  if (!isPlainObject(child)) return child;
  const out = { ...base };
  for (const [key, value] of Object.entries(child)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMergeProfiles(out[key], value);
    } else {
      out[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Schema 校验
// ---------------------------------------------------------------------------

/**
 * 校验单份 Profile 的 Schema v1（纯函数）。返回 { ok, errors, id }，不抛错。
 * 只校验「结构合法性」；extends 目标存在性 / 循环在 loadProfileRegistry 解析阶段校验。
 */
export function validateProfile(raw, { file = "" } = {}) {
  const errors = [];
  const prefix = file ? `${file}: ` : "";
  const id = String(raw?.id || "");
  if (!isPlainObject(raw)) return { ok: false, errors: [`${prefix}profile 必须是 JSON 对象`], id: "" };
  if (raw.schemaVersion !== PROFILE_SCHEMA_VERSION) {
    errors.push(`${prefix}schemaVersion 必须为 ${PROFILE_SCHEMA_VERSION}（实际 ${JSON.stringify(raw.schemaVersion)}）`);
  }
  if (!id) errors.push(`${prefix}缺少 id`);
  else if (typeof id !== "string") errors.push(`${prefix}id 必须为字符串`);
  if (raw.extends != null && typeof raw.extends !== "string") errors.push(`${prefix}extends 必须为字符串`);

  const idn = raw.identity;
  if (!isPlainObject(idn)) errors.push(`${prefix}缺少 identity 对象`);
  else {
    if (!idn.title || typeof idn.title !== "string") errors.push(`${prefix}identity.title 必须为非空字符串`);
    if (!Array.isArray(idn.targetFormats) || idn.targetFormats.length === 0) {
      errors.push(`${prefix}identity.targetFormats 必须为非空数组`);
    } else {
      for (const f of idn.targetFormats) if (!VALID_FORMATS.includes(f)) errors.push(`${prefix}identity.targetFormats 含非法格式「${f}」`);
    }
    if (typeof idn.defaultFormat !== "string" || !VALID_FORMATS.includes(idn.defaultFormat)) {
      errors.push(`${prefix}identity.defaultFormat 必须为 ${VALID_FORMATS.join("/")}`);
    }
    if (idn.sourceDoc != null && typeof idn.sourceDoc !== "string") errors.push(`${prefix}identity.sourceDoc 必须为字符串或省略`);
    if (idn.keywords != null && !Array.isArray(idn.keywords)) errors.push(`${prefix}identity.keywords 必须为数组`);
    if (idn.sceneCompat != null && typeof idn.sceneCompat !== "string") errors.push(`${prefix}identity.sceneCompat 必须为字符串`);
    if (idn.category != null && typeof idn.category !== "string") errors.push(`${prefix}identity.category 必须为字符串`);
  }
  for (const key of ["structure", "writing", "layout", "review"]) {
    if (raw[key] != null && !isPlainObject(raw[key])) errors.push(`${prefix}${key} 必须为对象`);
  }
  if (raw.writing?.styleCard != null && !isPlainObject(raw.writing.styleCard)) errors.push(`${prefix}writing.styleCard 必须为对象`);
  return { ok: errors.length === 0, errors, id };
}

// ---------------------------------------------------------------------------
// 注册表加载（mtime+size 缓存失效，按 workspace 隔离）
// ---------------------------------------------------------------------------

const REGISTRY_CACHE = new Map();
const REGISTRY_CACHE_MAX = 32;

function scanProfileDir(dir, source) {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".profile.json")).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    let raw = null;
    let parseError = null;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      parseError = String(error?.message || error);
    }
    out.push({ raw, file, name, source, signature: fileSignature(file), parseError });
  }
  return out;
}

/** 解析继承链（含循环/缺失父级检测），返回 resolved 完成后的 Map。 */
function resolveInheritance(byId) {
  const resolved = new Map();
  const resolveOne = (id, stack) => {
    if (resolved.has(id)) return resolved.get(id);
    if (stack.includes(id)) {
      throw new Error(`模板契约 extends 循环：${[...stack, id].join(" → ")}`);
    }
    const entry = byId.get(id);
    if (!entry) {
      throw new Error(`模板契约 extends 缺失父级：${stack.length ? stack[stack.length - 1] : "?"} 引用了不存在的「${id}」`);
    }
    const nextStack = [...stack, id];
    let merged = entry.raw;
    let extendsChain = [id];
    if (typeof entry.raw.extends === "string" && entry.raw.extends.trim()) {
      const parent = resolveOne(entry.raw.extends.trim(), nextStack);
      merged = deepMergeProfiles(parent.resolved, entry.raw);
      extendsChain = [id, ...parent.extendsChain];
    }
    const out = { ...entry, resolved: merged, extendsChain };
    resolved.set(id, out);
    return out;
  };
  for (const id of byId.keys()) resolveOne(id, []);
  return resolved;
}

/**
 * 加载并解析 Profile 注册表（含 Schema 校验 + 继承解析 + sourceDoc 路径校验）。
 * 缓存键 = workspace 根路径；内部再按「内置目录签名 + 工作区目录签名」失效，任一目录
 * 增删改（mtime/size）即重解析。抛出错误时附 profileErrors 清单供测试定位。
 */
export function loadProfileRegistry({ workspace = "" } = {}) {
  const wsRoot = workspace ? path.resolve(String(workspace)) : "";
  const wsDir = wsRoot ? path.join(wsRoot, WORKSPACE_PROFILES_SUBDIR) : null;
  const signature = `${dirSignature(BUILTIN_PROFILES_DIR)}\u0000${wsDir ? dirSignature(wsDir) : "no-ws"}`;

  const cached = REGISTRY_CACHE.get(wsRoot);
  if (cached && cached.signature === signature) return cached.registry;

  const entries = [
    ...scanProfileDir(BUILTIN_PROFILES_DIR, "builtin"),
    ...(wsDir ? scanProfileDir(wsDir, "workspace") : []),
  ];

  const byId = new Map();
  const errors = [];
  for (const entry of entries) {
    if (entry.parseError) {
      errors.push(`${entry.file}: JSON 解析失败：${entry.parseError}`);
      continue;
    }
    const validation = validateProfile(entry.raw, { file: entry.file });
    if (!validation.ok) {
      errors.push(validation.errors.join("\n"));
      continue;
    }
    const id = String(entry.raw.id);
    const existing = byId.get(id);
    if (existing) {
      // 工作区同名 id 覆盖内置；其余重复视为错误。
      if (entry.source === "workspace" && existing.source === "builtin") byId.set(id, entry);
      else errors.push(`${entry.file}: 重复 id「${id}」（与 ${existing.file} 冲突）`);
    } else {
      byId.set(id, entry);
    }
  }

  if (errors.length) {
    const err = new Error(`模板契约加载失败：\n${errors.join("\n")}`);
    err.profileErrors = errors;
    throw err;
  }

  const resolved = resolveInheritance(byId);

  // sourceDoc 路径存在性校验（声明了就必须相对仓库根真实存在）。
  for (const entry of resolved.values()) {
    const sd = entry.resolved.identity?.sourceDoc;
    if (sd && !fs.existsSync(path.resolve(REPO_ROOT, String(sd)))) {
      errors.push(`${entry.file}: identity.sourceDoc 路径不存在：${sd}`);
    }
  }
  if (errors.length) {
    const err = new Error(`模板契约加载失败：\n${errors.join("\n")}`);
    err.profileErrors = errors;
    throw err;
  }

  const registry = {
    signature,
    wsRoot,
    byId: resolved,
    order: [...resolved.keys()],
    sources: new Map([...resolved.entries()].map(([id, entry]) => [id, entry.source])),
  };
  REGISTRY_CACHE.set(wsRoot, { signature, registry });
  while (REGISTRY_CACHE.size > REGISTRY_CACHE_MAX) REGISTRY_CACHE.delete(REGISTRY_CACHE.keys().next().value);
  return registry;
}

export function clearProfileCache() {
  REGISTRY_CACHE.clear();
}

/** 列出注册表内全部 Profile 的轻量摘要（供模板匹配 / 测试 / 下游枚举）。 */
export function profileCatalog({ workspace = "" } = {}) {
  const registry = loadProfileRegistry({ workspace });
  return [...registry.byId.values()].map((entry) => ({
    id: entry.resolved.id,
    title: entry.resolved.identity?.title || entry.resolved.id,
    category: entry.resolved.identity?.category || null,
    source: entry.source,
    file: entry.file,
    sourceDoc: entry.resolved.identity?.sourceDoc || null,
    targetFormats: entry.resolved.identity?.targetFormats || [],
    defaultFormat: entry.resolved.identity?.defaultFormat || null,
    keywords: entry.resolved.identity?.keywords || [],
    sceneCompat: entry.resolved.identity?.sceneCompat || null,
    extends: entry.resolved.extends || null,
    extendsChain: entry.extendsChain || [],
  }));
}

// ---------------------------------------------------------------------------
// 匹配与解析（统一纯函数入口）
// ---------------------------------------------------------------------------

/** 取显式模板目标：`template` 参数优先，其次 references 里 kind=template 的 target。 */
function pickExplicitTarget(template, references) {
  const t = String(template || "").trim();
  if (t) return t;
  for (const ref of Array.isArray(references) ? references : []) {
    if (String(ref?.kind || "") === "template" && String(ref?.target || "").trim()) return String(ref.target).trim();
  }
  return "";
}

/** 显式目标 → Profile（.md 源文件 / .profile.json / id / title / 文件名）。 */
function matchExplicitProfile(target, eligible) {
  const text = String(target || "").trim().replace(/\\/g, "/");
  if (!text) return null;
  const base = text.split("/").pop();
  const isMd = /\.md$/i.test(base);
  const isProfileJson = /\.profile\.json$/i.test(base);
  for (const entry of eligible) {
    const idn = entry.resolved.identity || {};
    const sd = idn.sourceDoc ? String(idn.sourceDoc).replace(/\\/g, "/") : "";
    const sdBase = sd ? sd.split("/").pop() : "";
    if (isMd && sd && (sd === text || sdBase === base)) return entry;
    if (isProfileJson && (entry.file === text || path.basename(entry.file) === base)) return entry;
    if (!isMd && !isProfileJson) {
      if (entry.resolved.id === text || entry.resolved.id === base) return entry;
      if (idn.title === text) return entry;
      if (sdBase && (sdBase === base || sdBase.replace(/\.md$/i, "") === base)) return entry;
    }
  }
  return null;
}

/** 候选模板提示（最多 limit 个）：按关键词得分排序，排除已选中的 id。 */
function topCandidates(eligible, chosenId, textSource, limit = 3) {
  const source = String(textSource || "").toLowerCase();
  return eligible
    .filter((entry) => entry.resolved.id !== chosenId && entry.resolved.identity?.targetFormats?.length)
    .map((entry) => {
      const matched = (entry.resolved.identity?.keywords || []).filter((k) => k && source.includes(String(k).toLowerCase()));
      return { entry, matched, score: matched.reduce((sum, k) => sum + String(k).length, 0) };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => ({
      profileId: item.entry.resolved.id,
      title: item.entry.resolved.identity?.title || item.entry.resolved.id,
      sourceDoc: item.entry.resolved.identity?.sourceDoc || null,
      score: item.score,
      matched: item.matched,
    }));
}

function buildResult(entry, { matchedBy, matched = [], score = 0, candidates = [], isFallback = false }) {
  const r = entry.resolved;
  const sd = r.identity?.sourceDoc ? String(r.identity.sourceDoc) : null;
  const sourceDoc = sd
    ? { relPath: sd, absPath: path.resolve(REPO_ROOT, sd), exists: fs.existsSync(path.resolve(REPO_ROOT, sd)) }
    : null;
  // Q2：命中通用 report 版式（无论经关键词/场景/兜底）都视为 fallback，除非显式指定。
  const finalFallback = matchedBy === MATCHED_BY.fallback || (r.id === FALLBACK_PROFILE_ID && matchedBy !== MATCHED_BY.explicit);
  return {
    profileId: r.id,
    title: r.identity?.title || r.id,
    extendsChain: entry.extendsChain || [],
    isFallback: isFallback || finalFallback,
    matchedBy,
    matched,
    score,
    source: entry.source,
    // NB-1：附带文件路径与 mtime+size 签名，供下游缓存键区分「同名不同源/同源已修改」的 Profile。
    file: entry.file || "",
    signature: entry.signature || "",
    candidateProfiles: candidates,
    sourceDoc,
    identity: r.identity || {},
    structure: r.structure || {},
    writing: r.writing || {},
    layout: r.layout || {},
    review: r.review || {},
    raw: r,
  };
}

/**
 * 统一纯函数入口：解析模板契约。
 *
 * 匹配优先级（高 → 低，已文档化并锁定测试）：
 *   1. 显式 template / references[kind=template] → explicit；
 *   2. 专项（非通用场景）Profile 关键词命中 → keyword；
 *   3. 显式 scene（id === scene 的通用场景 Profile）→ scene；
 *   4. 通用场景 Profile 关键词命中 → keyword；
 *   5. 兜底 report → fallback（isFallback: true）。
 *
 * @param {object} input
 * @param {string} [input.template] 模板：@模板 relPath / .profile.json / Profile id / 标题 / 文件名
 * @param {string} [input.text] 用于关键词/场景/意图匹配的文本
 * @param {Array} [input.references] 结构化引用（kind=template 的 target 参与匹配）
 * @param {string} [input.scene] 显式场景（report/official-doc/academic/...）
 * @param {string} [input.format] docx/pptx/html/md（过滤 targetFormats）
 * @param {string} [input.workspace] 工作区根路径（可选自定义 Profile 目录）
 * @returns {ResolvedTemplateProfile}
 */
export function resolveTemplateProfile({ template = "", text = "", references = [], scene = "", format = "", workspace = "" } = {}) {
  const registry = loadProfileRegistry({ workspace });
  const fmt = normalizeFormat(format);
  const all = [...registry.byId.values()];
  const eligible = fmt
    ? all.filter((entry) => Array.isArray(entry.resolved.identity?.targetFormats) && entry.resolved.identity.targetFormats.includes(fmt))
    : all;

  const source = String(text || "").toLowerCase();
  const sceneId = String(scene || "").trim();

  // 1) 显式模板 / 引用
  const explicitTarget = pickExplicitTarget(template, references);
  if (explicitTarget) {
    const hit = matchExplicitProfile(explicitTarget, eligible);
    if (hit) {
      return buildResult(hit, {
        matchedBy: MATCHED_BY.explicit,
        matched: [explicitTarget],
        score: 1000,
        candidates: topCandidates(eligible, hit.resolved.id, source),
      });
    }
  }

  // 2) 专项（非通用场景）关键词命中
  const scored = eligible.map((entry) => {
    const isGeneric = GENERIC_SCENE_IDS.includes(entry.resolved.id);
    const matched = (entry.resolved.identity?.keywords || []).filter((k) => k && source.includes(String(k).toLowerCase()));
    return { entry, isGeneric, matched, score: matched.reduce((sum, k) => sum + String(k).length, 0) };
  });
  const specializedHit = scored
    .filter((item) => !item.isGeneric && item.score > 0)
    .sort((a, b) => b.score - a.score)[0];
  if (specializedHit) {
    return buildResult(specializedHit.entry, {
      matchedBy: MATCHED_BY.keyword,
      matched: specializedHit.matched,
      score: specializedHit.score,
      candidates: topCandidates(eligible, specializedHit.entry.resolved.id, source),
    });
  }

  // 3) 显式场景（id === scene 的通用场景 Profile）
  if (sceneId) {
    const sceneEntry = eligible.find((entry) => entry.resolved.id === sceneId);
    if (sceneEntry) {
      return buildResult(sceneEntry, {
        matchedBy: MATCHED_BY.scene,
        matched: [sceneId],
        score: 0,
        candidates: topCandidates(eligible, sceneEntry.resolved.id, source),
      });
    }
  }

  // 4) 通用场景关键词命中
  const genericHit = scored
    .filter((item) => item.isGeneric && item.score > 0)
    .sort((a, b) => b.score - a.score)[0];
  if (genericHit) {
    return buildResult(genericHit.entry, {
      matchedBy: MATCHED_BY.keyword,
      matched: genericHit.matched,
      score: genericHit.score,
      candidates: topCandidates(eligible, genericHit.entry.resolved.id, source),
    });
  }

  // 5) 兜底 report
  const fallbackEntry = eligible.find((entry) => entry.resolved.id === FALLBACK_PROFILE_ID)
    || all.find((entry) => entry.resolved.id === FALLBACK_PROFILE_ID)
    || [...registry.byId.values()][0];
  if (!fallbackEntry) throw new Error("模板契约注册表为空，缺少兜底 report Profile");
  return buildResult(fallbackEntry, {
    matchedBy: MATCHED_BY.fallback,
    matched: [],
    score: 0,
    candidates: topCandidates(eligible, fallbackEntry.resolved.id, source),
    isFallback: true,
  });
}

// ---------------------------------------------------------------------------
// 直通路径 <template_contract> 渲染（≤5KB，供 agent.mjs 注入）
// ---------------------------------------------------------------------------

const STYLE_FIELD_LABELS = Object.freeze({
  tone: "语气", syntax: "句式", paragraph: "段落", punctuation: "标点", numbering: "编号", forbidden: "禁用",
});

/**
 * 渲染紧凑的 <template_contract>（直通路径与多阶段路径同源受益）。
 * 包含：精编风格卡 + 章节范围/编号范式/逐章要点/必备表型/字数定位。超预算时按优先级裁剪：
 * 文首形态/结构 > 逐章要点 > 专用表型 > 风格卡（语气/句式/段落 > 标点/编号/禁用）。
 */
export function renderTemplateContract(profile, { budgetBytes = 5120 } = {}) {
  if (!profile) return "";
  const blocks = [];
  const header = `<template_contract profileId="${profile.profileId}" title="${profile.title}"${profile.sourceDoc?.relPath ? ` sourceDoc="${profile.sourceDoc.relPath}"` : ""}>`;
  const writing = profile.writing || {};
  const st = profile.structure || {};

  // 优先级 0：文体定位 + 字数 + 结构范围 + 编号范式 + 文首形态（不可裁剪）
  const essentials = [];
  const targetWords = Array.isArray(writing.targetWords) && writing.targetWords.length
    ? `约 ${writing.targetWords.join("–")} 字` : "";
  if (writing.persona) essentials.push(`【文体】${writing.persona}${targetWords ? `（${targetWords}）` : ""}`);
  if (Array.isArray(st.chapterRange) && st.chapterRange.length) {
    essentials.push(`【结构】${st.chapterRange.join("–")} 章/页；编号：${st.headingScheme?.levels?.join(" → ") || "（按通用）"}`);
  }
  if (st.frontMatter && isPlainObject(st.frontMatter)) {
    const fm = [];
    if (st.frontMatter.mode) fm.push(st.frontMatter.mode);
    if (st.frontMatter.coverRecipe) fm.push(`封面 ${st.frontMatter.coverRecipe}`);
    if (st.frontMatter.toc?.enabled) fm.push("含目录");
    if (st.frontMatter.salutation) fm.push("含称谓");
    if (st.frontMatter.signatureBlock) fm.push("含落款");
    if (fm.length) essentials.push(`【文首形态】${fm.join("、")}`);
  }
  if (essentials.length) blocks.push({ priority: 0, text: essentials.join("\n") });

  // 优先级 1：逐章要点
  const chapterLines = [];
  for (const ch of (Array.isArray(st.chapters) ? st.chapters : []).slice(0, 20)) {
    const parts = [];
    if (ch?.guidance) parts.push(String(ch.guidance));
    if (Array.isArray(ch?.requiredTables) && ch.requiredTables.length) parts.push(`必备表：${ch.requiredTables.join("、")}`);
    if (Array.isArray(ch?.requiredFigures) && ch.requiredFigures.length) parts.push(`必备图：${ch.requiredFigures.join("、")}`);
    chapterLines.push(`- ${ch?.title || ""}${parts.length ? "：" + parts.join("；") : ""}`);
  }
  if (chapterLines.length) blocks.push({ priority: 1, text: `【逐章要点】\n${chapterLines.join("\n")}` });

  // 优先级 2：专用表型
  if (Array.isArray(st.specialTables) && st.specialTables.length) {
    const tables = st.specialTables.slice(0, 10).map((t) => t?.name + (t?.columns?.length ? `（${t.columns.join("|")}）` : "")).join("；");
    blocks.push({ priority: 2, text: `【专用表型】${tables}` });
  }

  // 优先级 3/4：风格卡（语气/句式/段落 > 标点/编号/禁用）
  const sc = writing.styleCard || {};
  const high = [];
  const low = [];
  for (const [field, label] of Object.entries(STYLE_FIELD_LABELS)) {
    const arr = sc[field];
    if (!Array.isArray(arr) || !arr.length) continue;
    const line = `- ${label}：${arr.slice(0, 4).join("；")}`;
    (["tone", "syntax", "paragraph"].includes(field) ? high : low).push(line);
  }
  if (high.length) blocks.push({ priority: 3, text: `【风格卡】\n${high.join("\n")}` });
  if (low.length) blocks.push({ priority: 4, text: low.join("\n") });

  const closer = "</template_contract>";
  const headerBytes = Buffer.byteLength(header + "\n" + closer, "utf8");
  let budget = Math.max(headerBytes + 40, Number(budgetBytes) || 5120);
  const picked = [];
  let used = headerBytes;
  // 先按优先级放入，超预算则从最低优先级尾部丢弃（保留头部不可裁剪块）。
  const sorted = [...blocks].sort((a, b) => a.priority - b.priority);
  for (const block of sorted) {
    const bytes = Buffer.byteLength(block.text + "\n", "utf8");
    if (used + bytes <= budget) {
      picked.push(block);
      used += bytes;
    } else if (block.priority === 0) {
      picked.push(block);
      used += bytes;
    }
  }
  // 若仍超预算（理论上不会，因为 header 已占预算），硬裁到预算内。
  let out = `${header}\n${picked.map((b) => b.text).join("\n")}\n${closer}`;
  if (Buffer.byteLength(out, "utf8") > budgetBytes) {
    out = `${header}\n${closer}`;
  }
  return out;
}

/** 供下游测试直接读取：Profile 命中后按 sourceDoc 相对路径解析绝对路径。 */
export function resolveSourceDocAbsPath(relPath) {
  const p = String(relPath || "").replace(/\\/g, "/");
  return path.resolve(REPO_ROOT, p);
}
