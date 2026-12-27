/**
 * 写后风格 lint（方案 2026-12-14-002 §4.3）。
 *
 * A 类（格式/标点）→ error：确定性可判定，命中必须修；
 * B 类（文风）→ warn：**只报告**，不进 qaPassed、不进验收与提交门禁（写作规范 §4 第 7 条、§7）。
 *
 * 边界：
 *   - 不接管 officecli 的 "Mixed CJK/Latin punctuation"（保持 ADR 0047 的 warn），避免回退到"每次交付需修订"；
 *   - 编号层级判定复用 `server/文档引擎.mjs` 的 isNumberedHeading，不重写；
 *   - 段落/句长等统计只用于提示，不做硬拦。
 *
 * runStyleLint 是纯函数（文本进、问题出）；runStyleLintOnFile 用原生引擎读产物文本后再跑。
 */
import path from "node:path";
import { isNumberedHeading, runNativeOfficeCommand } from "../文档引擎.mjs";

export const STYLE_LINT_RULES = Object.freeze([
  { id: "pair_quotes", label: "中文引号/括号成对", severity: "error", category: "A" },
  { id: "book_title_nested", label: "书名号嵌套", severity: "error", category: "A" },
  { id: "six_angle_bracket", label: "发文字号用六角括号", severity: "error", category: "A" },
  { id: "attachment_no_punct", label: "附件名称后不加标点", severity: "error", category: "A" },
  { id: "semicolon_after_period", label: "列举内句号与分号混用", severity: "error", category: "A" },
  { id: "dash_density", label: "破折号密度", severity: "error", category: "A" },
  { id: "year_range_hyphen", label: "年份范围用半角连字符", severity: "error", category: "A" },
  { id: "date_cn", label: "公文成文日期用汉字", severity: "error", category: "A" },
  { id: "para_length", label: "段落不超过 300 字", severity: "error", category: "A" },
  { id: "heading_numbering", label: "标题编号层级", severity: "error", category: "A" },
  { id: "cliche", label: "套话词表", severity: "warn", category: "B" },
  { id: "empty_promise", label: "无主语承诺", severity: "warn", category: "B", experimental: true },
  { id: "sentence_length", label: "句长", severity: "warn", category: "B" },
  { id: "modifier_density", label: "修饰词密度", severity: "warn", category: "B", experimental: true },
  { id: "parallel_overuse", label: "同构排比", severity: "warn", category: "B", experimental: true },
  { id: "data_missing", label: "论断缺数据支撑", severity: "warn", category: "B", experimental: true },
  { id: "abbr_unexplained", label: "英文缩写未解释", severity: "warn", category: "B", experimental: true },
]);

const RULE_BY_ID = Object.freeze(Object.fromEntries(STYLE_LINT_RULES.map((rule) => [rule.id, rule])));
const MAX_PER_RULE = 5;
const MAX_TOTAL = 30;

