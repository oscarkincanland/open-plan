/**
 * 写作风格卡（方案 2026-12-14-002 §4.1；P-1 盘点见方案 §11.1）。
 *
 * 把模板库从"章节清单"升级为"风格语料"：从模板正文抽取语气、句式、段落、标点、编号、
 * 禁用清单与范例，写前注入提示词，写后供风格 lint 对照。
 *
 * 事实源与优先级（高 → 低）：
 *   1. 模板内 `<!-- style-card:begin -->` … `<!-- style-card:end -->` 覆盖块（人工覆盖）；
 *   2. `文体风格卡.json` 的场景人工卡（公文等模板语料不足的文体）；
 *   3. 工作区 `memory/style-*.md` voice sample（写作规范 §2.4，只补 tone/syntax）；
 *   4. 模板正文自动抽取；
 *   5. 通用底座：`00_总览通用规范.md` 同字段 + 写作规范 §2.1 禁用清单。
 *
 * 本模块不 import Pi；buildStyleCard / renderStyleCardPrompt 是纯函数，只有 loadStyleCard 读文件。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TEMPLATE_DIR, resolveTemplateTarget } from "./模板匹配.mjs";
import { resolveTemplateProfile } from "./模板契约.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENE_CARD_FILE = path.join(__dirname, "文体风格卡.json");

export const STYLE_FIELDS = Object.freeze(["tone", "syntax", "paragraph", "punctuation", "numbering", "forbidden", "examples"]);
export const RULE_FIELDS = Object.freeze(["tone", "syntax", "paragraph", "punctuation", "numbering", "forbidden"]);
export const FIELD_LABELS = Object.freeze({
  tone: "语气与称谓",
  syntax: "句式与语言组织",
  paragraph: "段落与节奏",
  punctuation: "标点与数字",
  numbering: "编号层级",
  forbidden: "禁用清单",
  examples: "范例",
});
export const BASE_TEMPLATE_FILE = "00_总览通用规范.md";

/** 预算（方案 §4.1）：规则 ≤1.5KB、范例 ≤2.5KB、整卡 ≤4KB；超预算规则优先、范例截断。 */
export const STYLE_CARD_BUDGET = Object.freeze({
  rulesBytes: 1536,
  examplesBytes: 2560,
  totalBytes: 4096,
  maxExamples: 3,
  maxExampleChars: 420,
  minExampleChars: 24,
});

/** 规则字段各自的字节上限（合计 1520 ≤ rulesBytes）；人工卡/覆盖块来源的字段放宽到 1.5 倍。 */
const FIELD_BYTES = Object.freeze({ tone: 180, syntax: 320, paragraph: 100, punctuation: 300, numbering: 200, forbidden: 420 });
const MANUAL_SOURCE_SCALE = 1.5;

/**
 * P-1 语料盘点结论（方案 §11.1，按抽取器实测校准）：模板文件 → 字段可得性。
 * auto＝抽取器能稳定取出；manual＝模板没有可直接用的规则，需人工覆盖块；base＝只有通用底座。
 * `12_素材库深挖` 是句式源，只有 syntax/examples，不单独成文体卡。
 */
export const TEMPLATE_STYLE_AVAILABILITY = Object.freeze({
  "00_总览通用规范.md": { tone: "base", syntax: "auto", paragraph: "auto", punctuation: "auto", numbering: "auto", forbidden: "base", examples: "manual" },
  "01_年度工作报告模板.md": { tone: "auto", syntax: "auto", paragraph: "auto", punctuation: "auto", numbering: "auto", forbidden: "auto", examples: "auto" },
  "02_五年发展规划模板.md": { tone: "manual", syntax: "auto", paragraph: "base", punctuation: "auto", numbering: "auto", forbidden: "auto", examples: "auto" },
  "03_规划文本条文式模板.md": { tone: "auto", syntax: "manual", paragraph: "base", punctuation: "auto", numbering: "auto", forbidden: "auto", examples: "auto" },
  "04_工程可行性研究报告模板.md": { tone: "manual", syntax: "base", paragraph: "base", punctuation: "auto", numbering: "auto", forbidden: "auto", examples: "auto" },
  "05_线位论证预可模板.md": { tone: "manual", syntax: "base", paragraph: "base", punctuation: "auto", numbering: "auto", forbidden: "auto", examples: "auto" },
  "06_选址和用地预审论证模板.md": { tone: "manual", syntax: "base", paragraph: "base", punctuation: "base", numbering: "auto", forbidden: "auto", examples: "auto" },
  "07_交通影响评价模板.md": { tone: "manual", syntax: "base", paragraph: "base", punctuation: "base", numbering: "auto", forbidden: "auto", examples: "auto" },
  "08_汇报材料模板.md": { tone: "auto", syntax: "auto", paragraph: "auto", punctuation: "auto", numbering: "auto", forbidden: "auto", examples: "auto" },
  "09_物流园区规划模板.md": { tone: "manual", syntax: "base", paragraph: "base", punctuation: "auto", numbering: "auto", forbidden: "auto", examples: "auto" },
  "10_规划研究报告模板.md": { tone: "manual", syntax: "base", paragraph: "base", punctuation: "base", numbering: "auto", forbidden: "auto", examples: "auto" },
  "11_PPT汇报模板.md": { tone: "manual", syntax: "auto", paragraph: "base", punctuation: "base", numbering: "base", forbidden: "auto", examples: "auto" },
  "12_素材库深挖.md": { examples: "auto" },
});

