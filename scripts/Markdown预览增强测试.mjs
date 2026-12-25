#!/usr/bin/env node
/**
 * Markdown 预览增强测试（2026-11-06，020 计划 P1-3/P1-4）
 *
 * 项目没有 DOM 测试环境（无 jsdom/playwright），这里做源码/契约级断言：
 *   1. 代码块有语言标签 + 复制按钮（对齐 DSH 的代码条）；
 *   2. 图片可点击放大（灯箱），Esc/遮罩可关闭；
 *   3. 新增类名走设计令牌（不新增硬编码色值）；
 *   4. 既有能力不回归：行内产物文件条、本地文件链接仍走 onOpenFile。
 *
 * 用法：node scripts/Markdown预览增强测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveMarkdownImageSrc } from "../client/src/文件地址.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const md = fs.readFileSync(path.join(ROOT, "client/src/components/MarkdownBody.jsx"), "utf8");
const css = fs.readFileSync(path.join(ROOT, "client/src/styles.css"), "utf8");
const chat = fs.readFileSync(path.join(ROOT, "client/src/components/ChatPanel.jsx"), "utf8");
const clean = fs.readFileSync(path.join(ROOT, "client/src/工具标签清洗.js"), "utf8");
const prompt = fs.readFileSync(path.join(ROOT, "server/agent.mjs"), "utf8");
const proj = fs.readFileSync(path.join(ROOT, "client/src/会话流投影.js"), "utf8");

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed = 1; console.error(`  ✗ ${name}: ${e.message}`); }
}

console.log("▶ 代码块");

test("代码块有语言标签与复制按钮", () => {
  assert.match(md, /function MdCodeBlock/);
  assert.match(md, /className="md-code-lang"/);
  assert.match(md, /className="md-code-copy"/);
  assert.match(md, /navigator\.clipboard\.writeText/);
  assert.match(md, /language-\(\[\\w-\]\+\)/, "应从 className 解析语言");
});

test("复制失败有可读反馈，不静默", () => {
  assert.match(md, /复制失败/);
});

test("代码块保留内层 pre（换行与横向滚动语义）", () => {
  assert.match(md, /className="md-code-bar"[\s\S]{0,400}<pre>\{children\}<\/pre>/, "MdCodeBlock 必须用 pre 包裹代码，否则 code 退化为行内折行");
});

test("代码块高亮令牌配色完整（不回归为单色）", () => {
  const start = css.indexOf(".markdown-body pre code.hljs");
  const end = css.indexOf(".hljs-strong", start);
  assert.ok(start > 0 && end > start, "未找到 highlight.js 令牌样式块");
  const block = css.slice(start, end);
  for (const token of ["--code-comment", "--code-keyword", "--code-string", "--code-number", "--code-function", "--code-type", "--code-attr", "--code-tag"]) {
    assert.match(block, new RegExp(`var\\(${token}\\)`), `缺少 ${token} 映射`);
  }
  assert.match(block, /\.hljs-comment[^{]*\{[^}]*color:\s*var\(--code-comment\)/);
  assert.match(block, /\.hljs-keyword[^{]*\{[^}]*color:\s*var\(--code-keyword\)/);
  assert.match(block, /\.hljs-string[^{]*\{[^}]*color:\s*var\(--code-string\)/);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, "高亮配色不得写死 hex");
});

test("代码块内层 pre 负责横向滚动，不强制折行", () => {
  assert.match(css, /\.markdown-body pre \{[^}]*overflow-x: auto/);
  const start = css.indexOf(".md-code-wrap pre {");
  const end = css.indexOf(".md-code-wrap .md-code-bar", start);
  assert.ok(start > 0 && end > start, "未找到 .md-code-wrap pre 规则");
  const block = css.slice(start, end);
  assert.match(block, /background: transparent/);
  assert.doesNotMatch(block, /white-space:\s*(?:pre-wrap|pre-line)/, "内层 pre 不应改为折行");
});

console.log("▶ 图片灯箱");

test("图片渲染为可点击按钮并打开灯箱", () => {
  assert.match(md, /className="md-img-btn"/);
  assert.match(md, /setLightbox\(\{ src: shown, alt/);
  assert.match(md, /className="md-lightbox"/);
  assert.match(md, /aria-modal="true"/);
});

test("Esc 与遮罩可关闭灯箱", () => {
  assert.match(md, /event\.key === "Escape"/);
  assert.match(md, /onClick=\{\(\) => setLightbox\(null\)\}/);
});

console.log("▶ 令牌与既有能力");

test("新样式不引入硬编码色值", () => {
  const block = css.slice(css.indexOf(".md-img-btn"), css.indexOf(".md-code-copy:hover"));
  assert.ok(block.length > 200, "未找到新增样式块");
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, "新增样式不得写死 hex");
  assert.match(block, /var\(--border\)/);
});

test("行内产物文件条与本地文件链接仍走 onOpenFile（不回归）", () => {
  assert.match(md, /<ArtifactFileChip/);
  assert.match(md, /onOpenFile\?\.\(item\.path \|\| path\)/);
  assert.match(md, /#artifact:/);
});

console.log("▶ 结论口径与清洗接线");

test("所有模式结论口径一致（人话开场 + 五项必答 + 结构自由）", () => {
  assert.match(prompt, /1-2 句人话/);
  assert.match(prompt, /必答项/);
  assert.match(prompt, /结构自由/);
  assert.match(prompt, /纯执行轮次/);
  assert.doesNotMatch(prompt, /不要输出固定的 Markdown 分段模板/, "不得再禁止结构化输出");
});

test("终稿清洗接入渲染路径", () => {
  assert.match(clean, /export function stripAnswerPrefill/);
  assert.match(chat, /stripAnswerPrefill\(stripToolMarkup\(authoritativeFinalTextRaw\)\)/);
});

test("多段结论不再被整节删除", () => {
  assert.match(proj, /多段结论：只移除首段文本/);
  assert.match(proj, /paragraphs\.length <= 1/);
});

console.log("▶ 本轮改动卡（P2-1）");

test("结论旁渲染改动卡，diff 走右侧改动面板", () => {
  assert.match(chat, /import RunChangesCard from "\.\/会话流\/RunChangesCard\.jsx"/);
  assert.match(chat, /<RunChangesCard/);
  assert.match(chat, /onOpenChanges=\{onOpenRunChanges \? \(\) => onOpenRunChanges\(runSummary\?\.runId \|\| m\.runId\)/);
  assert.match(chat, /const runChanges = useMemo\(/, "改动数据应来自 Run 展示投影");
});

test("改动卡：过滤内部角色、最多 6 行、超出提示、类型中文标签", () => {
  const card = fs.readFileSync(path.join(ROOT, "client/src/components/会话流/RunChangesCard.jsx"), "utf8");
  assert.match(card, /item\?\.path/, "只展示有路径的改动");
  assert.match(card, /slice\(0, 6\)/);
  assert.match(card, /还有 \$\{hidden\} 个文件/);
  for (const label of ["新增", "删除", "重命名", "修改"]) assert.match(card, new RegExp(label));
  assert.match(css, /\.rc-card \{[^}]*?border: 1px solid var\(--border\)/);
  assert.match(css, /\.rc-status\.is-added \{ color: var\(--success\); \}/);
});

test("改动卡样式不引入硬编码色值", () => {
  const block = css.slice(css.indexOf(".rc-card"), css.indexOf(".rc-more") + 120);
  assert.ok(block.length > 200, "未找到改动卡样式块");
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/);
});

console.log("▶ 结论内嵌本地截图（2026-12-15 双重编码修复）");

test("中文相对路径只编码一次（不再出现 %25）", () => {
  const cwd = "D:\\青田公交数据 26.08";
  const raw = "回报/截图/界面截图测试_OD展板.png";
  const url = resolveMarkdownImageSrc(raw, cwd);
  assert.ok(url.startsWith("/api/doc/"), url);
  assert.ok(url.includes("%E5%9B%9E"), "中文应被编码一次");
  assert.ok(!url.includes("%25"), `不得双重编码：${url}`);
  assert.ok(url.includes("cwd=D%3A%5C%E9%9D%92%E7%94%B0%E5%85%AC%E4%BA%A4%E6%95%B0%E6%8D%AE+26.08"));
  // 模拟 mdast-util-to-hast 先 normalizeUri 过的中文（图片组件实际收到的 src）
  const preEncoded = "%E5%9B%9E%E6%8A%A5/%E6%88%AA%E5%9B%BE/%E7%95%8C%E9%9D%A2%E6%88%AA%E5%9B%BE%E6%B5%8B%E8%AF%95_OD%E5%B1%95%E6%9D%BF.png";
  assert.equal(resolveMarkdownImageSrc(preEncoded, cwd), url, "预编码输入应解一次后得到同一地址");
  const absolute = `${cwd}\\回报\\截图\\界面截图测试_OD展板.png`;
  assert.equal(resolveMarkdownImageSrc(absolute, cwd), url, "工作区绝对路径应归一为同一地址");
});

test("外链 / data URL 不变，缺 cwd 不改写", () => {
  assert.equal(resolveMarkdownImageSrc("https://example.com/a.png", "/ws"), "https://example.com/a.png");
  assert.equal(resolveMarkdownImageSrc("data:image/png;base64,AAAA", "/ws"), "data:image/png;base64,AAAA");
  assert.equal(resolveMarkdownImageSrc("回报/截图/x.png", ""), "回报/截图/x.png");
});

if (failed) {
  console.error("\n✗ Markdown 预览增强存在失败项\n");
  process.exit(1);
}
console.log("\n✓ Markdown 预览增强全部通过\n");
