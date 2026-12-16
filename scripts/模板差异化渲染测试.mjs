#!/usr/bin/env node
/**
 * 模板差异化渲染对比测试（Phase 2，调研报告 §5.4）。
 *
 * 分别以 01_年度工作报告 / 03_规划文本条文式 / 04_工程可行性研究报告 / 08_汇报材料 /
 * official-doc / 11_PPT汇报 6 个 Profile 产出真实 .docx / .pptx，自动解包 OOXML 断言：
 *   - 01：公文档边距 2098/1984/1588/1474 + 固定 29 磅（580 exact）+ 仿宋 16pt + 无封面/无目录 + 称谓顶格；
 *   - 03：报告档边距 1417/1417/1814/1814 + 1.5 倍行距 + 12pt 正文 + 页眉存在 + 章间分页；
 *   - 04：报告档边距 + 全宋体层级（16/14/14pt）+ R2 真实色带封面（外层表格/色带填充）+ 目录 + 三线表；
 *   - 08：无独立封面/无目录 + 称谓顶格 + 段内 **加粗** 正确转 bold Run（无残留 **）；
 *   - official-doc：公文档边距 + 仿宋 16pt + 称谓 + 文末右对齐落款；
 *   - 11：PPT 含封面/过渡页/结尾页 + 正文 ≥18pt + 主题主色生效。
 *
 * 全部产物经真实 officecli `validate`（退出码 0）与 `view issues`（0 error）校验。
 *
 * 用法：node scripts/模板差异化渲染测试.mjs
 * 退出码：0 = 全部通过，1 = 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import JSZip from "jszip";
import { fileURLToPath } from "node:url";
import { resolveTemplateProfile } from "../server/office规范/模板契约.mjs";
import { buildDocxFromBlocks, buildPptxFromSlides, markdownToBlocks } from "../server/文档引擎.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OFFICECLI = process.env.OFFICECLI_BIN || path.join(os.homedir(), "AppData", "Local", "OfficeCLI", "officecli");

let failed = 0;
const test = (name, fn) => Promise.resolve().then(fn).then(
  () => console.log(`  ✓ ${name}`),
  (e) => { failed = 1; console.error(`  ✗ ${name}: ${e?.message || e}`); },
);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tpl-render-"));
const tmpBase = path.join(tmp, "out");
fs.mkdirSync(tmpBase, { recursive: true });

const profileFor = (template, format) => resolveTemplateProfile({ template: `templates/traffic-material/${template}`, format });

/** 读取 docx 的 document.xml 与 zip 条目清单。 */
async function readDocx(file) {
  const zip = await JSZip.loadAsync(await fs.promises.readFile(file));
  const doc = await zip.file("word/document.xml").async("string");
  return { zip, doc, names: Object.keys(zip.files) };
}

/** 抽取含指定文本的 <w:p> 段落 XML。 */
function paragraphsWith(doc, text) {
  return [...String(doc).matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)].map((m) => m[0]).filter((p) => p.includes(text));
}

/** 判断 officecli issue 是否为 error（severity >=2 且非 Mixed CJK/Latin 提示）。 */
function isErrorIssue(issue) {
  const advisory = /^Mixed CJK\/Latin punctuation$/i.test(String(issue?.message || ""));
  return !advisory && Number(issue?.severity) >= 2;
}

/** officecli validate：退出码 0 视为通过。 */
function validateOk(file) {
  try { execFileSync(OFFICECLI, ["validate", file], { encoding: "utf8", timeout: 180000 }); return true; }
  catch { return false; }
}

/** officecli view issues：统计 error 条数（非 error 返回 -1 表示解析失败）。 */
function errorIssueCount(file) {
  let out = "";
  try { out = execFileSync(OFFICECLI, ["view", file, "issues", "--json"], { encoding: "utf8", timeout: 180000 }); }
  catch (e) { out = e?.stdout || ""; }
  try {
    const parsed = JSON.parse(out);
    const issues = Array.isArray(parsed?.data?.issues) ? parsed.data.issues : (Array.isArray(parsed?.issues) ? parsed.issues : []);
    return issues.filter(isErrorIssue).length;
  } catch { return -1; }
}

console.log("\n▶ DOCX 差异化（5 个 Profile）");

