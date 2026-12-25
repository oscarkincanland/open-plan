/**
 * 原生文档引擎（P1-A / P1-B / P2-C，方案 §5.4/§5.5）
 *
 * 用 Node 侧 OOXML 能力直接处理 .docx / .xlsx / .pptx，把最高频的
 * 「新建文档 / 读取文本大纲统计 / 全文查找替换」从外部 officecli 二进制分流出来
 * （消除进程冷启动与并发 1 瓶颈）；图表、透视表、修订跟踪、Morph 等长尾仍由 CLI 兜底。
 *
 * 对外契约（对模型透明）：
 *   - 工具名仍是 officecli，参数形状不变；本模块只做"这条命令能否原生执行"的判定与执行。
 *   - 结果与 runOfficecli 同形：{ code, stdout, stderr, text, json, command, engine:"native" }。
 *   - 未命中 / 原生异常一律返回 null（或由调用方回退 officecli），保证不因原生失败而中断。
 *
 * 路由矩阵（officeCapabilityMatrix，P2-C）：
 *   native: create(docx/xlsx/pptx)、view text|outline|stats(docx/pptx/xlsx)、
 *           set / --find --replace（docx，无修订跟踪时）
 *   cli:    get/query/batch/add/remove/move/swap/delete/import/export/open/close/save/
 *           validate/refresh/dump/watch、view 其余模式（html/svg/screenshot/annotated/
 *           issues/forms）、set 的属性/样式操作，以及图表/透视表/修订/Morph 等高级能力
 */
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { resolveFontSize, resolveLineSpacing, resolvePageMargins, cjkFirstLineTwips, PAGE_SIZE } from "./office规范/设计令牌.mjs";
import { calcTitleLayout, calcCoverSpacing } from "./office规范/封面布局.mjs";
import { selectCoverRecipe } from "./office规范/封面配方.mjs";
import { getScene } from "./office规范/场景选择.mjs";
import { postProcessDocx } from "./office规范/后处理.mjs";
import { isOfficialTailLine, isPlainLine, SALUTATION_EXCLUDE_RE, ATTACHMENT_LINE_RE } from "./office规范/文体要素.mjs";

const DOCX_EXT = /\.docx$/i;
const XLSX_EXT = /\.(?:xlsx|xls)$/i;
const PPTX_EXT = /\.pptx$/i;

/** 原生 Office 路径总开关；OAW_OFFICE_NATIVE=0 可完全退回 officecli。 */
export function isNativeOfficeEnabled() {
  return String(process.env.OAW_OFFICE_NATIVE || "1") !== "0";
}

/** 原生读取/写入的输出上限（防大文件淹没模型上下文）。 */
const MAX_NATIVE_TEXT_CHARS = 400_000;

// ---------------------------------------------------------------------------
// 能力矩阵（P2-C）：哪个格式、哪类操作原生 / 哪类必须 CLI
// ---------------------------------------------------------------------------

const NATIVE_VIEW_MODES = new Set(["text", "outline", "stats"]);

const CAPABILITY_MATRIX = Object.freeze({
  docx: Object.freeze({
    native: Object.freeze(["create", "create:styled", "view:text", "view:outline", "view:stats", "set:find_replace"]),
    requiresCli: Object.freeze(["get", "query", "batch", "add", "remove", "move", "swap", "delete", "import", "export", "open", "close", "save", "validate", "refresh", "dump", "watch", "view:html", "view:svg", "view:screenshot", "view:annotated", "view:issues", "view:forms", "set:style", "set:prop", "chart", "revision", "comment", "form", "protect", "pdf_export"]),
  }),
  xlsx: Object.freeze({
    native: Object.freeze(["create", "view:text", "view:outline", "view:stats"]),
    requiresCli: Object.freeze(["get", "query", "batch", "add", "remove", "move", "swap", "delete", "import", "export", "open", "close", "save", "validate", "refresh", "dump", "watch", "view:html", "view:svg", "view:screenshot", "view:annotated", "view:issues", "view:forms", "set", "chart", "pivot", "formula", "conditional_format", "sparkline", "pdf_export"]),
  }),
  pptx: Object.freeze({
    native: Object.freeze(["create", "view:text", "view:outline", "view:stats"]),
    requiresCli: Object.freeze(["get", "query", "batch", "add", "remove", "move", "swap", "delete", "import", "export", "open", "close", "save", "validate", "refresh", "dump", "watch", "view:html", "view:svg", "view:screenshot", "view:annotated", "view:issues", "view:forms", "set", "chart", "morph", "smartart", "ole", "media", "pdf_export"]),
  }),
});

/** 能力矩阵快照（诊断/路由说明用，P2-C）。 */
export function officeCapabilityMatrix() {
  return JSON.parse(JSON.stringify(CAPABILITY_MATRIX));
}

/** 只解析简单 --prop key=value（原生文本编辑用；复杂属性仍交 CLI）。 */
function simplePropMap(list = []) {
  const props = {};
  for (let i = 0; i < list.length; i += 1) {
    if (String(list[i]) !== "--prop") continue;
    const pair = String(list[i + 1] ?? "");
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    let value = pair.slice(eq + 1);
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    props[key] = value;
  }
  return props;
}

/**
 * 路由判定（P2-C）：这条命令是否必须交给 officecli。
 * @returns {{needsCli: boolean, reason: string}}
 */
export function needsCli(command, args = []) {
  const cmd = String(command || "").trim().toLowerCase();
  const list = Array.isArray(args) ? args.map(String) : [];
  switch (cmd) {
    case "create":
      // create 全格式原生（docx/xlsx/pptx）；--styled 表示带版式参数直写（O-17）
      return { needsCli: false, reason: list.includes("--styled") ? "create --styled 原生直写（含版式）" : "create 原生直写" };
    case "view": {
      const mode = String(list[2] || "").trim().toLowerCase();
      if (NATIVE_VIEW_MODES.has(mode)) return { needsCli: false, reason: `view ${mode} 原生读取` };
      return { needsCli: true, reason: `view ${mode || "(缺省)"} 需要 CLI 渲染/高保真输出` };
    }
    case "set": {
      const target = String(list[2] || "/").trim();
      const hasFind = list.some((t) => t === "--find");
      const hasReplace = list.some((t) => t === "--replace");
      const props = simplePropMap(list);
      if ((target === "/" || target === "") && hasFind && hasReplace && props.text === undefined) {
        return { needsCli: false, reason: "set 全文查找替换走原生（docx）" };
      }
      // 简单文本操作：段落正文/标题样式走原生；批注、修订、复杂格式仍走 CLI。
      if (/^\/body\/p\[\d+\]$/.test(target) && (props.text !== undefined || props.style !== undefined)) {
        return { needsCli: false, reason: "set 段落文本/样式走原生（docx）" };
      }
      return { needsCli: true, reason: "set 属性/样式/定点编辑需要 CLI 精确定位" };
    }
    case "add": {
      const target = String(list[2] || "").trim();
      const typeIndex = list.indexOf("--type");
      const type = typeIndex >= 0 ? String(list[typeIndex + 1] || "").toLowerCase() : "";
      const props = simplePropMap(list);
      if (type === "paragraph" && /^\/body(?:\/p\[\d+\])?$/.test(target) && props.text !== undefined) {
        return { needsCli: false, reason: "add 普通段落走原生（docx）" };
      }
      return { needsCli: true, reason: "add 图片/表格/批注等需要 CLI" };
    }
    default:
      return { needsCli: true, reason: `${cmd || "(未知)"} 由 officecli 兜底` };
  }
}

// ---------------------------------------------------------------------------
// 结果构造：与 runOfficecliOnce 同形
// ---------------------------------------------------------------------------

function nativeResult(command, { text = "", json = null, code = 0 } = {}) {
  return {
    code,
    stdout: text,
    stderr: "",
    text,
    json,
    command: command.map(String),
    engine: "native",
  };
}

