import fs from "node:fs";

/**
 * 预览类型与源码语言映射（单一来源，供 /api/doc 分派与测试共用）。
 *
 * 只负责“扩展名 → 类型/语言”的纯判断；文件读取与截断在这里统一，
 * 避免大文件一次性读入内存（源码预览上限 2MB）。
 */
export const PREVIEW_TEXT_MAX_BYTES = 2 * 1024 * 1024;
// Markdown/HTML 预览是阅读主路径，保留完整内容；源码视图仍用 2MB 性能边界。
export const PREVIEW_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;

export const CODE_LANGUAGES = Object.freeze({
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  tsx: "tsx",
  py: "python",
  json: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  ini: "ini",
  sql: "sql",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  bat: "shell",
  ps1: "powershell",
  java: "java",
  kt: "kotlin",
  go: "go",
  rs: "rust",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  rb: "ruby",
  php: "php",
  swift: "swift",
  vue: "vue",
  svelte: "svelte",
  md: "markdown",
  markdown: "markdown",
});

// 这些扩展仍走 Markdown/文本预览（不进入只读源码视图）
const TEXT_EXTENSIONS = new Set(["md", "markdown", "txt", "csv"]);

export function isTextExt(ext) {
  return TEXT_EXTENSIONS.has(String(ext || "").toLowerCase());
}

export function codeLanguageFor(ext) {
  return CODE_LANGUAGES[String(ext || "").toLowerCase()] || "text";
}

export function isCodeExt(ext) {
  const value = String(ext || "").toLowerCase();
  return Boolean(CODE_LANGUAGES[value]) && !TEXT_EXTENSIONS.has(value) && value !== "html" && value !== "htm" && value !== "svg";
}

/**
 * 读取文本预览。默认 2MB（源码视图）；Markdown/HTML 预览传 10MB。
 * 返回 { text, size, truncated, encoding }；
 * 二进制文件（含 NUL 字节）返回 { binary: true }，由调用方回退到系统打开。
 */
export function readTextPreview(file, maxBytes = PREVIEW_TEXT_MAX_BYTES) {
  const stat = fs.statSync(file);
  const limit = Math.max(1024, Math.min(Number(maxBytes) || PREVIEW_TEXT_MAX_BYTES, stat.size));
  const buffer = Buffer.alloc(limit);
  let read = 0;
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    read = fs.readSync(fd, buffer, 0, limit, 0);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  const decoded = decodePreviewBuffer(buffer.subarray(0, read));
  if (decoded.binary) return { binary: true, size: stat.size };
  return { text: decoded.text, encoding: decoded.encoding, bom: Boolean(decoded.bom), size: stat.size, truncated: stat.size > limit };
}

function decodeUtf16be(bytes) {
  const swapped = Buffer.from(bytes);
  for (let i = 0; i + 1 < swapped.length; i += 2) {
    const value = swapped[i];
    swapped[i] = swapped[i + 1];
    swapped[i + 1] = value;
  }
  return swapped.toString("utf16le");
}

function countReplacementChars(text) {
  let count = 0;
  for (const char of String(text || "")) if (char === "\uFFFD") count += 1;
  return count;
}

export function decodePreviewBuffer(bytes) {
  if (!bytes.length) return { text: "", encoding: "utf-8", bom: false };
  // BOM 优先：UTF-16 LE/BE 文本天然含 NUL，不能再用“含 NUL 即二进制”判断。
  let bom = false;
  let body = bytes;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bom = true;
    body = bytes.subarray(3);
    // 纯 3 字节 BOM 文件：内容为空但 bom 必须为 true，保存后才能还原
    if (!body.length) return { text: "", encoding: "utf-8", bom: true };
  }
  if (body.length >= 2) {
    if (body[0] === 0xff && body[1] === 0xfe) {
      return { text: body.subarray(2, body.length - ((body.length - 2) % 2)).toString("utf16le"), encoding: "utf-16le", bom: true };
    }
    if (body[0] === 0xfe && body[1] === 0xff) {
      return { text: decodeUtf16be(body.subarray(2, body.length - ((body.length - 2) % 2))), encoding: "utf-16be", bom: true };
    }
  }
  // 无 BOM 的 UTF-16 常见于 Windows 导出：按 NUL 位置比例做保守识别。
  const sample = Math.min(body.length, 4096);
  let zerosAtOdd = 0;
  let zerosAtEven = 0;
  for (let i = 0; i < sample; i += 1) {
    if (body[i] === 0) {
      if (i % 2 === 0) zerosAtEven += 1;
      else zerosAtOdd += 1;
    }
  }
  const samplePairs = Math.max(1, Math.floor(sample / 2));
  if (body.length >= 8 && zerosAtOdd > samplePairs * 0.3 && zerosAtEven < samplePairs * 0.05) {
    return { text: body.subarray(0, body.length - (body.length % 2)).toString("utf16le"), encoding: "utf-16le", bom };
  }
  if (body.length >= 8 && zerosAtEven > samplePairs * 0.3 && zerosAtOdd < samplePairs * 0.05) {
    return { text: decodeUtf16be(body.subarray(0, body.length - (body.length % 2))), encoding: "utf-16be", bom };
  }
  if (body.includes(0)) return { binary: true, encoding: "utf-8", bom };
  // 截断可能切断多字节字符：只在「末尾续字节数少于首字节期望长度」时才裁掉不完整尾部。
  // （原写法固定 subarray(0, end-2) 会把以中文结尾的完整 3 字节汉字切坏成 U+FFFD，导致整份 UTF-8 误判为 GB18030）
  let end = body.length;
  let contCount = 0;
  let cursor = body.length - 1;
  while (cursor >= 0 && (body[cursor] & 0xc0) === 0x80 && contCount < 4) {
    contCount += 1;
    cursor -= 1;
  }
  if (cursor >= 0) {
    const lead = body[cursor];
    let expected = 1;
    if (lead >= 0xc0 && lead <= 0xdf) expected = 2;
    else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
    else if (lead >= 0xf0 && lead <= 0xf7) expected = 4;
    if (contCount < expected - 1) end = cursor;
  }
  const utf8 = body.subarray(0, end).toString("utf8");
  if (!utf8.includes("\uFFFD")) return { text: utf8, encoding: "utf-8", bom };
  // 中文 Windows 常见的 GBK/GB18030：UTF-8 解码失败时回退，不把整份文件判成二进制。
  try {
    const gb = new TextDecoder("gb18030", { fatal: false }).decode(body);
    if (countReplacementChars(gb) < countReplacementChars(utf8)) {
      return { text: gb, encoding: "gb18030", bom };
    }
  } catch {}
  return { text: utf8, encoding: "utf-8", bom };
}

/** 按原文件编码与 BOM 构造写盘 Buffer；仅支持 utf-8 / utf-16le，剥离字符串残留 BOM 防双写。 */
export function encodeTextPreview(content, encoding, bom = false) {
  const raw = String(content ?? "").replace(/^\uFEFF/, "");
  if (encoding === "utf-8") {
    return Buffer.concat([bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(raw, "utf8")]);
  }
  if (encoding === "utf-16le") {
    return Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(raw, "utf16le")]);
  }
  const error = new Error(`编码 ${encoding || "未知"} 暂不支持内嵌保存`);
  error.code = "TEXT_ENCODING_UNSUPPORTED";
  throw error;
}
