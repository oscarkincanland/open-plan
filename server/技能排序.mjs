/**
 * 技能目录排序与去重（批次四 F-VI-2）。
 *
 * 顺序约定：
 *   1) 显式点名技能优先（references 中的 @技能/#技能 / 工作流指定），不得被域筛选或
 *      limit 静默裁掉；
 *   2) workspace > project > user；
 *   3) 同作用域按使用频次降序；
 *   4) 最后保持输入顺序（稳定、可复现）。
 *
 * 去重放在排序之后，确保同名技能优先保留高优先级作用域版本。
 */

const SCOPE_RANK = { workspace: 0, project: 1, user: 2 };

export function normalizePreferredSkillNames(value = []) {
  const raw = Array.isArray(value) ? value : [value];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const name = String(typeof item === "object" && item !== null ? (item?.name || item?.target || "") : (item || "")).trim().toLowerCase();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

export function sortSkillsForPrompt(skills = [], { usage = {}, preferred = [] } = {}) {
  const list = Array.isArray(skills) ? skills : [];
  const counts = usage && typeof usage === "object" ? usage : {};
  const preferredList = normalizePreferredSkillNames(preferred);
  const preferredRank = new Map(preferredList.map((name, index) => [name, index]));
  const nameKey = (skill) => String(skill?.name || "").trim().toLowerCase();
  const decorated = list
    .map((skill, index) => ({ skill, index }))
    .filter((item) => nameKey(item.skill));
  decorated.sort((left, right) => {
    const leftName = nameKey(left.skill);
    const rightName = nameKey(right.skill);
    const leftExplicit = preferredRank.has(leftName) ? preferredRank.get(leftName) : Number.POSITIVE_INFINITY;
    const rightExplicit = preferredRank.has(rightName) ? preferredRank.get(rightName) : Number.POSITIVE_INFINITY;
    if (leftExplicit !== rightExplicit) return leftExplicit - rightExplicit;
    const leftScope = SCOPE_RANK[left.skill?.sourceScope] ?? 3;
    const rightScope = SCOPE_RANK[right.skill?.sourceScope] ?? 3;
    if (leftScope !== rightScope) return leftScope - rightScope;
    const leftUsage = Number(counts[left.skill?.name] ?? counts[leftName]) || 0;
    const rightUsage = Number(counts[right.skill?.name] ?? counts[rightName]) || 0;
    if (leftUsage !== rightUsage) return rightUsage - leftUsage;
    return left.index - right.index;
  });
  const seen = new Set();
  const out = [];
  for (const item of decorated) {
    const key = nameKey(item.skill);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item.skill);
  }
  return out;
}
