#!/usr/bin/env node
/**
 * Office 规则闸门测试（O-15 / O-20 / O-21）。
 * 覆盖：9 条规则的红/绿 fixture、模板覆盖率、产物验证接入。
 *
 * 用法: node scripts/Office验收规则测试.mjs
 * 退出码: 0 通过，1 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import {
  runDocxQa, checkBlankPages, checkCoverOverflow, checkLineSpacing, checkTableMargins,
  checkImageRatio, checkCjkIndent, checkHeadingHierarchy, checkPlaceholders, checkFontFloor,
} from "../server/office规范/验收规则.mjs";
import { resolveTemplateProfile } from "../server/office规范/模板契约.mjs";
import { normalizeOfficeIssues } from "../server/office规范/officecli检查.mjs";
import { createArtifactSnapshot } from "../server/office规范/产物快照.mjs";
import { buildDocxFromBlocks } from "../server/文档引擎.mjs";
import { validateArtifactFile } from "../server/产物验证.mjs";

let failed = 0;
const test = (name, fn) => Promise.resolve().then(fn).then(
  () => console.log(`  ✓ ${name}`),
  (error) => { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); },
);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-qa-"));
let seq = 0;
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';

async function makeDocx(bodyXml) {
  seq += 1;
  const file = path.join(tmp, `fixture-${seq}.docx`);
  const zip = new JSZip();
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`);
  fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer" }));
  return file;
}

async function makeDocxWithHeader(bodyXml, headerXml) {
  seq += 1;
  const file = path.join(tmp, `fixture-hf-${seq}.docx`);
  const zip = new JSZip();
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`);
  if (headerXml) {
    zip.file("word/header1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr ${NS}>${headerXml}</w:hdr>`);
  }
  fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer" }));
  return file;
}

const paragraph = (text, extra = "") => `<w:p>${extra}<w:r><w:t>${text}</w:t></w:r></w:p>`;
const heading = (level, text) => `<w:p><w:pPr><w:pStyle w:val="Heading${level}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;

console.log("\n▶ 9 条规则（18 例）");
await test("空白页：连续 3 空段 → 报错", async () => {
  const file = await makeDocx("<w:p/><w:p/><w:p/>");
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const xml = await zip.file("word/document.xml").async("string");
  assert.ok(checkBlankPages(xml).some((i) => i.rule === "blank_page"));
});
await test("空白页：正常文档不报错", async () => {
  const file = await makeDocx(paragraph("正文") + paragraph("第二段"));
  const xml = await (await JSZip.loadAsync(fs.readFileSync(file))).file("word/document.xml").async("string");
  assert.equal(checkBlankPages(xml).length, 0);
});
await test("封面溢出：首段 48pt → 报错", async () => {
  const xml = `<w:p><w:r><w:rPr><w:sz w:val="96"/></w:rPr><w:t>标题</w:t></w:r></w:p>`;
  assert.ok(checkCoverOverflow(xml).some((i) => i.rule === "cover_overflow"));
});
await test("封面溢出：40pt 不报错", async () => {
  const xml = `<w:p><w:r><w:rPr><w:sz w:val="80"/></w:rPr><w:t>标题</w:t></w:r></w:p>`;
  assert.equal(checkCoverOverflow(xml).length, 0);
});
await test("行距：3 种以上取值 → 告警", () => {
  const xml = [312, 360, 400].map((line) => `<w:p><w:pPr><w:spacing w:line="${line}"/></w:pPr></w:p>`).join("");
  assert.ok(checkLineSpacing(xml).some((i) => i.rule === "line_spacing"));
});
await test("行距：统一 312 不告警", () => {
  const xml = [1, 2, 3].map(() => `<w:p><w:pPr><w:spacing w:line="312"/></w:pPr></w:p>`).join("");
  assert.equal(checkLineSpacing(xml).length, 0);
});
await test("表格边距：缺 tblCellMar → 报错", () => {
  const xml = "<w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>";
  assert.ok(checkTableMargins(xml).some((i) => i.rule === "table_margins"));
});
await test("表格边距：有 tblCellMar 不报错", () => {
  const xml = "<w:tbl><w:tblPr><w:tblCellMar><w:top w:w=\"80\"/></w:tblCellMar></w:tblPr><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>";
  assert.equal(checkTableMargins(xml).length, 0);
});
await test("图片比例：外框与图像不一致 → 报错", () => {
  const xml = '<w:p><w:r><w:drawing><wp:extent cx="1000" cy="1000"/><a:ext cx="1000" cy="500"/></w:drawing></w:r></w:p>';
  assert.ok(checkImageRatio(xml).some((i) => i.rule === "image_ratio"));
});
await test("图片比例：一致不报错", () => {
  const xml = '<w:p><w:r><w:drawing><wp:extent cx="1000" cy="500"/><a:ext cx="1000" cy="500"/></w:drawing></w:r></w:p>';
  assert.equal(checkImageRatio(xml).length, 0);
});
await test("中文缩进：3 段无缩进 → 告警", () => {
  const xml = [1, 2, 3].map((i) => paragraph(`这是第${i}段正文内容足够长`)).join("");
  assert.ok(checkCjkIndent(xml).some((i) => i.rule === "cjk_indent"));
});
await test("中文缩进：480 twips 不告警", () => {
  const xml = [1, 2, 3].map((i) => `<w:p><w:pPr><w:ind w:firstLine="480"/></w:pPr><w:r><w:t>这是第${i}段正文内容足够长</w:t></w:r></w:p>`).join("");
  assert.equal(checkCjkIndent(xml).length, 0);
});
await test("标题层级：H1 → H3 跳级 → 报错", () => {
  assert.ok(checkHeadingHierarchy(heading(1, "一") + heading(3, "三")).some((i) => i.rule === "heading_hierarchy"));
});
await test("标题层级：H1 → H2 不报错", () => {
  assert.equal(checkHeadingHierarchy(heading(1, "一") + heading(2, "二")).length, 0);
});
await test("占位符：{{title}} → 报错", () => assert.ok(checkPlaceholders("标题 {{title}}").some((i) => i.rule === "placeholder")));
await test("占位符：正常文本不报错", () => assert.equal(checkPlaceholders("正常正文").length, 0));
await test("字号下限：8pt → 报错", () => {
  const xml = '<w:p><w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:t>正文</w:t></w:r></w:p>';
  assert.ok(checkFontFloor(xml).some((i) => i.rule === "font_floor"));
});
await test("字号下限：10.5pt 不报错", () => {
  const xml = '<w:p><w:r><w:rPr><w:sz w:val="21"/></w:rPr><w:t>正文</w:t></w:r></w:p>';
  assert.equal(checkFontFloor(xml).length, 0);
});

console.log("\n▶ 模板覆盖率（4 例）");
const structure = {
  chapters: ["第一章 概述"],
  requiredSections: ["1.1 项目概况"],
  optionalSections: [],
  figures: ["图1-1"],
  tables: ["表1-1"],
};
await test("覆盖完整 → 通过", async () => {
  const file = await makeDocx(paragraph("第一章 概述 1.1 项目概况 图1-1 表1-1"));
  const result = await runDocxQa(file, { structure });
  assert.equal(result.passed, true);
});
await test("漏章节 → 覆盖率告警且不阻断（2026-12-14 起）", async () => {
  const file = await makeDocx(paragraph("第一章 概述 图1-1 表1-1"));
  const result = await runDocxQa(file, { structure });
  assert.equal(result.passed, true);
  const hit = result.issues.find((i) => i.rule === "template_coverage");
  assert.ok(hit, "仍应点名缺失章节");
  assert.equal(hit.severity, "warn");
  assert.ok(hit.message.includes("1.1 项目概况"));
});
await test("缺图表 → 覆盖率告警且不阻断", async () => {
  const file = await makeDocx(paragraph("第一章 概述 1.1 项目概况 表1-1"));
  const result = await runDocxQa(file, { structure });
  assert.equal(result.passed, true);
  assert.ok(result.issues.some((i) => i.rule === "template_coverage" && i.severity === "warn" && i.message.includes("图1-1")));
});
await test("空结构 → 跳过覆盖率", async () => {
  const file = await makeDocx(paragraph("正文"));
  const result = await runDocxQa(file, { structure: {} });
  assert.equal(result.passed, true);
});
await test("覆盖率告警不影响 passed（精简稿与完整稿口径一致）", async () => {
  const file = await makeDocx(paragraph("正文"));
  const result = await runDocxQa(file, { structure });
  assert.equal(result.passed, true);
  assert.ok(result.issues.every((item) => item.severity !== "error"));
  assert.ok(result.issues.some((item) => item.rule === "template_coverage"));
});

console.log("\n▶ 端到端与产物验证（4 例）");
await test("合规文档（场景+封面+目录+页码）→ 通过", async () => {
  const file = path.join(tmp, "green.docx");
  await buildDocxFromBlocks(file, [
    { type: "heading", text: "第一章 概述", level: 1 },
    { type: "paragraph", text: "这是正文段落，用于验证中文首行缩进与行距设置是否生效。" },
    { type: "table", rows: [["项目", "数值"], ["投资", "100"]] },
  ], { scene: "report", toc: true, pageNumbers: true, cover: { title: "测试文档标题", subtitle: "副标题" } });
  const result = await runDocxQa(file);
  assert.equal(result.passed, true, JSON.stringify(result.issues));
});
await test("产物验证接入 QA：失败产物标记 failed", async () => {
  const file = await makeDocx('<w:p><w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:t>正文</w:t></w:r></w:p>');
  const qa = await runDocxQa(file);
  const artifact = validateArtifactFile(file, tmp, path.basename(file), { qa });
  assert.equal(artifact.status, "failed");
  assert.equal(artifact.qa.passed, false);
});
await test("产物验证：无 QA 时保持旧行为", async () => {
  const file = await makeDocx(paragraph("正文"));
  const artifact = validateArtifactFile(file, tmp, path.basename(file));
  assert.equal(artifact.status, "passed");
});
await test("不存在的文件 → 明确失败", async () => {
  const result = await runDocxQa(path.join(tmp, "missing.docx"));
  assert.equal(result.passed, false);
  assert.equal(result.issues[0].rule, "file");
});

await test("OfficeCLI issues 归一化：severity 1=告警，>=2=错误", () => {
  const issues = normalizeOfficeIssues({
    issues: [
      { id: "F1", severity: 1, message: "missing indent", path: "/body/p[1]" },
      { id: "F2", severity: 2, message: "broken ref" },
    ],
  });
  assert.equal(issues.length, 2);
  assert.equal(issues[0].rule, "officecli_F1");
  assert.equal(issues[0].severity, "warn");
  assert.equal(issues[1].severity, "error");
  assert.equal(issues[0].source, "officecli");
});

await test("混合标点降级为告警，且保留原文 context", () => {
  // 中文编号行/中文引号必然同时出现 CJK 标点与拉丁数字，officecli 判 severity=2；
  // 实测一份框架稿 233 条里 111 条是这一类，不降级会让每次交付都「需修订」。
  const issues = normalizeOfficeIssues({
    issues: [
      { id: "C28", severity: 2, message: "Mixed CJK/Latin punctuation", context: "1.1　政策背景与形势要求（12 页）" },
      { id: "C29", severity: 2, message: "Mixed CJK/Latin punctuation", context: "本节回答：“新建增量”转向“补齐断点”。" },
      { id: "C30", severity: 2, message: "Broken numbering reference" },
    ],
    data: undefined,
  });
  assert.equal(issues[0].severity, "warn", "混合标点必须降级为告警");
  assert.equal(issues[1].severity, "warn");
  assert.equal(issues[2].severity, "error", "其他 severity=2 的问题仍应阻断");
  assert.equal(issues[0].context, "1.1　政策背景与形势要求（12 页）");
});

await test("产物快照：复制成功可读、源文件不可读时报 ARTIFACT_BUSY", async () => {
  const file = await makeDocx("<w:p><w:r><w:t>快照</w:t></w:r></w:p>");
  const snapshot = createArtifactSnapshot(file);
  try {
    assert.ok(fs.existsSync(snapshot.path), "快照文件应存在");
    assert.notEqual(snapshot.path, file, "必须检查副本而不是原件");
    assert.ok(fs.statSync(snapshot.path).size > 0);
  } finally {
    snapshot.cleanup();
  }
  assert.equal(fs.existsSync(snapshot.path), false, "cleanup 后应删除临时目录");

  assert.throws(
    () => createArtifactSnapshot(path.join(tmp, "不存在.docx")),
    (error) => error.code === "ARTIFACT_BUSY" && /占用|不可读/.test(error.message),
    "不可读文件应给出 ARTIFACT_BUSY 可读错误",
  );
});

console.log("\n▶ P0-2 验收规则修复");
await test("空白页：图片段与空表格单元格不误报", async () => {
  const xml = [
    '<w:p><w:r><w:drawing><wp:extent cx="1" cy="1"/><a:ext cx="1" cy="1"/></w:drawing></w:r></w:p>',
    '<w:tbl><w:tr><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>',
  ].join("");
  assert.equal(checkBlankPages(xml).length, 0, "图片段与空单元格不应计为空白页");
});
await test("空白页：真实相邻分页符仍报错", () => {
  const xml = '<w:p><w:r><w:br w:type="page"/></w:r></w:p><w:p><w:r><w:br w:type="page"/></w:r></w:p>';
  assert.ok(checkBlankPages(xml).some((i) => i.rule === "blank_page"), "相邻分页符必须报错");
});
await test("标题层级：同段兼具 pStyle 与 outlineLvl 去重不误报；真实 H1→H3 跳级必报", () => {
  const mixed = '<w:p><w:pPr><w:pStyle w:val="Heading2"/><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>二</w:t></w:r></w:p>' + heading(3, "三");
  assert.equal(checkHeadingHierarchy(mixed).length, 0, "同段双属性应去重且优先 pStyle（H2→H3 不跳级）");
  assert.ok(checkHeadingHierarchy(heading(1, "一") + heading(3, "三")).some((i) => i.rule === "heading_hierarchy"), "H1→H3 跳级必须报错");
});
await test("中文缩进：列表挂缩进/引文块/右对齐落款不误报", () => {
  const body = [1, 2, 3].map((i) => `<w:p><w:pPr><w:ind w:firstLine="480"/></w:pPr><w:r><w:t>这是第${i}段正文内容足够长</w:t></w:r></w:p>`).join("");
  const list = '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:ind w:left="840" w:hanging="240"/></w:pPr><w:r><w:t>这是列表项内容足够长</w:t></w:r></w:p>';
  const quote = '<w:p><w:pPr><w:pBdr><w:left w:val="single"/></w:pBdr><w:ind w:left="480"/></w:pPr><w:r><w:t>这是引文块内容足够长</w:t></w:r></w:p>';
  const sig = '<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>滨海新区交通运输局</w:t></w:r></w:p>';
  assert.equal(checkCjkIndent(body + list + quote + sig).length, 0, "列表/引文/右对齐落款不得计为缺缩进正文");
});

console.log("\n▶ Phase 3：Profile 差异化 QA 规则（分层字号/缩进/封面/行距）");
const p06 = resolveTemplateProfile({ template: "templates/traffic-material/06_选址和用地预审论证模板.md", format: "docx" });
const p01 = resolveTemplateProfile({ template: "templates/traffic-material/01_年度工作报告模板.md", format: "docx" });
const pResume = resolveTemplateProfile({ scene: "resume", format: "docx" });
const p04 = resolveTemplateProfile({ template: "templates/traffic-material/04_工程可行性研究报告模板.md", format: "docx" });
const header9 = '<w:p><w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:t>页眉标题</w:t></w:r></w:p>';
const body9 = '<w:p><w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:t>正文九磅内容段落</w:t></w:r></w:p>';
const body12 = '<w:p><w:r><w:rPr><w:sz w:val="24"/></w:rPr><w:t>正文十二磅内容段落</w:t></w:r></w:p>';

await test("06 Profile：页眉 9pt 通过、正文 9pt 报错（分层字号下限）", async () => {
  const file = await makeDocxWithHeader(body9, header9);
  const result = await runDocxQa(file, { profile: p06 });
  const fontFloors = result.issues.filter((i) => i.rule === "font_floor");
  assert.ok(fontFloors.length >= 1, "正文 9pt 应报 font_floor");
  assert.ok(fontFloors.every((i) => !i.message.includes("页眉")), `06 下 9pt 页眉不应报错，实际 ${JSON.stringify(fontFloors)}`);
});
await test("06 Profile：正文 12pt + 页眉 9pt → 无 font_floor", async () => {
  const file = await makeDocxWithHeader(body12, header9);
  const result = await runDocxQa(file, { profile: p06 });
  assert.equal(result.issues.some((i) => i.rule === "font_floor"), false, JSON.stringify(result.issues));
});
await test("无 profile：9pt 页眉也报 font_floor（分层下限缺省 = 正文下限）", async () => {
  const file = await makeDocxWithHeader(body12, header9);
  const result = await runDocxQa(file);
  assert.ok(result.issues.some((i) => i.rule === "font_floor" && i.message.includes("页眉")), JSON.stringify(result.issues));
});
await test("checkCoverOverflow：01 无封面跳过、无 profile 报错（有/无 profile 对照）", async () => {
  const coverXml = '<w:p><w:r><w:rPr><w:sz w:val="96"/></w:rPr><w:t>标题</w:t></w:r></w:p>';
  const file = await makeDocx(coverXml);
  const noProfile = await runDocxQa(file);
  assert.ok(noProfile.issues.some((i) => i.rule === "cover_overflow"), "无 profile 应报 cover_overflow");
  const withProfile = await runDocxQa(file, { profile: p01 });
  assert.equal(withProfile.issues.some((i) => i.rule === "cover_overflow"), false, "01 应跳过 cover_overflow");
});
await test("requireCjkIndent:false（resume）跳过 cjk_indent", async () => {
  const xml = [1, 2, 3].map((i) => paragraph(`这是第${i}段正文内容足够长`)).join("");
  const file = await makeDocx(xml);
  const noProfile = await runDocxQa(file);
  assert.ok(noProfile.issues.some((i) => i.rule === "cjk_indent"), "无 profile 应报 cjk_indent");
  const withProfile = await runDocxQa(file, { profile: pResume });
  assert.equal(withProfile.issues.some((i) => i.rule === "cjk_indent"), false, "resume 应跳过 cjk_indent");
});
await test("maxLineSpacingVariants 经 Profile 生效（04 放宽到 4 种）", async () => {
  const xml = [312, 360, 400].map((line) => paragraph("正文内容足够长", `<w:pPr><w:spacing w:line="${line}"/></w:pPr>`)).join("");
  const file = await makeDocx(xml);
  const noProfile = await runDocxQa(file);
  assert.ok(noProfile.issues.some((i) => i.rule === "line_spacing"), "默认 2 种上限应告警");
  const withProfile = await runDocxQa(file, { profile: p04 });
  assert.equal(withProfile.issues.some((i) => i.rule === "line_spacing"), false, "04 放宽到 4 种后不告警");
});

try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
process.exitCode = failed ? 1 : 0;
