/**
 * 终稿边界纯函数（计划 2026-11-05-017）。
 *
 * 模型的 assistant message 可能只有 thinking、没有 text；Pi 会把它当作正常 stop，
 * 工作台必须识别出来并显式处理，不能把上一段进度文本当成最终答复。
 */
export function assistantText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part?.type === "text").map((part) => String(part.text || "")).join("");
}

export function finalAnswerState(message) {
  const content = message?.content;
  const parts = Array.isArray(content) ? content : [];
  const text = assistantText(message).trim();
  const toolCalls = parts.filter((part) => part?.type === "toolCall");
  const thinking = parts.filter((part) => part?.type === "thinking")
    .map((part) => String(part.thinking || part.text || ""))
    .join("").trim();
  return {
    hasText: Boolean(text),
    hasToolCall: toolCalls.length > 0,
    hasThinking: Boolean(thinking),
    thinkingOnly: Boolean(thinking) && !text && toolCalls.length === 0,
    text,
  };
}

// ---- 终态决策卡（ADR 0066 / 方案 2026-12-19-001 §5.3.1） ----
// 模型在终稿末尾输出约定 JSON 尾块，由本模块纯函数剥离（不进正文）并做元素级校验。
// validateEventPayload 只支持标量/数组类型，元素校验必须放在这里。
export const NEXT_ACTION_MAX = 3;
export const NEXT_ACTION_PROMPT_MAX = 200;
export const NEXT_ACTION_LABEL_MAX = 40;
export const NEXT_ACTION_APP_ACTIONS = Object.freeze(["open_artifacts", "open_settings", "continue_goal"]);
const NEXT_ACTION_DANGEROUS_RE = /删除|清空|格式化|覆盖原|覆盖文件|rm\s+-rf|drop\s+table|remove\s+all/i;

function normalizeNextAction(raw, index) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = String(raw.kind || "").trim();
  const labelRaw = String(raw.label || "").trim();
  if (kind !== "reply" && kind !== "app_action") return null;
  if (!labelRaw) return null;
  const label = labelRaw.slice(0, NEXT_ACTION_LABEL_MAX);
  if (kind === "app_action") {
    const action = String(raw.action || "").trim();
    if (!NEXT_ACTION_APP_ACTIONS.includes(action)) return null;
    if (NEXT_ACTION_DANGEROUS_RE.test(label)) return null;
    const id = String(raw.id || `action_${index + 1}`).trim().slice(0, 64) || `action_${index + 1}`;
    return { id, label, kind, action, recommended: raw.recommended === true };
  }
  const prompt = String(raw.prompt || "").trim();
  if (!prompt || prompt.length > NEXT_ACTION_PROMPT_MAX) return null;
  if (NEXT_ACTION_DANGEROUS_RE.test(prompt) || NEXT_ACTION_DANGEROUS_RE.test(label)) return null;
  const id = String(raw.id || `action_${index + 1}`).trim().slice(0, 64) || `action_${index + 1}`;
  return { id, label, kind, prompt, recommended: raw.recommended === true };
}

/** 校验并归一化 nextActions（纯函数）：超 3 条/全不合法返回 []。 */
export function normalizeNextActions(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > NEXT_ACTION_MAX) return [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = normalizeNextAction(list[i], i);
    if (!item) continue;
    if (seen.has(item.id)) item.id = `${item.id}_${i + 1}`;
    seen.add(item.id);
    out.push(item);
  }
  if (out.length === 0) return [];
  // recommended 置前（稳定排序），其余保持原序
  return [...out.filter((item) => item.recommended), ...out.filter((item) => !item.recommended)];
}

/**
 * 从终稿文本中提取并剥离 nextActions JSON 尾块（纯函数）。
 * 支持 ```json 代码块或裸 JSON 尾块；解析失败/超 3 条/全不合法 → nextActions=[]（静默不显示），
 * 但若尾块明显是 nextActions 尝试（含 "nextActions" 字样）仍从正文剥离，避免把 JSON 展示给用户。
 * @returns {{text: string, nextActions: Array}}
 */
export function extractFinalNextActions(text = "") {
  const original = String(text ?? "");
  const trimmedEnd = original.replace(/\s+$/, "");
  if (!trimmedEnd) return { text: original, nextActions: [] };
  let candidate = "";
  let stripStart = -1;
  // 1) 末尾 ```json ... ``` 代码块
  const fenced = /(?:^|\n)(```(?:json)?\s*([\s\S]*?)```)\s*$/i.exec(trimmedEnd);
  if (fenced?.[2] && fenced[2].includes("nextActions")) {
    candidate = fenced[2].trim();
    stripStart = fenced.index + (fenced[0].startsWith("\n") ? 1 : 0);
  } else {
    // 2) 裸 JSON 对象尾块：从 "nextActions" 之前最近的 "{" 开始（避免被内部嵌套对象的 "{" 干扰）
    const markerIdx = trimmedEnd.lastIndexOf("\"nextActions\"");
    if (markerIdx >= 0 && trimmedEnd.endsWith("}")) {
      const braceStart = trimmedEnd.lastIndexOf("{", markerIdx);
      if (braceStart >= 0) {
        const raw = trimmedEnd.slice(braceStart);
        if (raw.includes("nextActions")) {
          candidate = raw;
          stripStart = braceStart;
        }
      }
    }
  }
  if (!candidate) return { text: original, nextActions: [] };
  let parsed = null;
  try { parsed = JSON.parse(candidate); } catch { parsed = null; }
  const stripped = stripStart >= 0 ? trimmedEnd.slice(0, stripStart).replace(/\s+$/, "") : original;
  const list = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.nextActions : null;
  const nextActions = normalizeNextActions(list);
  // 尾块已被识别为 nextActions 尝试：无论校验是否通过都从正文剥离（解析失败/全不合法静默不显示）。
  return { text: stripped, nextActions };
}
