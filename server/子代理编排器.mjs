/**
 * 子代理编排器（P1-C / P2-B，方案 §3.2–§3.6）
 *
 * 设计原则（方案 §2.3）：
 *   - 编排用代码，不用模型自治：角色解析、并发 fan-out、对抗式核验的回环判定
 *     全部由本模块的确定性逻辑驱动；Worker/Verifier 才是模型会话（由调用方注入执行器）。
 *   - 事件是唯一事实来源：roster 通过 subagent_planned/started/result/verified/closed
 *     持久化（注册表 persist:true），跨会话可回放。
 *   - SubagentProvider seam：本模块只依赖注入的 runTask/runVerifier 执行器接口
 *     （当前实现是 agent.mjs 里的 Pi 子会话；未来可换独立进程/外部 Agent）。
 *
 * 本模块不 import Pi SDK，纯逻辑可单测。
 */

/** 子代理并发上限（§3.3：独立 limiter，默认 2–3，避免抢占主会话）。 */
export const SUBAGENT_CONCURRENCY = 2;
/** 单次派发的子任务上限。 */
export const SUBAGENT_MAX_TASKS = 4;
/** revise 回环上限（§3.6 P2-B：最多 1 轮）。 */
export const SUBAGENT_REVISE_ROUNDS = 1;

/**
 * 角色定义表（§3.5 能力矩阵）：角色决定工具白名单、读写分级与超时分级。
 * scout/reviewer/planner/verifier 只读；worker 仅在父会话具备写工具（Work 模式）时生效。
 */
/**
 * 角色超时（计划 2026-11-19-001 批次 C；2026-12-15-005 改为「默认不限」）。
 *
 * 背景：此前子代理超时写死在角色表里（scout 60s / reviewer 120s / worker 180s），
 * 正常的资料阅读与审阅经常被 60 秒掐断，只能回主对话重做。2026-12-15 用户明确要求
 * 「时间不要限制」：角色默认值改为 0（不设硬上限），改用停滞看门狗兜底。
 *
 * 覆盖顺序（仅显式配置才产生硬超时）：
 *   OAW_SUBAGENT_TIMEOUT_MS_<ROLE>    单角色覆盖（role 大写，如 _SCOUT / _PIPELINE_WRITER）
 *   OAW_SUBAGENT_TIMEOUT_MS           所有角色统一值
 *   OAW_SUBAGENT_STALL_MS             停滞阈值（见 resolveSubagentStallMs）
 * 0 表示不限；负数/非法值忽略；大于 0 时夹取 60s~120min。
 */
const SUBAGENT_TIMEOUT_MIN_MS = 60 * 1000;
const SUBAGENT_TIMEOUT_MAX_MS = 120 * 60 * 1000;

export function resolveRoleTimeoutMs(role = "scout", env = process.env) {
  const key = String(role || "scout").trim().toLowerCase();
  const spec = SUBAGENT_ROLES[key] || SUBAGENT_ROLES.scout;
  const fallback = Number(spec?.timeoutMs) > 0 ? Number(spec.timeoutMs) : 0;
  const parse = (value) => {
    const raw = String(value ?? "").trim();
    if (!raw) return null;
    const num = Number.parseInt(raw, 10);
    if (!Number.isFinite(num)) return null;
    if (num <= 0) return 0;
    return Math.min(SUBAGENT_TIMEOUT_MAX_MS, Math.max(SUBAGENT_TIMEOUT_MIN_MS, num));
  };
  const specific = parse(env[`OAW_SUBAGENT_TIMEOUT_MS_${key.toUpperCase()}`]);
  if (specific !== null) return specific;
  const global = parse(env.OAW_SUBAGENT_TIMEOUT_MS);
  if (global !== null) return global;
  return fallback === 0 ? 0 : Math.min(SUBAGENT_TIMEOUT_MAX_MS, Math.max(SUBAGENT_TIMEOUT_MIN_MS, fallback));
}

