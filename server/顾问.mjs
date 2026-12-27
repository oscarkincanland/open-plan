/**
 * 跨模型顾问（Beta，ADR 0064 / 方案 2026-12-19-001 §5.2.1）。
 *
 * 形态：默认关闭（运行开关 advisorReview=false）；设置页手动打开并选择顾问模型后生效；
 * 未开开关或未选模型时零外部调用。触发由代码决定（不开放自主调用工具）：
 *   1) pre_write：写入类工具执行前（由 工具元数据 的 readOnly/sideEffectScope/destructive 判定）；
 *   2) stuck：连续失败达 运行预算 FAILURE_LIMIT；
 *   3) final：终稿前（Pi 扩展 agent_before_settle），有异议且本 Run 未修正时回注一次。
 * 所有节点都在同一 Run 内生效：通过内部扩展工厂挂 tool_call / tool_result / agent_before_settle。
 * 建议只作参考，失败/超时只记事件并放行主流程；每 Run 最多 2 次，单次超时 60s。
 */
import { getToolMetadata } from "./工具元数据.mjs";
import { FAILURE_LIMIT } from "./运行预算.mjs";

export const ADVISOR_NODES = Object.freeze(["pre_write", "stuck", "final"]);
export const ADVISOR_MAX_PER_RUN = 2;
export const ADVISOR_TIMEOUT_MS = 60_000;
export const ADVISOR_MAX_TOKENS = 1024;
export const ADVISOR_MAX_DIGEST_CHARS = 6000;
export const ADVISOR_MAX_ADVICE_CHARS = 1200;

export function createAdvisorRunState() {
  return {
    consulted: {},
    count: 0,
    revised: false,
    failureStreak: 0,
    mutated: false,
    pendingAdvice: "",
    prevAdvice: "",
  };
}

/**
 * 是否应发起顾问审阅（纯函数）。
 * @returns {{ok: boolean, reason: string}}
 */
export function shouldConsultAdvisor({ node = "", enabled = false, modelKey = "", state = null } = {}) {
  if (!enabled) return { ok: false, reason: "disabled" };
  if (!String(modelKey || "").trim()) return { ok: false, reason: "no_model" };
  if (!ADVISOR_NODES.includes(node)) return { ok: false, reason: "invalid_node" };
  if (!state) return { ok: false, reason: "no_state" };
  if (Number(state.count || 0) >= ADVISOR_MAX_PER_RUN) return { ok: false, reason: "limit" };
  if (state.consulted?.[node]) return { ok: false, reason: "duplicate_node" };
  return { ok: true, reason: "" };
}

/**
 * 写入类工具判定：只按 工具元数据 的能力事实判断，不硬编码工具清单。
 * 读工具 / 交互（userInteraction）/ 会话态（session）/ 纯联网（network）不触发顾问。
 */
export function isMutatingAdvisorTool(toolName = "", metadata = null) {
  const meta = metadata || getToolMetadata(toolName);
  if (!meta || meta.unknown) return false;
  if (meta.readOnly) return false;
  if (meta.destructive) return true;
  return ["workspace", "system"].includes(String(meta.sideEffectScope || ""));
}

/**
 * 组装顾问审阅消息（纯函数）。上下文超限时保留首尾并注明省略。
 */
export function buildAdvisorMessages({
  node = "pre_write",
  trigger = "",
  goal = "",
  transcriptDigest = "",
  artifacts = [],
  prevAdvice = [],
} = {}) {
  const nodeLabel = { pre_write: "写入前审阅", stuck: "连续失败卡住", final: "终稿前审阅" }[node] || node;
  const digestRaw = String(transcriptDigest || "").trim();
  const omitted = digestRaw.length > ADVISOR_MAX_DIGEST_CHARS;
  const digest = omitted
    ? `${digestRaw.slice(0, Math.floor(ADVISOR_MAX_DIGEST_CHARS * 0.35))}\n...[中间已省略 ${digestRaw.length - ADVISOR_MAX_DIGEST_CHARS} 字]...\n${digestRaw.slice(-Math.floor(ADVISOR_MAX_DIGEST_CHARS * 0.65))}`
    : digestRaw;
  const system = [
    "你是 Open Plan 的跨模型顾问（只读审阅，不修改任何文件，不调用工具）。",
    "请基于给出的任务目标、对话摘要与产物信息，指出风险、遗漏与可执行验证步骤。",
    "只输出一个 JSON 对象，不要输出其他内容：",
    "{\"verdict\":\"ok\"|\"revise\",\"summary\":\"一句话结论\",\"advice\":\"给主模型的具体建议（不超过 600 字）\"}",
    "没有重大问题时 verdict 用 ok 且 advice 留空；存在必须修正的问题时 verdict 用 revise。",
  ].join("\n");
  const parts = [
    `# 审阅节点：${nodeLabel}${trigger ? `（触发：${trigger}）` : ""}`,
    goal ? `## 任务目标\n${String(goal).slice(0, 1200)}` : "",
    digest ? `## 对话摘要\n${digest}` : "## 对话摘要\n（暂无）",
    Array.isArray(artifacts) && artifacts.length ? `## 产物/写入情况\n${artifacts.map((item) => `- ${String(item).slice(0, 300)}`).join("\n")}` : "",
    Array.isArray(prevAdvice) && prevAdvice.length ? `## 上次建议与跟进\n${prevAdvice.map((item) => `- ${String(item).slice(0, 400)}`).join("\n")}` : "",
    "请按要求输出 JSON。",
  ].filter(Boolean);
  return { system, prompt: parts.join("\n\n"), omitted };
}

