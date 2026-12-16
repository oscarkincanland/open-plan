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
import zlib from "node:zlib";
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

/** 读取 docx 的 document.xml / numbering.xml 与 zip 条目清单。 */
async function readDocx(file) {
  const zip = await JSZip.loadAsync(await fs.promises.readFile(file));
  const doc = await zip.file("word/document.xml").async("string");
  const numbering = zip.file("word/numbering.xml") ? await zip.file("word/numbering.xml").async("string") : "";
  return { zip, doc, numbering, names: Object.keys(zip.files) };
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

// 生成合法 PNG（P1-5 格式与等比缩放断言用；无第三方图像库依赖）。
function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
function makePng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  const row = Buffer.alloc(1 + width * 3);
  const raw = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y += 1) row.copy(raw, y * row.length);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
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

console.log("\n▶ P1 返修回归（6 项阻断 + 安全边界）");

// 工作区与合法 PNG（P1-1 / P1-5 共用）。
const wsDir = path.join(tmpBase, "ws");
fs.mkdirSync(path.join(wsDir, "assets"), { recursive: true });
fs.writeFileSync(path.join(wsDir, "assets", "valid.png"), makePng(800, 600));
fs.writeFileSync(path.join(wsDir, "assets", "second.png"), makePng(640, 480));

