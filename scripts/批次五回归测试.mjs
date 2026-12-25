#!/usr/bin/env node
/**
 * 批次五回归（F-III-2 剩余 / F-III-3 / F-IV-2）：
 *   1. 事件协议双队列 O(1) 淘汰：语义/顺序/截断水位/性能；
 *   2. 地图批量草稿接口（≤20 条/4MB）、项目写串行队列、并发 confirmDraft+saveStyle 不丢字段；
 *   3. 共享图层清单单一事实源、真实本地矢量瓦片 source-layer 对齐、真实 roads-trunk 字段；
 *   4. MapViewer 加载恢复/隐藏暂停轮询/只读不保留绘制缓冲、MapPanel 切换清旧态与重试；
 *   5. ChatTimeline 重绑降噪、ChatPanel 运行中对账轻量字段与待办引用稳定。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as map from "../server/map.mjs";
import { BUILTIN_LAYER_IDS, isSharedLayerId } from "../server/图层仓库.mjs";
import { pickRegionField, regionFieldCandidates } from "../client/src/地图/地图展示工具.js";
import { pushChannelEvent } from "../server/事件协议.mjs";
import * as todoSync from "../client/src/待办同步.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
};

console.log("\n▶ F-IV-2 事件协议双队列淘汰");
await test("溢出优先淘汰最早增量并保留生命周期/原顺序/maxEvictedId", async () => {
  const channel = { history: [], seq: 0, historyLimit: 10, maxEvictedId: 0 };
  const push = (type) => pushChannelEvent(channel, { id: ++channel.seq, type, at: "x", data: {} });
  push("tool_start");
  for (let i = 0; i < 30; i += 1) push("token");
  push("tool_end");
  push("assistant_final");
  push("run_finished");
  assert.equal(channel.history.length, 10);
  const types = channel.history.map((item) => item.type);
  for (const type of ["tool_start", "tool_end", "assistant_final", "run_finished"]) assert.ok(types.includes(type), `${type} 必须保留`);
  const ids = channel.history.map((item) => item.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "历史必须按原顺序返回");
  assert.ok(channel.maxEvictedId >= 1, "应记录被淘汰最大 id");
  assert.ok(Array.isArray(channel.history), "history 保持数组形态");
});
await test("全生命周期 FIFO 与 10k 增量淘汰 O(1) 性能", async () => {
  const fifo = { history: [], seq: 0, historyLimit: 5, maxEvictedId: 0 };
  for (let i = 0; i < 8; i += 1) pushChannelEvent(fifo, { id: ++fifo.seq, type: "turn_started", at: "x", data: {} });
  assert.deepEqual(fifo.history.map((item) => item.id), [4, 5, 6, 7, 8]);
  assert.equal(fifo.maxEvictedId, 3);
  const big = { history: [], seq: 0, historyLimit: 4000, maxEvictedId: 0 };
  for (let i = 0; i < 500; i += 1) pushChannelEvent(big, { id: ++big.seq, type: "tool_start", data: {} });
  for (let i = 0; i < 1000; i += 1) pushChannelEvent(big, { id: ++big.seq, type: "token", data: {} });
  const started = process.hrtime.bigint();
  for (let i = 0; i < 10000; i += 1) pushChannelEvent(big, { id: ++big.seq, type: "token", data: {} });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(big.history.length, 4000);
  assert.ok(elapsedMs < 80, `10k 淘汰应远快于旧 O(n²)（实际 ${elapsedMs.toFixed(2)}ms）`);
  console.log(`    perf 10k evict=${elapsedMs.toFixed(2)}ms`);
});

console.log("\n▶ F-III-3 地图批量草稿与写队列");
const NAME = `probe-b5-${Date.now().toString(36)}`;
let projectDir = null;
try {
  map.createProject({ project: NAME, name: "批次五探针", kind: "blank" });
  projectDir = map.projectDir(NAME);
  const pointFC = {
    type: "FeatureCollection",
    features: [
      { type: "Feature", properties: { name: "甲", 区划编码: "330100" }, geometry: { type: "Point", coordinates: [120.1, 29.3] } },
      { type: "Feature", properties: { name: "乙", 区划编码: "330100" }, geometry: { type: "Point", coordinates: [120.2, 29.4] } },
    ],
  };
  for (let i = 0; i < 20; i += 1) {
    map.createDraft(NAME, { id: `draft-${String(i).padStart(2, "0")}`, name: `草稿${i}`, geometryType: "point", geojson: pointFC });
  }
  await test("20 条草稿一次返回完整 GeoJSON（≤20 条/4MB），超限截断", async () => {
    const result = map.listDraftsDetailed(NAME, {});
    assert.equal(result.total, 20);
    assert.equal(result.drafts.length, 20);
    assert.equal(result.detailed, 20);
    assert.equal(result.truncated, false);
    for (const item of result.drafts) assert.ok(item.geojson?.features?.length === 2, "每条应带完整 geojson");
    assert.equal(map.listDrafts(NAME).some((item) => "geojson" in item), false, "默认列表仍只返回摘要");
    map.createDraft(NAME, { id: "draft-20", name: "草稿20", geometryType: "point", geojson: pointFC });
    const over = map.listDraftsDetailed(NAME, {});
    assert.equal(over.truncated, true);
    assert.equal(over.detailed, 20, "默认最多 20 条带几何");
    assert.equal(over.drafts.length, 21, "其余仍返回摘要供回退详情");
    assert.equal("geojson" in over.drafts[20], false);
    const finite = map.listDraftsDetailed(NAME, { maxBytes: 64 * 1024 });
    assert.ok(finite.drafts.length === 21);
  });
  await test("并发 confirmDraft + 旧快照 saveStyle 两顺序均不丢字段", async () => {
    const before = map.getProject(NAME);
    const staleStyle = { ...before.style, name: "saved-marker" };
    const pending = map.confirmDraft(NAME, "draft-00", { layerId: "confirmed-a", layerName: "固化A" });
    assert.equal(map.saveStyle(NAME, staleStyle), true);
    await pending;
    let after = map.getProject(NAME);
    assert.equal(after.style.name, "saved-marker");
    assert.ok(after.style.layers.some((l) => l.id === "confirmed-a"), "新图层样式不能丢");
    assert.ok(after.style.sources["confirmed-a"], "新图层 source 不能丢");
    assert.ok(after.config.layers.some((l) => l.id === "confirmed-a" && l.source?.kind === "draft"), "config 来源不能丢");
    assert.equal(map.readDraft(NAME, "draft-00"), null, "固化后草稿应删除");
    const stale2 = { ...map.getProject(NAME).style, name: "saved-marker-2" };
    await map.confirmDraft(NAME, "draft-01", { layerId: "confirmed-b", layerName: "固化B" });
    map.saveStyle(NAME, stale2);
    after = map.getProject(NAME);
    assert.equal(after.style.name, "saved-marker-2");
    assert.ok(after.style.layers.some((l) => l.id === "confirmed-b"));
    assert.ok(after.config.layers.some((l) => l.id === "confirmed-b"));
  });
  await test("并发固化串行队列化且共享图层拒绝固化", async () => {
    await Promise.all([
      map.confirmDraft(NAME, "draft-02", { layerId: "parallel-c", layerName: "并发C" }),
      map.confirmDraft(NAME, "draft-03", { layerId: "parallel-d", layerName: "并发D" }),
    ]);
    const after = map.getProject(NAME);
    for (const id of ["parallel-c", "parallel-d"]) {
      assert.ok(after.style.layers.some((l) => l.id === id), `${id} 样式应保留`);
      assert.ok(after.config.layers.some((l) => l.id === id), `${id} 配置应保留`);
    }
    map.createDraft(NAME, { id: "draft-shared", name: "共享冲突", geometryType: "point", geojson: pointFC });
    await assert.rejects(() => map.confirmDraft(NAME, "draft-shared", { layerId: "highways" }), (error) => error.code === "MAP_SHARED_DENIED");
    assert.equal(isSharedLayerId("highways", null), true);
    assert.equal(BUILTIN_LAYER_IDS.has("roads-trunk"), true);
  });
  await test("本地矢量瓦片 source-layer 与 style 一致（真实 PBF 解码）", async () => {
    const tilesDir = path.join(projectDir, "tiles", "confirmed-a");
    const findTile = (dir) => {
      const stack = [dir];
      while (stack.length) {
        const current = stack.pop();
        let entries = [];
        try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          const full = path.join(current, entry.name);
          if (entry.isFile() && entry.name.endsWith(".pbf")) return full;
          if (entry.isDirectory()) stack.push(full);
        }
      }
      return null;
    };
    const tileFile = findTile(tilesDir);
    assert.ok(tileFile, "导入后应生成本地 PBF 瓦片");
    const buf = fs.readFileSync(tileFile);
    const names = [];
    let pos = 0;
    const varint = () => { let value = 0; let shift = 0; for (;;) { const b = buf[pos++]; value |= (b & 0x7f) << shift; if (!(b & 0x80)) break; shift += 7; } return value; };
    while (pos < buf.length) {
      const key = varint(); const field = key >> 3; const wire = key & 7;
      if (wire === 0) { varint(); continue; }
      if (wire === 2) {
        const len = varint(); const start = pos; pos += len;
        if (field === 3) {
          let lp = start; const end = start + len;
          const lv = () => { let v = 0; let s = 0; for (;;) { const b = buf[lp++]; v |= (b & 0x7f) << s; if (!(b & 0x80)) break; s += 7; } return v; };
          while (lp < end) {
            const k = lv(); const f = k >> 3; const w = k & 7;
            if (w === 0) { lv(); continue; }
            if (w === 2) { const l = lv(); const ds = lp; lp += l; if (f === 1) names.push(buf.subarray(ds, ds + l).toString("utf8")); }
            else if (w === 1) lp += 8; else if (w === 5) lp += 4; else break;
          }
        }
      } else if (wire === 1) pos += 8; else if (wire === 5) pos += 4; else break;
    }
    assert.deepEqual([...new Set(names)], ["confirmed-a"], "PBF 顶层图层名必须等于图层 id");
    const proj = map.getProject(NAME);
    const styleLayer = proj.style.layers.find((layer) => layer.id === "confirmed-a");
    assert.ok(styleLayer, "style 应包含固化图层");
    assert.equal(styleLayer["source-layer"], "confirmed-a", "style source-layer 必须与真实瓦片图层名一致");
    assert.equal(proj.style.sources["confirmed-a"]?.type, "vector");
  });
} finally {
  if (projectDir) fs.rmSync(projectDir, { recursive: true, force: true });
}

console.log("\n▶ F-III-2 展示工具与接线");
await test("真实 roads-trunk 历史字段（尾部替换符）与干净 UTF-8 均可匹配", async () => {
  assert.equal(pickRegionField("roads-trunk", [{ 区划编码: "330326" }]), "区划编码");
  assert.equal(pickRegionField("roads-trunk", [{ "区划编\uFFFD": "330326" }]), "区划编\uFFFD");
  assert.equal(pickRegionField("roads-trunk", [{ XZQDM: "330326" }]), "XZQDM");
  assert.equal(regionFieldCandidates("roads-trunk").some((item) => item.includes("\uFFFD")), false);
  const mapSrc = read("server/map.mjs");
  assert.ok(!mapSrc.includes("const builtinShared = ["), "共享清单不得再硬编码第二份");
  assert.match(mapSrc, /isSharedLayerId\(targetId, config\)/);
  assert.match(mapSrc, /export function isSharedLayerId/);
});
await test("MapViewer：只读不保留绘制缓冲、隐藏暂停轮询、切换/加载恢复守卫", async () => {
  const src = read("client/src/components/MapViewer.jsx");
  assert.match(src, /preserveDrawingBuffer: !readOnly/);
  assert.match(src, /document\.hidden/);
  assert.match(src, /visibilitychange/);
  assert.match(src, /styleRequestSeqRef/);
  assert.match(src, /if \(disposed \|\| requestId !== styleRequestSeqRef\.current/);
  assert.match(src, /setLoadError\("地图样式加载失败，请重试"\)/);
  assert.match(src, /querySourceFeatures\?\.\(source, layer\["source-layer"\]/);
});
await test("MapPanel/MiniMapPreview/api：批量草稿、切换清旧态、加载失败重试", async () => {
  const panel = read("client/src/components/MapPanel.jsx");
  assert.match(panel, /item\.geojson/);
  assert.match(panel, /projectLoadError/);
  assert.match(panel, /重试加载项目/);
  assert.match(panel, /projectDataKeyRef/);
  assert.match(panel, /setCfg\(null\)/);
  assert.match(panel, /const p = await mapProject\(name, workspace\);/);
  const mini = read("client/src/components/MiniMapPreview.jsx");
  assert.match(mini, /if \(draft\.geojson\) return/);
  assert.match(mini, /await mapDrafts\(project\)/);
  assert.match(mini, /await mapDraft\(project, draft\.id\)/);
  const api = read("client/src/api.js");
  assert.match(api, /params\.set\("includeGeojson", "1"\)/);
  assert.match(api, /options\.fields/);
  const index = read("server/index.mjs");
  assert.match(index, /includeGeojson/);
  assert.match(index, /listDraftsDetailed/);
  assert.match(index, /saveStyleQueued/);
  assert.match(index, /fields \|\| ""\) === "todo"/);
  const mapSrc = read("server/map.mjs");
  assert.match(mapSrc, /MAP_DRAFT_BATCH_MAX = 20/);
  assert.match(mapSrc, /MAP_DRAFT_BATCH_MAX_BYTES = 4 \* 1024 \* 1024/);
  assert.match(mapSrc, /atomicWriteJson\(MAP_SETTINGS_LOCAL_PATH/);
  assert.match(mapSrc, /withProjectWrite/);
  assert.match(mini, /MAX_PREVIEW_DRAFTS = 20/);
});

console.log("\n▶ F-IV-2 前端轮询与重排降噪");
await test("ChatTimeline 仅在消息条数变化时重绑滚动监听", async () => {
  const src = read("client/src/components/ChatTimeline.jsx");
  assert.match(src, /\}, \[containerRef, messages\.length\]\);/);
  assert.doesNotMatch(src, /\}, \[containerRef, messages\]\);/);
});
await test("ChatPanel 对账轻量字段 + 待办浅比较 + 900ms 条件轮询保持", async () => {
  const src = read("client/src/components/ChatPanel.jsx");
  assert.match(src, /getRun\(runId, \{ fields: "todo" \}\)/);
  assert.match(src, /setTodoItems\(\(previous\) =>/);
  assert.match(src, /const timer = shouldReconcile \? window\.setInterval\(refresh, 900\) : null;/);
  assert.match(src, /if \(timer\) window\.clearInterval\(timer\);/);
  const api = read("client/src/api.js");
  assert.match(api, /if \(options\.fields\) params\.set\("fields"/);
  const index = read("server/index.mjs");
  assert.match(index, /fields \|\| ""\) === "todo"/);
  assert.match(index, /getRun\(req\.params\.id, \{ fields: todoOnly \? "todo" : "" \}\)/);
  assert.match(read("server/runs.mjs"), /todoVersion: run\.todoVersion/);
});

// 行为回归：直接执行 ChatPanel.jsx 的真实对账 effect，mock refs/getRun/计时器。
const chatPanelLines = read("client/src/components/ChatPanel.jsx").split("\n");
const staleMarkerIdx = chatPanelLines.findIndex((line) => line.includes("isStaleRunResponse = (targetRunId)"));
assert.ok(staleMarkerIdx >= 0, "未找到 ChatPanel 对账 effect（行号漂移？）");
const reconcileEffectStart = (() => {
  for (let i = staleMarkerIdx; i >= 0; i -= 1) if (chatPanelLines[i].includes("useEffect(() => {")) return i;
  return -1;
})();
assert.ok(reconcileEffectStart >= 0, "未找到 ChatPanel 对账 effect 起始");
const reconcileEffectEnd = (() => {
  for (let i = staleMarkerIdx; i < chatPanelLines.length; i += 1) if (chatPanelLines[i].includes("replayFlagsTick, bindRunAnchor")) return i;
  return -1;
})();
assert.ok(reconcileEffectEnd >= 0, "未找到 ChatPanel 对账 effect 结束");
const reconcileEffectCode = chatPanelLines.slice(reconcileEffectStart, reconcileEffectEnd + 1).join("\n");

function makeReconcileO({ events = [], restoreRunId = "", runId = "run-123" } = {}) {
  const ref = (initial) => ({ current: initial });
  const o = {
    ...todoSync,
    clientId: "C",
    threadId: "T",
    workspace: "W",
    busy: true,
    runState: { runId, status: "running" },
    replayFlagsTick: 0,
    window: {
      addEventListener() {},
      removeEventListener() {},
      setInterval(fn) { o.intervalFn = fn; return 1; },
      clearInterval() {},
      dispatchEvent() {},
    },
    useEffect: (f) => { o._cleanup = f(); },
    normalizeUiMode: () => "",
    FLOW_EVENT_TYPES: new Set(["run_admitted", "turn_started", "tool_start", "tool_end"]),
    RUN_HEAD_FLOW_TYPES: new Set(["runtime_connecting", "run_admitting", "run_admitted", "capability_plan", "memory_recall_started", "model_request_started", "agent_started"]),
    PROBE_PASSTHROUGH_EVENT_TYPES: new Set(),
    listRuns: async () => ({ runs: [] }),
    getRun: async () => null,
    ensureLiveBubble: () => {},
    replaceExecutionEvents: () => {},
    eventHandlerRef: { current: () => {} },
    finishedRunIdsRef: ref(new Set()),
    replayProbedThreadsRef: ref(new Set()),
    replayProbeRef: ref(null),
    replayBufferRef: ref([]),
    probeLiveRunRef: ref(null),
    activeRunIdRef: ref(runId),
    todoSyncRef: ref(null),
    executionEventsRef: ref(events),
    runInProgressRef: ref(true),
    awaitingPromptRunRef: ref(false),
    unanchoredEventsRef: ref(new Map()),
    runEventsRestoreRef: ref(restoreRunId),
    reconciledRunIdsRef: ref(new Set()),
    usageEventVersionRef: ref(0),
    flushUnanchoredRunEvents: () => {},
    bindRunAnchor: () => {},
    todoItems: [],
    setTodoItems: (v) => { o.todoItems = typeof v === "function" ? v(o.todoItems || []) : v; },
    setBusy: (v) => { o.busy = v; },
    setRunState: (f) => { o.runState = typeof f === "function" ? f(o.runState) : f; },
    calls: [],
    replaceCalls: 0,
  };
  o.ensureLiveBubble = () => {};
  o.replaceExecutionEvents = (v) => {
    const next = typeof v === "function" ? v(o.executionEventsRef.current) : v;
    o.executionEventsRef.current = next || [];
    o.replaceCalls += 1;
  };
  o.getRun = async (id, opts = {}) => {
    o.calls.push({ id, fields: opts.fields || "FULL" });
    const baseRun = {
      id,
      status: "running",
      todoVersion: 2,
      todos: [{ id: "t1", title: "计划", status: "in_progress" }],
      steps: [],
    };
    if (opts.fields === "todo") return { run: baseRun };
    return {
      run: {
        ...baseRun,
        events: [
          { type: "run_admitted", seq: 1, at: "2026-01-01T00:00:00.000Z", data: {} },
          { type: "turn_started", seq: 2, at: "2026-01-01T00:00:01.000Z", data: { turnIndex: 1 } },
        ],
      },
    };
  };
  return o;
}
const runReconcileEffect = (o) => new Function("o", "with(o){ " + reconcileEffectCode + " }")(o);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await test("ChatPanel 运行中已恢复头事件：4 轮对账仅 4 次 fields=todo、0 次完整 Run", async () => {
  const o = makeReconcileO({
    events: [{ type: "run_admitted", seq: 1, key: "run:run-123:1", data: {} }],
    restoreRunId: "run-123",
  });
  runReconcileEffect(o);
  await sleep(20);
  for (let i = 0; i < 3; i += 1) await o.intervalFn();
  assert.equal(o.calls.length, 4, `4 轮对账应只发 4 次请求（实际 ${o.calls.length}）`);
  assert.equal(o.calls.filter((call) => call.fields === "todo").length, 4, "4 轮均应为 fields=todo");
  assert.equal(o.calls.filter((call) => call.fields === "FULL").length, 0, "有头事件时不得再拉完整 Run");
  assert.equal(o.replaceCalls, 0, "有头事件时不得整段重放");
  assert.ok(JSON.stringify(o.todoItems || []).includes("计划"), "函数式 setter 应落地 todos");
});

await test("ChatPanel 运行中缺头事件：补拉 1 次完整 Run 恢复，后续轮询不再重拉", async () => {
  const o = makeReconcileO({ events: [], restoreRunId: "" });
  runReconcileEffect(o);
  await sleep(20);
  assert.equal(o.calls.filter((call) => call.fields === "todo").length, 1, "首轮应先发 fields=todo");
  assert.equal(o.calls.filter((call) => call.fields === "FULL").length, 1, "缺头应补拉 1 次完整 Run");
  assert.equal(o.replaceCalls, 1, "缺头应执行一次整段恢复");
  assert.equal(o.executionEventsRef.current[0]?.type, "run_admitted", "恢复后事件应以头事件开始");
  assert.equal(o.runEventsRestoreRef.current, "run-123", "应记住本轮已恢复");
  for (let i = 0; i < 3; i += 1) await o.intervalFn();
  assert.equal(o.calls.filter((call) => call.fields === "todo").length, 4, "后续轮询仍只发 fields=todo");
  assert.equal(o.calls.filter((call) => call.fields === "FULL").length, 1, "恢复后不得重复拉完整 Run");
  assert.equal(o.replaceCalls, 1, "恢复后不得重复整段重放");
});

await test("ChatPanel 运行中仅剩尾部事件（缺头）：仍触发完整 Run 恢复", async () => {
  const o = makeReconcileO({
    events: [{ type: "turn_started", seq: 5, key: "run:run-123:5", data: { turnIndex: 2 } }],
    restoreRunId: "",
  });
  runReconcileEffect(o);
  await sleep(20);
  assert.equal(o.calls.filter((call) => call.fields === "FULL").length, 1, "仅剩尾部事件应补拉完整 Run");
  assert.equal(o.replaceCalls, 1, "缺头应整段恢复");
  assert.equal(o.executionEventsRef.current[0]?.type, "run_admitted", "恢复后事件应回到头事件");
  await o.intervalFn();
  assert.equal(o.calls.filter((call) => call.fields === "FULL").length, 1, "恢复后下一次对账不再拉完整 Run");
  assert.equal(o.replaceCalls, 1, "恢复后不得重复重放");
});

console.log(failed ? "\n批次五回归测试：存在失败" : "\n批次五回归测试：全部通过");
process.exitCode = failed ? 1 : 0;
