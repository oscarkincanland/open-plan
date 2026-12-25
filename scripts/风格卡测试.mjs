#!/usr/bin/env node
/**
 * 写作风格卡测试（方案 2026-12-14-002 P0，验收 A1–A3）。
 *
 * 覆盖：
 *   1. P-1 可得性断言：声明 auto 的字段必须真能抽出 auto 行，base/manual 的字段不得混入 auto 行；
 *   2. 模板覆盖块优先生效，未识别字段名不静默丢弃；
 *   3. 公文场景人工卡七个字段齐全，并带必备要素表；
 *   4. voice sample 按优先级补 tone/syntax，且不复制原句；
 *   5. 预算：规则 ≤1.5KB、范例 ≤2.5KB、整卡 ≤4KB；
 *   6. 缓存按 mtime+size 失效；
 *   7. 渲染：范例优先 + 写完逐条自检；
 *   8. 解析失败回退为底座卡（不是空卡）。
 *
 * 用法: node scripts/风格卡测试.mjs
 * 退出码: 0 = 全部通过, 1 = 有失败
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  STYLE_FIELDS,
  STYLE_CARD_BUDGET,
  TEMPLATE_STYLE_AVAILABILITY,
  FORBIDDEN_BASE_LINES,
  TONE_FALLBACK,
  buildStyleCard,
  extractStyleFields,
  parseOverrideBlock,
  analyzeVoiceSample,
  renderStyleCardPrompt,
  loadSceneStyleCard,
  loadStyleCard,
  findVoiceSample,
  clearStyleCardCache,
} from "../server/office规范/风格卡.mjs";
import { resolveTemplateProfile } from "../server/office规范/模板契约.mjs";
import { runEditorialPipeline } from "../server/编辑流水线.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE_DIR = path.join(ROOT, "templates", "traffic-material");
const BASE_TEXT = fs.readFileSync(path.join(TEMPLATE_DIR, "00_总览通用规范.md"), "utf8");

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

const cardFor = (file, sceneId = "") => loadStyleCard({ template: { absPath: path.join(TEMPLATE_DIR, file) }, sceneId });
/** 纯抽取卡（不装配 Profile）：锁定 P-1 语料可得性表的 auto/manual/base 语义。 */
const pureCardFor = (file) => buildStyleCard({
  templateText: fs.readFileSync(path.join(TEMPLATE_DIR, file), "utf8"),
  templateFile: file,
  baseText: BASE_TEXT,
});
const testAsync = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error?.message || error}`);
  }
};

console.log("\n▶ P-1 可得性（逐模板字段断言，不是「非空卡」）");
for (const [file, declared] of Object.entries(TEMPLATE_STYLE_AVAILABILITY)) {
  test(`${file}：auto 字段有抽取行、base/manual 字段无 auto 行`, () => {
    // Phase 1：P-1 可得性断言改走纯抽取（不装配 Profile），避免 Profile 人工卡干扰 auto/manual 语义。
    const card = pureCardFor(file);
    for (const field of STYLE_FIELDS) {
      const mark = declared[field];
      const info = card.fields[field];
      if (mark === "auto") {
        assert.ok(info.autoCount >= 1, `${file}.${field} 声明 auto 却没抽到 auto 行`);
      } else if (mark === "base" || mark === "manual") {
        assert.equal(info.autoCount, 0, `${file}.${field} 声明 ${mark} 却混入了 auto 行：${info.lines.filter((l) => l.source === "auto").map((l) => l.text).join(" | ")}`);
      }
      if (mark === "manual") assert.equal(info.needsOverride, true, `${file}.${field} 声明 manual 且无覆盖时应标 needsOverride`);
      if (mark !== "manual") assert.equal(info.needsOverride, false, `${file}.${field} 不应标 needsOverride`);
      // 范例允许为空（底座本身没有成段范例）；其余字段至少有底座或兜底行。
      if (field !== "examples") assert.ok(info.lines.length >= 1, `${file}.${field} 至少应有底座或兜底行`);
    }
  });
}
test("12_素材库深挖只作为句式源：只有 examples 可自动抽取", () => {
  const card = cardFor("12_素材库深挖.md");
  assert.ok(card.fields.examples.autoCount >= 1);
  assert.equal(card.fields.tone.autoCount, 0);
  assert.equal(card.fields.syntax.autoCount, 0);
});

console.log("\n▶ Profile 风格卡（Phase 1：11 份核心模板 100% 脱离 TONE_FALLBACK）");
const CORE_TEMPLATE_FILES = [
  "01_年度工作报告模板.md", "02_五年发展规划模板.md", "03_规划文本条文式模板.md",
  "04_工程可行性研究报告模板.md", "05_线位论证预可模板.md", "06_选址和用地预审论证模板.md",
  "07_交通影响评价模板.md", "08_汇报材料模板.md", "09_物流园区规划模板.md",
  "10_规划研究报告模板.md", "11_PPT汇报模板.md",
];
for (const file of CORE_TEMPLATE_FILES) {
  test(`${file}：tone 不再回退 fallback，syntax/paragraph 不以通用底座为主源`, () => {
    const card = cardFor(file);
    const tone = card.fields.tone;
    assert.equal(tone.sources.includes("fallback"), false, `${file} tone 不得含 fallback`);
    assert.equal(tone.sources[0], "profile", `${file} tone 首源应为 profile，实际 ${tone.sources.join(",")}`);
    assert.equal(tone.needsOverride, false, `${file} tone 不应再标 needsOverride`);
    assert.equal(card.fields.syntax.sources[0], "profile", `${file} syntax 首源应为 profile`);
    assert.equal(card.fields.paragraph.sources[0], "profile", `${file} paragraph 首源应为 profile`);
  });
}
test("resolveTemplateProfile 命中 11 份模板，且 styleCard.tone 非空非回退", () => {
  for (const file of CORE_TEMPLATE_FILES) {
    const rel = `templates/traffic-material/${file}`;
    const profile = resolveTemplateProfile({ template: rel, format: "" });
    assert.equal(profile.matchedBy, "explicit", `${file} 应显式命中`);
    const tone = profile.writing?.styleCard?.tone || [];
    assert.ok(tone.length > 0, `${file} profile styleCard.tone 不应为空`);
    assert.ok(!tone.some((line) => line === TONE_FALLBACK), `${file} 不应含 TONE_FALLBACK 原句`);
  }
});

console.log("\n▶ 覆盖块与人工卡");
const overrideTemplate = [
  "# 05 测试模板",
  "## 三、格式规范",
  "### 3.4 标点与数字",
  "- 全角标点；顿号并列",
  "<!-- style-card:begin -->",
  "tone:",
  "- 语气：平实陈述，不评论",
  "- 称谓：各处室、各单位：",
  "unknown_field:",
  "- 不应被静默接受",
  "<!-- style-card:end -->",
  "## 七、常见错误与规避",
  "- 错误：只讲结论。规避：每条结论配数据",
].join("\n");
test("覆盖块字段优先生效，未识别字段名记入 ignored", () => {
  const parsed = parseOverrideBlock(overrideTemplate);
  assert.deepEqual(parsed.fields.tone, ["语气：平实陈述，不评论", "称谓：各处室、各单位："]);
  assert.deepEqual(parsed.ignored, ["unknown_field"]);
  const card = buildStyleCard({ templateText: overrideTemplate, templateFile: "05_线位论证预可模板.md", baseText: BASE_TEXT });
  assert.equal(card.fields.tone.lines[0].source, "override");
  assert.equal(card.fields.tone.lines[0].text, "语气：平实陈述，不评论");
  assert.equal(card.fields.tone.needsOverride, false, "有覆盖块时不再要求人工补");
  assert.deepEqual(card.overrideIgnored, ["unknown_field"]);
  // 覆盖块原样保留：纯函数不改模板正文，其他字段仍走自动抽取。
  assert.ok(card.fields.punctuation.lines.some((line) => line.source === "auto" && line.text.includes("全角标点")));
});
test("无覆盖块时 manual 字段回退底座并标 needsOverride", () => {
  const card = buildStyleCard({ templateText: "# 05 测试模板\n", templateFile: "05_线位论证预可模板.md", baseText: BASE_TEXT });
  assert.equal(card.fields.tone.needsOverride, true);
  assert.equal(card.fields.tone.lines[0].source, "fallback");
});
test("公文场景人工卡：七个字段齐全 + 必备要素表", () => {
  const scene = loadSceneStyleCard("official-doc");
  assert.ok(scene, "应能读到 official-doc 人工卡");
  assert.deepEqual(scene.essentials.map((item) => item.id), ["recipient", "signer", "date", "attachment"]);
  const card = cardFor("00_总览通用规范.md", "official-doc");
  assert.equal(card.label, "公文");
  for (const field of STYLE_FIELDS) {
    assert.ok(card.fields[field].lines.length >= 1, `公文卡 ${field} 不应为空`);
    assert.equal(card.fields[field].lines[0].source, "scene", `公文卡 ${field} 首行应来自人工卡`);
  }
  assert.ok(card.fields.examples.lines.length >= 2, "公文卡应带 2–3 段范例");
  assert.equal(loadSceneStyleCard("report"), null, "未登记人工卡的场景返回 null");
});

console.log("\n▶ voice sample（写作规范 §2.4）");
const voiceText = [
  "各位领导、同志们：",
  "今年是实施“十五五”规划的开局之年。过去一年，在省委省政府坚强领导下，我们坚持稳中求进，推动交通运输高质量发展取得新成效。",
  "一是综合交通投资再创新高。全省完成综合交通投资3500亿元，同比增长6.8%。",
  "二是重大项目加快推进。××高铁、××高速全线开工，枢纽能级持续提升。",
  "下一步，重点推进三项工作：一是加快前期工作；二是强化要素保障；三是抓好安全生产。",
].join("\n");
test("特征提取：句长/段长/称谓/开头方式/连接词", () => {
  const voice = analyzeVoiceSample(voiceText);
  assert.ok(voice);
  assert.equal(voice.salutation, "各位领导、同志们：");
  assert.ok(voice.avg > 10 && voice.avg < 80, `平均句长异常：${voice.avg}`);
  assert.ok(voice.connectives.includes("一是"), "应识别出高频连接词");
  assert.ok(voice.connectives.length <= 5, "连接词最多保留 5 个");
  assert.ok(voice.opening.length <= 8);
});
test("优先级：voice sample 排在模板与底座之前，且不复制原句", () => {
  const card = buildStyleCard({ templateText: fs.readFileSync(path.join(TEMPLATE_DIR, "01_年度工作报告模板.md"), "utf8"), templateFile: "01_年度工作报告模板.md", baseText: BASE_TEXT, voiceSample: voiceText });
  assert.equal(card.voiceSample, true);
  assert.equal(card.fields.tone.lines[0].source, "voice");
  assert.equal(card.fields.syntax.lines[0].source, "voice");
  const sentences = voiceText.split(/[。！？；\n]/).map((item) => item.trim()).filter((item) => item.length >= 12);
  const rendered = renderStyleCardPrompt(card);
  for (const sentence of sentences) assert.equal(rendered.includes(sentence), false, `不应复制样本原句：${sentence.slice(0, 20)}`);
});
test("工作区 voice sample：按 style-*.md 查找，优先与工作区同名", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "style-ws-"));
  try {
    assert.equal(findVoiceSample(workspace), null);
    fs.mkdirSync(path.join(workspace, "memory"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "memory", "style-other.md"), "其他项目旧文。", "utf8");
    fs.writeFileSync(path.join(workspace, "memory", `style-${path.basename(workspace)}.md`), voiceText, "utf8");
    const hit = findVoiceSample(workspace);
    assert.ok(hit && hit.file.endsWith(`style-${path.basename(workspace)}.md`));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

console.log("\n▶ 预算与渲染");
test("13 张卡 + 公文卡：规则 ≤1.5KB、范例 ≤2.5KB、整卡 ≤4KB", () => {
  const cards = Object.keys(TEMPLATE_STYLE_AVAILABILITY).map((file) => cardFor(file));
  cards.push(cardFor("00_总览通用规范.md", "official-doc"));
  for (const card of cards) {
    assert.ok(card.bytes.rules <= STYLE_CARD_BUDGET.rulesBytes, `${card.templateFile} 规则 ${card.bytes.rules}B 超预算`);
    assert.ok(card.bytes.examples <= STYLE_CARD_BUDGET.examplesBytes, `${card.templateFile} 范例 ${card.bytes.examples}B 超预算`);
    const rendered = renderStyleCardPrompt(card);
    assert.ok(Buffer.byteLength(rendered, "utf8") <= STYLE_CARD_BUDGET.totalBytes, `${card.templateFile} 整卡 ${Buffer.byteLength(rendered, "utf8")}B 超预算`);
    assert.ok(card.fields.examples.lines.length <= STYLE_CARD_BUDGET.maxExamples);
  }
});
test("渲染：范例优先、字段齐全、末尾自检", () => {
  const card = cardFor("01_年度工作报告模板.md");
  const text = renderStyleCardPrompt(card);
  assert.match(text, /^<style_card 文体="年度工作报告" 模板="01_年度工作报告模板\.md">/);
  assert.ok(text.indexOf("【范例") < text.indexOf("【语气与称谓】"), "范例应排在规则之前");
  assert.ok(text.includes("【写完逐条自检】"));
  assert.ok(text.trimEnd().endsWith("</style_card>"));
  for (const field of ["语气与称谓", "句式与语言组织", "标点与数字", "编号层级", "禁用清单"]) assert.ok(text.includes(`【${field}】`), `缺少 ${field}`);
});
test("模板读不到时回退为底座卡（不是空卡）", () => {
  clearStyleCardCache();
  const card = loadStyleCard({ template: { absPath: path.join(os.tmpdir(), "不存在的风格卡模板.md") }, sceneId: "" });
  assert.equal(card.label, "通用书面语");
  assert.equal(card.fields.tone.lines[0].source, "fallback");
  assert.ok(card.fields.forbidden.lines.length >= FORBIDDEN_BASE_LINES.length);
  assert.ok(card.fields.punctuation.lines.length >= 1, "底座标点应可用");
  assert.ok(card.fields.numbering.lines.length >= 1, "底座编号应可用");
  assert.equal(card.fields.examples.lines.length, 0);
});

console.log("\n▶ 抽取器（合成模板）");
test("标点/编号/常见错误/范例各归其位，表头与编辑注记不进卡", () => {
  const fields = extractStyleFields([
    "# 合成模板",
    "## 三、格式规范",
    "### 3.3 编号体系",
    "```",
    "章级：第一章 / 第二章 …",
    "节级：1.1 / 2.3 …",
    "```",
    "规则：",
    "1. 一层到底最多四层",
    "### 3.4 标点与数字",
    "| 项目 | 规范 |",
    "|---|---|",
    "| 全角标点 | 一律全角 |",
    "## 五、句式库（实测原文）",
    "```",
    "【结论】本项目是落实××战略的必然要求。",
    "```",
    "> 注：示例仅为句式示意。",
    "## 七、常见错误与规避",
    "| 错误 | 表现 | 规避 |",
    "|---|---|---|",
    "| 数据缺项 | 不给图斑数 | 四项缺一不可 |",
  ].join("\n"));
  assert.deepEqual(fields.numbering[0], "层级：第一章 → 1.1");
  assert.ok(fields.numbering.includes("一层到底最多四层"));
  assert.equal(fields.numbering.includes("规则："), false);
  assert.deepEqual(fields.punctuation, ["全角标点：一律全角"]);
  assert.deepEqual(fields.forbidden, ["避免「数据缺项」：四项缺一不可"]);
  assert.deepEqual(fields.examples, ["【结论】本项目是落实××战略的必然要求。"]);
});