const PAIRS = Object.freeze({ "“": "”", "‘": "’", "（": "）", "《": "》", "〈": "〉", "〔": "〕", "【": "】", "「": "」" });
const CLOSERS = new Set(Object.values(PAIRS));
const LIST_LINE_RE = /^(?:[-*+]\s+|\d+[.、．)]\s+|[（(]\d+[)）]\s*|[①②③④⑤⑥⑦⑧⑨⑩]\s*|>\s?)/;
const HEADING_LINE_RE = /^#{1,6}\s+/;
const TABLE_LINE_RE = /^\|/;
/** 模板认可的行文排比：不算"同构排比滥用"。 */
const ENDORSED_PARALLEL_RE = /^(?:[一二三四五六七八九十]+是|——|从.{1,4}看|第[一二三四五六七八九十]+[章节条]|[一二三四五六七八九十]+、|（[一二三四五六七八九十]+）|\([一二三四五六七八九十]+\)|\d+[.、．]|（\d+）|\(\d+\)|\d+）|[①②③④⑤⑥⑦⑧⑨⑩])/;
/** 段首行内强调/引用标记：提取段首同构特征前剥离，避免加粗列表误报。 */
const LEAD_EMPHASIS_RE = /^\s*(?:>\s*)?(?:\*\*|__|[*_~`])+/;
const CLICHE_PATTERNS = Object.freeze([
  /随着[^，。；\n]{0,20}的不断发展/,
  /在当今[^，。；\n]{0,20}背景下/,
  /值得注意的是/,
  /众所周知/,
  /具有(?:重要|重大|深远)(?:意义|影响)/,
  /里程碑(?:式|意义)?/,
  /开创性/,
  /赋能/,
  /抓手/,
  /综上所述/,
]);
const PROMISE_RE = /将(?:进一步|持续|不断|全面|深入|继续)[^。；\n]{0,16}(?:提升|优化|加强|推进|完善|提高|深化|巩固)/;
const CLAIM_RE = /(?:显著|明显|大幅|持续|进一步|稳步|快速|有效|全面)(?:提高|提升|下降|增长|增加|减少|突破|超过|改善|增强|优化)/;
const MODIFIERS = Object.freeze([
  "显著", "明显", "全面", "有力", "进一步", "持续", "不断", "大幅", "极大", "深刻",
  "重大", "积极", "有效", "充分", "扎实", "深入", "广泛", "迅速", "日益",
]);
const UNIT_ALLOW = new Set(["GDP", "CPI", "PPI", "PMI", "AI", "IT", "PDF", "PPT", "WORD", "EXCEL", "API", "APP", "5G", "GPS", "GIS", "BIM", "ETC", "LED", "VIP", "PC", "IP", "ID", "UV", "OA", "A4"]);
const DOMAIN_ALLOW = new Set(["TOD", "OD", "PPP", "REITS", "LOS", "RCEP", "JTG", "GB", "DB"]);
const PREFIX_STYLES = Object.freeze([
  ["cn-chapter", /^第[一二三四五六七八九十百\d]+章/],
  ["cn-article", /^第[一二三四五六七八九十百\d]+条/],
  ["cn-comma", /^[一二三四五六七八九十]+、/],
  ["cn-paren", /^（[一二三四五六七八九十]+）/],
  ["cn-paren-half", /^\([一二三四五六七八九十]+\)/],
  ["cn-enum", /^[一二三四五六七八九十]+是/],
  ["arabic-dot", /^\d+\./],
  ["arabic-dot-full", /^\d+．/],
  ["arabic-comma", /^\d+、/],
  ["arabic-paren", /^（\d+）/],
  ["arabic-paren-half", /^\(\d+\)/],
  ["arabic-paren-right", /^\d+）/],
  ["circled", /^[①②③④⑤⑥⑦⑧⑨⑩]/],
]);
const STYLE_LABELS = Object.freeze({
  "cn-chapter": "第一章",
  "cn-article": "第1条",
  "cn-comma": "一、",
  "cn-paren": "（一）",
  "cn-paren-half": "(一)",
  "cn-enum": "一是",
  "arabic-dot": "1.",
  "arabic-dot-full": "1．",
  "arabic-comma": "1、",
  "arabic-paren": "（1）",
  "arabic-paren-half": "(1)",
  "arabic-paren-right": "1）",
  circled: "①",
});

/** 去掉代码围栏、行内代码、HTML 注释与表格分隔行，保留换行结构。 */
function stripNoise(text) {
  const out = [];
  let inFence = false;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push("");
      continue;
    }
    if (inFence) {
      out.push("");
      continue;
    }
    out.push(line.replace(/`[^`]*`/g, "").replace(/<!--[\s\S]*?-->/g, ""));
  }
  return out.join("\n");
}

function splitParagraphs(body, mode) {
  const lines = body.split("\n");
  const units = [];
  if (mode === "blank") {
    let block = [];
    const flush = () => {
      if (!block.length) return;
      const allList = block.every((line) => LIST_LINE_RE.test(line));
      if (allList) for (const line of block) units.push(line.replace(LIST_LINE_RE, "").trim());
      else units.push(block.join(" "));
      block = [];
    };
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) {
        flush();
        continue;
      }
      if (HEADING_LINE_RE.test(line) || TABLE_LINE_RE.test(line)) {
        flush();
        continue;
      }
      block.push(line);
    }
    flush();
  } else {
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || HEADING_LINE_RE.test(line) || TABLE_LINE_RE.test(line)) continue;
      units.push(line.replace(LIST_LINE_RE, "").trim());
    }
  }
  return units.filter(Boolean);
}

