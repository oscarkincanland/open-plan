/**
 * 局部改写（P0-4）：章节级字节/字符区间补丁（Markdown 与 content.json 通用）。
 *
 * 设计目标（方案 §2.4 + 复审条款 ⑤⑥）：
 *   - 单趟扫描原始字符串切分章节，保留 UTF-8 BOM、原始换行（CRLF/LF）、序言、尾署、嵌套子节，
 *     跟踪围栏代码块（围栏内 `#` 不切章）；每段记录精确 [startOffset, endOffset]、sectionId、层级 path 与原文 sha256；
 *   - 补丁按原始字节/字符区间精确替换，绝不整篇重新序列化；非目标区间原始字节逐字节 100% 相等；
 *   - 纯函数：不写盘、无外部依赖、无模型调用。
 *
 * 本模块为服务端内部模块，不宣称产品对外入口。
 */
import crypto from "node:crypto";

/** SHA-256（十六进制小写）。 */
export function sha256(input) {
  return crypto.createHash("sha256").update(String(input ?? ""), "utf8").digest("hex");
}

/** 统一失败返回（零改动契约）。 */
function fail(code, error) {
  return { ok: false, code, error, content: null, newHash: "", changedSections: [], untouchedByteExact: false };
}

/** 逐行回调（保留精确字节偏移；content 不含换行符，end 含换行符）。 */
function forEachLineOffsets(text, cb) {
  let lineStart = 0;
  for (let i = 0; i <= text.length; i += 1) {
    if (i < text.length && text[i] !== "\n") continue;
    const nl = i; // \n 的位置，或 text.length
    let contentEnd = nl;
    if (contentEnd > lineStart && text[contentEnd - 1] === "\r") contentEnd -= 1;
    cb({ start: lineStart, contentEnd, end: i === text.length ? i : i + 1, text: text.slice(lineStart, contentEnd) });
    lineStart = i + 1;
  }
}

/**
 * 扫描 Markdown 标题行（围栏外）。返回 [{ start, end, level, text }]。
 * - start/end 为原始字节区间（end 含该行换行符；末行无换行则为文本末尾）。
 * - 围栏 ``` / ~~~ 内不切标题。
 */
export function scanMarkdownHeadings(text) {
  const headings = [];
  let inFence = false;
  let fenceChar = "";
  forEachLineOffsets(String(text ?? ""), (line) => {
    const fence = line.text.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1][0];
      if (!inFence) { inFence = true; fenceChar = ch; }
      else if (ch === fenceChar) { inFence = false; fenceChar = ""; }
      return;
    }
    if (inFence) return;
    const m = line.text.match(/^(#{1,6})[ \t]+(.+?)[ \t]*$/);
    if (m) headings.push({ start: line.start, end: line.end, level: m[1].length, text: m[2].trim() });
  });
  return headings;
}

/**
 * 切分 Markdown 为章节段（平铺、无重叠、覆盖全文，便于按字节区间补丁）。
 * @returns {{ sections: Array, headings: Array }}
 *   section: {
 *     sectionId, level, heading|null, path[], startOffset, endOffset,
 *     bodyStartOffset, bodyEndOffset, sha256
 *   }
 */
export function splitMarkdownSections(markdown) {
  const text = String(markdown ?? "");
  const headings = scanMarkdownHeadings(text);
  const sections = [];
  const push = (sectionId, level, heading, path, start, end, bodyStart, bodyEnd) => {
    sections.push({
      sectionId,
      level,
      heading,
      path,
      startOffset: start,
      endOffset: end,
      bodyStartOffset: bodyStart,
      bodyEndOffset: bodyEnd,
      sha256: sha256(text.slice(start, end)),
    });
  };
  if (headings.length === 0) {
    push("preamble", 0, null, [], 0, text.length, 0, text.length);
    return { sections, headings: [] };
  }
  if (headings[0].start > 0) {
    push("preamble", 0, null, [], 0, headings[0].start, 0, headings[0].start);
  }
  const stack = [];
  for (let i = 0; i < headings.length; i += 1) {
    const h = headings[i];
    while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
    stack.push({ level: h.level, text: h.text });
    const end = i + 1 < headings.length ? headings[i + 1].start : text.length;
    push(`s-${i + 1}`, h.level, h.text, stack.map((s) => s.text), h.start, end, h.end, end);
  }
  return { sections, headings };
}

