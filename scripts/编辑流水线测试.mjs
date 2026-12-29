#!/usr/bin/env node
/**
 * Editorial Pipeline 测试（P2-A，方案 §5.2 + P0-3）。
 * 只测纯编排逻辑（server/编辑流水线.mjs），模型会话注入模拟实现；
 * agent.mjs 的 editorial_pipeline 工具接线由集成测试覆盖。
 *
 * P0-3 新增覆盖：
 *   1) 5 章 24 子标题 100% 精确层级保留；2) 15,000 字长文按章定点 revise（仅 2 次修订调用）；
 *   3) 部分失败 + 严格拒收（第 4 章坏 JSON/丢表/空块/坏类型/超长，第 2 章成功）；
 *   4) 无归属/重复片段/超预算不猜改前 5 章（多余模型调用 === 0）；
 *   5) 首写缺章稳定 ID 不压缩索引；6) 故障注入（模型抛错/取消/第二轮渲染失败/rename 失败/
 *      提交前后崩溃/锁释放/零误发）；7) 事件配对 1:1；8) 并发异格式隔离；
 *   9) 诊断脱敏；10) 未提交/取消不指向正式路径。
 *
 * 用法: node scripts/编辑流水线测试.mjs
 * 退出码: 0 = 全部通过, 1 = 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import {
  PIPELINE_STAGES,
  safePipelineName,
  parseLooseJson,
  decidePipelineVerdict,
  shouldIgnoreHeading,
  buildReviewDigest,
  diagnoseUnparsable,
  evaluateGeneratedFile,
  assembleContentBlocks,
  runEditorialPipeline,
  sha256Hex,
  stripSecrets,
  validateDeliverablePath,
  inferHeadingLevel,
  mapIssuesToChapters,
  validateRevisedChapter,
  recoverResidualRuns,
  MAX_REVISE_CHAPTERS,
} from "../server/编辑流水线.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
let failed = 0;
const test = (name, fn) => Promise.resolve().then(fn).then(
  () => console.log(`  ✓ ${name}`),
  (e) => { failed = 1; console.error(`  ✗ ${name}: ${e.message}`); },
);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-test-"));
const mkWorkspace = () => fs.mkdtempSync(path.join(os.tmpdir(), "oaw-p0-3-"));

/** 读取 docx 全部标题（按文档顺序，含精确层级）。 */
async function readDocxHeadings(file) {
  const buf = fs.readFileSync(file);
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file("word/document.xml").async("string");
  const headings = [];
  for (const chunk of xml.split(/<w:p(?:\s[^>]*)?>/).slice(1)) {
    const style = (chunk.match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || "";
    const m = style.match(/^Heading([1-9])$/);
    if (!m) continue;
    const text = [...chunk.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((x) => x[1]).join("");
    headings.push({ level: Number(m[1]), text });
  }
  return headings;
}

// Phase 0 前端入口纯函数（可被 Node 直接 import，无 React/JSX 依赖）。
const { mapTemplatesToReferenceItems, buildTemplateGeneratePrompt } = await import(`file://${path.join(ROOT, "client", "src", "模板入口.js").replace(/\\/g, "/")}`);
const { buildComposerItems } = await import(`file://${path.join(ROOT, "client", "src", "components", "输入区", "useComposerState.js").replace(/\\/g, "/")}`);
const { getTemplates } = await import(`file://${path.join(ROOT, "server", "tpl.mjs").replace(/\\/g, "/")}`);

console.log("\n▶ 基础工具");
test("parseLooseJson 容忍围栏/前后噪声/嵌套花括号", () => {
  assert.deepEqual(parseLooseJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseLooseJson('前缀 {"a":{"b":"含}括号"}} 后缀'), { a: { b: "含}括号" } });
  assert.equal(parseLooseJson("不是json"), null);
  assert.equal(parseLooseJson('{"截断'), null);
});
test("decidePipelineVerdict：结构 fail / 环境跳过 / reviseFailed", () => {
  assert.equal(decidePipelineVerdict({ deterministic: { ok: false, structural: true } }), "fail");
  assert.equal(decidePipelineVerdict({ deterministic: { ok: true }, qaPassed: false, qaEnvironment: true }), "revise");
  assert.equal(decidePipelineVerdict({ deterministic: { ok: true }, qaPassed: true, qaEnvironment: true }), "pass");
  assert.equal(decidePipelineVerdict({ deterministic: { ok: true }, qaPassed: true, reviseFailed: true }), "revise");
});
test("shouldIgnoreHeading 忽略收尾标题", () => {
  assert.equal(shouldIgnoreHeading("汇报完毕 请各位领导批评指正"), true);
  assert.equal(shouldIgnoreHeading("谢谢"), true);
  assert.equal(shouldIgnoreHeading("第三章 措施建议"), false);
});
test("buildReviewDigest 覆盖全部章节且不截断到前 6000 字", () => {
  const sections = Array.from({ length: 12 }, (_, index) => ({
    title: `第${index + 1}章`,
    blocks: [{ type: "paragraph", text: `内容${index + 1}` }],
  }));
  const digest = buildReviewDigest({ sections }, "docx");
  assert.ok(digest.includes("第1章"));
  assert.ok(digest.includes("第12章"));
});
test("assembleContentBlocks 保留 H2/H3 子标题层级（不扁平化为段落）", () => {
  const blocks = assembleContentBlocks({
    sections: [
      {
        title: "第一章 概述",
        blocks: [
          { type: "heading", text: "1.1 项目概况", level: 2 },
          { type: "heading", text: "1.1.1 区位分析", level: 3 },
          { type: "h2", text: "1.2 研究范围" },
          { type: "h4", text: "1.2.1 边界说明" },
          { type: "paragraph", text: "正文内容。" },
          { type: "table", rows: [["指标", "值"], ["人口", "120万"]] },
        ],
      },
    ],
  });
  const headings = blocks.filter((b) => b.type === "heading");
  assert.equal(headings.length, 5, "章题 + 4 个子标题共 5 个 heading");
  assert.deepEqual(headings.map((h) => h.level), [1, 2, 3, 2, 4], "子标题级别应按 level / h1–h4 保留");
  assert.ok(blocks.some((b) => b.type === "paragraph" && b.text === "正文内容。"), "正文保持 paragraph");
  assert.ok(blocks.some((b) => b.type === "table" && Array.isArray(b.rows)), "表格保持 table");
});
test("safePipelineName 清洗非法字符", () => {
  assert.equal(safePipelineName("生成: 2026年*规划<报告>.docx"), "生成_ 2026年_规划_报告_");
  assert.equal(safePipelineName(""), "流水线文档");
});
test("PIPELINE_STAGES 顺序固定", () => {
  assert.deepEqual([...PIPELINE_STAGES], ["planner", "writer", "formatter", "evaluator"]);
});
test("解析失败诊断给出工作区相对路径（模型按提示能找到落盘文件）", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-ws-"));
  const intermediateDir = path.join(workspace, ".work", "pipeline");
  fs.mkdirSync(intermediateDir, { recursive: true });
  const text = diagnoseUnparsable("这不是 JSON", { intermediateDir, fileBase: "报告", stage: "planner", workspace });
  assert.ok(text.includes("原始返回已落盘"), "应说明已落盘");
  assert.ok(text.includes(".work/pipeline/报告.planner.raw.txt"), `应给出工作区相对路径，实际：${text}`);
  assert.ok(!text.includes(workspace), "不应泄漏绝对工作区路径");
  const noWorkspace = diagnoseUnparsable("x", { intermediateDir, fileBase: "报告", stage: "planner" });
  assert.ok(noWorkspace.includes("报告.planner.raw.txt"), "无 workspace 时退回文件名");
});

console.log("\n▶ P0-3 纯函数：脱敏 / 层级推断 / 归章 / 拒收 / 路径安全");
test("stripSecrets 剥离 sk- 与 Bearer 密钥模式", () => {
  assert.equal(stripSecrets("token sk-abc12345XYZ 与 Bearer eyJhbGciOiJIUzI1NiJ9"), "token [已脱敏] 与 [已脱敏]");
  assert.equal(stripSecrets("普通文本无密钥"), "普通文本无密钥");
});
test("sha256Hex 稳定且十六进制", () => {
  assert.equal(sha256Hex("a"), sha256Hex("a"));
  assert.match(sha256Hex("报告.docx"), /^[0-9a-f]{64}$/);
  assert.notEqual(sha256Hex("报告.docx"), sha256Hex("报告.pptx"));
});
test("inferHeadingLevel：显式钳制 2..4 / 编号前缀推断", () => {
  assert.equal(inferHeadingLevel("标题", 1), 2, "显式 1 钳制到 2（章标题由 Formatter 单独输出 level 1）");
  assert.equal(inferHeadingLevel("标题", 5), 4, "显式 5 钳制到 4");
  assert.equal(inferHeadingLevel("1.1.1.1 四级", null), 4);
  assert.equal(inferHeadingLevel("1.1.1 三级", null), 3);
  assert.equal(inferHeadingLevel("（1）三级", null), 3);
  assert.equal(inferHeadingLevel("1.1 二级", null), 2);
  assert.equal(inferHeadingLevel("（一）二级", null), 2);
  assert.equal(inferHeadingLevel("无编号", null), 2, "无前缀默认 2");
});
test("validateRevisedChapter：空块/坏类型/丢表/超长各拒收", () => {
  const orig = [{ type: "paragraph", text: "原文" }, { type: "table", rows: [["A"], ["1"]] }];
  assert.equal(validateRevisedChapter([], orig).ok, false);
  assert.equal(validateRevisedChapter(null, orig).ok, false);
  assert.equal(validateRevisedChapter([{ type: "image", text: "x" }], orig).ok, false, "坏类型拒收");
  assert.equal(validateRevisedChapter([{ type: "paragraph", text: "" }], orig).ok, false, "空块拒收");
  assert.equal(validateRevisedChapter([{ type: "paragraph", text: "只保留正文，丢表" }], orig).ok, false, "丢表拒收");
  assert.equal(validateRevisedChapter([{ type: "paragraph", text: "正文" }, { type: "table", rows: [["A"], ["1"]] }], orig).ok, true, "保留表格通过");
  const longText = "字".repeat(30000);
  assert.equal(validateRevisedChapter([{ type: "paragraph", text: longText }], [{ type: "paragraph", text: "短" }]).ok, false, "超长拒收");
});
test("mapIssuesToChapters：唯一命中归章，重复/无归属/超预算归 unmapped", () => {
  const sections = [1, 2, 3].map((i) => ({
    sectionId: `ch-${i}`,
    title: `第${i}章`,
    blocks: [{ type: "paragraph", text: `第${i}章专属内容片段` }],
  }));
  const byId = mapIssuesToChapters(["问题 ch-2 需要改"], sections);
  assert.deepEqual(byId.targetChapters.map((c) => c.sectionId), ["ch-2"]);
  assert.equal(byId.unmappedIssues.length, 0);
  const byTitle = mapIssuesToChapters(["第3章内容需要补充"], sections);
  assert.deepEqual(byTitle.targetChapters.map((c) => c.sectionId), ["ch-3"]);
  const bySnippet = mapIssuesToChapters(["发现错别字：第1章专属内容片段有误"], sections);
  assert.deepEqual(bySnippet.targetChapters.map((c) => c.sectionId), ["ch-1"]);
  const noAttr = mapIssuesToChapters(["这句没有指向任何章节"], sections);
  assert.equal(noAttr.targetChapters.length, 0);
  assert.deepEqual(noAttr.unmappedIssues, ["这句没有指向任何章节"]);
  const dup = mapIssuesToChapters(["第1章与第2章都有内容问题"], sections);
  assert.equal(dup.targetChapters.length, 0, "重复命中多章应归 unmapped");
  const many = mapIssuesToChapters([1, 2, 3, 4, 5, 6].map((i) => `ch-${i} 需要改`), [1, 2, 3, 4, 5, 6].map((i) => ({ sectionId: `ch-${i}`, title: `第${i}章` })));
  assert.equal(many.targetChapters.length, 0, "超过 MAX_REVISE_CHAPTERS 应全部 unmapped");
  assert.equal(MAX_REVISE_CHAPTERS, 5);
});
test("validateDeliverablePath：词法越界/目录目标零磁盘创建", () => {
  const ws = mkWorkspace();
  const outside = path.join(ws, "..", "外部.docx");
  assert.throws(() => validateDeliverablePath(ws, outside), /超出当前工作区/);
  const subDir = path.join(ws, "子目录");
  fs.mkdirSync(subDir);
  assert.throws(() => validateDeliverablePath(ws, subDir), /目录/, "目录目标应拒绝");
  const ok = validateDeliverablePath(ws, path.join(ws, "正常.docx"));
  assert.ok(ok.workspaceReal && ok.deliverableResolved);
});

console.log("\n▶ docx 流水线（一次通过）");
const events = [];
const emit = (type, data) => events.push({ type, ...data });
const goodDocxModel = async (prompt, { stage } = {}) => {
  if (stage === "planner") return '```json\n{"title":"测试报告","sections":[{"title":"第一章 背景综述"},{"title":"第二章 目标指标"},{"title":"第三章 实施安排"}]}\n```';
  if (stage === "writer") return JSON.stringify({
    sections: [
      { title: "第一章 背景综述", blocks: [{ type: "paragraph", text: "本项目位于重点片区。" }] },
      { title: "第二章 目标指标", blocks: [{ type: "table", rows: [["指标", "值"], ["人口", "120万"]] }] },
      { title: "第三章 实施安排", blocks: [{ type: "paragraph", text: "分三期推进。" }] },
    ],
  });
  return "覆盖完整。\n判定：pass";
};
await test("四阶段完成、产物存在、事件完整", async () => {
  events.length = 0;
  const ws = mkWorkspace();
  const result = await runEditorialPipeline({ format: "docx", goal: "城市更新单元规划说明报告", workspace: ws, emit, runModelTask: goodDocxModel });
  assert.equal(result.status, "completed");
  assert.ok(result.deliverable && result.deliverable.endsWith(".docx"));
  assert.ok(fs.existsSync(path.join(ws, result.deliverable)));
  assert.equal(result.published, true);
  const flow = events.map((e) => `${e.type}:${e.stage || ""}`).join(",");
  assert.match(flow, /pipeline_started/);
  assert.match(flow, /pipeline_stage_started:planner/);
  assert.match(flow, /pipeline_stage_finished:writer/);
  assert.match(flow, /pipeline_stage_finished:formatter/);
  assert.match(flow, /pipeline_stage_finished:evaluator/);
  assert.match(flow, /pipeline_finished/);
  assert.ok(result.checks.length >= 5, `应有确定性+模型检查（实际 ${result.checks.length}）`);
  assert.deepEqual(result.issues, []);
  // 中间产物落盘在 runStageDir（§5.2：每步产出可检查的中间产物）
  assert.ok(result.runDir, "应返回 runDir");
  const runDir = path.join(ws, result.runDir);
  assert.ok(fs.existsSync(path.join(runDir, "outline.json")), "outline.json 中间产物");
  assert.ok(fs.existsSync(path.join(runDir, "content.json")), "content.json 中间产物");
  assert.ok(fs.existsSync(path.join(runDir, "candidate.docx")), "candidate.docx 候选");
});

console.log("\n▶ pptx 流水线");
await test("pptx 一次通过且页数一致", async () => {
  const ws = mkWorkspace();
  const pptModel = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"汇报","slides":[{"title":"封面"},{"title":"指标体系"},{"title":"计划"}]}';
    if (stage === "writer") return '{"slides":[{"title":"封面","bullets":["城市更新汇报"]},{"title":"指标体系","bullets":["人口120万"],"table":{"headers":["指标","值"],"rows":[["人口","120万"]]}},{"title":"计划","bullets":["分三期"]}]}';
    return "判定：pass";
  };
  const result = await runEditorialPipeline({ format: "pptx", goal: "城市更新工作汇报演示", workspace: ws, emit, runModelTask: pptModel, modelReview: true });
  assert.equal(result.status, "completed");
  assert.ok(result.checks.some((c) => c.includes("幻灯片 3 页")));
  assert.ok(result.checks.some((c) => c.includes("章节覆盖 3/3")));
});
await test("pptx 支持 sourceMarkdown 直通（按标题分页）", async () => {
  const ws = mkWorkspace();
  const markdown = [
    "# 金东区农村公路网布局规划汇报",
    "- 汇报单位：浙江数智交院",
    "## 现状与问题",
    "- 乡道村道 702.709 km",
    "- 12 个乡镇全部负增长",
    "## 布局方案",
    "- 三横三纵骨架",
    "- 分期实施",
  ].join("\n");
  const result = await runEditorialPipeline({
    format: "pptx", goal: "金东区农村公路网布局规划汇报", workspace: ws, emit, sourceMarkdown: markdown,
    runModelTask: async () => "判定：pass",
  });
  assert.equal(result.status, "completed");
  assert.ok(result.checks.some((c) => c.includes("幻灯片 3 页")), `应生成 3 页，实际：${result.checks.join(" | ")}`);
  assert.ok(result.checks.some((c) => c.includes("章节覆盖 3/3")));
});
await test("editorial_pipeline 工具不再限制 requirements 1000 字", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(source, /requirements: Type\.Optional\(Type\.String\(\{ maxLength: 20000/);
  assert.match(source, /goal: Type\.String\(\{ minLength: 4, maxLength: 6000/);
});

console.log("\n▶ Phase 0 透传修复（agent.mjs 接线）");
await test("writingIntent 重算透传 entry.references", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(source, /routeTaskIntent\(\{ text: writingText, task: \{ mode: "agent" \}, references: entry\.references \}\)/);
});
await test("cover.docType 优先取显式 params.scene，其次 profile.coverRecipe（Phase 2）", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(source, /docType: params\.scene \? String\(params\.scene\) : \(resolvedProfile\?\.structure\?\.frontMatter\?\.coverRecipe \|\| writingIntent\?\.scene\?\.scene \|\| "report"\)/);
});
await test("cover/toc/pageNumbers 由 profile 驱动而非一刀切写死（Phase 2）", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(source, /toc: RUNTIME_FLAGS\.officeFormat && format === "docx" \? Boolean\(resolvedProfile\?\.structure\?\.frontMatter\?\.toc\?\.enabled\) : false/);
  assert.match(source, /pageNumbers: RUNTIME_FLAGS\.officeFormat && format === "docx" \? Boolean\(resolvedProfile\?\.layout\?\.docx\?\.footer\?\.pageNumber\) : false/);
});
await test("office_format_applied.recipe 非空且为真实配方 ID", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(source, /recipe: format === "docx" \? selectCoverRecipe\(coverDocType\)\.id : ""/);
  assert.match(source, /import \{ selectCoverRecipe \} from "\.\/office规范\/封面配方\.mjs";/);
});