function collectHeadings(source) {
  const headings = [];
  let inFence = false;
  for (const raw of String(source || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      headings.push({ level: heading[1].length, text: heading[2].trim() });
      continue;
    }
    const bold = line.match(/^\*\*(.+?)\*\*$|^__(.+?)__$/);
    const boldText = bold ? String(bold[1] ?? bold[2] ?? "").trim() : "";
    if (boldText && isNumberedHeading(boldText)) {
      headings.push({ level: 4, text: boldText });
      continue;
    }
    if (isNumberedHeading(line)) headings.push({ level: 4, text: line });
  }
  return headings;
}

function contextAt(body, index, radius = 40) {
  const start = Math.max(0, index - radius);
  const end = Math.min(body.length, index + radius);
  return body.slice(start, end).replace(/\s+/g, " ").trim();
}

function lineContext(body, lineIndex) {
  const lines = body.split("\n");
  return String(lines[lineIndex] || "").replace(/\s+/g, " ").trim().slice(0, 160);
}

function issue(ruleId, message, context = "") {
  const rule = RULE_BY_ID[ruleId];
  return {
    rule: ruleId,
    severity: rule.severity,
    category: rule.category,
    experimental: Boolean(rule.experimental),
    message,
    context: String(context || "").slice(0, 200),
  };
}

/** A-1/A-2：成对标点与书名号嵌套（一次扫描完成）。 */
function checkPairs(body) {
  const issues = [];
  const stack = [];
  let bookDepth = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    const prev = body[index - 1] || "";
    const next = body[index + 1] || "";
    if (PAIRS[char]) {
      // 英文撇号（it’s / ‘quoted’）不参与中文成对判定。
      if ((char === "‘" || char === "’") && /[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next)) continue;
      if (char === "《") {
        if (bookDepth >= 1 && issues.filter((item) => item.rule === "book_title_nested").length < MAX_PER_RULE) {
          issues.push(issue("book_title_nested", "书名号内再嵌套书名号时，内层应使用〈〉", contextAt(body, index)));
        }
        bookDepth += 1;
      }
      stack.push({ char, index });
      continue;
    }
    if (!CLOSERS.has(char)) continue;
    const top = stack[stack.length - 1];
    // 英文撇号（it’s）不是中文右单引号；但它正好收掉一个未闭合的‘时按右单引号处理。
    if (char === "’" && /[A-Za-z]/.test(prev) && !(top && top.char === "‘")) continue;
    if (top && PAIRS[top.char] === char) {
      stack.pop();
      if (char === "》") bookDepth = Math.max(0, bookDepth - 1);
      continue;
    }
    if (issues.filter((item) => item.rule === "pair_quotes").length < MAX_PER_RULE) {
      issues.push(issue(
        "pair_quotes",
        top ? `标点嵌套顺序错误：先出现“${top.char}”却以“${char}”收尾` : `多余的右标点“${char}”，前面没有与之配对的左标点`,
        contextAt(body, index),
      ));
    }
    // 错序恢复：从栈顶向下找与 char 匹配的开符；找到则弹出该处至栈顶的全部元素，
    // 并按弹出的“《”回收书名号深度；未找到则视为多余右标点，不弹出栈顶有效开符。
    let matchIdx = -1;
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (PAIRS[stack[i].char] === char) {
        matchIdx = i;
        break;
      }
    }
    if (matchIdx >= 0) {
      for (let i = stack.length - 1; i >= matchIdx; i -= 1) {
        const item = stack.pop();
        if (item.char === "《") bookDepth = Math.max(0, bookDepth - 1);
      }
    }
  }
  for (const open of stack.slice(0, MAX_PER_RULE)) {
    issues.push(issue("pair_quotes", `未闭合的左标点“${open.char}”`, contextAt(body, open.index)));
  }
  return issues;
}

