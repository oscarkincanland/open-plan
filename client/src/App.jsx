import React, { lazy, Suspense, useMemo, useState, useCallback, useEffect, useRef } from "react";
import SessionSidebar from "./components/SessionSidebar.jsx";
import 对话模式切换 from "./components/对话模式切换.jsx";
import ChatPanel, { normalizeHistoryMessages } from "./components/ChatPanel.jsx";
import { mergeRunSummaries, isInternalHarnessMessage } from "./运行展示投影.js";
import { parseReferenceMarkers, referenceMarker } from "./引用标记.js";
import { applyToolMetadata } from "./工具展示.js";
import Resizer from "./components/Resizer.jsx";
const SkillsManager = lazy(() => import("./components/SkillsManager.jsx"));
const AgentMarket = lazy(() => import("./components/AgentMarket.jsx"));
const IntegrationsCenter = lazy(() => import("./components/IntegrationsCenter.jsx"));
const KnowledgeBase = lazy(() => import("./components/KnowledgeBase.jsx"));
const TemplateLibrary = lazy(() => import("./components/TemplateLibrary.jsx"));
const MapPanel = lazy(() => import("./components/MapPanel.jsx"));
// 创作画布编辑器较重（画布 + 导出对话框），按需加载；开关关闭时不进入任何 bundle 路径。
const 创作画布 = lazy(() => import("./components/创作画布.jsx"));
// 图表工作台（2026-11-19-001，ADR 0041）：数据表 + ECharts 图表 + 展板，按需加载。
const 图表工作台 = lazy(() => import("./components/图表工作台.jsx"));
const CommandPalette = lazy(() => import("./components/CommandPalette.jsx"));
// 文档预览依赖 docx-preview / pptxviewjs / x-data-spreadsheet 等重库，按需加载
const DocViewer = lazy(() => import("./components/DocViewer.jsx"));
import Icon from "./components/Icon.jsx";
import { useAppearance } from "./界面外观.js";
import { applyTypographyFromStorage } from "./界面排版.js";
import { applyLocale } from "./i18n.js";
import { notifyRunFinished } from "./任务通知.js";
import Logo from "./components/Logo.jsx";
import TaskCenter from "./components/任务中心.jsx";
import 工作区进度浮层 from "./components/工作区进度浮层.jsx";
import WorkProductPanel, { ArtifactPanel, RunChangesPanel } from "./components/工作产物面板.jsx";
import 工作区开始页 from "./components/工作区开始页.jsx";
import 画布标签栏 from "./components/画布标签栏.jsx";
import 文件树抽屉 from "./components/文件树抽屉.jsx";
import { isStaleChunkError, recoverFromStaleChunk } from "./分包恢复.js";
import BrowserPanel from "./components/内置浏览器面板.jsx";
// 设置面板改为按需加载（审计 B3）：它连同模型设置页约 205KB，不应进主包。
const SettingsPanel = lazy(() => import("./components/SettingsPanel.jsx"));
import 对象栏 from "./components/对象栏.jsx";
import 工作流启动器 from "./components/工作流启动器.jsx";
import 子代理详情面板 from "./components/子代理详情面板.jsx";
import TeamHeaderChip from "./components/TeamHeaderChip.jsx";
import TeamPanel from "./components/TeamPanel.jsx";
import MiniMapPreview from "./components/MiniMapPreview.jsx";
// 桌面标题栏（ADR 0044 P5）：桌面壳 frameless 窗口的窗口控制承接，浏览器形态不渲染
import 桌面标题栏 from "./components/桌面标题栏.jsx";
import { createDocTab, createViewTab, createDesignTab, designTabId, createChartTab, createSubagentTab, openCanvasTab, closeCanvasTab, reorderCanvasTabs, loadCanvasState, saveCanvasState, saveCanvasWidth, docTabId, canvasToolMeta, chartToolMeta, chartActivityTarget } from "./画布状态.js";
import { loadSessionDocs, saveSessionDocs, clearSessionDocs, copySessionDocs, sessionDocKey } from "./会话画布记忆.js";
import { sideDrawerAllowed } from "./画布抽屉.js";
import { useTheme } from "./theme.jsx";
import { loadUIState, saveUIState } from "./persist-ui.js";
import { acquireStream } from "./长连接预算.js";
import { createGlobalEventsLease } from "./跨标签页流租约.js";
import { listFiles, listModels, refreshModels, listSessions, listProjects, listRuns, listWorkspaces, switchWorkspace, deleteSession, deleteSessions, archiveSession, archiveSessions, renameSession, getSession, getClientId, getTabId, createAgentThread, resumeAgentThread, markAgentEventsRead, forkSession, pinSession, freezeSession, cancelRun, updateSessionMapContext, updateSessionCanvasContext, mapProjects as listMapProjectsApi } from "./api.js";
import { fetchDocumentVersion, fetchDocPreview } from "./api.js";
import { buildDocUrls, makeFileIdentity, mergeFileIdentity, fileIdentityKey, identityMatches } from "./文件地址.js";
import { mergeMapContext, normalizeMapView } from "./地图/地图上下文.js";
import { resolveMapPreviewAction } from "./地图/预览策略.js";
import FeedbackHost, { notifyError, notifySuccess, notifyWarn, askConfirm } from "./components/Feedback.jsx";
import 提示气泡 from "./components/提示气泡.jsx";
import { initRuntimeFlags, flag, flagsReady, applyRuntimeFlagsSnapshot, subscribeRuntimeFlags } from "./运行开关.js";
import { createUiActionBus } from "./界面操作总线.js";
import { watchBuildChange } from "./构建版本.js";

function cleanPersistedMessage(text = "") {
  const source = String(text || "");
  const inlineTaskGoal = source.match(/^#{1,6}\s*当前任务目标\s*[:：]\s*([^\n]+)/i);
  if (inlineTaskGoal?.[1]) return inlineTaskGoal[1].trim();
  const envelopeGoal = source.match(/^\s*#{1,6}\s*当前任务(?:\s+|\n)+(?:目标|任务目标)\s*[:：]\s*([\s\S]*?)(?=(?:\s+|\n)-?\s*(?:模式|引用|输出要求|当前文件|工作流)\s*[:：]|$)/i);
  if (envelopeGoal?.[1]) return envelopeGoal[1].trim();
  const goal = source.match(/(?:^|\n)\s*-?\s*(?:目标|任务目标)\s*[:：]\s*([\s\S]*?)(?=\n\s*-?\s*(?:模式|引用|输出要求|当前文件|工作流)\s*[:：]|$)/i);
  if (goal?.[1]) return goal[1].trim();
  return source.replace(/^##\s*当前任务[\s\S]*?\n边界：[^\n]+\n\n?/i, "").trim();
}

/**
 * 懒加载模块的局部错误边界。
 *
 * 全局 AppErrorBoundary 会把任何模块渲染错误变成整页“应用出错”。懒加载模块
 * （地图、知识库、模板库等）在**前端重建后**最容易因为旧 chunk 失效而抛错，
 * 这时只应影响当前模块，并给用户“重试/刷新”的出口，而不是整站白屏。
 *
 * 分包类错误（isStaleChunkError）沿用一次性自动刷新；普通组件错误则保留在本模块内，
 * 关闭再打开模块即可重新挂载（错误边界随条件渲染卸载而复位）。
 */
class ModuleBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error(`[module:${this.props.label || "模块"}]`, error, info);
    if (isStaleChunkError(error)) recoverFromStaleChunk(error?.message);
  }

  render() {
    if (!this.state.error) return this.props.children;
    const message = this.state.error?.message || "未知错误";
    return (
      <div className="module-error" role="alert">
        <div className="module-error-title">「{this.props.label || "模块"}」加载失败</div>
        <div className="module-error-text">{message}</div>
        <div className="module-error-actions">
          <button type="button" className="btn-sm" onClick={() => this.setState({ error: null })}>重新加载模块</button>
          <button type="button" className="btn-sm" onClick={() => window.location.reload()}>刷新页面</button>
        </div>
      </div>
    );
  }
}

function DeferredModule({ children, label = "模块", open = true }) {
  // 2026-12-10（审计 B3）：关闭的懒加载模块不要挂载。旧实现只看 open={false}
  // 仍会渲染组件树并触发 React.lazy 分包下载，首屏并发拉 4 个模块。
  if (!open) return null;
  return (
    <Suspense fallback={<div className="module-loading">正在加载{label}…</div>}>
      <ModuleBoundary label={label}>{children}</ModuleBoundary>
    </Suspense>
  );
}

// 全局错误边界（main.jsx 也用它包裹 <App/>，承接 App 自身 render 抛错）
export class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error("App error:", error, errorInfo);
    // 让启动层立即让出，避免遮住 .app-error（幂等，内层/根层边界都可能调用）
    try { window.__oawBoot?.fail(); } catch {}
    // 分包过期导致的加载失败：自动刷新一次，不再停留在错误页
    if (isStaleChunkError(error)) recoverFromStaleChunk(error?.message);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="app-error">
          <div className="app-error-content">
            <div className="app-error-icon"><Icon name="warning" size={32} /></div>
            <div className="app-error-title">应用出错</div>
            <div className="app-error-text">{this.state.error?.message || "未知错误"}</div>
            <button className="btn primary" onClick={() => window.location.reload()}>
              刷新页面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

let histSeq = 0;
const histId = () => `h${++histSeq}`;

function historyImageData(block) {
  if (!block) return null;
  const source = block.source || block.image || block;
  const data = source?.data || block.data || source?.url || block.url;
  if (!data) return null;
  if (String(data).startsWith("data:")) return String(data);
  const mediaType = source?.mediaType || source?.mimeType || block.mediaType || block.mimeType || "image/png";
  return `data:${mediaType};base64,${data}`;
}

function entryCreatedAt(entry, message) {
  return entry?.timestamp || entry?.createdAt || entry?.time || message?.timestamp || message?.createdAt || null;
}

// v0.12.5：历史消息映射抽成纯函数，首屏与“加载更早”共用同一份规则。
// entryId/parentId 保留 Pi 会话树坐标，供编辑/分叉/regenerate 精确定位。
function buildHistoryMessages(entries = []) {
  const msgs = [];
  const toolBlocks = new Map();
  for (const e of entries) {
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    const role = m.role === "assistant" ? "assistant" : m.role === "user" ? "user" : m.role;
    if (role === "toolResult" || role === "tool_result") {
      const output = typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content.filter((b) => b?.type === "text").map((b) => b.text || "").join("\n")
          : JSON.stringify(m.content || m.output || "", null, 2);
      const block = toolBlocks.get(m.toolCallId);
      if (block) {
        block.output = output;
        block.result = output;
        block.done = true;
        block.isError = !!m.isError;
      } else {
        // 老会话可能没有可配对的 toolCallId：挂到最近一条 Agent 消息，仍不显示为用户消息。
        const lastAssistant = [...msgs].reverse().find((item) => item.role === "assistant");
        if (lastAssistant) lastAssistant.blocks.push({
          type: "tool", id: histId(), name: m.toolName || "tool result", input: "",
          output, result: output, done: true, isError: !!m.isError, duration: null,
        });
      }
      continue;
    }
    if (role !== "assistant" && role !== "user") continue;
    let text = "";
    const blocks = [];
    const images = [];
    if (typeof m.content === "string") text = m.content;
    else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type === "text" || b.type === "input_text") text += (text ? "\n" : "") + (b.text || b.content || "");
        else if (b.type === "image" || b.type === "input_image") {
          const src = historyImageData(b);
          if (src) images.push(src);
        } else if (b.type === "thinking") {
          // 空 thinking（只有签名/被省略内容）不能变成一条展开后全白的思考行。
          const thinkingText = b.thinking || b.text || "";
          if (String(thinkingText).trim()) blocks.push({ type: "thinking", text: thinkingText });
        }
        else if (b.type === "toolCall") {
          const callId = b.id || b.toolCallId || histId();
          const rawInput = b.input ?? b.arguments ?? b.params ?? "";
          const input = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput, null, 2);
          const block = {
            type: "tool", id: callId, name: b.toolName || b.name || "tool", input,
            output: "", result: "", done: false, isError: false, duration: null,
          };
          blocks.push(block);
          toolBlocks.set(callId, block);
        }
      }
    }
    // 若 assistant 有纯文本且没有 text block，追加为文本块；用户消息仍保留原始文本。
    if (role === "assistant" && text && !blocks.some((b) => b.type === "text")) blocks.push({ type: "text", text });
    const displayText = role === "user" ? cleanPersistedMessage(text) : text;
    // 任务封装里的“当前工作文件: （无）”只是占位，不是真实文件；否则恢复会话后
    // 用户气泡会凭空多出一行“当前文件:（无）”，与实时态不一致。
    const currentDocMatch = text.match(/当前(?:打开|工作)文件:\s*([^\]\n]+)/);
    const currentDocValue = currentDocMatch?.[1]?.trim() || "";
    const currentDoc = /^(?:[（(]无[）)]|none|null|[—-])$/i.test(currentDocValue) ? null : currentDocValue || null;
    // 历史 assistant 条目自带当轮 provider/model；带上它，恢复后不会被当前选中的模型覆盖。
    const entryModel = role === "assistant" && m.provider && m.model ? `${m.provider}/${m.model}` : (m.model || "");
    msgs.push({
      id: e.id, role, text: displayText, images, blocks, references: parseReferenceMarkers(text),
      currentDoc, status: "done", createdAt: entryCreatedAt(e, m), model: entryModel,
      entryId: e.id || null, parentId: e.parentId || null,
    });
  }
  return msgs;
}

/**
 * Run 摘要卡（"本轮任务完成/失败…"）转成消息。
 *
 * 首屏与"加载更早"必须共用同一份规则：此前分页路径漏了这一步，
 * 旧页缺 runSummary 会让 associateRunMessages 找不到本轮 Run，
 * 已加载的旧轮次因此退回旧渲染形态（与首屏不一致）。
 *
 * @param {Array} runs listRuns 返回的 Run 列表
 * @returns {Array} 可直接交给 mergeRunSummaries 的摘要消息
 */
function readableRunError(error) {
  const raw = String(error || "").trim();
  if (!raw) return "";
  const message = raw.match(/"message"\s*:\s*"([^"]+)"/)?.[1] || "";
  const status = raw.match(/\b(?:4|5)\d\d\b/)?.[0] || "";
  if (message) return [status, message].filter(Boolean).join(" ");
  return raw.replace(/\s+/g, " ").slice(0, 240);
}

/** 失败摘要只有泛化文案时，把 Run 的真实错误带到卡片上，避免用户只看到“任务执行失败”。 */
function failedRunSummary(run = {}) {
  if (run.status !== "failed") return "";
  const current = String(run.summary || "").trim();
  if (current && current !== "任务执行失败") return "";
  const reason = readableRunError(run.error || run.completion?.error);
  return reason ? `任务执行失败：${reason}` : "";
}

function buildRunSummaryMessages(runs = []) {  return [...(runs || [])]
    .filter((run) => run?.status)
    .filter((run, index, list) => list.findIndex((item) => item.id === run.id) === index)
    .sort((a, b) => String(a.startedAt || "").localeCompare(String(b.startedAt || "")))
    .map((run, index, list) => ({
      id: `run-summary-${run.id}`,
      role: "system",
      text: failedRunSummary(run) || run.summary || run.finalText || (run.status === "running" ? "本轮任务仍在执行中" : `本轮任务${run.status === "failed" ? "失败" : run.status === "cancelled" ? "已取消" : "完成"}，处理 ${run.artifactCount ?? run.artifacts?.length ?? 0} 个文件`),
      error: run.error || run.completion?.error || "",
      products: (run.artifacts || []).map((a) => a.path).filter(Boolean),
      artifacts: run.artifacts || [],
      runId: run.id,
      runStatus: run.status,
      references: run.references || [],
      task: run.task || null,
      status: run.status === "running" ? "streaming" : "done",
      summary: true,
      // 2026-12-07-006：Run 终态落盘的用量快照（历史刷新后状态栏用它，避免 events 被裁剪后算少）。
      usage: run.usage || null,
      runIndex: index + 1,
      runCount: list.length,
      runMode: run.task?.mode || "agent",
      // 完成语义：显式 complete_task 或服务端推断结果；失败时补真实错误，卡片不再只显示泛化文案。
      completion: (() => {
        const failure = failedRunSummary(run);
        return failure
          ? { ...(run.completion || { status: "failed", source: "inferred" }), summary: failure }
          : (run.completion || null);
      })(),
      finalText: run.finalText || "",
      summarySource: run.summarySource || "",
      durationMs: Number(run.durationMs) || 0,
      stepCount: Number(run.stepCount) || 0,
      toolCount: Number(run.toolCount) || 0,
      artifactCount: Number(run.artifactCount) || (run.artifacts?.length || 0),
      eventCount: Array.isArray(run.events) ? run.events.length : 0,
      // 历史首屏不拉完整事件：listRuns 的 includeEvents 默认只给活跃 Run 与最新一条，
      // 这里也只消费已随列表返回的 events（多数为空），展开过程时再按 runId 拉取，
      // 避免一次传输 2–3MB 事件流。
      events: Array.isArray(run.events) ? run.events.map((event, eventIndex) => ({
        ...event,
        key: `history:${run.id}:${event.seq || eventIndex}`,
      })) : [],
      expanded: true,
      startedAt: run.startedAt || null,
      finishedAt: run.finishedAt || null,
      createdAt: run.finishedAt || run.startedAt || null,
    }));
}

/**
 * 孤儿尾部补卡（2026-11-06）：取消/中断后仍会有 assistant 消息继续落盘，但它们晚于
 * 最后一次 Run 的 finishedAt，没有任何 Run 记录可归属 → `associateRunMessages` 找不到
 * 本轮，于是**每条消息各自退回一个「思考与工具过程」折叠头**（实测：取消后 6 条消息
 * 各成一个折叠块，界面完全变形）。这里为「最后一张运行卡之后的 assistant」合成一张
 * 「运行记录缺失（可能被中断）」卡，让这些消息归到同一轮，只渲染一个折叠头。
 */
function buildOrphanRunCards(messages = [], runCards = []) {
  const timeOf = (value) => Date.parse(value || "") || 0;
  const LIVE_STATUSES = new Set(["running", "queued", "waiting_user", "recovering", "cancel_requested", "finishing"]);
  // 运行中的 Run 没有 finishedAt，不能拿它的 startedAt 当“本轮结束”：
  // 否则本轮已落盘的所有 assistant 消息都会被判成孤儿，生成一张 cancelled 卡，
  // 水合时再以“最新 Run”覆盖真实 running 状态 —— 终止按钮消失、实时轮次结构退化。
  const hasLiveRun = (Array.isArray(runCards) ? runCards : []).some((card) => (
    LIVE_STATUSES.has(String(card?.runStatus || card?.status || ""))
  ));
  const lastEnd = hasLiveRun ? Infinity : (Array.isArray(runCards) ? runCards : [])
    .reduce((max, card) => Math.max(max, timeOf(card?.finishedAt || card?.startedAt)), 0);
  const orphanSet = new Set((Array.isArray(messages) ? messages : [])
    .filter((message) => message?.role === "assistant" && (!lastEnd || timeOf(message.createdAt) > lastEnd)));
  if (!orphanSet.size) return [];
  // F-I-3：孤儿按相邻真实用户提问切段，每轮单独合成一张卡；内部 harness 的 steer/提醒
  // 不是真实用户边界，同一轮多段工具过程仍归到同一张卡，避免跨轮助手回复被聚合到首条位置。
  const groups = [];
  let current = [];
  for (const message of (Array.isArray(messages) ? messages : [])) {
    if (message?.role === "user" && !message.internalProcess && !isInternalHarnessMessage(message)) {
      if (current.length) { groups.push(current); current = []; }
      continue;
    }
    if (orphanSet.has(message)) current.push(message);
  }
  if (current.length) groups.push(current);
  const baseCount = Array.isArray(runCards) ? runCards.length : 0;
  return groups.map((group, index) => {
    const first = group[0];
    const last = group[group.length - 1];
    const suffix = groups.length > 1 ? `-${index + 1}` : "";
    const runId = `run-orphan-${String(first.id || last.id || "tail")}${suffix}`;
    return {
      id: `run-summary-${runId}`,
      role: "system",
      summary: true,
      runId,
      runStatus: "cancelled",
      text: "本轮运行记录缺失（可能被中断），以下是过程与结论。",
      status: "done",
      runMode: "agent",
      completion: null,
      events: [],
      artifacts: [],
      references: [],
      task: null,
      startedAt: first.createdAt || null,
      finishedAt: last.createdAt || null,
      createdAt: last.createdAt || null,
      durationMs: 0,
      stepCount: group.length,
      toolCount: 0,
      artifactCount: 0,
      eventCount: 0,
      runIndex: baseCount + index + 1,
      runCount: baseCount + groups.length,
      synthetic: true,
    };
  });
}

function sameWorkspacePath(a, b) {
  if (!a || !b) return false;
  const normalize = (value) => String(value).replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();
  return normalize(a) === normalize(b);
}

