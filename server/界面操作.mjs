/**
 * UI 自操作 L0/L1（2026-11-29 P0，ADR 0049）。
 *
 * 不新增 SSE 事件：动作请求走 HTTP pending 队列，按 clientId + tabId + threadId 定向，
 * 只有目标标签的轮询能取到；结果回传需 client/tab 一致且 requestId 只消费一次。
 *
 * 边界：
 *   - 仅动作白名单；module.open 排除 map；canvas.tab.open 排除 mapPreview/design/chartWorkbench；
 *   - 默认关闭（uiSelfOperation）；关闭时请求直接拒绝；
 *   - 审计 .oaw/ui-actions.jsonl（不含页面正文/密钥）；每分钟 ≤30 次，连续 3 次失败暂停 60s；
 *   - 3s 超时，不自动重试。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PROJECT_DIR } from "./workspace.mjs";
import { RUNTIME_FLAGS } from "./运行开关.mjs";

export const UI_ACTION_TIMEOUT_MS = 3000;
export const UI_ACTION_RATE_LIMIT = 30;
export const UI_ACTION_FAILURE_PAUSE_MS = 60_000;
export const UI_ACTION_FAILURE_LIMIT = 3;

export const UI_MODULES = Object.freeze(["settings", "knowledge", "templates", "tasks", "artifacts", "skills", "agents", "mcp", "piPlugins"]);
export const UI_SETTINGS_SECTIONS = Object.freeze(["general", "appearance", "plans", "providers", "permission", "capabilities", "memory", "project", "archive", "network", "basemap", "office", "privacy", "flags", "advanced", "about", "services"]);
export const UI_CANVAS_KINDS = Object.freeze(["browser", "artifacts", "start", "doc", "changes", "links"]);
export const UI_HIGHLIGHT_TARGETS = Object.freeze([
  "nav-settings", "nav-knowledge", "nav-templates", "nav-tasks", "nav-artifacts", "nav-skills", "nav-agents", "nav-mcp", "nav-piPlugins",
  "settings-nav-general", "settings-nav-appearance", "settings-nav-providers", "settings-nav-permission",
  "settings-nav-capabilities", "settings-nav-memory", "settings-nav-project", "settings-nav-archive",
  "settings-nav-network", "settings-nav-basemap", "settings-nav-office", "settings-nav-privacy",
  "settings-nav-flags", "settings-nav-advanced", "settings-nav-about",
  "sidebar-toggle", "canvas-collapse", "canvas-maximize", "composer-input",
]);

export const UI_ACTION_NAMES = Object.freeze([
  "state.read", "module.open", "settings.open", "canvas.tab.open", "canvas.tab.focus",
  "sidebar.toggle", "canvas.collapse", "canvas.maximize", "ui.highlight", "ui.toast",
]);

const MODULE_SET = new Set(UI_MODULES);
const SECTION_SET = new Set(UI_SETTINGS_SECTIONS);
const CANVAS_KIND_SET = new Set(UI_CANVAS_KINDS);
const HIGHLIGHT_SET = new Set(UI_HIGHLIGHT_TARGETS);
const FORBIDDEN_PATH_SEGMENTS = new Set([".oaw", ".sessions", ".规聚会话", "node_modules"]);

export function uiError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function assertPlainParams(params) {
  if (params === undefined || params === null) return {};
  if (typeof params !== "object" || Array.isArray(params)) throw uiError("UI_ACTION_INVALID", "params 必须是对象");
  return params;
}

function assertModuleAllowed(module) {
  const value = String(module || "").trim();
  if (value === "map") throw uiError("UI_ACTION_FORBIDDEN", "P0 不允许通过 UI 自操作打开地图（会强制切换模式）");
  if (!MODULE_SET.has(value)) throw uiError("UI_ACTION_INVALID", `不支持的模块：${value || "（空）"}`);
  return value;
}

function assertSectionAllowed(section) {
  const value = String(section || "").trim();
  if (!SECTION_SET.has(value)) throw uiError("UI_ACTION_INVALID", `不支持的设置分区：${value || "（空）"}`);
  return value;
}

/** doc 路径必须是工作区相对路径，且不进入运行时 / 凭据 / 依赖目录。 */
export function normalizePreviewDocPath(raw) {
  const value = String(raw || "").trim();
  if (!value) throw uiError("UI_ACTION_INVALID", "canvas.tab.open(doc) 需要工作区相对 path");
  if (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) throw uiError("UI_ACTION_INVALID", "path 必须是工作区相对路径");
  const segments = value.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => segment === ".." || FORBIDDEN_PATH_SEGMENTS.has(segment))) {
    throw uiError("UI_ACTION_INVALID", "path 不能包含 .. 或运行时目录");
  }
  return segments.join("/");
}

function normalizeCanvasPayload(kind, payload) {
  const source = assertPlainParams(payload);
  if (kind === "doc") {
    return { path: normalizePreviewDocPath(source.path), ...(source.title ? { title: String(source.title).slice(0, 200) } : {}) };
  }
  if (kind === "artifacts" || kind === "changes") {
    return source.runId ? { runId: String(source.runId).slice(0, 120) } : {};
  }
  return {};
}

