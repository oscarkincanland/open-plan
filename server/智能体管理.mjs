import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PROJECT_DIR } from "./workspace.mjs";
import { atomicWriteJson, ensureDirectory } from "./持久化工具.mjs";
import { SUBAGENT_ROLES } from "./子代理编排器.mjs";
import { normalizeModelId } from "./模型标识.mjs";

const AGENTS_FILE = process.env.OAW_AGENTS_FILE || path.join(PROJECT_DIR, ".oaw", "agents.json");

/** 可用于派发的子代理角色（复用子代理编排器的单一事实源，排除流水线内部角色）。 */
export const DISPATCH_ROLES = Object.freeze(
  Object.keys(SUBAGENT_ROLES).filter((role) => !role.startsWith("pipeline_")),
);

export const BUILTIN_AGENTS = Object.freeze([
  {
    id: "agent-gongwen",
    name: "公文报告编制助手",
    icon: "doc",
    description: "按公文/报告版面规范撰写政府公文、汇报材料、规划报告，输出规范 .docx",
    // 2026-12-07：原技能名（gongwen-banmian 等）在仓库/用户技能目录均不存在，
    // 专家派发时技能摘要全是"未找到"；改为实际存在的写作/Office 技能。
    skills: ["zl-research-writing-skill", "zl-office-academic-skill", "docx", "officecli"],
    inputs: ["主题/事由", "已有素材或参考文件", "篇幅与格式要求"],
    outputs: ["规范 .docx 公文或报告"],
    prompt: "你现在是公文报告编制助手：请按公文版面规范撰写/修订公文或报告，输出规范 .docx，注意标题层级、字体字号、段落格式与附件清单。",
    color: "#b7791f",
    role: "worker",
    expert: true,
    builtin: true,
  },
  {
    id: "agent-map",
    name: "地图可视化助手",
    icon: "locate",
    description: "OD 期望线、站点分布、流向图、等时圈等交通地图可视化，单文件 HTML 开箱即用",
    skills: ["echarts-canvas-chart", "baoyu-echarts"],
    inputs: ["OD/站点/客流数据（表格或 GeoJSON）", "分析口径与范围"],
    outputs: ["单文件 HTML 交通专题地图"],
    prompt: "你现在是地图可视化助手：基于数据生成交通专题地图（OD期望线/站点/热力/等时圈等），输出单文件 HTML，使用 MapTiler 卫星底图，注意坐标系为中国范围。",
    color: "#2a8c82",
    role: "worker",
    expert: true,
    builtin: true,
  },
  {
    id: "agent-review",
    name: "文本审查助手",
    icon: "search",
    description: "公文/报告/论文的错别字、语病、格式、术语一致性、逻辑结构审查",
    skills: ["doc-coauthoring", "research-writing-skill"],
    inputs: ["待审文本或文档", "审查重点（可选）"],
    outputs: ["审查意见清单（位置 + 建议）"],
    prompt: "你现在是文本审查助手：逐段审查文本的错别字/语病/格式/术语一致性/逻辑结构，输出审查意见清单（问题位置+修改建议），不直接改稿。",
    color: "#5c7a1f",
    role: "reviewer",
    expert: true,
    builtin: true,
  },
  {
    id: "agent-data",
    name: "数据分析及可视化助手",
    icon: "xls",
    description: "Excel/OD/客流数据统计分析、图表生成（ECharts）、报告输出",
    skills: ["echarts-canvas-chart", "baoyu-echarts", "academic-plotting"],
    inputs: ["数据表格（xlsx/csv）", "分析目标"],
    outputs: ["统计结论 + ECharts 图表 HTML"],
    prompt: "你现在是数据分析及可视化助手：对表格/OD/客流数据做统计分析，验证数据完整性，生成 ECharts 图表与结论性分析，输出图表 HTML 与说明。",
    color: "#2a8c82",
    role: "worker",
    expert: true,
    builtin: true,
  },
]);

function readCustomAgents() {
  try {
    const value = JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8"));
    return Array.isArray(value) ? value.filter((item) => item && item.id && !BUILTIN_AGENTS.some((builtin) => builtin.id === item.id)) : [];
  } catch {
    return [];
  }
}

function saveCustomAgents(agents) {
  ensureDirectory(path.dirname(AGENTS_FILE));
  atomicWriteJson(AGENTS_FILE, agents);
}

