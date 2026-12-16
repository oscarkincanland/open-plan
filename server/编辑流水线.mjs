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
 * 本模块不 import Pi SDK，纯逻辑可单测。
 */
import fs from "node:fs";
import path from "node:path";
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
import { RUNTIME_FLAGS } from "./运行开关.mjs";

export const PIPELINE_STAGES = Object.freeze(["planner", "writer", "formatter", "evaluator"]);

export const STAGE_LABELS = Object.freeze({
  planner: "规划结构",
  writer: "撰写正文",
  formatter: "排版生成",
  evaluator: "独立验收",
});

/** 安全文件名（与上传附件一致的字段清洗；不含扩展名）。 */
export function safePipelineName(goal, fallback = "流水线文档") {
  const base = String(goal || "").replace(/\.[a-z0-9]{2,5}$/i, "");
  const cleaned = base.replace(/[\\/:*?"<>|\r\n]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 60);
  return cleaned || fallback;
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
 *
 * @returns {string} 可直接拼进错误文案的诊断串
 */
export function diagnoseUnparsable(raw, { intermediateDir, fileBase, stage, workspace }) {
  const text = String(raw ?? "");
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
  for (const section of sections) {
    blocks.push({ type: "heading", text: String(section?.title || "").trim(), level: 1 });
    for (const block of Array.isArray(section?.blocks) ? section.blocks : []) {
      const blockType = String(block?.type || "").toLowerCase();
      if (blockType === "table" && Array.isArray(block?.rows)) {
        blocks.push({ type: "table", rows: block.rows });
      } else if (blockType === "heading" || /^h[1-4]$/.test(blockType)) {
        const text = String(block?.text || "").trim();
        if (!text) continue;
        // Phase 1（NB-4）：block.level 兼容字符串 "h2"/"H3"/"4" 等形式（不再 NaN→level 1）。
        const levelMatch = String(block?.level ?? "").match(/^h?([1-4])$/i);
        const level = blockType === "h1" ? 1
          : blockType === "h2" ? 2
            : blockType === "h3" ? 3
              : blockType === "h4" ? 4
                : levelMatch ? Number(levelMatch[1]) : (Number(block?.level) || 1);
        blocks.push({ type: "heading", text, level });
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
 *        写作一次成稿（writingOneShot）开启时该参数被忽略：默认不澄清，直接成稿。
 * @param {string[]} [input.clarificationAnswers] 已获得的澄清答案（有值则跳过闸门）
 * @param {string} [input.scene] 场景 ID（缺省自动选择）
 * @param {object} [input.template] 模板信息（matchTemplate 的返回值）
 * @param {object} [input.profile] 已解析的 ResolvedTemplateProfile（缺省按 template/text 自行 resolveTemplateProfile）
 * @param {object} [input.style] 版式覆盖（bodyPt/line/firstLine/font）
 * @param {object} [input.cover] 封面配置（title/subtitle/metaLines/docType）
 * @param {boolean} [input.toc] 是否插入目录
 * @param {boolean} [input.pageNumbers] 是否设置正文页码
 * @param {boolean} [input.qa=false] 是否执行规则闸门
 * @param {number} [input.styleRewriteAttempt=0] 本 Run 内因风格 lint A 类 error 已要求主会话重写的次数（执行契约：甲）
 * @param {string[]} [input.styleLintExempt=[]] 显式豁免的风格 lint 规则 id（留痕，不计入 error）
 * @param {string} [input.styleLintExemptReason] 豁免理由（写入阶段报告）
 * @param {AbortSignal} [input.signal]
 * @returns {Promise<{status:"completed"|"failed"|"needs_clarification"|"needs_style_revision", deliverable:string|null, stages:Array, checks:string[], issues:string[], clarification?:object}>}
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
  signal = null,
}) {
  const normalizedFormat = format === "pptx" ? "pptx" : "docx";
  const pipelineId = `pipeline_${Date.now().toString(36)}`;
  // 写作一次成稿（2026-11-08 D4 / ADR-0028）：开关打开时不再执行澄清闸门——
  // 缺的信息按默认假设补齐并在交付说明中标注，写作直接一次成稿。
  // 已有 Markdown（sourceMarkdown）时跳过 Planner/Writer 的既有直通路径是默认推荐路径，
  // 这里不额外改 API，只保证开关打开后不会被 autoClarify 拉回多轮确认。
  const oneShot = Boolean(RUNTIME_FLAGS.writingOneShot);
  const effectiveAutoClarify = autoClarify && !oneShot;
  const fileBase = safePipelineName(outputPath ? path.basename(outputPath, path.extname(outputPath)) : goal);
  const deliverableRelative = outputPath || `${fileBase}.${normalizedFormat}`;
  const deliverablePath = path.resolve(workspace, deliverableRelative);
  const intermediateDir = path.join(path.dirname(deliverablePath), ".pipeline");
  fs.mkdirSync(intermediateDir, { recursive: true });
  // 越界保护
  if (!deliverablePath.startsWith(`${path.resolve(workspace)}${path.sep}`) && deliverablePath !== path.resolve(workspace)) {
    throw new Error("输出路径超出当前工作区");
  }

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
  const styleCard = loadStyleCard({ template: templateInfo, sceneId, workspace, profile: resolvedProfile });
  const styleCardPrompt = renderStyleCardPrompt(styleCard);

  // ---- 澄清闸门（O-23 / O-25）：缺 ≥2 项时不产成品，交回父会话提问 ----
  // D4：一次成稿开启时 effectiveAutoClarify 恒为 false（见上方 oneShot 说明）。
  if (effectiveAutoClarify && !(Array.isArray(clarificationAnswers) && clarificationAnswers.length)) {
    const clarification = assessClarification({
      text: `${goal} ${requirements}`,
      route: templateInfo ? "template" : "generate",
      template: templateInfo,
      scene: sceneInfo,
    });
    if (clarification.shouldAsk) {
      // 已有 Markdown 时先落一份草稿，ask_user 时前端自动打开供用户确认。
      let previewPath = null;
      if (sourceMarkdown) {
        try {
          const draftPath = path.join(path.dirname(deliverablePath), `${fileBase}.draft.md`);
          fs.writeFileSync(draftPath, sourceMarkdown, "utf8");
          previewPath = path.relative(workspace, draftPath).replace(/\\/g, "/");
        } catch {}
      }
      return {
        status: "needs_clarification",
        deliverable: null,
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
  // Phase 2：透传 profile（用于称谓/落款/列表/图题等语义块识别）与 workspace（图片路径边界）。
  const sourceBlocks = sourceMarkdown ? markdownToBlocks(sourceMarkdown, { profile: resolvedProfile, workspace }) : null;
  const sourceHeadings = sourceBlocks
    ? sourceBlocks.filter((block) => block.type === "heading").map((block) => block.text)
    : [];
  const answersText = Array.isArray(clarificationAnswers) && clarificationAnswers.length
    ? `【已确认信息】${clarificationAnswers.map((item) => String(item)).join("；")}`
    : "";

  // ---- 写前风格 lint（方案 2026-12-14-002 §4.3，执行契约：甲）----
  // 直通路径没有 revise 回环：A 类 error 第一次命中时把结构化错误交回主会话重写一次；
  // 第二次仍命中则照常排版，并在交付里标"需修订"。
  let styleWarnings = [];
  let styleLintSummary = null;
  if (sourceBlocks) {
    const preLint = runStyleLint(sourceMarkdown, {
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

  const runStage = async (stage, fn) => {
    emit("pipeline_stage_started", { pipelineId, stage, label: STAGE_LABELS[stage] || stage, format: normalizedFormat });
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
  try {
    // ---- Stage 1 Planner + Stage 2 Writer ----
    // sourceMarkdown 提供时跳过两个模型阶段，直接把 Markdown 解析成 blocks（P1-2）。
    let outline;
    let content;
    let effectiveCover;
    if (sourceBlocks) {
      const title = sourceHeadings[0] || safePipelineName(goal);
      if (normalizedFormat === "pptx") {
        // Markdown 直通 PPT：每个标题一页，标题后的段落作为要点；表格挂到当前页。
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
        if (!parsed) throw new Error(`Planner 未返回可解析的大纲 JSON（${diagnoseUnparsable(retryRaw, { intermediateDir, fileBase, stage: "planner", workspace })}）`);
      }
      if (!parsed) throw new Error(`Planner 未返回可解析的大纲 JSON（${diagnoseUnparsable(raw, { intermediateDir, fileBase, stage: "planner", workspace })}）`);
      const outlinePath = path.join(intermediateDir, `${fileBase}.outline.json`);
      fs.writeFileSync(outlinePath, JSON.stringify(parsed, null, 2), "utf8");
      return {
        artifact: path.relative(workspace, outlinePath).replace(/\\/g, "/"),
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
      // 2026-11-19-001 批次 C：分章写盘。单次 Writer 输出有上限（约 2 万字符），
      // 长文档会被截断。默认章节 ≥5 时分章；单次写入失败/疑似截断时自适应改走分章。
      const outlineSections = Array.isArray(outline.outline?.sections) ? outline.outline.sections : [];
      const chapteredEnabled = normalizedFormat !== "pptx"
        && typeof runModelTask === "function"
        && String(process.env.OAW_PIPELINE_CHAPTERED_WRITER || "1") !== "0";

      const writeChaptered = async () => {
        const collected = [];
        const issues = [];
        // Phase 1：分章写入的轻量 runningState——前序章节结论摘要 + 图表编号游标 + 核心指标口径，
        // 保证跨章连贯与图表连续编号（第二/后续章提示词携带）。
        const profileChapters = Array.isArray(resolvedProfile?.structure?.chapters) ? resolvedProfile.structure.chapters : [];
        const runningState = { summaries: [], metrics: [], figureCursor: 0, tableCursor: 0 };
        for (let index = 0; index < outlineSections.length; index += 1) {
          if (signal?.aborted) throw new Error("流水线已取消");
          const section = outlineSections[index];
          const chapterContract = profileChapters[index] || null;
          const prompt = [
            `请只撰写第 ${index + 1}/${outlineSections.length} 章（直接可用的正文，不要元话语，不要写其它章节）：`,
            `【目标】${goal}`,
            requirements ? `【要求】${requirements}` : "",
            answersText,
            resolvedProfile?.writing?.persona ? `【文体定位】${resolvedProfile.writing.persona}` : "",
            `【本章标题】${String(section?.title || "")}`,
            (chapterContract?.guidance || section?.summary) ? `【本章要点】${chapterContract?.guidance || String(section.summary)}` : "",
            chapterContract?.requiredTables?.length ? `【必备表型】${chapterContract.requiredTables.join("、")}` : "",
            chapterContract?.requiredFigures?.length ? `【必备图件】${chapterContract.requiredFigures.join("、")}` : "",
            `【全文章节顺序】${outlineSections.map((item) => String(item?.title || "")).join("、")}`,
            runningState.summaries.length ? `【前序章节结论】${runningState.summaries.join("；")}` : "",
            runningState.metrics?.length ? `【前序核心指标口径】${runningState.metrics.join("；")}` : "",
            `【图表编号】全篇已用图 ${runningState.figureCursor} 张、表 ${runningState.tableCursor} 张；本章从 图${index + 1}-1 / 表${index + 1}-1 起连续编号`,
            styleCardPrompt,
            '只输出 JSON：{"blocks":[{"type":"heading|paragraph|table","text":"…","rows":[[...]]}]}，不要输出其它内容。',
          ].filter(Boolean).join("\n");
          const raw = await runModelTask(prompt, { stage: "writer", chapterIndex: index + 1, chapterTitle: String(section?.title || "") });
          let parsed = parseLooseJson(raw);
          if (!parsed) {
            const retryRaw = await runModelTask(
              `${prompt}\n上次返回不可解析或可能被截断。请只输出完整 JSON，不要解释；如接近输出上限请精简本章。`,
              { stage: "writer", chapterIndex: index + 1, chapterTitle: String(section?.title || ""), retry: true },
            );
            parsed = parseLooseJson(retryRaw);
          }
          if (!parsed) {
            issues.push(`第 ${index + 1} 章未返回可解析 JSON，已跳过：${String(section?.title || "").slice(0, 40)}`);
            continue;
          }
          // 兼容两种返回：{"blocks":[…]} 或 {"sections":[{"blocks":[…]}]}
          const blocks = Array.isArray(parsed.blocks)
            ? parsed.blocks
            : (Array.isArray(parsed.sections?.[0]?.blocks) ? parsed.sections[0].blocks : []);
          const chapterPath = path.join(intermediateDir, `${fileBase}.writer.ch-${index + 1}.json`);
          fs.writeFileSync(chapterPath, JSON.stringify({ title: String(section?.title || ""), blocks }, null, 2), "utf8");
          collected.push({ title: String(section?.title || ""), blocks });
          // runningState 更新（NB-4）：从本章实际生成的 blocks 提取首尾结论摘要与核心指标口径，
          // 而非只复制大纲 section.summary；图表编号游标按本章产出的图/表引用计数递增。
          const chapterState = summarizeChapterBlocks(section?.title, blocks);
          runningState.summaries.push(chapterState.summary);
          for (const metric of chapterState.metrics) {
            if (!runningState.metrics.includes(metric)) runningState.metrics.push(metric);
          }
          if (runningState.metrics.length > 24) runningState.metrics = runningState.metrics.slice(-24);
          const blockText = JSON.stringify(blocks);
          runningState.figureCursor += (blockText.match(/图\s*\d+/g) || []).length;
          runningState.tableCursor += (blockText.match(/表\s*\d+/g) || []).length;
        }
        const assembled = { sections: collected };
        const contentPath = path.join(intermediateDir, `${fileBase}.content.json`);
        fs.writeFileSync(contentPath, JSON.stringify(assembled, null, 2), "utf8");
        return {
          artifact: path.relative(workspace, contentPath).replace(/\\/g, "/"),
          content: assembled,
          checks: [`分章撰写 ${collected.length}/${outlineSections.length} 章（每章独立写盘，避免单次输出上限截断）`],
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
            '只输出 JSON：{"sections":[{"title":"章节标题","blocks":[{"type":"heading|paragraph|table","text":"…","rows":[[...]]}]}]}，不要输出其它内容。',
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
        if (!parsed) throw new Error(`Writer 未返回可解析的内容 JSON（${diagnoseUnparsable(retryRaw, { intermediateDir, fileBase, stage: "writer", workspace })}）`);
      }
      if (!parsed) throw new Error(`Writer 未返回可解析的内容 JSON（${diagnoseUnparsable(raw, { intermediateDir, fileBase, stage: "writer", workspace })}）`);
      const contentPath = path.join(intermediateDir, `${fileBase}.content.json`);
      fs.writeFileSync(contentPath, JSON.stringify(parsed, null, 2), "utf8");
      return {
        artifact: path.relative(workspace, contentPath).replace(/\\/g, "/"),
        content: parsed,
        checks: [normalizedFormat === "pptx" ? `撰写 ${parsed.slides?.length || 0} 页内容` : `撰写 ${parsed.sections?.length || 0} 章内容`],
      };
    });
    }

    // ---- Stage 3 Formatter（原生直写）+ Evaluator 回环（≤1 轮 revise）----
    let formatterResult = null;
    let evaluation = null;
    let reviseFailed = false;
    for (let round = 0; round <= (sourceBlocks ? 0 : 1); round += 1) {
      formatterResult = await runStage("formatter", async () => {
        if (signal?.aborted) throw new Error("流水线已取消");
        if (round > 0) {
          emit("pipeline_stage_started", { pipelineId, stage: "formatter", label: STAGE_LABELS.formatter, note: "revise 回环" });
        }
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
          const built = await buildPptxFromSlides(deliverablePath, slides, { profile: resolvedProfile });
          return { artifact: deliverableRelative, checks: [`原生生成 ${built.slides} 页`], built };
        }
        const blocks = sourceBlocks ? [...sourceBlocks] : assembleContentBlocks(content.content);
        if (!blocks.length) throw new Error("没有可排版的内容块");
        const useStyle = Boolean(sceneId || templateInfo || style || effectiveCover || toc || pageNumbers || resolvedProfile);
        // Phase 2：resolvedProfile 与 workspace 完整透传到 Formatter（四体字体/文首形态/目录/页眉页脚/三线表）。
        const built = await buildDocxFromBlocks(deliverablePath, blocks, useStyle ? { scene: sceneId, style, cover: effectiveCover, toc, pageNumbers, profile: resolvedProfile, workspace } : {});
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
        return { artifact: deliverableRelative, checks: [`原生生成 ${built.blocks} 个内容块`, ...(built.styled ? [`版式：${sceneId}`] : []), templateCheck, ...(built.postProcess || [])], built };
      });

      // ---- Stage 4 Evaluator：确定性检查（+ 可选模型语义复核）----
      evaluation = await runStage("evaluator", async () => {
        if (signal?.aborted) throw new Error("流水线已取消");
        const checks = [...(formatterResult.checks || [])];
        const issues = [];
        const deterministic = await evaluateGeneratedFile(deliverablePath, { format: normalizedFormat, outline: outline.outline });
        checks.push(...deterministic.checks);
        issues.push(...deterministic.issues);
        // 规则闸门（O-20）+ 模板覆盖率（O-15）+ OfficeCLI 自带检查（P0）。
        let qaPassed = true;
        let qaEnvironment = false;
        if (qa) {
          if (normalizedFormat === "docx") {
            const qaResult = await runDocxQa(deliverablePath, { structure: templateStructure, profile: resolvedProfile });
            checks.push(...qaResult.checks);
            if (!qaResult.passed) {
              qaPassed = false;
              issues.push(...qaResult.issues.map((item) => `[${item.rule}] ${item.message}`));
            }
          }
          // OfficeCLI 自带：view issues（17 类）+ validate（OpenXML schema）；
          // 临时目录不可写时 environment=true：validate 跳过，不当作文档错误触发 revise。
          const cliResult = await collectOfficeCliIssues(deliverablePath, { cwd: workspace });
          checks.push(...cliResult.checks);
          // blocked=产物被 Word/WPS 占用：与临时目录不可写同属"环境不可用"，不能据此 revise；
          // checks 里已带明确提示（qa_skipped_busy_artifact）。
          qaEnvironment = Boolean(cliResult.environment || cliResult.blocked);
          const cliErrors = cliResult.issues.filter((item) => item.severity === "error");
          const cliWarnings = cliResult.issues.filter((item) => item.severity !== "error");
          if (cliErrors.length) qaPassed = false;
          issues.push(...cliErrors.map((item) => `[${item.rule}] ${item.message}`));
          // 告警（如原生样式的 dangling basedOn）不塞进“待改进”，避免每次交付都列 20 条噪声。
          if (cliWarnings.length) checks.push(`officecli 告警 ${cliWarnings.length} 条（不阻塞）`);
        }
        // 写后风格 lint（方案 §4.3 接入点 ②）：A 类 error 影响验收，B 类只展示、不进 qaPassed。
        const lint = await runStyleLintOnFile(deliverablePath, { styleCard, sceneId, format: normalizedFormat, profile: resolvedProfile, exempt: styleLintExempt });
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
        let verdict = decidePipelineVerdict({ deterministic, qaPassed, qaEnvironment });
        if (modelReview && !sourceBlocks && deterministic.ok && runModelTask) {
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
              // 复核只能把 pass 拉低，不能把已发现的 revise/fail 抬回 pass。
              if (verdict === "pass" && reviewed !== "pass") {
                verdict = reviewed;
                issues.push("模型复核未通过（详见阶段事件）");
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
        return { status: verdict === "pass" ? "done" : verdict, checks, issues, verdict, qaStatus, styleLint: styleLintSummary };
      });

      if (evaluation.verdict === "pass" || evaluation.verdict === "fail" || round >= 1 || sourceBlocks) break;
      // revise → 回 Writer 补内容，再由 Formatter 重渲染（回环最多 1 轮）
      emit("pipeline_stage_finished", {
        pipelineId, stage: "writer", label: STAGE_LABELS.writer, status: "revise",
        checks: ["按验收意见补写内容"],
        issues: evaluation.issues.slice(0, 6),
      });
      // Phase 0（2026-12-16）：Revise 回补 goal/requirements/outline/styleCard/模板结构，
      // 并取消 JSON.stringify(content.content).slice(0, 6000) 硬截断——长文修订必须完整透传，
      // 否则后半部被腰斩、文档完整性丢失。
      const revisePrompt = normalizedFormat === "pptx"
        ? [
            `以下 PPT 内容验收未通过，请修订并补全后重新输出完整 JSON（格式不变，只输出 JSON）：`,
            `【目标】${goal}`,
            requirements ? `【要求】${requirements}` : "",
            `【大纲】${JSON.stringify(outline.outline)}`,
            styleCardPrompt,
            `【验收意见】${evaluation.issues.join("；").slice(0, 1200)}`,
            `【原内容】${JSON.stringify(content.content)}`,
          ].filter(Boolean).join("\n")
        : [
            `以下文档内容验收未通过，请修订并补全后重新输出完整 JSON（格式不变，只输出 JSON）：`,
            `【目标】${goal}`,
            requirements ? `【要求】${requirements}` : "",
            `【大纲】${JSON.stringify(outline.outline)}`,
            styleCardPrompt,
            templateStructure?.formatRules?.length
              ? `【模板格式规则】${templateStructure.formatRules.slice(0, 20).join("；")}`
              : "",
            templateStructure?.pitfalls?.length
              ? `【模板常见错误】${templateStructure.pitfalls.slice(0, 20).join("；")}`
              : "",
            `【验收意见】${evaluation.issues.join("；").slice(0, 1200)}`,
            `【原内容】${JSON.stringify(content.content)}`,
          ].filter(Boolean).join("\n");
      const revisedRaw = runModelTask ? await runModelTask(revisePrompt, { stage: "writer" }) : "";
      const revised = parseLooseJson(revisedRaw);
      if (revised) content.content = revised;
      else {
        // 修订不可解析时不再静默：落盘原始返回、标记 reviseFailed，并保留首稿。
        reviseFailed = true;
        evaluation.verdict = "revise";
        evaluation.reviseFailed = true;
        evaluation.issues = [...(evaluation.issues || []), "自动修订未返回可解析 JSON，已保留首稿"];
        emit("pipeline_stage_finished", {
          pipelineId, stage: "writer", label: STAGE_LABELS.writer, status: "revise_failed",
          error: `修订未返回可解析的内容 JSON（${diagnoseUnparsable(revisedRaw, { intermediateDir, fileBase, stage: `writer-revise-${round + 1}`, workspace })}）`.slice(0, 400),
        });
        break;
      }
    }

    finalStatus = evaluation?.verdict === "fail" ? "failed" : "completed";
    const finalVerdict = evaluation?.verdict || null;
    const verdictLabel = finalVerdict === "fail"
      ? "未通过验收"
      : reviseFailed
        ? "已生成首稿，自动修订未完成"
        : finalVerdict === "revise"
          ? "已生成，验收有未通过项"
          : "完成";
    const qaStatus = evaluation?.qaStatus || (qa ? "failed" : "skipped");
    emit("pipeline_finished", {
      pipelineId,
      status: finalStatus,
      deliverable: deliverableRelative,
      verdict: finalVerdict,
      verdictLabel,
      reviseFailed,
      checks: evaluation?.checks || [],
      issues: evaluation?.issues || [],
    });
    return {
      status: finalStatus,
      deliverable: fs.existsSync(deliverablePath) ? deliverableRelative : null,
      stages: stageResults,
      checks: evaluation?.checks || [],
      issues: evaluation?.issues || [],
      verdict: finalVerdict,
      verdictLabel,
      reviseFailed,
      qaStatus,
      outline: outline.outline,
      scene: { id: sceneId, label: sceneInfo?.label || sceneId },
      template: templateInfo ? { relPath: templateInfo.relPath, title: templateInfo.title } : null,
      profile: resolvedProfile ? { profileId: resolvedProfile.profileId, title: resolvedProfile.title, isFallback: Boolean(resolvedProfile.isFallback), matchedBy: resolvedProfile.matchedBy, candidateProfiles: resolvedProfile.candidateProfiles || [] } : null,
      clarification: null,
      source: sourceBlocks ? "markdown" : "model",
      styleLint: styleLintSummary,
    };
  } catch (error) {
    emit("pipeline_finished", {
      pipelineId,
      status: signal?.aborted ? "cancelled" : "failed",
      deliverable: fs.existsSync(deliverablePath) ? deliverableRelative : null,
      error: String(error?.message || error).slice(0, 600),
    });
    throw error;
  }
}