function xmlEscape(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function xmlUnescape(value) {
  return String(value ?? "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** 工作区内相对路径解析；越界返回 null（交回上层 CLI 校验报错）。 */
function resolveInWorkspace(file, cwd) {
  const root = path.resolve(cwd);
  const target = path.resolve(root, String(file || ""));
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) return null;
  return target;
}

function capText(text) {
  const value = String(text || "");
  if (value.length <= MAX_NATIVE_TEXT_CHARS) return value;
  return `${value.slice(0, MAX_NATIVE_TEXT_CHARS)}\n…（原生读取截断：全文 ${value.length} 字符，仅显示前 ${MAX_NATIVE_TEXT_CHARS}）`;
}

// ---------------------------------------------------------------------------
// docx：段落抽取 / 大纲 / 统计 / 全文替换
// ---------------------------------------------------------------------------

/** 解析 word/document.xml 的段落序列：文本 + 段落样式（大纲级别判定用）。 */
function docxParagraphs(documentXml) {
  const paragraphs = [];
  const pattern = /<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  for (const match of String(documentXml || "").matchAll(pattern)) {
    const block = match[0];
    const texts = [...block.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => xmlUnescape(m[1]));
    const style = block.match(/<w:pStyle\s+w:val="([^"]+)"/)?.[1] || "";
    const hasRevision = /<w:(?:ins|del)\s/.test(block);
    paragraphs.push({ text: texts.join(""), style, hasRevision });
  }
  return paragraphs;
}

function headingLevel(style) {
  const match = String(style || "").match(/^(?:heading|Heading|标题)\s*([1-9])$/i) || String(style || "").match(/^Heading([1-9])$/i);
  return match ? Number(match[1]) : 0;
}

function countWords(text) {
  const cjk = (String(text).match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const latin = (String(text).match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length;
  return cjk + latin;
}

function docxViewText(documentXml) {
  const paragraphs = docxParagraphs(documentXml);
  return capText(paragraphs.map((p) => p.text).join("\n").replace(/\n{3,}/g, "\n\n").trimEnd());
}

function docxViewOutline(documentXml) {
  const lines = [];
  for (const p of docxParagraphs(documentXml)) {
    const level = headingLevel(p.style);
    if (level && p.text.trim()) lines.push(`${"#".repeat(Math.min(level, 6))} ${p.text.trim()}`);
  }
  return capText(lines.join("\n"));
}

function docxViewStats(documentXml) {
  const paragraphs = docxParagraphs(documentXml);
  const fullText = paragraphs.map((p) => p.text).join("\n");
  const stats = {
    format: "docx",
    paragraphs: paragraphs.length,
    nonEmptyParagraphs: paragraphs.filter((p) => p.text.trim()).length,
    words: countWords(fullText),
    characters: fullText.length,
    headings: paragraphs.filter((p) => headingLevel(p.style)).length,
    tables: (String(documentXml).match(/<w:tbl>/g) || []).length,
    images: (String(documentXml).match(/<w:drawing[ >]/g) || []).length,
    comments: (String(documentXml).match(/<w:commentReference\s/g) || []).length,
    revisions: /<w:(?:ins|del)\s/.test(String(documentXml)) ? true : false,
  };
  return { text: JSON.stringify(stats, null, 2), json: stats };
}

/**
 * docx 全文查找替换（run 感知）：
 *  - 查找词落在单个 w:t 内 → 原位替换（最常见，零格式损耗）；
 *  - 跨 run（被拼写检查/输入法切散）→ 段落合并为单 run（保留首个 run 的 rPr）；
 *    段内含图片/OLE/修订标记时放弃原生（返回 null，交 CLI），避免破坏内容。
 * @returns {Promise<null|{code,text,json,command,engine}>} null = 原生不支持，交回 CLI
 */
async function docxReplaceText(file, findText, replaceText) {
  const buffer = await fs.promises.readFile(file);
  const zip = await JSZip.loadAsync(buffer);
  const entry = zip.file("word/document.xml");
  if (!entry) return null;
  const xml = await entry.async("string");
  if (/<w:(?:ins|del)\s/.test(xml)) return null; // 修订跟踪文档交 CLI（能力矩阵：revision→cli）

  let replaced = 0;
  const findEscaped = xmlEscape(findText);
  const replaceEscaped = xmlEscape(replaceText);

  const rewritten = xml.replace(/<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (paragraph) => {
    const texts = [...paragraph.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]);
    const fullText = xmlUnescape(texts.join(""));
    if (!fullText || !fullText.includes(findText)) return paragraph;

    // 情形 1：单个 w:t 原位替换
    if (texts.some((t) => xmlUnescape(t).includes(findText))) {
      replaced += 1;
      return paragraph.replace(/(<w:t(?:\s[^>]*)?>)([\s\S]*?)(<\/w:t>)/g, (whole, open, content, close) => {
        const plain = xmlUnescape(content);
        if (!plain.includes(findText)) return whole;
        return `${open}${xmlEscape(plain.split(findText).join(replaceText))}${close}`;
      });
    }

    // 情形 2：跨 run 替换 —— 段内有图片/OLE 等非文本内容时放弃，避免合并丢内容
    if (/<w:(?:drawing|pict|object|hyperlink)[ >/]/.test(paragraph)) return paragraph;

    // 合并段落 runs 为单 run（保留首个带 rPr 的 run 属性与段落属性 pPr）
    replaced += 1;
    const pPr = paragraph.match(/<w:pPr\b[\s\S]*?<\/w:pPr>/)?.[0] || "";
    const rPr = paragraph.match(/<w:rPr\b[\s\S]*?<\/w:rPr>/)?.[0] || "";
    const preserve = /\s/.test(fullText) ? ' xml:space="preserve"' : "";
    const openTag = paragraph.match(/^<w:p\b[^>]*>/)?.[0] || "<w:p>";
    return `${openTag}${pPr}<w:r>${rPr}<w:t${preserve}>${xmlEscape(fullText.split(findText).join(replaceText))}</w:t></w:r></w:p>`;
  });

  if (!replaced) {
    return nativeResult(["set", path.basename(file), "/", "--find", findText, "--replace", replaceText], {
      text: `未找到需要替换的文本：${findText}`,
      json: { engine: "native", file: path.basename(file), replaced: 0 },
    });
  }
  // 把改写后的 document.xml 写回 ZIP（关键步骤：只在内存里替换不会落盘）
  zip.file("word/document.xml", rewritten);
  const output = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  await fs.promises.writeFile(file, output);
  return nativeResult(["set", path.basename(file), "/", "--find", findText, "--replace", replaceText], {
    text: `已完成原生替换：${replaced} 个段落（find=${findText} → replace=${replaceText}）`,
    json: { engine: "native", file: path.basename(file), replaced, find: findText, replace: replaceText },
  });
}

// ---------------------------------------------------------------------------
// docx：简单段落文本/样式编辑（原生；批注/修订/复杂格式仍走 CLI）
// ---------------------------------------------------------------------------

function docxParagraphBlocks(xml) {
  const blocks = [];
  const pattern = /<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  for (const match of String(xml || "").matchAll(pattern)) {
    blocks.push({ start: match.index, end: match.index + match[0].length, xml: match[0] });
  }
  return blocks;
}

function docxParagraphParts(blockXml) {
  return {
    pPr: blockXml.match(/<w:pPr\b[\s\S]*?<\/w:pPr>|<w:pPr\b[^>]*\/>/)?.[0] || "",
    rPr: blockXml.match(/<w:rPr\b[\s\S]*?<\/w:rPr>|<w:rPr\b[^>]*\/>/)?.[0] || "",
  };
}

function applyParagraphStyle(pPr, style) {
  const value = xmlEscape(style);
  if (!pPr) return `<w:pPr><w:pStyle w:val="${value}"/></w:pPr>`;
  if (/<w:pStyle\b[^>]*\/>/.test(pPr)) return pPr.replace(/<w:pStyle\b[^>]*\/>/, `<w:pStyle w:val="${value}"/>`);
  if (/<w:pPr\b[^>]*>/.test(pPr)) return pPr.replace(/(<w:pPr\b[^>]*>)/, `$1<w:pStyle w:val="${value}"/>`);
  return `<w:pPr><w:pStyle w:val="${value}"/></w:pPr>`;
}

function buildDocxParagraph(text, { style = "", template = null } = {}) {
  const parts = template ? docxParagraphParts(template) : { pPr: "", rPr: "" };
  const pPr = style ? applyParagraphStyle(parts.pPr, style) : parts.pPr;
  const preserve = /\s/.test(String(text)) ? ' xml:space="preserve"' : "";
  return `<w:p>${pPr}<w:r>${parts.rPr}<w:t${preserve}>${xmlEscape(text)}</w:t></w:r></w:p>`;
}

async function writeDocxXml(file, zip, xml) {
  zip.file("word/document.xml", xml);
  const output = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  await fs.promises.writeFile(file, output);
}

async function docxEditParagraph(file, pathLink, props) {
  const index = Number(String(pathLink).match(/\[(\d+)\]/)?.[1] || 0);
  if (!index) return null;
  const buffer = await fs.promises.readFile(file);
  const zip = await JSZip.loadAsync(buffer);
  const entry = zip.file("word/document.xml");
  if (!entry) return null;
  let xml = await entry.async("string");
  if (/<w:(?:ins|del)\s/.test(xml)) return null; // 修订跟踪交 CLI
  const blocks = docxParagraphBlocks(xml);
  const block = blocks[index - 1];
  if (!block) {
    return nativeResult(["set", path.basename(file), pathLink, "--prop", `text=${props.text ?? ""}`], {
      code: 1,
      text: `段落不存在：${pathLink}（文档共 ${blocks.length} 个段落）`,
      json: { engine: "native", file: path.basename(file), error: "paragraph_not_found", paragraphs: blocks.length },
    });
  }
  let nextParagraph = block.xml;
  if (props.text !== undefined) {
    const style = props.style !== undefined ? String(props.style) : "";
    nextParagraph = buildDocxParagraph(String(props.text), { style, template: block.xml });
  } else if (props.style !== undefined) {
    const pPr = applyParagraphStyle(docxParagraphParts(block.xml).pPr, String(props.style));
    if (/<w:pPr\b[\s\S]*?<\/w:pPr>/.test(block.xml)) {
      nextParagraph = block.xml.replace(/<w:pPr\b[\s\S]*?<\/w:pPr>/, pPr);
    } else {
      nextParagraph = block.xml.replace(/(<w:p\b[^>]*>)/, `$1${pPr}`);
    }
  }
  xml = `${xml.slice(0, block.start)}${nextParagraph}${xml.slice(block.end)}`;
  await writeDocxXml(file, zip, xml);
  return nativeResult(["set", path.basename(file), pathLink, "--prop", `text=${props.text ?? ""}`], {
    text: `已原生更新段落 ${pathLink}`,
    json: { engine: "native", file: path.basename(file), paragraph: index, text: props.text ?? null, style: props.style ?? null },
  });
}

async function docxAddParagraph(file, targetLink, props) {
  const buffer = await fs.promises.readFile(file);
  const zip = await JSZip.loadAsync(buffer);
  const entry = zip.file("word/document.xml");
  if (!entry) return null;
  let xml = await entry.async("string");
  if (/<w:(?:ins|del)\s/.test(xml)) return null;
  const blocks = docxParagraphBlocks(xml);
  const indexMatch = String(targetLink).match(/\[(\d+)\]/);
  const index = indexMatch ? Number(indexMatch[1]) : 0;
  if (indexMatch && (!index || index > blocks.length)) {
    return nativeResult(["add", path.basename(file), targetLink, "--type", "paragraph"], {
      code: 1,
      text: `段落不存在：${targetLink}（文档共 ${blocks.length} 个段落）`,
      json: { engine: "native", file: path.basename(file), error: "paragraph_not_found", paragraphs: blocks.length },
    });
  }
  const template = index ? blocks[index - 1]?.xml : blocks[blocks.length - 1]?.xml || "";
  const paragraph = buildDocxParagraph(String(props.text ?? ""), { style: props.style !== undefined ? String(props.style) : "", template });
  if (index) {
    const block = blocks[index - 1];
    xml = `${xml.slice(0, block.end)}${paragraph}${xml.slice(block.end)}`;
  } else {
    const sect = xml.search(/<w:sectPr\b/);
    if (sect >= 0) xml = `${xml.slice(0, sect)}${paragraph}${xml.slice(sect)}`;
    else xml = xml.replace("</w:body>", `${paragraph}</w:body>`);
  }
  await writeDocxXml(file, zip, xml);
  return nativeResult(["add", path.basename(file), targetLink, "--type", "paragraph"], {
    text: `已原生插入段落：${targetLink}`,
    json: { engine: "native", file: path.basename(file), after: index || null, text: props.text ?? null, style: props.style ?? null },
  });
}

// ---------------------------------------------------------------------------
// pptx：幻灯片文本抽取
// ---------------------------------------------------------------------------

async function pptxSlides(file) {
  const zip = await JSZip.loadAsync(await fs.promises.readFile(file));
  const names = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/slide(\d+)/)?.[1] || 0) - Number(b.match(/slide(\d+)/)?.[1] || 0));
  const slides = [];
  for (const name of names) {
    const xml = await zip.file(name).async("string");
    const shapes = [...xml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>/g)].map((m) => [...m[0].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((t) => xmlUnescape(t[1])).join(""));
    // 表格文本（a:tbl 内的 a:t 不在 p:sp 里，读取时一并抽出）
    const tableTexts = [...xml.matchAll(/<a:tbl\b[\s\S]*?<\/a:tbl>/g)].map((m) =>
      [...m[0].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((t) => xmlUnescape(t[1])).join(" ").trim());
    const texts = [...shapes, ...tableTexts].filter((t) => t.trim());
    const tables = (xml.match(/<a:tbl>/g) || []).length;
    const images = (xml.match(/<p:pic\b/g) || []).length;
    slides.push({ index: Number(name.match(/slide(\d+)/)?.[1] || 0), texts, tables, images });
  }
  return slides;
}

async function pptxViewText(file) {
  const slides = await pptxSlides(file);
  const lines = [];
  for (const slide of slides) {
    lines.push(`--- 幻灯片 ${slide.index} ---`);
    lines.push(...slide.texts);
  }
  return capText(lines.join("\n"));
}

async function pptxViewOutline(file) {
  const slides = await pptxSlides(file);
  const lines = slides.map((slide) => `- 幻灯片 ${slide.index}：${(slide.texts[0] || "（无标题）").trim().slice(0, 80)}`);
  return capText(lines.join("\n"));
}

async function pptxViewStats(file) {
  const slides = await pptxSlides(file);
  const stats = {
    format: "pptx",
    slides: slides.length,
    shapes: slides.reduce((sum, s) => sum + s.texts.length + s.images, 0),
    textItems: slides.reduce((sum, s) => sum + s.texts.length, 0),
    tables: slides.reduce((sum, s) => sum + s.tables, 0),
    images: slides.reduce((sum, s) => sum + s.images, 0),
  };
  return { text: JSON.stringify(stats, null, 2), json: stats };
}

// ---------------------------------------------------------------------------
// xlsx：工作表读取
// ---------------------------------------------------------------------------

async function loadWorkbook(file) {
  const mod = await import("xlsx");
  const XLSX = mod.default || mod;
  return { XLSX, workbook: XLSX.readFile(file, { cellText: true, cellDates: true }) };
}

async function xlsxViewText(file) {
  const { XLSX, workbook } = await loadWorkbook(file);
  const sections = workbook.SheetNames.map((name) => {
    const sheet = workbook.Sheets[name];
    return `## ${name}\n${XLSX.utils.sheet_to_csv(sheet, { FS: "\t" })}`;
  });
  return capText(sections.join("\n\n").trimEnd());
}

async function xlsxViewOutline(file) {
  const { workbook } = await loadWorkbook(file);
  const lines = workbook.SheetNames.map((name) => {
    const ref = workbook.Sheets[name]?.["!ref"] || "空表";
    return `- ${name}（${ref}）`;
  });
  return capText(lines.join("\n"));
}

async function xlsxViewStats(file) {
  const { XLSX, workbook } = await loadWorkbook(file);
  const sheets = workbook.SheetNames.map((name) => {
    const sheet = workbook.Sheets[name] || {};
    const ref = String(sheet["!ref"] || "");
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" });
    return {
      name,
      range: ref || null,
      rows: rows.length,
      cols: rows.reduce((max, row) => Math.max(max, row.length), 0),
      cells: rows.reduce((sum, row) => sum + row.filter((cell) => String(cell ?? "").trim()).length, 0),
    };
  });
  const stats = { format: "xlsx", sheets: sheets.length, detail: sheets };
  return { text: JSON.stringify(stats, null, 2), json: stats };
}

// ---------------------------------------------------------------------------
// create：docx（docx@9）/ xlsx（xlsx@0.18）/ pptx（pptxgenjs，P1-B）
// ---------------------------------------------------------------------------