console.log("\n▶ Phase 0 前端入口修复（真实模板数据 + buildComposerItems 行为）");
await test("mapTemplatesToReferenceItems：14 份报告模板全部可读且置顶带分类标识", () => {
  const real = getTemplates();
  const refItems = mapTemplatesToReferenceItems(real);
  const sucaiku = refItems.filter((item) => item.category === "sucaiku");
  assert.equal(sucaiku.length, 14, `应映射出 14 份报告模板，实际 ${sucaiku.length}`);
  assert.ok(sucaiku.every((item) => item.label.includes("报告模板")), "报告模板 label 应带分类标识「报告模板」");
  assert.ok(sucaiku.every((item) => !item.label.includes("example.html")), "报告模板 label 不应是 example.html");
  assert.equal(refItems[0].category, "sucaiku", "报告模板（sucaiku）应排在首位");
  assert.ok(refItems.length >= 14, "映射后总数应 ≥14");
});
await test("buildComposerItems：大量 files/knowledge 下 14 份报告模板仍在首屏、关键字可命中", () => {
  const real = getTemplates();
  const refItems = mapTemplatesToReferenceItems(real);
  const sucaikuTemplates = refItems.filter((item) => item.category === "sucaiku");
  const htmlpptTemplates = refItems.filter((item) => item.category === "htmlppt").slice(0, 4);
  const files = Array.from({ length: 30 }, (_, i) => `工作区文件${i + 1}.docx`);
  const knowledge = Array.from({ length: 10 }, (_, i) => ({ kind: "knowledge", target: `知识库${i + 1}.md`, label: `知识库${i + 1}` }));
  // 乱序传入模板，验证 buildComposerItems 仍把 sucaiku 置顶。
  const items = buildComposerItems({ group: "reference", query: "", files, knowledge, templates: [...htmlpptTemplates, ...sucaikuTemplates] });
  const topTemplates = items.filter((item) => item.kind === "template");
  const reportHits = topTemplates.filter((item) => sucaikuTemplates.some((t) => t.target === item.target));
  assert.equal(reportHits.length, 14, `14 份报告模板都应出现在候选中（含 slice(0,24) 后），实际 ${reportHits.length}`);
  assert.ok(items.slice(0, 14).every((item) => item.kind === "template" && sucaikuTemplates.some((t) => t.target === item.target)), "报告模板应占据前 14 位（首屏可见）");
  const byTitle = buildComposerItems({ group: "reference", query: "年度工作报告", files, knowledge, templates: [...htmlpptTemplates, ...sucaikuTemplates] });
  assert.ok(byTitle.some((item) => item.kind === "template" && item.label.includes("年度工作报告")), "按标题关键字应能命中报告模板");
});
await test("buildTemplateGeneratePrompt：.md → Word 报告，.html → HTML PPT/网页", () => {
  const md = buildTemplateGeneratePrompt({ relPath: "templates/traffic-material/01_年度工作报告模板.md", type: "markdown", ext: "md" }, "年度总结");
  assert.ok(md.includes("Word 报告（.docx）"), ".md 模板应生成 Word 报告");
  assert.ok(!md.includes("HTML PPT"), ".md 模板不应生成 HTML PPT");
  const html = buildTemplateGeneratePrompt({ relPath: "templates/opendesign/html-ppt-demo/example.html", type: "html", ext: "html" }, "季度汇报");
  assert.ok(html.includes("HTML PPT 或网页"), ".html 模板应生成 HTML PPT/网页");
  assert.ok(!html.includes("Word 报告"), ".html 模板不应生成 Word 报告");
  // preview 合并后 type 变 "text"、ext 仍为 md/html，分流依据 ext 仍应正确。
  const previewMd = buildTemplateGeneratePrompt({ relPath: "x.md", type: "text", ext: "md" }, "主题");
  assert.ok(previewMd.includes("Word 报告（.docx）"), "preview 合并后 ext=md 仍分流 Word 报告");
  assert.equal(buildTemplateGeneratePrompt({ relPath: "x.md", type: "markdown" }, ""), "", "空主题返回空串");
  assert.equal(buildTemplateGeneratePrompt(null, "主题"), "", "无模板返回空串");
});