function checkSixAngleBracket(body) {
  const issues = [];
  const pattern = /(\[\d{4}\]|\(\d{4}\)|（\d{4}）|【\d{4}】)\s*\d+\s*号/g;
  for (const match of body.matchAll(pattern)) {
    if (issues.length >= MAX_PER_RULE) break;
    issues.push(issue("six_angle_bracket", `发文字号应使用六角括号〔年份〕序号号，当前写法：${match[0]}`, contextAt(body, match.index)));
  }
  return issues;
}

function checkAttachmentPunctuation(body) {
  const issues = [];
  const lines = body.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!/^附件\s*(?:[：:]|\d)/.test(line)) continue;
    if (!/[。，；、,.;]$/.test(line)) continue;
    if (issues.length >= MAX_PER_RULE) break;
    issues.push(issue("attachment_no_punct", "附件名称后不加标点", lineContext(body, index)));
  }
  return issues;
}

/** 中文序号 → 整数（覆盖 一~十、十一~十九、二十~九十九 常见写法；无法识别返回 0）。 */
function cnNumber(text) {
  const digits = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (text === "十") return 10;
  if (digits[text]) return digits[text];
  if (text.length === 2) {
    if (text[0] === "十" && digits[text[1]]) return 10 + digits[text[1]];
    if (text[1] === "十" && digits[text[0]]) return digits[text[0]] * 10;
  }
  if (text.length === 3 && text[1] === "十" && digits[text[0]] && digits[text[2]]) {
    return digits[text[0]] * 10 + digits[text[2]];
  }
  return 0;
}

function checkSemicolonAfterPeriod(body) {
  const issues = [];
  const report = (context) => {
    if (issues.length < MAX_PER_RULE) {
      issues.push(issue("semicolon_after_period", "同一组列举内混用句号与分号（模板要求各成一句、句号收尾）", context));
    }
  };
  const tailMark = (text) => {
    const trimmed = String(text || "").trim();
    return trimmed ? trimmed[trimmed.length - 1] : "";
  };
  // 同一列举组内：前项句号收尾、后续项分号收尾才报，且只报第一条。
  const checkItems = (items) => {
    let sawPeriod = false;
    for (const item of items) {
      if (item.tail === "。") {
        sawPeriod = true;
        continue;
      }
      if (item.tail === "；" && sawPeriod) {
        report(item.context);
        return;
      }
    }
  };
  // 行首列举前缀：cn-enum / arabic-enum / cn-paren / bullet。
  const linePrefix = (line) => {
    const cnEnum = line.match(/^([一二三四五六七八九十]+)是/);
    if (cnEnum) return { style: "cn-enum", number: cnNumber(cnEnum[1]) };
    const arabicEnum = line.match(/^(\d+)(?:[.．](?!\d)|、)/);
    if (arabicEnum) return { style: "arabic-enum", number: parseInt(arabicEnum[1], 10) };
    const cnParen = line.match(/^（([一二三四五六七八九十]+)）/);
    if (cnParen) return { style: "cn-paren", number: cnNumber(cnParen[1]) };
    if (/^[-*+]\s+/.test(line)) return { style: "bullet", number: null };
    return null;
  };
  // 单段内联列举：一是/二是… 或 （1）/（2）…，按项切分。
  const inlineCnEnumRe = /([一二三四五六七八九十]+)是/g;
  const inlineArabicParenRe = /（(\d+)）/g;
  const detectInline = (line) => {
    for (const re of [inlineCnEnumRe, inlineArabicParenRe]) {
      const matches = [...line.matchAll(re)];
      if (matches.length < 2) continue;
      const items = [];
      for (let i = 0; i < matches.length; i += 1) {
        const start = matches[i].index;
        const end = i + 1 < matches.length ? matches[i + 1].index : line.length;
        const text = line.slice(start, end);
        items.push({ tail: tailMark(text), context: text.trim() });
      }
      return items;
    }
    return null;
  };

  const lines = body.split(/\r?\n/);
  let group = [];
  let groupStyle = null;
  let lastNumber = 0;
  const flushGroup = () => {
    checkItems(group);
    group = [];
    groupStyle = null;
    lastNumber = 0;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^#{1,6}\s+/.test(line)) {
      flushGroup();
      continue;
    }
    const inline = detectInline(line);
    if (inline) {
      flushGroup();
      checkItems(inline);
      continue;
    }
    const prefix = linePrefix(line);
    if (!prefix) {
      flushGroup();
      continue;
    }
    const continues = group.length > 0
      && groupStyle === prefix.style
      && (prefix.style === "bullet" || (prefix.number !== null && prefix.number === lastNumber + 1));
    if (!continues) flushGroup();
    groupStyle = prefix.style;
    lastNumber = prefix.number;
    group.push({ tail: tailMark(line), context: line });
  }
  flushGroup();
  return issues;
}

