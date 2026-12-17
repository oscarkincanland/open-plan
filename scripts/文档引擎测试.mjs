#!/usr/bin/env node
/**
 * 原生文档引擎测试（P1-A / P1-B / P2-C，方案 §5.4/§5.5）。
 * 覆盖：能力矩阵与 needsCli 路由、三格式 create、docx/pptx/xlsx 读取（text/outline/stats）、
 * docx 全文查找替换（单 run / 跨 run 合并 / 未命中 / 修订文档交 CLI）、结构化生成器、CLI 降级。
 *
 * 用法: node scripts/文档引擎测试.mjs
 * 退出码: 0 = 全部通过, 1 = 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import {
  isNativeOfficeEnabled,
  canCreateNatively,
  createNativeOffice,
  runNativeOfficeCommand,
  needsCli,
  officeCapabilityMatrix,
  buildDocxFromBlocks,
  buildPptxFromSlides,
  markdownToBlocks,
  parseInlineRuns,
  stripInlineMarkdown,
} from "../server/文档引擎.mjs";
import { runOfficecli } from "../server/office.mjs";
import { checkGenreEssentials } from "../server/office规范/文体要素.mjs";
import { runEditorialPipeline } from "../server/编辑流水线.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
let failed = 0;
const test = (name, fn) => Promise.resolve().then(fn).then(
  () => console.log(`  ✓ ${name}`),
  (e) => { failed = 1; console.error(`  ✗ ${name}: ${e.message}`); },
);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doceng-test-"));

console.log("\n▶ 能力矩阵与路由（P2-C）");
await test("矩阵覆盖三种格式且 native/requiresCli 无交集", () => {
  const matrix = officeCapabilityMatrix();
  for (const format of ["docx", "xlsx", "pptx"]) {
    assert.ok(matrix[format], `缺少 ${format} 矩阵`);
    const native = new Set(matrix[format].native);
    for (const item of matrix[format].requiresCli) assert.ok(!native.has(item), `${format} 的 ${item} 不能同时在两侧`);
  }
});
await test("needsCli：create/view 读取模式原生，view 渲染与 set 属性走 CLI", () => {
  assert.equal(needsCli("create").needsCli, false);
  assert.equal(needsCli("view", ["view", "a.docx", "text"]).needsCli, false);
  assert.equal(needsCli("view", ["view", "a.docx", "outline"]).needsCli, false);
  assert.equal(needsCli("view", ["view", "a.docx", "stats"]).needsCli, false);
  assert.equal(needsCli("view", ["view", "a.docx", "html"]).needsCli, true);
  assert.equal(needsCli("view", ["view", "a.docx", "screenshot"]).needsCli, true);
  assert.equal(needsCli("set", ["set", "a.docx", "/", "--find", "x", "--replace", "y"]).needsCli, false);
  assert.equal(needsCli("set", ["set", "a.docx", "/", "--prop", "bold=true"]).needsCli, true);
  assert.equal(needsCli("set", ["set", "a.docx", "/body/p[3]", "--find", "x", "--replace", "y"]).needsCli, true, "定点替换必须走 CLI");
  assert.equal(needsCli("get", ["get", "a.docx", "/"]).needsCli, true);
  assert.equal(needsCli("batch", ["batch", "a.docx"]).needsCli, true);
});
await test("OAW_OFFICE_NATIVE=0 时全部交回 CLI", async () => {
  process.env.OAW_OFFICE_NATIVE = "0";
  try {
    assert.equal(await runNativeOfficeCommand(["create", "开关.docx"], { cwd: tmp }), null);
  } finally {
    process.env.OAW_OFFICE_NATIVE = "1";
  }
  assert.equal(isNativeOfficeEnabled(), true);
});

console.log("\n▶ create（P1-A docx/xlsx + P1-B pptx）");
await test("canCreateNatively 识别三格式，忽略其它", () => {
  assert.deepEqual(canCreateNatively(["create", "报告.docx"]), { file: "报告.docx", format: "docx" });
  assert.equal(canCreateNatively(["create", "数据.xlsx"]).format, "xlsx");
  assert.equal(canCreateNatively(["create", "演示.pptx"]).format, "pptx");
  assert.equal(canCreateNatively(["create", "说明.pdf"]), null);
  assert.equal(canCreateNatively(["view", "报告.docx", "text"]), null);
});
await test("原生创建 docx/xlsx/pptx 且结果与 officecli 同形", async () => {
  for (const file of ["报告.docx", "子目录/数据.xlsx", "演示.pptx"]) {
    const result = await createNativeOffice(["create", file], { cwd: tmp });
    assert.ok(result, `${file} 应命中原生`);
    assert.equal(result.code, 0);
    assert.equal(result.engine, "native");
    assert.ok(fs.existsSync(path.join(tmp, file)), `${file} 应已落盘`);
    assert.ok(result.text.includes(file));
  }
});
await test("已存在文件与越界路径不命中原生（交回 CLI 语义）", async () => {
  assert.equal(await createNativeOffice(["create", "报告.docx"], { cwd: tmp }), null, "已存在应返回 null");
  assert.equal(await createNativeOffice(["create", "../外部.docx"], { cwd: tmp }), null, "越界应返回 null");
});
await test("runOfficecli create 走原生（engine=native），未命中回退 CLI", async () => {
  const result = await runOfficecli(["create", "路由.docx"], { cwd: tmp });
  assert.equal(result.engine, "native");
  // view html 不在原生范围 → 会走 CLI（本机未装 CLI 时 code 非 0，但不应是 native）
  const cliResult = await runOfficecli(["view", "路由.docx", "html"], { cwd: tmp }).catch(() => null);
  if (cliResult) assert.notEqual(cliResult.engine, "native");
});

console.log("\n▶ docx 读取与替换（P1-A）");
await test("view text/outline/stats 读取内容与结构", async () => {
  const { Document, Packer, Paragraph, HeadingLevel, Table, TableRow, TableCell, WidthType } = await import("docx");
  const doc = new Document({ sections: [{ children: [
    new Paragraph({ text: "城市更新专项规划", heading: HeadingLevel.HEADING_1 }),
    new Paragraph({ text: "本轮规划范围包括老城区与滨海新区，总人口约 120 万。" }),
    new Paragraph({ text: "总体目标：提质提效，建设宜居城市。" }),
    new Table({ rows: [new TableRow({ children: [new TableCell({ children: [new Paragraph("指标")] })] })], width: { size: 100, type: WidthType.PERCENTAGE } }),
  ] }] });
  fs.writeFileSync(path.join(tmp, "规划.docx"), await Packer.toBuffer(doc));

  const text = await runNativeOfficeCommand(["view", "规划.docx", "text"], { cwd: tmp });
  assert.ok(text.text.includes("城市更新专项规划"));
  assert.ok(text.text.includes("总人口约 120 万"));
  assert.equal(text.engine, "native");

  const outline = await runNativeOfficeCommand(["view", "规划.docx", "outline"], { cwd: tmp });
  assert.match(outline.text, /^# 城市更新专项规划$/m);

  const stats = await runNativeOfficeCommand(["view", "规划.docx", "stats"], { cwd: tmp });
  assert.equal(stats.json.format, "docx");
  assert.equal(stats.json.headings, 1);
  assert.equal(stats.json.tables, 1);
  assert.ok(stats.json.words > 10);
});
await test("set --find --replace：单 run 原位替换并落盘", async () => {
  const before = await runNativeOfficeCommand(["view", "规划.docx", "text"], { cwd: tmp });
  assert.ok(before.text.includes("120 万"));
  const result = await runNativeOfficeCommand(["set", "规划.docx", "/", "--find", "120 万", "--replace", "135 万"], { cwd: tmp });
  assert.equal(result.code, 0);
  assert.equal(result.json.replaced, 1);
  const after = await runNativeOfficeCommand(["view", "规划.docx", "text"], { cwd: tmp });
  assert.ok(after.text.includes("135 万"), "替换后应包含新文本");
  assert.ok(!after.text.includes("120 万"), "替换后不应残留旧文本");
});
await test("set --find --replace：跨 run 合并替换保留段落文本", async () => {
  const { Document, Packer, Paragraph, TextRun } = await import("docx");
  const doc = new Document({ sections: [{ children: [new Paragraph({ children: [new TextRun("目标是要"), new TextRun("加快建"), new TextRun("设节奏。")] })] }] });
  fs.writeFileSync(path.join(tmp, "跨run.docx"), await Packer.toBuffer(doc));
  const result = await runNativeOfficeCommand(["set", "跨run.docx", "/", "--find", "要加快建设", "--replace", "要稳步推进"], { cwd: tmp });
  assert.equal(result.json.replaced, 1);
  const after = await runNativeOfficeCommand(["view", "跨run.docx", "text"], { cwd: tmp });
  assert.equal(after.text.trim(), "目标是要稳步推进节奏。");
});
await test("未命中返回 replaced=0，替换 xlsx/pptx 不命中原生", async () => {
  const miss = await runNativeOfficeCommand(["set", "规划.docx", "/", "--find", "不存在的词", "--replace", "x"], { cwd: tmp });
  assert.equal(miss.json.replaced, 0);
  assert.equal(await runNativeOfficeCommand(["set", "数据.xlsx", "/", "--find", "a", "--replace", "b"], { cwd: tmp }), null, "xlsx 替换应交 CLI");
});

console.log("\n▶ xlsx / pptx 读取（P1-A / P1-B）");
await test("xlsx view text/outline/stats", async () => {
  const mod = await import("xlsx");
  const XLSX = mod.default || mod;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["指标", "值"], ["人口", "120万"]]), "概况");
  XLSX.writeFile(wb, path.join(tmp, "带内容.xlsx"));
  const text = await runNativeOfficeCommand(["view", "带内容.xlsx", "text"], { cwd: tmp });
  assert.ok(text.text.includes("## 概况"));
  assert.ok(text.text.includes("120万"));
  const outline = await runNativeOfficeCommand(["view", "带内容.xlsx", "outline"], { cwd: tmp });
  assert.match(outline.text, /概况（A1:B2）/);
  const stats = await runNativeOfficeCommand(["view", "带内容.xlsx", "stats"], { cwd: tmp });
  assert.equal(stats.json.detail[0].rows, 2);
});
await test("pptx view text/outline/stats（含表格文本）", async () => {
  const PptxGenJS = (await import("pptxgenjs")).default;
  const pptx = new PptxGenJS();
  const s1 = pptx.addSlide();
  s1.addText("规划汇报", { x: 1, y: 1 });
  s1.addText("背景与目标", { x: 1, y: 2 });
  const s2 = pptx.addSlide();
  s2.addTable([[{ text: "指标" }, { text: "值" }], ["人口", "120万"]], { x: 1, y: 1 });
  fs.writeFileSync(path.join(tmp, "汇报.pptx"), await pptx.write({ outputType: "nodebuffer" }));
  const text = await runNativeOfficeCommand(["view", "汇报.pptx", "text"], { cwd: tmp });
  assert.ok(text.text.includes("--- 幻灯片 1 ---"));
  assert.ok(text.text.includes("指标 值"), "表格文本应被抽出");
  const outline = await runNativeOfficeCommand(["view", "汇报.pptx", "outline"], { cwd: tmp });
  assert.match(outline.text, /幻灯片 1：规划汇报/);
  const stats = await runNativeOfficeCommand(["view", "汇报.pptx", "stats"], { cwd: tmp });
  assert.equal(stats.json.slides, 2);
  assert.equal(stats.json.tables, 1);
});

console.log("\n▶ 结构化生成器（P2-A Formatter 依赖）");
await test("buildPptxFromSlides / buildDocxFromBlocks 产物可被原生引擎读回", async () => {
  const ppt = await buildPptxFromSlides(path.join(tmp, "结构化.pptx"), [
    { title: "项目背景", bullets: ["区位优势", "政策支持"] },
    { title: "核心指标", table: { headers: ["指标", "值"], rows: [["人口", "120万"]] } },
  ]);
  assert.equal(ppt.slides, 2);
  const outline = await runNativeOfficeCommand(["view", "结构化.pptx", "outline"], { cwd: tmp });
  assert.match(outline.text, /项目背景/);

  const docx = await buildDocxFromBlocks(path.join(tmp, "结构化.docx"), [
    { type: "heading", text: "第一章 总则", level: 1 },
    { type: "paragraph", text: "本规划适用于全域。" },
    { type: "table", rows: [["a", "b"]] },
  ]);
  assert.equal(docx.engine, "native");
  const docOutline = await runNativeOfficeCommand(["view", "结构化.docx", "outline"], { cwd: tmp });
  assert.match(docOutline.text, /第一章 总则/);
});
await test("损坏的 docx 读取交回 CLI（返回 null 不抛错）", async () => {
  fs.writeFileSync(path.join(tmp, "坏.docx"), Buffer.from("not a zip"));
  assert.equal(await runNativeOfficeCommand(["view", "坏.docx", "text"], { cwd: tmp }), null);
});

console.log("\n▶ P0-2 Markdown 直通 / 公文尾部 / 页码页脚");

const p02md = [
  "# 交通规划研究",
  "## 研究背景",
  "### 研究目标",
  "- 第一条要点包含**加粗**关键词",
  "- 第二条要点",
  "- 第三条要点",
  "- 第四条要点",
  "1. 有序第一项",
  "2. 有序第二项",
  "> 这是一段引用块",
  "```",
  "# 注释行",
  "**literal** 保持字面",
  "<div>不解析</div>",
  "```",
  "| 指标 | 数值 |",
  "| --- | --- |",
  "| 人口 | 120万 |",
  "正文短句：本次研究依托交通研究中心。",
].join("\n");

const inOrder = (haystack, needles) => {
  let pos = -1;
  for (const n of needles) {
    const idx = String(haystack).indexOf(n);
    if (idx < 0 || idx < pos) return false;
    pos = idx;
  }
  return true;
};

await test("markdownToBlocks：标题/列表/引用/代码块/表格结构与干净 text", () => {
  const blocks = markdownToBlocks(p02md);
  const headings = blocks.filter((b) => b.type === "heading");
  assert.equal(headings.length, 3);
  assert.deepEqual(headings.map((b) => b.level), [1, 2, 3]);
  const ul = blocks.filter((b) => b.type === "list_item" && !b.ordered);
  const ol = blocks.filter((b) => b.type === "list_item" && b.ordered);
  assert.equal(ul.length, 4);
  assert.equal(ol.length, 2);
  assert.equal(ul[0].marker, "-");
  assert.equal(ul[0].text, "第一条要点包含加粗关键词");
  assert.ok(ul[0].runs.some((r) => r.bold && r.text === "加粗"), "列表内行内加粗应解析为 runs");
  assert.equal(ol[0].marker, "1.");
  const quote = blocks.find((b) => b.type === "blockquote");
  assert.equal(quote.text, "这是一段引用块");
  const code = blocks.find((b) => b.type === "code_block");
  assert.deepEqual(code.lines, ["# 注释行", "**literal** 保持字面", "<div>不解析</div>"]);
  assert.equal(code.text, code.lines.join("\n"), "代码块 text 与 lines 保持行序");
  const table = blocks.find((b) => b.type === "table");
  assert.deepEqual(table.rows, [["指标", "数值"], ["人口", "120万"]]);
  assert.ok(blocks.some((b) => b.type === "paragraph" && b.text.includes("交通研究中心")));
});

await test("parseInlineRuns / stripInlineMarkdown：确定性单趟，孤立符号保留", () => {
  const runs = parseInlineRuns("a **b** *c* `d` [e](http://x) f *");
  assert.equal(runs.map((r) => r.text).join(""), "a b c d e f *");
  assert.ok(runs.some((r) => r.bold && r.text === "b"));
  assert.ok(runs.some((r) => r.italics && r.text === "c"));
  assert.ok(runs.some((r) => r.code && r.text === "d"));
  assert.ok(runs.some((r) => r.link === "http://x" && r.text === "e"));
  assert.equal(stripInlineMarkdown("a **b** `c` [d](u)"), "a b c d");
});

// 阻断 1 复现：普通正文段落必须解析行内 Markdown，产出干净 text 与 runs。
const p02InlineMd = "正文段落包含**重点指标**、*斜体*、`V/C=0.94` 以及[标准链接](https://example.com)和孤立*符号，依托交通研究中心开展评估。";

await test("普通正文段落解析行内 Markdown：干净 text + runs，代码/孤立符号保留", () => {
  const blocks = markdownToBlocks(p02InlineMd);
  const para = blocks.find((b) => b.type === "paragraph");
  assert.ok(para, "应产出普通正文段落");
  assert.ok(!para.text.includes("**"), "正文 text 不得残留裸 **");
  assert.ok(!para.text.includes("[标准链接](https://example.com)"), "正文 text 不得残留裸链接语法");
  assert.ok(para.text.includes("重点指标"), "加粗文字内容保留");
  assert.ok(para.text.includes("斜体"), "斜体文字内容保留");
  assert.ok(para.text.includes("标准链接"), "链接显示文字保留");
  assert.ok(para.text.includes("V/C=0.94"), "行内代码字面保留");
  assert.ok(para.text.includes("孤立*符号"), "孤立 * 保留");
  assert.ok(para.runs.some((r) => r.bold && r.text === "重点指标"), "应解析加粗 run");
  assert.ok(para.runs.some((r) => r.italics && r.text === "斜体"), "应解析斜体 run");
  assert.ok(para.runs.some((r) => r.code && r.text === "V/C=0.94"), "应解析代码 run");
  assert.ok(para.runs.some((r) => r.link === "https://example.com" && r.text === "标准链接"), "应解析链接 run");
});

await test("普通正文行内格式回读：docx/pptx 无裸 Markdown，docx XML 含格式且链接仅显示 label", async () => {
  const blocks = markdownToBlocks(p02InlineMd);
  const docxFile = path.join(tmp, "p02-inline.docx");
  await buildDocxFromBlocks(docxFile, blocks, { scene: "report" });
  const docxText = String((await runNativeOfficeCommand(["view", docxFile, "text"], { cwd: tmp })).text);
  assert.ok(docxText.includes("重点指标"));
  assert.ok(docxText.includes("V/C=0.94"));
  assert.ok(docxText.includes("标准链接"));
  assert.ok(!docxText.includes("**"), "docx 回读无裸 **");
  assert.ok(!docxText.includes("[标准链接](https://example.com)"), "docx 回读无裸链接语法");

  const zip = await JSZip.loadAsync(fs.readFileSync(docxFile));
  const xml = await zip.file("word/document.xml").async("string");
  assert.ok(/<w:b\/>/.test(xml), "docx 普通段落应含加粗 run");
  assert.ok(/<w:i\/>/.test(xml), "docx 普通段落应含斜体 run");
  assert.ok(/Consolas/.test(xml), "行内代码应使用等宽字体");
  assert.ok(xml.includes("标准链接") && !xml.includes("https://example.com"), "链接仅显示 label 且无裸 URL 文本");
  assert.ok(xml.includes("V/C=0.94"), "代码字面保留");
  assert.ok(xml.includes("孤立*符号"), "孤立 * 保留");

  const ws = fs.mkdtempSync(path.join(tmp, "p02-inline-ppt-"));
  const pptx = await runEditorialPipeline({
    format: "pptx", goal: "行内格式验证", workspace: ws, sourceMarkdown: p02InlineMd,
    modelReview: false, runModelTask: async () => { throw new Error("不应调用模型"); },
  });
  assert.equal(pptx.status, "completed");
  const pptxText = String((await runNativeOfficeCommand(["view", pptx.deliverable, "text"], { cwd: ws })).text);
  assert.ok(!pptxText.includes("**"), "pptx 回读无裸 **");
  assert.ok(!pptxText.includes("[标准链接]"), "pptx 回读无裸链接语法");
  assert.ok(pptxText.includes("重点指标"), "pptx 保留加粗文字");
  assert.ok(pptxText.includes("V/C=0.94"), "pptx 保留代码字面");
});

await test("同源 Markdown：docx/pptx 文本与顺序一致，代码块字面保留且不进 outline", async () => {
  const blocks = markdownToBlocks(p02md);
  const docxFile = path.join(tmp, "p02-same.docx");
  await buildDocxFromBlocks(docxFile, blocks, { scene: "report" });
  const docxText = String((await runNativeOfficeCommand(["view", docxFile, "text"], { cwd: tmp })).text);
  const outline = String((await runNativeOfficeCommand(["view", docxFile, "outline"], { cwd: tmp })).text);
  assert.ok(docxText.includes("# 注释行"));
  assert.ok(docxText.includes("**literal** 保持字面"));
  assert.ok(docxText.includes("<div>不解析</div>"));
  assert.ok(!outline.includes("# 注释行"), "代码块内容不得进入大纲");
  assert.ok(!outline.includes("**literal**"));

  const ws = fs.mkdtempSync(path.join(tmp, "p02-ppt-"));
  const pptx = await runEditorialPipeline({
    format: "pptx", goal: "交通规划研究汇报", workspace: ws, sourceMarkdown: p02md,
    modelReview: false, runModelTask: async () => { throw new Error("不应调用模型"); },
  });
  assert.equal(pptx.status, "completed");
  const pptxText = String((await runNativeOfficeCommand(["view", pptx.deliverable, "text"], { cwd: ws })).text);

  const fragments = [
    "交通规划研究", "研究背景", "研究目标",
    "第一条要点包含加粗关键词", "第二条要点", "第三条要点", "第四条要点",
    "有序第一项", "有序第二项", "这是一段引用块",
    "# 注释行", "**literal** 保持字面", "交通研究中心",
  ];
  assert.ok(inOrder(docxText, fragments), "docx 文本与顺序不一致");
  assert.ok(inOrder(pptxText, fragments), "pptx 文本与顺序不一致或丢块");
  for (const cell of ["指标", "数值", "人口", "120万"]) {
    assert.ok(docxText.includes(cell), `docx 表格丢失 ${cell}`);
    assert.ok(pptxText.includes(cell), `pptx 表格丢失 ${cell}`);
  }
});

await test("公文 official-doc：落款署名与日期独立右对齐，正文机构词不右对齐，必备要素 3/3", async () => {
  const md = ["关于进一步做好交通运输工作的通知", "各有关单位：", "", "正文含研究中心，请结合实际抓好落实。", "", "滨海新区交通运输局", "二〇二六年十二月十六日"].join("\n");
  const blocks = markdownToBlocks(md, { sceneId: "official-doc" });
  const tail = blocks.filter((b) => b.align === "right");
  assert.equal(tail.length, 2, "应有 2 个右对齐落款段落");
  assert.equal(tail[0].text, "滨海新区交通运输局");
  assert.equal(tail[1].text, "二〇二六年十二月十六日");
  assert.ok(blocks.every((b) => !(b.text.includes("研究中心") && b.align === "right")), "正文机构词不得右对齐");

  const file = path.join(tmp, "p02-official.docx");
  await buildDocxFromBlocks(file, blocks, { scene: "official-doc" });
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const xml = await zip.file("word/document.xml").async("string");
  const rightTexts = [];
  for (const p of xml.split(/<w:p(?:\s[^>]*)?>/).slice(1)) {
    if (!/w:jc w:val="right"/.test(p)) continue;
    rightTexts.push([...p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join(""));
  }
  assert.deepEqual(rightTexts, ["滨海新区交通运输局", "二〇二六年十二月十六日"]);
  const genre = checkGenreEssentials(md, { sceneId: "official-doc" });
  assert.equal(genre.checked, 3);
  assert.equal(genre.passed, true, JSON.stringify(genre.issues));
});

const extractRightAligned = (xml) => {
  const texts = [];
  for (const p of xml.split(/<w:p(?:\s[^>]*)?>/).slice(1)) {
    if (!/w:jc w:val="right"/.test(p)) continue;
    texts.push([...p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join(""));
  }
  return texts;
};

// 阻断 2 复现：短公文窗口内正文「研究中心」不得被误右对齐（复审条款 ②）。
const p02OfficialCases = [
  {
    name: "O2",
    lines: ["关于开展监测的通知", "各有关单位：", "牵头单位：交通规划研究中心", "请于月底前报送材料。", "滨海新区交通运输局", "二〇二六年十二月十六日"],
  },
  {
    name: "O3",
    lines: ["关于开展监测的通知", "各有关单位：", "技术支撑单位为交通规划研究中心", "滨海新区交通运输局", "二〇二六年十二月十六日"],
  },
  {
    name: "O4",
    lines: ["关于开展监测的通知", "各有关单位：", "技术支撑单位为交通规划研究中心", "一、工作目标如下。", "二、监测范围如下。", "三、时间安排如下。", "四、成果报送如下。", "五、保障措施如下。", "滨海新区交通运输局", "二〇二六年十二月十六日"],
  },
];

for (const c of p02OfficialCases) {
  await test(`公文 ${c.name}：正文机构短行不右对齐，署名与日期独立右对齐且必备要素 3/3`, async () => {
    const md = c.lines.join("\n");
    const blocks = markdownToBlocks(md, { sceneId: "official-doc" });
    const right = blocks.filter((b) => b.align === "right");
    assert.equal(right.length, 2, `${c.name} 应有 2 个右对齐落款段落`);
    assert.equal(right[0].text, "滨海新区交通运输局", `${c.name} 署名`);
    assert.equal(right[1].text, "二〇二六年十二月十六日", `${c.name} 日期`);
    assert.ok(blocks.every((b) => !(b.text.includes("研究中心") && b.align === "right")), `${c.name} 正文机构词不得右对齐`);

    const file = path.join(tmp, `p02-${c.name}.docx`);
    await buildDocxFromBlocks(file, blocks, { scene: "official-doc" });
    const zip = await JSZip.loadAsync(fs.readFileSync(file));
    const xml = await zip.file("word/document.xml").async("string");
    assert.deepEqual(extractRightAligned(xml), ["滨海新区交通运输局", "二〇二六年十二月十六日"], `${c.name} XML 右对齐段落`);
    assert.ok(!xml.includes("**"), `${c.name} XML 无裸 Markdown`);

    const genre = checkGenreEssentials(md, { sceneId: "official-doc" });
    assert.equal(genre.checked, 3, `${c.name} checked`);
    assert.equal(genre.passed, true, `${c.name} ${JSON.stringify(genre.issues)}`);
  });
}

await test("公文 O1（带句号）保持通过：正文机构词不右对齐，署名与日期独立右对齐", async () => {
  const md = ["关于开展监测的通知", "各有关单位：", "本工作委托交通规划研究中心。", "滨海新区交通运输局", "二〇二六年十二月十六日"].join("\n");
  const blocks = markdownToBlocks(md, { sceneId: "official-doc" });
  const right = blocks.filter((b) => b.align === "right");
  assert.equal(right.length, 2);
  assert.equal(right[0].text, "滨海新区交通运输局");
  assert.equal(right[1].text, "二〇二六年十二月十六日");
  assert.ok(blocks.every((b) => !(b.text.includes("研究中心") && b.align === "right")));
  const genre = checkGenreEssentials(md, { sceneId: "official-doc" });
  assert.equal(genre.checked, 3);
  assert.equal(genre.passed, true, JSON.stringify(genre.issues));
});

// r2 返修：含「为」字合法署名（无为市/犍为县/华为）与联合发文逐段独立右对齐；
// 语义化谓语短正文（委托/单位为/单位是）不得被误右对齐。
const p02SignerCases = [
  { name: "W1", lines: ["关于开展监测的通知", "各有关单位：", "无为市交通运输局", "二〇二六年十二月十六日"], right: ["无为市交通运输局", "二〇二六年十二月十六日"], bodyNotRight: [] },
  { name: "W2", lines: ["关于开展监测的通知", "各有关单位：", "犍为县交通运输局", "二〇二六年十二月十六日"], right: ["犍为县交通运输局", "二〇二六年十二月十六日"], bodyNotRight: [] },
  { name: "W3", lines: ["关于开展监测的通知", "各有关单位：", "华为技术有限公司", "二〇二六年十二月十六日"], right: ["华为技术有限公司", "二〇二六年十二月十六日"], bodyNotRight: [] },
  { name: "W4", lines: ["关于开展监测的通知", "各有关单位：", "芜湖市财政局", "无为市交通运输局", "二〇二六年十二月十六日"], right: ["芜湖市财政局", "无为市交通运输局", "二〇二六年十二月十六日"], bodyNotRight: [] },
  { name: "W5", lines: ["关于开展监测的通知", "各有关单位：", "本工作委托交通规划研究中心", "滨海新区交通运输局", "二〇二六年十二月十六日"], right: ["滨海新区交通运输局", "二〇二六年十二月十六日"], bodyNotRight: ["本工作委托交通规划研究中心"] },
  { name: "W6", lines: ["关于开展监测的通知", "各有关单位：", "技术支撑单位是交通规划研究中心", "滨海新区交通运输局", "二〇二六年十二月十六日"], right: ["滨海新区交通运输局", "二〇二六年十二月十六日"], bodyNotRight: ["技术支撑单位是交通规划研究中心"] },
];

for (const c of p02SignerCases) {
  await test(`公文 ${c.name}：署名与日期逐段独立右对齐，正文短行不右对齐且必备要素 3/3`, async () => {
    const md = c.lines.join("\n");
    const blocks = markdownToBlocks(md, { sceneId: "official-doc" });
    const right = blocks.filter((b) => b.align === "right");
    assert.deepEqual(right.map((b) => b.text), c.right, `${c.name} 右对齐段落序列`);
    for (const body of c.bodyNotRight) {
      assert.ok(blocks.every((b) => !(b.text === body && b.align === "right")), `${c.name} 正文「${body}」不得右对齐`);
    }

    const file = path.join(tmp, `p02-${c.name}.docx`);
    await buildDocxFromBlocks(file, blocks, { scene: "official-doc" });
    const zip = await JSZip.loadAsync(fs.readFileSync(file));
    const xml = await zip.file("word/document.xml").async("string");
    assert.deepEqual(extractRightAligned(xml), c.right, `${c.name} XML 右对齐段落`);

    const genre = checkGenreEssentials(md, { sceneId: "official-doc" });
    assert.equal(genre.checked, 3, `${c.name} checked`);
    assert.equal(genre.passed, true, `${c.name} ${JSON.stringify(genre.issues)}`);
  });
}

await test("页码页脚开关：pageNumbers:true 恰 1 个 PAGE 域，false 无 footer 引用/PAGE 域", async () => {
  const blocks = [{ type: "heading", text: "章", level: 1 }, { type: "paragraph", text: "正文段落，长度足够用于中文首行缩进检查。" }];
  const on = path.join(tmp, "p02-pn-on.docx");
  await buildDocxFromBlocks(on, blocks, { scene: "report", pageNumbers: true });
  const off = path.join(tmp, "p02-pn-off.docx");
  await buildDocxFromBlocks(off, blocks, { scene: "report" });
  const inspect = async (file) => {
    const zip = await JSZip.loadAsync(fs.readFileSync(file));
    const rels = zip.file("word/_rels/document.xml.rels");
    const relsXml = rels ? await rels.async("string") : "";
    const footerRefs = (relsXml.match(/Target="footer\d*\.xml"/g) || []).length;
    let pageFields = 0;
    for (const name of Object.keys(zip.files)) {
      if (!/^word\/footer\d*\.xml$/.test(name)) continue;
      const fxml = await zip.file(name).async("string");
      pageFields += (fxml.match(/PAGE/g) || []).length;
    }
    return { footerRefs, pageFields };
  };
  const onResult = await inspect(on);
  assert.equal(onResult.footerRefs, 1);
  assert.equal(onResult.pageFields, 1);
  const offResult = await inspect(off);
  assert.equal(offResult.footerRefs, 0);
  assert.equal(offResult.pageFields, 0);
});

await test("非代码正文无裸 Markdown 标记；表格含字体/字号/表头底纹/tblCellMar", async () => {
  const md = [
    "# 标题",
    "",
    "- **加粗** 列表项",
    "1. 有序项",
    "> 引用块内容",
    "",
    "| 指标 | 数值 |",
    "| --- | --- |",
    "| 人口 | 120万 |",
  ].join("\n");
  const file = path.join(tmp, "p02-clean.docx");
  await buildDocxFromBlocks(file, markdownToBlocks(md), { scene: "report" });
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const xml = await zip.file("word/document.xml").async("string");
  const text = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join("");
  assert.ok(!text.includes("**"), "正文不得残留裸 **");
  assert.ok(!text.includes("- "), "正文不得残留裸列表标记");
  assert.ok(!text.includes(">"), "正文不得残留裸引用标记");
  assert.ok(xml.includes("<w:tblCellMar"), "表格缺 tblCellMar");
  assert.ok(xml.includes('w:fill="F2F4F7"'), "表头缺浅灰底纹");
  assert.ok(xml.includes('w:ascii="SimSun"'), "表格单元格缺字体");
  assert.ok(/<w:sz w:val="26"\/>/.test(xml), "表格单元格字号应为 26 半磅");
  assert.ok(/<w:b\/>/.test(xml), "表头应加粗");
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} // Windows 上偶发句柄延迟释放，清理失败不影响结论
console.log(failed ? "\n文档引擎测试：存在失败" : "\n文档引擎测试：全部通过");
process.exit(failed);
