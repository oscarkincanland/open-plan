#!/usr/bin/env node
/**
 * 写后风格 lint 测试（方案 2026-12-14-002 P1，验收 A4）。
 *
 * 覆盖：A 类 10 条规则各有正反例；B 类只 warn、不影响 passed；error 能定位原文片段；
 * 显式豁免留痕；pptx 子集；Markdown 分段；产物文件入口。
 *
 * 用法: node scripts/风格检查测试.mjs
 * 退出码: 0 = 全部通过, 1 = 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STYLE_LINT_RULES, runStyleLint, runStyleLintOnFile } from "../server/office规范/风格检查.mjs";
import { checkGenreEssentials } from "../server/office规范/文体要素.mjs";
import { resolveTemplateProfile } from "../server/office规范/模板契约.mjs";
import { runEditorialPipeline } from "../server/编辑流水线.mjs";
import { buildDocxFromBlocks } from "../server/文档引擎.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error?.message || error}`);
  }
};
const testAsync = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error?.message || error}`);
  }
};

const rulesOf = (result, id) => result.issues.filter((item) => item.rule === id);
const lint = (text, options = {}) => runStyleLint(text, { paragraphSplit: "blank", ...options });
const long = (char, count) => Array.from({ length: count }, () => char).join("");

console.log("\n▶ A 类：格式/标点（error）");
test("pair_quotes：未闭合的左引号 / 多余的右括号 / 嵌套错序", () => {
  assert.equal(rulesOf(lint("他说：“这是一段没有收尾的话。"), "pair_quotes").length, 1);
  assert.equal(rulesOf(lint("（一）工作要求）"), "pair_quotes").length, 1);
  const nested = rulesOf(lint("《甲（乙》"), "pair_quotes");
  assert.equal(nested.length, 1, "错序恢复后《被回收，仅报 1 条嵌套错序");
  assert.ok(nested.some((item) => item.message.includes("嵌套顺序错误")), "应报嵌套错序");
  assert.ok(!nested.some((item) => item.message.includes("未闭合")), "错序恢复后不应报未闭合的左书名号");
  const hit = rulesOf(lint("他说：“这是一段没有收尾的话。"), "pair_quotes")[0];
  assert.ok(hit.context.includes("这是一段没有收尾的话"), "error 应能定位原文片段");
  assert.equal(hit.severity, "error");
});
test("pair_quotes：成对且嵌套正确不报；英文撇号不误报；代码围栏内不查", () => {
  assert.equal(rulesOf(lint("他说：“这是一段话。”（含《书名》与〔2026〕1号）"), "pair_quotes").length, 0);
  assert.equal(rulesOf(lint("it’s a test and ‘quoted’ text"), "pair_quotes").length, 0);
  assert.equal(rulesOf(lint("```\n“未闭合的引号\n```\n正文。"), "pair_quotes").length, 0);
});
test("book_title_nested：《》内再套《》报错，〈〉不报", () => {
  const nested = rulesOf(lint("依据《外层《内层》办法》"), "book_title_nested");
  assert.equal(nested.length, 1);
  assert.ok(nested[0].context.includes("《内层"), "应定位到内层《");
  assert.equal(rulesOf(lint("依据《外层〈内层〉办法》"), "book_title_nested").length, 0);
  assert.equal(rulesOf(lint("《甲》《乙》《丙》《丁》"), "book_title_nested").length, 0, "4 处独立书名号不误报");
  const recovered = lint("《甲（乙》后续引用《丙》与《丁》。");
  assert.ok(rulesOf(recovered, "pair_quotes").length >= 1, "错序应报 pair_quotes");
  assert.equal(rulesOf(recovered, "book_title_nested").length, 0, "错序恢复后不污染后续书名号");
});
test("six_angle_bracket：发文字号用六角括号", () => {
  for (const bad of ["国发[2021]27号", "国发（2021）27号", "国发【2021】27号", "国发(2021)27号"]) {
    assert.equal(rulesOf(lint(`依据${bad}精神`), "six_angle_bracket").length, 1, bad);
  }
  assert.equal(rulesOf(lint("依据《通知》（国发〔2021〕27号）精神"), "six_angle_bracket").length, 0);
});
test("attachment_no_punct：附件名称后不加标点", () => {
  assert.equal(rulesOf(lint("附件：1．××管理办法。"), "attachment_no_punct").length, 1);
  assert.equal(rulesOf(lint("附件：1．××管理办法"), "attachment_no_punct").length, 0);
  assert.equal(rulesOf(lint("正文最后一句。"), "attachment_no_punct").length, 0);
});
test("semicolon_after_period：同一组列举不混用句号与分号", () => {
  const inlineMixed = rulesOf(lint("一是甲。二是乙；三是丙。"), "semicolon_after_period");
  assert.equal(inlineMixed.length, 1);
  assert.ok(inlineMixed[0].context.includes("二是乙；"), "应定位到混用分号的项");
  const multiMixed = rulesOf(lint("1. 甲。\n2. 乙；\n3. 丙。"), "semicolon_after_period");
  assert.equal(multiMixed.length, 1);
  assert.ok(multiMixed[0].context.includes("2. 乙；"), "应定位到 2. 乙；");
  const fullDotMixed = rulesOf(lint("1．甲。\n2．乙；\n3．丙。"), "semicolon_after_period");
  assert.equal(fullDotMixed.length, 1, "全角点列举混用句号分号应报 1 次");
  assert.ok(fullDotMixed[0].context.includes("2．乙；"), "应定位到 2．乙；");
  const commaMixed = rulesOf(lint("1、甲。\n2、乙；\n3、丙。"), "semicolon_after_period");
  assert.equal(commaMixed.length, 1, "顿号列举混用句号分号应报 1 次");
  assert.ok(commaMixed[0].context.includes("2、乙；"), "应定位到 2、乙；");
  assert.equal(rulesOf(lint("1、甲。\n2、乙。\n3、丙。"), "semicolon_after_period").length, 0, "顿号列举全句号不报");
  assert.equal(rulesOf(lint("1.1 现状评估结论明确。\n2.1 规划目标暂定；"), "semicolon_after_period").length, 0, "子章节号不误报");
  assert.equal(rulesOf(lint("2025.5亿元已完成。\n2026.8亿元待落实；"), "semicolon_after_period").length, 0, "行首小数/年月不误报");
  assert.equal(rulesOf(lint("一是甲；二是乙；三是丙。"), "semicolon_after_period").length, 0, "正常分号分隔+末项句号");
  assert.equal(rulesOf(lint("一是甲。二是乙。三是丙。"), "semicolon_after_period").length, 0, "全句号");
  assert.equal(rulesOf(lint("- 人口48.6万；机动车16.2万辆。\n- 密度2.85；车速24.6。"), "semicolon_after_period").length, 0, "项内分号+项尾句号");
  assert.equal(rulesOf(lint("1. 甲。\n2. 乙。\n\n1. 丙；\n2. 丁。"), "semicolon_after_period").length, 0, "空行跨组断开");
  assert.equal(rulesOf(lint("1. 甲。\n2. 乙。\n\n## 二、新章\n1. 丙；\n2. 丁。"), "semicolon_after_period").length, 0, "标题跨组断开");
  assert.equal(rulesOf(lint("1. 甲。\n2. 乙。\n1. 丙；\n2. 丁。"), "semicolon_after_period").length, 0, "无空行无标题同前缀重启");
});
test("dash_density：超过 12 处且密于每 300 字 1 处才报", () => {
  const dense = Array.from({ length: 13 }, () => "——目标状态。指标口径。").join("\n\n") + long("字", 300);
  assert.equal(rulesOf(lint(dense), "dash_density").length, 1);
  const sparse = Array.from({ length: 13 }, () => "——目标状态。指标口径。").join("\n\n") + long("字", 6000);
  assert.equal(rulesOf(lint(sparse), "dash_density").length, 0);
  const few = Array.from({ length: 8 }, () => "——目标状态。指标口径。").join("\n\n");
  assert.equal(rulesOf(lint(few), "dash_density").length, 0);
});
test("year_range_hyphen：年份范围用半角连字符；风格卡允许破折号时不报", () => {
  assert.equal(rulesOf(lint("规划期 2021～2035年。"), "year_range_hyphen").length, 1);
  assert.equal(rulesOf(lint("规划期 2021—2035年。"), "year_range_hyphen").length, 1);
  assert.equal(rulesOf(lint("规划期 2021-2035年。"), "year_range_hyphen").length, 0);
  assert.equal(rulesOf(lint("规划期 2026—2030年"), "year_range_hyphen").length, 1, "无豁免破折号年份范围");
  assert.equal(rulesOf(lint("2026-2030年"), "year_range_hyphen").length, 0, "半角连字符不报");
  const card = { fields: { punctuation: { lines: [{ text: "规划期采用“2026—2030年”" }] } } };
  assert.equal(rulesOf(lint("规划期 2026—2030年。", { styleCard: card }), "year_range_hyphen").length, 0);
});
test("date_cn：公文成文日期用汉字（只对 official-doc 生效）", () => {
  const text = "各处室、各单位：\n现将方案印发给你们。\n××市人民政府办公室\n2026年1月13日";
  assert.equal(rulesOf(lint(text, { sceneId: "official-doc" }), "date_cn").length, 1);
  assert.equal(rulesOf(lint(text, { sceneId: "report" }), "date_cn").length, 0);
  const ok = "各处室、各单位：\n现将方案印发给你们。\n××市人民政府办公室\n二〇二六年一月十三日";
  assert.equal(rulesOf(lint(ok, { sceneId: "official-doc" }), "date_cn").length, 0);
});
test("para_length：单段超过 300 字报错；列表项各算一段", () => {
  assert.equal(rulesOf(lint(long("字", 320) + "。"), "para_length").length, 1);
  assert.equal(rulesOf(lint(long("字", 200) + "。"), "para_length").length, 0);
  const list = Array.from({ length: 10 }, () => `- ${long("字", 40)}`).join("\n");
  assert.equal(rulesOf(lint(list), "para_length").length, 0, "列表项不应被合并成一段");
  const wrapped = `${long("字", 120)}\n${long("字", 120)}\n${long("字", 100)}`;
  assert.equal(rulesOf(lint(wrapped), "para_length").length, 1, "Markdown 软换行仍算同一段");
});
test("para_length：300/301 字边界与长列表项不报", () => {
  assert.equal(rulesOf(lint(long("字", 301)), "para_length").length, 1, "恰好 301 字应报");
  assert.equal(rulesOf(lint(long("字", 300)), "para_length").length, 0, "恰好 300 字不报");
  const list4 = Array.from({ length: 4 }, () => `- ${long("字", 110)}`).join("\n");
  assert.equal(rulesOf(lint(list4), "para_length").length, 0, "4 条各 110 字列表项不报");
});
test("heading_numbering：四层封顶、同级统一", () => {
  assert.equal(rulesOf(lint("# 标题\n###### 五级标题"), "heading_numbering").length, 1);
  assert.equal(rulesOf(lint("# 标题\n##### 1.1.1.1.1 过深"), "heading_numbering").length, 1);
  const mixed = rulesOf(lint("# 标题\n## 一、甲\n## 第一章 乙"), "heading_numbering");
  assert.equal(mixed.length, 1);
  assert.ok(mixed[0].message.includes("同级编号应全篇统一"));
  assert.equal(rulesOf(lint("# 标题\n## 一、甲\n## 二、乙\n### （一）丙\n### （二）丁"), "heading_numbering").length, 0);
  assert.equal(rulesOf(lint("# 标题\n## 一、甲\n## 附录\n## 二、乙"), "heading_numbering").length, 0, "无编号标题不参与同级一致性");
  assert.equal(rulesOf(lint("# 标题\n## 概述\n\n**1.1.1 编号行**\n\n**1.1.2 另一条**"), "heading_numbering").length, 0, "复用文档引擎的编号行判定");
});
test("边界：空文本、仅围栏、未闭合书名号截断、CRLF/LF 混用", () => {
  assert.equal(lint("").passed, true, "空文本通过");
  assert.equal(lint("").issues.length, 0);
  assert.equal(rulesOf(lint("```\n《未闭合\n```"), "pair_quotes").length, 0, "围栏内不查");
  assert.equal(rulesOf(lint(long("《", 10)), "pair_quotes").length, 5, "未闭合书名号受 MAX_PER_RULE=5 截断");
  assert.equal(rulesOf(lint(long("《", 10)), "book_title_nested").length, 5, "嵌套书名号也受截断");
  assert.equal(rulesOf(lint("1. 甲。\r\n2. 乙；\n3. 丙。"), "semicolon_after_period").length, 1, "CRLF/LF 混用不影响判定");
});

console.log("\n▶ B 类：文风（warn，不阻塞）");
const bHits = lint([
  "随着经济的不断发展，交通运输事业取得了显著成就。",
  "我们将进一步提升服务水平。",
  "推动线网优化，提升互联互通水平与覆盖范围。",
  "推动枢纽提升，增强辐射能级与集散能力水平。",
  "推动绿色转型，降低单位运输能耗与碳排放强度。",
  long("这是一段没有任何数字但声称显著提升的论断，", 4) + "持续优化运输结构。",
  "TOD 模式与 PPP 模式并行。",
].join("\n\n"));
test("B 类命中全部为 warn，passed 不受影响", () => {
  assert.equal(bHits.passed, true);
  assert.ok(bHits.issues.length >= 4);
  assert.ok(bHits.issues.every((item) => item.severity === "warn" && item.category === "B"));
  for (const id of ["cliche", "empty_promise", "parallel_overuse", "data_missing"]) {
    assert.ok(rulesOf(bHits, id).length >= 1, `应命中 ${id}`);
  }
});
test("B 类实验性规则带 experimental 标记", () => {
  for (const item of bHits.issues) {
    if (["empty_promise", "modifier_density", "parallel_overuse", "data_missing", "abbr_unexplained"].includes(item.rule)) {
      assert.equal(item.experimental, true, item.rule);
    }
  }
});
test("cliche / empty_promise / data_missing：有数字或无命中时不报", () => {
  assert.equal(rulesOf(lint("2026年完成投资3500亿元，同比增长6.8%。"), "cliche").length, 0);
  assert.equal(rulesOf(lint("我们将进一步提升服务水平，2026年底前实现全覆盖。"), "empty_promise").length, 0);
  assert.equal(rulesOf(lint("通行效率显著提升，高峰小时延误下降18%。"), "data_missing").length, 0);
});
test("parallel_overuse：模板认可的排比（一是/二是、——）不报", () => {
  assert.equal(rulesOf(lint("一是甲。二是乙。三是丙。"), "parallel_overuse").length, 0);
  assert.equal(rulesOf(lint("——甲。\n\n——乙。\n\n——丙。"), "parallel_overuse").length, 0);
});
test("parallel_overuse：同首词长段报；加粗列表与短段不报", () => {
  const positive = lint([
    "我们需要系统评估当前干线道路网密度与高峰运行效率。",
    "我们需要统筹推进轨道交通三号线东延与公交接驳建设。",
    "我们需要建立健全跨部门协同推进与年度监测评估机制。",
  ].join("\n\n"));
  const hits = rulesOf(positive, "parallel_overuse");
  assert.equal(hits.length, 1);
  assert.ok(hits[0].context.includes("我们需要"), "应定位到同构首词");
  const bold = lint([
    "**轨道优先**：加快建设轨道交通，形成网络化运营格局。",
    "**公交提质**：推进公交专用道建设，提升运营服务水平。",
    "**慢行友好**：完善慢行交通系统，营造安全出行环境。",
    "**停车优化**：优化停车供给结构，缓解重点区域拥堵。",
    "**智慧赋能**：深化交通数字化转型，提升管理效能。",
  ].join("\n\n"));
  assert.equal(rulesOf(bold, "parallel_overuse").length, 0, "不同实词加粗列表不误报");
  const short = lint("我们需要加强管理。\n\n我们需要完善制度。\n\n我们需要落实责任。");
  assert.equal(rulesOf(short, "parallel_overuse").length, 0, "不足 20 字短段不报");
});
test("sentence_length：平均句长与长句占比", () => {
  const hit = lint(`${long("字", 70)}。${long("字", 70)}。${long("字", 70)}。`);
  assert.equal(rulesOf(hit, "sentence_length").length, 1);
  assert.equal(rulesOf(lint("结论先行。数据说话。层层递进。"), "sentence_length").length, 0);
});
test("abbr_unexplained：首现需括注；公文场景白名单更窄", () => {
  assert.equal(rulesOf(lint("采用政府和社会资本合作（PPP）模式建设。"), "abbr_unexplained").length, 0);
  assert.equal(rulesOf(lint("2026年GDP增长5%。"), "abbr_unexplained").length, 0);
  assert.equal(rulesOf(lint("推进TOD综合开发。"), "abbr_unexplained").length, 0, "非公文场景放行领域缩写");
  assert.equal(rulesOf(lint("推进TOD综合开发。", { sceneId: "official-doc" }), "abbr_unexplained").length, 1);
  assert.equal(rulesOf(lint("断面交通量 7246pcu/d。"), "abbr_unexplained").length, 0);
});

console.log("\n▶ 契约：豁免、pptx 子集、规则表");
test("显式豁免：留痕且不计入 error", () => {
  const result = lint("他说：“未闭合。", { exempt: ["pair_quotes"] });
  assert.equal(result.passed, true);
  assert.equal(result.exempted.length, 1);
  assert.equal(result.exempted[0].rule, "pair_quotes");
  assert.ok(result.checks.some((item) => item.includes("豁免")));
});
test("pptx：只跑标点类，不查段落长度与标题层级", () => {
  const text = `# 标题\n\n${long("字", 320)}。\n\n他说：“未闭合。`;
  const result = lint(text, { format: "pptx" });
  assert.equal(rulesOf(result, "para_length").length, 0);
  assert.equal(rulesOf(result, "heading_numbering").length, 0);
  assert.equal(rulesOf(result, "pair_quotes").length, 1);
});
test("规则表：10 条 A 类 error + 7 条 B 类 warn", () => {
  assert.equal(STYLE_LINT_RULES.filter((rule) => rule.category === "A").length, 10);
  assert.equal(STYLE_LINT_RULES.filter((rule) => rule.category === "B").length, 7);
  assert.ok(STYLE_LINT_RULES.filter((rule) => rule.category === "A").every((rule) => rule.severity === "error"));
  assert.ok(STYLE_LINT_RULES.filter((rule) => rule.category === "B").every((rule) => rule.severity === "warn"));
  assert.equal(STYLE_LINT_RULES.some((rule) => /mixed cjk/i.test(rule.id)), false, "不接管 officecli 混合标点");
});

console.log("\n▶ 产物文件入口");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "style-lint-"));
await testAsync("runStyleLintOnFile：产物文本可读、A 类命中带原文、干净产物通过", async () => {
  const bad = path.join(tmp, "坏.docx");
  await buildDocxFromBlocks(bad, [
    { type: "heading", text: "一、总体要求", level: 2 },
    { type: "paragraph", text: "他说：“这是一段没有收尾的话。" },
  ]);
  const badResult = await runStyleLintOnFile(bad, { format: "docx" });
  assert.equal(badResult.passed, false);
  assert.ok(badResult.issues.some((item) => item.rule === "pair_quotes" && item.context.includes("没有收尾")));
  assert.ok(badResult.text.includes("总体要求"));

  const good = path.join(tmp, "好.docx");
  await buildDocxFromBlocks(good, [
    { type: "heading", text: "一、总体要求", level: 2 },
    { type: "paragraph", text: "2026年完成综合交通投资3500亿元，同比增长6.8%。" },
  ]);
  const goodResult = await runStyleLintOnFile(good, { format: "docx" });
  assert.equal(goodResult.passed, true, JSON.stringify(goodResult.issues));

  const missing = await runStyleLintOnFile(path.join(tmp, "不存在.docx"), { format: "docx" });
  assert.equal(missing.passed, true);
  assert.ok(missing.checks[0].includes("跳过"));
});
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}

console.log("\n▶ 文体必备要素（公文）");
const officialFull = [
  "# ××市人民政府办公室关于印发××方案的通知",
  "各县（市、区）人民政府，市政府各部门、各直属单位：",
  "现将《××市综合交通枢纽建设实施方案》印发给你们，请结合实际认真贯彻执行。",
  "联系人：×××，联系电话：×××-××××××。",
  "附件：1．××市综合交通枢纽建设实施方案",
  "××市人民政府办公室",
  "二〇二六年一月十三日",
].join("\n\n");
const officialMissing = [
  "# 关于报送2026年度项目计划的通知",
  "现就有关事项通知如下：",
  "一、报送范围。纳入“十五五”规划且2026年具备开工条件的项目。",
  "特此通知。",
].join("\n\n");
test("四要素齐全不报；缺主送机关/署名/成文日期要检出；纪要豁免主送机关", () => {
  const full = checkGenreEssentials(officialFull, { sceneId: "official-doc" });
  assert.equal(full.passed, true, JSON.stringify(full.issues));
  assert.equal(full.checked, 3, "未提到附件时不检查附件说明");
  const missing = checkGenreEssentials(officialMissing, { sceneId: "official-doc" });
  assert.equal(missing.passed, false);
  assert.deepEqual(missing.issues.map((item) => item.message), ["公文必备要素缺失：主送机关", "公文必备要素缺失：发文机关署名", "公文必备要素缺失：成文日期"]);
  const minutes = checkGenreEssentials(["# 会议纪要", "现将会议议定事项纪要如下：", "××市人民政府办公室", "二〇二六年一月十三日"].join("\n\n"), { sceneId: "official-doc" });
  assert.equal(minutes.passed, true, JSON.stringify(minutes.issues));
  assert.equal(checkGenreEssentials("任意文本", { sceneId: "report" }).checked, 0, "未登记要素表的文体直接跳过");
});
test("正文提到附件时必须给附件说明", () => {
  const text = officialFull.replace("现将《××市综合交通枢纽建设实施方案》印发给你们", "现将实施方案印发给你们，详见附件。").replace("附件：1．××市综合交通枢纽建设实施方案", "");
  const result = checkGenreEssentials(text, { sceneId: "official-doc" });
  assert.deepEqual(result.issues.map((item) => item.message), ["公文必备要素缺失：附件说明"]);
});

console.log("\n▶ 流水线接入（执行契约：甲）");
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "style-pipeline-"));
const events = [];
const emit = (type, data) => events.push({ type, status: data?.status, stage: data?.stage });
const cleanMd = "# 测试报告\n\n## 一、背景\n\n2026年完成综合交通投资3500亿元，同比增长6.8%。";
const badMd = "# 测试报告\n\n## 一、背景\n\n他说：“这是一段没有收尾的话。";
const run = (options = {}) => runEditorialPipeline({ format: "docx", goal: "风格 lint 测试", workspace: ws, emit, modelReview: false, ...options });

await testAsync("直通第一次命中 A 类 error：不排版，返回结构化错误待重写", async () => {
  events.length = 0;
  const result = await run({ sourceMarkdown: badMd });
  assert.equal(result.status, "needs_style_revision");
  assert.equal(result.deliverable, null);
  assert.equal(fs.existsSync(path.join(ws, "风格 lint 测试.docx")), false, "第一次不应产出文件");
  assert.ok(result.styleLint.errors.some((item) => item.rule === "pair_quotes" && item.context.includes("没有收尾")));
  assert.ok(result.issues.some((item) => item.includes("[pair_quotes]")));
  const finished = events.find((item) => item.type === "pipeline_finished");
  assert.equal(finished.status, "needs_style_revision");
});
await testAsync("第二次仍命中：照常排版并标需修订", async () => {
  const result = await run({ sourceMarkdown: badMd, styleRewriteAttempt: 1 });
  assert.equal(result.status, "completed");
  assert.ok(result.deliverable);
  assert.equal(result.verdict, "revise");
  assert.ok(result.issues.some((item) => item.includes("[pair_quotes]")));
  assert.equal(result.styleLint.passed, false);
});
await testAsync("显式豁免：留痕后放行", async () => {
  const result = await run({ sourceMarkdown: badMd, styleLintExempt: ["pair_quotes"], styleLintExemptReason: "测试豁免" });
  assert.equal(result.status, "completed");
  assert.equal(result.verdict, "pass");
  assert.ok(result.styleLint.exempted.some((item) => item.rule === "pair_quotes"));
  assert.ok(result.checks.some((item) => item.includes("豁免") && item.includes("测试豁免")));
});
await testAsync("干净正文：一次通过", async () => {
  const result = await run({ sourceMarkdown: cleanMd });
  assert.equal(result.status, "completed");
  assert.equal(result.verdict, "pass");
  assert.equal(result.styleLint.passed, true);
  assert.deepEqual(result.issues, []);
});
await testAsync("B 类文风提示不阻塞交付", async () => {
  const result = await run({ sourceMarkdown: "# 测试报告\n\n## 一、背景\n\n随着经济的不断发展，交通运输事业取得了显著成就。" });
  assert.equal(result.status, "completed");
  assert.equal(result.verdict, "pass");
  assert.ok(result.styleLint.warnings.some((item) => item.rule === "cliche"));
  assert.ok(result.checks.some((item) => item.includes("文风提示")));
});
await testAsync("模型路径：A 类 error 走既有 revise 回环，修订后通过", async () => {
  let writerCalls = 0;
  const model = async (prompt, { stage } = {}) => {
    if (stage === "planner") return '{"title":"报告","sections":[{"title":"第一章 背景"},{"title":"第二章 目标"},{"title":"第三章 安排"}]}';
    if (stage === "writer") {
      writerCalls += 1;
      const quote = writerCalls === 1 ? "他说：“这段没有收尾。" : "他说：“这段已经收尾。”";
      return JSON.stringify({ sections: [
        { title: "第一章 背景", blocks: [{ type: "paragraph", text: quote }] },
        { title: "第二章 目标", blocks: [{ type: "paragraph", text: "目标内容。" }] },
        { title: "第三章 安排", blocks: [{ type: "paragraph", text: "安排内容。" }] },
      ] });
    }
    return "判定：pass";
  };
  const result = await run({ runModelTask: model });
  assert.equal(result.status, "completed");
  assert.equal(result.verdict, "pass");
  assert.equal(writerCalls, 2, "应触发一次 revise 重写");
  assert.deepEqual(result.issues, []);
});
await testAsync("公文缺必备要素：照常交付但验收点名缺失项", async () => {
  const result = await run({ goal: "公文要素测试", scene: "official-doc", sourceMarkdown: officialMissing });
  assert.equal(result.status, "completed");
  assert.equal(result.verdict, "revise");
  assert.ok(result.issues.some((item) => item.includes("公文必备要素缺失：主送机关")));
  assert.equal(result.styleLint.passed, false);
  const full = await run({ goal: "公文要素齐备测试", scene: "official-doc", sourceMarkdown: officialFull });
  assert.equal(full.verdict, "pass", JSON.stringify(full.issues));
});
test("agent 接线：重写额度按 Run 重置、STYLE_LINT_FAILED、豁免入参", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.ok(source.includes("entry.styleLintRewrites = 0"), "Run 开始应重置重写额度");
  assert.ok(source.includes("styleRewriteAttempt: Number(entry.styleLintRewrites || 0)"));
  assert.ok(source.includes("STYLE_LINT_FAILED"));
  assert.ok(source.includes("styleLintExempt: Type.Optional"));
  assert.ok(source.includes("entry.styleLintRewrites = Number(entry.styleLintRewrites || 0) + 1"));
});
test("agent 接线：officecli 写后质检与软引导（质量层）", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.ok(source.includes("[写后质检]"), "内容写命令后应追加写后质检");
  assert.ok(source.includes("collectOfficeCliIssues(target"), "写后质检应跑 validate + view issues");
  assert.ok(source.includes("runStyleLintOnFile(target"), "写后质检应跑风格 lint");
  assert.ok(source.includes("[软引导]"), "能力层放行时应带软引导");
});
try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}

console.log("\n▶ Phase 3：Profile 差异化风格 lint（跨模板对照）");
const annualProfile = resolveTemplateProfile({ template: "templates/traffic-material/01_年度工作报告模板.md", format: "docx" });
const reportProfile = resolveTemplateProfile({ scene: "report", format: "docx" });
const articleProfile = resolveTemplateProfile({ template: "templates/traffic-material/03_规划文本条文式模板.md", format: "docx" });
test("dash_density：01 年报豁免；无 profile / 通用 report 报错", () => {
  const dense = Array.from({ length: 15 }, () => "——目标状态。指标口径。").join("\n\n");
  assert.ok(rulesOf(lint(dense), "dash_density").length >= 1, "无 profile 时应报 dash_density");
  assert.ok(rulesOf(lint(dense, { profile: reportProfile }), "dash_density").length >= 1, "通用 report Profile 应报 dash_density");
  assert.equal(rulesOf(lint(dense, { profile: annualProfile }), "dash_density").length, 0, "01 年报 Profile 应豁免 dash_density");
});
test("B 类始终只 warn，不被 Profile 升格为 error", () => {
  const bText = ["随着经济的不断发展，交通运输事业取得了显著成就。", "我们将进一步提升服务水平。"].join("\n\n");
  const result = lint(bText, { profile: annualProfile });
  assert.ok(result.issues.some((item) => item.category === "B"), "应命中 B 类文风提示");
  assert.ok(result.issues.every((item) => item.category !== "B" || item.severity === "warn"), "B 类必须保持 warn");
  assert.equal(result.passed, true, "B 类命中不影响 passed");
});
test("warnOverrides：01 豁免 parallel_overuse，03 豁免 data_missing", () => {
  const parallel = ["推动线网优化，提升互联互通水平与覆盖范围。", "推动枢纽提升，增强辐射能级与集散能力水平。", "推动绿色转型，降低单位运输能耗与碳排放强度。"].join("\n\n");
  assert.ok(rulesOf(lint(parallel), "parallel_overuse").length >= 1, "无 profile 时应命中 parallel_overuse");
  assert.equal(rulesOf(lint(parallel, { profile: annualProfile }), "parallel_overuse").length, 0, "01 应豁免 parallel_overuse");
  const claim = long("这是一段没有任何数字但声称显著提升的论断，", 4) + "持续优化运输结构。";
  assert.ok(rulesOf(lint(claim), "data_missing").length >= 1, "无 profile 时应命中 data_missing");
  assert.equal(rulesOf(lint(claim, { profile: articleProfile }), "data_missing").length, 0, "03 应豁免 data_missing");
});

console.log("\n▶ Phase 3：通用文体必备要素（按模板名动态前缀）");
test("checkGenreEssentials：04 主要结论前置 齐全/缺失，文案用模板名动态前缀", () => {
  const p04 = resolveTemplateProfile({ template: "templates/traffic-material/04_工程可行性研究报告模板.md", format: "docx" });
  const full = checkGenreEssentials("第一章 概述\n1.4 主要结论\n本项目投资估算100亿元，总投资可控。\n经比选，方案A最优。", { profile: p04 });
  assert.equal(full.passed, true, JSON.stringify(full.issues));
  const missing = checkGenreEssentials("第一章 概述\n项目建设规模与内容。", { profile: p04 });
  assert.equal(missing.passed, false);
  assert.ok(missing.issues.length >= 3, `04 缺失要素应 ≥3，实际 ${missing.issues.length}`);
  assert.ok(missing.issues.every((item) => item.message.includes("「工程可行性研究报告」必备要素缺失")), JSON.stringify(missing.issues));
  assert.ok(missing.issues.some((item) => item.message.includes("主要结论前置")), "应点名主要结论前置");
});
test("checkGenreEssentials：07 交评五列对照表 table_columns_match 齐全/缺失", () => {
  const p07 = resolveTemplateProfile({ template: "templates/traffic-material/07_交通影响评价模板.md", format: "docx" });
  const full = checkGenreEssentials("第一章 技术指标评价\n评价类别 指标 规范值 设计值 结论\n相关建议如下。", { profile: p07 });
  assert.equal(full.passed, true, JSON.stringify(full.issues));
  const missing = checkGenreEssentials("第一章 概述\n项目背景与目的。", { profile: p07 });
  assert.equal(missing.passed, false);
  assert.ok(missing.issues.some((item) => item.message.includes("交评五列结论对照表")), JSON.stringify(missing.issues));
  assert.ok(missing.issues.every((item) => item.message.includes("「交通影响评价」必备要素缺失")), JSON.stringify(missing.issues));
});
test("checkGenreEssentials：official-doc 保持既有「公文必备要素缺失」口径", () => {
  const pDoc = resolveTemplateProfile({ scene: "official-doc", format: "docx" });
  const missing = checkGenreEssentials("# 通知\n现就有关事项通知如下：\n特此通知。", { profile: pDoc });
  assert.equal(missing.passed, false);
  assert.ok(missing.issues.some((item) => item.message.startsWith("公文必备要素缺失：")), JSON.stringify(missing.issues));
});

console.log(failed ? "\n风格检查测试：存在失败" : "\n风格检查测试：全部通过");
process.exit(failed ? 1 : 0);