/** 写作规范 §2.1 禁用清单（docs/规范/写作规范.md）；模板"常见错误"为空时以它为主。 */
export const FORBIDDEN_BASE_LINES = Object.freeze([
  "删空转套话（“随着…的不断发展”）",
  "无证据不拔高（“重要意义”“赋能”“抓手”）",
  "同一结论不反复复述",
  "不凑“首先/其次/最后”",
  "不写无主体无时限的“将进一步提升”",
  "结尾不写“已完成/建议后续”",
]);

/** 模板与人工卡都没有语气规则时的兜底（写作规范 §2.4）。Phase 1 起导出供测试断言 11 份核心模板不再回退到它。 */
export const TONE_FALLBACK = "使用通用专业书面语；不模仿网络流行语，不堆叠感叹与口语";

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const LIST_RE = /^(?:[-*+]\s+|\d+[.、．)]\s+|[（(]\d+[)）]\s*|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]\s*)/;
const QUOTE_RE = /^>\s?/;
const TABLE_SEP_RE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/;
/** 正文内的句式块标记：`句式库：` / `典型句式：` / `常用句式：` / `目标图景句式：` / `必要性句式库：`。 */
const MARKER_RE = /^(?:\*\*|__)?\s*(?:\d+(?:\.\d+)*\s*)?(?:句式库|典型句式|常用句式|目标图景句式|必要性句式库|句式模板)\s*(?:\*\*|__)?\s*[：:]\s*$/;

/** 章节标题（含上级标题）→ 字段。 */
const FIELD_TITLE_PATTERNS = Object.freeze({
  tone: [/称谓/, /语言强度/, /语气/, /语体/, /标题系统/],
  syntax: [/句式/, /对仗/, /排比/, /行文总则/, /过渡词/, /政策引用/],
  paragraph: [/段落/, /正文密度/],
  punctuation: [/标点/],
  numbering: [/编号/, /层级体系/, /章节树/, /总骨架/],
  forbidden: [/常见错误/, /禁忌/, /规避/],
  examples: [/示例/, /范例/, /可直接套用/, /句式库/, /典型句式/, /常用句式/, /目标图景句式/],
});
/** 图表章整章跳过；图表章下名为"编号/样式"的小节是图 X-Y 编号，不是标题层级编号。 */
const ASSET_SECTION_RE = /图表规范|图表格式|图件|表格清单|必备图|必备表|图表与版式/;
const ASSET_SUBSECTION_RE = /^(编号|编号与位置|编号与样式|样式|特殊表型)$/;
const RULE_HINT = /应|须|必须|宜|不得|禁止|避免|统一|使用|采用|保持|建议|推荐|不[要用写把凑]|切勿|注意|以免/;
const PLACEHOLDER_RE = /××|……|…|〔20××〕/;
const PUNCT_HINT = /标点|顿号|书名号|文号|引号|破折号|连字符|全角|半角|句号|分号|逗号|冒号|数字|百分比|单位|日期/;
const PARA_HINT = /段落|每段|单段|段长|一段|缩进|行距|密度|句长|长句|短句/;
/** 段落字段只收"怎么写段落"的规则，不收版式行距/缩进（那是排版器的事）。 */
const PARA_CONTENT_RE = /每段|单段|段长|一段一意|论证段|句长|长句|短句|一段一个|正文密度/;
const NUM_HINT = /编号|层级|标题|章|节|条/;
const TONE_HINT = /称谓|语气|语体|署名|发言人|自称|口吻/;
const TONE_ROW_RE = /^(称谓|署名|发言人)/;
/** 编辑期注记（"示例仅为句式示意""注：…""案例库文件不随仓库分发"）不是写作规则。 */
const EDITORIAL_NOTE_RE = /^(?:注|说明|提示)[：:]|示例仅为|示例中的.*核对|仅为(?:句式|示意)|不随仓库分发|仅作文风参照/;
const FONT_CELL_RE = /^(?:\d+(?:\.\d+)?\s*pt|[是否]|(?:方正)?小?标宋(?:简体)?|宋体|黑体|楷体(?:_GB2312)?|仿宋(?:_GB2312)?|微软雅黑|Times New Roman)$/i;
/** 字段内优先级：命中越靠前的提示词越先保留（保证裁剪后留下的是定义性规则）。 */
const FIELD_PRIORITY = Object.freeze({
  tone: [/称谓/, /语体/, /语气/, /“应”/, /“不得”/, /“严禁”/, /“原则上”/],
  syntax: [/对仗/, /四字格/, /排比/, /政策/, /三句法/, /破折号/, /判断句/, /一是/, /结构/],
  paragraph: [/正文密度/, /每段/, /一段一意/, /论证段/],
  punctuation: [/全角/, /顿号/, /书名号/, /文号/, /引号/, /破折号/, /连字符/, /数字/],
  numbering: [/^层级：/, /四层/, /最多四层/, /同级/, /统一/],
  forbidden: [],
});
/** 事实源优先级（方案 §4.1）：voice sample 高于模板风格卡（含模板覆盖块与场景人工卡），模板覆盖块高于场景人工卡。 */
const SOURCE_RANK = Object.freeze({ voice: 6, profile: 5, override: 4, scene: 3, auto: 2, base: 1, fallback: 0 });
const VOICE_CONNECTIVES = Object.freeze([
  "一是", "二是", "三是", "同时", "此外", "因此", "但是", "总体来看", "从历史发展看", "从发展需要看",
  "从中央要求看", "坚持", "推动", "围绕", "按照", "根据", "综上", "下一步", "在此基础上",
]);

