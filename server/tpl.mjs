/**
 * 模版库服务（tpl.mjs）
 *
 * 扫描项目内置模版目录，提供分类列表和内容预览。
 * 当前只有两条真实存在的分类（源目录均在本仓库内）：
 *   - templates/traffic-material/ 规划素材库（14 份写作模板 + 维护文档）
 *   - templates/opendesign/ HTML PPT（OpenDesign 演示风格与网页模板）
 * 历史分类（_报告模板/、义乌/衢州项目目录等）的源目录不随仓库分发，2026-11-11
 * 已从配置中移除；这些目录真实落地后再按相同结构加回（source dirs 必须存在）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProfileRegistry, presetLabelOf } from "./office规范/模板契约.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 2026-12-10（审计 B0-9）：模板 relPath 一律相对项目根解析。
// 旧实现把仓库父目录当作第二根，既 404 又允许越界读取模板目录之外的文件。
const ROOT = path.resolve(__dirname, ".."); // 项目根
const PROJECT_DIR = path.resolve(__dirname, ".."); // 项目根（templates/ 在其下）

// ── 模版分类定义（只保留源目录真实存在的分类） ──
// Phase 3：把 templates/opendesign/ 按实际类型拆分为「HTML PPT 演示」（html-ppt-* 目录）
// 与「HTML 报告与看板」（其余网页/报告/看板目录）两个子分类，保持规划素材库不变。
const OPENDESIGN_DIR = path.join(PROJECT_DIR, "templates/opendesign");
const OPEN_SKIP_DIRS = ["assets", "themes", "animations", "fonts", "scripts", "docs", "references", "examples"];
const CATEGORIES = [
  { id: "htmlppt", name: "HTML PPT 演示", icon: "ppt", dirs: [OPENDESIGN_DIR], exts: [".html"], depth: 5, folderTitle: true, skipDirs: OPEN_SKIP_DIRS, defaultFormat: "html", presetLabel: "HTML PPT 演示", matchDir: (dirName) => /^html-ppt-/i.test(dirName) },
  { id: "htmlreport", name: "HTML 报告与看板", icon: "layout", dirs: [OPENDESIGN_DIR], exts: [".html"], depth: 5, folderTitle: true, skipDirs: OPEN_SKIP_DIRS, defaultFormat: "html", presetLabel: "HTML 报告/看板", matchDir: (dirName) => !/^html-ppt-/i.test(dirName) },
  { id: "sucaiku", name: "规划素材库", icon: "folderOpen", dirs: [path.join(PROJECT_DIR, "templates/traffic-material")], exts: [".md"], defaultFormat: "docx", presetLabel: "" },
];

const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "__pycache__", ".obsidian", "dist", "build"]);

let _cache = null;

function walkDir(dir, baseRel, out, maxDepth = 3, depth = 0, skipDirs = []) {
  if (depth > maxDepth) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const abs = path.join(dir, e.name);
    const rel = baseRel ? `${baseRel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || skipDirs.includes(e.name)) continue;
      walkDir(abs, rel, out, maxDepth, depth + 1, skipDirs);
    } else if (e.isFile()) {
      out.push({ abs, rel, name: e.name });
    }
  }
}

function parseTitle(absPath, name, folderTitle = false) {
  const ext = path.extname(name).toLowerCase();
  if (folderTitle) {
    // HTML 模板：用模板目录名 + 文件名作为标题（如 html-ppt-zhangzara-studio / example.html）
    const dirName = path.basename(path.dirname(absPath));
    const base = name.replace(/\.[^.]+$/, "");
    if (base === "index" || base === "example") return dirName.replace(/^html-ppt-?/i, "");
    return `${dirName.replace(/^html-ppt-?/i, "")} / ${base}`;
  }
  if (ext === ".md" || ext === ".markdown") {
    try {
      const content = fs.readFileSync(absPath, "utf8").slice(0, 2000);
      const fm = content.match(/^---\s*\n([\s\S]*?)\n---/);
      if (fm) {
        const titleLine = fm[1].split("\n").find((l) => /^\s*title\s*:/i.test(l));
        if (titleLine) return titleLine.replace(/^\s*title\s*:\s*/i, "").replace(/^['"]|['"]$/g, "").trim();
      }
      const h1 = content.match(/^#\s+(.+)$/m);
      if (h1) return h1[1].trim();
    } catch {}
  }
  return name.replace(/\.[^.]+$/, "").replace(/_/g, " ");
}

// traffic-material .md → ResolvedTemplateProfile 映射（sourceDoc 为键），惰性构建并缓存。
let _profileMap = null;
function trafficProfileMap() {
  if (_profileMap) return _profileMap;
  const map = new Map();
  try {
    const registry = loadProfileRegistry();
    for (const entry of registry.byId.values()) {
      const sd = entry.resolved?.identity?.sourceDoc;
      if (sd) map.set(String(sd).replace(/\\/g, "/"), entry.resolved);
    }
  } catch { /* 契约加载失败时降级为无元数据（模板列表仍可用） */ }
  _profileMap = map;
  return map;
}