console.log("\n▶ 缓存（mtime + size 签名）");
test("同一输入命中缓存；模板或 voice sample 变化后失效", () => {
  clearStyleCardCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "style-cache-"));
  try {
    const templateFile = path.join(dir, "05_线位论证预可模板.md");
    fs.writeFileSync(templateFile, "# 缓存测试\n\n## 七、常见错误与规避\n- 错误：只讲结论。规避：每条结论配数据\n", "utf8");
    const first = loadStyleCard({ template: { absPath: templateFile }, sceneId: "" });
    const second = loadStyleCard({ template: { absPath: templateFile }, sceneId: "" });
    assert.equal(first, second, "同一签名应命中同一份缓存");
    fs.appendFileSync(templateFile, "\n<!-- style-card:begin -->\ntone:\n- 语气：平实\n<!-- style-card:end -->\n", "utf8");
    const third = loadStyleCard({ template: { absPath: templateFile }, sceneId: "" });
    assert.notEqual(third, first, "模板变化后应重建");
    assert.equal(third.fields.tone.lines[0].source, "override");
    const workspace = path.join(dir, "ws");
    fs.mkdirSync(path.join(workspace, "memory"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "memory", "style-ws.md"), voiceText, "utf8");
    const withVoice = loadStyleCard({ template: { absPath: templateFile }, sceneId: "", workspace });
    assert.notEqual(withVoice, third, "voice sample 出现后应重建");
    assert.equal(withVoice.fields.tone.lines[0].source, "voice");
  } finally {
    clearStyleCardCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log("\n▶ 写前注入接线");
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "style-card-ws-"));
await testAsync("流水线 Writer 提示词带风格卡（单次与分章两条路径）", async () => {
  const prompts = [];
  const model = (sections) => async (prompt, { stage, chapterIndex } = {}) => {
    prompts.push({ stage, chapterIndex, prompt });
    if (stage === "planner") return JSON.stringify({ title: "测试", sections: Array.from({ length: sections }, (_, index) => ({ title: `第${index + 1}章` })) });
    if (stage === "writer") {
      if (chapterIndex) return JSON.stringify({ blocks: [{ type: "paragraph", text: `第${chapterIndex}章内容。` }] });
      return JSON.stringify({ sections: Array.from({ length: sections }, (_, index) => ({ title: `第${index + 1}章`, blocks: [{ type: "paragraph", text: `第${index + 1}章内容。` }] })) });
    }
    return "判定：pass";
  };
  const template = { absPath: path.join(TEMPLATE_DIR, "01_年度工作报告模板.md") };
  const single = await runEditorialPipeline({ format: "docx", goal: "年度工作报告", workspace: ws, template, runModelTask: model(3), modelReview: false });
  assert.equal(single.status, "completed");
  const chaptered = await runEditorialPipeline({ format: "docx", goal: "年度工作报告", workspace: ws, template, runModelTask: model(5), modelReview: false });
  assert.equal(chaptered.status, "completed");
  // 只断言首轮写作提示词（不含 revise 回环）；revise 提示词以「以下文档内容验收未通过」开头。
  const writerPrompts = prompts.filter((item) => item.stage === "writer" && !item.prompt.includes("验收未通过") && (item.prompt.includes("【大纲】") || item.prompt.includes("【本章标题】")));
  assert.equal(writerPrompts.length, 1 + 5, "单次 1 次 + 分章 5 次");
  for (const item of writerPrompts) {
    assert.ok(item.prompt.includes("<style_card"), "Writer 提示词应带风格卡");
    assert.ok(item.prompt.includes("年度工作报告"), "风格卡应标明文体");
    assert.ok(item.prompt.includes("【范例"), "风格卡应带范例");
  }
});
test("agent 每轮注入：只在写作路由的 Work 会话，且升级为 <template_contract>", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.ok(source.includes("if (isWritingRoute(plan?.route, entry.mode))"), "应按写作路由判定");
  assert.ok(source.includes("renderStyleCardPrompt(loadStyleCard("), "应保留旧 <style_card> 回退");
  assert.ok(source.includes("renderTemplateContract(resolved)"), "直通路径应注入 <template_contract>");
  assert.ok(source.includes("styleCard: styleCardText"), "应进入上下文段落");
});
try { fs.rmSync(ws, { recursive: true, force: true }); } catch {}

console.log(failed ? "\n风格卡测试：存在失败" : "\n风格卡测试：全部通过");
process.exit(failed ? 1 : 0);
