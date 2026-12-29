/**
 * Editorial Pipeline（P2-A，方案 §5.2）——把"一次性生成文档"改造为
 * 每步产出中间产物、每步有检查的流水线：
 *
 *   Planner（目标+结构）    → 中间产物 outline.json
 *   Writer（正文）          → 中间产物 draft.md / slides.json
 *   Formatter（版式+文件）  → 中间产物 document.docx / deck.pptx（原生 OOXML 直写，§5.5）
 *   Evaluator（独立核查）   → 结论 pass / revise(→回 Writer+Formatter 一次) / fail
 *
 * 设计要点：
 *   - 编排是确定性代码（本模块），模型会话只承担 Planner/Writer/Evaluator 的内容生产（注入 runModelTask）；
 *   - Formatter 纯原生（文档引擎 buildDocxFromBlocks / buildPptxFromSlides），零外部二进制；
 *   - Evaluator 的确定性检查（文件可打开、结构完整、章节覆盖）由本模块直接执行，
 *     语义层面的覆盖核查交给注入的模型核验（可关）；
 *   - 每个阶段发独立事件（pipeline_stage_started/finished，已登记注册表并落盘），
 *     前端展示为可折叠阶段条。
 *
 * P0-3（2026-12）：安全暂存发布、多级标题保留、按章定点 Revise 与崩溃恢复。
 *   - 所有中间产物（outline.json / writer.ch-<N>.json / content.json / draft.md /
 *     candidate.<ext> / revise-report.json / *.raw.txt / journal.json）只作不可变运行快照，
 *     全部落在独占随机 runStageDir 下，绝不直接写入正式目标；
 *   - 只有整体验收 pass 且无缺章、无取消、无阻断才原子发布到正式目标；
 *   - 原子发布以唯一独占 link 为提交点，提交前任何失败/取消/异常旧目标逐字节不变。
 *
 * 本模块不 import Pi SDK，纯逻辑可单测。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import JSZip from "jszip";
import { buildDocxFromBlocks, buildPptxFromSlides, runNativeOfficeCommand, markdownToBlocks } from "./文档引擎.mjs";
import { assessClarification } from "./task.mjs";
import { selectScene, getScene } from "./office规范/场景选择.mjs";
import { matchTemplate } from "./office规范/模板匹配.mjs";
import { resolveTemplateProfile, renderTemplateContract, presetLabelOf } from "./office规范/模板契约.mjs";
import { selectCoverRecipe } from "./office规范/封面配方.mjs";
import { parseTemplateStructure, assertCoverage } from "./office规范/模板结构.mjs";
import { loadStyleCard, renderStyleCardPrompt } from "./office规范/风格卡.mjs";
import { runStyleLint, runStyleLintOnFile } from "./office规范/风格检查.mjs";
import { checkGenreEssentials } from "./office规范/文体要素.mjs";
import { runDocxQa } from "./office规范/验收规则.mjs";
import { collectOfficeCliIssues } from "./office规范/officecli检查.mjs";
import { patchMarkdownSections, patchPipelineContentSections } from "./office规范/局部改写.mjs";
import { checkChinaWgs84BoundsInText, verifyFactProvenance, decideHardBlock, isTrustedChinaWgs84Context } from "./office规范/事实核验.mjs";
import { RUNTIME_FLAGS } from "./运行开关.mjs";

export const PIPELINE_STAGES = Object.freeze(["planner", "writer", "formatter", "evaluator"]);

export const STAGE_LABELS = Object.freeze({
  planner: "规划结构",
  writer: "撰写正文",
  formatter: "排版生成",
  evaluator: "独立验收",
});

/** 单轮定点 revise 允许归章改写章节数上限（超出全部放 unmappedIssues，禁猜改前 N 章）。 */
export const MAX_REVISE_CHAPTERS = 5;
/** 单章修订失败后的重试次数（= 1：首试 + 重试各一次）。 */
const MAX_REVISE_RETRY = 1;
/** 单章防异常膨胀的字符数硬上限。 */
const MAX_SINGLE_CHAPTER_CHARS = 24000;
/** 修订稿合法块类型白名单。 */
const LEGAL_BLOCK_TYPES = new Set(["heading", "h1", "h2", "h3", "h4", "paragraph", "table", "list_item", "blockquote", "code_block"]);
/** 潜在密钥/令牌模式（sk- / Bearer 等）——诊断文本脱敏。 */
const SECRET_PATTERN_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]+)\b/g;

/** 安全文件名（与上传附件一致的字段清洗；不含扩展名）。 */
export function safePipelineName(goal, fallback = "流水线文档") {
  const base = String(goal || "").replace(/\.[a-z0-9]{2,5}$/i, "");
  const cleaned = base.replace(/[\\/:*?"<>|\r\n]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 60);
  return cleaned || fallback;
}

/** SHA-256（十六进制小写）。 */
export function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input ?? ""), "utf8").digest("hex");
}

/** 脱敏：剥离 sk- / Bearer 等潜在密钥模式。 */
export function stripSecrets(text) {
  return String(text ?? "").replace(SECRET_PATTERN_RE, "[已脱敏]");
}