function checkDashDensity(body, { maxCount = 12, perChars = 300 } = {}) {
  const count = (body.match(/——/g) || []).length;
  const chars = body.replace(/\s+/g, "").length;
  if (count > maxCount && count * perChars > chars) {
    return [issue("dash_density", `破折号 ${count} 处 / 全文 ${chars} 字（约每 ${Math.round(chars / count)} 字 1 处），超过上限（≤${maxCount} 处且不密于每 ${perChars} 字 1 处）`, "")];
  }
  return [];
}

function checkYearRange(body, allowEmDash) {
  const issues = [];
  const pattern = /(\d{4})\s*([～~—–－])\s*(\d{4})\s*年/g;
  for (const match of body.matchAll(pattern)) {
    if (issues.length >= MAX_PER_RULE) break;
    if (allowEmDash && match[2] === "—") continue;
    issues.push(issue("year_range_hyphen", `年份范围应使用半角连字符（${match[1]}-${match[3]}年），当前写法：${match[0]}`, contextAt(body, match.index)));
  }
  return issues;
}

function checkDateCn(body) {
  const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
  const issues = [];
  for (const line of lines.slice(-10)) {
    if (/^\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日$/.test(line)) {
      issues.push(issue("date_cn", "公文成文日期应使用汉字（如 二〇二六年一月十三日）", line));
    }
  }
  return issues;
}

function checkParaLength(paragraphs, { maxChars = 300 } = {}) {
  const issues = [];
  for (const paragraph of paragraphs) {
    const length = paragraph.replace(/\s+/g, "").length;
    if (length <= maxChars) continue;
    if (issues.length >= MAX_PER_RULE) break;
    issues.push(issue("para_length", `单段 ${length} 字，超过 ${maxChars} 字上限（一段一意，长段按语义拆分）`, paragraph.slice(0, 60)));
  }
  return issues;
}

function checkHeadingNumbering(headings) {
  const issues = [];
  for (const heading of headings) {
    if (heading.level >= 6 && issues.length < MAX_PER_RULE) {
      issues.push(issue("heading_numbering", "标题层级超过四层（正文最多四层：## → #####）", heading.text));
    }
    if (/^\d+(?:\.\d+){4,}/.test(heading.text) && issues.length < MAX_PER_RULE) {
      issues.push(issue("heading_numbering", "编号超过四层，应压缩或拆章", heading.text));
    }
  }
  const byLevel = new Map();
  for (const heading of headings) {
    if (heading.level < 2) continue;
    const style = PREFIX_STYLES.find(([, re]) => re.test(heading.text))?.[0];
    if (!style) continue;
    if (!byLevel.has(heading.level)) byLevel.set(heading.level, new Map());
    const bucket = byLevel.get(heading.level);
    if (!bucket.has(style)) bucket.set(style, heading.text);
  }
  for (const [level, bucket] of byLevel) {
    if (bucket.size < 2 || issues.length >= MAX_PER_RULE) continue;
    const [first, second] = [...bucket.entries()];
    issues.push(issue(
      "heading_numbering",
      `第 ${level - 1} 层标题编号混用：“${STYLE_LABELS[first[0]]}”（例：${first[1].slice(0, 20)}）与“${STYLE_LABELS[second[0]]}”（例：${second[1].slice(0, 20)}），同级编号应全篇统一`,
      "",
    ));
  }
  return issues;
}

