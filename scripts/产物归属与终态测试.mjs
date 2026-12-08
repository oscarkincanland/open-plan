#!/usr/bin/env node
/**
 * 产物归属与 Run 终态回归：
 *   1. touchedPaths 同时含具体路径与 "." 时，只能按具体路径归属；
 *   2. 只有 "." 的写入只能得到 run-window（疑似），不得自动进入交付候选；
 *   3. Run 终态后到达的 agent_end/assistant_final 只能进 lateEvents，
 *      不得再进入 Run 事件流（否则前端会复活运行态）。
 *
 * 用法: node scripts/产物归属与终态测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "规聚产物归属-"));
process.env.OAW_RUNS_DIR = path.join(temp, "runs");
process.env.OAW_EVENT_DIR = path.join(temp, "events");
process.env.OAW_WRITE_LOCK_DIR = path.join(temp, "locks");

const {
  beginRun,
  finishRun,
  filterRunChanges,
  getRun,
  isCanvasInternalArtifactPath,
  isRunTerminal,
  recordRunEvent,
  validatableRunArtifacts,
} = await import("../server/runs.mjs");
const { validateStagedArtifacts } = await import("../server/执行句柄.mjs");
const { validateArtifacts } = await import("../server/产物验证.mjs");
const { isTempWorkPath, stageWrite } = await import("../server/写入协调.mjs");

// 前端归属口径（纯函数）必须与后端一致：run-window 仍归本轮，只有 unattributed 才是线索。
const { isAttributedChange } = await import("../client/src/产物类型.js");

const workspace = path.join(temp, "workspace");
fs.mkdirSync(workspace, { recursive: true });
fs.writeFileSync(path.join(workspace, "before.txt"), "before");

try {
  // 1. 具体路径 + "."：其他文件不得被吸收
  const run1 = beginRun({ clientId: "test", threadId: "t1", sessionId: "s1", cwd: workspace, task: { mode: "agent" } });
  fs.writeFileSync(path.join(workspace, "a.docx"), "A");
  fs.writeFileSync(path.join(workspace, "other-run.xlsx"), "OTHER");
  recordRunEvent(run1.id, "write_started", { path: "a.docx" });
  recordRunEvent(run1.id, "write_started", { path: "." });
  finishRun(run1.id, { status: "completed", summary: "case1" });
  const saved1 = getRun(run1.id);
  assert.deepEqual(saved1.artifacts.map((item) => item.path).sort(), ["a.docx"], "具体路径存在时不得吸收其他文件");
  assert.equal(saved1.artifacts[0].source, "write-ledger", "具体台账路径应为 write-ledger");
  assert.equal(saved1.artifacts[0].autoDeliverable, true, "台账确认的产物应可自动交付");

  // 2. 只有 "."：run-window 疑似，不得自动交付
  const run2 = beginRun({ clientId: "test", threadId: "t1", sessionId: "s1", cwd: workspace, task: { mode: "agent" } });
  fs.writeFileSync(path.join(workspace, "window.txt"), "W");
  recordRunEvent(run2.id, "write_started", { path: "." });
  finishRun(run2.id, { status: "completed", summary: "case2" });
  const saved2 = getRun(run2.id);
  const windowArtifact = saved2.artifacts.find((item) => item.path === "window.txt");
  assert.ok(windowArtifact, "工作区级写入应保留窗口内变更");
  assert.equal(windowArtifact.source, "run-window", "只有工作区级写入时来源应为 run-window");
  assert.equal(windowArtifact.autoDeliverable, false, "疑似变更不得自动进入交付候选");

  // 3. 终态围栏：迟到事件只进 lateEvents
  const late = recordRunEvent(run1.id, "agent_end", { turns: 1 });
  assert.equal(late, null, "终态后的事件不得再更新 Run 投影");
  const saved1b = getRun(run1.id);
  assert.ok((saved1b.lateEvents || []).some((item) => item.type === "agent_end"), "迟到事件应写入 lateEvents");
  assert.equal((saved1b.events || []).some((item) => item.type === "agent_end"), false, "迟到事件不得进入 Run 事件流");
  assert.equal(isRunTerminal(run1.id), true, "终态缓存应命中");

  // 4. filterRunChanges 纯函数回归
  const filtered = filterRunChanges(
    { touchedPaths: [".", "a.docx"], cwd: workspace },
    [{ path: "a.docx" }, { path: "other-run.xlsx" }],
  );
  assert.deepEqual(filtered.map((item) => item.path), ["a.docx"], "filterRunChanges 必须忽略 . 通配");

  // 5. 送检/产物清单口径（2026-11-11-010）：
  //    deleted 产物（重新导出覆盖旧文件）与画布内部文件不进送检清单
  const run5 = beginRun({ clientId: "test", threadId: "t3", sessionId: "s3", cwd: workspace, task: { mode: "agent" } });
  fs.writeFileSync(path.join(workspace, "will-delete.png"), "PNG");
  fs.mkdirSync(path.join(workspace, "designs", "od-demo", "project", "boards"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "designs", "od-demo", "exports"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "designs", "od-demo", "project", "canvas.json"), "{}");
  fs.writeFileSync(path.join(workspace, "designs", "od-demo", "operations.jsonl"), "{}\n");
  fs.writeFileSync(path.join(workspace, "designs", "od-demo", "exports", "成图.png"), "PNG");
  recordRunEvent(run5.id, "write_started", { path: "will-delete.png" });
  recordRunEvent(run5.id, "write_started", { path: "designs/od-demo/project/canvas.json" });
  recordRunEvent(run5.id, "write_started", { path: "designs/od-demo/operations.jsonl" });
  recordRunEvent(run5.id, "write_started", { path: "designs/od-demo/exports/成图.png" });
  fs.rmSync(path.join(workspace, "will-delete.png"));
  const run5Loaded = getRun(run5.id);
  const candidates5 = validatableRunArtifacts(run5Loaded, workspace);
  assert.ok(!candidates5.includes("will-delete.png"), "已删除（deleted）的产物不得再送检");
  assert.ok(!candidates5.includes("designs/od-demo/project/canvas.json"), "画布结构文件（project/**）不进送检清单");
  assert.ok(!candidates5.includes("designs/od-demo/operations.jsonl"), "画布审计文件（operations.jsonl）不进送检清单");
  assert.ok(candidates5.includes("designs/od-demo/exports/成图.png"), "画布导出文件是交付物，必须保留在送检清单");
  assert.equal(isCanvasInternalArtifactPath("designs/od-demo/project/boards/a.board.json"), true, "画板文件应判为画布内部文件");
  assert.equal(isCanvasInternalArtifactPath("designs/od-demo/exports/成图.png"), false, "导出文件不是画布内部文件");
  assert.equal(isCanvasInternalArtifactPath("reports/report.docx"), false, "非 designs 路径不受影响");

  // 6. 暂存临时文件不参与校验（2026-12-07-004 A1）：复现 run_36314e4f 的事故形态——
  //    staged 只有 .work 空文件，交付物是 workspace 直写；执行句柄过滤失败后 publishPaths=[]。
  //    改前：staged .work failed + publishPaths=[] → hasPublishable=false → failed；
  //    改后：staged 为空 + 直写 report.txt passed → completed。
  const run6 = beginRun({ clientId: "test", threadId: "t6", sessionId: "s6", cwd: workspace, task: { mode: "agent" } });
  stageWrite({ runId: run6.id, workspace, targetPath: path.join(workspace, ".work", "perf.html"), content: Buffer.from("", "utf8"), threadId: run6.threadId });
  fs.writeFileSync(path.join(workspace, "report.txt"), "通过", "utf8");
  recordRunEvent(run6.id, "write_started", { path: "report.txt" });
  const staged6 = validateStagedArtifacts(run6.id);
  assert.deepEqual(staged6.map((item) => item.path), [], ".work 空文件不得进入 staged 校验清单");
  const changed6 = validatableRunArtifacts(getRun(run6.id), workspace);
  assert.ok(changed6.includes("report.txt"), "直写交付物应进入送检清单");
  const validations6 = [...validateArtifacts(changed6, workspace), ...staged6];
  const publishPaths6 = []; // 镜像执行句柄：没有可发布的 staged 文件
  const finished6 = finishRun(run6.id, { status: "completed", validations: validations6, publishPaths: publishPaths6 });
  assert.equal(finished6.status, "completed", ".work 空文件不得把整轮判失败");
  assert.ok(!(finished6.validations || []).some((item) => String(item?.path || "").includes(".work")), "校验结果不得包含 .work");
  assert.equal(fs.readFileSync(path.join(workspace, "report.txt"), "utf8"), "通过", "真实交付物不应受影响");
  assert.equal(isTempWorkPath(".work/perf.html"), true, "根级 .work 是临时文件");
  assert.equal(isTempWorkPath("sub/.work/perf.html"), false, "本稿只覆盖根级 .work，嵌套缺口明确保留");

  // 7. 前端归属口径：run-window 仍归本轮（待确认），只有 unattributed / attributed:false 才是线索
  assert.equal(isAttributedChange({ source: "write-ledger" }), true, "台账写入归本轮");
  assert.equal(isAttributedChange({ source: "run-window" }), true, "运行窗口疑似变更仍归本轮（待确认）");
  assert.equal(isAttributedChange({ source: "run-window", confidence: "suspected" }), true, "suspected 只影响徽标，不排除归属");
  assert.equal(isAttributedChange({ source: "unattributed" }), false, "无写入证据的只能算线索");
  assert.equal(isAttributedChange({ source: "write-ledger", attributed: false }), false, "显式 attributed:false 优先");

  console.log("产物归属与终态测试：通过");
} finally {
  await new Promise((resolve) => setTimeout(resolve, 200));
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}