function stripMarkers(line) {
  return String(line || "")
    .replace(QUOTE_RE, "")
    .replace(LIST_RE, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function tableCells(line) {
  return String(line || "").replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim()).filter(Boolean);
}

/** 按标题切段（代码围栏内的 `#` 不算标题），并记录上级标题链。 */
function splitSections(markdown) {
  const sections = [{ level: 0, title: "", path: [], lines: [] }];
  const stack = [];
  let inFence = false;
  for (const raw of String(markdown || "").split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      sections[sections.length - 1].lines.push(line);
      continue;
    }
    if (!inFence) {
      const heading = line.match(HEADING_RE);
      if (heading) {
        const level = heading[1].length;
        while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
        sections.push({ level, title: heading[2].trim(), path: stack.map((item) => item.title), lines: [] });
        stack.push({ level, title: heading[2].trim() });
        continue;
      }
    }
    sections[sections.length - 1].lines.push(line);
  }
  return sections;
}

/** 一段正文里的"单元"：普通段落 / 列表项 / 引用块 / 表格行 / 代码块。 */
function sectionUnits(section) {
  const units = [];
  let paragraph = [];
  let fence = null;
  let marker = false;
  const flushParagraph = () => {
    if (paragraph.length) {
      units.push({ kind: "paragraph", text: paragraph.join(" "), marker });
      paragraph = [];
    }
  };
  const lines = section.lines;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (/^```/.test(line)) {
      flushParagraph();
      if (fence) {
        units.push({ kind: "code", text: fence.join("\n"), marker });
        fence = null;
      } else {
        fence = [];
      }
      continue;
    }
    if (fence) {
      // 代码块保留原始缩进（章节树靠缩进区分层级）。
      fence.push(lines[index].replace(/\s+$/, ""));
      continue;
    }
    if (!line) {
      flushParagraph();
      continue;
    }
    if (TABLE_SEP_RE.test(line) || /^<!--/.test(line)) continue;
    if (MARKER_RE.test(line)) {
      flushParagraph();
      marker = true;
      continue;
    }
    if (/^\|/.test(line)) {
      flushParagraph();
      // 紧跟分隔行的是表头（"项目 | 规范"、"错误 | 表现 | 规避"），不是规则。
      if (TABLE_SEP_RE.test((lines[index + 1] || "").trim())) continue;
      units.push({ kind: "table", cells: tableCells(line), marker });
      continue;
    }
    if (LIST_RE.test(line) || QUOTE_RE.test(line)) {
      flushParagraph();
      units.push({ kind: QUOTE_RE.test(line) ? "quote" : "list", text: stripMarkers(line), marker });
      continue;
    }
    // 句式块结束于第一行普通正文（如"**2.3 必要性（四个维度）**"）：之后的单元不再属于句式块。
    if (marker) {
      flushParagraph();
      marker = false;
    }
    paragraph.push(stripMarkers(line));
  }
  flushParagraph();
  if (fence) units.push({ kind: "code", text: fence.join("\n"), marker });
  return units.filter((unit) => (unit.kind === "table" ? unit.cells.length > 0 : unit.text));
}

/** 规则句 vs 范例句：标签式（"结论先行：…"）与含模态词的按规则；引号/破折号/占位符开头按范例。 */
function isExampleUnit(unit) {
  if (unit.kind === "code") return true;
  const text = String(unit.text || "").trim();
  if (/^[“「]/.test(text) || /^——/.test(text) || /^【[^】]{1,10}】/.test(text)) return true;
  if (/^[一-龥A-Za-z0-9]{2,10}[：:]/.test(text)) return false;
  if (RULE_HINT.test(text)) return false;
  return PLACEHOLDER_RE.test(text);
}

function routeRule(text, matched) {
  if (matched.size === 1) return [...matched][0];
  if (matched.has("punctuation") && PUNCT_HINT.test(text)) return "punctuation";
  if (matched.has("paragraph") && PARA_HINT.test(text)) return "paragraph";
  if (matched.has("numbering") && NUM_HINT.test(text)) return "numbering";
  if (matched.has("tone") && TONE_HINT.test(text)) return "tone";
  return [...matched][0];
}

/** 常见错误条目压成一条可执行的禁令：优先取"规避"部分。 */
function condensePitfall(text) {
  const source = String(text || "").trim();
  const hit = source.match(/规避(?:方法|措施|做法)?[：:]\s*(.+)$/);
  if (!hit) return source.replace(/^错误(?:类型)?[：:]\s*/, "").replace(/[。；;]\s*$/, "");
  const label = source.slice(0, hit.index).replace(/^错误(?:类型)?[：:]\s*/, "").split(/[，。；]/)[0].trim();
  const action = hit[1].replace(/[。；;]\s*$/, "").trim();
  return label ? `避免「${label}」：${action}` : action;
}

/** 字体字号表里的称谓行：去掉字体/字号/是否加粗列，只留写法。 */
function toneRow(cells) {
  const head = cells[0];
  const inner = head.match(/（(.+)）$/)?.[1] || "";
  const label = head.replace(/（.+）$/, "").trim();
  const rest = cells.slice(1).filter((cell) => !FONT_CELL_RE.test(cell));
  if (inner && /[：:]$/.test(inner)) return `${label}：${inner}${rest.join("，")}`;
  return `${label}：${[inner, ...rest].filter(Boolean).join("，")}`;
}

/** 模板 H1 标题压成文体名："01_年度工作报告模板（详版）" → "年度工作报告"。 */
function genreLabel(title) {
  return String(title || "")
    .replace(/^\d+[\s_]*/, "")
    .replace(/（[^）]*）\s*$/, "")
    .replace(/模板详版$/, "")
    .replace(/模板$/, "")
    .trim();
}

/** 取括号外的第一个写法：按 "/" 或 "或" 截断，再去掉省略号。 */
function firstAlternative(value) {
  const text = String(value || "");
  let depth = 0;
  let out = "";
  for (const char of text) {
    if (char === "（" || char === "(") depth += 1;
    if (char === "）" || char === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (char === "/" || char === "或")) break;
    out += char;
  }
  return out.replace(/…+/g, "").replace(/[、，,]\s*$/, "").trim();
}

const TREE_PREFIX_RE = /^(?:第[一二三四五六七八九十百\d]+[章节条]|[一二三四五六七八九十]+、|（[一二三四五六七八九十]+）|\([一二三四五六七八九十]+\)|[一二三四五六七八九十]+是|\d+[.、．]|\d+）|（\d+）|\(\d+\)|[①②③④⑤⑥⑦⑧⑨⑩])/;

/** 章节树代码块按缩进取每层编号前缀，压成"层级：一、 → （一） → 1. → （1）"。 */
function numberingSchemeFromTree(block) {
  const byIndent = new Map();
  for (const raw of String(block || "").split("\n")) {
    if (!raw.trim()) continue;
    const indent = raw.match(/^\s*/)[0].length;
    const prefix = raw.trim().match(TREE_PREFIX_RE)?.[0];
    if (!prefix) continue;
    if (!byIndent.has(indent)) byIndent.set(indent, []);
    byIndent.get(indent).push(prefix);
  }
  const levels = [...byIndent.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, 4)
    .map(([, prefixes]) => {
      const arabic = prefixes.find((item) => /^(?:\d|（\d|\(\d)/.test(item));
      const picked = arabic || prefixes[0];
      return picked.replace(/是$/, "是…");
    });
  // 至少两层才算是层级体系（单层多半是章节清单，不是编号体系）。
  return levels.length >= 2 ? `层级：${levels.join(" → ")}` : "";
}

/** 编号体系代码块压成一行"层级：A → B → C → D"（只取每层的第一种写法，四层封顶）。 */
function numberingScheme(block) {
  const raw = String(block || "").split("\n");
  const lines = raw.map((line) => line.trim()).filter(Boolean);
  // 有缩进的是章节树（"一、… / （一）… / 1. …"），按缩进取编号前缀。
  if (raw.some((line) => /^\s{2,}\S/.test(line))) return numberingSchemeFromTree(block);
  const labeled = lines
    .map((line) => line.match(/^([^：:\s]{1,6})[：:]\s*(.+)$/) || line.match(/^(\S{2,4})\s{2,}(.+)$/))
    .filter(Boolean);
  if (labeled.length >= 2) {
    const levels = labeled.slice(0, 4).map((match) => firstAlternative(match[2])).filter(Boolean);
    return levels.length ? `层级：${levels.join(" → ")}` : "";
  }
  if (lines.length === 1 && lines[0].includes("→")) return `层级：${lines[0]}`;
  return numberingSchemeFromTree(block);
}

function emptyFields() {
  return { tone: [], syntax: [], paragraph: [], punctuation: [], numbering: [], forbidden: [], examples: [] };
}

/**
 * 从模板正文抽取七个字段（纯函数）。
 * @returns {{tone:string[], syntax:string[], paragraph:string[], punctuation:string[], numbering:string[], forbidden:string[], examples:string[]}}
 */
export function extractStyleFields(markdown) {
  const out = emptyFields();
  const exampleOrigins = [];
  const push = (field, text, origin = -1) => {
    const value = String(text || "").trim();
    if (!field || !value) return;
    out[field].push(value);
    if (field === "examples") exampleOrigins.push(origin);
  };
  const sections = splitSections(markdown);
  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
    const section = sections[sectionIndex];
    const context = [...section.path, section.title].join(" / ");
    if (ASSET_SECTION_RE.test(context)) continue;
    if (ASSET_SUBSECTION_RE.test(section.title) && /图表|图件|表格/.test(section.path.join(" / "))) continue;
    const matched = new Set(STYLE_FIELDS.filter((field) => FIELD_TITLE_PATTERNS[field].some((re) => re.test(context))));
    const collectsExamples = matched.has("examples") || matched.has("syntax");
    const exampleOnly = matched.has("examples") && !matched.has("syntax");
    for (const unit of sectionUnits(section)) {
      if (unit.kind === "table") {
        const cells = unit.cells;
        if (matched.has("forbidden")) {
          const action = cells.length >= 3 ? cells[cells.length - 1] : cells[1] || "";
          push("forbidden", `避免「${cells[0]}」：${action}`);
          if (PARA_CONTENT_RE.test(cells.join(" "))) push("paragraph", `避免「${cells[0]}」：${action}`);
          continue;
        }
        if (unit.marker && !matched.size) {
          // 句式块里的表格（如"句式 | 适用维度 | 例句"）按范例收。
          push("examples", cells.length >= 3 ? `${cells[0]}（${cells[1]}）：${cells[2]}` : cells.join("："), sectionIndex);
          continue;
        }
        if (TONE_ROW_RE.test(cells[0])) push("tone", toneRow(cells));
        else if (/^编号体系/.test(cells[0])) push("numbering", `${cells[0]}：${cells.slice(1).join("，")}`);
        else if (matched.has("paragraph")) {
          const row = `${cells[0]}：${cells.slice(1).join("，")}`;
          if (PARA_CONTENT_RE.test(row)) push("paragraph", row);
        }
        else if (matched.has("punctuation")) push("punctuation", `${cells[0]}：${cells.slice(1).join("，")}`);
        else if (matched.has("numbering")) push("numbering", `${cells[0]}：${cells.slice(1).join("，")}`);
        else if (matched.has("tone")) push("tone", `${cells[0]}：${cells.slice(1).join("，")}`);
        continue;
      }
      if (unit.kind === "code") {
        if (matched.has("numbering")) push("numbering", numberingScheme(unit.text));
        else if (matched.has("tone")) for (const line of unit.text.split("\n")) push("tone", line);
        else if (collectsExamples || unit.marker) push("examples", unit.text.split("\n").map((line) => line.trim()).join("\n"), sectionIndex);
        continue;
      }
      if (!matched.size && !unit.marker) {
        // 标题没命中时仍要捞散落规则："编号体系：…" 行。
        if (/^编号体系[：:]/.test(unit.text)) push("numbering", unit.text);
        continue;
      }
      if (matched.has("forbidden")) {
        push("forbidden", condensePitfall(unit.text));
        if (PARA_CONTENT_RE.test(unit.text)) push("paragraph", condensePitfall(unit.text));
        continue;
      }
      const example = unit.marker || exampleOnly ? true : isExampleUnit(unit);
      if (example && (collectsExamples || unit.marker)) {
        // 句式块（"句式库："）里都是实测原句，一律按范例收；章节里的短引号句式按句式规则收。
        if (!unit.marker && /^[“「]/.test(unit.text) && unit.text.length <= 80) push("syntax", unit.text);
        else push("examples", unit.text, sectionIndex);
        continue;
      }
      if (/^[一-龥]{1,4}[：:]$/.test(unit.text) || EDITORIAL_NOTE_RE.test(unit.text)) continue;
      const field = matched.size ? routeRule(unit.text, matched) : "syntax";
      if (field === "paragraph" && !PARA_CONTENT_RE.test(unit.text)) continue;
      if (field === "numbering") {
        if (/\d+(?:\.\d+)?\s*pt/.test(unit.text)) continue;
        const short = unit.text.replace(/（[^）]*）\s*$/, "").trim();
        push("numbering", short.length >= 8 ? short : unit.text);
        continue;
      }
      push(field, unit.text);
    }
  }
  out.exampleOrigins = exampleOrigins;
  return out;
}

/** 解析模板内的人工覆盖块；返回 { fields, ignored }（未识别的字段名记入 ignored，不静默丢弃）。 */
export function parseOverrideBlock(markdown) {
  const text = String(markdown || "");
  const begin = text.indexOf("<!-- style-card:begin");
  const end = text.indexOf("<!-- style-card:end");
  const fields = {};
  const ignored = [];
  if (begin < 0 || end < 0 || end < begin) return { fields, ignored };
  let current = null;
  for (const raw of text.slice(begin, end).split(/\r?\n/).slice(1)) {
    const line = raw.trim();
    if (!line || /^<!--/.test(line)) continue;
    const fieldMatch = line.match(/^([A-Za-z_]+)\s*[：:]\s*$/);
    if (fieldMatch) {
      const name = fieldMatch[1].toLowerCase();
      if (STYLE_FIELDS.includes(name)) {
        current = name;
        fields[name] = fields[name] || [];
      } else {
        ignored.push(name);
        current = null;
      }
      continue;
    }
    if (current) fields[current].push(stripMarkers(line));
  }
  return { fields, ignored };
}

/**
 * voice sample 特征（写作规范 §2.4）：只取句长、段长、称谓、开头方式与常用连接词，不复制原句。
 * @returns {null|{sentences:number, avg:number, p10:number, p90:number, longShare:number, paraAvg:number, salutation:string, opening:string, connectives:string[]}}
 */
export function analyzeVoiceSample(text) {
  const source = String(text || "");
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const paragraphs = lines.filter((line) => !/^#{1,6}\s/.test(line) && !LIST_RE.test(line) && !/^\|/.test(line));
  const sentences = [];
  for (const paragraph of paragraphs) {
    for (const piece of paragraph.split(/[。！？；]/)) {
      const value = piece.trim();
      if (value.length >= 4) sentences.push(value);
    }
  }
  if (!sentences.length) return null;
  const lengths = sentences.map((item) => item.length).sort((a, b) => a - b);
  const avg = Math.round(lengths.reduce((sum, value) => sum + value, 0) / lengths.length);
  const p10 = lengths[Math.floor(lengths.length * 0.1)];
  const p90 = lengths[Math.min(lengths.length - 1, Math.floor(lengths.length * 0.9))];
  const longShare = Math.round((lengths.filter((value) => value > 60).length / lengths.length) * 100);
  const paraAvg = Math.round(paragraphs.reduce((sum, item) => sum + item.length, 0) / Math.max(1, paragraphs.length));
  const salutation = lines.slice(0, 3).find((line) => /[：:]$/.test(line) && line.length <= 30) || "";
  const opening = sentences[0].slice(0, 8);
  const connectives = VOICE_CONNECTIVES
    .map((word) => ({ word, count: source.split(word).length - 1 }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 5)
    .map((item) => item.word);
  return { sentences: sentences.length, avg, p10, p90, longShare, paraAvg, salutation, opening, connectives };
}

function voiceLines(field, voice) {
  if (field === "tone") {
    const lines = [];
    if (voice.salutation) lines.push(`称谓：${voice.salutation}`);
    if (voice.opening) lines.push(`开头方式：首句以“${voice.opening}……”起笔`);
    return lines;
  }
  if (field === "syntax") {
    const lines = [
      `句长：平均 ${voice.avg} 字（多数句子 ${voice.p10}–${voice.p90} 字），长句占 ${voice.longShare}%`,
      `段落：平均 ${voice.paraAvg} 字/段`,
    ];
    if (voice.connectives.length) lines.push(`常用连接：${voice.connectives.join("、")}`);
    return lines;
  }
  return [];
}

function normalizeKey(text) {
  return String(text || "").replace(/[\s，。；、：:；,.;“”"《》（）()【】〔〕\-—]/g, "");
}

function byteLength(text) {
  return Buffer.byteLength(String(text || ""), "utf8");
}

/** 排序：事实源优先级高的在前；自动抽取的行里命中字段提示词的在前（裁剪时先丢不命中的）；人工写的行保持原顺序。 */
function prioritize(field, entries) {
  const hints = FIELD_PRIORITY[field] || [];
  return entries
    .map((entry, index) => ({
      entry,
      index,
      rank: SOURCE_RANK[entry.source] ?? 0,
      hit: (SOURCE_RANK[entry.source] ?? 0) >= SOURCE_RANK.scene ? index : hints.findIndex((re) => re.test(entry.text)),
      // 自动抽取的行按提示词排序；人工写的行（voice/override/scene）保持原顺序。
    }))
    .sort((a, b) => b.rank - a.rank || (a.hit < 0 ? 99 : a.hit) - (b.hit < 0 ? 99 : b.hit) || a.index - b.index)
    .map((item) => item.entry);
}

/** 范例去同质化：同一来源里先各取一段（按章节），再按原顺序补足，避免三个范例都是同一种句式。 */
function diversify(entries) {
  const out = [];
  let index = 0;
  while (index < entries.length) {
    const source = entries[index].source;
    const group = [];
    while (index < entries.length && entries[index].source === source) {
      group.push(entries[index]);
      index += 1;
    }
    const seen = new Set();
    const first = [];
    const rest = [];
    for (const entry of group) {
      if (entry.origin >= 0 && !seen.has(entry.origin)) {
        seen.add(entry.origin);
        first.push(entry);
      } else {
        rest.push(entry);
      }
    }
    out.push(...first, ...rest);
  }
  return out;
}

function trimField(entries, capBytes) {
  const kept = [];
  let bytes = 0;
  let dropped = 0;
  for (const entry of entries) {
    let text = entry.text;
    let size = byteLength(text) + 2;
    if (bytes + size > capBytes && kept.length) {
      // 放不下时先试着去掉句末的括号补充说明，仍放不下才丢整行。
      const short = text.replace(/（[^）]*）\s*$/, "").trim();
      if (short.length >= 6 && short !== text && bytes + byteLength(short) + 2 <= capBytes) {
        text = short;
        size = byteLength(text) + 2;
      } else {
        dropped += 1;
        continue;
      }
    }
    kept.push(text === entry.text ? entry : { ...entry, text, shortened: true });
    bytes += size;
  }
  return { kept, dropped };
}

/**
 * 组装风格卡（纯函数）。
 * @param {object} input
 * @param {string} [input.templateText] 模板正文
 * @param {string} [input.templateFile] 模板文件名（用于查 P-1 可得性表）
 * @param {string} [input.baseText] 通用底座正文（00_总览通用规范）
 * @param {object|null} [input.sceneCard] 场景人工卡（文体风格卡.json 的一项）
 * @param {string} [input.voiceSample] 工作区 voice sample 正文
 */
export function buildStyleCard({ templateText = "", templateFile = "", baseText = "", sceneCard = null, voiceSample = "", profileCard = null } = {}) {
  const declared = TEMPLATE_STYLE_AVAILABILITY[templateFile] || null;
  const override = parseOverrideBlock(templateText);
  const auto = extractStyleFields(templateText);
  const base = baseText ? extractStyleFields(baseText) : emptyFields();
  const voice = voiceSample ? analyzeVoiceSample(voiceSample) : null;
  const fields = {};
  for (const field of STYLE_FIELDS) {
    const entries = [];
    // Phase 1：ResolvedTemplateProfile.writing.styleCard 是精编人工卡，优先级高于旧场景人工卡/模板覆盖块，
    // 但仍低于工作区 voice sample（写作规范 §2.4）。
    for (const line of profileCard?.[field] || []) entries.push({ text: line, source: "profile", origin: -1 });
    for (const line of override.fields[field] || []) entries.push({ text: line, source: "override", origin: -1 });
    for (const line of sceneCard?.style?.[field] || []) entries.push({ text: line, source: "scene", origin: -1 });
    if (voice) for (const line of voiceLines(field, voice)) entries.push({ text: line, source: "voice", origin: -1 });
    auto[field].forEach((line, index) => entries.push({ text: line, source: "auto", origin: auto.exampleOrigins?.[index] ?? -1 }));
    base[field].forEach((line, index) => entries.push({ text: line, source: "base", origin: base.exampleOrigins?.[index] ?? -1 }));
    if (field === "forbidden") for (const line of FORBIDDEN_BASE_LINES) entries.push({ text: line, source: "base", origin: -1 });
    if (field === "tone" && !entries.length) entries.push({ text: TONE_FALLBACK, source: "fallback", origin: -1 });
    // 模板自带编号层级时，底座里同形的"层级：…"不再并列出现（两套编号体系会互相打架）。
    const hasOwnScheme = field === "numbering" && entries.some((entry) => entry.source !== "base" && /^(?:层级|编号体系)[：:]/.test(entry.text));
    const candidates = hasOwnScheme
      ? entries.filter((entry) => !(entry.source === "base" && /^(?:层级|编号体系)[：:]/.test(entry.text)))
      : entries;
    const seen = new Set();
    let unique = candidates.filter((entry) => {
      const key = normalizeKey(entry.text);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (field === "examples") unique = unique.filter((entry) => entry.text.length >= STYLE_CARD_BUDGET.minExampleChars);
    const ordered = field === "examples" ? diversify(unique) : prioritize(field, unique);
    const manual = ordered.some((entry) => entry.source === "override" || entry.source === "scene" || entry.source === "profile");
    const cap = field === "examples"
      ? Number.MAX_SAFE_INTEGER
      : Math.round(FIELD_BYTES[field] * (manual ? MANUAL_SOURCE_SCALE : 1));
    const { kept, dropped } = trimField(ordered, cap);
    fields[field] = {
      lines: kept,
      sources: [...new Set(kept.map((entry) => entry.source))],
      autoCount: kept.filter((entry) => entry.source === "auto").length,
      dropped,
      truncated: dropped > 0,
      needsOverride: declared?.[field] === "manual" && !kept.some((entry) => entry.source === "override" || entry.source === "scene" || entry.source === "voice" || entry.source === "profile"),
    };
  }

  // 规则总量兜底：超预算时从优先级最低的尾部行开始丢（base → auto → voice → scene → override）。
  const rulesBytes = () => RULE_FIELDS.reduce((sum, field) => sum + fields[field].lines.reduce((acc, entry) => acc + byteLength(entry.text) + 2, 0), 0);
  while (rulesBytes() > STYLE_CARD_BUDGET.rulesBytes) {
    let victim = null;
    for (const field of RULE_FIELDS) {
      const lines = fields[field].lines;
      if (!lines.length) continue;
      const last = lines[lines.length - 1];
      if (!victim || SOURCE_RANK[last.source] < SOURCE_RANK[victim.last.source]) victim = { field, last };
    }
    if (!victim) break;
    fields[victim.field].lines = fields[victim.field].lines.filter((entry) => entry !== victim.last);
    fields[victim.field].dropped += 1;
    fields[victim.field].truncated = true;
  }

  // 范例：取前 3 段真实原句，按整卡预算裁剪（规则优先、范例截断）。
  const card = {
    templateFile: templateFile || "",
    label: sceneCard?.label || genreLabel(String(templateText).match(/^#\s+(.+)$/m)?.[1] || "") || "通用书面语",
    sceneId: sceneCard ? String(sceneCard.id || "") : "",
    fields,
    declared,
    voiceSample: Boolean(voice),
    overrideIgnored: override.ignored,
    truncated: false,
    bytes: { rules: 0, examples: 0, total: 0 },
  };
  const skeleton = renderStyleCardPrompt({ ...card, fields: { ...fields, examples: { ...fields.examples, lines: [] } } });
  const exampleOverhead = byteLength("【范例｜先学句式与节奏，不要照抄其中的地名、数字与专名】\n") + 3 * 3;
  const exampleBudget = Math.max(0, Math.min(STYLE_CARD_BUDGET.examplesBytes, STYLE_CARD_BUDGET.totalBytes - byteLength(skeleton) - exampleOverhead));
  const examples = [];
  let exampleBytes = 0;
  let examplesDropped = 0;
  for (const entry of fields.examples.lines) {
    if (examples.length >= STYLE_CARD_BUDGET.maxExamples) {
      examplesDropped += 1;
      continue;
    }
    let text = entry.text.length > STYLE_CARD_BUDGET.maxExampleChars
      ? `${entry.text.slice(0, STYLE_CARD_BUDGET.maxExampleChars)}…`
      : entry.text;
    if (exampleBytes + byteLength(text) + 3 > exampleBudget && examples.length) {
      examplesDropped += 1;
      continue;
    }
    while (exampleBytes + byteLength(text) + 3 > exampleBudget && text.length > 40) text = `${text.slice(0, Math.floor(text.length * 0.8))}…`;
    examples.push({ ...entry, text });
    exampleBytes += byteLength(text) + 3;
  }
  fields.examples.lines = examples;
  fields.examples.dropped = examplesDropped;
  fields.examples.truncated = examplesDropped > 0;
  card.truncated = STYLE_FIELDS.some((field) => fields[field].truncated);
  const rendered = renderStyleCardPrompt(card);
  card.bytes = {
    rules: RULE_FIELDS.reduce((sum, field) => sum + fields[field].lines.reduce((acc, entry) => acc + byteLength(entry.text) + 2, 0), 0),
    examples: exampleBytes,
    total: byteLength(rendered),
  };
  return card;
}

/** 渲染成提示词片段：范例优先，其余按字段顺序，末尾带"写完逐条自检"。 */
export function renderStyleCardPrompt(card) {
  if (!card?.fields) return "";
  const head = [`文体="${card.label || "通用书面语"}"`];
  if (card.templateFile) head.push(`模板="${card.templateFile}"`);
  const parts = [`<style_card ${head.join(" ")}>`];
  const examples = card.fields.examples?.lines || [];
  if (examples.length) {
    parts.push("【范例｜先学句式与节奏，不要照抄其中的地名、数字与专名】");
    examples.forEach((entry, index) => parts.push(`${index + 1}. ${entry.text}`));
  }
  for (const field of RULE_FIELDS) {
    const lines = card.fields[field]?.lines || [];
    if (!lines.length) continue;
    parts.push(`【${FIELD_LABELS[field]}】`);
    for (const entry of lines) parts.push(`- ${entry.text}`);
  }
  parts.push("【写完逐条自检】① 命中【禁用】的句子改写或删除；② 范例只学句式与节奏，不抄内容；③ 论断尽量配数字与出处；④ 单段不超过 300 字、一段一意。");
  parts.push("</style_card>");
  return parts.join("\n");
}

function fileSignature(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}|${stat.size}`;
  } catch {
    return "missing";
  }
}

