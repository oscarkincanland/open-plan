#!/usr/bin/env node
/**
 * Harness 提速与缓存稳定性回归测试（2026-12-15-005，H1–H7）。
 *
 * H1  KV Cache：不支持中途 system 补丁的模型，动态记忆下沉到 User Message 尾部（不进 6000 字截断）；
 *     支持 compat.supportsMidConvoSystemMessages 的模型仍走 sections.memory；memoryRecall 关闭时两路都不注入。
 * H2  前端流式提速：新节奏基线 180 字/秒 + 0.15s 追赶 + 零标点停顿；finishTextReveal 立即 flush；
 *     useTypewriter total 增长不取消已有 rAF。
 * H3  准入期零扫盘：readSessionHeader 复用 header 缓存、findSessionFile 先查 sessionIdIndex、
 *     新会话跳过 listRuns、officecli 探针 TTL 10 分钟。
 * H4  收尾快照：waitForFlush(needsFlushPoll:false) 快速返回数组并回传快照；finishRun 无暂存/无清理时复用快照，
 *     有暂存发布时必须重拍。
 * H5  Work 工具按域激活：无参 toolPolicyForMode("agent") 保持全量；resolveActiveAgentTools 普通问答 <= 25 工具，
 *     地图/浏览器/画布/图表意图激活对应域，同会话 only-add。
 * H6  后台异步预热 snapshotHashCache：保留 SHA1 语义、跳过隐藏目录/node_modules、二次预热零重算。
 * H7  事件写去单进程文件锁（环境变量可回退）、运行时记录 300ms debounce 落盘、completeText 轻量补全、
 *     extractMemory 不再创建完整 Pi Runtime。
 *
 * 用法: npm run test:harness-perf
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-harness-perf-"));
const runsDir = path.join(tmp, "runs");
const eventsDir = path.join(tmp, "events");
const locksDir = path.join(tmp, "locks");
const dataDir = path.join(tmp, "data");
const workspace = path.join(tmp, "workspace");
for (const dir of [runsDir, eventsDir, locksDir, dataDir, workspace]) fs.mkdirSync(dir, { recursive: true });

// 环境隔离必须在动态 import 服务端模块之前完成（多个模块在加载期读取 env）。
process.env.OAW_RUNS_DIR = runsDir;
process.env.OAW_EVENT_DIR = eventsDir;
process.env.OAW_WRITE_LOCK_DIR = locksDir;
process.env.OAW_DATA_DIR = dataDir;
process.env.OAW_RUNTIME_RECORD_FILE = path.join(tmp, "runtime-records.json");
process.env.OAW_RUNTIME_FLAGS_FILE = path.join(tmp, "runtime-flags.json");
process.env.OAW_MEMORY_RECALL = "1";
delete process.env.OAW_EVENT_MULTI_PROCESS;
fs.writeFileSync(path.join(dataDir, "模型目录缓存.json"), JSON.stringify({
  testprov: { models: [{ id: "mem-model", name: "Mem Model", provider: "testprov" }] },
}));
fs.writeFileSync(path.join(dataDir, "运行设置.json"), JSON.stringify({ defaultProvider: "testprov", defaultModel: "mem-model" }));

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

const serverUrl = (rel) => pathToFileURL(path.join(ROOT, rel)).href;
const {
  snapshotWorkspace, prewarmSnapshotHashCache, clearSnapshotHashCache, finishRun, getRun, listRunArtifacts,
} = await import(serverUrl("server/runs.mjs"));
const { waitForFlush } = await import(serverUrl("server/执行句柄.mjs"));
const { stageWrite } = await import(serverUrl("server/写入协调.mjs"));
const { reloadRuntimeFlags } = await import(serverUrl("server/运行开关.mjs"));
const { agentManager } = await import(serverUrl("server/agent.mjs"));
const { toolPolicyForMode, resolveActiveAgentTools, AGENT_TOOL_DOMAINS } = await import(serverUrl("server/task.mjs"));
const {
  piRuntimeManager, PiRuntimeManager, supportsMidConvoSystemMessages,
} = await import(serverUrl("server/Pi运行时管理.mjs"));
const {
  MEMORY_INJECTION_HEAD, MEMORY_INJECTION_TAIL, takeMemoryInjection, clearMemoryInjections,
} = await import(serverUrl("server/记忆注入桥.mjs"));
const { appendEvent, listEvents } = await import(serverUrl("server/事件存储.mjs"));
const { buildContextSections, renderContextSections } = await import(serverUrl("server/上下文段落.mjs"));
const queue = await import(serverUrl("client/src/components/流式文本队列.js"));

const fakeChannel = () => ({ seq: 0, streamId: "harness-stream", history: [], historyLimit: 30, emitter: new EventEmitter() });
const makeEntry = (model, extra = {}) => ({
  workspace,
  threadId: "thread-harness",
  mode: "agent",
  session: { sessionId: "session-harness", model, isIdle: () => true },
  channel: fakeChannel(),
  task: { focusedPreview: null },
  lastPromptText: "",
  activeRunId: null,
  lastMemoryRecall: null,
  pendingMemoryInjection: null,
  pendingUserMemoryText: "",
  ...extra,
});
const memoryA = `记忆A：${"甲".repeat(400)}｜END-A`;
const memoryB = `记忆B：${"乙".repeat(400)}｜END-B`;

console.log("\n▶ H1 KV Cache 记忆注入路由");

await test("H1 不支持中途 system 补丁（false / 无 compat）：System Prompt 字节一致，记忆落 User Message 尾部", async () => {
  for (const model of [
    { provider: "custom", id: "m-false", compat: { supportsMidConvoSystemMessages: false } },
    { provider: "custom", id: "m-no-compat" },
  ]) {
    assert.equal(supportsMidConvoSystemMessages(model), false, `模型 ${model.id} 应判定为不支持`);

    const entry1 = makeEntry(model);
    const dynamic1 = agentManager.buildDynamicContext(entry1, "当前文件.md", memoryA);
    const entry2 = makeEntry(model);
    const dynamic2 = agentManager.buildDynamicContext(entry2, "当前文件.md", memoryB);

    assert.equal(dynamic1, dynamic2, "两轮不同记忆的 System/dynamic 文本必须字节一致（护住 KV Cache）");
    assert.ok(!dynamic1.includes("END-A") && !dynamic1.includes("系统记忆背景"), "动态上下文不得包含记忆正文");
    assert.equal(entry1.pendingMemoryInjection, null, "不支持模型不得写 pendingMemoryInjection");
    assert.equal(entry2.pendingMemoryInjection, null);
    assert.match(entry1.pendingUserMemoryText, /^\[系统记忆背景｜不是用户发言\]/);
    assert.ok(entry1.pendingUserMemoryText.includes(MEMORY_INJECTION_HEAD));
    assert.ok(entry1.pendingUserMemoryText.includes(MEMORY_INJECTION_TAIL));
    assert.ok(entry1.pendingUserMemoryText.includes("END-A"), "完整记忆（含尾部标记）应写入本轮 User Message 尾部");
    assert.ok(entry2.pendingUserMemoryText.includes("END-B"));
    assert.notEqual(entry1.pendingUserMemoryText, entry2.pendingUserMemoryText, "两轮记忆应在 User Message 尾部体现差异，而非 System Prompt");
  }
});

await test("H1 支持 compat 的模型仍走 sections.memory；User Message 不重复注入记忆", async () => {
  const model = { provider: "deepseek", id: "m-mid-convo", compat: { supportsMidConvoSystemMessages: true } };
  assert.equal(supportsMidConvoSystemMessages(model), true);
  const entry = makeEntry(model);
  const dynamic = agentManager.buildDynamicContext(entry, "", memoryA);
  assert.ok(!dynamic.includes("END-A"), "记忆不应进入 dynamic-context 文本");
  assert.equal(entry.pendingUserMemoryText, "", "支持模型不应把记忆拼到 User Message");
  assert.ok(entry.pendingMemoryInjection?.text?.includes("END-A"), "记忆应交给中途 system 补丁载荷");
  assert.equal(typeof entry.pendingMemoryInjection?.metrics?.injectedBytes, "number");
  // 桥接 compact/hardening：put 后可按最终 prompt 取出一次（扩展侧取后即删）。
  const { putMemoryInjection } = await import(serverUrl("server/记忆注入桥.mjs"));
  clearMemoryInjections();
  putMemoryInjection({ cwd: workspace, prompt: "final-prompt", text: entry.pendingMemoryInjection.text });
  const taken = takeMemoryInjection({ cwd: workspace, prompt: "final-prompt" });
  assert.ok(taken?.text?.includes("END-A"));
  assert.equal(takeMemoryInjection({ cwd: workspace, prompt: "final-prompt" }), null, "注入载荷只能取一次");
});

await test("H1 memoryRecall=false：两种模型都不注入记忆", async () => {
  process.env.OAW_MEMORY_RECALL = "0";
  reloadRuntimeFlags();
  try {
    for (const model of [
      { provider: "custom", id: "m-false", compat: { supportsMidConvoSystemMessages: false } },
      { provider: "deepseek", id: "m-mid-convo", compat: { supportsMidConvoSystemMessages: true } },
    ]) {
      const entry = makeEntry(model);
      const dynamic = agentManager.buildDynamicContext(entry, "", memoryA);
      assert.equal(entry.pendingMemoryInjection, null, `${model.id}: 关闭召回后不得注入 system 记忆`);
      assert.equal(entry.pendingUserMemoryText, "", `${model.id}: 关闭召回后不得注入 user 记忆`);
      assert.ok(!dynamic.includes("END-A"));
    }
  } finally {
    process.env.OAW_MEMORY_RECALL = "1";
    reloadRuntimeFlags();
  }
});

await test("H1 记忆拼接在 sections 渲染之后，不受 dynamic-context 6000 字截断影响", async () => {
  const source = read("server/agent.mjs");
  const renderIdx = source.indexOf("text = renderContextSections(sections);");
  const userMemIdx = source.indexOf("if (entry.pendingUserMemoryText)");
  assert.ok(renderIdx > 0 && userMemIdx > 0, "找不到 sections 渲染或 pendingUserMemoryText 拼接锚点");
  assert.ok(userMemIdx > renderIdx, "pendingUserMemoryText 必须在 sections 渲染之后追加，避免被 6000 字预算截断");
  // 对照组：同样的长文本若走 dynamic-context 段落预算，尾部会被截掉。
  const longMarker = "TRUNC-CONTROL-END";
  const rendered = renderContextSections(buildContextSections({
    dynamicContext: `${"很长的动态上下文".repeat(1200)}${longMarker}`,
    userText: "用户输入",
  }));
  assert.ok(!rendered.includes(longMarker), "对照组：dynamic-context 超预算时应发生截断（证明记忆必须走 User Message 尾部）");
});

console.log("\n▶ H2 前端流式节奏与打字机");

await test("H2 新节奏基线：180 字/秒 + 0.15s 追赶 + 零标点停顿", async () => {
  assert.equal(queue.TYPEWRITER_NORMAL_PER_SECOND, 180);
  assert.equal(queue.TYPEWRITER_CATCH_UP_WINDOW_SECONDS, 0.15);
  assert.deepEqual(queue.RHYTHM_PAUSE, { strong: 0, soft: 0 });
  const state = {};
  const first = queue.计算展示字符数({ remaining: 1, elapsedMs: 16, pending: "。", state });
  assert.equal(first, 1, "句号应正常揭示");
  assert.equal(state.pauseDebtMs, 0, "句末标点不得再累积停顿债");
  const afterPunct = queue.计算展示字符数({ remaining: 9, elapsedMs: 16, pending: "下一句继续", state });
  assert.ok(afterPunct > 0, "标点后不得整帧 0 字停顿");
});

function simulateReveal(text, { legacy = false } = {}) {
  let shown = 0;
  let frames = 0;
  const state = {};
  while (shown < text.length && frames < 2000) {
    const remaining = text.length - shown;
    if (!legacy) {
      const count = queue.计算展示字符数({ remaining, elapsedMs: 16, pending: text.slice(shown), state });
      shown += Math.max(0, count);
    } else {
      const normal = 55;
      const catchUp = Math.ceil(remaining / 0.6);
      const rate = Math.max(normal, catchUp);
      const catchingUp = catchUp > normal;
      let budgetMs = 16;
      if (!catchingUp) {
        const debt = Math.max(0, Number(state.pauseDebtMs) || 0);
        if (debt >= budgetMs) { state.pauseDebtMs = debt - budgetMs; frames += 1; continue; }
        budgetMs -= debt;
      }
      const count = Math.min(remaining, Math.max(1, Math.ceil(rate * budgetMs / 1000)));
      if (catchingUp) state.pauseDebtMs = 0;
      else {
        const last = text.charAt(shown + count - 1);
        state.pauseDebtMs = /[。！？!?…]/u.test(last) ? 120 : /[，,、；;：:]/u.test(last) ? 50 : 0;
      }
      shown += count;
    }
    frames += 1;
  }
  return { frames, ms: frames * 16 };
}

await test("H2 311 字与 1000 字揭示显著提速（相对旧 55 字/秒 + 0.6s 窗口）", async () => {
  for (const length of [311, 1000]) {
    const text = `${"字".repeat(length - 1)}。`;
    const next = simulateReveal(text);
    const old = simulateReveal(text, { legacy: true });
    assert.ok(next.ms < old.ms * 0.5, `${length} 字：新基线 ${next.ms}ms 应显著快于旧基线 ${old.ms}ms（< 50%）`);
    assert.ok(next.ms <= 800, `${length} 字：新基线应在 0.8s 内揭示完，实际 ${next.ms}ms`);
  }
  const firstFrame = queue.计算展示字符数({ remaining: 311, elapsedMs: 16, pending: "字".repeat(311) });
  assert.ok(firstFrame >= 25, `311 字首帧至少揭示 25 字，实际 ${firstFrame}`);
});

await test("H2 finishTextReveal 立即 flush 剩余 pending；useTypewriter total 变化不取消 rAF", async () => {
  const chat = read("client/src/components/ChatPanel.jsx");
  const start = chat.indexOf("const finishTextReveal = useCallback");
  assert.ok(start > 0, "找不到 finishTextReveal");
  const slice = chat.slice(start, start + 1400);
  assert.match(slice, /const chunk = state\.pending \|\| "";/, "终稿收尾必须取走剩余 pending");
  assert.match(slice, /state\.pending = "";/, "取走后必须清空 pending");
  assert.match(slice, /const blocks = 追加流式文本块\(\[\.\.\.\(m\.blocks \|\| \[\]\)\], chunk\);/, "剩余文本必须立即并入消息块");
  assert.match(slice, /status: agentErrorRef\.current \? "error" : "done"/, "全部文本落定后标记 done/error");
  assert.doesNotMatch(slice, /setTimeout\(/, "finishTextReveal 不得等待定时器慢慢揭示");
  assert.doesNotMatch(chat, /TYPEWRITER_NORMAL_PER_SECOND/, "ChatPanel 不应再引用旧的匀速常量");
  const settledStart = chat.indexOf("function SettledAnswerSlot");
  const settledEnd = chat.indexOf("function Message(", settledStart);
  const settled = chat.slice(settledStart, settledEnd > settledStart ? settledEnd : settledStart + 9000);
  assert.match(settled, /normalPerSecond: TYPEWRITER_CONCLUSION_NORMAL_PER_SECOND/, "结论区应使用独立的结论节奏常速（60 字/秒）");
  assert.match(settled, /catchUpWindowSeconds: TYPEWRITER_CONCLUSION_CATCH_UP_WINDOW_SECONDS/, "结论区应使用独立的结论追赶窗口（2.0s）");
  assert.match(settled, /initialShown/, "结论槽应从流式已揭示前缀续播（ADR 0071）");

  const hook = read("client/src/components/会话流/useTypewriter.jsx");
  assert.match(hook, /const totalRef = useRef\(total\);/, "total 应存入 ref");
  assert.match(hook, /const startRef = useRef\(null\);/, "应保存唤醒函数引用");
  assert.match(hook, /\}, \[enabled\]\);/, "rAF 循环 effect 只依赖 [enabled]");
  assert.match(hook, /if \(!enabled\) \{\s*const next = resolveTypewriterShown\(\{ totalLength: total\.length, shown: shownRef\.current, enabled: false \}\);\s*shownRef\.current = next;\s*setShown\(next\);\s*return;\s*\}/, "enabled=false 时文本变长应同步 shown 全文");
  assert.match(hook, /if \(shownRef\.current > total\.length\) \{\s*const next = resolveTypewriterShown\(\{ totalLength: total\.length, shown: shownRef\.current, enabled: true \}\);\s*shownRef\.current = next;\s*setShown\(next\);\s*return;\s*\}/, "enabled=true 且 total 变短时应 clamp shown");
  assert.match(hook, /if \(shownRef\.current < total\.length\) startRef\.current\?\.\(\);/, "total 变化仍只唤醒已有循环，不重建 Effect");
});

await test("H2 useTypewriter 行为单测：enabled=false 文本变长同步全文；total 变短 clamp", async () => {
  const { resolveTypewriterShown } = await import(serverUrl("client/src/会话流投影.js"));
  assert.equal(resolveTypewriterShown({ totalLength: 2, shown: 2, enabled: false }), 2);
  assert.equal(resolveTypewriterShown({ totalLength: 6, shown: 2, enabled: false }), 6, "enabled=false 时 fullText 变长必须同步全文长度（不得被 slice 截断）");
  assert.equal(resolveTypewriterShown({ totalLength: 3, shown: 8, enabled: true }), 3, "enabled=true 且 total 变短时必须 clamp 到新长度");
  assert.equal(resolveTypewriterShown({ totalLength: 8, shown: 3, enabled: true }), 3, "enabled=true 且文本变长时保持当前进度");
  assert.equal(resolveTypewriterShown({ totalLength: -1, shown: -5, enabled: true }), 0);
  const hook = read("client/src/components/会话流/useTypewriter.jsx");
  assert.match(hook, /import \{ advanceTypewriter, resolveTypewriterShown \} from "\.\.\/\.\.\/会话流投影\.js";/, "hook 应复用纯函数 resolveTypewriterShown");
});

console.log("\n▶ H3 准入期缓存与探针");

await test("H3 readSessionHeader 复用 readSessionHeaderCached；findSessionFile 先查 sessionIdIndex", async () => {
  const index = read("server/index.mjs");
  const readHeaderStart = index.indexOf("function readSessionHeader(found)");
  assert.ok(readHeaderStart > 0);
  const readHeader = index.slice(readHeaderStart, readHeaderStart + 400);
  assert.match(readHeader, /return readSessionHeaderCached\(found\) \|\| \{\};/, "readSessionHeader 必须复用首行指纹缓存");
  assert.doesNotMatch(readHeader, /fs\.readFileSync/, "readSessionHeader 不得整读 MB 级会话文件");

  const findStart = index.indexOf("function findSessionFile(id)");
  const findEnd = index.indexOf("function materializeWritableSession", findStart);
  const findBody = index.slice(findStart, findEnd);
  const indexHit = findBody.indexOf("const cachedIndex = sessionIdIndex.get(key);");
  const refresh = findBody.indexOf("const files = listSessionFiles();");
  const knownSkip = findBody.indexOf("if (isKnownUnpersistedSession(key)) return null;");
  assert.ok(indexHit > 0 && refresh > 0 && knownSkip > 0, "findSessionFile 缺少索引命中或未落盘短路锚点");
  assert.ok(indexHit < refresh && knownSkip < refresh, "索引命中与未落盘短路必须发生在全量 listSessionFiles 之前");
  assert.match(findBody, /const h = readSessionHeaderCached\(f\);/, "兜底按首行匹配必须使用 header 缓存");
  assert.doesNotMatch(findBody, /readSessionHeader\(f\)/, "兜底不得回退到整读 header");
  assert.match(index, /if \(!sessionFile \|\| !fs\.existsSync\(sessionFile\)\) return null;[\s\S]{0,200}?listRuns\(/, "新会话（未落盘）应跳过 previousOfficeRoute 的 listRuns 扫盘");
});

await test("H3 officecli 探针缓存 TTL 为 10 分钟（失败 30s）", async () => {
  const office = read("server/office.mjs");
  assert.match(office, /const OFFICECLI_PROBE_CACHE_TTL_MS = 10 \* 60 \* 1000;/, "成功探针 TTL 应为 10 分钟");
  assert.match(office, /const OFFICECLI_PROBE_FAIL_TTL_MS = 30_000;/, "失败探针 TTL 应为 30s");
  assert.match(office, /const ttl = result\.available \? OFFICECLI_PROBE_CACHE_TTL_MS : OFFICECLI_PROBE_FAIL_TTL_MS;/);
});

console.log("\n▶ H4 收尾 waitForFlush 与快照复用");

await test("H4 waitForFlush(needsFlushPoll:false) 首轮快照即返回数组（<100ms）并经 onSnapshot 回传", async () => {
  const ws = path.join(tmp, "workspace-waitflush");
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "既有.md"), "# 既有\n");
  const before = snapshotWorkspace(ws);
  fs.writeFileSync(path.join(ws, "新文件.md"), "# 新文件\n");
  let captured = null;
  const started = Date.now();
  const changes = await waitForFlush(before, ws, { needsFlushPoll: false, onSnapshot: (snap) => { captured = snap; } });
  const elapsed = Date.now() - started;
  assert.ok(Array.isArray(changes), "waitForFlush 必须保持数组返回值");
  assert.ok(changes.includes("新文件.md"), `变更集合应包含新文件：${JSON.stringify(changes)}`);
  assert.ok(elapsed < 100, `needsFlushPoll:false 应在首轮快照后立即返回，实际 ${elapsed}ms`);
  assert.ok(captured && typeof captured.files === "object", "onSnapshot 应回传最后一次快照");
  assert.ok(captured.files["新文件.md"], "回传快照应包含新增文件");
  const source = read("server/执行句柄.mjs");
  assert.match(source, /for \(let i = 0; i < 4; i\+\+\) \{\n\s*const snapshot = snapshotWorkspace\(workspace\);/, "必须保留 4 轮循环头与首轮即时快照契约");
});

const makeRun = (id, overrides = {}) => ({
  id,
  version: 2,
  status: "running",
  clientId: "c-harness",
  threadId: "t-harness",
  sessionId: "s-harness",
  cwd: workspace,
  task: { mode: "agent", goal: "测试快照复用" },
  steps: [],
  events: [{ seq: 1, type: "run_started", at: new Date().toISOString(), data: {} }],
  eventSeq: 1,
  before: snapshotWorkspace(workspace),
  after: null,
  artifacts: [],
  snapshotMode: "full",
  startedAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides,
});
const writeRun = (run) => {
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(path.join(runsDir, `${run.id}.json`), JSON.stringify(run));
};

await test("H4 finishRun 无暂存发布/无清理时复用 afterSnapshot", async () => {
  const id = "run_harness_reuse";
  const before = snapshotWorkspace(workspace);
  writeRun(makeRun(id, { before }));
  const marker = { root: workspace, capturedAt: "MARKER-REUSE", files: before.files, size: 0, truncated: false };
  const finished = finishRun(id, { status: "completed", summary: "完成", afterSnapshot: marker });
  assert.ok(finished);
  const raw = JSON.parse(fs.readFileSync(path.join(runsDir, `${id}.json`), "utf8"));
  assert.equal(raw.after?.capturedAt, "MARKER-REUSE", "无暂存/无清理时必须复用传入的 afterSnapshot（不重拍）");
  assert.equal(finished.status, "completed");
});

await test("H4 finishRun 有暂存发布时必须重拍 afterSnapshot（不复用旧快照）", async () => {
  const id = "run_harness_staged";
  const before = snapshotWorkspace(workspace);
  writeRun(makeRun(id, { before }));
  stageWrite({ runId: id, workspace, targetPath: path.join(workspace, "交付.md"), content: "# 交付\n", kind: "agent" });
  const marker = { root: workspace, capturedAt: "MARKER-STAGED", files: before.files, size: 0, truncated: false };
  const finished = finishRun(id, { status: "completed", summary: "完成", afterSnapshot: marker });
  assert.ok(finished);
  const raw = JSON.parse(fs.readFileSync(path.join(runsDir, `${id}.json`), "utf8"));
  assert.notEqual(raw.after?.capturedAt, "MARKER-STAGED", "有暂存发布时必须重拍快照，保证 after 真实反映发布结果");
  assert.ok(raw.after?.files?.["交付.md"], "重拍快照应包含已发布文件");
  assert.ok(fs.existsSync(path.join(workspace, "交付.md")), "暂存产物应发布到工作区");
  const artifacts = listRunArtifacts(getRun(id), workspace, raw.after);
  assert.ok(Array.isArray(artifacts));
});

console.log("\n▶ H5 Work 工具按域按需激活");

await test("H5 toolPolicyForMode('agent') 无参保持全量；普通问答仅激活核心组（<=25）", async () => {
  const policy = toolPolicyForMode("agent");
  assert.ok(policy.tools.length >= 60, `Work 全量白名单应保持完整，实际 ${policy.tools.length}`);
  const domainTools = new Set(Object.values(AGENT_TOOL_DOMAINS).flat());
  for (const domain of ["map", "browser", "chart", "canvas", "team", "cad", "ui"]) {
    assert.ok(Array.isArray(AGENT_TOOL_DOMAINS[domain]) && AGENT_TOOL_DOMAINS[domain].length > 0, `缺少域 ${domain}`);
    for (const name of AGENT_TOOL_DOMAINS[domain]) assert.ok(policy.tools.includes(name), `域工具 ${name} 必须在 agent 白名单中`);
  }
  const core = policy.tools.filter((name) => !domainTools.has(name));
  const plain = resolveActiveAgentTools({ mode: "agent", text: "你好，请帮我润色这段报告的文字。" });
  assert.equal(plain.length, core.length, "普通问答只应返回核心常驻工具");
  assert.ok(plain.length <= 25, `核心工具组应 <=25，实际 ${plain.length}`);
  assert.deepEqual(plain, policy.tools.filter((name) => core.includes(name)), "激活结果应按白名单顺序返回");
});

await test("H5 地图/浏览器/画布/图表意图与已打开模块激活对应域", async () => {
  const policy = toolPolicyForMode("agent");
  const allowed = new Set(policy.tools);
  const expectDomain = (list, domain) => {
    for (const name of AGENT_TOOL_DOMAINS[domain]) {
      if (allowed.has(name)) assert.ok(list.includes(name), `意图命中后应激活 ${domain} 工具 ${name}`);
    }
  };
  expectDomain(resolveActiveAgentTools({ mode: "agent", text: "帮我在 GIS 地图上标出公交线路与站点" }), "map");
  expectDomain(resolveActiveAgentTools({ mode: "agent", activeModule: "map", text: "继续" }), "map");
  expectDomain(resolveActiveAgentTools({ mode: "agent", text: "打开网页并截图一下这个网站" }), "browser");
  expectDomain(resolveActiveAgentTools({ mode: "agent", text: "帮我做一个创作画板设计稿" }), "canvas");
  expectDomain(resolveActiveAgentTools({ mode: "agent", text: "做一个可视化看板图表工作台" }), "chart");
  // 审查 P1-4：与 planTaskCapabilities 对齐的触发口径。
  expectDomain(resolveActiveAgentTools({ mode: "agent", text: "把这份 geojson 转成 od图" }), "map");
  expectDomain(resolveActiveAgentTools({ mode: "agent", text: "看看工作区里的文件", references: [{ kind: "file", target: "maps/demo.geojson" }] }), "map");
  expectDomain(resolveActiveAgentTools({ mode: "agent", text: "帮我看看这个附件", attachments: [{ name: "总平面.dwg" }] }), "cad");
  expectDomain(resolveActiveAgentTools({ mode: "agent", text: "读取 redline.dxf" }), "cad");
  expectDomain(resolveActiveAgentTools({ mode: "agent", text: "帮我核对红线图" }), "cad");
  expectDomain(resolveActiveAgentTools({ mode: "agent", text: "打开 https://example.com 看看" }), "browser");
  expectDomain(resolveActiveAgentTools({
    mode: "agent",
    text: "帮我梳理这份材料",
    capabilityPlan: { capabilities: [{ id: "team", status: "suggested" }] },
  }), "team");
  const plain = resolveActiveAgentTools({ mode: "agent", text: "你好" });
  assert.ok(!plain.some((name) => AGENT_TOOL_DOMAINS.map.includes(name)), "普通问答不应携带 map_* 等重型域工具");
});

await test("H5 同会话激活只增不减（previousTools 保留）；非 agent 模式不裁剪", async () => {
  const first = resolveActiveAgentTools({ mode: "agent", text: "看看地图图层与路网" });
  const second = resolveActiveAgentTools({ mode: "agent", text: "谢谢", previousTools: first });
  for (const name of first) assert.ok(second.includes(name), `previousTools 中的 ${name} 不得被移除`);
  const chat = resolveActiveAgentTools({ mode: "chat", text: "看看地图图层" });
  const chatPolicy = toolPolicyForMode("chat").tools;
  assert.deepEqual(chat, chatPolicy, "Chat 模式保持原有只读白名单，不做按域裁剪");
  const source = read("server/agent.mjs");
  assert.match(source, /previousTools: entry\.activatedAgentTools \|\| \[\]/, "Agent 应按会话累积激活集合");
  assert.match(source, /attachments: Array\.isArray\(entry\.task\?\.attachments\) \? entry\.task\.attachments : \[\]/, "审查 P1-4：Agent 应透传附件文件名");
  assert.match(source, /capabilityPlan: entry\.task\?\.capabilityPlan \|\| null/, "审查 P1-4：Agent 应透传已声明能力域信号");
  assert.match(source, /const domainFilterEnabled = String\(process\.env\.OAW_AGENT_TOOL_DOMAINS \?\? "1"\)\.toLowerCase\(\) !== "0";/, "应有环境变量回退全量开关");
  assert.match(source, /if \(entry\.mode === "agent" && domainFilterEnabled\) \{/, "Work 模式应按域过滤，其他模式保持原白名单");
});

console.log("\n▶ H6 snapshotHashCache 后台预热");

await test("H6 prewarm 异步预热：跳过隐藏目录与 node_modules，二次预热零重算且保留 SHA1 语义", async () => {
  const ws = path.join(tmp, "workspace-prewarm");
  fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
  fs.mkdirSync(path.join(ws, ".hidden"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  const contentA = "共享出行调查数据 A\n".repeat(40);
  const contentB = "交通规划报告 B\n".repeat(60);
  fs.writeFileSync(path.join(ws, "a.txt"), contentA, "utf8");
  fs.writeFileSync(path.join(ws, "sub", "b.txt"), contentB, "utf8");
  fs.writeFileSync(path.join(ws, ".hidden", "c.txt"), "hidden", "utf8");
  fs.writeFileSync(path.join(ws, "node_modules", "d.js"), "module.exports = 1;", "utf8");
  clearSnapshotHashCache(ws);

  const first = await prewarmSnapshotHashCache(ws, { batchSize: 1 });
  assert.equal(first.scanned, 2, `应只扫描可见的 2 个文件，实际 ${first.scanned}`);
  assert.equal(first.hashed, 2, `首次预热应计算 2 个文件哈希，实际 ${first.hashed}`);
  assert.equal(first.truncated, false);

  const second = await prewarmSnapshotHashCache(ws, { batchSize: 2 });
  assert.equal(second.scanned, 2);
  assert.equal(second.hashed, 0, "二次预热应全部命中缓存，不再重算 SHA1");

  const snap = snapshotWorkspace(ws);
  const sha1 = (text) => crypto.createHash("sha1").update(text).digest("hex");
  assert.equal(snap.files["a.txt"]?.hash, sha1(contentA), "a.txt 哈希必须保持 SHA1 语义");
  assert.equal(snap.files["sub/b.txt"]?.hash, sha1(contentB), "嵌套文件哈希必须保持 SHA1 语义");
  assert.ok(!snap.files[".hidden/c.txt"] && !snap.files["node_modules/d.js"], "隐藏目录与 node_modules 必须跳过");
  const index = read("server/index.mjs");
  assert.match(index, /void prewarmSnapshotHashCache\(getWorkspace\(\)\);/, "启动/切换工作区后应后台异步预热快照缓存");
});

console.log("\n▶ H7 事件写去锁 / 持久化防抖 / completeText 与记忆抽取");

await test("H7 默认单进程 appendEvent 不创建事件写锁文件；OAW_EVENT_MULTI_PROCESS=1 可回退文件锁", async () => {
  const originalOpenSync = fs.openSync;
  const lockOpens = [];
  fs.openSync = function patchedOpenSync(file, ...args) {
    if (String(file).includes("事件流写入.lock")) lockOpens.push(String(file));
    return originalOpenSync.call(fs, file, ...args);
  };
  try {
    delete process.env.OAW_EVENT_MULTI_PROCESS;
    const event = appendEvent({ clientId: "c-h7", threadId: "t-h7", runId: "run-h7-1", type: "run_started", data: { runId: "run-h7-1", task: { mode: "agent" } } });
    assert.ok(event && event.seq > 0, "事件应同步落盘并返回事件对象");
    assert.equal(lockOpens.length, 0, "默认单进程路径不得创建/打开事件写锁文件");

    process.env.OAW_EVENT_MULTI_PROCESS = "1";
    const event2 = appendEvent({ clientId: "c-h7", threadId: "t-h7", runId: "run-h7-2", type: "run_started", data: { runId: "run-h7-2", task: { mode: "agent" } } });
    assert.ok(event2 && event2.seq > event.seq, "多进程回退路径仍应正常落盘");
    assert.ok(lockOpens.length >= 1, "OAW_EVENT_MULTI_PROCESS=1 时应走旧文件锁路径");
  } finally {
    fs.openSync = originalOpenSync;
    delete process.env.OAW_EVENT_MULTI_PROCESS;
  }
  const listed = listEvents({ clientId: "c-h7", limit: 10 });
  assert.ok(listed.events.some((item) => item.runId === "run-h7-1"));
  const source = read("server/事件存储.mjs");
  assert.ok(source.includes('const multiProcess = /^(?:1|true|yes|on)$/i.test(String(process.env.OAW_EVENT_MULTI_PROCESS || ""));'), "应保留多进程回退开关");
});

await test("H7 运行时记录 trimAndPersist 为 300ms debounce；flushPersist 可立即刷盘", async () => {
  const recordFile = path.join(tmp, "debounced-runtime-records.json");
  const manager = new PiRuntimeManager({ recordFile });
  manager.records = [{ runtimeId: "rt-debounce", status: "idle", model: { provider: "testprov", id: "mem-model" } }];
  manager.trimAndPersist();
  assert.equal(fs.existsSync(recordFile), false, "trimAndPersist 不应同步写盘（需 debounce 合并）");
  manager.trimAndPersist();
  await sleep(380);
  assert.equal(fs.existsSync(recordFile), true, "300ms 后应落盘一次");
  const written = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  assert.ok(Array.isArray(written) && written.some((item) => item.runtimeId === "rt-debounce"));
  manager.records.push({ runtimeId: "rt-flush", status: "idle" });
  manager.trimAndPersist();
  manager.flushPersist();
  const flushed = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  assert.ok(flushed.some((item) => item.runtimeId === "rt-flush"), "flushPersist 应立即写盘");
  const source = read("server/Pi运行时管理.mjs");
  assert.match(source, /process\.once\("beforeExit", flushAll\)/, "退出前应注册刷盘钩子");
  assert.match(source, /process\.once\("exit", flushAll\)/, "审查 P2-4：process.exit() 需同步 exit 刷盘钩子");
  assert.doesNotMatch(source, /process\.once\("SIGINT", flushAll\)/, "审查 P2-4：不得直接监听 SIGINT，避免非 index 脚本首次 Ctrl+C 不退出");
  assert.doesNotMatch(source, /process\.once\("SIGTERM", flushAll\)/, "审查 P2-4：不得直接监听 SIGTERM");
  assert.match(source, /new WeakRef\(manager\)/, "审查 P2-4：persistHookManagers 应使用 WeakRef 避免持有短生命周期 manager");
});

await test("H7 审查 P2-4：无脏不写、只读加载不覆写、beforeExit+exit 连续 flush 不重复写盘", async () => {
  const cleanFile = path.join(tmp, "p2-4-clean-runtime-records.json");
  const cleanManager = new PiRuntimeManager({ recordFile: cleanFile });
  cleanManager.flushPersist();
  assert.equal(fs.existsSync(cleanFile), false, "无记录变更时 flushPersist 不得创建/覆写记录文件");

  const sentinel = `${JSON.stringify([{ runtimeId: "rt-keep", status: "idle" }], null, 2)}\n`;
  fs.writeFileSync(cleanFile, sentinel, "utf8");
  const readOnlyManager = new PiRuntimeManager({ recordFile: cleanFile });
  readOnlyManager.flushPersist();
  assert.equal(fs.readFileSync(cleanFile, "utf8"), sentinel, "只读加载后退出刷盘不得覆写现有记录文件");

  const dirtyFile = path.join(tmp, "p2-4-dirty-runtime-records.json");
  const dirtyManager = new PiRuntimeManager({ recordFile: dirtyFile });
  dirtyManager.records = [{ runtimeId: "rt-once", status: "idle" }];
  dirtyManager.trimAndPersist();
  dirtyManager.flushPersist();
  assert.ok(fs.readFileSync(dirtyFile, "utf8").includes("rt-once"), "有脏态时 flushPersist 必须写盘");
  const afterFlush = "SENTINEL-AFTER-FLUSH";
  fs.writeFileSync(dirtyFile, afterFlush, "utf8");
  dirtyManager.flushPersist();
  assert.equal(fs.readFileSync(dirtyFile, "utf8"), afterFlush, "已刷盘后再次 flush（beforeExit 后紧跟 exit）不得重复写盘");
});

await test("H7 completeText 走 modelRuntime().completeSimple 且不创建会话文件", async () => {
  const originalModelRuntime = piRuntimeManager.modelRuntime;
  const calls = [];
  const fakeModel = { provider: "testprov", id: "mem-model" };
  piRuntimeManager.modelRuntime = async () => ({
    getModel: (provider, id) => (provider === "testprov" && id === "mem-model" ? fakeModel : null),
    completeSimple: async (model, payload, options) => {
      calls.push({ model, payload, options });
      return { stopReason: "stop", content: [{ type: "text", text: "  {\"memories\":[]}  " }] };
    },
  });
  try {
    const result = await piRuntimeManager.completeText({
      model: "testprov/mem-model",
      system: "只输出 JSON",
      prompt: "本轮摘要",
      timeoutMs: 5000,
      maxTokens: 64,
    });
    assert.equal(result.text, "{\"memories\":[]}", "应提取并裁剪文本内容");
    assert.ok(result.latencyMs >= 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].payload.messages.map((item) => item.role), ["system", "user"]);
    assert.equal(calls[0].options.maxTokens, 64);
    await assert.rejects(() => piRuntimeManager.completeText({ model: "testprov/unknown", prompt: "x" }), /completeText 缺少可用模型/);
  } finally {
    piRuntimeManager.modelRuntime = originalModelRuntime;
  }
});

await test("H7 extractMemory 使用 completeText 轻量补全，不再调用 _create 重建完整 Runtime", async () => {
  const originalModelRuntime = agentManager.modelRuntime;
  const originalCompleteText = piRuntimeManager.completeText;
  const originalCreate = agentManager._create;
  let createCalls = 0;
  let captured = null;
  agentManager.modelRuntime = async () => ({ getModel: (provider, id) => ({ provider, id }) });
  piRuntimeManager.completeText = async (args) => { captured = args; return { text: "[{\"type\":\"project_fact\"}]", response: null, latencyMs: 1 }; };
  agentManager._create = async () => { createCalls += 1; throw new Error("extractMemory 不应创建完整 Runtime"); };
  try {
    const text = await agentManager.extractMemory({ workspace, userText: "用户问题内容", assistantText: "助手回答内容" });
    assert.equal(text, "[{\"type\":\"project_fact\"}]", "应返回 completeText 抽取文本");
    assert.equal(createCalls, 0, "extractMemory 不得调用 _create 重建 Pi Runtime");
    assert.equal(captured?.model?.provider, "testprov");
    assert.equal(captured?.model?.id, "mem-model");
    assert.match(String(captured?.system || ""), /JSON/);
    assert.ok(String(captured?.prompt || "").includes("用户问题内容"), "抽取 prompt 应包含本轮用户输入");
  } finally {
    agentManager.modelRuntime = originalModelRuntime;
    piRuntimeManager.completeText = originalCompleteText;
    agentManager._create = originalCreate;
  }
  const source = read("server/agent.mjs");
  const start = source.indexOf("async extractMemory(");
  const body = source.slice(start, source.indexOf("usageSnapshot(clientId)", start));
  assert.match(body, /piRuntimeManager\.completeText\(/, "extractMemory 必须经 Pi运行时管理.mjs 的 completeText 封装");
  assert.doesNotMatch(body, /this\._create\(/, "extractMemory 不应再调用 _create");
  const runtimeSource = read("server/Pi运行时管理.mjs");
  assert.match(runtimeSource, /completeSimple\(resolved, \{ messages \}/, "completeText 应使用无工具 completeSimple");
});

try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {}
await test("流式帧：窗口停帧时补刷，迟到 rAF 和取消不能二次写入", async () => {
  const saved = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  let frame;
  globalThis.requestAnimationFrame = (cb) => { frame = cb; return 1; };
  globalThis.cancelAnimationFrame = () => {};
  try {
    let count = 0;
    queue.调度流式帧(() => count++);
    await new Promise(resolve => setTimeout(resolve, 110));
    assert.equal(count, 1);
    frame(120);
    const cancel = queue.调度流式帧(() => count++);
    cancel();
    frame(125);
    assert.equal(count, 1);
    queue.调度流式帧(() => count++);
    frame(130);
    await new Promise(resolve => setTimeout(resolve, 110));
    assert.equal(count, 2);
  } finally {
    [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = saved;
  }
});

for (const size of [500, 5000]) {
  const state = {};
  let rest = size;
  let elapsed = 0;
  while (rest && elapsed < 1000) {
    rest -= queue.计算展示字符数({ remaining: rest, elapsedMs: 16, state });
    elapsed += 16;
  }
  assert.equal(rest, 0);
  assert.ok(elapsed <= 166, "突发积压须在追赶窗口加一帧内追平");
  // 2026-12-21（ADR 0071）：带 state 的揭示改为按时间累计余数进位求 floor，
  // 不再逐帧 ceil：180 字/秒 × 16ms = 2.88 → 2 字；余数 0.88 进入下一帧累计。
  assert.equal(queue.计算展示字符数({ remaining: 10, elapsedMs: 16, state }), 2, "追平后恢复普通速度（时间累计求 floor）");
  assert.equal(queue.计算展示字符数({ remaining: 10, elapsedMs: 16, state }), 3, "余数累计：下一帧 0.88+2.88=3.76 → 3 字");
}

console.log(failed ? "\n✗ Harness 提速与缓存稳定性回归存在失败" : "\n✓ Harness 提速与缓存稳定性回归全部通过");
process.exit(failed ? 1 : 0);
