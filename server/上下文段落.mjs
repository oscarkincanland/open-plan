/**
 * 上下文分段契约（H2-3）
 *
 * 目标：把每轮 prompt 的拼接从“散落在 agent.mjs 的字符串加法”收敛为固定段落：
 *   1 内核基础提示词（只读，不归本模块）
 *   2 工作区准则（AGENTS.md）
 *   3 工具使用规则（按模式裁剪）
 *   4 动态上下文（工作区/当前文件/记忆）
 *   5 任务摘要 + 引用摘要
 *   6 恢复的用户回答
 *   7 用户本轮输入
 *
 * 每段标注 injectionTarget（system/prompt）、cacheHint（stable/dynamic）、budgetChars。
 * 本模块只做纯函数组装，不读文件、不改内核。
 */
import { previewText } from "./工具结果外置.mjs";

export const SECTION_ORDER = Object.freeze([
  "kernel",
  "workspace-rules",
  "tool-rules",
  "dynamic-context",
  "skills",
  "task-references",
  "style-card",
  "recovered-answers",
  "user-input",
]);

const DEFAULTS = Object.freeze({
  kernel: { label: "内核基础提示词", target: "system", cacheHint: "stable", budgetChars: 0 },
  "workspace-rules": { label: "工作区准则", target: "system", cacheHint: "stable", budgetChars: 4000 },
  "tool-rules": { label: "工具使用规则", target: "system", cacheHint: "stable", budgetChars: 6000 },
  "dynamic-context": { label: "动态上下文", target: "prompt", cacheHint: "dynamic", budgetChars: 6000 },
  skills: { label: "技能目录", target: "prompt", cacheHint: "dynamic", budgetChars: 10000 },
  "task-references": { label: "任务与引用", target: "prompt", cacheHint: "dynamic", budgetChars: 3000 },
  // 写作风格卡（方案 2026-12-14-002）：整卡 ≤4KB，段落预算按字节算，这里给足字符预算避免二次截断。
  "style-card": { label: "写作风格卡", target: "prompt", cacheHint: "dynamic", budgetChars: 4500 },
  "recovered-answers": { label: "恢复的用户回答", target: "prompt", cacheHint: "dynamic", budgetChars: 2000 },
  "user-input": { label: "用户本轮输入", target: "prompt", cacheHint: "dynamic", budgetChars: 20000 },
});

function section(id, content = "", overrides = {}) {
  const spec = DEFAULTS[id];
  const budget = Math.max(0, Number(overrides.budgetChars ?? spec.budgetChars) || 0);
  const raw = String(content || "");
  const text = budget > 0 ? previewText(raw, budget, "head") : raw;
  const originalBytes = Buffer.byteLength(raw, "utf8");
  const keptBytes = Buffer.byteLength(text, "utf8");
  return {
    id,
    label: spec.label,
    target: overrides.target || spec.target,
    cacheHint: overrides.cacheHint || spec.cacheHint,
    budgetChars: budget,
    originalBytes,
    keptBytes,
    droppedBytes: Math.max(0, originalBytes - keptBytes),
    content: text.trim(),
    truncated: Boolean(budget > 0 && originalBytes > keptBytes),
  };
}

function utf8ByteLength(text) {
  return Buffer.byteLength(String(text || ""), "utf8");
}

/** 引用摘要超预算时把缺失/未找到的行优先放在 header 之后，避免缺失反馈被截断。 */
function prioritizeReferenceLines(summary = "", budgetBytes = 0) {
  const raw = String(summary || "").trim();
  if (!raw) return "";
  if (!budgetBytes || utf8ByteLength(raw) <= budgetBytes) return raw;
  const lines = raw.split(/\r?\n/);
  const header = lines.length && lines[0].trim().startsWith("#") ? lines.shift() : "";
  const missing = lines.filter((line) => /missing|未找到|不存在/.test(line));
  const missingSet = new Set(missing);
  const others = lines.filter((line) => !missingSet.has(line));
  return [header, ...missing, ...others].filter(Boolean).join("\n");
}

/**
 * 组装“任务摘要 + 引用摘要”，两者共享 task-references 的 3000 字节预算：
 * 引用摘要（尤其是 missing/未找到反馈）优先保留，任务摘要使用剩余预算，避免
 * 长任务摘要把缺失技能反馈整段挤掉；预算总额不变（不放宽预算）。
 */