/**
 * 校验并归一化动作参数（纯函数，单测直接调用）。
 * @returns {{ action: string, params: object }}
 */
export function validateUiAction(action, params = {}) {
  const name = String(action || "").trim();
  if (!UI_ACTION_NAMES.includes(name)) throw uiError("UI_ACTION_FORBIDDEN", `不支持的 UI 动作：${name || "（空）"}`);
  const source = assertPlainParams(params);
  switch (name) {
    case "state.read":
      return { action: name, params: {} };
    case "module.open":
      return { action: name, params: { module: assertModuleAllowed(source.module) } };
    case "settings.open":
      return { action: name, params: { section: assertSectionAllowed(source.section) } };
    case "canvas.tab.open": {
      const kind = String(source.kind || "").trim();
      if (kind === "mapPreview" || kind === "design" || kind === "chartWorkbench") {
        throw uiError("UI_ACTION_FORBIDDEN", `P0 不允许通过 UI 自操作打开 ${kind} 标签`);
      }
      if (!CANVAS_KIND_SET.has(kind)) throw uiError("UI_ACTION_INVALID", `不支持的画布标签：${kind || "（空）"}`);
      return { action: name, params: { kind, payload: normalizeCanvasPayload(kind, source.payload) } };
    }
    case "canvas.tab.focus": {
      const tabId = String(source.tabId || "").trim();
      if (!tabId || tabId.length > 200) throw uiError("UI_ACTION_INVALID", "canvas.tab.focus 需要 tabId");
      return { action: name, params: { tabId } };
    }
    case "sidebar.toggle":
      return { action: name, params: { open: source.open === true } };
    case "canvas.collapse":
      return { action: name, params: { collapsed: source.collapsed === true } };
    case "canvas.maximize":
      return { action: name, params: { maximized: source.maximized === true } };
    case "ui.highlight": {
      const targetId = String(source.targetId || "").trim();
      if (!HIGHLIGHT_SET.has(targetId)) throw uiError("UI_ACTION_INVALID", `不在高亮白名单：${targetId || "（空）"}`);
      return { action: name, params: { targetId } };
    }
    case "ui.toast": {
      const message = String(source.message || "").trim().slice(0, 300);
      if (!message) throw uiError("UI_ACTION_INVALID", "ui.toast 需要 message");
      const tone = ["info", "success", "warn", "error"].includes(String(source.tone || "")) ? String(source.tone) : "info";
      return { action: name, params: { message, tone } };
    }
    default:
      throw uiError("UI_ACTION_FORBIDDEN", `不支持的 UI 动作：${name}`);
  }
}

const pendingActions = new Map(); // requestId -> entry
const rateBuckets = new Map(); // client::thread -> number[]
const failureBuckets = new Map(); // client::thread -> { count, pausedUntil }

function scopeKey(clientId, threadId) {
  return `${String(clientId || "")}::${String(threadId || "")}`;
}

function isEnabled() {
  return RUNTIME_FLAGS.uiSelfOperation === true;
}

function pruneRate(bucket, now) {
  const cutoff = now - 60_000;
  while (bucket.length && bucket[0] < cutoff) bucket.shift();
  return bucket;
}