/** 停滞看门狗默认阈值：连续 10 分钟没有任何新事件才判定卡死。 */
export const SUBAGENT_STALL_TIMEOUT_MS = 10 * 60 * 1000;
const SUBAGENT_STALL_MIN_MS = 60 * 1000;
const SUBAGENT_STALL_MAX_MS = 60 * 60 * 1000;

export function resolveSubagentStallMs(env = process.env, { fallback = SUBAGENT_STALL_TIMEOUT_MS } = {}) {
  const raw = String(env?.OAW_SUBAGENT_STALL_MS ?? "").trim();
  if (!raw) return fallback;
  const num = Number.parseInt(raw, 10);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(SUBAGENT_STALL_MAX_MS, Math.max(SUBAGENT_STALL_MIN_MS, num));
}

/**
 * 一次子代理执行的预算策略：显式超时优先；否则取角色默认（默认 0 = 不限）。
 * runner 只消费这个结果，不再自己解释 timeoutMs 语义。
 * @returns {{hardTimeoutMs:number, stallMs:number}}
 */
export function resolveSubagentRunPolicy({ explicitTimeoutMs = 0, role = "scout", env = process.env } = {}) {
  const explicit = Number(explicitTimeoutMs);
  const hardTimeoutMs = Number.isFinite(explicit) && explicit > 0
    ? Math.min(SUBAGENT_TIMEOUT_MAX_MS, Math.max(SUBAGENT_TIMEOUT_MIN_MS, explicit))
    : resolveRoleTimeoutMs(role, env);
  return { hardTimeoutMs, stallMs: resolveSubagentStallMs(env) };
}

/**
 * 活动看门狗：连续 stallMs 没有 touch() 就触发一次 onStall。
 * timer/now 依赖注入，便于 Node 单测直接模拟时间；只触发一次，stop() 后不再触发。
 * @param {{stallMs?:number, onStall?:Function, now?:Function, setTimer?:Function, clearTimer?:Function, intervalMs?:number}} [options]
 */
export function createActivityWatchdog({
  stallMs = SUBAGENT_STALL_TIMEOUT_MS,
  onStall = () => {},
  now = () => Date.now(),
  setTimer = (fn, ms) => setInterval(fn, ms),
  clearTimer = (id) => clearInterval(id),
  intervalMs = 15 * 1000,
} = {}) {
  const limit = Math.max(1000, Number(stallMs) || SUBAGENT_STALL_TIMEOUT_MS);
  let lastActivityAt = now();
  let timer = null;
  let stopped = false;
  const idleMs = () => Math.max(0, now() - lastActivityAt);
  const check = () => {
    if (stopped) return;
    if (idleMs() < limit) return;
    stopped = true;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    try { onStall({ idleMs: idleMs(), stallMs: limit }); } catch {}
  };
  const touch = () => {
    if (stopped) return false;
    lastActivityAt = now();
    return true;
  };
  const start = () => {
    if (stopped || timer !== null) return false;
    timer = setTimer(check, Math.max(1000, Math.min(Number(intervalMs) || limit, limit)));
    return true;
  };
  const stop = () => {
    stopped = true;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };
  return { start, touch, stop, check, idleMs, get stopped() { return stopped; } };
}

/**
 * 子代理输出纪律（计划 2026-11-24-001 F）。
 *
 * 只加两句，都是"少制造垃圾"和"别编造"，不涉及工具白名单：
 *   - 不写报告文件：父代理读子代理的**文本回复**，不读它写的文件；子代理写 .md 报告
 *     只会把中间产物丢进用户工作区（实测反馈过）。用户明确要的交付物（docx/xlsx/pptx）不受限。
 *   - 不编造未返回的结果：子代理常被并行派发，"还没回来"必须说"还在跑"。
 *
 * 刻意**不加**"每次 bash 之间 cwd 会重置，只用绝对路径"——
 * worker 持有 officecli，而 officecli 硬规则是"必须工作区相对路径，绝对路径被拒绝"
 * （agent.mjs 的 STRICT RULES），加了会让 worker 稳定报错。
 */
