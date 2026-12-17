/**
 * 写作路由技能目录裁剪（2026-11-08，D5；计划 2026-11-08-001 §6.1 D5）
 *
 * 写作路由每轮注入 8KB 全量技能目录对写作几乎无用（实测 66 个技能、约 8KB/轮）。
 * 这里用一个保守的关键词筛选，只保留写作/文档/排版/图表/审查相关技能，减少每轮上下文。
 * 纯函数，便于测试；不足 3 个命中时回退全量，避免把有用的技能裁掉。
 *
 * 批次四 F-VI-2：先按「显式指定 > workspace > project > user > 使用频次」排序并去重，
 * 再在 limit 处截断，避免中文名/工作区技能因字母序排在 slice 之后被静默丢弃。
 */
import { normalizePreferredSkillNames, sortSkillsForPrompt } from "./技能排序.mjs";

export const WRITING_SKILL_RE = /(写作|撰写|文档|报告|公文|排版|校对|审校|润色|改写|摘要|大纲|模板|编辑|word|docx|excel|xlsx|ppt|pptx|slide|deck|图表|chart|humaniz|doc-|office|report|writing)/i;

export const DEFAULT_WRITING_SKILL_LIMIT = 12;

/**
 * @param {Array<{name:string, description?:string, sourceScope?:string}>} skills
 * @param {{limit?:number, minHit?:number, usage?:Record<string,number>, preferred?:Array<string|{name?:string,target?:string}>}} [options]
 * @returns {{skills:Array, filtered:boolean, matched:number}}
 */
export function selectWritingSkills(skills = [], { limit = DEFAULT_WRITING_SKILL_LIMIT, minHit = 3, usage = {}, preferred = [] } = {}) {
  const list = Array.isArray(skills) ? skills : [];
  const preferredNames = normalizePreferredSkillNames(preferred);
  const preferredSet = new Set(preferredNames);
  const matches = (item) => {
    const key = String(item?.name || "").trim().toLowerCase();
    if (preferredSet.has(key)) return true;
    return WRITING_SKILL_RE.test(`${item?.name || ""} ${item?.description || ""}`);
  };
  const matched = list.filter(matches);
  if (matched.length < Math.max(1, Number(minHit) || 3)) {
    return { skills: sortSkillsForPrompt(list, { usage, preferred: preferredNames }), filtered: false, matched: matched.length };
  }
  const max = Math.max(1, Math.min(30, Number(limit) || DEFAULT_WRITING_SKILL_LIMIT));
  return {
    skills: sortSkillsForPrompt(matched, { usage, preferred: preferredNames }).slice(0, max),
    filtered: true,
    matched: matched.length,
  };
}