/** 宽容 JSON 解析：剥掉 ```json 围栏 / 前后噪声，取第一个平衡的 JSON 对象。 */
export function parseLooseJson(text) {
  const source = String(text || "").trim();
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : source;
  const start = body.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < body.length; i += 1) {
    const ch = body[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (ch === '"') inString = !inString;
    if (inString) continue;
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(body.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

/**
 * 解析失败诊断：把模型原始返回落盘（截断 / 纯 Markdown / 非法 JSON 一眼可见），
 * 并在错误里带上长度与开头片段——此前只有一句"未返回可解析的 JSON"，无从定位。
 *
 * 落盘路径必须是**工作区相对路径**：只给 basename 时，模型会按提示去工作区根目录
 * 找文件而读不到（实测多产生一次 ENOENT 失败），排查成本反而更高。
 * P0-3：诊断开头片段与落盘路径均脱敏（剥离绝对路径前缀与 sk-/Bearer 密钥模式）。
 *
 * @returns {string} 可直接拼进错误文案的诊断串
 */
export function diagnoseUnparsable(raw, { intermediateDir, fileBase, stage, workspace }) {
  const text = stripSecrets(String(raw ?? ""));
  let saved = "";
  try {
    const file = path.join(intermediateDir, `${fileBase}.${stage}.raw.txt`);
    fs.writeFileSync(file, text, "utf8");
    const relative = workspace
      ? path.relative(path.resolve(workspace), file).replace(/\\/g, "/")
      : path.basename(file);
    saved = `，原始返回已落盘 ${relative}`;
  } catch {}
  const head = text.replace(/\s+/g, " ").slice(0, 160);
  return `原始返回 ${text.length} 字符${saved}；开头：${head || "（空）"}`;
}

/** Markdown blocks → PPT slides：标题分页、段落即要点、表格挂当前页。 */
function markdownBlocksToSlides(blocks, fallbackTitle = "汇报材料") {
  const slides = [];
  let current = null;
  const ensure = () => {
    if (!current) {
      current = { title: String(fallbackTitle || "概述").slice(0, 80), bullets: [] };
      slides.push(current);
    }
    return current;
  };
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type === "heading") {
      current = { title: String(block.text || "未命名").slice(0, 80), bullets: [] };
      slides.push(current);
    } else if (block?.type === "paragraph") {
      const text = String(block.text || "").trim();
      if (text) ensure().bullets.push(text);
    } else if (block?.type === "list_item") {
      // 消费纯文本 text（marker 已剥除），不丢列表内容。
      const text = String(block.text || "").trim();
      if (text) ensure().bullets.push(text);
    } else if (block?.type === "list" && Array.isArray(block.items)) {
      for (const item of block.items) {
        const text = String(item?.text || "").trim();
        if (text) ensure().bullets.push(text);
      }
    } else if (block?.type === "blockquote" || block?.type === "quote") {
      const text = String(block.text || "").trim();
      if (text) ensure().bullets.push(text);
    } else if (block?.type === "code_block") {
      // 统一消费纯文本 lines，保留行序与字面符号（含 #、**、< >）。
      const lines = Array.isArray(block.lines) && block.lines.length ? block.lines : String(block.text || "").split("\n");
      for (const line of lines) {
        const value = String(line ?? "");
        if (value.trim()) ensure().bullets.push(value);
      }
    } else if (block?.type === "table" && Array.isArray(block.rows) && block.rows.length) {
      const slide = ensure();
      if (!slide.table) slide.table = { headers: block.rows[0].map(String), rows: block.rows.slice(1) };
    }
  }
  return slides;
}

/**
 * 验收判定纯函数（供后端测试直接 import）：
 * - structural（产物坏了）→ fail
 * - reviseFailed（自动修订不可解析）→ revise（由调用方标记首稿未修订）
 * - 其余：确定性检查与 QA 都过 → pass，否则 revise
 * qaEnvironment 只影响 qaStatus 文案，不改变通过与否。
 */
export function decidePipelineVerdict({ deterministic = {}, qaPassed = true, qaEnvironment = false, reviseFailed = false } = {}) {
  if (deterministic.structural) return "fail";
  if (reviseFailed) return "revise";
  if (deterministic.ok && qaPassed) return "pass";
  return "revise";
}

/** 收尾性标题不算"缺失章节"（汇报完毕/谢谢/致谢等）。 */
export function shouldIgnoreHeading(title) {
  return /^(?:汇报完毕|谢谢|致谢|请批评指正|以上)/.test(String(title || "").trim());
}

/** 模型复核用的章节摘要：按内容 JSON 生成，避免只截取产物前 6000 字符。 */
export function buildReviewDigest(content, format = "docx") {
  if (format === "pptx") {
    const slides = Array.isArray(content?.slides) ? content.slides : [];
    return slides.slice(0, 30).map((slide, index) => {
      const bullets = Array.isArray(slide?.bullets) ? slide.bullets.slice(0, 6).map((b) => `- ${String(b).slice(0, 200)}`) : [];
      return `第${index + 1}页：${String(slide?.title || "")}\n${bullets.join("\n")}`;
    }).join("\n\n").slice(0, 8000);
  }
  const sections = Array.isArray(content?.sections) ? content.sections : [];
  return sections.slice(0, 30).map((section, index) => {
    const blocks = Array.isArray(section?.blocks) ? section.blocks : [];
    const lines = blocks
      .map((block) => String(block?.text || "").trim())
      .filter(Boolean)
      .slice(0, 6)
      .map((text) => `- ${text.slice(0, 200)}`);
    return `第${index + 1}章：${String(section?.title || "")}\n${lines.join("\n")}`;
  }).join("\n\n").slice(0, 8000);
}

/**
 * 把 Writer 产出的结构化内容（content.sections[].blocks[]）组装成 Formatter 的 blocks。
 * 保留多级标题（heading / h1–h4，含 level），禁止把子标题静默降级为普通段落（2026-12-16 Phase 0）。
 * 与 server/文档引擎.mjs 的 block 结构契约一致：heading 用 { type:"heading", text, level }，
 * h1–h4 直接映射 1–4 级；table 用 rows；其余文本回退为 paragraph。
 */
export function assembleContentBlocks(content) {
  const blocks = [];
  const sections = Array.isArray(content?.sections) ? content.sections : [];
  const passthroughKinds = new Set(["table", "list_item", "blockquote", "code_block", "list", "quote", "image", "caption", "note", "subtitle", "salutation", "signature"]);
  for (const section of sections) {
    if (section?.status === "missing") continue;
    blocks.push({ type: "heading", text: String(section?.title || "").trim(), level: 1 });
    for (const block of Array.isArray(section?.blocks) ? section.blocks : []) {
      const blockType = String(block?.type || "").toLowerCase();
      if (blockType === "table" && Array.isArray(block?.rows)) {
        blocks.push({ type: "table", rows: block.rows });
      } else if (blockType === "heading" || /^h[1-4]$/.test(blockType)) {
        const text = String(block?.text || "").trim();
        if (!text) continue;
        // Phase 1（NB-4）+ P0-3（D-03）：兼容字符串 "h2"/"H3"/"4"；显式非法值兜底 1；未传 level 时按编号推断。
        const hasExplicitLevel = block?.level !== undefined && block?.level !== null && block?.level !== "";
        const levelMatch = String(block?.level ?? "").match(/^h?([1-4])$/i);
        const level = blockType === "h1" ? 1
          : blockType === "h2" ? 2
            : blockType === "h3" ? 3
              : blockType === "h4" ? 4
                : levelMatch ? Number(levelMatch[1])
                  : hasExplicitLevel ? (Number(block?.level) || 1)
                    : blockToHeadingLevel(block);
        blocks.push({ type: "heading", text, level });
      } else if (passthroughKinds.has(blockType)) {
        blocks.push(block);
      } else if (String(block?.text || "").trim()) {
        blocks.push({ type: "paragraph", text: String(block.text) });
      }
    }
  }
  return blocks;
}

/**
 * 从本章实际生成的 blocks 提取首尾结论摘要与核心指标口径（NB-4）。
 * 供 writeChaptered 的 runningState 跨章衔接：首句 + 尾句作为结论摘要，
 * 含「总投资/里程/交通量」等关键词+数值的片段作为核心指标口径。
 */
export function summarizeChapterBlocks(title, blocks) {
  const texts = (Array.isArray(blocks) ? blocks : [])
    .filter((b) => String(b?.type || "").toLowerCase() === "paragraph" && String(b?.text || "").trim())
    .map((b) => String(b.text).trim());
  const head = texts[0] || "";
  const tail = texts.length > 1 ? texts[texts.length - 1] : "";
  const summary = `${String(title || "")}：${head}${tail && tail !== head ? `…${tail}` : ""}`.slice(0, 160);
  const joined = texts.join(" ");
  const metricPattern = /(?:总投资|投资额|投资|里程|交通量|客流量|客流|客运量|货运量|占地面积|占地|用地面积|人口|增长|速度|宽度|车道|日交通量|断面流量|分担率)[^\d]{0,6}\d+(?:\.\d+)?(?:%|亿|万|公里|千米|米|人次|辆|个|公顷|亩|pcu[^\s]*)?/g;
  const metrics = [...new Set((joined.match(metricPattern) || []).map((m) => m.trim()))].slice(0, 6);
  return { summary, metrics };
}

/**
 * Evaluator 的确定性检查（§5.2：内容覆盖、格式合规、文件可打开、结构完整）。
 * @returns {{ok: boolean, structural: boolean, checks: string[], issues: string[]}}
 *   structural=true 表示产物本身坏了（不可修复，直接 fail）；
 *   structural=false 且 ok=false 表示内容缺漏（可经 revise 回环补写）。
 */
export async function evaluateGeneratedFile(file, { format, outline }) {
  const checks = [];
  const issues = [];
  let structural = false;
  if (!fs.existsSync(file)) {
    return { ok: false, structural: true, checks: ["文件存在"], issues: ["产物文件不存在"] };
  }
  const stat = fs.statSync(file);
  checks.push(`文件存在（${stat.size} 字节）`);
  if (!stat.size) return { ok: false, structural: true, checks, issues: ["产物文件为空"] };
  // ZIP 可解析（OOXML 都是 zip 容器）——对应"文件可打开"
  try {
    const zip = await JSZip.loadAsync(await fs.promises.readFile(file));
    checks.push("ZIP 容器可解析");
    if (format === "docx") {
      const xml = await zip.file("word/document.xml")?.async("string");
      if (!xml) { issues.push("缺少 word/document.xml（非有效 docx）"); structural = true; }
      else checks.push("document.xml 存在");
    }
    if (format === "pptx") {
      const slides = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
      if (!slides.length) { issues.push("没有任何幻灯片（非有效 pptx）"); structural = true; }
      else checks.push(`幻灯片 ${slides.length} 页`);
    }
  } catch (error) {
    return { ok: false, structural: true, checks, issues: [`ZIP 解析失败：${String(error?.message || error).slice(0, 200)}`] };
  }
  // 用原生引擎读 stats（结构完整）
  const stats = await runNativeOfficeCommand(["view", file, "stats"], { cwd: path.dirname(file) });
  if (stats?.json) {
    checks.push(`stats 可读（${format === "docx" ? `${stats.json.paragraphs} 段` : `${stats.json.slides} 页`}）`);
    if (format === "docx" && Number(stats.json.words) <= 0) { issues.push("正文无文字内容"); structural = true; }
    if (format === "pptx" && Number(stats.json.textItems) <= 0) { issues.push("幻灯片无文本内容"); structural = true; }
  } else {
    issues.push("原生 stats 读取失败（结构可能异常）");
    structural = true;
  }
  // 结构覆盖：大纲标题应出现在产物文本里（内容缺漏 → 可 revise 回环补写）
  const view = await runNativeOfficeCommand(["view", file, format === "pptx" ? "text" : "outline"], { cwd: path.dirname(file) });
  const produced = String(view?.text || "");
  const headings = format === "pptx"
    ? (Array.isArray(outline?.slides) ? outline.slides : []).map((s) => String(s?.title || "")).filter(Boolean)
    : (Array.isArray(outline?.sections) ? outline.sections : []).map((s) => String(s?.title || s || "")).filter(Boolean);
  let covered = 0;
  for (const title of headings) {
    if (shouldIgnoreHeading(title)) { covered += 1; continue; }
    if (produced.includes(String(title).trim().slice(0, 40))) covered += 1;
    else issues.push(`大纲章节未覆盖：${String(title).slice(0, 60)}`);
  }
  if (headings.length) checks.push(`章节覆盖 ${covered}/${headings.length}`);
  return { ok: issues.length === 0, structural, checks, issues };
}

// ---------------------------------------------------------------------------
// P0-3 路径安全 / 目录隔离 / 定点 revise / 原子发布 辅助函数
// ---------------------------------------------------------------------------

/** 规范化路径键（Windows 大小写不敏感 → 统一小写），用于目录键的 SHA256。 */
function normalizePathKey(absPath) {
  const norm = path.normalize(path.resolve(absPath));
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

/** inner 是否位于 outer 之内（含相等）。 */
function pathWithin(inner, outer) {
  const rel = path.relative(normalizePathKey(outer), normalizePathKey(inner));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 向上找最近一个已存在的祖先目录（含自身）。 */
function findNearestExistingAncestor(p) {
  let cur = path.resolve(p);
  for (;;) {
    try { fs.lstatSync(cur); return cur; } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * 路径安全校验（D-05）：必须在任何 mkdirSync / 写盘之前执行。
 * 失败直接抛错，零磁盘创建。
 * @returns {{workspaceResolved, workspaceReal, deliverableResolved}}
 */
export function validateDeliverablePath(workspace, deliverablePath) {
  const workspaceResolved = path.resolve(workspace);
  const deliverableResolved = path.resolve(deliverablePath);
  let workspaceReal;
  try { workspaceReal = fs.realpathSync(workspaceResolved); }
  catch (error) { throw new Error(`工作区不存在：${workspaceResolved}`); }
  // 词法检查：必须在工作区内且不等于工作区根目录
  if (!pathWithin(deliverableResolved, workspaceResolved) || deliverableResolved === workspaceResolved) {
    throw new Error("输出路径超出当前工作区");
  }
  // 最近已存在祖先的真实路径必须位于 workspaceReal 内（拦截 symlink 逃逸）
  const existingAncestor = findNearestExistingAncestor(deliverableResolved);
  if (!existingAncestor) throw new Error("输出路径超出当前工作区");
  let ancestorReal;
  try { ancestorReal = fs.realpathSync(existingAncestor); }
  catch { throw new Error("输出路径超出当前工作区"); }
  if (!pathWithin(ancestorReal, workspaceReal)) {
    throw new Error("输出路径经符号链接逃逸当前工作区");
  }
  // 目标已存在：拒绝 symlink 与目录目标
  if (fs.existsSync(deliverableResolved)) {
    const lst = fs.lstatSync(deliverableResolved);
    if (lst.isSymbolicLink()) throw new Error("输出路径不能是符号链接");
    if (lst.isDirectory()) throw new Error("输出路径不能是目录");
  }
  return { workspaceResolved, workspaceReal, deliverableResolved };
}

/** 在 `.pipeline/<targetKey>` 下独占创建随机运行目录（随机 UUID + 独占 mkdir）。 */
function createRunStageDir(pipelineBase, targetKey, workspaceReal) {
  // `.pipeline`：不存在则建，存在则校验非 symlink 且真实路径位于 workspaceReal 内
  if (fs.existsSync(pipelineBase)) {
    const st = fs.lstatSync(pipelineBase);
    if (st.isSymbolicLink()) throw new Error(".pipeline 不能是符号链接");
    if (!st.isDirectory()) throw new Error(".pipeline 不是目录");
  } else {
    fs.mkdirSync(pipelineBase, { recursive: true });
  }
  if (!pathWithin(fs.realpathSync(pipelineBase), workspaceReal)) {
    throw new Error(".pipeline 经符号链接逃逸当前工作区");
  }
  const keyDir = path.join(pipelineBase, targetKey);
  if (!fs.existsSync(keyDir)) fs.mkdirSync(keyDir, { recursive: true });
  if (!pathWithin(fs.realpathSync(keyDir), workspaceReal)) {
    throw new Error("运行目录经符号链接逃逸当前工作区");
  }
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const nonce = crypto.randomUUID();
    const runDir = path.join(keyDir, nonce);
    try {
      fs.mkdirSync(runDir); // 独占创建：冲突（EEXIST）则换 nonce 重试
      return runDir;
    } catch (error) {
      if (error?.code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error("无法创建独占运行目录");
}

/** 读取文件 SHA-256（不存在返回 null）。 */
function readHashOrNull(p) {
  try { return sha256Hex(fs.readFileSync(p)); } catch { return null; }
}

/**
 * P0-4：解析并校验 sourcePath 为工作区内可定位原稿文件（拒绝越界/目录/符号链接逃逸/不存在）。
 * 返回解析后的绝对路径（不存在任何磁盘写入）。
 */
function resolveSourceFile(workspaceResolved, workspaceReal, sourcePath) {
  const src = String(sourcePath ?? "");
  const sourceResolved = path.isAbsolute(src) ? path.resolve(src) : path.resolve(workspaceResolved, src);
  if (!pathWithin(sourceResolved, workspaceResolved)) {
    throw new Error("SOURCE_PATH_OUT_OF_WORKSPACE：sourcePath 越界");
  }
  const ancestor = findNearestExistingAncestor(sourceResolved);
  if (!ancestor) throw new Error("SOURCE_PATH_OUT_OF_WORKSPACE：sourcePath 无有效祖先");
  let ancestorReal;
  try { ancestorReal = fs.realpathSync(ancestor); } catch { throw new Error("SOURCE_PATH_OUT_OF_WORKSPACE：sourcePath 无法解析"); }
  if (!pathWithin(ancestorReal, workspaceReal)) throw new Error("SOURCE_PATH_SYMLINK_ESCAPE：sourcePath 经符号链接逃逸");
  if (!fs.existsSync(sourceResolved)) throw new Error("SOURCE_NOT_FOUND：sourcePath 不存在");
  const lst = fs.lstatSync(sourceResolved);
  if (lst.isSymbolicLink()) throw new Error("SOURCE_PATH_IS_SYMLINK：sourcePath 不能是符号链接");
  if (lst.isDirectory()) throw new Error("SOURCE_PATH_IS_DIRECTORY：sourcePath 不能是目录");
  return sourceResolved;
}

/**
 * P0-4：交付前独立重读来源与目标，检测运行期外部改稿/删除/新建。
 * @returns {{code:string,message:string}|null} 冲突时返回，无冲突返回 null
 */
function reverifyPatchState({ patchRequest, patchSourcePath, deliverableResolved }) {
  if (patchSourcePath) {
    const curSourceHash = readHashOrNull(patchSourcePath); // null = 已删除
    if (curSourceHash !== patchRequest.sourceHash) {
      return { code: "SOURCE_CHANGED", message: "原稿文件在运行中被外部修改/删除，已中止交付" };
    }
  }
  const curTargetHash = readHashOrNull(deliverableResolved);
  if (patchRequest.expectedTargetHash === "ABSENT") {
    if (curTargetHash !== null) return { code: "TARGET_APPEARED", message: "目标文件在运行中被外部创建，已中止交付" };
  } else if (curTargetHash !== patchRequest.expectedTargetHash) {
    return { code: "STALE_TARGET_HASH", message: "目标文件在运行中被外部修改，已中止交付" };
  }
  return null;
}

/** 独占写入临时文件（O_CREAT|O_EXCL），写完 fsync。 */
function writeFileExclusive(p, data) {
  const fd = fs.openSync(p, "wx");
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** 章内块字符总量（表格按全部单元格文本、代码块按行文本）。 */
function chapterCharCount(blocks) {
  return (blocks || []).reduce((sum, b) => {
    const kind = String(b?.type || "").toLowerCase();
    if (kind === "table" && Array.isArray(b.rows)) {
      return sum + b.rows.flat().map(String).join("").length;
    }
    if (kind === "code_block") {
      const lines = Array.isArray(b.lines) ? b.lines : String(b.text || "").split("\n");
      return sum + lines.map(String).join("\n").length;
    }
    return sum + String(b?.text || "").length;
  }, 0);
}

/** 块是否有内容（表格看行、代码块看行、其余看 text）。 */
function blockHasContent(block) {
  const kind = String(block?.type || "").toLowerCase();
  if (kind === "table") return Array.isArray(block?.rows) && block.rows.length > 0;
  if (kind === "code_block") {
    return (Array.isArray(block?.lines) && block.lines.some((l) => String(l ?? "").trim().length > 0))
      || String(block?.text || "").trim().length > 0;
  }
  return String(block?.text || "").trim().length > 0;
}

/**
 * 单章修订稿校验（任一不符拒收）：
 * 1) blocks 为非空数组；2) 每块 type 合法且非空；3) 防丢表；4) 防异常膨胀。
 * @param {Array} blocks 修订稿 blocks
 * @param {Array} originalBlocks 原章 blocks
 * @param {{allowTableRemoval?: boolean}} [opts] 本章问题是否显式要求删除表格
 */
export function validateRevisedChapter(blocks, originalBlocks, { allowTableRemoval = false } = {}) {
  if (!Array.isArray(blocks) || blocks.length === 0) return { ok: false, reason: "blocks 为空或非数组" };
  for (const block of blocks) {
    const kind = String(block?.type || "").toLowerCase();
    if (!LEGAL_BLOCK_TYPES.has(kind)) return { ok: false, reason: `非法块类型：${kind}` };
    if (!blockHasContent(block)) return { ok: false, reason: `块 ${kind} 内容为空` };
  }
  if (!allowTableRemoval) {
    const origTables = (originalBlocks || []).filter((b) => String(b?.type || "").toLowerCase() === "table").length;
    const newTables = blocks.filter((b) => String(b?.type || "").toLowerCase() === "table").length;
    if (origTables > 0 && newTables < origTables) return { ok: false, reason: "修订稿丢失原表格" };
  }
  const origChars = chapterCharCount(originalBlocks || []);
  const newChars = chapterCharCount(blocks);
  if (newChars > Math.max(MAX_SINGLE_CHAPTER_CHARS, origChars * 2.5)) {
    return { ok: false, reason: "修订稿异常膨胀" };
  }
  return { ok: true };
}

/** 多级标题层级推断（显式 level 钳制 2..4；否则按编号前缀）。 */
export function inferHeadingLevel(text, explicitLevel) {
  if (explicitLevel != null && explicitLevel !== "") {
    const n = Number(explicitLevel);
    if (Number.isFinite(n)) return Math.max(2, Math.min(4, Math.round(n)));
  }
  const t = String(text || "").trim();
  if (/^\d+(?:\.\d+){3,}/.test(t)) return 4;                       // 1.1.1.1
  if (/^\d+\.\d+\.\d+/.test(t) || /^（\d+）/.test(t)) return 3;      // 1.1.1 / （1）
  if (/^\d+\.\d+/.test(t) || /^（[一二三四五六七八九十百]+）/.test(t)) return 2; // 1.1 / （一）
  return 2;
}

/** heading / h2 / h3 / h4 → 规范化层级（2..4）。 */
function blockToHeadingLevel(block) {
  const type = String(block?.type || "").toLowerCase();
  if (type === "h2") return 2;
  if (type === "h3") return 3;
  if (type === "h4") return 4;
  return inferHeadingLevel(block?.text, block?.level);
}

/** 章节原文片段是否唯一命中该 issue（用于按原文归章）。 */
function sectionContainsSnippet(issue, section) {
  const blocks = Array.isArray(section?.blocks) ? section.blocks : [];
  for (const block of blocks) {
    const text = String(block?.text || "").trim();
    if (text.length >= 6 && text.length <= 80 && String(issue).includes(text)) return true;
  }
  return false;
}

/** 单个 issue → 命中章节数组（0 = 无归属，>1 = 重复/歧义）。 */
function matchIssueToSections(issue, sectionList) {
  const text = String(issue);
  // 1) 稳定 sectionId（ch-N）
  const idMatch = text.match(/\bch-(\d+)\b/i);
  if (idMatch) {
    const hits = sectionList.filter((s) => s.sectionId === `ch-${idMatch[1]}`);
    if (hits.length === 1) return hits;
    if (hits.length > 1) return [];
  }
  // 2) 大纲精确标题
  const titleHits = [];
  for (const sec of sectionList) {
    const t = String(sec?.title || "").trim();
    if (t && text.includes(t)) titleHits.push(sec);
  }
  if (titleHits.length === 1) return titleHits;
  if (titleHits.length > 1) return [];
  // 3) 全部章节中唯一命中的原文片段
  const snippetHits = [];
  for (const sec of sectionList) {
    if (sectionContainsSnippet(text, sec)) snippetHits.push(sec);
  }
  if (snippetHits.length === 1) return snippetHits;
  return [];
}

/**
 * 问题归章定位（D-04）：仅按稳定 sectionId、大纲精确标题匹配、或全部章节中唯一命中的
 * 原文片段归章；跨多章重复命中、无原文归属、或命中章数超过单轮上限（MAX_REVISE_CHAPTERS）
 * 一律放 unmappedIssues，严禁猜改前 N 章。
 * @returns {{targetChapters: Array<{sectionId, issues: string[]}>, unmappedIssues: string[]}}
 */
export function mapIssuesToChapters(issues, sections) {
  const issueList = Array.isArray(issues) ? issues.map(String) : [];
  const sectionList = Array.isArray(sections) ? sections : [];
  const chapterIssues = new Map();
  const unmappedIssues = [];
  for (const issue of issueList) {
    const matched = matchIssueToSections(issue, sectionList);
    if (matched.length !== 1) { unmappedIssues.push(issue); continue; }
    const id = matched[0].sectionId;
    if (!chapterIssues.has(id)) chapterIssues.set(id, []);
    chapterIssues.get(id).push(issue);
  }
  if (chapterIssues.size > MAX_REVISE_CHAPTERS) {
    return { targetChapters: [], unmappedIssues: issueList, budgetExceeded: true };
  }
  const targetChapters = [...chapterIssues.entries()].map(([sectionId, list]) => {
    const sec = sectionList.find((s) => s.sectionId === sectionId) || { sectionId };
    return { ...sec, issues: list };
  });
  return { targetChapters, unmappedIssues, budgetExceeded: false };
}

/** 章节 blocks → 纯文本（用于逐章确定性 lint 归章）。 */
function chapterTextFromBlocks(blocks) {
  return (blocks || []).map((block) => {
    const kind = String(block?.type || "").toLowerCase();
    if (kind === "table" && Array.isArray(block.rows)) {
      return block.rows.map((row) => (Array.isArray(row) ? row : [row]).map(String).join("\t")).join("\n");
    }
    if (kind === "code_block") {
      return (Array.isArray(block.lines) ? block.lines : String(block.text || "").split("\n")).map(String).join("\n");
    }
    return String(block?.text || "");
  }).filter((t) => String(t).trim()).join("\n");
}

/**
 * 兜底归章（D-04 补充）：style-lint / QA / officecli 等带 `[rule]` 前缀的问题，其 docx
 * context 在短文档下常是整篇文本，无法按标题/片段唯一归章。此时逐章重跑确定性 lint，
 * 找到「唯一产生该规则」的章节归章（零模型调用）；仍无法唯一归章则保留 unmapped，绝不猜改。
 */
function attributeIssuesByLint(issues, sections, lintOptions) {
  const attributed = new Map(); // sectionId -> issue[]
  const stillUnmapped = [];
  for (const issue of issues) {
    const m = String(issue).match(/^\[([a-z_][a-z0-9_]*)\]/);
    if (!m) { stillUnmapped.push(issue); continue; }
    const ruleId = m[1];
    const hits = [];
    for (const sec of sections) {
      if (sec.status === "missing") continue;
      try {
        const lint = runStyleLint(chapterTextFromBlocks(sec.blocks), lintOptions);
        if ((lint?.issues || []).some((i) => i.rule === ruleId)) hits.push(sec);
      } catch { /* 该章 lint 失败则跳过 */ }
    }
    if (hits.length === 1) {
      const id = hits[0].sectionId;
      if (!attributed.has(id)) attributed.set(id, []);
      attributed.get(id).push(issue);
    } else {
      stillUnmapped.push(issue);
    }
  }
  return { attributed, stillUnmapped };
}

/** Writer 章节返回兼容两种形状：{"blocks":[…]} 或 {"sections":[{"blocks":[…]}]}。 */
function normalizeChapterBlocks(parsed) {
  if (Array.isArray(parsed?.blocks)) return parsed.blocks;
  if (Array.isArray(parsed?.sections?.[0]?.blocks)) return parsed.sections[0].blocks;
  return [];
}

/** 单次写入 → 稳定章节槽位（按大纲索引，缺章不压缩索引）。 */
function buildStableSections(outlineSections, writtenSections = []) {
  return (outlineSections || []).map((os, index) => {
    const osTitle = String(os?.title || "").trim();
    const byTitle = osTitle
      ? (writtenSections || []).find((s) => String(s?.title || "").trim() === osTitle)
      : null;
    const written = byTitle || (writtenSections || [])[index];
    const blocks = Array.isArray(written?.blocks) ? written.blocks : [];
    return {
      sectionId: `ch-${index + 1}`,
      outlineIndex: index,
      title: String(os?.title || written?.title || ""),
      status: blocks.length > 0 ? "ok" : "missing",
      blocks,
    };
  });
}

/**
 * 原子发布（复审④ + 验收阻断 1/2）：
 * - 入口时正式目标已存在（无可验证外部排他保证）→ 禁止原位覆盖，返回 committed:false（只留独立候选）；
 * - 入口时正式目标不存在 → 仅独占不覆盖发布：完整写同目录临时文件并核验哈希、最后查取消信号与目标仍不存在，
 *   以 fs.linkSync(temp, target)（原子 no-clobber，EEXIST 即冲突）为唯一提交点；禁止任何普通 rename/降级覆盖。
 * 提交前任一失败/取消/异常（含外部/并发新建）目标保持不变；提交成功后取消/异常不反向覆盖新件。
 */
function publishCandidate({ candidatePath, deliverablePath, runStageDir, pipelineId, deliverableRelative, signal, entryTarget }) {
  // 入口已存在 → 不覆盖（只产独立候选，由调用方标记 published:false / draft）
  if (entryTarget.exists) {
    return { committed: false, reason: "entry-existing-target" };
  }
  const candidateBuf = fs.readFileSync(candidatePath);
  const candidateHash = sha256Hex(candidateBuf);
  const oldHash = null; // 入口时目标不存在
  const nonce = crypto.randomUUID();
  // 临时名与正式目标名解耦，避免合法长中文文件名拼接 UUID 后超过单路径分量限制。
  const tempFile = path.join(path.dirname(deliverablePath), `.oaw-publish-${nonce}.tmp`);
  const journalPath = path.join(runStageDir, "journal.json");
  const writeJournal = (phase) => {
    fs.writeFileSync(journalPath, JSON.stringify({
      pipelineId,
      phase,
      deliverablePath,
      deliverableRelative,
      oldHash,
      candidateHash,
      candidateFile: path.basename(candidatePath),
      tempFile: path.basename(tempFile),
      timestamp: Date.now(),
    }, null, 2), "utf8");
  };
  // 预写运行记录（提交前），用于重启核对
  writeJournal("pre-commit");
  try {
    // 同目录独占临时文件写入并核验哈希
    writeFileExclusive(tempFile, candidateBuf);
    if (sha256Hex(fs.readFileSync(tempFile)) !== candidateHash) {
      throw new Error("临时文件哈希核验失败，中止发布");
    }
    // 最后一次检查：取消信号 + 目标仍不存在（原子独占 link 兜底）
    if (signal?.aborted) throw new Error("流水线已取消");
    if (fs.existsSync(deliverablePath)) {
      throw new Error("目标文件在提交前被外部创建，已中止覆盖");
    }
    // 提交点：独占 link（原子 no-clobber；EEXIST → 冲突，保留现有文件）
    try {
      fs.linkSync(tempFile, deliverablePath);
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw new Error("目标文件被外部或并发创建，已保留现有文件");
      }
      throw error;
    }
    fs.unlinkSync(tempFile);
    writeJournal("committed");
    return { committed: true, oldHash, candidateHash };
  } catch (error) {
    try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch {}
    throw error;
  }
}

/**
 * 重启/残留目录恢复：凭预写运行记录（journal.json）及旧/新哈希核对。
 * - 目标当前哈希 === 新件哈希 → 提交已生效（含 link 后、journal committed 前崩溃）；
 * - 目标当前哈希 === 旧件哈希（或同为 absent）→ 提交未发生，保留目标、清理临时文件；
 * - 第三种哈希 → 冲突，保留现场不覆盖。
 */
export function recoverResidualRuns(pipelineBase, targetKey, workspaceReal) {
  const keyDir = path.join(pipelineBase, targetKey);
  const results = [];
  if (!fs.existsSync(keyDir)) return results;
  for (const name of fs.readdirSync(keyDir)) {
    const runDir = path.join(keyDir, name);
    if (!fs.statSync(runDir).isDirectory()) continue;
    const journalPath = path.join(runDir, "journal.json");
    if (!fs.existsSync(journalPath)) continue;
    try {
      const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
      results.push(reconcileRun(runDir, journal, workspaceReal));
    } catch (error) {
      results.push({ runDir, status: "journal_unreadable", error: String(error?.message || error) });
    }
  }
  return results;
}

function reconcileRun(runDir, journal, workspaceReal) {
  const deliverablePath = journal.deliverablePath;
  if (!deliverablePath || !pathWithin(deliverablePath, workspaceReal)) {
    return { runDir, status: "invalid_journal", error: "journal 目标路径非法或越界" };
  }
  const currentHash = readHashOrNull(deliverablePath);
  const oldHash = journal.oldHash ?? null;
  const candidateHash = journal.candidateHash;
  if (currentHash === candidateHash) {
    // 新件已就位（提交成功，或 link 后 journal 未及补记 committed）
    if (journal.phase !== "committed") {
      try {
        fs.writeFileSync(path.join(runDir, "journal.json"), JSON.stringify({ ...journal, phase: "committed" }, null, 2), "utf8");
      } catch {}
    }
    return { runDir, status: "committed", deliverablePath };
  }
  if (currentHash === oldHash) {
    // 提交未发生：保留目标，清理临时文件
    if (journal.tempFile) {
      const tmp = path.join(path.dirname(deliverablePath), journal.tempFile);
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    }
    return { runDir, status: "abandoned", deliverablePath };
  }
  // 第三种哈希：冲突，保留现场不覆盖
  return { runDir, status: "conflict", deliverablePath, currentHash, oldHash, candidateHash };
}

/**
 * 运行 Editorial Pipeline。
 *
 * @param {object} input
 * @param {"docx"|"pptx"} input.format 产物格式
 * @param {string} input.goal 用户目标
 * @param {string} input.workspace 输出工作区（绝对路径）
 * @param {string} [input.outputPath] 工作区相对输出路径（缺省按目标命名）
 * @param {string} [input.requirements] 额外要求（字数/受众/风格等）
 * @param {(type:string, data:object) => void} input.emit 事件发出
 * @param {(prompt: string, ctx: {stage: string}) => Promise<string>} input.runModelTask
 *        模型内容生产器（Planner/Writer/Evaluator 复核；调用方接 worker 子代理或主会话）
 * @param {boolean} [input.modelReview=true] Evaluator 是否做模型语义复核
 * @param {boolean} [input.autoClarify=false] 生成前是否执行澄清闸门（缺 ≥2 项时返回 needs_clarification）
 * @param {string[]} [input.clarificationAnswers] 已获得的澄清答案（有值则跳过闸门）
 * @param {string} [input.scene] 场景 ID（缺省自动选择）
 * @param {object} [input.template] 模板信息（matchTemplate 的返回值）
 * @param {object} [input.profile] 已解析的 ResolvedTemplateProfile（缺省按 template/text 自行 resolveTemplateProfile）
 * @param {object} [input.style] 版式覆盖（bodyPt/line/firstLine/font）
 * @param {object} [input.cover] 封面配置（title/subtitle/metaLines/docType）
 * @param {boolean} [input.toc] 是否插入目录
 * @param {boolean} [input.pageNumbers] 是否设置正文页码
 * @param {boolean} [input.qa=false] 是否执行规则闸门
 * @param {number} [input.styleRewriteAttempt=0] 本 Run 内因风格 lint A 类 error 已要求主会话重写的次数
 * @param {string[]} [input.styleLintExempt=[]] 显式豁免的风格 lint 规则 id
 * @param {string} [input.styleLintExemptReason] 豁免理由
 * @param {object|null} [input.sectionPatchRequest=null] P0-4 局部改写请求（内部扩展参数，默认关闭）
 * @param {Array|null} [input.referenceFacts=null] P0-4 结构化参考事实（内部扩展参数）
 * @param {string} [input.sourceMaterialText=""] P0-4 素材原文（用于演示数据闸门）
 * @param {boolean} [input.strictFactCheck=false] P0-4 严格事实核验（默认关闭）
 * @param {object|null} [input.projectContext=null] P0-4 项目上下文（不得默认 china）
 * @param {AbortSignal} [input.signal]
 * @returns {Promise<object>}
 */
export async function runEditorialPipeline({
  format = "docx",
  goal = "",
  workspace,
  outputPath = null,
  requirements = "",
  emit = () => {},
  runModelTask,
  modelReview = true,
  autoClarify = false,
  clarificationAnswers = [],
  scene = "",
  template = null,
  profile = null,
  style = null,
  cover = null,
  toc = false,
  pageNumbers = false,
  qa = false,
  sourceMarkdown = "",
  styleRewriteAttempt = 0,
  styleLintExempt = [],
  styleLintExemptReason = "",
  sectionPatchRequest = null,
  referenceFacts = null,
  sourceMaterialText = "",
  strictFactCheck = false,
  projectContext = null,
  signal = null,
}) {
  const normalizedFormat = format === "pptx" ? "pptx" : "docx";
  const pipelineId = `pipeline_${Date.now().toString(36)}`;
  const oneShot = Boolean(RUNTIME_FLAGS.writingOneShot);
  const effectiveAutoClarify = autoClarify && !oneShot;
  const fileBase = safePipelineName(outputPath ? path.basename(outputPath, path.extname(outputPath)) : goal);
  const deliverableRelative = outputPath || `${fileBase}.${normalizedFormat}`;
  const deliverablePath = path.resolve(workspace, deliverableRelative);

  // ---- 路径安全校验（D-05）：必须在任何 mkdirSync 之前，失败零磁盘创建 ----
  const { workspaceResolved, workspaceReal, deliverableResolved } = validateDeliverablePath(workspace, deliverablePath);

  // ---- 入口固定正式目标状态（阻断 2）：在任何模型/异步工作前采集存在性 + 当前 sha256 ----
  const entryTarget = fs.existsSync(deliverableResolved)
    ? { exists: true, hash: readHashOrNull(deliverableResolved) }
    : { exists: false, hash: null };

  // ---- P0-4 局部改写：sourceHash / expectedTargetHash 独立校验（零模型调用、零覆盖）----
  const patchRequest = sectionPatchRequest || null;
  const patchDirect = Boolean(patchRequest);
  let patchResult = null;       // 补丁结果（{ sourceType, content(string), newHash, changedSections, untouchedByteExact }）
  let patchedMarkdown = null;   // sourceType === "markdown" 时：补丁后的 Markdown 原文
  let patchedContentJson = null; // sourceType === "content_json" 时：补丁后解析出的内容对象
  let patchSourcePath = null;   // sourceType 使用 sourcePath 时：解析后的原稿绝对路径（用于交付前重读来源）
  if (patchRequest) {
    if (!["markdown", "content_json"].includes(patchRequest.sourceType)) {
      throw new Error(`PATCH_INVALID：sourceType 必须为 markdown 或 content_json（实际 ${patchRequest.sourceType}）`);
    }
    // sourceContent（不可变原始字符串快照）与 sourcePath（工作区内可定位原稿文件）二选一，可定位必填
    const hasContent = patchRequest.sourceContent != null;
    const hasPath = patchRequest.sourcePath != null;
    if (hasContent && hasPath) {
      throw new Error("PATCH_INVALID：sourceContent 与 sourcePath 二选一，不可同时提供");
    }
    if (!hasContent && !hasPath) {
      throw new Error("PATCH_INVALID：必须提供 sourceContent 或 sourcePath（可定位原稿）");
    }
    if (typeof patchRequest.sourceHash !== "string" || !patchRequest.sourceHash) {
      throw new Error("PATCH_INVALID：sourceHash 必填（sha256(sourceContent/sourcePath 原文））");
    }
    if (patchRequest.expectedTargetHash !== "ABSENT" && typeof patchRequest.expectedTargetHash !== "string") {
      throw new Error("PATCH_INVALID：expectedTargetHash 必填为 sha256 或 \"ABSENT\"");
    }
    // 来源解析：sourceContent 不可变快照，或 sourcePath 入口读取原始字节（并校验 sha256）
    let sourceContent;
    if (hasPath) {
      patchSourcePath = resolveSourceFile(workspaceResolved, workspaceReal, patchRequest.sourcePath);
      sourceContent = fs.readFileSync(patchSourcePath, "utf8");
    } else {
      sourceContent = patchRequest.sourceContent;
      if (typeof sourceContent !== "string") throw new Error("PATCH_INVALID：sourceContent 必须为字符串");
    }
    // sourceHash（原稿快照/原稿文件）独立校验
    const actualSourceHash = sha256Hex(sourceContent);
    if (actualSourceHash !== patchRequest.sourceHash) {
      throw new Error(`STALE_BASE_HASH：sourceHash 不匹配（期望 ${patchRequest.sourceHash}，实际 ${actualSourceHash}）`);
    }
    // expectedTargetHash（目标当前状态）独立校验，与 sourceHash 不混用
    if (patchRequest.expectedTargetHash === "ABSENT") {
      if (entryTarget.exists) throw new Error("TARGET_CONFLICT：expectedTargetHash=ABSENT 但目标已存在");
    } else if (entryTarget.exists) {
      if (entryTarget.hash !== patchRequest.expectedTargetHash) {
        throw new Error(`STALE_TARGET_HASH：目标当前哈希不匹配 expectedTargetHash（期望 ${patchRequest.expectedTargetHash}，实际 ${entryTarget.hash}）`);
      }
    } else {
      throw new Error("TARGET_CONFLICT：目标不存在但 expectedTargetHash 非 ABSENT");
    }
    // 应用补丁（纯函数，零模型调用；内容按原始字节区间替换）
    const applyFn = patchRequest.sourceType === "markdown" ? patchMarkdownSections : patchPipelineContentSections;
    patchResult = applyFn(sourceContent, {
      sourceHash: patchRequest.sourceHash,
      baseHash: patchRequest.baseHash,
      patches: patchRequest.patches,
    });
    if (!patchResult || patchResult.ok !== true) {
      throw new Error(`PATCH_REJECTED：${patchResult?.code || "UNKNOWN"}${patchResult?.error ? `（${patchResult.error}）` : ""}`);
    }
    if (patchRequest.sourceType === "markdown") {
      patchedMarkdown = patchResult.content;
    } else {
      // 去除前导 UTF-8 BOM 后解析（BOM 保留在补丁结果原始字节中）
      const jsonText = patchResult.content.charCodeAt(0) === 0xfeff ? patchResult.content.slice(1) : patchResult.content;
      patchedContentJson = JSON.parse(jsonText);
    }
  }

  // ---- 运行目录隔离（复审③）：规范化完整目标路径的 SHA256 作目录键 + 独占随机运行目录 ----
  const pipelineBase = path.join(path.dirname(deliverableResolved), ".pipeline");
  const targetKey = sha256Hex(normalizePathKey(deliverableResolved));
  // 重启/残留目录恢复（best-effort）：凭预写运行记录核对上一次崩溃残留
  try { recoverResidualRuns(pipelineBase, targetKey, workspaceReal); } catch {}
  const runStageDir = createRunStageDir(pipelineBase, targetKey, workspaceReal);
  const intermediateDir = runStageDir;
  // TOCTOU 复核：每次写盘/发布前确认运行目录真实路径仍在 workspaceReal 内
  const verifySafe = () => {
    if (!pathWithin(fs.realpathSync(runStageDir), workspaceReal)) {
      throw new Error("运行目录经符号链接逃逸当前工作区");
    }
  };

  // ---- 场景与模板（O-04 / O-13 / O-14）----
  // 自动命中场景时 selectScene 只返回 { scene, label, matched, confidence, negated }，
  // 不含完整场景定义（structure/font/page/cover 等）；补查 getScene 让 Planner 能拿到
  // 真实场景骨架。手动传 scene 走 getScene（返回 { id, ...scene }）保持不变。
  const selectedScene = scene ? getScene(scene) : selectScene(`${goal} ${requirements}`);
  const sceneId = selectedScene?.id || selectedScene?.scene || scene || "report";
  const sceneInfo = selectedScene?.id ? selectedScene : (getScene(sceneId) || selectedScene);
  const templateInfo = template || matchTemplate({ text: `${goal} ${requirements}` });
  // Phase 1：统一解析模板契约（唯一事实源）。profile 入参优先，否则按 template/text 自行解析。
  const resolvedProfile = profile || resolveTemplateProfile({
    template: templateInfo?.relPath || templateInfo?.file || "",
    text: `${goal} ${requirements}`,
    scene: sceneId,
    format: normalizedFormat,
    workspace,
  });
  const templateStructure = templateInfo?.absPath && fs.existsSync(templateInfo.absPath)
    ? parseTemplateStructure(fs.readFileSync(templateInfo.absPath, "utf8"))
    : null;
  // 写作风格卡（方案 2026-12-14-002 P0）：优先装配 ResolvedTemplateProfile.writing.styleCard，仍保留 voice sample 更高优先级。
  const styleCard = loadStyleCard({ template: templateInfo, sceneId, workspace: workspaceResolved, profile: resolvedProfile });
  const styleCardPrompt = renderStyleCardPrompt(styleCard);

  // ---- 澄清闸门（O-23 / O-25）：缺 ≥2 项时不产成品，交回父会话提问 ----
  if (effectiveAutoClarify && !(Array.isArray(clarificationAnswers) && clarificationAnswers.length)) {
    const clarification = assessClarification({
      text: `${goal} ${requirements}`,
      route: templateInfo ? "template" : "generate",
      template: templateInfo,
      scene: sceneInfo,
    });
    if (clarification.shouldAsk) {
      let previewPath = null;
      if (sourceMarkdown) {
        try {
          const draftPath = path.join(runStageDir, "draft.md");
          fs.writeFileSync(draftPath, sourceMarkdown, "utf8");
          previewPath = path.relative(workspaceResolved, draftPath).replace(/\\/g, "/");
        } catch {}
      }
      return {
        status: "needs_clarification",
        deliverable: null,
        draft: false,
        candidate: null,
        published: false,
        runDir: path.relative(workspaceResolved, runStageDir).replace(/\\/g, "/"),
        stages: [],
        checks: [],
        issues: [`缺少关键信息：${clarification.missing.join("、")}`],
        clarification: { ...clarification, previewPath },
        scene: { id: sceneId, label: sceneInfo?.label || sceneId },
        template: templateInfo ? { relPath: templateInfo.relPath, title: templateInfo.title } : null,
      };
    }
  }

  // P1-2：已有 Markdown 时跳过 Planner/Writer，直接解析为 blocks（不调用模型）。
  // P0-4：markdown 局部改写后以补丁结果作为直通 sourceMarkdown。
  // Phase 2：透传 profile（用于称谓/落款/列表/图题等语义块识别）、sceneId 与 workspace（图片路径边界）。
  const effectiveSourceMarkdown = patchDirect && patchedMarkdown !== null ? patchedMarkdown : sourceMarkdown;
  const sourceBlocks = effectiveSourceMarkdown
    ? markdownToBlocks(effectiveSourceMarkdown, { sceneId, profile: resolvedProfile, workspace: workspaceResolved })
    : null;
  const sourceHeadings = sourceBlocks
    ? sourceBlocks.filter((block) => block.type === "heading").map((block) => block.text)
    : [];
  const answersText = Array.isArray(clarificationAnswers) && clarificationAnswers.length
    ? `【已确认信息】${clarificationAnswers.map((item) => String(item)).join("；")}`
    : "";

  // ---- 写前风格 lint（方案 2026-12-14-002 §4.3，执行契约：甲）----
  let styleWarnings = [];
  let styleLintSummary = null;
  if (sourceBlocks) {
    const preLint = runStyleLint(effectiveSourceMarkdown, {
      sceneId,
      format: normalizedFormat,
      styleCard,
      profile: resolvedProfile,
      paragraphSplit: "blank",
      exempt: styleLintExempt,
    });
    if (!preLint.passed) {
      const errors = preLint.issues.filter((item) => item.severity === "error");
      const lines = errors.map((item) => `[${item.rule}] ${item.message}${item.context ? `（原文：${item.context}）` : ""}`);
      if (Number(styleRewriteAttempt) < 1) {
        const issues = [...lines, "按上述命中片段改写 Markdown 后，用同一份 sourceMarkdown 重新调用一次；第二次仍命中将照常排版并标注需修订。"];
        emit("pipeline_finished", {
          pipelineId,
          status: "needs_style_revision",
          deliverable: null,
          verdict: "revise",
          verdictLabel: "风格 lint 未通过，待重写",
          reviseFailed: false,
          checks: preLint.checks,
          issues,
        });
        return {
          status: "needs_style_revision",
          deliverable: null,
          draft: false,
          candidate: null,
          published: false,
          runDir: path.relative(workspaceResolved, runStageDir).replace(/\\/g, "/"),
          stages: [],
          checks: preLint.checks,
          issues,
          verdict: "revise",
          verdictLabel: "风格 lint 未通过，待重写",
          reviseFailed: false,
          qaStatus: "skipped",
          outline: null,
          scene: { id: sceneId, label: sceneInfo?.label || sceneId },
          template: templateInfo ? { relPath: templateInfo.relPath, title: templateInfo.title } : null,
          clarification: null,
          source: "markdown",
          styleLint: { passed: false, errors, warnings: preLint.issues.filter((item) => item.severity === "warn"), exempted: preLint.exempted },
        };
      }
    }
  }

  const stageResults = [];
  // Phase 3：pipeline_started 输出当前命中模板名、版式档、是否兜底与真实封面配方（前端阶段条透传）。
  const pipelineTemplateTitle = resolvedProfile?.title || templateInfo?.title || "";
  const pipelinePresetLabel = presetLabelOf(resolvedProfile, normalizedFormat);
  const pipelineRecipe = normalizedFormat === "docx"
    ? (resolvedProfile?.structure?.frontMatter?.coverRecipe || selectCoverRecipe(resolvedProfile?.identity?.sceneCompat || sceneId || "report").id)
    : "";
  emit("pipeline_started", {
    pipelineId,
    format: normalizedFormat,
    goal: String(goal).slice(0, 400),
    deliverable: deliverableRelative,
    scene: sceneId,
    template: templateInfo?.relPath || "",
    profileId: resolvedProfile?.profileId || "",
    templateTitle: pipelineTemplateTitle,
    presetLabel: pipelinePresetLabel,
    isFallback: Boolean(resolvedProfile?.isFallback),
    recipe: pipelineRecipe,
  });

  const runStage = async (stage, fn, meta) => {
    if (signal?.aborted) throw new Error("流水线已取消");
    emit("pipeline_stage_started", { pipelineId, stage, label: STAGE_LABELS[stage] || stage, format: normalizedFormat, ...(meta ? { meta } : {}) });
    const startedAt = Date.now();
    try {
      const result = await fn();
      const payload = {
        pipelineId,
        stage,
        label: STAGE_LABELS[stage] || stage,
        status: result?.status || "done",
        artifact: result?.artifact || "",
        checks: result?.checks || [],
        issues: result?.issues || [],
      };
      if (result?.error) payload.error = String(result.error).slice(0, 400);
      emit("pipeline_stage_finished", payload);
      stageResults.push({ stage, ...(result || {}), durationMs: Date.now() - startedAt });
      return result || {};
    } catch (error) {
      emit("pipeline_stage_finished", {
        pipelineId, stage, label: STAGE_LABELS[stage] || stage, status: "failed",
        error: String(error?.message || error).slice(0, 400),
      });
      stageResults.push({ stage, status: "failed", error: String(error?.message || error) });
      throw error;
    }
  };

  let finalStatus = "completed";
  let candidatePath = null;
  let candidateRelative = null;
  try {
    // ---- Stage 1 Planner + Stage 2 Writer ----
    let outline;
    let content;
    let effectiveCover;
    if (patchDirect && patchedContentJson !== null) {
      // P0-4：content_json 补丁直入排版（跳过 Planner/Writer，零模型调用）。
      const title = String(patchedContentJson?.title || safePipelineName(goal));
      if (normalizedFormat === "pptx") {
        const slides = Array.isArray(patchedContentJson?.slides) ? patchedContentJson.slides : [];
        outline = { outline: { title, slides: slides.map((s) => ({ title: String(s?.title || "") })) }, checks: [`content_json 补丁直通：${slides.length} 页`] };
        content = { content: patchedContentJson, checks: [] };
      } else {
        let sections = Array.isArray(patchedContentJson?.sections) ? patchedContentJson.sections : null;
        if (!sections && Array.isArray(patchedContentJson?.blocks)) {
          sections = [{ sectionId: "s-1", title: String(patchedContentJson?.title || ""), status: "ok", blocks: patchedContentJson.blocks }];
        }
        if (!sections) throw new Error("content_json 补丁直通缺少 sections/blocks 结构");
        outline = { outline: { title, sections: sections.map((s) => ({ title: String(s?.title || "") })) }, checks: [`content_json 补丁直通：${sections.length} 章`] };
        content = { content: { sections }, checks: [] };
      }
      effectiveCover = null;
      emit("pipeline_stage_finished", { pipelineId, stage: "planner", label: STAGE_LABELS.planner, status: "skipped", checks: ["content_json 补丁直通，跳过 Planner"] });
      emit("pipeline_stage_finished", { pipelineId, stage: "writer", label: STAGE_LABELS.writer, status: "skipped", checks: ["content_json 补丁直通，跳过 Writer"] });
    } else if (sourceBlocks) {
      const title = sourceHeadings[0] || safePipelineName(goal);
      if (normalizedFormat === "pptx") {
        const slides = markdownBlocksToSlides(sourceBlocks, title);
        outline = {
          outline: { title, slides: slides.map((slide) => ({ title: slide.title })) },
          checks: [`Markdown 直通：${slides.length} 页`],
        };
        content = { content: { slides }, checks: [] };
        effectiveCover = null;
      } else {
        // Phase 2：cover-page/title-header 文首形态下文档标题被消费进封面/版头，不再作为正文标题，
        // 大纲章节覆盖检查应只核对正文章节（排除首行标题）。
        const fmMode = resolvedProfile?.structure?.frontMatter?.mode;
        const titleConsumed = fmMode === "cover-page" || fmMode === "title-header";
        const bodyHeadings = titleConsumed ? sourceHeadings.slice(1) : sourceHeadings;
        outline = {
          outline: { title, sections: bodyHeadings.map((text) => ({ title: text })) },
          checks: [`Markdown 直通：${sourceBlocks.length} 个内容块`],
        };
        content = { content: { sections: [] }, checks: [] };
        effectiveCover = cover
          ? { ...cover, title: String(cover.title || title).slice(0, 80) }
          : (titleConsumed
            ? { title: String(title).slice(0, 80) }
            : null);
      }
      emit("pipeline_stage_finished", { pipelineId, stage: "planner", label: STAGE_LABELS.planner, status: "skipped", checks: ["sourceMarkdown 直通，跳过 Planner"] });
      emit("pipeline_stage_finished", { pipelineId, stage: "writer", label: STAGE_LABELS.writer, status: "skipped", checks: ["sourceMarkdown 直通，跳过 Writer"] });
    } else {
      // ---- Stage 1 Planner：目标 → 结构大纲（outline.json）----
      outline = await runStage("planner", async () => {
        if (signal?.aborted) throw new Error("流水线已取消");
        // Phase 1：Planner 从 profile.structure 读章节范围/编号范式/文首形态/逐章要点，替换硬编码「3-9章」/「5-12页」。
        const st = resolvedProfile?.structure || {};
        const range = Array.isArray(st.chapterRange) && st.chapterRange.length ? st.chapterRange : null;
        // NB-4：Planner 注入 frontMatter 形态（封面/目录/称谓/落款），不再硬编码「无封面无目录」。
        const frontMatter = st.frontMatter && typeof st.frontMatter === "object" ? st.frontMatter : null;
        const frontMatterDesc = frontMatter ? (() => {
          const parts = [];
          if (frontMatter.mode === "cover-page") parts.push("独立封面页");
          else if (frontMatter.mode === "title-header") parts.push("标题版头（无独立封面）");
          else if (frontMatter.mode === "none") parts.push("无封面无版头");
          if (frontMatter.toc?.enabled) parts.push("含目录");
          if (frontMatter.salutation) parts.push("称谓顶格");
          if (frontMatter.signatureBlock) parts.push("文末落款");
          return parts.length ? `【文首形态】${parts.join("、")}` : "";
        })() : "";
        const chapterOutline = (Array.isArray(st.chapters) && st.chapters.length)
          ? st.chapters.map((ch) => `${ch?.title || ""}${ch?.guidance ? `（${ch.guidance}）` : ""}`).join("；")
          : (Array.isArray(templateStructure?.chapters) && templateStructure.chapters.length ? templateStructure.chapters.join("、") : "");
        const prompt = [
          `请为以下目标规划${normalizedFormat === "pptx" ? "一份 PPT 演示文稿" : "一份 Word 文档"}的结构大纲：`,
          `【目标】${goal}`,
          requirements ? `【要求】${requirements}` : "",
          answersText,
          resolvedProfile?.writing?.persona ? `【文体定位】${resolvedProfile.writing.persona}` : "",
          resolvedProfile ? `【模板契约】${resolvedProfile.title}；${range ? `范围 ${range[0]}–${range[1]} ${normalizedFormat === "pptx" ? "页" : "章"}` : "（按通用）"}；编号：${st.headingScheme?.levels?.join(" → ") || "（按通用）"}` : "",
          frontMatterDesc,
          chapterOutline ? `【建议章节】${chapterOutline}（按目标取舍，不必逐项照搬）` : "",
          templateStructure?.requiredSections?.length ? `【模板建议小节】${templateStructure.requiredSections.slice(0, 30).join("、")}（可合并或改名）` : "",
          sceneInfo?.structure?.length ? `【场景建议骨架】${sceneInfo.structure.join("、")}（可按目标调整）` : "",
          normalizedFormat === "pptx"
            ? `只输出 JSON：{"title":"文档标题","slides":[{"title":"页标题","points":["要点1","要点2"]}]}；页数按【已确认信息】执行，未指定时 ${range ? `${range[0]}–${range[1]} 页` : "5–12 页"}；不要输出其它内容。`
            : `只输出 JSON：{"title":"文档标题","sections":[{"title":"章节标题","summary":"本章要点"}]}；${range ? `章节 ${range[0]}–${range[1]} 个` : "章节 3–9 个"}，按【已确认信息】执行；不要输出其它内容。`,
        ].filter(Boolean).join("\n");
        const raw = runModelTask ? await runModelTask(prompt, { stage: "planner" }) : "";
        let parsed = parseLooseJson(raw);
        if (!parsed && runModelTask) {
          const retryRaw = await runModelTask(
            `${prompt}\n上次返回不可解析。请只输出完整 JSON，不要解释；如接近输出上限请精简章节数。`,
            { stage: "planner", retry: true },
          );
          parsed = parseLooseJson(retryRaw);
          if (!parsed) throw new Error(`Planner 未返回可解析的大纲 JSON（${diagnoseUnparsable(retryRaw, { intermediateDir, fileBase, stage: "planner", workspace: workspaceResolved })}）`);
        }
        if (!parsed) throw new Error(`Planner 未返回可解析的大纲 JSON（${diagnoseUnparsable(raw, { intermediateDir, fileBase, stage: "planner", workspace: workspaceResolved })}）`);
        verifySafe();
        const outlinePath = path.join(intermediateDir, "outline.json");
        fs.writeFileSync(outlinePath, JSON.stringify(parsed, null, 2), "utf8");
        return {
          artifact: path.relative(workspaceResolved, outlinePath).replace(/\\/g, "/"),
          outline: parsed,
          checks: [normalizedFormat === "pptx" ? `规划 ${parsed.slides?.length || 0} 页` : `规划 ${parsed.sections?.length || 0} 章`],
        };
      });

      // ---- Stage 2 Writer：大纲 → 正文内容（draft.md / slides.json）----
      // Phase 2：cover-page/title-header 文首形态下即使未显式传 cover，也从大纲标题推导封面/版头标题。
      const writerFmMode = resolvedProfile?.structure?.frontMatter?.mode;
      effectiveCover = cover
        ? { ...cover, title: String(cover.title || outline.outline?.title || goal).slice(0, 80) }
        : (writerFmMode === "cover-page" || writerFmMode === "title-header"
          ? { title: String(outline.outline?.title || goal).slice(0, 80) }
          : null);
      content = await runStage("writer", async () => {
        if (signal?.aborted) throw new Error("流水线已取消");
        const outlineText = JSON.stringify(outline.outline, null, 1);
        const outlineSections = Array.isArray(outline.outline?.sections) ? outline.outline.sections : [];
        const chapteredEnabled = normalizedFormat !== "pptx"
          && typeof runModelTask === "function"
          && String(process.env.OAW_PIPELINE_CHAPTERED_WRITER || "1") !== "0";

        const writeChaptered = async () => {
          const sections = [];
          const issues = [];
          // Phase 1：分章写入的轻量 runningState——前序章节结论摘要 + 图表编号游标 + 核心指标口径。
          const profileChapters = Array.isArray(resolvedProfile?.structure?.chapters) ? resolvedProfile.structure.chapters : [];
          const runningState = { summaries: [], metrics: [], figureCursor: 0, tableCursor: 0 };
          for (let index = 0; index < outlineSections.length; index += 1) {
            if (signal?.aborted) throw new Error("流水线已取消");
            const outlineSection = outlineSections[index];
            const sectionId = `ch-${index + 1}`;
            const title = String(outlineSection?.title || "");
            const chapterContract = profileChapters[index] || null;
            const prompt = [
              `请只撰写第 ${index + 1}/${outlineSections.length} 章（直接可用的正文，不要元话语，不要写其它章节）：`,
              `【目标】${goal}`,
              requirements ? `【要求】${requirements}` : "",
              answersText,
              resolvedProfile?.writing?.persona ? `【文体定位】${resolvedProfile.writing.persona}` : "",
              `【本章标题】${title}`,
              (chapterContract?.guidance || outlineSection?.summary) ? `【本章要点】${chapterContract?.guidance || String(outlineSection.summary)}` : "",
              chapterContract?.requiredTables?.length ? `【必备表型】${chapterContract.requiredTables.join("、")}` : "",
              chapterContract?.requiredFigures?.length ? `【必备图件】${chapterContract.requiredFigures.join("、")}` : "",
              `【全文章节顺序】${outlineSections.map((item) => String(item?.title || "")).join("、")}`,
              runningState.summaries.length ? `【前序章节结论】${runningState.summaries.join("；")}` : "",
              runningState.metrics?.length ? `【前序核心指标口径】${runningState.metrics.join("；")}` : "",
              `【图表编号】全篇已用图 ${runningState.figureCursor} 张、表 ${runningState.tableCursor} 张；本章从 图${index + 1}-1 / 表${index + 1}-1 起连续编号`,
              styleCardPrompt,
              '只输出 JSON：{"blocks":[{"type":"heading","level":2,"text":"2.1 子标题"},{"type":"paragraph","text":"正文"},{"type":"table","rows":[["表头","值"]]}]}；子标题务必带 level（2–4），不要输出其它内容。',
            ].filter(Boolean).join("\n");
            const raw = await runModelTask(prompt, { stage: "writer", chapterIndex: index + 1, chapterTitle: title });
            let parsed = parseLooseJson(raw);
            if (!parsed) {
              const retryRaw = await runModelTask(
                `${prompt}\n上次返回不可解析或可能被截断。请只输出完整 JSON，不要解释；如接近输出上限请精简本章。`,
                { stage: "writer", chapterIndex: index + 1, chapterTitle: title, retry: true },
              );
              parsed = parseLooseJson(retryRaw);
            }
            let blocks = [];
            let status = "ok";
            if (!parsed) {
              status = "missing";
              issues.push(`第 ${index + 1} 章未返回可解析 JSON，已跳过：${title.slice(0, 40)}`);
            } else {
              blocks = normalizeChapterBlocks(parsed);
              if (!blocks.length) {
                status = "missing";
                issues.push(`第 ${index + 1} 章内容为空，已跳过：${title.slice(0, 40)}`);
              }
            }
            verifySafe();
            const chapterPath = path.join(intermediateDir, `writer.${sectionId}.json`);
            fs.writeFileSync(chapterPath, JSON.stringify({ title, blocks }, null, 2), "utf8");
            sections.push({ sectionId, outlineIndex: index, title, status, blocks });
            if (blocks.length) {
              const chapterState = summarizeChapterBlocks(title, blocks);
              runningState.summaries.push(chapterState.summary);
              for (const metric of chapterState.metrics) {
                if (!runningState.metrics.includes(metric)) runningState.metrics.push(metric);
              }
              if (runningState.metrics.length > 24) runningState.metrics = runningState.metrics.slice(-24);
              const blockText = JSON.stringify(blocks);
              runningState.figureCursor += (blockText.match(/图\s*\d+/g) || []).length;
              runningState.tableCursor += (blockText.match(/表\s*\d+/g) || []).length;
            }
          }
          const assembled = { sections };
          verifySafe();
          const contentPath = path.join(intermediateDir, "content.json");
          fs.writeFileSync(contentPath, JSON.stringify(assembled, null, 2), "utf8");
          const okCount = sections.filter((s) => s.status === "ok").length;
          return {
            artifact: path.relative(workspaceResolved, contentPath).replace(/\\/g, "/"),
            content: assembled,
            checks: [`分章撰写 ${okCount}/${outlineSections.length} 章（每章独立写盘，避免单次输出上限截断）`],
            issues,
          };
        };

        const chapteredWriter = chapteredEnabled && outlineSections.length >= 5;
        if (chapteredWriter) return writeChaptered();

        const prompt = normalizedFormat === "pptx"
          ? [
              `请把大纲扩写为 PPT 页面内容（每页要点完整、可直接上稿）：`,
              `【目标】${goal}`,
              requirements ? `【要求】${requirements}` : "",
              answersText,
              resolvedProfile?.writing?.persona ? `【文体定位】${resolvedProfile.writing.persona}` : "",
              `【大纲】${outlineText}`,
              styleCardPrompt,
              '只输出 JSON：{"slides":[{"title":"页标题","bullets":["要点…"],"table":{"headers":[...],"rows":[[...]]}}]}（table 可省略），不要输出其它内容。',
            ].filter(Boolean).join("\n")
          : [
              `请按大纲撰写完整正文（直接可用的文档内容，不要元话语）：`,
              `【目标】${goal}`,
              requirements ? `【要求】${requirements}` : "",
              answersText,
              resolvedProfile?.writing?.persona ? `【文体定位】${resolvedProfile.writing.persona}` : "",
              `【大纲】${outlineText}`,
              styleCardPrompt,
              '只输出 JSON：{"sections":[{"title":"章节标题","blocks":[{"type":"heading","level":2,"text":"2.1 子标题"},{"type":"paragraph","text":"正文"},{"type":"table","rows":[["表头","值"]]}]}]}；子标题务必带 level（2–4），不要输出其它内容。',
            ].filter(Boolean).join("\n");
        const raw = runModelTask ? await runModelTask(prompt, { stage: "writer" }) : "";
        let parsed = parseLooseJson(raw);
        if (!parsed && runModelTask) {
          const retryRaw = await runModelTask(
            `${prompt}\n上次返回不可解析或可能被截断。请只输出完整 JSON，不要解释；如接近输出上限请精简内容。`,
            { stage: "writer", retry: true },
          );
          parsed = parseLooseJson(retryRaw);
          if (!parsed && chapteredEnabled && outlineSections.length > 1) return writeChaptered();
          if (!parsed) throw new Error(`Writer 未返回可解析的内容 JSON（${diagnoseUnparsable(retryRaw, { intermediateDir, fileBase, stage: "writer", workspace: workspaceResolved })}）`);
        }
        if (!parsed) throw new Error(`Writer 未返回可解析的内容 JSON（${diagnoseUnparsable(raw, { intermediateDir, fileBase, stage: "writer", workspace: workspaceResolved })}）`);
        // docx 统一归一为稳定章节槽位（缺章不压缩索引）
        const normalizedContent = normalizedFormat === "pptx"
          ? parsed
          : { sections: buildStableSections(outlineSections, Array.isArray(parsed?.sections) ? parsed.sections : []) };
        verifySafe();
        const contentPath = path.join(intermediateDir, "content.json");
        fs.writeFileSync(contentPath, JSON.stringify(normalizedContent, null, 2), "utf8");
        const okCount = normalizedFormat === "pptx"
          ? (parsed?.slides?.length || 0)
          : normalizedContent.sections.filter((s) => s.status === "ok").length;
        return {
          artifact: path.relative(workspaceResolved, contentPath).replace(/\\/g, "/"),
          content: normalizedContent,
          checks: [normalizedFormat === "pptx" ? `撰写 ${parsed.slides?.length || 0} 页内容` : `撰写 ${okCount}/${outlineSections.length} 章内容`],
        };
      });
    }

    // ---- Stage 3 Formatter（原生直写候选）+ Evaluator 回环（≤1 轮 revise）----
    let formatterResult = null;
    let evaluation = null;
    let reviseFailed = false;
    let unmappedIssues = [];
    for (let round = 0; round <= (sourceBlocks || patchDirect ? 0 : 1); round += 1) {
      candidatePath = path.join(runStageDir, `candidate.${normalizedFormat}`);
      candidateRelative = path.relative(workspaceResolved, candidatePath).replace(/\\/g, "/");
      formatterResult = await runStage("formatter", async () => {
        if (signal?.aborted) throw new Error("流水线已取消");
        verifySafe();
        if (normalizedFormat === "pptx") {
          const slides = (content.content?.slides || []).map((slide) => ({
            title: String(slide?.title || ""),
            bullets: Array.isArray(slide?.bullets) ? slide.bullets.map((b) => String(b)) : [],
            table: slide?.table && Array.isArray(slide.table.headers) ? slide.table : null,
            ...(slide?.layout ? { layout: String(slide.layout) } : {}),
            ...(slide?.subtitle ? { subtitle: String(slide.subtitle) } : {}),
            ...(slide?.metaLines ? { metaLines: Array.isArray(slide.metaLines) ? slide.metaLines.map(String) : [] } : {}),
          }));
          if (!slides.length) throw new Error("没有可排版的幻灯片内容");
          const built = await buildPptxFromSlides(candidatePath, slides, { profile: resolvedProfile });
          return { artifact: candidateRelative, checks: [`原生生成 ${built.slides} 页`], built };
        }
        const blocks = sourceBlocks ? [...sourceBlocks] : assembleContentBlocks(content.content);
        if (!blocks.length) throw new Error("没有可排版的内容块");
        const useStyle = Boolean(sceneId || templateInfo || style || effectiveCover || toc || pageNumbers || resolvedProfile);
        // Phase 2 + P0-3：resolvedProfile 与 workspaceResolved 完整透传，写候选文件再原子发布。
        const built = await buildDocxFromBlocks(candidatePath, blocks, useStyle ? { scene: sceneId, style, cover: effectiveCover, toc, pageNumbers, profile: resolvedProfile, workspace: workspaceResolved } : {});
        // 2026-11-29：模板用没用上必须写在阶段检查里；Phase 1 接 Q2：未命中专项模板时显式标明并给候选提示。
        const candidateHint = Array.isArray(resolvedProfile?.candidateProfiles) && resolvedProfile.candidateProfiles.length
          ? `；候选模板：${resolvedProfile.candidateProfiles.slice(0, 3).map((c) => c.title).join(" / ")}`
          : "";
        // NB-3：在 isFallback 之后优先判 resolvedProfile——无 sourceDoc 的已命中自定义 Profile
        // （或 official-doc/academic 等通用场景 Profile）不误报「模板：未匹配」。
        const templateCheck = resolvedProfile?.isFallback
          ? `模板：未命中专项模板（使用通用报告版式）${candidateHint}`
          : (resolvedProfile
            ? `模板：${resolvedProfile.title}（${templateInfo?.relPath || resolvedProfile.profileId || ""}）`
            : "模板：未匹配（使用通用 report 版式）");
        return { artifact: candidateRelative, checks: [`原生生成 ${built.blocks} 个内容块`, ...(built.styled ? [`版式：${sceneId}`] : []), templateCheck, ...(built.postProcess || [])], built };
      }, round > 0 ? { note: "revise 回环" } : undefined);

      // ---- Stage 4 Evaluator：确定性检查（+ 可选模型语义复核）----
      evaluation = await runStage("evaluator", async () => {
        if (signal?.aborted) throw new Error("流水线已取消");
        const checks = [...(formatterResult.checks || [])];
        const issues = [];
        const deterministic = await evaluateGeneratedFile(candidatePath, { format: normalizedFormat, outline: outline.outline });
        checks.push(...deterministic.checks);
        issues.push(...deterministic.issues);
        let qaPassed = true;
        let qaEnvironment = false;
        if (qa) {
          if (normalizedFormat === "docx") {
            const qaResult = await runDocxQa(candidatePath, { structure: templateStructure, profile: resolvedProfile });
            checks.push(...qaResult.checks);
            if (!qaResult.passed) {
              qaPassed = false;
              issues.push(...qaResult.issues.map((item) => `[${item.rule}] ${item.message}`));
            }
          }
          const cliResult = await collectOfficeCliIssues(candidatePath, { cwd: workspaceResolved });
          checks.push(...cliResult.checks);
          qaEnvironment = Boolean(cliResult.environment || cliResult.blocked);
          const cliErrors = cliResult.issues.filter((item) => item.severity === "error");
          const cliWarnings = cliResult.issues.filter((item) => item.severity !== "error");
          if (cliErrors.length) qaPassed = false;
          issues.push(...cliErrors.map((item) => `[${item.rule}] ${item.message}`));
          if (cliWarnings.length) checks.push(`officecli 告警 ${cliWarnings.length} 条（不阻塞）`);
        }
        // 写后风格 lint（方案 §4.3 接入点 ②）：A 类 error 影响验收，B 类只展示、不进 qaPassed。
        const lint = await runStyleLintOnFile(candidatePath, { styleCard, sceneId, format: normalizedFormat, profile: resolvedProfile, exempt: styleLintExempt });
        checks.push(...lint.checks);
        const lintErrors = lint.issues.filter((item) => item.severity === "error");
        styleWarnings = lint.issues.filter((item) => item.severity === "warn");
        if (lintErrors.length) {
          qaPassed = false;
          issues.push(...lintErrors.map((item) => `[${item.rule}] ${item.message}${item.context ? `（原文：${item.context}）` : ""}`));
        }
        if (styleWarnings.length) {
          checks.push(`文风提示 ${styleWarnings.length} 条（不阻塞）：${styleWarnings.slice(0, 3).map((item) => item.message).join("；")}`);
        }
        if (lint.exempted.length) {
          checks.push(`风格 lint 豁免 ${lint.exempted.length} 条${styleLintExemptReason ? `（理由：${String(styleLintExemptReason).slice(0, 120)}）` : ""}`);
        }
        // 文体必备要素（方案 §4.4）：公文缺主送机关/署名/成文日期等仍要检出；
        // Phase 3：透传 profile，通用模板要素（主要结论前置/交评对照表等）按模板名动态检出。
        const essentials = normalizedFormat === "docx" ? checkGenreEssentials(lint.text, { sceneId, profile: resolvedProfile }) : { passed: true, issues: [], checks: [] };
        checks.push(...essentials.checks);
        if (!essentials.passed) {
          qaPassed = false;
          issues.push(...essentials.issues.map((item) => `[${item.rule}] ${item.message}`));
        }
        styleLintSummary = {
          passed: lint.passed && essentials.passed,
          errors: lintErrors,
          warnings: styleWarnings,
          exempted: lint.exempted,
          essentials: essentials.issues,
        };
        // ---- P0-4 确定性事实核验 / 中国 WGS84 硬阻断（独立于 qa/豁免/strictFactCheck/首稿例外）----
        let factCheck = { applied: false, issues: [], unverifiedItems: [], geo: null, fact: null, ok: true, hardBlocked: false, codes: [] };
        const factCheckEnabled = referenceFacts !== null || Boolean(sourceMaterialText) || projectContext != null;
        if (factCheckEnabled) {
          const candidateText = lint?.text ?? null;
          let checkUnavailable = candidateText == null || String(candidateText).length === 0;
          let geo = { ok: true, issues: [], unverifiedItems: [], citedOutOfRange: [], overseasBenchmarks: [], unknownCrs: [], trustedContext: false };
          let fact = { ok: true, issues: [], unverifiedItems: [], demoLabelMissing: false };
          if (!checkUnavailable) {
            try {
              geo = checkChinaWgs84BoundsInText(String(candidateText), { projectContext });
              fact = verifyFactProvenance(String(candidateText), { referenceFacts, sourceMaterialText, strictFactCheck });
            } catch (error) {
              checkUnavailable = true;
              factCheck.hardCheckError = stripSecrets(String(error?.message || error));
            }
          }
          const hard = decideHardBlock({ geoIssues: geo?.issues || [], factIssues: fact?.issues || [], strictFactCheck, checkUnavailable });
          factCheck.applied = true;
          factCheck.geo = geo;
          factCheck.fact = fact;
          factCheck.issues = [...(geo?.issues || []), ...(fact?.issues || [])];
          factCheck.unverifiedItems = [...(geo?.unverifiedItems || []), ...(fact?.unverifiedItems || [])];
          factCheck.ok = !hard.blocked;
          factCheck.hardBlocked = hard.blocked;
          factCheck.codes = hard.codes;
          if (hard.blocked) {
            // 硬阻断置 structural=fail，独立于 qaPassed/豁免/首稿例外
            deterministic.structural = true;
            deterministic.ok = false;
          }
          for (const item of factCheck.issues) {
            const isHard = item?.code === "geo_out_of_range" || item?.code === "demo_label_missing" || (item?.code === "fact_mismatch" && item?.severity === "error");
            if (isHard) issues.push(`[${item.code}] ${item.message}`);
            else if (item?.code === "fact_mismatch") checks.push(`事实提示（不阻塞）：${item.message}`);
          }
          if (checkUnavailable) issues.push("[hard_check_unavailable] 适用硬校验取文失败，禁止发布");
        }
        let verdict = decidePipelineVerdict({ deterministic, qaPassed, qaEnvironment });
        if (modelReview && !sourceBlocks && !patchDirect && deterministic.ok && runModelTask) {
          try {
            const digest = buildReviewDigest(content.content, normalizedFormat);
            // Phase 3：Evaluator 语义复核注入 profile.review.evaluatorRubric 与 profile.writing.styleCard.forbidden。
            const rubricLines = Array.isArray(resolvedProfile?.review?.evaluatorRubric) ? resolvedProfile.review.evaluatorRubric : [];
            const forbiddenLines = Array.isArray(resolvedProfile?.writing?.styleCard?.forbidden) ? resolvedProfile.writing.styleCard.forbidden : [];
            const reviewPrompt = [
              "你是独立的交付验收者。请核查以下文档是否覆盖大纲、是否有明显缺漏或空话：",
              `【目标】${goal}`,
              `【大纲】${JSON.stringify(outline.outline).slice(0, 2000)}`,
              ...(rubricLines.length ? [`【验收标准】${rubricLines.map((item, index) => `${index + 1}. ${item}`).join("；")}`] : []),
              ...(forbiddenLines.length ? [`【禁用红线】${forbiddenLines.join("；")}`] : []),
              `【产物摘要】${digest}`,
              '只输出 JSON：{"verdict":"pass|revise|fail","issues":["…"]}，不要输出其它内容。',
            ].join("\n");
            const review = await runModelTask(reviewPrompt, { stage: "evaluator" });
            const parsedReview = parseLooseJson(review);
            const match = String(review || "").match(/判定[：:]\s*(pass|revise|fail|通过|需修订|不通过)/i);
            const reviewedRaw = parsedReview?.verdict || (match ? match[1] : "");
            const reviewed = /^(pass|通过)$/i.test(reviewedRaw) ? "pass" : /^(revise|需修订)$/i.test(reviewedRaw) ? "revise" : /^(fail|不通过)$/i.test(reviewedRaw) ? "fail" : "";
            if (reviewed) {
              if (verdict === "pass" && reviewed !== "pass") {
                verdict = reviewed;
                // 仅当模型复核未给出具体章节问题时才补一条通用标记；
                // 否则具体问题本身即可归章定点修订，通用标记会误判为 unmapped 阻断 pass。
                if (!Array.isArray(parsedReview?.issues) || parsedReview.issues.length === 0) {
                  issues.push("模型复核未通过（详见阶段事件）");
                }
              }
              if (Array.isArray(parsedReview?.issues)) {
                issues.push(...parsedReview.issues.map((item) => `模型复核：${String(item)}`).slice(0, 6));
              }
              checks.push(`模型语义复核：${reviewed}`);
            } else {
              checks.push("模型复核未给出判定（跳过，不按通过处理）");
            }
          } catch (error) {
            checks.push(`模型复核失败（按确定性检查结论）：${String(error?.message || error).slice(0, 120)}`);
          }
        }
        const qaStatus = !qa ? "skipped" : qaEnvironment ? "skipped_environment" : qaPassed ? "passed" : "failed";
        return { status: verdict === "pass" ? "done" : verdict, checks, issues, verdict, qaStatus, styleLint: styleLintSummary, factCheck };
      });

      if (evaluation.verdict === "pass" || evaluation.verdict === "fail" || round >= 1 || sourceBlocks || patchDirect) break;

      // revise → 定点补写（docx 按章；pptx 全量）
      emit("pipeline_stage_finished", {
        pipelineId, stage: "writer", label: STAGE_LABELS.writer, status: "revise",
        checks: ["按验收意见补写内容"],
        issues: evaluation.issues.slice(0, 6),
      });
      if (normalizedFormat === "pptx") {
        // Phase 0：Revise 回补 goal/requirements/outline/styleCard，取消 6000 字符硬截断。
        const revisePrompt = [
          `以下 PPT 内容验收未通过，请修订并补全后重新输出完整 JSON（格式不变，只输出 JSON）：`,
          `【目标】${goal}`,
          requirements ? `【要求】${requirements}` : "",
          `【大纲】${JSON.stringify(outline.outline)}`,
          styleCardPrompt,
          `【验收意见】${evaluation.issues.join("；").slice(0, 1200)}`,
          `【原内容】${JSON.stringify(content.content)}`,
        ].filter(Boolean).join("\n");
        const revisedRaw = runModelTask ? await runModelTask(revisePrompt, { stage: "writer", revise: true }) : "";
        const revised = parseLooseJson(revisedRaw);
        if (revised) content.content = revised;
        else {
          reviseFailed = true;
          evaluation.verdict = "revise";
          evaluation.reviseFailed = true;
          evaluation.issues = [...(evaluation.issues || []), "自动修订未返回可解析 JSON，已保留首稿"];
          emit("pipeline_stage_finished", {
            pipelineId, stage: "writer", label: STAGE_LABELS.writer, status: "revise_failed",
            error: `修订未返回可解析的内容 JSON（${diagnoseUnparsable(revisedRaw, { intermediateDir, fileBase, stage: `writer-revise-${round + 1}`, workspace: workspaceResolved })}）`.slice(0, 400),
          });
          break;
        }
        continue;
      }

      // ---- 按章定点 Revise（D-04 + Phase 0 完整上下文不截断）----
      const sections = content.content?.sections || [];
      let { targetChapters, unmappedIssues: unmapped, budgetExceeded } = mapIssuesToChapters(evaluation.issues, sections);
      unmappedIssues = unmapped;
      // 兜底：整篇 docx context 下无法唯一归章的 [rule] 类问题（如 style-lint pair_quotes），
      // 逐章重跑确定性 lint 定位唯一来源章节（零模型调用）；直接归章已超预算时保持不猜改。
      if (!budgetExceeded && unmapped.length) {
        const { attributed, stillUnmapped } = attributeIssuesByLint(unmapped, sections, {
          sceneId, format: normalizedFormat, styleCard, profile: resolvedProfile, paragraphSplit: "line", exempt: styleLintExempt,
        });
        unmappedIssues = stillUnmapped;
        // 按 sectionId 合并去重（阻断 4）：直接命中与兜底命中同章只保留一次，issues 并集去重。
        const merged = new Map(targetChapters.map((c) => [c.sectionId, { ...c, issues: [...(c.issues || [])] }]));
        for (const [sectionId, list] of attributed) {
          const sec = sections.find((s) => s.sectionId === sectionId);
          if (!sec) continue;
          if (merged.has(sectionId)) {
            const existing = merged.get(sectionId);
            existing.issues = [...new Set([...(existing.issues || []), ...list])];
          } else {
            merged.set(sectionId, { ...sec, issues: list });
          }
        }
        targetChapters = [...merged.values()];
      }
      // 统一预算（阻断 3）：合并去重后仍超过 MAX_REVISE_CHAPTERS → 全部 unmapped、0 次修订调用、保持 revise。
      if (targetChapters.length > MAX_REVISE_CHAPTERS) {
        unmappedIssues = [...new Set([...(unmappedIssues || []), ...(evaluation.issues || [])])];
        targetChapters = [];
      }
      if (targetChapters.length === 0) {
        // 无归属/重复/超预算：跳过模型调用，保留候选并强制 revise
        evaluation.verdict = "revise";
        evaluation.unmappedIssues = unmappedIssues;
        break;
      }
      // 逐章定点修订 + 严格拒收（每章重试最多 1 次，再失败保留首稿该章）
      const revisedSections = sections.map((s) => ({ ...s }));
      let partialSuccess = false;
      const revisedReport = { targetChapters: [], unmappedIssues: unmappedIssues, failedChapters: [] };
      for (const tc of targetChapters) {
        if (signal?.aborted) throw new Error("流水线已取消");
        const idx = revisedSections.findIndex((s) => s.sectionId === tc.sectionId);
        if (idx < 0) continue;
        const section = revisedSections[idx];
        const allowTableRemoval = (tc.issues || []).some((it) => /删除.{0,8}表|去掉.{0,8}表|移除.{0,8}表/.test(String(it)));
        const promptBase = [
          `以下文档第 ${section.outlineIndex + 1} 章的正文需要按验收意见修订（只改本章，不要涉及其他章节）：`,
          `【目标】${goal}`,
          requirements ? `【要求】${requirements}` : "",
          `【大纲】${JSON.stringify(outline.outline)}`,
          `【待修订章节标题】${String(section.title || "")}`,
          styleCardPrompt,
          templateStructure?.formatRules?.length
            ? `【模板格式规则】${templateStructure.formatRules.slice(0, 20).join("；")}`
            : "",
          templateStructure?.pitfalls?.length
            ? `【模板常见错误】${templateStructure.pitfalls.slice(0, 20).join("；")}`
            : "",
          `【本章原内容 JSON】${JSON.stringify({ blocks: section.blocks || [] })}`,
          section.status === "missing"
            ? `【已有正文参考（供连贯衔接，勿重复输出他章）】${JSON.stringify(content.content)}`
            : "",
          `【本章需解决的验收意见】${(tc.issues || []).map((it, i) => `${i + 1}. ${String(it).slice(0, 400)}`).join("\n")}`,
          '只输出 JSON：{"blocks":[{"type":"heading","level":2,"text":"2.1 子标题"},{"type":"paragraph","text":"正文"},{"type":"table","rows":[["表头","值"]]}]}；子标题务必带 level（2–4），不要输出其它内容。',
        ].filter(Boolean).join("\n");
        let accepted = false;
        let lastReason = "未尝试";
        let rawForDiag = "";
        for (let attempt = 1; attempt <= MAX_REVISE_RETRY + 1; attempt += 1) {
          if (signal?.aborted) throw new Error("流水线已取消");
          let raw;
          try {
            raw = await runModelTask(
              attempt === 1 ? promptBase : `${promptBase}\n上次返回不可解析或不合法。请只输出完整 JSON，不要解释。`,
              { stage: "writer", revise: true, sectionId: section.sectionId, chapterIndex: section.outlineIndex + 1, chapterTitle: section.title, attempt },
            );
          } catch (error) {
            lastReason = `模型调用失败：${String(error?.message || error).slice(0, 80)}`;
            rawForDiag = "";
            continue;
          }
          rawForDiag = raw;
          const parsed = parseLooseJson(raw);
          let blocks = null;
          if (parsed) {
            if (Array.isArray(parsed.blocks)) {
              blocks = parsed.blocks;
            } else if (Array.isArray(parsed.sections)) {
              const targetTitle = String(section.title || "").trim();
              const matched = (targetTitle && parsed.sections.find((s) => String(s?.title || "").trim() === targetTitle))
                || parsed.sections[section.outlineIndex]
                || parsed.sections[0];
              blocks = Array.isArray(matched?.blocks) ? matched.blocks : [];
            } else {
              blocks = normalizeChapterBlocks(parsed);
            }
          }
          const validation = blocks ? validateRevisedChapter(blocks, section.blocks, { allowTableRemoval }) : { ok: false, reason: "不可解析 JSON" };
          if (parsed && blocks && validation.ok) {
            revisedSections[idx] = { ...section, blocks, status: blocks.length ? "ok" : "missing" };
            accepted = true;
            break;
          }
          lastReason = validation.reason || "不可解析";
        }
        if (!accepted) {
          partialSuccess = true;
          revisedReport.failedChapters.push({ sectionId: section.sectionId, title: section.title, reason: lastReason });
          // 保留首稿该章（revisedSections[idx] 不变）
        }
        revisedReport.targetChapters.push({ sectionId: section.sectionId, title: section.title, accepted });
      }
      content.content = { sections: revisedSections };
      // 修订报告（路径一律工作区相对，文本脱敏）
      verifySafe();
      const reportPath = path.join(intermediateDir, "revise-report.json");
      const reportPayload = {
        ...revisedReport,
        unmappedIssues: (unmappedIssues || []).map(stripSecrets),
        failedChapters: revisedReport.failedChapters.map((c) => ({ ...c, reason: stripSecrets(c.reason) })),
        targetChapters: revisedReport.targetChapters,
        candidate: candidateRelative,
      };
      fs.writeFileSync(reportPath, JSON.stringify(reportPayload, null, 2), "utf8");
      if (partialSuccess || unmappedIssues.length > 0) {
        evaluation.verdict = "revise";
        evaluation.partialSuccess = partialSuccess;
        evaluation.unmappedIssues = unmappedIssues;
        break;
      }
      // 全部定点修订成功 → 复渲染 + 复验收（回环）
    }

    // ---- 候选 → 正式发布（原子提交点，只有整体 pass 且无缺章/取消/阻断才发布）----
    const sections = content.content?.sections || [];
    const missingChapters = sections.filter((s) => s.status === "missing");
    let published = false;
    let committedPath = null;
    let conflict = null; // P0-4：来源/目标运行期改稿冲突（不交付）
    // P0-4：局部改写走内部直调且无可验证外层持锁证明 → 只产独立候选/草稿，绝不发布/改写正式目标。
    const canPublish = !patchDirect
      && evaluation?.verdict === "pass"
      && !signal?.aborted
      && missingChapters.length === 0
      && unmappedIssues.length === 0
      && !reviseFailed
      && candidatePath
      && fs.existsSync(candidatePath);
    if (patchDirect) {
      // 交付前独立重读来源与目标：改稿冲突 → 不交付（deliverable null、不把候选当交付）
      conflict = reverifyPatchState({ patchRequest, patchSourcePath, deliverableResolved });
    }
    if (canPublish) {
      verifySafe();
      const publishResult = publishCandidate({
        candidatePath,
        deliverablePath: deliverableResolved,
        runStageDir,
        pipelineId,
        deliverableRelative,
        signal,
        entryTarget,
      });
      if (publishResult.committed) {
        published = true;
        committedPath = deliverableRelative;
      }
    }

    finalStatus = evaluation?.verdict === "fail" ? "failed" : (conflict ? "conflict" : "completed");
    const finalVerdict = evaluation?.verdict || null;
    const verdictLabel = finalVerdict === "fail"
      ? "未通过验收"
      : reviseFailed
        ? "已生成首稿，自动修订未完成"
        : finalVerdict === "revise"
          ? "已生成草稿，验收有未通过项"
          : "完成";
    const qaStatus = evaluation?.qaStatus || (qa ? "failed" : "skipped");

    // deliverable：仅当本轮真正提交正式目标时才指向正式路径；
    // 未发布但已产候选（revise / 入口已存在不覆盖 / 阻断）时指向候选路径并标 draft；fail 时为 null。
    let deliverable = null;
    let draft = false;
    if (conflict) {
      // 冲突：不交付（不挂正式路径，也不把候选当交付）
      deliverable = null;
      draft = false;
    } else if (published) {
      deliverable = deliverableRelative;
      draft = false;
    } else if (finalVerdict !== "fail" && candidateRelative && fs.existsSync(candidatePath)) {
      deliverable = candidateRelative;
      draft = true;
    }

    emit("pipeline_finished", {
      pipelineId,
      status: finalStatus,
      deliverable,
      draft,
      candidate: candidateRelative,
      published,
      verdict: finalVerdict,
      verdictLabel,
      reviseFailed,
      conflict,
      checks: evaluation?.checks || [],
      issues: evaluation?.issues || [],
    });
    return {
      status: finalStatus,
      deliverable,
      draft,
      candidate: candidateRelative,
      published,
      runDir: path.relative(workspaceResolved, runStageDir).replace(/\\/g, "/"),
      stages: stageResults,
      checks: evaluation?.checks || [],
      issues: evaluation?.issues || [],
      verdict: finalVerdict,
      verdictLabel,
      reviseFailed,
      qaStatus,
      conflict,
      outline: outline.outline,
      content: content.content,
      scene: { id: sceneId, label: sceneInfo?.label || sceneId },
      template: templateInfo ? { relPath: templateInfo.relPath, title: templateInfo.title } : null,
      profile: resolvedProfile ? { profileId: resolvedProfile.profileId, title: resolvedProfile.title, isFallback: Boolean(resolvedProfile.isFallback), matchedBy: resolvedProfile.matchedBy, candidateProfiles: resolvedProfile.candidateProfiles || [] } : null,
      clarification: null,
      source: patchDirect ? (patchRequest.sourceType === "markdown" ? "markdown" : "content_json") : (sourceBlocks ? "markdown" : "model"),
      styleLint: styleLintSummary,
      factCheck: evaluation?.factCheck || null,
      geo: evaluation?.factCheck?.geo || null,
    };
  } catch (error) {
    emit("pipeline_finished", {
      pipelineId,
      status: signal?.aborted ? "cancelled" : "failed",
      deliverable: null,
      draft: false,
      candidate: candidateRelative,
      published: false,
      error: stripSecrets(String(error?.message || error)).slice(0, 600),
    });
    throw error;
  }
}