console.log("\n▶ Phase 3 前端阶段条与模板库拆分（源码断言）");
await test("PipelineCard 展示模板名/版式档/Q2 兑底提示", () => {
  const panel = fs.readFileSync(path.join(ROOT, "client", "src", "components", "ChatPanel.jsx"), "utf8");
  assert.ok(panel.includes("templateTitle"), "ChatPanel 应透传 templateTitle");
  assert.ok(panel.includes("presetLabel"), "ChatPanel 应透传 presetLabel");
  assert.ok(panel.includes("isFallback"), "ChatPanel 应透传 isFallback");
  assert.ok(panel.includes("通用报告版式（未命中专项模板）"), "PipelineCard 应展示 Q2 兑底提示");
});
await test("运行轨迹归约 pipeline_started 透传模板名/版式档/兑底", () => {
  const trace = fs.readFileSync(path.join(ROOT, "client", "src", "运行轨迹.js"), "utf8");
  assert.ok(trace.includes("templateTitle"), "运行轨迹应透传 templateTitle");
  assert.ok(trace.includes("presetLabel"), "运行轨迹应透传 presetLabel");
  assert.ok(trace.includes("isFallback"), "运行轨迹应透传 isFallback");
});
await test("TemplateLibrary/@ 面板在 htmlppt/htmlreport 拆分分类下行为一致", () => {
  const entry = fs.readFileSync(path.join(ROOT, "client", "src", "模板入口.js"), "utf8");
  assert.ok(entry.includes("htmlreport"), "模板入口应登记 htmlreport 分类标识");
  const lib = fs.readFileSync(path.join(ROOT, "client", "src", "components", "TemplateLibrary.jsx"), "utf8");
  assert.ok(lib.includes("presetLabel"), "TemplateLibrary 应展示版式档标签");
});
await test("事件注册表 pipeline_started / office_format_applied 已登记 additive 字段", () => {
  const registry = fs.readFileSync(path.join(ROOT, "server", "事件注册表.mjs"), "utf8");
  assert.ok(registry.includes("templateTitle"), "事件注册表应登记 templateTitle");
  assert.ok(registry.includes("presetLabel"), "事件注册表应登记 presetLabel");
  assert.ok(registry.includes("isFallback"), "事件注册表应登记 isFallback");
});