function sentencesOf(paragraphs) {
  const out = [];
  for (const paragraph of paragraphs) {
    for (const piece of paragraph.split(/[。！？；]/)) {
      const value = piece.trim();
      if (value.length >= 4) out.push(value);
    }
  }
  return out;
}

function checkCliche(body) {
  const issues = [];
  for (const pattern of CLICHE_PATTERNS) {
    const match = body.match(pattern);
    if (!match || issues.length >= MAX_PER_RULE) continue;
    issues.push(issue("cliche", `命中套话/意义拔高词表：“${match[0]}”（写作规范 §2.1）`, contextAt(body, match.index)));
  }
  return issues;
}

function checkEmptyPromise(sentences) {
  const issues = [];
  for (const sentence of sentences) {
    if (issues.length >= MAX_PER_RULE) break;
    const match = sentence.match(PROMISE_RE);
    if (!match || /\d/.test(sentence)) continue;
    issues.push(issue("empty_promise", `无主体、无时限或无度量的承诺：“${match[0]}”`, sentence.slice(0, 120)));
  }
  return issues;
}

function checkSentenceLength(sentences) {
  if (!sentences.length) return { issues: [], stats: { sentences: 0, avgSentence: 0, longShare: 0 } };
  const lengths = sentences.map((item) => item.length);
  const avg = Math.round(lengths.reduce((sum, value) => sum + value, 0) / lengths.length);
  const longShare = Math.round((lengths.filter((value) => value > 80).length / lengths.length) * 100);
  const issues = [];
  if (avg > 60) issues.push(issue("sentence_length", `平均句长 ${avg} 字，超过 60 字（长句拆成短句，关键结论直给）`, ""));
  if (longShare > 30) issues.push(issue("sentence_length", `超过 80 字的长句占 ${longShare}%，超过 30%`, ""));
  return { issues, stats: { sentences: sentences.length, avgSentence: avg, longShare } };
}

function checkModifierDensity(body) {
  const chars = body.replace(/\s+/g, "").length;
  if (!chars) return [];
  const counts = MODIFIERS.map((word) => ({ word, count: body.split(word).length - 1 })).filter((item) => item.count > 0);
  const total = counts.reduce((sum, item) => sum + item.count, 0);
  const density = (total / chars) * 100;
  if (density <= 3) return [];
  const top = counts.sort((a, b) => b.count - a.count).slice(0, 3).map((item) => `${item.word}×${item.count}`).join("、");
  return [issue("modifier_density", `修饰词密度 ${density.toFixed(1)} 个/百字，超过 3（${top}），不靠形容词制造强调`, "")];
}

function checkParallelOveruse(paragraphs) {
  const issues = [];
  let run = [];
  const feature = (paragraph) => paragraph.replace(LEAD_EMPHASIS_RE, "").slice(0, 2);
  const flush = () => {
    if (run.length >= 3 && issues.length < MAX_PER_RULE) {
      issues.push(issue("parallel_overuse", `连续 ${run.length} 段以“${feature(run[0])}”同构开头，排比过密`, run[0].slice(0, 80)));
    }
    run = [];
  };
  for (const paragraph of paragraphs) {
    if (paragraph.length < 20 || ENDORSED_PARALLEL_RE.test(paragraph)) {
      flush();
      continue;
    }
    if (run.length && feature(paragraph) !== feature(run[0])) flush();
    run.push(paragraph);
  }
  flush();
  return issues;
}

function checkDataMissing(paragraphs) {
  const issues = [];
  for (const paragraph of paragraphs) {
    if (issues.length >= MAX_PER_RULE) break;
    if (paragraph.length < 80 || /\d/.test(paragraph)) continue;
    const match = paragraph.match(CLAIM_RE);
    if (!match) continue;
    issues.push(issue("data_missing", `论断“${match[0]}”所在段落没有数字支撑（写作规范 §2.2：每 500 字至少 3 个可核验事实）`, paragraph.slice(0, 120)));
  }
  return issues;
}