function composeTaskReferences(taskSummary = "", referencesSummary = "", budgetBytes = 3000) {
  const task = String(taskSummary || "").trim();
  const rawRefs = String(referencesSummary || "").trim();
  if (!task && !rawRefs) return "";
  if (!rawRefs) return previewText(task, budgetBytes, "head");
  const refs = prioritizeReferenceLines(rawRefs, budgetBytes);
  const refsBytes = utf8ByteLength(refs);
  if (!task) return previewText(refs, budgetBytes, "head");
  if (refsBytes >= budgetBytes) return previewText(refs, budgetBytes, "head");
  const remaining = budgetBytes - refsBytes - 2;
  if (remaining <= 0) return refs;
  const taskBytes = utf8ByteLength(task);
  const keptTask = taskBytes <= remaining ? task : previewText(task, remaining, "head");
  return `${keptTask}\n\n${refs}`;
}

/**
 * 构建段落数组。kernel 段只占位，内容由 Pi 内核提供。
 */
export function buildContextSections({
  workspaceRules = "",
  toolRules = "",
  dynamicContext = "",
  skillsCatalog = "",
  taskSummary = "",
  referencesSummary = "",
  styleCard = "",
  recoveredAnswers = [],
  userText = "",
} = {}) {
  const recovered = Array.isArray(recoveredAnswers) && recoveredAnswers.length
    ? `## 恢复的用户回答\n${recoveredAnswers.map((item) => `- ${item.question}: ${item.answer}`).join("\n")}\n请把这些回答视为对上次中断提问的确认，并继续原任务。`
    : "";
  const taskAndRefs = composeTaskReferences(taskSummary, referencesSummary, DEFAULTS["task-references"].budgetChars);
  return [
    section("kernel", "", { budgetChars: 0 }),
    section("workspace-rules", workspaceRules),
    section("tool-rules", toolRules),
    section("dynamic-context", dynamicContext),
    section("skills", skillsCatalog),
    section("task-references", taskAndRefs),
    section("style-card", styleCard),
    section("recovered-answers", recovered),
    section("user-input", userText),
  ];
}

/** 只拼接非空段落；kernel 段不参与拼接。 */
export function renderContextSections(sections = []) {
  return sections
    .filter((item) => item && item.id !== "kernel" && String(item.content || "").trim())
    .map((item) => String(item.content).trim())
    .join("\n\n");
}

/** 校验顺序与预算；返回缺失/越界/顺序错误。 */
export function validateContextSections(sections = []) {
  const ids = sections.map((item) => item?.id);
  const expected = SECTION_ORDER.filter((id) => ids.includes(id));
  const orderOk = JSON.stringify(ids) === JSON.stringify(expected);
  const errors = [];
  if (!orderOk) errors.push(`段落顺序错误：${ids.join(" → ")}`);
  for (const item of sections) {
    if (!item || !SECTION_ORDER.includes(item.id)) { errors.push(`未知段落：${item?.id}`); continue; }
    const spec = DEFAULTS[item.id];
    if (!item.target) errors.push(`${item.id}: 缺少 injectionTarget`);
    if (!item.cacheHint) errors.push(`${item.id}: 缺少 cacheHint`);
    if (Number(item.budgetChars) < 0) errors.push(`${item.id}: budgetChars 不能为负`);
    if (item.id !== "kernel" && spec.budgetChars > 0 && Buffer.byteLength(String(item.content || ""), "utf8") > spec.budgetChars * 4) {
      // budgetChars 是字符预算；这里只做粗略越界提示，精确截断由 section() 负责。
      errors.push(`${item.id}: 内容可能超出预算`);
    }
  }
  return { ok: errors.length === 0, errors, order: ids };
}

export function sectionSummary(sections = []) {
  return sections.map((item) => ({
    id: item.id,
    target: item.target,
    cacheHint: item.cacheHint,
    budgetChars: item.budgetChars,
    bytes: Buffer.byteLength(String(item.content || ""), "utf8"),
    originalBytes: Number(item.originalBytes) || 0,
    keptBytes: Number(item.keptBytes) || 0,
    droppedBytes: Number(item.droppedBytes) || 0,
    truncated: Boolean(item.truncated),
  }));
}