let sceneCache = null;
/** 读取场景人工卡（按 mtime+size 失效）。 */
export function loadSceneStyleCard(sceneId) {
  const signature = fileSignature(SCENE_CARD_FILE);
  if (!sceneCache || sceneCache.signature !== signature) {
    let data = { scenes: {} };
    try {
      data = JSON.parse(fs.readFileSync(SCENE_CARD_FILE, "utf8"));
    } catch {}
    sceneCache = { signature, data };
  }
  const entry = sceneCache.data.scenes?.[String(sceneId || "")];
  return entry ? { id: String(sceneId || ""), ...entry } : null;
}

/** 工作区 voice sample：`memory/style-{project}.md`；多个时优先与工作区同名的，其次取最近修改的。 */
export function findVoiceSample(workspace) {
  const root = String(workspace || "");
  if (!root) return null;
  const dir = path.join(root, "memory");
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => /^style-.+\.md$/i.test(name));
  } catch {
    return null;
  }
  if (!names.length) return null;
  const base = path.basename(path.resolve(root)).toLowerCase();
  const preferred = names.find((name) => name.slice(6, -3).toLowerCase() === base)
    || names.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs)[0];
  const file = path.join(dir, preferred);
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.trim() ? { file, text } : null;
  } catch {
    return null;
  }
}