function checkAbbr(body, sceneId) {
  const issues = [];
  const seen = new Set();
  const pattern = /[A-Z][A-Za-z0-9-]{1,9}\b/g;
  for (const match of body.matchAll(pattern)) {
    if (issues.length >= MAX_PER_RULE) break;
    const token = match[0];
    const upper = token.toUpperCase();
    if (seen.has(upper) || UNIT_ALLOW.has(upper)) continue;
    if (sceneId !== "official-doc" && DOMAIN_ALLOW.has(upper)) continue;
    if (body[match.index + token.length] === "/") continue;
    seen.add(upper);
    const after = body.slice(match.index + token.length, match.index + token.length + 42);
    const before = body.slice(Math.max(0, match.index - 42), match.index);
    const explained = /^\s*[（(][^）)]{1,40}[）)]/.test(after) || /[（(][^）)]{0,40}$/.test(before);
    if (explained) continue;
    issues.push(issue("abbr_unexplained", `英文缩写“${token}”首次出现未括注中文全称`, contextAt(body, match.index)));
  }
  return issues;
}

/**
 * 从 ResolvedTemplateProfile.review.styleLint 解析规则启用集与阈值覆盖。
 * enabledRules（非空时作为 A 类白名单）、disabledRules（显式关闭，A/B 通用）、
 * overrides（阈值覆盖，如 para_length.maxChars / dash_density.maxCount）、
 * warnOverrides（B 类开关，如 { data_missing: false } 豁免该文风提示）。
 */
function resolveStyleLintConfig(profile) {
  const cfg = profile?.review?.styleLint || {};
  const enabledRules = Array.isArray(cfg.enabledRules) ? cfg.enabledRules.map((item) => String(item || "").trim()).filter(Boolean) : [];
  const disabledRules = new Set(Array.isArray(cfg.disabledRules) ? cfg.disabledRules.map((item) => String(item || "").trim()).filter(Boolean) : []);
  const overrides = cfg.overrides && typeof cfg.overrides === "object" && !Array.isArray(cfg.overrides) ? cfg.overrides : {};
  const warnOverrides = cfg.warnOverrides && typeof cfg.warnOverrides === "object" && !Array.isArray(cfg.warnOverrides) ? cfg.warnOverrides : {};
  return { enabledRules, disabledRules, overrides, warnOverrides };
}

/**
 * 规则是否启用。A 类：enabledRules 非空时按白名单，否则全开（除 disabledRules）；
 * B 类：恒为 warn，绝不因 profile 升格为 error，仅 disabledRules 或 warnOverrides[id]===false 关闭。
 */
function isRuleEnabled(ruleId, category, config) {
  if (config.disabledRules.has(ruleId)) return false;
  if (category === "A") {
    return config.enabledRules.length === 0 || config.enabledRules.includes(ruleId);
  }
  return config.warnOverrides[ruleId] !== false;
}

/**
 * 风格 lint（纯函数）。
 * @param {string} text Markdown 正文或产物文本
 * @param {object} [options]
 * @param {string} [options.sceneId] 场景（date_cn 只对 official-doc 生效；缩写白名单按场景收窄）
 * @param {"docx"|"pptx"} [options.format]
 * @param {string} [options.outline] 产物标题大纲（`#` 前缀）；缺省时从 text 里解析标题
 * @param {object|null} [options.styleCard] 风格卡（标点口径与模板冲突时以风格卡为准）
 * @param {object|null} [options.profile] 已解析的 ResolvedTemplateProfile（消费 review.styleLint 规则开关与阈值）
 * @param {"line"|"blank"} [options.paragraphSplit] line=产物文本（一行一段）；blank=Markdown（空行分段）
 * @param {string[]} [options.exempt] 显式豁免的规则 id（留痕，不计入 error）
 */
