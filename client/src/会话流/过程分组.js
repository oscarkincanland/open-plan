/**
 * 过程分组与组头摘要（计划 2026-11-14-001 阶段 5 / 对标 DSH `process-groups.ts` + `process-activity.ts`）。
 *
 * 纯函数、零 React 依赖，Node 测试可直接调用：
 *   - `toolCategory(name)`：按 DSH 的精确名称表分类，不做大小写/命名空间猜测；
 *   - `buildProcessSegments(items)`：把时间流切成「组」与「独立条目」，组内按成员统计类别与次数；
 *   - `groupLabel(group)`：运行中取实时活动，已结束按"次数降序、次数相同按首次出现"组合文案。
 *
 * 分组边界（与 DSH 一致）：
 *   - 一条有可见正文的 Assistant 回复结束当前组（回复本身独立显示）；
 *   - 轮次分隔、未决 ask/审批等交互节点结束当前组；
 *   - 工具类别变化**不**拆组；思考不计数，只作为实时活动兜底。
 */

/** R2 运行态判定统一走 toolStateOf（计划 2026-12-07-001），与 summarizeTimeline 同口径。 */
import { toolStateOf } from "../会话流投影.js";

/** 工具名 → 类别（顺序即匹配优先级，先命中先用）。 */
const CATEGORY_RULES = Object.freeze([
  ["read", (name) => name === "read"],
  ["readImage", (name) => name === "read_image"],
  ["search", (name) => name === "grep" || name === "glob" || name.endsWith("_inspect")],
  ["write", (name) => name === "write"],
  ["edit", (name) => name === "edit" || name === "apply_patch"],
  ["commands", (name) => ["bash", "pwsh", "exec_command", "write_stdin"].includes(name) || name.startsWith("terminal_")],
  ["code", (name) => name === "run_code"],
  ["webSearch", (name) => name === "web_search"],
  ["webFetch", (name) => name === "web_fetch"],
  ["subagents", (name) => name === "subagent" || name.startsWith("subagent_")],
  ["plan", (name) => ["todo", "todo_write", "create_goal", "update_goal", "get_goal"].includes(name)],
  ["questions", (name) => ["ask_user_question", "request_user_input"].includes(name)],
]);

/** 类别 → 运行中文案。 */
const RUNNING_LABELS = Object.freeze({
  read: "正在读取文件",
  readImage: "正在读取图片",
  search: "正在搜索代码",
  write: "正在写入文件",
  edit: "正在编辑文件",
  commands: "正在运行命令",
  code: "正在运行代码",
  webSearch: "正在搜索网页",
  webFetch: "正在访问网页",
  subagents: "正在协调子代理",
  plan: "正在更新计划",
  questions: "等待你的操作",
  tools: "正在调用工具",
});

/** 类别 → 完成文案（DSH 原文案）。 */
const DONE_LABELS = Object.freeze({
  read: "已读取文件",
  readImage: "已读取图片",
  search: "已搜索代码",
  write: "已写入文件",
  edit: "修改了文件",
  commands: "执行了命令",
  code: "运行了代码",
  webSearch: "已搜索网页",
  webFetch: "已访问网页",
  subagents: "已协调子代理",
  plan: "更新了计划",
  questions: "向用户提出了问题",
  tools: "已调用工具",
});

/** 类别 → 计数文案动词（批次 1c，用户口径「执行了多少次命令、读取了多少文件」）。 */
const COUNT_LABELS = Object.freeze({
  read: "读取文件",
  readImage: "读取图片",
  search: "搜索代码",
  write: "写入文件",
  edit: "修改文件",
  commands: "执行命令",
  code: "运行代码",
  webSearch: "搜索网页",
  webFetch: "访问网页",
  subagents: "协调子代理",
  plan: "更新计划",
  questions: "向用户提问",
  tools: "调用工具",
});

/** 结束当前组的条目类型：Assistant 回复、轮次分隔、交互块。 */
const BOUNDARY_KINDS = new Set(["text", "turn-divider", "ask", "approval"]);
/** 不进入分组、也不截断组的类型（隐藏内容 / 权限命令）。 */
const SKIP_KINDS = new Set(["permission"]);

