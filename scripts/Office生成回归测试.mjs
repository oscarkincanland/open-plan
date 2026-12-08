#!/usr/bin/env node
/**
 * Office 生成回归测试（O-04 / O-17 / O-18 / O-19 / O-21 / O-22）。
 * 覆盖：blocks v2 版式一致性、目录/页码后处理、旧 blocks 兼容、批量/截图参数、流水线端到端。
 *
 * 用法: node scripts/Office生成回归测试.mjs
 * 退出码: 0 通过，1 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { buildDocxFromBlocks, needsCli, runNativeOfficeCommand, markdownToBlocks } from "../server/文档引擎.mjs";
import { runDocxQa } from "../server/office规范/验收规则.mjs";
import { runEditorialPipeline } from "../server/编辑流水线.mjs";
import { buildBatchArgs, buildScreenshotArgs } from "../server/office.mjs";

let failed = 0;
const test = (name, fn) => Promise.resolve().then(fn).then(
  () => console.log(`  ✓ ${name}`),
  (error) => { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); },
);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-gen-"));
const blocks = [
  { type: "heading", text: "第一章 概述", level: 1 },
  { type: "paragraph", text: "这是正文段落，用于验证中文首行缩进、行距与字号设置是否稳定。" },
  { type: "table", rows: [["项目", "数值"], ["投资", "100"]] },
];

async function readXml(file, name = "word/document.xml") {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const entry = zip.file(name);
  return entry ? entry.async("string") : "";
}

function layoutSnapshot(xml) {
  const sizes = [...new Set([...xml.matchAll(/<w:sz\b[^>]*w:val="(\d+)"/g)].map((m) => m[1]))].sort();
  const lines = [...new Set([...xml.matchAll(/<w:spacing\b[^>]*w:line="(\d+)"/g)].map((m) => m[1]))].sort();
  const indents = [...new Set([...xml.matchAll(/<w:ind\b[^>]*w:firstLine="(\d+)"/g)].map((m) => m[1]))].sort();
  const margins = [...xml.matchAll(/<w:pgMar\b[^>]*>/g)].map((m) => m[0]);
  return JSON.stringify({ sizes, lines, indents, margins });
}

console.log("\n▶ blocks v2 与版式一致性（6 例）");
await test("样式版生成成功且 QA 通过", async () => {
  const file = path.join(tmp, "styled.docx");
  const result = await buildDocxFromBlocks(file, blocks, {
    scene: "report", toc: true, pageNumbers: true,
    cover: { title: "测试文档标题", subtitle: "副标题" },
  });
  assert.equal(result.styled, true);
  const qa = await runDocxQa(file);
  assert.equal(qa.passed, true, JSON.stringify(qa.issues));
});
await test("封面标题写入产物", async () => {
  const file = path.join(tmp, "cover.docx");
  await buildDocxFromBlocks(file, blocks, { scene: "report", cover: { title: "测试文档标题" } });
  const view = await runNativeOfficeCommand(["view", file, "text"], { cwd: tmp });
  assert.ok(String(view.text).includes("测试文档标题"));
});
await test("目录域与 updateFields 写入", async () => {
  const file = path.join(tmp, "toc.docx");
  await buildDocxFromBlocks(file, blocks, { scene: "report", toc: true });
  const xml = await readXml(file);
  const settings = await readXml(file, "word/settings.xml");
  assert.ok(xml.includes("TOC"));
  assert.ok(/<w:updateFields\b/.test(settings));
});
await test("正文页码起始为 1", async () => {
  const file = path.join(tmp, "pageno.docx");
  await buildDocxFromBlocks(file, blocks, { scene: "report", pageNumbers: true });
  const xml = await readXml(file);
  assert.ok(/<w:pgNumType\b[^>]*w:start="1"/.test(xml));
});
await test("连续 3 次生成版式参数一致", async () => {
  const snapshots = [];
  for (let i = 0; i < 3; i += 1) {
    const file = path.join(tmp, `repeat-${i}.docx`);
    await buildDocxFromBlocks(file, blocks, { scene: "report", cover: { title: "测试文档标题" }, toc: true, pageNumbers: true });
    snapshots.push(layoutSnapshot(await readXml(file)));
  }
  assert.equal(snapshots[0], snapshots[1]);
  assert.equal(snapshots[1], snapshots[2]);
});
await test("旧 blocks（不传选项）仍可生成", async () => {
  const file = path.join(tmp, "legacy.docx");
  const result = await buildDocxFromBlocks(file, blocks);
  assert.equal(result.styled, false);
  const view = await runNativeOfficeCommand(["view", file, "text"], { cwd: tmp });
  assert.ok(String(view.text).includes("第一章 概述"));
});

console.log("\n▶ 原生路由与参数（5 例）");
await test("create --styled 走原生", () => {
  const result = needsCli("create", ["create", "a.docx", "--type", "docx", "--styled"]);
  assert.equal(result.needsCli, false);
});
await test("能力矩阵包含 create:styled", async () => {
  const { officeCapabilityMatrix } = await import("../server/文档引擎.mjs");
  assert.ok(officeCapabilityMatrix().docx.native.includes("create:styled"));
});
await test("批量参数包含 JSON 与 --best-effort", () => {
  const args = buildBatchArgs("a.docx", [{ command: "set", path: "/body/p[1]", props: { bold: true } }], { bestEffort: true });
  assert.equal(args[0], "batch");
  assert.ok(args.includes("--best-effort"));
  assert.ok(args[3].includes("bold"));
});
await test("批量默认原子模式（无 best-effort）", () => {
  const args = buildBatchArgs("a.docx", []);
  assert.equal(args.includes("--best-effort"), false);
});
await test("截图参数包含 -o", () => {
  assert.deepEqual(buildScreenshotArgs("a.docx", "a.png"), ["view", "a.docx", "screenshot", "-o", "a.png"]);
});

console.log("\n▶ 流水线端到端（4 例）");
const planner = JSON.stringify({ title: "测试报告", sections: [{ title: "执行摘要", summary: "要点" }] });
const writer = JSON.stringify({ sections: [{ title: "执行摘要", blocks: [{ type: "paragraph", text: "这是正文内容，长度足够用于中文首行缩进检查。" }] }] });
const model = async (_prompt, { stage }) => (stage === "planner" ? planner : writer);

await test("场景 + 封面 + 目录 + 页码 + QA → completed", async () => {
  const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
  const result = await runEditorialPipeline({
    format: "docx", goal: "写一份5页的报告，给主管部门看，使用工作区已有数据，风格正式严谨",
    workspace, scene: "report", cover: { title: "测试报告", docType: "report" }, toc: true, pageNumbers: true,
    qa: true, modelReview: false, runModelTask: model,
  });
  assert.equal(result.status, "completed");
  assert.ok(result.deliverable);
  assert.equal(result.scene.id, "report");
});
await test("输出路径越界 → 拒绝", async () => {
  const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
  await assert.rejects(
    () => runEditorialPipeline({ format: "docx", goal: "写报告", workspace, outputPath: "../escape.docx", modelReview: false, runModelTask: model }),
    /输出路径超出当前工作区/,
  );
});
await test("未传场景时自动选择", async () => {
  const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
  const result = await runEditorialPipeline({
    format: "docx", goal: "写一份公文通知", workspace, modelReview: false, runModelTask: model,
  });
  assert.equal(result.scene.id, "official-doc");
});
await test("旧调用（无新选项）保持兼容", async () => {
  const workspace = fs.mkdtempSync(path.join(tmp, "ws-"));
  const result = await runEditorialPipeline({ format: "docx", goal: "写一份说明", workspace, modelReview: false, runModelTask: model });
  assert.equal(result.status, "completed");
});

console.log("\n▶ Markdown 直通（3 例）");
await test("sourceMarkdown 跳过模型并生成 docx", async () => {
  const workspace = fs.mkdtempSync(path.join(tmp, "md-"));
  const md = ["# 测试报告", "", "## 一、前期工作进展", "", "这是正文内容，长度足够用于中文首行缩进检查。", "", "| 项目 | 数值 |", "| --- | --- |", "| 投资 | 100 |"].join("\n");
  let modelCalls = 0;
  const result = await runEditorialPipeline({
    format: "docx", goal: "写一份汇报", workspace, sourceMarkdown: md, scene: "report",
    cover: { docType: "report" }, toc: true, pageNumbers: true, qa: true, modelReview: false,
    runModelTask: async () => { modelCalls += 1; throw new Error("不应调用模型"); },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.source, "markdown");
  assert.equal(modelCalls, 0);
  const view = await runNativeOfficeCommand(["view", result.deliverable, "outline"], { cwd: workspace });
  assert.ok(String(view.text).includes("一、前期工作进展"));
});
await test("sourceMarkdown 的表格保留", async () => {
  const workspace = fs.mkdtempSync(path.join(tmp, "md-"));
  const md = "# 报告\n\n## 章节\n\n| A | B |\n| --- | --- |\n| 1 | 2 |";
  const result = await runEditorialPipeline({ format: "docx", goal: "写报告", workspace, sourceMarkdown: md, scene: "report", modelReview: false, runModelTask: async () => { throw new Error("no model"); } });
  const view = await runNativeOfficeCommand(["view", result.deliverable, "text"], { cwd: workspace });
  assert.ok(String(view.text).includes("A"));
});
await test("sourceMarkdown 直通同时支持 docx 与 pptx（一次成稿默认路径）", async () => {
  // 2026-11-08 D4（ADR-0028）：Markdown 直通排版是写作一次成稿的默认路径，
  // pptx 按标题分页（旧断言“仅支持 docx”与一次成稿直接冲突，已最小更新）。
  const workspace = fs.mkdtempSync(path.join(tmp, "md-"));
  const md = "# 测试汇报\n\n## 第一章 进展\n\n- 要点一\n\n## 第二章 计划\n\n正文段落。";
  const result = await runEditorialPipeline({
    format: "pptx", goal: "写一份汇报", workspace, sourceMarkdown: md, modelReview: false,
    runModelTask: async () => { throw new Error("不应调用模型"); },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.source, "markdown");
  assert.ok(result.deliverable && result.deliverable.endsWith(".pptx"));
  assert.ok(fs.existsSync(path.join(workspace, result.deliverable)), "pptx 产物应存在");
});

console.log("\n▶ 三级标题与目录域（2026-11-29）");

await test("整行加粗 / 纯编号行识别为三级标题（H4）", () => {
  const md = [
    "# 标题",
    "## 1　背景理解（62 页）",
    "### 1.1　政策背景（12 页）",
    "**1.1.1　国家体系（4 页）**",
    "1.1.2　浙江省任务（4 页）",
    "这是正文，句中提到 1.1.1 但不是标题。",
    "2024.12.31 数据更新说明",
    "**整行加粗的说明句**",
    "#### 1.1.3　四级写法",
  ].join("\n\n");
  const blocks = markdownToBlocks(md);
  const levelOf = (prefix) => blocks.find((b) => String(b.text).startsWith(prefix))?.level;
  assert.equal(levelOf("# 标题"), undefined, "标题文本不含井号");
  assert.equal(blocks[0].level, 1);
  assert.equal(levelOf("1　背景理解"), 2);
  assert.equal(levelOf("1.1　政策背景"), 3);
  assert.equal(levelOf("1.1.1　国家体系"), 4, "整行加粗的三级编号应为 H4");
  assert.equal(levelOf("1.1.2　浙江省任务"), 4, "纯编号行也应为 H4");
  assert.equal(levelOf("1.1.3　四级写法"), 4, "#### 应映射到 H4");
  const prose = blocks.find((b) => b.text.includes("句中提到"));
  assert.equal(prose.type, "paragraph", "句中编号不得误判为标题");
  assert.equal(levelOf("2024.12.31"), undefined, "日期不得误判为标题");
  const boldLine = blocks.find((b) => b.text.startsWith("整行加粗的说明句"));
  assert.equal(boldLine.type, "paragraph");
  assert.equal(boldLine.bold, true, "非编号的整行加粗应保留加粗");
});

await test("生成的 docx：H4 存在且加粗，各级标题字号分档", async () => {
  const file = path.join(tmp, "levels.docx");
  const md = ["# 标题", "## 1　背景", "### 1.1　政策", "1.1.1　国家体系", "1.1.2　省级任务"].join("\n\n");
  await buildDocxFromBlocks(file, markdownToBlocks(md), { scene: "report" });
  const xml = await readXml(file);
  const paras = xml.split(/<w:p(?:\s[^>]*)?>/).slice(1).map((p) => ({
    style: (p.match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || "",
    text: [...p.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join(""),
    bold: /<w:b\s*\/>|<w:b w:val="(1|true)"/.test(p),
    size: (p.match(/<w:sz w:val="(\d+)"/) || [])[1],
  }));
  const h4 = paras.filter((p) => p.style === "Heading4");
  assert.equal(h4.length, 2, `应有 2 个 Heading4，实际 ${h4.length}`);
  assert.ok(h4.every((p) => p.bold), "H4 必须整行加粗");
  const h1 = paras.find((p) => p.style === "Heading1");
  const h2 = paras.find((p) => p.style === "Heading2");
  const h3 = paras.find((p) => p.style === "Heading3");
  assert.ok(h1 && h2 && h3, "H1/H2/H3 应存在");
  // report 场景是 h1 16pt / h2 14pt / h3 14pt；此前一律取 h1 字号，H3 也会是 16pt。
  assert.notEqual(h1.size, h3.size, "H1 与 H3 字号必须有区分（此前 1.1/1.1.1 全是 H1 字号）");
});

await test("updateFields 位于 schema 合法位置（compat 之前）", async () => {
  const file = path.join(tmp, "settings-order.docx");
  await buildDocxFromBlocks(file, blocks, { scene: "report", toc: true });
  const settings = await readXml(file, "word/settings.xml");
  const at = settings.indexOf("<w:updateFields");
  assert.ok(at > 0, "必须写入 updateFields");
  for (const tag of ["<w:compat", "<w:rsids", "<w:decimalSymbol"]) {
    const index = settings.indexOf(tag);
    if (index >= 0) assert.ok(at < index, `updateFields 必须排在 ${tag} 之前（否则 OfficeCLI schema 校验失败）`);
  }
});

await test("流水线阶段检查写明模板使用情况", async () => {
  const workspace = fs.mkdtempSync(path.join(tmp, "tpl-"));
  const md = "# 报告\n\n## 章节\n\n正文内容，长度足够用于首行缩进检查。";
  const result = await runEditorialPipeline({ format: "docx", goal: "写报告", workspace, sourceMarkdown: md, scene: "report", modelReview: false, runModelTask: async () => { throw new Error("no model"); } });
  const formatter = (result.stages || []).find((stage) => stage.stage === "formatter");
  assert.ok(formatter, "缺少 formatter 阶段");
  const checks = (formatter.checks || []).join("；");
  assert.match(checks, /模板：/, "阶段检查必须说明模板使用情况");
});

try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
process.exitCode = failed ? 1 : 0;