/**
 * 显式技能引用解析（批次四 F-VI-3）。
 *
 * `#技能[名称]` / `@技能[名称]` 在进入模型前必须得到明确状态：
 *   - 命中目录（按 name 或 aliases）→ resolved，保留技能对象供依赖 pin 与脚本白名单；
 *   - 未命中 → missing，附相近技能建议，供引用摘要直接向模型/用户提示，不再静默跳过。
 *
 * 纯函数、无 IO；目录由调用方传入，便于单测与跨工作区复用。
 */
import { searchSkills } from "./技能检索.mjs";

function targetKey(value) {
  return String(value || "").trim().toLowerCase();
}

export function findCatalogSkill(catalog = [], target = "") {
  const key = targetKey(target);
  if (!key) return null;
  return (Array.isArray(catalog) ? catalog : []).find((item) => {
    if (!item) return false;
    if (targetKey(item.name) === key) return true;
    return Array.isArray(item.aliases) && item.aliases.some((alias) => targetKey(alias) === key);
  }) || null;
}

/**
 * 就地解析 references 中的 skill 引用，返回 resolved/missing 明细。
 * @param {Array<object>} references
 * @param {{catalog?: Array<object>}} [options]
 */
export function applyExplicitSkillReferences(references = [], { catalog = [] } = {}) {
  const resolved = [];
  const missing = [];
  const list = Array.isArray(references) ? references : [];
  for (const reference of list) {
    if (!reference || String(reference.kind || "") !== "skill") continue;
    const target = String(reference.target || "").trim();
    const hit = findCatalogSkill(catalog, target);
    if (!hit) {
      const suggestions = searchSkills(catalog, target, { limit: 5 })
        .map((item) => String(item?.name || "").trim())
        .filter((name) => name && targetKey(name) !== targetKey(target))
        .slice(0, 5);
      reference.status = "missing";
      reference.metadata = null;
      reference.message = suggestions.length
        ? `未找到技能「${target || "（空名称）"}」；相近技能：${suggestions.join("、")}`
        : `未找到技能「${target || "（空名称）"}」`;
      if (suggestions.length) reference.suggestions = suggestions;
      else delete reference.suggestions;
      missing.push({ reference, target, suggestions });
      continue;
    }
    reference.status = "resolved";
    reference.message = "";
    delete reference.suggestions;
    reference.metadata = {
      name: hit.name,
      path: hit.path,
      source: hit.source || "",
      sourceScope: hit.sourceScope || "",
      sourcePath: hit.sourcePath || "",
    };
    resolved.push({ reference, target, skill: hit });
  }
  return { resolved, missing };
}

/** 提取已解析的显式技能名（用于目录排序显式优先与去重）。 */
export function preferredSkillNamesFromResolved(resolved = []) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(resolved) ? resolved : []) {
    const name = String(item?.skill?.name || item?.name || "").trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}