/** 仅拦截"新建文档/表格/演示文稿"纯创建命令；其它命令返回 null 交给 officecli。 */
export function canCreateNatively(args) {
  if (!Array.isArray(args) || !args.length) return null;
  if (String(args[0] || "").trim().toLowerCase() !== "create") return null;
  const file = String(args[1] || "").trim();
  if (!file) return null;
  if (DOCX_EXT.test(file)) return { file, format: "docx" };
  if (XLSX_EXT.test(file)) return { file, format: "xlsx" };
  if (PPTX_EXT.test(file)) return { file, format: "pptx" };
  return null;
}

/**
 * 标准样式集（计划 2026-10-31-003 / N-04）。
 *
 * 背景：docx@9 默认只生成 Title/Heading1-6 等 16 个样式，**没有 Normal**。
 * 实测 run_05198175 里模型先 `create` 文档、再用 `set --prop style=Normal` 正文，
 * 于是报 "Style 'Normal' not found"；随后改用 `raw-set` 手写 styles.xml XPath，
 * 连环失败 7 次并最终把 OOXML 写坏（Malformed XML）。
 *
 * 这里在建档时预置一套交通规划常用样式（正文/标题 1-4/标题/目录/页眉页脚），
 * 让模型可以直接引用样式 id，不必手写 styles.xml。
 */
export const STANDARD_DOCX_STYLE_IDS = Object.freeze([
  "Normal", "Heading1", "Heading2", "Heading3", "Heading4",
  "Title", "TOC1", "TOC2", "Header", "Footer",
]);

/**
 * docx@9 默认生成的样式 id（探针实测）。
 *
 * 关键：Heading1-6 / Title 等**已经存在**于默认样式集里。若把它们再写进
 * `paragraphStyles`，styles.xml 会出现重复的 styleId，OfficeCLI 读文档时
 * 直接抛 "An item with the same key has already been added. Key: Heading1"，
 * 整份文档的 view issues / validate 全废（实测踩过）。
 *
 * 因此：内置样式走 `default.*` 覆盖（改的是同一份定义，不会重复），
 * 只有默认集里没有的（Normal / TOC1 / TOC2 / Header / Footer）才用 paragraphStyles 新增。
 */
export const DOCX_BUILTIN_STYLE_IDS = Object.freeze([
  "Title", "Heading1", "Heading2", "Heading3", "Heading4", "Heading5", "Heading6",
  "Strong", "ListParagraph", "Hyperlink", "FootnoteReference", "FootnoteText",
  "FootnoteTextChar", "EndnoteReference", "EndnoteText", "EndnoteTextChar",
]);

/**
 * 构建 docx 的 styles 配置。
 *
 * @param {object} [opts] { scene } 场景参数，决定字号/字体/行距
 */
export function buildStandardDocxStyles(opts = {}) {
  const scene = typeof opts.scene === "string" ? getScene(opts.scene) : opts.scene || getScene("report");
  const bodyPt = resolveFontSize(opts.bodyPt ?? scene?.font?.bodyPt, 12);
  const h1Pt = resolveFontSize(opts.h1Pt ?? scene?.font?.h1Pt, 16);
  const h2Pt = resolveFontSize(opts.h2Pt ?? scene?.font?.h2Pt, 14);
  const h3Pt = resolveFontSize(opts.h3Pt ?? scene?.font?.h3Pt, 14);
  const line = resolveLineSpacing(opts.line ?? scene?.spacing?.line, "normal");
  const bodyFont = opts.bodyFont || scene?.font?.body || "SimSun";
  const headingFont = opts.headingFont || scene?.font?.heading || "SimHei";
  const firstLine = Number(opts.firstLine ?? scene?.spacing?.firstLine ?? 480) || 0;

  const run = (font, pt, bold = false) => ({
    font: { ascii: font, eastAsia: font, hAnsi: font },
    size: pt.halfPoints,
    bold,
  });
  const spacing = { line: line.line, lineRule: line.rule };
  const smallRun = { font: { ascii: bodyFont, eastAsia: bodyFont, hAnsi: bodyFont }, size: bodyPt.halfPoints - 2 };

  return {
    // ---- 内置样式：覆盖 docx 的默认定义（不会产生重复 styleId）----
    default: {
      document: { run: run(bodyFont, bodyPt), paragraph: { spacing } },
      title: {
        run: run(headingFont, h1Pt, true),
        paragraph: { alignment: "center", spacing: { before: 240, after: 240 } },
      },
      heading1: {
        run: run(headingFont, h1Pt, true),
        paragraph: { spacing: { ...spacing, before: 240, after: 120 }, outlineLevel: 0 },
      },
      heading2: {
        run: run(headingFont, h2Pt, true),
        paragraph: { spacing: { ...spacing, before: 200, after: 100 }, outlineLevel: 1 },
      },
      heading3: {
        run: run(headingFont, h3Pt, true),
        paragraph: { spacing: { ...spacing, before: 160, after: 80 }, outlineLevel: 2 },
      },
      heading4: {
        run: run(headingFont, h3Pt, true),
        paragraph: { spacing: { ...spacing, before: 140, after: 70 }, outlineLevel: 3 },
      },
    },
    // ---- 默认集里没有的样式：新增 ----
    paragraphStyles: [
      {
        // 2026-11-29：Normal 不能 basedOn 自己——OfficeCLI 会报
        // "basedOn cycle: Normal -> Normal"（本次实测 15 条），结构验收永远有噪声。
        id: "Normal", name: "Normal", next: "Normal", quickFormat: true,
        run: run(bodyFont, bodyPt),
        paragraph: { spacing, indent: firstLine ? { firstLine } : undefined },
      },
      {
        id: "TOC1", name: "toc 1", basedOn: "Normal", next: "Normal",
        run: run(bodyFont, bodyPt, true),
        paragraph: { spacing, indent: {} },
      },
      {
        id: "TOC2", name: "toc 2", basedOn: "Normal", next: "Normal",
        run: run(bodyFont, bodyPt),
        paragraph: { spacing, indent: { left: 420 } },
      },
      {
        id: "Header", name: "header", basedOn: "Normal", next: "Normal",
        run: smallRun,
        paragraph: { alignment: "center", spacing, indent: {} },
      },
      {
        id: "Footer", name: "footer", basedOn: "Normal", next: "Normal",
        run: smallRun,
        paragraph: { alignment: "center", spacing, indent: {} },
      },
    ],
    // 2026-11-29：docx 默认字符样式（Hyperlink / Footnote* / Endnote*）都以
    // DefaultParagraphFont 为基，但我们自定义 styles 时它不会被生成，
    // OfficeCLI 遂报 5 条 "Dangling basedOn reference"（本次实测）。
    // 显式补上这一个字符样式即可让整条引用链闭合。
    characterStyles: [
      { id: "DefaultParagraphFont", name: "Default Paragraph Font" },
    ],
  };
}

async function createNativeDocx(target, opts = {}) {
  const { Document, Packer, Paragraph } = await import("docx");
  const styles = opts.noStyles ? undefined : buildStandardDocxStyles(opts);
  const doc = new Document({
    ...(styles ? { styles } : {}),
    sections: [{ children: [new Paragraph("")] }],
  });
  const buffer = await Packer.toBuffer(doc);
  await fs.promises.writeFile(target, buffer);
}

async function createNativeXlsx(target) {
  const mod = await import("xlsx");
  const XLSX = mod.default || mod;
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([[]]), "Sheet1");
  XLSX.writeFile(workbook, target);
}

async function createNativePptx(target) {
  // P1-B：pptxgenjs 生成有效的基础 .pptx（零幻灯片的空演示文稿）。
  const mod = await import("pptxgenjs");
  const PptxGenJS = mod.default || mod;
  const pptx = new PptxGenJS();
  pptx.author = "Open Plan";
  pptx.company = "Open Plan";
  pptx.title = path.basename(target).replace(/\.pptx$/i, "");
  const buffer = await pptx.write({ outputType: "nodebuffer" });
  await fs.promises.writeFile(target, Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));
}

/**
 * P2-A Formatter：按结构化大纲（每页 { title, bullets[], table?{headers,rows} }）原生生成 .pptx。
 * 这是"生成 PPT 初稿"高频场景的原生直写路径——每步产物可检查，Evaluator 复用 view stats 校验。
 * @returns {{file:string, slides:number, engine:"native"}}
 */
/** PPT 主题色板（Phase 2：4 套汇报主题，对应 profile.layout.pptx.palettes）。 */
const PPT_THEMES = Object.freeze({
  "deep-blue": Object.freeze({ name: "深蓝", primary: "1F4E79", accent: "2E75B6", light: "DCE6F1", background: "FFFFFF" }),
  "china-red": Object.freeze({ name: "中国红", primary: "8C1C13", accent: "C00000", light: "FBE4E4", background: "FFFDF8" }),
  "ink-green": Object.freeze({ name: "墨绿", primary: "1B5E5A", accent: "2F5D50", light: "E2EFEA", background: "F3F8F6" }),
  "blue-gray": Object.freeze({ name: "蓝灰", primary: "37474F", accent: "607D8B", light: "ECEFF1", background: "F7F8FA" }),
});

/**
 * pptx 结构后处理（pptxgenjs 4.x 已知问题，officecli validate 会报错）：
 *   1. [Content_Types].xml 声明了 slideMaster2/3/4 但未落盘 → 删除这些悬空 Override；
 *   2. presentation.xml 的 notesMasterIdLst 被写到了 sldIdLst 之后（违反 CT_Presentation 顺序）→ 移到 sldIdLst 之前。
 */
async function postProcessPptx(file) {
  const buffer = await fs.promises.readFile(file);
  const zip = await JSZip.loadAsync(buffer);
  let changed = false;

  const ctEntry = zip.file("[Content_Types].xml");
  if (ctEntry) {
    let ct = await ctEntry.async("string");
    const existing = new Set(Object.keys(zip.files));
    const next = ct.replace(/<Override\s+PartName="([^"]+)"[^>]*\/>/g, (whole, name) => {
      const key = String(name).replace(/^\//, "");
      return existing.has(key) ? whole : "";
    });
    if (next !== ct) { zip.file("[Content_Types].xml", next); changed = true; }
  }

  const presEntry = zip.file("ppt/presentation.xml");
  if (presEntry) {
    let pres = await presEntry.async("string");
    const notes = pres.match(/<p:notesMasterIdLst>[\s\S]*?<\/p:notesMasterIdLst>/);
    if (notes) {
      const without = pres.replace(notes[0], "");
      const sldIdx = without.indexOf("<p:sldIdLst>");
      pres = sldIdx >= 0 ? `${without.slice(0, sldIdx)}${notes[0]}${without.slice(sldIdx)}` : without;
      zip.file("ppt/presentation.xml", pres);
      changed = true;
    }
  }

  if (changed) {
    const out = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    await fs.promises.writeFile(file, out);
  }
  return changed;
}

/**
 * 按结构化大纲生成 .pptx（P1-B / P2-A）。
 * 无 options 时保持旧版行为（28pt 标题 / 16pt 要点 / 12pt 表格）；
 * 传 options.profile（layout.pptx）时按 4 套主题 + ≥18pt 正文下限 + 5 种页型渲染。
 * 页型：slide.layout 取 cover | toc | divider | content | ending，缺省 content。
 * @returns {{file:string, slides:number, engine:"native"}}
 */
