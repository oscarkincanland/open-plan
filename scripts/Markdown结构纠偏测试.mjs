#!/usr/bin/env node
/**
 * 结论 Markdown 结构纠偏测试（2026-11-09）
 *
 * 背景事故：模型把标题写成 `##结论`（井号后无空格），CommonMark 当普通段落渲染，
 * 用户看到字面量 `##结论` + 整篇层级塌掉；同期 h3 与正文同为 14px，只靠字重区分，
 * 分节读起来像"加粗段落"。
 *
 * 本测试覆盖：
 *   1. normalizeAtxHeadings：无空格标题补空格、代码块内不动、正常标题不动、超 6 级不动；
 *   2. 渲染接线：MarkdownBody 必须在解析前调用规范化；
 *   3. 标题排版：h1/h2 16px、h3 14px、层级间距递减（不能与段距同级）；
 *   4. 提示词：要求 `## 标题` 带空格、编号分节与标题对内容。
 *
 * 用法：node scripts/Markdown结构纠偏测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { normalizeAtxHeadings, numberTopLevelSections, toChineseNumber } = await import("../client/src/markdown规范化.js");

const md = fs.readFileSync(path.join(ROOT, "client/src/components/MarkdownBody.jsx"), "utf8");
const css = fs.readFileSync(path.join(ROOT, "client/src/styles.css"), "utf8");
const agent = fs.readFileSync(path.join(ROOT, "server/agent.mjs"), "utf8");
const chat = fs.readFileSync(path.join(ROOT, "client/src/components/ChatPanel.jsx"), "utf8");

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed = 1; console.error(`  ✗ ${name}: ${e.message}`); }
}

console.log("▶ 无空格标题纠偏");

test("行首 `##结论` / `###依据` 补空格", () => {
  assert.equal(normalizeAtxHeadings("##结论"), "## 结论");
  assert.equal(normalizeAtxHeadings("###依据"), "### 依据");
  assert.equal(normalizeAtxHeadings("正文\n##小结\n正文"), "正文\n## 小结\n正文");
});

test("正常标题、正文井号、超过 6 级不动", () => {
  assert.equal(normalizeAtxHeadings("## 结论"), "## 结论");
  assert.equal(normalizeAtxHeadings("C# 与 F#"), "C# 与 F#");
  assert.equal(normalizeAtxHeadings("#######七级"), "#######七级");
  assert.equal(normalizeAtxHeadings("行内 `##结论` 不动"), "行内 `##结论` 不动");
});

test("围栏代码块内保持原样（含 ``` 与 ~~~）", () => {
  const source = ["```bash", "##结论 这是代码", "```", "~~~", "##也不是标题", "~~~", "##真的标题"].join("\n");
  const out = normalizeAtxHeadings(source);
  assert.match(out, /##结论 这是代码/);
  assert.match(out, /##也不是标题/);
  assert.match(out, /## 真的标题/);
});

test("无井号文本原样返回（不引入改动）", () => {
  const text = "普通段落\n- 列表项\n1. 有序项";
  assert.equal(normalizeAtxHeadings(text), text);
});

console.log("▶ 渲染接线");

test("MarkdownBody 在解析前调用规范化（不是只在某条分支）", () => {
  // 2026-12-01（方案 2026-12-01-004）：import 增加了 stripDanglingOrdinals，
  // 断言改为「三个函数都在同一 import 里」，不再写死旧的两个函数列表。
  assert.match(md, /import \{[^}]*normalizeAtxHeadings[^}]*\} from "\.\.\/markdown规范化\.js";/);
  assert.match(md, /import \{[^}]*numberTopLevelSections[^}]*\} from "\.\.\/markdown规范化\.js";/);
  assert.match(md, /const normalized = normalizeAtxHeadings\(/, "渲染前必须先纠偏标题");
  assert.match(md, /const source = numberSections \? numberTopLevelSections\(normalized\) : normalized;/, "结论区在纠偏之后编号");
});

console.log("▶ 标题层级排版");

test("h1/h2 为 16px、h3 为 14px（规范 §4 三档字号）", () => {
  assert.match(css, /\.markdown-body h1 \{ font-size: 16px; \}/);
  assert.match(css, /\.markdown-body h2 \{ font-size: 16px; \}/);
  assert.match(css, /\.markdown-body h3, \.markdown-body h4, \.markdown-body h5, \.markdown-body h6 \{ font-size: 14px; \}/);
});

test("标题上间距按层级递减，且明显大于段距", () => {
  const start = css.indexOf(".markdown-body h1, .markdown-body h2");
  const block = css.slice(start, css.indexOf("}", start) + 1);
  assert.match(block, /margin: 20px 0 8px;/, "h1/h2 上间距 20px");
  assert.match(css, /\.markdown-body h3, \.markdown-body h4 \{ margin: 16px 0 4px; \}/, "h3/h4 上间距 16px、下间距 4px");
  assert.match(css, /\.markdown-body > :first-child \{ margin-top: 0; \}/, "首个标题不吃容器顶部留白");
});

console.log("▶ 二级标题自动编号（渲染层确定性兜底）");

test("两个以上无编号 h2 自动补「一、二、三」", () => {
  const source = ["## 结论", "正文", "## 依据", "正文", "## 风险", "正文"].join("\n");
  const out = numberTopLevelSections(source);
  assert.match(out, /^## 一、结论$/m);
  assert.match(out, /^## 二、依据$/m);
  assert.match(out, /^## 三、风险$/m);
});

test("单节、已自带编号、代码块内都不动", () => {
  assert.equal(numberTopLevelSections("## 只有一个"), "## 只有一个");
  const numbered = "## 一、结论\n## 二、依据";
  assert.equal(numberTopLevelSections(numbered), numbered);
  const arabic = "## 1. 结论\n## 2. 依据";
  assert.equal(numberTopLevelSections(arabic), arabic);
  const fenced = "```md\n## 代码里的标题\n## 第二个\n```\n## 真标题\n## 另一个";
  const out = numberTopLevelSections(fenced);
  assert.match(out, /## 代码里的标题/);
  assert.match(out, /^## 一、真标题$/m);
});

test("先纠偏无空格标题再编号（顺序不能反）", () => {
  const out = numberTopLevelSections(normalizeAtxHeadings("##结论\n正文\n##依据"));
  assert.match(out, /^## 一、结论$/m);
  assert.match(out, /^## 二、依据$/m);
});

test("h3 跟随所属 h2 编号（1.1 / 1.2 / 2.1）", () => {
  const source = [
    "## 现状", "### 背景", "正文", "### 目标", "正文",
    "## 方案", "### 技术路线", "正文",
  ].join("\n");
  const out = numberTopLevelSections(source);
  assert.match(out, /^## 一、现状$/m);
  assert.match(out, /^### 1\.1 背景$/m);
  assert.match(out, /^### 1\.2 目标$/m);
  assert.match(out, /^## 二、方案$/m);
  assert.match(out, /^### 2\.1 技术路线$/m);
});

test("h3 编号边界：单 h2 / 无父 h2 / 手写编号 / 围栏内", () => {
  // 只有一个 h2：整篇不编号（含其下 h3）
  const single = "## 只有\n### 子标题";
  assert.equal(numberTopLevelSections(single), single);
  // 没有父 h2 的 h3 不编号，但后续 h2 仍按序编号
  const orphan = ["### 前言", "## 甲", "## 乙"].join("\n");
  const orphanOut = numberTopLevelSections(orphan);
  assert.match(orphanOut, /^### 前言$/m);
  assert.match(orphanOut, /^## 一、甲$/m);
  assert.match(orphanOut, /^## 二、乙$/m);
  // 任一头已手写编号：整篇跳过，不叠加
  const manual = "## 甲\n### 1.1 背景\n## 乙";
  assert.equal(numberTopLevelSections(manual), manual);
  const manualH2 = "## 一、甲\n### 背景\n## 乙";
  assert.equal(numberTopLevelSections(manualH2), manualH2);
  // 围栏代码块内的 ### 不参与编号
  const fenced = ["```md", "### 代码里的标题", "```", "## 甲", "### 子", "## 乙"].join("\n");
  const fencedOut = numberTopLevelSections(fenced);
  assert.match(fencedOut, /### 代码里的标题/);
  assert.match(fencedOut, /^### 1\.1 子$/m);
});

test("中文序号转换覆盖 1/10/11/23", () => {
  assert.equal(toChineseNumber(1), "一");
  assert.equal(toChineseNumber(10), "十");
  assert.equal(toChineseNumber(11), "十一");
  assert.equal(toChineseNumber(23), "二十三");
});

test("只在结论区启用：SafeMarkdown 透传、最终答复/兜底总结开启，阶段小结不开启", () => {
  assert.match(chat, /function SafeMarkdown\(\{ text, onOpenFile, artifacts, numberSections = false,/);
  assert.match(chat, /<SafeMarkdown text=\{clampAnswer\(authoritativeFinalText\)\}[^>]*numberSections/);
  assert.match(chat, /<SafeMarkdown text=\{fallbackSummary\}[^>]*numberSections/);
  assert.doesNotMatch(chat, /<SafeMarkdown text=\{item\.text\}[^>]*numberSections/, "时间流阶段小结不编号");
  // 历史/已完成轮次的结论走 SummaryBlock（.sum-body），同样必须编号——
  // 这是用户实际看到的"结论"路径（2026-11-09 实机确认 finals=0 但 sum-body 有 h2）。
  const summaryBlock = fs.readFileSync(path.join(ROOT, "client/src/components/会话流/SummaryBlock.jsx"), "utf8");
  assert.match(summaryBlock, /<MarkdownBody onOpenFile=\{onOpenFile\} artifacts=\{artifacts\} numberSections cwd=\{cwd\}>/, "SummaryBlock 必须开启编号");
});

console.log("▶ 提示词约束");

test("要求标题带空格、编号分节、标题对内容", () => {
  assert.match(agent, /Markdown 硬约束/);
  assert.match(agent, /标题必须写成 `## 标题`（井号后有空格）/);
  assert.match(agent, /不会渲染成标题/);
  assert.match(agent, /编号分节/);
  assert.match(agent, /标题与内容对不上比没有标题更糟/);
});

// 2026-12-01（方案 2026-12-01-004 第 2 层）：行尾悬空编号剥离。
// 反例全部取自真实 336 轮终稿；实现若放宽到「句中/任意位置」会误删这些合法内容。
console.log("▶ 行尾悬空编号剥离");

const { stripDanglingOrdinals, closeUnterminatedMarkdown } = await import("../client/src/markdown规范化.js");

// 2026-12-08：结论区揭示期渲染半截 Markdown，需要补齐未闭合结构避免中途跳版。
console.log("▶ 半截 Markdown 结构补齐");

test("未闭合的粗体 / 行内代码 / 删除线被补齐", () => {
  assert.equal(closeUnterminatedMarkdown("**重点"), "**重点**");
  assert.equal(closeUnterminatedMarkdown("这是 `code"), "这是 `code`");
  assert.equal(closeUnterminatedMarkdown("~~旧~~新 ~~待"), "~~旧~~新 ~~待~~");
});

test("未闭合围栏补一个闭合标记", () => {
  assert.equal(closeUnterminatedMarkdown("```\ncode"), "```\ncode\n```");
  assert.equal(closeUnterminatedMarkdown("~~~\ncode"), "~~~\ncode\n~~~");
});

test("已完整的内容原样返回（不重复补标记）", () => {
  assert.equal(closeUnterminatedMarkdown("**重点**"), "**重点**");
  assert.equal(closeUnterminatedMarkdown("```\ncode\n```"), "```\ncode\n```");
  assert.equal(closeUnterminatedMarkdown("普通文字"), "普通文字");
  assert.equal(closeUnterminatedMarkdown(""), "");
});

test("代码块内的标记不参与统计（避免误补）", () => {
  // 围栏内的 ** 不应触发补齐
  assert.equal(closeUnterminatedMarkdown("```\n**未闭合\n```"), "```\n**未闭合\n```");
});

test("行尾孤立的（1）（2）（3）被剥离", () => {
  assert.equal(stripDanglingOrdinals("第一段内容。（1）"), "第一段内容。");
  assert.equal(
    stripDanglingOrdinals("A 结论。（1）\n\nB 依据。（2）\n\nC 风险。（3）"),
    "A 结论。\n\nB 依据。\n\nC 风险。",
  );
  assert.equal(stripDanglingOrdinals("正文 (1)"), "正文");
});

test("真实反例：表格行 / 文件名 / 编号体系 / 描述重号 / 引用，一律不动", () => {
  // 实测 run_7eee3bc6：表格单元格内的列表标号
  assert.equal(stripDanglingOrdinals("| （1）agent 进展 |"), "| （1）agent 进展 |");
  // 实测 run_6761c24a / run_e08135e8：文件名里的版本号
  assert.equal(stripDanglingOrdinals("修改完善稿 (1).docx 上直接操作"), "修改完善稿 (1).docx 上直接操作");
  assert.equal(stripDanglingOrdinals("汇报250415汇总(1).pptx"), "汇报250415汇总(1).pptx");
  // 实测 run_6da6fe3f：在讲解编号体系
  const numbering = "编号最多四层（第一章/一、→ 1.1/（一）→ 1.1.1/1、→（1））";
  assert.equal(stripDanglingOrdinals(numbering), numbering);
  // 实测 run_0697b168：在描述编号重复问题
  const dupes = "缺图2-15、表3-4=表3-1、（二）（二）重复、（3）（3）重复";
  assert.equal(stripDanglingOrdinals(dupes), dupes);
  // 引用型：详见第（2）条
  assert.equal(stripDanglingOrdinals("详见第（2）条"), "详见第（2）条");
});

test("句中编号、围栏代码块、剥完为空的独立编号行都不动", () => {
  assert.equal(stripDanglingOrdinals("这是（1）的情况说明"), "这是（1）的情况说明");
  assert.equal(stripDanglingOrdinals("```\ncode（1）\n```"), "```\ncode（1）\n```");
  assert.equal(stripDanglingOrdinals("（1）"), "（1）");
});

test("全文存在引用列表时整篇不剥", () => {
  const withFootnotes = "正文。（1）\n\n[1]: https://example.com";
  assert.equal(stripDanglingOrdinals(withFootnotes), withFootnotes);
});

test("渲染接线：MarkdownBody 必须在标题纠偏之前调用剥离", () => {
  const body = fs.readFileSync(path.join(ROOT, "client/src/components/MarkdownBody.jsx"), "utf8");
  assert.match(body, /stripDanglingOrdinals/, "MarkdownBody 应接入行尾编号剥离");
  const idxStrip = body.indexOf("stripDanglingOrdinals(children)");
  const idxNorm = body.indexOf("normalizeAtxHeadings(");
  assert.ok(idxStrip >= 0 && idxNorm > idxStrip, "剥离必须排在标题纠偏之前");
});

// 2026-12-01（方案 2026-12-01-004 第 2 层）：think 块清理。重点验证「未闭合不删」。
console.log("▶ 思考块清理");

const thinkCleaner = await import("../shared/文本清理.mjs");

test("成对 think 块被剔除（含跨行与 thinking 写法）", () => {
  assert.equal(thinkCleaner.stripThinkBlocks("正文A<think>思考</think>正文B").text, "正文A正文B");
  assert.equal(thinkCleaner.stripThinkBlocks("正文A\n<think>\n思考\n</think>\n正文B").text, "正文A\n正文B");
  assert.equal(thinkCleaner.stripThinkBlocks("A<thinking>x</thinking>B").text, "AB");
});

test("未闭合 think 块一律不删，只计数（防不可逆内容丢失）", () => {
  const src = "正文A\n<think>思考没结束\n正文B";
  const result = thinkCleaner.stripThinkBlocks(src);
  assert.equal(result.text, src, "未闭合时正文必须原样保留");
  assert.equal(result.unterminated, 1, "应报告未闭合数量");
  assert.equal(result.removed, 0, "不得计为已剔除");
});

test("围栏代码块内的 think 标签原样保留", () => {
  const src = "说明：\n```\n<think>示例标签</think>\n```\n正文";
  const result = thinkCleaner.stripThinkBlocks(src);
  assert.equal(result.text, src, "代码块内不得清理");
  assert.equal(result.removed, 0);
});

test("stripToolMarkup 接入 think 清理，但 hasToolMarkup 不得包含 think", () => {
  const cleaner = fs.readFileSync(path.join(ROOT, "client/src/工具标签清洗.js"), "utf8");
  assert.match(cleaner, /from "\.\.\/\.\.\/shared\/文本清理\.mjs"/, "应引用共享模块");
  assert.match(cleaner, /stripThinkBlocks\(source\)/, "stripToolMarkup 应调用共享清理");
  // hasToolMarkup 只用于「工具标签格式不正确」提示，混入 think 会造成误报。
  const start = cleaner.indexOf("export function hasToolMarkup");
  const hasBody = cleaner.slice(start, cleaner.indexOf("}", start));
  assert.doesNotMatch(hasBody, /think/i, "hasToolMarkup 不得包含 think 判定（会污染 UI 文案语义）");
});

test("think 正则全仓库只有一处定义（防双事实源）", () => {
  const files = [
    path.join(ROOT, "shared/文本清理.mjs"),
    path.join(ROOT, "client/src/工具标签清洗.js"),
    path.join(ROOT, "server/runs.mjs"),
  ];
  const defining = files.filter((file) => {
    const content = fs.readFileSync(file, "utf8");
    // 定义 = 出现字面量 `<think(?:ing)?` 正则体；引用方只写函数名。
    return /<think\(\?:ing\)\?/.test(content) || /THINK_BLOCK\s*=/.test(content);
  });
  assert.deepEqual(defining, [path.join(ROOT, "shared/文本清理.mjs")], "think 正则只允许在 shared/文本清理.mjs 定义");
});

if (failed) {
  console.error("\n✗ Markdown 结构纠偏存在失败项\n");
  process.exit(1);
}
console.log("\n✓ Markdown 结构纠偏全部通过\n");