/** 解析顾问返回文本（纯函数）：容错 JSON 代码块；解析失败按普通建议处理（verdict=ok）。 */
export function parseAdvisorResponse(text = "") {
  const raw = String(text || "").trim();
  if (!raw) return { verdict: "ok", summary: "", advice: "" };
  let candidate = raw;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidate = fenced[1].trim();
  else {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) candidate = raw.slice(start, end + 1);
  }
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const verdict = String(parsed.verdict || "").toLowerCase() === "revise" ? "revise" : "ok";
      const advice = String(parsed.advice || "").trim().slice(0, ADVISOR_MAX_ADVICE_CHARS);
      const summary = String(parsed.summary || "").trim().slice(0, 240);
      return { verdict, summary, advice };
    }
  } catch { /* 非 JSON：按普通建议处理 */ }
  return { verdict: "ok", summary: "", advice: raw.slice(0, ADVISOR_MAX_ADVICE_CHARS) };
}

/** 事件用摘要：只保留短摘要，不落建议全文。 */
export function summarizeAdvice(advice = "", max = 120) {
  const text = String(advice || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 注入给主模型的瞬时建议文本（不落长期消息）。 */
export function formatAdvisorAdvice(advice = "", node = "") {
  const label = { pre_write: "写入前", stuck: "连续失败", final: "终稿前" }[node] || "审阅";
  return `[顾问建议·${label}·仅供参考] ${String(advice || "").trim()}\n（建议只作参考，请自行判断是否采纳；最终仍由主模型交付。）`;
}

/**
 * 创建顾问内部扩展工厂（挂 tool_call / tool_result / agent_before_settle）。
 * 仅主会话注册；子会话 childLoader 为 noExtensions 不注册。
 */
export function createAdvisorExtension({
  getEntry,
  getState,
  isEnabled = () => false,
  getModelKey = () => "",
  resolveModel = () => null,
  completeText = null,
  recordUsage = () => {},
  emitEvent = () => {},
  buildContext = () => ({ goal: "", transcriptDigest: "", artifacts: [] }),
  now = () => Date.now(),
} = {}) {
  const stateOf = () => {
    const entry = getEntry?.();
    if (typeof getState === "function") return getState(entry) || entry?.advisorState || null;
    return entry?.advisorState || null;
  };
  const active = () => {
    try { return Boolean(isEnabled()) && Boolean(String(getModelKey() || "").trim()); } catch { return false; }
  };
  const consult = async ({ node, trigger = "", signal = undefined } = {}) => {
    const entry = getEntry?.();
    const state = stateOf();
    const modelKey = String(getModelKey() || "").trim();
    const gate = shouldConsultAdvisor({ node, enabled: active(), modelKey, state });
    if (!gate.ok) return null;
    const model = typeof resolveModel === "function" ? resolveModel(modelKey) : null;
    state.consulted[node] = true;
    if (!model) {
      emitEvent("advisor_failed", {
        node,
        code: "ADVISOR_MODEL_MISSING",
        message: `顾问模型不可用：${modelKey}`,
        elapsedMs: 0,
        runId: entry?.activeRunId || null,
      });
      return null;
    }
    state.count = Number(state.count || 0) + 1;
    const runId = entry?.activeRunId || null;
    emitEvent("advisor_started", { node, model: modelKey, attempt: state.count, runId });
    const startedAt = now();
    try {
      const context = buildContext(node, trigger) || {};
      const messages = buildAdvisorMessages({
        node,
        trigger,
        goal: context.goal || "",
        transcriptDigest: context.transcriptDigest || "",
        artifacts: Array.isArray(context.artifacts) ? context.artifacts : [],
        prevAdvice: state.prevAdvice ? [state.prevAdvice] : [],
      });
      if (typeof completeText !== "function") throw Object.assign(new Error("completeText 不可用"), { code: "ADVISOR_UNAVAILABLE" });
      const result = await completeText({
        model,
        system: messages.system,
        prompt: messages.prompt,
        timeoutMs: ADVISOR_TIMEOUT_MS,
        maxTokens: ADVISOR_MAX_TOKENS,
        ...(signal ? { signal } : {}),
      });
      const parsed = parseAdvisorResponse(result?.text || "");
      const elapsedMs = Math.max(0, now() - startedAt);
      emitEvent("advisor_advice", {
        node,
        model: modelKey,
        summary: summarizeAdvice(parsed.advice || parsed.summary),
        length: String(parsed.advice || "").length,
        verdict: parsed.verdict,
        elapsedMs,
        runId,
      });
      try {
        recordUsage({
          runId,
          turnId: entry?.turnCount ?? null,
          actorKind: "advisor",
          actorId: "advisor",
          provider: model?.provider || null,
          model: model?.id || null,
          querySource: "advisor_review",
          usage: result?.response?.usage || null,
          cost: result?.response?.usage?.cost ?? null,
          durationMs: elapsedMs,
        });
      } catch {}
      if (parsed.advice) state.prevAdvice = parsed.advice;
      return parsed;
    } catch (error) {
      emitEvent("advisor_failed", {
        node,
        code: String(error?.code || "ADVISOR_FAILED"),
        message: String(error?.message || error).slice(0, 200),
        elapsedMs: Math.max(0, now() - startedAt),
        runId,
      });
      return null;
    }
  };

  const appendAdvice = (event, adviceText) => {
    if (!adviceText) return undefined;
    const content = Array.isArray(event?.content) ? [...event.content] : [];
    content.push({ type: "text", text: `\n${adviceText}` });
    return {
      content,
      ...(event?.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  };

  return (pi) => {
    pi.on("tool_call", async (event, ctx) => {
      try {
        if (!active()) return undefined;
        const state = stateOf();
        if (!state) return undefined;
        const toolName = String(event?.toolName || "");
        if (!isMutatingAdvisorTool(toolName)) return undefined;
        const parsed = await consult({ node: "pre_write", trigger: toolName, signal: ctx?.signal });
        if (parsed?.advice) state.pendingAdvice = formatAdvisorAdvice(parsed.advice, "pre_write");
      } catch {}
      return undefined;
    });

    pi.on("tool_result", async (event, ctx) => {
      try {
        const state = stateOf();
        if (!state) return undefined;
        const toolName = String(event?.toolName || "");
        const mutating = isMutatingAdvisorTool(toolName);
        let adviceText = "";
        if (state.pendingAdvice) {
          adviceText = state.pendingAdvice;
          state.pendingAdvice = "";
        }
        if (active()) {
          if (event?.isError === true) {
            state.failureStreak = Number(state.failureStreak || 0) + 1;
            if (state.failureStreak >= FAILURE_LIMIT) {
              const parsed = await consult({ node: "stuck", trigger: toolName, signal: ctx?.signal });
              if (parsed?.advice) adviceText = [adviceText, formatAdvisorAdvice(parsed.advice, "stuck")].filter(Boolean).join("\n\n");
            }
          } else {
            state.failureStreak = 0;
            if (mutating) state.mutated = true;
          }
        }
        return appendAdvice(event, adviceText);
      } catch {
        return undefined;
      }
    });

    pi.on("agent_before_settle", async (event, ctx) => {
      try {
        if (!active()) return undefined;
        const entry = getEntry?.();
        const state = stateOf();
        if (!state) return undefined;
        const worked = state.mutated || Number(entry?.runToolCount || 0) > 0 || Number(entry?.runSubstantiveToolCount || 0) > 0;
        if (!worked) return undefined;
        const parsed = await consult({ node: "final", trigger: "final", signal: ctx?.signal });
        if (parsed?.verdict === "revise" && parsed.advice && !state.revised) {
          state.revised = true;
          return {
            entries: [
              ...(Array.isArray(event?.entries) ? event.entries : []),
              {
                type: "custom_message",
                customType: "advisor_advice",
                content: formatAdvisorAdvice(parsed.advice, "final"),
                display: false,
              },
            ],
            continue: true,
          };
        }
      } catch {}
      return undefined;
    });
  };
}
