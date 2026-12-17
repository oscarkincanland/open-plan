#!/usr/bin/env node
/**
 * 过程分组与组头摘要测试（计划 2026-11-14-001 阶段 5）。
 *
 * 覆盖 `client/src/会话流/过程分组.js` 的纯函数：分类表、分组边界、类别计数去重、
 * 运行中活动选择、完成文案组合（1/2/3/4 类）。不依赖 DOM。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { buildRunTimeline } = await import(pathToFileURL(path.join(ROOT, "client", "src", "会话流投影.js")).href);
const {
  toolCategory,
  isProcessItem,
  isRunningItem,
  countCategories,
  groupLabel,
  buildProcessSegments,
  groupCallCount,
  pickLiveStackItems,
  groupTimelineByTurn,
  turnSummaryText,
  turnSummaryParts,
  turnCallCountText,
  summaryBucketOf,
  toolPathKey,
  mergeSimilarTurns,
} = await import(pathToFileURL(path.join(ROOT, "client", "src", "会话流", "过程分组.js")).href);

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}

const tool = (id, name, { done = true, state = done ? "ok" : "run", input = "" } = {}) => ({
  kind: "tool",
  id,
  state,
  block: { id, toolCallId: id, name, done, input, output: "" },
});
const thinking = (id, text = "想一想") => ({ kind: "thinking", id, state: "ok", text });
const text = (id, body = "阶段小结") => ({ kind: "text", id, text: body });

console.log("\n▶ 工具名分类（DSH 精确名称表）");

test("类别表逐项命中", () => {
  const cases = [
    ["read", "read"], ["read_image", "readImage"], ["grep", "search"], ["glob", "search"],
    ["subagent_inspect", "search"], ["write", "write"], ["edit", "edit"], ["apply_patch", "edit"],
    ["bash", "commands"], ["pwsh", "commands"], ["exec_command", "commands"], ["terminal_close", "commands"],
    ["run_code", "code"], ["web_search", "webSearch"], ["web_fetch", "webFetch"],
    ["subagent", "subagents"], ["subagent_codex", "subagents"],
    ["todo", "plan"], ["todo_write", "plan"], ["create_goal", "plan"], ["ask_user_question", "questions"],
    ["list_mcp_resources", "tools"], ["functions.read", "tools"], ["Read", "tools"], ["", "tools"],
  ];
  for (const [name, expected] of cases) {
    assert.equal(toolCategory(name), expected, `${name} 应归 ${expected}`);
  }
});

test("_inspect 后缀优先于 subagent_/terminal_ 前缀", () => {
  assert.equal(toolCategory("terminal_inspect"), "search");
  assert.equal(toolCategory("subagent_inspect"), "search");
});

console.log("\n▶ 分组边界");

test("过程节点（工具/思考/系统提醒）进组，回复截断组", () => {
  const segments = buildProcessSegments([
    tool("t1", "read"), thinking("k1"), tool("t2", "bash"),
    text("x1"), tool("t3", "write"),
  ]);
  assert.equal(segments.length, 3);
  assert.equal(segments[0].type, "group");
  assert.equal(segments[0].members.length, 3, "工具类别变化不拆组");
  assert.equal(segments[1].type, "item");
  assert.equal(segments[2].type, "group");
  assert.equal(segments[2].members.length, 1);
});

test("轮次分隔与交互节点截断组，且自身独立成条", () => {
  const segments = buildProcessSegments([
    tool("t1", "read"),
    { kind: "turn-divider", id: "d1" },
    { kind: "ask", id: "a1", block: { answered: true } },
    tool("t2", "bash"),
  ]);
  assert.deepEqual(segments.map((s) => s.type), ["group", "item", "item", "group"]);
});

test("隐藏/权限等跳过类型既不进组也不截断", () => {
  const segments = buildProcessSegments([
    tool("t1", "read"),
    { kind: "permission", id: "p1" },
    tool("t2", "bash"),
  ]);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].members.length, 2);
});

test("思考单独成组时不计数，但仍产生组", () => {
  const segments = buildProcessSegments([thinking("k1"), thinking("k2")]);
  assert.equal(segments.length, 1);
  assert.equal(groupCallCount(segments[0].counts), 0);
});

console.log("\n▶ 类别计数");

test("按 callId 去重：同一次调用记录两次只计一次", () => {
  const counts = countCategories([tool("same", "read"), tool("same", "read"), tool("t2", "bash")]);
  assert.equal(counts.get("read"), 1);
  assert.equal(counts.get("commands"), 1);
});

test("排序：次数降序，同数按首次出现顺序（批次 1c 计数文案）", () => {
  const label = groupLabel({ members: [tool("t1", "bash"), tool("t2", "read"), tool("t3", "read")] });
  assert.equal(label, "读取文件 2 次 · 执行命令 1 次", "read=2 应排在 commands=1 前");
  const tie = groupLabel({ members: [tool("t1", "bash"), tool("t2", "read")] });
  assert.equal(tie, "执行命令 1 次 · 读取文件 1 次", "同数时按首次出现顺序");
});

console.log("\n▶ 组头文案");

test("已结束：0 类回退「已完成分析」", () => {
  assert.equal(groupLabel({ members: [] }), "已完成分析");
  assert.equal(groupLabel({ members: [thinking("k1")] }), "已完成分析");
});

test("已结束：按类别汇总次数（批次 1c）", () => {
  assert.equal(groupLabel({ members: [tool("a", "read")] }), "读取文件 1 次");
  assert.equal(groupLabel({ members: [tool("a", "read"), tool("b", "grep")] }), "读取文件 1 次 · 搜索代码 1 次");
  assert.equal(
    groupLabel({ members: [tool("a", "read"), tool("b", "grep"), tool("c", "bash")] }),
    "读取文件 1 次 · 搜索代码 1 次 · 执行命令 1 次",
  );
  assert.equal(
    groupLabel({ members: [tool("a", "read"), tool("b", "grep"), tool("c", "bash"), tool("d", "write")] }),
    "读取文件 1 次 · 搜索代码 1 次 · 执行命令 1 次 等",
    "超 3 类取前三 + 等",
  );
});

test("已结束：同类多次汇总到一个计数", () => {
  assert.equal(
    groupLabel({ members: [tool("a", "read"), tool("b", "read"), tool("c", "bash")] }),
    "读取文件 2 次 · 执行命令 1 次",
  );
});

test("运行中：取最近仍在运行的工具 + 参数详情", () => {
  const label = groupLabel({
    members: [
      tool("t1", "read", { done: true }),
      tool("t2", "bash", { done: false, state: "run", input: { command: "npm run test:motion" } }),
    ],
    running: true,
  });
  assert.equal(label, "正在运行命令 · npm run test:motion");
});

test("运行中：没有运行工具时回退思考首行", () => {
  const label = groupLabel({
    members: [thinking("k1", "先确认折叠实现\n第二行")],
    running: true,
  });
  assert.equal(label, "正在分析请求 · 先确认折叠实现");
});

test("运行中：没有运行工具但有已完成工具时，用本组累计摘要兜底", () => {
  // 2026-11-18 用户口径：模型在两次工具之间思考时，抬头不应退化成「正在分析请求」，
  // 要能看出这一组已经读了什么、跑了什么（旧行为只认正在运行的工具）。
  assert.equal(groupLabel({ members: [tool("t1", "read")], running: true }), "已读取文件");
});

test("运行中：多类工具按次数组合，并保留最近一条的明细", () => {
  const label = groupLabel({
    members: [
      tool("t1", "read", { input: { file_path: "client/src/a.jsx" } }),
      tool("t2", "bash", { input: { command: "npm test" } }),
      thinking("k1"),
    ],
    running: true,
  });
  assert.equal(label, "已读取文件，执行了命令 · npm test");
});

console.log("\n▶ 段落产物");

test("段落带上 counts / label / running，供组头直接渲染", () => {
  const segments = buildProcessSegments([tool("t1", "read"), tool("t2", "grep")], { running: false });
  const [group] = segments;
  assert.equal(group.type, "group");
  assert.equal(group.label, "读取文件 1 次 · 搜索代码 1 次");
  assert.equal(group.running, false);
  assert.equal(groupCallCount(group.counts), 2);
  assert.ok(String(group.id).startsWith("group:"));
});

test("空输入返回空数组（不产生空组）", () => {
  assert.deepEqual(buildProcessSegments([]), []);
  assert.deepEqual(buildProcessSegments(null), []);
});

test("isProcessItem：回复/交互不是过程，工具/思考是", () => {
  assert.equal(isProcessItem(tool("t1", "read")), true);
  assert.equal(isProcessItem(thinking("k1")), true);
  assert.equal(isProcessItem(text("x1")), false);
  assert.equal(isProcessItem({ kind: "approval", id: "a" }), false);
  assert.equal(isProcessItem(null), false);
});


console.log("\n▶ 与投影层联调（真实 blocks → 分组）");

test("buildRunTimeline → buildProcessSegments：真实 block 序列分组与摘要", () => {
  const blocks = [
    { type: "thinking", id: "k1", text: "先读实现" },
    { type: "tool", id: "t1", toolCallId: "c1", name: "read", input: { file_path: "client/src/a.jsx" }, output: "1\n2", done: true },
    { type: "tool", id: "t2", toolCallId: "c2", name: "bash", input: { command: "npm test" }, output: "ok", done: true },
    { type: "text", id: "x1", text: "阶段小结：读完了。" },
    { type: "tool", id: "t3", toolCallId: "c3", name: "write", input: { file_path: "client/src/b.jsx" }, output: "ok", done: true },
  ];
  const timeline = buildRunTimeline({ blocks, trace: null });
  const segments = buildProcessSegments(timeline, { running: false });
  assert.deepEqual(segments.map((segment) => segment.type), ["group", "item", "group"]);
  assert.equal(segments[0].label, "读取文件 1 次 · 执行命令 1 次");
  assert.equal(segments[2].label, "写入文件 1 次");
  assert.equal(segments[0].members.length, 3, "思考与两个工具同组");
});

test("运行中：真实块里未完成的工具驱动组头活动", () => {
  const blocks = [
    { type: "tool", id: "t1", toolCallId: "c1", name: "bash", input: { command: "npm run test:motion" }, done: false },
  ];
  const timeline = buildRunTimeline({ blocks, trace: null });
  const [group] = buildProcessSegments(timeline, { running: true });
  assert.equal(group.running, true);
  assert.equal(group.label, "正在运行命令 · npm run test:motion");
});

console.log("\n▶ 组级折叠判定（计划 2026-12-07-001 §3）");

test("R1：组后有边界 → settled；末组在运行轮中 → active 且不 settled", () => {
  const segments = buildProcessSegments([
    tool("t1", "read"), tool("t2", "grep"),
    text("x1"),
    tool("t3", "bash"),
  ], { running: true });
  assert.equal(segments[0].settled, true, "后面已出现边界 → 封口");
  assert.equal(segments[0].active, false, "封口组不再是活动尾");
  assert.equal(segments[2].settled, false, "活动尾不封口");
  assert.equal(segments[2].active, true, "整轮运行中的末组是活动尾");
});

test("R3：整轮结束后全部 settled、无 active", () => {
  const segments = buildProcessSegments([
    tool("t1", "read"), text("x1"), tool("t2", "bash"),
  ], { running: false });
  for (const segment of segments) {
    if (segment.type !== "group") continue;
    assert.equal(segment.settled, true, "整轮结束 → 封口");
    assert.equal(segment.active, false, "整轮结束 → 无活动尾");
  }
});

test("R2：组已封口但成员仍在运行 → running=true（前端不自动折叠）", () => {
  const segments = buildProcessSegments([
    tool("t1", "read"),
    tool("t2", "bash", { done: false }),
    text("x1"),
  ], { running: true });
  assert.equal(segments[0].settled, true, "后面已出现边界 → 封口");
  assert.equal(segments[0].running, true, "边界后仍有未收尾工具 → 不自动折叠");
});

test("errorCount / durationSec 汇总自成员块", () => {
  const segments = buildProcessSegments([
    { kind: "tool", id: "t1", block: { id: "t1", toolCallId: "t1", name: "read", done: true, isError: true, duration: 1.2 } },
    { kind: "tool", id: "t2", block: { id: "t2", toolCallId: "t2", name: "grep", done: true, duration: 0.4 } },
  ], { running: false });
  assert.equal(segments[0].errorCount, 1);
  assert.equal(segments[0].durationSec, 1.6);
});

test("R0：组 id 取首个成员的 toolCallId，边界拆分后各组 id 稳定", () => {
  const segments = buildProcessSegments([
    tool("t1", "read"), thinking("k1"),
    text("x1"),
    tool("t2", "bash"),
  ]);
  assert.equal(segments[0].id, "group:t1");
  assert.equal(segments[2].id, "group:t2");
});

test("R0：流式追加边界不改变既有组的 id（重渲染不换 key）", () => {
  const before = buildProcessSegments([tool("t1", "read"), tool("t2", "grep")]);
  const after = buildProcessSegments([tool("t1", "read"), tool("t2", "grep"), text("x1")]);
  assert.equal(before[0].id, after[0].id, "同一段过程在追加边界后 id 不变");
});

test("R0：trace 缺失工具在无工具块时追加到末尾，不顶掉组首成员", () => {
  // 旧实现 splice(0) 会把补插工具放到最前，既有组的首成员被顶掉 → 组 id 漂移 → 重挂载。
  const blocks = [{ type: "thinking", id: "k1", text: "先看一眼" }];
  const trace = { tools: [{ toolCallId: "c9", name: "bash", status: "done", input: "", output: "ok" }] };
  const timeline = buildRunTimeline({ blocks, trace });
  assert.equal(timeline[0].kind, "thinking", "思考仍是首成员，组 id 不漂移");
  assert.equal(timeline[timeline.length - 1].kind, "tool", "补插工具落在末尾");
});

test("pickLiveStackItems（批次 1b）：过程条目进栈，文本旁白与系统提醒不进", () => {
  const items = [
    thinking("k1"), tool("t1", "read"),
    { kind: "browser-steps", id: "b1", block: { steps: [{}] } },
    { kind: "sys", id: "s1", text: "系统提醒" },
    text("x1"),
    { kind: "ask", id: "a1", block: {} },
  ];
  const stack = pickLiveStackItems(items);
  assert.deepEqual(stack.map((item) => item.id), ["k1", "t1", "b1"], "工具/思考/浏览器步骤进栈；sys/text/ask 不进");
  assert.equal(pickLiveStackItems([]).length, 0);
  assert.equal(pickLiveStackItems(null).length, 0);
});

console.log("\n▶ 按轮分块与轮摘要（计划 2026-12-07-007 批次 A/B）");

test("groupTimelineByTurn：按条目 turn 切块，turn-divider 不渲染，字段不丢", () => {
  const items = [
    { kind: "turn-divider", id: "turn-divider-1", turn: 1 },
    { ...thinking("k1"), turn: 1 },
    { ...tool("t1", "read"), turn: 1 },
    { ...text("x1"), turn: 1 },
    { kind: "turn-divider", id: "turn-divider-2", turn: 2 },
    { ...tool("t2", "bash"), turn: 2 },
  ];
  const turns = groupTimelineByTurn(items);
  assert.deepEqual(turns.map((turn) => turn.turn), [1, 2]);
  assert.deepEqual(turns[0].textItems.map((item) => item.id), ["x1"], "旁白直铺（textItems）");
  assert.deepEqual(turns[0].processItems.map((item) => item.id), ["k1", "t1"], "过程条目进轮明细");
  assert.equal(turns[0].items.length, 3, "turn-divider 不进任何一块");
  assert.equal(turns[1].processItems.length, 1);
});

test("groupTimelineByTurn：无轮次信息全部归第 1 轮；空输入返回空数组", () => {
  const turns = groupTimelineByTurn([thinking("k1"), tool("t1", "read"), text("x1")]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turn, 1);
  assert.deepEqual(groupTimelineByTurn([]), []);
  assert.deepEqual(groupTimelineByTurn(null), []);
});

test("groupTimelineByTurn：跨轮旁白按「向后找」归属，不吞无工具轮", () => {
  // 旁白在第 1 轮工具之后、第 2 轮工具之前 → 归第 2 轮（沿用 assignTimelineTurns 语义）。
  const turns = groupTimelineByTurn([
    { ...tool("t1", "read"), turn: 1 },
    { ...text("x1"), turn: 2 },
    { ...tool("t2", "bash"), turn: 2 },
    { ...text("x2"), turn: 2 },
  ]);
  assert.deepEqual(turns.map((turn) => turn.turn), [1, 2]);
  assert.deepEqual(turns[1].textItems.map((item) => item.id), ["x1", "x2"]);
  assert.equal(turns[1].processItems.length, 1);
});

test("turnSummaryText：三档归并（查阅 / 执行 / 修改）", () => {
  const items = [
    tool("t1", "read"),
    tool("t2", "grep"),
    tool("t3", "bash"),
    tool("t4", "write", { input: { file_path: "a.md" } }),
  ];
  assert.equal(turnSummaryText(items), "已查阅 2 项 · 已执行 1 命令 · 已修改 1 文件");
});

test("turnSummaryText：已修改按路径去重（对象入参与 JSON 字符串入参都吃）", () => {
  const items = [
    tool("t1", "write", { input: { file_path: "a.md" } }),
    tool("t2", "edit", { input: { path: "a.md" } }),
    tool("t3", "edit", { input: JSON.stringify({ file_path: "b.md" }) }),
    tool("t4", "write", { input: '{"file_path":"a.md"}' }),
  ];
  assert.equal(turnSummaryText(items), "已修改 3 文件", "键带工具名：write:a.md / edit:a.md / edit:b.md 三个对象");
});

test("turnSummaryText：同 callId 只计一次；无路径的写入按调用兜底不丢计数", () => {
  const items = [
    tool("same", "write", { input: { file_path: "a.md" } }),
    tool("same", "write", { input: { file_path: "a.md" } }),
    tool("t2", "write", { input: "" }),
  ];
  assert.equal(turnSummaryText(items), "已修改 2 文件");
});

test("turnSummaryText：思考次数进首档；工具兜底；三档之外追加「等」（2026-12-08）", () => {
  assert.equal(turnSummaryText([thinking("k1"), text("x1")]), "思考 1 次", "纯思考轮也有摘要行");
  assert.equal(turnSummaryText([thinking("k1", "   ")]), "", "空白思考不计");
  assert.equal(turnSummaryText([]), "");
  assert.equal(turnSummaryText([tool("t1", "web_search")]), "已查阅 1 项", "web_search 归已查阅（010 修订 007 断言）");
  assert.equal(turnSummaryText([tool("t1", "list_mcp_resources")]), "工具 1 次", "三档全空 → 工具总数兜底");
  assert.equal(
    turnSummaryText([tool("t1", "read"), tool("t2", "list_mcp_resources")]),
    "已查阅 1 项 等",
    "三档之外还有工具时追加「等」",
  );
  assert.equal(
    turnSummaryText([
      thinking("k1"),
      tool("t1", "read"),
      tool("t2", "bash"),
      tool("t3", "write", { input: { file_path: "a.md" } }),
    ]),
    "思考 1 次 · 已查阅 1 项 · 已执行 1 命令 · 已修改 1 文件",
    "顺序：思考 → 查询 → 执行 → 修改",
  );
});

test("toolPathKey：通用路径带工具名前缀；候选标识组按序取；兜底返回空串", () => {
  assert.equal(toolPathKey(tool("t1", "write", { input: { file_path: " a.md " } })), "write:a.md");
  assert.equal(toolPathKey(tool("t2", "edit", { input: '{"path":"b.md"}' })), "edit:b.md");
  assert.equal(toolPathKey(tool("t3", "bash", { input: { command: "npm test" } })), "");
  assert.equal(toolPathKey(tool("t4", "bash", { input: "npm test" })), "");
  assert.equal(toolPathKey({ kind: "thinking", id: "k" }), "");
  // 候选标识组：required 全非空才取，optional 存在则追加。
  assert.equal(toolPathKey(tool("t5", "chart_set_data", { input: { slug: "s", chartId: "c1" } })), "chart_set_data:c1/s");
  assert.equal(toolPathKey(tool("t6", "chart_set_data", { input: { chartId: "c1" } })), "chart_set_data:c1");
  assert.equal(toolPathKey(tool("t7", "map_draft_layer", { input: { project: "p", draftId: "d1" } })), "map_draft_layer:d1/p");
  assert.equal(toolPathKey(tool("t8", "map_draft_layer", { input: { project: "p", name: "草稿" } })), "map_draft_layer:草稿/p");
  // map_edit 只传 layerId（project 缺省）→ 走 [layerId] 组而不是兜底。
  assert.equal(toolPathKey(tool("t9", "map_edit", { input: { layerId: "highways" } })), "map_edit:highways");
  // review_copy 计 destination 不计 source。
  assert.equal(toolPathKey(tool("t10", "review_copy", { input: { source: "a.docx", destination: "审查副本/a.docx" } })), "review_copy:审查副本/a.docx");
  // ★ 缺省（required 在 schema 里是 Optional）→ 空串走兜底。
  assert.equal(toolPathKey(tool("t11", "map_export", { input: { project: "p" } })), "");
  // 跨工具同值不碰撞。
  assert.notEqual(
    toolPathKey(tool("t12", "chart_write", { input: { id: "1" } })),
    toolPathKey(tool("t13", "data_write", { input: { id: "1" } })),
  );
});

test("isRunningItem：工具按 toolStateOf，子代理按块状态，未知按已结束", () => {
  assert.equal(isRunningItem(tool("t1", "bash", { done: false })), true);
  assert.equal(isRunningItem(tool("t2", "bash", { done: true })), false);
  assert.equal(isRunningItem({ kind: "subagent", id: "s1", block: { done: false } }), true);
  assert.equal(isRunningItem({ kind: "subagent", id: "s2", block: { status: "done" } }), false);
  assert.equal(isRunningItem(thinking("k1")), false);
});

test("turnSummaryParts：结构化分档（渲染层逐档加图标），与纯文本口径一致", () => {
  const items = [tool("t1", "read"), tool("t2", "bash"), tool("t3", "write", { input: { file_path: "a.md" } })];
  const parts = turnSummaryParts(items);
  assert.deepEqual(parts.map((part) => part.key), ["read", "exec", "write"], "三档按固定顺序");
  assert.deepEqual(parts.map((part) => part.text), ["已查阅 1 项", "已执行 1 命令", "已修改 1 文件"]);
  assert.equal(turnSummaryText(items), parts.map((part) => part.text).join(" · "), "纯文本口径由分档派生");
  // 三档之外：只在最后一项追加「等」。
  const withOther = turnSummaryParts([tool("t1", "read"), tool("t2", "list_mcp_resources")]);
  assert.deepEqual(withOther.map((part) => part.text), ["已查阅 1 项 等"]);
  assert.equal(turnSummaryText([tool("t1", "read"), tool("t2", "list_mcp_resources")]), "已查阅 1 项 等");
  // 纯思考 / 未归并工具：也出摘要行（思考次数 / 工具总数兜底）；空输入才返回空。
  assert.deepEqual(turnSummaryParts([thinking("k1")]), [{ key: "think", text: "思考 1 次" }]);
  assert.deepEqual(turnSummaryParts([tool("t1", "list_mcp_resources")]), [{ key: "tools", text: "工具 1 次" }]);
  assert.deepEqual(turnSummaryParts([]), []);
});

test("turnCallCountText / summaryBucketOf：计数行文案与三档归属（010）", () => {
  assert.equal(turnCallCountText([tool("t1", "read"), tool("t2", "bash")]), "已调用工具 2 次");
  assert.equal(turnCallCountText([tool("same", "read"), tool("same", "read")]), "已调用工具 1 次", "同 callId 只计一次");
  assert.equal(turnCallCountText([thinking("k1")]), "", "无工具不渲染计数行");
  assert.equal(turnCallCountText([]), "");
  assert.equal(summaryBucketOf("read"), "read");
  assert.equal(summaryBucketOf("grep"), "read");
  assert.equal(summaryBucketOf("web_search"), "read");
  assert.equal(summaryBucketOf("bash"), "exec");
  assert.equal(summaryBucketOf("todo"), "other");
  assert.equal(summaryBucketOf("todo_write"), "other");
  assert.equal(summaryBucketOf("subagent_codex"), "exec");
  assert.equal(summaryBucketOf("write"), "write");
  assert.equal(summaryBucketOf("apply_patch"), "write");
  assert.equal(summaryBucketOf("officecli"), "exec");
  assert.equal(summaryBucketOf("chart_set_data"), "write");
  assert.equal(summaryBucketOf("list_mcp_resources"), "other");
  assert.equal(summaryBucketOf(""), "other");
  // 真实工具进三档（此前全落 tools → 退化成同一句）。
  assert.equal(turnSummaryText([tool("t1", "officecli")]), "已执行 1 命令");
  assert.equal(turnSummaryText([tool("t1", "browser_click")]), "已执行 1 命令");
  assert.equal(turnSummaryText([tool("t1", "run_subagent")]), "已执行 1 命令");
  assert.equal(turnSummaryText([tool("t1", "review_source_apply")]), "已执行 1 命令");
  assert.equal(turnSummaryText([tool("t1", "map_read")]), "已查阅 1 项");
  assert.equal(turnSummaryText([tool("t1", "chart_read")]), "已查阅 1 项");
  assert.equal(turnSummaryText([tool("t1", "browser_snapshot")]), "已查阅 1 项");
  assert.equal(turnSummaryText([tool("t1", "chart_write", { input: { slug: "s", id: "c1" } })]), "已修改 1 文件");
  assert.equal(turnSummaryText([tool("t1", "canvas_write", { input: { slug: "s", board: "b1" } })]), "已修改 1 文件");
  assert.equal(turnSummaryText([tool("t1", "map_draft_layer", { input: { project: "p", draftId: "d1" } })]), "已修改 1 文件");
  assert.equal(turnSummaryText([tool("t1", "read"), tool("t2", "web_fetch")]), "已查阅 2 项");
});

test("mergeSimilarTurns：有旁白的轮各自成块，无旁白轮并入上一块（ZCode 1:1）", () => {
  const turns = groupTimelineByTurn([
    { ...tool("t1", "read"), turn: 1 },
    { ...text("x1", "第一轮小结"), turn: 2 },
    { ...tool("t2", "bash"), turn: 2 },
    { ...tool("t3", "write", { input: { file_path: "b.md" } }), turn: 3 },
    { ...text("x2", "第二轮小结"), turn: 4 },
    { ...tool("t4", "bash"), turn: 4 },
  ]);
  const merged = mergeSimilarTurns(turns);
  assert.equal(merged.length, 3, "两段旁白各起一块；无旁白的第 3 轮并入上一块");
  assert.deepEqual(merged[0].turns, [1]);
  assert.deepEqual(merged[0].processItems.map((item) => item.id), ["t1"]);
  assert.equal(turnSummaryText(merged[0].processItems), "已查阅 1 项");
  // 第一段旁白与它引出的工具同块，而不是被堆到消息末尾。
  assert.deepEqual(merged[1].turns, [2, 3]);
  assert.deepEqual(merged[1].textItems.map((item) => item.id), ["x1"], "第一段旁白留在第 2 轮块内");
  assert.deepEqual(merged[1].processItems.map((item) => item.id), ["t2", "t3"], "后续无旁白轮的工具继续累计到本块");
  assert.equal(turnSummaryText(merged[1].processItems), "已执行 1 命令 · 已修改 1 文件");
  // 第二段旁白单独成块，计数行不累计前一块的数字。
  assert.deepEqual(merged[2].turns, [4]);
  assert.deepEqual(merged[2].textItems.map((item) => item.id), ["x2"]);
  assert.equal(turnSummaryText(merged[2].processItems), "已执行 1 命令");
  assert.equal(turnCallCountText(merged[2].processItems), "已调用工具 1 次");
});

test("mergeSimilarTurns：纯工具/思考轮并入上一块，交互轮独立；空输入返回空数组", () => {
  const base = (turn, items) => ({
    turn,
    items,
    textItems: items.filter((item) => item.kind !== "tool" && item.kind !== "thinking"),
    processItems: items.filter((item) => item.kind === "tool" || item.kind === "thinking"),
  });
  const ask = { kind: "ask", id: "a1", block: { question: "确认吗" } };
  const merged = mergeSimilarTurns([
    base(1, [text("x1", "第一段旁白")]),
    base(2, [tool("t1", "read")]),
    base(3, [tool("t2", "bash")]),
    base(4, [ask]),
    base(5, [thinking("k1")]),
  ]);
  assert.equal(merged.length, 2, "旁白块 + 交互块（纯思考并入交互块）");
  assert.deepEqual(merged[0].turns, [1, 2, 3]);
  assert.deepEqual(merged[0].processItems.map((item) => item.id), ["t1", "t2"], "条目顺序不变");
  assert.deepEqual(merged[0].textItems.map((item) => item.id), ["x1"]);
  assert.deepEqual(merged[1].turns, [4, 5]);
  assert.equal(merged[1].textItems[0].kind, "ask", "交互轮不并入上一块");
  assert.deepEqual(mergeSimilarTurns([]), []);
  assert.deepEqual(mergeSimilarTurns(null), []);
});

console.log(failed ? "\n✗ 过程分组测试存在失败项\n" : "\n✓ 过程分组测试全部通过\n");
process.exit(failed ? 1 : 0);
