/**
 * 模板识别与路由（O-13）。
 *
 * 优先级：显式 `@模板[...]` > 文体关键词 > 无匹配。
 * 只读扫描 templates/traffic-material/，不修改任何模板文件。
 *
 * Phase 1（2026-12）：关键词匹配规则由 Profile 注册表自动生成（identity.keywords/title/sourceDoc），
 * 移除硬编码 TEMPLATE_RULES；目录扫描缓存按 mtime+size 失效（不再永不失效）。
 * 对外 API 兼容：templateCatalog / resolveTemplateTarget / templateTargets / matchTemplate /
 * sceneTemplateMap / templateForScene 均保留原签名。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTemplateProfile } from "./模板契约.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
export const TEMPLATE_DIR = path.join(REPO_ROOT, "templates", "traffic-material");

/** 非报告类模板/素材库（00/12）未建 Profile，保留极简关键词兜底，避免既有测试回退。 */
const AUX_RULES = Object.freeze([
  { file: "12_素材库深挖.md", keywords: ["素材库", "案例库"] },
  { file: "00_总览通用规范.md", keywords: ["通用规范", "写作规范", "格式规范"] },
]);

function fileSignature(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}|${stat.size}`;
  } catch {
    return "missing";
  }
}

/** 目录签名（文件名 + mtime+size）；目录不存在返回 "missing"。 */
function catalogSignature() {
  let names = [];
  try {
    names = fs.readdirSync(TEMPLATE_DIR).filter((name) => name.toLowerCase().endsWith(".md")).sort();
  } catch {
    return "missing";
  }
  return names.map((name) => `${name}:${fileSignature(path.join(TEMPLATE_DIR, name))}`).join(",");
}

let catalogCache = null;

/** 扫描模板目录（只读；缓存按 mtime+size 失效，新增/删除文件也能识别）。 */
export function templateCatalog() {
  const signature = catalogSignature();
  if (catalogCache && catalogCache.signature === signature) return catalogCache.items;
  const items = [];
  try {
    for (const name of fs.readdirSync(TEMPLATE_DIR)) {
      if (!name.toLowerCase().endsWith(".md")) continue;
      const absPath = path.join(TEMPLATE_DIR, name);
      const stat = fs.statSync(absPath);
      items.push({
        file: name,
        relPath: `templates/traffic-material/${name}`,
        absPath,
        size: stat.size,
        title: readTitle(absPath, name),
      });
    }
  } catch {
    catalogCache = { signature, items: [] };
    return catalogCache.items;
  }
  const sorted = items.sort((a, b) => a.file.localeCompare(b.file, "zh"));
  catalogCache = { signature, items: sorted };
  return sorted;
}

function readTitle(absPath, fallback) {
  try {
    const head = fs.readFileSync(absPath, "utf8").slice(0, 600);
    const h1 = head.match(/^#\s+(.+)$/m);
    return h1 ? h1[1].trim() : fallback.replace(/\.md$/i, "");
  } catch {
    return fallback.replace(/\.md$/i, "");
  }
}

function findByFile(file) {
  return templateCatalog().find((item) => item.file === file) || null;
}

function findByTarget(target) {
  const text = String(target || "").trim().replace(/\\/g, "/");
  if (!text) return null;
  const base = text.split("/").pop();
  return templateCatalog().find((item) => item.file === base || item.relPath === text || item.relPath.endsWith(`/${base}`)) || null;
}

/**
 * 按名称/相对路径显式取模板（2026-11-29）。
 *
 * 工具入参 `template` 走这里：模型或用户明确指定"用哪个模板"时不再靠关键词猜；
 * 传错名称返回 null，由调用方给出候选清单。
 */
export function resolveTemplateTarget(target) {
  const hit = findByTarget(target);
  return hit ? { ...hit, matched: [String(target)], source: "explicit", score: 1000 } : null;
}

/** 模板目录里的候选相对路径（用于"模板不存在"的可读报错）。 */
export function templateTargets() {
  return templateCatalog().map((item) => item.relPath);
}

function explicitTemplateTargets(text) {
  const out = [];
  const source = String(text || "");
  for (const match of source.matchAll(/@模板\[([^\]]+)\]/g)) out.push(match[1]);
  return out;
}

/** 把 ResolvedTemplateProfile 映射回旧 matchTemplate 返回形状（file/relPath/absPath/title）。 */
function profileToTemplate(profile, source) {
  const relPath = profile?.sourceDoc?.relPath;
  if (!relPath) return null;
  const item = findByTarget(relPath);
  if (!item) return null;
  return { ...item, matched: profile.matched || [], source, score: source === "explicit" ? 1000 : (profile.score || 100) };
}

/**
 * 匹配模板。
 * @param {object} input
 * @param {string} [input.text]
 * @param {Array<{kind?:string,target?:string}>} [input.references]
 * @param {string} [input.workspace] 工作区根路径（可选自定义 Profile 目录）
 * @returns {null|{relPath:string, absPath:string, title:string, file:string, matched:string[], source:"explicit"|"keyword", score:number}}
 */
export function matchTemplate({ text = "", references = [], workspace = "" } = {}) {
  // 1) 结构化引用（kind=template）优先
  for (const ref of Array.isArray(references) ? references : []) {
    if (String(ref?.kind || "") !== "template") continue;
    const hit = findByTarget(ref.target);
    if (hit) return { ...hit, matched: [String(ref.target)], source: "explicit", score: 1000 };
  }

  // 2) 文本里的 @模板[...]
  for (const target of explicitTemplateTargets(text)) {
    const hit = findByTarget(target);
    if (hit) return { ...hit, matched: [target], source: "explicit", score: 1000 };
  }

  // 3) 文体关键词：由 Profile 注册表自动生成（不再硬编码 TEMPLATE_RULES）。
  const source = String(text || "");
  const profile = resolveTemplateProfile({ text, references, format: "", workspace });
  const template = profileToTemplate(profile, profile?.matchedBy === "explicit" ? "explicit" : "keyword");
  if (template) return template;

  // 4) 非报告类模板/素材库（00/12）关键词兜底。
  const lower = source.toLowerCase();
  let best = null;
  for (const rule of AUX_RULES) {
    const matched = rule.keywords.filter((keyword) => lower.includes(String(keyword).toLowerCase()));
    if (!matched.length) continue;
    const score = matched.reduce((sum, keyword) => sum + String(keyword).length, 0);
    if (!best || score > best.score) best = { rule, matched, score };
  }
  if (!best) return null;
  const hit = findByFile(best.rule.file);
  if (!hit) return null;
  return { ...hit, matched: best.matched, source: "keyword", score: best.score };
}

/** 场景 → 模板映射（O-16）：读取 JSON 并校验目标存在。 */
export function sceneTemplateMap() {
  const file = path.join(__dirname, "场景模板映射.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return raw.scenes || {};
  } catch {
    return {};
  }
}

export function templateForScene(sceneId) {
  const relPath = sceneTemplateMap()[String(sceneId || "")];
  if (!relPath) return null;
  return templateCatalog().find((item) => item.relPath === relPath) || null;
}