/** 把工具名归到类别；无法识别一律 `tools`。 */
export function toolCategory(name) {
  const value = String(name || "").trim();
  if (!value) return "tools";
  for (const [category, match] of CATEGORY_RULES) {
    if (match(value)) return category;
  }
  return "tools";
}

/** 该条目是否属于"过程"（可以进组）。 */
export function isProcessItem(item) {
  if (!item || !item.kind) return false;
  if (SKIP_KINDS.has(item.kind)) return false;
  return !BOUNDARY_KINDS.has(item.kind);
}

/** 组内成员的工具调用名（工具块才有）。 */
function toolNameOf(item) {
  if (item?.kind !== "tool") return "";
  return String(item.block?.name || "");
}

/** 组内成员的调用 id（用于去重，重复 callId 只计一次）。 */
function callIdOf(item, index) {
  if (item?.kind !== "tool") return "";
  return String(item.block?.toolCallId || item.block?.id || item.id || `idx:${index}`);
}

/**
 * 组成员状态是否仍在运行（R2 判据，计划 2026-12-07-001）。
 * 工具统一走 toolStateOf（与 summarizeTimeline 的运行口径一致）；无轨迹时等价于
 * `block.done === false`。子代理/流水线条目不带 state 字段，块状运行态字段尚未统一
 * （遗留：需要 subagent_* 终态事件作运行态来源），这里保守识别常见取值——
 * 识别不到按已结束处理，宁可晚折、不可误折。
 * 导出供轮级渲染（计划 2026-12-07-007）复用同一判据，不另写一份。
 */
export function isRunningItem(item) {
  if (item?.kind === "tool") return toolStateOf(item.block) === "run";
  if (item?.kind === "subagent" || item?.kind === "pipeline") {
    const status = String(item?.block?.status || "");
    return item?.block?.done === false || status === "run" || status === "running" || status === "executing";
  }
  return item?.state === "run";
}

/**
 * 组内实时活动：最近一条仍在运行的工具；没有则回退到最近一条有正文的思考。
 * 思考节点在投影里 state 恒为 ok（不是工具那种 run 状态），因此这里不能复用
 * `isRunningItem` 判断，只看"是否有非空文本"。
 */
function liveActivity(members) {
  for (let i = members.length - 1; i >= 0; i -= 1) {
    const item = members[i];
    if (item?.kind === "tool" && isRunningItem(item)) {
      return { category: toolCategory(toolNameOf(item)), item };
    }
  }
  for (let i = members.length - 1; i >= 0; i -= 1) {
    const item = members[i];
    if (item?.kind === "thinking" && String(item.text || "").trim()) {
      return { category: "", item, text: item.text };
    }
  }
  return null;
}