function auditUiAction({ runId, action, params, ok, error }) {
  try {
    const file = path.join(PROJECT_DIR, ".oaw", "ui-actions.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({
      at: new Date().toISOString(),
      actor: "agent",
      runId: runId || null,
      action,
      params,
      ok,
      error: error || null,
    })}\n`, "utf8");
  } catch {}
}

function noteFailure(key, ok) {
  const state = failureBuckets.get(key) || { count: 0, pausedUntil: 0 };
  if (ok) {
    state.count = 0;
    state.pausedUntil = 0;
  } else {
    state.count += 1;
    if (state.count >= UI_ACTION_FAILURE_LIMIT) {
      state.pausedUntil = Date.now() + UI_ACTION_FAILURE_PAUSE_MS;
      state.count = 0;
    }
  }
  failureBuckets.set(key, state);
}

/**
 * 向目标标签发起一个 UI 动作，等待客户端回传结果。
 * @returns {Promise<{ok:boolean, action?:string, result?:object, code?:string, message?:string}>}
 */
export async function requestUiAction({ clientId, threadId = "", tabId = "", action, params = {}, runId = null } = {}) {
  if (!isEnabled()) throw uiError("UI_SELF_OPERATION_DISABLED", "UI 自操作未开启：请在设置 → 功能开关中开启「UI 自操作（L0/L1）」");
  const normalized = validateUiAction(action, params);
  const client = String(clientId || "").trim();
  const thread = String(threadId || "").trim();
  const tab = String(tabId || "").trim();
  if (!client) throw uiError("UI_ACTION_INVALID", "缺少 clientId");
  if (!tab) throw uiError("UI_TARGET_TAB_MISSING", "当前任务没有目标标签页（客户端未上报 tab），UI 动作不会广播到其他标签");
  const key = scopeKey(client, thread);
  const now = Date.now();
  const bucket = pruneRate(rateBuckets.get(key) || [], now);
  if (bucket.length >= UI_ACTION_RATE_LIMIT) {
    throw uiError("UI_ACTION_RATE_LIMITED", `UI 动作过于频繁（每分钟最多 ${UI_ACTION_RATE_LIMIT} 次）`);
  }
  const failures = failureBuckets.get(key) || { count: 0, pausedUntil: 0 };
  if (failures.pausedUntil > now) {
    throw uiError("UI_ACTION_PAUSED", `连续失败过多，UI 动作暂停 ${Math.ceil((failures.pausedUntil - now) / 1000)} 秒`);
  }
  bucket.push(now);
  rateBuckets.set(key, bucket);

  const requestId = `ui_${crypto.randomUUID()}`;
  auditUiAction({ runId, action: normalized.action, params: normalized.params, ok: null, error: null });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const entry = pendingActions.get(requestId);
      if (!entry) return;
      pendingActions.delete(requestId);
      noteFailure(key, false);
      auditUiAction({ runId, action: normalized.action, params: normalized.params, ok: false, error: "UI_ACTION_TIMEOUT" });
      resolve({
        ok: false,
        action: normalized.action,
        code: "UI_ACTION_TIMEOUT",
        message: "客户端未在 3 秒内响应（目标标签可能不可见、已关闭或未开启 UI 自操作）",
      });
    }, UI_ACTION_TIMEOUT_MS);
    pendingActions.set(requestId, {
      requestId,
      clientId: client,
      tabId: tab,
      threadId: thread,
      action: normalized.action,
      params: normalized.params,
      runId,
      createdAt: now,
      expiresAt: now + UI_ACTION_TIMEOUT_MS,
      deliveredAt: 0,
      settled: false,
      timer,
      resolve,
    });
  });
}

/** 目标标签轮询取动作；同一 requestId 只返回一次。 */
export function takePendingUiAction({ client, tab, thread = "" } = {}) {
  if (!isEnabled()) return { pending: null, disabled: true };
  const clientId = String(client || "").trim();
  const tabId = String(tab || "").trim();
  const threadId = String(thread || "").trim();
  if (!clientId || !tabId) return { pending: null };
  for (const entry of pendingActions.values()) {
    if (entry.settled || entry.deliveredAt) continue;
    if (entry.clientId !== clientId || entry.tabId !== tabId) continue;
    if (threadId && entry.threadId !== threadId) continue;
    entry.deliveredAt = Date.now();
    return {
      pending: {
        requestId: entry.requestId,
        action: entry.action,
        params: entry.params,
        expiresAt: new Date(entry.expiresAt).toISOString(),
      },
    };
  }
  return { pending: null };
}

/**
 * 客户端回传执行结果。
 * @returns {{ok:boolean, status?:number, code?:string, message?:string}}
 */
export function settleUiAction({ requestId, client, tab, ok, result, error } = {}) {
  const id = String(requestId || "").trim();
  const entry = pendingActions.get(id);
  if (!entry) return { ok: false, status: 409, code: "UI_ACTION_NOT_PENDING", message: "requestId 不存在或已结算" };
  if (entry.settled) return { ok: false, status: 409, code: "UI_ACTION_ALREADY_SETTLED", message: "该 requestId 已被消费" };
  if (String(client || "").trim() !== entry.clientId || String(tab || "").trim() !== entry.tabId) {
    return { ok: false, status: 409, code: "UI_ACTION_TARGET_MISMATCH", message: "回传的 client/tab 与 pending 目标不一致" };
  }
  entry.settled = true;
  clearTimeout(entry.timer);
  pendingActions.delete(id);
  const success = ok === true;
  const errorInfo = success ? null : {
    code: String(error?.code || "UI_ACTION_FAILED").slice(0, 80),
    message: String(error?.message || "客户端执行失败").slice(0, 300),
  };
  noteFailure(scopeKey(entry.clientId, entry.threadId), success);
  auditUiAction({
    runId: entry.runId,
    action: entry.action,
    params: entry.params,
    ok: success,
    error: errorInfo ? errorInfo.code : null,
  });
  if (success) {
    const safeResult = result && typeof result === "object" ? result : {};
    let payload = safeResult;
    try {
      if (JSON.stringify(payload).length > 8000) payload = { summary: JSON.stringify(safeResult).slice(0, 8000), truncated: true };
    } catch {
      payload = {};
    }
    entry.resolve({ ok: true, action: entry.action, result: payload });
  } else {
    entry.resolve({ ok: false, action: entry.action, code: errorInfo.code, message: errorInfo.message });
  }
  return { ok: true };
}

/** 测试 / 诊断用：清空队列与限流状态。 */
export function resetUiActionState() {
  for (const entry of pendingActions.values()) {
    try { clearTimeout(entry.timer); } catch {}
  }
  pendingActions.clear();
  rateBuckets.clear();
  failureBuckets.clear();
}