// 取路径末段作为文件树匹配键：Agent 产物路径可能是绝对/相对/带子目录，
// 文件树只显示当前目录的文件，用末段名做短时高亮匹配最稳（仅用于视觉提示，不参与业务判断）。
function fileBasename(value) {
  const parts = String(value || "").replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

// 路径末段：工作区面板只显示目录名，完整路径放 title。
function pathBaseName(value) {
  const text = String(value || "").replace(/[\\/]+$/, "");
  return text.split(/[\\/]/).pop() || text;
}

const GLOBAL_EVENT_NOTICES = new Set(["run_finished", "run_recovered", "run_cancel_requested", "agent_error", "ask_user"]);

// 地图写类工具（2026-11-11-012）：全局流活动跟踪名单（排除只读 map_read/map_datasets/
// map_layer_info/map_clear_analysis/map_template）。map_analyze 会改变地图观感，纳入跟踪。
const MAP_WRITE_TOOLS = new Set([
  "map_draft_layer", "map_fixate_layer", "map_edit", "map_import",
  "map_save_analysis", "map_reset", "map_analyze", "map_project_create", "map_export",
]);
// 图表工作台工具（2026-12-07-006 §4.2）：chart_* / board_* / data_* 都视为工作台活动，
// 与 canvas_* 同款驱动标签呼吸点与工作台活动条。
const CHART_TOOL_RE = /^(chart_|board_|data_)/;
// 启动加载分区文案：失败提示与重试按钮按分区说明，避免只报一句笼统错误。
const LOAD_SCOPE_LABELS = { files: "文件列表", sessions: "会话列表", projects: "项目列表", workspaces: "工作区列表" };

// 文件列表的瞬时错误：服务端已能区分 503/timeout/权限；这类错误先重试一次，
// 不直接弹“读取失败”。404 单独处理为“目录已不存在”，回到工作区根目录。
function isTransientFilesError(error) {
  const code = String(error?.code || "");
  const message = String(error?.message || "");
  return code === "FILES_TRANSIENT"
    || /HTTP 5\d\d/.test(message)
    || /未响应|连接被后台长连接占满|Failed to fetch|network/i.test(message);
}

function isNotFoundFilesError(error) {
  return String(error?.code || "") === "FILES_NOT_FOUND" || /HTTP 404/.test(String(error?.message || ""));
}

const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

// 文档内容项（tabs 元素）的稳定草稿/刷新定位键（与 DocContent 内 docKey 拼法一致）
function docKeyOfTab(t) {
  if (!t) return "";
  const id = t.identity || {};
  const ws = id.workspaceId || id.cwd || "";
  const rel = String(id.relativePath || t.name || "");
  return ws ? `${ws}::${rel}` : "";
}
function normalizeDocRel(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();
}

export default function App() {
  // 启动页：App 已挂载（首帧已提交），通知控制器进入“即将就绪”，最短展示后淡出。
  useEffect(() => {
    try { window.__oawBoot?.mounted(); } catch {}
  }, []);
  const [files, setFiles] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [unreadByThread, setUnreadByThread] = useState({});
  const [eventVersion, setEventVersion] = useState(0);
  const [artifactVersion, setArtifactVersion] = useState(0);
  const [tabs, setTabs] = useState([]); // [{ id, name, identity, kind, url?, sheets?, grids?, content? }]
  const [activeTab, setActiveTab] = useState(null); // 当前激活标签的 id（工作区 + 相对路径）
  const current = activeTab ? tabs.find((t) => (t.id || t.name) === activeTab) || null : null;
  // 侧栏“主动收起”偏好：只有用户在宽屏下主动收起才在刷新后保留。
  // 旧版本把窄屏自动收起也写成 sidebarOpen:false，刷新后侧栏会一直消失；
  // 缺 marker 的旧状态按展开处理，让已经“消失”的侧栏自动回来。
  const sidebarManualCollapsedRef = useRef(loadUIState()?.sidebarManualCollapsed === true);
  const [sidebarOpen, setSidebarOpen] = useState(() => !sidebarManualCollapsedRef.current);
  const [activeModule, setActiveModule] = useState(null); // 0.10 统一模块入口
  const [settingsSection, setSettingsSection] = useState("general");
  // 2026-11-11-002：从模型浮层打开“模型与供应商”设置；at 用于重复点击同一入口也重新触发。
  const [modelPageIntent, setModelPageIntent] = useState(null); // { mode: "manage"|"new", at }
  const openModelSettings = (mode = "manage") => {
    setSettingsSection("providers");
    setModelPageIntent({ mode: mode === "new" ? "new" : "manage", at: Date.now() });
    setActiveModule("settings");
  };
  // 侧栏"+"直达新建项目：选择文件夹后把路径作为种子传给设置面板的创建表单（nonce 保证同一路径也能重复触发）
  const [projectCreateSeed, setProjectCreateSeed] = useState(null); // { path, nonce }
  // 2026-12-08-001：窄屏（≤1024）地图优先，默认收起 Agent 对话；宽屏保持原样。
  // 只决定首次加载的默认值，运行中缩放不自动改写用户选择（CSS 浮层保证地图不被挤压）。
  const [mapChatVisible, setMapChatVisible] = useState(() => (
    typeof window === "undefined" ? true : window.innerWidth > 1024
  )); // 地图模式保留 Agent 对话，可独立隐藏
  // B03：右栏页签（预览 / 改动 / 产物）；改动与产物默认看“本轮”，可切回“会话”
  const [changesRunId, setChangesRunId] = useState("");
  const [artifactScope, setArtifactScope] = useState("session");
  const [artifactSegment, setArtifactSegment] = useState("artifacts");
  // 自动打开被“用户正在看别的文件/正在输入”挡住时，记录新产物入口，避免静默丢失。
  const [artifactNotice, setArtifactNotice] = useState(null); // { path, name, runId, at }
  const [browserFullscreen, setBrowserFullscreen] = useState(false);
  // Agent Teams：ChatPanel 的 team_* 事件投影；顶栏 chip 与画布“团队”标签共用。
  const [agentTeam, setAgentTeam] = useState(null);
  const teamSourceRef = useRef("event");
  const teamDismissedRef = useRef("");
  const teamTabIdRef = useRef("");
  const handleTeamChange = useCallback((next, meta = {}) => {
    teamSourceRef.current = meta?.source === "hydrate" ? "hydrate" : "event";
    setAgentTeam(next || null);
  }, []);
  // 工作区画布：一个容器 + 浏览器式标签，取代 previewOpen/browserPanelOpen/filesTabOpen/newchatTabOpen 四个独立开关。
  const [canvasTabs, setCanvasTabs] = useState([]);
  const [canvasActiveId, setCanvasActiveId] = useState("");
  // 2026-12-15-003：刷新后首帧即收起（填补 canvasBooted === false 空窗），需要时由用户手动展开右栏。
  const [canvasCollapsed, setCanvasCollapsed] = useState(true);
  const [canvasMaximized, setCanvasMaximized] = useState(false);
  // 2026-11-29 P0（切片 C）：按 tabId 保存预览上下文（滚动/选区/页码），用于任务信封 focusedPreview。
  const [previewContexts, setPreviewContexts] = useState({});
  const [canvasSideOpen, setCanvasSideOpen] = useState(false);
  const [canvasBooted, setCanvasBooted] = useState(false);
  // 2026-12-15-004 B6：文档异步恢复期间禁止持久化 effect 用不含 doc 的旧标签覆盖 localStorage。
  const [canvasPersistTick, setCanvasPersistTick] = useState(0);
  const pendingDocRestoreRef = useRef([]);
  const docRestoringRef = useRef(false);
  const docRestoreSeqRef = useRef(0);
  const pendingActiveCanvasIdRef = useRef("");
  const openDocRef = useRef(null);
  const canvasTabsRef = useRef([]);
  const canvasActiveIdRef = useRef("");
  // 会话级预览记忆：切换/刷新前用它把「当前会话打开了哪些预览」落盘。
  const currentSessionIdRef = useRef(null);
  const threadIdRef = useRef("");
  // 当前页面真正打开着的会话键（会话 id / 新会话 thread）。刷新后它是空的：
  // 不能用 localStorage 里的旧 thread 去持久化，否则会用空白画布覆盖目标会话的预览记忆。
  const activeSessionKeyRef = useRef("");
  // 2026-11-29 P0（切片 D）：UI 自操作总线与最新界面状态快照。
  const uiActionBusRef = useRef(null);
  const uiStateRef = useRef({});
  const conversationPhaseRef = useRef("");
  const canvasOpen = canvasTabs.length > 0 && !canvasCollapsed;
  const activeCanvasTab = canvasTabs.find((tab) => tab.id === canvasActiveId) || canvasTabs[canvasTabs.length - 1] || null;
  // 预览类标签 → focusedPreview（只在模块未打开时带；path 必须是工作区相对路径）。
  const focusedPreview = useMemo(() => {
    if (!activeCanvasTab || activeModule || canvasCollapsed) return null;
    if (!["doc", "browser", "design", "mapPreview", "artifacts", "links", "changes"].includes(activeCanvasTab.kind)) return null;
    const context = previewContexts[activeCanvasTab.id] || {};
    const rawPath = String(activeCanvasTab.docId || activeCanvasTab.payload?.path || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const path = rawPath && !/^[A-Za-z]:/.test(rawPath) && !rawPath.split("/").includes("..") ? rawPath : "";
    const selectionText = String(context.selection?.text || "").trim().slice(0, 2000);
    return {
      tabId: activeCanvasTab.id,
      kind: activeCanvasTab.kind,
      title: String(activeCanvasTab.title || activeCanvasTab.payload?.name || activeCanvasTab.payload?.title || "").slice(0, 200),
      ...(path ? { path } : {}),
      ...(Number.isFinite(Number(context.page)) && Number(context.page) > 0 ? { page: Math.floor(Number(context.page)) } : {}),
      ...(context.scroll && Number.isFinite(Number(context.scroll.top)) ? { scroll: { top: Math.max(0, Math.round(Number(context.scroll.top))), left: Math.max(0, Math.round(Number(context.scroll.left) || 0)) } } : {}),
      ...(selectionText ? { selection: { text: selectionText } } : {}),
      ...(context.updatedAt ? { updatedAt: context.updatedAt } : {}),
    };
  }, [activeCanvasTab, activeModule, canvasCollapsed, previewContexts]);
  // 关闭标签时清理对应的预览上下文，避免下一次任务读到已关闭标签的旧选区。
  useEffect(() => {
    const ids = new Set(canvasTabs.map((tab) => tab.id));
    setPreviewContexts((previous) => {
      const keys = Object.keys(previous);
      if (!keys.some((key) => !ids.has(key))) return previous;
      return Object.fromEntries(Object.entries(previous).filter(([key]) => ids.has(key)));
    });
  }, [canvasTabs]);
  const workspaceTab = activeCanvasTab?.kind || "";
  const browserOpen = canvasTabs.some((tab) => tab.kind === "browser");
  const objectsOpen = canvasTabs.some((tab) => tab.kind === "objects");
  const workflowsOpen = canvasTabs.some((tab) => tab.kind === "workflows");
  const mapPreviewTab = canvasTabs.find((tab) => tab.kind === "mapPreview") || null;
  // 2026-11-21-001：当前激活的创作画布 slug（类比 mapProject）。供任务信封下发，
  // 让 agent 不必靠标题猜 slug。画布槽收起/激活的不是 design 标签时给 null。
  const boundCanvasSlug = (() => {
    const tab = canvasTabs.find((item) => item.id === canvasActiveId);
    if (!tab || tab.kind !== "design") return null;
    const slug = String(tab.payload?.slug || "").trim();
    return slug || null;
  })();
  // 2026-12-15-005 H5：当前激活的图表工作台 slug，随任务下发供 Work 工具按域激活。
  const boundChartSlug = (() => {
    const tab = canvasTabs.find((item) => item.id === canvasActiveId);
    if (!tab || tab.kind !== "chartWorkbench") return null;
    const slug = String(tab.payload?.slug || "").trim();
    return slug || null;
  })();
  // 地图文件（agent 写入/用户保存）变更时递增；只影响预览刷新，不重挂 MapViewer。
  const [mapPreviewRevision, setMapPreviewRevision] = useState(0);
  // 创作画布实时：按 slug 保存增量刷新信息与 Agent 活动（不再用全局标量）。
  const [canvasRefresh, setCanvasRefresh] = useState({}); // slug -> { rev, scope, boardPath, changedPaths, at }
  // 2026-11-11-009：slug -> { active, boardPath, action, threadId }（全局流驱动，Run 终态权威收口）。
  const [canvasActivity, setCanvasActivity] = useState({});
  const [pendingCanvasOpen, setPendingCanvasOpen] = useState(null); // { slug, title, workspace }
  // 图表工作台实时（2026-11-19-001，ADR 0041）：slug -> { rev, action, chartId, datasetId, boardId, at }。
  // 与 canvasRefresh 同款管线：全局流 chart_changed 单一刷新入口，datasetId 变更由工作台扇出到绑定图表。
  const [chartRefresh, setChartRefresh] = useState({});
  const chartRefreshPendingRef = useRef(new Map());
  const chartRefreshTimerRef = useRef(null);
  // agent 新建图表 → 自动开工作台标签（chart_created 经 pending 消化，与 pendingCanvasOpen 同款）。
  const [pendingChartOpen, setPendingChartOpen] = useState(null);
  // 地图写类工具活动（2026-11-11-012）：project -> { active, tool, threadId }。
  // 与 canvasActivity 同款：全局流驱动、Run 终态权威收口；供地图模式活动 pill 显示。
  const [mapActivity, setMapActivity] = useState({});
  // 图表工作台 agent 活动（2026-12-07，方案 2026-12-07-006 §4.2）：
  // slug -> { active, tool, chartId, threadId }；slug 缺失时按 thread 记布尔兜底。
  const [chartActivity, setChartActivity] = useState({});
  const [chartActivityAll, setChartActivityAll] = useState({});
  // tool_end 不带 input：按 toolCallId 记住 tool_start 的 slug，结束时才能熄灭活动条。
  const chartToolCallsRef = useRef(new Map());
  // 图表写入常在 50ms 内完成，start/end 同一帧到达会“看不见”活动条；
  // 结束后至少保留 800ms，既能被用户看到，也不会一直挂着。
  const chartActivityClearRef = useRef(new Map());
  // 工作区地图项目列表（2026-12-07-006 §4.3）：未绑定会话默认预览最近项目。
  const [mapProjects, setMapProjects] = useState([]);
  // 地图模式画布活动指示数据（2026-11-11-010）：活动画布 slug + 标题（标签标题优先）。
  // 必须在 canvasActivity 声明之后（TDZ）。
  // 2026-11-11-012：地图项目活动优先（地图项目画布），其次创作画布活动。
  const mapActiveTarget = (() => {
    if (activeModule !== "map") return null;
    const mapEntry = Object.entries(mapActivity).find(([, info]) => info?.active);
    if (mapEntry) {
      return { kind: "map", project: String(mapEntry[0] || ""), tool: String(mapEntry[1]?.tool || "") };
    }
    const entry = Object.entries(canvasActivity).find(([, info]) => info?.active);
    if (!entry) return null;
    const slug = String(entry[0] || "");
    if (!slug) return null;
    const tab = canvasTabs.find((item) => item.kind === "design" && item.payload?.slug === slug);
    return { kind: "design", slug, title: tab?.title || slug };
  })();
  // 地图模块关闭时也要让用户知道 Agent 在改图；只给入口，不自动弹出/抢模块。
  const globalMapAgentTarget = (() => {
    if (activeModule === "map") return null;
    const entry = Object.entries(mapActivity).find(([, info]) => info?.active && (!info.threadId || info.threadId === threadId));
    return entry ? { project: String(entry[0] || ""), tool: String(entry[1]?.tool || "") } : null;
  })();
  const canvasRefreshPendingRef = useRef(new Map()); // 150ms 合并窗口：slug -> 刷新信息
  const canvasRefreshTimerRef = useRef(null);
  // 文件树抽屉只服务文档/产物/改动；切到浏览器/对象/工作流/地图预览时自动收起，切回允许的标签再恢复。
  const canvasSideVisible = canvasSideOpen && sideDrawerAllowed(activeCanvasTab?.kind);
  const canvasSideOpenRef = useRef(canvasSideOpen);
  canvasSideOpenRef.current = canvasSideOpen;
  const previousCanvasKindRef = useRef(activeCanvasTab?.kind || "");
  const sideOpenBeforeHideRef = useRef(false);
  useEffect(() => {
    const kind = activeCanvasTab?.kind || "";
    const previous = previousCanvasKindRef.current;
    if (kind === previous) return;
    previousCanvasKindRef.current = kind;
    if (!sideDrawerAllowed(kind)) {
      if (canvasSideOpenRef.current) {
        sideOpenBeforeHideRef.current = true;
        setCanvasSideOpen(false);
      }
      return;
    }
    if (sideOpenBeforeHideRef.current) {
      sideOpenBeforeHideRef.current = false;
      setCanvasSideOpen(true);
    }
  }, [activeCanvasTab?.kind]);
  // 用户手动关掉浏览器侧栏后，本轮不再自动弹开（否则每个 browser_* 工具都会把它重新拉起来）。
  const browserAutoOpenBlockedRef = useRef(false);
  // 运行开关快照到达后的重渲染触发器（值本身不参与渲染，只用来让 flag() 派生的状态重算）。
  const [flagsTick, setFlagsTick] = useState(0);

  // 反馈基座/运行开关：挂载即拉取 /api/status 的 runtimeFlags 快照；拉取失败保持全关（= 基线行为）。
  useEffect(() => {
    initRuntimeFlags().then(() => {
      // Qoder P0-4（开关 qoderStyle，默认关）：仅在开关打开时给 <html> 打标，
      // 由 styles.css 末尾的 opt-in 令牌层接管配色；关掉即移除标记，外观立即回到 pi-dark 基线。
      const root = document.documentElement;
      if (flag("qoderStyle")) root.setAttribute("data-oaw-style", "qoder");
      else root.removeAttribute("data-oaw-style");
      // 启动层首帧要复刻最终配色：把 Qoder 视觉层结果缓存到 localStorage，
      // index.html 脚本 A 在首帧前读取（见计划 2026-11-30-002）。
      try { localStorage.setItem("oaw_qoder_style", flag("qoderStyle") ? "1" : "0"); } catch {}
      // P2-4（开关 visualEffectsOff，默认关）：打开时给 <html> 打标，
      // 由 styles.css 末尾的特效降级块去掉背景模糊与长动效；关掉即移除标记、特效立即恢复。
      if (flag("visualEffectsOff")) root.setAttribute("data-visual-effects", "off");
      else root.removeAttribute("data-visual-effects");
      // 快照到达后触发一次重渲染：P1-8 对象栏等由 flag() 派生出的 React 状态需要重算
      // （快照到达前 flag() 一律为关，不重算就会一直停在「关闭」分支）。
      setFlagsTick((value) => value + 1);
    });
  }, []);

  // 运行开关热更（2026-11-19-002）：设置页保存 / 其他标签页切换后，事件流携全量快照
  // 调 applyRuntimeFlagsSnapshot 替换（见 handlePayload 的 runtime_flags_changed 分支），
  // 这里订阅版本号触发重渲染，下游 flag() 内联读取自然吃到新值。
  useEffect(() => subscribeRuntimeFlags(() => setFlagsTick((value) => value + 1)), []);

  useEffect(() => {
    canvasTabsRef.current = canvasTabs;
  }, [canvasTabs]);

  useEffect(() => { canvasActiveIdRef.current = canvasActiveId; }, [canvasActiveId]);

  /**
   * 把当前会话的文档预览快照写入 localStorage。
   * 调用点：切会话/新建会话之前、页面隐藏/刷新时；只存文档标签，不存正文。
   */
  const persistSessionDocs = useCallback((keyOverride) => {
    const key = String(keyOverride || activeSessionKeyRef.current || "").trim();
    if (!key) return;
    saveSessionDocs(key, { tabs: canvasTabsRef.current, activeId: canvasActiveIdRef.current });
  }, []);

  // 刷新/关闭页面时补一次：文档预览是用户切回会话时期望看到的内容，不能只靠切会话时保存。
  useEffect(() => {
    const onHide = () => persistSessionDocs();
    window.addEventListener("pagehide", onHide);
    window.addEventListener("beforeunload", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("beforeunload", onHide);
    };
  }, [persistSessionDocs]);

  // 工具展示映射（verb / icon）：唯一事实源是服务端 工具元数据.presentation，
  // 经 /api/harness/tools 下发。拉取失败静默，工具卡回落 ChatPanel 内置映射。
  useEffect(() => {
    let cancelled = false;
    fetch("/api/harness/tools")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && Array.isArray(data?.tools)) applyToolMetadata(data.tools);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    // 2026-11-25：画布收起（⌄）时也要退出浏览器全屏——browserOpen 只看标签是否存在，
    // 收起后槽位已卸载，但 .app.browser-fullscreen 仍会隐藏侧栏与对话区（空白屏）。
    if (!browserOpen || !canvasOpen) setBrowserFullscreen(false);
  }, [browserOpen, canvasOpen]);

  // ≤768px 时侧栏与画布都是覆盖层：自动收起抽屉，避免盖住对话输入区。
  // 自动收起不算用户的“主动收起”偏好；回到宽屏时若用户没主动收起就自动恢复。
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const enforceNarrowLayout = () => {
      if (window.innerWidth <= 768) setSidebarOpen(false);
      else if (!sidebarManualCollapsedRef.current) setSidebarOpen(true);
    };
    enforceNarrowLayout();
    window.addEventListener("resize", enforceNarrowLayout);
    return () => window.removeEventListener("resize", enforceNarrowLayout);
  }, []);
  const [conversationMode, setConversationMode] = useState("chat");
  const [conversationPhase, setConversationPhase] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false); // 命令面板（Ctrl/Cmd+K）
  const [clientId] = useState(getClientId);
  const [threadId, setThreadId] = useState(() => {
    // 2026-12-20：刷新进入空白新会话，必须使用全新 thread；不得复用 localStorage.oaw_thread_id。
    // 旧值只保留给「运行中刷新探测」读取；否则空白会话挂到旧 thread 上，SSE 冷启动会在
    // 旧 thread 下新建空 Pi 会话，导致上下文归零、模型看不到历史。
    return `thread-${globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)}`;
  });
  // 2026-12-21：固定视口工作台，任何情况下都不允许整页被滚动（否则顶栏/侧栏品牌行会被滚出视口、左侧内容被裁切）。
  useEffect(() => {
    const reset = () => {
      if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
      const root = document.documentElement;
      if (root.scrollLeft || root.scrollTop) {
        root.scrollLeft = 0;
        root.scrollTop = 0;
      }
    };
    reset();
    window.addEventListener("scroll", reset, { passive: true });
    return () => window.removeEventListener("scroll", reset);
  }, []);
  const [mapContexts, setMapContexts] = useState({});
  // mapContextsRef：全局流 handlePayload 在 mount-once 的 effect 里闭包，直读 state 会拿到
  // 挂载时的旧值——活动跟踪里回退会话绑定项目必须走 ref（2026-11-11-012）。
  const mapContextsRef = useRef(mapContexts);
  mapContextsRef.current = mapContexts;
  const currentMapContext = mapContexts[threadId] || null;
  const currentMapProject = currentMapContext?.mapProject || "zhejiang-map";
  // 2026-12-07-006 §4.3：工作区地图项目列表——未绑定会话也能打开只读预览。
  // 只用于“入口可用/默认最近项目”，不改会话 header 的 mapProject 语义。
  const latestMapProjectName = useMemo(() => {
    const sorted = [...mapProjects].sort((left, right) => String(right?.updatedAt || "").localeCompare(String(left?.updatedAt || "")));
    return String(sorted[0]?.project || "");
  }, [mapProjects]);
  // 主界面只要会话已绑定地图，也必须把项目/视口交给 Agent；否则地图工具会回退
  // zhejiang-map，预览里的项目永远收不到改动。地图模块保留默认项目兜底。
  const boundMapProject = activeModule === "map"
    ? currentMapProject
    : String(currentMapContext?.mapProject || "");
  // 地图会话持久化：记录上次成功写入的 payload，避免每 30s 刷新重复写 header。
  const mapPersistRef = useRef({ last: "" });

  const canvasTabManualAtRef = useRef(0); // 用户最近一次手动切换画布标签的时间
  const focusCanvasAfterCloseRef = useRef(false);
  const [browserActivityPing, setBrowserActivityPing] = useState(0); // 手关浏览器后的活动徽标
  const [canvasWidth, setCanvasWidth] = useState(420);
  const [canvasSideWidth, setCanvasSideWidth] = useState(260);

  const openCanvasView = useCallback((kind, payload = {}, options = {}) => {
    const tab = createViewTab(kind, payload);
    setCanvasTabs((prev) => openCanvasTab(prev, tab).tabs);
    // 2026-12-07-006 §4.3：被动路径（agent 创建项目/兜底补建）只补建/同步，
    // 不抢用户正在看的标签，也不强行展开画布。
    if (options.silent) return;
    setCanvasActiveId(tab.id);
    setCanvasCollapsed(false);
  }, []);

  // 2026-11-11-011：工作区开始页（单例、不持久化，见 画布状态.js sanitizeTab）。
  const openStartPage = useCallback(() => {
    openCanvasView("start");
  }, [openCanvasView]);

  /**
   * 把开始页放到标签栏首位并激活（已有则复用），不关闭用户其他标签。
   * 与 openStartPage 的区别：本函数只重排标签、不改动其他状态，供「新建会话」
   * 「切换工作区」「刷新后画布为空」三条路径共用。
   */
  const ensureStartPage = useCallback(() => {
    const startTab = createViewTab("start");
    setCanvasTabs((prev) => [startTab, ...prev.filter((tab) => tab.kind !== "start")]);
    setCanvasActiveId(startTab.id);
    setCanvasCollapsed(false);
  }, []);

  const openTeamTab = useCallback(() => {
    if (!agentTeam) return;
    teamDismissedRef.current = "";
    const tab = createViewTab("team", { teamId: agentTeam.id });
    tab.badge = agentTeam.status === "closed" ? undefined : (agentTeam.counts?.activeMembers ?? 1);
    tab.badgeTitle = `团队 ${agentTeam.counts?.activeMembers || 0}/${agentTeam.counts?.members || 0}`;
    tab.alert = ["attention", "failed"].includes(String(agentTeam.status || ""));
    setCanvasTabs((prev) => openCanvasTab(prev, tab).tabs);
    setCanvasActiveId(tab.id);
    setCanvasCollapsed(false);
    window.setTimeout(() => {
      const title = document.getElementById("team-panel-title");
      if (title) title.focus();
    }, 40);
  }, [agentTeam]);

  // 团队标签跟随当前 Run：自动补建但不抢焦点；用户显式关闭后只通过 chip 重开。
  useEffect(() => {
    if (!agentTeam?.id) {
      setCanvasTabs((prev) => prev.filter((tab) => tab.kind !== "team"));
      setCanvasActiveId((prev) => (prev === "view:team" ? "" : prev));
      teamTabIdRef.current = "";
      return;
    }
    if (teamTabIdRef.current !== agentTeam.id) {
      teamTabIdRef.current = agentTeam.id;
      teamDismissedRef.current = "";
    }
    const hadTabs = canvasTabsRef.current.length > 0;
    // 刷新/切回会话时从历史事件恢复团队：画布原本没有其他标签就主动展示团队面板，
    // 否则用户会以为“刷新后团队消失了”。实时 team_started 仍然不抢焦点。
    const shouldAutoOpen = teamSourceRef.current === "hydrate" && !hadTabs;
    const badge = agentTeam.status === "closed" ? undefined : (agentTeam.counts?.activeMembers ?? 1);
    const alert = ["attention", "failed"].includes(String(agentTeam.status || ""));
    setCanvasTabs((prev) => {
      const existing = prev.find((tab) => tab.kind === "team");
      if (existing) {
        return prev.map((tab) => tab.kind === "team"
          ? { ...tab, badge, badgeTitle: `团队 ${badge}/${agentTeam.counts?.members || 0}`, alert }
          : tab);
      }
      if (teamDismissedRef.current === agentTeam.id) return prev;
      const tab = createViewTab("team", { teamId: agentTeam.id });
      tab.badge = badge;
      tab.badgeTitle = `团队 ${badge}/${agentTeam.counts?.members || 0}`;
      tab.alert = alert;
      return openCanvasTab(prev, tab).tabs;
    });
    if (shouldAutoOpen) {
      setCanvasActiveId("view:team");
      setCanvasCollapsed(false);
    } else if (!hadTabs) {
      // 实时 team_started：只出现 chip，不等同于“打开画布”，保留收起状态。
      setCanvasCollapsed(true);
    }
    // canvasBooted：刷新时画布恢复会先整体替换 tabs，团队标签要在恢复完成后补回来。
    // 注意不要依赖 currentWorkspace：它在本组件更后面才声明，放进依赖数组会触发 TDZ。
  }, [agentTeam, canvasBooted]);

  const activateCanvasTabById = useCallback((id) => {
    if (!id) return;
    canvasTabManualAtRef.current = Date.now();
    setCanvasActiveId(id);
    setCanvasCollapsed(false);
  }, []);

  const closeCanvasTabById = useCallback(async (id) => {
    const tab = canvasTabs.find((item) => item.id === id);
    if ((tab?.kind === "doc" || tab?.kind === "design") && tab.dirty) {
      const ok = await askConfirm(`「${tab.title || "文档"}」有未保存修改，仍要关闭吗？`);
      if (!ok) return;
    }
    const result = closeCanvasTab(canvasTabs, canvasActiveId, id);
    setCanvasTabs(result.tabs);
    setCanvasActiveId(result.activeId);
    if (tab?.kind === "team") {
      // 关闭只销毁视图，不结束团队；同一 Run 内不自动复活，chip 可重新打开。
      teamDismissedRef.current = agentTeam?.id || tab.payload?.teamId || "";
    }
    if (tab?.kind === "doc") {
      if (activeTab === tab.docId) {
        if (docAbortRef.current) { try { docAbortRef.current.abort(); } catch {} docAbortRef.current = null; }
        docRequestSeqRef.current += 1;
      }
      const closingItem = tabsRef.current.find((item) => (item.id || item.name) === tab.docId);
      const closingKey = docKeyOfTab(closingItem) || docKeyOfTab(tab);
      if (closingKey) {
        draftMapRef.current.delete(closingKey);
        editorStatesMapRef.current.delete(closingKey);
        setDraftDirtyKeys((prev) => { if (!prev[closingKey]) return prev; const next = { ...prev }; delete next[closingKey]; return next; });
        setExternalUpdates((prev) => { if (!prev[closingKey]) return prev; const next = { ...prev }; delete next[closingKey]; return next; });
      }
      setTabs((prev) => prev.filter((item) => (item.id || item.name) !== tab.docId));
    }
    if (tab?.kind === "browser") {
      browserAutoOpenBlockedRef.current = true;
      setBrowserFullscreen(false);
    }
    focusCanvasAfterCloseRef.current = true;
  }, [activeTab, canvasActiveId, canvasTabs, agentTeam?.id]);

  useEffect(() => {
    if (!focusCanvasAfterCloseRef.current) return;
    focusCanvasAfterCloseRef.current = false;
    const nextTab = canvasActiveId ? document.querySelector(".canvas-tab.active .canvas-tab-main") : null;
    (nextTab || previewToggleRef.current)?.focus?.();
  }, [canvasActiveId, canvasTabs]);

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // 未保存文本草稿按 docKey 存 ref（连续打字不触发 App 重渲染）；dirty 布尔单独入 state 驱动标签点与守卫
  const draftMapRef = useRef(new Map());
  const editorStatesMapRef = useRef(new Map());
  const [draftDirtyKeys, setDraftDirtyKeys] = useState({});
  const [externalUpdates, setExternalUpdates] = useState({});

  // dirty 上报归属按 docKey 定位（兼容旧调用不传 docKey 时回落当前激活文档），值未变时不产生新数组避免死循环
  const handleDocDirtyChange = useCallback((dirty, docKey = "") => {
    const targetDoc = docKey ? tabsRef.current.find((t) => docKeyOfTab(t) === docKey) : null;
    const docId = targetDoc ? (targetDoc.id || targetDoc.name) : activeTab;
    if (!docId) return;
    setCanvasTabs((prev) => {
      let changed = false;
      const next = prev.map((tab) => {
        if (tab.kind !== "doc" || tab.docId !== docId || Boolean(tab.dirty) === Boolean(dirty)) return tab;
        changed = true;
        return { ...tab, dirty: Boolean(dirty) };
      });
      return changed ? next : prev;
    });
  }, [activeTab]);

  const syncDirtyFlag = useCallback((docKey, dirty) => {
    handleDocDirtyChange(dirty, docKey);
  }, [handleDocDirtyChange]);

  // 草稿读写 API（传给 DocContent 的稳定对象引用；内部操作 ref，避免每次按键 setState）
  const draftApi = useMemo(() => ({
    get: (docKey) => draftMapRef.current.get(docKey),
    set: (docKey, text) => {
      draftMapRef.current.set(docKey, String(text ?? ""));
      const target = tabsRef.current.find((t) => docKeyOfTab(t) === docKey);
      const base = target?.content || "";
      const dirty = String(text ?? "") !== base;
      setDraftDirtyKeys((prev) => {
        const had = Boolean(prev[docKey]);
        if (had === dirty) return prev;
        const next = { ...prev };
        if (dirty) next[docKey] = true; else delete next[docKey];
        return next;
      });
      handleDocDirtyChange(dirty, docKey);
    },
    clear: (docKey) => {
      draftMapRef.current.delete(docKey);
      setDraftDirtyKeys((prev) => {
        if (!prev[docKey]) return prev;
        const next = { ...prev };
        delete next[docKey];
        return next;
      });
      handleDocDirtyChange(false, docKey);
    },
  }), [handleDocDirtyChange]);

  // 文本保存成功后更新 App tabs 中的已保存基线（磁盘此刻就是 submittedText 与新 revision）
  const handleDocSaved = useCallback((docKey, serverIdentity, submittedText) => {
    setTabs((prev) => prev.map((t) => {
      if (docKeyOfTab(t) !== docKey) return t;
      const identity = serverIdentity ? mergeFileIdentity(t.identity, serverIdentity) : t.identity;
      return { ...t, content: submittedText, identity, previewRevision: identity?.revision || t.previewRevision };
    }));
    setExternalUpdates((prev) => {
      if (!prev[docKey]) return prev;
      const next = { ...prev };
      delete next[docKey];
      return next;
    });
  }, []);

  // 窗口关闭/刷新前对未保存草稿做原生拦截
  useEffect(() => {
    if (!Object.keys(draftDirtyKeys).length) return undefined;
    const onBeforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [draftDirtyKeys]);

  const clearDocumentTabs = useCallback(() => {
    setTabs([]);
    setActiveTab(null);
    setCanvasTabs((prev) => prev.filter((tab) => tab.kind !== "doc"));
    setCanvasActiveId((prev) => (String(prev || "").startsWith("doc:") ? "" : prev));
  }, []);

  useEffect(() => {
    const tab = canvasTabs.find((item) => item.id === canvasActiveId);
    if (tab?.kind === "doc" && tab.docId && activeTab !== tab.docId) setActiveTab(tab.docId);
  }, [activeTab, canvasActiveId, canvasTabs]);

  const handleBrowserActivity = useCallback(() => {
    if (browserAutoOpenBlockedRef.current) {
      // O-P3（OAW_BROWSER_BADGE，默认关）：手关后不再静默丢弃本轮浏览器活动，顶栏开关亮徽标
      if (flag("browserBadge")) setBrowserActivityPing((value) => value + 1);
      return;
    }
    setBrowserActivityPing(0);
    openCanvasView("browser");
  }, [openCanvasView]);

  const closeBrowserPanel = useCallback(() => {
    browserAutoOpenBlockedRef.current = true;
    closeCanvasTabById("view:browser");
  }, [closeCanvasTabById]);



  const [models, setModels] = useState([]);
  const [defaultModel, setDefaultModel] = useState("");
  const [selectedModel, setSelectedModel] = useState(() => localStorage.getItem("oaw_model") || "");
  const [workspaces, setWorkspaces] = useState([]);
  const [projects, setProjects] = useState([]);
  const [currentWorkspace, setCurrentWorkspace] = useState("");
  // 2026-12-07-006 §4.3 / 2026-12-15-003：地图项目列表跟随工作区刷新（声明放在 currentWorkspace 之后避免 TDZ）；
  // 工作区未就绪时不抢跑请求（避免刷新竞态提前触发地图预览联动）。
  const refreshMapProjects = useCallback(async () => {
    if (!currentWorkspace) return;
    try {
      const result = await listMapProjectsApi();
      const list = Array.isArray(result?.projects) ? result.projects : [];
      setMapProjects(list.filter((item) => item?.project && item.archived !== true));
    } catch {
      setMapProjects([]);
    }
  }, [currentWorkspace]);
  useEffect(() => { void refreshMapProjects(); }, [currentWorkspace, refreshMapProjects]);
  // 启动加载状态：files/sessions/projects/workspaces 各自记录 ready/error，
  // 失败时保留上一次可用数据并给出可重试的提示，而不是静默伪装成空结果。
  const [loadStatus, setLoadStatus] = useState({ files: "loading", sessions: "loading", projects: "loading", workspaces: "loading" });
  const [loadErrors, setLoadErrors] = useState({});
  // 构建版本守卫：服务端换了新构建就提示刷新（dist 保留历史包，旧页面不会自己失效）。
  const [staleBuild, setStaleBuild] = useState(null);
  useEffect(() => watchBuildChange((info) => setStaleBuild(info)), []);
  const currentProject = projects.find((project) => sameWorkspacePath(project.rootPath, currentWorkspace)) || null;

  const canvasRestoreRef = useRef("");
  // 2026-11-11-011：切换工作区后要打开「开始」页，但画布标签会被下面的恢复 effect
  // 用持久化状态整体覆盖，所以不能在切换流程里直接 openStartPage()，而是在恢复时注入。
  const pendingStartPageRef = useRef(false);
  useEffect(() => {
    if (!currentWorkspace || canvasRestoreRef.current === currentWorkspace) return undefined;
    let cancelled = false;
    // 等运行开关快照（/api/status）就绪后再恢复：否则 design 标签会在 flag 尚未到达时
    // 被当成“关闭”丢弃，表现为刷新后创作画布标签消失。
    const restore = () => {
      if (cancelled || canvasRestoreRef.current === currentWorkspace) return;
      canvasRestoreRef.current = currentWorkspace;
      const saved = loadCanvasState(currentWorkspace);
      const savedDocs = (saved.tabs || []).filter((tab) => tab.kind === "doc" && tab.payload?.name).map((tab) => String(tab.payload.name));
      pendingDocRestoreRef.current = savedDocs;
      // 2026-12-15-004 B6：有待恢复文档时先锁住持久化，直到异步恢复完成（或取消）后再落盘。
      // 审查 P1-1：切换工作区进入 restore() 时同步推进代际，旧工作区恢复的 finally 不得提前解锁新工作区。
      docRestoreSeqRef.current += 1;
      docRestoringRef.current = savedDocs.length > 0;
      pendingActiveCanvasIdRef.current = saved.activeId || "";
      const allowed = (saved.tabs || [])
        .filter((tab) => tab.kind !== "doc" && tab.kind !== "subagent")
        // 2026-12-15（用户反馈）：地图预览不再跨刷新恢复。它是"跟着会话走"的派生视图，
        // 恢复它就会让右栏在刷新后自己带着地图出现；需要时点会话或「+ → 地图预览」再打开。
        .filter((tab) => tab.kind !== "mapPreview")
        .filter((tab) => tab.kind !== "objects" || flag("qoderObjectBar"))
        .filter((tab) => tab.kind !== "design" || flag("creativeCanvas"))
        .filter((tab) => tab.kind !== "workflows" || flag("domainWorkflows"));
      let nextTabs = allowed;
      let nextActiveId = saved.activeId && allowed.some((tab) => tab.id === saved.activeId) ? saved.activeId : (allowed[allowed.length - 1]?.id || "");
      if (pendingStartPageRef.current) {
        // 用户刚切换了工作区：先给一个「开始」页（单例、不持久化），原有标签保留在其后。
        pendingStartPageRef.current = false;
        const startTab = createViewTab("start");
        nextTabs = [startTab, ...allowed.filter((tab) => tab.kind !== "start")];
        nextActiveId = startTab.id;
        // 文档恢复 effect 结束时会把 active 切回“上次激活的标签”，这里一并改写，
        // 否则开始页会被刚恢复的画布/设计标签抢走焦点。
        pendingActiveCanvasIdRef.current = startTab.id;
      }
      // 2026-11-25：该工作区没有任何已保存标签时不再强行注入「开始」页——右侧预览区默认收起，
      // 用户需要时用顶栏「工作区」按钮打开；否则「新建会话后收起」在刷新时又会被重新打开。
      setCanvasTabs(nextTabs);
      setCanvasActiveId(nextActiveId);
      // 2026-12-15（用户反馈）：刷新后右栏一律收起，不再恢复「上次是打开状态」。
      // 恢复标签但不展开，用户需要时点顶栏「展开右栏」；地图预览也就不会自己冒出来。
      setCanvasCollapsed(true);
      setCanvasMaximized(Boolean(saved.maximized));
      setCanvasSideOpen(saved.side?.kind === "files");
      setCanvasWidth(saved.width || 420);
      setCanvasSideWidth(saved.sideWidth || 260);
      try {
        document.documentElement.style.setProperty("--canvas-w", `${saved.width || 420}px`);
        document.documentElement.style.setProperty("--canvas-side-w", `${saved.sideWidth || 260}px`);
      } catch {}
      setCanvasBooted(true);
    };
    Promise.resolve(flagsReady).then(restore).catch(restore);
    return () => { cancelled = true; };
  }, [currentWorkspace]);

  useEffect(() => {
    // 2026-12-15-004 B6：工作区尚未完成恢复、或文档还在异步恢复期间，禁止用旧/空标签覆盖目标工作区的持久化状态。
    if (!canvasBooted || !currentWorkspace) return;
    if (canvasRestoreRef.current !== currentWorkspace || docRestoringRef.current) return;
    saveCanvasState(currentWorkspace, {
      tabs: canvasTabs,
      activeId: canvasActiveId,
      maximized: canvasMaximized,
      side: { kind: canvasSideOpen ? "files" : null, width: canvasSideWidth },
      width: canvasWidth,
      sideWidth: canvasSideWidth,
    });
  }, [canvasActiveId, canvasBooted, canvasMaximized, canvasPersistTick, canvasSideOpen, canvasSideWidth, canvasTabs, canvasWidth, currentWorkspace]);

  // 2026-12-15（用户反复反馈「刷新后还是会显示地图」）：刷新后右栏保持收起，
  // 直到用户真的动过手（pointerdown / keydown）。自动逻辑可以补标签，但不允许
  // 在用户操作之前把右栏拉开——这条守卫兜住所有未知的自动展开路径。
  const bootCanvasGuardRef = useRef(true);
  useEffect(() => {
    const release = () => { bootCanvasGuardRef.current = false; };
    window.addEventListener("pointerdown", release, { once: true, capture: true });
    window.addEventListener("keydown", release, { once: true, capture: true });
    return () => {
      window.removeEventListener("pointerdown", release, true);
      window.removeEventListener("keydown", release, true);
    };
  }, []);
  useEffect(() => {
    if (!canvasBooted || !bootCanvasGuardRef.current) return;
    if (!canvasCollapsed) setCanvasCollapsed(true);
  }, [canvasBooted, canvasCollapsed, canvasTabs.length]);

  // ---- 创作画布（2026-11-09 计划 2026-11-09-003；flag creativeCanvas，默认关）----
  // 多画布多标签：一画布一标签（工作区 + slug 去重）；slug 为空表示“新建”占位标签，
  // 组件创建成功后回调 onCreated，App 把占位标签替换成真实 slug 标签。
  const openDesignCanvas = useCallback((slug, title = "") => {
    if (!flag("creativeCanvas")) return;
    if (!currentWorkspace) return;
    const tab = createDesignTab({ workspace: currentWorkspace, slug: String(slug || ""), title });
    setCanvasTabs((prev) => openCanvasTab(prev, tab).tabs);
    setCanvasActiveId(tab.id);
    setCanvasCollapsed(false);
  }, [currentWorkspace]);

  const handleDesignCreated = useCallback((oldId, slug, title) => {
    if (!currentWorkspace || !slug) return;
    const nextTab = createDesignTab({ workspace: currentWorkspace, slug, title });
    setCanvasTabs((prev) => {
      const cleaned = prev.filter((tab) => tab.id !== oldId && !(tab.kind === "design" && tab.payload?.slug === slug));
      return openCanvasTab(cleaned, nextTab).tabs;
    });
    setCanvasActiveId(nextTab.id);
    setCanvasCollapsed(false);
  }, [currentWorkspace]);

  const handleDesignDirty = useCallback((tabId, dirty) => {
    setCanvasTabs((prev) => prev.map((tab) => (tab.id === tabId ? { ...tab, dirty: Boolean(dirty) } : tab)));
  }, []);
  const handleDesignTitle = useCallback((tabId, title) => {
    setCanvasTabs((prev) => prev.map((tab) => (tab.id === tabId ? { ...tab, title: title || "创作画布" } : tab)));
  }, []);

  // ---- 图表工作台（2026-11-19-001，ADR 0041）----
  // 与创作画布同构：一工作台一标签（工作区 + slug 去重）；slug 为空表示“新建”占位标签，
  // 组件创建成功后回调 onCreated 替换为真实 slug 标签。
  const openChartWorkbench = useCallback((slug, title = "") => {
    if (!flag("chartWorkbench")) return;
    if (!currentWorkspace) return;
    const tab = createChartTab({ workspace: currentWorkspace, slug: String(slug || ""), title });
    setCanvasTabs((prev) => openCanvasTab(prev, tab).tabs);
    setCanvasActiveId(tab.id);
    setCanvasCollapsed(false);
  }, [currentWorkspace]);

  const handleChartCreated = useCallback((oldId, slug, title) => {
    if (!currentWorkspace || !slug) return;
    const nextTab = createChartTab({ workspace: currentWorkspace, slug, title });
    setCanvasTabs((prev) => {
      const cleaned = prev.filter((tab) => tab.id !== oldId && !(tab.kind === "chartWorkbench" && tab.payload?.slug === slug));
      return openCanvasTab(cleaned, nextTab).tabs;
    });
    setCanvasActiveId(nextTab.id);
    setCanvasCollapsed(false);
  }, [currentWorkspace]);

  const handleChartDirty = useCallback((tabId, dirty) => {
    setCanvasTabs((prev) => prev.map((tab) => (tab.id === tabId ? { ...tab, dirty: Boolean(dirty) } : tab)));
  }, []);
  const handleChartTitle = useCallback((tabId, title) => {
    setCanvasTabs((prev) => prev.map((tab) => (tab.id === tabId ? { ...tab, title: title || "图表工作台" } : tab)));
  }, []);

  // Agent 在当前会话新建画布：全局事件先落 pending，由 closeExternalModules 声明之后的
  // 消费 effect 统一处理（打开标签 + 地图模式自动切换，见 openExternalModule 下方），避免 TDZ。

  // Agent 编辑画布自动定位（2026-11-11-009）：出现新的激活 slug 时自动打开/激活对应
  // 设计标签，让“agent 正在操作哪个画布”一眼可见。用户 10s 内手动切换过画布标签则
  // 不抢焦点（语义同 autoTab）；活动结束不清标签、不动焦点。
  const agentActiveSlugRef = useRef("");
  useEffect(() => {
    const entry = Object.entries(canvasActivity).find(([, info]) => info?.active);
    const slug = String(entry?.[0] || "");
    if (!slug || slug === agentActiveSlugRef.current) return;
    agentActiveSlugRef.current = slug;
    if (!flag("creativeCanvas") || !currentWorkspace) return;
    if (Date.now() - canvasTabManualAtRef.current < 10000) return;
    const tabId = designTabId({ workspace: currentWorkspace, slug });
    const existing = (canvasTabsRef.current || []).find((tab) => tab.id === tabId);
    if (existing) {
      if (canvasActiveId !== tabId) {
        setCanvasActiveId(tabId);
        setCanvasCollapsed(false);
      }
    } else {
      openDesignCanvas(slug, slug);
    }
  }, [canvasActivity, canvasActiveId, currentWorkspace, openDesignCanvas]);

  // 当前会话 id（用于界面恢复）。必须声明在使用它的回调/effect 之前：
  // 2026-11-09 空白页事故——下方 useCallback / useEffect 的依赖数组在渲染期读取该变量，
  // 声明在其后会触发 TDZ（Cannot access 'currentSessionId' before initialization）。
  const [currentSessionId, setCurrentSessionId] = useState(null);
  // 会话级预览记忆的键跟随这两个状态；放这里同步 ref，避免在声明前引用（TDZ）。
  useEffect(() => { currentSessionIdRef.current = currentSessionId; }, [currentSessionId]);
  useEffect(() => { threadIdRef.current = threadId; }, [threadId]);

  // 地图预览：`+` 菜单/开始页的手动入口。
  // 2026-12-07-006 §4.3：会话未绑定时不再灰掉，改为只读预览工作区最近项目；
  // 预览只读，不会写正式库，也不改会话 header。
  const openMapPreviewForCurrentSession = useCallback(() => {
    const bound = String(currentMapContext?.mapProject || "");
    const project = bound || latestMapProjectName;
    if (!project) return;
    openCanvasView("mapPreview", {
      project,
      view: bound ? currentMapContext : null,
      sessionId: currentSessionId || threadId,
      unbound: !bound,
    });
  }, [currentMapContext, currentSessionId, threadId, latestMapProjectName, openCanvasView]);

  // 创作画布会话绑定：当前激活的是创作画布标签时，把 slug 写回会话 header（类比 mapProject），
  // 切回历史会话时由 openSession 恢复；开关关闭时不写。
  useEffect(() => {
    if (!flag("creativeCanvas") || !currentSessionId) return undefined;
    const tab = canvasTabs.find((item) => item.id === canvasActiveId);
    if (tab?.kind !== "design" || !tab.payload?.slug) return undefined;
    const timer = window.setTimeout(() => {
      updateSessionCanvasContext(currentSessionId, tab.payload.slug).catch(() => {});
    }, 800);
    return () => window.clearTimeout(timer);
  }, [canvasActiveId, canvasTabs, currentSessionId]);

  const [currentDir, setCurrentDir] = useState(""); // 相对路径子目录
  const currentDirRef = useRef(""); // 与 currentDir 同步的最新值，供无参 refreshFiles 使用
  const currentWorkspaceRef = useRef(""); // 与 currentWorkspace 同步：文件请求必须带上它，避免用旧闭包值
  const filesRef = useRef([]); // 与 files 同步：工作区切换失败时用它恢复原列表，不给回调加 files 依赖
  const [changedFiles, setChangedFiles] = useState(() => new Set()); // 本轮刚被改动的文件名（短时高亮文件树）
  const [historyMessages, setHistoryMessages] = useState(null); // 加载的历史会话消息
  const [historyThreadId, setHistoryThreadId] = useState(null); // 当前历史消息对应的 thread，避免切换 effect 覆盖恢复内容
  // OAW_REPLAY_RECOVER（F2，默认关）：冷启动探测到保存的 thread 仍有执行中的 Run 时，
  // 提示用户可加载该会话完整历史（不改动「刷新不自动恢复会话」的已批准规则，仅补运行中例外入口）。
  const [restoredRunHint, setRestoredRunHint] = useState(null);
  const restoredRunProbedRef = useRef(false);
  const [historyWindow, setHistoryWindow] = useState(null); // 服务端为长会话返回的展示窗口信息
  // 历史会话切换中的加载态：缓存未命中时用它驱动骨架屏，替代此前的空白等待。
  const [historyLoading, setHistoryLoading] = useState(false);
  // v0.13.2：当前会话已加载助手消息里的外部链接（ChatPanel 提取，Links 页签展示）。
  const [chatLinks, setChatLinks] = useState([]);
  const [sessionResumeError, setSessionResumeError] = useState(null); // { sessionId, message } Agent 恢复失败时历史只读
  // 历史可以先展示，但只有 Agent 恢复成功后才允许发送/连接对话流；
  // 否则 SSE 可能在恢复完成前创建一个新的空 runtime。
  const [agentReady, setAgentReady] = useState(true);
  // 新建会话的进行中/失败状态（交互 2）：失败必须可见，且不得清空旧会话。
  const [creatingSession, setCreatingSession] = useState(false);
  const [newSessionError, setNewSessionError] = useState(null); // { message, workspace }
  // 工作区切换失败（交互 8）：保留原状态并提示原因，不再静默 refreshFiles。
  const [workspaceSwitchError, setWorkspaceSwitchError] = useState(null); // { message, workspace }
  const [sessionResumeRetrying, setSessionResumeRetrying] = useState(false);
  const currentSession = sessions.find((session) => session.id === currentSessionId) || null;
  // 团队清空由 ChatPanel 的 thread 切换统一负责（它就是投影来源）；App 不再按
  // currentSessionId 二次清空，避免与 ChatPanel 恢复/拉取团队的事件竞争。
  const [docLoading, setDocLoading] = useState(false); // 文档加载中
  const restoredRef = useRef(false); // 界面状态恢复标记（避免重复/过早保存）
  const sessionsRef = useRef([]);
  const sessionsRefreshRef = useRef(null);
  // 刷新在飞又收到 Run 事件时的补刷标记与复用 promise（多任务运行动画跟随）。
  const sessionsRefreshPendingRef = useRef(false);
  const sessionsRefreshRequeuedPromiseRef = useRef(null);
  const projectsRefreshRef = useRef(null);
  const eventRefreshTimerRef = useRef(null);
  const eventBatchTimerRef = useRef(null);
  const eventBatchRef = useRef({ updates: 0, artifacts: 0 });
  const sessionHistoryCacheRef = useRef(new Map());
  const sessionHistoryMetaRef = useRef(new Map());
  // v0.12.5：每个会话的“加载更早”游标（before 指向服务端 active-leaf 条目下标）。
  const sessionHistoryCursorRef = useRef(new Map());
  const chatInputRef = useRef(null); // 引用 ChatPanel 输入框（@ 按钮插入）
  const mapBridgeRef = useRef(null); // 地图模式复用同一个 ChatPanel，保持消息与 SSE 事件流连续
  // 2026-12-08：侧栏/顶栏的模式切换与地图对话共用同一个入口，先让 ChatPanel 真正切模式。
  const changeConversationMode = useCallback((next) => {
    const switched = chatInputRef.current?.setMode?.(next);
    if (switched !== false) setConversationMode(next);
  }, []);
  const sessionLoadSeqRef = useRef(0);
  const workspaceSwitchSeqRef = useRef(0);
  // 统一导航代际（交互 8）：项目/工作区/会话/新建共享一条失效边界；
  // 任一导航都会推进它，异步返回后若不匹配就丢弃，避免逆序响应互相覆盖。
  const navGenerationRef = useRef(0);
  const newSessionInFlightRef = useRef(false);
  const filesRequestSeqRef = useRef(0);
  // 文件列表刷新合并：同一时刻只保留一个在途请求，后续请求记为 pending，
  // 完成后只补一次；避免 file_changed 风暴把控制面连接池打满。
  const filesRefreshRef = useRef(null);
  const filesPendingDirRef = useRef(null);
  const filesFailureStreakRef = useRef(0);
  const docRequestSeqRef = useRef(0);
  const docAbortRef = useRef(null); // 打开文件请求的中止器：切文件/关标签/切工作区时取消旧请求
  const currentThreadRef = useRef(threadId);
  const eventCursorRef = useRef(Number(localStorage.getItem("oaw_event_cursor") || 0));
  const eventNoticeKeysRef = useRef(new Set());
  const autoOpenedRunRef = useRef(new Set());
  const changedFilesTimerRef = useRef(null);
  // file_changed 会成串到达：合并 500ms 后统一刷新文件树/当前预览，
  // 避免同一文件在一次任务里被反复 open() 重渲染。
  const pendingFileChangesRef = useRef(new Set());
  const fileChangeTimerRef = useRef(null);
  const previewToggleRef = useRef(null);
  const taskCenterRef = useRef(null);
  const topbarToolsRef = useRef(null);
  const [topbarMenuOpen, setTopbarMenuOpen] = useState(false);
  // 2026-12-27-003：工作区单入口浮层内的分段（workspace / run），关闭时归位到工作区分段
  const [workspacePopoverTab, setWorkspacePopoverTab] = useState("workspace");
  // 2026-12-15-006 阶段 1：ChatPanel 上报的任务进度/本轮产物统计，供右上角工作区与进度浮层展示。
  const [taskProgress, setTaskProgress] = useState({ items: [], running: false, progress: null, changedCount: 0, artifactCount: 0 });
  const pendingChatInsertRef = useRef([]);
  const { theme, toggleTheme } = useTheme();

  // 界面排版（ZCode 外观页对齐，2026-12-13-001）：启动时从 localStorage 落定
  // 界面字号 / 代码字号 / 字体平滑，保证不打开设置页也生效。
  useEffect(() => {
    applyTypographyFromStorage();
    applyLocale();
  }, []);

  // 所有功能模块共用一个互斥入口，避免知识库、地图、智能体广场等弹层叠在一起。
  const closeExternalModules = useCallback(() => {
    setActiveModule(null);
  }, []);
  const openExternalModule = useCallback((module) => {
    // 地图模块只在 Work 模式开放（2026-11-07 决策：地图不再保留 Chat）。
    // 进入地图前若不是 Work，先切到 Work，避免出现"地图只读/不可写"的分裂边界。
    if (module === "map" && conversationMode !== "agent") {
      const switched = chatInputRef.current?.setMode?.("agent");
      if (switched !== false) setConversationMode("agent");
    }
    setActiveModule(module);
  }, [conversationMode]);

  // 当前会话新建画布时若在地图模块，自动退出地图并打开新画布标签（2026-11-11-010）：
  // 地图模式下画布槽整个被遮罩隐藏（styles.css .map-module-active），自动开标签用户看不见；
  // 用户要求"及时切换到新生成的画布"。仅在事件消费时触发，放在 closeExternalModules 声明之后避免 TDZ。
  useEffect(() => {
    if (!pendingCanvasOpen) return;
    const { slug, title, workspace } = pendingCanvasOpen;
    setPendingCanvasOpen(null);
    if (!slug) return;
    if (workspace && workspace !== currentWorkspace) return;
    if (activeModule === "map") closeExternalModules();
    openDesignCanvas(slug, title || slug);
  }, [pendingCanvasOpen, openDesignCanvas, currentWorkspace, activeModule, closeExternalModules]);

  // 图表工作台自动开标签（chart_created 事件 → pending 状态 → 打开/聚焦工作台标签）。
  useEffect(() => {
    if (!pendingChartOpen) return;
    const { slug, title, workspace } = pendingChartOpen;
    setPendingChartOpen(null);
    if (!slug) return;
    if (workspace && workspace !== currentWorkspace) return;
    if (activeModule === "map") closeExternalModules();
    openChartWorkbench(slug, title || slug);
  }, [pendingChartOpen, openChartWorkbench, currentWorkspace, activeModule, closeExternalModules]);

  // 外部模块打开时主 ChatPanel 会卸载；先暂存 @ 引用，待回到对话后再写入，
  // 避免“点击调用但输入框没有任何内容”的竞态。
  const insertChatText = useCallback((value) => {
    const text = String(value || "").trim();
    if (!text) return;
    if (chatInputRef.current?.insertText) {
      chatInputRef.current.insertText(text);
      return;
    }
    pendingChatInsertRef.current.push(text);
  }, []);

  useEffect(() => {
    if (activeModule || !pendingChatInsertRef.current.length) return undefined;
    const timer = window.setTimeout(() => {
      const pending = pendingChatInsertRef.current.splice(0);
      if (!chatInputRef.current?.insertText) {
        pendingChatInsertRef.current.unshift(...pending);
        return;
      }
      pending.forEach((text) => chatInputRef.current.insertText(text));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [activeModule]);

  // 设置面板的“刷新模型”需要走一次供应商网络刷新；启动、定时轮询和切回标签页
  // 只读已缓存目录：POST /api/models/refresh 会重置共享 ModelRuntime 并等待网络
  // 往返（实测约 1 秒），既拖慢首屏，也会在会话进行中打断运行时预热。
  const refreshModelCatalog = useCallback(async () => {
    const data = await refreshModels();
    setModels(data.models || []);
    setDefaultModel(data.default || "");
    return data;
  }, []);

  const syncModelCatalog = useCallback(async () => {
    const data = await listModels();
    setModels(data.models || []);
    setDefaultModel(data.default || "");
    return data;
  }, []);

  useEffect(() => {
    currentThreadRef.current = threadId;
  }, [threadId]);

  // @ 按钮：把文件/文件夹作为结构化引用插入对话（只登记 token，不把 @路径 写进正文）
  const handleAtMention = useCallback((rel, isDir) => {
    const marker = isDir ? rel + "/" : rel;
    insertChatText(referenceMarker("file", marker));
  }, [insertChatText]);

  // 知识库 / Skills 的只读 Chat 转 Agent：关闭入口后把问题、引用和上下文
  // 交给主 ChatPanel，用户确认后再发送，避免检索入口隐式产生写入。
  const handlePromoteToAgent = useCallback((payload = {}) => {
    closeExternalModules();
    window.setTimeout(() => chatInputRef.current?.startAgentTask?.(payload), 120);
  }, [closeExternalModules]);

  // 新建会话：清空历史消息和当前文档。
  // 交互 2：所有 UI 入口统一零参数调用；历史实现直接把入口当 workspace 传，
  // React 点击事件被序列化成 cwd，抛出 "Converting circular structure to JSON"，
  // 而失败又被吞掉、界面照常切换，用户看到的是"清空了但没有新会话"。
  // 现在：只接受字符串工作区，连续点击去重，失败保留旧会话与草稿并给出可重试提示，
  // 成功后才提交 thread 与清空旧上下文。
  const handleNewSession = useCallback(async (workspaceArg, options = {}) => {
    const requested = typeof workspaceArg === "string" ? workspaceArg.trim() : "";
    const targetWorkspace = requested || currentWorkspaceRef.current || currentWorkspace;
    // 2026-12-27-003：普通新建会话（同工作区且非切工作区）清空前先确认未保存修改；读 ref 避免 useCallback 闭包过期。
    const isPlainNewSession = options?.keepDirty !== false && sameWorkspacePath(targetWorkspace, currentWorkspaceRef.current || currentWorkspace);
    const confirmedDirtyIds = new Set(isPlainNewSession ? (canvasTabsRef.current || []).filter((tab) => tab?.dirty).map((tab) => tab.id) : []);
    if (confirmedDirtyIds.size > 0) {
      if (!(await askConfirm("当前有未保存的修改，新建会话将清空画布并丢弃未保存修改。确定继续吗？"))) return null;
      if (newSessionInFlightRef.current) return null;
    }
    setTopbarMenuOpen(false); // 2026-12-15-006：新建/切会话时关闭工作区浮层，避免残留上一会话进度
    if (newSessionInFlightRef.current) return null;
    newSessionInFlightRef.current = true;
    // 新建会话会清空右侧预览：先记住当前会话打开了哪些文档，切回时可恢复。
    persistSessionDocs();
    // 导航代际（交互 8）：与工作区切换、选择历史共享同一条失效边界，
    // await 返回后若用户已经做了别的导航，这次结果必须丢弃。
    const generation = ++navGenerationRef.current;
    setCreatingSession(true);
    setNewSessionError(null);
    // 2026-11-25：快照进入新建流程时的标签。await 期间用户可能又开了文档/浏览器，
    // 那部分新标签不能跟着被清掉（只清理这次请求开始前就存在的无未保存修改标签）。
    const tabsAtStart = canvasTabsRef.current;
    const next = `thread-${globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)}`;
    let created = null;
    try {
      // 先让后端创建并固定 session/workspace，再切换前端 thread，避免 SSE 先创建一个错误 cwd 的空 Agent。
      const project = projects.find((item) => sameWorkspacePath(item.rootPath, targetWorkspace));
      // v0.13.7 Agent 继承：options.agentId 非空时随 /api/agent/new 落盘到会话 header。
      const inheritedAgentId = String(options?.agentId || "").trim();
      created = await createAgentThread(clientId, next, targetWorkspace || undefined, {
        projectId: project?.id || null,
        ...(inheritedAgentId ? { agentId: inheritedAgentId } : {}),
      });
    } catch (e) {
      newSessionInFlightRef.current = false;
      setCreatingSession(false);
      if (generation === navGenerationRef.current) {
        // 保留旧会话、标签与未发送输入，只提示失败原因并提供重试。
        setNewSessionError({ message: e?.message || "创建新会话失败", workspace: targetWorkspace || "" });
      }
      return null;
    }
    if (generation !== navGenerationRef.current) {
      newSessionInFlightRef.current = false;
      setCreatingSession(false);
      return null;
    }
    // 审查 P1-6：仅在新建成功且仍为最新导航后复位，早退/失败保留旧会话时不清空进度。
    setTaskProgress({ items: [], running: false, progress: null, changedCount: 0, artifactCount: 0 });
    // 新会话已经由当前 Chat 状态立即接管；历史列表刷新延后，避免工作区切换
    // 立刻触发一次全量 JSONL 扫描，阻塞刚完成的界面切换。
    window.setTimeout(() => refreshSessions(), 600);
    setThreadId(next);
    activeSessionKeyRef.current = next;
    localStorage.setItem("oaw_thread_id", next);
    setHistoryMessages(null);
    setHistoryThreadId(null);
    setSessionResumeError(null);
    setAgentReady(true);
    setHistoryWindow(null);
    setSessionResumeError(null);
    // 切会话时丢弃在途的文件打开请求与已打开标签，避免旧结果写入新会话预览。
    docRequestSeqRef.current += 1;
    if (docAbortRef.current) { try { docAbortRef.current.abort(); } catch {} docAbortRef.current = null; }
    clearDocumentTabs();
    // 交互 5：目录归根必须与列表同一次导航——清掉旧子目录项并读根列表，
    // 否则根目录下仍显示旧子目录内容，点开会按新的根路径解释。
    currentDirRef.current = "";
    setCurrentDir("");
    setFiles([]);
    void refreshFiles("");
    setCurrentSessionId(created?.sessionId || null);
    setMapContexts((prev) => ({ ...prev, [next]: null }));
    if (isPlainNewSession) {
      // 普通新建会话：清空画布全部旧标签并收起（含文件抽屉与草稿缓存），刷新也不恢复旧标签。
      // 仅保留 await 期间未经确认新产生的 dirty 标签，绝不静默丢弃新建窗口内的新修改。
      const keepTabs = (canvasTabsRef.current || []).filter((tab) => tab?.dirty && !confirmedDirtyIds.has(tab.id));
      docRestoreSeqRef.current += 1;
      pendingDocRestoreRef.current = [];
      docRestoringRef.current = false;
      if (keepTabs.length === 0) {
        draftMapRef.current.clear();
        editorStatesMapRef.current.clear();
        setDraftDirtyKeys({});
      } else {
        const keepDocIds = new Set(keepTabs.filter((tab) => tab.kind === "doc").map((tab) => tab.docId));
        const keepKeys = new Set((tabsRef.current || []).filter((item) => keepDocIds.has(item.id || item.name)).map((item) => docKeyOfTab(item)));
        for (const key of Array.from(draftMapRef.current.keys())) {
          if (!keepKeys.has(key)) { draftMapRef.current.delete(key); editorStatesMapRef.current.delete(key); }
        }
        setDraftDirtyKeys((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => keepKeys.has(key))));
        setTabs((tabsRef.current || []).filter((item) => keepDocIds.has(item.id || item.name)));
      }
      setCanvasTabs(keepTabs);
      setCanvasActiveId(keepTabs[keepTabs.length - 1]?.id || "");
      setCanvasCollapsed(keepTabs.length === 0);
      setCanvasSideOpen(false);
      setCanvasMaximized(false);
      setBrowserFullscreen(false);
      setCanvasPersistTick((value) => value + 1);
    } else {
      // 切换工作区（keepDirty: false）等非普通新建路径：保留原快照过滤，交由新工作区恢复与开始页注入接管。
      const keepDirty = options?.keepDirty !== false;
      const removable = new Set(tabsAtStart.filter((tab) => !(keepDirty && tab?.dirty)));
      const latestTabs = canvasTabsRef.current || [];
      const nextTabs = latestTabs.filter((tab) => !removable.has(tab));
      setCanvasTabs(nextTabs);
      setCanvasActiveId((prev) => (nextTabs.some((tab) => tab.id === prev) ? prev : (nextTabs[nextTabs.length - 1]?.id || "")));
      setCanvasCollapsed(nextTabs.length === 0);
      setCanvasMaximized(false);
      setBrowserFullscreen(false);
    }
    // 浏览器未读徽标与「手关后抑制自动打开」都是上一会话的状态，不带到新会话。
    setBrowserActivityPing(0);
    browserAutoOpenBlockedRef.current = false;
    lastSessionIdRef.current = created?.sessionId || null;
    newSessionInFlightRef.current = false;
    setCreatingSession(false);
    return created;
    // 不把 refreshFiles / refreshSessions 列入依赖：它们在下方才声明，依赖数组在
    // 渲染期求值会命中 TDZ；两者都是依赖稳定的 useCallback，闭包捕获始终有效。
  }, [clientId, currentWorkspace, projects, persistSessionDocs]);

  const setScopeStatus = useCallback((scope, status) => {
    setLoadStatus((prev) => (prev[scope] === status ? prev : { ...prev, [scope]: status }));
  }, []);

  const setScopeError = useCallback((scope, error) => {
    const message = error ? (error.message || "网络请求失败") : "";
    setLoadErrors((prev) => {
      if (!message) return prev[scope] ? { ...prev, [scope]: "" } : prev;
      return prev[scope] === message ? prev : { ...prev, [scope]: message };
    });
  }, []);

  const refreshFiles = useCallback(async (dir) => {
    const requestedDir = typeof dir === "string" ? dir : currentDirRef.current;
    const requestedWorkspace = currentWorkspaceRef.current;

    // 已有在途请求：只记下最新目录，等当前请求结束后补一次。
    if (filesRefreshRef.current) {
      filesPendingDirRef.current = requestedDir;
      return filesRefreshRef.current;
    }

    const requestSeq = ++filesRequestSeqRef.current;
    setScopeStatus("files", "loading");

    const attempt = async () => {
      try {
        return { ok: true, result: await listFiles(requestedDir, requestedWorkspace) };
      } catch (error) {
        return { ok: false, error };
      }
    };
    const isStale = () => requestSeq !== filesRequestSeqRef.current
      || requestedDir !== currentDirRef.current
      || !sameWorkspacePath(requestedWorkspace, currentWorkspaceRef.current);

    let settledForCurrentScope = false;
    const run = async () => {
      let outcome = await attempt();
      // 瞬时错误先重试一次；只对“重试后仍失败”的持续错误提示。
      if (!outcome.ok && isTransientFilesError(outcome.error) && !isStale()) {
        await wait(400);
        if (isStale()) return;
        outcome = await attempt();
      }
      if (isStale()) return;
      settledForCurrentScope = true;

      if (!outcome.ok) {
        const error = outcome.error;
        // 当前目录被删除/改名：回到工作区根目录，避免一直停留在不存在的目录。
        if (isNotFoundFilesError(error) && requestedDir) {
          filesFailureStreakRef.current = 0;
          currentDirRef.current = "";
          setCurrentDir("");
          setScopeStatus("files", "loading");
          setScopeError("files", null);
          filesPendingDirRef.current = "";
          return;
        }
        filesFailureStreakRef.current += 1;
        setScopeStatus("files", "error");
        // 第一次瞬时失败保留旧列表、不弹横幅；连续失败才提示。
        if (filesFailureStreakRef.current >= 2) setScopeError("files", error);
        return;
      }

      const result = outcome.result;
      // 服务端回显的来源与页面不一致：判定为身份错位，阻止把它当当前目录展示。
      if (result.workspace && requestedWorkspace && !sameWorkspacePath(result.workspace, requestedWorkspace)) {
        filesFailureStreakRef.current += 1;
        setScopeStatus("files", "error");
        if (filesFailureStreakRef.current >= 2) {
          setScopeError("files", new Error(`文件列表来源与当前工作区不一致（${result.workspace}）`));
        }
        return;
      }
      filesFailureStreakRef.current = 0;
      setFiles(result.files || []);
      setScopeStatus("files", "ready");
      setScopeError("files", null);
    };

    let promise;
    promise = run().finally(() => {
      if (filesRefreshRef.current === promise) filesRefreshRef.current = null;
      const pendingDir = filesPendingDirRef.current;
      filesPendingDirRef.current = null;
      // 同一目录且工作区未变不重复补拉；若本次结果因 stale（含启动期 currentWorkspace 恢复完成）被丢弃则必须补拉最新工作区
      if (!settledForCurrentScope) {
        window.setTimeout(() => { void refreshFiles(typeof pendingDir === "string" ? pendingDir : undefined); }, 0);
      } else if (pendingDir !== null && pendingDir !== requestedDir) {
        void refreshFiles(pendingDir);
      }
    });
    filesRefreshRef.current = promise;
    return promise;
  }, [setScopeError, setScopeStatus]);

  // 同步工作区 ref：文件请求由回调发起，若只依赖闭包里的 currentWorkspace，
  // 工作区刚切换时仍可能用旧值（交互 8 的失效边界之一）。
  useEffect(() => { currentWorkspaceRef.current = currentWorkspace; }, [currentWorkspace]);
  // 同理同步文件列表：切换失败要能恢复原列表，但不能让回调依赖 files 频繁重建。
  useEffect(() => { filesRef.current = files; }, [files]);

  const refreshSessions = useCallback(async () => {
    // 多任务并行时多个 Run 事件可能挨着到达：请求在飞又收到新事件时，
    // 结束后必须再刷一次，否则单飞复用了包含旧 runStatus 的快照
    // （2026-11-03-001 P0-3：会话栏动画“跟不上节奏”的一半根因）。
    if (sessionsRefreshRef.current) {
      sessionsRefreshPendingRef.current = true;
      return sessionsRefreshRequeuedPromiseRef.current || sessionsRefreshRef.current;
    }
    const request = listSessions()
      .then(async (data) => {
        const next = data.sessions || [];
        setSessions(next);
        setScopeStatus("sessions", "ready");
        setScopeError("sessions", null);
        return next;
      })
      .catch((error) => {
        // 保留上一次可用会话列表，不用空数组冒充“没有会话”。
        setScopeStatus("sessions", "error");
        setScopeError("sessions", error);
        return null;
      });
    sessionsRefreshRef.current = request;
    try {
      const result = await request;
      // 在飞期间又收到 Run 事件：立即补一次刷新，保证新任务的状态能落到列表里。
      if (sessionsRefreshPendingRef.current) {
        sessionsRefreshPendingRef.current = false;
        const requeued = refreshSessions();
        sessionsRefreshRequeuedPromiseRef.current = requeued;
        try { return await requeued; } finally { sessionsRefreshRequeuedPromiseRef.current = null; }
      }
      return result;
    }
    finally {
      if (sessionsRefreshRef.current === request) sessionsRefreshRef.current = null;
      sessionsRefreshPendingRef.current = false;
    }
  }, [setScopeError, setScopeStatus]);

  // 命令面板选择地图项目：先绑定当前会话，再打开地图模块；否则 onMap() 只会打开
  // 当前会话原来的项目，用户看到的是“选了金东却还是浙江省图”。
  const openMapProject = useCallback((project) => {
    const name = String(project || "").trim();
    if (!name) {
      openExternalModule("map");
      return;
    }
    setMapContexts((prev) => ({
      ...prev,
      [threadId]: mergeMapContext(prev[threadId], { mapProject: name }),
    }));
    if (currentSessionId) {
      updateSessionMapContext(currentSessionId, name, null)
        .then(() => refreshSessions())
        .catch(() => { /* 本地上下文已生效，持久化失败不阻断打开 */ });
    }
    openExternalModule("map");
  }, [threadId, currentSessionId, refreshSessions, openExternalModule]);

  // 根级事件订阅：当前对话继续使用原有 thread SSE，App 额外监听所有 thread 的重要状态，
  // 让切换后的后台任务仍能刷新历史和未读提示。
  useEffect(() => {
    let source;
    let reconnectTimer = null;
    let retryDelay = 800;
    let cancelled = false;
    let leaderActive = false;
    let slot = null;
    // 全局事件流由跨标签页 leader 持有；follower 通过 BroadcastChannel 接收。
    // 不支持 BroadcastChannel 的环境会退化为每个标签页各自连接（原行为）。
    const cursorKey = "oaw_event_cursor";
    const flushEventBatch = () => {
      eventBatchTimerRef.current = null;
      const pending = eventBatchRef.current;
      eventBatchRef.current = { updates: 0, artifacts: 0 };
      if (pending.updates) setEventVersion((value) => value + pending.updates);
      if (pending.artifacts) setArtifactVersion((value) => value + pending.artifacts);
    };
    const scheduleEventBatch = (artifact = false) => {
      eventBatchRef.current.updates += 1;
      if (artifact) eventBatchRef.current.artifacts += 1;
      if (!eventBatchTimerRef.current) eventBatchTimerRef.current = window.setTimeout(flushEventBatch, 100);
    };
    const scheduleReconnect = () => {
      if (cancelled || !leaderActive || reconnectTimer) return;
      try { source?.close(); } catch {}
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (leaderActive) connect();
      }, retryDelay);
      retryDelay = Math.min(5000, retryDelay * 2);
    };
    // 事件处理与连接解耦：leader 收到 SSE 后本地处理并广播；follower 直接处理广播。
    const handlePayload = (payload) => {
      try {
        const event = payload?.event || payload;
        const seq = Number(event?.seq || 0);
        if (!seq || seq <= eventCursorRef.current) return;
        eventCursorRef.current = seq;
        localStorage.setItem(cursorKey, String(seq));
        // 创作画布：全局流是唯一刷新入口（ChatPanel 不再转发 canvas_changed）。
        // 按 slug 累积 changedPaths，画布组件只增量拉变化的板。
        if (event.type === "canvas_changed") {
          const data = event.data || {};
          const sameWorkspace = !data.workspace || data.workspace === currentWorkspaceRef.current;
          if (data.slug && sameWorkspace) {
            const pending = canvasRefreshPendingRef.current;
            const old = pending.get(data.slug) || {};
            pending.set(data.slug, {
              rev: Number(data.revision) || (Number(old.rev) || 0) + 1,
              scope: String(data.scope || "board"),
              boardPath: String(data.boardPath || ""),
              changedPaths: [...new Set([
                ...(Array.isArray(old.changedPaths) ? old.changedPaths : []),
                ...(Array.isArray(data.changedPaths) ? data.changedPaths.map(String) : []),
              ])],
              action: String(data.action || ""),
              at: new Date().toISOString(),
            });
            if (!canvasRefreshTimerRef.current) {
              canvasRefreshTimerRef.current = window.setTimeout(() => {
                canvasRefreshTimerRef.current = null;
                const batch = new Map(pending);
                pending.clear();
                setCanvasRefresh((prev) => {
                  const next = { ...prev };
                  for (const [slug, info] of batch) {
                    const before = next[slug] || {};
                    next[slug] = {
                      ...info,
                      changedPaths: [...new Set([
                        ...(Array.isArray(before.changedPaths) ? before.changedPaths : []),
                        ...(info.changedPaths || []),
                      ])],
                    };
                  }
                  return next;
                });
              }, 150);
            }
            // 2026-11-11-009：canvas_changed 只负责内容刷新，不再触碰 canvasActivity——
            // 工具执行中写盘必发此事件，旧逻辑在这里把 active 置 false，
            // “Agent 正在编辑”标识存活不到 1 秒（实测 22 次采样全程扑空）。
          }
        }
        // 图表工作台：全局流是唯一刷新入口；按 slug 合并、200ms 去抖后批量下发。
        if (event.type === "chart_changed") {
          const data = event.data || {};
          const sameWorkspace = !data.workspace || data.workspace === currentWorkspaceRef.current;
          if (data.slug && sameWorkspace) {
            const pending = chartRefreshPendingRef.current;
            const old = pending.get(data.slug) || {};
            pending.set(data.slug, {
              rev: Number(data.revision) || (Number(old.rev) || 0) + 1,
              action: String(data.action || ""),
              chartId: String(data.chartId || old.chartId || ""),
              datasetId: String(data.datasetId || old.datasetId || ""),
              boardId: String(data.boardId || old.boardId || ""),
              at: new Date().toISOString(),
            });
            if (!chartRefreshTimerRef.current) {
              chartRefreshTimerRef.current = window.setTimeout(() => {
                chartRefreshTimerRef.current = null;
                const batch = new Map(chartRefreshPendingRef.current);
                chartRefreshPendingRef.current.clear();
                setChartRefresh((prev) => ({ ...prev, ...Object.fromEntries(batch) }));
              }, 200);
            }
          }
        }
        // 运行开关热更（2026-11-19-002）：其他标签页/设置页保存后，服务端广播全量生效快照。
        // 整体替换快照 + 重挂换肤/特效 DOM 标记；重渲染由 subscribeRuntimeFlags 订阅驱动。
        if (event.type === "runtime_flags_changed" && event.data?.flags && typeof event.data.flags === "object") {
          applyRuntimeFlagsSnapshot(event.data.flags);
          const flagRoot = document.documentElement;
          if (flag("qoderStyle")) flagRoot.setAttribute("data-oaw-style", "qoder");
          else flagRoot.removeAttribute("data-oaw-style");
          try { localStorage.setItem("oaw_qoder_style", flag("qoderStyle") ? "1" : "0"); } catch {}
          if (flag("visualEffectsOff")) flagRoot.setAttribute("data-visual-effects", "off");
          else flagRoot.removeAttribute("data-visual-effects");
        }
        // canvas_* 工具活动跟踪（2026-11-11-009）：全局流单一事实源。
        // thread 流随会话切换开合，tool_end 会丢，导致“编辑中”标识卡死；
        // 全局流常驻且信封自带 threadId，服务端终态围栏（runs.mjs recordRunEvent）
        // 已拦截 Run 收尾后的迟到 tool_start，不会复活已结束的标识。
        // 图表活动统一入口（2026-12-07，对抗审查 P1-1）：tool_end 没有 input，
        // 必须按 toolCallId 取回 start 时的 slug；子代理的 subagent_tool 也走这里。
        const applyChartActivity = (type, payload, threadIdHint) => {
          const active = type === "tool_start";
          const source = payload || {};
          const callId = String(source.toolCallId || "");
          const rememberedEntry = callId ? chartToolCallsRef.current.get(callId) : null;
          const remembered = String(rememberedEntry?.slug || "");
          const target = chartActivityTarget(source, { active, callSlug: remembered });
          if (callId) {
            if (active && target.slug) chartToolCallsRef.current.set(callId, { slug: target.slug, threadId: String(threadIdHint || "") });
            else if (!active) chartToolCallsRef.current.delete(callId);
          }
          const tid = String(threadIdHint || "");
          const clearKey = target.slug ? `slug:${target.slug}` : `thread:${tid || "current"}`;
          // 2026-12-15-004 B10：按线程隔离清理定时器（存 { timer, threadId }），
          // 其他线程 run_finished 不得清掉本线程活动条目的清除定时器。
          const existingEntry = chartActivityClearRef.current.get(clearKey);
          if (existingEntry) {
            clearTimeout(existingEntry.timer ?? existingEntry);
            chartActivityClearRef.current.delete(clearKey);
          }
          const commit = (nextActive) => {
            if (target.slug) {
              setChartActivity((prev) => ({
                ...prev,
                [target.slug]: {
                  active: nextActive,
                  tool: String(target.tool || ""),
                  chartId: String(target.chartId || prev[target.slug]?.chartId || ""),
                  threadId: tid || String(prev[target.slug]?.threadId || ""),
                },
              }));
            } else {
              setChartActivityAll((prev) => ({
                ...prev,
                [tid || "current"]: { active: nextActive, tool: String(target.tool || "") },
              }));
            }
          };
          if (active) {
            commit(true);
            return;
          }
          // 至少保留 800ms，避免快速写入的 start/end 被 React 批量成一帧、用户完全看不到。
          const timer = window.setTimeout(() => {
            if (chartActivityClearRef.current.get(clearKey)?.timer === timer) {
              chartActivityClearRef.current.delete(clearKey);
            }
            commit(false);
          }, 800);
          chartActivityClearRef.current.set(clearKey, { timer, threadId: tid });
        };
        if (event.type === "subagent_tool") {
          const data = event.data || {};
          if (CHART_TOOL_RE.test(String(data.toolName || ""))) {
            applyChartActivity(
              String(data.status || "") === "start" ? "tool_start" : "tool_end",
              { ...data, name: data.toolName },
              event.threadId,
            );
          }
        }
        if (event.type === "tool_start" || event.type === "tool_end") {
          const data = event.data || {};
          if (String(data.name || "").startsWith("canvas_")) {
            const meta = canvasToolMeta(data);
            if (meta.slug) {
              const active = event.type === "tool_start";
              setCanvasActivity((prev) => ({
                ...prev,
                [meta.slug]: {
                  active,
                  boardPath: String(meta.boardPath || (active ? "" : prev[meta.slug]?.boardPath || "")),
                  action: String(meta.action || ""),
                  threadId: String(event.threadId || prev[meta.slug]?.threadId || ""),
                },
              }));
            }
          } else if (CHART_TOOL_RE.test(String(data.name || ""))) {
            applyChartActivity(event.type, data, event.threadId);
          } else if (MAP_WRITE_TOOLS.has(String(data.name || ""))) {
            // 地图写类工具活动（2026-11-11-012）：project 取入参，缺省回退会话绑定项目。
            let input = data.input;
            if (typeof input === "string") { try { input = JSON.parse(input); } catch { input = null; } }
            const project = String(input?.project || mapContextsRef.current[String(event.threadId || "")]?.mapProject || "当前地图项目");
            const active = event.type === "tool_start";
            setMapActivity((prev) => ({
              ...prev,
              [project]: {
                active,
                tool: String(data.name || ""),
                threadId: String(event.threadId || prev[project]?.threadId || ""),
              },
            }));
          }
        }
        // Run 终态权威收口（2026-11-11-009）：凡该 thread 的画布活动一律落定，
        // 不再依赖逐个 tool_end；run_recovered 视为服务重启后的终态（原 Run 已收口）。
        // 2026-11-11-012：地图写类工具活动同款收口。
        if (["run_finished", "agent_error", "run_recovered"].includes(event.type)) {
          const finishedThreadId = String(event.threadId || "");
          if (finishedThreadId) {
            setCanvasActivity((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const [slug, info] of Object.entries(prev)) {
                if (info?.active && (!info.threadId || info.threadId === finishedThreadId)) {
                  next[slug] = { ...info, active: false };
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
            setMapActivity((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const [project, info] of Object.entries(prev)) {
                if (info?.active && (!info.threadId || info.threadId === finishedThreadId)) {
                  next[project] = { ...info, active: false };
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
            // 图表工作台活动同款收口（2026-12-07-006 §4.2）。
            setChartActivity((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const [slug, info] of Object.entries(prev)) {
                if (info?.active && (!info.threadId || info.threadId === finishedThreadId)) {
                  next[slug] = { ...info, active: false };
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
            setChartActivityAll((prev) => {
              const current = prev[finishedThreadId];
              return current?.active ? { ...prev, [finishedThreadId]: { ...current, active: false } } : prev;
            });
            // 清掉该 thread 未收尾的 toolCallId→slug 映射，避免长会话内存累积。
            for (const [callId, entry] of chartToolCallsRef.current) {
              if (!entry?.threadId || entry.threadId === finishedThreadId) chartToolCallsRef.current.delete(callId);
            }
            // 2026-12-15-004 B10：只清理属于本线程的图表活动清除定时器（并行会话互不影响）。
            for (const [clearKey, entry] of chartActivityClearRef.current) {
              if (entry?.threadId === finishedThreadId) {
                clearTimeout(entry.timer);
                chartActivityClearRef.current.delete(clearKey);
              }
            }
          }
        }
        if (event.type === "canvas_created") {
          const data = event.data || {};
          const sameWorkspace = !data.workspace || data.workspace === currentWorkspaceRef.current;
          // 只对当前会话自动开标签；UI 新建走组件 onCreated，不依赖事件。
          const sameThread = Boolean(event.threadId) && event.threadId === currentThreadRef.current;
          if (data.slug && sameWorkspace && sameThread) {
            setPendingCanvasOpen({ slug: data.slug, title: data.title || "", workspace: data.workspace || currentWorkspaceRef.current });
          }
        }
        if (event.type === "canvas_exported") {
          setArtifactVersion((value) => value + 1);
        }
        // 图表工作台（2026-11-19-001）：与画布同款——当前会话 agent 新建图表时自动开标签；
        // 导出产物进产物台账（artifactVersion 递增）。经 pending 状态消化，避免事件回调闭包过期。
        if (event.type === "chart_created") {
          const data = event.data || {};
          const sameWorkspace = !data.workspace || data.workspace === currentWorkspaceRef.current;
          const sameThread = Boolean(event.threadId) && event.threadId === currentThreadRef.current;
          if (data.slug && sameWorkspace && sameThread && flag("chartWorkbench")) {
            setPendingChartOpen({ slug: data.slug, title: data.title || "", workspace: data.workspace || currentWorkspaceRef.current });
          }
        }
        if (event.type === "chart_exported") {
          setArtifactVersion((value) => value + 1);
        }
        const isCurrentThread = !event.threadId || event.threadId === currentThreadRef.current;
        // 产物面板刷新面（2026-11-20 调研方案 P1.3）：stagedVisible 默认开，运行中 staged 投影
        // 由 artifact_staged 驱动；补 artifact_materialized（提问预览物化，运行中会出现）。
        // artifact_created 不存在（事件事实源=服务端注册表）；artifacts_validated 是收尾事件（防抖合并后增量≈0）。
        scheduleEventBatch(isCurrentThread && ["run_finished", "file_changed", "artifact_published", "artifact_materialized", ...(flag("stagedVisible") ? ["artifact_staged"] : [])].includes(event.type));
        const thread = event.threadId || "";
        const noticeKey = `${thread}:${event.runId || "event"}:${event.type}`;
        if (thread && thread !== currentThreadRef.current && GLOBAL_EVENT_NOTICES.has(event.type) && !eventNoticeKeysRef.current.has(noticeKey)) {
          eventNoticeKeysRef.current.add(noticeKey);
          setUnreadByThread((prev) => ({ ...prev, [thread]: (prev[thread] || 0) + 1 }));
        }
        // 会话栏/项目卡的运行动画必须跟着 Run 状态走（2026-11-03-001 P0-3）：
        // 此前只在 run_finished 等结束事件刷新，2–3 个任务并行时“刚开始”的
        // 会话一直显示旧状态（绿色完成点），用户反馈“动画跟不上节奏”。
        if (["run_started", "run_admitted", "agent_started", "agent_queued", "run_finished", "run_recovered", "run_cancel_requested", "agent_error"].includes(event.type)) {
          // 新一轮开始前恢复"浏览器侧栏可自动展开"：用户上一轮手动关掉的状态不跨轮传递。
          if (event.type === "run_finished") browserAutoOpenBlockedRef.current = false;
          // 后台 Run 结束后历史缓存必须失效：否则切回该会话会先显示上一轮旧消息。
          if (event.type === "run_finished") {
            const finishedSessionId = String(event.sessionId || event.data?.sessionId || "");
            if (finishedSessionId) sessionHistoryCacheRef.current.delete(finishedSessionId);
            else sessionHistoryCacheRef.current.clear();
          }
          if (!eventRefreshTimerRef.current) {
            eventRefreshTimerRef.current = window.setTimeout(() => {
              eventRefreshTimerRef.current = null;
              if (document.visibilityState === "visible") refreshSessions();
            }, 180);
          }
        }
      } catch {}
    };
    let connecting = false;
    const connect = async () => {
      // 2026-12-10（审计 SSE-P0-2）：connect 内有 await；重连定时器与租约
      // 晋升可能重入，旧实现会同时建出两条 EventSource（僵尸流泄漏连接槽）。
      if (cancelled || !leaderActive || connecting) return;
      connecting = true;
      try {
      if (!slot) slot = acquireStream("agent-events", { essential: true, priority: 2, label: "全局事件流" });
      let cursor = eventCursorRef.current;
      if (!localStorage.getItem(cursorKey)) {
        try {
          const state = await fetch(`/api/agent/events/state?client=${encodeURIComponent(clientId)}`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
          if (Number.isFinite(Number(state.latest))) cursor = Number(state.latest);
          eventCursorRef.current = cursor;
          localStorage.setItem(cursorKey, String(cursor));
        } catch {}
      }
      if (cancelled || !leaderActive) return;
      source = new EventSource(`/api/agent/events?client=${encodeURIComponent(clientId)}&tab=${encodeURIComponent(getTabId())}&after=${encodeURIComponent(cursor)}`);
      slot?.attach(() => source?.close());
      source.onopen = () => { retryDelay = 800; };
      source.onmessage = (message) => {
        try {
          const payload = JSON.parse(message.data || "{}");
          handlePayload(payload);
          lease.publish(payload);
        } catch {}
      };
      // 服务端在回放结束后会下发具名 open 事件（cursor/latest/earliest/truncated）。
      // 它与 EventSource 传输层的 open 事件同名：传输层事件没有 data，这里按 data 区分。
      source.addEventListener("open", (message) => {
        if (cancelled) return;
        const raw = message?.data;
        if (!raw) return;
        try {
          const payload = JSON.parse(raw);
          if (!payload?.truncated) return;
          // 回放窗口与本地游标已不连续（服务端只能返回最近 N 条）：把本地游标
          // 对齐服务端最新，并立即做一次全量刷新，而不是静默漏掉中间事件。
          const latest = Number(payload.latest || 0);
          if (latest > eventCursorRef.current) {
            eventCursorRef.current = latest;
            localStorage.setItem(cursorKey, String(latest));
          }
          scheduleEventBatch(true);
          if (document.visibilityState === "visible") window.setTimeout(() => refreshSessions(), 180);
        } catch {}
      });
      source.onerror = scheduleReconnect;
      } finally {
        connecting = false;
      }
    };
    let lease = null;
    const startLeaderStream = () => {
      if (leaderActive || cancelled) return;
      leaderActive = true;
      void connect();
    };
    const stopLeaderStream = () => {
      leaderActive = false;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      try { source?.close(); } catch {}
      source = null;
      slot?.release();
      slot = null;
    };
    lease = createGlobalEventsLease({
      onStart: startLeaderStream,
      onStop: stopLeaderStream,
      onEvent: handlePayload,
    });
    return () => {
      cancelled = true;
      lease?.stop();
      leaderActive = false;
      source?.close();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (eventBatchTimerRef.current) {
        clearTimeout(eventBatchTimerRef.current);
        eventBatchTimerRef.current = null;
      }
      eventBatchRef.current = { updates: 0, artifacts: 0 };
      if (eventRefreshTimerRef.current) {
        clearTimeout(eventRefreshTimerRef.current);
        eventRefreshTimerRef.current = null;
      }
      if (canvasRefreshTimerRef.current) {
        clearTimeout(canvasRefreshTimerRef.current);
        canvasRefreshTimerRef.current = null;
      }
      canvasRefreshPendingRef.current.clear();
      // 2026-12-15-004 B10：effect 卸载/清理时补齐图表刷新与活动清除定时器，避免泄漏到已卸载组件。
      if (chartRefreshTimerRef.current) {
        clearTimeout(chartRefreshTimerRef.current);
        chartRefreshTimerRef.current = null;
      }
      chartRefreshPendingRef.current.clear();
      for (const entry of chartActivityClearRef.current.values()) {
        clearTimeout(entry?.timer ?? entry);
      }
      chartActivityClearRef.current.clear();
      slot?.release();
    };
  }, [clientId, refreshSessions]);

  const refreshProjects = useCallback(async () => {
    if (projectsRefreshRef.current) return projectsRefreshRef.current;
    setScopeStatus("projects", "loading");
    const request = listProjects()
      .then((data) => {
        const next = data.projects || [];
        setProjects(next);
        setScopeStatus("projects", "ready");
        setScopeError("projects", null);
        return next;
      })
      .catch((error) => {
        // 保留上一次可用项目列表，不把失败表现成“没有项目”。
        setScopeStatus("projects", "error");
        setScopeError("projects", error);
        return null;
      });
    projectsRefreshRef.current = request;
    try { return await request; }
    finally {
      if (projectsRefreshRef.current === request) projectsRefreshRef.current = null;
    }
  }, [setScopeError, setScopeStatus]);

  const refreshWorkspaces = useCallback(async () => {
    setScopeStatus("workspaces", "loading");
    try {
      const data = await listWorkspaces();
      const list = data.workspaces || [];
      setWorkspaces(list);
      setScopeStatus("workspaces", "ready");
      setScopeError("workspaces", null);
      const savedWorkspace = loadUIState()?.workspace;
      const restored = list.find((item) => sameWorkspacePath(item.path, savedWorkspace));
      const nextWorkspace = restored?.path || list[0]?.path || "";
      if (nextWorkspace) {
        // 2026-12-15-004 B6/B11：仅当工作区真正变化时才重置画布启动标记（同路径刷新不锁死 canvasBooted），
        // 并同步 currentWorkspaceRef，避免紧接着的文件请求仍带旧工作区路径。
        if (!sameWorkspacePath(nextWorkspace, currentWorkspaceRef.current)) {
          currentWorkspaceRef.current = nextWorkspace;
          setCanvasBooted(false);
          canvasRestoreRef.current = "";
        }
        setCurrentWorkspace(nextWorkspace);
      }
      return list;
    } catch (error) {
      // 保留上一次可用工作区，避免界面卡在“等待工作区列表就绪”。
      setScopeStatus("workspaces", "error");
      setScopeError("workspaces", error);
      return null;
    }
  }, [setScopeError, setScopeStatus]);

  const retryStartupLoads = useCallback(() => {
    const failed = Object.keys(loadErrors).filter((scope) => loadErrors[scope]);
    if (!failed.length || failed.includes("files")) refreshFiles();
    if (!failed.length || failed.includes("sessions")) refreshSessions();
    if (!failed.length || failed.includes("projects")) refreshProjects();
    if (!failed.length || failed.includes("workspaces")) refreshWorkspaces();
  }, [loadErrors, refreshFiles, refreshSessions, refreshProjects, refreshWorkspaces]);

  // 地图会话恢复：会话列表带回 header.mapProject/mapView；当前线程尚未绑定项目时回填。
  useEffect(() => {
    if (!Array.isArray(sessions) || !sessions.length) return;
    const matched = sessions.find((item) => (item.threadId || item.id) === threadId || item.id === currentSessionId);
    if (!matched || (!matched.mapProject && !matched.mapView)) return;
    setMapContexts((prev) => {
      const existing = prev[threadId];
      if (existing?.mapProject) return prev;
      return {
        ...prev,
        [threadId]: mergeMapContext(existing || {}, {
          mapProject: matched.mapProject || "",
          ...(matched.mapView || {}),
        }),
      };
    });
  }, [sessions, threadId, currentSessionId]);

  // 地图会话持久化：项目/视口变化 1.5s 后写入 session header；内容相同跳过。
  useEffect(() => {
    if (!currentSessionId || !currentMapContext) return undefined;
    const mapProject = String(currentMapContext.mapProject || "");
    const mapView = normalizeMapView(currentMapContext);
    if (!mapProject && !Object.keys(mapView).length) return undefined;
    const serialized = JSON.stringify({ mapProject, mapView });
    if (mapPersistRef.current.last === serialized) return undefined;
    const timer = window.setTimeout(() => {
      updateSessionMapContext(currentSessionId, mapProject, mapView)
        .then(() => { mapPersistRef.current.last = serialized; })
        .catch(() => {});
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [currentSessionId, currentMapContext]);

  // 预览标签跟随当前会话的地图项目：显式点击会话已在载入流程里打开/激活；
  // 这里只做兜底同步（不激活、不抢占）：payload 变化时更新，空画布时自动补建。
  useEffect(() => {
    const sessionKey = currentSessionId || threadId;
    if (!sessionKey) return;
    let preview = (canvasTabsRef.current || []).find((tab) => tab.kind === "mapPreview") || null;
    const boundProject = String(currentMapContext?.mapProject || "");
    // 2026-12-07（对抗审查 P2-12）：只读预览带 sessionId；切到另一个会话时
    // 不能继续拿旧会话的项目冒充当前会话，先移除，再按新会话决定是否补建。
    if (preview?.payload?.unbound && String(preview.payload.sessionId || "") !== sessionKey) {
      setCanvasTabs((prev) => prev.filter((tab) => tab.kind !== "mapPreview"));
      setCanvasActiveId((prev) => (prev === "view:mapPreview" ? "" : prev));
      preview = null;
    }
    // 2026-12-07-006 §4.3：未绑定会话也允许只读预览最近项目。
    // 手动打开的只读预览（payload.unbound）不因"未绑定"被清掉。
    // 2026-12-15-003（用户确认）：空画布不再自动兜底塞入未绑定地图预览标签——刷新后不再自发出现地图，
    // 只在 ① 点开已绑定地图项目的历史会话 ② 手动「+ → 地图预览」③ Agent 在当前会话新建/绑定地图项目 时建标签。
    if (!boundProject) {
      if (preview && !preview.payload?.unbound) {
        setCanvasTabs((prev) => prev.filter((tab) => tab.kind !== "mapPreview"));
        setCanvasActiveId((prev) => (prev === "view:mapPreview" ? "" : prev));
      }
      return;
    }
    const action = resolveMapPreviewAction({
      session: {
        id: sessionKey,
        mapProject: boundProject,
        mapView: currentMapContext
          ? {
            center: currentMapContext.center,
            zoom: currentMapContext.zoom,
            bounds: currentMapContext.bounds,
            regionName: currentMapContext.regionName,
            updatedAt: currentMapContext.updatedAt,
          }
          : null,
      },
      previewTab: preview,
      userInitiated: false,
    });
    if (action.type === "close") {
      setCanvasTabs((prev) => prev.filter((tab) => tab.kind !== "mapPreview"));
      setCanvasActiveId((prev) => (prev === "view:mapPreview" ? "" : prev));
      return;
    }
    // 2026-12-07（对抗审查 P1-3）：会话已绑定且预览项目相同 → 纯函数返回 none，
    // 这里必须单独把 unbound 标记清掉，否则会一直显示"只读预览（会话未绑定）"。
    if (action.type === "none" && preview?.payload?.unbound) {
      setCanvasTabs((prev) => prev.map((tab) => (tab.kind === "mapPreview"
        ? { ...tab, payload: { ...tab.payload, unbound: false } }
        : tab)));
      return;
    }
    if (action.type === "update") {
      setCanvasTabs((prev) => prev.map((tab) => (tab.kind === "mapPreview"
        ? { ...tab, payload: { ...tab.payload, ...action.payload, unbound: false } }
        : tab)));
      return;
    }
    if (action.type === "open" && canvasBooted && !preview && !(canvasTabsRef.current || []).length && activeModule !== "map") {
      // 同上：会话绑定兜底补建不展开右栏；必须等启动恢复完成后再补建。
      openCanvasView("mapPreview", { ...action.payload, unbound: false }, { silent: true });
    }
  }, [currentSessionId, threadId, currentMapContext, activeModule, conversationMode, latestMapProjectName, openCanvasView, canvasBooted]);

  useEffect(() => {
    refreshFiles();
    refreshSessions();
    refreshProjects();
    let modelTimer;
    const sessionTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") refreshSessions();
    }, 30000);
    const projectTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") refreshProjects();
    }, 60000);
    const syncModels = async () => {
      try {
        await syncModelCatalog();
      } catch {
        // 扫描失败时保留上一次列表，避免模型下拉框瞬间清空。
      }
    };
    syncModels();
    modelTimer = window.setInterval(syncModels, 60_000);
    const onVisibility = () => { if (document.visibilityState === "visible") syncModels(); };
    document.addEventListener("visibilitychange", onVisibility);
    refreshWorkspaces();
    return () => {
      window.clearInterval(modelTimer);
      window.clearInterval(sessionTimer);
      window.clearInterval(projectTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshFiles, refreshSessions, refreshProjects, refreshWorkspaces, syncModelCatalog]);

  // 全局 Ctrl/Cmd+K 切换命令面板
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 切换工作区
  // 缺陷修复（2026-11-10）：会话/历史/预览标签的清空原来发生在服务端校验之前，
  // 切换失败（目录不存在/不可写/点了失效项目）会把聊天区历史一起清空，
  // 表现为"整个项目历史崩溃"。现在只在切换成功后清空，失败时保留原会话仅提示错误。
  const handleWorkspaceChange = useCallback(async (dir) => {
    setTopbarMenuOpen(false); // 2026-12-15-006：切工作区时关闭工作区浮层
    const requestedPath = String(dir || "").trim();
    if (!requestedPath || sameWorkspacePath(requestedPath, currentWorkspace)) return;
    const switchSeq = ++workspaceSwitchSeqRef.current;
    // 工作区切换同样推进统一导航代际：在途的新建/历史加载结果不得再写入。
    navGenerationRef.current += 1;
    // 记下失败时要恢复的原状态：切换未成功前不应让用户丢掉当前目录。
    const previousDir = currentDirRef.current;
    const previousFiles = filesRef.current;
    // 文件视图可以先清（失败时恢复），避免等待服务端时继续操作旧文件。
    currentDirRef.current = "";
    setCurrentDir("");
    setFiles([]);
    try {
      const r = await switchWorkspace(requestedPath);
      if (switchSeq !== workspaceSwitchSeqRef.current) return;
      // 审查 P1-6：仅在切换成功且仍为最新请求后复位，早退/失败保留旧会话时不清空进度。
      setTaskProgress({ items: [], running: false, progress: null, changedCount: 0, artifactCount: 0 });
      // 先同步 ref 再触发任何文件请求：refreshFiles 与 handleNewSession 都从
      // currentWorkspaceRef 取身份，晚一拍就会把新工作区的请求发到旧路径上。
      // 2026-12-15-004 B6：真实切换工作区时重置画布启动标记与恢复归属，等新工作区恢复完成后再落盘。
      if (!sameWorkspacePath(r.workspace, currentWorkspaceRef.current)) {
        setCanvasBooted(false);
        canvasRestoreRef.current = "";
      }
      currentWorkspaceRef.current = r.workspace;
      setCurrentWorkspace(r.workspace);
      // 切换成功后才丢弃旧工作区的会话视图与预览标签。
      docRequestSeqRef.current += 1;
      if (docAbortRef.current) { try { docAbortRef.current.abort(); } catch {} docAbortRef.current = null; }
      clearDocumentTabs();
      setHistoryMessages(null);
      setHistoryWindow(null);
      setCurrentSessionId(null);
      // 新工作区加入下拉列表（自定义路径切换后也能在下拉中看到）
      setWorkspaces((prev) => {
        if (prev.some((w) => w.path === r.workspace)) return prev;
        const name = String(r.workspace).split(/[\\/]/).filter(Boolean).pop() || r.workspace;
        return [...prev, { path: r.workspace, name }];
      });
      setFiles(r.files || []);
      // 工作区切换后异步刷新项目：让新打开的本地目录立即出现在项目栏，且不阻塞文件视图。
      void refreshProjects();
      // 工作区切换的开始页由下面的 pendingStartPageRef 统一注入（需要等标签恢复完成）；
      // 切工作区必须清掉旧工作区全部标签（含 dirty 的创作画布，它们属于旧工作区）。
      void handleNewSession(r.workspace, { keepDirty: false });
      // 2026-11-11-011：切到新工作区后打开「开始」页。标记交给画布恢复 effect 注入
      //（标签会被持久化状态覆盖，直接 open 会被冲掉）。
      pendingStartPageRef.current = true;
    } catch (e) {
      if (switchSeq === workspaceSwitchSeqRef.current) {
        // 切换失败保留原有效状态：恢复原目录与文件列表，会话/历史/预览标签不动，只提示失败原因。
        currentDirRef.current = previousDir;
        setCurrentDir(previousDir);
        setFiles(previousFiles);
        setWorkspaceSwitchError({ message: e?.message || "切换工作区失败", workspace: requestedPath });
      }
    }
  }, [currentWorkspace, handleNewSession, refreshFiles, refreshProjects]);

  const activeSessions = useMemo(
    () => sessions.filter((session) => !session.archived),
    [sessions],
  );
  // 左侧项目列表只显示未归档项目；归档项目的查看/恢复在设置「项目与记忆」。
  const activeProjects = useMemo(
    () => projects.filter((project) => project.status !== "已归档"),
    [projects],
  );
  const visibleSessions = currentWorkspace
    ? activeSessions.filter((session) => !session.cwd || sameWorkspacePath(session.cwd, currentWorkspace))
    : activeSessions;
  const recentMapSessions = visibleSessions.filter((session) => Boolean(session.mapProject)).slice(0, 3);
  // 启动加载失败提示：按分区列出，提供统一重试；失败期间保留上一次可用数据。
  const loadFailures = Object.entries(loadErrors).filter(([, message]) => Boolean(message));
  const loadFailureText = loadFailures.length
    ? `${loadFailures.map(([scope]) => LOAD_SCOPE_LABELS[scope] || scope).join("、")}读取失败，已保留上一次可用数据`
    : "";
  const loadRetrying = loadFailures.some(([scope]) => loadStatus[scope] === "loading");
  const handleProjectChange = useCallback((id) => {
    const project = projects.find((item) => item.id === id);
    if (project?.rootPath) handleWorkspaceChange(project.rootPath);
  }, [projects, handleWorkspaceChange]);

// 进入/返回子目录
  const handleDirChange = useCallback((dir) => {
    const nextDir = String(dir || "");
    currentDirRef.current = nextDir;
    setCurrentDir(nextDir);
    void refreshFiles(nextDir);
  }, [refreshFiles]);

  // 2026-12-15-003：options.silent === true 时只恢复文档标签与激活状态，不展开右栏（供启动恢复使用）；
  // 用户手动点选文件/会话仍保持非静默展开。
  const open = useCallback(async (name, thread = threadId, cwd = currentWorkspace, options = {}) => {
    const requestSeq = ++docRequestSeqRef.current;
    // 中止上一次未完成的打开请求：旧响应（可能来自另一个工作区的同名文件）不得写入新预览。
    docAbortRef.current?.abort();
    const controller = new AbortController();
    docAbortRef.current = controller;
    setDocLoading(true);
    // 容错：调用方可能只传了工作区（例如产物跨工作区打开），thread 缺失时回退到当前会话
    const effectiveThread = thread || threadId;
    const effectiveCwd = cwd || currentWorkspace;
    // 打开前先构造本地身份（workspaceId + relativePath），后续所有预览请求都用它。
    const localIdentity = makeFileIdentity({ workspaceId: effectiveCwd, cwd: effectiveCwd, relativePath: name });
    try {
      const urls = buildDocUrls(localIdentity);
      const params = new URLSearchParams({ client: clientId, thread: effectiveThread || "" });
      const response = await fetch(`${urls.open}&${params.toString()}`, { cache: "no-store", signal: controller.signal });
      const doc = await response.json();
      if (!response.ok || doc?.error) throw new Error(doc?.error || `加载失败 HTTP ${response.status}`);
      if (requestSeq !== docRequestSeqRef.current) return null;
      // 服务端返回的文件身份（含真实 version/hash）优先；前端核对一致后才使用，不一致则标记 failed。
      const identity = mergeFileIdentity(localIdentity, doc?.identity);
      const identityVerified = doc?.identity ? identityMatches(localIdentity, doc.identity) : true;
      const resolvedUrls = buildDocUrls(identity);
      // 预览地址一律由本地身份重建（带上 cwd + revision），不直接信任 doc.url。
      const previewUrl = doc.kind === "pdf" ? resolvedUrls.raw : doc.kind === "html" ? resolvedUrls.html : (doc.url || "");
      const id = fileIdentityKey(identity);
      const nextDoc = {
        ...doc,
        identity,
        id,
        url: previewUrl,
        previewRevision: identity.revision,
        identityVerified,
      };
      // 文件从“本轮产物”或 Agent 自动产出打开时，直接激活对应文档标签，
      // 避免用户还停留在产物列表而误以为文件没有打开。
      const docTab = createDocTab(id, name);
      setCanvasTabs((prev) => openCanvasTab(prev, docTab).tabs);
      setCanvasActiveId(docTab.id);
      if (options?.silent !== true) setCanvasCollapsed(false);
      // 单次 setTabs：按「工作区 + 相对路径」去重，不同工作区的同名文件是不同标签。
      setTabs((prev) => {
        const exists = prev.find((t) => (t.id || t.name) === id);
        if (exists) return prev.map((t) => ((t.id || t.name) === id ? { ...t, ...nextDoc, name } : t));
        return [...prev, { name, ...nextDoc }];
      });
      setActiveTab(id);
      setDocLoading(false);
      return id;
    } catch (e) {
      // 被更新请求取代：静默丢弃，不弹窗、不清 loading（由新请求负责）。
      if (e?.name === "AbortError") return null;
      const message = String(e?.message || "");
      // 文件被移动/删除，或文件列表还是切换工作区之前的旧数据时，不弹生硬的 "not found"，
      // 而是刷新列表并提示重新选择。
      if (/not found|enoent|http 404/i.test(message)) {
        try { await refreshFiles?.(); } catch {}
        notifyError(`文件不存在或已被移动：${name}\n已刷新文件列表，请重新选择。`);
      } else {
        notifyError("打开失败: " + message);
      }
      setDocLoading(false);
      return null;
    }
  }, [clientId, threadId, currentWorkspace]);
  openDocRef.current = open;

  // 重读已打开文档的最新正文（不抢焦点、不切换当前画布标签、不触发全局 open loading）
  const refreshSeqByKeyRef = useRef(new Map());
  const refreshDocument = useCallback(async (targetDoc, options = {}) => {
    if (!targetDoc?.name) return false;
    const docKey = docKeyOfTab(targetDoc);
    if (options.forceReload !== true) {
      const draftText = draftMapRef.current.get(docKey);
      if (draftText !== undefined && draftText !== (targetDoc.content || "")) {
        // 有未保存草稿时不覆盖，只亮「有更新 · 点击刷新」胶囊
        setExternalUpdates((prev) => (prev[docKey] ? prev : { ...prev, [docKey]: true }));
        return false;
      }
    }
    const seqMap = refreshSeqByKeyRef.current;
    const reqSeq = (seqMap.get(docKey) || 0) + 1;
    seqMap.set(docKey, reqSeq);
    const localId = targetDoc.identity || makeFileIdentity({ relativePath: targetDoc.name, cwd: currentWorkspace });
    const cwd = localId.cwd || localId.workspaceId || currentWorkspace;
    const localIdentity = makeFileIdentity({ workspaceId: localId.workspaceId || cwd, cwd, relativePath: localId.relativePath || targetDoc.name });
    try {
      const docData = await fetchDocPreview(targetDoc.name, { cwd });
      if (!docData || docData.error) throw new Error(docData?.error || "预览加载失败");
      if (seqMap.get(docKey) !== reqSeq) return false;
      const serverId = mergeFileIdentity(localIdentity, docData.identity);
      const resolvedUrls = buildDocUrls(serverId);
      const previewUrl = docData.kind === "pdf" ? resolvedUrls.raw : docData.kind === "html" ? resolvedUrls.html : (docData.url || "");
      const id = fileIdentityKey(serverId);
      const nextDoc = { ...docData, identity: serverId, id, url: previewUrl, previewRevision: serverId.revision, identityVerified: true };
      // 落地前再查一次 dirty 草稿（请求在途时用户可能刚开始打字）
      const inFlightDraft = draftMapRef.current.get(docKey);
      const liveBase = tabsRef.current.find((t) => docKeyOfTab(t) === docKey)?.content || "";
      if (options.forceReload !== true && inFlightDraft !== undefined && inFlightDraft !== liveBase) {
        setExternalUpdates((prev) => (prev[docKey] ? prev : { ...prev, [docKey]: true }));
        return false;
      }
      setTabs((prev) => prev.map((t) => ((t.id || t.name) === id ? { ...t, ...nextDoc, name: t.name || targetDoc.name } : t)));
      setExternalUpdates((prev) => {
        if (!prev[docKey]) return prev;
        const next = { ...prev };
        delete next[docKey];
        return next;
      });
      return true;
    } catch (e) {
      notifyError(`刷新预览失败：${e?.message || e}`);
      return false;
    }
  }, [currentWorkspace]);

  // 外部文件修改轻量版本探测：仅在当前画布为文档、画布展开且窗口可见时工作；串行 setTimeout + 3s 超时
  useEffect(() => {
    if (activeCanvasTab?.kind !== "doc" || canvasCollapsed) return undefined;
    const activeDoc = tabs.find((t) => (t.id || t.name) === activeTab);
    if (!activeDoc?.name) return undefined;
    let stopped = false;
    let timer = null;
    let controller = null;
    const docKey = docKeyOfTab(activeDoc);
    const probe = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      try { controller?.abort(); } catch {}
      controller = new AbortController();
      try {
        const res = await fetchDocumentVersion(activeDoc.name, { cwd: activeDoc.identity?.cwd || activeDoc.identity?.workspaceId || currentWorkspace }, controller.signal);
        if (stopped || document.visibilityState !== "visible") return;
        const hasExternal = Boolean(res?.exists && res.revision) ? String(res.revision) !== String(activeDoc.identity?.revision || "") : false;
        setExternalUpdates((prev) => {
          if (Boolean(prev[docKey]) === hasExternal) return prev;
          const next = { ...prev };
          if (hasExternal) next[docKey] = true; else delete next[docKey];
          return next;
        });
      } catch {
        // 外部暂时移动/删除或网络抖动：保持现状，下个周期重试，不弹窗刷屏
      } finally {
        if (!stopped && document.visibilityState === "visible") timer = window.setTimeout(probe, 4000);
      }
    };
    void probe();
    const onVisibility = () => {
      if (document.visibilityState === "visible" && !stopped) {
        if (timer) window.clearTimeout(timer);
        void probe();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
      try { controller?.abort(); } catch {}
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [activeTab, activeCanvasTab?.kind, canvasCollapsed, tabs, currentWorkspace]);

  /**
   * 恢复某个会话上次打开的文档预览（2026-12-08）。
   *
   * 只处理 doc 标签：先移除当前会话的文档标签，再逐个用 `open()` 重新取内容，
   * 这样刷新/切回后右侧预览与切走前一致。文件已被删除时 `open()` 走既有提示，
   * 不会把坏标签留在界面上。
   */
  const restoreSessionDocs = useCallback(async (session, workspaceOverride, threadOverride, loadSeq = null) => {
    const key = String(session?.id || "");
    if (!key) return;
    // 2026-12-15-004 B9：快速切会话时旧会话的文档恢复不得串进新会话或抢焦点。
    const stale = () => loadSeq != null && loadSeq !== sessionLoadSeqRef.current;
    if (stale()) return;
    activeSessionKeyRef.current = key;
    const saved = loadSessionDocs(key);
    // 先清掉上一个会话的文档标签（非文档标签属于工作区工具，保留）。
    setCanvasTabs((prev) => prev.filter((tab) => tab.kind !== "doc"));
    setCanvasActiveId((prev) => (String(prev || "").startsWith("doc:") ? "" : prev));
    if (!saved.docs.length) return;
    const cwd = workspaceOverride || session?.cwd || currentWorkspaceRef.current || currentWorkspace;
    for (const doc of saved.docs) {
      if (stale()) return;
      try {
        await openDocRef.current?.(doc.name, threadOverride || session?.threadId, cwd);
      } catch {}
      if (stale()) return;
    }
    if (stale()) return;
    // `open()` 会把最后打开的文档设为激活；恢复用户当时激活的那个。
    if (saved.activeId) setCanvasActiveId(saved.activeId);
  }, []);

  useEffect(() => {
    if (!pendingDocRestoreRef.current.length || !currentWorkspace || !openDocRef.current || !canvasBooted) return undefined;
    const names = [...pendingDocRestoreRef.current];
    const activeId = pendingActiveCanvasIdRef.current;
    const targetWorkspace = currentWorkspace;
    const targetThread = threadId;
    const seq = ++docRestoreSeqRef.current;
    pendingDocRestoreRef.current = [];
    pendingActiveCanvasIdRef.current = "";
    docRestoringRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        for (const name of names) {
          if (cancelled || currentWorkspaceRef.current !== targetWorkspace) return;
          // 2026-12-15-003：启动恢复只静默还原标签，不展开已收起的右栏（手动选会话仍非静默）。
          await openDocRef.current?.(name, targetThread, targetWorkspace, { silent: true });
          if (cancelled || currentWorkspaceRef.current !== targetWorkspace) return;
        }
        if (!cancelled && currentWorkspaceRef.current === targetWorkspace && activeId) setCanvasActiveId(activeId);
      } finally {
        // 只有仍是当前恢复代际时才解锁；清理/切工作区后由新恢复流程接管。
        if (docRestoreSeqRef.current === seq) {
          docRestoringRef.current = false;
          // 恢复结束后主动触发一次持久化，把异步补回的文档标签落盘。
          if (!cancelled && currentWorkspaceRef.current === targetWorkspace) {
            setCanvasPersistTick((value) => value + 1);
          }
        }
      }
    })();
    return () => { cancelled = true; };
  }, [canvasBooted, currentWorkspace, threadId]);

  const handleChatOpenFile = useCallback((name) => {
    if (activeModule === "map") mapBridgeRef.current?.onOpenFile?.(name);
    else open(name);
  }, [activeModule, open]);

  // 2026-11-29 P0（切片 D）：UI 自操作状态快照；handler 经 ref 读取，避免状态变化重建轮询总线。
  useEffect(() => {
    uiStateRef.current = {
      mode: conversationMode,
      module: activeModule || null,
      activeTabId: canvasActiveId || "",
      tabs: canvasTabs.map((tab) => ({ id: tab.id, kind: tab.kind, title: tab.title || "" })),
      sidebarOpen,
      canvasCollapsed,
      canvasMaximized,
      theme,
      skin: document.documentElement.dataset.skin || "",
      motionLevel: document.documentElement.dataset.motionLevel || "",
    };
  }, [activeModule, canvasActiveId, canvasCollapsed, canvasMaximized, canvasTabs, conversationMode, sidebarOpen, theme]);

  useEffect(() => { conversationPhaseRef.current = conversationPhase; }, [conversationPhase]);

  // UI 自操作总线：开关开启 + 当前 thread 有活跃 Run + 页面可见时才轮询 pending（400ms）。
  useEffect(() => {
    if (!flag("uiSelfOperation") || !clientId) return undefined;
    const HIGHLIGHT_PATTERN = /^[a-z0-9-]+$/;
    const bus = createUiActionBus({
      clientId,
      threadId: threadId || "",
      tabId: getTabId(),
      handlers: {
        "state.read": () => ({ ...uiStateRef.current }),
        "module.open": ({ module }) => {
          setActiveModule(module);
          return { module };
        },
        "settings.open": ({ section }) => {
          setSettingsSection(section || "general");
          setActiveModule("settings");
          return { section: section || "general" };
        },
        "canvas.tab.open": async ({ kind, payload }) => {
          if (kind === "doc") {
            await open(payload?.path, threadId, currentWorkspace);
            return { kind, path: payload?.path };
          }
          if (kind === "links") {
            setArtifactSegment("links");
            openCanvasView("artifacts");
            return { kind };
          }
          if (kind === "browser") openCanvasView("browser");
          else if (kind === "artifacts") openCanvasView("artifacts");
          else if (kind === "changes") openCanvasView("changes");
          else if (kind === "start") openStartPage();
          return { kind };
        },
        "canvas.tab.focus": ({ tabId }) => {
          const exists = (canvasTabsRef.current || []).some((tab) => tab.id === tabId);
          if (!exists) throw Object.assign(new Error(`标签不存在：${tabId}`), { code: "UI_TAB_NOT_FOUND" });
          activateCanvasTabById(tabId);
          return { tabId };
        },
        "sidebar.toggle": ({ open: nextOpen }) => {
          sidebarManualCollapsedRef.current = nextOpen !== true;
          setSidebarOpen(nextOpen === true);
          return { open: nextOpen === true };
        },
        "canvas.collapse": ({ collapsed }) => {
          setCanvasCollapsed(collapsed === true);
          return { collapsed: collapsed === true };
        },
        "canvas.maximize": ({ maximized }) => {
          setCanvasMaximized(maximized === true);
          return { maximized: maximized === true };
        },
        "ui.highlight": ({ targetId }) => {
          if (!HIGHLIGHT_PATTERN.test(String(targetId || ""))) {
            throw Object.assign(new Error("非法 targetId"), { code: "UI_ACTION_INVALID" });
          }
          const element = document.querySelector(`[data-ui-id="${targetId}"]`);
          if (!element) throw Object.assign(new Error(`控件未找到：${targetId}`), { code: "UI_TARGET_NOT_FOUND" });
          element.classList.add("ui-action-highlight");
          window.setTimeout(() => element.classList.remove("ui-action-highlight"), 2000);
          return { targetId, highlighted: true };
        },
        "ui.toast": ({ message, tone }) => {
          const text = String(message || "").trim();
          if (!text) throw Object.assign(new Error("message 不能为空"), { code: "UI_ACTION_INVALID" });
          if (tone === "error") notifyError(text);
          else if (tone === "warn") notifyWarn(text);
          else notifySuccess(text);
          return { message: text, tone: tone || "info" };
        },
      },
    });
    bus.start();
    bus.setActive(Boolean(conversationPhaseRef.current));
    uiActionBusRef.current = bus;
    return () => {
      bus.stop();
      if (uiActionBusRef.current === bus) uiActionBusRef.current = null;
    };
  }, [activateCanvasTabById, clientId, currentWorkspace, flagsTick, open, openCanvasView, openStartPage, threadId]);

  useEffect(() => {
    uiActionBusRef.current?.setActive(Boolean(conversationPhase));
  }, [conversationPhase]);

  // 子代理卡片 → 画布临时「子代理」标签：展示该子代理的思考 / 回复 / 工具调用完整过程。
  // 传入的是点击时刻的 block 快照；运行中想看最新过程可再次点击卡片。
  const openSubagentDetail = useCallback((block) => {
    const tab = createSubagentTab(block || {});
    setCanvasTabs((prev) => openCanvasTab(prev, tab).tabs);
    setCanvasActiveId(tab.id);
    setCanvasCollapsed(false);
  }, []);

  // 子代理运行中：ChatPanel 推送最新 block，若画布有对应标签则原地刷新。
  const handleSubagentUpdate = useCallback((_thread, block) => {
    if (!block?.id) return;
    setCanvasTabs((prev) => prev.map((tab) => (
      tab.kind === "subagent" && tab.payload?.block?.id === block.id
        ? { ...tab, payload: { block } }
        : tab
    )));
  }, []);

  // 关闭文档标签：画布标签与文档数据同步移除；关闭当前标签时中止在途打开请求。
  const closeTab = useCallback((id) => closeCanvasTabById(docTabId(id)), [closeCanvasTabById]);

  // 点击历史会话：加载该会话的消息记录，并尝试打开关联文件
  const handleSelectSession = useCallback(async (session) => {
    setTopbarMenuOpen(false); // 2026-12-15-006：切会话时关闭工作区浮层
    // 切走前先保存当前会话打开了哪些预览；切回时按会话恢复（2026-12-08）。
    persistSessionDocs();
    // 会话切换：重置右栏“改动/产物”的 runId 与范围，
    // 避免上一个会话的“本轮产物”污染到当前会话（用户反馈的跨会话污染）。
    setChangesRunId("");
    setArtifactScope("session");
    setArtifactNotice(null);
    const loadSeq = ++sessionLoadSeqRef.current;
    // 恢复/加载失败必须落到「有横幅 + 可重试」，不能静默停在 agentReady=false：
    // 一旦停在 false，ChatPanel 的 SSE effect 会直接 return，界面永久没有实时流
    // （2026-11-06 调查：切回运行中会话冻结的根因之一）。
    const markSessionLoadFailed = (message, code = "") => {
      if (loadSeq !== sessionLoadSeqRef.current) return;
      setSessionResumeError({ sessionId: session.id, message, code, detail: null });
      setAgentReady(false);
      setHistoryLoading(false);
    };
    // 选择历史同样推进统一导航代际：在途的新建/工作区切换不得覆盖本次结果。
    navGenerationRef.current += 1;
    // 会话自带工作区归属；先切换文件视图，再切换 thread，避免历史会话在另一个项目目录下恢复。
    const targetWorkspace = session.cwd || currentWorkspace;
    let resumedWorkspace = targetWorkspace;
    if (targetWorkspace && !sameWorkspacePath(targetWorkspace, currentWorkspace)) {
      try {
        const switched = await switchWorkspace(targetWorkspace);
        if (loadSeq !== sessionLoadSeqRef.current) return;
        resumedWorkspace = switched.workspace;
        // 2026-12-15-004 B6/B11：真实切换工作区时同步 ref，重置画布启动标记与恢复归属，
        // 防止持久化 effect 在新工作区恢复完成前用旧标签覆盖其保存状态。
        if (!sameWorkspacePath(switched.workspace, currentWorkspaceRef.current)) {
          currentWorkspaceRef.current = switched.workspace;
          setCanvasBooted(false);
          canvasRestoreRef.current = "";
        }
        setCurrentWorkspace(switched.workspace);
        currentDirRef.current = "";
        setCurrentDir("");
        setFiles(switched.files || []);
        docRequestSeqRef.current += 1;
        if (docAbortRef.current) { try { docAbortRef.current.abort(); } catch {} docAbortRef.current = null; }
        clearDocumentTabs();
      } catch (e) {
        // 工作区不可用就不要再加载这份历史：否则会出现"会话 A 的历史 + 会话 B 的文件树"
        // 的错配（用户无法判断自己看到的是哪个项目的产物）。用已有的恢复失败横幅展示。
        console.warn("切换到会话工作区失败，已中止本次历史加载:", e.message);
        if (loadSeq === sessionLoadSeqRef.current) {
          setSessionResumeError({
            sessionId: session.id,
            message: `该会话的工作区不可用：${e.message || targetWorkspace}`,
            code: "WORKSPACE_UNAVAILABLE",
            detail: { workspace: targetWorkspace },
          });
        }
        return;
      }
    }
    const conversationId = session.threadId || session.id;
    const cachedHistory = sessionHistoryCacheRef.current.get(session.id);
    if (cachedHistory) {
      setHistoryThreadId(conversationId);
      setHistoryMessages(cachedHistory);
      setHistoryWindow(sessionHistoryMetaRef.current.get(session.id) || null);
      setHistoryLoading(false);
    } else {
      setHistoryThreadId(null);
      setHistoryMessages(null);
      setHistoryWindow(null);
      // 缓存未命中：置加载态，让 ChatPanel 渲染骨架屏而不是空白。
      setHistoryLoading(true);
    }
    // 历史与 Agent 恢复互不依赖：历史先展示，恢复在后台继续；只有恢复成功
    // 才把 agentReady 置真，避免 SSE 在恢复完成前创建新的空 runtime。
    const historyPromise = (async () => {
      try {
        const d = await getSession(session.id, { view: "chat", limit: 50 });
        const runData = await listRuns("", 50, { sessionId: session.id, fields: "summary" }).catch(() => ({ runs: [] }));
        return { ok: true, d, runData };
      } catch (error) {
        return { ok: false, error };
      }
    })();
    // 恢复结果要在"历史已显示、但还没 await 到 resume"的窗口里也能读到，所以用这个
    // 落地标记观察它：结算后写入，null 表示"还不知道"。
    // 不能在 await 之前直接读下面的 resumeResult —— 那是后面才声明的 const，会踩 TDZ
    // （2026-11-02 的"加载会话失败: Cannot access 'Yn' before initialization"就是它）。
    let resumeSettled = null;
    const resumePromise = resumeAgentThread(clientId, conversationId, session.id, resumedWorkspace)
      .then(() => ({ ok: true }))
      .catch((e) => {
        console.warn("恢复 Agent 会话失败，历史按只读展示:", e.message);
        // 必须带上 code/detail：前端据此区分「忙，等任务结束后自动重试」与「彻底失败」，
        // 丢掉后 SESSION_BUSY 分支永远不触发，只能显示一句没用的只读提示。
        return { ok: false, error: e.message || "恢复失败", code: e.code || "", detail: e.detail || null };
      })
      .then((result) => {
        resumeSettled = result;
        return result;
      });
    setUnreadByThread((prev) => {
      if (!prev[conversationId]) return prev;
      const next = { ...prev };
      delete next[conversationId];
      return next;
    });
    markAgentEventsRead(clientId, eventCursorRef.current).catch(() => {});
    try {
      const historyResult = await historyPromise;
      if (loadSeq !== sessionLoadSeqRef.current) return;
      if (!historyResult.ok) {
        notifyError("加载会话历史失败: " + (historyResult.error?.message || "未知错误"));
        markSessionLoadFailed(`加载会话历史失败：${historyResult.error?.message || "未知错误"}`, "SESSION_HISTORY_FAILED");
        return;
      }
      const { d, runData } = historyResult;
      // 审查 P1-6：历史加载成功后才复位；工作区不可用/加载失败/提前返回时保留旧会话进度。
      setTaskProgress({ items: [], running: false, progress: null, changedCount: 0, artifactCount: 0 });
      // 历史已到：立即切换并显示，不再等 resume；输入/SSE 等 agentReady。
      setAgentReady(false);
      // 恢复失败时仍展示历史，但明确标注为只读并提供重试，避免用户误以为可以继续对话。
      // 这里不等 resume（历史优先显示）：只知道"已经结算"的结果；还没结算就留空，
      // 由下方 await resumePromise 之后统一写入真实结果。
      setSessionResumeError(resumeSettled && !resumeSettled.ok ? {
        sessionId: session.id,
        message: resumeSettled.error || "Agent 会话恢复失败",
        code: resumeSettled.code || "",
        detail: resumeSettled.detail || null,
      } : null);
      setCurrentSessionId(session.id);
      setThreadId(conversationId);
      // 右侧预览跟随会话：恢复该会话上次打开的文档标签（刷新/切回同一形态）。
      // 放在 setCurrentSessionId 之后：水合完成后画布恢复/地图预览逻辑不会再覆盖它。
      void restoreSessionDocs(session, resumedWorkspace, conversationId, loadSeq);
      // 会话切换后强制刷新产物面板：即使面板在切换前已打开，也要按新 sessionId 重读。
      setArtifactVersion((value) => value + 1);
      // 恢复该会话记录的地图项目与视口（header 由 /api/sessions 列表或详情带回）。
      setMapContexts((prev) => ({
        ...prev,
        [conversationId]: mergeMapContext(prev[conversationId] || {}, {
          mapProject: session.mapProject || "",
          ...(session.mapView || {}),
        }),
      }));
      // 地图预览（2026-11-09 口径调整）：显式点击会话即打开并激活预览，不再要求画布为空；
      // 草稿回放由 MiniMapPreview 负责；无地图绑定的会话关闭过期预览。
      const previewTab = (canvasTabsRef.current || []).find((tab) => tab.kind === "mapPreview") || null;
      const mapPreviewAction = resolveMapPreviewAction({
        session: { id: session.id, mapProject: session.mapProject || "", mapView: session.mapView || null },
        previewTab,
        userInitiated: true,
      });
      if (mapPreviewAction.type === "open" || mapPreviewAction.type === "update") {
        openCanvasView("mapPreview", mapPreviewAction.payload);
      } else if (mapPreviewAction.type === "close") {
        setCanvasTabs((prev) => prev.filter((tab) => tab.kind !== "mapPreview"));
        setCanvasActiveId((prev) => (prev === "view:mapPreview" ? "" : prev));
      }
      // 创作画布会话绑定（flag 关闭时完全跳过）。
      const sessionCanvasSlug = flag("creativeCanvas") ? String(session.creativeCanvas || "").trim() : "";
      if (sessionCanvasSlug) openDesignCanvas(sessionCanvasSlug, session.title || sessionCanvasSlug);
      setChatLinks([]);
      localStorage.setItem("oaw_thread_id", conversationId);
      // 按原始 JSONL 顺序重建消息。toolResult 是工具输出，不能渲染成 You 的用户气泡；
      // 它要按 toolCallId 回填到对应 Agent 工具卡，否则 Word/PPT 读取结果会被误认为用户输入。
      const msgs = buildHistoryMessages(d.entries || []);
      const runMessages = buildRunSummaryMessages(runData?.runs);
      // 取消/中断后仍会写入的 assistant 没有 Run 记录可归属，补一张「运行记录缺失」卡，
      // 否则它们每条各渲染一个「思考与工具过程」折叠头（2026-11-06 实测）。
      const orphanCards = buildOrphanRunCards(msgs, runMessages);
      // Run 总结按收尾时间插回原始消息流。不能按 createdAt 全局排序：运行中的 Run
      // 只有 startedAt，会让总结卡跑到本轮消息之前，整轮因此拿不到 runId 并退回旧渲染。
      const loadedHistory = normalizeHistoryMessages(mergeRunSummaries(msgs, [...runMessages, ...orphanCards]));
      sessionHistoryCacheRef.current.set(session.id, loadedHistory);
      const historyStart = Number(d.info?.historyStart || 0);
      const historyHasMore = Boolean(d.info?.historyHasMore);
      sessionHistoryMetaRef.current.set(session.id, historyHasMore ? {
        total: Number(d.info?.historyTotal || 0),
        start: historyStart,
        end: Number(d.info?.historyEnd || 0),
        pageSize: Number(d.info?.historyPageSize || 50),
        hasMore: true,
      } : null);
      // v0.12.5：游标保存服务端返回的 historyStart，下一页用 before=该值续拉。
      sessionHistoryCursorRef.current.set(session.id, {
        before: historyStart,
        hasMore: historyHasMore,
        total: Number(d.info?.historyTotal || 0),
      });
      // 只保留最近几条缓存，避免长会话历史常驻内存；再次点击时仍可先显示缓存。
      while (sessionHistoryCacheRef.current.size > 24) {
        const first = sessionHistoryCacheRef.current.keys().next().value;
        if (first === undefined) break;
        sessionHistoryCacheRef.current.delete(first);
        sessionHistoryCursorRef.current.delete(first);
        sessionHistoryMetaRef.current.delete(first);
      }
      setHistoryMessages(loadedHistory);
      setHistoryWindow(sessionHistoryMetaRef.current.get(session.id) || null);
      setHistoryThreadId(conversationId);
      // 历史已经在屏幕上：现在等恢复结果，只影响“能否继续发送”，不再阻塞阅读。
      const resumeResult = await resumePromise;
      if (loadSeq !== sessionLoadSeqRef.current) return;
      setSessionResumeError(resumeResult?.ok ? null : { sessionId: session.id, message: resumeResult?.error || "Agent 会话恢复失败" });
      setAgentReady(Boolean(resumeResult?.ok));
      // 恢复完成后结束历史骨架屏（历史已可读，等待的只是能否继续发送）。
      setHistoryLoading(false);
      // 从消息里解析会话关联的文件，尝试打开
      const fileMatch = msgs.find((m) => m.role === "user" && m.text && m.text.includes("当前打开文件"));
      if (fileMatch) {
        const fn = fileMatch.text.match(/当前打开文件:\s*([^\]\n]+)/);
        if (fn?.[1]) {
          // 历史文本先显示，关联文档在后台打开，不再阻塞会话切换。
          // 交互 9：必须显式传本次恢复后的工作区——setCurrentWorkspace 还没让
          // 正在执行的 open 闭包看到新值，否则跨工作区会在旧目录取同名文件或 404。
          void open(fn[1].trim(), conversationId, resumedWorkspace || undefined).catch(() => {});
        }
      }
    } catch (e) {
      // 只把 message 交给 toast，堆栈就丢了——排查 TDZ / 引用错误时完全没法定位。
      // 这里额外把完整错误打到控制台（含堆栈），并留一个可读的全局快照供诊断。
      try {
        console.error("[会话加载]", e);
        window.__oawLastSessionError = { message: e?.message, stack: e?.stack, at: Date.now() };
      } catch {}
      if (loadSeq === sessionLoadSeqRef.current) notifyError("加载会话失败: " + e.message);
      markSessionLoadFailed(`加载会话失败：${e.message}`, "SESSION_LOAD_FAILED");
    } finally {
      // 无论成功/失败都结束骨架屏（成功路径已提前置 false，这里兜住提前 return 与异常）。
      if (loadSeq === sessionLoadSeqRef.current) setHistoryLoading(false);
    }
  }, [clientId, currentWorkspace, open, refreshProjects, openCanvasView, openDesignCanvas, persistSessionDocs, restoreSessionDocs]);

  // stream_resync 快照兜底（2026-11-30 P3）：对话流回放窗口不连续时，从持久
  // JSONL 重建当前会话的消息基线（分页拉全 + 一次性 setHistoryMessages 原子替换）。
  // 普通问答从此不再只依赖 Run 对账；实时内容不丢失由 ChatPanel 既有 hydrate
  // effect 收敛（保留未落盘的 streaming 气泡 + toolCallId/文本去重）。
  const snapshotHydrateRef = useRef({ session: "", at: 0 });
  const hydrateSnapshotAfterResync = useCallback(async (info = {}) => {
    const sessionId = String(info?.sessionId || currentSessionId || "");
    const targetThread = String(info?.threadId || threadId || "");
    if (!sessionId) return;
    // 只 hydrate 当前会话：其他会话的 resync 由其打开时的正常 hydrate 覆盖。
    if (targetThread && threadId && targetThread !== threadId) return;
    // 防抖：同一会话 8s 内不重复拉全（对话流与全局流可能各报一次 resync）。
    const mark = snapshotHydrateRef.current;
    if (mark.session === sessionId && Date.now() - mark.at < 8000) return;
    snapshotHydrateRef.current = { session: sessionId, at: Date.now() };
    try {
      const runData = await listRuns("", 50, { sessionId, fields: "summary" }).catch(() => ({ runs: [] }));
      // 分页拉全：单页取服务端上限 600，最多 12 页（7200 条）；极端超长会话
      // 超出部分仍按服务端窗口兜底，不无限拉取拖慢首屏。
      let page = await getSession(sessionId, { view: "chat", limit: 600 });
      let entries = page?.entries || [];
      let guard = 0;
      while (page?.info?.historyHasMore && guard < 12) {
        guard += 1;
        const before = Number(page.info.historyStart || 0);
        if (!before) break;
        page = await getSession(sessionId, { view: "chat", limit: 600, before });
        const older = page?.entries || [];
        if (!older.length) break;
        entries = [...older, ...entries];
      }
      const msgs = buildHistoryMessages(entries);
      const runMessages = buildRunSummaryMessages(runData?.runs);
      const orphanCards = buildOrphanRunCards(msgs, runMessages);
      const loadedHistory = normalizeHistoryMessages(mergeRunSummaries(msgs, [...runMessages, ...orphanCards]));
      sessionHistoryCacheRef.current.set(sessionId, loadedHistory);
      sessionHistoryCursorRef.current.set(sessionId, {
        before: Number(page?.info?.historyStart || 0),
        hasMore: Boolean(page?.info?.historyHasMore),
        total: Number(page?.info?.historyTotal || 0),
      });
      if (page?.info?.historyHasMore) {
        sessionHistoryMetaRef.current.set(sessionId, {
          total: Number(page.info.historyTotal || 0),
          start: Number(page.info.historyStart || 0),
          end: Number(page.info.historyEnd || 0),
          pageSize: Number(page.info.historyPageSize || 600),
          hasMore: true,
        });
      } else {
        sessionHistoryMetaRef.current.delete(sessionId);
      }
      // 原子替换：新引用触发 ChatPanel 的 hydrate effect 整块替换消息基线。
      setHistoryMessages(loadedHistory);
      setHistoryWindow(sessionHistoryMetaRef.current.get(sessionId) || null);
    } catch {
      // 快照兜底失败静默：保留现状（Run 对账 + 流式续传仍是兜底路径）。
    } finally {
      if (snapshotHydrateRef.current.session === sessionId) snapshotHydrateRef.current = { session: "", at: 0 };
    }
  }, [currentSessionId, threadId]);

  useEffect(() => {
    const onSnapshotHydrate = (event) => { void hydrateSnapshotAfterResync(event?.detail || {}); };
    window.addEventListener("oaw:snapshot-hydrate", onSnapshotHydrate);
    return () => window.removeEventListener("oaw:snapshot-hydrate", onSnapshotHydrate);
  }, [hydrateSnapshotAfterResync]);

  // v0.12.5：按游标续拉更早的历史（50 条/页），返回可直接前插的规范化消息。
  const loadOlderSessionHistory = useCallback(async () => {
    const sessionId = currentSessionId;
    const cursor = sessionId ? sessionHistoryCursorRef.current.get(sessionId) : null;
    if (!sessionId || !cursor?.hasMore) return { messages: [], hasMore: false };
    const pageSize = 50;
    const d = await getSession(sessionId, { view: "chat", limit: pageSize, before: cursor.before });
    // 旧页也要补 run 摘要：与首屏同一份规则。缺了它，associateRunMessages 找不到本轮 Run，
    // 已加载的旧轮次会退回旧渲染（时间流/总结形态与首屏不一致）。
    // 旧页通常不含 events，listRuns 的 includeEvents 默认只给活跃/最新一条，
    // 这里按会话取一次 run 列表做合并（失败不阻断分页）。
    let runMessages = [];
    try {
      const runData = await listRuns("", 50, { sessionId });
      runMessages = buildRunSummaryMessages(runData?.runs);
    } catch {}
    const appendedMessages = buildHistoryMessages(d.entries || []);
    const pageMessages = normalizeHistoryMessages(
      mergeRunSummaries(appendedMessages, [...runMessages, ...buildOrphanRunCards(appendedMessages, runMessages)]),
    );
    const messages = pageMessages;
    const info = d.info || {};
    const nextCursor = {
      before: Number(info.historyStart ?? Math.max(0, cursor.before - pageSize)),
      hasMore: Boolean(info.historyHasMore),
      total: Number(info.historyTotal || cursor.total || 0),
    };
    sessionHistoryCursorRef.current.set(sessionId, nextCursor);
    // 单一事实源：分页结果必须回写 App 的 historyMessages 与缓存。
    // 此前只 return 给 ChatPanel 的本地 state，App 仍认为"这个会话只有首屏那一页"；
    // 任何重新触发 setHistoryMessages 的路径都会把已加载的旧消息覆盖掉。
    setHistoryMessages((previous) => {
      if (!Array.isArray(previous)) return previous;
      const seen = new Set(previous.map((item) => item?.id).filter(Boolean));
      const olderOnly = messages.filter((item) => !item?.id || !seen.has(item.id));
      const merged = [...olderOnly, ...previous];
      sessionHistoryCacheRef.current.set(sessionId, merged);
      return merged;
    });
    const meta = sessionHistoryMetaRef.current.get(sessionId);
    if (meta) {
      sessionHistoryMetaRef.current.set(sessionId, {
        ...meta,
        start: nextCursor.before,
        hasMore: nextCursor.hasMore,
        total: nextCursor.total,
        pageSize,
      });
      setHistoryWindow(sessionHistoryMetaRef.current.get(sessionId));
    }
    return {
      messages,
      hasMore: nextCursor.hasMore,
      total: nextCursor.total,
      before: nextCursor.before,
      loadedCount: Math.max(0, nextCursor.total - nextCursor.before),
    };
  }, [currentSessionId]);

  // v0.12.8：切换回答版本后重读会话（服务端已把活跃分支固化到 JSONL）。
  const reloadCurrentSessionHistory = useCallback(async () => {
    const session = sessions.find((item) => (item.threadId || item.id) === threadId)
      || (currentSessionId ? sessions.find((item) => item.id === currentSessionId) : null);
    if (!session) return;
    sessionHistoryCacheRef.current.delete(session.id);
    sessionHistoryCursorRef.current.delete(session.id);
    await handleSelectSession(session);
  }, [sessions, threadId, currentSessionId, handleSelectSession]);

  // 重试恢复当前历史会话的 Agent：成功后才允许继续对话。
  const retrySessionResume = useCallback(async (silentFlag) => {
    const silent = silentFlag === true; // onClick 会把事件对象当首参传入，仅显式 true 才算静默
    const targetId = sessionResumeError?.sessionId || currentSessionId;
    if (!targetId) return;
    const conversationId = threadId || targetId;
    if (!silent) setSessionResumeRetrying(true);
    try {
      await resumeAgentThread(clientId, conversationId, targetId, currentWorkspace);
      setSessionResumeError(null);
      setAgentReady(true);
    } catch (error) {
      setSessionResumeError({
        sessionId: targetId,
        message: error.message || "Agent 会话恢复失败",
        code: error.code || "",
        detail: error.detail || null,
      });
      setAgentReady(false);
    }
    if (!silent) setSessionResumeRetrying(false);
  }, [clientId, currentSessionId, currentWorkspace, sessionResumeError, threadId]);

  // A2（2026-11-06 修订）：恢复失败后自动重试，不再依赖默认关闭的开关。
  // 只对"等一会可能成功"的原因重试：SESSION_BUSY（任务占用）与空 code（超时/网络）。
  // 工作区不匹配、会话不存在等确定性失败不重试，避免无意义轮询。
  const resumeWaitStartRef = useRef(0);
  const [resumeWaitSec, setResumeWaitSec] = useState(0);
  useEffect(() => {
    const code = String(sessionResumeError?.code || "");
    const transient = Boolean(sessionResumeError) && (code === "SESSION_BUSY" || code === "");
    if (!transient) {
      resumeWaitStartRef.current = 0;
      setResumeWaitSec(0);
      return undefined;
    }
    if (!resumeWaitStartRef.current) resumeWaitStartRef.current = Date.now();
    const timer = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - resumeWaitStartRef.current) / 1000);
      setResumeWaitSec(elapsed);
      if (elapsed > 600) { window.clearInterval(timer); return; }
      void retrySessionResume(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [sessionResumeError?.code, sessionResumeError?.sessionId, retrySessionResume]);

  const handleForkSession = useCallback(async (id, label, options = {}) => {
    const source = sessions.find((item) => item.id === id);
    const result = await forkSession(id, label, {
      purpose: options.sourceMessageId ? "从指定消息创建独立分析分支" : "从历史会话创建独立分析分支",
      sourceMessageId: options.sourceMessageId || null,
    });
    await refreshSessions();
    await handleSelectSession({
      id: result.id,
      threadId: result.threadId || result.id,
      cwd: result.cwd || source?.cwd || currentWorkspace,
      projectId: result.projectId || source?.projectId || currentProject?.id || null,
      parentSessionId: result.parentSessionId || id,
      label: result.label || label || "会话分支",
      title: result.label || label || "会话分支",
      pinned: false,
      frozen: false,
    });
    return result;
  }, [currentProject?.id, currentWorkspace, handleSelectSession, refreshSessions, sessions]);

  const handlePinSession = useCallback(async (id, pinned) => {
    await pinSession(id, pinned);
    await refreshSessions();
  }, [refreshSessions]);

  // 2026-11-03 归档：只改 header。归档当前打开的会话时故意不清 currentSessionId，
  // 避免用户正在看的对话被“归档”动作直接关掉；切走后再从默认列表消失。
  const handleArchiveSession = useCallback(async (id, archived = true) => {
    await archiveSession(id, archived);
    // 本地先标记，列表/项目卡不必等下一次 /api/sessions 刷新；失败时下面的刷新会纠正。
    setSessions((previous) => previous.map((session) => (session.id === id
      ? { ...session, archived: Boolean(archived), archivedAt: archived ? new Date().toISOString() : "" }
      : session)));
    await Promise.all([refreshSessions(), refreshProjects()]);
  }, [refreshSessions, refreshProjects]);

  // 归档恢复联动（2026-11-09 地图预览改口径）：恢复后自动选中该会话，
  // 历史/地图预览/创作画布随会话载入一并带出；失败只提示，不阻断恢复结果。
  const handleSessionRestored = useCallback(async (session) => {
    if (!session?.id) return;
    try { await handleSelectSession(session); } catch (e) { notifyError(`恢复后打开会话失败：${e?.message || e}`); }
  }, [handleSelectSession]);

  const handleSessionsRestored = useCallback(async (ids) => {
    const id = (Array.isArray(ids) ? ids.find(Boolean) : ids) || "";
    if (!id) return;
    try {
      const data = await listSessions();
      const session = (data?.sessions || []).find((item) => item.id === id);
      if (session) await handleSelectSession(session);
    } catch (e) {
      notifyError(`恢复后打开会话失败：${e?.message || e}`);
    }
  }, [handleSelectSession]);

  const handleBatchArchiveSessions = useCallback(async (ids, archived = true) => {
    const result = await archiveSessions(ids, archived);
    // 只标记接口确认改过的 id：运行中被跳过的会话不能本地误标为归档。
    const changed = Array.isArray(archived ? result.archivedIds : result.restoredIds)
      ? (archived ? result.archivedIds : result.restoredIds)
      : (Array.isArray(ids) ? ids : []);
    if (changed.length) {
      setSessions((previous) => previous.map((session) => (changed.includes(session.id)
        ? { ...session, archived: Boolean(archived), archivedAt: archived ? new Date().toISOString() : "" }
        : session)));
    }
    await Promise.all([refreshSessions(), refreshProjects()]);
    if (result.skipped?.length) {
      const reasons = [...new Set(result.skipped.map((item) => item.reason).filter(Boolean))];
      if (reasons.length) window.setTimeout(() => notifyError(`部分会话未${archived ? "归档" : "恢复"}：${reasons.join("、")}`), 0);
    }
    return result;
  }, [refreshSessions, refreshProjects]);

  const handleDeleteSession = useCallback(async (id) => {
    await deleteSession(id);
    sessionHistoryCacheRef.current.delete(id);
    sessionHistoryMetaRef.current.delete(id);
    if (currentSessionId === id) {
      setHistoryMessages(null);
      setHistoryWindow(null);
      setCurrentSessionId(null);
    }
    await refreshSessions();
  }, [currentSessionId, refreshSessions]);

  const handleBatchDeleteSessions = useCallback(async (ids) => {
    const result = await deleteSessions(ids);
    for (const id of ids || []) {
      sessionHistoryCacheRef.current.delete(id);
      sessionHistoryMetaRef.current.delete(id);
    }
    if (currentSessionId && result.deleted?.includes(currentSessionId)) {
      setHistoryMessages(null);
      setHistoryWindow(null);
      setCurrentSessionId(null);
    }
    await refreshSessions();
    if (result.skipped?.length) {
      const names = result.skipped.map((item) => item.reason).filter(Boolean);
      if (names.length) window.setTimeout(() => notifyError(`部分会话未删除：${names.join("、")}`), 0);
    }
    return result;
  }, [currentSessionId, refreshSessions]);

  const handleRenameSession = useCallback(async (id, label) => {
    await renameSession(id, label);
    await refreshSessions();
  }, [refreshSessions]);

  const handleFreezeSession = useCallback(async (id, frozen) => {
    await freezeSession(id, frozen);
    await refreshSessions();
  }, [refreshSessions]);

  const handleOpenRun = useCallback((run) => {
    const id = run?.sessionId || run?.threadId;
    if (!id) return;
    return handleSelectSession({
      id,
      threadId: run.threadId || id,
      cwd: run.cwd || currentWorkspace,
      projectId: run.projectId || currentProject?.id || null,
      title: run.task?.goal || "任务对应会话",
      label: run.task?.goal || "任务对应会话",
    });
  }, [currentProject?.id, currentWorkspace, handleSelectSession]);

  const flushFileChanges = useCallback(() => {
    if (fileChangeTimerRef.current) {
      window.clearTimeout(fileChangeTimerRef.current);
      fileChangeTimerRef.current = null;
    }
    const pending = pendingFileChangesRef.current;
    if (!pending.size) return;
    const changedPaths = new Set(pending);
    pending.clear();
    refreshFiles();
    const normalizedChanged = new Set([...changedPaths].map(normalizeDocRel));
    // 对所有已打开且路径匹配的文档重读（不抢焦点）；dirty 草稿文档由 refreshDocument 内部转为亮胶囊
    for (const target of tabs) {
      const relCandidates = [normalizeDocRel(target.identity?.relativePath || target.name), normalizeDocRel(target.name)];
      if (relCandidates.some((rel) => normalizedChanged.has(rel))) {
        void refreshDocument(target);
      }
    }
  }, [tabs, refreshFiles, refreshDocument]);

  const handleFileChanged = useCallback((changed) => {
    const paths = (Array.isArray(changed) ? changed : []).map((item) => String(item || "").replace(/\\/g, "/")).filter(Boolean);
    if (!paths.length) return;
    for (const path of paths) pendingFileChangesRef.current.add(path);
    if (!fileChangeTimerRef.current) {
      fileChangeTimerRef.current = window.setTimeout(flushFileChanges, 500);
    }
    // 地图正式文件：agent 写 style/config/layers 后要同时驱动会话绑定与预览刷新。
    // 只在当前会话尚未绑定项目时自动绑定；已有绑定时不因 agent 操作其它项目而误切。
    const changedMapProjects = new Set();
    for (const path of paths) {
      const match = path.match(/^maps\/([A-Za-z0-9_-]+)\//);
      if (match) changedMapProjects.add(match[1]);
    }
    if (!changedMapProjects.size) return;
    void refreshMapProjects();
    const boundProject = String(currentMapContext?.mapProject || "");
    const previewProject = String(mapPreviewTab?.payload?.project || "");
    if (!boundProject) {
      const projects = [...changedMapProjects];
      const nextProject = projects.includes(previewProject) ? previewProject : projects[0];
      setMapContexts((prev) => {
        if (String(prev[threadId]?.mapProject || "")) return prev;
        return { ...prev, [threadId]: mergeMapContext(prev[threadId], { mapProject: nextProject }) };
      });
    }
    if (!previewProject || changedMapProjects.has(previewProject) || !boundProject) {
      setMapPreviewRevision((value) => value + 1);
    }
  }, [flushFileChanges, currentMapContext, mapPreviewTab, threadId, refreshMapProjects]);

  // 暴露 refreshSessions 给 ChatPanel（agent_end 时刷新）
  const handleAgentEnd = useCallback(() => {
    // 添加延迟让文件变更事件先处理
    setTimeout(() => {
      refreshSessions();
    }, 200);
  }, [refreshSessions]);

  // 一轮任务以 run_finished 为权威结束点：刷新产物列表，并自动打开本轮首个产物。
  // 用 runId 去重，避免 SSE 重连回放导致同一个文件重复打开或反复刷新。
  // B02：自动打开预览的策略来自外观设置（共享订阅，改设置立即生效）
  const appearance = useAppearance();
  const previewAutoOpen = appearance.previewAutoOpen;

  // B03：结果卡的交付入口 → 画布对应标签（带 runId，保证“本轮”语义）
  const openChangesForRun = useCallback((runId = "") => {
    setChangesRunId(String(runId || ""));
    openCanvasView("changes");
  }, [openCanvasView]);
  const openArtifactsForRun = useCallback((runId = "") => {
    setChangesRunId(String(runId || ""));
    setArtifactScope(runId ? "run" : "session");
    setArtifactSegment("artifacts");
    openCanvasView("artifacts");
  }, [openCanvasView]);
  // 面板里的“本轮/会话”切换是范围语义，不是选中某个历史 Run：
  // 点“本轮”回到最新一轮（清掉钉住的 runId），点“会话”保留当前 Run 选择但不展示。
  const handleArtifactScopeChange = useCallback((scope) => {
    setArtifactScope(scope === "session" ? "session" : "run");
    if (scope !== "session") setChangesRunId("");
  }, []);

  const handleRunFinished = useCallback((result = {}) => {
    const runId = String(result.runId || "");
    if (runId && autoOpenedRunRef.current.has(runId)) return;
    if (runId) {
      autoOpenedRunRef.current.add(runId);
      if (autoOpenedRunRef.current.size > 80) {
        const first = autoOpenedRunRef.current.values().next().value;
        if (first) autoOpenedRunRef.current.delete(first);
      }
    }
    // 任务通知（P2 常规页）：窗口在后台时提醒；取消不提醒，重复回放由上面的 runId 去重。
    notifyRunFinished(result);
    setArtifactVersion((value) => value + 1);
    const artifacts = (Array.isArray(result.artifacts) ? result.artifacts : [])
      .map((item) => typeof item === "string" ? { path: item } : item)
      .filter((item) => item?.path && item.status !== "deleted");
    // 收尾时统一刷新一次当前预览，避免运行中漏掉最后一次 file_changed。
    flushFileChanges();
    // 文件树的短时高亮：本轮确实改了文件就打标（部分失败也算），
    // 由上面的 runId 去重保证重连回放不重播；2.6s 后自动清除，不常驻。
    if (artifacts.length) {
      const changed = new Set(artifacts.map((item) => fileBasename(item.path)).filter(Boolean));
      setChangedFiles(changed);
      if (changedFilesTimerRef.current) window.clearTimeout(changedFilesTimerRef.current);
      changedFilesTimerRef.current = window.setTimeout(() => setChangedFiles(new Set()), 2600);
    }
    const status = String(result.status || "completed").toLowerCase();
    if (!["completed", "success"].includes(status)) return;
    // O-P2（OAW_AUTO_TAB，默认关）：本轮产生文件产物时直达「产物」页签；
    // 用户 10s 内手动切换过页签视为锁定，不抢用户主动权。
    if (flag("autoTab") && artifacts.length && Date.now() - canvasTabManualAtRef.current > 10000) {
      openArtifactsForRun(runId);
      return;
    }
    const firstArtifact = artifacts[0];
    if (!firstArtifact) return;
    // B02 自动打开预览：never 从不；deliverable 仅通过验收的交付文件；requested 本轮有产物就打开
    if (previewAutoOpen === "never") return;
    if (previewAutoOpen === "deliverable") {
      const acceptanceStatus = String(firstArtifact.acceptanceStatus || firstArtifact.acceptance?.status || "");
      if (!["passed", "warning", "manual_review"].includes(acceptanceStatus)) return;
    }
    // 不抢用户焦点：正在输入、或正在看另一个文件时，只登记“本轮新产物”，
    // 由用户自己从工具菜单打开；同一文件已打开时允许刷新修订。
    const activeElement = typeof document !== "undefined" ? document.activeElement : null;
    const typing = Boolean(activeElement && (activeElement.tagName === "TEXTAREA" || activeElement.tagName === "INPUT" || activeElement.isContentEditable));
    const active = tabs.find((t) => (t.id || t.name) === activeTab);
    const activePath = String(active?.name || "").replace(/\\/g, "/");
    const artifactPath = String(firstArtifact.path || "").replace(/\\/g, "/");
    const viewingOther = Boolean(activeCanvasTab?.kind === "doc" && active && activePath !== artifactPath);
    if (typing || viewingOther) {
      setArtifactNotice({ path: firstArtifact.path, name: fileBasename(firstArtifact.path), runId, at: Date.now() });
      return;
    }
    setArtifactNotice(null);
    void open(firstArtifact.path, result.threadId || threadId, result.cwd || currentWorkspace);
  }, [activeCanvasTab?.kind, activeTab, currentWorkspace, flushFileChanges, open, previewAutoOpen, tabs, threadId]);

  // 收起画布但保留标签；把焦点还给顶栏的入口，键盘用户不丢位置。
  // 2026-12-27-003：统一开关右侧文件抽屉（浮层「工作区文件」、+ 菜单「文件」、开始页「工作区文件」共用）。
  // 判据包含 canvasOpen，避免画布收起后第一次点击只关状态不开抽屉；宿主不允许抽屉时优先切到已有的可承载标签。
  const toggleWorkspaceFiles = useCallback(() => {
    if (canvasOpen && canvasSideVisible) {
      setCanvasSideOpen(false);
      return;
    }
    setCanvasCollapsed(false);
    setCanvasSideOpen(true);
    if (activeCanvasTab && sideDrawerAllowed(activeCanvasTab.kind)) return;
    const host = [...(canvasTabs || [])].reverse().find((tab) => sideDrawerAllowed(tab?.kind));
    if (host) setCanvasActiveId(host.id);
    else openCanvasView("artifacts");
  }, [canvasOpen, canvasSideVisible, activeCanvasTab, canvasTabs, openCanvasView]);

  const collapseCanvas = useCallback(() => {
    setCanvasCollapsed(true);
    requestAnimationFrame(() => previewToggleRef.current?.focus());
  }, []);
  const closeObjects = useCallback(() => {
    closeCanvasTabById("view:objects");
    requestAnimationFrame(() => previewToggleRef.current?.focus());
  }, [closeCanvasTabById]);
  const closeWorkflows = useCallback(() => {
    closeCanvasTabById("view:workflows");
    requestAnimationFrame(() => previewToggleRef.current?.focus());
  }, [closeCanvasTabById]);
  useEffect(() => { if (!topbarMenuOpen) setWorkspacePopoverTab("workspace"); }, [topbarMenuOpen]);

  // 顶栏整合菜单：点击外部 / Escape 关闭；Escape 焦点归还到工作区按钮；浮层通过 portal 渲染需按类名判内。
  useEffect(() => {
    if (!topbarMenuOpen) return undefined;
    const onPointerDown = (event) => {
      if (topbarToolsRef.current?.contains(event.target)) return;
      if (event.target?.closest?.(".workspace-progress-popover")) return;
      setTopbarMenuOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key !== "Escape") return;
      setTopbarMenuOpen(false);
      requestAnimationFrame(() => previewToggleRef.current?.focus());
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [topbarMenuOpen]);
  useEffect(() => () => {
    if (changedFilesTimerRef.current) window.clearTimeout(changedFilesTimerRef.current);
    if (fileChangeTimerRef.current) window.clearTimeout(fileChangeTimerRef.current);
    pendingFileChangesRef.current.clear();
  }, []);

  // 用户自己打开了“本轮新产物”后，工具菜单里的提示自动消失。
  useEffect(() => {
    if (!artifactNotice) return;
    const noticeId = fileIdentityKey(makeFileIdentity({ workspaceId: currentWorkspace, relativePath: artifactNotice.path }));
    if (activeTab && activeTab === noticeId) setArtifactNotice(null);
  }, [activeTab, artifactNotice, currentWorkspace]);

  // ChatPanel 上报 pi 会话 id → 持久化（刷新后恢复当前对话）
  const handleSessionChange = useCallback((id) => {
    if (!id) return;
    const previousKey = sessionDocKey(currentSessionIdRef.current, threadIdRef.current);
    if (previousKey && previousKey !== id) {
      // 新会话首次落盘拿到 sessionId：把草稿期打开的预览迁到正式会话键，
      // 否则切走再切回时这段预览会丢。
      saveSessionDocs(previousKey, { tabs: canvasTabsRef.current, activeId: canvasActiveIdRef.current });
      copySessionDocs(previousKey, id);
      clearSessionDocs(previousKey);
    }
    activeSessionKeyRef.current = id;
    setCurrentSessionId(id);
    // 拿到真实 sessionId 后再把当前 thread 记为最近活动 thread（供运行中刷新探测）；
    // 启动空白会话阶段不覆盖旧值，避免抢在探测之前改掉上次 thread。
    if (threadIdRef.current) localStorage.setItem("oaw_thread_id", threadIdRef.current);
  }, []);

  // ===== 界面状态固化（localStorage）=====
  const [uiRestored, setUiRestored] = useState(false); // 恢复是否完成（完成后才允许保存）
  const restoredSessionRef = useRef(false); // 会话恢复只执行一次
  // 上次会话 id 缓存：刷新后会话恢复前，保存逻辑不覆盖 lastSessionId（避免恢复竞态）
  const lastSessionIdRef = useRef(null);
  useEffect(() => {
    lastSessionIdRef.current = loadUIState()?.lastSessionId || null;
  }, []);

  // 恢复：只恢复工作区与必要的视图偏好。
  // 已批准规则（交接文档交互 4）：刷新/服务重启后停留在工作区根目录的空白新会话，
  // 不自动恢复旧子目录、旧会话或旧文件；历史会话与旧文件只走手动入口。
  useEffect(() => {
    if (uiRestored) return;
    if (!currentWorkspace) return; // 等待工作区列表就绪
    const saved = loadUIState();
    if (!saved) { setUiRestored(true); return; }
    (async () => {
      try {
        if (saved.workspace && !sameWorkspacePath(saved.workspace, currentWorkspace)) {
          const switched = await switchWorkspace(saved.workspace);
          // 2026-12-15-004 B6/B11：启动恢复切换工作区时同步 ref，并重置画布启动标记/恢复归属。
          if (!sameWorkspacePath(switched.workspace, currentWorkspaceRef.current)) {
            setCanvasBooted(false);
            canvasRestoreRef.current = "";
          }
          currentWorkspaceRef.current = switched.workspace;
          setCurrentWorkspace(switched.workspace);
          setFiles(switched.files || []);
        }
      } catch {}
      // 目录一律回到工作区根：上一次的子目录不再恢复（曾被保存值带回旧列表）。
      currentDirRef.current = "";
      setCurrentDir("");
      void refreshFiles("");
      setActiveModule(null);
      // 旧状态没有 sidebarManualCollapsed，说明可能是历史遗留的自动收起；默认展开。
      sidebarManualCollapsedRef.current = saved.sidebarManualCollapsed === true;
      setSidebarOpen(!sidebarManualCollapsedRef.current);
      // 清掉会触发旧行为的持久化字段，避免遗留值继续自动恢复。
      saveUIState({ ...saved, currentDir: "", lastSessionId: null });
      setUiRestored(true);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentWorkspace]);

  // 已批准规则：刷新不再自动恢复上次会话。会话 id 与 thread 只在用户手动
  // 选择历史时使用；这里保留 ref 同步，但不再触发 handleSelectSession。
  useEffect(() => {
    sessionsRef.current = sessions;
    restoredSessionRef.current = true;
    lastSessionIdRef.current = null;
  }, [sessions]);

  // OAW_REPLAY_RECOVER（F2，默认关）：冷启动探测保存的 thread 是否仍有执行中的 Run。
  // 只提示 + 提供加载完整历史的入口，不自动恢复，符合已批准规则的语义边界。
  useEffect(() => {
    if (!uiRestored || !sessions.length) return undefined;
    let cancelled = false;
    const probe = async () => {
      if (cancelled || restoredRunProbedRef.current || !flag("replayRecover")) return;
      restoredRunProbedRef.current = true;
      const savedThreadId = localStorage.getItem("oaw_thread_id") || "";
      if (!savedThreadId) return;
      try {
        const result = await listRuns(savedThreadId, 5, { cwd: currentWorkspace || undefined });
        if (cancelled) return;
        const live = (result?.runs || []).find((item) => ["running", "queued", "waiting_user", "recovering", "cancel_requested", "finishing"].includes(item?.status));
        if (live) setRestoredRunHint({ threadId: savedThreadId });
      } catch {}
    };
    void probe();
    // 开关快照异步到达（初始全关）：就绪后再探测一次
    let off = false;
    flagsReady.then(() => { if (!off && !cancelled) void probe(); });
    return () => { cancelled = true; off = true; };
  }, [uiRestored, sessions.length, currentWorkspace]);

  // 用户已通过任意入口加载该会话历史后，提示自动消失
  useEffect(() => {
    if (restoredRunHint && historyThreadId === restoredRunHint.threadId) setRestoredRunHint(null);
  }, [historyThreadId, restoredRunHint]);

  // 保存：界面状态变化时写入 localStorage。
  // 只持久化工作区、目录与侧栏开关；不再写入 lastSessionId —— 刷新后必须进入
  // 空白新会话，旧会话只从历史列表手动打开（交接文档交互 4）。
  useEffect(() => {
    if (!uiRestored) return;
    saveUIState({
      // 不再持久化打开的标签与激活标签：刷新后回到主对话页，不自动恢复上次预览内容
      activeModule,
      workspace: currentWorkspace,
      currentDir,
      sidebarOpen,
      sidebarManualCollapsed: sidebarManualCollapsedRef.current,
    });
  }, [tabs, activeTab, activeModule, currentWorkspace, currentDir, sidebarOpen, currentSessionId, uiRestored]);

  const sharedChatPanel = (
      <ChatPanel
      ref={chatInputRef}
      clientId={clientId}
      threadId={threadId}
      workspace={currentWorkspace}
      project={currentProject}
      frozen={Boolean(currentSession?.frozen)}
      // 阶段 4：地图模式下用紧凑呈现（地图是主角，对话是辅助）。
      // 只影响视觉密度与能力预览折叠块，不动消息流、SSE 与工具栏功能。
      compact={activeModule === "map"}
      onFileChanged={(changed) => {
        handleFileChanged(changed);
        mapBridgeRef.current?.onFileChanged?.(changed);
      }}
      onMapAction={(action) => {
        // 创建即交付（2026-11-11-004 §3.1 / ADR-0038）：agent 新建**地图项目**后，
        // 自动绑定当前会话并被动打开地图预览；绑定失败不打断 Run（可手动切换）。
        // 2026-11-21-001 术语订正：这里说的是「地图项目」（maps/<project>/），
        // 与 §8.4「创作画布」（designs/<slug>/）是两件事，旧注释写成「地图画布」会误导人。
        if (action?.action === "project_created" && String(action.project || "")) {
          const sid = currentSessionId || "";
          const matchesSession = sid && (!action.sessionId || String(action.sessionId) === String(sid));
          if (matchesSession) {
            const project = String(action.project);
            // 本地 mapContext 立即生效（下一条消息的 task.mapProject 就指向新项目）。
            setMapContexts((prev) => ({ ...prev, [threadId]: mergeMapContext(prev[threadId], { mapProject: project }) }));
            fetch(`/api/sessions/${encodeURIComponent(sid)}/map-context`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ mapProject: project, mapView: null }),
            })
              .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
              .then(() => refreshSessions())
              .then(() => { void refreshMapProjects(); })
              .then(() => {
                const previewTab = (canvasTabsRef.current || []).find((tab) => tab.kind === "mapPreview") || null;
                const previewAction = resolveMapPreviewAction({
                  session: { id: sid, mapProject: project, mapView: null },
                  previewTab,
                  userInitiated: false, // 被动路径：补建/同步，不抢用户正在看的标签
                });
                if (previewAction.type === "open" || previewAction.type === "update") {
                  openCanvasView("mapPreview", previewAction.payload, { silent: true });
                }
              })
              .catch(() => { /* 绑定失败静默：用户仍可在地图项目菜单手动切换 */ });
          }
        }
        mapBridgeRef.current?.onMapAction?.(action);
      }}
      onDraftChanged={(payload) => {
        mapBridgeRef.current?.onDraftChanged?.(payload);
        // 草稿变更也驱动只读预览刷新（2026-11-09：预览回放未固化草稿）。
        setMapPreviewRevision((value) => value + 1);
      }}
      // canvas_* 活动上报已迁全局流（2026-11-11-009）：不再从 ChatPanel 接收。
       // 地图项目不是“打开的文件”；不要再把「地图项目:x」塞进 currentDoc，
       // 否则提示词会同时出现伪文件与地图上下文，模型可能先尝试读取不存在的文件。
       // 地图模式下也不把画布里恰好打开的业务文档带进地图任务。
       currentDoc={activeModule === "map" ? null : current?.name}
       mapContext={boundMapProject ? currentMapContext : null}
       mapProject={boundMapProject || null}
       // 2026-11-21-001：当前创作画布 slug 随任务下发（与 mapProject 同款会话绑定）。
       // 地图模块遮住画布槽时画布不可操作，不能把隐藏画布当上下文。
       creativeCanvas={activeModule === "map" ? null : boundCanvasSlug}
      activeModule={activeModule || ""}
      chartWorkbench={activeModule === "map" ? null : boundChartSlug}
      focusedPreview={focusedPreview}
      models={models}
      defaultModel={defaultModel}
      onModelChange={setSelectedModel}
      onAgentEnd={() => {
        handleAgentEnd();
        mapBridgeRef.current?.onAgentEnd?.();
      }}
      onRunFinished={handleRunFinished}
      onOpenRunChanges={openChangesForRun}
      onOpenRunArtifacts={openArtifactsForRun}
      onOpenSubagent={openSubagentDetail}
      onSubagentUpdate={handleSubagentUpdate}
      onOpenSettings={() => setActiveModule("settings")}
      onOpenModelSettings={openModelSettings}
      onTeamChange={handleTeamChange}
      onModeChange={setConversationMode}
      onPhaseChange={setConversationPhase}
      onTaskProgressChange={setTaskProgress}
      onOpenWorkspacePopover={() => { setWorkspacePopoverTab("run"); setTopbarMenuOpen(true); taskCenterRef.current?.close?.(); }}
      onBrowserActivity={handleBrowserActivity}
      historyMessages={historyMessages}
      historyThreadId={historyThreadId}
      historyWindow={historyWindow}
      historyHydrating={historyLoading}
      sessionId={currentSessionId || ""}
      agentReady={agentReady}
      onLoadOlderHistory={loadOlderSessionHistory}
      onReloadHistory={reloadCurrentSessionHistory}
      onLinksChange={setChatLinks}
      onNewSession={(ws, opts) => handleNewSession(ws, opts)}
      onOpenFile={handleChatOpenFile}
      referenceFiles={files.map((file) => currentDir ? currentDir + "/" + file.name : file.name)}
      sessions={visibleSessions}
      sessionAgentId={currentSession?.agentId || ""}
      onSelectSession={handleSelectSession}
      onSessionChange={handleSessionChange}
      onRefreshSessions={refreshSessions}
      onDeleteSession={handleDeleteSession}
      onBatchDeleteSession={handleBatchDeleteSessions}
      onArchiveSession={handleArchiveSession}
      onBatchArchiveSession={handleBatchArchiveSessions}
      unreadByThread={unreadByThread}
      onForkSession={handleForkSession}
      onPinSession={handlePinSession}
      onFreezeSession={handleFreezeSession}
      // 历史定位导轨显隐（2026-11-11-008）：右侧栏（工作区画布）展开时导轨隐藏，收起即恢复。
      canvasOpen={canvasOpen}
    />
  );

  return (
    <AppErrorBoundary>
      <div className={`app ${canvasMaximized && canvasOpen ? "canvas-maximized" : ""} ${browserFullscreen ? "browser-fullscreen" : ""} ${sidebarOpen ? "sidebar-expanded" : "sidebar-collapsed"} ${activeModule === "map" ? "map-module-active" : ""}`}>
        <桌面标题栏 />
        <FeedbackHost />
        {/* 构建版本守卫：dist 保留历史 assets，已打开的页面不会自己失效，
            部署新构建后必须主动提示，否则用户会一直跑旧代码并把"已修好"当成"没修"。 */}
        {staleBuild && (
          <div className="load-recovery" role="alert" title={`运行中：${staleBuild.running}\n服务端：${staleBuild.latest}`}>
            <Icon name="refresh" size={14} />
            <span>检测到新版本（本页仍在用旧构建），刷新后生效。</span>
            <button className="btn-xs" onClick={() => window.location.reload()}>立即刷新</button>
            <button className="btn-xs" onClick={() => setStaleBuild(null)}>稍后</button>
          </div>
        )}
        {loadFailureText && (
          <div
            className="load-recovery"
            role="alert"
            title={loadFailures.map(([scope, message]) => `${LOAD_SCOPE_LABELS[scope] || scope}：${message}`).join("\n")}
          >
            <Icon name="warning" size={14} />
            <span>{loadFailureText}</span>
            <button className="btn-xs" onClick={retryStartupLoads} disabled={loadRetrying}>{loadRetrying ? "重试中…" : "重试"}</button>
          </div>
        )}
        {activeModule === "knowledge" && (
          <DeferredModule label="知识库">
          <KnowledgeBase
            clientId={clientId}
            workspace={currentWorkspace}
            project={currentProject}
            models={models}
            defaultModel={defaultModel}
            onPromoteToAgent={handlePromoteToAgent}
            onExit={(marks) => {
              closeExternalModules();
              if (marks?.length) {
                setTimeout(() => {
                  for (const m of marks) chatInputRef.current?.insertText(m + " ");
                }, 120);
              }
            }}
            onAtMention={insertChatText}
          />
          </DeferredModule>
        )}
        {activeModule === "templates" && (
          <DeferredModule label="模板库">
          <TemplateLibrary
            onExit={(marks) => {
              // 返回时统一把累积的 @标记 插入对话（支持一次多个）
              closeExternalModules();
              if (marks?.length) {
                setTimeout(() => {
                  for (const m of marks) insertChatText(m);
                }, 120);
              }
            }}
            onOpenFile={open}
            onAtMention={insertChatText}
          />
          </DeferredModule>
        )}
        {activeModule === "map" && (
          <DeferredModule label="地图">
          <MapPanel
            onExit={closeExternalModules}
            onOpenFile={open}
            clientId={clientId}
            threadId={threadId}
            workspace={currentWorkspace}
            models={models}
            defaultModel={defaultModel}
            onAgentEnd={handleAgentEnd}
            onNewSession={() => handleNewSession()}
            historyMessages={historyMessages}
            sessions={visibleSessions}
            currentSessionId={currentSessionId}
            onSelectSession={handleSelectSession}
            onSessionChange={handleSessionChange}
            onRefreshSessions={refreshSessions}
            onFocusRun={(run) => chatInputRef.current?.focusRun?.(run?.id)}
            onProjectChange={(name) => setMapContexts((prev) => ({ ...prev, [threadId]: mergeMapContext(prev[threadId], { mapProject: name }) }))}
            conversationMode={conversationMode}
            onModeChange={changeConversationMode}
            hideChat
            chatVisible={mapChatVisible}
            onToggleChat={() => setMapChatVisible((value) => !value)}
            bridgeRef={mapBridgeRef}
            mapContext={currentMapContext}
            onMapChanged={() => setMapPreviewRevision((value) => value + 1)}
            initialProject={currentMapProject}
            onViewportChange={(context) => setMapContexts((prev) => ({ ...prev, [threadId]: mergeMapContext(prev[threadId], context) }))}
            // 阶段 2：可视面板的"交给 Agent"把意图填进全局对话栏输入框（复用同一实例，消息流连续）
            insertChatText={insertChatText}
          />
          </DeferredModule>
        )}
        {/* 地图模式活动指示（2026-11-11-010/011）：画布槽在地图模式下被遮罩隐藏——
            地图项目活动（优先）显示"正在编辑地图项目"，点击让面板切到该项目（不退出地图）；
            创作画布活动显示"正在编辑画布"，点击退出地图并打开画布。 */}
        {activeModule === "map" && mapActiveTarget && (
          <button
            type="button"
            className="map-canvas-activity-pill"
            onClick={() => {
              if (mapActiveTarget.kind === "map") {
                // 地图项目活动：面板切到活动项目（bridge switch_project），不退出地图模块。
                mapBridgeRef.current?.onMapAction?.({ action: "switch_project", project: mapActiveTarget.project });
                return;
              }
              closeExternalModules();
              openDesignCanvas(mapActiveTarget.slug, mapActiveTarget.title || mapActiveTarget.slug);
            }}
            title={mapActiveTarget.kind === "map" ? "点击让地图面板切到该项目" : "点击查看 Agent 正在编辑的画布"}
          >
            <span className="map-canvas-activity-dot" aria-hidden="true" />
            <span className="map-canvas-activity-text">
              {mapActiveTarget.kind === "map"
                ? `Agent 正在编辑地图项目《${mapActiveTarget.project}》${mapActiveTarget.tool ? ` · ${mapActiveTarget.tool}` : ""}`
                : `Agent 正在编辑画布《${mapActiveTarget.title || mapActiveTarget.slug}》`}
            </span>
            <strong>查看</strong>
          </button>
        )}
        {globalMapAgentTarget && (
          <button
            type="button"
            className="map-canvas-activity-pill"
            style={{ right: 20, maxWidth: "min(420px, calc(100vw - 40px))" }}
            onClick={() => openMapProject(globalMapAgentTarget.project)}
            title="点击打开地图并切到 Agent 正在修改的项目"
          >
            <span className="map-canvas-activity-dot" aria-hidden="true" />
            <span className="map-canvas-activity-text">
              Agent 正在修改地图《{globalMapAgentTarget.project}》{globalMapAgentTarget.tool ? ` · ${globalMapAgentTarget.tool}` : ""}
            </span>
            <strong>查看</strong>
          </button>
        )}
        {activeModule === "map" && mapChatVisible && (
          <Resizer
            className="map-chat-resizer"
            side="right"
            min={300}
            // 2026-12-08-001：窄屏拖拽上限跟随视口，避免拖到 620 后视觉宽被 CSS 锁死。
            max={Math.max(300, Math.min(620, (typeof window === "undefined" ? 620 : window.innerWidth - 48)))}
            cssVar="--map-chat-w"
          />
        )}
        {/* 地图模式保留主布局挂载：对话面板必须常驻，否则进入/退出地图会卸载 ChatPanel，
            本地消息、SSE 游标与运行态全部丢失，服务端回放只会重建孤立总结卡。
            地图覆盖层由 .mp 负责遮罩，对话槽位在地图模式下用 CSS 固定到右侧。 */}
        {/* 2026-11-06（P1-5）：知识库/模板库改为「隐藏」而非卸载主布局。
            卸载会丢 ChatPanel 的 messages、SSE 游标与 streamGeneration，返回时只能
            从 after=0 重连并受服务端 300 条回放上限影响（表现为"变样/丢内容"）。
            app-main-shell 可见时 display:contents，不改变既有 flex 布局。 */}
        <div className="app-main-shell" hidden={["knowledge", "templates"].includes(activeModule)}>
        <>
        {sidebarOpen && (
          <>
            <SessionSidebar
              files={files}
              currentName={current?.name}
              onOpenFile={open}
              onRefreshFiles={refreshFiles}
              onUploaded={refreshFiles}
              projects={activeProjects}
              currentProjectId={currentProject?.id || ""}
              onProjectChange={handleProjectChange}
              // v0.13.8：工作区菜单「创建新任务」——在该项目工作区下新建会话
              onCreateTask={(project) => { handleNewSession(project?.rootPath || undefined); }}
              workspaces={workspaces}
              currentWorkspace={currentWorkspace}
              onWorkspaceChange={handleWorkspaceChange}
              currentDir={currentDir}
              onDirChange={handleDirChange}
              onAtMention={handleAtMention}
              loadStatus={loadStatus}
              changedFiles={changedFiles}
              onProjectUpdated={refreshProjects}
              models={models}
              clientId={clientId}
              threadId={threadId}
              activeModel={selectedModel}
              onModelChange={setSelectedModel}
              sessions={activeSessions}
              unreadByThread={unreadByThread}
              onSelectSession={handleSelectSession}
              onRefreshSessions={refreshSessions}
              onDeleteSession={handleDeleteSession}
              onBatchDeleteSession={handleBatchDeleteSessions}
              onArchiveSession={handleArchiveSession}
              onRestoredSession={handleSessionRestored}
              onBatchArchiveSession={handleBatchArchiveSessions}
              onRenameSession={handleRenameSession}
              onForkSession={handleForkSession}
              onPinSession={handlePinSession}
              onFreezeSession={handleFreezeSession}
              onOpenSkills={() => openExternalModule("skills")}
              onOpenAgents={() => openExternalModule("agents")}
              onOpenKnowledgeBase={() => openExternalModule("knowledge")}
              onOpenTemplates={() => openExternalModule("templates")}
              onOpenMap={() => openExternalModule("map")}
               onOpenTasks={() => openExternalModule("tasks")}
               onOpenMcp={() => openExternalModule("mcp")}
               onOpenPiPlugins={() => openExternalModule("piPlugins")}
               onOpenSettings={(tab = "settings", projectSeed = null) => { if (tab === "memory") setSettingsSection("memory"); else if (tab === "project") setSettingsSection("project"); else if (tab === "model" || tab === "providers" || tab === "plans") setSettingsSection("providers"); else setSettingsSection("general"); setProjectCreateSeed(projectSeed ? { path: projectSeed, nonce: Date.now() } : null); openExternalModule("settings"); }}
               onOpenArtifacts={() => openExternalModule("artifacts")}
              onBeforeOpenModal={closeExternalModules}
              onOpenCommandPalette={() => setPaletteOpen(true)}
              onToggleTheme={toggleTheme}
              onCollapseSidebar={() => { sidebarManualCollapsedRef.current = true; setSidebarOpen(false); }}
              conversationMode={conversationMode}
              onConversationModeChange={changeConversationMode}
              theme={theme}
            />
            <Resizer side="left" min={236} max={440} cssVar="--sidebar-w" />
          </>
        )}
        <div className="center-area">
          <div className="center-content">
            <div className="topbar">
              {!sidebarOpen && (
                <button className="btn-sm topbar-sidebar-toggle" data-ui-id="sidebar-toggle" onClick={() => { sidebarManualCollapsedRef.current = false; setSidebarOpen(true); }} title="展开侧栏" aria-label="展开侧栏">
                  <Icon name="panelLeft" size={14} />
                </button>
              )}
              {!sidebarOpen && (
                <对话模式切换 mode={conversationMode} onChange={changeConversationMode} className="topbar-mode-switch" />
              )}
            <span className="topbar-title">
              <Icon name="comment" size={16} />
              <span>{currentSession?.title || currentSession?.label || currentProject?.name || "新建 Agent 会话"}</span>
              {current?.name && <span className="topbar-file"> · {current.name}</span>}
            </span>
            {/* 2026-12-08：对话工作模式在侧栏品牌行下方整行；侧栏收起时这里用同文案兜底，顶栏标题保持完整宽度。 */}
            <span className={`conversation-status ${conversationPhase ? "working" : ""}`}><i /> {conversationPhase || "待命"}</span>
            <TeamHeaderChip
              team={agentTeam}
              active={activeCanvasTab?.kind === "team" && canvasOpen}
              onOpen={openTeamTab}
            />
            <div className="topbar-tools" ref={topbarToolsRef}>
              {/* 2026-12-15-002：右栏收起后原入口随标签栏一起消失，用户以为右栏坏了。
                  只要还留着标签页，就在顶栏给一个明确的「展开右栏」入口（不改 canvasOpen 判定）。 */}
              {canvasTabs.length > 0 && canvasCollapsed && (
                <提示气泡 label="展开右栏">
                  <button
                    type="button"
                    className="btn-sm topbar-tools-toggle"
                    data-ui-id="canvas-expand"
                    onClick={() => setCanvasCollapsed(false)}
                    aria-label="展开右栏"
                    title="展开右栏（保留的标签页）"
                  >
                    <Icon name="panelRight" size={14} />
                  </button>
                </提示气泡>
              )}
              {/* 2026-12-27-003：顶栏只留一颗工作区入口，运行记录与进度收进浮层的「运行与进度」分段 */}
              <提示气泡 label="工作区">
                <button
                  ref={previewToggleRef}
                  className={`btn-sm topbar-tools-toggle ${topbarMenuOpen ? "active" : ""}`}
                  data-ui-id="workspace-progress-trigger"
                  onClick={() => { setTopbarMenuOpen((value) => !value); taskCenterRef.current?.close?.(); }}
                  aria-label="工作区"
                  aria-haspopup="dialog"
                  aria-expanded={topbarMenuOpen}
                  title="工作区：文件、变更、本轮产物与运行记录"
                >
                  <Icon name="columns" size={14} />
                  {(taskProgress.items?.length > 0 || taskProgress.running || (taskProgress.changedCount || 0) > 0 || (taskProgress.artifactCount || 0) > 0 || artifactNotice || Object.values(unreadByThread).reduce((sum, count) => sum + Number(count || 0), 0) > 0) && <i className="topbar-tools-dot" aria-hidden="true" />}
                </button>
              </提示气泡>
              <工作区进度浮层
                open={topbarMenuOpen}
                anchorRef={previewToggleRef}
                activeSection={workspacePopoverTab}
                onSectionChange={setWorkspacePopoverTab}
                workspaceName={currentProject?.name || String(currentWorkspace || "").split(/[\\/]/).filter(Boolean).pop() || "工作区"}
                mode={conversationMode}
                changedCount={taskProgress.changedCount || 0}
                artifactCount={taskProgress.artifactCount || 0}
                hasArtifactNotice={Boolean(artifactNotice)}
                progressItems={taskProgress.items || []}
                running={Boolean(taskProgress.running)}
                filesVisible={canvasOpen && canvasSideVisible}
                unreadCount={Object.values(unreadByThread).reduce((sum, count) => sum + Number(count || 0), 0)}
                onOpenChanges={() => { setTopbarMenuOpen(false); openChangesForRun(""); }}
                onOpenArtifacts={() => { setTopbarMenuOpen(false); openArtifactsForRun(""); }}
                onOpenFiles={() => { setTopbarMenuOpen(false); toggleWorkspaceFiles(); }}
                onOpenStartPage={() => { setTopbarMenuOpen(false); ensureStartPage(); }}
                onOpenTaskCenter={() => { setTopbarMenuOpen(false); taskCenterRef.current?.open(); }}
                onReconnect={() => {
                  if (sessionResumeError) { void retrySessionResume(); return; }
                  window.dispatchEvent(new CustomEvent("oaw:force-reconnect", {
                    detail: { clientId, threadId, workspace: currentWorkspace, manual: true },
                  }));
                }}
                onClose={() => { setTopbarMenuOpen(false); requestAnimationFrame(() => previewToggleRef.current?.focus()); }}
              />
              <TaskCenter
                ref={taskCenterRef}
                sessions={visibleSessions}
                projects={projects}
                currentProjectId={currentProject?.id || ""}
                currentWorkspace={currentWorkspace}
                currentThreadId={threadId}
                currentSessionId={currentSessionId}
                unreadCount={Object.values(unreadByThread).reduce((sum, count) => sum + Number(count || 0), 0)}
                onSelectSession={handleSelectSession}
                onFocusRun={(run) => chatInputRef.current?.focusRun?.(run?.id)}
                onOpenRun={handleOpenRun}
                eventVersion={eventVersion}
                anchorRef={previewToggleRef}
                hideTrigger
              />
            </div>
            </div>
            {!activeModule && sessionResumeError && (
              <div className="session-resume-warning" role="alert">
                <Icon name="warning" size={14} />
                <span>
                  历史已加载为只读：Agent 会话恢复失败（{sessionResumeError.message}），继续对话前请先重试恢复。
                  {resumeWaitSec > 0 && (
                    <> 已等待 {resumeWaitSec}s，将自动重试{sessionResumeError.detail?.busyForMs ? `（任务已运行 ${Math.round(sessionResumeError.detail.busyForMs / 1000)}s）` : ""}。</>
                  )}
                </span>
                {sessionResumeError.code === "SESSION_BUSY" && sessionResumeError.detail?.activeRunId && (
                  <button className="btn-xs" onClick={async () => { try { await cancelRun(sessionResumeError.detail.activeRunId, "用户请求取消以恢复会话"); } catch {}}}>取消当前任务</button>
                )}
                <button className="btn-xs" onClick={() => retrySessionResume()} disabled={sessionResumeRetrying}>{sessionResumeRetrying ? "恢复中…" : "重试恢复"}</button>
              </div>
            )}
            {/* 交互 2：新建失败必须可见。旧实现只 console.warn，界面照常清空，
                用户以为已建好新会话。现在保留旧会话与草稿，并给出重试入口。 */}
            {!activeModule && newSessionError && (
              <div className="session-resume-warning" role="alert">
                <Icon name="warning" size={14} />
                <span>新建会话失败：{newSessionError.message}（已保留当前会话与未发送内容）</span>
                <button className="btn-xs" onClick={() => handleNewSession()} disabled={creatingSession}>{creatingSession ? "创建中…" : "重试新建"}</button>
                <button className="btn-xs" onClick={() => setNewSessionError(null)}>忽略</button>
              </div>
            )}
            {/* 交互 8：工作区切换失败保留原目录与列表，说明失败原因并允许重试。 */}
            {!activeModule && workspaceSwitchError && (
              <div className="session-resume-warning" role="alert">
                <Icon name="warning" size={14} />
                <span>切换工作区失败：{workspaceSwitchError.message}（已保留原工作区与文件列表）</span>
                <button className="btn-xs" onClick={() => { const target = workspaceSwitchError.workspace; setWorkspaceSwitchError(null); handleWorkspaceChange(target); }}>重试切换</button>
                <button className="btn-xs" onClick={() => setWorkspaceSwitchError(null)}>忽略</button>
              </div>
            )}
            {/* OAW_REPLAY_RECOVER（F2，默认关）：运行中刷新后提示可加载完整历史（复用现有横幅样式，零新样式） */}
            {!activeModule && restoredRunHint && (
              <div className="session-resume-warning" role="status">
                <Icon name="warning" size={14} />
                <span>检测到该会话仍有任务在执行，实时进度已恢复；可加载该会话的完整历史上下文。</span>
                <button className="btn-xs" onClick={() => {
                  const target = sessions.find((s) => (s.threadId || s.id) === restoredRunHint.threadId);
                  setRestoredRunHint(null);
                  if (target) handleSelectSession(target);
                }}>加载完整历史</button>
                <button className="btn-xs" onClick={() => setRestoredRunHint(null)}>忽略</button>
              </div>
            )}
            {/* 对话面板常驻挂载：设置/成果/任务中心是覆盖在上面的浮层（.module-view），
                不能用 !activeModule 把会话流卸载——卸载会丢掉全部本地状态，
                回到对话时整段会话要重新水合（表现为"变样"、底部工具条图标闪烁重载）。 */}
            <div className={`center-chat-slot${activeModule === "map" ? " map-mode" : ""}${activeModule === "map" && !mapChatVisible ? " map-chat-hidden" : ""}`}>{sharedChatPanel}</div>
          </div>
        </div>
        {canvasOpen && (
          <Resizer
            side="right"
            min={320}
            max={760}
            cssVar="--canvas-w"
            onResizeEnd={(width) => { setCanvasWidth(width); saveCanvasWidth(width, canvasSideWidth); }}
          />
        )}
        {canvasOpen && (
          <aside className={`app-canvas-slot ${canvasMaximized ? "canvas-maximized" : ""}`} aria-label="工作区画布">
            <画布标签栏
              // 2026-11-11-004 §3.5：agent 正在编辑的画布，标签加呼吸点（数据源 canvasActivity，渲染时注入，不改持久化 state）。
              tabs={canvasTabs.map((tab) => {
                if (tab.kind === "design" && tab.payload?.slug) {
                  return {
                    ...tab,
                    agentEditing: Boolean(canvasActivity[tab.payload.slug]?.active),
                    agentBoard: String(canvasActivity[tab.payload.slug]?.boardPath || ""),
                  };
                }
                // 2026-12-07-006 §4.2：图表工作台标签同款呼吸点。
                if (tab.kind === "chartWorkbench" && tab.payload?.slug) {
                  return {
                    ...tab,
                    agentEditing: Boolean(
                      chartActivity[tab.payload.slug]?.active
                      || chartActivityAll[String(threadId || "")]?.active
                      || chartActivityAll.current?.active,
                    ),
                  };
                }
                return tab;
              })}
              activeId={canvasActiveId}
              browserTabsSlot={browserOpen ? (
                <div
                  id="canvas-browser-tabs-slot"
                  className={`canvas-browser-tabs-slot ${activeCanvasTab?.kind === "browser" ? "" : "hidden"}`}
                />
              ) : null}
              onActivate={activateCanvasTabById}
              onClose={closeCanvasTabById}
              onReorder={(fromId, toId) => setCanvasTabs((prev) => reorderCanvasTabs(prev, fromId, toId))}
              onCollapse={collapseCanvas}
              onToggleMaximize={() => setCanvasMaximized((value) => !value)}
              maximized={canvasMaximized}
              onPlusAction={(action) => {
                if (action === "start") { openStartPage(); return; }
                if (action === "files") { toggleWorkspaceFiles(); return; }
                if (action === "artifacts") { setArtifactSegment("artifacts"); openCanvasView("artifacts"); return; }
                if (action === "changes") { openCanvasView("changes"); return; }
                if (action === "browser") { browserAutoOpenBlockedRef.current = false; setBrowserActivityPing(0); openCanvasView("browser"); return; }
                if (action === "objects") { openCanvasView("objects"); return; }
                if (action === "workflows") { openCanvasView("workflows"); return; }
                if (action === "mapPreview") { openMapPreviewForCurrentSession(); return; }
                if (action === "design") { openDesignCanvas("", ""); return; }
                if (action === "chartWorkbench") { openChartWorkbench("", ""); }
              }}
              onSearch={() => setPaletteOpen(true)}
              onNewChat={async () => { await handleNewSession(currentWorkspaceRef.current || currentWorkspace); chatInputRef.current?.focusInput?.(); }}
              mapSessions={recentMapSessions}
              onOpenMapSession={async (session) => { await handleSelectSession(session); openExternalModule("map"); }}
              showMapPreview={Boolean(currentMapContext?.mapProject || latestMapProjectName)}
              showDesignCanvas={flag("creativeCanvas")}
              showChartWorkbench={flag("chartWorkbench")}
              showObjects={flag("qoderObjectBar")}
              showWorkflows={flag("domainWorkflows")}
              browserActivityPing={browserActivityPing}
            />
            <div className={`canvas-workarea ${canvasSideVisible ? "with-side" : ""}`}>
              <div className="canvas-main">
                {canvasTabs.some((tab) => tab.kind === "start") && (
                  <div className={`app-canvas-body canvas-body-start ${activeCanvasTab?.kind === "start" ? "" : "canvas-hidden"}`}>
                    <工作区开始页
                      project={currentProject}
                      workspace={currentWorkspace}
                      fileCount={files.length}
                      sessionCount={visibleSessions.length}
                      sessions={visibleSessions}
                      entries={[
                        { id: "files", title: "工作区文件", hint: `${files.length} 个目录项 · 浏览与搜索`, icon: "folder", onOpen: () => toggleWorkspaceFiles() },
                        { id: "artifacts", title: "任务摘要", hint: "本轮结论、产物与验收", icon: "package", onOpen: () => openCanvasView("artifacts") },
                        { id: "changes", title: "代码审查和变更", hint: "本轮/历史文件改动与 diff", icon: "history", onOpen: () => openCanvasView("changes") },
                        { id: "browser", title: "浏览器", hint: "内置浏览器：抓取与比对资料", icon: "globe", onOpen: () => { browserAutoOpenBlockedRef.current = false; setBrowserActivityPing(0); openCanvasView("browser"); } },
                        {
                          id: "mapPreview",
                          title: "地图预览",
                          hint: currentMapContext?.mapProject
                            ? `当前会话绑定：${currentMapContext.mapProject}`
                            : (latestMapProjectName ? `未绑定会话，只读预览最近项目：${latestMapProjectName}` : ""),
                          icon: "map",
                          disabled: !currentMapContext?.mapProject && !latestMapProjectName,
                          disabledReason: "当前工作区没有地图项目",
                          onOpen: () => openMapPreviewForCurrentSession(),
                        },
                        { id: "design", title: "创作画布", hint: "画板/对象编辑与导出", icon: "grid", disabled: !flag("creativeCanvas"), disabledReason: "创作画布开关未开启", onOpen: () => openDesignCanvas("", "") },
                        { id: "chartWorkbench", title: "图表工作台", hint: "数据表 + ECharts 图表 + 展板", icon: "chart", disabled: !flag("chartWorkbench"), disabledReason: "图表工作台开关未开启", onOpen: () => openChartWorkbench("", "") },
                        { id: "newSession", title: "新建对话", hint: "在当前工作区开一个新会话", icon: "chatPlus", onOpen: () => { void handleNewSession(currentWorkspaceRef.current || currentWorkspace); chatInputRef.current?.focusInput?.(); } },
                      ]}
                      moreEntries={[
                        { id: "objects", title: "对象栏", hint: "选中对象的属性与操作", icon: "layers", disabled: !flag("qoderObjectBar"), disabledReason: "对象栏开关未开启", onOpen: () => openCanvasView("objects") },
                        { id: "workflows", title: "领域工作流", hint: "按领域编排的任务流程", icon: "flow", disabled: !flag("domainWorkflows"), disabledReason: "领域工作流开关未开启", onOpen: () => openCanvasView("workflows") },
                        { id: "taskCenter", title: "运行记录", hint: "任务中心：运行状态、事件与失败原因", icon: "list", onOpen: () => taskCenterRef.current?.open() },
                      ]}
                      onOpenSession={handleSelectSession}
                      onOpenArtifacts={() => openCanvasView("artifacts")}
                      onNewChat={() => { void handleNewSession(currentWorkspaceRef.current || currentWorkspace); chatInputRef.current?.focusInput?.(); }}
                      onSearch={() => setPaletteOpen(true)}
                    />
                  </div>
                )}
                {tabs.length > 0 && (
                  <div className={`app-canvas-body canvas-body-doc ${activeCanvasTab?.kind === "doc" ? "" : "canvas-hidden"}`}>
                    <Suspense fallback={<div className="module-loading">正在加载文档预览…</div>}>
                      <DocViewer
                        tabs={tabs}
                        activeTab={activeTab}
                        hideTabBar
                        onOpenFile={open}
                        loading={docLoading}
                        onSendToAgent={insertChatText}
                        onInsertContext={(t, kind, meta) => chatInputRef.current?.insertContext(t, kind, meta)}
                        onDirtyChange={handleDocDirtyChange}
                        draftApi={draftApi}
                        externalUpdates={externalUpdates}
                        onRefreshDoc={refreshDocument}
                        onDocSaved={handleDocSaved}
                        editorStateMapRef={editorStatesMapRef}
                        onPreviewContext={(patch) => {
                          const tabId = activeCanvasTab?.id;
                          if (!tabId) return;
                          setPreviewContexts((previous) => ({
                            ...previous,
                            [tabId]: { ...(previous[tabId] || {}), ...patch, updatedAt: new Date().toISOString() },
                          }));
                        }}
                      />
                    </Suspense>
                  </div>
                )}
                {canvasTabs.some((tab) => tab.kind === "artifacts") && (
                  <div className={`app-canvas-body canvas-body-artifacts ${activeCanvasTab?.kind === "artifacts" ? "" : "canvas-hidden"}`}>
                    <ArtifactPanel
                      workspace={currentWorkspace}
                      projectId={currentProject?.id || ""}
                      currentSessionId={currentSessionId}
                      selectedRunId={changesRunId}
                      artifactScope={artifactScope}
                      artifactScopePinned={Boolean(changesRunId)}
                      onArtifactScopeChange={handleArtifactScopeChange}
                      refreshToken={artifactVersion}
                      onOpenFile={open}
                      links={chatLinks}
                      segment={artifactSegment}
                      onSegmentChange={setArtifactSegment}
                    />
                  </div>
                )}
                {canvasTabs.some((tab) => tab.kind === "changes") && (
                  <div className={`app-canvas-body canvas-body-changes ${activeCanvasTab?.kind === "changes" ? "" : "canvas-hidden"}`}>
                    <RunChangesPanel
                      workspace={currentWorkspace}
                      projectId={currentProject?.id || ""}
                      currentSessionId={currentSessionId}
                      selectedRunId={changesRunId}
                      refreshToken={artifactVersion}
                      onOpenFile={open}
                    />
                  </div>
                )}
                {mapPreviewTab && (
                  <div className={`app-canvas-body canvas-body-map ${activeCanvasTab?.kind === "mapPreview" ? "" : "canvas-hidden"}`}>
                    <div className="canvas-map-preview">
                      {/* 局部错误边界（方案 2026-12-08-002 改动 2）：预览渲染期抛错只坏这一块，
                          不再冒泡到 AppErrorBoundary 变成整页「应用出错」。
                          注意：effect 内/事件内的异步异常边界挡不住，见方案 §5 第 8 条。 */}
                      <ModuleBoundary label="地图预览">
                        <MiniMapPreview
                          project={mapPreviewTab.payload?.project || currentMapProject}
                          view={mapPreviewTab.payload?.view || null}
                          sessionId={mapPreviewTab.payload?.sessionId || ""}
                          height="100%"
                          refreshToken={mapPreviewRevision}
                          unbound={Boolean(mapPreviewTab.payload?.unbound)}
                          onOpen={() => {
                            // 「继续编辑地图」必须先切 Work（DESIGN §9.3）：未绑定预览的
                            // 项目在进入模块前写回会话绑定，避免模块回退到 zhejiang-map。
                            const project = String(mapPreviewTab.payload?.project || "");
                            if (project) {
                              setMapContexts((prev) => ({
                                ...prev,
                                [threadId]: mergeMapContext(prev[threadId], { mapProject: project }),
                              }));
                            }
                            openExternalModule("map");
                          }}
                        />
                      </ModuleBoundary>
                    </div>
                  </div>
                )}
                {canvasTabs.filter((tab) => tab.kind === "design").map((tab) => (
                  <div key={tab.id} className={`app-canvas-body canvas-body-design ${activeCanvasTab?.id === tab.id ? "" : "canvas-hidden"}`}>
                    <Suspense fallback={<div className="module-loading">正在加载创作画布…</div>}>
                      <创作画布
                        slug={tab.payload?.slug || ""}
                        workspace={tab.payload?.workspace || currentWorkspace}
                        refreshToken={canvasRefresh[tab.payload?.slug] || 0}
                        agentBusy={canvasActivity[tab.payload?.slug] || false}
                        onDirtyChange={(dirty) => handleDesignDirty(tab.id, dirty)}
                        onTitleChange={(title) => handleDesignTitle(tab.id, title)}
                        onCreated={(slug, title) => handleDesignCreated(tab.id, slug, title)}
                        onOpenCanvas={(slug, title) => handleDesignCreated(tab.id, slug, title || slug)}
                        onAddToChat={(text) => {
                          // 最大化画布时对话栏被隐藏：插入引用后自动恢复布局，避免"点了没反应"。
                          if (canvasMaximized) setCanvasMaximized(false);
                          insertChatText(text);
                        }}
                        onClose={() => closeCanvasTabById(tab.id)}
                      />
                    </Suspense>
                  </div>
                ))}
                {canvasTabs.filter((tab) => tab.kind === "chartWorkbench").map((tab) => (
                  <div key={tab.id} className={`app-canvas-body canvas-body-chart ${activeCanvasTab?.id === tab.id ? "" : "canvas-hidden"}`}>
                    <Suspense fallback={<div className="module-loading">正在加载图表工作台…</div>}>
                      <图表工作台
                        slug={tab.payload?.slug || ""}
                        workspace={tab.payload?.workspace || currentWorkspace}
                        refreshToken={chartRefresh[tab.payload?.slug]?.rev || 0}
                        refreshHint={chartRefresh[tab.payload?.slug] || null}
                        agentBusy={Boolean(
                          chartActivity[tab.payload?.slug]?.active
                          || chartActivityAll[String(threadId || "")]?.active
                          || chartActivityAll.current?.active,
                        )}
                        agentTool={String(
                          chartActivity[tab.payload?.slug]?.tool
                          || chartActivityAll[String(threadId || "")]?.tool
                          || chartActivityAll.current?.tool
                          || "",
                        )}
                        onDirtyChange={(dirty) => handleChartDirty(tab.id, dirty)}
                        onTitleChange={(title) => handleChartTitle(tab.id, title)}
                        onCreated={(slug, title) => handleChartCreated(tab.id, slug, title)}
                        onAddToChat={(text) => {
                          if (canvasMaximized) setCanvasMaximized(false);
                          insertChatText(text);
                        }}
                        onClose={() => closeCanvasTabById(tab.id)}
                      />
                    </Suspense>
                  </div>
                ))}
                {browserOpen && (
                  <div className={`app-canvas-body canvas-body-browser ${activeCanvasTab?.kind === "browser" ? "" : "canvas-hidden"}`}>
                    {/* T1：面板只在浏览器画布标签为激活页时连帧流；隐藏的其他画布标签不挂流 */}
                    <BrowserPanel clientId={clientId} threadId={threadId} visible={activeCanvasTab?.kind === "browser"} fullscreen={browserFullscreen} onToggleFullscreen={() => setBrowserFullscreen((value) => !value)} />
                  </div>
                )}
                {objectsOpen && (
                  <div className={`app-canvas-body canvas-body-objects ${activeCanvasTab?.kind === "objects" ? "" : "canvas-hidden"}`}>
                    <对象栏
                      workspace={currentWorkspace}
                      projectId={currentProject?.id || ""}
                      model={selectedModel || defaultModel}
                      references={tabs.map((tab) => ({ label: tab.name, kind: "文件" }))}
                      clientId={clientId}
                      threadId={threadId}
                      onClose={closeObjects}
                    />
                  </div>
                )}
                {workflowsOpen && (
                  <div className={`app-canvas-body canvas-body-workflows ${activeCanvasTab?.kind === "workflows" ? "" : "canvas-hidden"}`}>
                    <工作流启动器 onClose={closeWorkflows} />
                  </div>
                )}
                {canvasTabs.some((tab) => tab.kind === "team") && (
                  <div className={`app-canvas-body canvas-body-team ${activeCanvasTab?.kind === "team" ? "" : "canvas-hidden"}`}>
                    <TeamPanel team={agentTeam} onOpenTranscript={openSubagentDetail} />
                  </div>
                )}
                {canvasTabs.filter((tab) => tab.kind === "subagent").map((tab) => (
                  <div key={tab.id} className={`app-canvas-body canvas-body-subagent ${activeCanvasTab?.id === tab.id ? "" : "canvas-hidden"}`}>
                    <子代理详情面板 block={tab.payload?.block || null} />
                  </div>
                ))}
              </div>

              {canvasSideVisible && (
                <>
                  <Resizer
                    side="right"
                    min={200}
                    max={340}
                    cssVar="--canvas-side-w"
                    className="canvas-side-resizer"
                    onResizeEnd={(width) => { setCanvasSideWidth(width); saveCanvasWidth(canvasWidth, width); }}
                  />
                  <aside className="canvas-side" aria-label="工作区文件树">
                    <文件树抽屉
                      workspace={currentWorkspace}
                      currentName={current?.name || ""}
                      onOpenFile={open}
                      onClose={() => setCanvasSideOpen(false)}
                      refreshToken={artifactVersion}
                    />
                  </aside>
                </>
              )}
            </div>

          </aside>
        )}
        <DeferredModule label="技能管理" open={activeModule === "skills"}>
        <SkillsManager
          open={activeModule === "skills"}
          fullPage
          onClose={closeExternalModules}
          clientId={clientId}
          workspace={currentWorkspace}
          project={currentProject}
          models={models}
          defaultModel={defaultModel}
          selectedModel={selectedModel}
          onModelChange={setSelectedModel}
          onPromoteToAgent={handlePromoteToAgent}
          onAtMention={(value) => insertChatText(String(value || "").startsWith("@") ? value : `@${value}`)}
        />
        </DeferredModule>
        <DeferredModule label="智能体广场" open={activeModule === "agents"}>
        <AgentMarket
          open={activeModule === "agents"}
          fullPage
          onClose={closeExternalModules}
          onAtMention={insertChatText}
          onPromoteToAgent={handlePromoteToAgent}
          workspace={currentWorkspace}
        />
        </DeferredModule>
        <DeferredModule label={activeModule === "mcp" ? "MCP" : "Pi 插件"} open={activeModule === "mcp" || activeModule === "piPlugins"}>
        <IntegrationsCenter kind={activeModule === "mcp" ? "mcp" : "piPlugins"} open={activeModule === "mcp" || activeModule === "piPlugins"} onClose={closeExternalModules} />
        </DeferredModule>
        </>
        </div>
        {/* 重复入口已整合：预览/浏览器的唯一开关在顶栏，打开内容统一进入右侧画布页签 */}
         <DeferredModule label="命令面板" open={paletteOpen}>
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          onOpenFile={open}
          onKb={() => openExternalModule("knowledge")}
          onTpl={() => openExternalModule("templates")}
          onMap={openMapProject}
          onSession={handleSelectSession}
        />
         </DeferredModule>
         {activeModule === "settings" && (
           <div className="module-view settings-module">
             <div className="module-body module-settings-body">
             <Suspense fallback={<div className="module-loading">正在加载设置…</div>}>
               <SettingsPanel project={currentProject} projects={projects} currentWorkspace={currentWorkspace} models={models} defaultModel={defaultModel} activeModel={selectedModel} clientId={clientId} threadId={threadId} initialSection={settingsSection} modelPageIntent={modelPageIntent} onSessionsChanged={refreshSessions} onRestoredSession={handleSessionsRestored} onModelsRefresh={refreshModelCatalog} onProjectUpdated={refreshProjects} projectCreateSeed={projectCreateSeed} onSeedConsumed={() => setProjectCreateSeed(null)} onProjectSelect={(id) => { closeExternalModules(); handleProjectChange(id); }} onClose={closeExternalModules} />
             </Suspense>
             </div>
           </div>
         )}
         {activeModule === "artifacts" && (
           <div className="module-view">
             <div className="module-head">
               <提示气泡 label="返回对话">
                 <button className="module-back" onClick={closeExternalModules} aria-label="返回对话"><Icon name="back" size={15} /></button>
               </提示气泡>
               <div className="module-brand-heading"><Logo size={22} /><span><h2>成果</h2><p>查看、验收、固定和回滚工作产物</p></span></div>
             </div>
             <div className="module-body module-artifacts-body">
               <WorkProductPanel tab="artifacts" clientId={clientId} threadId={threadId} workspace={currentWorkspace} projectId={currentProject?.id || ""} currentSessionId={currentSessionId} refreshToken={artifactVersion} onOpenFile={(name, thread, cwd) => { closeExternalModules(); open(name, thread, cwd); }} />
             </div>
           </div>
         )}
         {activeModule === "tasks" && (
           <DeferredModule label="任务中心"><TaskCenter
             fullPage
             onClose={closeExternalModules}
             sessions={visibleSessions}
             projects={projects}
             currentProjectId={currentProject?.id || ""}
             currentWorkspace={currentWorkspace}
             currentThreadId={threadId}
             currentSessionId={currentSessionId}
             unreadCount={Object.values(unreadByThread).reduce((sum, count) => sum + Number(count || 0), 0)}
             onSelectSession={handleSelectSession}
             onFocusRun={(run) => chatInputRef.current?.focusRun?.(run?.id)}
             onOpenRun={handleOpenRun}
             eventVersion={eventVersion}
           /></DeferredModule>
         )}
       </div>
    </AppErrorBoundary>
  );
}