const CACHE = new Map();
const MAX_CACHE_ENTRIES = 32;

/**
 * 仅对「真实位于 traffic-material 目录内」的模板自动解析 Profile 风格卡；
 * 临时目录/合成模板（测试用）不回退成 Profile，仍走自动抽取，避免误判。
 */
function resolveProfileForStyleCard(resolved, workspace) {
  if (!resolved?.absPath) return null;
  const abs = path.resolve(resolved.absPath);
  const tplDir = path.resolve(TEMPLATE_DIR);
  if (!(abs.startsWith(tplDir + path.sep) || abs === tplDir)) return null;
  const relPath = `templates/traffic-material/${path.basename(abs)}`;
  const profile = resolveTemplateProfile({ template: relPath, format: "", workspace });
  return profile && profile.matchedBy === "explicit" && profile.sourceDoc?.relPath ? profile : null;
}

/**
 * 读取并缓存风格卡。缓存键 = 模板路径 + mtime + size + 场景 + 底座签名 + 人工卡签名 + Profile id + voice sample 签名。
 * @param {object} input
 * @param {object|null} [input.template] matchTemplate / resolveTemplateTarget 的返回值，或 capabilityPlan.template（含 relPath）
 * @param {string} [input.sceneId]
 * @param {string} [input.workspace]
 * @param {object|null} [input.profile] 已解析的 ResolvedTemplateProfile（可省略，自动按 traffic-material 模板解析）
 */