/** 目标路径归一化：数组或 "父 > 子" 字符串 → 字符串数组。 */
function normalizeTargetPath(p) {
  if (Array.isArray(p)) return p.map((x) => String(x).trim()).filter(Boolean);
  return String(p ?? "").split(/[>＞/]/).map((x) => x.trim()).filter(Boolean);
}

/** 按 sectionId（优先）或完整 targetPath 精确匹配唯一段落。 */
function resolveTarget(sections, patch) {
  let matches = [];
  if (patch?.sectionId) {
    matches = sections.filter((s) => s.sectionId === patch.sectionId);
  } else if (patch?.targetPath != null) {
    const parts = normalizeTargetPath(patch.targetPath);
    if (parts.length === 1) {
      matches = sections.filter((s) => s.path.length && s.path[s.path.length - 1] === parts[0]);
    } else if (parts.length > 1) {
      const joined = parts.join(" > ");
      matches = sections.filter((s) => s.path.join(" > ") === joined);
    }
  }
  if (!matches.length) return { missing: true };
  if (matches.length > 1) return { ambiguous: true };
  return { section: matches[0] };
}

function describeTarget(p) {
  return p?.sectionId ? `sectionId=${p.sectionId}` : `targetPath=${Array.isArray(p?.targetPath) ? p.targetPath.join(" > ") : p?.targetPath}`;
}

/**
 * 非目标字节逐字节核验（与拼接构造无关的独立重建比对）。
 * @param {string} original 原稿
 * @param {string} result 补丁后文本
 * @param {Array<{start:number,end:number,replacement:string}>} changedIntervals 升序、无重叠的替换区间（原稿偏移）
 * @returns {{ untouchedByteExact: boolean, expected: string|null }}
 */
export function verifyPatchedIntegrity(original, result, changedIntervals) {
  const src = String(original ?? "");
  const res = String(result ?? "");
  let expected = "";
  let cursor = 0;
  for (const it of (Array.isArray(changedIntervals) ? changedIntervals : [])) {
    const start = Number(it?.start ?? 0);
    const end = Number(it?.end ?? start);
    if (start < cursor || end < start) return { untouchedByteExact: false, expected: null };
    expected += src.slice(cursor, start);
    expected += String(it?.replacement ?? "");
    cursor = end;
  }
  expected += src.slice(cursor);
  return { untouchedByteExact: expected === res, expected };
}

/**
 * Markdown 字节级补丁。
 * @param {string} originalMarkdown 原始 Markdown（保留 BOM/CRLF 的原文）
 * @param {{ sourceHash?: string, baseHash?: string, patches: Array }} opts
 *   patches[i]: { sectionId?|targetPath?, replacementBody: string, replaceHeading?: boolean }
 * @returns {PatchResult}
 */