// ---------------------------------------------------------------------------
// 01 年度工作报告（公文档 / title-header / 称谓顶格 / 固定 29 磅 / 无封面无目录）
// ---------------------------------------------------------------------------
await test("01 年度工作报告：公文档边距 + 固定 29 磅 + 仿宋 16pt + 无封面无目录 + 称谓顶格", async () => {
  const p = profileFor("01_年度工作报告模板.md", "docx");
  const md = [
    "# ××市综合交通年度工作报告",
    "",
    "同志们：",
    "",
    "过去一年，全市完成综合交通投资 **3500 亿元**、增长 6.8%，建成通车里程再创新高。",
    "",
    "## 一、年度主要工作和五年发展成就",
    "",
    "一是重大项目建设提速；二是民生交通持续改善；三是行业治理不断深化。",
  ].join("\n");
  const blocks = markdownToBlocks(md, { profile: p });
  const file = path.join(tmpBase, "01_年度工作报告.docx");
  await buildDocxFromBlocks(file, blocks, { profile: p });
  const { doc, names } = await readDocx(file);

  // 边距 2098/1984/1588/1474
  assert.match(doc, /w:top="2098"/, "上边距 2098");
  assert.match(doc, /w:bottom="1984"/, "下边距 1984");
  assert.match(doc, /w:left="1588"/, "左边距 1588");
  assert.match(doc, /w:right="1474"/, "右边距 1474");
  // 固定 29 磅（580 exact）
  assert.ok(/w:line="580"[^>]*w:lineRule="exact"|w:lineRule="exact"[^>]*w:line="580"/.test(doc), "固定 29 磅（580 exact）");
  // 仿宋 16pt（sz 32）
  assert.ok(doc.includes("仿宋_GB2312"), "正文应为仿宋_GB2312");
  assert.ok(doc.includes('<w:sz w:val="32"'), "正文 16pt（sz 32）");
  // 无独立封面（无外层表格/色带）且无目录
  assert.equal((doc.match(/<w:tbl>/g) || []).length, 0, "title-header 不应有封面外层表格");
  assert.equal(doc.includes("<w:sdt>"), false, "无目录");
  // 称谓顶格（无首行缩进、左对齐）
  const sal = paragraphsWith(doc, "同志们：")[0];
  assert.ok(sal, "应渲染称谓");
  assert.equal(sal.includes("w:firstLine"), false, "称谓应顶格（无首行缩进）");
  // 段内加粗转 bold Run（无 ** 残留）
  const boldPara = paragraphsWith(doc, "3500 亿元")[0];
  assert.ok(boldPara && /<w:b\s*\/>/.test(boldPara), "**3500 亿元** 应转 bold Run");
  assert.equal(doc.includes("**"), false, "正文不得残留 ** 星号");
  // 无独立封面页但有页脚页码（footer 存在）
  assert.ok(names.some((n) => /^word\/footer\d*\.xml$/.test(n)), "应有页脚");
});

// ---------------------------------------------------------------------------
// 03 规划文本条文式（报告档 / 1.5 倍行距 / 12pt / 页眉 / 章间分页）
// ---------------------------------------------------------------------------
await test("03 规划文本条文式：报告档边距 + 1.5 倍行距 + 12pt 正文 + 页眉 + 章间分页", async () => {
  const p = profileFor("03_规划文本条文式模板.md", "docx");
  const md = [
    "# ××市公共交通专项规划（文本·图集）",
    "",
    "## 第一章 总则",
    "",
    "第一条 为科学指导本市公共交通发展，依据有关法律法规，制定本规划。",
    "",
    "## 第二章 发展趋势与需求",
    "",
    "第五条 到 2035 年，公共交通出行分担率达到 35% 以上。",
  ].join("\n");
  const blocks = markdownToBlocks(md, { profile: p });
  const file = path.join(tmpBase, "03_规划文本条文式.docx");
  await buildDocxFromBlocks(file, blocks, { profile: p, cover: { title: "××市公共交通专项规划", subtitle: "（文本·图集）" } });
  const { doc, names } = await readDocx(file);

  assert.match(doc, /w:top="1417"/, "报告档上边距 1417");
  assert.match(doc, /w:left="1814"/, "报告档左边距 1814");
  // 1.5 倍行距（360 auto）
  assert.ok(/w:line="360"[^>]*w:lineRule="auto"|w:lineRule="auto"[^>]*w:line="360"/.test(doc), "1.5 倍行距（360 auto）");
  // 正文 12pt（sz 24）
  assert.ok(doc.includes('<w:sz w:val="24"'), "正文 12pt（sz 24）");
  // 页眉存在
  assert.ok(names.some((n) => /^word\/header\d*\.xml$/.test(n)), "页眉应存在");
  // 章间分页（h1 pageBreakBefore）
  assert.ok(doc.includes("w:pageBreakBefore"), "章间分页（pageBreakBefore）");
});