export function loadStyleCard({ template = null, sceneId = "", workspace = "", profile = null } = {}) {
  const resolved = template?.absPath ? template : (template?.relPath ? resolveTemplateTarget(template.relPath) : null);
  const templateFile = resolved?.absPath ? path.basename(resolved.absPath) : "";
  const baseFile = path.join(TEMPLATE_DIR, BASE_TEMPLATE_FILE);
  const voice = findVoiceSample(workspace);
  const resolvedProfile = profile || resolveProfileForStyleCard(resolved, workspace);
  const key = [
    resolved?.absPath || "",
    resolved?.absPath ? fileSignature(resolved.absPath) : "",
    String(sceneId || ""),
    fileSignature(baseFile),
    fileSignature(SCENE_CARD_FILE),
    // NB-1：缓存键补齐 Profile 文件路径 + mtime+size 签名，工作区修改同名 Profile 后不再命中旧缓存。
    resolvedProfile ? `${resolvedProfile.profileId}|${resolvedProfile.source}|${resolvedProfile.file || ""}|${resolvedProfile.signature || ""}` : "",
    voice ? `${voice.file}|${fileSignature(voice.file)}` : "",
  ].join("\u0000");
  const cached = CACHE.get(key);
  if (cached) return cached;
  let templateText = "";
  let baseText = "";
  try {
    if (resolved?.absPath) templateText = fs.readFileSync(resolved.absPath, "utf8");
  } catch {}
  try {
    baseText = fs.readFileSync(baseFile, "utf8");
  } catch {}
  const card = buildStyleCard({
    templateText,
    templateFile,
    baseText,
    profileCard: resolvedProfile?.writing?.styleCard || null,
    sceneCard: loadSceneStyleCard(sceneId),
    voiceSample: voice?.text || "",
  });
  card.sceneId = String(sceneId || "");
  card.profileId = resolvedProfile?.profileId || "";
  card.voiceSampleFile = voice ? path.basename(voice.file) : "";
  CACHE.set(key, card);
  while (CACHE.size > MAX_CACHE_ENTRIES) CACHE.delete(CACHE.keys().next().value);
  return card;
}

export function clearStyleCardCache() {
  CACHE.clear();
  sceneCache = null;
}
