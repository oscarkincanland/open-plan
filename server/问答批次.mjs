/**
 * 批量追问纯函数（2026-11-24；方案 docs/plans/2026-11-24-005-批量追问与逐题分页方案.md §4.1）
 *
 * 为什么单独成模块：`ask_user.execute` 定义在 `AgentManager._create()` 闭包内
 * （agent.mjs:1565 起、工具在 :5578），不可 import，启动需真实 Pi runtime。
 * 把「归一化 / 校验 / 答案组装 / 长度预算」抽到这里，测试才能真跑逻辑，
 * 而不是断言源码字符串（对抗审查阻断项 6）。
 *
 * 约束：
 *   - 纯函数：无 IO、无环境变量、无 import agent；
 *   - **永不抛错**：所有非法输入转成 warnings，由调用方决定如何回给模型；
 *   - 不隐藏信息：超限/重复 id 一律拒绝并说明，不静默截断（审查建议 5）。
 */

/** 一批最多几题（方案 §7 拍板点 1 默认值）。 */
export const ASK_BATCH_MAX = 5;

/** 单题答案在提示文本里的最小保留字数（长度预算均分下限）。 */
const MIN_PER_ANSWER = 120;

/** 结论码：调用方据此拼可读文本回给模型。 */
export const ASK_BATCH_CODES = Object.freeze({
  EMPTY: "EMPTY",
  TOO_MANY: "TOO_MANY",
  DUP_ID: "DUP_ID",
  FIELDS_IGNORED: "FIELDS_IGNORED",
  BATCH_DISABLED: "BATCH_DISABLED",
});

function text(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function optionLabel(option) {
  if (option === null || option === undefined) return "";
  if (typeof option === "string") return text(option);
  if (typeof option === "object") return text(option.label ?? option.value ?? "");
  return text(option);
}

function normalizeOptions(list) {
  if (!Array.isArray(list)) return [];
  return list.map(optionLabel).filter(Boolean).slice(0, 30);
}

/**
 * 把 `ask_user` 参数归一化成题目数组。
 *
 * 单问退化成「长度 1 的批次」——后续代码只认 items，没有两套分支。
 *
 * @param {object} params ask_user 的原始参数
 * @param {{ batchEnabled?: boolean }} [options] 批量开关（关时多题直接拒绝）
 * @returns {{ questions: Array, warnings: Array<{code:string, detail:object}>, blocked: boolean }}
 *   blocked=true 表示不应创建交互，调用方必须把 warnings 变成可读文本回给模型。
 */
export function normalizeAskItems(params = {}, options = {}) {
  const source = params && typeof params === "object" ? params : {};
  const batchEnabled = options.batchEnabled !== false;
  const warnings = [];
  const raw = Array.isArray(source.questions) ? source.questions : [];
  const hasSingle = text(source.question).length > 0;

  // —— 批量自带题目优先；与单问同时传时以 questions 为准（question 折叠为首题）——
  if (raw.length) {
    if (hasSingle) {
      // 不告警：这是既定兼容语义（questions 优先），只记录便于排查。
      warnings.push({ code: "SINGLE_FOLDED", detail: {} });
    }
    if (!batchEnabled && raw.length > 1) {
      return {
        questions: [],
        warnings: [{ code: ASK_BATCH_CODES.BATCH_DISABLED, detail: { count: raw.length } }],
        blocked: true,
      };
    }
    if (raw.length > ASK_BATCH_MAX) {
      // 不截断：被丢掉的很可能正是阻塞项，让模型自己减少或拆多次（审查建议 5）。
      return {
        questions: [],
        warnings: [{ code: ASK_BATCH_CODES.TOO_MANY, detail: { count: raw.length, max: ASK_BATCH_MAX } }],
        blocked: true,
      };
    }
    const questions = [];
    const seen = new Map();
    const dupIds = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const question = text(item.question);
      if (!question) continue;
      const id = text(item.id) || `q${questions.length + 1}`;
      if (seen.has(id)) {
        dupIds.push(id);
        continue;
      }
      seen.set(id, true);
      questions.push({
        id,
        question,
        header: text(item.header).slice(0, 40),
        options: normalizeOptions(item.options),
        multiSelect: Boolean(item.multiSelect),
      });
    }
    if (dupIds.length) {
      // 不自动改名：回传 id 必须与模型自己写的一致（审查建议 5）。
      return {
        questions: [],
        warnings: [{ code: ASK_BATCH_CODES.DUP_ID, detail: { ids: dupIds } }],
        blocked: true,
      };
    }
    if (!questions.length) {
      return { questions: [], warnings: [{ code: ASK_BATCH_CODES.EMPTY, detail: {} }], blocked: true };
    }
    if (Array.isArray(source.fields) && source.fields.length) {
      // 两者都渲染会得到「分页题 + 全铺表单」双层 UI（方案 §9 高风险项）。
      warnings.push({ code: ASK_BATCH_CODES.FIELDS_IGNORED, detail: { fields: source.fields.length } });
    }
    return { questions, warnings, blocked: false };
  }

  // —— 单问退化 ——
  if (!hasSingle) {
    return { questions: [], warnings: [{ code: ASK_BATCH_CODES.EMPTY, detail: {} }], blocked: true };
  }
  return {
    questions: [{
      id: "q1",
      question: text(source.question),
      header: "",
      options: normalizeOptions(source.options),
      multiSelect: false,
    }],
    warnings,
    blocked: false,
  };
}