export async function buildPptxFromSlides(target, slides = [], options = {}) {
  const mod = await import("pptxgenjs");
  const PptxGenJS = mod.default || mod;
  const pptx = new PptxGenJS();
  pptx.author = "Open Plan";
  pptx.company = "Open Plan";
  pptx.title = path.basename(target).replace(/\.pptx$/i, "");

  const pprofile = options.profile || null;
  const playout = pprofile?.layout?.pptx || null;
  const theme = playout && PPT_THEMES[String(playout.palettes?.[0] || "")] ? PPT_THEMES[String(playout.palettes[0])]
    : PPT_THEMES["deep-blue"];
  const fontFloor = Number(playout?.fontFloorPt) > 0 ? Number(playout.fontFloorPt) : 18;
  const titleFloor = Number(playout?.titleFloorPt) > 0 ? Number(playout.titleFloorPt) : Math.max(24, fontFloor);
  const coverFloor = Number(playout?.coverFloorPt) > 0 ? Number(playout.coverFloorPt) : Math.max(36, fontFloor);
  const tableFloor = Number(playout?.tableFloorPt) > 0 ? Number(playout.tableFloorPt) : Math.max(14, fontFloor - 2);
  const slidesWithLayout = Array.isArray(slides) ? slides : [];

  for (const slide of slidesWithLayout) {
    const page = pptx.addSlide();
    if (playout) page.background = { color: theme.background };
    const layout = String(slide?.layout || slide?.type || "content").toLowerCase();
    const title = String(slide?.title || "").trim();
    const bullets = (Array.isArray(slide?.bullets) ? slide.bullets : []).map((item) => String(item || "").trim()).filter(Boolean);
    const table = slide?.table && Array.isArray(slide.table.headers) ? slide.table : null;

    if (!playout) {
      // ---- 旧版（无 profile）----
      if (title) page.addText(title, { x: 0.6, y: 0.4, w: 8.8, h: 0.9, fontSize: 28, bold: true });
      if (bullets.length) {
        page.addText(bullets.map((text) => ({ text, options: { bullet: true, breakLine: true } })), { x: 0.9, y: 1.5, w: 8.2, h: 3.6, fontSize: 16, lineSpacingMultiple: 1.2 });
      }
      if (table) {
        page.addTable([table.headers.map((cell) => ({ text: String(cell ?? ""), options: { bold: true } })), ...table.rows.map((row) => (Array.isArray(row) ? row : [row]).map((cell) => ({ text: String(cell ?? "") })))], { x: 0.9, y: bullets.length ? 4.2 : 1.6, w: 8.2, fontSize: 12, border: { type: "solid", color: "D9D9D9" } });
      }
      if (!title && !bullets.length && !table) page.addText("", { x: 0.6, y: 0.4 });
      continue;
    }

    // ---- 5 种母版页型 ----
    if (layout === "cover") {
      page.addText(title || "汇报标题", { x: 0.8, y: 2.2, w: 8.4, h: 1.6, fontSize: coverFloor, bold: true, color: theme.primary, align: "center" });
      const subtitle = String(slide?.subtitle || "").trim();
      if (subtitle) page.addText(subtitle, { x: 1.2, y: 3.9, w: 7.6, h: 0.6, fontSize: Math.max(18, fontFloor), color: theme.accent, align: "center" });
      const metaLines = Array.isArray(slide?.metaLines) ? slide.metaLines : [];
      metaLines.forEach((meta, i) => page.addText(String(meta || ""), { x: 1.2, y: 4.7 + i * 0.5, w: 7.6, h: 0.5, fontSize: Math.max(16, fontFloor - 2), color: "444444", align: "center" }));
    } else if (layout === "divider") {
      page.addText(title || "章节", { x: 0.8, y: 2.6, w: 8.4, h: 1.6, fontSize: Math.max(48, coverFloor), bold: true, color: theme.primary, align: "center" });
      const subtitle = String(slide?.subtitle || "").trim();
      if (subtitle) page.addText(subtitle, { x: 1.2, y: 4.4, w: 7.6, h: 0.6, fontSize: Math.max(20, fontFloor + 2), color: theme.accent, align: "center" });
    } else if (layout === "ending") {
      page.addText(title || "汇报完毕", { x: 0.8, y: 2.8, w: 8.4, h: 1.4, fontSize: Math.max(36, coverFloor), bold: true, color: theme.primary, align: "center" });
      const subtitle = String(slide?.subtitle || "").trim();
      if (subtitle) page.addText(subtitle, { x: 1.2, y: 4.3, w: 7.6, h: 0.6, fontSize: Math.max(18, fontFloor), color: theme.accent, align: "center" });
    } else {
      // content / toc
      if (title) page.addText(title, { x: 0.6, y: 0.4, w: 8.8, h: 0.8, fontSize: titleFloor, bold: true, color: theme.primary });
      if (bullets.length) {
        page.addText(bullets.map((text) => ({ text, options: { bullet: { type: "bullet", color: theme.accent }, breakLine: true, color: "1A1A1A" } })), { x: 0.9, y: 1.5, w: 8.2, h: 4.2, fontSize: fontFloor, lineSpacingMultiple: 1.2 });
      }
      if (table) {
        page.addTable([table.headers.map((cell) => ({ text: String(cell ?? ""), options: { bold: true, color: "FFFFFF", fill: { color: theme.primary } } })), ...table.rows.map((row) => (Array.isArray(row) ? row : [row]).map((cell) => ({ text: String(cell ?? "") })))], { x: 0.9, y: bullets.length ? 4.4 : 1.6, w: 8.2, fontSize: tableFloor, border: { type: "solid", color: theme.light } });
      }
      if (!title && !bullets.length && !table) page.addText("", { x: 0.6, y: 0.4 });
    }
  }
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const buffer = await pptx.write({ outputType: "nodebuffer" });
  await fs.promises.writeFile(target, Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));
  await postProcessPptx(target);
  return { file: target, slides: slidesWithLayout.length, engine: "native" };
}

/**
 * 三级编号行（1.1.1 / 1.1.1.1）。
 *
 * 2026-11-29：模型常把「三级标题」写成普通行或整行加粗，而不是 `####`，
 * 结果在 Word 里退化成正文、也不再加粗（实测一份框架稿 147 个 1.1.1 全部丢样式）。
 * 这里只认**章节式**编号：首段 1–2 位、每段 1–3 位、至少两级点号、后接中文，
 * 避免把日期（2024.12.31）或版本号当成标题。
 *
 * 2026-12-14：导出给风格 lint（server/office规范/风格检查.mjs）复用，避免第二份编号判定。
 */
export function isNumberedHeading(text) {
  return /^\d{1,2}(?:\.\d{1,3}){2,3}[　\s]+[\u4e00-\u9fa5]/.test(String(text || ""));
}

/**
 * 行内样式确定性单趟解析：`` `code` ``、`**bold**`、`__bold__`、`*italic*`、`[label](url)`。
 * 孤立 `*` / `_` 原样保留为普通文本 run；NB-C：未闭合 `**` / `__` 不降级为单 `*` / `_` 起始，
 * 避免 `**未闭合 和 *半个` 误配对为斜体；解析结果保证顺序与原文一致。
 */
export function parseInlineRuns(text) {
  const source = String(text ?? "");
  const runs = [];
  let buf = "";
  const flush = () => { if (buf) { runs.push({ text: buf }); buf = ""; } };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "`") {
      const end = source.indexOf("`", i + 1);
      if (end > i) { flush(); runs.push({ text: source.slice(i + 1, end), code: true }); i = end + 1; continue; }
    }
    if (source.startsWith("**", i)) {
      const end = source.indexOf("**", i + 2);
      if (end > i + 2) { flush(); runs.push({ text: source.slice(i + 2, end), bold: true }); i = end + 2; continue; }
      buf += "**";
      i += 2;
      continue;
    }
    if (source.startsWith("__", i)) {
      const end = source.indexOf("__", i + 2);
      if (end > i + 2) { flush(); runs.push({ text: source.slice(i + 2, end), bold: true }); i = end + 2; continue; }
      buf += "__";
      i += 2;
      continue;
    }
    if (ch === "*") {
      const end = source.indexOf("*", i + 1);
      if (end > i + 1 && !source.slice(i + 1, end).includes("\n") && source[end + 1] !== "*") {
        flush();
        runs.push({ text: source.slice(i + 1, end), italics: true, italic: true });
        i = end + 1;
        continue;
      }
    }
    if (ch === "_") {
      const end = source.indexOf("_", i + 1);
      if (end > i + 1 && !source.slice(i + 1, end).includes("\n") && source[end + 1] !== "_") {
        flush();
        runs.push({ text: source.slice(i + 1, end), italics: true, italic: true });
        i = end + 1;
        continue;
      }
    }
    if (ch === "[") {
      const close = source.indexOf("](", i + 1);
      if (close > i) {
        const paren = source.indexOf(")", close + 2);
        if (paren > close) { flush(); runs.push({ text: source.slice(i + 1, close), link: source.slice(close + 2, paren) }); i = paren + 1; continue; }
      }
    }
    buf += ch;
    i += 1;
  }
  flush();
  return runs.length ? runs : [{ text: source }];
}

/** 剥离行内 Markdown，返回纯文本（供 block.text / PPT 要点消费）。 */
export function stripInlineMarkdown(text) {
  return parseInlineRuns(String(text ?? "")).map((run) => String(run.text ?? "")).join("");
}

/** 去掉 Markdown 强调标记，得到纯文本。 */
function stripFormatting(text) {
  return stripInlineMarkdown(text);
}

function isSalutationLine(text) {
  return /^[^。；\n]{2,40}[：:]\s*$/.test(String(text || "").trim());
}
function isDateLine(text) {
  const t = String(text || "").trim();
  return /^(?:[一二三四五六七八九十〇零]{2,4}|\d{4})年(?:[一二三四五六七八九十]{1,2}|\d{1,2})月(?:[一二三四五六七八九十]{1,3}|\d{1,2})日\s*$/.test(t)
    || /^\d{4}[-.\/]\d{1,2}[-.\/]\d{1,2}\s*$/.test(t);
}
function isOrgLine(text) {
  const t = String(text || "").trim();
  return t.length >= 2 && t.length <= 40 && !/[。；：:，,？?！!]/.test(t);
}

/** 章节式标题（第X章/第X条/纯编号）不作为文档主标题消费，避免把「第1章」误当成封面标题。 */
function isChapterLikeHeading(text) {
  const t = String(text || "").trim();
  return /^第[一二三四五六七八九十百千0-9]+[章节条]/.test(t) || /^\d+(?:\.\d+)*[\s　]/.test(t);
}

/** 按 profile.structure.frontMatter 识别顶格称谓与文末右对齐落款（机关/成文日期）。 */
function applyFrontMatterBlocks(blocks, frontMatter) {
  if (!frontMatter) return blocks;
  const result = [...blocks];
  if (frontMatter.salutation) {
    for (let i = 1; i < result.length; i += 1) {
      const b = result[i];
      if (b.type === "paragraph" && isSalutationLine(b.text)) { result[i] = { ...b, type: "salutation" }; break; }
    }
  }
  if (frontMatter.signatureBlock) {
    for (let i = result.length - 1; i >= 0; i -= 1) {
      const b = result[i];
      if (b.type === "paragraph" && isDateLine(b.text)) {
        result[i] = { ...b, type: "signature", role: "date" };
        for (let j = i - 1; j >= 0; j -= 1) {
          const prev = result[j];
          if (prev.type === "paragraph" && isOrgLine(prev.text)) { result[j] = { ...prev, type: "signature", role: "org" }; break; }
        }
        break;
      }
    }
  }
  return result;
}

