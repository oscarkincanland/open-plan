/**
 * 流式展示文本清理（2026-12-07-004 A3）。
 *
 * 背景：时间流在流式阶段用纯文本 TypewriterText 显示，尚未闭合的 Markdown
 * 会把 `##`、`**`、表格管道符原样暴露给用户。旧 `readableProgressText`
 * 逐行删标记，但会破坏 fenced code 和表格（实测 `|` → ` · `、反引号被删）。
 *
 * 本函数只用于**流式展示**；最终答复仍由 SafeMarkdown 按原始 Markdown 排版。
 * 规则：
 * - fenced code（``` / ~~~，3 个及以上）：围栏行丢弃，围栏内逐字保留；
 * - 行内代码：反引号内逐字保留，反引号本身丢弃；
 * - 表格：仅当“表头行 + 下一行是分隔行”时转换；分隔行丢弃，数据行 `|` → ` · `；
 *   普通含 `|` 的正文不转换；
 * - 围栏外的标题/引用/列表/图片/链接/加粗/斜体/删除线/分隔线按可读文本清理；
 * - 未闭合围栏：丢弃围栏行，其后内容按代码保留，不尝试恢复正文。
 *
 * 性能：按行一次扫描；不随打字机每帧重复执行（调用方按 text 变化 memo）。
 */

const FENCE = /^\s*(`{3,}|~{3,})/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const TABLE_ROW = /\|/;

/** 行内代码保护：反引号内原样返回，反引号外才做标记清理。 */
function cleanProse(line) {
  const parts = String(line || "").split(/(`+)/g);
  let inCode = false;
  let out = "";
  for (const part of parts) {
    if (/^`+$/.test(part)) {
      inCode = !inCode;
      continue;
    }
    out += inCode ? part : cleanMarkers(part);
  }
  return out;
}

function cleanMarkers(value) {
  return String(value || "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*|__|~~/g, "")
    .replace(/(^|[\s\p{P}])\*(?=\S)|(?<=\S)\*(?=$|[\s\p{P}])/gu, "$1")
    .replace(/(^|[\s\p{P}])_(?=\S)|(?<=\S)_(?=$|[\s\p{P}])/gu, "$1");
}

function cleanTableRow(line) {
  return String(line || "")
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cleanProse(cell.trim()))
    .filter(Boolean)
    .join(" · ");
}

function cleanLine(line) {
  return cleanProse(
    String(line || "")
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/^\s*>+\s?/, "")
      .replace(/^\s*(?:[-+*]|\d+[.)])\s+/, ""),
  ).trimEnd();
}

export function stripStreamingMarkdown(value) {
  const source = String(value || "").replace(/\r\n?/g, "\n");
  if (!source) return "";
  // 快速路径：没有 Markdown 标记的普通正文直接返回，避免长文本每帧全量正则。
  if (!/[#*_`>\[\]|~]/.test(source)) return source;
  const lines = source.split("\n");
  const out = [];
  let fence = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch) {
      // 围栏行本身不显示；未闭合围栏一直保留到文末（按代码处理）。
      const marker = fenceMatch[1][0];
      if (!fence) fence = marker;
      else if (marker === fence) fence = "";
      continue;
    }
    if (fence) {
      out.push(line);
      continue;
    }
    if (TABLE_SEPARATOR.test(line)) continue;
    // 只有“当前行含表格管道 + 下一行是分隔行”才认定表头；避免把普通正文里的 | 当表格。
    if (TABLE_ROW.test(line) && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1])) {
      out.push(cleanTableRow(line));
      index += 1; // 跳过分隔行
      while (index + 1 < lines.length && TABLE_ROW.test(lines[index + 1]) && !FENCE.test(lines[index + 1])) {
        index += 1;
        out.push(cleanTableRow(lines[index]));
      }
      continue;
    }
    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
      out.push("");
      continue;
    }
    out.push(cleanLine(line));
  }
  return out.join("\n");
}
