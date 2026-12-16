#!/usr/bin/env node
/**
 * Editorial Pipeline 测试（P2-A，方案 §5.2）。
 * 只测纯编排逻辑（server/编辑流水线.mjs），模型会话注入模拟实现；
 * agent.mjs 的 editorial_pipeline 工具接线由集成测试覆盖。
 *
 * 用法: node scripts/编辑流水线测试.mjs
 * 退出码: 0 = 全部通过, 1 = 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
} from "../server/编辑流水线.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
let failed = 0;
const test = (name, fn) => Promise.resolve().then(fn).then(
  () => console.log(`  ✓ ${name}`),
  (e) => { failed = 1; console.error(`  ✗ ${name}: ${e.message}`); },
);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-test-"));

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

console.log("\n▶ docx 流水线（一次通过）");
const events = [];
const emit = (type, data) => events.push({ type, stage: data.stage, status: data.status || data.finalStatus });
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
  const result = await runEditorialPipeline({ format: "docx", goal: "城市更新单元规划说明报告", workspace: tmp, emit, runModelTask: goodDocxModel });
  assert.equal(result.status, "completed");
  assert.ok(result.deliverable && result.deliverable.endsWith(".docx"));
  assert.ok(fs.existsSync(path.join(tmp, result.deliverable)));
  const flow = events.map((e) => `${e.type}:${e.stage || ""}`).join(",");
  assert.match(flow, /pipeline_started/);
  assert.match(flow, /pipeline_stage_started:planner/);
  assert.match(flow, /pipeline_stage_finished:writer/);
  assert.match(flow, /pipeline_stage_finished:formatter/);
  assert.match(flow, /pipeline_stage_finished:evaluator/);
  assert.match(flow, /pipeline_finished/);
  assert.ok(result.checks.length >= 5, `应有确定性+模型检查（实际 ${result.checks.length}）`);
  assert.deepEqual(result.issues, []);
  // 中间产物落盘（§5.2：每步产出可检查的中间产物）
  assert.ok(fs.existsSync(path.join(tmp, ".pipeline", "城市更新单元规划说明报告.outline.json")), "outline.json 中间产物");
  assert.ok(fs.existsSync(path.join(tmp, ".pipeline", "城市更新单元规划说明报告.content.json")), "content.json 中间产物");
});

console.log("\n▶ pptx 流水线");
await test("pptx 一次通过且页数一致", async () => {
  const pptModel = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"汇报","slides":[{"title":"封面"},{"title":"指标体系"},{"title":"计划"}]}';
    if (stage === "writer") return '{"slides":[{"title":"封面","bullets":["城市更新汇报"]},{"title":"指标体系","bullets":["人口120万"],"table":{"headers":["指标","值"],"rows":[["人口","120万"]]}},{"title":"计划","bullets":["分三期"]}]}';
    return "判定：pass";
  };
  const result = await runEditorialPipeline({ format: "pptx", goal: "城市更新工作汇报演示", workspace: tmp, emit, runModelTask: pptModel, modelReview: true });
  assert.equal(result.status, "completed");
  assert.ok(result.checks.some((c) => c.includes("幻灯片 3 页")));
  assert.ok(result.checks.some((c) => c.includes("章节覆盖 3/3")));
});
await test("pptx 支持 sourceMarkdown 直通（按标题分页）", async () => {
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
    format: "pptx",
    goal: "金东区农村公路网布局规划汇报",
    workspace: tmp,
    emit,
    sourceMarkdown: markdown,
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

console.log("\n▶ revise 回环（≤1 轮）");
await test("内容缺漏触发 revise→补写→复渲染→通过；Formatter 跑两遍", async () => {
  events.length = 0;
  let writerRound = 0;
  const reviseModel = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"报告","sections":[{"title":"第一章 概述"},{"title":"第二章 附表"}]}';
    if (stage === "writer") {
      writerRound += 1;
      return writerRound === 1
        ? '{"sections":[{"title":"第一章 概述","blocks":[{"type":"paragraph","text":"概述内容。"}]}]}'
        : '{"sections":[{"title":"第一章 概述","blocks":[{"type":"paragraph","text":"概述内容。"}]},{"title":"第二章 附表","blocks":[{"type":"paragraph","text":"附表说明。"}]}]}';
    }
    return writerRound === 1 ? "- 缺少章节：第二章 附表\n判定：revise" : "已补齐\n判定：pass";
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "回环测试报告", workspace: tmp, emit, runModelTask: reviseModel });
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
  const brokenModel = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"坏报告","sections":[{"title":"第一章"}]}';
    if (stage === "writer") return '{"sections":[]}'; // 没有内容块 → formatter 抛错
    return "判定：pass";
  };
  await assert.rejects(
    () => runEditorialPipeline({ format: "docx", goal: "结构性损坏报告", workspace: tmp, emit, runModelTask: brokenModel, modelReview: false }),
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
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => runEditorialPipeline({
      format: "docx", goal: "取消测试报告", workspace: tmp, emit,
      runModelTask: async () => { throw new Error("流水线已取消"); },
      signal: controller.signal,
    }),
    /取消/,
  );
  const finished = events.find((e) => e.type === "pipeline_finished");
  assert.equal(finished.status, "cancelled");
});
await test("输出路径越界被拒绝", async () => {
  await assert.rejects(
    () => runEditorialPipeline({ format: "docx", goal: "越界测试", workspace: tmp, outputPath: "../外部.docx", emit, runModelTask: goodDocxModel }),
    /超出当前工作区/,
  );
});

console.log("\n▶ 分章写盘（批次 C）");
await test("章节 ≥5 时逐章写盘并拼接（不再被单次输出上限截断）", async () => {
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
  const result = await runEditorialPipeline({ format: "docx", goal: "分章写盘回归报告", workspace: tmp, emit, runModelTask: chapteredModel });
  assert.equal(result.status, "completed");
  assert.equal(calls.length, 6, `应按章调用 6 次 Writer，实际 ${calls.length}`);
  assert.deepEqual(calls.map((c) => c.chapterIndex).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
  for (const call of calls) {
    assert.ok(call.prompt.includes("只撰写第"), "每章提示词应限定只写该章");
    assert.ok(call.prompt.includes("全文章节顺序"), "应给全文章节顺序，避免重复/漏写");
  }
  const chapterFiles = fs.readdirSync(path.join(tmp, ".pipeline")).filter((name) => name.includes(".writer.ch-"));
  assert.equal(chapterFiles.length, 6, `应有 6 个分章中间产物，实际 ${chapterFiles.length}`);
  const assembled = JSON.parse(fs.readFileSync(path.join(tmp, ".pipeline", "分章写盘回归报告.content.json"), "utf8"));
  assert.equal(assembled.sections.length, 6, "拼接后应保留全部章节");
  assert.deepEqual(assembled.sections.map((item) => item.title), [1, 2, 3, 4, 5, 6].map((i) => `第${i}章 分章测试`));
  // 章节数最终由 formatter/evaluator 汇总，写作阶段的 checks 不进 result.checks；
  // 这里以「6 章全覆盖 + 6 个分章中间产物 + 拼接结果」为证据。
  assert.ok(result.checks.some((c) => c.includes("章节覆盖 6/6")), `应报告 6 章全覆盖，实际：${result.checks.join(' | ')}`);
});

await test("章节少于 5 时仍走单次写入（不为小文档多付调用）", async () => {
  const calls = [];
  const smallModel = async (prompt, { stage } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "小报告", sections: [1, 2, 3].map((i) => ({ title: `第${i}章` })) });
    if (stage === "writer") { calls.push(prompt); return JSON.stringify({ sections: [1, 2, 3].map((i) => ({ title: `第${i}章`, blocks: [{ type: "paragraph", text: "内容" }] })) }); }
    return "判定：pass";
  };
  const result = await runEditorialPipeline({ format: "docx", goal: "小报告回归", workspace: tmp, emit, runModelTask: smallModel });
  assert.equal(result.status, "completed");
  assert.equal(calls.length, 1, `3 章应只调用 1 次 Writer，实际 ${calls.length}`);
});

await test("OAW_PIPELINE_CHAPTERED_WRITER=0 可回退单次写入", async () => {
  const calls = [];
  const sixModel = async (prompt, { stage } = {}) => {
    if (stage === "planner") return JSON.stringify({ title: "回退报告", sections: [1, 2, 3, 4, 5, 6].map((i) => ({ title: `第${i}章` })) });
    if (stage === "writer") { calls.push(prompt); return JSON.stringify({ sections: [1, 2, 3, 4, 5, 6].map((i) => ({ title: `第${i}章`, blocks: [{ type: "paragraph", text: "内容" }] })) }); }
    return "判定：pass";
  };
  const prev = process.env.OAW_PIPELINE_CHAPTERED_WRITER;
  process.env.OAW_PIPELINE_CHAPTERED_WRITER = "0";
  try {
    const result = await runEditorialPipeline({ format: "docx", goal: "回退报告回归", workspace: tmp, emit, runModelTask: sixModel });
    assert.equal(result.status, "completed");
    assert.equal(calls.length, 1, `关闭开关后应只调用 1 次 Writer，实际 ${calls.length}`);
  } finally {
    if (prev === undefined) delete process.env.OAW_PIPELINE_CHAPTERED_WRITER;
    else process.env.OAW_PIPELINE_CHAPTERED_WRITER = prev;
  }
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(failed ? "\n编辑流水线测试：存在失败" : "\n编辑流水线测试：全部通过");
process.exit(failed);