function scanTemplates() {
  const templates = [];
  const profileMap = trafficProfileMap();
  for (const cat of CATEGORIES) {
    for (const dir of cat.dirs) {
      const absDir = path.isAbsolute(dir) ? dir : path.join(ROOT, dir);
      if (!fs.existsSync(absDir)) continue;
      const files = [];
      walkDir(absDir, dir, files, cat.depth ?? 2, 0, cat.skipDirs ?? []);
      for (const f of files) {
        const ext = path.extname(f.name).toLowerCase();
        if (!cat.exts.includes(ext)) continue;
        // HTML 模板（htmlppt / htmlreport）分类：只收录 example.html（每个模板的唯一可预览入口），
        // 排除集合页/子页面/占位 html，避免"假模板"出现在列表；并按目录名归类。
        if ((cat.id === "htmlppt" || cat.id === "htmlreport") && f.name !== "example.html") continue;
        // 归一化 relPath：绝对路径 → 相对项目根 + 正斜杠（前端 URL 传递与文件路由解析需要）
        let rel = f.rel;
        if (path.isAbsolute(rel)) rel = path.relative(PROJECT_DIR, rel);
        rel = rel.split(path.sep).join("/");
        // 目录级分类（opendesign）：按模板目录名匹配，不在本分类下的目录跳过。
        if (typeof cat.matchDir === "function") {
          const dirName = path.basename(path.dirname(f.abs));
          if (!cat.matchDir(dirName)) continue;
        }
        const st = fs.statSync(f.abs);
        // Phase 3：每个模板条目附带轻量元数据（defaultFormat / presetLabel / profileId / hasSkillDoc）。
        const isOpenDesign = cat.id === "htmlppt" || cat.id === "htmlreport";
        const profile = cat.id === "sucaiku" ? (profileMap.get(rel) || null) : null;
        const hasSkillDoc = isOpenDesign ? fs.existsSync(path.join(path.dirname(f.abs), "SKILL.md")) : false;
        templates.push({
          id: `${cat.id}/${rel}`,
          category: cat.id,
          name: f.name,
          relPath: rel,
          title: parseTitle(f.abs, f.name, cat.folderTitle),
          ext: ext.slice(1),
          size: st.size,
          mtime: st.mtimeMs,
          defaultFormat: isOpenDesign ? cat.defaultFormat : (profile?.identity?.defaultFormat || cat.defaultFormat || "docx"),
          presetLabel: isOpenDesign ? cat.presetLabel : (profile ? presetLabelOf(profile, profile.identity?.defaultFormat) : cat.presetLabel),
          profileId: profile?.id || null,
          hasSkillDoc,
          type: ext === ".md" || ext === ".markdown" ? "markdown" : ext === ".html" || ext === ".htm" ? "html" : ext === ".docx" || ext === ".doc" ? "word" : ext === ".pdf" ? "pdf" : ext === ".pptx" || ext === ".ppt" ? "ppt" : ext === ".xlsx" || ext === ".xls" ? "xls" : "other",
        });
      }
    }
  }
  // 去重（同一 relPath 出现在多个分类时保留第一个）
  const seen = new Set();
  const deduped = [];
  for (const t of templates) {
    if (seen.has(t.relPath)) continue;
    seen.add(t.relPath);
    deduped.push(t);
  }
  return deduped;
}

export function getTemplates() {
  if (!_cache) _cache = scanTemplates();
  return _cache;
}

export function getCategories() {
  return CATEGORIES.map((c) => ({ id: c.id, name: c.name, icon: c.icon }));
}

export function getTemplatesByCategory(categoryId) {
  const all = getTemplates();
  if (!categoryId || categoryId === "all") return all;
  return all.filter((t) => t.category === categoryId);
}

export function resolveTemplatePath(relPath) {
  // 2026-12-10（审计 B0-9）：只允许项目根内的相对路径；
  // 绝对路径/盘符/`..` 一律拒绝，消除父目录越界读取。
  const raw = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!raw || raw.includes("..") || path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) return null;
  const absPath = path.resolve(PROJECT_DIR, raw);
  if (absPath !== PROJECT_DIR && !absPath.startsWith(PROJECT_DIR + path.sep)) return null;
  if (!fs.existsSync(absPath)) return null;
  try { if (!fs.statSync(absPath).isFile()) return null; } catch { return null; }
  return absPath;
}

export function getTemplateContent(relPath) {
  const absPath = resolveTemplatePath(relPath);
  if (!absPath) return null;
  const ext = path.extname(absPath).toLowerCase();
  const st = fs.statSync(absPath);
  if (ext === ".md" || ext === ".markdown" || ext === ".txt" || ext === ".html" || ext === ".htm") {
    try {
      const content = fs.readFileSync(absPath, "utf8");
      return { type: "text", content, ext: ext.slice(1), size: st.size };
    } catch { return null; }
  }
  // 二进制文件：返回类型信息（前端用 iframe 渲染）
  if (ext === ".docx" || ext === ".doc") return { type: "word", ext: ext.slice(1), size: st.size, relPath };
  if (ext === ".pdf") return { type: "pdf", ext: ext.slice(1), size: st.size, relPath };
  if (ext === ".pptx" || ext === ".ppt") return { type: "ppt", ext: ext.slice(1), size: st.size, relPath };
  if (ext === ".xlsx" || ext === ".xls") return { type: "xls", ext: ext.slice(1), size: st.size, relPath };
  return { type: "binary", ext: ext.slice(1), size: st.size, relPath };
}

// 重新扫描（目录变更后调用）
export function refresh() { _cache = null; }