export const SUBAGENT_OUTPUT_DISCIPLINE = Object.freeze({
  common: "不要编造或预测尚未返回的结果；结果没到就说\"还在跑\"。",
  noReportFile: "结论直接作为最终回复返回；不要写 report/summary/findings/analysis 类的 .md 文件（父代理读你的文本，不读你写的文件）。用户明确要的交付物（docx/xlsx/pptx/画布）不受此限。",
});
export const SUBAGENT_ROLES = Object.freeze({
  scout: { label: "资料探索", readOnly: true, tools: ["read", "grep", "find", "ls"], timeoutMs: 0, prompt: "资料探索者，优先寻找证据并归纳要点。" },
  reviewer: { label: "审阅", readOnly: true, tools: ["read", "grep", "find", "ls"], timeoutMs: 0, prompt: "审阅者，逐条给出证据与问题，不做推测。" },
  planner: { label: "方案拆解", readOnly: true, tools: ["read", "grep", "find", "ls"], timeoutMs: 0, prompt: "方案拆解者，输出简短、可执行的步骤。" },
  verifier: { label: "独立核验", readOnly: true, tools: ["read", "grep", "find", "ls"], timeoutMs: 0, prompt: "独立核验者，对抗式检查结论是否成立、证据是否充分，给出 pass/revise/fail 判定。" },
  worker: { label: "执行", readOnly: false, tools: ["read", "grep", "find", "ls", "write", "edit", "officecli"], timeoutMs: 0, prompt: "执行者，按子任务产出结果（写操作需审批）；完成后给出简明交付说明。" + SUBAGENT_OUTPUT_DISCIPLINE.noReportFile },
  // 编辑流水线的内部只读角色（不暴露给 run_subagent 的 role 枚举）。
  // 此前 Planner/Writer 都借用 planner 角色，Writer 会继承「输出简短、可执行的步骤」
  // 的规划者人设，整篇正文容易被写短或中途收束，最终 JSON 不可解析。
  pipeline_planner: { label: "规划结构", readOnly: true, tools: ["read", "grep", "find", "ls"], timeoutMs: 0, prompt: "文档结构规划者：输出完整、层级清晰、可被 JSON 解析的章节大纲。" },
  pipeline_writer: { label: "撰写正文", readOnly: true, tools: ["read", "grep", "find", "ls"], timeoutMs: 0, prompt: "文档撰写者：严格按给定大纲一次性写出完整正文，只输出可解析的 JSON；不要省略章节，不要输出元话语或省略号。" },
});

/**
 * 角色解析：请求角色不在定义表内 → scout；worker 需要父会话可写（Work 模式），
 * 否则降级 scout，避免 Chat/Review 被越权写入。
 */
export function resolveRole(requestedRole, { canWrite = false } = {}) {
  const requested = String(requestedRole || "scout");
  let role = SUBAGENT_ROLES[requested] ? requested : "scout";
  if (role === "worker" && !canWrite) role = "scout";
  return role;
}

/** childId 生成：稳定、可从 parentToolCallId 追溯。 */
export function childIdFor(toolKey, index, multiple) {
  const key = String(toolKey || Math.random().toString(36).slice(2)).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  return `subagent_${key}${multiple ? `_${index + 1}` : ""}`;
}

/**
 * 委派幂等缓存（opt-in，默认关）。
 *
 * 背景：Pi 的 provider/retry 流可能重放同一个 tool call（同一个 toolCallId 再来一次）。
 * run_subagent 每次都会创建真实子会话，重放会重复派发、重复计费，因此需要一个
 * 「同一 key 只执行一次」的收敛点：命中在途调用时共享同一个 promise，命中已结算调用
 * 时直接复用结果；失败不缓存，允许后续重放重新执行。
 *
 * 纯逻辑（无 Pi / 无 IO），可独立单测。
 *
 * @param {{ttlMs?: number, max?: number, now?: () => number}} [options]
 * @returns {{ run: Function, has: Function, size: Function, clear: Function }}
 */
