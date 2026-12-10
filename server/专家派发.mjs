/**
 * 专家 Agent 派发提示拼装（2026-12-07，方案 2026-12-07-006 §4.4）
 *
 * 纯函数优先：目录渲染、提示拼装、技能/记忆摘要都可在单测里直接断言；
 * 只有读文件的两个 helper 接触磁盘，且都有长度上限。
 *
 * 边界：这里只做"给子代理的提示与工具名单"，不创建会话、不写记忆、不改角色定义；
 * 角色解析与执行仍在 server/agent.mjs + server/子代理编排器.mjs。
 */
import fs from "node:fs";
import path from "node:path";
import { AGENT_DIR, PROJECT_DIR } from "./workspace.mjs";
import { skillRootCandidates } from "./资源发现.mjs";

export const DEFAULT_MEMORY_DIGEST_CHARS = 1200;
export const DEFAULT_SKILL_DIGEST_CHARS = 2400;
export const DEFAULT_SKILL_EXCERPT_CHARS = 400;

/** 数据/可视化类专家额外获得的图表工作台工具（仅 worker 角色生效）。 */
export const CHART_EXPERT_TOOLS = Object.freeze([
  "chart_read", "chart_write", "chart_set_data", "chart_delete", "chart_export",
  "board_read", "board_write", "board_delete", "board_export",
  "data_read", "data_write", "data_delete",
]);

const CHART_SKILL_RE = /(chart|echart|图表|可视化|数据|excel|xlsx|csv|statistic|od-workflow)/i;

/**
 * 主会话系统提示里的专家目录（只列可派发专家，保持一行一个，便于模型快速匹配）。
 * @returns {string} 空字符串表示没有可派发专家。
 */
export function renderExpertCatalog(agents = []) {
  const list = (Array.isArray(agents) ? agents : []).filter((item) => item?.name && item?.prompt && item.expert !== false);
  if (!list.length) return "";
  const lines = list.map((item) => {
    const description = String(item.description || "").replace(/\s+/g, " ").trim().slice(0, 120);
    const role = String(item.role || "reviewer");
    return `- ${item.name}（id: ${item.id}；角色: ${role}）${description ? `：${description}` : ""}`;
  });
  return [
    "<available_experts>",
    "以下专家可被 run_subagent 直接派发（按 id 或名称匹配）：",
    ...lines,
    "使用规则：任务明显匹配某位专家、且只需一个可隔离子任务时，优先 run_subagent({ agent: \"专家名\", task: \"...\" })，不需要用户先手动「带入对话」；",
    "优先级（与团队决策表一致）：若存在 ≥2 个可独立认领的子任务，或用户用 /team 指定团队，仍走专家团队；专家派发只用于单一、可隔离的子任务。",
    "找不到匹配专家、或专家角色为 worker 但当前模式不可写时，退回普通 role 派发（worker 会降级只读）并说明原因。",
    "</available_experts>",
  ].join("\n");
}

/** 专家是否应获得图表工作台工具（仅数据/可视化类 + 可写角色）。 */
export function expertChartTools(agent = {}, { canWrite = false } = {}) {
  if (!canWrite) return [];
  const text = [agent?.name, agent?.description, ...(Array.isArray(agent?.skills) ? agent.skills : [])].join(" ");
  return CHART_SKILL_RE.test(text) ? [...CHART_EXPERT_TOOLS] : [];
}

/** 读取工作区 memory/MEMORY.md 的索引摘要；不存在时返回空串。 */
export function readMemoryDigest(workspace = "", { maxChars = DEFAULT_MEMORY_DIGEST_CHARS } = {}) {
  const root = String(workspace || "");
  if (!root) return "";
  const file = path.join(root, "memory", "MEMORY.md");
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    if (!text) return "";
    const limit = Math.max(120, Number(maxChars) || DEFAULT_MEMORY_DIGEST_CHARS);
    return text.length > limit ? `${text.slice(0, limit)}\n…（索引已截断，正文在 memory/ 分类文件）` : text;
  } catch {
    return "";
  }
}

/**
 * 按技能名读取 SKILL.md 摘要。查找顺序：工作区 .claude/skills → 项目 .claude/skills。
 * 找不到的技能只保留名称，不编造内容。
 */
export function readSkillDigest(workspace = "", skills = [], {
  maxChars = DEFAULT_SKILL_DIGEST_CHARS,
  perSkillChars = DEFAULT_SKILL_EXCERPT_CHARS,
} = {}) {
  const names = [...new Set((Array.isArray(skills) ? skills : []).map((item) => String(item || "").trim()).filter(Boolean))];
  if (!names.length) return "";
  // 复用资源发现的技能根顺序（workspace > project > user），不要另写一套。
  const roots = skillRootCandidates({
    workspace: String(workspace || ""),
    projectDir: PROJECT_DIR,
    agentDir: AGENT_DIR,
  }).map((item) => item.path);
  const limit = Math.max(200, Number(maxChars) || DEFAULT_SKILL_DIGEST_CHARS);
  const perLimit = Math.max(80, Number(perSkillChars) || DEFAULT_SKILL_EXCERPT_CHARS);
  const parts = [];
  let used = 0;
  for (const name of names) {
    if (used >= limit) break;
    let content = "";
    for (const root of roots) {
      try {
        const file = path.join(root, name, "SKILL.md");
        if (fs.existsSync(file)) { content = fs.readFileSync(file, "utf8").trim(); break; }
      } catch {}
    }
    const excerpt = content
      ? content.replace(/\r\n/g, "\n").slice(0, perLimit).trim()
      : "";
    const line = excerpt ? `## ${name}\n${excerpt}` : `## ${name}\n（未找到 SKILL.md，仅保留名称）`;
    const remaining = limit - used;
    if (remaining <= 0) break;
    const clipped = line.length > remaining ? `${line.slice(0, remaining)}…` : line;
    parts.push(clipped);
    used += clipped.length;
  }
  return parts.join("\n\n");
}

/**
 * 拼装专家子代理的额外系统提示（与 agent.mjs 的角色提示、输出纪律叠加）。
 * 记忆索引对所有子代理注入；技能摘要只给专家。
 */
export function buildExpertPrompt(agent = {}, {
  memoryDigest = "",
  skillDigest = "",
} = {}) {
  const name = String(agent?.name || "专家");
  const lines = [
    `你正在以「${name}」专家身份执行父任务指定的子任务。`,
    `专家指令：${String(agent?.prompt || "").trim()}`,
  ];
  if (skillDigest) lines.push(`相关技能摘要（可能截断；需要完整内容时先说明再读取）：\n${skillDigest}`);
  if (memoryDigest) lines.push(`项目记忆索引（只读，可能过时；引用前先对照当前文件）：\n${memoryDigest}`);
  lines.push("边界：只完成当前子任务；不假设父会话历史；不写长期记忆；交付物仍按工作区与审批规则落盘。");
  return lines.join("\n\n");
}

/** 子代理通用的只读记忆索引段（非专家也注入，保证"共享记忆"至少是只读可见）。 */
export function buildMemorySection(memoryDigest = "") {
  const digest = String(memoryDigest || "").trim();
  if (!digest) return "";
  return `项目记忆索引（只读，可能过时；正文在 memory/ 分类文件，引用前先核对）：\n${digest}`;
}