console.log("\n▶ revise 回环（按章定点，≤1 轮）");
await test("内容缺漏触发 revise→定点补写→复渲染→通过；Formatter 跑两遍", async () => {
  events.length = 0;
  const ws = mkWorkspace();
  let revised = false;
  const reviseModel = async (prompt, { stage, revise, sectionId } = {}) => {
    if (stage === "planner") return '{"title":"报告","sections":[{"title":"第一章 概述"},{"title":"第二章 附表"}]}';
    if (stage === "writer") {
      if (revise) {
        assert.equal(sectionId, "ch-2", "应只定点修订缺失的第 2 章");
        revised = true;
        return JSON.stringify({ blocks: [{ type: "paragraph", text: "附表说明。" }] });
      }
      return JSON.stringify({ sections: [{ title: "第一章 概述", blocks: [{ type: "paragraph", text: "概述内容。" }] }] });
    }
    return revised ? "已补齐\n判定：pass" : "- 缺少章节：第二章 附表\n判定：revise";
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "回环测试报告", workspace: ws, emit, runModelTask: reviseModel, modelReview: true });
  assert.equal(result.status, "completed");
  assert.equal(result.issues.length, 0, "回环后应无未决问题");
  const formatterRounds = events.filter((e) => e.type === "pipeline_stage_finished" && e.stage === "formatter").length;
  assert.equal(formatterRounds, 2, "revise 后 Formatter 应复渲染一次");
  const evaluatorStatuses = events.filter((e) => e.type === "pipeline_stage_finished" && e.stage === "evaluator").map((e) => e.status);
  assert.deepEqual(evaluatorStatuses, ["revise", "done"], "验收结论应为 revise→done");
});
await test("Revise 提示词携带 goal/requirements/outline/styleCard 且不截断 >6000 字长文", async () => {
  // 构造 >6000 字符的内容（多段短段落，避免触发单段 >300 字 lint），末尾放哨兵证明未被截断。
  const chapterBlocks = [];
  for (let i = 0; i < 130; i += 1) {
    chapterBlocks.push({ type: "paragraph", text: `第${i}段：这是验证长文修订不截断的正文内容，保持简洁以便通过风格 lint 校验。` });
  }
  chapterBlocks.push({ type: "paragraph", text: "【末尾哨兵】证明长文未被 6000 字符截断" });
  const roundOneJson = JSON.stringify({ sections: [{ title: "第一章 长文", blocks: chapterBlocks }] });
  assert.ok(roundOneJson.length > 6000, `首稿 JSON 应 >6000 字符，实际 ${roundOneJson.length}`);

  let writerCalls = 0;
  let capturedRevisePrompt = "";
  const reviseModel = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"长文报告","sections":[{"title":"第一章 长文"},{"title":"第二章 附录"}]}';
    if (stage === "writer") {
      writerCalls += 1;
      if (writerCalls === 1) {
        return JSON.stringify({ sections: [{ title: "第一章 长文", blocks: chapterBlocks }] });
      }
      capturedRevisePrompt = prompt;
      return JSON.stringify({
        sections: [
          { title: "第一章 长文", blocks: chapterBlocks },
          { title: "第二章 附录", blocks: [{ type: "paragraph", text: "附录内容。" }] },
        ],
      });
    }
    return "判定：pass";
  };
  const result = await runEditorialPipeline({
    format: "docx",
    goal: "长文修订回归报告",
    requirements: "这是一段明确的要求文字，用于验证 revise 提示词完整携带",
    workspace: tmp,
    emit,
    runModelTask: reviseModel,
  });
  assert.equal(result.status, "completed");
  assert.ok(writerCalls >= 2, `应触发 revise（Writer 至少调用 2 次），实际 ${writerCalls}`);
  assert.ok(capturedRevisePrompt.includes("【目标】"), "revise 提示词应携带 goal");
  assert.ok(capturedRevisePrompt.includes("【要求】"), "revise 提示词应携带 requirements");
  assert.ok(capturedRevisePrompt.includes("【大纲】"), "revise 提示词应携带 outline");
  assert.ok(capturedRevisePrompt.includes("<style_card"), "revise 提示词应携带 styleCard");
  assert.ok(capturedRevisePrompt.includes("【末尾哨兵】证明长文未被 6000 字符截断"), "revise 提示词不得截断长文（末尾哨兵应在）");
});
await test("结构性损坏直接 fail，不做无效回环", async () => {
  events.length = 0;
  const ws = mkWorkspace();
  const brokenModel = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"坏报告","sections":[{"title":"第一章"}]}';
    if (stage === "writer") return '{"sections":[]}'; // 没有内容块 → formatter 抛错
    return "判定：pass";
  };
  await assert.rejects(
    () => runEditorialPipeline({ format: "docx", goal: "结构性损坏报告", workspace: ws, emit, runModelTask: brokenModel, modelReview: false }),
    /没有可排版的内容块/,
  );
  const finished = events.find((e) => e.type === "pipeline_finished");
  assert.equal(finished.status, "failed");
});
await test("evaluateGeneratedFile 对缺失文件判 structural", async () => {
  const verdict = await evaluateGeneratedFile(path.join(tmp, "不存在.docx"), { format: "docx", outline: { sections: [] } });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.structural, true);
});

console.log("\n▶ 取消与越界保护");
await test("signal 取消后 pipeline_finished=cancelled", async () => {
  events.length = 0;
  const ws = mkWorkspace();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => runEditorialPipeline({
      format: "docx", goal: "取消测试报告", workspace: ws, emit,
      runModelTask: async () => { throw new Error("流水线已取消"); },
      signal: controller.signal,
    }),
    /取消/,
  );
  const finished = events.find((e) => e.type === "pipeline_finished");
  assert.equal(finished.status, "cancelled");
});
await test("输出路径越界被拒绝且零磁盘创建", async () => {
  const ws = mkWorkspace();
  await assert.rejects(
    () => runEditorialPipeline({ format: "docx", goal: "越界测试", workspace: ws, outputPath: "../外部.docx", emit, runModelTask: goodDocxModel }),
    /超出当前工作区/,
  );
  assert.equal(fs.existsSync(path.join(ws, ".pipeline")), false, "越界应零磁盘创建");
});

console.log("\n▶ 分章写盘（批次 C + 稳定槽位）");
await test("章节 ≥5 时逐章写盘并拼接（不再被单次输出上限截断）", async () => {
  const ws = mkWorkspace();
  const calls = [];
  const chapteredModel = async (prompt, { stage, chapterIndex } = {}) => {
    if (stage === "planner") {
      return JSON.stringify({ title: "分章报告", sections: [1, 2, 3, 4, 5, 6].map((i) => ({ title: `第${i}章 分章测试`, summary: `第${i}章要点` })) });
    }
    if (stage === "writer") {
      calls.push({ chapterIndex, prompt });
      return JSON.stringify({ blocks: [{ type: "paragraph", text: `第${chapterIndex}章正文内容` }] });
    }
    return "覆盖完整。判定：pass";
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "分章写盘回归报告", workspace: ws, emit, runModelTask: chapteredModel, modelReview: false });
  assert.equal(result.status, "completed");
  assert.equal(calls.length, 6, `应按章调用 6 次 Writer，实际 ${calls.length}`);
  assert.deepEqual(calls.map((c) => c.chapterIndex).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
  for (const call of calls) {
    assert.ok(call.prompt.includes("只撰写第"), "每章提示词应限定只写该章");
    assert.ok(call.prompt.includes("全文章节顺序"), "应给全文章节顺序，避免重复/漏写");
    assert.ok(call.prompt.includes('"level":2'), "Writer 提示词应含多级标题示例");
  }
  const runDir = path.join(ws, result.runDir);
  const chapterFiles = fs.readdirSync(runDir).filter((name) => name.includes("writer.ch-"));
  assert.equal(chapterFiles.length, 6, `应有 6 个分章中间产物，实际 ${chapterFiles.length}`);
  const assembled = JSON.parse(fs.readFileSync(path.join(runDir, "content.json"), "utf8"));
  assert.equal(assembled.sections.length, 6, "拼接后应保留全部章节");
  assert.deepEqual(assembled.sections.map((item) => item.title), [1, 2, 3, 4, 5, 6].map((i) => `第${i}章 分章测试`));
  assert.ok(assembled.sections.every((s) => s.status === "ok" && s.sectionId === `ch-${s.outlineIndex + 1}`), "槽位稳定且全部 ok");
  assert.ok(result.checks.some((c) => c.includes("章节覆盖 6/6")), `应报告 6 章全覆盖，实际：${result.checks.join(' | ')}`);
});

await test("章节少于 5 时仍走单次写入（不为小文档多付调用）", async () => {
  const ws = mkWorkspace();
  const calls = [];
  const smallModel = async (prompt, { stage } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "小报告", sections: [1, 2, 3].map((i) => ({ title: `第${i}章` })) });
    if (stage === "writer") { calls.push(prompt); return JSON.stringify({ sections: [1, 2, 3].map((i) => ({ title: `第${i}章`, blocks: [{ type: "paragraph", text: "内容" }] })) }); }
    return "判定：pass";
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "小报告回归", workspace: ws, emit, runModelTask: smallModel, modelReview: false });
  assert.equal(result.status, "completed");
  assert.equal(calls.length, 1, `3 章应只调用 1 次 Writer，实际 ${calls.length}`);
});

await test("OAW_PIPELINE_CHAPTERED_WRITER=0 可回退单次写入", async () => {
  const ws = mkWorkspace();
  const calls = [];
  const sixModel = async (prompt, { stage } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "回退报告", sections: [1, 2, 3, 4, 5, 6].map((i) => ({ title: `第${i}章` })) });
    if (stage === "writer") { calls.push(prompt); return JSON.stringify({ sections: [1, 2, 3, 4, 5, 6].map((i) => ({ title: `第${i}章`, blocks: [{ type: "paragraph", text: "内容" }] })) }); }
    return "判定：pass";
  };
  const prev = process.env.OAW_PIPELINE_CHAPTERED_WRITER;
  process.env.OAW_PIPELINE_CHAPTERED_WRITER = "0";
  try {
    const result = await runEditorialPipeline({ format: "docx", goal: "回退报告回归", workspace: ws, emit, runModelTask: sixModel, modelReview: false });
    assert.equal(result.status, "completed");
    assert.equal(calls.length, 1, `关闭开关后应只调用 1 次 Writer，实际 ${calls.length}`);
  } finally {
    if (prev === undefined) delete process.env.OAW_PIPELINE_CHAPTERED_WRITER;
    else process.env.OAW_PIPELINE_CHAPTERED_WRITER = prev;
  }
});