export function createDelegationIdempotencyCache({ ttlMs = 10 * 60 * 1000, max = 200, now = () => Date.now() } = {}) {
  const maxSize = Math.max(1, Math.floor(Number(max) || 1));
  const store = new Map(); // key -> { promise, at }
  const prune = () => {
    const current = now();
    for (const [key, entry] of store) {
      if (current - entry.at > ttlMs) store.delete(key);
    }
    while (store.size > maxSize) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  };
  return {
    /** 同一 key 只执行一次；返回 { deduped, promise }（deduped=true 表示复用了已有调用）。 */
    run(key, fn) {
      prune();
      const hit = store.get(key);
      if (hit) return { deduped: true, promise: hit.promise };
      const promise = Promise.resolve().then(fn);
      store.set(key, { promise, at: now() });
      promise.catch(() => {
        const current = store.get(key);
        if (current && current.promise === promise) store.delete(key);
      });
      prune(); // 插入后再收紧上限（新插入项位于末尾，不会被当作最旧项清掉）
      return { deduped: false, promise };
    },
    has(key) { return store.has(key); },
    size() { return store.size; },
    clear() { store.clear(); },
  };
}

/**
 * 确定性解析 verifier 的判定：
 *  - 「判定：pass|revise|fail」（推荐格式，提示词里要求最后一行输出）；
 *  - 或 JSON {"verdict": "..."}；
 *  - 解析不到时按 pass 处理（fail-safe：不因格式问题触发无限回环；回环另有 1 轮上限）。
 * @returns {{verdict: "pass"|"revise"|"fail", checklist: Array<{item:string,ok:boolean}>, notes: string}}
 */
export function parseVerdict(text) {
  const source = String(text || "");
  let verdict = "pass";
  const explicit = source.match(/判定[：:]\s*["']?(pass|revise|fail|通过|需修订|不通过)["']?/i);
  if (explicit) {
    const raw = explicit[1].toLowerCase();
    verdict = raw === "pass" || raw === "通过" ? "pass" : raw === "revise" || raw === "需修订" ? "revise" : "fail";
  } else {
    const jsonMatch = source.match(/\{[\s\S]*?"verdict"[\s\S]*?\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        const raw = String(parsed.verdict || "").toLowerCase();
        if (["pass", "revise", "fail"].includes(raw)) verdict = raw;
      } catch {}
    }
  }
  // 检查清单："- 检查项：通过/缺失/未通过" 或 "- 检查项（ok/missing）"
  const checklist = [];
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^\s*[-*]\s*(.+?)[：:]\s*(通过|ok|✅|缺失|未通过|fail|missing|❌)?\s*$/i);
    if (match && match[1] && !/^(判定|verdict)/i.test(match[1])) {
      const flag = String(match[2] || "").toLowerCase();
      checklist.push({ item: match[1].trim().slice(0, 300), ok: !(flag === "缺失" || flag === "未通过" || flag === "fail" || flag === "missing" || flag === "❌") });
    }
  }
  return { verdict, checklist: checklist.slice(0, 40), notes: source.slice(0, 1200) };
}

/** 构造 verifier 子任务输入：对抗式核查 worker 输出，要求最后一行输出判定。 */
export function buildVerifierTask({ task, output }) {
  return [
    "你是对抗式核验者。请独立核查下面这个子任务的执行结论是否成立：",
    `【子任务】${task}`,
    `【执行结论】${String(output || "").slice(0, 6000)}`,
    "要求：",
    "1. 只依据可读取的文件与证据判断，不臆测；逐条列出检查项与结论（格式：- 检查项：通过 或 - 检查项：缺失）。",
    "2. 结论成立且证据充分 → 修订建议可为空；证据不足或结论与文件不符 → 给出需要修订的具体点。",
    `3. 最后一行必须输出判定，格式严格为：判定：pass 或 判定：revise 或 判定：fail。`,
  ].join("\n");
}

/**
 * 工具结果 content 构造（2026-12-07 真实 Run 回归）。
 * Pi 只把 `content` 数组交给模型；若工具返回编排对象而缺 content，落库的
 * toolResult 会是 []，模型看到“空返回”。这里保证永远返回非空 text 内容。
 */
export function buildSubagentToolContent(orchestration) {
  return [{ type: "text", text: String(orchestration?.text || "（子代理没有返回结果）") }];
}