export function markdownToBlocks(markdown, options) {
  const opts = options && typeof options === "object" ? options : {};
  const sceneId = String(opts.sceneId ?? "");
  const profile = opts.profile || null;
  const frontMatter = profile?.structure?.frontMatter && typeof profile.structure.frontMatter === "object"
    ? profile.structure.frontMatter : null;
  // 兼容：显式传 options 对象（含 profile / `{}`）时合并连续列表为 `{ type: "list", items }`（Phase 2），
  // 无参调用或仅 sceneId 调用时保持逐条 `list_item`（P0-2）。buildDocxFromBlocks / PPTX 均同时支持两种形态。
  const groupLists = opts.groupLists !== undefined
    ? Boolean(opts.groupLists)
    : Boolean(profile || (options !== undefined && options !== null && typeof options === "object" && !opts.sceneId));
  const lines = String(markdown || "").split(/\r?\n/);
  const blocks = [];
  let paragraph = [];
  let table = [];
  let codeLines = [];
  let codeLang = "";
  let inCodeFence = false;
  let nonEmptySeen = 0;
  let list = null; // { ordered:boolean, items:[{text,runs}] }
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const text = paragraph.join(" ").trim();
    // 普通正文段落同样解析行内 Markdown：产出干净 text（无裸 **、[label](url) 等）
    // 与 runs（加粗/斜体/代码/链接），供 docx 渲染与 pptx 消费；代码字面与孤立 * / _ 保留。
    if (text) blocks.push({ type: "paragraph", text: stripInlineMarkdown(text), runs: parseInlineRuns(text) });
    paragraph = [];
  };
  const flushTable = () => {
    if (table.length >= 2) {
      const rows = table.map((line) => line.replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim()));
      const data = rows.filter((row) => !row.every((cell) => !cell || /^:?-{2,}:?$/.test(cell)));
      if (data.length) blocks.push({ type: "table", rows: data });
    }
    table = [];
  };
  const flushCode = () => {
    if (!codeLines.length) { codeLang = ""; return; }
    blocks.push({ type: "code_block", lang: codeLang, lines: codeLines.slice(), text: codeLines.join("\n") });
    codeLines = [];
    codeLang = "";
  };
  const flushList = () => {
    if (!list) return;
    blocks.push({ type: "list", ordered: list.ordered, items: list.items });
    list = null;
  };
  const flushAll = () => { flushParagraph(); flushTable(); flushList(); };
  const boldOnly = (line) => {
    const match = String(line || "").match(/^\*\*(.+?)\*\*$|^__(.+?)__$/);
    return match ? String(match[1] ?? match[2] ?? "").trim() : "";
  };
  // 公文开头短行判定：主送机关（顶格称谓，全角冒号结尾）或发文字号。
  const isSalutation = (value) => isPlainLine(value) && /[：:]$/.test(value) && value.length <= 40 && !SALUTATION_EXCLUDE_RE.test(value) && !ATTACHMENT_LINE_RE.test(value);
  const isDocNumber = (value) => /〔\d{4}〕\d+\s*号$/.test(value);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    // 围栏开关：``` 切换 inCodeFence。
    if (/^```/.test(trimmed)) {
      if (inCodeFence) { flushCode(); inCodeFence = false; }
      else {
        flushAll();
        inCodeFence = true;
        codeLang = trimmed.replace(/^```/, "").trim();
        codeLines = [];
      }
      continue;
    }
    if (inCodeFence) {
      // 围栏内逐行收集，保留字面符号（#、**、< >）与行序，仅跳过语法解析。
      codeLines.push(line);
      continue;
    }
    if (!trimmed) { flushAll(); continue; }
    nonEmptySeen += 1;
    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushAll();
      // 文档标题占 H1，编号第 1/2/3 级分别落 H2/H3/H4；`#####` 及更深统一并到 H4。
      blocks.push({ type: "heading", text: stripFormatting(heading[2].trim()), level: Math.min(4, heading[1].length) });
      continue;
    }
    // 引用块：剥除 `>` 前缀。
    const quote = line.match(/^>\s?(.*)$/);
    if (quote && /^>/.test(trimmed)) {
      flushAll();
      const content = String(quote[1] ?? "").trim();
      if (content) blocks.push({ type: "blockquote", text: stripInlineMarkdown(content), runs: parseInlineRuns(content) });
      continue;
    }
    // 图片块：![alt](path)
    const image = trimmed.match(/^!\[([^\]]*)\]\(([^)\s]+)\)\s*$/);
    if (image) {
      flushAll();
      blocks.push({ type: "image", alt: image[1] || "", path: image[2] });
      continue;
    }
    // 列表：兼容 `1. 条目`（点号/右括号需空格）与 `2、条目`（中文顿号/全角点号可无空格）。
    const ul = line.match(/^(\s*)([-*+])\s+(.+)$/);
    const ol = line.match(/^(\s*)(\d{1,3}(?:[.)]\s+|[、．]\s*))(.+)$/);
    if (ul || ol) {
      flushParagraph();
      flushTable();
      const m = ul || ol;
      const content = String(m[3] ?? "").trim();
      if (!content) continue;
      const ordered = Boolean(ol);
      const runs = parseInlineRuns(content);
      const cleanText = runs.map((r) => r.text).join("");
      if (groupLists) {
        if (!list || list.ordered !== ordered) { flushList(); list = { ordered, items: [] }; }
        list.items.push({ text: cleanText, runs });
      } else {
        const indentLevel = Math.min(8, Math.floor(String(m[1] ?? "").replace(/\t/g, "  ").length / 2));
        blocks.push({
          type: "list_item",
          ordered,
          marker: String(m[2] ?? "").trim(),
          indentLevel,
          text: cleanText,
          runs,
        });
      }
      continue;
    }
    const boldText = boldOnly(trimmed);
    if (boldText) {
      flushAll();
      blocks.push(isNumberedHeading(boldText)
        ? { type: "heading", text: boldText, level: 4 }
        : { type: "paragraph", text: boldText, bold: true, runs: [{ text: boldText, bold: true, italic: false }] });
      continue;
    }
    if (isNumberedHeading(trimmed)) {
      flushAll();
      blocks.push({ type: "heading", text: stripFormatting(trimmed), level: 4 });
      continue;
    }
    if (/^\|/.test(trimmed)) {
      flushParagraph();
      flushList();
      table.push(trimmed);
      continue;
    }
    // 公文结构短行保护：仅在 official-doc 场景启用，复用文体要素窗口规则。
    if (sceneId === "official-doc") {
      const tailKind = isOfficialTailLine(line, lines, i);
      if (tailKind) {
        flushAll();
        blocks.push({ type: "paragraph", text: trimmed, noIndent: true, align: "right" });
        continue;
      }
      if (nonEmptySeen <= 5 && (isSalutation(trimmed) || isDocNumber(trimmed))) {
        flushAll();
        blocks.push({ type: "paragraph", text: trimmed, noIndent: true });
        continue;
      }
    }
    // 图/表题注与注行（仅带 profile 或非纯平文段落时按语义块消费）。
    const caption = trimmed.match(/^(图|表)\s*\d+(?:-\d+)?\s*[：:．.]?\s*\S/);
    if (caption) {
      flushAll();
      blocks.push({ type: "caption", text: stripFormatting(trimmed) });
      continue;
    }
    const note = trimmed.match(/^注\s*[：:]\s*\S/);
    if (note) {
      flushAll();
      blocks.push({ type: "note", text: stripFormatting(trimmed) });
      continue;
    }
    flushTable();
    flushList();
    // 普通 Markdown 硬换行（行尾两空格或 \）跨所有场景保留分段。
    const hardBreak = /(?: {2}|\\)$/.test(line);
    paragraph.push(hardBreak ? trimmed.replace(/(?: {2}|\\)$/, "") : trimmed);
    if (hardBreak) flushParagraph();
  }
  if (inCodeFence) flushCode();
  flushAll();
  return applyFrontMatterBlocks(blocks, frontMatter);
}

/** 字体槽位解析：Profile 的 { eastAsia, ascii, pt, bold, firstLine, align, pageBreakBefore, shading } 与默认值合并。 */
function resolveFontSlot(spec, fallback = {}) {
  const f = spec && typeof spec === "object" ? spec : {};
  const fb = fallback || {};
  return {
    eastAsia: f.eastAsia || fb.eastAsia || "SimSun",
    ascii: f.ascii || fb.ascii || "Times New Roman",
    pt: Number(f.pt) > 0 ? Number(f.pt) : (Number(fb.pt) || 12),
    bold: f.bold !== undefined ? Boolean(f.bold) : Boolean(fb.bold),
    firstLine: f.firstLine !== undefined ? Number(f.firstLine) : (Number(fb.firstLine) || 0),
    align: f.align || fb.align || null,
    pageBreakBefore: f.pageBreakBefore !== undefined ? Boolean(f.pageBreakBefore) : Boolean(fb.pageBreakBefore),
    shading: f.shading || fb.shading || null,
  };
}

/** 全无边框表框（封面外层表格三不变量之一：无边框）。 */
function noneBorders() {
  const none = { style: "none", size: 0, color: "auto" };
  return { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none };
}

/** 解析 PNG / JPEG 像素尺寸（仅头部，不做全量解码）；未知格式返回 null。 */
function probeImageSize(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length < 24) return null;
  // PNG：签名 8 字节 + IHDR（width/height 在偏移 16–23，大端）
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), format: "png" };
  }
  // JPEG：扫描 SOF0/SOF2 标记（FF C0 / FF C2）
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) { offset += 1; continue; }
      const marker = buf[offset + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7), format: "jpg" };
      }
      const segmentLength = buf.readUInt16BE(offset + 2);
      offset += 2 + segmentLength;
    }
  }
  return null;
}

/**
 * 图片安全读取（G8 / Phase 2）：工作区路径边界校验 + 尺寸探测（供等比缩放）。
 * 缺失 / 越界 / 读取失败返回 null（调用方回退说明文本）。
 */