console.log("\n▶ P0-3 D-03：多级标题 100% 保留（5 章 24 子标题 → 29 标题精确层级）");
await test("5 章 24 子标题生成 docx 后按顺序逐个核对 29 个标题文本与精确层级", async () => {
  const ws = mkWorkspace();
  const subPlan = [];
  const dist = [4, 5, 5, 5, 5];
  for (let c = 1; c <= 5; c += 1) {
    for (let k = 1; k <= dist[c - 1]; k += 1) {
      // 混合 level 2 / 3 / 4（第 4 章第 5 项给 level 4）
      const level = (c === 4 && k === 5) ? 4 : (k % 3 === 0 ? 3 : 2);
      subPlan.push({ chapter: c, level, text: `${c}.${k} 子标题${k}` });
    }
  }
  assert.equal(subPlan.length, 24, "固定 24 个子标题");
  const expected = [];
  for (let c = 1; c <= 5; c += 1) {
    expected.push({ level: 1, text: `第${c}章 章节标题` });
    for (const h of subPlan.filter((x) => x.chapter === c)) expected.push({ level: h.level, text: h.text });
  }
  const model = async (prompt, { stage, chapterIndex } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "标题报告", sections: [1, 2, 3, 4, 5].map((i) => ({ title: `第${i}章 章节标题` })) });
    if (stage === "writer") {
      const blocks = subPlan.filter((x) => x.chapter === chapterIndex).map((h) => ({ type: "heading", level: h.level, text: h.text }));
      blocks.push({ type: "paragraph", text: `第${chapterIndex}章正文内容` });
      return JSON.stringify({ blocks });
    }
    return "判定：pass";
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "多级标题报告", workspace: ws, emit, runModelTask: model, modelReview: false });
  assert.equal(result.status, "completed");
  assert.ok(result.deliverable, "应发布正式文件");
  const headings = await readDocxHeadings(path.join(ws, result.deliverable));
  assert.equal(headings.length, 29, `应 29 个标题，实际 ${headings.length}：${JSON.stringify(headings.map((h) => `${h.level}:${h.text}`))}`);
  assert.deepEqual(headings, expected, "29 个标题文本与层级必须 100% 精确匹配（禁止近似）");
});

console.log("\n▶ P0-3 D-04：15,000 字长文定点 revise");
await test("仅第 2、4 章有问题 → 仅 2 次修订调用，第 1/3/5 章内容哈希不变，verdict=pass", async () => {
  const ws = mkWorkspace();
  const chapterBodies = {};
  const reviseCalls = [];
  const makeChapter = (i) => ({
    blocks: Array.from({ length: 30 }, (_, k) => ({
      type: "paragraph",
      text: `第${i}章第${k + 1}段：围绕本章主题展开论述，提供详实数据支撑与可操作建议。`,
    })),
  });
  const model = async (prompt, { stage, chapterIndex, revise, sectionId } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "长报告", sections: [1, 2, 3, 4, 5].map((i) => ({ title: `第${i}章 章节` })) });
    if (stage === "writer") {
      if (revise) {
        reviseCalls.push(sectionId);
        return JSON.stringify({ blocks: Array.from({ length: 5 }, (_, k) => ({ type: "paragraph", text: `第${sectionId}章修订后第${k + 1}段：补充数据与结论。` })) });
      }
      const body = makeChapter(chapterIndex);
      chapterBodies[chapterIndex] = JSON.stringify(body.blocks);
      return JSON.stringify({ blocks: body.blocks });
    }
    // evaluator：第一轮挑出第 2、4 章问题，第二轮 pass
    return reviseCalls.length === 0
      ? '{"verdict":"revise","issues":["第2章 章节 内容需要补充","第4章 章节 数据需要核实"]}'
      : '{"verdict":"pass","issues":[]}';
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "一万五千字长报告", workspace: ws, emit, runModelTask: model, modelReview: true });
  assert.equal(result.status, "completed");
  assert.equal(result.verdict, "pass");
  assert.deepEqual(reviseCalls.sort(), ["ch-2", "ch-4"], `应只修订第 2、4 章，实际 ${reviseCalls}`);
  const finalSections = result.content.sections;
  for (const [i, key] of [[1, "ch-1"], [3, "ch-3"], [5, "ch-5"]]) {
    const sec = finalSections.find((s) => s.sectionId === key);
    assert.ok(sec, `第 ${i} 章槽位存在`);
    assert.equal(JSON.stringify(sec.blocks), chapterBodies[i], `第 ${i} 章内容哈希必须不变`);
  }
});

console.log("\n▶ P0-3 D-04：部分失败 + 严格拒收（第 4 章坏 JSON/丢表/空块/坏类型/超长）");
await test("第 4 章两次坏 JSON，第 2 章成功 → 第 4 章保留首稿、强制 revise、无假 pass", async () => {
  const ws = mkWorkspace();
  const fourthDraft = [{ type: "paragraph", text: "第4章首稿正文" }, { type: "table", rows: [["指标", "值"], ["人口", "120万"]] }];
  let badJsonCount = 0;
  const model = async (prompt, { stage, chapterIndex, revise, sectionId } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "拒收报告", sections: [1, 2, 3, 4, 5].map((i) => ({ title: `第${i}章 标题` })) });
    if (stage === "writer") {
      if (revise) {
        if (sectionId === "ch-2") return JSON.stringify({ blocks: [{ type: "paragraph", text: "第2章修订成功" }] });
        if (sectionId === "ch-4") { badJsonCount += 1; return "这不是合法 JSON{{{"; }
      }
      const blocks = chapterIndex === 4 ? fourthDraft : [{ type: "paragraph", text: `第${chapterIndex}章正文` }];
      return JSON.stringify({ blocks });
    }
    return '{"verdict":"revise","issues":["第2章 标题 需要完善","第4章 标题 数据不足"]}';
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "拒收测试报告", workspace: ws, emit, runModelTask: model, modelReview: true });
  assert.equal(result.status, "completed");
  assert.equal(result.verdict, "revise", "部分失败必须强制 revise");
  assert.notEqual(result.verdict, "pass", "绝不假 pass");
  assert.equal(result.published, false, "部分失败不得发布正式目标");
  assert.equal(badJsonCount, 2, "第 4 章应重试 1 次（共 2 次坏 JSON）");
  // 第 4 章保留首稿（含原表格），第 2 章被修订
  const s4 = result.content.sections.find((s) => s.sectionId === "ch-4");
  assert.deepEqual(s4.blocks, fourthDraft, "第 4 章保留首稿（含表格）");
  const s2 = result.content.sections.find((s) => s.sectionId === "ch-2");
  assert.equal(s2.blocks[0].text, "第2章修订成功");
  assert.ok(result.deliverable && result.deliverable !== "拒收测试报告.docx", "修订草稿不指向正式路径");
  assert.equal(fs.existsSync(path.join(ws, "拒收测试报告.docx")), false, "首次部分失败不得写正式目标");
});
await test("丢表/空块/坏类型/超长章各 1 例均被拒收（第 4 章保留首稿）", async () => {
  const ws = mkWorkspace();
  const badBlocks = {
    lostTable: [{ type: "paragraph", text: "丢了表格" }],
    empty: [{ type: "paragraph", text: "" }],
    badType: [{ type: "image", text: "坏类型" }],
    tooLong: [{ type: "paragraph", text: "字".repeat(30000) }],
  };
  for (const [kind, blocks] of Object.entries(badBlocks)) {
    const fourthDraft = [{ type: "paragraph", text: `第4章首稿（${kind}）` }, { type: "table", rows: [["A"], ["1"]] }];
    const model = async (prompt, { stage, chapterIndex, revise, sectionId } = {}) => {
      if (stage === "planner") return JSON.stringify({ title: "拒收细节", sections: [1, 2, 3, 4, 5].map((i) => ({ title: `第${i}章` })) });
      if (stage === "writer") {
        if (revise && sectionId === "ch-4") return JSON.stringify({ blocks });
        return JSON.stringify({ blocks: chapterIndex === 4 ? fourthDraft : [{ type: "paragraph", text: `第${chapterIndex}章正文` }] });
      }
      return '{"verdict":"revise","issues":["第4章 需要改写"]}';
    };
    const result = await runEditorialPipeline({ format: "docx", goal: `拒收-${kind}`, workspace: ws, emit, runModelTask: model, modelReview: true });
    assert.equal(result.verdict, "revise", `${kind} 应拒收并 revise`);
    const s4 = result.content.sections.find((s) => s.sectionId === "ch-4");
    assert.deepEqual(s4.blocks, fourthDraft, `${kind} 应保留首稿`);
  }
});

console.log("\n▶ P0-3：无归属/重复片段/超预算不猜改前 5 章");
await test("无归属/重复/超预算 → 多余模型调用次数 === 0", async () => {
  const ws = mkWorkspace();
  let reviseCalls = 0;
  const model = async (prompt, { stage, chapterIndex, revise } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "不猜改报告", sections: [1, 2, 3, 4, 5, 6].map((i) => ({ title: `第${i}章` })) });
    if (stage === "writer") {
      if (revise) { reviseCalls += 1; return JSON.stringify({ blocks: [{ type: "paragraph", text: "不应被调用" }] }); }
      return JSON.stringify({ blocks: [{ type: "paragraph", text: `第${chapterIndex}章正文` }] });
    }
    return '{"verdict":"revise","issues":["这条意见没有归属任何章节，也不该触发模型改写"]}';
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "不猜改前五章", workspace: ws, emit, runModelTask: model, modelReview: true });
  assert.equal(result.verdict, "revise");
  assert.equal(result.published, false);
  assert.equal(reviseCalls, 0, "无归属问题不得触发任何修订模型调用");
});