export function patchMarkdownSections(originalMarkdown, { sourceHash, baseHash, patches } = {}) {
  const original = String(originalMarkdown ?? "");
  const patchList = Array.isArray(patches) ? patches : [];

  if (patchList.length === 0) return fail("EMPTY_PATCHES", "补丁集合为空，拒绝改动");

  const hash = sha256(original);
  const expected = sourceHash || baseHash;
  if (!expected) return fail("STALE_BASE_HASH", "缺少 sourceHash/baseHash 基线");
  if (hash !== expected) return fail("STALE_BASE_HASH", "原稿哈希与 sourceHash/baseHash 不匹配（陈旧基线）");

  const { sections } = splitMarkdownSections(original);

  // 目标解析
  const resolved = [];
  for (const p of patchList) {
    const r = resolveTarget(sections, p);
    if (r.missing) return fail("TARGET_NOT_FOUND", `未命中补丁目标：${describeTarget(p)}`);
    if (r.ambiguous) return fail("TARGET_AMBIGUOUS", `补丁目标歧义（多命中）：${describeTarget(p)}`);
    resolved.push({ patch: p, section: r.section });
  }

  // 重复 / 嵌套重叠
  const seen = new Set();
  for (const r of resolved) {
    if (seen.has(r.section.sectionId)) return fail("DUPLICATE_OR_OVERLAP", `补丁重复目标：${r.section.sectionId}`);
    seen.add(r.section.sectionId);
  }
  const byStart = [...resolved].sort((a, b) => a.section.startOffset - b.section.startOffset);
  for (let i = 1; i < byStart.length; i += 1) {
    if (byStart[i].section.startOffset < byStart[i - 1].section.endOffset) {
      return fail("DUPLICATE_OR_OVERLAP", "补丁目标区间重叠/嵌套");
    }
  }

  // 标题注入守卫（围栏外扫描）：默认禁止插入同级或更高级标题；replaceHeading 允许目标同级但禁止更高级。
  for (const r of resolved) {
    const levels = scanMarkdownHeadings(String(r.patch.replacementBody ?? ""));
    const limit = r.patch.replaceHeading ? r.section.level - 1 : r.section.level;
    for (const h of levels) {
      if (h.level <= limit) {
        return fail("ILLEGAL_HEADING_INJECTION", `replacementBody 非法插入 ${h.level} 级标题（目标 ${r.section.sectionId} 为 ${r.section.level} 级）`);
      }
    }
  }

  // 计算替换区间（默认保留目标 heading 行字节，只替换正文/子树；replaceHeading 替换整段）。
  const intervals = resolved.map((r) => {
    const s = r.section;
    const start = r.patch.replaceHeading ? s.startOffset : s.bodyStartOffset;
    const end = s.bodyEndOffset;
    return { start, end, replacement: String(r.patch.replacementBody ?? ""), section: s };
  }).sort((a, b) => a.start - b.start);

  // 倒序替换精确区间
  let result = original;
  for (let i = intervals.length - 1; i >= 0; i -= 1) {
    const it = intervals[i];
    result = result.slice(0, it.start) + it.replacement + result.slice(it.end);
  }

  // 二次核验：非目标字节逐字节相等
  const integrity = verifyPatchedIntegrity(original, result, intervals);
  if (!integrity.untouchedByteExact) {
    return fail("UNTOUCHED_BYTES_CHANGED", "非目标区间原始字节被改动，拒绝发布");
  }

  return {
    ok: true,
    content: result,
    newHash: sha256(result),
    changedSections: intervals.map((it) => ({
      sectionId: it.section.sectionId,
      path: it.section.path.join(" > "),
      beforeHash: sha256(original.slice(it.start, it.end)),
      afterHash: sha256(it.replacement),
    })),
    untouchedByteExact: true,
  };
}

// ---------------------------------------------------------------------------
// content.json 原始字节区间补丁（带偏移 JSON 扫描器）
// ---------------------------------------------------------------------------