/**
 * 批次草稿 → 结算用 `values`（键 = 题目 id）。
 *
 * 复用既有契约：`index.mjs:5203-5208` 把 `values` 序列化成 `key: value`，
 * 数组用「、」连接。所以这里只需产出 `string | string[]`，服务端零新增格式化。
 *
 * **跳过用「缺键」表达**（方案 §4.4）：`selected: []` 同时可能是「多选一个没选」
 * 「文本没填」「主动跳过」，三态不可区分；缺键则能算出题数。
 *
 * @param {Array} questions normalizeAskItems 的产物
 * @param {object} draft `{ [questionId]: { selected?: string[], custom?: string } }`
 * @returns {object} values
 */
export function buildBatchValues(questions = [], draft = {}) {
  const values = {};
  const source = draft && typeof draft === "object" ? draft : {};
  for (const question of Array.isArray(questions) ? questions : []) {
    const id = String(question?.id || "");
    if (!id) continue;
    const entry = source[id];
    if (!entry || typeof entry !== "object") continue;
    const custom = text(entry.custom);
    const selected = (Array.isArray(entry.selected) ? entry.selected : [])
      .map((item) => text(item))
      .filter(Boolean);
    if (custom) {
      // 单选：custom 覆盖选项；多选：custom 补充选项（与 DSH 语义一致）。
      values[id] = question.multiSelect && selected.length ? [...selected, custom] : custom;
      continue;
    }
    if (!selected.length) continue; // 留空 = 跳过 = 缺键
    values[id] = question.multiSelect ? selected : selected[0];
  }
  return values;
}

/**
 * 统计批次作答情况（回执文案「3 题中 2 题已答」用）。
 *
 * @returns {{ total:number, answered:number, skipped:number, unansweredIds:string[] }}
 */
export function batchSummary(questions = [], values = {}) {
  const list = Array.isArray(questions) ? questions.filter((item) => item && item.id) : [];
  const map = values && typeof values === "object" ? values : {};
  const unansweredIds = [];
  let answered = 0;
  for (const question of list) {
    const id = String(question.id);
    if (Object.prototype.hasOwnProperty.call(map, id)) answered += 1;
    else unansweredIds.push(id);
  }
  return { total: list.length, answered, skipped: list.length - answered, unansweredIds };
}

/**
 * 长度预算：`执行句柄.mjs:626` 对答案做 `slice(0, 2000)` 硬截断且静默。
 *
 * 这里先均分预算主动截断并注明，避免模型拿到被腰斩的答案却不自知。
 * 完整答案仍在 `values`（结构化字段不受该上限影响，落 .oaw/interactions.json）。
 *
 * @param {string} answerText 已序列化的答案文本
 * @param {object} values 结构化答案（用于按题定位超长项）
 * @param {Array} questions 题目数组
 * @param {number} [budget] 总预算，默认 2000（与执行句柄一致）
 * @returns {{ text:string, truncated:boolean, truncatedIds:string[] }}
 */