export function runStyleLint(text, { sceneId = "", format = "docx", outline = "", styleCard = null, profile = null, paragraphSplit = "line", exempt = [] } = {}) {
  const body = stripNoise(text);
  const paragraphs = splitParagraphs(body, paragraphSplit);
  const headings = collectHeadings(outline || text);
  const sentences = sentencesOf(paragraphs);
  const cardText = styleCard ? JSON.stringify(styleCard.fields || {}) : "";
  const allowEmDashRange = /20\d{2}—20\d{2}/.test(cardText);
  const isPptx = format === "pptx";
  const exemptSet = new Set((Array.isArray(exempt) ? exempt : []).map((item) => String(item || "").trim()).filter(Boolean));
  // Phase 3：按 Profile 裁剪规则启用集与阈值（B 类始终只 warn，不因配置升格）。
  const lintCfg = resolveStyleLintConfig(profile);
  const enabled = (ruleId, category = "A") => isRuleEnabled(ruleId, category, lintCfg);
  const dashOverride = lintCfg.overrides.dash_density && typeof lintCfg.overrides.dash_density === "object" ? lintCfg.overrides.dash_density : {};
  const paraOverride = lintCfg.overrides.para_length && typeof lintCfg.overrides.para_length === "object" ? lintCfg.overrides.para_length : {};

  const issues = [];
  issues.push(...checkPairs(body));
  issues.push(...checkSixAngleBracket(body));
  issues.push(...checkYearRange(body, allowEmDashRange));
  issues.push(...checkDashDensity(body, dashOverride));
  if (!isPptx) {
    issues.push(...checkAttachmentPunctuation(body));
    issues.push(...checkSemicolonAfterPeriod(body));
    issues.push(...checkParaLength(paragraphs, paraOverride));
    issues.push(...checkHeadingNumbering(headings));
    if (sceneId === "official-doc") issues.push(...checkDateCn(body));
  }
  // B 类：只报告。
  const sentenceStats = checkSentenceLength(sentences);
  issues.push(...checkCliche(body));
  issues.push(...checkEmptyPromise(sentences));
  issues.push(...sentenceStats.issues);
  issues.push(...checkModifierDensity(body));
  issues.push(...checkParallelOveruse(paragraphs));
  issues.push(...checkDataMissing(paragraphs));
  issues.push(...checkAbbr(body, sceneId));

  const exempted = [];
  const kept = [];
  for (const item of issues) {
    if (exemptSet.has(item.rule)) {
      exempted.push({ rule: item.rule, message: item.message, context: item.context });
      continue;
    }
    if (!enabled(item.rule, item.category)) continue;
    if (kept.length < MAX_TOTAL) kept.push(item);
  }
  const errors = kept.filter((item) => item.severity === "error");
  const warnings = kept.filter((item) => item.severity === "warn");
  const checks = [`风格 lint：A 类 ${errors.length} 条、B 类 ${warnings.length} 条（文风只提示，不阻塞）`];
  if (exempted.length) checks.push(`风格 lint 豁免 ${exempted.length} 条：${[...new Set(exempted.map((item) => item.rule))].join("、")}`);
  return {
    passed: errors.length === 0,
    issues: kept,
    exempted,
    checks,
    stats: {
      chars: body.replace(/\s+/g, "").length,
      paragraphs: paragraphs.length,
      headings: headings.length,
      ...sentenceStats.stats,
    },
  };
}

/**
 * 对产物文件跑风格 lint：原生引擎读文本（docx 再读 outline 还原标题层级）。
 * @returns {Promise<{passed:boolean, issues:Array, exempted:Array, checks:string[], stats:object|null, text:string}>}
 */
export async function runStyleLintOnFile(file, { styleCard = null, sceneId = "", format = "docx", profile = null, exempt = [] } = {}) {
  const cwd = path.dirname(file);
  const view = await runNativeOfficeCommand(["view", file, "text"], { cwd });
  const text = String(view?.text || "");
  if (!text.trim()) {
    return { passed: true, issues: [], exempted: [], checks: ["风格 lint 跳过：产物文本不可读"], stats: null, text: "" };
  }
  const outlineView = format === "docx" ? await runNativeOfficeCommand(["view", file, "outline"], { cwd }) : null;
  const lint = runStyleLint(text, {
    sceneId,
    format,
    outline: String(outlineView?.text || ""),
    styleCard,
    profile,
    paragraphSplit: "line",
    exempt,
  });
  return { ...lint, text };
}
