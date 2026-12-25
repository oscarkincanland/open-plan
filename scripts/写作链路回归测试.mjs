#!/usr/bin/env node
/**
 * 写作链路回归测试（P0-4，方案 §2.4.5 + 复审条款 ⑤⑥）。
 *
 * 覆盖：
 *   1) Markdown 字节级守卫（BOM/CRLF/序言/尾署/围栏/嵌套子节 + 全错误码精确拒绝零改动）；
 *   2) content.json 原始字节区间补丁（非标准空白/键序/大数字面量 + 同套错误码）；
 *   3) 补丁直排零模型调用（content_json 与 markdown 双测，含 modelReview:true）；
 *   4) 并发/发布安全（sourceHash/expectedTargetHash 校验、ABSENT 独占发布、外部抢先、已有目标不覆盖）；
 *   5) 中国 WGS84 矩阵（checkChinaWgs84BoundsInText 与 pipeline 双测 + 14 模板 0 误报）；
 *   6) 事实溯源与演示/严格闸门（等价/必检出/量纲/交换/精度/演示/严格/取文失败/qa:false 仍阻断）；
 *   7) 旧行为兼容（不修改 scripts/编辑流水线测试.mjs，其全绿另行复跑）；
 *   8) 本脚本自身无外部副作用（临时目录用独立 tmp 并清理）。
 *
 * 用法: node scripts/写作链路回归测试.mjs
 * 退出码: 0 = 全部通过, 1 = 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  patchMarkdownSections,
  patchPipelineContentSections,
  splitMarkdownSections,
  scanMarkdownHeadings,
  verifyPatchedIntegrity,
  sha256,
} from "../server/office规范/局部改写.mjs";
import {
  checkChinaWgs84BoundsInText,
  verifyFactProvenance,
  decideHardBlock,
  isTrustedChinaWgs84Context,
} from "../server/office规范/事实核验.mjs";
import { runEditorialPipeline, sha256Hex } from "../server/编辑流水线.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

let failed = 0;
const test = (name, fn) => Promise.resolve().then(fn).then(
  () => console.log(`  ✓ ${name}`),
  (e) => { failed = 1; console.error(`  ✗ ${name}: ${e.message}`); },
);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-p0-4-"));
const mkWorkspace = () => fs.mkdtempSync(path.join(tmpRoot, "ws-"));
const ctx = { projectContext: { scope: "china", crs: "WGS84" } };

// ---------------------------------------------------------------------------
// 1) Markdown 字节级守卫
// ---------------------------------------------------------------------------
console.log("\n▶ 1) Markdown 字节级守卫");
{
  const BOM = "\uFEFF";
  const CRLF = "\r\n";
  const md = BOM
    + "序言内容" + CRLF + CRLF
    + "# 一、现状问题诊断" + CRLF
    + "现状概述内容。" + CRLF + CRLF
    + "## 2.1 交通需求分析" + CRLF
    + "2.1 内容。" + CRLF
    + "```js" + CRLF
    + "# 伪标题" + CRLF
    + "let x = 1;" + CRLF
    + "```" + CRLF + CRLF
    + "## 2.2 跨江通道接近饱和" + CRLF
    + "2.2 旧内容。" + CRLF + CRLF
    + "## 2.3 改善措施" + CRLF
    + "2.3 内容。" + CRLF + CRLF
    + "# 二、结论" + CRLF
    + "结论内容。" + CRLF
    + "尾署：滨海新区交通运输局" + CRLF
    + "二〇二六年十二月十六日" + CRLF;

  await test("splitMarkdownSections：BOM/CRLF 保留、围栏内 # 不切章、序言/尾署/嵌套子节", () => {
    const headings = scanMarkdownHeadings(md);
    assert.equal(headings.length, 5, `应识别 5 个真实标题（围栏内 # 伪标题 不计），实际 ${headings.length}`);
    assert.equal(headings.some((h) => h.text.includes("伪标题")), false, "围栏内 # 不应切章");
    const sections = splitMarkdownSections(md).sections;
    assert.equal(sections.length, 6, "序言 + 5 章节");
    assert.equal(sections[0].sectionId, "preamble");
    assert.equal(sections[0].startOffset, 0);
    assert.ok(sections[0].sha256 && sections[0].sha256.length === 64);
    assert.deepEqual(sections[3].path, ["一、现状问题诊断", "2.2 跨江通道接近饱和"], "嵌套子节完整层级 path");
  });

  const target = splitMarkdownSections(md).sections.find((s) => s.heading === "2.2 跨江通道接近饱和");
  const replacement = "2.2 改写后的新内容。" + CRLF + CRLF;

  await test("patchMarkdownSections：替换 2.2 子节 → 非目标字节 100% 相等、BOM/CRLF/尾署保留、newHash 正确", () => {
    const res = patchMarkdownSections(md, { sourceHash: sha256(md), patches: [{ sectionId: target.sectionId, replacementBody: replacement }] });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.untouchedByteExact, true);
    assert.ok(res.content.startsWith(BOM), "BOM 保留");
    assert.ok(res.content.includes(CRLF), "CRLF 保留");
    assert.ok(res.content.includes("尾署：滨海新区交通运输局"), "尾署保留");
    assert.ok(res.content.includes("# 伪标题"), "围栏内字面内容保留");
    assert.equal(res.newHash, sha256(res.content));
    // 独立重建比对（升序拼接）
    const expected = md.slice(0, target.bodyStartOffset) + replacement + md.slice(target.bodyEndOffset);
    assert.equal(res.content, expected, "补丁结果等于原始字节精确重建");
    // 非目标区间逐字节相等（重新切分后按字节比对）
    const origSections = splitMarkdownSections(md).sections;
    const resSections = splitMarkdownSections(res.content).sections;
    assert.equal(resSections.length, origSections.length, "章节结构一致");
    for (let i = 0; i < origSections.length; i += 1) {
      if (origSections[i].sectionId === target.sectionId) continue;
      assert.equal(
        res.content.slice(resSections[i].startOffset, resSections[i].endOffset),
        md.slice(origSections[i].startOffset, origSections[i].endOffset),
        `非目标章节 ${origSections[i].sectionId} 字节必须逐字节相等`,
      );
    }
  });

  await test("错误码精确拒绝且零改动：EMPTY_PATCHES / STALE_BASE_HASH / TARGET_NOT_FOUND / TARGET_AMBIGUOUS / DUPLICATE_OR_OVERLAP / ILLEGAL_HEADING_INJECTION", () => {
    const H = sha256(md);
    const codeOf = (opts) => patchMarkdownSections(md, opts).code;
    assert.equal(codeOf({ sourceHash: H, patches: [] }), "EMPTY_PATCHES");
    assert.equal(codeOf({ sourceHash: "0".repeat(64), patches: [{ sectionId: target.sectionId, replacementBody: "x" }] }), "STALE_BASE_HASH");
    assert.equal(codeOf({ sourceHash: H, patches: [{ sectionId: "s-999", replacementBody: "x" }] }), "TARGET_NOT_FOUND");
    // 歧义：两个同叶子标题
    const dupMd = "# 父A\n\n## 2.2 同名\n内容\n\n# 父B\n\n## 2.2 同名\n内容\n";
    assert.equal(patchMarkdownSections(dupMd, { sourceHash: sha256(dupMd), patches: [{ targetPath: "2.2 同名", replacementBody: "x" }] }).code, "TARGET_AMBIGUOUS");
    // 重复目标
    assert.equal(codeOf({ sourceHash: H, patches: [{ sectionId: target.sectionId, replacementBody: "x" }, { sectionId: target.sectionId, replacementBody: "y" }] }), "DUPLICATE_OR_OVERLAP");
    // 插入同级标题
    assert.equal(codeOf({ sourceHash: H, patches: [{ sectionId: target.sectionId, replacementBody: "正文\n\n## 同级标题\n" }] }), "ILLEGAL_HEADING_INJECTION");
  });

  await test("UNTOUCHED_BYTES_CHANGED：verifyPatchedIntegrity 检出非目标字节变化（同函数内部二次核验路径）", () => {
    const original = "# A\n\n内容A\n\n# B\n\n内容B\n";
    const intervals = [{ start: 4, end: 8, replacement: "新内容" }];
    const good = original.slice(0, 4) + "新内容" + original.slice(8);
    assert.equal(verifyPatchedIntegrity(original, good, intervals).untouchedByteExact, true);
    const tampered = good.replace("内容B", "内容C");
    assert.equal(verifyPatchedIntegrity(original, tampered, intervals).untouchedByteExact, false);
    const r = patchMarkdownSections(original, { sourceHash: sha256(original), patches: [{ sectionId: "s-1", replacementBody: "新内容\n" }] });
    assert.equal(r.untouchedByteExact, true);
  });
}

// ---------------------------------------------------------------------------
// 2) content.json 原始字节区间补丁
// ---------------------------------------------------------------------------
console.log("\n▶ 2) content.json 原始字节区间补丁");
{
  const raw = "{\r\n  \"sections\" : [\r\n    {  \"sectionId\" : \"ch-1\" , \"title\" : \"第一章\" , \"status\" : \"ok\" , \"blocks\" : [ { \"type\" : \"paragraph\" , \"text\" : \"旧内容1\" } ] },\r\n    {  \"sectionId\" : \"ch-2\" , \"title\" : \"第二章\" , \"status\" : \"ok\" , \"big\" : 4860000000000000000000 , \"blocks\" : [ { \"type\" : \"paragraph\" , \"text\" : \"旧内容2\" } ] }\r\n  ]\r\n}";

  await test("patchPipelineContentSections：仅目标 blocks 区间替换，其余字节 100% 相等、不整篇重序列化、可解析", () => {
    const replacement = "[ { \"type\" : \"paragraph\" , \"text\" : \"新内容1\" } ]";
    const res = patchPipelineContentSections(raw, { sourceHash: sha256(raw), patches: [{ sectionId: "ch-1", replacementBody: replacement }] });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.untouchedByteExact, true);
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.sections[0].blocks[0].text, "新内容1");
    assert.equal(parsed.sections[1].blocks[0].text, "旧内容2");
    assert.equal(parsed.sections[1].big, 4860000000000000000000);
    // 非目标原始字节保留（非标准空白/键序/大数字面量逐字节原样）
    assert.ok(res.content.includes("\r\n  \"sections\" : ["), "原始换行/空白保留");
    assert.ok(res.content.includes("{  \"sectionId\" : \"ch-1\" , \"title\""), "原始键序/空格保留");
    assert.ok(res.content.includes("4860000000000000000000"), "大数字面量保留");
    assert.equal(res.newHash, sha256(res.content));
    assert.equal(res.changedSections.length, 1);
    assert.equal(res.changedSections[0].sectionId, "ch-1");
  });

  await test("content.json 同套错误码：EMPTY_PATCHES / STALE_BASE_HASH / TARGET_NOT_FOUND / TARGET_AMBIGUOUS / DUPLICATE_OR_OVERLAP / PATCH_INVALID_JSON", () => {
    const H = sha256(raw);
    const codeOf = (opts) => patchPipelineContentSections(raw, opts).code;
    assert.equal(codeOf({ sourceHash: H, patches: [] }), "EMPTY_PATCHES");
    assert.equal(codeOf({ sourceHash: "f".repeat(64), patches: [{ sectionId: "ch-1", replacementBody: "[]" }] }), "STALE_BASE_HASH");
    assert.equal(codeOf({ sourceHash: H, patches: [{ sectionId: "ch-9", replacementBody: "[]" }] }), "TARGET_NOT_FOUND");
    const dupRaw = '{"sections":[{"title":"第一章","blocks":[]},{"title":"第一章","blocks":[]}]}';
    assert.equal(patchPipelineContentSections(dupRaw, { sourceHash: sha256(dupRaw), patches: [{ targetPath: "第一章", replacementBody: "[]" }] }).code, "TARGET_AMBIGUOUS");
    assert.equal(codeOf({ sourceHash: H, patches: [{ sectionId: "ch-1", replacementBody: "[]" }, { sectionId: "ch-1", replacementBody: "[]" }] }), "DUPLICATE_OR_OVERLAP");
    assert.equal(codeOf({ sourceHash: H, patches: [{ sectionId: "ch-1", replacementBody: "不是JSON" }] }), "PATCH_INVALID_JSON");
  });

  await test("patchPipelineContentSections：保留前导 UTF-8 BOM + CRLF，非目标字节 100% 不变、可解析", () => {
    const bomRaw = "\uFEFF{\r\n  \"title\": \"测试\",\r\n  \"sections\": [\r\n    {\r\n      \"sectionId\": \"ch-1\",\r\n      \"title\": \"第一章\",\r\n      \"meta\": { \"z\": 1, \"a\": 2.00 },\r\n      \"blocks\": [ { \"type\": \"paragraph\",  \"text\": \"旧内容1\" } ]\r\n    },\r\n    {\r\n      \"sectionId\": \"ch-2\",\r\n      \"title\": \"第二章\",\r\n      \"blocks\": [{\"type\":\"paragraph\",\"text\":\"旧内容2\"}]\r\n    }\r\n  ]\r\n}\r\n";
    const res = patchPipelineContentSections(bomRaw, { sourceHash: sha256(bomRaw), patches: [{ sectionId: "ch-2", replacementBody: [{ type: "paragraph", text: "新内容2" }] }] });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.untouchedByteExact, true);
    assert.ok(res.content.startsWith("\uFEFF"), "BOM 保留");
    assert.ok(res.content.includes("\r\n      \"meta\": { \"z\": 1, \"a\": 2.00 },"), "CRLF/键序/2.00 字面/多余空格保留");
    const parsed = JSON.parse(res.content.slice(1));
    assert.equal(parsed.sections[0].blocks[0].text, "旧内容1");
    assert.equal(parsed.sections[1].blocks[0].text, "新内容2");
  });
}

// ---------------------------------------------------------------------------
// 3) 补丁直排零模型调用
// ---------------------------------------------------------------------------
console.log("\n▶ 3) 补丁直排零模型调用");
await test("content_json 补丁直排：runModelTask 调用次数 === 0（modelReview:true）且渲染候选", async () => {
  const ws = mkWorkspace();
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const content = JSON.stringify({ sections: [{ sectionId: "ch-1", title: "第一章", status: "ok", blocks: [{ type: "paragraph", text: "正文内容。" }] }] });
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
    sectionPatchRequest: { sourceType: "content_json", sourceContent: content, sourceHash: sha256Hex(content), expectedTargetHash: "ABSENT", patches: [{ sectionId: "ch-1", replacementBody: JSON.stringify([{ type: "paragraph", text: "新正文内容。" }]) }] },
  });
  assert.equal(calls, 0, "零模型调用");
  assert.equal(result.source, "content_json");
  assert.ok(result.candidate && fs.existsSync(path.join(ws, result.candidate)), "渲染候选成功");
  assert.equal(result.published, false, "无锁直调只产草稿，不发布正式目标");
  assert.equal(result.draft, true);
  assert.equal(fs.existsSync(path.join(ws, "报告.docx")), false, "不创建正式目标");
});

await test("markdown 补丁直排：runModelTask 调用次数 === 0（modelReview:true）且渲染候选", async () => {
  const ws = mkWorkspace();
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const md = "# 一、项目概况\n\n项目基本情况。\n";
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true, styleRewriteAttempt: 1,
    sectionPatchRequest: { sourceType: "markdown", sourceContent: md, sourceHash: sha256Hex(md), expectedTargetHash: "ABSENT", patches: [{ sectionId: "s-1", replacementBody: "项目基本情况（改写后）。\n" }] },
  });
  assert.equal(calls, 0, "零模型调用");
  assert.equal(result.source, "markdown");
  assert.ok(result.candidate && fs.existsSync(path.join(ws, result.candidate)), "渲染候选成功");
  assert.equal(result.published, false, "无锁直调只产草稿，不发布正式目标");
  assert.equal(result.draft, true);
  assert.equal(fs.existsSync(path.join(ws, "报告.docx")), false, "不创建正式目标");
});

// ---------------------------------------------------------------------------
// 4) 并发 / 发布安全
// ---------------------------------------------------------------------------
console.log("\n▶ 4) 并发 / 发布安全");
await test("sourceHash 不匹配 → STALE_BASE_HASH 拒绝、零模型调用、目标逐字节不变", async () => {
  const ws = mkWorkspace();
  fs.writeFileSync(path.join(ws, "报告.docx"), "旧内容字节", "utf8");
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const md = "# 一、标题\n\n正文内容。\n";
  await assert.rejects(
    () => runEditorialPipeline({
      format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
      sectionPatchRequest: { sourceType: "markdown", sourceContent: md, sourceHash: "0".repeat(64), expectedTargetHash: sha256Hex("旧内容字节"), patches: [{ sectionId: "s-1", replacementBody: "新正文" }] },
    }),
    /STALE_BASE_HASH/,
  );
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(path.join(ws, "报告.docx"), "utf8"), "旧内容字节");
});

await test("expectedTargetHash 不匹配 → STALE_TARGET_HASH 拒绝、零模型调用、目标逐字节不变", async () => {
  const ws = mkWorkspace();
  fs.writeFileSync(path.join(ws, "报告.docx"), "旧内容字节", "utf8");
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const md = "# 一、标题\n\n正文内容。\n";
  await assert.rejects(
    () => runEditorialPipeline({
      format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
      sectionPatchRequest: { sourceType: "markdown", sourceContent: md, sourceHash: sha256Hex(md), expectedTargetHash: "beef".repeat(16), patches: [{ sectionId: "s-1", replacementBody: "新正文" }] },
    }),
    /STALE_TARGET_HASH/,
  );
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(path.join(ws, "报告.docx"), "utf8"), "旧内容字节");
});

await test("expectedTargetHash=ABSENT 但目标已存在 → TARGET_CONFLICT 拒绝、零模型调用", async () => {
  const ws = mkWorkspace();
  fs.writeFileSync(path.join(ws, "报告.docx"), "已存在", "utf8");
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const content = JSON.stringify({ sections: [{ sectionId: "ch-1", title: "第一章", status: "ok", blocks: [{ type: "paragraph", text: "内容" }] }] });
  await assert.rejects(
    () => runEditorialPipeline({
      format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
      sectionPatchRequest: { sourceType: "content_json", sourceContent: content, sourceHash: sha256Hex(content), expectedTargetHash: "ABSENT", patches: [{ sectionId: "ch-1", replacementBody: "[]" }] },
    }),
    /TARGET_CONFLICT/,
  );
  assert.equal(calls, 0);
});

await test("ABSENT 目标不存在 + 全通过 → 仅产独立草稿，不创建正式目标", async () => {
  const ws = mkWorkspace();
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const content = JSON.stringify({ sections: [{ sectionId: "ch-1", title: "第一章", status: "ok", blocks: [{ type: "paragraph", text: "正文内容。" }] }] });
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
    sectionPatchRequest: { sourceType: "content_json", sourceContent: content, sourceHash: sha256Hex(content), expectedTargetHash: "ABSENT", patches: [{ sectionId: "ch-1", replacementBody: JSON.stringify([{ type: "paragraph", text: "新正文内容。" }]) }] },
  });
  assert.equal(calls, 0);
  assert.equal(result.published, false);
  assert.equal(result.draft, true);
  assert.ok(result.deliverable && !String(result.deliverable).endsWith("报告.docx"), "deliverable 指向独立候选，不挂正式目标");
  assert.equal(fs.existsSync(path.join(ws, "报告.docx")), false, "正式目标绝不创建");
});

await test("同版双写（ABSENT）：两次均只产独立草稿，不创建正式目标、无覆盖", async () => {
  const ws = mkWorkspace();
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const content = JSON.stringify({ sections: [{ sectionId: "ch-1", title: "第一章", status: "ok", blocks: [{ type: "paragraph", text: "正文内容。" }] }] });
  const req = { sourceType: "content_json", sourceContent: content, sourceHash: sha256Hex(content), expectedTargetHash: "ABSENT", patches: [{ sectionId: "ch-1", replacementBody: JSON.stringify([{ type: "paragraph", text: "首次内容。" }]) }] };
  const first = await runEditorialPipeline({ format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true, sectionPatchRequest: req });
  assert.equal(first.published, false);
  assert.equal(first.draft, true);
  const second = await runEditorialPipeline({ format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true, sectionPatchRequest: req });
  assert.equal(second.published, false);
  assert.equal(second.draft, true);
  assert.equal(fs.existsSync(path.join(ws, "报告.docx")), false, "同版双写均不创建正式目标");
});

await test("ABSENT 目标运行期被外部新建 → TARGET_APPEARED 冲突、不交付、外部文件保留", async () => {
  const ws = mkWorkspace();
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const content = JSON.stringify({ sections: [{ sectionId: "ch-1", title: "第一章", status: "ok", blocks: [{ type: "paragraph", text: "正文内容。" }] }] });
  const target = path.join(ws, "报告.docx");
  const origRead = fs.readFileSync;
  const origWrite = fs.writeFileSync;
  // 交付前重读目标时，模拟运行期被外部新建（真正落盘后返回原文）
  fs.readFileSync = (p, ...args) => {
    if (path.resolve(String(p)) === target && !fs.existsSync(target)) {
      origWrite.call(fs, target, "外部新建内容", "utf8");
    }
    return origRead.call(fs, p, ...args);
  };
  let result;
  try {
    result = await runEditorialPipeline({
      format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
      sectionPatchRequest: { sourceType: "content_json", sourceContent: content, sourceHash: sha256Hex(content), expectedTargetHash: "ABSENT", patches: [{ sectionId: "ch-1", replacementBody: JSON.stringify([{ type: "paragraph", text: "新正文内容。" }]) }] },
    });
  } finally {
    fs.readFileSync = origRead;
  }
  assert.equal(calls, 0);
  assert.ok(result.conflict, "应检测到目标新建冲突");
  assert.equal(result.conflict.code, "TARGET_APPEARED");
  assert.equal(result.deliverable, null);
  assert.equal(result.status, "conflict");
  assert.equal(fs.readFileSync(target, "utf8"), "外部新建内容", "外部文件保留");
});

await test("已有正式目标 + 全通过 → 不原位覆盖、仅独立候选、目标逐字节不变", async () => {
  const ws = mkWorkspace();
  fs.writeFileSync(path.join(ws, "报告.docx"), "旧正式文件字节", "utf8");
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const content = JSON.stringify({ sections: [{ sectionId: "ch-1", title: "第一章", status: "ok", blocks: [{ type: "paragraph", text: "正文内容。" }] }] });
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
    sectionPatchRequest: { sourceType: "content_json", sourceContent: content, sourceHash: sha256Hex(content), expectedTargetHash: sha256Hex("旧正式文件字节"), patches: [{ sectionId: "ch-1", replacementBody: JSON.stringify([{ type: "paragraph", text: "新正文内容。" }]) }] },
  });
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(path.join(ws, "报告.docx"), "utf8"), "旧正式文件字节", "正式目标逐字节不变");
  assert.equal(result.published, false);
  assert.equal(result.draft, true);
  assert.ok(result.candidate && !String(result.deliverable).endsWith("报告.docx"), "返回独立候选路径，不挂正式目标");
});

await test("sourcePath 工作区内可定位原稿：入口读原文核 sha256，只产草稿", async () => {
  const ws = mkWorkspace();
  const md = "# 一、现状\n\n内容A。\n";
  fs.writeFileSync(path.join(ws, "原稿.md"), md, "utf8");
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
    sectionPatchRequest: { sourceType: "markdown", sourcePath: "原稿.md", sourceHash: sha256Hex(md), expectedTargetHash: "ABSENT", patches: [{ sectionId: "s-1", replacementBody: "内容A改。\n" }] },
  });
  assert.equal(calls, 0);
  assert.equal(result.published, false);
  assert.equal(result.draft, true);
  assert.equal(fs.existsSync(path.join(ws, "报告.docx")), false);
});

await test("sourcePath 校验：越界/目录/不存在/与 sourceContent 并存 → 明确错误码", async () => {
  const ws = mkWorkspace();
  const md = "# 一、现状\n\n内容A。\n";
  fs.writeFileSync(path.join(ws, "原稿.md"), md, "utf8");
  const model = async () => "";
  const reqBase = (extra) => ({ format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: false, sectionPatchRequest: { sourceType: "markdown", sourceHash: sha256Hex(md), expectedTargetHash: "ABSENT", patches: [{ sectionId: "s-1", replacementBody: "x" }], ...extra } });
  await assert.rejects(() => runEditorialPipeline(reqBase({ sourcePath: "../外部.md" })), /SOURCE_PATH_OUT_OF_WORKSPACE/);
  await assert.rejects(() => runEditorialPipeline(reqBase({ sourcePath: "缺失.md" })), /SOURCE_NOT_FOUND/);
  await assert.rejects(() => runEditorialPipeline(reqBase({ sourceContent: md, sourcePath: "原稿.md" })), /二选一/);
  await assert.rejects(() => runEditorialPipeline(reqBase({ sourcePath: "原稿.md", sourceHash: "0".repeat(64) })), /STALE_BASE_HASH/);
});

await test("sourcePath 运行期被外部改稿 → SOURCE_CHANGED 冲突、不交付、不写正式目标", async () => {
  const ws = mkWorkspace();
  const srcFile = path.join(ws, "原稿.md");
  const md = "# 一、现状\n\n内容A。\n";
  fs.writeFileSync(srcFile, md, "utf8");
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  let sourceReads = 0;
  const origRead = fs.readFileSync;
  fs.readFileSync = (p, ...args) => {
    if (path.resolve(String(p)) === srcFile) {
      sourceReads += 1;
      if (sourceReads >= 2) return Buffer.from("运行期被外部改稿", "utf8");
    }
    return origRead.call(fs, p, ...args);
  };
  let result;
  try {
    result = await runEditorialPipeline({
      format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
      sectionPatchRequest: { sourceType: "markdown", sourcePath: "原稿.md", sourceHash: sha256Hex(md), expectedTargetHash: "ABSENT", patches: [{ sectionId: "s-1", replacementBody: "内容A改。\n" }] },
    });
  } finally {
    fs.readFileSync = origRead;
  }
  assert.equal(calls, 0);
  assert.ok(result.conflict, "应检测到来源改稿冲突");
  assert.equal(result.conflict.code, "SOURCE_CHANGED");
  assert.equal(result.deliverable, null, "冲突不交付（不把候选当交付）");
  assert.equal(result.status, "conflict");
  assert.equal(fs.existsSync(path.join(ws, "报告.docx")), false);
});

// ---------------------------------------------------------------------------
// 5) 中国 WGS84 矩阵
// ---------------------------------------------------------------------------
console.log("\n▶ 5) 中国 WGS84 矩阵");
await test("端点通过 / 越界硬阻断矩阵（含 W/S/负号/单经度/单纬度/同句重新采用）", () => {
  const block = (t) => checkChinaWgs84BoundsInText(t, ctx).issues.some((i) => i.code === "geo_out_of_range");
  assert.equal(block("73.0°E, 18.0°N"), false, "西南端点通过");
  assert.equal(block("135.0°E, 54.0°N"), false, "东北端点通过");
  assert.equal(block("72.99°E, 29.88°N"), true);
  assert.equal(block("135.01°E, 29.88°N"), true);
  assert.equal(block("121.45°E, 17.99°N"), true);
  assert.equal(block("121.45°E, 54.01°N"), true);
  assert.equal(block("121.45°W, 29.88°N"), true, "西经越界");
  assert.equal(block("-121.45, 29.88"), false, "无坐标语境负数对不误拦（符号本身不是坐标依据，4E）");
  assert.equal(block("项目中心坐标WGS84(-121.45, 29.88)"), true, "有坐标语境负数对越界硬拦（4F）");
  assert.equal(block("121.45°E, 29.88°S"), true, "南纬越界");
  assert.equal(block("经度142.5°E"), true, "单经度越界");
  assert.equal(block("纬度58.2°N"), true, "单纬度越界");
  assert.equal(block("虽然142.5°E超出范围，但本方案仍采用142.5°E"), true, "同句后半重新采用仍拦截");
});

await test("不误报：纯纠错 / 海外对标 / 日期 / 温度 / 角度 / 未知 CRS / 无上下文不硬拦", () => {
  const issues = (t, c = ctx) => checkChinaWgs84BoundsInText(t, c).issues;
  assert.equal(issues("142.5°E 超出 135°E 上限，不符合要求").length, 0, "纯纠错不阻断");
  const crit = checkChinaWgs84BoundsInText("142.5°E 超出 135°E 上限，不符合要求", ctx);
  assert.ok(crit.citedOutOfRange.length > 0, "纯纠错记 citedOutOfRange");
  assert.equal(issues("东京参考点 139.69°E, 35.69°N").length, 0, "海外对标不阻断");
  assert.ok(checkChinaWgs84BoundsInText("东京参考点 139.69°E, 35.69°N", ctx).overseasBenchmarks.length > 0);
  assert.equal(issues("2026-12-16").length, 0);
  assert.equal(issues("25°C").length, 0);
  assert.equal(issues("180°转弯").length, 0);
  assert.equal(issues("坐标系为 CGCS2000 3度带").length, 0, "未知 CRS 不按经纬度误判");
  const un = checkChinaWgs84BoundsInText("142.5°E", {});
  assert.equal(un.issues.length, 0, "无上下文不硬拦");
  assert.ok(un.unverifiedItems.length > 0, "无上下文入待核实");
  assert.equal(isTrustedChinaWgs84Context({ scope: "china", crs: "WGS84" }), true);
  assert.equal(isTrustedChinaWgs84Context(null), false);
  assert.equal(isTrustedChinaWgs84Context({ scope: "china" }), false, "字段不全视为未知");
});

await test("4C：同子句纠错后重新采用（有/无逗号）均硬拦；纯纠错不阻断", () => {
  const r1 = checkChinaWgs84BoundsInText("原记录142.5°E越界，现采用140.2°E作为中心点。", ctx);
  assert.equal(r1.ok, false, "有逗号硬拦");
  assert.ok(r1.issues.some((i) => i.code === "geo_out_of_range"));
  const r2 = checkChinaWgs84BoundsInText("原坐标142.5°E超限应改为140.2°E。", ctx);
  assert.equal(r2.ok, false, "无逗号硬拦（140.2°E 为 adopted 采用值）");
  assert.ok(r2.issues.some((i) => i.message.includes("140.2")));
  const r3 = checkChinaWgs84BoundsInText("142.5°E 超出 135°E 上限，不符合要求", ctx);
  assert.equal(r3.ok, true, "纯纠错（无 adopted）不阻断");
});

await test("4D：普通逗号小数对（车速/密度指标）不误报坐标", () => {
  const r = checkChinaWgs84BoundsInText("早、晚高峰干道车速分别为24.6，22.1 km/h，路网密度指标3.5，2.8。", ctx);
  assert.equal(r.ok, true);
  assert.equal(r.issues.length, 0, "不得产生 geo_out_of_range");
});

await test("4E/4F：无坐标语境负数指标对不误拦；有坐标语境负数经纬度对必硬拦", () => {
  const rNeg = checkChinaWgs84BoundsInText("早、晚高峰客流同比变化率分别为-12.5，-8.3个百分点，车速增幅+3.2，-1.5%。", ctx);
  assert.equal(rNeg.ok, true, "无坐标语境负数/带符号指标对不误拦");
  assert.equal(rNeg.issues.length, 0);
  const rCoord = checkChinaWgs84BoundsInText("项目中心坐标WGS84(-74.0, 40.7)。", ctx);
  assert.equal(rCoord.ok, false, "有坐标语境负数经纬度对必硬拦");
  assert.ok(rCoord.issues.some((i) => i.code === "geo_out_of_range"));
});

await test("pipeline 双测：geo 越界硬阻断 verdict=fail、不发布，qa:false + styleLintExempt 仍阻断", async () => {
  const ws = mkWorkspace();
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const md = "# 一、项目概况\n\n项目基本情况。\n";
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
    qa: false, styleRewriteAttempt: 1, styleLintExempt: ["geo_out_of_range"], projectContext: { scope: "china", crs: "WGS84" },
    sectionPatchRequest: { sourceType: "markdown", sourceContent: md, sourceHash: sha256Hex(md), expectedTargetHash: "ABSENT", patches: [{ sectionId: "s-1", replacementBody: "本项目中心点坐标 142.5°E, 29.88°N。\n" }] },
  });
  assert.equal(calls, 0);
  assert.equal(result.verdict, "fail");
  assert.equal(result.published, false);
  assert.equal(fs.existsSync(path.join(ws, "报告.docx")), false, "越界不得发布正式文件");
  assert.equal(result.factCheck.hardBlocked, true);
  assert.ok(result.factCheck.codes.includes("geo_out_of_range"));
  assert.equal(result.factCheck.geo.issues.some((i) => i.code === "geo_out_of_range"), true);
});

await test("pipeline：已有正式目标 + geo 越界 → 正式目标逐字节不变、仅候选", async () => {
  const ws = mkWorkspace();
  fs.writeFileSync(path.join(ws, "报告.docx"), "旧正式文件字节", "utf8");
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const md = "# 一、项目概况\n\n项目基本情况。\n";
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true,
    qa: false, styleRewriteAttempt: 1, projectContext: { scope: "china", crs: "WGS84" },
    sectionPatchRequest: { sourceType: "markdown", sourceContent: md, sourceHash: sha256Hex(md), expectedTargetHash: sha256Hex("旧正式文件字节"), patches: [{ sectionId: "s-1", replacementBody: "本项目中心点坐标 142.5°E, 29.88°N。\n" }] },
  });
  assert.equal(fs.readFileSync(path.join(ws, "报告.docx"), "utf8"), "旧正式文件字节");
  assert.equal(result.verdict, "fail");
  assert.equal(result.published, false);
});

await test("14 份内置规划模板全量扫描 geo_out_of_range 误报 === 0", () => {
  const dir = path.join(ROOT, "templates", "traffic-material");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  assert.equal(files.length, 14);
  let total = 0;
  for (const f of files) {
    const r = checkChinaWgs84BoundsInText(fs.readFileSync(path.join(dir, f), "utf8"), ctx);
    total += r.issues.filter((i) => i.code === "geo_out_of_range").length;
  }
  assert.equal(total, 0, `模板误报 geo_out_of_range 应为 0，实际 ${total}`);
});

// ---------------------------------------------------------------------------
// 6) 事实溯源与演示 / 严格闸门
// ---------------------------------------------------------------------------
console.log("\n▶ 6) 事实溯源与演示 / 严格闸门");
await test("等价通过：48.6 万人===486000 人、0.94===94%（同比率）", () => {
  assert.equal(verifyFactProvenance("常住人口 48.6 万人", { referenceFacts: [{ metric: "常住人口", unit: "人", value: 486000 }] }).ok, true);
  assert.equal(verifyFactProvenance("饱和度 94%", { referenceFacts: [{ metric: "饱和度", unit: "ratio", value: 0.94 }] }).ok, true);
});

await test("必检出 fact_mismatch：0.94 改 0.95、异量纲 pcu/h 改 辆/日、同句早晚高峰互换双报", () => {
  const mm = (r) => r.issues.filter((i) => i.code === "fact_mismatch");
  assert.equal(mm(verifyFactProvenance("饱和度 0.95", { referenceFacts: [{ metric: "饱和度", unit: "ratio", value: 0.94 }] })).length, 1, "精度不被固定容差吞");
  assert.equal(mm(verifyFactProvenance("断面流量 4,280 辆/日", { referenceFacts: [{ metric: "断面流量", unit: "pcu/h", value: 4280 }] })).length, 1, "异量纲必检出");
  const swap = mm(verifyFactProvenance("早高峰平均干道车速 22.1 km/h、晚高峰 24.6 km/h", {
    referenceFacts: [
      { metric: "干道车速", scenario: "早高峰", unit: "km/h", value: 24.6 },
      { metric: "干道车速", scenario: "晚高峰", unit: "km/h", value: 22.1 },
    ],
  }));
  assert.equal(swap.length, 2, "同句交换必双报");
});

await test("无源 / 歧义归 unverifiedItems", () => {
  const r = verifyFactProvenance("某项目 999 万人", { referenceFacts: [{ metric: "常住人口", unit: "万人", value: 48.6 }] });
  assert.ok(r.unverifiedItems.some((i) => i.type === "reference_not_found"), "参考事实未命中归待核实");
  assert.ok(r.unverifiedItems.some((i) => i.type === "unsourced_number"), "无源数字归待核实");
});

await test("年份作为维度不作指标数值：2025年+48.6万人 不误报；年份忽略后指标不符仍检出；错误年份归待核实", () => {
  const ok = verifyFactProvenance("2025年滨海新区常住人口48.6万人。", { referenceFacts: [{ metric: "常住人口", entity: "滨海新区", year: "2025", unit: "万人", value: 48.6 }], strictFactCheck: true });
  assert.equal(ok.ok, true, "年份+准确数值不误报");
  assert.equal(ok.issues.length, 0);
  const badValue = verifyFactProvenance("2025年滨海新区常住人口48.7万人。", { referenceFacts: [{ metric: "常住人口", entity: "滨海新区", year: "2025", unit: "万人", value: 48.6 }], strictFactCheck: true });
  assert.ok(badValue.issues.some((i) => i.code === "fact_mismatch"), "年份忽略后指标不符仍检出");
  const wrongYear = verifyFactProvenance("2026年滨海新区常住人口48.6万人。", { referenceFacts: [{ metric: "常住人口", entity: "滨海新区", year: "2025", unit: "万人", value: 48.6 }], strictFactCheck: true });
  assert.ok(wrongYear.unverifiedItems.some((i) => i.type === "reference_not_found"), "错误年份归待核实");
});

await test("演示数据闸门：正稿漏标 → demo_label_missing；正确标注 → 通过", () => {
  const miss = verifyFactProvenance("正式报告内容", { sourceMaterialText: "这是演示数据素材", referenceFacts: [] });
  assert.equal(miss.demoLabelMissing, true);
  assert.ok(miss.issues.some((i) => i.code === "demo_label_missing" && i.severity === "error"));
  const ok = verifyFactProvenance("演示数据 报告内容", { sourceMaterialText: "这是演示数据素材", referenceFacts: [] });
  assert.equal(ok.demoLabelMissing, false);
  assert.equal(ok.ok, true);
});

await test("strictFactCheck:false 为 warn 不阻断；true 为 error 且禁止发布", () => {
  const warn = verifyFactProvenance("饱和度 0.95", { referenceFacts: [{ metric: "饱和度", unit: "ratio", value: 0.94 }], strictFactCheck: false });
  assert.ok(warn.issues.every((i) => i.severity === "warn"));
  assert.equal(warn.ok, true);
  const strict = verifyFactProvenance("饱和度 0.95", { referenceFacts: [{ metric: "饱和度", unit: "ratio", value: 0.94 }], strictFactCheck: true });
  assert.ok(strict.issues.some((i) => i.code === "fact_mismatch" && i.severity === "error"));
  assert.equal(strict.ok, false);
  assert.equal(decideHardBlock({ factIssues: strict.issues, strictFactCheck: true }).blocked, true);
  assert.equal(decideHardBlock({ factIssues: warn.issues, strictFactCheck: false }).blocked, false);
});

await test("decideHardBlock：取文失败 / geo / demo / strict 硬阻断独立于 qa", () => {
  assert.equal(decideHardBlock({ checkUnavailable: true }).blocked, true);
  assert.deepEqual(decideHardBlock({ checkUnavailable: true }).codes, ["hard_check_unavailable"]);
  assert.equal(decideHardBlock({ geoIssues: [{ code: "geo_out_of_range" }] }).blocked, true);
  assert.equal(decideHardBlock({ factIssues: [{ code: "demo_label_missing" }] }).blocked, true);
  assert.equal(decideHardBlock({ factIssues: [{ code: "fact_mismatch", severity: "warn" }], strictFactCheck: false }).blocked, false);
});

await test("pipeline：演示数据漏标 → demo_label_missing 硬阻断（qa:false/首次生成/无旧件仍禁止发布）", async () => {
  const ws = mkWorkspace();
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const content = JSON.stringify({ sections: [{ sectionId: "ch-1", title: "第一章", status: "ok", blocks: [{ type: "paragraph", text: "正式报告正文内容。" }] }] });
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true, qa: false,
    sourceMaterialText: "演示数据素材",
    sectionPatchRequest: { sourceType: "content_json", sourceContent: content, sourceHash: sha256Hex(content), expectedTargetHash: "ABSENT", patches: [{ sectionId: "ch-1", replacementBody: JSON.stringify([{ type: "paragraph", text: "正式报告正文内容。" }]) }] },
  });
  assert.equal(calls, 0);
  assert.equal(result.verdict, "fail");
  assert.equal(result.published, false);
  assert.equal(fs.existsSync(path.join(ws, "报告.docx")), false);
  assert.ok(result.factCheck.codes.includes("demo_label_missing"));
});

await test("pipeline：正确标注演示数据 → 通过且可发布", async () => {
  const ws = mkWorkspace();
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const content = JSON.stringify({ sections: [{ sectionId: "ch-1", title: "第一章", status: "ok", blocks: [{ type: "paragraph", text: "演示数据 报告正文内容。" }] }] });
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true, qa: false,
    sourceMaterialText: "演示数据素材",
    sectionPatchRequest: { sourceType: "content_json", sourceContent: content, sourceHash: sha256Hex(content), expectedTargetHash: "ABSENT", patches: [{ sectionId: "ch-1", replacementBody: JSON.stringify([{ type: "paragraph", text: "演示数据 报告正文内容。" }]) }] },
  });
  assert.equal(calls, 0);
  assert.equal(result.factCheck.codes.includes("demo_label_missing"), false);
  assert.equal(result.published, false, "无锁直调只产草稿，不发布正式目标");
  assert.equal(result.draft, true);
  assert.equal(fs.existsSync(path.join(ws, "报告.docx")), false);
});

await test("pipeline：strictFactCheck 严格事实不符 → 禁止发布（不依赖 qaPassed）", async () => {
  const ws = mkWorkspace();
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const content = JSON.stringify({ sections: [{ sectionId: "ch-1", title: "第一章", status: "ok", blocks: [{ type: "paragraph", text: "饱和度 0.95。" }] }] });
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true, qa: false,
    referenceFacts: [{ metric: "饱和度", unit: "ratio", value: 0.94 }], strictFactCheck: true,
    sectionPatchRequest: { sourceType: "content_json", sourceContent: content, sourceHash: sha256Hex(content), expectedTargetHash: "ABSENT", patches: [{ sectionId: "ch-1", replacementBody: JSON.stringify([{ type: "paragraph", text: "饱和度 0.95。" }]) }] },
  });
  assert.equal(calls, 0);
  assert.equal(result.verdict, "fail");
  assert.equal(result.published, false);
  assert.ok(result.factCheck.codes.includes("fact_mismatch"));
});

// ---------------------------------------------------------------------------
// 7) 旧行为兼容（不修改 scripts/编辑流水线测试.mjs，其全绿另行复跑）
// ---------------------------------------------------------------------------
console.log("\n▶ 7) 旧行为兼容（内部扩展参数全部默认关闭，旧调用零影响）");
await test("不传任何 P0-4 参数时，旧 sourceMarkdown 直通行为不变（零模型调用）", async () => {
  const ws = mkWorkspace();
  let calls = 0;
  const model = async () => { calls += 1; return ""; };
  const md = "# 一、标题\n\n正文内容。\n";
  const result = await runEditorialPipeline({
    format: "docx", goal: "报告", workspace: ws, outputPath: "报告.docx", emit: () => {}, runModelTask: model, modelReview: true, sourceMarkdown: md, styleRewriteAttempt: 1,
  });
  assert.equal(calls, 0);
  assert.equal(result.source, "markdown");
  assert.ok(result.candidate);
});

console.log(`\n写作链路回归测试：${failed === 0 ? "全部通过" : "有失败"}`);

// 清理临时目录（本脚本无外部副作用）
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
process.exit(failed);