/** 汇总预算（UTF-8 字节）：默认控制在 16KB 工具外置阈值以内，保证紧凑索引不被外置截断。 */
export const SUBAGENT_SUMMARY_BUDGET = 12 * 1024;
/** resultOf 单页最大字节：留出足够余量，确保默认 16KB 外置阈值不会截断单页内容。 */
export const SUBAGENT_RESULT_PAGE_MAX_BYTES = 14 * 1024;
export const SUBAGENT_RESULT_PAGE_DEFAULT_LIMIT = 4000;
const SUBAGENT_RESULT_HINT = "结果正文如需逐字全文，请按 childId 调用 run_subagent({ resultOf: \"<childId>\", offset: 0, limit: 4000 }) 分页取回；每次响应附 nextOffset/hasMore 续读信息。";

const VERDICT_LABELS = Object.freeze({
  pass: "通过",
  revise: "需修订",
  fail: "不通过",
  unverified: "未核验（核验异常）",
});

function isFailedChild(child) {
  return child?.isError === true || child?.status === "failed";
}

function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ""), "utf8");
}

function formatChildMetadata(child) {
  const parts = [];
  if (child?.childId) parts.push(`childId=${child.childId}`);
  const status = child?.status || (isFailedChild(child) ? "failed" : "completed");
  parts.push(`状态=${status}`);
  const verdict = child?.verify?.verdict;
  if (verdict) parts.push(`核验=${VERDICT_LABELS[verdict] || verdict}`);
  const raw = String(child?.text || "");
  parts.push(`字符数=${Array.from(raw).length}`);
  parts.push(`字节数=${utf8Bytes(raw)}`);
  return `（${parts.join("；")}）`;
}

/**
 * 汇总多个子代理结果为父会话可见文本（Leader 由代码担任的"汇总"职责）。
 *
 * 批次四 v2 F-V-3：
 *   - 输出紧凑索引（childId/状态/核验/字符数/字节数）与成功/失败统计；
 *   - 小结果直接内联正文；正文总字节超过预算（如 4×6000 汉字）时只保留完整索引，
 *     逐字正文由 resultOf 分页按需取回，确保默认 16KB toolResult 外置开启时不丢 childId/状态。
 */
export function summarizeResults(results, { roleLabel = "子代理", maxBytes = SUBAGENT_SUMMARY_BUDGET } = {}) {
  const children = (Array.isArray(results) ? results : []).filter(Boolean);
  if (!children.length) return "（子代理没有返回结果）";
  const total = children.length;
  const failedCount = children.filter(isFailedChild).length;
  const successCount = total - failedCount;
  const budget = Math.max(512, Number(maxBytes) || SUBAGENT_SUMMARY_BUDGET);
  const header = `【${roleLabel}汇总】成功 ${successCount}/${total}，失败 ${failedCount}/${total}`;
  const parts = children.map((child, index) => {
    const head = total > 1 ? `### 子任务 ${index + 1}` : "";
    const meta = formatChildMetadata(child);
    const rawText = String(child.text || "");
    const body = rawText || "（无结果）";
    const verdictKey = child.verify?.verdict;
    const verdict = verdictKey && verdictKey !== "pass"
      ? `\n（核验结论：${VERDICT_LABELS[verdictKey] || verdictKey}${child.verify?.notes ? `；${String(child.verify.notes).replace(/\s+/g, " ").slice(0, 200)}` : ""}）`
      : "";
    return { head, meta, body, verdict };
  });
  const fullText = `${header}\n\n${parts.map((part) => [part.head, part.meta, part.body, part.verdict].filter(Boolean).join("\n").trim()).join("\n\n")}`;
  if (utf8Bytes(fullText) <= budget) return fullText;
  const indexLines = parts.map((part) => [part.head, part.meta].filter(Boolean).join("\n"));
  return `${header}\n\n${indexLines.join("\n")}\n\n${SUBAGENT_RESULT_HINT}`;
}

/**
 * 按 UTF-8 字节安全分页返回单份子代理完整结果（按 Unicode 码点切分，不拆多字节字符/代理对）。
 * offset 以 Unicode 码点计（默认 0），limit 为单页最多返回码点数（默认 4000，仍受 maxBytes 约束）。
 */