// ---------------------------------------------------------------------------
// 04 工程可行性研究报告（报告档 / 全宋体 16/14/14 / R2 色带封面 / 目录 / 三线表）
// ---------------------------------------------------------------------------
await test("04 工程可行性研究报告：报告档边距 + 全宋体层级 + R2 色带封面 + 目录 + 三线表", async () => {
  const p = profileFor("04_工程可行性研究报告模板.md", "docx");
  const md = [
    "## 第一章 概述",
    "",
    "1.4 主要结论：本项目线路全长 32.5 公里，估算总投资 85.6 亿元，技术上可行、经济上合理。",
    "",
    "| 序号 | 指标名称 | 单位 | 数值 |",
    "| --- | --- | --- | --- |",
    "| 1 | 线路全长 | 公里 | 32.5 |",
    "",
    "## 第二章 项目建设背景与必要性",
    "",
    "从战略、发展、问题、安全四维展开必要性论证。",
  ].join("\n");
  const blocks = markdownToBlocks(md, { profile: p });
  const file = path.join(tmpBase, "04_工程可行性研究报告.docx");
  await buildDocxFromBlocks(file, blocks, {
    profile: p,
    cover: { title: "××高速公路工程可行性研究报告", subtitle: "——工程可行性研究", metaLines: ["编制单位：××设计院", "二〇二六年一月"] },
  });
  const { doc, names } = await readDocx(file);

  assert.match(doc, /w:top="1417"/, "报告档上边距 1417");
  assert.match(doc, /w:left="1814"/, "报告档左边距 1814");
  // 全宋体层级（h1 16pt=sz32，h2/h3/body 14pt=sz28）
  assert.ok(doc.includes("w:eastAsia=\"宋体\""), "全宋体层级");
  assert.ok(doc.includes('<w:sz w:val="32"'), "h1 16pt（sz 32）");
  assert.ok(doc.includes('<w:sz w:val="28"'), "h2/h3/body 14pt（sz 28）");
  // R2 真实色带封面：外层表格 + 交通橙 accent 色带填充（traffic 色板 accent #1D3557）
  assert.ok((doc.match(/<w:tbl>/g) || []).length >= 2, "应含封面外层表格与内容表");
  assert.ok(doc.includes('w:fill="1D3557"') || doc.includes('w:val="1D3557"'), "应含 R2 左侧色带填充（#1D3557）");
  // 目录
  assert.ok(doc.includes("<w:sdt>"), "应含目录（TOC sdt）");
  // 三线表：thick sz 12 顶/底线
  assert.ok(/w:sz="12"/.test(doc), "三线表应含 sz=12 粗线");
  // 页眉存在（04 header enabled）
  assert.ok(names.some((n) => /^word\/header\d*\.xml$/.test(n)), "页眉应存在");
});

// ---------------------------------------------------------------------------
// 08 汇报材料（title-header / 无封面无目录 / 称谓顶格 / 段内加粗）
// ---------------------------------------------------------------------------
await test("08 汇报材料：无独立封面/无目录 + 称谓顶格 + 段内加粗转 bold Run", async () => {
  const p = profileFor("08_汇报材料模板.md", "docx");
  const md = [
    "# 关于××规划编制有关情况的汇报",
    "",
    "各位领导、同志们：",
    "",
    "现将××规划编制有关情况汇报如下。一是完成现状调研：累计走访乡镇 12 个，收集数据 **20 余万条**；二是开展专题论证。",
  ].join("\n");
  const blocks = markdownToBlocks(md, { profile: p });
  const file = path.join(tmpBase, "08_汇报材料.docx");
  await buildDocxFromBlocks(file, blocks, { profile: p });
  const { doc } = await readDocx(file);

  // 无独立封面/无目录
  assert.equal((doc.match(/<w:tbl>/g) || []).length, 0, "无封面外层表格");
  assert.equal(doc.includes("<w:sdt>"), false, "无目录");
  // 称谓顶格
  const sal = paragraphsWith(doc, "各位领导、同志们：")[0];
  assert.ok(sal, "应渲染称谓");
  assert.equal(sal.includes("w:firstLine"), false, "称谓应顶格");
  // 段内加粗转 bold Run（无 ** 残留）
  const boldPara = paragraphsWith(doc, "20 余万条")[0];
  assert.ok(boldPara && /<w:b\s*\/>/.test(boldPara), "**20 余万条** 应转 bold Run");
  assert.equal(doc.includes("**"), false, "正文不得残留 ** 星号");
});