async function readImageSafe(imagePath, workspace) {
  // P1-1：未显式提供 workspace 时默认拒绝读取任何本地图片（杜绝调用方漏传导致任意文件读取）。
  if (!workspace) return null;
  let abs;
  try {
    abs = path.isAbsolute(String(imagePath || ""))
      ? path.resolve(imagePath)
      : path.resolve(workspace, String(imagePath || ""));
  } catch { return null; }
  // P1-1：用 path.relative 归一化后判定，防范 Windows 盘符大小写或前缀绕过。
  const ws = path.resolve(workspace);
  const rel = path.relative(ws, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  try {
    const buffer = await fs.promises.readFile(abs);
    const dims = probeImageSize(buffer);
    return { buffer, width: dims?.width || 480, height: dims?.height || 320, format: dims?.format || "png" };
  } catch { return null; }
}

/**
 * P2-A Formatter：按结构化大纲生成 .docx（标题/段落/表格）。
 *
 * v2（O-17）：新增 style / scene / cover / toc / header / footer / pageNumbers 选项。
 * v3（Phase 2）：新增 options.profile 驱动的四体+西文字体映射、frontMatter 三种文首形态、
 * 目录/页眉/页脚/章间分页、三线表/条纹/全框线表格、新语义块类型（subtitle/salutation/...）。
 * 不传任何选项时行为与旧版逐字一致（旧 blocks 兼容）。
 * @returns {{file:string, blocks:number, engine:"native", styled?:boolean, postProcess?:string[]}}
 */
export async function buildDocxFromBlocks(target, blocks = [], options = {}) {
  const {
    Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType,
    AlignmentType, Header, Footer, PageNumber, TableOfContents, PageBreak, BorderStyle, ShadingType,
    VerticalAlign, HeightRule, TableLayoutType, ImageRun, NumberFormat, LevelFormat, LevelSuffix,
  } = await import("docx");

  const profile = options.profile || null;
  const layout = profile?.layout?.docx || null;
  const frontMatter = profile?.structure?.frontMatter || null;
  const hasProfile = Boolean(layout);

  const styled = Boolean(options.style || options.scene || options.cover || options.toc || options.header || options.footer || options.pageNumbers || options.margins || hasProfile);
  const scene = typeof options.scene === "string" ? getScene(options.scene) : options.scene || null;

  const bodyPtFallback = resolveFontSize(options.style?.bodyPt ?? scene?.font?.bodyPt, 12).pt;
  const h1PtFallback = resolveFontSize(options.style?.headingPt ?? scene?.font?.h1Pt, 16).pt;
  const h2PtFallback = resolveFontSize(options.style?.h2Pt ?? scene?.font?.h2Pt, 14).pt;
  const h3PtFallback = resolveFontSize(options.style?.h3Pt ?? scene?.font?.h3Pt, 12).pt;
  const headingFontFallback = scene?.font?.heading || "SimHei";
  const bodyFontFallback = options.style?.font || scene?.font?.body || "SimSun";

  // 四体+西文完整字体槽位（Profile 优先，其次 style/scene，最后默认）。
  const fonts = {
    coverTitle: resolveFontSlot(layout?.fonts?.coverTitle, { eastAsia: headingFontFallback, pt: 22, bold: false, align: "center" }),
    h1: resolveFontSlot(layout?.fonts?.h1, { eastAsia: headingFontFallback, pt: h1PtFallback, bold: true }),
    h2: resolveFontSlot(layout?.fonts?.h2, { eastAsia: headingFontFallback, pt: h2PtFallback, bold: true }),
    h3: resolveFontSlot(layout?.fonts?.h3, { eastAsia: headingFontFallback, pt: h3PtFallback, bold: true }),
    h4: resolveFontSlot(layout?.fonts?.h4, { eastAsia: headingFontFallback, pt: h3PtFallback, bold: true }),
    body: resolveFontSlot(layout?.fonts?.body, { eastAsia: bodyFontFallback, pt: bodyPtFallback, bold: false }),
    caption: resolveFontSlot(layout?.fonts?.caption, { eastAsia: "SimHei", pt: 12, bold: false, align: "center" }),
    tableHeader: resolveFontSlot(layout?.fonts?.tableHeader, { eastAsia: "SimHei", pt: 10.5, bold: true }),
    tableBody: resolveFontSlot(layout?.fonts?.tableBody, { eastAsia: "SimSun", pt: 10.5, bold: false }),
    headerFooter: resolveFontSlot(layout?.fonts?.headerFooter, { eastAsia: bodyFontFallback, pt: 10.5, bold: false }),
  };

  const line = resolveLineSpacing(options.style?.line ?? layout?.lineSpacing ?? scene?.spacing?.line, "normal");
  const firstLine = layout?.firstLineTwips !== undefined && layout?.firstLineTwips !== null
    ? Number(layout.firstLineTwips)
    : Number(options.style?.firstLine ?? scene?.spacing?.firstLine ?? cjkFirstLineTwips(fonts.body.pt)) || 0;
  const margins = resolvePageMargins(options.margins ?? layout?.margins ?? scene?.page?.margins, "normal");
  const tableStyle = String(layout?.tableStyle || "grid").toLowerCase();

  const runFor = (text, slot, extra = {}) => new TextRun({
    text: String(text ?? ""),
    font: { ascii: slot.ascii, eastAsia: slot.eastAsia, hAnsi: slot.ascii },
    size: Math.round(slot.pt * 2),
    ...(slot.bold || extra.bold ? { bold: true } : {}),
    ...(extra.italic ? { italics: true } : {}),
    ...(extra.color ? { color: String(extra.color).replace("#", "") } : {}),
  });

  const alignOf = (align, fallback = AlignmentType.JUSTIFIED) => (
    align === "left" ? AlignmentType.LEFT
      : align === "right" ? AlignmentType.RIGHT
        : align === "center" ? AlignmentType.CENTER
          : align === "justify" ? AlignmentType.JUSTIFIED : fallback
  );

  // runs → TextRun[]（段内加粗/斜体/代码/链接）；无 runs 时回退整段文本。
  const runsOf = (block) => {
    const runs = Array.isArray(block?.runs) && block.runs.length ? block.runs : null;
    if (!runs) return null;
    return runs.map((r) => {
      const opts = {
        text: String(r?.text ?? ""),
        font: r?.code ? "Consolas" : { ascii: fonts.body.ascii, eastAsia: fonts.body.eastAsia, hAnsi: fonts.body.ascii },
        size: Math.round(fonts.body.pt * 2),
      };
      if (r?.bold) opts.bold = true;
      if (r?.italics || r?.italic) opts.italics = true;
      if (r?.link) { opts.color = "0563C1"; opts.underline = {}; }
      return new TextRun(opts);
    });
  };

  const bodyParagraph = (text, { slot = fonts.body, align = "justify", indent = true, extra } = {}) => new Paragraph({
    children: [runFor(text, slot, extra || {})],
    spacing: { line: line.line, lineRule: line.rule },
    ...(indent && firstLine ? { indent: { firstLine } } : {}),
    alignment: alignOf(align, AlignmentType.JUSTIFIED),
  });

  const headingParagraph = (text, level) => {
    // 字号/字体按级别取：无 profile 时保持旧映射（H1→h1/H2→h2/H3→h3）；
    // 有 profile 时按 ADR 0047 语义：文档标题占 H1（coverTitle），章/一级内容落 H2（fonts.h1）、
    // 节/二级落 H3（fonts.h2）、条/三级落 H4（fonts.h3）、更深 fonts.h4。
    let slot;
    if (hasProfile) {
      slot = level === HeadingLevel.HEADING_1 ? fonts.coverTitle
        : level === HeadingLevel.HEADING_2 ? fonts.h1
          : level === HeadingLevel.HEADING_3 ? fonts.h2
            : level === HeadingLevel.HEADING_4 ? fonts.h3 : fonts.h4;
    } else {
      slot = level === HeadingLevel.HEADING_1 ? fonts.h1
        : level === HeadingLevel.HEADING_2 ? fonts.h2
          : level === HeadingLevel.HEADING_3 ? fonts.h3 : fonts.h4;
    }
    return new Paragraph({
      children: [runFor(text, slot)],
      heading: level,
      spacing: { line: line.line, lineRule: line.rule, before: 240, after: 120 },
      ...(slot.firstLine ? { indent: { firstLine: slot.firstLine } } : {}),
      ...(slot.pageBreakBefore ? { pageBreakBefore: true } : {}),
      alignment: slot.align ? alignOf(slot.align) : undefined,
    });
  };

  // ---- 表格（three-line / striped / grid）----
  const tableBorders = () => {
    if (tableStyle === "three-line") {
      const thick = { style: BorderStyle.SINGLE, size: 12, color: "000000" };
      const none = { style: BorderStyle.NONE, size: 0, color: "auto" };
      return { top: thick, bottom: thick, left: none, right: none, insideHorizontal: none, insideVertical: none };
    }
    const thin = { style: BorderStyle.SINGLE, size: 4, color: "9CA3AF" };
    return { top: thin, bottom: thin, left: thin, right: thin, insideHorizontal: thin, insideVertical: thin };
  };
  const buildTable = (rows) => {
    const headerShading = fonts.tableHeader.shading || "E8EEF5";
    const tableRows = rows.map((row, rowIndex) => new TableRow({
      ...(rowIndex === 0 ? { tableHeader: true, cantSplit: true } : {}),
      children: (Array.isArray(row) ? row : [row]).map((cell) => {
        const isHeader = rowIndex === 0;
        const slot = isHeader ? fonts.tableHeader : fonts.tableBody;
        const cellProps = {
          children: [new Paragraph({ children: [runFor(String(cell ?? ""), slot)], spacing: { line: 240, lineRule: "auto" } })],
          margins: { top: 80, bottom: 80, left: 120, right: 120 },
          ...(isHeader ? { shading: { type: ShadingType.CLEAR, fill: String(headerShading).replace("#", "") } } : {}),
          ...(tableStyle === "striped" && !isHeader && rowIndex % 2 === 0 ? { shading: { type: ShadingType.CLEAR, fill: "F3F6FA" } } : {}),
        };
        // 三线表：表头行下沿加细线（区分表头与表体）
        if (tableStyle === "three-line" && isHeader) {
          cellProps.borders = { bottom: { style: BorderStyle.SINGLE, size: 4, color: "000000" } };
        }
        return new TableCell(cellProps);
      }),
    }));
    return new Table({
      rows: tableRows,
      width: { size: 100, type: WidthType.PERCENTAGE },
      margins: { top: 80, bottom: 80, left: 120, right: 120 },
      borders: tableBorders(),
      layout: TableLayoutType.FIXED,
    });
  };

  // 行内 runs → TextRun 序列（`code` 用等宽字体，链接标蓝下划线）。
  const inlineRuns = (runs, fallbackText) => {
    if (!Array.isArray(runs) || !runs.length) {
      return [runFor(String(fallbackText ?? ""), fonts.body)];
    }
    return runs.map((run) => {
      const value = String(run?.text ?? "");
      const opts = {
        text: value,
        font: run?.code ? "Consolas" : { ascii: fonts.body.ascii, eastAsia: fonts.body.eastAsia, hAnsi: fonts.body.ascii },
        size: Math.round(fonts.body.pt * 2),
      };
      if (run?.bold) opts.bold = true;
      if (run?.italics || run?.italic) opts.italics = true;
      if (run?.link) { opts.color = "0563C1"; opts.underline = {}; }
      return new TextRun(opts);
    });
  };

  const children = [];

  // 有序列表统一引用一个 decimal 编号配置（P1-6：绝不套用无序 bullet；兼容多级缩进 0..8）。
  const ORDERED_LIST_REFERENCE = "editorial-ordered-list";
  const orderedListNumbering = {
    reference: ORDERED_LIST_REFERENCE,
    levels: Array.from({ length: 9 }, (_, lvl) => ({
      level: lvl,
      format: LevelFormat.DECIMAL,
      text: `%${lvl + 1}.`,
      alignment: AlignmentType.LEFT,
      suffix: LevelSuffix.SPACE,
    })),
  };

  // ---- 文首形态（cover-page / title-header / none）----
  let bodyBlocks = Array.isArray(blocks) ? blocks : [];
  let coverTitle = String(options.cover?.title || "").trim();
  let coverSubtitle = String(options.cover?.subtitle || "").trim();
  const coverMeta = Array.isArray(options.cover?.metaLines) ? options.cover.metaLines : [];
  const fmMode = frontMatter?.mode || null;
  const coverEnabled = options.cover !== false;
  const coverRecipe = options.cover
    ? selectCoverRecipe(options.cover.docType || frontMatter?.coverRecipe || "report")
    : (fmMode === "cover-page" ? selectCoverRecipe(frontMatter?.coverRecipe || "R2") : null);

  if (coverEnabled && (fmMode === "cover-page" || fmMode === "title-header")) {
    // 消费首个「非章节式」H1 作为主标题（避免正文重复标题）；若外部已提供不同 coverTitle，
    // 说明首个 H1 是正文章节（如「章节A」「概述」），不得误删。
    const titleIdx = bodyBlocks.findIndex((b) => /^(heading|h1)$/i.test(String(b?.type || "")) && !isChapterLikeHeading(b?.text));
    if (titleIdx >= 0) {
      const headingText = String(bodyBlocks[titleIdx].text || "").trim();
      if (!coverTitle || headingText === coverTitle) {
        if (!coverTitle) coverTitle = headingText;
        const consumed = new Set([titleIdx]);
        const next = bodyBlocks[titleIdx + 1];
        if (next && String(next.type || "").toLowerCase() === "subtitle") {
          if (!coverSubtitle) coverSubtitle = String(next.text || "").trim();
          consumed.add(titleIdx + 1);
        }
        bodyBlocks = bodyBlocks.filter((_, i) => !consumed.has(i));
      }
    }
  }

  if (fmMode === "cover-page" && coverEnabled && (coverTitle || coverMeta.length || options.cover)) {
    const align = coverRecipe?.titleAlign === "left" ? AlignmentType.LEFT : AlignmentType.CENTER;
    const titleParagraphs = coverTitle ? [new Paragraph({
      children: [runFor(coverTitle, fonts.coverTitle, { color: coverRecipe?.titleColor || "#1F2933" })],
      alignment: align,
      spacing: { line: 360, lineRule: "auto", after: 160 },
    })] : [];
    const subtitleParagraphs = coverSubtitle ? [new Paragraph({
      children: [runFor(coverSubtitle, fonts.body, { color: coverRecipe?.subtitleColor || "#333333" })],
      alignment: align,
      spacing: { line: 312, lineRule: "auto", after: 120 },
    })] : [];
    const metaParagraphs = coverMeta.map((meta) => new Paragraph({
      children: [runFor(String(meta), fonts.body, { color: "444444" })],
      alignment: align,
      spacing: { line: 312, lineRule: "auto", after: 80 },
    }));
    const contentBlock = [...titleParagraphs, ...subtitleParagraphs, ...metaParagraphs];
    const accent = String(coverRecipe?.accentColor || "#1D3557").replace("#", "");

    if (coverRecipe?.accentStyle === "left-band") {
      const band = new TableCell({
        children: [new Paragraph({ children: [new TextRun({ text: "", size: 2 })] })],
        shading: { type: ShadingType.CLEAR, fill: accent },
        width: { size: 14, type: WidthType.PERCENTAGE },
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
      });
      const content = new TableCell({
        children: contentBlock.length ? contentBlock : [new Paragraph("")],
        width: { size: 86, type: WidthType.PERCENTAGE },
        margins: { top: 0, bottom: 0, left: 240, right: 240 },
        verticalAlign: VerticalAlign.CENTER,
      });
      const inner = new Table({ rows: [new TableRow({ children: [band, content] })], width: { size: 100, type: WidthType.PERCENTAGE }, borders: noneBorders(), layout: TableLayoutType.FIXED });
      children.push(inner);
    } else {
      if (coverRecipe?.accentStyle === "top-rule") {
        children.push(new Paragraph({ children: [new TextRun({ text: "", size: 2 })], border: { top: { style: BorderStyle.SINGLE, size: 12, color: accent } }, spacing: { after: 240 } }));
      }
      if (coverRecipe?.accentStyle === "top-bar") {
        children.push(new Paragraph({ children: [new TextRun({ text: "", size: 2 })], shading: { type: ShadingType.CLEAR, fill: accent }, spacing: { after: 240 } }));
      }
      if (coverRecipe?.accentStyle === "double-rule") {
        children.push(new Paragraph({ children: [new TextRun({ text: "", size: 2 })], border: { top: { style: BorderStyle.DOUBLE, size: 6, color: accent } }, spacing: { after: 240 } }));
      }
      children.push(...contentBlock);
      if (coverRecipe?.accentStyle === "bottom-block") {
        children.push(new Paragraph({ children: [new TextRun({ text: "", size: 2 })], shading: { type: ShadingType.CLEAR, fill: accent }, spacing: { before: 240 } }));
      }
      if (coverRecipe?.accentStyle === "double-rule") {
        children.push(new Paragraph({ children: [new TextRun({ text: "", size: 2 })], border: { bottom: { style: BorderStyle.DOUBLE, size: 6, color: accent } }, spacing: { before: 240 } }));
      }
    }
    // 三不变量：外层无边框表格 + 行高 exact=页面高 + margin=0。
    const wrapper = new Table({
      rows: [new TableRow({
        children: [new TableCell({
          children,
          borders: { top: { style: BorderStyle.NONE, size: 0, color: "auto" }, bottom: { style: BorderStyle.NONE, size: 0, color: "auto" }, left: { style: BorderStyle.NONE, size: 0, color: "auto" }, right: { style: BorderStyle.NONE, size: 0, color: "auto" } },
          margins: { top: 0, bottom: 0, left: 0, right: 0 },
          verticalAlign: VerticalAlign.CENTER,
        })],
        height: { value: PAGE_SIZE.height, rule: HeightRule.EXACT },
      })],
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: noneBorders(),
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      layout: TableLayoutType.FIXED,
    });
    children.length = 0;
    children.push(wrapper);
    children.push(new Paragraph({ children: [new PageBreak()] }));
  } else if (fmMode === "title-header" && coverEnabled && (coverTitle || coverSubtitle)) {
    if (coverTitle) {
      children.push(new Paragraph({
        children: [runFor(coverTitle, fonts.coverTitle)],
        alignment: AlignmentType.CENTER,
        spacing: { line: line.line, lineRule: line.rule, after: 120 },
      }));
    }
    if (coverSubtitle) {
      children.push(new Paragraph({
        children: [runFor(coverSubtitle, fonts.body)],
        alignment: AlignmentType.CENTER,
        spacing: { line: line.line, lineRule: line.rule, after: 120 },
      }));
    }
  } else if (options.cover) {
    // 旧封面路径（无 profile 时保留）：配方 + 标题布局。
    const recipe = coverRecipe || selectCoverRecipe("report");
    const title = String(options.cover.title || "").trim();
    const coverLayout = calcTitleLayout({ title, maxWidthTwips: PAGE_SIZE.width - margins.left - margins.right });
    const spacing = calcCoverSpacing({ contentHeightTwips: coverLayout.totalHeightTwips + 2400 });
    const titleColor = recipe?.titleColor || "#1F2933";
    if (spacing.top > 0) children.push(new Paragraph({ spacing: { before: spacing.top } }));
    for (const lineText of coverLayout.lines) {
      children.push(new Paragraph({
        children: [new TextRun({ text: lineText, font: headingFontFallback, size: coverLayout.halfPoints, bold: true, color: titleColor.replace("#", "") })],
        alignment: recipe?.titleAlign === "left" ? AlignmentType.LEFT : AlignmentType.CENTER,
        spacing: { line: 360, lineRule: "auto", after: 160 },
      }));
    }
    const subtitle = String(options.cover.subtitle || "").trim();
    if (subtitle) {
      children.push(new Paragraph({
        children: [new TextRun({ text: subtitle, font: bodyFontFallback, size: 28, color: (recipe?.subtitleColor || "#333333").replace("#", "") })],
        alignment: recipe?.titleAlign === "left" ? AlignmentType.LEFT : AlignmentType.CENTER,
        spacing: { line: 312, lineRule: "auto", after: 120 },
      }));
    }
    if (spacing.gap > 0) children.push(new Paragraph({ spacing: { before: spacing.gap } }));
    for (const meta of coverMeta) {
      children.push(new Paragraph({
        children: [new TextRun({ text: String(meta), font: bodyFontFallback, size: 24, color: "444444" })],
        alignment: recipe?.titleAlign === "left" ? AlignmentType.LEFT : AlignmentType.CENTER,
        spacing: { line: 312, lineRule: "auto", after: 80 },
      }));
    }
    children.push(new Paragraph({ children: [new PageBreak()] }));
  }

  // ---- 目录（O-18）：TableOfContents + updateFields 后处理 ----
  const tocEnabled = options.toc !== undefined ? Boolean(options.toc) : Boolean(frontMatter?.toc?.enabled);
  // P1-2：目录罗马页码 / 正文阿拉伯页码分节；显式 toc:false 时由覆盖契约（P1-4）保证不启用。
  const romanPageNumbers = Boolean(tocEnabled && frontMatter?.toc?.romanPageNumbers);
  if (tocEnabled) {
    children.push(new Paragraph({
      children: [new TextRun({ text: "目录", font: fonts.h1.eastAsia, size: Math.round(fonts.h1.pt * 2), bold: true })],
      alignment: AlignmentType.CENTER,
      spacing: { after: 200 },
    }));
    children.push(new TableOfContents("目录", { hyperlink: true, headingStyleRange: "1-4" }));
    children.push(new Paragraph({
      children: [new TextRun({ text: "（右键目录 → 更新域，可刷新页码）", italics: true, size: 21, color: "888888" })],
      spacing: { before: 120, after: 120 },
    }));
    children.push(new Paragraph({ children: [new PageBreak()] }));
  }

  const bodyStartIndex = children.length;
  for (const block of bodyBlocks) {
    const kind = String(block?.type || "paragraph").toLowerCase();
    const text = String(block?.text ?? "").trim();
    if (!text && !["image", "table", "pagebreak", "toc", "sectionbreak", "list", "list_item", "blockquote", "quote", "code_block"].includes(kind)) continue;
    if (kind === "heading" || /^h[1-4]$/.test(kind)) {
      const requested = kind === "h1" ? 1 : kind === "h2" ? 2 : kind === "h3" ? 3 : kind === "h4" ? 4 : Number(block?.level) || 1;
      const level = requested <= 1 ? HeadingLevel.HEADING_1
        : requested === 2 ? HeadingLevel.HEADING_2
          : requested === 3 ? HeadingLevel.HEADING_3 : HeadingLevel.HEADING_4;
      children.push(styled ? headingParagraph(text, level) : new Paragraph({ text, heading: level }));
    } else if (kind === "list_item") {
      const indentLevel = Math.min(8, Number(block?.indentLevel) || 0);
      const opts = {
        children: inlineRuns(block?.runs, text),
        spacing: { line: line.line, lineRule: line.rule },
        indent: { left: 420 * (indentLevel + 1), hanging: 240 },
      };
      if (block?.ordered) {
        opts.numbering = { reference: ORDERED_LIST_REFERENCE, level: indentLevel };
      } else {
        opts.bullet = { level: indentLevel };
      }
      children.push(new Paragraph(opts));
    } else if (kind === "blockquote") {
      children.push(new Paragraph({
        children: inlineRuns(block?.runs, text),
        spacing: { line: line.line, lineRule: line.rule },
        indent: { left: 480 },
        border: { left: { style: BorderStyle.SINGLE, size: 12, color: "999999", space: 8 } },
      }));
    } else if (kind === "code_block") {
      const codeLines = Array.isArray(block?.lines) && block.lines.length ? block.lines : String(block?.text ?? "").split("\n");
      for (const codeLine of codeLines) {
        children.push(new Paragraph({
          children: [new TextRun({ text: String(codeLine ?? ""), font: "Consolas", size: 21 })],
          spacing: { line: 264, lineRule: "auto", after: 0 },
          indent: {},
          shading: { type: ShadingType.CLEAR, color: "auto", fill: "F2F2F2" },
        }));
      }
    } else if (kind === "table" && Array.isArray(block?.rows)) {
      if (hasProfile) {
        children.push(buildTable(block.rows));
      } else if (styled) {
        const cellSize = Math.max(21, Math.round(fonts.body.pt * 2) - 2);
        const rows = block.rows.map((row, rowIndex) => new TableRow({
          children: (Array.isArray(row) ? row : [row]).map((cell) => new TableCell({
            children: [new Paragraph({ children: [new TextRun({ text: String(cell ?? ""), font: fonts.body.eastAsia, size: cellSize, ...(rowIndex === 0 ? { bold: true } : {}) })] })],
            margins: { top: 80, bottom: 80, left: 120, right: 120 },
            ...(rowIndex === 0 ? { shading: { type: ShadingType.CLEAR, color: "auto", fill: "F2F4F7" } } : {}),
          })),
        }));
        children.push(new Table({
          rows,
          width: { size: 100, type: WidthType.PERCENTAGE },
          margins: { top: 80, bottom: 80, left: 120, right: 120 },
        }));
      } else {
        children.push(new Table({
          rows: block.rows.map((row) => new TableRow({ children: (Array.isArray(row) ? row : [row]).map((cell) => new TableCell({ children: [new Paragraph(String(cell ?? ""))], margins: { top: 80, bottom: 80, left: 120, right: 120 } })) })),
          width: { size: 100, type: WidthType.PERCENTAGE },
          margins: { top: 80, bottom: 80, left: 120, right: 120 },
        }));
      }
    } else if (kind === "image" && block?.path) {
      const data = await readImageSafe(block.path, options.workspace);
      if (data) {
        // P1-5：按真实探测格式写入（png/jpg），并按版心最大宽度等比缩放避免大图溢出。
        const format = String(block.format || data.format || "png").toLowerCase();
        const maxWidth = 500;
        let w = Number(block.width) || data.width || 480;
        let h = Number(block.height) || data.height || 320;
        if (w > maxWidth) { h = Math.round(h * maxWidth / w); w = maxWidth; }
        children.push(new Paragraph({
          children: [new ImageRun({
            type: format === "png" ? "png" : "jpg",
            data: data.buffer,
            transformation: { width: w, height: h },
          })],
        }));
      } else if (block?.alt) {
        children.push(new Paragraph({ children: [new TextRun({ text: `[图片缺失：${block.alt}]`, italics: true, color: "888888" })] }));
      }
    } else if (kind === "pagebreak" || kind === "sectionbreak") {
      children.push(new Paragraph({ children: [new PageBreak()] }));
    } else if (kind === "subtitle") {
      children.push(new Paragraph({
        children: [runFor(text, fonts.body)],
        alignment: AlignmentType.CENTER,
        spacing: { line: line.line, lineRule: line.rule, after: 120 },
      }));
    } else if (kind === "salutation") {
      children.push(new Paragraph({
        children: [runFor(text, fonts.body)],
        spacing: { line: line.line, lineRule: line.rule },
        alignment: AlignmentType.LEFT,
      }));
    } else if (kind === "signature") {
      children.push(new Paragraph({
        children: [runFor(text, fonts.body)],
        spacing: { line: line.line, lineRule: line.rule, before: 160 },
        alignment: AlignmentType.RIGHT,
      }));
    } else if (kind === "caption") {
      children.push(new Paragraph({
        children: [runFor(text, fonts.caption)],
        spacing: { line: 276, lineRule: "auto", before: 80, after: 80 },
        alignment: alignOf(fonts.caption.align, AlignmentType.CENTER),
      }));
    } else if (kind === "note") {
      children.push(new Paragraph({
        children: [runFor(text, fonts.caption, { color: "555555" })],
        spacing: { line: 276, lineRule: "auto", before: 80, after: 80 },
        alignment: AlignmentType.LEFT,
      }));
    } else if (kind === "list" && Array.isArray(block?.items)) {
      for (const item of block.items) {
        const itemRuns = Array.isArray(item?.runs) && item.runs.length
          ? inlineRuns(item.runs, item?.text)
          : [runFor(String(item?.text ?? ""), fonts.body)];
        children.push(new Paragraph({
          children: itemRuns,
          // P1-6：有序列表引用 decimal 编号配置（绝不套用无序 bullet）；无序列表保持圆点。
          ...(block.ordered
            ? { numbering: { reference: ORDERED_LIST_REFERENCE, level: 0 } }
            : { bullet: { level: 0 } }),
          spacing: { line: line.line, lineRule: line.rule },
          ...(firstLine ? { indent: { left: 420 } } : {}),
        }));
      }
    } else if (kind === "quote") {
      const runs = runsOf(block) || [runFor(text, fonts.body)];
      children.push(new Paragraph({
        children: runs,
        spacing: { line: line.line, lineRule: line.rule },
        indent: { left: 420 },
        alignment: AlignmentType.LEFT,
        border: { left: { style: BorderStyle.SINGLE, size: 12, color: "C9CCD3" } },
      }));
    } else if (block?.noIndent || block?.align) {
      // 公文结构短行：主送机关/发文字号（noIndent）、落款署名/日期（右对齐 + noIndent）。
      children.push(new Paragraph({
        children: [runFor(text, fonts.body, { bold: block?.bold })],
        spacing: { line: line.line, lineRule: line.rule },
        indent: block?.noIndent ? {} : (firstLine ? { firstLine } : undefined),
        alignment: block?.align === "right" ? AlignmentType.RIGHT : AlignmentType.JUSTIFIED,
      }));
    } else {
      // 段落（含段内加粗/斜体 runs）
      const runs = runsOf(block);
      if (runs) {
        children.push(new Paragraph({
          children: runs,
          spacing: { line: line.line, lineRule: line.rule },
          ...(firstLine ? { indent: { firstLine } } : {}),
          alignment: AlignmentType.JUSTIFIED,
        }));
      } else {
        children.push(styled ? bodyParagraph(text, { bold: block?.bold }) : new Paragraph(text));
      }
    }
  }
  if (!children.length) children.push(new Paragraph(""));
  const frontChildren = children.slice(0, bodyStartIndex);
  const bodyChildren = children.slice(bodyStartIndex);

  const pageNumbersEnabled = options.pageNumbers !== undefined ? Boolean(options.pageNumbers) : Boolean(layout?.footer?.pageNumber);
  const headerEnabled = options.header !== undefined ? Boolean(options.header) : Boolean(layout?.header?.enabled);
  // 页脚：显式 footer 优先，其次显式 pageNumbers，最后 Profile 默认；全缺省时绝不生成 footer*.xml 或 PAGE 域。
  const footerEnabled = options.footer !== undefined
    ? Boolean(options.footer)
    : (options.pageNumbers !== undefined ? Boolean(options.pageNumbers) : Boolean(layout?.footer?.enabled || layout?.footer?.pageNumber));
  const titleText = coverTitle || String(profile?.title || "").trim();

  const sectionProperties = {
    page: {
      size: { width: PAGE_SIZE.width, height: PAGE_SIZE.height },
      margin: { top: margins.top, bottom: margins.bottom, left: margins.left, right: margins.right },
      ...(pageNumbersEnabled ? { pageNumbers: { start: 1 } } : {}),
    },
    ...(fmMode === "cover-page" || fmMode === "title-header" ? { titlePage: true } : {}),
  };

  const buildHeader = (label) => new Header({
    children: [new Paragraph({
      children: [new TextRun({ text: String(label || ""), font: { ascii: fonts.headerFooter.ascii, eastAsia: fonts.headerFooter.eastAsia, hAnsi: fonts.headerFooter.ascii }, size: Math.round(fonts.headerFooter.pt * 2) })],
      alignment: AlignmentType.CENTER,
    })],
  });
  const headerText = options.header
    ? String(options.header)
    : (layout?.header?.pattern ? String(layout.header.pattern).replace(/\{\{title\}\}/g, titleText) : "");
  const headers = headerEnabled ? { default: buildHeader(headerText) } : undefined;

  const buildFooter = (label) => new Footer({
    children: [new Paragraph({
      children: [
        ...(label ? [new TextRun({ text: `${String(label)} `, size: Math.round(fonts.headerFooter.pt * 2) })] : []),
        ...(pageNumbersEnabled ? [new TextRun({ children: [PageNumber.CURRENT], size: Math.round(fonts.headerFooter.pt * 2) })] : []),
      ],
      alignment: AlignmentType.CENTER,
    })],
  });
  const footers = footerEnabled ? { default: buildFooter(String(options.footer || "")) } : undefined;

  // N-04：同样预置标准样式集——流水线产物也要能被 `set --prop style=Normal` 之类引用。
  const docStyles = options.noStyles ? undefined : buildStandardDocxStyles({
    scene: scene || "report",
    bodyPt: hasProfile ? fonts.body.pt : options.style?.bodyPt,
    h1Pt: hasProfile ? fonts.h1.pt : options.style?.headingPt,
    h2Pt: hasProfile ? fonts.h2.pt : scene?.font?.h2Pt,
    h3Pt: hasProfile ? fonts.h3.pt : scene?.font?.h3Pt,
    line: hasProfile ? layout?.lineSpacing : options.style?.line,
    firstLine: hasProfile ? firstLine : options.style?.firstLine,
    bodyFont: hasProfile ? fonts.body.eastAsia : options.style?.font,
    headingFont: hasProfile ? fonts.h1.eastAsia : scene?.font?.heading,
  });
  const hasOrderedList = bodyBlocks.some((b) => {
    const t = String(b?.type || "").toLowerCase();
    return (t === "list" || t === "list_item") && b?.ordered === true;
  });
  const numbering = hasOrderedList ? { config: [orderedListNumbering] } : undefined;

  let doc;
  if (romanPageNumbers) {
    // 前置节（封面 + 目录）用罗马页码，正文节用十进制页码（P1-2）。
    const frontSectionProperties = {
      page: {
        size: { width: PAGE_SIZE.width, height: PAGE_SIZE.height },
        margin: { top: margins.top, bottom: margins.bottom, left: margins.left, right: margins.right },
        pageNumbers: { start: 1, formatType: NumberFormat.UPPER_ROMAN },
      },
      ...(fmMode === "cover-page" || fmMode === "title-header" ? { titlePage: true } : {}),
    };
    const bodySectionProperties = {
      page: {
        size: { width: PAGE_SIZE.width, height: PAGE_SIZE.height },
        margin: { top: margins.top, bottom: margins.bottom, left: margins.left, right: margins.right },
        pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL },
      },
    };
    doc = new Document({
      ...(docStyles ? { styles: docStyles } : {}),
      ...(numbering ? { numbering } : {}),
      sections: [
        { properties: frontSectionProperties, headers, footers, children: frontChildren },
        { properties: bodySectionProperties, headers, footers, children: bodyChildren },
      ],
    });
  } else {
    doc = new Document({
      ...(docStyles ? { styles: docStyles } : {}),
      ...(numbering ? { numbering } : {}),
      sections: [{ properties: sectionProperties, headers, footers, children }],
    });
  }
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.writeFile(target, await Packer.toBuffer(doc));

  let postProcess = [];
  const result = await postProcessDocx(target, { toc: tocEnabled, pageNumbers: pageNumbersEnabled });
  postProcess = result.changes;
  return { file: target, blocks: blocks.length, engine: "native", styled, postProcess };
}