console.log("\n▶ P0-3：首写缺章稳定 ID（不压缩索引）");
await test("第 3 章首写失败 → 第 4/5 章保持 ch-4/ch-5 稳定 ID", async () => {
  const ws = mkWorkspace();
  const model = async (prompt, { stage, chapterIndex } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "缺章报告", sections: [1, 2, 3, 4, 5].map((i) => ({ title: `第${i}章` })) });
    if (stage === "writer") {
      if (chapterIndex === 3) return "这不是 JSON{{{";
      return JSON.stringify({ blocks: [{ type: "paragraph", text: `第${chapterIndex}章正文` }] });
    }
    return "判定：pass";
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "首写缺章报告", workspace: ws, emit, runModelTask: model, modelReview: false });
  const sections = result.content.sections;
  assert.equal(sections.length, 5, "槽位数保持 5");
  assert.deepEqual(sections.map((s) => s.sectionId), ["ch-1", "ch-2", "ch-3", "ch-4", "ch-5"], "第 4/5 章不得压缩索引");
  assert.equal(sections[2].status, "missing", "第 3 章标记 missing");
  assert.equal(sections[3].outlineIndex, 3, "第 4 章 outlineIndex 保持 3");
  assert.equal(sections[4].outlineIndex, 4, "第 5 章 outlineIndex 保持 4");
  // 缺章 → 不可发布正式目标
  assert.equal(result.published, false);
});

console.log("\n▶ P0-3：并发异格式隔离");
await test("固定时钟同名 报告.docx 与 报告.pptx 并发，运行目录完全隔离", async () => {
  const ws = mkWorkspace();
  const realNow = Date.now;
  Date.now = () => 1700000000000;
  try {
    const docxModel = async (prompt, { stage } = {}) => {
      if (stage === "planner") return '{"title":"报告","sections":[{"title":"章节A"}]}';
      if (stage === "writer") return '{"sections":[{"title":"章节A","blocks":[{"type":"paragraph","text":"这是 DOCX 专属内容"}]}]}';
      return "判定：pass";
    };
    const pptxModel = async (prompt, { stage } = {}) => {
      if (stage === "planner") return '{"title":"报告","slides":[{"title":"封面"}]}';
      if (stage === "writer") return '{"slides":[{"title":"封面","bullets":["这是 PPTX 专属内容"]}]}';
      return "判定：pass";
    };
    const [docxRes, pptxRes] = await Promise.all([
      runEditorialPipeline({ format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit, runModelTask: docxModel, modelReview: false }),
      runEditorialPipeline({ format: "pptx", goal: "报告", workspace: ws, outputPath: "报告.pptx", emit, runModelTask: pptxModel, modelReview: false }),
    ]);
    assert.equal(docxRes.status, "completed");
    assert.equal(pptxRes.status, "completed");
    assert.notEqual(docxRes.runDir, pptxRes.runDir, "docx 与 pptx 运行目录必须不同");
    assert.ok(fs.existsSync(path.join(ws, "报告.docx")) && fs.existsSync(path.join(ws, "报告.pptx")));
    assert.ok(path.basename(docxRes.runDir) !== path.basename(pptxRes.runDir));
  } finally {
    Date.now = realNow;
  }
});
await test("长同前缀目标名并发，中间目录隔离、零串写", async () => {
  const ws = mkWorkspace();
  const longPrefix = "这是一个非常非常非常长的目标名称前缀用于验证同前缀隔离".repeat(3).slice(0, -1);
  const a = `${longPrefix}甲报告`;
  const b = `${longPrefix}乙报告`;
  assert.equal(Buffer.byteLength(`${a}.docx`), 254, "目标名本身必须合法且接近 Linux 255 字节上限");
  assert.equal(Buffer.byteLength(`${b}.docx`), 254);
  const mkModel = (tag) => async (prompt, { stage } = {}) => {
    if (stage === "planner") return `{"title":"报告","sections":[{"title":"章节${tag}"}]}`;
    if (stage === "writer") return `{"sections":[{"title":"章节${tag}","blocks":[{"type":"paragraph","text":"专属内容${tag}"}]}]}`;
    return "判定：pass";
  };
  // 即使某一路失败，也等待另一条执行完全收尾，避免异步事件污染下一用例。
  const settled = await Promise.allSettled([
    runEditorialPipeline({ format: "docx", goal: "甲报告", workspace: ws, outputPath: `${a}.docx`, emit: () => {}, runModelTask: mkModel("甲"), modelReview: false }),
    runEditorialPipeline({ format: "docx", goal: "乙报告", workspace: ws, outputPath: `${b}.docx`, emit: () => {}, runModelTask: mkModel("乙"), modelReview: false }),
  ]);
  for (const result of settled) {
    if (result.status === "rejected") throw result.reason;
  }
  const [ra, rb] = settled.map((result) => result.value);
  assert.notEqual(ra.runDir, rb.runDir, "长同前缀目标运行目录必须不同");
  assert.ok(fs.existsSync(path.join(ws, `${a}.docx`)) && fs.existsSync(path.join(ws, `${b}.docx`)), "两个不同完整目标都应成功发布");
  const fa = fs.readFileSync(path.join(ws, ra.runDir, "candidate.docx"));
  const fb = fs.readFileSync(path.join(ws, rb.runDir, "candidate.docx"));
  assert.notDeepEqual(fa, fb, "长同前缀不得串写");
  assert.equal(fs.readdirSync(ws).filter((name) => name.endsWith(".tmp")).length, 0, "正式发布后不应残留临时文件");
  for (const result of [ra, rb]) {
    const journal = JSON.parse(fs.readFileSync(path.join(ws, result.runDir, "journal.json"), "utf8"));
    assert.ok(Buffer.byteLength(journal.tempFile) <= 64, "临时名长度固定且独立于正式目标");
  }
});

console.log("\n▶ P0-3：事件配对 1:1");
await test("按 (pipelineId, stage) 断言 started===finished 严格 1:1，保留 skipped", async () => {
  const ws = mkWorkspace();
  const caseEvents = [];
  const caseEmit = (type, data) => caseEvents.push({ type, ...data });
  await runEditorialPipeline({ format: "docx", goal: "事件配对报告", workspace: ws, emit: caseEmit, runModelTask: goodDocxModel, modelReview: false });
  const starts = caseEvents.filter((e) => e.type === "pipeline_started");
  assert.equal(starts.length, 1);
  const pipelineId = starts[0].pipelineId;
  assert.ok(pipelineId);
  const stageEvents = caseEvents.filter((e) => e.stage);
  assert.ok(stageEvents.length > 0, "不得空验收");
  assert.ok(stageEvents.every((e) => e.pipelineId === pipelineId), "阶段事件必须归属本轮流水线");
  const stages = [...new Set(stageEvents.map((e) => e.stage))];
  for (const stage of stages) {
    const started = stageEvents.filter((e) => e.type === "pipeline_stage_started" && e.stage === stage).length;
    const finished = stageEvents.filter((e) => e.type === "pipeline_stage_finished" && e.stage === stage).length;
    // runStage 的真实配对：started 与 finished 必须相等；仅 skipped/revise/revise_failed 可无 started
    assert.ok(started <= finished, `stage ${stage} started(${started}) 不得超过 finished(${finished})`);
    assert.equal(started, finished, `stage ${stage} 必须严格 1:1（started=${started}, finished=${finished}）`);
  }
  // sourceMarkdown 直通路径：planner/writer 只有 skipped finished，无 started
  const directEvents = [];
  await runEditorialPipeline({ format: "docx", goal: "直通配对", workspace: ws, emit: (type, data) => directEvents.push({ type, ...data }), sourceMarkdown: "# 标题\n\n正文内容。", runModelTask: async () => "判定：pass", modelReview: false });
  const skippedFinished = directEvents.filter((e) => e.type === "pipeline_stage_finished" && (e.stage === "planner" || e.stage === "writer"));
  assert.equal(skippedFinished.length, 2, "直通路径应保留 planner/writer skipped");
  assert.ok(skippedFinished.every((e) => e.status === "skipped"));
  const startedPlanner = directEvents.filter((e) => e.type === "pipeline_stage_started" && e.stage === "planner").length;
  assert.equal(startedPlanner, 0, "直通路径 planner 不应有 started");
});