// ---------------------------------------------------------------------------
// official-doc 公文（title-header / 称谓 + 右对齐落款）
// ---------------------------------------------------------------------------
await test("official-doc 公文：公文档边距 + 仿宋 16pt + 称谓 + 文末右对齐落款", async () => {
  const p = resolveTemplateProfile({ scene: "official-doc", format: "docx" });
  const md = [
    "# 关于加快推进全市综合交通体系建设的通知",
    "",
    "各区县交通运输局、各有关单位：",
    "",
    "现将有关事项通知如下。一是明确责任分工；二是倒排工期、挂图作战。",
    "",
    "××市交通运输局",
    "",
    "二〇二六年一月十三日",
  ].join("\n");
  const blocks = markdownToBlocks(md, { profile: p });
  const file = path.join(tmpBase, "official-doc.docx");
  await buildDocxFromBlocks(file, blocks, { profile: p });
  const { doc } = await readDocx(file);

  assert.match(doc, /w:top="2098"/, "公文档上边距 2098");
  assert.ok(doc.includes("仿宋_GB2312"), "正文仿宋_GB2312");
  assert.ok(doc.includes('<w:sz w:val="32"'), "正文 16pt（sz 32）");
  // 称谓顶格
  const sal = paragraphsWith(doc, "各区县交通运输局")[0];
  assert.ok(sal && !sal.includes("w:firstLine"), "主送机关顶格");
  // 文末右对齐落款（机关 + 成文日期）
  const date = paragraphsWith(doc, "二〇二六年一月十三日")[0];
  assert.ok(date, "应有成文日期落款");
  assert.ok(date.includes('w:val="right"'), "落款应右对齐");
});

console.log("\n▶ PPTX 差异化（11_PPT汇报）");

// ---------------------------------------------------------------------------
// 11 PPT 汇报（4 主题 + ≥18pt 正文 + 封面/过渡页/结尾页）
// ---------------------------------------------------------------------------
await test("11 PPT 汇报：封面/过渡页/结尾页 + 正文 ≥18pt + 主题主色生效", async () => {
  const p = profileFor("11_PPT汇报模板.md", "pptx");
  const slides = [
    { layout: "cover", title: "××市综合交通「十五五」规划汇报", subtitle: "——汇报单位：××市交通运输局", metaLines: ["二〇二六年一月"] },
    { layout: "divider", title: "01 规划背景", subtitle: "从历史看 · 从发展看 · 从中央要求看" },
    { layout: "content", title: "主要目标指标", bullets: ["综合交通投资翻番", "公共交通出行分担率 35%", "公交专用道里程 300 公里"] },
    { layout: "ending", title: "汇报完毕", subtitle: "请各位领导批评指正" },
  ];
  const file = path.join(tmpBase, "11_PPT汇报.pptx");
  await buildPptxFromSlides(file, slides, { profile: p });
  const zip = await JSZip.loadAsync(await fs.promises.readFile(file));
  const slideNames = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort();
  assert.equal(slideNames.length, 4, "应含封面/过渡页/内容页/结尾页共 4 页");

  const slideXmls = [];
  for (const name of slideNames) slideXmls.push(await zip.file(name).async("string"));
  const sizesOf = (xml) => [...xml.matchAll(/sz="(\d+)"/g)].map((m) => Number(m[1]));

  // 封面页（slide1）：大字 + 主题主色
  assert.ok(slideXmls[0].includes("规划汇报"), "封面应含标题");
  assert.ok(sizesOf(slideXmls[0]).some((sz) => sz >= 3600), `封面标题应 ≥36pt（实际 ${sizesOf(slideXmls[0]).join(",")}）`);
  // 过渡页（slide2）：大字章节号（≥48pt=4800）
  assert.ok(sizesOf(slideXmls[1]).some((sz) => sz >= 4800), `过渡页应有大字章节号（实际 ${sizesOf(slideXmls[1]).join(",")}）`);
  assert.ok(slideXmls[1].includes("01 规划背景"), "过渡页应含章节名");
  // 内容页（slide3）：要点 ≥18pt（1800 hundredths）
  const contentSizes = sizesOf(slideXmls[2]);
  assert.ok(contentSizes.some((sz) => sz >= 1800), `内容页要点应 ≥18pt（实际 ${contentSizes.join(",")}）`);
  assert.ok(slideXmls[2].includes("公交专用道"), "内容页应含要点");
  // 结尾页（slide4）
  assert.ok(slideXmls[3].includes("汇报完毕"), "结尾页应为汇报完毕/致谢");
  // 主题主色生效（deep-blue primary #1F4E79）
  assert.ok(slideXmls.some((xml) => xml.includes('val="1F4E79"')), "主题主色 #1F4E79 应生效");
});

console.log("\n▶ officecli validate / issues（真实二进制，0 error）");
const deliverables = ["01_年度工作报告.docx", "03_规划文本条文式.docx", "04_工程可行性研究报告.docx", "08_汇报材料.docx", "official-doc.docx", "11_PPT汇报.pptx"];
for (const name of deliverables) {
  await test(`officecli validate + view issues 0 error：${name}`, async () => {
    const file = path.join(tmpBase, name);
    assert.ok(fs.existsSync(file), `${name} 应已生成`);
    assert.equal(validateOk(file), true, `${name} validate 应通过（退出码 0）`);
    const errors = errorIssueCount(file);
    assert.equal(errors, 0, `${name} 应 0 error（实际 ${errors}）`);
  });
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(failed ? "\n模板差异化渲染测试：存在失败" : "\n模板差异化渲染测试：全部通过");
process.exit(failed ? 1 : 0);