export function fitAnswerBudget(answerText = "", values = {}, questions = [], budget = 2000) {
  const limit = Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : 2000;
  const source = String(answerText ?? "");
  const list = Array.isArray(questions) ? questions.filter((item) => item && item.id) : [];
  const map = values && typeof values === "object" ? values : {};
  const answered = list.filter((item) => Object.prototype.hasOwnProperty.call(map, String(item.id)));

  // 反推规范序列化（与 index.mjs:5203-5208 同一表达式）：调用方若传了短文本但 values 很长，
  // 也必须在真正超限时截断，不能因为入参不一致就静默放过。
  const canonical = answered.length
    ? answered.map((item) => {
      const value = map[String(item.id)];
      const flat = Array.isArray(value) ? value.map((part) => text(part)).join("、") : text(value);
      return `${item.id}: ${flat}`;
    }).join("\n")
    : "";
  const longest = canonical.length > source.length ? canonical : source;
  if (longest.length <= limit) return { text: source, truncated: false, truncatedIds: [] };

  if (!answered.length) {
    // 无结构化线索时退化成尾部截断，仍保证有明显标记。
    return { text: `${source.slice(0, Math.max(0, limit - 20))}\n（答案过长已截断）`, truncated: true, truncatedIds: [] };
  }

  // 均分预算：总预算减去「id: 」与换行、顿号等固定开销后按题均摊。
  const overheadOf = (id) => `${id}: `.length + 1;
  const fixed = answered.reduce((sum, item) => sum + overheadOf(String(item.id)), 0);
  const perAnswer = Math.max(MIN_PER_ANSWER, Math.floor((limit - fixed - 24) / answered.length));
  const truncatedIds = [];
  const lines = [];
  for (const item of answered) {
    const id = String(item.id);
    const value = map[id];
    const flat = Array.isArray(value) ? value.map((part) => text(part)).join("、") : text(value);
    if (flat.length > perAnswer) {
      truncatedIds.push(id);
      lines.push(`${id}: ${flat.slice(0, perAnswer)}`);
    } else {
      lines.push(`${id}: ${flat}`);
    }
  }
  if (truncatedIds.length) {
    lines.push(`（第 ${truncatedIds.map((id) => `「${id}」`).join("、")} 题答案过长已截断，完整答案见交互记录）`);
  }
  let output = lines.join("\n");
  if (output.length > limit) output = `${output.slice(0, Math.max(0, limit - 20))}\n（答案过长已截断）`;
  return { text: output, truncated: truncatedIds.length > 0 || output.length < source.length, truncatedIds };
}

/** 把 warnings 变成给模型看的可读文本（调用方直接塞进工具结果）。 */
export function describeWarnings(warnings = [], { max = ASK_BATCH_MAX } = {}) {
  const lines = [];
  for (const warning of Array.isArray(warnings) ? warnings : []) {
    switch (warning?.code) {
      case ASK_BATCH_CODES.EMPTY:
        lines.push("至少提供一个问题：question（单问）或 questions（1–5 题批量）。");
        break;
      case ASK_BATCH_CODES.TOO_MANY:
        lines.push(`一次最多问 ${max} 题，你给了 ${warning.detail?.count ?? "多"} 题。请减少题目或拆成多次提问。`);
        break;
      case ASK_BATCH_CODES.DUP_ID:
        lines.push(`题目 id 重复：${(warning.detail?.ids || []).join("、")}。请改成互不相同的 id 后重发。`);
        break;
      case ASK_BATCH_CODES.FIELDS_IGNORED:
        lines.push("questions 与 fields 同时提供：本次按 questions 出题，fields 已忽略（两者不能混用）。");
        break;
      case ASK_BATCH_CODES.BATCH_DISABLED:
        lines.push("当前仅支持单问，请一次只问一个问题（批量追问开关未开启）。");
        break;
      default:
        break;
    }
  }
  return lines.join("\n");
}
