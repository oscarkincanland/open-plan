/**
 * Office 规则闸门（O-20）与模板覆盖率接入（O-15）。
 *
 * 只做确定性检查：读 docx 的 OOXML，按 9 条规则判定，不依赖模型、不联网。
 * 返回结构固定，便于 CI 与产物验证消费。
 */
import fs from "node:fs";
import JSZip from "jszip";
import { assertCoverage } from "./模板结构.mjs";

export const QA_RULES = Object.freeze([
  { id: "blank_page", label: "空白页", severity: "error" },
  { id: "cover_overflow", label: "封面溢出", severity: "error" },
  { id: "line_spacing", label: "行距一致", severity: "warn" },
  { id: "table_margins", label: "表格边距", severity: "error" },
  { id: "image_ratio", label: "图片比例", severity: "error" },
  { id: "cjk_indent", label: "中文首行缩进", severity: "warn" },
  { id: "heading_hierarchy", label: "标题层级", severity: "error" },
  { id: "placeholder", label: "占位符残留", severity: "error" },
  { id: "font_floor", label: "字号下限", severity: "error" },
  // 2026-12-14（方案 2026-12-14-002 §4.4）：模板"必须覆盖章节"不再阻断交付，一律告警；
  // 改由文体必备要素（server/office规范/文体要素.mjs）与风格 lint 把关。
  { id: "template_coverage", label: "模板覆盖率", severity: "warn" },
]);

export function decodeXml(value) {
  return String(value ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, "&");
}

export function extractText(xml) {
  const out = [];
  for (const match of String(xml || "").matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
    out.push(decodeXml(match[1]));
  }
  return out.join("");
}

function paragraphs(xml) {
  return String(xml || "").match(/<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g) || [];
}

function paragraphText(p) {
  return extractText(p);
}

function isHeading(p) {
  return /<w:pStyle\b[^>]*w:val="(?:Heading|heading)[1-9]"/.test(p) || /<w:outlineLvl\b/.test(p);
}

function hasNumbering(p) {
  return /<w:numPr\b/.test(p);
}

/** 图片/对象占位段：不含可读文本，但绝不构成空白页。 */
function isImageParagraph(p) {
  return /<w:drawing|<w:pict|<w:object|<v:imagedata/.test(p);
}

/** 取正文段（移除表格块后再抽取），避免空单元格被误判为空段。 */
function bodyParagraphs(xml) {
  const withoutTables = String(xml || "").replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/g, "");
  return paragraphs(withoutTables);
}

/** 1. 空白页：连续 3 个以上空段，或连续两个分页符（排除图片段与表格单元格）。 */
export function checkBlankPages(xml) {
  const issues = [];
  const list = bodyParagraphs(xml).filter((p) => !isImageParagraph(p));
  let emptyRun = 0;
  let maxEmptyRun = 0;
  for (const p of list) {
    const text = paragraphText(p).replace(/\s/g, "");
    if (!text) emptyRun += 1;
    else emptyRun = 0;
    if (emptyRun > maxEmptyRun) maxEmptyRun = emptyRun;
  }
  if (maxEmptyRun >= 3) {
    issues.push({ rule: "blank_page", severity: "error", message: `存在连续 ${maxEmptyRun} 个空段落，可能产生空白页` });
  }
  let previousBreak = false;
  for (const p of list) {
    const hasBreak = /<w:br\b[^>]*w:type="page"/.test(p);
    if (hasBreak && previousBreak) {
      issues.push({ rule: "blank_page", severity: "error", message: "存在相邻分页符，可能产生空白页" });
      break;
    }
    previousBreak = hasBreak;
  }
  return issues;
}