// ---------------------------------------------------------------------------
// P1-1 图片安全边界：不传 workspace 拒绝；越界拒绝；工作区内合法图片嵌入
// ---------------------------------------------------------------------------
await test("P1-1 图片安全：不传 workspace 拦截外部绝对路径", async () => {
  const external = path.join(os.tmpdir(), "绝对外部.png");
  fs.writeFileSync(external, makePng(8, 8));
  const blocks = markdownToBlocks(`![越界](${external})`, {});
  const file = path.join(tmpBase, "P1-1-无ws.docx");
  await buildDocxFromBlocks(file, blocks, {});
  const { doc, names } = await readDocx(file);
  assert.equal(names.some((n) => /^word\/media\//.test(n)), false, "未传 workspace 不得写入任何本地图片");
  assert.ok(doc.includes("图片缺失"), "应回退说明文本");
});

await test("P1-1 图片安全：传 workspace 时越界路径拦截", async () => {
  const blocks = markdownToBlocks("![越界](../../outside.png)", {});
  const file = path.join(tmpBase, "P1-1-越界.docx");
  await buildDocxFromBlocks(file, blocks, { workspace: wsDir });
  const { doc, names } = await readDocx(file);
  assert.equal(names.some((n) => /^word\/media\//.test(n)), false, "越界图片不得写入");
  assert.ok(doc.includes("图片缺失"), "应回退说明文本");
});

await test("P1-1 图片安全：工作区内合法图片正常嵌入", async () => {
  const blocks = markdownToBlocks("![合法](assets/valid.png)", {});
  const file = path.join(tmpBase, "P1-1-合法.docx");
  await buildDocxFromBlocks(file, blocks, { workspace: wsDir });
  const { names } = await readDocx(file);
  assert.ok(names.some((n) => /^word\/media\/.+\.png$/.test(n)), "工作区内 PNG 应嵌入为 word/media/*.png");
});

// ---------------------------------------------------------------------------
// P1-5 图片格式失真与缺等比缩放
// ---------------------------------------------------------------------------
await test("P1-5 合法大尺寸 PNG 写入 .png 且按版心等比缩放", async () => {
  const blocks = markdownToBlocks("![大图](assets/valid.png)", {});
  const file = path.join(tmpBase, "P1-5-缩放.docx");
  await buildDocxFromBlocks(file, blocks, { workspace: wsDir });
  const { doc, names } = await readDocx(file);
  assert.ok(names.some((n) => /^word\/media\/.+\.png$/.test(n)), "PNG 必须写入 .png（非 .jpg）");
  assert.equal(names.some((n) => /\.jpg$/.test(n)), false, "不得出现 .jpg 扩展名");
  const extent = doc.match(/<wp:extent cx="(\d+)" cy="(\d+)"/);
  assert.ok(extent, "应写入 extent");
  const cx = Number(extent[1]);
  const cy = Number(extent[2]);
  assert.ok(cx <= 500 * 9525, `extent 宽度应 ≤ 500px（实际 ${cx} EMU）`);
  assert.equal(cy * 800, cx * 600, "应保持原始 800:600 宽高比");
  assert.equal(validateOk(file), true, "P1-5 缩放产物 validate 应通过");
});

// ---------------------------------------------------------------------------
// NB-D 同文档多图：wp:docPr id 互不重复 + validate 0 error
// ---------------------------------------------------------------------------
await test("NB-D 同文档双图：wp:docPr id 互不重复 + validate 0 error", async () => {
  const blocks = markdownToBlocks("![一](assets/valid.png)\n\n![二](assets/second.png)", {});
  const file = path.join(tmpBase, "NB-D-双图.docx");
  await buildDocxFromBlocks(file, blocks, { workspace: wsDir });
  const { doc, names } = await readDocx(file);
  assert.ok(names.filter((n) => /^word\/media\/.+\.png$/.test(n)).length >= 2, "应嵌入 ≥2 张 PNG");
  const ids = [...doc.matchAll(/<wp:docPr\b[^>]*?id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(ids.length >= 2, `应含 ≥2 个 wp:docPr（实际 ${ids.length}）`);
  assert.equal(new Set(ids).size, ids.length, `wp:docPr id 应互不重复（实际 ${ids.join(",")}）`);
  assert.equal(validateOk(file), true, "NB-D 双图 validate 应通过");
  assert.equal(errorIssueCount(file), 0, "NB-D 双图应 0 error");
});

// ---------------------------------------------------------------------------
// P1-6 有序列表：1. / 2、 均识别为 decimal 编号而非 bullet
// ---------------------------------------------------------------------------
await test("P1-6 有序列表：1. / 2、 均识别为 decimal 编号而非 bullet", async () => {
  const blocks = markdownToBlocks("1. 第一条\n2、第二条", {});
  assert.equal(blocks.length, 1, "应合并为一个列表块");
  assert.equal(blocks[0].type, "list");
  assert.equal(blocks[0].ordered, true, "应识别为有序列表");
  assert.equal(blocks[0].items.length, 2, "应含两条");
  assert.equal(blocks[0].items[1].text, "第二条", "2、 无空格也应识别");

  const file = path.join(tmpBase, "P1-6-有序.docx");
  await buildDocxFromBlocks(file, blocks, {});
  const { doc, numbering } = await readDocx(file);
  assert.ok(/<w:numFmt w:val="decimal"/.test(numbering), "编号配置应含 decimal 格式");
  assert.ok(doc.includes("第一条") && doc.includes("第二条"), "两条目应渲染");
  const numIds = [...doc.matchAll(/<w:numId w:val="(\d+)"/g)].map((m) => m[1]);
  assert.ok(numIds.length >= 2, "列表条目应引用编号实例");
  const abstractOf = (numId) => {
    const m = numbering.match(new RegExp(`<w:num w:numId="${numId}"[^>]*><w:abstractNumId w:val="(\\d+)"`));
    return m ? m[1] : null;
  };
  const fmtOf = (abstractId) => {
    const m = numbering.match(new RegExp(`<w:abstractNum w:abstractNumId="${abstractId}"[^>]*>[\\s\\S]*?<w:numFmt w:val="([^"]+)"`));
    return m ? m[1] : null;
  };
  const formats = [...new Set(numIds.map((id) => fmtOf(abstractOf(id))))];
  assert.ok(formats.includes("decimal"), `有序列表应使用 decimal 编号（实际 ${formats.join(",")}）`);
  assert.equal(formats.includes("bullet"), false, "有序列表不得套用无序 bullet");
  assert.equal(validateOk(file), true, "P1-6 有序列表产物 validate 应通过");
});

// ---------------------------------------------------------------------------
// P1-4 显式传参 false 覆盖 Profile 默认 true
// ---------------------------------------------------------------------------
await test("P1-4 显式 false 覆盖 Profile 默认 true（04 无封面/目录/页码）", async () => {
  const p = profileFor("04_工程可行性研究报告模板.md", "docx");
  const md = [
    "# ××高速公路工程可行性研究报告",
    "",
    "## 第一章 概述",
    "",
    "1.4 主要结论：本项目线路全长 32.5 公里。",
  ].join("\n");
  const blocks = markdownToBlocks(md, { profile: p });
  const file = path.join(tmpBase, "P1-4-覆盖.docx");
  await buildDocxFromBlocks(file, blocks, { profile: p, cover: false, toc: false, pageNumbers: false });
  const { doc } = await readDocx(file);
  assert.equal((doc.match(/<w:tbl>/g) || []).length, 0, "cover:false 应无封面表");
  assert.equal(doc.includes("<w:sdt>"), false, "toc:false 应无目录");
  assert.equal(doc.includes("<w:pgNumType"), false, "pageNumbers:false 应无页码类型");
  assert.equal(validateOk(file), true, "P1-4 覆盖产物 validate 应通过");
});

// ---------------------------------------------------------------------------
// P1-3 封面配方 R1–R7 全遍历（三不变量 + R4 双细线）
// ---------------------------------------------------------------------------
await test("P1-3 封面配方 R1–R7 全遍历（三不变量 + R4 双细线 + validate 0 error）", async () => {
  const p = resolveTemplateProfile({ scene: "report", format: "docx" });
  const recipes = [
    ["official-doc", "R1", "top-rule"],
    ["report", "R2", "left-band"],
    ["academic", "R3", "none"],
    ["contract", "R4", "double-rule"],
    ["resume", "R5", "top-bar"],
    ["exam", "R6", "none"],
    ["copywriting", "R7", "bottom-block"],
  ];
  const accentChecks = {
    "top-rule": (doc) => /<w:pBdr>[\s\S]*?w:val="single"/.test(doc),
    "left-band": (doc) => doc.includes("E76F51"),
    "none": () => true,
    "double-rule": (doc) => (doc.match(/w:val="double"/g) || []).length === 2 && doc.includes("8C8C8C"),
    "top-bar": (doc) => doc.includes("78909C"),
    "bottom-block": (doc) => doc.includes("B08BBB"),
  };
  for (const [docType, id, accentStyle] of recipes) {
    const file = path.join(tmpBase, `P1-3-${id}.docx`);
    await buildDocxFromBlocks(file, [{ type: "paragraph", text: "正文内容，用于占位。" }], {
      profile: p,
      cover: { title: `测试标题${id}`, subtitle: "副标题", metaLines: ["编制单位：××设计院"], docType },
    });
    const { doc } = await readDocx(file);
    // 三不变量：外层无边框表 + rowRule=exact + margin=0
    assert.ok(/<w:tblBorders>[\s\S]*?<w:top w:val="none"/.test(doc), `${id} 外层表应无边框`);
    assert.ok(/w:hRule="exact"/.test(doc), `${id} 行高应为 exact`);
    assert.ok(/<w:tblCellMar>[\s\S]*?<w:top w:type="dxa" w:w="0"/.test(doc), `${id} 单元格边距应为 0`);
    assert.ok(accentChecks[accentStyle](doc), `${id} 装饰元素应存在（${accentStyle}）`);
    assert.equal(validateOk(file), true, `${id} validate 应通过`);
    assert.equal(errorIssueCount(file), 0, `${id} 应 0 error`);
  }
});

// ---------------------------------------------------------------------------
// P1-2 目录罗马页码 / 正文阿拉伯页码分节
// ---------------------------------------------------------------------------
await test("P1-2 09 物流园区规划：目录罗马页码 / 正文阿拉伯页码分节 + validate 0 error", async () => {
  const p = profileFor("09_物流园区规划模板.md", "docx");
  const md = [
    "# ××物流园区规划",
    "",
    "## 第一章 规划背景",
    "",
    "规划背景内容。",
    "",
    "## 第二章 需求分析",
    "",
    "需求分析内容。",
  ].join("\n");
  const blocks = markdownToBlocks(md, { profile: p });
  const file = path.join(tmpBase, "P1-2-罗马页码.docx");
  await buildDocxFromBlocks(file, blocks, { profile: p });
  const { doc } = await readDocx(file);
  const sectPr = (doc.match(/<w:sectPr[\s>]/g) || []).length;
  assert.ok(sectPr >= 2, `应存在 ≥2 个 sectPr（实际 ${sectPr}）`);
  assert.ok(doc.includes('w:fmt="upperRoman"') || doc.includes('w:fmt="lowerRoman"'), "前置节应含罗马页码格式");
  assert.ok(doc.includes('w:fmt="decimal"'), "正文节应含十进制页码");
  assert.equal(validateOk(file), true, "09 应通过 officecli validate");
  assert.equal(errorIssueCount(file), 0, "09 应 0 error");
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
