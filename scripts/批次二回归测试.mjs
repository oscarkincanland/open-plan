#!/usr/bin/env node
/**
 * 第二批回归测试（F-V-1/2、VI-1、III-1/2 基础修复）。
 * 覆盖：
 *  1) scoreSkill 反向包含不再触发 ReferenceError；
 *  2) 写锁 actorId 隔离 + 暂存读覆盖层 + childEditTool 审批/读暂存接线；
 *  3) promptPromise 静默捕获 + 后台子代理接入统一后台任务/取消链；
 *  4) 地图弹窗 DOM textContent 构建 + styleHash 全文本哈希 + 区划字段动态匹配 + WebGL 丢失恢复条；
 *  5) MapPanel loadProject 项目/工作区切换序号保护。
 *
 * 用法: node scripts/批次二回归测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

console.log("\n▶ VI-1 技能检索反向包含");
const { scoreSkill, searchSkills } = await import("../server/技能检索.mjs");
await test("searchSkills('ppt制作') 不再抛 ReferenceError，命中名称并给出理由", () => {
  const hits = searchSkills([{ name: "ppt", description: "演示文稿", aliases: [] }], "ppt制作", { limit: 5 });
  assert.ok(hits.length >= 1, "应命中 ppt 技能");
  assert.equal(hits[0].name, "ppt");
  assert.ok(hits[0].score >= 40, `得分应 >=40，实际 ${hits[0].score}`);
  const direct = scoreSkill({ name: "ppt", description: "演示文稿" }, [{ token: "ppt制作", variants: ["ppt制作"] }]);
  assert.ok(direct && direct.score >= 40);
  assert.match(direct.reasons.join("；"), /名称包含：ppt/);
  assert.match(hits[0].matchReason, /名称(命中|包含)：ppt/);
});
await test("scoreSkill 反向包含分支：docx生成 与多词命中", () => {
  const direct = scoreSkill({ name: "docx", description: "文档" }, [{ token: "docx生成", variants: ["docx生成"] }]);
  assert.ok(direct && direct.score >= 40);
  assert.match(direct.reasons.join("；"), /名称包含：docx/);
  const multi = searchSkills([{ name: "pptx", description: "PowerPoint 演示文稿" }], "PPT 演示文稿", { limit: 3 });
  assert.ok(multi.length >= 1 && multi[0].name === "pptx");
  assert.doesNotThrow(() => searchSkills([{ name: "x", description: "无" }], "x不存在的后缀"));
});
await test("源码不再存在块外裸 name 插值", () => {
  const src = read("server/技能检索.mjs");
  assert.doesNotMatch(src, /名称包含：\$\{name\}/, "不得再引用未定义变量 name");
  assert.match(src, /const hitName = variant\.length >= 2[\s\S]{0,180}variant\.includes\(name\)/);
  assert.match(src, /名称包含：\$\{hitName\}/);
});

console.log("\n▶ F-V-1 子智能体写入一致性/并发隔离");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-batch2-"));
process.env.OAW_WRITE_LOCK_DIR = path.join(tmp, "locks");
process.env.OAW_RUNS_DIR = path.join(tmp, "runs");
const {
  acquireWriteLock, releaseWriteLock, stageWrite, stageWriteWithRetry, resolveReadablePath, releaseRunLocks,
} = await import("../server/写入协调.mjs");
const ws = path.join(tmp, "ws");
fs.mkdirSync(ws, { recursive: true });

await test("写锁 actorId：同 actor 可重入，同 Run 不同子代理冲突", () => {
  const target = path.join(ws, "shared.md");
  const main = acquireWriteLock({ workspace: ws, targetPath: target, runId: "run_actor", kind: "write" });
  const mainAgain = acquireWriteLock({ workspace: ws, targetPath: target, runId: "run_actor", kind: "edit" });
  assert.equal(mainAgain.reentrant, true);
  assert.equal(mainAgain.actorId, "main");
  assert.throws(
    () => acquireWriteLock({ workspace: ws, targetPath: target, runId: "run_actor", actorId: "subagent_a", kind: "write" }),
    (error) => error?.code === "WRITE_CONFLICT" && error.details?.ownerRunId === "run_actor" && error.details?.ownerActorId === "main",
  );
  releaseWriteLock(mainAgain);
  releaseWriteLock(main);
  const childA = acquireWriteLock({ workspace: ws, targetPath: target, runId: "run_actor", actorId: "subagent_a", kind: "write" });
  const childAAgain = acquireWriteLock({ workspace: ws, targetPath: target, runId: "run_actor", actorId: "subagent_a", kind: "edit" });
  assert.equal(childAAgain.reentrant, true);
  assert.throws(
    () => acquireWriteLock({ workspace: ws, targetPath: target, runId: "run_actor", actorId: "subagent_b", kind: "write" }),
    (error) => error?.code === "WRITE_CONFLICT" && error.details?.ownerActorId === "subagent_a",
  );
  releaseWriteLock(childAAgain);
  releaseWriteLock(childA);
  const next = acquireWriteLock({ workspace: ws, targetPath: target, runId: "run_actor", actorId: "subagent_b", kind: "write" });
  assert.equal(next.reentrant, false);
  releaseWriteLock(next);
});

await test("stageWrite actorId 暂存后，同 Run 的 edit 通过 resolveReadablePath 读到 A 的暂存版", async () => {
  const target = path.join(ws, "overlay.md");
  fs.writeFileSync(target, "disk-v1\n", "utf8");
  const staged = await stageWriteWithRetry({
    runId: "run_overlay", workspace: ws, targetPath: target, content: "staged-by-child-A\n", kind: "write", actorId: "subagent_a",
  });
  assert.equal(staged?.ok, true);
  const readable = resolveReadablePath({ runId: "run_overlay", workspace: ws, targetPath: target });
  assert.notEqual(path.resolve(readable), path.resolve(target), "应解析到暂存文件");
  assert.equal(fs.readFileSync(readable, "utf8"), "staged-by-child-A\n");
  // 不同 actor 在锁被占用时进入排队/冲突；释放后可继续暂存。
  const held = acquireWriteLock({ workspace: ws, targetPath: target, runId: "run_overlay", actorId: "subagent_a", kind: "write" });
  let conflict = null;
  try {
    acquireWriteLock({ workspace: ws, targetPath: target, runId: "run_overlay", actorId: "subagent_b", kind: "edit" });
  } catch (error) { conflict = error; }
  assert.equal(conflict?.code, "WRITE_CONFLICT");
  releaseWriteLock(held);
  const second = stageWrite({
    runId: "run_overlay", workspace: ws, targetPath: target, content: "staged-by-child-B\n", kind: "edit", actorId: "subagent_b",
  });
  assert.equal(second?.ok, true);
  releaseRunLocks("run_overlay");
});

await test("agent.mjs 接线：activeWriteContext 带 actorId；子代理 write/edit 用 childId；edit 审批+读暂存", () => {
  const src = read("server/agent.mjs");
  assert.match(src, /const activeWriteContext = \(kind = "agent", actorId = "main"\) => \{/);
  assert.match(src, /const subagentWriteContext = \(kind, actorId\) => \{/);
  const childEdit = src.slice(src.indexOf("const childEditTool ="), src.indexOf("// 批次 1：子代理的 read/write/edit"));
  assert.ok(childEdit.length > 100, "应定位到 childEditTool 块");
  assert.match(childEdit, /resolveSubagentReadablePath\(target\)/, "edit 读取应走暂存+realpath 校验");
  assert.match(childEdit, /requireToolApproval\(\{ entry, tool: "edit"/, "edit 写入应走统一审批");
  assert.match(childEdit, /subagentWriteContext\("edit", childId\)/, "edit 写入应携带 childId actorId");
  const childWrite = src.slice(src.indexOf("const childWriteTool ="), src.indexOf("const childEditTool ="));
  assert.match(childWrite, /subagentWriteContext\("write", childId\)/, "write 写入应携带 childId actorId");
  assert.match(childWrite, /requireToolApproval\(\{ entry, tool: "write"/);
});

console.log("\n▶ F-V-2 Promise.race 静默捕获 + 后台取消链");
await test("promptPromise/stallPromise 在 Promise.race 前挂静默 catch", () => {
  const src = read("server/agent.mjs");
  const promptPos = src.indexOf("const promptPromise = childSession.prompt(childPrompt);");
  const catchPos = src.indexOf("promptPromise.catch(() => {});", promptPos);
  const racePos = src.indexOf("await Promise.race(races);", promptPos);
  assert.ok(promptPos > 0 && catchPos > promptPos && racePos > catchPos, "catch 必须在 Promise.race 之前");
  assert.match(src, /stallPromise\.catch\(\(\) => \{\}\);/);
});
await test("后台子代理用 createJob(originRunId) + controller.signal + finishJob，并固化 originRunId", () => {
  const src = read("server/agent.mjs");
  assert.match(src, /const originRunId = entry\?\.activeRunId \|\| null;/);
  assert.match(src, /const backgroundJob = createJob\(\{[\s\S]{0,260}runId: originRunId \|\| ""[\s\S]{0,260}kind: "subagent"/);
  assert.match(src, /const backgroundSignal = backgroundJob\.controller\.signal;/);
  assert.match(src, /const backgroundRunner = makeRunner\(backgroundSignal\);/);
  assert.match(src, /void runOrchestration\(backgroundSignal, backgroundRunner\)/);
  assert.match(src, /finishJob\(backgroundJob,/);
  assert.match(src, /subagent_background_finished[\s\S]{0,800}runId: originRunId/);
  assert.match(src, /cancelRunJobs\(runId, "Run 已取消"/);
  assert.match(src, /entry\.backgroundSubagentJobs/);
});
await test("后台任务取消链：createJob(runId) 的 controller 信号在 cancelRunJobs 时触发", async () => {
  const jobsRoot = path.join(tmp, "jobs");
  process.env.OAW_JOBS_DIR = jobsRoot;
  const { createJob, finishJob, cancelRunJobs, resetJobsForTest } = await import("../server/后台任务.mjs");
  const job = createJob({ runId: "run_bg", kind: "subagent", command: "子代理(worker) 核验" });
  let aborted = false;
  job.controller.signal.addEventListener("abort", () => { aborted = true; }, { once: true });
  const cancelled = cancelRunJobs("run_bg", "Run 已取消");
  assert.equal(cancelled, 1);
  assert.equal(aborted, true);
  assert.equal(job.status, "cancelled");
  finishJob(job, { status: "completed" });
  assert.equal(job.status, "cancelled", "取消后不能被迟到完成覆盖");
  resetJobsForTest();
});

console.log("\n▶ F-III-1 / F-III-2 地图展示工具");
const { styleHash, createPopupTable, regionFieldCandidates, pickRegionField } = await import("../client/src/地图/地图展示工具.js");
await test("styleHash：等长颜色/线宽修改不再碰撞，完整文本参与哈希", () => {
  const a = JSON.stringify({ layers: [{ id: "r", paint: { "line-color": "#3b82f6" } }] });
  const b = a.replace("#3b82f6", "#ef4444");
  assert.equal(a.length, b.length, "构造等长差异");
  assert.notEqual(styleHash(a), styleHash(b), "等长颜色修改必须产生不同哈希");
  assert.notEqual(styleHash("a".repeat(500) + "x"), styleHash("a".repeat(500) + "y"), "200 字符后的修改也要生效");
  assert.equal(styleHash(a), styleHash(a), "同文本哈希稳定");
});
await test("createPopupTable：textContent 构建，恶意属性不会变成 HTML/脚本节点", () => {
  const created = [];
  const makeEl = (tag) => {
    const el = { tagName: tag.toUpperCase(), className: "", textContent: "", children: [], append(...nodes) { this.children.push(...nodes); } };
    created.push(el);
    return el;
  };
  const doc = { createElement: makeEl };
  const payload = '<img src=x onerror="globalThis.__xss=1">';
  const table = createPopupTable({ name: payload, empty: "", zero: 0, nested: { a: 1 } }, doc);
  assert.equal(table.tagName, "TABLE");
  assert.equal(table.className, "mp-pop");
  assert.equal(table.children.length, 3, "空字符串应跳过，0 与对象保留");
  const firstValue = table.children[0].children[1];
  assert.equal(firstValue.textContent, payload, "原样作为文本保存");
  assert.ok(created.every((el) => el.innerHTML === undefined), "不得使用 innerHTML");
  assert.ok(created.every((el) => !["IMG", "SCRIPT", "IFRAME"].includes(el.tagName)), "不得创建 HTML/脚本元素");
  assert.equal(firstValue.children?.length || 0, 0, "值单元格只能是纯文本，不得含子元素");
});
await test("roads-trunk 区划字段：候选为干净 UTF-8 并优先从已加载属性动态匹配", () => {
  assert.ok(regionFieldCandidates("roads-trunk").includes("区划编码"));
  assert.ok(!regionFieldCandidates("roads-trunk").some((item) => item.includes("�")), "不得包含乱码候选");
  assert.equal(pickRegionField("roads-trunk", [{ 区划编码: "330100", name: "x" }]), "区划编码");
  assert.equal(pickRegionField("roads-trunk", [{ XZQDM: "330100" }]), "XZQDM");
  assert.equal(pickRegionField("roads-trunk", [{ city_code: "330100" }]), "city_code");
  assert.equal(pickRegionField("roads-trunk", [{ unknown: "1" }]), null, "已加载属性不匹配时不硬编码错误字段");
  assert.equal(pickRegionField("roads-trunk", [], { fallback: true }), "区划编码");
  assert.equal(pickRegionField("roads-province", [], { fallback: true }), "XZQDM");
});
await test("MapViewer 接线：DOM 弹窗、WebGL 恢复条、动态字段、全量哈希", () => {
  const src = read("client/src/components/MapViewer.jsx");
  assert.ok(!src.includes("setHTML"), "不得使用 setHTML 拼接属性");
  assert.ok(!src.includes("区划编�"), "不得保留乱码字段");
  assert.match(src, /setDOMContent\(createPopupTable\(p, document\)\)/);
  assert.match(src, /webglcontextlost/);
  assert.match(src, /webglcontextrestored/);
  assert.match(src, /className="map-gl-lost"/);
  assert.match(src, /重新加载地图/);
  assert.match(src, /querySourceFeatures\?\.\(source\)/);
  assert.match(src, /pickRegionField\(source, propertySets\)/);
  assert.match(src, /import \{ styleHash, createPopupTable, regionFieldCandidates, pickRegionField \} from "\.\.\/地图\/地图展示工具\.js"/);
});
await test("MapPanel loadProject 序号保护：迟到项目/工作区响应不回填", () => {
  const src = read("client/src/components/MapPanel.jsx");
  assert.match(src, /const projectLoadSeqRef = useRef\(0\);/);
  assert.match(src, /const requestId = \+\+projectLoadSeqRef\.current;/);
  assert.match(src, /const p = await mapProject\(name, workspace\);\s*\n\s*if \(!isCurrent\(\)\) return;/);
  assert.match(src, /let registry = null;[\s\S]{0,180}if \(!isCurrent\(\)\) return;/);
  assert.match(src, /setCfg\(p\.config\);[\s\S]{0,500}setRegistry\(registry\);/);
});

try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
console.log(failed ? "\n批次二回归测试：存在失败" : "\n批次二回归测试：全部通过");
process.exitCode = failed ? 1 : 0;
