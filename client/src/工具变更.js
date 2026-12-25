/**
 * 写文件类工具（write / edit / apply_patch）的入参 → 行级变更统计与可着色 diff 行。
 *
 * 纯函数、无 DOM 依赖；会话流活动行、工具卡标题（+N -M）与展开 diff 视图共用同一份数据。
 * 输入兼容对象与 JSON 字符串（事件里 tool_start.input 是 JSON 字符串）。
 * 历史 Run 对大入参落盘时截断为「[已截断 N 字节]」，此时拿不到内容，返回 null（不编造统计）。
 */
const MAX_VISIBLE_LINES = 400;
const MAX_LCS_CELLS = 25000;

function parseObject(input) {
  if (input && typeof input === "object" && !Array.isArray(input)) return input;
  if (typeof input !== "string") return null;
  const text = input.trim();
  if (!text) return null;
  if (/^\[已截断\s*\d*\s*字节\]$/.test(text)) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function pickText(source, keys) {
  for (const key of keys) {
    const value = source?.[key];
    if (typeof value === "string") return value;
  }
  return null;
}

function pickPath(source) {
  for (const key of ["path", "file_path", "filePath", "file"]) {
    const value = source?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function splitLines(text) {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!normalized) return [];
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** 行级 LCS；超大输入退化为整段删 + 整段增（避免 O(n·m) 卡住渲染）。 */
function diffLines(oldLines, newLines) {
  const n = oldLines.length;
  const m = newLines.length;
  if (!n) return newLines.map((text) => ({ type: "insert", text }));
  if (!m) return oldLines.map((text) => ({ type: "delete", text }));
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...oldLines.map((text) => ({ type: "delete", text })),
      ...newLines.map((text) => ({ type: "insert", text })),
    ];
  }
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i][j] = oldLines[i] === newLines[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: "equal", text: oldLines[i] });
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      ops.push({ type: "delete", text: oldLines[i] });
      i += 1;
    } else {
      ops.push({ type: "insert", text: newLines[j] });
      j += 1;
    }
  }
  while (i < n) ops.push({ type: "delete", text: oldLines[i++] });
  while (j < m) ops.push({ type: "insert", text: newLines[j++] });
  return ops;
}

function collectEdits(source) {
  const edits = [];
  const push = (item) => {
    if (!item || typeof item !== "object") return;
    const oldText = pickText(item, ["oldText", "old_string", "oldString", "old", "search", "before"]);
    const newText = pickText(item, ["newText", "new_string", "newString", "new", "replace", "after"]);
    if (oldText === null && newText === null) return;
    edits.push({ oldText: oldText ?? "", newText: newText ?? "" });
  };
  if (Array.isArray(source.edits)) source.edits.forEach(push);
  else if (source.edits && typeof source.edits === "object") push(source.edits);
  else if (Array.isArray(source.patches)) source.patches.forEach(push);
  if (!edits.length) push(source);
  return edits;
}

/**
 * @param {string} name 工具名
 * @param {object|string} input 工具入参
 * @returns {null | { kind: "write"|"edit"|"patch", path: string, added: number, removed: number,
 *   lines: Array<{ type: "insert"|"delete"|"equal"|"separator", text: string }>,
 *   truncated: boolean, hiddenLines: number }}
 */
export function toolDiffOf(name, input) {
  const tool = String(name || "").trim();
  if (!["write", "edit", "apply_patch"].includes(tool)) return null;
  const source = parseObject(input);
  if (!source) return null;
  const pathValue = pickPath(source);
  if (tool === "write") {
    const content = pickText(source, ["content", "text", "file_content", "contents"]);
    if (!content) return null;
    const lines = splitLines(content);
    if (!lines.length) return null;
    const visible = lines.slice(0, MAX_VISIBLE_LINES).map((text) => ({ type: "insert", text }));
    return {
      kind: "write",
      path: pathValue,
      added: lines.length,
      removed: 0,
      lines: visible,
      truncated: lines.length > MAX_VISIBLE_LINES,
      hiddenLines: Math.max(0, lines.length - visible.length),
    };
  }
  if (tool === "edit") {
    const edits = collectEdits(source);
    if (!edits.length) return null;
    let added = 0;
    let removed = 0;
    let totalOps = 0;
    const lines = [];
    edits.forEach((edit, index) => {
      const ops = diffLines(splitLines(edit.oldText), splitLines(edit.newText));
      if (index > 0) {
        totalOps += 1;
        if (lines.length < MAX_VISIBLE_LINES) lines.push({ type: "separator", text: "…" });
      }
      for (const op of ops) {
        totalOps += 1;
        if (op.type === "insert") added += 1;
        else if (op.type === "delete") removed += 1;
        if (lines.length < MAX_VISIBLE_LINES) lines.push(op);
      }
    });
    if (!totalOps) return null;
    return {
      kind: "edit",
      path: pathValue,
      added,
      removed,
      lines,
      truncated: totalOps > lines.length,
      hiddenLines: Math.max(0, totalOps - lines.length),
    };
  }
  const patch = pickText(source, ["patch", "diff", "content"]);
  if (!patch) return null;
  let added = 0;
  let removed = 0;
  let totalOps = 0;
  const lines = [];
  for (const raw of splitLines(patch)) {
    if (/^(\+\+\+|---|@@)/.test(raw)) continue;
    let type = "equal";
    let text = raw.startsWith(" ") ? raw.slice(1) : raw;
    if (raw.startsWith("+")) { type = "insert"; text = raw.slice(1); added += 1; }
    else if (raw.startsWith("-")) { type = "delete"; text = raw.slice(1); removed += 1; }
    totalOps += 1;
    if (lines.length < MAX_VISIBLE_LINES) lines.push({ type, text });
  }
  if (!added && !removed) return null;
  return {
    kind: "patch",
    path: pathValue,
    added,
    removed,
    lines,
    truncated: totalOps > lines.length,
    hiddenLines: Math.max(0, totalOps - lines.length),
  };
}