function nativeCreateResult(command, file, format) {
  const label = { docx: "Word 文档", xlsx: "Excel 表格", pptx: "PPT 演示文稿" }[format] || format;
  const text = `已创建 ${file}（${label}，原生引擎直写，无需 Office CLI 冷启动）`;
  return { code: 0, stdout: text, stderr: "", text, json: { engine: "native", file, format }, command, engine: "native" };
}

/**
 * 原生创建：命中并成功时返回与 officecli 同形的结果，
 * 未命中（含已存在文件、越界路径）返回 null（由调用方走 officecli）。
 */
export async function createNativeOffice(args, { cwd = process.cwd() } = {}) {
  if (!isNativeOfficeEnabled()) return null;
  const spec = canCreateNatively(args);
  if (!spec) return null;
  const root = path.resolve(cwd);
  const target = resolveInWorkspace(spec.file, root);
  // 越界路径不做原生处理，交回 officecli（那里有工作区边界校验与报错语义）。
  if (!target) return null;
  const flags = (Array.isArray(args) ? args : []).map((item) => String(item).trim().toLowerCase());
  // --force = 覆盖已存在文件。必须走原生，否则 CLI 建的文档没有预置样式集，
  // 模型随后 set --prop style=Normal 会报 "Style 'Normal' not found"
  // （实测 L3：pipeline 先建了同名产物，模型再 create --force 就回退到了 CLI）。
  const force = flags.includes("--force") || flags.includes("-f");
  // 已存在文件语义归 officecli（原生只负责新建空文件），除非显式 --force。
  if (!force && fs.existsSync(target)) return null;
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  if (spec.format === "docx") {
    // N-04：默认预置标准样式集；--no-styles 显式退出（保留"空文档"语义）。
    const noStyles = flags.includes("--no-styles");
    const sceneArg = flags.find((item) => item.startsWith("--scene="));
    await createNativeDocx(target, {
      noStyles,
      scene: sceneArg ? String(sceneArg).slice("--scene=".length) : "report",
    });
  } else if (spec.format === "xlsx") await createNativeXlsx(target);
  else await createNativePptx(target);
  return nativeCreateResult(args.map(String), spec.file, spec.format);
}