function cleanAgent(input = {}, previous = {}, options = {}) {
  const name = String(input.name ?? previous.name ?? "").trim();
  const description = String(input.description ?? previous.description ?? "").trim();
  const prompt = String(input.prompt ?? previous.prompt ?? "").trim();
  const skills = [...new Set((Array.isArray(input.skills) ? input.skills : previous.skills || [])
    .map((item) => String(typeof item === "object" ? item?.name : item || "").trim()).filter(Boolean))];
  if (!name) return { ok: false, error: "智能体名称不能为空" };
  if (!prompt) return { ok: false, error: "智能体指令不能为空" };
  if (name.length > 80 || description.length > 300 || prompt.length > 8000 || skills.length > 30) return { ok: false, error: "智能体配置超出长度限制" };
  // 2026-12-07-006 §4.4：专家可被 run_subagent 派发；role 决定工具与读写分级。
  // 自定义缺省 reviewer（只读最安全），只有显式选择 worker 才获得写/Office 能力。
  const role = String(input.role ?? previous.role ?? "reviewer");
  if (!DISPATCH_ROLES.includes(role)) return { ok: false, error: `派发角色无效：${role}` };
  const expert = (input.expert ?? previous.expert ?? true) !== false;
  // 2026-12-19（R20 / 方案 2026-12-19-001 §5.2.2）：预设字段扩展——tools 限角色白名单子集，model 必须是存在模型或 null。
  const roleTools = Array.isArray(SUBAGENT_ROLES[role]?.tools) ? SUBAGENT_ROLES[role].tools : [];
  const rawTools = Array.isArray(input.tools) ? input.tools : (Array.isArray(previous.tools) ? previous.tools : []);
  const tools = [...new Set(rawTools.map((item) => String(item || "").trim()).filter(Boolean))];
  const invalidTools = tools.filter((tool) => !roleTools.includes(tool));
  if (invalidTools.length) return { ok: false, error: `工具超出角色 ${role} 白名单：${invalidTools.join("、")}` };
  const rawModel = input.model !== undefined ? input.model : previous.model;
  let model = null;
  if (rawModel !== null && rawModel !== undefined && String(rawModel).trim()) {
    const normalized = normalizeModelId(rawModel);
    if (!normalized || !normalized.includes("/")) return { ok: false, error: "模型标识无效（需要 provider/model 格式）" };
    const available = Array.isArray(options.availableModels) ? new Set(options.availableModels) : null;
    if (available && !available.has(normalized)) return { ok: false, error: `模型不存在或未启用：${normalized}` };
    model = normalized;
  }
  const defaultWorkspace = String(input.defaultWorkspace ?? previous.defaultWorkspace ?? "").trim().slice(0, 400) || null;
  return {
    ok: true,
    agent: {
      id: String(input.id ?? previous.id ?? `agent-${crypto.randomUUID()}`),
      name,
      icon: String(input.icon ?? previous.icon ?? "robot"),
      description,
      skills,
      prompt,
      color: String(input.color ?? previous.color ?? "#638e2d"),
      role,
      expert,
      tools,
      model,
      defaultWorkspace,
      builtin: false,
      updatedAt: new Date().toISOString(),
    },
  };
}

export function listAgents() {
  return [...BUILTIN_AGENTS.map((item) => ({ ...item })), ...readCustomAgents()];
}

export function createAgent(input = {}, options = {}) {
  const result = cleanAgent(input, {}, options);
  if (!result.ok) return result;
  const custom = readCustomAgents();
  custom.push(result.agent);
  saveCustomAgents(custom);
  return { ok: true, agent: result.agent };
}

export function updateAgent(id, patch = {}, options = {}) {
  const custom = readCustomAgents();
  const index = custom.findIndex((item) => item.id === String(id || ""));
  if (index < 0) return { ok: false, error: "自定义智能体不存在或内置智能体不可编辑" };
  const result = cleanAgent({ ...patch, id: custom[index].id }, custom[index], options);
  if (!result.ok) return result;
  custom[index] = result.agent;
  saveCustomAgents(custom);
  return { ok: true, agent: result.agent };
}

export function deleteAgent(id) {
  const target = String(id || "");
  if (BUILTIN_AGENTS.some((item) => item.id === target)) return { ok: false, error: "内置智能体不可删除" };
  const custom = readCustomAgents();
  const next = custom.filter((item) => item.id !== target);
  if (next.length === custom.length) return { ok: false, error: "自定义智能体不存在" };
  saveCustomAgents(next);
  return { ok: true, id: target };
}

/** 可被 run_subagent 派发的专家（有指令且未显式关闭 expert）。 */
export function listDispatchAgents() {
  return listAgents()
    .filter((item) => item?.prompt && item.expert !== false)
    // 旧自定义 Agent 没有 role 字段：统一兜底 reviewer（只读最安全），
    // 不能让它落到 resolveRole 的 scout 兜底——目录显示与执行角色必须一致。
    .map((item) => ({
      ...item,
      role: DISPATCH_ROLES.includes(item.role) ? item.role : "reviewer",
    }));
}

/**
 * 按 id/名称解析派发专家。
 * 优先级：id 精确 → 名称精确 → 名称包含；包含匹配出现多个时要求调用方指明，
 * 不做"猜一个"（避免派错专家还静默执行）。
 */
export function resolveDispatchAgent(query) {
  const key = String(query || "").trim();
  if (!key) return { ok: false, error: "专家名称不能为空", candidates: [] };
  const agents = listDispatchAgents();
  const byId = agents.find((item) => String(item.id) === key);
  if (byId) return { ok: true, agent: byId };
  const exact = agents.filter((item) => String(item.name) === key);
  if (exact.length === 1) return { ok: true, agent: exact[0] };
  const included = agents.filter((item) => String(item.name).includes(key) || key.includes(String(item.name)));
  if (included.length === 1) return { ok: true, agent: included[0] };
  return {
    ok: false,
    error: included.length
      ? `专家名称「${key}」匹配到多个，请改用完整名称或 id`
      : `没有找到专家「${key}」`,
    candidates: included.map((item) => ({ id: item.id, name: item.name })),
  };
}