console.log("\n▶ P0-3：故障注入（模型抛错/取消/第二轮渲染失败/rename 失败/提交前后崩溃）");
await test("模型抛错 → 正式文件逐字节不变、无假发布", async () => {
  const ws = mkWorkspace();
  const oldFile = path.join(ws, "模型抛错.docx");
  fs.writeFileSync(oldFile, "旧文件字节内容保持不变", "utf8");
  let calls = 0;
  const model = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"报告","sections":[{"title":"第一章"}]}';
    if (stage === "writer") { calls += 1; throw new Error("模型服务不可用"); }
    return "判定：pass";
  };
  await assert.rejects(() => runEditorialPipeline({ format: "docx", goal: "模型抛错", workspace: ws, outputPath: "模型抛错.docx", emit, runModelTask: model, modelReview: false }), /模型服务不可用/);
  assert.equal(fs.readFileSync(oldFile, "utf8"), "旧文件字节内容保持不变", "旧正式文件逐字节不变");
});
await test("已有目标全通过 → 只产独立候选、不原位覆盖、正式目标逐字节不变", async () => {
  const ws = mkWorkspace();
  const oldFile = path.join(ws, "既有目标.docx");
  const oldBytes = Buffer.from("这是旧文件的既有内容字节");
  fs.writeFileSync(oldFile, oldBytes);
  const model = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"报告","sections":[{"title":"第一章"}]}';
    if (stage === "writer") return '{"sections":[{"title":"第一章","blocks":[{"type":"paragraph","text":"新内容"}]}]}';
    return "判定：pass";
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "既有目标", workspace: ws, outputPath: "既有目标.docx", emit, runModelTask: model, modelReview: false });
  assert.equal(result.verdict, "pass", "内容验收通过");
  assert.equal(result.published, false, "入口已存在目标必须只产候选，不发布覆盖");
  assert.equal(result.draft, true);
  assert.notEqual(result.deliverable, "既有目标.docx", "不得把既有正式目标误报为本轮产物");
  assert.ok(result.deliverable && result.deliverable.endsWith(".docx"), "应交付候选草稿路径");
  assert.ok(fs.readFileSync(oldFile).equals(oldBytes), "正式目标全程逐字节不变");
  const leftovers = fs.readdirSync(ws).filter((n) => n.endsWith(".tmp"));
  assert.equal(leftovers.length, 0, "不得残留临时文件（锁资源释放）");
});
await test("提交后崩溃（journal committed 写失败，入口无旧件）→ 新件保留、恢复判 committed", async () => {
  const ws = mkWorkspace();
  const model = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"报告","sections":[{"title":"第一章"}]}';
    if (stage === "writer") return '{"sections":[{"title":"第一章","blocks":[{"type":"paragraph","text":"全新内容"}]}]}';
    return "判定：pass";
  };
  const origWrite = fs.writeFileSync;
  fs.writeFileSync = (file, data, ...args) => {
    if (String(data).includes('"phase": "committed"')) throw new Error("注入提交后崩溃");
    return origWrite.call(fs, file, data, ...args);
  };
  try {
    await assert.rejects(() => runEditorialPipeline({ format: "docx", goal: "提交后崩溃", workspace: ws, outputPath: "提交后崩溃.docx", emit, runModelTask: model, modelReview: false }), /注入提交后崩溃/);
  } finally {
    fs.writeFileSync = origWrite;
  }
  assert.ok(fs.existsSync(path.join(ws, "提交后崩溃.docx")), "link 提交已生效，新件保留");
  // 凭预写运行记录 + 残余运行目录重启恢复：新件哈希 → committed
  const pipelineBase = path.join(ws, ".pipeline");
  const keyDirs = fs.readdirSync(pipelineBase);
  const recoveries = [];
  for (const k of keyDirs) {
    recoveries.push(...recoverResidualRuns(pipelineBase, k, fs.realpathSync(ws)));
  }
  assert.ok(recoveries.some((r) => r.status === "committed"), `应识别为 committed，实际 ${JSON.stringify(recoveries)}`);
});
await test("提交前崩溃（link 失败，无旧件）→ 目标仍不存在、恢复判 abandoned", async () => {
  const ws = mkWorkspace();
  const model = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"报告","sections":[{"title":"第一章"}]}';
    if (stage === "writer") return '{"sections":[{"title":"第一章","blocks":[{"type":"paragraph","text":"内容"}]}]}';
    return "判定：pass";
  };
  const origLink = fs.linkSync;
  fs.linkSync = () => { throw new Error("注入 link 失败（提交前崩溃）"); };
  try {
    await assert.rejects(() => runEditorialPipeline({ format: "docx", goal: "提交前崩溃", workspace: ws, outputPath: "提交前崩溃.docx", emit, runModelTask: model, modelReview: false }), /注入 link 失败/);
  } finally {
    fs.linkSync = origLink;
  }
  assert.equal(fs.existsSync(path.join(ws, "提交前崩溃.docx")), false, "提交前崩溃不得创建正式目标");
  const pipelineBase = path.join(ws, ".pipeline");
  const keyDirs = fs.readdirSync(pipelineBase);
  const recoveries = [];
  for (const k of keyDirs) recoveries.push(...recoverResidualRuns(pipelineBase, k, fs.realpathSync(ws)));
  assert.ok(recoveries.some((r) => r.status === "abandoned"), `应识别为 abandoned，实际 ${JSON.stringify(recoveries)}`);
});
await test("第二轮渲染失败 → 无发布、无假 pass、旧件不变", async () => {
  const ws = mkWorkspace();
  const oldFile = path.join(ws, "第二轮渲染失败.docx");
  fs.writeFileSync(oldFile, "旧内容", "utf8");
  let writerRound = 0;
  const model = async (prompt, { stage, revise, sectionId } = {}) => {
    if (stage === "planner") return '{"title":"报告","sections":[{"title":"第一章 概述"},{"title":"第二章 附表"}]}';
    if (stage === "writer") {
      if (revise) return JSON.stringify({ blocks: [{ type: "paragraph", text: "附表说明。" }] });
      writerRound += 1;
      return JSON.stringify({ sections: [{ title: "第一章 概述", blocks: [{ type: "paragraph", text: "概述内容。" }] }] });
    }
    return writerRound === 1 ? "缺少第二章\n判定：revise" : "判定：pass";
  };
  // 第二轮 candidate.docx 写入时注入失败
  let candidateWrites = 0;
  const origWrite = fs.promises.writeFile;
  fs.promises.writeFile = async (file, ...args) => {
    if (String(file).endsWith("candidate.docx")) {
      candidateWrites += 1;
      if (candidateWrites === 2) throw new Error("注入第二轮渲染失败");
    }
    return origWrite.call(fs.promises, file, ...args);
  };
  try {
    await assert.rejects(() => runEditorialPipeline({ format: "docx", goal: "第二轮渲染失败", workspace: ws, outputPath: "第二轮渲染失败.docx", emit, runModelTask: model, modelReview: true }), /注入第二轮渲染失败/);
  } finally {
    fs.promises.writeFile = origWrite;
  }
  assert.equal(fs.readFileSync(oldFile, "utf8"), "旧内容", "第二轮渲染失败后旧件逐字节不变");
});
await test("恢复冲突：第三哈希保留现场不覆盖", async () => {
  const ws = mkWorkspace();
  const pipelineBase = path.join(ws, ".pipeline");
  const keyDir = path.join(pipelineBase, "testkey");
  const runDir = path.join(keyDir, "run1");
  fs.mkdirSync(runDir, { recursive: true });
  const deliverable = path.join(ws, "冲突.docx");
  fs.writeFileSync(deliverable, "外部已修改的第三种内容", "utf8");
  fs.writeFileSync(path.join(runDir, "journal.json"), JSON.stringify({
    phase: "pre-commit",
    deliverablePath: deliverable,
    oldHash: "aaaa",
    candidateHash: "bbbb",
    tempFile: ".冲突.docx.x.tmp",
  }));
  const results = recoverResidualRuns(pipelineBase, "testkey", fs.realpathSync(ws));
  assert.equal(results[0].status, "conflict", "第三哈希应报冲突");
  assert.equal(fs.readFileSync(deliverable, "utf8"), "外部已修改的第三种内容", "冲突时保留现场不覆盖");
});

console.log("\n▶ P0-3：诊断脱敏");
await test("revise-report.json 路径为工作区相对路径，文本不含绝对前缀/sk-/Bearer", async () => {
  const ws = mkWorkspace();
  const model = async (prompt, { stage, chapterIndex, revise, sectionId } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "脱敏报告", sections: [1, 2, 3, 4, 5].map((i) => ({ title: `第${i}章` })) });
    if (stage === "writer") {
      if (revise) return "坏 JSON{{{ sk-abcdefgh1234";
      return JSON.stringify({ blocks: [{ type: "paragraph", text: `第${chapterIndex}章正文` }] });
    }
    return '{"verdict":"revise","issues":["第2章 需要补充数据"]}';
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "脱敏报告", workspace: ws, emit, runModelTask: model, modelReview: true });
  assert.equal(result.verdict, "revise");
  const reportPath = path.join(ws, result.runDir, "revise-report.json");
  assert.ok(fs.existsSync(reportPath), "revise-report.json 应存在");
  const report = fs.readFileSync(reportPath, "utf8");
  assert.ok(!report.includes(ws), "revise-report.json 不得含绝对路径前缀");
  assert.ok(!report.includes("sk-abcdefgh1234"), "不得含 sk- 密钥");
  assert.ok(!/Bearer\s+[A-Za-z0-9]/.test(report), "不得含 Bearer 令牌");
});

console.log("\n▶ P0-3：未提交/取消不指向正式路径");
await test("未提交（revise）时 deliverable 不指向正式路径，且不因旧正式文件存在而误判", async () => {
  const ws = mkWorkspace();
  const oldFile = path.join(ws, "未提交.docx");
  fs.writeFileSync(oldFile, "上一轮的旧正式文件", "utf8");
  const model = async (prompt, { stage, chapterIndex, revise } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "未提交", sections: [1, 2, 3, 4, 5].map((i) => ({ title: `第${i}章` })) });
    if (stage === "writer") {
      if (revise) return "坏 JSON{{{";
      return JSON.stringify({ blocks: [{ type: "paragraph", text: `第${chapterIndex}章正文` }] });
    }
    return '{"verdict":"revise","issues":["第2章 需要补充"]}';
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "未提交", workspace: ws, outputPath: "未提交.docx", emit, runModelTask: model, modelReview: true });
  assert.equal(result.status, "completed");
  assert.equal(result.verdict, "revise");
  assert.notEqual(result.deliverable, "未提交.docx", "未提交时 deliverable 不得指向正式路径");
  assert.equal(result.published, false);
  assert.equal(fs.readFileSync(oldFile, "utf8"), "上一轮的旧正式文件", "旧正式文件不得被误发布覆盖");
  assert.ok(result.deliverable && result.deliverable.endsWith(".docx"), "草稿候选以相对路径交付并标 draft");
  assert.equal(result.draft, true);
});