/** 工具入参 → 对象（兼容 JSON 字符串入参；非对象 / 解析失败返回 null）。 */
function toolInputObject(input) {
  if (input == null) return null;
  if (typeof input === "string") {
    if (!/^\s*\{/.test(input)) return null;
    try {
      const parsed = JSON.parse(input);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch { return null; }
  }
  return typeof input === "object" ? input : null;
}

/** 详情文本：工具参数优先字段（简化版，与 DSH 的 field 优先级同源）。 */
export function itemDetail(item) {
  const input = item?.block?.input;
  if (input == null) return "";
  const source = toolInputObject(input);
  if (!source) {
    return typeof input === "string" ? input.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  }
  const fields = ["title", "description", "objective", "task", "task_name", "name", "question",
    "prompt", "message", "command", "cmd", "queries", "query", "pattern", "url", "uri", "file_path", "path", "target"];
  for (const field of fields) {
    const value = source[field];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 60);
    if (Array.isArray(value) && value.length && value.every((v) => typeof v === "string")) {
      return value.join(", ").slice(0, 60);
    }
  }
  return "";
}

/**
 * 工具标识键（计划 2026-12-07-010 §3.2，取代 007 的 `toolFilePath`）。
 *
 * 「已修改 N 文件」按对象去重，但各工具的入参字段名不统一、且 `input` 可能是 JSON 字符串，
 * 因此三级回落、**键一律带工具名前缀**（防跨工具碰撞）：
 *   1. 通用文件路径：仅 `file_path` / `path`（write / edit / read 这类通用文件工具）；
 *      `file` / `target` / `source` / `destination` 不进这一级——它们在地图 / CAD / 审查工具里
 *      是图层选择器、输入 GeoJSON、原文件等语义，当路径用会撞键或计错对象；
 *   2. 按工具名的候选标识组：每组 = required（取组条件）+ optional（存在则追加），
 *      按序取第一个 required 全非空的组；
 *   3. 都取不到 → 空串，调用方按调用 id 兜底（宁可多计不漏计）。
 *
 * 表中每一行都核对过 `server/agent.mjs` 的 `parameters` schema（证据行号见方案 §3.2）；
 * 标 ★ 的 required 字段在 schema 里是 Optional，缺省时该组取不到 → 落兜底（多计，安全）。
 * 工具 schema 变更时**从表里删掉该行让它走兜底**，不要猜字段。
 */
const GENERIC_PATH_FIELDS = Object.freeze(["file_path", "path"]);
const IDENTITY_GROUPS = Object.freeze({
  map_draft_layer: { required: [["draftId"], ["name"]], optional: ["project"] },
  map_fixate_layer: { required: [["draftId"]], optional: ["project"] },
  map_edit: { required: [["target"], ["layerId"]], optional: ["project"] },
  map_import: { required: [["file"], ["layerId"]], optional: ["project"] },
  map_reset: { required: [["level"]], optional: ["project"] },
  map_project_create: { required: [["project"]], optional: [] },
  map_export: { required: [["format"]], optional: ["project"] },
  chart_write: { required: [["id"], ["title"]], optional: ["slug"] },
  chart_set_data: { required: [["chartId"]], optional: ["slug"] },
  chart_delete: { required: [["chartId"]], optional: ["slug"] },
  chart_export: { required: [["chartId", "format"]], optional: ["slug"] },
  board_write: { required: [["id"], ["title"]], optional: ["slug"] },
  board_delete: { required: [["boardId"]], optional: ["slug"] },
  board_export: { required: [["boardId", "format"]], optional: ["slug"] },
  data_write: { required: [["id"], ["title"]], optional: ["slug"] },
  data_delete: { required: [["datasetId"]], optional: ["slug"] },
  canvas_write: { required: [["board"], ["title"]], optional: ["slug"] },
  canvas_delete: { required: [["board"]], optional: ["slug"] },
  canvas_import: { required: [["sourcePath"]], optional: ["slug"] },
  canvas_export: { required: [["format"]], optional: ["slug"] },
  cad_edit: { required: [["file"]], optional: [] },
  review_copy: { required: [["destination"]], optional: [] },
  skill_draft: { required: [["name"]], optional: [] },
});

const stringField = (source, field) => {
  const value = source?.[field];
  return typeof value === "string" ? value.trim() : "";
};

/** 工具标识键；取不到返回空串（调用方按调用 id 兜底）。 */
export function toolPathKey(item) {
  if (item?.kind !== "tool") return "";
  const name = toolNameOf(item);
  if (!name) return "";
  const source = toolInputObject(item.block?.input);
  if (!source) return "";
  for (const field of GENERIC_PATH_FIELDS) {
    const value = stringField(source, field);
    if (value) return `${name}:${value}`;
  }
  const rule = IDENTITY_GROUPS[name];
  if (!rule) return "";
  for (const group of rule.required) {
    const values = group.map((field) => stringField(source, field));
    if (values.every(Boolean)) {
      const optional = rule.optional.map((field) => stringField(source, field)).filter(Boolean);
      return `${name}:${[...values, ...optional].join("/")}`;
    }
  }
  return "";
}

/** 统计组成员：类别次数（重复 callId 只计一次）。 */
export function countCategories(members = []) {
  const seen = new Set();
  const counts = new Map();
  members.forEach((item, index) => {
    if (item?.kind !== "tool") return;
    const id = callIdOf(item, index);
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    const category = toolCategory(toolNameOf(item));
    counts.set(category, (counts.get(category) || 0) + 1);
  });
  return counts;
}

/**
 * 组头文案。
 * - 运行中：`正在{活动}`（工具类别优先，无运行工具时回退思考，仍无则"正在分析请求"）；
 * - 已结束：按次数降序、同数按首次出现顺序组合；1 项直出，2 项用「并」，3 项用「，」，超 3 项取前三 + 「等」。
 */
export function groupLabel({ members = [], running = false, counts = null } = {}) {
  const categoryCounts = counts || countCategories(members);
  const ordered = [...categoryCounts.entries()]
    .map(([category, count], index) => ({ category, count, index }))
    .sort((a, b) => (b.count - a.count) || (a.index - b.index))
    .map((entry) => entry.category);

  if (running) {
    const live = liveActivity(members);
    if (live?.category) {
      const detail = itemDetail(live.item);
      return detail ? `${RUNNING_LABELS[live.category]} · ${detail}` : RUNNING_LABELS[live.category];
    }
    // 模型正在思考、没有运行中的工具时，用本组已完成的工具做摘要，
    // 而不是退化成泛化的「正在分析请求」——用户需要看到这一组读了什么、跑了什么。
    if (ordered.length) {
      const labels = ordered.slice(0, 3).map((category) => DONE_LABELS[category] || DONE_LABELS.tools);
      const summary = labels.join("，") + (ordered.length > 3 ? "等" : "");
      const recent = [...members].reverse().find((item) => item?.kind === "tool");
      const detail = recent ? itemDetail(recent) : "";
      return detail ? `${summary} · ${detail}` : summary;
    }
    if (live?.text) {
      const firstLine = String(live.text).split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
      // 2026-11-20-003：运行态组头改跑马灯滚动展示，截断上限 40→120（防超长行拖累渲染）；
      // 不足部分由组头 CSS ellipsis 静态兜底，历史行为（非运行态摘要）不变。
      if (firstLine) return `正在分析请求 · ${firstLine.slice(0, 120)}`;
    }
    return "正在分析请求";
  }

  if (!ordered.length) return "已完成分析";
  // 批次 1c（用户 2026-12-07 口径）：完成态组头按类别汇总次数——
  // 「执行命令 1 次 · 读取文件 2 次」，超 3 类取前三 + 「等」；次数来自 counts（同 callId 去重）。
  const parts = ordered.slice(0, 3).map((category) => {
    const label = COUNT_LABELS[category] || COUNT_LABELS.tools;
    return `${label} ${categoryCounts.get(category) || 0} 次`;
  });
  return parts.join(" · ") + (ordered.length > 3 ? " 等" : "");
}

/**
 * 时间流 → 渲染片段。
 *
 * 组级折叠判定（计划 2026-12-07-001 §3）：
 *   - settled（R1/R3）：组之后已出现边界条目，或整轮已结束 → 自动折叠的主判据；
 *   - running（R2）：组内仍有未收尾的成员 → 即使 settled 也不自动折叠（宁可晚折、不可误折）；
 *   - active：整轮运行中、且该组之后没有边界（活动尾）→ 默认展开，组头显示实时活动文案。
 *     settled 与 active 互斥：运行中只有末组可能 active；整轮结束后全部 settled、无 active。
 *   - errorCount / durationSec：组头 meta（批次 2 展示用，这里先算好）。
 *
 * @param {Array} items assignTimelineTurns 的产物
 * @param {{running?:boolean}} [options] 整轮是否仍在运行（isTaskLive）
 * @returns {Array<{type:"group", id:string, members:Array, counts:Map, label:string,
 *                    running:boolean, active:boolean, settled:boolean,
 *                    errorCount:number, durationSec:number}
 *               | {type:"item", item:object}>}
 */
export function buildProcessSegments(items = [], { running = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  const segments = [];
  let current = null;

  const flush = ({ followedByBoundary }) => {
    if (!current || !current.members.length) { current = null; return; }
    const members = current.members;
    const counts = countCategories(members);
    const runningGroup = members.some(isRunningItem);
    // R1：后面已出现边界 → 封口；R3：整轮已结束 → 全部封口。
    const settled = followedByBoundary || !running;
    // 活动尾：整轮运行中、且该组之后没有边界。
    const active = Boolean(running) && !followedByBoundary;
    let errorCount = 0;
    // 用十分位整数累加，避免浮点求和误差（duration 来自运行轨迹的 toFixed(1)，都是一位小数）。
    let durationTenths = 0;
    for (const item of members) {
      if (item?.kind !== "tool" || !item.block) continue;
      if (item.block.isError === true) errorCount += 1;
      const duration = Number(item.block.duration);
      if (Number.isFinite(duration) && duration > 0) durationTenths += Math.round(duration * 10);
    }
    segments.push({
      type: "group",
      // R0 稳定组 id：优先 toolCallId（跨流式增量稳定），回退条目 id；
      // 不用 segments 序号（turn-divider 插入会使其漂移）、不用 turn（条目上没有该字段）。
      id: `group:${String(members[0]?.block?.toolCallId || members[0]?.id || `pos:${segments.length}`)}`,
      members,
      counts,
      // 文案运行态 = 活动尾 || 组内仍有运行成员（R2：组虽封口但工具还在跑，抬头仍应显示"正在…"）。
      label: groupLabel({ members, running: active || runningGroup, counts }),
      running: runningGroup,
      active,
      settled,
      errorCount,
      durationSec: durationTenths / 10,
    });
    current = null;
  };

  for (const item of list) {
    if (!item) continue;
    if (SKIP_KINDS.has(item.kind)) continue;
    if (isProcessItem(item)) {
      if (!current) current = { members: [] };
      current.members.push(item);
      continue;
    }
    // 边界条目：先收口当前组（R1：后面已出现边界），再独立输出
    flush({ followedByBoundary: true });
    segments.push({ type: "item", item });
  }
  flush({ followedByBoundary: false });
  return segments;
}

/** 组字数：给组头 meta（"4 次"）用；无工具时返回 0。 */
export function groupCallCount(counts) {
  if (!counts || typeof counts.values !== "function") return 0;
  let total = 0;
  for (const value of counts.values()) total += Number(value) || 0;
  return total;
}

/**
 * 简洁运行态滚动活动栈的条目过滤（计划 2026-12-07-001 批次 1b）：
 * 过程条目（工具/思考/子代理/流水线/浏览器步骤）进入栈，文本旁白由调用方直铺，
 * 系统提醒不进栈（噪声）。纯函数，Node 可测。
 */
export function pickLiveStackItems(items = []) {
  const list = Array.isArray(items) ? items : [];
  return list.filter((item) => item && item.kind !== "sys" && isProcessItem(item));
}

/**
 * 时间流 → 按轮分块（计划 2026-12-07-007 批次 A）。
 *
 * 轮归属沿用 `assignTimelineTurns` 写在条目上的 `turn`（向后找语义）；没有轮次信息的
 * 条目统一归第 1 轮。`turn-divider` 不参与渲染（轮次不画分隔线、不显示「第 N 轮」，D2）。
 *
 * @param {Array} items assignTimelineTurns 的产物
 * @returns {Array<{turn:number, items:Array, textItems:Array, processItems:Array}>}
 *          textItems = 非过程条目（旁白 / ask / 审批），直铺；processItems = 过程条目，进轮明细。
 */
export function groupTimelineByTurn(items = []) {
  const list = Array.isArray(items) ? items : [];
  const turns = [];
  let current = null;
  for (const item of list) {
    if (!item || item.kind === "turn-divider") continue;
    const raw = Number(item.turn);
    const turnIndex = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 1;
    if (!current || current.turn !== turnIndex) {
      current = { turn: turnIndex, items: [], textItems: [], processItems: [] };
      turns.push(current);
    }
    current.items.push(item);
    if (isProcessItem(item)) current.processItems.push(item);
    else current.textItems.push(item);
  }
  return turns;
}

/** 类别 → 三档（计划 2026-12-07-010 §3.2）。`toolCategory` 仍是唯一分类器，这里只加归并层。 */
const BUCKET_BY_CATEGORY = Object.freeze({
  read: "read",
  readImage: "read",
  search: "read",
  webSearch: "read",
  webFetch: "read",
  commands: "exec",
  code: "exec",
  plan: "other",
  questions: "exec",
  subagents: "exec",
  write: "write",
  edit: "write",
});

/** `tools` 类别（未识别）的名称细分表：产品真实工具此前全落这一类，摘要会退化成同一句。 */
const BUCKET_NAME_RULES = Object.freeze({
  read: new Set([
    "find", "ls", "kb_search", "kb_read", "context_read", "skills_search", "skills_read", "env_probe",
    "preview_read", "ui_state", "job_status", "team_list",
    "browser_snapshot", "browser_extract", "browser_screenshot", "browser_tabs",
    "map_read", "map_read_state", "map_datasets", "map_layer_info",
    "chart_read", "board_read", "data_read", "canvas_read", "cad_read",
  ]),
  exec: new Set([
    "officecli", "editorial_pipeline",
    "browser_open", "browser_click", "browser_type", "browser_press", "browser_scroll",
    "browser_act", "browser_select_option", "browser_back", "browser_close", "browser_wait_for",
    "run_subagent", "ask_user", "job_cancel",
    "team_spawn", "team_send", "team_wait", "team_task", "ui_action",
    "memory_update", "map_analyze", "map_clear_analysis", "map_save_analysis", "map_template",
    "review_source_apply",
  ]),
  write: new Set([
    "map_draft_layer", "map_fixate_layer", "map_edit", "map_import", "map_export",
    "map_project_create", "map_reset",
    "canvas_write", "canvas_delete", "canvas_import", "canvas_export",
    "chart_write", "chart_set_data", "chart_export", "chart_delete",
    "board_write", "board_export", "board_delete",
    "data_write", "data_delete", "cad_edit", "review_copy", "skill_draft",
  ]),
});

/** 工具名 → 三档（read / exec / write / other）。先按类别，再按 `tools` 名称细分表。 */
export function summaryBucketOf(name) {
  const value = String(name || "").trim();
  const byCategory = BUCKET_BY_CATEGORY[toolCategory(value)];
  if (byCategory) return byCategory;
  for (const bucket of ["read", "exec", "write"]) {
    if (BUCKET_NAME_RULES[bucket].has(value)) return bucket;
  }
  return "other";
}

/** 单次遍历统计三档（同 callId 只计一次；「已修改」按标识键去重）。 */
function summarizeBuckets(items = []) {
  const list = Array.isArray(items) ? items : [];
  const seen = new Set();
  const counts = { read: 0, exec: 0, write: 0, other: 0 };
  const targets = new Set();
  let total = 0;
  list.forEach((item, index) => {
    if (item?.kind !== "tool") return;
    const id = callIdOf(item, index);
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    total += 1;
    const bucket = summaryBucketOf(toolNameOf(item));
    if (bucket === "write") targets.add(toolPathKey(item) || `call:${id || index}`);
    else counts[bucket] += 1;
  });
  counts.write = targets.size;
  return { counts, total };
}

/**
 * 计数行文案（计划 2026-12-07-010 §3.1）：`已调用工具 N 次`。
 * N = 去重后的工具调用数；无工具返回空串（调用方据此不渲染计数行与摘要行）。
 */
export function turnCallCountText(items = []) {
  const { total } = summarizeBuckets(items);
  return total > 0 ? `已调用工具 ${total} 次` : "";
}

/**
 * 轮摘要行文案（结构化，供渲染层加图标；对标 zcode「已查阅 1 项 · 已执行 5 命令 · 已修改 1 文件」）。
 *
 * 2026-12-08 用户口径：每轮完成后完整折叠成「思考 N 次 · 查询 N 项 · 执行 N 次命令 · 修改 N 文件」，
 * 思考次数作为第一档（此前只统计工具，纯思考轮没有摘要行）。
 *
 * - 思考按可见 thinking 条目计数；查阅 / 执行按调用次数计（同 callId 只计一次）；
 *   修改按 `toolPathKey` 标识去重；
 * - 无项的档位不出现；三档之外还有工具时在最后一项追加「等」；
 * - 工具都不在归并表里时用「工具 N 次」兜底，不再退化成空数组。
 *
 * @returns {Array<{key:"think"|"read"|"exec"|"write"|"tools", text:string}>}
 */
export function turnSummaryParts(items = []) {
  const list = Array.isArray(items) ? items : [];
  const { counts, total } = summarizeBuckets(list);
  const thinking = list.filter((item) => (
    item?.kind === "thinking" && String(item.text || "").trim()
  )).length;
  if (!total && !thinking) return [];
  const parts = [];
  if (counts.read > 0) parts.push({ key: "read", text: `已查阅 ${counts.read} 项` });
  if (counts.exec > 0) parts.push({ key: "exec", text: `已执行 ${counts.exec} 命令` });
  if (counts.write > 0) parts.push({ key: "write", text: `已修改 ${counts.write} 文件` });
  // 工具都落在归并表之外时给一个兜底计数，避免「思考 N 次」把工具总数吞掉。
  if (total > 0 && !parts.length) parts.push({ key: "tools", text: `工具 ${total} 次` });
  if (counts.other > 0 && parts.length && parts[parts.length - 1].key !== "tools") {
    parts[parts.length - 1].text += " 等";
  }
  if (thinking > 0) parts.unshift({ key: "think", text: `思考 ${thinking} 次` });
  return parts;
}

/** 轮摘要行纯文本（测试与 aria-label 用；渲染层用 `turnSummaryParts` 加图标）。 */
export function turnSummaryText(items = []) {
  return turnSummaryParts(items).map((part) => part.text).join(" · ");
}

/** 轮内是否有可见旁白（决定它能否并入上一块）。 */
function hasNarration(block) {
  return (block?.textItems || []).some((item) => (
    item?.kind === "text" && String(item.text || "").trim()
  ));
}

/** 轮内是否有未决交互（ask / 审批）：交互是独立边界，不并入别的轮。 */
function hasInteraction(block) {
  return (block?.textItems || []).some((item) => item?.kind === "ask" || item?.kind === "approval");
}

/**
 * 轮块相邻合并（计划 2026-12-07-010，2026-12-08 第六轮用户口径）。
 *
 * 用户要求「每轮的小总结和它这一轮的工具放在一起，类似 ZCode」：一段旁白之后紧跟
 * 它引出的工具/计数行，不能再把整条消息并成一块、把各轮旁白统一堆到末尾。
 * 因此只有**没有旁白、也没有交互**的轮才并入上一块（例如模型只补了几次工具调用、
 * 没说话），让计数行按旁白分段累计；有旁白的轮永远新起一块。
 *
 * 条目本身不改（`turn` 保留，思考行耗时仍按各自轮取）；空输入返回空数组。
 */
export function mergeSimilarTurns(turns = []) {
  const list = (Array.isArray(turns) ? turns : []).filter(Boolean);
  const merged = [];
  for (const block of list) {
    const previous = merged[merged.length - 1];
    if (previous && !hasNarration(block) && !hasInteraction(block)) {
      const items = [...previous.items, ...(block.items || [])];
      merged[merged.length - 1] = {
        turn: previous.turn,
        turns: [...previous.turns, ...(block.turns || [block.turn])],
        items,
        textItems: items.filter((item) => !isProcessItem(item)),
        processItems: items.filter((item) => isProcessItem(item)),
      };
      continue;
    }
    merged.push({
      turn: block.turn,
      turns: [...(block.turns || [block.turn])],
      items: [...(block.items || [])],
      textItems: [...(block.textItems || [])],
      processItems: [...(block.processItems || [])],
    });
  }
  return merged;
}
