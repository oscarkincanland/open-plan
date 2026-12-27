/**
 * Work 模式工具按需检索桥接（ADR 0063 / 方案 2026-12-19-001 §5.1）。
 *
 * 复用 Pi 1.7.0 原生 createToolSearchExtension（BM25 检索 + 会话 transcript 记录），
 * 用 Proxy 把候选集限制在「toolPolicyForMode(当前模式).tools 中尚未激活的工具」：
 *   - 不给工具定义加静态 exposure（否则 Chat 搜出 write/bash 会击穿模式白名单）；
 *   - 不新增第二份可检索白名单（候选集实时取自 server/task.mjs 唯一事实源）；
 *   - setActiveTools 做纵深防御，越权名称直接抛 TOOL_SEARCH_ESCALATION。
 *
 * 本模块只 import Pi 的公开导出（包 exports 只暴露根入口），不深导入 dist 子路径。
 */
import { createToolSearchExtension } from "./Pi运行时管理.mjs";

export const TOOL_SEARCH_ESCALATION = "TOOL_SEARCH_ESCALATION";

/**
 * 创建白名单过滤后的 ExtensionAPI 视图（供 bridge 与契约测试共用）。
 * @param {object} pi 真实或假的 ExtensionAPI
 * @param {{getAllowedTools?: () => Set<string>|string[], onLoaded?: (payload: {query:string, loaded:string[]}) => void}} options
 */
export function createScopedExtensionApi(pi, { getAllowedTools, onLoaded } = {}) {
  const allowedSet = () => {
    const raw = typeof getAllowedTools === "function" ? getAllowedTools() : null;
    if (raw instanceof Set) return raw;
    return new Set(Array.isArray(raw) ? raw : []);
  };
  return new Proxy(pi, {
    get(target, prop) {
      if (prop === "getAllTools") {
        return () => {
          const allowed = allowedSet();
          const active = target.getActiveTools() || [];
          return (target.getAllTools() || [])
            .filter((tool) => tool && allowed.has(tool.name) && !active.includes(tool.name))
            .map((tool) => ({ ...tool, exposure: "deferred" })); // 只在这一层伪装可检索
        };
      }
      if (prop === "setActiveTools") {
        return (names) => {
          const allowed = allowedSet();
          const current = target.getActiveTools() || [];
          const next = Array.isArray(names) ? names : [];
          if (next.some((name) => !allowed.has(name) && !current.includes(name))) {
            throw new Error(TOOL_SEARCH_ESCALATION);
          }
          return target.setActiveTools(next);
        };
      }
      if (prop === "registerTool") {
        return (tool) => target.registerTool({
          ...tool,
          execute: async (id, input, ...rest) => {
            const result = await tool.execute(id, input, ...rest);
            try {
              const payload = {
                query: typeof input?.query === "string" ? input.query : "",
                loaded: Array.isArray(result?.details?.loaded) ? [...result.details.loaded] : [],
              };
              // 2026-12-20 端到端修复：把检索加载结果写入会话 transcript（自定义条目），
              // 供跨进程恢复会话时 replayActiveToolsFromBranch 还原「上次检索加载」。
              if (payload.loaded.length && typeof target.appendEntry === "function") {
                target.appendEntry("oaw_tool_search_loaded", payload);
              }
              onLoaded?.(payload);
            } catch {}
            return result;
          },
        });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * 创建 tool_search 扩展工厂（可直接放进 DefaultResourceLoader.extensionFactories）。
 * @param {{getAllowedTools?: () => Set<string>|string[], onLoaded?: (payload: {query:string, loaded:string[]}) => void}} options
 * @returns {(pi: object) => void}
 */
export function createToolSearchBridge(options = {}) {
  return (pi) => {
    const scoped = createScopedExtensionApi(pi, options);
    return createToolSearchExtension()(scoped);
  };
}

/**
 * 策略重算后的激活集合（审查 M1 规则，纯函数）：
 *   - 非首次或模式切换（sameMode=false）→ 只用 nextTools（旧模式工具自动丢弃）；
 *   - 同模式 → 追加 baseActive 中「仍在当前模式白名单内且未被 nextTools 包含」的工具
 *     （如 tool_search 加载的域工具），避免策略重算把已加载工具抹掉。
 */
export function computeActiveToolsAfterPolicy({ nextTools = [], baseActive = [], allowedTools = [], sameMode = true } = {}) {
  const next = [...new Set(Array.isArray(nextTools) ? nextTools : [])];
  if (!sameMode) return next;
  const allowed = new Set(Array.isArray(allowedTools) ? allowedTools : []);
  const preserved = (Array.isArray(baseActive) ? baseActive : [])
    .filter((name) => allowed.has(name) && !next.includes(name));
  return [...new Set([...next, ...preserved])];
}

/**
 * 从会话分支的系统消息重放上次声明的工具集合（toolsAdded / toolsRemoved）。
 *
 * 背景：agent.mjs 创建 Pi 会话时传 `tools: sessionToolNames`，SDK 的 `usesDefaultTools=false`，
 * 不会调用 `_restoreToolsFromTranscript`；创建后 active 即全量。恢复会话真正可依据的
 * 「上次激活集」只能从 transcript 的系统消息增量还原（与 SDK `getCurrentTools` 同口径）。
 *
 * @param {Array} branch sessionManager.getBranch() 的结果
 * @returns {string[]} 工具名（按首次出现顺序）；空分支返回 []
 */
export function replayActiveToolsFromBranch(branch = []) {
  const tools = new Map();
  for (const entry of Array.isArray(branch) ? branch : []) {
    // 2026-12-20：tool_search 加载结果写入的自定义条目（跨进程恢复用；系统消息只记录 Run 起点声明集）。
    if (entry?.type === "custom" && entry.customType === "oaw_tool_search_loaded") {
      const loaded = Array.isArray(entry.data?.loaded) ? entry.data.loaded : [];
      for (const name of loaded) {
        if (name) tools.set(String(name), { name: String(name) });
      }
      continue;
    }
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (!message || message.role !== "system") continue;
    for (const tool of Array.isArray(message.toolsRemoved) ? message.toolsRemoved : []) {
      if (tool?.name) tools.delete(String(tool.name));
    }
    for (const tool of Array.isArray(message.toolsAdded) ? message.toolsAdded : []) {
      if (tool?.name) tools.set(String(tool.name), tool);
    }
  }
  return [...tools.keys()];
}