/** 2. 封面溢出：前 8 段内字号 > 40pt，或首个分节前空段 > 12。 */
export function checkCoverOverflow(xml) {
  const issues = [];
  const list = paragraphs(xml).slice(0, 8);
  for (const p of list) {
    for (const match of p.matchAll(/<w:sz\b[^>]*w:val="(\d+)"/g)) {
      if (Number(match[1]) > 80) {
        issues.push({ rule: "cover_overflow", severity: "error", message: `封面字号 ${Number(match[1]) / 2}pt 超过 40pt 上限` });
        return issues;
      }
    }
  }
  const beforeSection = String(xml).split("<w:sectPr")[0];
  const empty = paragraphs(beforeSection).filter((p) => !paragraphText(p).replace(/\s/g, "")).length;
  if (empty > 12) {
    issues.push({ rule: "cover_overflow", severity: "error", message: `封面区域存在 ${empty} 个空段，疑似溢出到第二页` });
  }
  return issues;
}

/** 3. 行距一致：正文行距取值不超过 maxVariants 种（默认 2：标题/正文各一种；Profile 可放宽）。 */
export function checkLineSpacing(xml, maxVariants = 2) {
  const values = new Set();
  for (const match of String(xml).matchAll(/<w:spacing\b[^>]*w:line="(\d+)"/g)) {
    const value = Number(match[1]);
    if (value > 0 && value !== 240) values.add(value);
  }
  if (values.size > maxVariants) {
    return [{ rule: "line_spacing", severity: "warn", message: `行距取值过多（${[...values].join(", ")}），建议统一` }];
  }
  return [];
}

/** 4. 表格边距：每个表格必须有 tblCellMar。 */
export function checkTableMargins(xml) {
  const tables = String(xml).match(/<w:tbl\b[\s\S]*?<\/w:tbl>/g) || [];
  let missing = 0;
  for (const table of tables) {
    if (!/<w:tblCellMar\b/.test(table)) missing += 1;
  }
  if (missing > 0) {
    return [{ rule: "table_margins", severity: "error", message: `${missing}/${tables.length} 个表格缺少单元格边距（tblCellMar）` }];
  }
  return [];
}

/** 5. 图片比例：wp:extent 与 a:ext 的宽高比偏差超过 2%。 */
export function checkImageRatio(xml) {
  const issues = [];
  const source = String(xml);
  const extents = [...source.matchAll(/<wp:extent\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/g)];
  for (const match of extents) {
    const cx = Number(match[1]);
    const cy = Number(match[2]);
    if (!cx || !cy) continue;
    const tail = source.slice(match.index, match.index + 4000);
    const inner = tail.match(/<a:ext\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/);
    if (!inner) continue;
    const ratioOuter = cx / cy;
    const ratioInner = Number(inner[1]) / Number(inner[2]);
    if (Math.abs(ratioOuter - ratioInner) / ratioInner > 0.02) {
      issues.push({ rule: "image_ratio", severity: "error", message: "图片外框与图像比例不一致，可能被拉伸" });
      break;
    }
  }
  return issues;
}

/** 6. 中文首行缩进：正文段落（非标题、非列表、非引文块、非右对齐落款）应设置 firstLine >= 420 twips。 */
export function checkCjkIndent(xml) {
  const list = paragraphs(xml);
  let body = 0;
  let missing = 0;
  for (const p of list) {
    const text = paragraphText(p);
    if (text.replace(/\s/g, "").length < 10) continue;
    if (isHeading(p) || hasNumbering(p)) continue;
    if (/<w:tc\b/.test(p)) continue;
    if (/<w:pBdr\b/.test(p)) continue; // 引文块左边框
    if (/<w:ind\b[^>]*w:hanging=/.test(p)) continue; // 列表挂缩进
    if (/<w:jc\b[^>]*w:val="right"/.test(p)) continue; // 公文右对齐落款
    body += 1;
    const indent = p.match(/<w:ind\b[^>]*w:firstLine="(\d+)"/);
    const chars = p.match(/<w:ind\b[^>]*w:firstLineChars="(\d+)"/);
    const ok = (indent && Number(indent[1]) >= 420) || (chars && Number(chars[1]) >= 200);
    if (!ok) missing += 1;
  }
  if (body >= 3 && missing > 0) {
    return [{ rule: "cjk_indent", severity: "warn", message: `${missing}/${body} 个正文段落缺少中文首行缩进` }];
  }
  return [];
}