/** 完整 JSON 扫描：返回值 + 对象/数组字节区间（WeakMap）+ 对象键值区间（WeakMap）。 */
function scanJson(raw) {
  let i = 0;
  // 跳过前导 UTF-8 BOM（偏移仍基于原字符串，BOM 字节保留在 content 中）
  if (raw.charCodeAt(0) === 0xfeff) i = 1;
  const n = raw.length;
  const spanMap = new WeakMap();
  const keySpanMap = new WeakMap();

  const ws = () => { while (i < n && /\s/.test(raw[i])) i += 1; };

  const parseString = () => {
    const start = i;
    let j = i + 1;
    let out = "";
    while (j < n) {
      const ch = raw[j];
      if (ch === "\\") {
        const esc = raw[j + 1];
        if (esc === "u") {
          out += String.fromCharCode(parseInt(raw.slice(j + 2, j + 6), 16));
          j += 6;
        } else {
          out += ({ '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" })[esc] ?? esc;
          j += 2;
        }
      } else if (ch === '"') {
        i = j + 1;
        return { value: out, start, end: i };
      } else {
        out += ch;
        j += 1;
      }
    }
    throw new Error("JSON 字符串未闭合");
  };

  const parseValue = () => {
    ws();
    const ch = raw[i];
    if (ch === '"') return parseString();
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (ch === "t" && raw.startsWith("true", i)) { i += 4; return { value: true, start: i - 4, end: i }; }
    if (ch === "f" && raw.startsWith("false", i)) { i += 5; return { value: false, start: i - 5, end: i }; }
    if (ch === "n" && raw.startsWith("null", i)) { i += 4; return { value: null, start: i - 4, end: i }; }
    const m = raw.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (!m) throw new Error(`JSON 无法解析（位置 ${i}）`);
    i += m[0].length;
    return { value: Number(m[0]), start: i - m[0].length, end: i };
  };

  const parseArray = () => {
    const start = i;
    i += 1;
    const arr = [];
    ws();
    if (raw[i] === "]") { i += 1; spanMap.set(arr, { start, end: i }); return { value: arr, start, end: i }; }
    for (;;) {
      const v = parseValue();
      arr.push(v.value);
      ws();
      if (raw[i] === "]") { i += 1; break; }
      if (raw[i] === ",") { i += 1; continue; }
      throw new Error("JSON 数组未闭合");
    }
    const end = i;
    spanMap.set(arr, { start, end });
    return { value: arr, start, end };
  };

  const parseObject = () => {
    const start = i;
    i += 1;
    const obj = {};
    const keySpans = {};
    ws();
    if (raw[i] === "}") { i += 1; spanMap.set(obj, { start, end: i }); keySpanMap.set(obj, keySpans); return { value: obj, start, end: i }; }
    for (;;) {
      ws();
      const key = parseString();
      ws();
      if (raw[i] !== ":") throw new Error("JSON 对象缺少冒号");
      i += 1;
      const val = parseValue();
      obj[key.value] = val.value;
      keySpans[key.value] = { keyStart: key.start, keyEnd: key.end, valueStart: val.start, valueEnd: val.end };
      ws();
      if (raw[i] === "}") { i += 1; break; }
      if (raw[i] === ",") { i += 1; continue; }
      throw new Error("JSON 对象未闭合");
    }
    const end = i;
    spanMap.set(obj, { start, end });
    keySpanMap.set(obj, keySpans);
    return { value: obj, start, end };
  };

  const root = parseValue();
  ws();
  if (i !== n) throw new Error(`JSON 末尾存在多余内容（位置 ${i}）`);
  return { value: root.value, spanMap, keySpanMap };
}

/** 从 content.json 结构中抽取章节列表（兼容 sections / 单 blocks mock）。 */
function extractSections(scanned) {
  const { value: root, spanMap, keySpanMap } = scanned;
  const rootKeySpans = keySpanMap.get(root) || {};
  const sections = [];
  const push = (obj, keySpans, objSpan, index) => {
    const sid = (obj && typeof obj.sectionId === "string" && obj.sectionId) ? obj.sectionId : `s-${index + 1}`;
    const title = (obj && typeof obj.title === "string") ? obj.title : "";
    sections.push({
      sectionId: sid,
      title,
      path: [title],
      object: obj,
      objectSpan: objSpan,
      blocksSpan: keySpans.blocks || null,
    });
  };
  if (Array.isArray(root?.sections)) {
    root.sections.forEach((sec, index) => push(sec, keySpanMap.get(sec) || {}, spanMap.get(sec) || null, index));
  } else if (Array.isArray(root?.blocks)) {
    push(root, rootKeySpans, spanMap.get(root) || null, 0);
  }
  return sections;
}

/** replacementBody 归一化：字符串原样（须为合法 JSON 文本），对象/数组 JSON.stringify。 */
function normalizeJsonReplacement(replacementBody) {
  if (typeof replacementBody === "string") return replacementBody;
  return JSON.stringify(replacementBody ?? null);
}

/**
 * content.json 原始字节区间补丁。
 * 只替换目标 section 对应的原始区间（blocks 值区间，或 replaceHeading 时整段对象区间），
 * 仅对替换片段做必要 JSON 序列化；其他区域逐字节不变，绝不整篇重新 JSON.stringify。
 * @param {string} contentJsonRaw 原始 JSON 原文字符串（保留空白/键序/数字字面量/换行/BOM）
 * @param {{ sourceHash?: string, baseHash?: string, patches: Array }} opts
 *   patches[i]: { sectionId?|targetPath?, replacementBody: (string|Array|object), replaceHeading?: boolean }
 *   replacementBody 语义：默认替换 blocks 数组（字符串须为 JSON 数组文本；数组则序列化）；
 *   replaceHeading:true 替换整段 section 对象（字符串须为 JSON 对象文本；对象则序列化）。
 * @returns {PatchResult}（content 为补丁后原始 JSON 字符串）
 */
export function patchPipelineContentSections(contentJsonRaw, { sourceHash, baseHash, patches } = {}) {
  const original = String(contentJsonRaw ?? "");
  const patchList = Array.isArray(patches) ? patches : [];

  if (patchList.length === 0) return fail("EMPTY_PATCHES", "补丁集合为空，拒绝改动");

  const hash = sha256(original);
  const expected = sourceHash || baseHash;
  if (!expected) return fail("STALE_BASE_HASH", "缺少 sourceHash/baseHash 基线");
  if (hash !== expected) return fail("STALE_BASE_HASH", "content.json 哈希与 sourceHash/baseHash 不匹配（陈旧基线）");

  let scanned;
  try { scanned = scanJson(original); }
  catch (error) { return fail("PATCH_INVALID_JSON", `content.json 无法解析：${String(error?.message || error)}`); }

  const sections = extractSections(scanned);
  if (sections.length === 0) return fail("TARGET_NOT_FOUND", "content.json 无可补丁的 sections/blocks 结构");

  const resolved = [];
  for (const p of patchList) {
    const r = resolveTarget(sections, p);
    if (r.missing) return fail("TARGET_NOT_FOUND", `未命中补丁目标：${describeTarget(p)}`);
    if (r.ambiguous) return fail("TARGET_AMBIGUOUS", `补丁目标歧义（多命中）：${describeTarget(p)}`);
    resolved.push({ patch: p, section: r.section });
  }

  const seen = new Set();
  for (const r of resolved) {
    if (seen.has(r.section.sectionId)) return fail("DUPLICATE_OR_OVERLAP", `补丁重复目标：${r.section.sectionId}`);
    seen.add(r.section.sectionId);
  }

  const intervals = [];
  for (const r of resolved) {
    const s = r.section;
    const replacement = normalizeJsonReplacement(r.patch.replacementBody);
    if (r.patch.replaceHeading) {
      if (!s.objectSpan) return fail("TARGET_NOT_FOUND", `目标 ${s.sectionId} 缺少对象区间`);
      intervals.push({ start: s.objectSpan.start, end: s.objectSpan.end, replacement, section: s });
    } else {
      if (!s.blocksSpan) return fail("TARGET_NOT_FOUND", `目标 ${s.sectionId} 缺少 blocks 区间`);
      intervals.push({ start: s.blocksSpan.valueStart, end: s.blocksSpan.valueEnd, replacement, section: s });
    }
  }
  intervals.sort((a, b) => a.start - b.start);
  for (let i = 1; i < intervals.length; i += 1) {
    if (intervals[i].start < intervals[i - 1].end) return fail("DUPLICATE_OR_OVERLAP", "补丁目标区间重叠/嵌套");
  }

  let result = original;
  for (let i = intervals.length - 1; i >= 0; i -= 1) {
    const it = intervals[i];
    result = result.slice(0, it.start) + it.replacement + result.slice(it.end);
  }

  // 去除前导 BOM 后校验可解析（BOM 本身保留在 result 原始字节中）
  const resultForParse = result.charCodeAt(0) === 0xfeff ? result.slice(1) : result;
  try { JSON.parse(resultForParse); }
  catch (error) { return fail("PATCH_INVALID_JSON", `补丁后 content.json 无法解析：${String(error?.message || error)}`); }

  const integrity = verifyPatchedIntegrity(original, result, intervals);
  if (!integrity.untouchedByteExact) {
    return fail("UNTOUCHED_BYTES_CHANGED", "非目标区间原始字节被改动，拒绝发布");
  }

  return {
    ok: true,
    content: result,
    newHash: sha256(result),
    changedSections: intervals.map((it) => ({
      sectionId: it.section.sectionId,
      path: it.section.path.join(" > "),
      beforeHash: sha256(original.slice(it.start, it.end)),
      afterHash: sha256(it.replacement),
    })),
    untouchedByteExact: true,
  };
}