console.log("\n▶ P0-3 r2：发布安全与归章合并回归（验收探针 1A/1B/2/3A/3B/3C）");
await test("1A 已有目标最后复查后提交前外部写入 → 外部字节保留、不覆盖、不误报正式路径", async () => {
  const ws = mkWorkspace();
  const target = path.join(ws, "报告.docx");
  fs.writeFileSync(target, "OLD_VALID_V1");
  const md = "# 报告\n\n## 一、现状\n\n2026年完成投资3500亿元，同比增长6.8%。";
  let overwriteAttempt = false;
  const origLink = fs.linkSync;
  const origRename = fs.renameSync;
  fs.linkSync = (s, d) => { if (path.resolve(d) === path.resolve(target)) overwriteAttempt = true; return origLink.call(fs, s, d); };
  fs.renameSync = (s, d) => { if (path.resolve(d) === path.resolve(target)) { overwriteAttempt = true; fs.writeFileSync(d, "EXTERNAL_EDIT_MUST_SURVIVE"); } return origRename.call(fs, s, d); };
  try {
    const res = await runEditorialPipeline({ format: "docx", goal: "报告", workspace: ws, sourceMarkdown: md, modelReview: false, emit });
    assert.equal(res.published, false);
    assert.equal(res.draft, true);
    assert.notEqual(res.deliverable, "报告.docx");
    assert.equal(fs.readFileSync(target, "utf8"), "OLD_VALID_V1", "外部字节必须保留，不得原位覆盖");
    assert.equal(overwriteAttempt, false, "永不尝试原位覆盖既有目标");
  } finally {
    fs.linkSync = origLink;
    fs.renameSync = origRename;
  }
});
await test("1B 运行期外部改稿 → 外部字节保留、不发布覆盖", async () => {
  const ws = mkWorkspace();
  const target = path.join(ws, "运行期改稿.docx");
  fs.writeFileSync(target, "OLD_VALID_V1");
  const model = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"报告","sections":[{"title":"第一章 现状"}]}';
    if (stage === "writer") {
      fs.writeFileSync(target, "EXTERNAL_EDIT_DURING_RUN");
      return JSON.stringify({ sections: [{ title: "第一章 现状", blocks: [{ type: "paragraph", text: "2026年完成投资3500亿元，同比增长6.8%。" }] }] });
    }
    return '{"verdict":"pass","issues":[]}';
  };
  const res = await runEditorialPipeline({ format: "docx", goal: "运行期改稿", workspace: ws, outputPath: "运行期改稿.docx", emit, runModelTask: model, modelReview: false });
  assert.equal(res.published, false);
  assert.equal(fs.readFileSync(target, "utf8"), "EXTERNAL_EDIT_DURING_RUN", "运行期外部改稿必须保留");
  assert.notEqual(res.deliverable, "运行期改稿.docx");
});
await test("2 入口不存在并发双写 → 一胜一冲突、胜者文件保留、无降级覆盖", async () => {
  const ws = mkWorkspace();
  const md1 = "# 并发报告A\n\n## 一、现状\n\n2026年完成投资3500亿元，同比增长6.8%。";
  const md2 = "# 并发报告B\n\n## 一、现状\n\n2026年完成投资4200亿元，同比增长7.2%。";
  const [r1, r2] = await Promise.allSettled([
    runEditorialPipeline({ format: "docx", goal: "并发新件", workspace: ws, sourceMarkdown: md1, modelReview: false, emit }),
    runEditorialPipeline({ format: "docx", goal: "并发新件", workspace: ws, sourceMarkdown: md2, modelReview: false, emit }),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
  const rejected = [r1, r2].filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1, "应恰好 1 个成功独占发布");
  assert.equal(rejected.length, 1, "应恰好 1 个报冲突");
  assert.ok(fs.existsSync(path.join(ws, "并发新件.docx")), "胜者文件完整保留");
  assert.equal(fs.readdirSync(ws).filter((n) => n.endsWith(".tmp")).length, 0, "无残留临时文件");
  assert.equal(fulfilled[0].value.published, true, "胜者应已发布");
});
await test("3A 归章兜底同规则多章歧义 → 0 修订调用、不猜改", async () => {
  const ws = mkWorkspace();
  let reviseCalls = 0;
  const model = async (prompt, { stage, revise } = {}) => {
    if (revise) { reviseCalls += 1; return '{"blocks":[{"type":"paragraph","text":"修订后。"}]}'; }
    if (stage === "planner") return '{"title":"歧义测试","sections":[{"title":"第一章 现状"},{"title":"第二章 目标"},{"title":"第三章 方案"}]}';
    if (stage === "writer") {
      return JSON.stringify({
        sections: [
          { title: "第一章 现状", blocks: [{ type: "paragraph", text: "他说：“第一章未闭合引号。" }] },
          { title: "第二章 目标", blocks: [{ type: "paragraph", text: "2035年目标明确。" }] },
          { title: "第三章 方案", blocks: [{ type: "paragraph", text: "他说：“第三章也未闭合引号。" }] },
        ],
      });
    }
    return '{"verdict":"pass","issues":[]}';
  };
  const res = await runEditorialPipeline({ format: "docx", goal: "同规则多章歧义", workspace: ws, runModelTask: model, modelReview: false, emit });
  assert.equal(reviseCalls, 0, "同规则多章歧义不得猜改");
  assert.equal(res.published, false);
  assert.equal(res.verdict, "revise");
});
await test("3B 归章兜底合并后超预算（4 直接 + 2 兜底 = 6 > 5）→ 0 修订调用", async () => {
  const ws = mkWorkspace();
  let reviseCalls = 0;
  const model = async (prompt, { stage, revise, chapterIndex } = {}) => {
    if (revise) { reviseCalls += 1; return '{"blocks":[{"type":"paragraph","text":"修订后合规文本。"}]}'; }
    if (stage === "planner") {
      return JSON.stringify({ title: "超预算测试", sections: ["第一章 现状", "第二章 目标", "第三章 方案", "第四章 投资", "第五章 保障", "第六章 评估"].map((t) => ({ title: t })) });
    }
    if (stage === "writer") {
      if (chapterIndex === 5) return '{"blocks":[{"type":"paragraph","text":"他说：“第五章未闭合引号。"}]}';
      if (chapterIndex === 6) return '{"blocks":[{"type":"paragraph","text":"规划期 2026—2030年推进建设。"}]}';
      return `{"blocks":[{"type":"paragraph","text":"第${chapterIndex}章正常正文内容，2026年投资100亿元。"}]}`;
    }
    if (stage === "evaluator") {
      return JSON.stringify({ verdict: "revise", issues: ["ch-1 内容需补充数据", "ch-2 内容需补充数据", "ch-3 内容需补充数据", "ch-4 内容需补充数据"] });
    }
    return "";
  };
  const res = await runEditorialPipeline({ format: "docx", goal: "兜底合并超预算", workspace: ws, runModelTask: model, modelReview: true, emit });
  assert.equal(reviseCalls, 0, "合并去重后超预算必须 0 次修订调用");
  assert.equal(res.published, false);
  assert.equal(res.verdict, "revise");
});
await test("3C 归章兜底同章去重合并（ch-1 直接+兜底）→ 修订恰 1 次、revisedSectionIds=[ch-1]", async () => {
  const ws = mkWorkspace();
  const revisedSectionIds = [];
  const model = async (prompt, { stage, revise, sectionId } = {}) => {
    if (revise) {
      revisedSectionIds.push(sectionId);
      return '{"blocks":[{"type":"paragraph","text":"2026年完成投资3500亿元，同比增长6.8%。"}]}';
    }
    if (stage === "planner") return '{"title":"重复归章测试","sections":[{"title":"第一章 现状"},{"title":"第二章 目标"},{"title":"第三章 方案"}]}';
    if (stage === "writer") {
      return JSON.stringify({
        sections: [
          { title: "第一章 现状", blocks: [{ type: "paragraph", text: "他说：“第一章未闭合引号。" }] },
          { title: "第二章 目标", blocks: [{ type: "paragraph", text: "2035年目标明确。" }] },
          { title: "第三章 方案", blocks: [{ type: "paragraph", text: "新建轨道交通12.4公里。" }] },
        ],
      });
    }
    if (stage === "evaluator") {
      return revisedSectionIds.length === 0
        ? JSON.stringify({ verdict: "revise", issues: ["ch-1 需补充数据"] })
        : JSON.stringify({ verdict: "pass", issues: [] });
    }
    return "";
  };
  const res = await runEditorialPipeline({ format: "docx", goal: "同章重复归章", workspace: ws, runModelTask: model, modelReview: true, emit });
  assert.deepEqual(revisedSectionIds, ["ch-1"], "同章直接+兜底应合并去重，只修订 1 次");
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(failed ? "\n编辑流水线测试：存在失败" : "\n编辑流水线测试：全部通过");
process.exit(failed);
