/**
 * Markdown 源码格式栏的纯文本变换（方案 2026-12-27-002）。
 *
 * 不依赖 React / CodeMirror，便于 Node 直接做真实输入输出单测。
 * 返回 { changes: { from, to, insert }, selection: { from, to } }（局部替换 + 全文坐标新选区），
 * 或在行级格式作用于代码围栏内时返回 null（no-op）。
 */

const WRAP_MARKERS = {
  bold: "**",
  italic: "*",
  strike: "~~",
  code: "`",
};
const HEADING_PREFIX = { h1: "# ", h2: "## ", h3: "### ", p: "" };

function clampSelection(text, from, to) {
  const rawFrom = Number(from);
  const rawTo = Number(to);
  if (!Number.isFinite(rawFrom) || !Number.isFinite(rawTo)) return null;
  const len = text.length;
  const start = Math.max(0, Math.min(len, Math.floor(rawFrom)));
  const end = Math.max(start, Math.min(len, Math.floor(rawTo)));
  return { start, end };
}

function computeWrap(text, start, end, marker, placeholder) {
  const selected = text.slice(start, end);
  if (selected && selected.startsWith(marker) && selected.endsWith(marker) && selected.length > marker.length * 2) {
    const inner = selected.slice(marker.length, selected.length - marker.length);
    return { changes: { from: start, to: end, insert: inner }, selection: { from: start, to: start + inner.length } };
  }
  if (!selected) {
    const insert = marker + placeholder + marker;
    const innerStart = start + marker.length;
    return { changes: { from: start, to: end, insert }, selection: { from: innerStart, to: innerStart + placeholder.length } };
  }
  const insert = marker + selected + marker;
  return { changes: { from: start, to: end, insert }, selection: { from: start + marker.length, to: start + marker.length + selected.length } };
}

function computeLinePrefix(text, start, end, kind) {
  // 选区起始行向上扫描代码围栏，围栏内不改写
  const beforeLines = text.slice(0, start).split(/\r?\n/);
  beforeLines.pop(); // 最后一项是起始行当前位置之前的片段，不算整行
  let inFence = false;
  for (const line of beforeLines) {
    if (/^[ \t]*(?:```|~~~)/.test(line)) inFence = !inFence;
  }
  if (inFence) return null;

  const lineStart = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  let inclusiveEnd = end;
  if (inclusiveEnd > start && text[inclusiveEnd - 1] === "\n") inclusiveEnd -= 1;
  const nl = text.indexOf("\n", Math.max(lineStart, inclusiveEnd - 1));
  let blockEnd = nl === -1 ? text.length : nl;
  if (blockEnd > lineStart && text[blockEnd - 1] === "\r") blockEnd -= 1;

  const rawBlock = text.slice(lineStart, blockEnd);
  const eol = rawBlock.includes("\r\n") ? "\r\n" : "\n";
  const lines = rawBlock.split(/\r?\n/);
  const nonEmpty = lines.filter((l) => l.trim() !== "");
  const bodyOf = (line) => line.replace(/^[ \t]*/, "");

  let outLines;
  if (kind in HEADING_PREFIX) {
    outLines = lines.map((line) => {
      const indent = line.match(/^[ \t]*/)[0];
      const body = bodyOf(line).replace(/^#{1,6}(?:[ \t]+|$)/, "");
      return indent + HEADING_PREFIX[kind] + body;
    });
  } else if (kind === "quote") {
    const allQuoted = nonEmpty.length > 0 && nonEmpty.every((l) => bodyOf(l).startsWith(">"));
    outLines = lines.map((line) => {
      if (!line.trim()) return line;
      const indent = line.match(/^[ \t]*/)[0];
      const body = bodyOf(line);
      return indent + (allQuoted ? body.replace(/^>[ \t]?/, "") : `> ${body}`);
    });
  } else if (kind === "ul") {
    const allBulleted = nonEmpty.length > 0 && nonEmpty.every((l) => bodyOf(l).startsWith("- "));
    outLines = lines.map((line) => {
      if (!line.trim()) return line;
      const indent = line.match(/^[ \t]*/)[0];
      const body = bodyOf(line);
      return indent + (allBulleted ? body.slice(2) : `- ${body}`);
    });
  } else {
    // ol
    const allNumbered = nonEmpty.length > 0 && nonEmpty.every((l) => /^\d+\.\s+/.test(bodyOf(l)));
    let seq = 0;
    outLines = lines.map((line) => {
      if (!line.trim()) return line;
      const indent = line.match(/^[ \t]*/)[0];
      const body = bodyOf(line);
      if (allNumbered) return indent + body.replace(/^\d+\.\s+/, "");
      seq += 1;
      return indent + `${seq}. ${body.replace(/^\d+\.\s+/, "")}`;
    });
  }

  const insert = outLines.join(eol);
  return { changes: { from: lineStart, to: blockEnd, insert }, selection: { from: lineStart, to: lineStart + insert.length } };
}

export function computeMarkdownFormat(docText, from, to, kind) {
  const text = String(docText ?? "");
  const range = clampSelection(text, from, to);
  if (!range) return null;
  const { start, end } = range;

  if (kind in WRAP_MARKERS) {
    return computeWrap(text, start, end, WRAP_MARKERS[kind], kind === "code" ? "代码" : "文字");
  }
  if (kind === "h1" || kind === "h2" || kind === "h3" || kind === "p" || kind === "quote" || kind === "ul" || kind === "ol") {
    return computeLinePrefix(text, start, end, kind);
  }
  if (kind === "link") {
    const label = text.slice(start, end) || "链接文字";
    const url = "https://";
    const insert = `[${label}](${url})`;
    const urlStart = start + insert.indexOf(`](${url})`) + 2;
    return { changes: { from: start, to: end, insert }, selection: { from: urlStart, to: urlStart + url.length } };
  }
  if (kind === "image") {
    const alt = text.slice(start, end) || "描述";
    const pathText = "图片路径";
    const insert = `![${alt}](${pathText})`;
    const pathStart = start + insert.lastIndexOf("](") + 2;
    return { changes: { from: start, to: end, insert }, selection: { from: pathStart, to: pathStart + pathText.length } };
  }
  if (kind === "hr") {
    const lead = start === 0 ? "" : (text[start - 1] === "\n" ? "\n" : "\n\n");
    const tail = end >= text.length || text[end] === "\n" ? "\n" : "\n\n";
    const insert = `${lead}---${tail}`;
    const cursor = start + insert.length;
    return { changes: { from: start, to: end, insert }, selection: { from: cursor, to: cursor } };
  }
  return null;
}
