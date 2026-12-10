/**
 * 工具展示映射（verb / icon）的客户端登记处。
 *
 * 唯一事实源在 `server/工具元数据.mjs` 的 `presentation`（随 /api/harness/tools 下发）。
 * 这里只做"服务端元数据 → 前端可查询"的薄缓存；服务端未下发（离线、旧服务端、历史会话）
 * 时返回 null，由调用方回落到 ChatPanel / 事件展示 里的内置映射。
 *
 * 为什么要有这一层：此前 `toolPhrase`（ChatPanel.jsx）与 `toolIdentity`（事件展示.js）
 * 各维护一份工具名映射，新增工具会退化成「调用 xxx」或通用图标。
 */
let registry = new Map();

/** 应用服务端下发的工具元数据列表；返回已登记的条数。 */
export function applyToolMetadata(list) {
  const next = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    const name = String(item?.name || "").trim();
    if (!name) continue;
    const presentation = item?.presentation;
    if (!presentation || (!presentation.verb && !presentation.icon)) continue;
    next.set(name, {
      verb: presentation.verb ? String(presentation.verb) : "",
      icon: presentation.icon ? String(presentation.icon) : "",
    });
  }
  registry = next;
  return registry.size;
}

/** 查询某个工具的展示信息；未登记返回 null（调用方回落内置映射）。 */
export function toolPresentationOf(name) {
  return registry.get(String(name || "").trim()) || null;
}

/** 已登记的工具名（测试与调试用）。 */
export function toolPresentationNames() {
  return [...registry.keys()];
}

/**
 * 工具语义短语（Proma tool-phrase：完成态/流式态短语）。
 *
 * 2026-12-08-002：从 ChatPanel.jsx 抽到这里，与 `toolIdentity` 同居一个「工具展示映射」模块 ——
 * 工具行动词与图标是同一份工具语义的两个面，分开放必然漂移（此前详情面板误用了
 * `过程分组.js` 的组头汇总词表「已读取文件」，而主流是「读取文件 <路径>」）。
 *
 * 优先取服务端 `presentation.verb`（/api/harness/tools 下发），未下发时回落内置映射。
 * `input` 传原始入参（对象或 JSON 字符串均可）。
 */
export function toolPhrase(name, input, done) {
  const toolName = String(name || "").trim();
  let arg = "";
  try {
    const obj = typeof input === "object" && input ? input : JSON.parse(input || "{}");
    arg = obj.args || obj.file_path || obj.filePath || obj.path || obj.pattern || obj.query || obj.command || obj.cmd || obj.cwd || "";
  } catch {}
  arg = String(arg || "").trim();
  const tail = arg ? ` ${arg.slice(0, 60)}` : "";
  const loading = done ? "" : "正在";
  const serverPresentation = toolPresentationOf(toolName);
  if (serverPresentation?.verb) {
    // bash / officecli 历史上不加「正在」前缀，保持一致观感。
    const prefix = (toolName === "bash" || toolName === "officecli") ? "" : loading;
    return `${prefix}${serverPresentation.verb}${tail}`;
  }
  switch (toolName) {
    case "read": return `${loading}读取文件${tail}`;
    case "write": return `${loading}写入文件${tail}`;
    case "edit": return `${loading}编辑文件${tail}`;
    case "bash": return `执行命令${tail}`;
    case "officecli": return `操作 Office 文档${tail}`;
    case "todo": return `${loading}更新任务清单`;
    case "grep": return `${loading}搜索内容${tail}`;
    case "kb_search": return `${loading}搜索知识库${tail}`;
    case "kb_read": return `${loading}读取知识库${tail}`;
    case "skills_search": return `${loading}搜索 Skills${tail}`;
    case "skills_read": return `${loading}读取 Skill 说明${tail}`;
    case "find": case "ls": return `${loading}查看文件列表${tail}`;
    case "glob": return `${loading}查找文件${tail}`;
    case "webSearch": return `${loading}联网搜索${tail}`;
    case "webFetch": return `${loading}抓取网页${tail}`;
    case "TaskCreate": return `创建任务${tail}`;
    case "TaskUpdate": return `更新任务${tail}`;
    default: return `${loading}调用 ${toolName}${tail}`;
  }
}