/** 7. 标题层级：按 `<w:p>` 物理顺序单趟扫描，不允许跳级（H1 → H3）。同一段落兼具 pStyle 与 outlineLvl 时只计一次（优先 pStyle）。 */
export function checkHeadingHierarchy(xml) {
  const levels = [];
  for (const p of paragraphs(xml)) {
    const pStyle = p.match(/<w:pStyle\b[^>]*w:val="Heading(\d)"/);
    if (pStyle) { levels.push(Number(pStyle[1])); continue; }
    const outline = p.match(/<w:outlineLvl\b[^>]*w:val="(\d)"/);
    if (outline) levels.push(Number(outline[1]) + 1);
  }
  let previous = 0;
  for (const level of levels) {
    if (previous && level > previous + 1) {
      return [{ rule: "heading_hierarchy", severity: "error", message: `标题层级跳级：H${previous} → H${level}` }];
    }
    previous = level;
  }
  return [];
}

/** 8. 占位符残留。 */
export function checkPlaceholders(text) {
  const issues = [];
  const source = String(text || "");
  for (const token of ["{{", "}}", "TODO", "【待补】", "待补充"]) {
    if (source.includes(token)) issues.push({ rule: "placeholder", severity: "error", message: `产物含未替换占位符：${token}` });
  }
  return issues;
}

/** 收集某段 OOXML 内小于 floorPt 的字号（半磅值 → pt）。 */
function collectSmallSizes(xmlSource, floorPt) {
  const small = [];
  for (const match of String(xmlSource || "").matchAll(/<w:sz\b[^>]*w:val="(\d+)"/g)) {
    const value = Number(match[1]);
    if (value > 0 && value < floorPt * 2) small.push(value / 2);
  }
  return small;
}

/** 把 document.xml 拆成正文区（非表格）与表格区，供分层字号下限分别判定。 */
function splitBodyAndTables(xml) {
  const source = String(xml || "");
  const tables = source.match(/<w:tbl\b[\s\S]*?<\/w:tbl>/g) || [];
  let body = source;
  for (const table of tables) body = body.replace(table, "");
  return { body, tables: tables.join("") };
}

/**
 * 9. 字号下限（分层）：正文不小于 bodyFloorPt（默认 10.5pt），
 * 表格（密排表）不小于 tableFloorPt（默认同正文；Profile 可放宽到 9pt 等）。
 */
export function checkFontFloor(xml, { bodyFloorPt = 10.5, tableFloorPt = null } = {}) {
  const tableFloor = tableFloorPt == null ? bodyFloorPt : tableFloorPt;
  const { body, tables } = splitBodyAndTables(xml);
  const issues = [];
  const bodySmall = collectSmallSizes(body, bodyFloorPt);
  if (bodySmall.length) {
    issues.push({ rule: "font_floor", severity: "error", message: `正文存在小于 ${bodyFloorPt}pt 的字号：${[...new Set(bodySmall)].join(", ")}pt` });
  }
  const tableSmall = collectSmallSizes(tables, tableFloor);
  if (tableSmall.length) {
    issues.push({ rule: "font_floor", severity: "error", message: `表格存在小于 ${tableFloor}pt 的字号：${[...new Set(tableSmall)].join(", ")}pt` });
  }
  return issues;
}

/** 页眉/页脚字号下限：单独读取 headerN.xml / footerN.xml 判定（Profile 可放宽到 9pt）。 */
export function checkHeaderFooterFontFloor(hfXml, floorPt = 10.5) {
  const small = collectSmallSizes(hfXml, floorPt);
  if (small.length) {
    return [{ rule: "font_floor", severity: "error", message: `页眉/页脚存在小于 ${floorPt}pt 的字号：${[...new Set(small)].join(", ")}pt` }];
  }
  return [];
}