export function paginateSubagentResult(result = {}, { offset = 0, limit = SUBAGENT_RESULT_PAGE_DEFAULT_LIMIT, maxBytes = SUBAGENT_RESULT_PAGE_MAX_BYTES } = {}) {
  const text = typeof result === "string" ? result : String(result?.text || "");
  const childId = typeof result === "string" ? "" : String(result?.childId || "");
  const codePoints = Array.from(text);
  const totalCharacters = codePoints.length;
  const totalBytes = utf8Bytes(text);
  const pageMaxBytes = Math.max(1024, Number(maxBytes) || SUBAGENT_RESULT_PAGE_MAX_BYTES);
  const requestedOffset = Number(offset);
  const start = Number.isFinite(requestedOffset) ? Math.min(totalCharacters, Math.max(0, Math.floor(requestedOffset))) : 0;
  const requestedLimit = Number(limit);
  const charLimit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.floor(requestedLimit) : SUBAGENT_RESULT_PAGE_DEFAULT_LIMIT;
  // 预留 header/footer 字节，剩余为正文预算；UTF-8 安全累加。
  const bodyBudgetBytes = Math.max(128, pageMaxBytes - 1024);
  let end = start;
  let returnedBytes = 0;
  while (end < totalCharacters && (end - start) < charLimit) {
    const ch = codePoints[end];
    const chBytes = utf8Bytes(ch);
    if (returnedBytes + chBytes > bodyBudgetBytes && end > start) break;
    returnedBytes += chBytes;
    end += 1;
  }
  let startByte = 0;
  for (let i = 0; i < start; i += 1) startByte += utf8Bytes(codePoints[i]);
  let endByte = startByte;
  for (let i = start; i < end; i += 1) endByte += utf8Bytes(codePoints[i]);
  const body = codePoints.slice(start, end).join("");
  const displayId = childId || "(unknown)";
  const hasMore = end < totalCharacters;
  const nextOffset = hasMore ? end : null;
  const rangeStart = totalCharacters === 0 ? 0 : start + 1;
  const header = `【子代理完整结果｜childId=${displayId}｜字符 ${rangeStart}-${end}/${totalCharacters}（UTF-8 字节 ${startByte}-${endByte}/${totalBytes}）】`;
  const footer = hasMore
    ? `\n\n[续读信息] 本页未取完（已返回 ${end - start} 字符，${returnedBytes} 字节）；请继续调用 run_subagent({ resultOf: ${JSON.stringify(childId || "childId")}, offset: ${nextOffset}, limit: ${charLimit} }) 读取下一页。`
    : `\n\n[已取完] 该子代理结果已完整返回（共 ${totalCharacters} 字符，${totalBytes} 字节）。`;
  const pageText = `${header}\n${body}${footer}`;
  return {
    text: pageText,
    body,
    childId,
    offset: start,
    offsetRequested: Number.isFinite(requestedOffset) ? Math.floor(requestedOffset) : 0,
    nextOffset,
    hasMore,
    full: !hasMore,
    returnedCharacters: end - start,
    characters: totalCharacters,
    returnedBytes,
    totalBytes,
    limit: charLimit,
  };
}

/** 子代理完整结果按 childId 建索引（供 run_subagent({ resultOf }) 按需完整取回）。 */
export function buildSubagentResultIndex(results = []) {
  const index = new Map();
  for (const result of Array.isArray(results) ? results : []) {
    const id = String(result?.childId || "").trim();
    if (!id) continue;
    index.set(id, result);
    index.set(id.toLowerCase(), result);
  }
  return index;
}

export function findSubagentResult(store, ref = "") {
  const key = String(ref || "").trim();
  if (!key) return null;
  if (store && typeof store.get === "function") {
    return store.get(key) || store.get(key.toLowerCase()) || null;
  }
  return null;
}