// ---------------------------------------------------------------------------
// 统一路由入口：runNativeOfficeCommand
// ---------------------------------------------------------------------------

/**
 * 尝试用原生引擎执行一条 officecli 形状的命令（P1-A/P1-B/P2-C）。
 *
 * @returns {Promise<null|object>} null = 原生不支持（或总开关关闭），调用方回退 officecli；
 *          否则返回与 runOfficecli 同形结果（engine:"native"）。
 */
export async function runNativeOfficeCommand(args, { cwd = process.cwd() } = {}) {
  if (!isNativeOfficeEnabled()) return null;
  const list = Array.isArray(args) ? args.map(String) : [];
  const command = String(list[0] || "").trim().toLowerCase();
  const file = String(list[1] || "").trim();
  // 文件参数是工作区相对路径：一律先解析到 cwd 内，避免误读进程工作目录。
  const target = file ? resolveInWorkspace(file, cwd) : null;
  try {
    // ---- create（docx/xlsx/pptx）----
    if (command === "create") {
      return await createNativeOffice(list, { cwd });
    }

    // ---- view text|outline|stats ----
    if (command === "view" && target) {
      const mode = String(list[2] || "").trim().toLowerCase();
      if (!NATIVE_VIEW_MODES.has(mode)) return null;
      if (!fs.existsSync(target)) return null; // 让 CLI 报标准错误语义
      let result = null;
      if (DOCX_EXT.test(target)) {
        const zip = await JSZip.loadAsync(await fs.promises.readFile(target));
        const xml = await zip.file("word/document.xml")?.async("string");
        if (!xml) return null;
        if (mode === "text") result = { text: docxViewText(xml), json: null };
        else if (mode === "outline") result = { text: docxViewOutline(xml), json: null };
        else result = docxViewStats(xml);
      } else if (PPTX_EXT.test(target)) {
        if (mode === "text") result = { text: await pptxViewText(target), json: null };
        else if (mode === "outline") result = { text: await pptxViewOutline(target), json: null };
        else result = await pptxViewStats(target);
      } else if (XLSX_EXT.test(target)) {
        if (mode === "text") result = { text: await xlsxViewText(target), json: null };
        else if (mode === "outline") result = { text: await xlsxViewOutline(target), json: null };
        else result = await xlsxViewStats(target);
      } else {
        return null;
      }
      return nativeResult(list, result);
    }

    // ---- set / --find --replace（docx 全文替换）----
    if (command === "set" && target) {
      const gate = needsCli(command, list);
      if (gate.needsCli) return null;
      const findIndex = list.indexOf("--find");
      const replaceIndex = list.indexOf("--replace");
      const findText = findIndex >= 0 ? String(list[findIndex + 1] ?? "") : "";
      const replaceText = replaceIndex >= 0 ? String(list[replaceIndex + 1] ?? "") : "";
      const pathLink = String(list[2] || "").trim();
      const props = simplePropMap(list);
      if (/^\/body\/p\[\d+\]$/.test(pathLink) && (props.text !== undefined || props.style !== undefined)) {
        if (!DOCX_EXT.test(target) || !fs.existsSync(target)) return null;
        return await docxEditParagraph(target, pathLink, props);
      }
      if (!findText) return null;
      if (!DOCX_EXT.test(target)) return null; // xlsx/pptx 替换仍走 CLI
      if (!fs.existsSync(target)) return null;
      return await docxReplaceText(target, findText, replaceText);
    }
    if (command === "add" && target) {
      const gate = needsCli(command, list);
      if (gate.needsCli) return null;
      const typeIndex = list.indexOf("--type");
      const type = typeIndex >= 0 ? String(list[typeIndex + 1] || "").toLowerCase() : "";
      const pathLink = String(list[2] || "").trim();
      const props = simplePropMap(list);
      if (type === "paragraph" && /^\/body(?:\/p\[\d+\])?$/.test(pathLink) && props.text !== undefined) {
        if (!DOCX_EXT.test(target) || !fs.existsSync(target)) return null;
        return await docxAddParagraph(target, pathLink, props);
      }
      return null;
    }
    return null;
  } catch (error) {
    // 原生路径任何异常都交回 CLI 兜底（§5.5 降级策略），不向上抛错；
    // OAW_DOC_ENGINE_DEBUG=1 时输出原因，便于排查"为什么这条走了 CLI"。
    if (String(process.env.OAW_DOC_ENGINE_DEBUG || "") === "1") {
      console.warn(`[文档引擎] 原生执行失败（${command} ${file}）：${error?.stack || error}`);
    }
    return null;
  }
}