/** 从 ResolvedTemplateProfile.review.qaRules 解析有效 QA 配置（无 profile 时回退默认，向后兼容）。 */
function resolveQaRules(profile) {
  const qa = profile?.review?.qaRules || {};
  const num = (value) => (Number(value) > 0 ? Number(value) : null);
  const bodyFontFloorPt = num(qa.bodyFontFloorPt) ?? num(qa.fontFloorPt) ?? 10.5;
  const headerFooterFontFloorPt = num(qa.headerFooterFontFloorPt) ?? bodyFontFloorPt;
  return {
    requireCjkIndent: qa.requireCjkIndent !== false,
    checkCoverOverflow: qa.checkCoverOverflow !== false,
    maxLineSpacingVariants: num(qa.maxLineSpacingVariants) ?? 2,
    bodyFontFloorPt,
    headerFooterFontFloorPt,
  };
}

/**
 * 运行 docx 规则闸门。
 * @param {string} file docx 绝对路径
 * @param {{structure?:object, profile?:object}} [options]
 *   structure：模板结构（提供时追加覆盖率检查）
 *   profile：已解析的 ResolvedTemplateProfile（消费 review.qaRules 分层字号/缩进/封面/行距开关）
 */
export async function runDocxQa(file, { structure = null, profile = null } = {}) {
  const checks = [];
  const issues = [];
  const qaRules = resolveQaRules(profile);
  if (!fs.existsSync(file)) {
    return { passed: false, issues: [{ rule: "file", severity: "error", message: "产物文件不存在" }], checks, text: "" };
  }
  let zip;
  let xml = "";
  const headerFooterXml = [];
  try {
    zip = await JSZip.loadAsync(await fs.promises.readFile(file));
    const entry = zip.file("word/document.xml");
    if (!entry) {
      return { passed: false, issues: [{ rule: "file", severity: "error", message: "缺少 word/document.xml（非有效 docx）" }], checks, text: "" };
    }
    xml = await entry.async("string");
    for (const [name, zipEntry] of Object.entries(zip.files)) {
      if (/^word\/(?:header|footer)\d*\.xml$/.test(name)) headerFooterXml.push(await zipEntry.async("string"));
    }
    checks.push("document.xml 可读");
  } catch (error) {
    return { passed: false, issues: [{ rule: "file", severity: "error", message: `docx 解析失败：${String(error?.message || error).slice(0, 200)}` }], checks, text: "" };
  }

  const text = extractText(xml);
  checks.push(`正文 ${text.length} 字`);

  const groups = [
    checkBlankPages(xml),
    qaRules.checkCoverOverflow ? checkCoverOverflow(xml) : [],
    checkLineSpacing(xml, qaRules.maxLineSpacingVariants),
    checkTableMargins(xml),
    checkImageRatio(xml),
    qaRules.requireCjkIndent ? checkCjkIndent(xml) : [],
    checkHeadingHierarchy(xml),
    checkPlaceholders(text),
    checkFontFloor(xml, { bodyFloorPt: qaRules.bodyFontFloorPt, tableFloorPt: qaRules.headerFooterFontFloorPt }),
  ];
  if (headerFooterXml.length) {
    for (const hf of headerFooterXml) groups.push(checkHeaderFooterFontFloor(hf, qaRules.headerFooterFontFloorPt));
  }
  if (!qaRules.checkCoverOverflow) checks.push("封面溢出检查跳过（无封面文体）");
  if (!qaRules.requireCjkIndent) checks.push("首行缩进检查跳过（无缩进文体）");
  for (const group of groups) issues.push(...group);

  if (structure) {
    const coverage = assertCoverage(structure, text);
    checks.push(`模板覆盖率 ${(coverage.coverage * 100).toFixed(0)}%（${coverage.covered}/${coverage.total}）`);
    // 覆盖率只提示：章节骨架是建议，不是硬约束（方案 2026-12-14-002 §4.4）。
    for (const item of (coverage.missingSections || []).slice(0, 20)) {
      issues.push({ rule: "template_coverage", severity: "warn", message: `模板建议章节未覆盖：${item}` });
    }
    for (const item of (coverage.missingAssets || []).slice(0, 20)) {
      issues.push({ rule: "template_coverage", severity: "warn", message: `模板建议图表未覆盖：${item}` });
    }
  }

  const hasError = issues.some((item) => item.severity === "error");
  return { passed: !hasError, issues, checks, text };
}