/**
 * 确定性编排：计划（planned）→ 并发执行 → 结果（result）→
 * 可选对抗式核验（verified）→ revise 回环（≤1 轮）→ 关账（closed）。
 *
 * @param {object} input
 * @param {string[]} input.tasks 子任务列表（已裁剪到 SUBAGENT_MAX_TASKS）
 * @param {string} input.role 已解析角色
 * @param {object} input.roleSpec SUBAGENT_ROLES[role]
 * @param {string} input.toolKey 父工具调用的稳定 key
 * @param {string|null} input.parentToolCallId 父会话 run_subagent 的 toolCallId
 * @param {boolean} input.verify 是否对 worker 结果做对抗式核验
 * @param {(type: string, data: object) => void} input.emit 事件发出（writeEvent）
 * @param {(task: string, ctx: {index:number, childId:string, suffix:string}) => Promise<{text:string, isError:boolean, childId:string, model?:string|null}>} input.runTask
 *        子任务执行器（Pi 子会话 seam；负责任何角色）
 * @param {AbortSignal} [input.signal]
 * @param {number} [input.concurrency]
 * @returns {Promise<{results: Array, text: string, isError: boolean}>}
 */
export async function orchestrateSubagents({
  tasks = [],
  role = "scout",
  roleSpec = SUBAGENT_ROLES.scout,
  toolKey,
  parentToolCallId = null,
  verify = false,
  emit = () => {},
  runTask,
  signal = null,
  concurrency = SUBAGENT_CONCURRENCY,
}) {
  const list = tasks.map((task) => String(task || "").trim()).filter(Boolean).slice(0, SUBAGENT_MAX_TASKS);
  if (!list.length) throw new Error("orchestrateSubagents 需要至少一个非空子任务");
  const multiple = list.length > 1;

  // ---- roster 计划：每个子任务先发 planned（持久化，前端按 planned 状态渲染）----
  const roster = list.map((task, index) => {
    const childId = childIdFor(toolKey, index, multiple);
    const entry = { childId, index, task, status: "planned", result: null, verify: null, rounds: 0 };
    const policy = resolveSubagentRunPolicy({ role });
    emit("subagent_planned", {
      childId,
      parentToolCallId,
      role,
      task,
      tools: [...roleSpec.tools],
      readOnly: roleSpec.readOnly,
      budget: { timeoutMs: policy.hardTimeoutMs, stallTimeoutMs: policy.stallMs },
      position: index,
      total: list.length,
    });
    return entry;
  });

  const runChild = async (entry, { suffix = "", promptSuffix = "" } = {}) => {
    const startedAt = Date.now();
    emit("subagent_started", { childId: entry.childId, parentToolCallId, role, status: "running" });
    const outcome = await runTask(entry.task, {
      index: entry.index,
      childId: entry.childId,
      suffix: entry.suffix || suffix,
      promptSuffix,
    });
    entry.rounds += 1;
    entry.result = {
      text: outcome?.text || "",
      isError: outcome?.isError === true,
      model: outcome?.model ?? null,
      durationMs: Date.now() - startedAt,
      promptSuffix,
    };
    emit("subagent_result", {
      childId: entry.childId,
      parentToolCallId,
      role,
      task: entry.task,
      status: entry.result.isError ? "failed" : "completed",
      // 批次四 F-V-3：完整保存子代理成果（此前 slice(0,9000) 会在持久化事件里静默丢尾段）。
      output: entry.result.text,
      outputChars: entry.result.text.length,
      toolStats: { rounds: entry.rounds, durationMs: entry.result.durationMs },
      isError: entry.result.isError,
    });
    return entry.result;
  };

  const verifyChild = async (entry) => {
    // verifier 也是模型会话（只读）；回环判定由本编排器（代码）做出。
    const verifierTask = buildVerifierTask({ task: entry.task, output: entry.result?.text || "" });
    emit("subagent_progress", { childId: entry.childId, parentToolCallId, role, phase: "对抗式核验中", activity: "核验执行结论" });
    const verifierChildId = `${entry.childId}_v${entry.rounds}`;
    let outcome = null;
    let thrown = null;
    try {
      outcome = await runTask(verifierTask, {
        index: entry.index,
        childId: verifierChildId,
        suffix: `_v${entry.rounds}`,
        roleOverride: "verifier",
      });
    } catch (error) {
      thrown = error;
    }
    if (thrown) {
      const reason = String(thrown?.message || thrown).slice(0, 600);
      entry.verify = {
        verdict: "unverified",
        checklist: [],
        notes: `核验子代理执行异常：${reason}`,
        verifierChildId,
        isError: true,
        error: reason,
      };
      emit("subagent_verified", {
        childId: entry.childId,
        parentToolCallId,
        role,
        verdict: "unverified",
        checklist: [],
        notes: entry.verify.notes,
        verifierChildId,
      });
      return entry.verify;
    }
    const parsed = parseVerdict(outcome?.text || "");
    const verifierError = outcome?.isError === true;
    entry.verify = {
      ...parsed,
      verdict: verifierError ? "unverified" : parsed.verdict,
      verifierChildId,
      isError: verifierError,
    };
    emit("subagent_verified", {
      childId: entry.childId,
      parentToolCallId,
      role,
      // 批次四 F-V-3：核验异常/失败改为 unverified，不再伪造成 pass 吞掉。
      verdict: entry.verify.verdict,
      checklist: entry.verify.checklist,
      notes: verifierError ? "核验子代理执行失败，结论标记为未核验（worker 结果已保留）" : entry.verify.notes,
      verifierChildId,
    });
    return entry.verify;
  };

  // ---- 受限并发 fan-out（§3.3：独立并发，默认 2）----
  const runWithVerify = async (entry) => {
    entry.status = "running";
    await runChild(entry);
    // 对抗式核验 + revise 回环（§3.6 P2-B：最多 SUBAGENT_REVISE_ROUNDS 轮）
    // 核验只对 worker 任务生效（verifier 与执行者构成对抗关系）
    if (verify && !entry.result.isError && role === "worker") {
      for (let round = 0; round <= SUBAGENT_REVISE_ROUNDS; round += 1) {
        const verdict = await verifyChild(entry);
        if (verdict.verdict !== "revise") break;
        if (round >= SUBAGENT_REVISE_ROUNDS) break;
        // revise → 把核验意见并回任务重跑一次（回环上限由 for 循环控制）
        entry.task = `${entry.task}\n\n【核验反馈（请修订后重新交付）】\n${(verdict.notes || "").slice(0, 1200)}`;
        emit("subagent_progress", { childId: entry.childId, parentToolCallId, role, phase: "按核验意见修订中", activity: "revise 回环" });
        await runChild(entry);
      }
    }
    const finalStatus = entry.result.isError ? "failed" : "completed";
    entry.status = finalStatus;
    emit("subagent_closed", {
      childId: entry.childId,
      parentToolCallId,
      role,
      finalStatus,
      verdict: entry.verify?.verdict || null,
      rounds: entry.rounds,
    });
    return entry;
  };

  const queue = [...roster];
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), queue.length) }, async () => {
    while (queue.length) {
      const entry = queue.shift();
      if (signal?.aborted) {
        entry.status = "cancelled";
        emit("subagent_closed", { childId: entry.childId, parentToolCallId, role, finalStatus: "cancelled" });
        continue;
      }
      try {
        await runWithVerify(entry);
      } catch (error) {
        entry.status = "failed";
        emit("subagent_closed", { childId: entry.childId, parentToolCallId, role, finalStatus: "failed", error: String(error?.message || error).slice(0, 600) });
      }
    }
  }));

  const results = roster.map((entry) => ({
    childId: entry.childId,
    task: entry.task,
    text: entry.result?.text || "",
    isError: entry.result?.isError ?? true,
    verify: entry.verify,
    status: entry.status,
  }));
  const text = summarizeResults(results);
  const failedCount = results.filter((result) => result.isError || result.status === "failed").length;
  return {
    results,
    text,
    // 批次四 F-V-3：部分失败不再被 every(isError) 吞成全成功；结构化摘要同时给出成功/失败计数。
    isError: results.length > 0 && failedCount > 0,
    partialFailure: failedCount > 0 && failedCount < results.length,
    successCount: results.length - failedCount,
    failedCount,
  };
}
