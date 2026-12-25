import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo, forwardRef, useImperativeHandle } from "react";
import { createPortal } from "react-dom";
import { fileToBase64, listModels, setAgentModel, compactAgentContext, getApprovalMode, setApprovalMode as saveApprovalMode, deleteSession, deleteSessions, archiveSession, archiveSessions, renameSession, forkSession, branchAgentSession, getSession, getSessionMessageVersions, getSessionGoal, setSessionGoal, sessionGoalAction, clearSessionGoal, approveMemoryProposal, rejectMemoryProposal, rollbackRun, getRun, listRuns, getTabId, listAgents, listPendingQuestions, mapDrafts, resolveAgentApproval, answerAgentQuestion } from "../api.js";
import MarkdownBody from "./MarkdownBody.jsx";
import MiniMapPreview from "./MiniMapPreview.jsx";
import 提及菜单 from "./提及菜单.jsx";
import { detectMentionTrigger, filterAgentsForMention, buildMentionPrefix } from "./提及逻辑.js";
// 输入区统一面板（D3，ADR-0029，默认关）：共享引用解析器 + 单一候选面板 + 引用 chip 三态。
// 关闭时以下模块不参与任何渲染/请求，旧四触发器路径与基线完全一致。
import { lintReferenceMarkers, parseAgentMentions, parseReferenceMarkers as parseUnifiedReferenceMarkers, REFERENCE_KIND_META, referenceChipLabel, referenceStatusTone, removeReferenceMarker, stripReferenceMarkers } from "../引用标记.js";
import Composer from "./输入区/Composer.jsx";
import ComposerTokenBar, { BusyDeliveryControl, busyDeliveryMeta } from "./输入区/ComposerTokenBar.jsx";
import ComposerStatusBar from "./输入区/ComposerStatusBar.jsx";
import SubagentStatusBar from "./输入区/SubagentStatusBar.jsx";
import 语音输入按钮 from "./输入区/语音输入按钮.jsx";
import { applyComposerPick, removeComposerTrigger, resolveComposerKey, useComposerState } from "./输入区/useComposerState.js";
import { mapTemplatesToReferenceItems } from "../模板入口.js";
import 欢迎卡片 from "./欢迎卡片.jsx";
import { ATTACHMENT_SIZE_LIMIT, ATTACHMENT_ALLOWED_EXT, clipboardFiles, mediaKindFor, formatBytes } from "./媒体工具.js";
import { imageDedupeKey, imageContentKey, imageFileName, limitImages, compressImage, compressionSummary } from "../图片处理.js";
import Icon, { ProviderIcon } from "./Icon.jsx";
import 子代理身份图标 from "./子代理身份图标.jsx";
import { SUBAGENT_ROLE_LABELS, SUBAGENT_STATUS_LABELS, collectSubagentStripItems } from "../会话流/子代理概览.js";
import 提示气泡 from "./提示气泡.jsx";
import ToolIdentityIcon from "./工具语义图标.jsx";
import Logo from "./Logo.jsx";
import ChatTimeline from "./ChatTimeline.jsx";
import QueueDock from "./QueueDock.jsx";
import GoalBar from "./GoalBar.jsx";
import { 调度流式帧, 提取消息展示文本, 计算展示字符数, 计算权威文本缺口, 追加流式文本块, 已揭示终稿前缀长度, TYPEWRITER_CONCLUSION_NORMAL_PER_SECOND, TYPEWRITER_CONCLUSION_CATCH_UP_WINDOW_SECONDS } from "./流式文本队列.js";
// 2026-12-14：流式缓冲暂存/续写（方案 2026-12-14-001）。
// 切会话时游标已消费但打字机未显示的内容必须并回气泡并进线程缓存，切回才能续写。
import { 合并思考块, 应用工具输出, 暂存流式缓冲, 查找运行中气泡, 过滤可续写块 } from "./会话流/流式缓冲.js";
// 2026-12-08：结论区逐字揭示期补全半截 Markdown 结构，避免 `**重` 与表格中途跳版。
import { closeUnterminatedMarkdown } from "../markdown规范化.js";
import { completionLabel, formatDuration, formatTokenCount, reduceRunTrace, reduceTurnMetrics, resolveRunElapsedMs, runToolDetailText, summarizeTurnMetrics, thinkingTimeText, turnMetricsText, verificationLabel } from "../运行轨迹.js";
// 2026-12-16 F-II：上下文用量四态（真零/未知/已知/旧值）与数值/窗口合并统一口径。
import { USAGE_STATE, buildUsageFromSnapshot, contextUsageEventHasSignal, resolveContextUsageState, statsEventHasUsageSignal, usageDetails, usageFromCompactionEvent, usageFromContextUsageEvent, usageFromStatsEvent } from "../上下文用量.js";
import { associateRunMessages, findAssistantEntryByText, hiddenLegacySummaryRuns, isInternalHarnessMessage, projectLegacyRunSummary, projectRunView, upsertRunSummaryMessage } from "../运行展示投影.js";
import { FLOW_EVENT_TYPES, toolIdentity } from "../事件展示.js";
import { buildArtifactIndex } from "../产物类型.js";
import { focusedPreviewMatchesFile } from "../文件地址.js";
import { SessionList } from "./SessionSidebar.jsx";
import { loadSettings } from "./SettingsPanel.jsx";
import { MODE_META } from "../对话模式.js";
import { isStaleChunkError, recoverFromStaleChunk } from "../分包恢复.js";
import { resolveTodoSnapshot, snapshotSeqOf } from "../待办同步.js";
import { isMotionReduced, motionScrollBehavior, setTransientMotionLevel, useAppearance, useAppearanceSetter, useMotionGate } from "../界面外观.js";
import { startLatencyProbe, markLatency, patchLatencyMeta, markFirstDomText, finalizeLatencyProbe, getActiveProbe } from "../首字延迟埋点.js";
import { acquireStream, closeEventSourceQuietly, noteCursorGap } from "../长连接预算.js";
import { notifyError, notifySuccess, askConfirm, askText } from "./Feedback.jsx";
import { flag, flagsReady, numberFlag, subscribeRuntimeFlags } from "../运行开关.js";
import { getBrowserStreamState } from "../浏览器联动.js";
import TimelineRow from "./会话流/TimelineRow.jsx";
import { parseTestResult, testResultBadge } from "../会话流/测试结果解析.js";
import { toolDiffOf } from "../工具变更.js";
import ProcessGroup from "./会话流/ProcessGroup.jsx";
import ProcessTurnSummary from "./会话流/ProcessTurnSummary.jsx";
import LiveActivityStack from "./会话流/LiveActivityStack.jsx";
import TodoStepList from "./会话流/TodoStepList.jsx";
import { buildProcessSegments, groupCallCount, groupTimelineByTurn, isRunningItem, itemDetail, mergeSimilarTurns, pickLiveStackItems, turnCallCountText, turnSummaryParts, turnSummaryText } from "../会话流/过程分组.js";
import { loadRunEvents, peekRunEvents, clearRunEventsCache } from "../会话流/Run事件缓存.js";
import TextShimmer from "../会话流/TextShimmer.jsx";
import { createScrollIntent, restoreFollow, FOLLOW_THRESHOLD_GRAY } from "../会话流/滚动意图.js";
import { scrollToInstant } from "../会话流/滚动定位.js";
import RunFoldBar from "./会话流/RunFoldBar.jsx";
import SummaryBlock from "./会话流/SummaryBlock.jsx";
import ArtifactCard from "./会话流/ArtifactCard.jsx";import RunChangesCard from "./会话流/RunChangesCard.jsx";
import { splitChangesAgainstArtifacts } from "./会话流/产物去重.js";
import { TypewriterText } from "./会话流/useTypewriter.jsx";
import { stripStreamingMarkdown } from "../会话流/流式显示文本.js";
import { shouldShowGenerationError, shouldEndRunWithError, resolveRunFinishedErrorState } from "../会话流/终稿错误态.js";
import { PUBLISH_STATE_CHIP, applyPublishStateToMessages, discardStagedOnRunFinish } from "../会话流/落盘状态.js";
import { countToolRetries, formatRetryText } from "../会话流/重试计数.js";
import { buildSubagentAttempts } from "../会话流/子代理尝试.js";
import 跑马灯文本 from "./跑马灯文本.jsx";
import { assignTimelineTurns, buildRunTimeline, describeRunFold, isNarrationText, splitCompletionSummary, splitRunTimelineSections } from "../会话流投影.js";
import { BROWSER_STEP_VERBS, browserStepHost } from "../浏览器动作.js";
import { applyToolMetadata, toolPresentationOf, toolPhrase } from "../工具展示.js";
import { reduceTeamEvent, teamFromEvents } from "../团队投影.js";
import { decidePlanGenerate, decidePlanRun, parsePlanCommand } from "../计划命令.js";
import { stripAnswerPrefill, stripToolMarkup, hasToolMarkup } from "../工具标签清洗.js";
// 人机协作中枢（D2，ADR-0026，默认关）：交互坞 / 卡片 / 纯函数模型。
import InteractionDock from "./交互/InteractionDock.jsx";
import InteractionCard from "./交互/InteractionCard.jsx";
import PendingActionModal from "./交互/PendingActionModal.jsx";
import { isActiveInteraction, mergeInteractionEvent, normalizeInteraction, normalizeInteractions, sortInteractions } from "./交互/交互模型.js";

// 浏览器活动统一拉起面板（用户要求实时看到访问了哪些站点）；browser_close 是收尾动作，不拉起。
// 用户本轮手关后由 App 的 browserAutoOpenBlockedRef 拦住，不会反复弹开。

// canvas_* 工具活动（2026-11-11-009）：上报链路已迁至 App 全局流（/api/agent/events）
// 单一事实源——thread 流随会话切换开合，tool_end 会丢，导致“编辑中”标识卡死。

// 错误边界包装器
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error("ChatPanel error:", error, errorInfo);
    // 分包过期导致的加载失败：自动刷新一次，不再停留在错误页
    if (isStaleChunkError(error)) recoverFromStaleChunk(error?.message);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="chat-error-boundary">
          <div className="error-content">
            <div className="error-icon"><Icon name="warning" size={32} /></div>
            <div className="error-text">组件出错，请刷新页面</div>
            <button className="btn" onClick={() => window.location.reload()}>
              刷新页面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

let msgSeq = 0;
const newId = () => `m${++msgSeq}`;
const MODEL_KEY = "oaw_model";
const MODE_KEY = "oaw_chat_mode";
const THINKING_KEY = "oaw_thinking_level";
const THINKING_MIGRATION_KEY = "oaw_thinking_level_v3";
// 2026-11-07：默认推理档位改为「高」。此前默认 default（跟随模型），
// 对规划分析类问题深度不够；用户可在工具栏显式改回。
const DEFAULT_THINKING_EFFORT = "high";
// 一次性系统提示（已排队 / 已中断保留队列 / 已切换模式 / 已加入上下文…）显示过一次就够：
// 永久留在会话流里会越积越多、挤占正文（2026-11-15-004）。悬停暂停，移开后重新计时。
const TRANSIENT_NOTICE_TTL_MS = 6000;
const TRANSIENT_NOTICE_FADE_MS = 220;

/**
 * 读取初始推理档位。
 * 老版本把「跟随默认」写成 default，无法区分"用户主动选了跟随默认"和"从未设置"。
 * 这里做一次性迁移（带标记键）：历史遗留的 default 视为未设置，改为「高」；
 * 迁移后用户再显式选「跟随默认」会被正常保留。
 */
function readInitialThinkingEffort() {
  let saved = "";
  try { saved = localStorage.getItem(THINKING_KEY) || ""; } catch {}
  const valid = THINKING_OPTIONS.some((item) => item.id === saved);
  const migrated = (() => { try { return localStorage.getItem(THINKING_MIGRATION_KEY) === "1"; } catch { return true; } })();
  if (valid && !(saved === "default" && !migrated)) return saved;
  try {
    localStorage.setItem(THINKING_KEY, DEFAULT_THINKING_EFFORT);
    localStorage.setItem(THINKING_MIGRATION_KEY, "1");
  } catch {}
  return DEFAULT_THINKING_EFFORT;
}
const APPROVAL_MODE_KEY = "oaw_approval_mode";
// 2026-12-16 F-II-3：与服务端 server/agent.mjs DEFAULT_CONTEXT_WINDOW 保持一致（旧值 128k 与服务端 1M 差 8 倍）。
const DEFAULT_CONTEXT_WINDOW = 1_000_000;
// 与服务端 Pi 压缩策略保持一致（server/Pi运行时管理.mjs 的 PI_COMPACTION_POLICY）：
// 服务端快照没返回时用作展示兜底，不代表新策略。
const PI_COMPACTION_RESERVE_TOKENS = 16384;
const PI_COMPACTION_KEEP_RECENT_TOKENS = 20000;
const LIVE_RUN_STATUSES = new Set(["running", "queued", "waiting_user", "recovering", "cancel_requested", "finishing"]);
// 2026-12-16 F-IV-1：冷启动探测期间直通处理的非 Run 级事件（带 runId 也不得被探测缓冲吞掉）。
const PROBE_PASSTHROUGH_EVENT_TYPES = new Set([
  "model_switched", "context_compacted", "context_compacting", "context_compact_warning", "context_usage",
  "stats", "thinking_level", "runtime_init_failed", "stream_resync", "ask_user",
  "interaction_requested", "interaction_updated", "interaction_settled",
  "memory_extraction_started", "memory_extraction_finished",
]);
// 2026-12-16 F-IV-1：允许自动建立 activeRunIdRef 锚点的事件类型（旧/迟到事件不得再劫持新 Run）。
const RUN_ANCHOR_EVENT_TYPES = new Set(["run_admitting", "run_admitted", "turn_started"]);

// 2026-12-10（审计 SSE-P0-5）：Run 分组后的消息对象按「首条消息 + 参与消息引用」缓存。
// 每个 token / 工具进度都会触发 ChatPanel 重渲染；若每次 render 都新建 m，
// React.memo 的 `previous.m === next.m` 永远不成立，整屏历史消息会被击穿。
const groupedMessageCache = new WeakMap();
function sameGroupingSignature(previous, next) {
  if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i += 1) {
    if (previous[i] !== next[i]) return false;
  }
  return true;
}
// 提问卡片的时间窗口兜底（服务端 ASK_TIMEOUT_MS = 24 小时，正常由事件里的 expiresAt 给出）：
// 缺少 expiresAt 时按同一口径计时，到期把卡片置为已超时，不再留下点得动却必然 404 的死卡片。
// 2026-11-23：30 分钟 → 24 小时（用户拍板「一直等待」，与 askAssumeTimeoutMs 对齐）。
const ASK_TIMEOUT_FALLBACK_MS = 24 * 60 * 60 * 1000;
const MAX_VISIBLE_MESSAGES = 120;
const MESSAGE_PAGE_SIZE = 80;
const COMPOSER_COMMANDS = [
  { insert: "/goal ", label: "设置长期目标", hint: "为当前会话设定跨轮目标、预算与统计" },
  { insert: "/compact", label: "压缩上下文", hint: "保留摘要并缩短当前 Pi 会话" },
  { insert: "/new", label: "新建会话", hint: "在当前项目下创建独立会话" },
  { insert: "/chat", label: "切换到 Chat", hint: "只读检索知识库、Skills 和工作区资料" },
  { insert: "/agent", label: "切换到 Agent", hint: "执行任务、调用工具并生成产物" },
  { insert: "/review", label: "切换到 Review", hint: "按规范审查材料，先生成报告和副本" },
  { insert: "/team ", label: "团队模式", hint: "本轮要求必须使用专家团队（Work/Review，先建 ≥2 个任务）" },
  { insert: "/plan ", label: "计划模式（只读）", hint: "先只读规划，确认后用 /plan run 执行；/plan cancel 取消" },
  { insert: "/help", label: "查看输入帮助", hint: "显示 /、@、#、& 与 /team、/plan 的使用方式" },
];
const THINKING_OPTIONS = [
  { id: "default", label: "跟随默认", shortLabel: "默认", desc: "沿用当前模型/项目默认的思考档位" },
  { id: "off", label: "关闭", shortLabel: "关闭", desc: "关闭推理，响应最快" },
  { id: "minimal", label: "极简", shortLabel: "极简", desc: "最少推理，适合简单操作" },
  { id: "low", label: "低", shortLabel: "快速", desc: "响应更快，适合简单任务" },
  { id: "medium", label: "标准", shortLabel: "标准", desc: "速度与质量平衡" },
  { id: "high", label: "高", shortLabel: "深度", desc: "适合复杂分析" },
  { id: "xhigh", label: "极高", shortLabel: "极高", desc: "更深的推理，响应更慢" },
  { id: "max", label: "最大", shortLabel: "最大", desc: "使用模型允许的最高档位" },
];
const MODEL_PROVIDER_META = {
  anthropic: { label: "Anthropic", icon: "anthropic" },
  deepseek: { label: "DeepSeek", icon: "deepseek" },
  gemini: { label: "Google", icon: "gemini" },
  google: { label: "Google", icon: "gemini" },
  minimax: { label: "MiniMax", icon: "minimax" },
  "minimax-cn": { label: "MiniMax", icon: "minimax" },
  openai: { label: "OpenAI", icon: "openai" },
  "openai-codex": { label: "OpenAI", icon: "openai" },
  qwen: { label: "Qwen", icon: "qwen" },
  alibaba: { label: "Qwen", icon: "qwen" },
  "opencode-go": { label: "OpenCode Go", icon: "opencode" },
  opencode: { label: "OpenCode Zen", icon: "opencode" },
  "xiaomi-token-plan-cn": { label: "MiMo", icon: "xiaomi" },
  "command-code": { label: "Command Code", icon: "commandcode" },
  "command-code-anthropic": { label: "Command Code", icon: "commandcode" },
  zhipu: { label: "智谱 GLM", icon: "zhipu" },
  zai: { label: "Z.AI", icon: "zhipu" },
  "zai-coding-cn": { label: "Z.AI Coding CN", icon: "zhipu" },
  moonshot: { label: "Moonshot", icon: "moonshot" },
  moonshotai: { label: "Moonshot AI", icon: "moonshot" },
  "moonshotai-cn": { label: "Moonshot AI CN", icon: "moonshot" },
  kimi: { label: "Kimi", icon: "kimi" },
  "kimi-coding": { label: "Kimi For Coding", icon: "kimi" },
  xai: { label: "xAI", icon: "xai" },
  mistral: { label: "Mistral", icon: "mistral" },
  meta: { label: "Meta", icon: "meta" },
  nvidia: { label: "NVIDIA", icon: "nvidia" },
  openrouter: { label: "OpenRouter", icon: "openrouter" },
  huggingface: { label: "Hugging Face", icon: "huggingface" },
  cloudflare: { label: "Cloudflare", icon: "cloudflare" },
  "cloudflare-ai-gateway": { label: "Cloudflare AI Gateway", icon: "cloudflare" },
  "cloudflare-workers-ai": { label: "Cloudflare Workers AI", icon: "cloudflare" },
  "vercel-ai-gateway": { label: "Vercel AI Gateway", icon: "vercel" },
  "amazon-bedrock": { label: "Amazon Bedrock", icon: "bedrock" },
  azure: { label: "Azure OpenAI", icon: "azure" },
  "google-vertex": { label: "Google Vertex AI", icon: "googlecloud" },
};

function modelProvider(model) {
  return String(model?.provider || model?.id || "custom").split("/")[0].toLowerCase() || "custom";
}

function modelProviderMeta(model) {
  const provider = modelProvider(model);
  return MODEL_PROVIDER_META[provider] || { label: provider === "custom" ? "自定义供应商" : provider, icon: "custom" };
}

function prettyModelName(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const bare = raw.split("/").pop();
  const looksLikeId = !/\s/.test(bare) && /^[a-z0-9][a-z0-9._-]*$/i.test(bare) && (/[-_]/.test(bare) || bare === bare.toLowerCase());
  if (!looksLikeId) return bare;
  return bare.replace(/[-_]+/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

function modelDisplayName(model) {
  if (!model) return "按 Pi 配置";
  return prettyModelName(model.name || String(model.id || "").split("/").slice(1).join("/") || model.id);
}

function eventMessageText(value, fallback = "") {
  if (typeof value === "string") return value.trim() || fallback;
  if (value && typeof value === "object") {
    for (const key of ["message", "error", "detail", "text"]) {
      const nested = eventMessageText(value[key], "");
      if (nested) return nested;
    }
    try { return JSON.stringify(value); } catch { return fallback; }
  }
  return value == null ? fallback : String(value);
}

/**
 * 供应商缩写：未知供应商不再显示一个没有信息量的圆点，而是显示可辨认的首字母
 * （command-code → CC，xiaomi-token-plan-cn → XT），并按名称取稳定色相。
 */
function providerInitials(provider) {
  const parts = String(provider || "").split(/[^a-z0-9]+/i).filter(Boolean);
  if (!parts.length) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function providerHue(provider) {
  const text = String(provider || "");
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 360;
  return hash;
}

function ModelProviderMark({ model, size = 18 }) {
  const provider = modelProvider(model);
  const meta = modelProviderMeta(model);
  const known = meta.icon !== "custom";
  const fontSize = Math.max(9, Math.round(size * 0.52));
  return (
    <span
      className={`model-provider-mark provider-${provider}${known ? "" : " provider-initials"}`}
      style={known ? { width: size, height: size } : { width: size, height: size, fontSize, background: `hsl(${providerHue(provider)} 46% 42%)` }}
      aria-hidden="true"
      title={meta.label}
    >
      {known ? <ProviderIcon provider={meta.icon} size={Math.max(11, size - 4)} /> : providerInitials(provider)}
    </span>
  );
}

// 模型行：选择区 + 收藏按钮分开，键盘焦点与点击区域互不干扰；
// 能力标签统一走 modelCapabilityLabel（真实元数据）。
function ModelOptionRow({ model, current, favorite, onPick, onToggleFavorite }) {
  const unavailable = model.available === false;
  return (
    <div className={`model-option-row ${current ? "active" : ""} ${unavailable ? "disabled" : ""}`}>
      <button
        type="button"
        className="ct-pop-item model-option"
        onClick={() => { if (!unavailable) onPick(model.id); }}
        title={unavailable ? `${model.id}（当前不可用）` : model.id}
        disabled={unavailable}
      >
        <ModelProviderMark model={model} size={17} />
        <span><strong>{modelDisplayName(model)}</strong><small>{modelCapabilityLabel(model)} · {model.id}</small></span>
        {unavailable && <span className="model-unavailable-badge" title="当前不可用：供应商缺少密钥、无模型权限或网络不可达（可在设置里配置后重新扫描）">不可用</span>}
        {current && <Icon name="check" size={12} />}
      </button>
      <button
        type="button"
        className={`model-fav-btn ${favorite ? "active" : ""}`}
        onClick={(event) => { event.stopPropagation(); onToggleFavorite(model.id); }}
        aria-pressed={favorite}
        aria-label={favorite ? `取消收藏 ${modelDisplayName(model)}` : `收藏 ${modelDisplayName(model)}`}
        title={favorite ? "取消收藏（仅存本机偏好）" : "收藏（仅存本机偏好，不复制密钥）"}
      >
        <Icon name="star" size={12} />
      </button>
    </div>
  );
}

// 空白态按模式给可执行示例：Chat 是只读检索，不能把"改文件"当默认引导，
// 否则用户会在只读模式下发一条注定要转 Agent 的指令。Work/Review 才给出
// 会写文件的示例，并同时说明影响范围与验收方式（对应主路径）。
const EMPTY_EXAMPLES = {
  chat: {
    title: "Chat · 只读问答与资料检索",
    steps: ["选好工作区和资料", "直接提问或 @ 引用文件", "查看回答，全程不会修改文件"],
    examples: ["总结知识库里关于换乘系数的要点", "对比这两份材料在预算口径上的差异", "工作区里哪些文件提到过“建设时序”？"],
  },
  agent: {
    title: "Work · 执行任务并生成产物",
    steps: ["确认目标工作区和文件", "描述要产出的结果", "按提示审批写入，结束后验收成果"],
    examples: ["把 报告.docx 的一级标题改成红色加粗", "在 数据.xlsx 的 B3 填入 88", "根据 需求.md 生成一份汇报 PPT"],
  },
  review: {
    title: "Review · 按规范审查材料",
    steps: ["打开要审查的材料", "说明审查依据，或让我读取规范库", "确认报告与批注副本，原文默认不动"],
    examples: ["按规范审查 方案.docx，先生成报告和批注副本", "检查 预算表.xlsx 是否符合编制口径", "列出这份方案缺少的必备章节"],
  },
};

// 路径末段：目标标签只显示文件名/目录名，完整路径放 title，避免撑爆输入区。
function pathBaseName(target) {
  const value = String(target || "").replace(/[\\/]+$/, "");
  return value.split(/[\\/]/).pop() || value;
}

// 模型能力标签必须来自真实元数据（vision 布尔、contextWindow 数字），
// 不能靠名称里有没有 "vision"/"vl" 猜。
function modelCapabilityLabel(model) {
  if (!model) return "";
  const parts = [];
  if (typeof model.vision === "boolean") parts.push(model.vision ? "支持图片" : "仅文本");
  const contextWindow = Number(model.contextWindow);
  if (contextWindow > 0) parts.push(`${Math.round(contextWindow / 1000)}k 上下文`);
  if (!parts.length) parts.push("能力未标注");
  return parts.join(" · ");
}

const MODEL_RECENT_KEY = "oaw_recent_models";
const MODEL_FAVORITE_KEY = "oaw_favorite_models";
const MAX_RECENT_MODELS = 5;

// 未发送草稿按 thread 保存在 localStorage（v0.12.4）：进入设置/知识库/成果等模块会
// 卸载 ChatPanel，输入框是组件内 state，重挂载就丢了；刷新/重启时 localStorage 让草稿
// 继续可用。按 thread 隔离，切换会话不会把 A 的草稿带到 B，明确发送/新建时才清除。
// 隐私模式/配额受限时读写全部静默降级到内存缓存，不阻断输入。
const DRAFT_CACHE_LIMIT = 20;
const DRAFT_STORAGE_PREFIX = "oaw_draft_v1:";
const DRAFT_INDEX_KEY = "oaw_draft_index_v1";
// 引用 token 与正文分开存：正文键保持旧格式，引用键只存 token（刷新/模块重挂后恢复）。
const DRAFT_REFS_PREFIX = "oaw_draft_refs_v1:";
const draftCache = new Map();
function draftStorage() {
  try {
    const store = typeof window !== "undefined" ? window.localStorage : null;
    return store && typeof store.getItem === "function" && typeof store.setItem === "function" ? store : null;
  } catch {
    return null;
  }
}
function readDraftIndex() {
  try {
    const list = JSON.parse(draftStorage()?.getItem(DRAFT_INDEX_KEY) || "[]");
    return Array.isArray(list) ? list.filter((id) => typeof id === "string" && id).slice(0, DRAFT_CACHE_LIMIT) : [];
  } catch {
    return [];
  }
}
function readDraft(threadId) {
  if (!threadId) return "";
  if (draftCache.has(threadId)) return draftCache.get(threadId);
  let text = "";
  try { text = draftStorage()?.getItem(DRAFT_STORAGE_PREFIX + threadId) || ""; } catch { text = ""; }
  if (text) draftCache.set(threadId, text);
  return text;
}
function writeDraft(threadId, value) {
  if (!threadId) return;
  const text = String(value ?? "");
  const store = draftStorage();
  if (!text) {
    draftCache.delete(threadId);
    try { store?.removeItem(DRAFT_STORAGE_PREFIX + threadId); } catch {}
    const index = readDraftIndex();
    if (index.includes(threadId)) {
      try { store?.setItem(DRAFT_INDEX_KEY, JSON.stringify(index.filter((id) => id !== threadId))); } catch {}
    }
    return;
  }
  // 内存缓存维持 LRU，localStorage 承担刷新恢复；索引用于清理旧草稿，避免无限增长。
  draftCache.delete(threadId);
  draftCache.set(threadId, text);
  while (draftCache.size > DRAFT_CACHE_LIMIT) {
    const stale = draftCache.keys().next().value;
    draftCache.delete(stale);
    try { store?.removeItem(DRAFT_STORAGE_PREFIX + stale); } catch {}
    try { store?.removeItem(DRAFT_REFS_PREFIX + stale); } catch {}
  }
  if (!store) return;
  try {
    store.setItem(DRAFT_STORAGE_PREFIX + threadId, text);
    const index = readDraftIndex();
    const next = [threadId, ...index.filter((id) => id !== threadId)].slice(0, DRAFT_CACHE_LIMIT);
    store.setItem(DRAFT_INDEX_KEY, JSON.stringify(next));
    for (const stale of index.filter((id) => !next.includes(id))) {
      store.removeItem(DRAFT_STORAGE_PREFIX + stale);
      store.removeItem(DRAFT_REFS_PREFIX + stale);
    }
  } catch {}
}

function readDraftReferences(threadId) {
  if (!threadId) return [];
  try {
    const raw = draftStorage()?.getItem(DRAFT_REFS_PREFIX + threadId) || "";
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((item) => item && item.target) : [];
  } catch {
    return [];
  }
}

function writeDraftReferences(threadId, references) {
  if (!threadId) return;
  const list = (Array.isArray(references) ? references : []).filter((item) => item?.target);
  const store = draftStorage();
  if (!store) return;
  try {
    if (!list.length) store.removeItem(DRAFT_REFS_PREFIX + threadId);
    else store.setItem(DRAFT_REFS_PREFIX + threadId, JSON.stringify(list));
  } catch {}
}

function clearDraftReferences(threadId) {
  if (!threadId) return;
  try { draftStorage()?.removeItem(DRAFT_REFS_PREFIX + threadId); } catch {}
}

// v0.12.1：队列按 thread 隔离保存在模块作用域，切会话/模块导航后仍能恢复；
// 刷新页面丢失属于 v0.12.x 已知边界（草稿才做 localStorage，队列不做）。
const QUEUE_CACHE_LIMIT = 20;
const queueCache = new Map();
function readQueueCache(threadId) {
  return threadId ? queueCache.get(threadId) || [] : [];
}
function writeQueueCache(threadId, items) {
  if (!threadId) return;
  if (!items?.length) {
    queueCache.delete(threadId);
    return;
  }
  queueCache.delete(threadId);
  queueCache.set(threadId, items);
  while (queueCache.size > QUEUE_CACHE_LIMIT) {
    queueCache.delete(queueCache.keys().next().value);
  }
}

function readStoredModelList(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(value) ? value.filter((id) => typeof id === "string" && id) : [];
  } catch {
    return [];
  }
}

function writeStoredModelList(key, list) {
  try { localStorage.setItem(key, JSON.stringify(list)); } catch {}
}

// 中心对话区只保留能解释“任务进行到哪一步”的 SSE 事件；高频 token/thinking
// 仍由消息流渲染，避免把每个 token 都变成一条 UI 记录。运行期间展开，完成后
// 自动收成一行，用户仍可点击核对模型请求、工具调用、写入和收尾是否完整。
// 进入执行流的事件类型来自 ../事件展示.js 的注册表（唯一事实来源），
// 不在组件里维护第二份清单。

// 恢复 Pi JSONL 时可能同时存在空 assistant 占位、SSE 重试留下的重复消息，
// 以及同一条最终回复被 assistant_final/run_finished 各写入一次。历史层只做
// 相邻同内容去重，保留原始顺序和真正被工具/用户消息隔开的重复提问。
function historyMessageFingerprint(message) {
  const blocks = Array.isArray(message?.blocks) ? message.blocks : [];
  const compact = (value) => String(value || "").replace(/\s+/g, " ").trim();
  return JSON.stringify({
    role: message?.role || "",
    text: compact(message?.text),
    images: (message?.images || []).map((item) => typeof item === "string" ? item.slice(0, 80) : item?.name || "image"),
    blocks: blocks.map((block) => ({
      type: block?.type || "",
      id: block?.id || "",
      decision: block?.decision || "",
      isError: Boolean(block?.isError),
      text: compact(block?.text),
      name: block?.name || "",
      input: compact(block?.input),
      output: compact(block?.output || block?.result),
      question: compact(block?.question),
      answer: compact(block?.answer),
    })),
    errorText: compact(message?.errorText),
    runId: message?.role === "system" ? message?.runId || "" : "",
    summary: Boolean(message?.summary),
  });
}

function historyMessageScore(message) {
  const blocks = Array.isArray(message?.blocks) ? message.blocks : [];
  return String(message?.text || "").length
    + String(message?.errorText || "").length
    + (message?.images?.length || 0) * 100
    + blocks.reduce((sum, block) => sum + String(block?.text || block?.output || block?.result || block?.question || block?.answer || "").length + 40, 0);
}

/**
 * 助手气泡是否真的有内容。重试/通道回退会为每次失败建立气泡，
 * 失败尝试通常没有正文、图片或可见过程块；这些空气泡不应留在对话流里，
 * 否则一轮失败会堆出多个只剩「复制」的旧式框。
 */
function assistantMessageHasContent(message) {
  if (!message) return false;
  if (String(message.text || "").trim() || message.authoritativeFinalText) return true;
  if ((message.images || []).length) return true;
  return (Array.isArray(message.blocks) ? message.blocks : []).some((block) => {
    if (!block) return false;
    if (block.type === "text" || block.type === "thinking") return Boolean(String(block.text || block.thinking || "").trim());
    if (block.type === "tool") return Boolean(String(block.name || block.input || block.output || block.result || "").trim());
    if (block.type === "subagent") return Boolean(String(block.task || block.activity || block.summary || "").trim());
    return true;
  });
}

export function normalizeHistoryMessages(items) {
  if (!Array.isArray(items)) return [];
  const result = [];
  const assistantFingerprints = new Set();
  for (const message of items) {
    if (!message || !message.role) continue;
    // harness 的轮次/收尾提醒只用于驱动运行边界，不得在恢复会话后显示为“You”消息。
    if (isInternalHarnessMessage(message)) continue;
    const blocks = Array.isArray(message.blocks) ? message.blocks : [];
    const meaningful = Boolean(
      String(message.text || "").trim()
      || (message.images || []).length
      || blocks.length
      || message.memoryProposal
      || message.summary,
    );
    // Pi 的 assistant 空消息只是占位符，恢复时不应占据一条对话记录。
    if (message.role === "assistant" && !meaningful && !message.errorText) continue;
    const previous = result[result.length - 1];
    const fingerprint = historyMessageFingerprint(message);
    // 一次用户提问可能因恢复/重试生成两条相同 assistant 结论，系统提示夹在
    // 中间时不再是“相邻”重复；直到下一条用户消息前，仅合并相同 assistant 结果。
    // 审批/交互/错误提示属于必须保留的操作事实：即使文本相同也不参与去重。
    const preserveInteractive = Boolean(
      message.errorText
      || message.memoryProposal
      || blocks.some((block) => ["approval", "ask", "interaction", "error"].includes(String(block?.type || ""))),
    );
    if (message.role === "assistant" && assistantFingerprints.has(fingerprint) && !preserveInteractive) continue;
    // 运行总结在实时 SSE 和历史 Run 列表中各有一份；同一 run 只保留一个，
    // 避免恢复会话后“本轮结论”挤在一起或重复出现。
    if (message.role === "system" && message.summary && message.runId) {
      const existingIndex = result.findIndex((item) => item.role === "system" && item.summary && item.runId === message.runId);
      if (existingIndex >= 0) {
        if (historyMessageScore(message) > historyMessageScore(result[existingIndex])) result[existingIndex] = message;
        continue;
      }
    }
    if (previous && historyMessageFingerprint(previous) === fingerprint) {
      if (historyMessageScore(message) > historyMessageScore(previous)) result[result.length - 1] = message;
      continue;
    }
    result.push(message);
    if (message.role === "user") assistantFingerprints.clear();
    if (message.role === "assistant") assistantFingerprints.add(fingerprint);
  }
  return associateRunMessages(result);
}

// 事件文案 / 语气 / 阶段统一来自 ../事件展示.js（事件展示注册表），
// 这里不再维护第二份 switch，新增事件只需在注册表登记一次。

// 实时轨迹「有头」的判据：出现这些事件说明 executionFlow 从本轮开始累积，
// 不是被回放窗口截出来的半截。用于刷新/对账时决定是否需要整段恢复 Run 事件。
const RUN_HEAD_FLOW_TYPES = new Set([
  "runtime_connecting", "run_admitting", "run_admitted",
  "capability_plan", "memory_recall_started", "model_request_started", "agent_started",
]);

function appendExecutionFlowEvent(previous, event) {
  if (previous.some((item) => item.key === event.key)) return previous;
  // 逻辑去重：探针用单条 Run 的完整事件恢复后，SSE 回放还会追加同一批生命周期
  // 事件（key 不同）。run_* 按 runId、turn_started 按显式回合号/时间只保留一条，
  // 避免回合指标被双份事件放大；工具事件保留（运行时可能复用 toolCallId）。
  const type = String(event?.type || "");
  const runId = String(event?.data?.runId || "");
  const oncePerRun = ["run_admitted", "run_started", "run_finished", "assistant_final"].includes(type);
  if (oncePerRun || type === "turn_started") {
    const duplicate = previous.some((item) => {
      if (String(item?.type || "") !== type) return false;
      const itemRun = String(item?.data?.runId || "");
      if (runId && itemRun && runId !== itemRun) return false;
      if (type === "turn_started") {
        const turnIndex = Number(event?.data?.turnIndex);
        const itemTurn = Number(item?.data?.turnIndex);
        if (Number.isFinite(turnIndex) && Number.isFinite(itemTurn)) return turnIndex === itemTurn;
        return Boolean(event?.at) && String(item?.at || "") === String(event.at);
      }
      return true;
    });
    if (duplicate) return previous;
  }
  const sameRun = (item) => event.data?.runId ? item.data?.runId === event.data.runId : !item.data?.runId;
  const mergeIndex = [...previous].reverse().findIndex((item) => sameRun(item) && item.type === event.type && ["file_changed", "agent_summary", "agent_queue_update"].includes(event.type));
  if (mergeIndex >= 0) {
    const index = previous.length - 1 - mergeIndex;
    const current = previous[index];
    if (event.type === "file_changed") {
      const files = [...new Set([...(current.data?.files || []), ...(event.data?.files || [])])];
      return previous.map((item, itemIndex) => itemIndex === index ? { ...event, key: current.key, data: { ...current.data, ...event.data, files } } : item);
    }
    return previous.map((item, itemIndex) => itemIndex === index ? { ...current, ...event, key: current.key } : item);
  }
  return [...previous, event].slice(-300);
}

// token 文案统一走 运行轨迹.js 的 formatTokenCount（导入），不再在组件里维护第二份。

// Office 是历史任务/会话的兼容值；用户入口使用 Chat / Work / Review。
function normalizeUiMode(mode) {
  return mode === "review" ? "review" : mode === "office" || mode === "agent" ? "agent" : "chat";
}

function referenceMarker(reference) {
  if (!reference?.target) return "";
  if (reference.kind === "session") return reference.source || "&会话[" + reference.target + "]";
  const kind = reference.kind === "knowledge_dir" ? "知识库目录" : reference.kind === "knowledge" ? "知识库" : reference.kind === "template_dir" ? "模板目录" : reference.kind === "template" ? "模板" : reference.kind === "session" ? "会话" : "文件";
  return reference.source || `@${kind}[${reference.target}]`;
}

/**
 * 规范化标记（2026-11-11-005）：忽略 `source`，按 kind+target 重建结构化标记。
 *
 * 输入区 token 的 `source` 是裸 `@文件名`（选目录时也如此），直接展开会把裸路径
 * 写进 prompt；结构化 `@文件[…]` 才能稳定表达“这是一个引用”，也便于服务端解析。
 */
function canonicalReferenceMarker(reference) {
  if (!reference?.target) return "";
  if (reference.kind === "session") return `&会话[${reference.target}]`;
  const kind = reference.kind === "knowledge_dir" ? "知识库目录"
    : reference.kind === "knowledge" ? "知识库"
      : reference.kind === "template_dir" ? "模板目录"
        : reference.kind === "template" ? "模板"
          : "文件";
  return `@${kind}[${reference.target}]`;
}

function loadEmbeddedMessages(threadId, embedded) {
  if (!embedded || !threadId) return [];
  try {
    const cached = JSON.parse(localStorage.getItem(`oaw_embedded_messages_${threadId}`) || "[]");
    return normalizeHistoryMessages(cached);
  } catch {
    return [];
  }
}

// blocks 辅助：追加/合并思考块
function appendAssistantMessageBoundary(blocks, messageId = "") {
  const arr = [...blocks];
  const id = String(messageId || "");
  // 重连/代际变化会整段回放 message_start：同一 messageId 只落一条边界，
  // 否则会在同一轮中间再插一条，把一轮拆成两块。
  if (id && arr.some((block) => block?.type === "message_boundary" && String(block.id || "") === id)) return arr;
  const last = arr[arr.length - 1];
  // 连续边界（空消息/失败消息）没有可见内容，合并成一条即可。
  if (!arr.length || last?.type === "message_boundary") return arr;
  arr.push({ type: "message_boundary", id: id || newId(), at: Date.now() });
  return arr;
}
// 合并思考块由 ./会话流/流式缓冲.js 统一导出（实时路径与切走暂存共用同一实现）。

function referenceId(kind, target) {
  let hash = 0;
  for (const ch of `${kind}:${target}`) hash = ((hash << 5) - hash + ch.charCodeAt(0)) | 0;
  return `ref_${Math.abs(hash).toString(36)}`;
}

function parseReferenceMarkers(text = "") {
  // F-I-2：统一复用共享解析器（ADR-0029 单一事实源），不再维护第二份引用解析实现。
  return parseUnifiedReferenceMarkers(text);
}

/**
 * 发送前把结构化引用展开成标记文本（计划 2026-11-11-005）。
 *
 * 输入框里只保留用户自己的文字：引用以卡内 token 呈现、由 references 状态承载。
 * 真正发给内核与会话记录的文本仍要带 `@文件[…]` 等标记，否则
 *   - 模型看不到引用；
 *   - 会话 JSONL 里没有标记，重开会话时引用的 chip 无法还原。
 * 已经在正文里的标记不重复追加。
 */
function expandReferenceMarkers(text = "", references = []) {
  const source = String(text || "").trim();
  if (!Array.isArray(references) || !references.length) return source;
  const present = new Set(parseReferenceMarkers(source).map((ref) => ref.id));
  const missing = references
    .filter((ref) => ref?.target && !present.has(ref.id || referenceId(ref.kind || "file", ref.target)))
    .map((ref) => canonicalReferenceMarker(ref))
    .filter(Boolean);
  return [source, ...missing].filter(Boolean).join(" ").trim();
}

// v0.13.2：从已加载的助手消息里提取外部链接（URL 去重，保留首次出现的消息 id）。
// 只做展示与打开/复制，不抓取网页内容，也不执行网页中的指令。
const LINK_URL_PATTERN = /https?:\/\/[^\s<>"'`）)】\]，。；;]+/gi;
function normalizeLinkUrl(raw) {
  return String(raw || "").replace(/[.,;:!?，。；：！？]+$/g, "");
}
export function extractSessionLinks(messages = []) {
  const seen = new Map();
  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    const texts = [message.text, ...(Array.isArray(message.blocks) ? message.blocks : []).map((block) => block?.type === "text" ? block.text : "")];
    for (const text of texts) {
      if (!text) continue;
      for (const match of String(text).matchAll(LINK_URL_PATTERN)) {
        const url = normalizeLinkUrl(match[0]);
        if (!url || seen.has(url)) continue;
        let domain = url;
        try { domain = new URL(url).host || url; } catch {}
        seen.set(url, {
          url,
          domain,
          title: url,
          messageId: message.entryId || message.id || "",
        });
        if (seen.size >= 200) return [...seen.values()];
      }
    }
  }
  return [...seen.values()];
}

export default forwardRef(function ChatPanel({ clientId, threadId, workspace = "", project = null, mapProject = null, creativeCanvas = null, activeModule = "", chartWorkbench = null, focusedPreview = null, frozen = false, agentReady = true, onFileChanged, onMapAction, onDraftChanged, onCanvasChanged, currentDoc, mapContext, models: modelsProp, defaultModel, onModelChange, onAgentEnd, onRunFinished, onOpenRunChanges, onOpenRunArtifacts, historyMessages, historyThreadId = null, historyWindow = null, historyHydrating = false, sessionId = "", onLoadOlderHistory, onReloadHistory, onLinksChange, onNewSession, onOpenFile, referenceFiles = [], sessions = [], unreadByThread = {}, onSelectSession, onSessionChange, onRefreshSessions = () => {}, onDeleteSession, onBatchDeleteSession, onArchiveSession, onBatchArchiveSession, onForkSession, onPinSession, onFreezeSession, embedded = false, compact = false, forcedMode = null, initialReferences = [], contextText = "", panelTitle = "Open Plan", onPromoteToAgent, onModeChange, onPhaseChange, onTaskProgressChange, onOpenWorkspacePopover, onBrowserActivity, onOpenSubagent, onSubagentUpdate, sessionAgentId = "", onTeamChange, onOpenSettings, onOpenModelSettings, canvasOpen = false }, ref) {
  // 会话流 v3（计划 2026-11-14-001 / OAW_TRANSCRIPT_V3，默认关）：
  // 行式过程区 + 运行扫光 + 折叠解析式补偿；关闭时下面的分支完全不生效。
  const transcriptV3 = flag("transcriptV3");
  const [messages, setMessages] = useState(() => loadEmbeddedMessages(threadId, embedded));
  // 2026-12-20：SSE 重连与 prompt 都携带当前 sessionId，服务端据此恢复原会话文件（空闲淘汰/重启后不再新建空会话）。
  const sessionIdRef = useRef(sessionId || "");
  sessionIdRef.current = sessionId || "";
  // 供非渲染事件（重试复用气泡、终态清理）同步读取最新消息，避免依赖异步 state。
  const messagesRef = useRef([]);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  // 2026-12-10（审计 SSE-P1-6）：切工作区后 Run 事件可能来自另一套数据根，
  // 缓存必须清空，避免同名 runId 命中旧工作区的事件。
  useEffect(() => { clearRunEventsCache(); }, [workspace]);
  const [messageWindowSize, setMessageWindowSize] = useState(MAX_VISIBLE_MESSAGES);
  // 草稿按 thread 恢复（交互 3）：模块导航会卸载本组件，重挂载时从缓存取回未发送内容。
  const [input, setInput] = useState(() => readDraft(threadId));
  // 2026-11-29 P0（切片 C）：当前预览提示 chip；切换预览后重新显示，用户可本轮关闭。
  const [previewChipHidden, setPreviewChipHidden] = useState(false);
  useEffect(() => {
    setPreviewChipHidden(false);
  }, [focusedPreview?.tabId, focusedPreview?.path]);
  // v0.12.5：服务端游标续拉更早历史的状态（loading / 已到顶）与滚动锚点。
  const [olderHistory, setOlderHistory] = useState({ loading: false, exhausted: false, status: "" });
  const scrollAnchorRef = useRef(null);
  // "加载更早"回写 historyMessages 时区分「分页追加」与「切换会话」：
  // 追加只需更新消息列表，不能重置可见窗口/滚动位置/运行状态。
  const historyAppendPendingRef = useRef(false);
  // v0.12.6：从某条用户消息编辑重发时，先记录分支点，发送前调用服务端 navigateTree。
  const [pendingBranch, setPendingBranch] = useState(null);
  const pendingBranchRef = useRef(null);
  pendingBranchRef.current = pendingBranch;
  // v0.13.0：长期目标（会话级），由服务端 .oaw/goals 持久化。
  const [goal, setGoal] = useState(null);
  const [goalDetailsSignal, setGoalDetailsSignal] = useState(0);
  // v0.13.7：智能体列表（既有只读端点 /api/agents），供 @ 提及菜单与欢迎卡片建议；
  // 拉取失败保持空数组，两处 UI 各自回退（菜单不弹 / 卡片用静态示例）。
  const [agents, setAgents] = useState([]);
  useEffect(() => {
    let alive = true;
    listAgents()
      .then((data) => { if (alive) setAgents(Array.isArray(data?.agents) ? data.agents : []); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  // v0.13.7：@ 提及触发状态（{ start, query }）；mentionIndex 为键盘高亮位。
  const [mentionState, setMentionState] = useState(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionFiltered = useMemo(
    () => filterAgentsForMention(agents, mentionState?.query || ""),
    [agents, mentionState],
  );
  // 选中候选：把触发区间替换为 `@智能体[名称] ` 标记（与 @文件[…] 同构，发送时解析注入）。
  const pickMention = useCallback((agent) => {
    if (!agent?.name || !mentionState) return;
    const { start, query } = mentionState;
    setInput((previous) => {
      const next = String(previous).slice(0, start) + `@智能体[${agent.name}] ` + String(previous).slice(start + 1 + query.length);
      writeDraft(threadId, next);
      return next;
    });
    setMentionState(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [mentionState, threadId]);
  // 输入变化即写回草稿缓存：模块导航导致的卸载不会丢掉未发送内容。
  const updateInput = useCallback((value) => {
    setInput((previous) => {
      const next = typeof value === "function" ? value(previous) : value;
      writeDraft(threadId, next);
      return next;
    });
  }, [threadId]);
  // ===== 输入区统一面板（D3，ADR-0029）=====
  // flag("composerUnified") 默认关；关闭时 unified 恒为空、不发起 /api/skills 等请求，行为=基线。
  const [composerUnified, setComposerUnified] = useState(false);
  const composerUnifiedRef = useRef(false);
  composerUnifiedRef.current = composerUnified;
  useEffect(() => {
    let active = true;
    const apply = () => { if (active) setComposerUnified(flag("composerUnified") === true); };
    apply();
    flagsReady.then(apply).catch(() => {});
    // 热更接线（2026-11-19-002）：设置页/其他标签页切换开关后重新 apply，不必重挂组件。
    const unsubscribe = subscribeRuntimeFlags(() => apply());
    return () => { active = false; unsubscribe(); };
  }, []);
  // `#` 组技能来源改为 /api/skills（全量已装技能），首次打开带加载态（审查 C-03/C-08）。
  const [skillCatalog, setSkillCatalog] = useState([]);
  const [skillCatalogLoading, setSkillCatalogLoading] = useState(false);
  const skillCatalogLoadedRef = useRef(false);
  const skillCatalogRequestSeqRef = useRef(0);
  // 引用组的 知识库 / 模板 候选：首次切到引用组时懒加载，失败降级为空列表（不影响其它组）。
  const [kbReferenceItems, setKbReferenceItems] = useState([]);
  const [templateReferenceItems, setTemplateReferenceItems] = useState([]);
  const [referenceSourceLoading, setReferenceSourceLoading] = useState(false);
  const referenceSourceLoadedRef = useRef(false);
  // 发送前未识别标记的提示条（不静默降级为普通文字）。
  const [composerNotice, setComposerNotice] = useState(null);
  // v0.13.0：切换会话时读取该会话的长期目标（不存在则隐藏 GoalBar）。
  const refreshGoal = useCallback(async () => {
    if (!sessionId) { setGoal(null); return null; }
    try {
      const result = await getSessionGoal(sessionId);
      setGoal(result?.goal || null);
      return result?.goal || null;
    } catch {
      setGoal(null);
      return null;
    }
  }, [sessionId]);
  useEffect(() => {
    void refreshGoal();
  }, [refreshGoal]);
  // v0.13.2：把助手消息里的外部链接同步给右栏 Links 页签。
  useEffect(() => {
    if (typeof onLinksChange !== "function") return;
    onLinksChange(extractSessionLinks(messages));
  }, [messages, onLinksChange]);
  // 子代理详情实时更新：把最新的子代理 block 推给外层（App 右栏详情按 id 订阅）。
  useEffect(() => {
    if (!onSubagentUpdate) return;
    for (const message of messages) {
      for (const block of (message?.blocks || [])) {
        if (block?.type === "subagent") onSubagentUpdate(threadId, block);
      }
    }
  }, [messages, threadId, onSubagentUpdate]);

  // 发送成功、切换/新建会话、执行斜杠命令时才清空草稿。
  const clearInput = useCallback(() => {
    writeDraft(threadId, "");
    setInput("");
  }, [threadId]);
  const [references, setReferences] = useState(() => readDraftReferences(threadId));
  // 本轮引用 token 与草稿引用一起清；发送失败时由 restoreDraft 恢复。
  const clearReferences = useCallback(() => {
    setReferences([]);
    clearDraftReferences(threadId);
  }, [threadId]);
  const [histOpen, setHistOpen] = useState(false); // 会话历史抽屉（默认隐藏，点击展开）
  const [images, setImages] = useState([]);
  const [attachments, setAttachments] = useState([]); // 非图片附件
  // 图片去重/数量上限需要在异步压缩期间拿到最新清单，避免连续粘贴时重复加入。
  const imagesRef = useRef([]);
  const imageQueueRef = useRef(Promise.resolve());
  useEffect(() => { imagesRef.current = images; }, [images]);
  const [busy, setBusy] = useState(false);
  // v0.13.1：Run 收口后刷新 Goal 统计（轮次/Token/预算状态），无需用户重开会话。
  const previousBusyRef = useRef(false);
  useEffect(() => {
    const wasBusy = previousBusyRef.current;
    previousBusyRef.current = Boolean(busy);
    if (wasBusy && !busy) void refreshGoal();
  }, [busy, refreshGoal]);
  const [stopping, setStopping] = useState(false);
  const [connected, setConnected] = useState(false);
  const [models, setModels] = useState(modelsProp || []);
  const [model, setModel] = useState("");
  const [modelVision, setModelVision] = useState(false);
  const [modelMsg, setModelMsg] = useState("");
  // 计划 007 块 C：模型自动变化（通道回退 / 其他窗口切换）必须是持久提示并给“切回”入口——
  // 旧实现 4 秒后消失，用户会误以为“模型自己变了”。
  const [modelFallbackNotice, setModelFallbackNotice] = useState(null); // { from, to, kind: "fallback" | "external" }
  // 本窗口主动切换的时间与目标：用于区分“我点的”与“别处改的”，避免把自己的切换也报成异常。
  const localModelSwitchRef = useRef({ at: 0, target: "" });
  // 阶段 4.4：最近一次地图可视化（来自 map_action 事件）。用于结果区提示
  // "已在地图上显示（临时，未保存）"——临时层不落盘，Run 的 artifacts 为空，
  // 用户会问"我刚画的那层呢"。这里只做展示与引导保存，不改事件链路。
  const [lastMapVisual, setLastMapVisual] = useState(null);
  // 地图可视化的就地提示（如"保存需切 Work"）：显示在提示条内，比工具栏的 modelMsg 更醒目。
  const [mapVisualHint, setMapVisualHint] = useState("");
  // 运行中切换模型会排队到本轮结束（Pi 会话不支持中途换模型）：这里记住"待切换"的目标，
  // 收到 model_switched(effective=now) 后再清掉。
  const [pendingModel, setPendingModel] = useState("");
  // 2026-12-15-003：modelMsg 统一调度——单一定时器 + 持久提示引用。
  // 持久提示（排队/回退/失败）不自动消失；短时提示到期时若有持久提示则恢复之，否则才清空。
  const modelMsgTimerRef = useRef(null);
  const persistentModelMsgRef = useRef("");
  const clearModelMsgTimer = () => {
    if (modelMsgTimerRef.current) {
      window.clearTimeout(modelMsgTimerRef.current);
      modelMsgTimerRef.current = null;
    }
  };
  const scheduleModelMsgClear = (durationMs) => {
    clearModelMsgTimer();
    if (!(Number(durationMs) > 0)) return;
    modelMsgTimerRef.current = window.setTimeout(() => {
      modelMsgTimerRef.current = null;
      setModelMsg(persistentModelMsgRef.current || "");
    }, durationMs);
  };
  const showModelMsg = (text, { durationMs = 0, persistent = false } = {}) => {
    clearModelMsgTimer();
    const value = String(text ?? "");
    if (persistent) {
      persistentModelMsgRef.current = value;
      setModelMsg(value);
      return;
    }
    setModelMsg(value);
    if (durationMs > 0) scheduleModelMsgClear(durationMs);
  };
  const clearModelMsg = () => {
    clearModelMsgTimer();
    persistentModelMsgRef.current = "";
    setModelMsg("");
  };
  const [modelCounts, setModelCounts] = useState({ available: 0, configured: 0 });
  const [compacting, setCompacting] = useState(false);
  const [approvalMode, setApprovalModeState] = useState(() => localStorage.getItem(APPROVAL_MODE_KEY) === "auto" ? "auto" : "ask");
  const [approvalModeSaving, setApprovalModeSaving] = useState(false);
  const [editMode, setEditMode] = useState(() => {
    const saved = localStorage.getItem(MODE_KEY);
    return forcedMode ? normalizeUiMode(forcedMode) : normalizeUiMode(saved);
  }); // Chat 只读检索 / Agent 完整执行与产出
  const [lastPrompt, setLastPrompt] = useState(null);
  const [effort, setEffort] = useState(readInitialThinkingEffort); // Pi 标准推理档位：default/off/minimal/low/medium/high/xhigh/max
  const [modelOpen, setModelOpen] = useState(false); // 模型选择浮层
  // 模型弹层曾用 right:0 贴着窄触发器向左伸，在 1440px 三栏布局下被
  // .center-chat-slot 的 overflow:hidden 裁掉左侧（交接文档问题 2）。改为
  // Portal 到 body + 视口定位：先按触发器算位置，再按可用空间夹取边界。
  const modelTriggerRef = useRef(null);
  const modelPopRef = useRef(null);
  const [modelPopRect, setModelPopRect] = useState(null);
  const [modelQ, setModelQ] = useState(""); // 模型搜索
  // 模型选择收敛为“当前 / 最近 / 收藏 / 全部搜索”：最近与收藏只存本地轻量偏好，
  // 不复制密钥或凭据；完整列表仍保留为可展开的高级入口。
  const [recentModels, setRecentModels] = useState(() => readStoredModelList(MODEL_RECENT_KEY));
  const [favoriteModels, setFavoriteModels] = useState(() => readStoredModelList(MODEL_FAVORITE_KEY));
  const [allModelsOpen, setAllModelsOpen] = useState(false);
  // 供应商过滤（2026-11-03）：弹层顶部供应商条显式切换，默认「全部」。
  const [modelProviderFilter, setModelProviderFilter] = useState("all");
  // 2026-11-11-002 D3：模型浮层的“管理/添加模型与供应商”入口；优先走专用回调，退化到设置入口。
  const openModelSettings = (mode = "manage") => {
    setModelOpen(false);
    if (onOpenModelSettings) onOpenModelSettings(mode);
    else onOpenSettings?.("providers");
  };
  // 目标上下文里的当前文件可以按轮移除：移除只影响本轮的 [当前打开文件] 注入，
  // 不改变真正打开的文件，也不代表授权写入。
  const [contextFileDismissed, setContextFileDismissed] = useState(false);
  const [agentPhase, setAgentPhaseState] = useState("");
  const agentPhaseRef = useRef("");
  const setAgentPhase = useCallback((next) => {
    const value = typeof next === "function" ? next(agentPhaseRef.current) : next;
    if (Object.is(agentPhaseRef.current, value)) return;
    agentPhaseRef.current = value;
    setAgentPhaseState(value);
  }, []);
  const [historyLoading, setHistoryLoading] = useState(false);
  // B02：执行过程显示由外观设置驱动（compact | expanded | hidden），走共享订阅立即生效；
  // 旧版独立的 oaw_execution_flow_hidden 已由 界面外观.js 一次性迁移。
  const appearance = useAppearance();
  const setAppearance = useAppearanceSetter();
  const flowHidden = appearance.activityDisplay === "hidden";
  const setFlowHidden = useCallback((next) => {
    setAppearance({ activityDisplay: next ? "hidden" : "compact" });
  }, [setAppearance]);
  // 2026-11-19（用户裁定）：结束后一律默认折叠，不被「活动显示」设置绕过——
  // 《会话流前端规范》§2 与 ADR 0014 §4.2 是硬约束；activityDisplay 只控制
  // 过程区「常显 / 隐藏（保留流内恢复入口）」，不再提供「默认展开」。
  const flowDefaultExpanded = false;
  // runState 必须在首次被引用（下方长任务降噪 effect 的依赖数组）之前声明；
  // 2026-12-12：工作区未提交改动把引用提前到了声明之前，导致 TDZ 白屏，这里前移声明。
  const [runState, setRunState] = useState({ status: "idle", runId: null, artifacts: [], references: [], task: null, mode: "chat" });
  const runStateRef = useRef(runState);
  runStateRef.current = runState;
  // 2026-12-16 F-II：服务端上下文快照重拉触发器（模型切换 / 压缩 / 分支 / stream_resync）。
  const [usageRefreshTick, setUsageRefreshTick] = useState(0);
  const usageRequestSeqRef = useRef(0);
  // 2026-12-16 F-II（复验补充）：用量 SSE 事件版本。快照请求发出后若有更新的用量事件
  // 到达，该慢快照可能早于新事件，回来时不得覆盖新值（含运行结束后才返回的延迟快照）。
  const usageEventVersionRef = useRef(0);
  // 批次 2 / C2：长任务自动降噪。连续运行超过 60 秒或本轮回合数超过 20 时，
  // 临时把脉冲类动画压到「克制」档；任务结束/切换会话立即恢复，不写用户设置。
  // 用户显式选 calm/off 时不干预（off 已是最强降级，calm 无需再降）。
  useEffect(() => {
    const live = Boolean(busy) || LIVE_RUN_STATUSES.has(String(runState.status || ""));
    if (!live) {
      setTransientMotionLevel("");
      return undefined;
    }
    if (appearance.motionLevel !== "full") {
      setTransientMotionLevel("");
      return undefined;
    }
    const startedAt = Date.now();
    const tick = () => {
      const longRunning = Date.now() - startedAt >= 60_000;
      const manyTurns = Number(statusUsageRef.current?.turnCount || 0) > 20;
      setTransientMotionLevel(longRunning || manyTurns ? "calm" : "");
    };
    tick();
    const timer = window.setInterval(tick, 5000);
    return () => {
      window.clearInterval(timer);
      setTransientMotionLevel("");
    };
  }, [busy, runState.status, appearance.motionLevel]);
  // 弹层定位：以触发器为锚点向上展开（原本 bottom:34px 的语义），
  // 再按视口与安全边距夹取，保证任何一栏布局下四边都在可视范围内。
  const positionModelPop = useCallback(() => {
    const trigger = modelTriggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const width = Math.min(360, Math.max(280, window.innerWidth - margin * 2));
    // 高度必须真正夹住：展开「全部模型」（100+ 行）时弹层会长到数千像素，
    // 外层没有高度上限就会被撑开、顶出屏幕（列表自身的 max-height 挡不住）。
    const spaceAbove = rect.top - margin - 6;
    const spaceBelow = window.innerHeight - rect.bottom - margin - 6;
    const flip = spaceAbove < 200 && spaceBelow > spaceAbove;
    const maxHeight = Math.max(180, Math.min(flip ? spaceBelow : spaceAbove, window.innerHeight - margin * 2));
    const left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin));
    setModelPopRect({
      left,
      width,
      maxHeight,
      // 默认向上展开；上方空间不够（触发器贴顶）时改为向下展开。
      bottom: flip ? undefined : Math.max(margin, window.innerHeight - rect.top + 6),
      top: flip ? Math.round(rect.bottom + 6) : undefined,
    });
  }, []);
  // 交互 7：模型菜单此前只能靠再次点触发器关闭，Escape 与外部点击都无效。
  // 统一为：Escape 关闭并把焦点还给触发器；指针落在弹层/触发器之外时关闭。
  useEffect(() => {
    if (!modelOpen) return undefined;
    positionModelPop();
    const onKeyDown = (event) => {
      if (event.key !== "Escape") return;
      setModelOpen(false);
      requestAnimationFrame(() => modelTriggerRef.current?.focus());
    };
    const onPointerDown = (event) => {
      const target = event.target;
      if (modelPopRef.current?.contains(target) || modelTriggerRef.current?.contains(target)) return;
      setModelOpen(false);
    };
    const onReflow = () => positionModelPop();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
    };
  }, [modelOpen, positionModelPop]);
  const closeModelPop = useCallback(({ returnFocus = true } = {}) => {
    setModelOpen(false);
    if (returnFocus) requestAnimationFrame(() => modelTriggerRef.current?.focus());
  }, []);
  const [todoItems, setTodoItems] = useState([]);
  // todo 快照基线：{ runId, seq }。按 runId + 单调序号（todoSeq）隔离，重连/追赶时丢弃旧快照，
  // 避免旧快照覆盖新状态，也避免上一 Run 的高版本拒绝新 Run 的 v1。
  const todoSyncRef = useRef(null);
  // 终态 todo 已恢复的 thread：历史水合完成时若仍指向本 thread，不得清空 todoItems
  //（探测终态恢复与历史水合是两个并发请求，竞态下后者会把前者刚写回的清单抹掉）。
  const terminalTodoThreadRef = useRef(null);
  const [executionEvents, setExecutionEvents] = useState([]);
  const executionEventsRef = useRef([]);
  // 方案 2026-12-04-001 §4.1：输入卡下方状态栏的 TTFT（轮末会被 finalize 覆盖，
  // 运行中靠活动探针快照先给一次，避免「首字已出但指标空白」）。
  const [statusTtftMs, setStatusTtftMs] = useState(null);
  // token/s 的分母：本轮首个→末个正文 delta 的时间跨度（含工具停顿，只作整轮平均）。
  const statusStreamRef = useRef({ runId: "", firstAt: 0, lastAt: 0 });
  // 本轮用量实时累计：每个回合结束时把该回合最后一条 stats 并入本轮。
  // 不依赖 runSummary.events（历史/回放常缺失），保证每轮收口就能看到「本轮 tok · 缓存命中」。
  const statusUsageRef = useRef({ runId: "", turn: null, total: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, turnCount: 0 });
  const [statusRunUsage, setStatusRunUsage] = useState(null);
  const resetStatusUsage = useCallback(() => {
    statusUsageRef.current = { runId: "", turn: null, total: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, turnCount: 0 };
    setStatusRunUsage(null);
  }, []);
  const flushStatusTurn = useCallback(() => {
    const usage = statusUsageRef.current;
    if (!usage.turn) return;
    usage.total += Number(usage.turn.total) || 0;
    usage.input += Number(usage.turn.input) || 0;
    usage.cacheRead += Number(usage.turn.cacheRead) || 0;
    usage.cacheWrite += Number(usage.turn.cacheWrite) || 0;
    usage.output += Number(usage.turn.output) || 0;
    usage.turnCount += 1;
    usage.turn = null;
    setStatusRunUsage({
      runId: usage.runId,
      total: usage.total,
      input: usage.input,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      output: usage.output,
      turnCount: usage.turnCount,
    });
  }, []);
  const executionEventQueueRef = useRef([]);
  const executionEventTimerRef = useRef(null);
  const replaceExecutionEvents = useCallback((nextOrUpdater) => {
    if (executionEventTimerRef.current) {
      clearTimeout(executionEventTimerRef.current);
      executionEventTimerRef.current = null;
    }
    executionEventQueueRef.current = [];
    const next = typeof nextOrUpdater === "function" ? nextOrUpdater(executionEventsRef.current) : nextOrUpdater;
    executionEventsRef.current = next || [];
    setExecutionEvents(executionEventsRef.current);
  }, []);
  const enqueueExecutionEvent = useCallback((event) => {
    executionEventQueueRef.current.push(event);
    if (executionEventTimerRef.current) return;
    executionEventTimerRef.current = window.setTimeout(() => {
      executionEventTimerRef.current = null;
      let next = executionEventsRef.current;
      for (const item of executionEventQueueRef.current.splice(0)) next = appendExecutionFlowEvent(next, item);
      replaceExecutionEvents(next);
    }, 80);
  }, [replaceExecutionEvents]);
  // 工具参数流式进度（2026-12-08 用户反馈“写 HTML 时像卡住”）：
  // Pi 的 toolcall_delta 只带 deltaLength、不带内容，前端按 toolCallId 累加字符数，
  // 在活动行显示「正在写入文件 +N 字符」；tool_start 到达后清空，交给真实工具行（带路径/内容长度）。
  const [pendingToolProgress, setPendingToolProgress] = useState(null);
  const pendingToolProgressRef = useRef(null);
  const pendingToolProgressTimerRef = useRef(null);
  const publishPendingToolProgress = useCallback((next) => {
    pendingToolProgressRef.current = next;
    if (pendingToolProgressTimerRef.current) return;
    pendingToolProgressTimerRef.current = window.setTimeout(() => {
      pendingToolProgressTimerRef.current = null;
      setPendingToolProgress(pendingToolProgressRef.current);
    }, 80);
  }, []);
  const clearPendingToolProgress = useCallback(() => {
    pendingToolProgressRef.current = null;
    if (pendingToolProgressTimerRef.current) {
      window.clearTimeout(pendingToolProgressTimerRef.current);
      pendingToolProgressTimerRef.current = null;
    }
    setPendingToolProgress(null);
  }, []);
  /** 工具真正开始时取走流式字符数（id 匹配才认），并清空活动行的预备态。 */
  const takePendingToolProgress = useCallback((toolCallId) => {
    const pending = pendingToolProgressRef.current;
    const id = String(toolCallId || "");
    const matched = pending && (!pending.toolCallId || !id || pending.toolCallId === id)
      ? Number(pending.chars || 0)
      : 0;
    clearPendingToolProgress();
    return matched;
  }, [clearPendingToolProgress]);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  // v0.13.8：离开底部期间累计的新助手消息数；回底或滚到底清零（TurnRail 配套）。
  const [unreadBelow, setUnreadBelow] = useState(0);
  const assistantSeenCountRef = useRef(null); // 最后一条助手消息 id（未读判定基准）
  // 本轮系统提示（上下文压缩 / 文件变更等）：聚合为一条可展开摘要，
  // 不再往对话流里逐条堆气泡——那些气泡既不会随回合结束清理，刷新回放时还会重复出现。
  const [systemNotes, setSystemNotes] = useState([]);
  const pushSystemNote = useCallback((note) => {
    const key = String(note?.key || "").trim();
    if (!key) return;
    setSystemNotes((list) => {
      const index = list.findIndex((item) => item.key === key);
      if (index >= 0) {
        const next = [...list];
        next[index] = { ...next[index], ...note, count: Number(next[index].count || 1) + 1 };
        return next;
      }
      return [...list, { ...note, count: 1 }].slice(-40);
    });
  }, []);
  const clearSystemNotes = useCallback(() => setSystemNotes([]), []);
  const [queuedMessages, setQueuedMessages] = useState(() => readQueueCache(threadId)); // 当前任务完成后顺序执行
  const [injectedContext, setInjectedContext] = useState([]); // 等待下一轮发送的上下文片段
  // 元素拾取上下文（2026-12-11-001）：卡内只读 chip，发送时展开成 [元素上下文] 文本块。
  const [elementContexts, setElementContexts] = useState([]);
  const elementContextsRef = useRef([]);
  useEffect(() => { elementContextsRef.current = elementContexts; }, [elementContexts]);
  // 模型连接状态：重试中/已恢复（输入框旁小状态点；过程区不再堆这类提示）
  const [connectionNotice, setConnectionNotice] = useState(null);
  const connectionTimerRef = useRef(null);
  // 地图草稿批次摘要累计（方案 2026-11-18-002 A4）：batchId → {count, names, demo, action}。
  const draftBatchNotesRef = useRef(new Map());
  const [busyInputMode, setBusyInputMode] = useState("queue"); // "queue" | "context"
  const [composerMenu, setComposerMenu] = useState(null);
  const [composerIndex, setComposerIndex] = useState(0);
  // 输入栏「+」聚合菜单：图片 / 文件 / 当前地图视图（2026-11-03 输入栏收敛）
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const addMenuRef = useRef(null);
  const [mcpServers, setMcpServers] = useState([]); // `#` 提及：插件候选（按需拉取）

  // 「+」菜单：点击外部或按 Esc 关闭
  useEffect(() => {
    if (!addMenuOpen) return undefined;
    const onPointerDown = (event) => {
      if (!addMenuRef.current?.contains(event.target)) setAddMenuOpen(false);
    };
    const onKeyDown = (event) => { if (event.key === "Escape") setAddMenuOpen(false); };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [addMenuOpen]);

  useEffect(() => { onModeChange?.(normalizeUiMode(editMode)); }, [editMode, onModeChange]);
  useEffect(() => { onPhaseChange?.(busy ? (agentPhase || "正在处理") : ""); }, [agentPhase, busy, onPhaseChange]);
  const bodyRef = useRef(null);
  const followLatestRef = useRef(true);
  // 2026-11-24：最近一次“程序跟底”的目标 scrollTop。程序滚动触发的 scroll 事件
  // 不能反过来把跟尾意图判成阅读——流式内容在 scrollTop 落位后继续增高，onScroll
  // 重算距离会超过 40px 阈值，导致每个 token 都退出跟尾（用户只能反复点“回到底部”）。
  const lastPinTopRef = useRef(-1);
  // v0.12.5：历史分页状态随会话/服务端窗口重置；“加载更早”后恢复滚动锚点，
  // 避免用户正在看第 300 条时被新插入的旧消息顶到列表底部。
  // 切会话：完全重置分页状态与提示文案。
  useEffect(() => {
    setOlderHistory({ loading: false, exhausted: false, status: "" });
    // 切换会话：状态栏指标属于上一轮，必须一起清空，否则新会话会显示旧轮数字。
    setStatusTtftMs(null);
    statusStreamRef.current = { runId: "", firstAt: 0, lastAt: 0 };
    resetStatusUsage();
  }, [threadId, historyThreadId]);
  // hasMore 变化：只同步 exhausted，保留"已加载 N 条 / 已到最早"这类提示文案。
  useEffect(() => {
    setOlderHistory((state) => (state.exhausted === !historyWindow?.hasMore
      ? state
      : { ...state, exhausted: !historyWindow?.hasMore }));
  }, [historyWindow?.hasMore]);
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    const el = bodyRef.current;
    if (!anchor || !el) return;
    scrollAnchorRef.current = null;
    lastPinTopRef.current = -1;
    // 2026-12-11：历史锚点恢复是程序化定位，不允许被 CSS smooth 变成动画。
    scrollToInstant(el, el.scrollHeight - anchor.height + anchor.top);
  }, [messages, messageWindowSize]);
  // 切回历史会话时恢复上次阅读位置（在消息渲染完成后执行一次）。
  useLayoutEffect(() => {
    const target = pendingScrollRestoreRef.current;
    const el = bodyRef.current;
    if (target == null || !el) return;
    pendingScrollRestoreRef.current = null;
    lastPinTopRef.current = -1;
    // 内容可能还没撑开（图片/表格），夹到有效范围避免被浏览器截断到 0。
    // 2026-12-11：切会话恢复阅读位置同样走瞬时定位，不从旧位置平滑滑一段。
    scrollToInstant(el, Math.min(target, Math.max(0, el.scrollHeight - el.clientHeight)));
    // 2026-11-20 跟底修复：跟随意图改由滚动意图模块统一表达——
    // restoreFollow(recordedTop)：记录值非 null = 用户当时在阅读 → 阅读态；
    // 按钮显隐与未读数由随后的 onScroll 按几何重算。followLatestRef 为镜像。
    const intentFollow = restoreFollow(target);
    const restoreIntent = transcriptV3 ? scrollIntentRef.current : null;
    if (restoreIntent) {
      if (intentFollow) restoreIntent.toBottom();
      else restoreIntent.interrupt();
    }
    followLatestRef.current = intentFollow;
  }, [messages]);
  const assistantIdRef = useRef(null);
  // agent_end 可能先于 run_finished 到达；保留本轮最后一个气泡，
  // 让服务端补发的权威全文继续写入原气泡，避免出现两条结论。
  const lastAssistantIdRef = useRef(null);
  const fileInputRef = useRef(null);
  const attInputRef = useRef(null);
  // streaming 累积缓冲（性能优化：避免每 token setState）
  const streamBufRef = useRef(null);
  const rafRef = useRef(null);
  const toolOutputQueueRef = useRef(new Map());
  const toolOutputRafRef = useRef(null);
  const textRevealRef = useRef(null);
  // 保留已经真正展示到消息气泡中的文本。agent_end 清理动画状态后，
  // run_finished 仍可能补发同一份最终全文，不能因此重新追加一遍。
  const displayedTextRef = useRef(new Map());
  const textRevealRafRef = useRef(null);
  const streamingMsgIdRef = useRef(null);
  // 当前线程已渲染过的提问 askId：服务端握手补发与客户端主动对账可能
  // 同时到达，用它在“同一线程内”去重；切线程时清空，允许重新恢复。
  const liveAskIdsRef = useRef(new Set());
  const stoppingRef = useRef(false);
  // 本轮是否发出过中断请求：中断后到达的 agent_error（SDK 以 "Request aborted" 收尾）
  // 要按中断处理，而不是当成"生成失败"。
  const stopRequestedRef = useRef(false);
  // 本轮是否已经按"中断"收尾：agent_end 常晚于 aborted 到达，早先它会把 busy 再拉回 true，
  // 于是徽记已经写着「已停止生成」，输入区却还停在「中断」——用户以为没停住。
  const roundStoppedRef = useRef(false);
  const stopConfirmTimerRef = useRef(null);
  const agentErrorRef = useRef(false);
  // 2026-12-07-004 A2：本轮是否已收到权威终稿。事件处理器里的 messagesRef 可能晚一帧，
  // 用 ref 判断“终稿已交付”，避免 agent_error/agent_end 把完整答案误标成失败。
  const authoritativeFinalTextRef = useRef("");
  // 2026-12-07-004 A2：本轮初始/复用气泡的同步 id。messagesRef 只在 effect 同步，
  // 冷启动回放/同 batch 注入时 assistant_final 看不到刚创建的 error 气泡；用这个 ref 复用。
  const currentRunBubbleIdRef = useRef("");
  // 页面挂载时刻：用于区分“本轮新建气泡”与“水合历史气泡”（历史 createdAt 早于挂载）。
  const pageMountedAtRef = useRef(Date.now());
  // Phase B：agent_end(settledFinal) 后短暂等待，确认没有 agent_retry 续跑，再落定终稿答案槽。
  const finalSettleTimerRef = useRef(null);
  const queueRef = useRef(readQueueCache(threadId));
  // 2026-12-15-004 B7/B8：队列自动发送防重入与延时防丢，以及跨会话异步回调隔离所需的定时器/最新状态 ref。
  const flushingQueueRef = useRef(false);
  const flushTimerRef = useRef(null);
  const forceReconnectTimerRef = useRef(null);
  // 审查 P2-1：附件跳过提示定时器存 ref，切会话/卸载清理并校验会话一致。
  const attachmentNoticeTimerRef = useRef(null);
  const busyRef = useRef(busy);
  const compactingRef = useRef(compacting);
  // 2026-12-16 返工：压缩请求归属序号；切会话推进序号，旧响应不得覆写/清理当前线程。
  const compactingReqIdRef = useRef(0);
  const frozenRef = useRef(frozen);
  busyRef.current = busy;
  compactingRef.current = compacting;
  frozenRef.current = frozen;
  // 组件挂载状态追踪，防止卸载后更新状态
  const mountedRef = useRef(true);
  // SSE 重连可能重放同一事件；按运行/文件/摘要去重，避免对话栏污染。
  const systemEventKeysRef = useRef(new Set());
  // 每个 SSE 事件都有单调递增的 channel id；重连从游标之后回放，避免旧事件污染当前回合。
  const eventCursorRef = useRef(0);
  const eventCursorsRef = useRef(new Map());
  // SSE 通道代际：Runtime/会话重建后服务端序号从 1 重新开始，游标必须按代际隔离
  const streamIdsRef = useRef(new Map());
  const activeRunIdRef = useRef(null);
  // Agent Teams 只读投影：业务状态只来自 team_* 事件；App 的顶栏 chip / 画布面板共用这份快照。
  const teamRef = useRef(null);
  const onTeamChangeRef = useRef(onTeamChange);
  onTeamChangeRef.current = onTeamChange;
  const teamHydrateKeyRef = useRef("");
  // 2026-11-09（计划 2026-11-09-001）：/team 团队模式 + “建议未采纳”收尾提示。
  const [teamRequired, setTeamRequired] = useState(false);
  // /plan 的 Plan-first 轮：本轮以只读 Chat 工具集生成计划，确认后再在 Work 执行。
  const [planPending, setPlanPending] = useState(false);
  // 标记“正在生成计划”：用于失败/中止时回收 planPending，避免留下空计划。
  const planGeneratingRef = useRef(false);
  // 团队任务是只读投影（teamRef），单独存一份 state 让任务圆环能随 team_* 事件重渲染。
  const [teamSnapshot, setTeamSnapshot] = useState(null);
  const teamSuggestedRunRef = useRef("");
  const teamStartedRunRef = useRef("");
  const emitTeam = useCallback((next, source = "event") => {
    teamRef.current = next || null;
    setTeamSnapshot(next || null);
    try { onTeamChangeRef.current?.(next || null, { source }); } catch {}
  }, []);
  const runtimeConnectingEventRef = useRef(null);
  // 发送请求后立即标记运行态，不能等 React 的 busy 状态提交；
  // 否则首批 run_admitted/model_request_started 事件会被误当成历史事件丢弃。
  const runInProgressRef = useRef(false);
  const agentEventAtRef = useRef(0);
  const streamReadyRef = useRef(null);
  const handshakeDoneRef = useRef(false);
  // SSE 连接会在切换会话时重建。旧 EventSource 即使已经 close，浏览器仍可能
  // 把队列中的最后一条消息回调出来；用代际号挡住旧连接，避免旧会话污染新会话。
  const streamGenerationRef = useRef(0);
  const eventHandlerRef = useRef(null);
  const reconciledRunIdsRef = useRef(new Set());
  // OAW_REPLAY_RECOVER：冷启动 Run 探测与回放缓冲（恢复差异报告 F1/F4，默认关）
  const replayProbeRef = useRef({ pending: false, thread: null });
  const replayBufferRef = useRef([]);
  const replayProbedThreadsRef = useRef(new Set());
  // 2026-12-16 返工（慢 POST 窗口）：按 runId 暂存未登记 Run 事件；锚点确认后只冲刷本轮事件，
  // 未登记旧 Run 的事件在锚点确认时丢弃，合法早到事件（capability_plan/token 等）按原顺序重放。
  const unanchoredEventsRef = useRef(new Map());
  // 2026-12-16 返工：慢 POST 窗口（请求已发出、runId 未返回）内所有带 runId 事件先入缓冲，
  // 防止未登记旧 Run 的 run_admitted 等锚点事件抢先劫持；POST 返回 runId 后仅冲刷本轮事件。
  const awaitingPromptRunRef = useRef(false);
  const flushUnanchoredRunEvents = useCallback((runId) => {
    const id = String(runId || "");
    if (!id) return;
    const buffered = unanchoredEventsRef.current.get(id);
    if (!buffered?.length) return;
    unanchoredEventsRef.current.delete(id);
    for (const ev of buffered) eventHandlerRef.current?.(ev);
  }, []);
  const bindRunAnchor = useCallback((runId) => {
    const id = String(runId || "");
    if (!id) return;
    activeRunIdRef.current = id;
    for (const key of [...unanchoredEventsRef.current.keys()]) {
      if (key !== id) unanchoredEventsRef.current.delete(key);
    }
    flushUnanchoredRunEvents(id);
  }, [flushUnanchoredRunEvents]);
  // 2026-12-08：探测到的活跃 Run 与它的恢复气泡。刷新时水合/探测并发，
  // 两者都要认这份事实，避免水合把 live 降级成 idle（终止按钮消失）。
  const probeLiveRunRef = useRef(null);
  const liveAnchorBubbleIdRef = useRef({ runId: "", id: "" });
  // 2026-12-14（方案 2026-12-14-001）：切走瞬间的流式内容快照与切回恢复计划。
  // frozenThreadRef 由水合/线程 effect 在线程真正切换时写入；restorePlanRef 由
  // 水合生成、由线程 effect 之后的后置 effect 消费（避免被线程 reset 清掉）。
  const frozenThreadRef = useRef(null);
  const restorePlanRef = useRef(null);
  // 本轮是否已用单条 Run 的完整事件恢复过 executionFlow。长 Run 的实时窗口
  // 永远不以 run_admitted 开头，若不记住“已恢复”，900ms 对账会周期性整段替换，
  // 把 80ms 节流队列里刚到的增量清掉（2026-12-08 对抗审查 P1）。
  const runEventsRestoreRef = useRef("");
  const [replayFlagsTick, setReplayFlagsTick] = useState(0); // 开关快照就绪后重跑一次探测
  // 人机协作中枢（D2，ADR-0026，默认关）：{ interactions, interactionReceipts } 只做服务端事实的投影。
  // 开关关闭时以下状态恒为空、不发起任何请求，行为与基线完全一致。
  const [interactionHub, setInteractionHub] = useState(false);
  const [interactions, setInteractions] = useState([]);
  const [interactionReceipts, setInteractionReceipts] = useState([]);
  const [interactionBusyId, setInteractionBusyId] = useState("");
  const interactionHubRef = useRef(false);
  interactionHubRef.current = interactionHub;
  const interactionBusyRef = useRef(false);
  const interactionFetchRef = useRef(0);
  const refreshInteractionsRef = useRef(null);
  // 读取运行开关：mount 时 /api/status 可能未返回，flagsReady 到达后补一次；关闭时保持基线行为。
  useEffect(() => {
    let active = true;
    const apply = () => { if (active) setInteractionHub(flag("interactionHub") === true); };
    apply();
    flagsReady.then(apply).catch(() => {});
    // 热更接线（2026-11-19-002）：设置页/其他标签页切换开关后重新 apply。
    const unsubscribe = subscribeRuntimeFlags(() => apply());
    return () => { active = false; unsubscribe(); };
  }, []);
  // 交互列表对账：进入会话/切线程/开关打开/SSE 重连时用 GET /api/interactions 重建，
  // 刷新或切换会话不丢、不重复（服务端列表是活动交互的唯一事实源）。
  const refreshInteractions = useCallback(async () => {
    if (!interactionHubRef.current) return;
    const fetchToken = ++interactionFetchRef.current;
    const query = `client=${encodeURIComponent(clientId || "")}&thread=${encodeURIComponent(threadId || "")}`;
    try {
      const response = await fetch(`/api/interactions?${query}`, { cache: "no-store" });
      if (!response.ok || fetchToken !== interactionFetchRef.current) return;
      const data = await response.json().catch(() => ({}));
      if (fetchToken !== interactionFetchRef.current) return;
      setInteractions(sortInteractions(normalizeInteractions(Array.isArray(data?.interactions) ? data.interactions : [])));
    } catch {}
  }, [clientId, threadId]);
  refreshInteractionsRef.current = refreshInteractions;
  useEffect(() => {
    interactionFetchRef.current += 1;
    // 空列表时返回原引用，避免开关关闭的基线路径多一次无意义渲染。
    setInteractions((previous) => (previous.length ? [] : previous));
    setInteractionReceipts((previous) => (previous.length ? [] : previous));
    if (!interactionHub) return;
    void refreshInteractions();
  }, [interactionHub, refreshInteractions]);
  // hub 开启后清理历史水合/恢复补进来的旧 pending ask 卡：未决交互只由交互坞/卡片渲染，避免双渲染。
  // 已决（answered/expired）的历史 ask 回执保留，历史回放不受影响。
  useEffect(() => {
    if (!interactionHub) return;
    setMessages((list) => {
      let changed = false;
      const next = list.map((message) => {
        const blocks = message.blocks || [];
        if (!blocks.some((block) => block?.type === "ask" && !block.answer && !block.expired)) return message;
        changed = true;
        return { ...message, blocks: blocks.filter((block) => !(block?.type === "ask" && !block.answer && !block.expired)) };
      });
      return changed ? next : list;
    });
  }, [interactionHub]);
  // ChatPanel 本身持续挂载时，按 thread 保存界面状态，切换子对话不会把原对话的流式内容丢掉。
  const threadCacheRef = useRef(new Map());
  const previousThreadRef = useRef(threadId);
  // 终态 Run 围栏：已收到 run_finished 的 Run，后续迟到的 token/assistant_final/agent_end
  // 一律不再进入消息渲染，避免任务结束后文本继续增长或界面复活成“运行中”。
  const finishedRunIdsRef = useRef(new Set());
  const finishedRunsThreadRef = useRef("");
  const rememberFinishedRun = useCallback((runId) => {
    const id = String(runId || "");
    if (!id) return;
    finishedRunIdsRef.current.add(id);
    if (finishedRunIdsRef.current.size > 240) {
      const first = finishedRunIdsRef.current.values().next().value;
      if (first) finishedRunIdsRef.current.delete(first);
    }
  }, []);
  const seedFinishedRuns = useCallback((thread, items) => {
    const key = String(thread || "");
    if (finishedRunsThreadRef.current !== key) {
      finishedRunIdsRef.current.clear();
      finishedRunsThreadRef.current = key;
    }
    for (const item of Array.isArray(items) ? items : []) {
      const runId = String(item?.runId || "");
      if (runId && ["completed", "failed", "cancelled", "aborted"].includes(String(item?.runStatus || ""))) {
        rememberFinishedRun(runId);
      }
    }
  }, [rememberFinishedRun]);

  const currentMode = MODE_META[normalizeUiMode(editMode)] || MODE_META.chat;
  const selectedModelInfo = models.find((item) => item.id === model) || null;
  const selectedProviderMeta = modelProviderMeta(selectedModelInfo);
  // v0.13.4：只展示模型真实支持的档位；“跟随默认”始终可用。
  const modelThinkingLevels = useMemo(() => {
    const levels = selectedModelInfo?.thinkingLevels;
    return Array.isArray(levels) && levels.length
      ? levels
      : THINKING_OPTIONS.filter((item) => item.id !== "default").map((item) => item.id);
  }, [selectedModelInfo]);
  const thinkingAvailable = useCallback(
    (id) => id === "default" || modelThinkingLevels.includes(id),
    [modelThinkingLevels],
  );
  const availableThinkingOptions = useMemo(
    () => THINKING_OPTIONS.filter((item) => thinkingAvailable(item.id)),
    [thinkingAvailable],
  );
  // 有效档位 = 用户偏好能被当前模型支持就用它，否则按 高 → 标准 → 跟随默认 降级。
  // 降级结果不写回 localStorage（2026-11-07）：之前会把降级结果持久化，从支持 high 的
  // 模型切到只支持 off 的模型（如 Claude Haiku 5.5）再切回来，用户的「高」被永久改掉。
  const effectiveEffort = useMemo(() => {
    if (thinkingAvailable(effort)) return effort;
    return ["high", "medium", "default"].find((id) => thinkingAvailable(id)) || "default";
  }, [effort, thinkingAvailable]);
  const selectedEffort = availableThinkingOptions.find((item) => item.id === effectiveEffort) || availableThinkingOptions[0] || THINKING_OPTIONS[0];
  const selectedEffortIndex = Math.max(0, availableThinkingOptions.findIndex((item) => item.id === selectedEffort.id));
  // 2026-12-16 F-II-3：窗口事实源 = 模型目录 → 服务端运行时快照（runState.usage.contextWindow）→ 统一默认。
  // 旧实现忽略服务端快照且默认 128k 与服务端 1M 分歧 8 倍。
  const usageContextWindow = Number(runState.usage?.contextWindow);
  const selectedContextWindow = Number(selectedModelInfo?.contextWindow)
    || (usageContextWindow > 0 ? usageContextWindow : DEFAULT_CONTEXT_WINDOW);
  const selectedUsage = usageDetails(runState.usage);
  const selectedContextRatio = selectedUsage.state === USAGE_STATE.UNKNOWN ? 0 : Math.min(1, selectedUsage.context / selectedContextWindow);
  // 旧模型的压缩线元数据不得沿用到新窗口：窗口不匹配时忽略快照里的阈值/策略，按当前窗口重算。
  const usageWindowMatches = !(usageContextWindow > 0) || usageContextWindow === selectedContextWindow;
  // 已知模型由 Pi 按 contextWindow 自动压缩；服务端快照存在时优先显示
  // 运行时实际策略，避免前端继续把旧的 78% 固定线展示成真实阈值。
  const selectedCompactThreshold = usageWindowMatches && Number(runState.usage?.compactThreshold) > 0
    ? Number(runState.usage.compactThreshold)
    : Math.max(0, selectedContextWindow - PI_COMPACTION_RESERVE_TOKENS);
  const selectedCompactionMode = usageWindowMatches ? (runState.usage?.compactionMode || "pi-native") : "pi-native";
  // 压缩预算明细：预留空间与"压缩后保留最近多少"，用于浮层里解释压缩线怎么来的
  const selectedCompactionReserve = Number(runState.usage?.compactionReserveTokens) > 0
    ? Number(runState.usage.compactionReserveTokens)
    : PI_COMPACTION_RESERVE_TOKENS;
  const selectedCompactionKeepRecent = Number(runState.usage?.compactionKeepRecentTokens) > 0
    ? Number(runState.usage.compactionKeepRecentTokens)
    : PI_COMPACTION_KEEP_RECENT_TOKENS;
  // 输入卡下方状态栏（方案 2026-12-04-001 §4）：
  //   1) 实时累计（statusRunUsage）——每个回合结束时把该回合最后一条 stats 并入本轮；
  //   2) 落盘回退（statusRunMetrics）——从最近一条带 events 的 runSummary 归约，供历史会话使用。
  // 实时累计不依赖 runSummary.events（回放/历史常缺失），保证每轮结束就能看到本轮用量。
  const statusRunSource = useMemo(() => {
    const list = Array.isArray(messages) ? messages : [];
    // 1) 历史：系统 summary 消息上的 Run 终态 usage 快照。
    //（2026-12-07-006：列表接口会裁剪 events，只靠 stats 会把刷新后的数字算少。）
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const item = list[index];
      if (item?.role !== "system") continue;
      const usage = item?.usage;
      if (usage && Number(usage.totalTokens) > 0) {
        return { runId: String(item.runId || ""), usage };
      }
    }
    // 2) 实时/会话内消息直接带 events；历史 summary 消息也可能带 events。
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const item = list[index];
      if (Array.isArray(item?.events) && item.events.length) {
        return { runId: String(item.runId || ""), events: item.events };
      }
    }
    return null;
  }, [messages]);
  const statusRunMetrics = useMemo(() => {
    if (!statusRunSource) return null;
    if (Array.isArray(statusRunSource.events) && statusRunSource.events.length) {
      const turns = reduceTurnMetrics(statusRunSource.events);
      if (!turns.length) return null;
      const totalTokens = turns.reduce((sum, turn) => sum + (Number.isFinite(turn?.tokens?.total) ? turn.tokens.total : 0), 0);
      return { runId: String(statusRunSource.runId || ""), totals: summarizeTurnMetrics(turns), totalTokens };
    }
    const usage = statusRunSource.usage;
    if (!usage) return null;
    return {
      runId: String(statusRunSource.runId || ""),
      totals: {
        turnCount: null,
        durationMs: null,
        input: Number(usage.input) || 0,
        output: Number(usage.output) || 0,
        cacheRead: Number(usage.cacheRead) || 0,
        cacheWrite: Number(usage.cacheWrite) || 0,
        context: null,
        measuredTurns: Number(usage.statsEvents) || 0,
      },
      totalTokens: Number(usage.totalTokens) || 0,
    };
  }, [statusRunSource]);
  const statusLive = Boolean(busy) || runState.status === "running";
  const statusCacheHitRatio = useMemo(() => {
    const cacheRead = Number(statusRunUsage ? statusRunUsage.cacheRead : statusRunMetrics?.totals?.cacheRead);
    const input = Number(statusRunUsage ? statusRunUsage.input : statusRunMetrics?.totals?.input);
    if (!Number.isFinite(cacheRead) || !Number.isFinite(input)) return null;
    const denominator = input + cacheRead;
    return denominator > 0 ? cacheRead / denominator : null;
  }, [statusRunUsage, statusRunMetrics]);
  // 2026-12-07（方案 2026-12-07-006 §4.1）：本轮用量拆成输入/输出/缓存三数，
  // 不再把 input+cacheRead+cacheWrite 混成一个「本轮 tok」；total 只进 tooltip。
  // 运行中且还没有任何回合收口时留空，避免显示上一轮数字。
  const statusTurnInput = statusRunUsage
    ? statusRunUsage.input
    : (statusLive ? null : statusRunMetrics?.totals?.input);
  const statusTurnOutput = statusRunUsage
    ? statusRunUsage.output
    : (statusLive ? null : statusRunMetrics?.totals?.output);
  const statusTurnCacheRead = statusRunUsage
    ? statusRunUsage.cacheRead
    : (statusLive ? null : statusRunMetrics?.totals?.cacheRead);
  const statusTurnTotal = statusRunUsage?.total > 0
    ? statusRunUsage.total
    : (statusLive ? null : statusRunMetrics?.totalTokens);
  const statusTokensPerSec = useMemo(() => {
    const output = Number(statusRunUsage?.output > 0 ? statusRunUsage.output : statusRunMetrics?.totals?.output);
    const span = statusStreamRef.current;
    if (!Number.isFinite(output) || output <= 0) return null;
    const runId = statusRunUsage?.output > 0 ? statusRunUsage.runId : statusRunMetrics?.runId;
    // 只有分母区间与统计口径指向同一轮时才给速度，避免拿本轮时长除上一轮输出。
    if (!runId || runId !== span.runId) return null;
    const duration = span.lastAt - span.firstAt;
    if (!(duration > 0)) return null;
    return output / (duration / 1000);
  }, [statusRunUsage, statusRunMetrics]);
  // 2026-12-01：对话模型选择器只展示可用模型，并按模型 ID 去重（同一网关双协议配置不重复出现）。
  const usableModels = useMemo(() => {
    const currentProvider = String(model || "").split("/")[0];
    const sorted = [...models].sort((a, b) => (a.provider === currentProvider ? -1 : b.provider === currentProvider ? 1 : 0));
    const seen = new Set();
    const list = [];
    for (const item of sorted) {
      if (!item?.id || item.available === false || item.authError) continue;
      const bare = String(item.id).split("/").pop();
      const gateway = item.gateway || item.provider || "";
      const key = `${gateway}|${bare}`;
      if (!bare || seen.has(key)) continue;
      seen.add(key);
      list.push(item);
    }
    return list;
  }, [models, model]);

  const modelGroups = useMemo(() => {
    const query = modelQ.trim().toLowerCase();
    const groups = new Map();
    for (const item of usableModels) {
      const searchable = `${item.id || ""} ${item.name || ""} ${item.provider || ""}`.toLowerCase();
      if (query && !searchable.includes(query)) continue;
      const provider = modelProvider(item);
      if (modelProviderFilter !== "all" && provider !== modelProviderFilter) continue;
      if (!groups.has(provider)) groups.set(provider, []);
      groups.get(provider).push(item);
    }
    return [...groups.entries()];
  }, [usableModels, modelQ, modelProviderFilter]);

  // 供应商选项：从真实模型目录推导，不写死名单；顺序按名称，数量用于条上小字。
  const providerChoices = useMemo(() => {
    const map = new Map();
    for (const item of usableModels) {
      const id = modelProvider(item);
      if (!map.has(id)) map.set(id, { id, label: modelProviderMeta(item).label, count: 0, sample: item });
      map.get(id).count += 1;
    }
    return [...map.values()].sort((a, b) => String(a.label).localeCompare(String(b.label), "zh"));
  }, [usableModels]);

  // 切换模型时记入“最近”，并在选中失败回退时也记录实际生效的那个。
  const rememberModel = useCallback((id) => {
    if (!id) return;
    setRecentModels((list) => {
      const next = [id, ...list.filter((item) => item !== id)].slice(0, MAX_RECENT_MODELS);
      writeStoredModelList(MODEL_RECENT_KEY, next);
      return next;
    });
  }, []);

  // 模型标识 → 展示名（能查到目录就用名称，否则原样显示 provider/model）。
  const modelDisplayName = useCallback((spec) => {
    // 兼容两种调用方：模型对象（输入栏触发器、弹层）与模型 id 字符串（模型切换提示）。
    // 本函数在组件内遮蔽了模块级同名函数，若只接受字符串，传对象会显示成 "[object Object]"。
    if (spec && typeof spec === "object") {
      return prettyModelName(spec.name || String(spec.id || "").split("/").slice(1).join("/") || String(spec.id || "").trim());
    }
    const value = String(spec || "").trim();
    if (!value) return "";
    const found = (models || []).find((item) => item.id === value);
    return prettyModelName(found?.name || value);
  }, [models]);

  const toggleFavoriteModel = useCallback((id) => {
    if (!id) return;
    setFavoriteModels((list) => {
      const next = list.includes(id) ? list.filter((item) => item !== id) : [id, ...list];
      writeStoredModelList(MODEL_FAVORITE_KEY, next);
      return next;
    });
  }, []);

  // 模型选择分区：搜索时有结果就直接铺全量，无搜索时按 当前/最近/收藏/全部 分区，
  // 每个分区按 id 去重且保留真实元数据标签。
  const modelSections = useMemo(() => {
    const byId = new Map(usableModels.map((item) => [item.id, item]));
    const inFilter = (m) => modelProviderFilter === "all" || modelProvider(m) === modelProviderFilter;
    const pick = (ids) => ids.map((id) => byId.get(id)).filter(Boolean).filter(inFilter);
    if (modelQ.trim()) {
      return [{ key: "search", title: `搜索结果（${modelGroups.reduce((sum, [, list]) => sum + list.length, 0)}）`, items: modelGroups.flatMap(([, list]) => list) }];
    }
    const sections = [];
    const current = (selectedModelInfo && selectedModelInfo.available !== false && !selectedModelInfo.authError)
      ? selectedModelInfo
      : byId.get(model);
    if (current && inFilter(current)) sections.push({ key: "current", title: "当前使用", items: [current] });
    const recent = pick(recentModels.filter((id) => id !== model));
    if (recent.length) sections.push({ key: "recent", title: "最近使用", items: recent });
    const favorites = pick(favoriteModels);
    if (favorites.length) sections.push({ key: "favorites", title: "收藏", items: favorites });
    return sections;
  }, [usableModels, modelGroups, modelQ, model, recentModels, favoriteModels, selectedModelInfo, modelProviderFilter]);

  // 打开的当前文件发生变化时，恢复“本轮带上当前文件”的默认行为。
  useEffect(() => { setContextFileDismissed(false); }, [currentDoc]);

  const composerItems = useMemo(() => {
    if (!composerMenu) return [];
    const query = composerMenu.query.toLowerCase();
    if (composerMenu.symbol === "/") {
      return COMPOSER_COMMANDS.filter((item) => !query || (item.insert + " " + item.label + " " + item.hint).toLowerCase().includes(query));
    }
    if (composerMenu.symbol === "@") {
      return [...new Set(referenceFiles.map((file) => String(file || "").trim()).filter(Boolean))]
        .filter((file) => !query || file.toLowerCase().includes(query))
        .slice(0, 12)
        .map((file) => ({ insert: "@" + file, label: file, hint: "引用当前工作区文件" }));
    }
    if (composerMenu.symbol === "#") {
      // v0.13.4：# 提及分三组：技能 / 插件 / 文件；发送时由 context.mjs 解析为引用。
      const items = [];
      for (const name of (project?.settings?.skills || [])) {
        const value = String(name || "").trim();
        if (value) items.push({ insert: `#技能[${value}]`, label: `技能 · ${value}`, hint: "注入 Skill" });
      }
      for (const server of mcpServers) {
        const value = String(server?.name || server?.id || "").trim();
        if (value) items.push({ insert: `#插件[${value}]`, label: `插件 · ${value}`, hint: "引用 MCP 插件" });
      }
      for (const file of referenceFiles) {
        const value = String(file || "").trim();
        if (value) items.push({ insert: `#文件[${value}]`, label: `文件 · ${value}`, hint: "引用当前工作区文件" });
      }
      return items
        .filter((item) => !query || (item.insert + " " + item.label).toLowerCase().includes(query))
        .slice(0, 18);
    }
    return sessions
      .filter((session) => !query || String(session.title || "").concat(" ", session.label || "", " ", session.id).toLowerCase().includes(query))
      .slice(0, 12)
      .map((session) => ({ insert: "&会话[" + session.id + "]", label: session.title || session.label || "未命名会话", hint: "引用这段历史会话", session }));
  }, [composerMenu, referenceFiles, sessions, project, mcpServers]);

  useEffect(() => {
    if (composerItems.length === 0) setComposerIndex(0);
    else setComposerIndex((index) => Math.min(index, composerItems.length - 1));
  }, [composerItems]);

  // 2026-11-11-005（S1）：`@` 曾同时弹出「文件候选」与「智能体候选」两个面板并互相压住。
  // DESIGN §6 要求任一符号只出现一个面板：候选面板优先，提及面板只在没有候选面板时出现。
  // 键盘处理必须与渲染用同一个判定，否则 Enter 会选中看不见的那一项。
  const composerSuggestOpen = !composerUnified && Boolean(composerMenu && composerItems.length);
  const mentionOpen = !composerUnified && !composerSuggestOpen && Boolean(mentionState && mentionFiltered.length);

  const composerTrigger = (value) => {
    const match = String(value || "").match(/(?:^|\s)([\/@&#])([^\s]*)$/);
    if (!match) return null;
    return { symbol: match[1], query: match[2] || "", start: value.length - match[0].length + (match[0].startsWith(" ") ? 1 : 0) };
  };

  const insertComposerItem = (item) => {
    if (!composerMenu || !item) return;
    // 2026-11-11-005：`@` / `&` / `#` 选中的引用不再写进输入框，只登记成卡内 token；
    // 发送时由 expandReferenceMarkers 展开成标记，气泡再把标记还原成 chip。
    // `/` 命令（insert 以 / 开头）仍按原样插入文本。
    const symbol = composerMenu.symbol;
    let markers = parseReferenceMarkers(item.insert);
    if (!markers.length && symbol === "@") {
      // 目录名这类没有路径分隔符/扩展名的候选也要成为引用，否则又会退化成裸文本。
      const target = String(item.insert || "").replace(/^@/, "").trim();
      if (target) markers = [{ id: referenceId("file", target), kind: "file", target, source: `@${target}` }];
    }
    if (markers.length) {
      setReferences((prev) => [...prev, ...markers.filter((r) => !prev.some((p) => p.id === r.id))]);
      // 去掉刚输入、尚未闭合的触发器（`@…` / `&…` / `#…`），引用改由 token 承载。
      updateInput((value) => value.slice(0, composerMenu.start).replace(/[ \t]+$/, ""));
    } else {
      updateInput((value) => value.slice(0, composerMenu.start) + item.insert + " " + value.slice(value.length));
    }
    setComposerMenu(null);
    setMentionState(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  // ===== 统一面板（flag 开）：单一面板四组，关闭时 hook 恒为空 =====
  const unifiedComposer = useComposerState({
    enabled: composerUnified,
    commands: COMPOSER_COMMANDS,
    files: referenceFiles,
    skills: skillCatalog,
    plugins: mcpServers.map((server) => ({ name: String(server?.name || server?.id || "").trim() })).filter((item) => item.name),
    sessions,
    agents,
    knowledge: kbReferenceItems,
    templates: templateReferenceItems,
  });

  // 旧 `#` 菜单与统一面板的「技能与插件」组共用同一份 MCP 列表（按需拉取一次）。
  // 必须放在 unifiedComposer 声明之后：依赖数组会在 render 期求值，提前引用会触发 TDZ。
  useEffect(() => {
    const wantPlugins = composerUnified ? unifiedComposer.menu?.group === "skill" : composerMenu?.symbol === "#";
    if (!wantPlugins || mcpServers.length) return undefined;
    let cancelled = false;
    fetch("/api/integrations/mcp/servers")
      .then((res) => (res.ok ? res.json() : { servers: [] }))
      .then((data) => { if (!cancelled) setMcpServers(Array.isArray(data?.servers) ? data.servers : []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [composerMenu, composerUnified, unifiedComposer.menu?.group, mcpServers.length]);

  // 切工作区时清空旧技能候选并作废在途请求：防止旧工作区的迟到响应回写新工作区候选。
  useEffect(() => {
    skillCatalogLoadedRef.current = false;
    skillCatalogRequestSeqRef.current += 1;
    setSkillCatalog([]);
    setSkillCatalogLoading(false);
  }, [workspace]);

  // `#` 技能候选：每个工作区首次打开「技能与插件」组时读 /api/skills（不再只读 project.settings.skills）。
  // 按 workspace 重新拉取；请求序号与 workspace 共享 effect 依赖，A→B→A 场景下旧请求不得回写。
  useEffect(() => {
    if (!composerUnified || unifiedComposer.menu?.group !== "skill" || skillCatalogLoadedRef.current) return undefined;
    const requestSeq = ++skillCatalogRequestSeqRef.current;
    const requestWorkspace = String(workspace || "");
    let cancelled = false;
    setSkillCatalogLoading(true);
    fetch(`/api/skills${requestWorkspace ? `?workspace=${encodeURIComponent(requestWorkspace)}` : ""}`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : { skills: [] }))
      .then((data) => {
        if (cancelled || requestSeq !== skillCatalogRequestSeqRef.current) return;
        setSkillCatalog(Array.isArray(data?.skills) ? data.skills.filter((item) => item?.name) : []);
        skillCatalogLoadedRef.current = true;
      })
      .catch(() => {})
      .finally(() => {
        if (cancelled || requestSeq !== skillCatalogRequestSeqRef.current) return;
        setSkillCatalogLoading(false);
      });
    return () => { cancelled = true; };
  }, [composerUnified, unifiedComposer.menu?.group, workspace]);

  // 引用组的知识库 / 模板候选：首次切到引用组时懒加载（各请求失败各自降级为空）。
  useEffect(() => {
    if (!composerUnified || unifiedComposer.menu?.group !== "reference" || referenceSourceLoadedRef.current) return undefined;
    let cancelled = false;
    referenceSourceLoadedRef.current = true;
    setReferenceSourceLoading(true);
    const loadKnowledge = fetch("/api/kb/status", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : { roots: [] }))
      .then(async (status) => {
        const roots = Array.isArray(status?.roots) ? status.roots.slice(0, 3) : [];
        const trees = await Promise.all(roots.map((root) => fetch(`/api/kb/tree?root=${encodeURIComponent(root.index ?? 0)}`, { cache: "no-store" })
          .then((response) => (response.ok ? response.json() : {}))
          .catch(() => ({}))));
        const items = [];
        for (const tree of trees) {
          for (const dir of tree?.dirs || []) items.push({ kind: "knowledge_dir", target: String(dir.path || dir.name || ""), label: String(dir.name || dir.path || "") });
          for (const file of tree?.files || []) items.push({ kind: "knowledge", target: String(file.relPath || file.name || ""), label: String(file.title || file.name || file.relPath || "") });
        }
        return items.filter((item) => item.target);
      })
      .catch(() => []);
    // Phase 0（2026-12-16）：报告模板（sucaiku）置顶、HTML 模板（htmlppt）在后；
    // 显示清晰 title + 分类标识，不再让所有条目都显示为 example.html；
    // 不做 slice(0,40) 截断，14 份交通规划报告模板全部可被 @ 到（搜索过滤由统一面板按 label 匹配）。
    const loadTemplates = fetch("/api/templates", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : { items: [] }))
      .then((data) => mapTemplatesToReferenceItems(Array.isArray(data?.items) ? data.items : []))
      .catch(() => []);
    Promise.all([loadKnowledge, loadTemplates])
      .then(([knowledge, templates]) => {
        if (cancelled) return;
        setKbReferenceItems(knowledge.slice(0, 40));
        setTemplateReferenceItems(templates);
      })
      .finally(() => { if (!cancelled) setReferenceSourceLoading(false); });
    return () => { cancelled = true; };
  }, [composerUnified, unifiedComposer.menu?.group]);

  // 统一面板选中：`/` 命令选中即执行（复用 send() 的命令分支，命令不进消息流）；
  // 文件/知识库/模板/会话引用只登记 token 并清掉触发词，不把 `@文件[…]` 写进正文。
  // 技能/插件/智能体保持原有“插入文本”路径（发送标记由各自逻辑处理）。
  const pickUnifiedComposerItem = (item) => {
    if (!item) return;
    const menu = unifiedComposer.menu;
    unifiedComposer.close();
    if (item.execute === "command") {
      const command = String(item.command || item.insert || "").trim();
      if (!command) return;
      // 2026-12-07：带尾随空格的命令需要参数（/goal <目标>、/team <任务>、/plan <任务>）。
      // 只把命令插入输入框并保留用户已键入的后缀，由用户 Enter 发送；
      // 直接 send(command) 会丢掉参数，导致 /team <任务> 只剩 /team。
      if (/\s$/.test(String(item.insert || ""))) {
        updateInput((value) => applyComposerPick(value, menu, command));
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      // 无参数命令在 send() 内执行并 clearInput()，不会新增用户消息。
      void send(command);
      return;
    }
    const referencePickKinds = ["file", "knowledge", "knowledge_dir", "template", "template_dir", "session", "canvas", "chart"];
    if (menu && item.group === "reference" && referencePickKinds.includes(item.kind)) {
      const markers = parseUnifiedReferenceMarkers(item.insert);
      if (markers.length) {
        setReferences((prev) => [...prev, ...markers.filter((ref) => !prev.some((existing) => existing.id === ref.id))]);
        updateInput((value) => removeComposerTrigger(value, menu));
        requestAnimationFrame(() => {
          const node = textareaRef.current;
          if (!node) return;
          const caret = Math.max(0, Math.min(menu.start, node.value.length));
          node.focus();
          node.setSelectionRange(caret, caret);
        });
        return;
      }
    }
    updateInput((value) => applyComposerPick(value, menu, item.insert));
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  // chip 删除 → 同步删除 textarea 标记（双向同步；文本删除 → chip 由解析 effect 回收）。
  const removeUnifiedReference = (ref) => {
    if (!ref) return;
    setReferences((previous) => previous.filter((item) => item.id !== ref.id));
    updateInput((value) => removeReferenceMarker(value, ref));
  };

  useEffect(() => {
    if (!embedded || lastPrompt || !messages.length) return;
    const lastUser = [...messages].reverse().find((item) => item?.role === "user" && item?.text);
    if (lastUser) setLastPrompt({ text: lastUser.text, references: lastUser.references || [], contextText });
  }, [contextText, embedded, lastPrompt, messages]);

  useEffect(() => {
    if (forcedMode) setEditMode(normalizeUiMode(forcedMode));
  }, [forcedMode]);

  useEffect(() => {
    let cancelled = false;
    getApprovalMode().then((result) => {
      if (cancelled || !["ask", "auto"].includes(result?.mode)) return;
      setApprovalModeState(result.mode);
      localStorage.setItem(APPROVAL_MODE_KEY, result.mode);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const changeApprovalMode = useCallback(async (nextMode) => {
    if (approvalModeSaving || !["ask", "auto"].includes(nextMode)) return;
    const previous = approvalMode;
    setApprovalModeState(nextMode);
    localStorage.setItem(APPROVAL_MODE_KEY, nextMode);
    setApprovalModeSaving(true);
    try {
      await saveApprovalMode(nextMode);
    } catch (error) {
      setApprovalModeState(previous);
      localStorage.setItem(APPROVAL_MODE_KEY, previous);
      const approvalEndpointMissing = /(?:HTTP\s+404|api endpoint not found|cannot\s+(?:patch|post|get)\s+.*approval)/i.test(String(error.message || ""));
      showModelMsg(approvalEndpointMissing
        ? "审批接口不存在：服务端未重启或前后端版本不一致，请重启规聚服务"
        : `审批模式切换失败：${error.message}`, { persistent: true });
    } finally {
      setApprovalModeSaving(false);
    }
  }, [approvalMode, approvalModeSaving]);

  useEffect(() => {
    const mode = normalizeUiMode(editMode);
    if (MODE_META[mode] && !forcedMode) localStorage.setItem(MODE_KEY, mode);
  }, [editMode, forcedMode]);

  const initialReferenceKey = initialReferences.map((r) => `${r.id || ""}:${r.kind || ""}:${r.target || ""}`).join("|");
  const initialReferenceAppliedRef = useRef(false);
  const referencesThreadRef = useRef(threadId);
  useEffect(() => {
    // 主对话面板不传 initialReferences（默认 []）；首次空值不能覆盖已从草稿恢复的 token。
    // 之后父组件显式改成非空/空，仍按 prop 覆盖（嵌入检索面板关闭文档时需要清空）。
    const hasExplicit = initialReferences.some((item) => item?.target);
    if (!initialReferenceAppliedRef.current && !hasExplicit) {
      initialReferenceAppliedRef.current = true;
      return;
    }
    initialReferenceAppliedRef.current = true;
    setReferences(initialReferences.filter((item) => item?.target));
  }, [initialReferenceKey]);

  // 引用 token 单独持久化到草稿：正文清空但 token 仍在时，刷新/模块重挂后还能恢复。
  // 切会话的同一轮 render 里 references 还是旧 thread 的，必须先由切会话 effect 换成新值再写，
  // 否则会把 A 的 token 写进 B 的草稿键。
  useEffect(() => {
    if (referencesThreadRef.current !== threadId) return;
    writeDraftReferences(threadId, references);
  }, [threadId, references]);

  useEffect(() => {
    if (!embedded || !threadId) return;
    try {
      localStorage.setItem(`oaw_embedded_messages_${threadId}`, JSON.stringify(messages.slice(-80)));
    } catch {}
  }, [embedded, messages, threadId]);

  useEffect(() => {
    // 统一面板（flag 开）用共享解析器，补齐 #技能/#插件/#文件 等类型；关闭时走基线解析器。
    // 2026-11-11-005：输入框不再承载结构化标记——引用以卡内 token 呈现、由 references 状态承载。
    // 因此这里只做“文本里出现的标记 → 合并成引用”，不再用 `input.includes(source)` 反向清空，
    // 否则 token 化引用（文本里本来就没有标记）会在下一次输入时被误删。
    // 回收路径只有两条：token 上的 × 显式删除；或文本里曾经有标记、随后被删掉（textBound）。
    const found = composerUnified ? parseUnifiedReferenceMarkers(input) : parseReferenceMarkers(input);
    setReferences((prev) => {
      const merged = [
        ...found.map((ref) => ({ ...ref, textBound: true })),
        ...prev.filter((ref) => {
          const candidates = [ref.source, referenceMarker(ref), `@${ref.target || ""}`, `#文件[${ref.target || ""}]`].filter(Boolean);
          if (candidates.some((item) => input.includes(item))) return true;
          return !ref.textBound;
        }),
      ];
      return merged.filter((ref, index, arr) => arr.findIndex((item) => item.id === ref.id) === index);
    });
  }, [input, composerUnified]);

  // 组件卸载时标记
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // 2026-12-15-003：卸载时清理模型提示定时器，避免泄漏的定时器写已卸载组件。
      if (modelMsgTimerRef.current) {
        window.clearTimeout(modelMsgTimerRef.current);
        modelMsgTimerRef.current = null;
      }
      // 2026-12-15-004 B7/B8：卸载时清理队列延时、停止确认与强制重连定时器。
      if (flushTimerRef.current) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      flushingQueueRef.current = false;
      if (stopConfirmTimerRef.current) {
        window.clearTimeout(stopConfirmTimerRef.current);
        stopConfirmTimerRef.current = null;
      }
      if (forceReconnectTimerRef.current) {
        window.clearTimeout(forceReconnectTimerRef.current);
        forceReconnectTimerRef.current = null;
      }
      if (attachmentNoticeTimerRef.current) {
        window.clearTimeout(attachmentNoticeTimerRef.current);
        attachmentNoticeTimerRef.current = null;
      }
      // 清理定时器和动画帧
      if (rafRef.current) {
        rafRef.current();
        rafRef.current = null;
      }
      if (textRevealRafRef.current) {
        textRevealRafRef.current();
        textRevealRafRef.current = null;
      }
      if (toolOutputRafRef.current) {
        toolOutputRafRef.current();
        toolOutputRafRef.current = null;
      }
      if (connectionTimerRef.current) {
        window.clearTimeout(connectionTimerRef.current);
        connectionTimerRef.current = null;
      }
      toolOutputQueueRef.current.clear();
      textRevealRef.current = null;
    };
  }, []);

  /**
   * 2026-12-14（方案 2026-12-14-001）：把切走瞬间尚未显示的流式内容并回消息。
   *
   * 只做快照，不直接改 React state；返回的 messages 由调用方交给线程缓存。
   * 同一 thread 已有快照时在其基础上增量合并（跨两次提交/两次水合不丢 pending）。
   */
  const 快照流式缓冲 = useCallback((thread) => {
    const targetThread = String(thread || "");
    const current = frozenThreadRef.current;
    const base = current?.thread === targetThread ? current.messages : messagesRef.current;
    const reveal = textRevealRef.current;
    const streamBuffer = streamBufRef.current;
    const toolOutputs = [...toolOutputQueueRef.current.values()];
    const streamId = streamingMsgIdRef.current || assistantIdRef.current || "";
    const hasRevealTarget = Boolean(reveal?.id);
    const hasStream = Boolean(streamId && streamBuffer && (streamBuffer.text || streamBuffer.thinking));
    if (!hasRevealTarget && !hasStream && !toolOutputs.length) {
      return current?.thread === targetThread ? current : null;
    }
    const frozen = 暂存流式缓冲({
      messages: base || [],
      reveal: reveal?.id ? { id: reveal.id, pending: reveal.pending || "" } : null,
      streamBuffer: hasStream ? { id: streamId, text: streamBuffer.text || "", thinking: streamBuffer.thinking || "" } : null,
      toolOutputs,
      getDisplayedText: (id) => displayedTextRef.current.get(id) || "",
    });
    // 暂存后以冻结文本校正 displayedTextRef：终稿 authoritative 以它为基线补后缀。
    for (const [id, text] of frozen.textById) {
      if (id && text) displayedTextRef.current.set(id, text);
    }
    const next = { thread: targetThread, messages: frozen.messages, textById: frozen.textById };
    frozenThreadRef.current = next;
    return next;
  }, []);

  /** 清空流式缓冲（快照写入 frozenThreadRef 之后调用，避免 rAF 再 patch 旧消息）。 */
  const 清空流式缓冲 = useCallback(() => {
    if (textRevealRafRef.current) textRevealRafRef.current();
    textRevealRafRef.current = null;
    textRevealRef.current = null;
    if (rafRef.current) rafRef.current();
    rafRef.current = null;
    if (toolOutputRafRef.current) toolOutputRafRef.current();
    toolOutputRafRef.current = null;
    toolOutputQueueRef.current.clear();
    streamBufRef.current = null;
  }, []);

  /**
   * 确保运行中的 Run 有一个流式气泡作为实时锚点（2026-12-08 刷新/切回恢复）。
   *
   * 刷新后本轮内容尚未落盘，历史里最后一条 assistant 属于上一轮；如果没有新气泡，
   * executionFlow 会挂到上一轮消息上（旧轮旁白 + 新事件混在一起）。这里在探测/对账
   * 确认 live 后立即建气泡，后续 SSE 回放与工具事件都写进它。
   */
  const ensureLiveBubble = useCallback((runId, runStatus = "running") => {
    const id = String(runId || "");
    if (!id) return "";
    // 已终态的 Run 不得被缓存气泡复活（切走期间已完成、历史仍写着 running）。
    if (finishedRunIdsRef.current.has(id)) return "";
    const list = messagesRef.current || [];
    const sameThread = (message) => !threadId
      || !message?.threadId
      || String(message.threadId) === String(threadId);
    // 优先认当前流式锚点（steer/刚发送的新气泡 runId 还没回填）：对账每 900ms
    // 跑一次，若只按 runId 找，会把新气泡的四个 ref 抢回旧气泡，内容被分叉。
    const preferredId = currentRunBubbleIdRef.current || streamingMsgIdRef.current || assistantIdRef.current;
    const preferred = preferredId ? list.find((message) => (
      message?.id === preferredId
      && message?.role === "assistant"
      && message?.status === "streaming"
      && sameThread(message)
      && (!message.runId || String(message.runId) === id)
    )) : null;
    let existing = preferred || list.find((message) => (
      message?.role === "assistant"
      && String(message?.runId || "") === id
      && message?.status === "streaming"
      && sameThread(message)
    ));
    // 2026-12-14（方案 2026-12-14-001）：历史暂时没有 live Run（probe 才确认）时，
    // 从线程缓存认领同一 Run 的气泡，按当前消息已落盘内容去重后复用，避免切回后
    // 先出现空锚点、正文从游标之后重新开始。
    let adoptedBlocks = null;
    let adoptedFromCache = false;
    if (!existing) {
      const cached = 查找运行中气泡(threadCacheRef.current.get(threadId)?.messages || [], id);
      if (cached) {
        const hydratedToolIds = new Set();
        let hydratedTextBlob = "";
        for (const message of list) {
          if (message?.role !== "assistant") continue;
          for (const block of message.blocks || []) {
            if (block?.type === "tool" && (block.toolCallId || block.id)) hydratedToolIds.add(String(block.toolCallId || block.id));
            if ((block?.type === "text" || block?.type === "thinking") && block.text) hydratedTextBlob += `${block.text}\n`;
          }
        }
        const picked = 过滤可续写块({
          cachedBubble: cached,
          existingIds: new Set(list.map((message) => message?.id).filter(Boolean)),
          hydratedToolIds,
          hydratedTextBlob,
        });
        if (picked?.existing) {
          existing = list.find((message) => message?.id === picked.id) || { ...cached, blocks: picked.blocks };
        } else if (picked) {
          existing = { ...cached, blocks: picked.blocks };
          adoptedBlocks = picked.blocks;
          adoptedFromCache = true;
        }
      }
    }
    // 水合与探测可能并发建气泡：同一 Run 复用同一 id，避免出现两个空锚点。
    const anchor = liveAnchorBubbleIdRef.current || {};
    const liveId = existing?.id || (anchor.runId === id ? anchor.id : "") || newId();
    if (existing && !existing.runId) {
      // steer 气泡在 POST 返回前没有 runId：这里补上，后续按 runId 分组/收尾才不会漏。
      setMessages((ms) => ms.map((message) => (
        message.id === liveId ? { ...message, runId: id, runStatus } : message
      )));
    }
    if (adoptedFromCache) {
      // 缓存气泡尚未进入当前消息列表：按 id 幂等追加；已存在则只补 runId/状态。
      setMessages((ms) => {
        if (ms.some((message) => message.id === liveId)) {
          return ms.map((message) => (message.id === liveId
            ? { ...message, runId: message.runId || id, runStatus, status: "streaming" }
            : message));
        }
        return [...ms, {
          ...existing,
          id: liveId,
          runId: id,
          runStatus,
          status: "streaming",
          blocks: adoptedBlocks || existing.blocks || [],
          threadId: threadId || undefined,
        }];
      });
    }
    if (!existing) {
      setMessages((ms) => ms.some((message) => message.id === liveId)
        ? ms
        : [...ms, {
          id: liveId,
          role: "assistant",
          runId: id,
          runStatus,
          blocks: [],
          status: "streaming",
          images: [],
          createdAt: Date.now(),
          threadId: threadId || undefined,
        }]);
    }
    if (!streamBufRef.current) streamBufRef.current = { text: "", thinking: "" };
    if (existing && !displayedTextRef.current.get(liveId)) {
      const text = 提取消息展示文本({ blocks: existing.blocks || [] });
      if (text) displayedTextRef.current.set(liveId, text);
    }
    assistantIdRef.current = liveId;
    lastAssistantIdRef.current = liveId;
    streamingMsgIdRef.current = liveId;
    currentRunBubbleIdRef.current = liveId;
    liveAnchorBubbleIdRef.current = { runId: id, id: liveId };
    return liveId;
  }, [threadId]);

  // 加载历史会话消息（点击历史列表时触发）
  useEffect(() => {
    // 另一线程的历史不能替换当前线程的消息：切换线程时会先收到新的
    // historyMessages，而 threadId 在恢复完成后才更新，中间渲染必须忽略。
    if (historyThreadId && historyThreadId !== threadId) return;
    // 2026-12-14（方案 2026-12-14-001）：只在“真正切换 thread”的提交上暂存旧会话。
    // 缓存历史可能先于 setThreadId 到达（threadId 仍是旧值），那种中间提交不得动缓冲，
    // 否则等待历史/恢复期间的新 token 会丢失。暂存必须早于下面的清空块。
    if (previousThreadRef.current !== threadId) {
      const frozen = 快照流式缓冲(previousThreadRef.current);
      if (frozen) 清空流式缓冲();
    }
    if (historyMessages) {
      // 分页追加（"加载更早"）也会回写 historyMessages（单一事实源）。
      // 那种情况只更新消息列表：不能重置可见窗口、不能跳到底部、不能重建运行状态，
      // 否则用户刚加载的旧消息会被窗口裁掉并被顶回列表底部。
      const appendOnly = historyAppendPendingRef.current;
      historyAppendPendingRef.current = false;
      if (appendOnly) {
        setMessages(normalizeHistoryMessages(historyMessages));
        return;
      }
      scrollIntentRef.current?.toBottom(); // 跟底修复：进入会话默认跟尾，intent 与镜像同步
      followLatestRef.current = true;
      setUnreadBelow(0); // 切会话未读归零：旧会话的未读不再延续到新会话
      // 历史水合会整体替换 messages：已渲染的提问卡也被清掉，
      // 清空去重集合，让服务端握手补发/客户端对账能重新恢复它。
      liveAskIdsRef.current.clear();
      // 2026-11-06：hydrate 前缓冲的回放事件不再冲刷——它们通常早于这份快照，
      // 追加到快照之后会造成"旧事件排在新内容后面"的错位。快照本身是权威来源，
      // 之后到达的实时事件继续按事件顺序追加。
      // 2026-12-14（方案 2026-12-14-001）：同一 thread 的活跃探测窗口例外——
      // 这些事件是快照之后才到的实时增量，清掉后游标已前进，重连只回放游标之后，
      // 正文头部会永久缺失；保留给 probe 完成后的统一冲刷。
      if (replayProbeRef.current?.thread === threadId) {
        // 交给 probe 完成后统一冲刷（live 才冲刷，非 live 由 probe 丢弃）。
      } else {
        replayBufferRef.current = [];
        replayProbeRef.current = { pending: false, thread: null };
      }
      const normalizedHistory = normalizeHistoryMessages(historyMessages);
      seedFinishedRuns(threadId, normalizedHistory);
      // 2026-11-06：hydrate 不能把「尚未落盘的实时内容」冲掉。
      // 旧实现 setMessages(normalizedHistory) 直接替换，正在流式的 thinking / 运行中工具行
      // （JSONL 里还没写）会整块消失 —— 用户看到的就是「点击会话后思考栏和跑马灯没了」。
      // 处理：保留当前 streaming 气泡追加到末尾，并按 toolCallId / 文本重叠去重已落盘内容。
      // 2026-11-20 串页修复：streaming 气泡必须携带 threadId 归属标记；切换会话的提交里
      // 水合先于线程 effect 执行，messagesRef 此刻仍是上一个会话的消息，不校验归属会把
      // 上一会话的运行中气泡并入当前会话（实测复现的跨会话泄漏）。无标记的旧气泡按
      // 「非当前会话」丢弃（安全默认：实时气泡均经 4 个创建点打标）。
      const liveStreaming = (messagesRef.current || []).find((item) => (
        item?.role === "assistant"
        && item?.status === "streaming"
        && String(item?.threadId || "") === String(threadId || "")
      ));
      let mergedHistory = normalizedHistory;
      let keptLiveId = null;
      if (liveStreaming) {
        const hydratedToolIds = new Set();
        let hydratedTextBlob = "";
        for (const message of normalizedHistory) {
          if (message?.role !== "assistant") continue;
          for (const block of message.blocks || []) {
            if (block?.type === "tool" && (block.toolCallId || block.id)) hydratedToolIds.add(String(block.toolCallId || block.id));
            if ((block?.type === "text" || block?.type === "thinking") && block.text) hydratedTextBlob += `${block.text}\n`;
          }
        }
        const keptBlocks = (liveStreaming.blocks || []).filter((block) => {
          if (!block) return false;
          if (block.type === "tool") return !hydratedToolIds.has(String(block.toolCallId || block.id || ""));
          if (block.type === "text" || block.type === "thinking") {
            const text = String(block.text || "").trim();
            if (!text) return false;
            // 已落盘的文本/思考里已包含这段内容 → 丢弃，避免恢复后出现重复
            return !hydratedTextBlob.includes(text.slice(0, Math.min(80, text.length)));
          }
          return true;
        });
        if (keptBlocks.length) {
          mergedHistory = [...normalizedHistory, { ...liveStreaming, blocks: keptBlocks }];
          keptLiveId = liveStreaming.id;
        }
      }
      const latestRun = [...normalizedHistory].reverse().find((item) => item?.runId && item?.runStatus);
      const isLiveRun = Boolean(latestRun && LIVE_RUN_STATUSES.has(latestRun.runStatus));
      // 刷新时「活跃 Run 探测」与「历史水合」是两个并发请求，谁先返回都可能。
      // 探测已经确认 live 后，水合不能再用历史里的 idle/无 Run 把它降级——
      // 否则终止按钮消失、实时事件被清空，会话看起来像停止了一样（2026-12-08）。
      const probeLive = probeLiveRunRef.current;
      const probeLiveMatches = Boolean(probeLive && String(probeLive.thread || "") === String(threadId || ""));
      const liveRunIdRaw = isLiveRun ? latestRun?.runId : (probeLiveMatches ? probeLive.runId : null);
      // 已经收到过终态的 Run 不能被 stale 历史里的 running 重新点亮（否则对账
      // 不会再补发 run_finished，界面永久停在运行中）。
      const liveRunFinished = Boolean(liveRunIdRaw && finishedRunIdsRef.current.has(String(liveRunIdRaw)));
      const liveState = !liveRunFinished && Boolean(isLiveRun || probeLiveMatches);
      const liveRunId = liveRunFinished ? null : liveRunIdRaw;
      const liveStatus = liveRunFinished ? "idle" : (isLiveRun ? latestRun?.runStatus : (probeLiveMatches ? probeLive.status : "idle"));
      // 运行中但历史里没有本 Run 的流式气泡（本轮内容尚未落盘）：补一个空锚点气泡，
      // 让 executionFlow 挂在本轮，而不是上一条已完成消息上。
      let keepAnchorId = keptLiveId || null;
      if (liveState && liveRunId) {
        let liveBubble = mergedHistory.find((message) => (
          message?.role === "assistant"
          && String(message?.runId || "") === String(liveRunId)
          && message?.status === "streaming"
        )) || null;
        // 2026-12-14（方案 2026-12-14-001）：跨会话切回时从线程缓存认领同一 Run 的
        // 气泡（切走时已把打字机 pending 暂存进去），按已落盘内容去重后复用，
        // 让后续 SSE 回放从正文尾部续写，而不是从游标之后重新开始。
        if (!liveBubble) {
          const cachedBubble = 查找运行中气泡(threadCacheRef.current.get(threadId)?.messages || [], liveRunId);
          if (cachedBubble) {
            const hydratedToolIds = new Set();
            let hydratedTextBlob = "";
            for (const message of mergedHistory) {
              if (message?.role !== "assistant") continue;
              for (const block of message.blocks || []) {
                if (block?.type === "tool" && (block.toolCallId || block.id)) hydratedToolIds.add(String(block.toolCallId || block.id));
                if ((block?.type === "text" || block?.type === "thinking") && block.text) hydratedTextBlob += `${block.text}\n`;
              }
            }
            const picked = 过滤可续写块({
              cachedBubble,
              existingIds: new Set(mergedHistory.map((message) => message?.id).filter(Boolean)),
              hydratedToolIds,
              hydratedTextBlob,
            });
            if (picked?.existing) {
              liveBubble = mergedHistory.find((message) => message?.id === picked.id) || null;
            } else if (picked) {
              liveBubble = {
                ...cachedBubble,
                id: picked.id,
                blocks: picked.blocks,
                runId: liveRunId,
                runStatus: liveStatus,
                status: "streaming",
                threadId: threadId || undefined,
                images: Array.isArray(cachedBubble.images) ? cachedBubble.images : [],
                createdAt: cachedBubble.createdAt || Date.now(),
              };
              mergedHistory = [...mergedHistory, liveBubble];
            }
          }
        }
        if (!liveBubble) {
          const anchor = liveAnchorBubbleIdRef.current || {};
          const previousAnchor = anchor.runId === liveRunId ? anchor.id : "";
          const bubbleId = previousAnchor && !mergedHistory.some((message) => message.id === previousAnchor)
            ? previousAnchor
            : newId();
          liveBubble = {
            id: bubbleId,
            role: "assistant",
            runId: liveRunId,
            runStatus: liveStatus,
            blocks: [],
            status: "streaming",
            images: [],
            createdAt: Date.now(),
            threadId: threadId || undefined,
          };
          mergedHistory = [...mergedHistory, liveBubble];
        }
        keepAnchorId = liveBubble.id;
        liveAnchorBubbleIdRef.current = { runId: liveRunId, id: keepAnchorId };
        const anchorText = 提取消息展示文本(liveBubble);
        if (anchorText) displayedTextRef.current.set(keepAnchorId, anchorText);
        // 恢复 ref 不在这里直接生效：线程 effect 会随后重置它们。交给后置 effect 消费。
        restorePlanRef.current = {
          threadId,
          runId: liveRunId,
          bubbleId: keepAnchorId,
          status: liveStatus,
          text: anchorText,
        };
      } else {
        liveAnchorBubbleIdRef.current = { runId: "", id: "" };
        restorePlanRef.current = null;
      }
      setMessages(mergedHistory);
      // 历史水合只负责“发现团队”；事件窗口可能截掉 team_started，不能因此清空
      // 已由 latest Run 详情恢复的团队。真正切会话的清空由 thread effect 负责。
      const historyTeam = teamFromEvents(latestRun?.events || []);
      if (historyTeam) emitTeam(historyTeam, "hydrate");
      const latestAssistant = [...normalizedHistory].reverse().find((item) => item?.role === "assistant");
      for (const message of normalizedHistory) {
        if (message?.role === "assistant" && message?.id) {
          displayedTextRef.current.set(message.id, 提取消息展示文本(message));
        }
      }
      setMessageWindowSize(MAX_VISIBLE_MESSAGES);
      setBusy(liveState);
      setRunState((state) => ({
        ...state,
        status: liveStatus || "idle",
        runId: liveRunId || null,
        artifacts: latestRun?.artifacts || state.artifacts || [],
        references: latestRun?.references || state.references || [],
        task: latestRun?.task || state.task || null,
        mode: normalizeUiMode(latestRun?.task?.mode || state.mode),
      }));
      // 完成/失败/取消会话的历史摘要不含 todos；线程缓存里还留着最后一次 Run 的清单，
      // 只在确实没有可回看清单时才清空，避免切回已完成会话时进度圈/浮层瞬间消失。
      // 服务端事实（含终态 todos）随后由对账探测按 runId+todoSeq 重建/刷新。
      const cachedTodoItems = threadCacheRef.current.get(threadId)?.todoItems;
      if (Array.isArray(cachedTodoItems) && cachedTodoItems.length) {
        setTodoItems(cachedTodoItems);
      } else if (terminalTodoThreadRef.current !== threadId) {
        setTodoItems([]);
      }
      // 终态清单已由探测恢复（terminalTodoThreadRef === threadId）时保留，不重复清空。
      todoSyncRef.current = null;
      const historyFlowEvents = (latestRun?.events || [])
        .filter((event) => FLOW_EVENT_TYPES.has(event?.type))
        .map((event, eventIndex) => ({
          ...event,
          key: event.key || `history:${latestRun.runId}:${event.seq || eventIndex}`,
          data: { ...(event.data || {}), runId: event.data?.runId || latestRun.runId },
          at: event.at || new Date().toISOString(),
        }))
        .reduce((items, event) => appendExecutionFlowEvent(items, event), []);
      // 运行中的水合绝不能清空实时事件（探测/SSE 回放刚恢复的执行轨迹）：
      // 旧实现无条件 replaceExecutionEvents([]) 会让轮次归属整块退化。
      // 但也不能保留上一轮的事件：只认带本 Run 归属（data.runId / run: 键）的记录。
      const currentFlowEvents = executionEventsRef.current || [];
      const flowBelongsToLive = Boolean(liveRunId) && currentFlowEvents.some((event) => (
        String(event?.data?.runId || "") === String(liveRunId)
        || String(event?.key || "").startsWith(`run:${liveRunId}:`)
      ));
      if (
        !liveState
        || (!currentFlowEvents.length && historyFlowEvents.length)
        || (liveState && currentFlowEvents.length && !flowBelongsToLive)
      ) {
        replaceExecutionEvents(historyFlowEvents);
      }
      // 已完成历史只用于展示，不能成为 SSE 的当前运行锚点；否则下一轮
      // 的 run_finished/token 会被旧 runId 过滤掉。
      activeRunIdRef.current = liveState ? liveRunId : null;
      runInProgressRef.current = liveState;
        if (latestRun?.task?.mode) setEditMode(normalizeUiMode(latestRun.task.mode));
        stoppingRef.current = false;
        stopRequestedRef.current = false;
        roundStoppedRef.current = false;
        setStopping(false);
      // OAW_REPLAY_RECOVER（F4）：恢复水合场景不锚定历史最后一条 assistant 气泡——
      // 运行中那条消息尚未落盘，锚定会把回放 token 拼进上一轮气泡；改为由
      // ensureAssistant 新建气泡承载恢复的流式内容。
      // 2026-11-03 实测补齐：默认路径也必须先校验「历史最后一条 assistant 是否
      // 属于当前活跃 Run」。运行中刷新时活跃 Run 是新一轮（E），最后一条 assistant
      // 属于已完成的上一轮（D）；基线锚定会把 D 当成 live（executionFlow 挂到 D、
      // 直铺时间流、折叠条消失），实测「刷新后上一轮折叠条丢失」。runId 不匹配时
      // 一律交给 ensureAssistant 新建气泡。
      const liveAnchorMatchesRun = Boolean(
        isLiveRun && latestAssistant?.runId && latestRun?.runId
        && String(latestAssistant.runId) === String(latestRun.runId),
      );
      // 保留下来的实时气泡 / 刚补的恢复气泡就是流式锚点：思考/正文继续写进它（跑马灯不中断）。
      assistantIdRef.current = keepAnchorId || (isLiveRun
        ? (flag("replayRecover") || !liveAnchorMatchesRun ? null : (latestAssistant?.id || null))
        : null);
      lastAssistantIdRef.current = keepAnchorId || latestAssistant?.id || null;
      streamingMsgIdRef.current = assistantIdRef.current;
      // 2026-12-14：不再在这里无条件清空 streamBuf/textReveal。
      // 真切换已在 effect 首行快照并清空；同 thread 再水合必须让打字机继续。
      systemEventKeysRef.current.clear();
      // v0.12.1：队列是当前会话的内存状态，历史水合/重连不得清空；
      // 切会话由下方 thread effect 负责保存/恢复。
      setInjectedContext([]);
      setAgentPhase("");
      agentEventAtRef.current = 0;
      agentErrorRef.current = false;
    }
  }, [historyMessages, historyThreadId, threadId]);

  // 待答问题恢复（服务端 SSE 握手指发之外的第二道保险）：
  // 历史水合会整体替换 messages，如果 ask_user 实时事件先到会被覆盖；
  // 水合完成后主动对账一次仍存活的 pending ask，缺失时补一张提问卡。
  useEffect(() => {
    if (!threadId || !clientId) return undefined;
    if (!historyMessages || historyThreadId !== threadId) return undefined;
    // 人机协作中枢开启：待处理交互由 GET /api/interactions 统一恢复，不再补旧 ask 卡（避免双渲染）。
    if (interactionHubRef.current) {
      refreshInteractionsRef.current?.();
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const data = await listPendingQuestions(clientId, threadId);
        if (cancelled) return;
        // 服务端 /api/agent/pending 现在返回活提问载荷（字段 askId）；
        // 旧版/持久化记录用 id。两种都要兼容，否则过滤后为空、卡片不显示。
        const questions = (data?.questions || [])
          .map((question) => ({ ...question, askId: String(question?.askId || question?.id || "") }))
          .filter((question) => (
            question.askId
            && !liveAskIdsRef.current.has(question.askId)
            && (!question.expiresAt || Date.parse(question.expiresAt) > Date.now())
          ));
        if (!questions.length) return;
        for (const question of questions) liveAskIdsRef.current.add(question.askId);
        setMessages((messages) => {
          let next = messages;
          for (const question of questions) {
            const askId = question.askId;
            const exists = next.some((message) => (message.blocks || []).some((block) => block?.type === "ask" && block.id === askId));
            if (exists) continue;
            if (next === messages) next = [...messages];
            const block = {
              type: "ask",
              id: askId,
              question: question.question || "",
              options: Array.isArray(question.options) ? question.options : [],
              ...(Array.isArray(question.fields) && question.fields.length ? { fields: question.fields } : {}),
              owner: question.owner || null,
              expiresAt: Number(Date.parse(question.expiresAt || "")) || (Date.now() + ASK_TIMEOUT_FALLBACK_MS),
              answer: "",
            };
            // 优先挂回该 Run 的最后一条 assistant 消息；找不到再新建气泡，
            // 避免把恢复出来的提问卡塞进上一轮的旧消息里。
            let target = -1;
            for (let i = next.length - 1; i >= 0; i -= 1) {
              const message = next[i];
              if (message?.role !== "assistant") continue;
              if (question.runId && message.runId && message.runId !== question.runId) continue;
              target = i;
              break;
            }
            if (target >= 0) {
              next[target] = { ...next[target], blocks: [...(next[target].blocks || []), block] };
            } else {
              next.push({
                id: newId(),
                role: "assistant",
                blocks: [block],
                status: "streaming",
                images: [],
                createdAt: Date.now(),
                runId: question.runId || null,
                threadId, // 归属标记：水合合并按它判定气泡属于哪个会话（串页修复）
              });
            }
          }
          return next;
        });
      } catch {}
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [historyMessages, historyThreadId, threadId, clientId]);

  // 切换子对话时只切换本地视图，不销毁其它会话的消息/运行状态。
  // 后端 SSE 会随 thread 重连；旧 thread 的任务继续由任务中心跟踪。
  useEffect(() => {
    const previous = previousThreadRef.current;
    if (previous === threadId) return;
    // 2026-12-14（方案 2026-12-14-001）：兜底暂存。水合 effect 的正常路径已在
    // 切走时快照；只有它因历史属于其他 thread 提前返回时才需要在这里补一次——
    // 此时缓冲尚未被清空，快照仍然完整。
    if (frozenThreadRef.current?.thread !== previous) {
      const frozen = 快照流式缓冲(previous);
      if (frozen) 清空流式缓冲();
    }
    // 2026-12-15-003：运行中排队的模型提示与 modelMsg 属于上一会话，切会话一律重置，避免跨会话泄漏。
    setPendingModel("");
    // 2026-12-16 返工：模型变化横幅/压缩中状态/版本切换/未登记事件缓冲都属于上一会话，切会话同步清理。
    setModelFallbackNotice(null);
    compactingReqIdRef.current += 1;
    setCompacting(false);
    setVersionSwitching(false);
    awaitingPromptRunRef.current = false;
    unanchoredEventsRef.current.clear();
    persistentModelMsgRef.current = "";
    if (modelMsgTimerRef.current) {
      window.clearTimeout(modelMsgTimerRef.current);
      modelMsgTimerRef.current = null;
    }
    setModelMsg("");
    // 2026-12-15-004 B7/B8：切会话清理队列延时发送/停止确认/强制重连定时器，避免旧会话回调破坏新会话状态。
    if (flushTimerRef.current) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    flushingQueueRef.current = false;
    if (stopConfirmTimerRef.current) {
      window.clearTimeout(stopConfirmTimerRef.current);
      stopConfirmTimerRef.current = null;
    }
    if (forceReconnectTimerRef.current) {
      window.clearTimeout(forceReconnectTimerRef.current);
      forceReconnectTimerRef.current = null;
    }
    if (attachmentNoticeTimerRef.current) {
      window.clearTimeout(attachmentNoticeTimerRef.current);
      attachmentNoticeTimerRef.current = null;
    }
    // 切走即作废上一线程的 live 探测事实与恢复气泡 id：回来时重新探测/水合。
    probeLiveRunRef.current = null;
    liveAnchorBubbleIdRef.current = { runId: "", id: "" };
    // 计划只属于当前会话上下文：切走即失效，避免在另一个会话里 /plan run 执行空计划。
    planGeneratingRef.current = false;
    setPlanPending(false);
    // 每次切入会话都允许重新做一次"是否有活跃 Run"的对账探测：
    // 只按 thread 记一次会导致"切回第二次就再也不探测"，重新触发自举死锁。
    if (threadId) replayProbedThreadsRef.current.delete(threadId);
    scrollIntentRef.current?.toBottom(); // 跟底修复：切入新会话默认跟尾，intent 与镜像同步
    followLatestRef.current = true;
    runtimeConnectingEventRef.current = null;
    // 切到另一个会话：提问去重集合只对当前线程有意义，清空后重新进入才能恢复。
    liveAskIdsRef.current.clear();
    const hydratingHistory = Boolean(historyMessages && historyThreadId === threadId);
    const hydratedMessages = hydratingHistory ? normalizeHistoryMessages(historyMessages) : [];
    const hydratedRun = [...hydratedMessages].reverse().find((item) => item?.runId && item?.runStatus);
    const hydratedIsLive = Boolean(hydratedRun && LIVE_RUN_STATUSES.has(hydratedRun.runStatus));
    const hydratedAssistant = [...hydratedMessages].reverse().find((item) => item?.role === "assistant");
    threadCacheRef.current.set(previous, {
      // 用切走瞬间的快照写缓存：render 闭包的 messages 不含打字机 pending。
      messages: frozenThreadRef.current?.thread === previous ? frozenThreadRef.current.messages : messages,
      runState,
      todoItems,
      busy,
      editMode,
      team: teamRef.current,
      // 模型随会话缓存：切回时立刻显示该会话自己的模型，不等 connected 握手纠正。
      model,
    });
    // 快照已被线程缓存消费；后续同 thread 水合不得再把它当成旧线程数据。
    if (frozenThreadRef.current?.thread === previous) frozenThreadRef.current = null;
    const cached = threadCacheRef.current.get(threadId);
    if (cached?.model) {
      setModel(cached.model);
      applyModelForSession(cached.model);
    }
    // 团队跟随会话：优先用历史 Run 事件重建；否则回到该 thread 的本地缓存。
    const hydratedTeam = teamFromEvents((hydratedRun?.events || []).filter((event) => String(event?.type || "").startsWith("team_")));
    emitTeam(hydratingHistory ? hydratedTeam : (cached?.team || null), "hydrate");
    seedFinishedRuns(threadId, hydratingHistory ? hydratedMessages : (cached?.messages || []));
    if (!hydratingHistory) {
      setMessages(cached?.messages || []);
      setMessageWindowSize(MAX_VISIBLE_MESSAGES);
      setRunState(cached?.runState ? { ...cached.runState, mode: normalizeUiMode(cached.runState.mode) } : { status: "idle", runId: null, artifacts: [], references: [], task: null, mode: normalizeUiMode(editMode) });
      setTodoItems(cached?.todoItems || []);
      replaceExecutionEvents([]);
      activeRunIdRef.current = cached?.runState && LIVE_RUN_STATUSES.has(cached.runState.status)
        ? cached.runState.runId || null
        : null;
      if (cached?.editMode) setEditMode(normalizeUiMode(cached.editMode));
      setBusy(Boolean(cached?.busy));
    } else {
      // 2026-12-16 F-II-2：切入已水合历史会话必须按 threadId 隔离用量（旧实现整块跳过复位，
      // 会话 A 的 64k 泄漏到会话 B 且拒绝被 B 的快照覆写）。优先用该 thread 自己的缓存，
      // 没有则先标 unknown，等 /api/agent/runtime 快照到位。
      const cachedUsage = cached?.runState?.usage && typeof cached.runState.usage === "object" ? cached.runState.usage : null;
      setRunState((state) => ({
        ...state,
        usage: cachedUsage || { usageState: USAGE_STATE.UNKNOWN, contextTokens: null, context: null, contextSource: "unknown" },
      }));
    }
      setStopping(false);
      stoppingRef.current = false;
      stopRequestedRef.current = false;
      roundStoppedRef.current = false;
      // OAW_REPLAY_RECOVER（F4）：同上，恢复水合时不锚定历史气泡（flag 关 = 基线锚定）。
      assistantIdRef.current = hydratedIsLive ? (flag("replayRecover") ? null : (hydratedAssistant?.id || null)) : null;
    lastAssistantIdRef.current = hydratingHistory ? hydratedAssistant?.id || null : null;
    streamBufRef.current = null;
    streamingMsgIdRef.current = assistantIdRef.current;
    if (textRevealRafRef.current) textRevealRafRef.current();
    textRevealRafRef.current = null;
    textRevealRef.current = null;
    if (hydratingHistory) activeRunIdRef.current = hydratedIsLive ? hydratedRun?.runId || null : null;
    runInProgressRef.current = hydratingHistory ? hydratedIsLive : Boolean(cached?.busy);
    // v0.12.1：切会话时保存旧 thread 的队列，恢复新 thread 自己的队列；
    // 队列项与消息气泡都按 id 对应，不把 A 的排队消息带到 B。
    if (previous) writeQueueCache(previous, queueRef.current);
    const restoredQueue = readQueueCache(threadId);
    queueRef.current = restoredQueue;
    setQueuedMessages(restoredQueue);
    setInjectedContext([]);
    setElementContexts([]);
    // 切走前列先把旧 thread 的引用 token 写回它自己的草稿键，避免只依赖异步 effect。
    if (previous && previous !== threadId) writeDraftReferences(previous, references);
    referencesThreadRef.current = threadId;
    setReferences(readDraftReferences(threadId));
    setImages([]);
    setAttachments([]);
    setPendingBranch(null);
    pendingBranchRef.current = null;
    // 交互 3：切会话时先把 A 的未发送内容存进 A 的草稿位，再取回 B 自己的草稿；
    // 这样既不丢草稿，也不会把 A 的内容带到 B。
    if (input) writeDraft(previous, input);
    setInput(readDraft(threadId));
    // 切会话必须清掉上一个会话的「当前动作」与上一轮提示：它们不随会话缓存，
    // 残留会把 A 的执行阶段（如「调用工具：read」）显示在 B 上，看起来 B 也在跑。
    setLastPrompt(null);
    setAgentPhase("");
    agentEventAtRef.current = 0;
    agentErrorRef.current = false;
    authoritativeFinalTextRef.current = "";
    currentRunBubbleIdRef.current = "";
    if (finalSettleTimerRef.current) { window.clearTimeout(finalSettleTimerRef.current); finalSettleTimerRef.current = null; }
    systemEventKeysRef.current.clear();
    // 记录目标会话的阅读位置：等 messages 水合完成后由下面的 layout effect 恢复。
    // 运行中的会话不恢复（应继续跟随底部）。
    // 2026-11-15-003：只有「真的换了会话」才重新武装恢复位置。本 effect 也会因
    // historyMessages 更新（刷新/补拉历史）重跑，旧实现每次都拿 scrollPositionsRef
    // 里的旧值重新武装一次——用户已经滚到底部或读到别处后，下一次水合又把他拽回
    // 历史位置，观感就是"几轮之后还在跳"。
    if (previousThreadRef.current !== threadId) {
      const savedScroll = scrollPositionsRef.current.get(threadId);
      pendingScrollRestoreRef.current = (savedScroll != null && !hydratedIsLive) ? savedScroll : null;
    }
    previousThreadRef.current = threadId;
  }, [historyMessages, historyThreadId, threadId]);

  // 2026-12-14（方案 2026-12-14-001）：恢复 ref 必须在线程 effect 重置之后应用。
  // 水合只生成 restorePlan；这里消费一次，校验失败/线程变化也清空，避免陈旧计划
  // 在后续无关提交里把流式锚点抢回旧气泡。
  useEffect(() => {
    const plan = restorePlanRef.current;
    if (!plan) return;
    restorePlanRef.current = null;
    if (!plan.bubbleId || plan.threadId !== threadId) return;
    if (finishedRunIdsRef.current.has(String(plan.runId))) return;
    if (!runInProgressRef.current && activeRunIdRef.current !== plan.runId) return;
    assistantIdRef.current = plan.bubbleId;
    lastAssistantIdRef.current = plan.bubbleId;
    streamingMsgIdRef.current = plan.bubbleId;
    currentRunBubbleIdRef.current = plan.bubbleId;
    liveAnchorBubbleIdRef.current = { runId: plan.runId, id: plan.bubbleId };
    if (!streamBufRef.current) streamBufRef.current = { text: "", thinking: "" };
    if (plan.text) rememberDisplayedText(plan.bubbleId, plan.text);
  }, [threadId, historyMessages, historyThreadId]);

  // 刷新/切回已完成会话时，历史消息默认不携带完整 Run 事件；单独向服务端要
  // includeEvents=latest，保证 Chat/Work/Review 都能只读看到上一轮团队快照。
  useEffect(() => {
    if (!threadId || !clientId || teamRef.current || runInProgressRef.current) return undefined;
    // 按 thread 去重：sessionId/historyMessages 的后续更新不能取消正在进行的 Run 详情请求。
    const key = threadId;
    if (teamHydrateKeyRef.current === key) return undefined;
    teamHydrateKeyRef.current = key;
    let cancelled = false;
    void (async () => {
      try {
        const result = await listRuns(threadId, 8, { cwd: workspace, includeEvents: "latest" });
        if (cancelled) return;
        const runs = (Array.isArray(result?.runs) ? result.runs : [])
          .filter((run) => !run?.clientId || run.clientId === clientId)
          .sort((a, b) => String(b.finishedAt || b.startedAt || "").localeCompare(String(a.finishedAt || a.startedAt || "")));
        // 批次 2 / 4.5：切回会话时用服务端终态补围墙。缓存消息可能缺 runStatus，
        // 只靠 seedFinishedRuns 会让围栏被清空，迟到的终态事件能把已结束气泡"复活"。
        for (const run of runs) {
          if (run?.id && ["completed", "failed", "cancelled", "aborted"].includes(String(run.status || ""))) {
            rememberFinishedRun(run.id);
          }
        }
        const latest = runs[0];
        if (!latest) return;
        // listRuns 的 includeEvents=latest 只给最近一段事件窗口；team_started 可能已被
        // 截掉，不能只凭这段窗口判断“没有团队”。单独取 latest Run 详情重建。
        let team = teamFromEvents(latest.events || []);
        if (!team) {
          const detail = await getRun(latest.id);
          if (cancelled) return;
          team = teamFromEvents(detail?.run?.events || []);
        }
        if (team) emitTeam(team, "hydrate");
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [threadId, clientId, emitTeam, rememberFinishedRun]);

  // 2026-12-04-001：输入栏「新建会话」按钮移除后，原 handleNewSession 成为死代码，已删除。
  // 新建会话仍由 App 侧 handleNewSession（侧栏「新建任务」/项目卡「+」）与 /new 斜杠命令承担。

  // 暴露插入文本方法（供 @ 按钮调用）
  useImperativeHandle(ref, () => ({
    setMode(mode) {
      if (forcedMode) return false;
      const nextMode = normalizeUiMode(mode);
      setEditMode(nextMode);
      setRunState((state) => ({ ...state, mode: nextMode }));
      return true;
    },
    // 画布 + 菜单「新建对话」创建会话后聚焦输入框
    focusInput() {
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    insertText(text) {
      const found = composerUnifiedRef.current ? parseUnifiedReferenceMarkers(text) : parseReferenceMarkers(text);
      if (found.length) setReferences((prev) => [...prev, ...found.filter((r) => !prev.some((p) => p.id === r.id))]);
      // 2026-11-11-005：结构化标记不进输入框——它们在卡内渲染成只读 token，
      // 发送前由 expandReferenceMarkers 展开（见 send）。这里只插入剩余的自然语言。
      const prose = found.length ? stripReferenceMarkers(text) : String(text || "");
      if (!prose.trim()) {
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      updateInput((v) => {
        const sep = v && !v.endsWith(" ") ? " " : "";
        return v + sep + prose;
      });
    },
    insertContext(text, kind = "selection", meta = null) {
      const value = String(text || "").trim();
      if (!value) return;
      // 2026-12-11-001（用户反馈：整段文字占满输入框）：元素上下文改成卡内只读 chip，
      // 发送时再展开成 [元素上下文] 文本块——模型与会话记录看到的与原先完全一致。
      if (kind === "element") {
        const label = String(meta?.label || "").trim() || "元素上下文";
        setElementContexts((prev) => (prev.some((item) => item.body === value)
          ? prev
          : [...prev, { id: `element:${Date.now()}:${prev.length}`, label, body: value }]));
        showModelMsg("已加入元素上下文，请补充指令后发送", { durationMs: 2600 });
        return;
      }
      const label = "选区上下文";
      updateInput((v) => {
        const prefix = v && !v.endsWith("\n") ? "\n\n" : "";
        return `${v}${prefix}[${label}]\n${value}\n[/${label}]`;
      });
      showModelMsg(`已加入${label}，请补充指令后发送`, { durationMs: 2600 });
    },
    startAgentTask(payload = {}) {
      const taskText = String(payload.text || "").trim();
      const nextReferences = Array.isArray(payload.references) ? payload.references.filter((item) => item?.target) : [];
      const markers = nextReferences.map(referenceMarker).filter(Boolean);
      const skillMarkers = (Array.isArray(payload.skills) ? payload.skills : []).map((name) => `@技能[${String(name).trim()}]`).filter((name) => name !== "@技能[]");
      const workflowMarker = payload.workflowId ? `@工作流[${payload.workflowId}]` : "";
      const prompt = [taskText, ...markers, ...skillMarkers, workflowMarker].filter(Boolean).join(" ");
      if (!prompt) return;
      setEditMode("agent");
      setReferences(nextReferences);
      setInjectedContext(payload.contextText ? [{ text: String(payload.contextText) }] : []);
      updateInput(prompt);
      setRunState((state) => ({ ...state, mode: "agent" }));
      showModelMsg("已转为 Agent 任务，请确认后发送", { durationMs: 3200 });
    },
    focusRun() {
      const el = bodyRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: motionScrollBehavior() });
    },
  }));

  // 流式刷新调度：合并同一帧内的多次文本追加
  const patch = useCallback((id, fn) => {
    if (!mountedRef.current) return;
    setMessages((ms) => ms.map((m) => (m.id === id ? fn(m) : m)));
  }, []);

  // 2026-11-06：实时事件与历史 hydrate 混排修复。
  // 刷新/切回时 SSE 回放的尾部可能早于 hydrate 快照，若直接追加到当前气泡，
  // 就会出现「终端行夹在历史工具之间」的错位与重复卡。按 toolCallId 跨消息查找：
  //   · 历史里已有同一 toolCallId 的块 → 更新那一块（不再新建）；
  //   · 找不到才在当前气泡新建（真丢失时才显示「已恢复」）。
  const findToolBlockOwner = useCallback((toolCallId) => {
    if (!toolCallId) return null;
    const messages = messagesRef.current || [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      const block = (message.blocks || []).find((item) => item.type === "tool" && (item.id === toolCallId || item.toolCallId === toolCallId));
      if (block) return { messageId: message.id, block };
    }
    return null;
  }, []);

  // 实时运行结束后把 Pi 的 assistant entry 坐标回填到本地气泡，让“分叉/第 N 版”
  // 与恢复历史后的操作一致；找不到对应条目（文件尚未落盘/终稿不匹配）时静默跳过。
  const backfillAssistantEntryId = useCallback(async (messageId, finalText) => {
    if (!messageId || !sessionId || !String(finalText || "").trim()) return;
    const attempt = async () => {
      try {
        const d = await getSession(sessionId, { view: "chat", limit: 20 });
        const entry = findAssistantEntryByText(d?.entries || [], finalText);
        if (!entry) return false;
        patch(messageId, (m) => (m.entryId ? m : { ...m, entryId: entry.id, parentId: entry.parentId || null }));
        return true;
      } catch {
        return false;
      }
    };
    if (await attempt()) return;
    // 会话文件由 Pi 异步落盘：首次未命中时短延迟再试一次，仍失败则放弃。
    await new Promise((resolve) => setTimeout(resolve, 600));
    await attempt();
  }, [sessionId, patch]);

  const flushToolOutput = useCallback(() => {
    if (toolOutputRafRef.current) {
      toolOutputRafRef.current();
      toolOutputRafRef.current = null;
    }
    const updates = [...toolOutputQueueRef.current.values()];
    toolOutputQueueRef.current.clear();
    if (!updates.length || !mountedRef.current) return;
    // 合并规则抽到 会话流/流式缓冲.js：切走暂存使用同一实现，避免两处漂移。
    setMessages((current) => 应用工具输出(current, updates));
  }, []);

  const queueToolOutput = useCallback((messageId, data = {}) => {
    if (!messageId) return;
    const toolCallId = data.toolCallId || null;
    const name = data.name || "";
    const key = `${messageId}:${toolCallId || name || "last"}`;
    const previous = toolOutputQueueRef.current.get(key);
    const output = String(data.output || "");
    toolOutputQueueRef.current.set(key, {
      messageId,
      toolCallId,
      name,
      output: data.replace ? output : `${previous?.output || ""}${output}`,
      replace: Boolean(data.replace || previous?.replace),
    });
    if (!toolOutputRafRef.current) toolOutputRafRef.current = 调度流式帧(flushToolOutput);
  }, [flushToolOutput]);

  const rememberDisplayedText = useCallback((id, text) => {
    if (!id) return;
    displayedTextRef.current.set(id, String(text || ""));
    if (displayedTextRef.current.size > 600) {
      const oldest = displayedTextRef.current.keys().next().value;
      if (oldest) displayedTextRef.current.delete(oldest);
    }
  }, []);

  const cancelTextReveal = useCallback(({ preserveText = false } = {}) => {
    const active = textRevealRef.current;
    if (textRevealRafRef.current) textRevealRafRef.current();
    textRevealRafRef.current = null;
    textRevealRef.current = null;
    // 已经拿到但尚未显示的字符不能因为下一轮输入而丢失。
    if (preserveText && active?.pending && active?.id) {
      const displayed = displayedTextRef.current.get(active.id) || "";
      rememberDisplayedText(active.id, displayed + active.pending);
      patch(active.id, (m) => ({
        ...m,
        blocks: 追加流式文本块([...(m.blocks || [])], active.pending),
        status: active.completeWhenDrained ? (agentErrorRef.current ? "error" : "done") : m.status,
      }));
    }
  }, [patch, rememberDisplayedText]);

  const enqueueTextReveal = useCallback((id, value, { authoritative = false } = {}) => {
    const text = String(value || "");
    if (!id || !text) return;
    let state = textRevealRef.current;
    if (!state || state.id !== id) {
      if (textRevealRafRef.current) textRevealRafRef.current();
      state = { id, fullText: displayedTextRef.current.get(id) || "", pending: "", lastAt: performance.now(), completeWhenDrained: false, instant: isMotionReduced(), rhythm: {} };
      textRevealRef.current = state;
      textRevealRafRef.current = null;
    }

    if (authoritative) {
      // 动效闸门可能在本轮执行中途变化：补齐权威全文时刷新一次即刻落定标记
      state.instant = isMotionReduced();
      const displayed = displayedTextRef.current.get(id) || "";
      if (text === displayed || text === state.fullText) return;
      // 缺口基准是「已入队文本」state.fullText（= 已揭示 + 待揭示）：
      // 权威全文与它同粒度，用已揭示长度去裁剪会落到错误偏移。
      const gap = 计算权威文本缺口(text, state.fullText);
      if (gap.mode === "suffix") {
        // 权威全文以已入队文本为前缀：只补缺失后缀。
        // 2026-12-10（审计 SSE-P0-3）：pending 里可能还有相对 fullText 的未揭示字符，
        // gap.missing 只是 fullText 之外的新增段；赋值会蒸发未揭示正文，必须累加。
        state.pending += gap.missing;
      } else if (gap.mode === "replay") {
        // 气泡还没有任何已显示文本：允许从权威全文清空重播。
        // 断线重连或缺失 token 时宁可从最终文本重放，也不能保留截断回复。
        state.pending = gap.missing;
        rememberDisplayedText(id, "");
        patch(id, (m) => {
          const blocks = [...(m.blocks || [])];
          const textIndex = blocks.map((block) => block.type).lastIndexOf("text");
          if (textIndex >= 0) blocks[textIndex] = { ...blocks[textIndex], text: "" };
          else blocks.push({ type: "text", text: "" });
          return { ...m, blocks };
        });
      } else if (gap.mode === "conflict") {
        // 权威终稿与已入队片段不构成前缀关系（例如 agent_error 保留下来的进度片段与终稿不同）。
        // 不去清空已有 text 块（多回合/丢 token 时最后一段可能是上一回合内容），
        // 而是追加一个新的 text 块承载终稿，立即重播；旧片段留在过程流里，不丢内容。
        state.pending = text;
        rememberDisplayedText(id, "");
        patch(id, (m) => ({ ...m, blocks: [...(m.blocks || []), { type: "text", text: "" }] }));
      }
      // mode=none：已入队内容就是权威全文，不追加。
      state.fullText = text;
    } else {
      state.fullText += text;
      state.pending += text;
    }

    const reveal = (now) => {
      const revealNow = !displayedTextRef.current.get(id);
      const active = textRevealRef.current;
      if (!active || active.id !== id) return;
      const elapsedMs = Math.max(1, now - active.lastAt);
      // 闸门命中（系统减少动效 / 产品关闭动效）时跳过节流，一帧内落定，
      // 避免"文字重新打字"和旧揭示动画继续覆盖新状态。
      if (!active.instant && !revealNow && elapsedMs < 16 && active.pending.length < 24) {
        textRevealRafRef.current = 调度流式帧(reveal);
        return;
      }
      active.lastAt = now;
      // 拟人节奏（方案 2026-11-20-001 E1）：pending 传剩余文本供标点停顿判定，
      // state 持有跨帧停顿债（积压追赶时自动关闭）。
      const count = 计算展示字符数({ remaining: active.pending.length, elapsedMs, reducedMotion: active.instant === true, pending: active.pending, state: active.rhythm });
      if (count) {
        const chunk = active.pending.slice(0, count);
        active.pending = active.pending.slice(count);
        rememberDisplayedText(id, (displayedTextRef.current.get(id) || "") + chunk);
        patch(id, (m) => {
          // 用追加流式文本块：尾部是工具卡时，若新文本与工具卡之前那段仍属同一句话，
          // 并回原句而不是另起一段（否则同一句话在界面上会裂成两截）。
          const blocks = 追加流式文本块([...(m.blocks || [])], chunk);
          return { ...m, blocks };
        });
      }
      if (active.pending.length) {
        textRevealRafRef.current = 调度流式帧(reveal);
      } else {
        textRevealRafRef.current = null;
        if (active.completeWhenDrained) {
          patch(id, (m) => ({ ...m, status: agentErrorRef.current ? "error" : "done" }));
          textRevealRef.current = null;
        }
      }
    };
    if (!textRevealRafRef.current) textRevealRafRef.current = 调度流式帧(reveal);
  }, [patch, rememberDisplayedText]);

  /**
   * 立即落定流式文本缓冲（工具边界让路用）。
   *
   * 打字机按 90 字/秒分帧揭示，tool_start 事件却同步推入工具卡。
   * 若不先落定，缓冲里剩余的文字会在工具卡之后才被揭示——此时 blocks 尾部
   * 已是工具卡，只能新开一块，同一句话在界面上就裂成几截（末段常只剩一两个字）。
   * 这里先把缓冲落定在工具卡之前，句子保持完整。
   */
  const flushTextReveal = useCallback((id) => {
    const state = textRevealRef.current;
    if (!id || !state || state.id !== id || !state.pending.length) return;
    if (textRevealRafRef.current) {
      textRevealRafRef.current();
      textRevealRafRef.current = null;
    }
    const chunk = state.pending;
    state.pending = "";
    rememberDisplayedText(id, (displayedTextRef.current.get(id) || "") + chunk);
    patch(id, (m) => {
      const blocks = 追加流式文本块([...(m.blocks || [])], chunk);
      return { ...m, blocks };
    });
  }, [patch, rememberDisplayedText]);

  // 2026-12-15-005 H2：收到终态（agent_end / run_finished）立即 flush 剩余 pending 并标 done，
  // 不再等打字机一帧帧排空拖慢收尾。
  const finishTextReveal = useCallback((id) => {
    const state = textRevealRef.current;
    if (!id) return;
    if (!state || state.id !== id) {
      patch(id, (m) => ({ ...m, status: agentErrorRef.current ? "error" : "done" }));
      return;
    }
    if (textRevealRafRef.current) {
      textRevealRafRef.current();
      textRevealRafRef.current = null;
    }
    const chunk = state.pending || "";
    state.pending = "";
    textRevealRef.current = null;
    if (chunk) {
      rememberDisplayedText(id, (displayedTextRef.current.get(id) || "") + chunk);
      patch(id, (m) => {
        const blocks = 追加流式文本块([...(m.blocks || [])], chunk);
        return { ...m, blocks, status: agentErrorRef.current ? "error" : "done" };
      });
    } else {
      patch(id, (m) => ({ ...m, status: agentErrorRef.current ? "error" : "done" }));
    }
  }, [patch, rememberDisplayedText]);

  // 2026-12-21（方案 2026-12-21-003 / ADR 0071）：agent_end(settledFinal) 当刻冻结流式揭示队列。
  // 不 flush、不丢文本：已揭示的前缀留在 blocks 中，未揭示部分由结论槽从该前缀按结论节奏续播；
  // 中断/失败/切会话/卸载仍走 finishTextReveal / cancelTextReveal 立即落定。
  const freezeTextReveal = useCallback((id) => {
    const state = textRevealRef.current;
    if (!id || !state || state.id !== id) return;
    if (textRevealRafRef.current) {
      textRevealRafRef.current();
      textRevealRafRef.current = null;
    }
    state.pending = "";
    textRevealRef.current = null;
  }, []);

  const scheduleFlush = useCallback((type, data) => {
    if (!streamBufRef.current) return;
    const buf = streamBufRef.current;
    if (type === "token") buf.text += data.text;
    else if (type === "thinking") buf.thinking += data.text;
    if (!rafRef.current) {
      rafRef.current = 调度流式帧(() => {
        rafRef.current = null;
        const id = streamingMsgIdRef.current;
        if (id && streamBufRef.current) {
          const { text, thinking } = streamBufRef.current;
          if (text || thinking) {
            patch(id, (m) => {
              let blocks = [...(m.blocks || [])];
              if (text) blocks = 追加流式文本块(blocks, text);
              if (thinking) blocks = 合并思考块(blocks, thinking);
              return { ...m, blocks };
            });
          }
          // 清空已刷新的增量
          streamBufRef.current.text = "";
          streamBufRef.current.thinking = "";
        }
      });
    }
  }, [patch]);

  // 同步外部 models
  useEffect(() => { if (modelsProp?.length) setModels(modelsProp); }, [modelsProp]);

  // 初始化模型：等待真实列表后再选择，避免 App 首次传入空数组时选中失效模型。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let d = { models: modelsProp || [], default: defaultModel || "" };
      if (!modelsProp?.length) {
        try { d = await listModels(); } catch {}
      }
      if (cancelled) return;
      const nextModels = d.models || [];
      setModels(nextModels);
      if (d.counts) setModelCounts(d.counts);
      const saved = localStorage.getItem(MODEL_KEY);
      // 会话自己的模型优先（thread 缓存），其次才是全局"上次使用"；否则切回会话
      // 会先把别的会话的模型显示出来，再由 connected 纠正（用户看到的模型跳变）。
      const cachedModel = threadCacheRef.current.get(threadId)?.model || "";
      // 计划 006 D2：会话模型 sessionStorage 缓存优先于全局偏好——刷新后本会话模型不丢，
      // 也不会被（可能来自其他窗口的）全局偏好覆盖。
      // 2026-11-11-010（计划 010 §2.4）：服务端默认（运行设置 defaultModel）优先于
      // "上次使用"（localStorage）——用户要求刷新默认 DeepSeek V4.1 Flash，而不是上次手动选的模型；
      // 会话级模型仍由 thread 缓存/sessionStorage 保持，此链只决定"新会话"的初始显示。
      const storedThreadModel = readThreadModelCache()[threadId] || "";
      const preferred = cachedModel || storedThreadModel || d.default || saved || "";
      const cur = nextModels.some((m) => m.id === preferred) ? preferred : (nextModels[0]?.id || "");
      setModel(cur);
      // 只做显示层初始化，不写全局偏好、不回推 onModelChange：
      // 这里每次切会话都会跑，回推会把「上一个会话的模型」推给当前会话。
      applyModelForSession(cur, nextModels);
      // 初始化只读取本地偏好，不主动触发 provider 初始化。真正发送时由服务端
      // 在同一个 admission 链路同步模型，避免页面加载/切换会话与 Agent 运行竞态。
    })();
    return () => { cancelled = true; };
  }, [modelsProp, defaultModel, clientId, threadId]);

  // 2026-11-10-005 模型切换修复：删除旧的"selectedModel ≠ model 时自动 changeModel"回切 effect。
  // 旧 effect 会把全局偏好（oaw_model，localStorage 跨窗口共享）强推给会话 runtime：
  //   · 恢复会话上报模型 → 被全局偏好回切（"刚恢复就变模型"）；
  //   · 服务端运行中回退（agent_model_fallback）→ 被再次切回不可用模型 → 循环；
  //   · 同浏览器另一窗口切模型 → 本窗口刷新后会被动跟随（跨窗口污染）。
  // 现在的语义（计划 006 D1）：oaw_model 只作"新会话默认模型"（见下方初始化 preferred 链），
  // 会话级切换只由用户在模型选择器显式点选（changeModel）触发；
  // 会话上报/回退只经 applyModelForSession 对齐显示，不再反向驱动切换。

  // 会话模型缓存（计划 006 D2）：sessionStorage 按浏览上下文隔离——刷新后恢复会话模型，
  // 又不跨窗口共享（避免全局偏好式的跨窗口污染）。
  const readThreadModelCache = useCallback(() => {
    try { return JSON.parse(sessionStorage.getItem("oaw_thread_model_v1") || "{}") || {}; } catch { return {}; }
  }, []);
  const writeThreadModel = useCallback((tid, id) => {
    if (!tid || !id) return;
    try {
      const map = readThreadModelCache();
      map[tid] = id;
      sessionStorage.setItem("oaw_thread_model_v1", JSON.stringify(map));
    } catch {}
  }, [readThreadModelCache]);

  function applyModel(id, list) {
    const m = (list || models).find((x) => x.id === id);
    setModelVision(!!m?.vision);
    localStorage.setItem(MODEL_KEY, id);
  }

  // 2026-11-06 会话隔离：服务端/会话上报的模型只属于「这个 thread 的运行时」，
  // 只能更新本地显示，绝不能写全局偏好（MODEL_KEY）或 App 级 selectedModel——
  // 否则切到另一个会话时会把它的模型反向推给当前会话（用户看到的「模型自动切换」）。
  // 2026-11-10-005：同时写入会话模型缓存（sessionStorage），刷新后本会话模型不丢。
  function applyModelForSession(id, list) {
    const m = (list || models).find((x) => x.id === id);
    setModelVision(!!m?.vision);
    writeThreadModel(threadId, id);
  }

  const changeModel = async (id) => {
    const prevModel = model;
    const reqThread = threadId;
    // 用户显式切换即视为已处理提示，避免横幅长期占用头部；同时清掉上一轮持久提示。
    setModelFallbackNotice(null);
    clearModelMsg();
    localModelSwitchRef.current = { at: Date.now(), target: id };
    setModelMsg("切换中...");
    // 计划 006 D3：成功提示短时；回退/失败提示持久显示（不再 setTimeout 清除），
    // 用户此前 2.5s 内没注意到"已回退到默认模型"就会误以为切换不生效。
    // 2026-12-15-003：请求返回前不再乐观 setModel/applyModel/onModelChange/rememberModel——
    // 排队（pending）或失败时显示模型与全局偏好必须保持原样，等真正生效后再持久化。
    let persistentMsg = "";
    try {
      const result = await setAgentModel(clientId, id, threadId);
      if (referencesThreadRef.current !== reqThread) return;
      // 运行中切换：服务端把切换排队到本轮结束（本轮仍由旧模型跑完），
      // 这里保持提示可见，等 model_switched(effective=now) 再收尾。
      if (result?.pending) {
        const queuedTarget = result.model || id;
        showModelMsg(`本轮仍由 ${result.current || "当前模型"} 执行；已排队，本轮结束后切换为 ${queuedTarget}`, { persistent: true });
        if (result.current && result.current !== prevModel) {
          setModel(result.current);
          applyModelForSession(result.current);
        }
        localModelSwitchRef.current = { at: Date.now(), target: queuedTarget, queued: true };
        setPendingModel(queuedTarget);
        return;
      }
      setPendingModel("");
      if (result?.model && result.model !== id) {
        setModel(result.model);
        applyModelForSession(result.model);
        // 不回推 onModelChange：回退是本会话事实，不能改全局偏好（与 model_switched 分支同语义）。
        rememberModel(result.model);
        persistentMsg = `连接失败，已回退到 ${result.model}（目标 ${id} 不可用）`;
      } else {
        const effective = result?.model || id;
        setModel(effective);
        applyModel(effective);
        writeThreadModel(reqThread, effective);
        onModelChange?.(effective);
        rememberModel(effective);
        showModelMsg("ok", { durationMs: 2500 });
      }
    }
    catch (e) {
      if (referencesThreadRef.current !== reqThread) return;
      persistentMsg = `切换失败: ${e.message}（仍在用原模型）`;
    }
    if (referencesThreadRef.current !== reqThread) return;
    if (persistentMsg) showModelMsg(persistentMsg, { persistent: true });
  };

  // SSE 连接
  // P1-1（2026-11-06）：attach 条件 = 恢复完成 或 本地已确认活跃 Run。
  const streamAttachAllowed = Boolean(agentReady || busy);
  useEffect(() => {
    // 历史可以先展示；恢复未完成且没有活跃 Run 时不要建连，避免服务端先创建空 runtime。
    // 例外：本地已确认活跃 Run（busy 由对账探测命中）时必须连——运行中 runtime 一定已存在，
    // attach 是安全的；否则 resume 失败会让正在跑的会话永久没有实时流（冻结的核心表现）。
    if (!streamAttachAllowed) return undefined;
    const generation = streamGenerationRef.current + 1;
    streamGenerationRef.current = generation;
    let es = null;
    let reconnectTimer = null;
    let stopped = false;
    let retryDelay = 500;
    let retryAttempt = 0;
    let connectionSerial = 0;
    // Qoder P0-1（开关 qoderSseBackoff，默认关）：
    // 基线为固定倍增 500ms → 5s 封顶且无抖动，服务端重启时 N 个标签页会同相位重连形成风暴。
    // 打开后改为指数退避 800ms → 30s 封顶 + 0.5~1.0× 抖动：失败次数越多退避越久，且各标签页错峰。
    // 关闭时走下方原基线分支（逐字保持历史行为），因此开关关闭 = 与优化前完全一致。
    const computeRetryDelay = () => {
      if (!flag("qoderSseBackoff")) return Math.min(5000, retryDelay * 2);
      const BASE = 800;
      const MAX = 30000;
      const exponential = Math.min(MAX, BASE * (2 ** retryAttempt));
      const jitter = 0.5 + Math.random() * 0.5;
      return Math.max(1, Math.round(exponential * jitter));
    };
    let watchdogTimer = null;
    let lastSignalAt = 0;
    let lastRecoveryAt = 0;
    let manualRecovery = false;
    const silenceLimit = Math.max(20000, numberFlag("heartbeatChatMs", 5000) * 2.5);
    // 2026-12-15-004 B8：50s 握手超时定时器存句柄，切会话/卸载时 clearTimeout，回调校验会话一致。
    let handshakeTimer = null;
    // 对话流是核心长连接（必需）：申请槽位时若超预算会顶掉可放弃的面板流，
    // 保证"切工作区/切会话"这类控制面请求永远有槽位可用。
    let slot = acquireStream("chat", { essential: true, priority: 1, label: "对话流" });

    const streamKey = JSON.stringify([workspace, clientId, threadId || ""]);
    const isCurrentGeneration = () => (
      !stopped && mountedRef.current && generation === streamGenerationRef.current
    );
    const resetReady = () => {
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      streamReadyRef.current = { promise, resolve, streamKey, generation };
    };
    handshakeDoneRef.current = false;
    eventCursorRef.current = eventCursorsRef.current.get(streamKey) || 0;
    resetReady();
    const markReady = (value) => {
      if (streamReadyRef.current?.generation === generation && streamReadyRef.current?.streamKey === streamKey) {
        streamReadyRef.current.resolve?.(value);
      }
    };

    const scheduleReconnect = (source) => {
      if (!isCurrentGeneration() || !source || source !== es) return;
      setConnected(false);
      handshakeDoneRef.current = false;
      if (handshakeTimer) clearTimeout(handshakeTimer);
      markReady(false);
      closeEventSourceQuietly(source, { client: clientId, thread: threadId || "" });
      es = null;
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      if (reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, retryDelay);
      retryDelay = computeRetryDelay();
      retryAttempt += 1;
    };
    
    const connect = () => {
      if (!isCurrentGeneration()) return;
      // P1-4：预算不足时不建连——否则会形成"不进预算表、却占同源连接"的黑流，
      // 更容易把浏览器 6 槽占满，反过来让控制面请求（含 resume）排队超时。
      // 2026-12-10（审计 SSE-P0-2）：slot 必须可重新申请；旧实现是 const，
      // 首次拿不到就每 1.5s 空转重试，会话永久卡在「连接中…」。
      if (!slot) slot = acquireStream("chat", { essential: true, priority: 1, label: "对话流" });
      if (!slot) {
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 1500);
        }
        return;
      }
      resetReady();
      const serial = ++connectionSerial;
      lastSignalAt = Date.now();
      
      const workspaceQuery = workspace ? `&cwd=${encodeURIComponent(workspace)}` : "";
      const cursorQuery = eventCursorRef.current ? `&after=${eventCursorRef.current}` : "";
      // 携带已知代际 ID：服务端据此判断游标是否属于旧通道并清零，
      // 否则 Runtime 重建后新通道的前 N 个事件会被旧游标整段过滤。
      const knownStreamId = streamIdsRef.current.get(streamKey) || "";
      const streamQuery = knownStreamId ? `&stream=${encodeURIComponent(knownStreamId)}` : "";
      const sessionQuery = sessionIdRef.current ? `&session=${encodeURIComponent(sessionIdRef.current)}` : "";
      const nextSource = new EventSource(`/api/agent/stream?client=${encodeURIComponent(clientId)}&tab=${encodeURIComponent(getTabId())}&thread=${encodeURIComponent(threadId || "")}${workspaceQuery}${sessionQuery}${cursorQuery}${streamQuery}`);
      es = nextSource;
      slot?.attach(() => closeEventSourceQuietly(nextSource, { client: clientId, thread: threadId || "" }));
      
      nextSource.onopen = () => {
        if (!isCurrentGeneration() || serial !== connectionSerial || es !== nextSource) return;
        // 仅表示 HTTP/SSE 通道打开；Agent 是否已就绪由服务端 connected 握手确认。
        // 运行时冷启动可能需要几十秒；不能在 Pi 还在初始化时 5 秒就反复重建连接。
        const reqThread = threadId;
        if (handshakeTimer) clearTimeout(handshakeTimer);
        handshakeTimer = window.setTimeout(() => {
          handshakeTimer = null;
          if (referencesThreadRef.current !== reqThread) return;
          if (isCurrentGeneration() && serial === connectionSerial && es === nextSource && !handshakeDoneRef.current) {
            scheduleReconnect(nextSource);
          }
        }, 50000);
      };
      handshakeDoneRef.current = false;

      nextSource.addEventListener("heartbeat", () => {
        if (!isCurrentGeneration() || serial !== connectionSerial || es !== nextSource) return;
        // 心跳只证明 SSE 通道仍存活；“Agent 已连接”由 connected 握手确认，
        // 避免 Runtime 还在初始化时提前显示为已连接。
        lastSignalAt = Date.now();
      });
      
      nextSource.onmessage = (e) => {
        if (!isCurrentGeneration() || serial !== connectionSerial || es !== nextSource) return;
        lastSignalAt = Date.now();
        try { 
          const payload = JSON.parse(e.data);
          // 2026-12-16 F-IV-1：游标与去重只认事件载荷自身的 id（connected/stream_resync/ask_user
          // 等无 id 帧不会伪造 e.lastEventId —— 按 SSE 规范它会继承上一帧 id）。
          // 已消费过的序号（回放重叠/重复帧）在进入处理器前直接丢弃，避免 token 重复追加。
          const eventId = Number(payload?.id || 0);
          const knownStreamId = streamIdsRef.current.get(streamKey) || "";
          const frameStreamId = String(payload?.streamId || knownStreamId || "");
          if (eventId > 0 && payload?.type !== "connected" && eventId <= eventCursorRef.current && (!knownStreamId || frameStreamId === knownStreamId)) {
            return;
          }
          // P2-1（开关 qoderSeqGapAlert，默认关）：发现游标跳变即记一条诊断。
          // 缺号一般源于服务端增量淘汰或回放窗口截断（截断另有 truncated / stream_resync 兜底），
          // 因此这里只做可观测记录，不改变重连与消费行为；仅首次缺号打一条 console 警告，避免刷屏。
          if (flag("qoderSeqGapAlert") && eventId > 0 && eventCursorRef.current > 0 && eventId > eventCursorRef.current + 1) {
            const gapCount = noteCursorGap(eventCursorRef.current, eventId);
            if (gapCount === 1) {
              console.warn(`[oaw] SSE 事件缺号：${eventCursorRef.current} → ${eventId}（缺 ${eventId - eventCursorRef.current - 1} 帧），已记入长连接诊断`);
            }
          }
          if (payload?.type === "connected") {
            handshakeDoneRef.current = true;
            const connectedStreamId = String(payload?.data?.streamId || "");
            const previousStreamId = streamIdsRef.current.get(streamKey) || "";
            // 代际变化：Runtime/会话重建后服务端序号从 1 重新开始，
            // 旧游标必须废弃，否则新通道事件会被整段过滤。
            if (connectedStreamId && previousStreamId && connectedStreamId !== previousStreamId) {
              eventCursorRef.current = 0;
              eventCursorsRef.current.delete(streamKey);
            }
            if (connectedStreamId) streamIdsRef.current.set(streamKey, connectedStreamId);
            const hasConnectedCursor = payload?.data?.cursor !== undefined && payload?.data?.cursor !== null;
            const connectedCursor = hasConnectedCursor ? (Number(payload.data.cursor) || 0) : 0;
            const connectedLatest = Number(payload?.data?.latest || 0);
            // 2026-12-16 返工：服务重启/历史窗口重置后服务端游标可能回落（甚至为 0），
            // 客户端游标必须同步回落到服务端值，否则新帧因序号 <= 旧高水位被入口去重门闩全部吞掉。
            // v4：缺 cursor 字段的旧服务端/夹具不参与回落比较，避免把 undefined 当 0 误归零。
            if (
              hasConnectedCursor && (
                connectedCursor < eventCursorRef.current
                || (connectedLatest > 0 && connectedLatest < eventCursorRef.current)
                || (!previousStreamId && connectedCursor === 0 && eventCursorRef.current > 0)
              )
            ) {
              eventCursorRef.current = connectedCursor;
              eventCursorsRef.current.set(streamKey, connectedCursor);
            } else if (hasConnectedCursor && connectedCursor > eventCursorRef.current) {
              eventCursorRef.current = connectedCursor;
              eventCursorsRef.current.set(streamKey, connectedCursor);
            }
            // 只有应用层握手成功后才清除退避；HTTP onopen 过早重置会让
            // Runtime 初始化失败时进入 500ms 高频重连循环。
            retryDelay = 500;
            retryAttempt = 0;
            markReady(true);
            if (manualRecovery) {
              manualRecovery = false;
              notifySuccess("当前会话已重新连接");
            }
          }
          // 事件处理成功后才提交应用层游标：单条事件处理器异常时游标不前进，
          // 重连后该事件会被重新回放，而不是被静默跳过。
          eventHandlerRef.current?.(payload);
          if (eventId > eventCursorRef.current) {
            eventCursorRef.current = eventId;
            eventCursorsRef.current.set(streamKey, eventId);
          }
        } catch (err) {
          console.error("SSE message parse error:", err);
        }
      };
      
      nextSource.onerror = () => {
        if (isCurrentGeneration() && serial === connectionSerial && es === nextSource) {
          scheduleReconnect(nextSource);
        }
      };
      // P2-2：静默阈值由服务端心跳间隔派生（默认心跳 5s → 阈值 20s，与基线完全一致）；
      // 若把心跳调大（低功耗 / 远程 SSH 场景），阈值随之放大，避免把正常的慢心跳误判成断线。
      watchdogTimer = setInterval(() => {
        // 某些代理/浏览器会保持 TCP 为 open，却不再触发 EventSource.onerror；
        // 服务端 heartbeat 正常时不会触发这里，超过静默阈值才强制重连。
        if (isCurrentGeneration() && Date.now() - lastSignalAt > silenceLimit) scheduleReconnect(nextSource);
      }, 5000);
    };
    
    connect();
    // 发送后长时间无事件（半开连接/重连失败）时强制重连，用服务端回放补齐内容
    const target = { clientId, threadId, workspace };
    const onForceReconnect = ({ detail } = {}) => {
      if (!isCurrentGeneration() || (detail && (detail.threadId !== threadId ||
        detail.clientId !== clientId || detail.workspace !== workspace || (detail.manual && embedded)))) return;
      const now = Date.now();
      if (now - lastRecoveryAt < 1500) return;
      lastRecoveryAt = now;
      if (detail?.manual) manualRecovery = true;
      if (es) scheduleReconnect(es);
      else {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        connect();
      }
      window.dispatchEvent(new CustomEvent("oaw:force-reconcile", { detail: target }));
    };
    const onWake = () => {
      if (!isCurrentGeneration() || document.hidden || !navigator.onLine) return;
      flushTextReveal(textRevealRef.current?.id);
      if (!es || Date.now() - lastSignalAt > silenceLimit) onForceReconnect();
      else if (runInProgressRef.current) window.dispatchEvent(new CustomEvent("oaw:force-reconcile", { detail: target }));
    };
    window.addEventListener("online", onWake);
    window.addEventListener("pageshow", onWake);
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("oaw:force-reconnect", onForceReconnect);
    
    return () => {
      stopped = true;
      connectionSerial += 1;
      window.removeEventListener("oaw:force-reconnect", onForceReconnect);
      window.removeEventListener("online", onWake);
      window.removeEventListener("pageshow", onWake);
      document.removeEventListener("visibilitychange", onWake);
      if (es) closeEventSourceQuietly(es, { client: clientId, thread: threadId || "" });
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (watchdogTimer) clearInterval(watchdogTimer);
      if (handshakeTimer) clearTimeout(handshakeTimer);
      slot?.release();
      markReady(false);
      if (streamReadyRef.current?.generation === generation && streamReadyRef.current?.streamKey === streamKey) {
        streamReadyRef.current = null;
      }
    };
  }, [clientId, threadId, workspace, streamAttachAllowed]);

  // 恢复/切换会话、SSE 就绪/重连/模型切换后拉取服务端保存的上下文用量：
  // 2026-12-16 F-II-1/3：旧实现只在 (clientId, threadId) 变化时拉一次，冷启时抢跑在
  // resume 之前拿到 usage:null 就永远放弃，且 `s.usage ? s : ...` 拒绝覆写旧会话残留。
  // 现在依赖 agentReady/connected 补拉；非实时状态按当前 thread 强制覆写，实时运行中只补空缺。
  // 返工补充：慢快照防覆盖（usageEventVersionRef），且被版本门闩跳过时仍补齐缺失的窗口/压缩线元数据。
  useEffect(() => {
    let cancelled = false;
    if (!clientId) return undefined;
    const reqThread = threadId || "";
    const reqSeq = (usageRequestSeqRef.current += 1);
    const versionAtStart = usageEventVersionRef.current;
    (async () => {
      try {
        const res = await fetch(`/api/agent/runtime?client=${encodeURIComponent(clientId)}&thread=${encodeURIComponent(reqThread)}`, { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (cancelled || usageRequestSeqRef.current !== reqSeq) return;
        if (String(referencesThreadRef.current || "") !== reqThread) return;
        const snapshotUsage = buildUsageFromSnapshot(data?.usage);
        if (!snapshotUsage) return;
        const localLive = Boolean(runInProgressRef.current) || Boolean(busyRef.current) || LIVE_RUN_STATUSES.has(String(runStateRef.current?.status || ""));
        setRunState((s) => {
          if (usageEventVersionRef.current !== versionAtStart) {
            // 请求发出后已有新用量 SSE 事件：慢快照的数据部分可能过期，不得覆盖当前上下文用量；
            // 但窗口/压缩线等属于服务端配置元数据，当前缺失时允许补齐（修模型切换后元数据缺口）。
            const current = s.usage && typeof s.usage === "object" ? s.usage : null;
            if (!current) return s;
            const meta = {};
            let changed = false;
            for (const key of ["contextWindow", "compactThreshold", "compactionMode", "compactThresholdSource", "compactionReserveTokens", "compactionKeepRecentTokens"]) {
              if ((current[key] === undefined || current[key] === null) && snapshotUsage[key] !== undefined && snapshotUsage[key] !== null) {
                meta[key] = snapshotUsage[key];
                changed = true;
              }
            }
            return changed ? { ...s, usage: { ...current, ...meta } } : s;
          }
          if (localLive) {
            const state = resolveContextUsageState(s.usage);
            if (state === USAGE_STATE.KNOWN || state === USAGE_STATE.STALE || state === USAGE_STATE.ZERO) return s;
            return { ...s, usage: snapshotUsage };
          }
          return { ...s, usage: snapshotUsage };
        });
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [clientId, threadId, agentReady, connected, model, usageRefreshTick]);

  // Run 的 steps 是 Todo 的唯一事实来源。对话事件只负责实时刷新，
  // 这里在拿到 runId 后立即拉取，并在执行期间短轮询，避免 Todo 只存在于任务中心。
  // 同时覆盖“后端已完成但 SSE 终结事件丢失”的情况：用当前 thread 找回 Run，
  // 再注入一个幂等的 run_finished，让输入框和状态栏恢复可用。
  // OAW_REPLAY_RECOVER：开关快照异步到达（初始全关），就绪后重跑一次冷启动探测。
  useEffect(() => {
    let active = true;
    flagsReady.then(() => {
      if (!active) return;
      setReplayFlagsTick((t) => t + 1);
      // 批次 2 / 4.4：开关快照异步到达。水合若在快照就绪前跑过，锚点会按
      // replayRecover=关 的基线分支定死（回放 token 拼进上一轮气泡）。
      // 快照就绪后只纠正这一处**差值**：replayRecover=开 时锚点必须是 null，
      // 由 ensureAssistant 新建气泡承载回放内容。不重跑整个水合 effect
      // （重跑会重置 messages / 滚动位置 / 草稿 / 队列）。
      if (!flag("replayRecover")) return;
      if (!runInProgressRef.current) return;
      if (!assistantIdRef.current) return;
      assistantIdRef.current = null;
      streamingMsgIdRef.current = null;
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  useEffect(() => {
    const runId = runState.runId;
    const activeStatuses = ["running", "queued", "waiting_user", "recovering", "cancel_requested", "finishing"];
    // 统一校验：新 prompt 待确认（awaitingPromptRunRef）或已锚定到别的 Run 时，迟到的 HTTP 响应
    //（listRuns/getRun 旧快照）整体丢弃——不写 todos、不更新锚点/state、不建气泡。
    const isStaleRunResponse = (targetRunId) => {
      if (awaitingPromptRunRef.current) return true;
      if (activeRunIdRef.current && targetRunId && activeRunIdRef.current !== targetRunId) return true;
      return false;
    };
    const shouldReconcile = busy || activeStatuses.includes(runState.status);
    if (!shouldReconcile) {
      // 2026-11-06 冻结修复：本地可能既没有 busy 也没有活跃状态，但对账探测不能再依赖
      // 「本地已判定 live」（自举死锁）或默认关闭的 replayRecover 开关。每次切入会话
      //（thread 变化时已清除标记）无条件探测一次：
      //   · 命中活跃 Run → 恢复 busy/runState/activeRunId/执行轨迹，并冲刷缓冲的回放事件；
      //   · 未命中 → 丢弃 Run 级旧回放缓冲；非 Run 级事件（model_switched/context_compacted/stats 等）
      //     已在 handleEvent 入口直通处理，不再在探测窗口被吞。
      // 2026-12-16 F-IV-1：探测令牌提供取消守卫，避免被新探测/切会话/发送接管后仍回写旧缓冲。
      if (!threadId) {
        setTodoItems([]);
        todoSyncRef.current = null;
        return undefined;
      }
      if (replayProbedThreadsRef.current.has(threadId)) {
        // 已探测过本 thread：进入终态（completed/failed/cancelled）时不得清空 todoItems，
        // 否则完成瞬间进度圈消失、刷新后不可回看。终态清单保留到发送新一轮/切换会话。
        return undefined;
      }
      replayProbedThreadsRef.current.add(threadId);
      const probeState = { pending: true, thread: threadId };
      replayProbeRef.current = probeState;
      replayBufferRef.current = [];
      const probeThread = threadId;
      void (async () => {
        let live = null;
        probeLiveRunRef.current = null;
        try {
          const result = await listRuns(probeThread, 12, { cwd: workspace, includeEvents: "all" });
          if (replayProbeRef.current !== probeState) return; // 已切走/被新探测或发送接管：不得回写旧探测
          if (replayProbeRef.current.thread !== probeThread) return; // 已切走：新探测接管
          live = (result?.runs || [])
            .filter((item) => item?.clientId === clientId && activeStatuses.includes(item.status))
            .sort((a, b) => String(b.startedAt || "").localeCompare(String(a.startedAt || "")))[0] || null;
          // 校验：新 prompt 待确认、或已锚定到别的 Run 时，本探测的 live 是迟到的旧响应，
          // 视作未命中（live=null）整体丢弃，不写锚点/state/气泡/todo。
          if (live && isStaleRunResponse(live.id)) live = null;
          if (live) {
            // 先登记 live 事实：并发的历史水合据此保留 busy/终态，不再降级成 idle。
            // 探测前锚点：若探测期间已切轮/已锚定到别的 Run，迟到的旧 Run 快照不得覆盖新 Run。
            const anchorBeforeProbe = activeRunIdRef.current;
            probeLiveRunRef.current = { thread: probeThread, runId: live.id, status: live.status };
            runInProgressRef.current = true;
            activeRunIdRef.current = live.id;
            setBusy(true);
            setRunState((s) => ({ ...s, status: live.status, runId: live.id, task: live.task || s.task, artifacts: live.artifacts || s.artifacts, references: live.references || s.references, mode: normalizeUiMode(live.task?.mode) }));
            // 无计划（todos 为空/不存在）时不回退到 steps：steps 是底层工具执行事实，不是计划，
            // 避免把工具调用次数伪装成待办/进度。HTTP 与 SSE 共用同一套 runId+序号判定：
            // 更高序号的空清单会清空旧计划（authoritative），迟到旧序号/无序号旧快照不覆盖。
            const nextTodos = Array.isArray(live.todos) ? live.todos : [];
            const resolved = resolveTodoSnapshot(todoSyncRef.current, { runId: live.id, seq: snapshotSeqOf(live), todos: live.todos }, { currentRunId: anchorBeforeProbe });
            if (resolved.accept) {
              todoSyncRef.current = { runId: resolved.runId, seq: resolved.seq };
              if (nextTodos.length || resolved.authoritative) setTodoItems((previous) => {
            if (previous === nextTodos) return previous;
            if (Array.isArray(previous) && previous.length === nextTodos.length) {
              try {
                if (JSON.stringify(previous) === JSON.stringify(nextTodos)) return previous;
              } catch {}
            }
            return nextTodos;
          });
            }
            // 运行动画/轨迹：列表接口只给尾部 160KB 事件（早期 turn_started/tool_start 会被裁掉），
            // 单条 Run 查询不受预算限制，恢复一律以它为准。
            let fullEvents = Array.isArray(live.events) ? live.events : [];
            try {
              const detail = await getRun(live.id);
              if (Array.isArray(detail?.run?.events) && detail.run.events.length > fullEvents.length) {
                fullEvents = detail.run.events;
              }
            } catch {}
            if (replayProbeRef.current !== probeState || replayProbeRef.current.thread !== probeThread) return;
            // F4：恢复的流式内容进新气泡，不续写历史最后一条 assistant（防跨轮拼接）。
            ensureLiveBubble(live.id, live.status);
            const flowEvents = fullEvents
              .filter((event) => FLOW_EVENT_TYPES.has(event?.type))
              .map((event, eventIndex) => ({
                ...event,
                key: event.key || `run:${live.id}:${event.seq || eventIndex}`,
                data: { ...(event.data || {}), runId: event.data?.runId || live.id },
                at: event.at || new Date().toISOString(),
              }));
            if (flowEvents.length) {
              replaceExecutionEvents(flowEvents);
              runEventsRestoreRef.current = live.id;
            }
          } else {
            // 未命中活跃 Run：若本会话最近一次 Run 已进入终态（completed/failed/cancelled），
            // 按最后一次 Run 的 todos 恢复终态清单（与任务中心一致），刷新/切回可回看。
            const terminalRun = (result?.runs || [])
              .filter((item) => item?.clientId === clientId && ["completed", "failed", "cancelled", "aborted"].includes(item.status))
              .sort((a, b) => String(b.finishedAt || b.startedAt || "").localeCompare(String(a.finishedAt || a.startedAt || "")))[0] || null;
            if (terminalRun && !isStaleRunResponse(terminalRun.id)) {
              const nextTodos = Array.isArray(terminalRun.todos) ? terminalRun.todos : [];
              const resolved = resolveTodoSnapshot(todoSyncRef.current, { runId: terminalRun.id, seq: snapshotSeqOf(terminalRun), todos: terminalRun.todos }, { currentRunId: activeRunIdRef.current });
              if (resolved.accept) {
                todoSyncRef.current = { runId: resolved.runId, seq: resolved.seq };
                if (nextTodos.length || resolved.authoritative) setTodoItems((previous) => {
            if (previous === nextTodos) return previous;
            if (Array.isArray(previous) && previous.length === nextTodos.length) {
              try {
                if (JSON.stringify(previous) === JSON.stringify(nextTodos)) return previous;
              } catch {}
            }
            return nextTodos;
          });
                // 标记本 thread 的终态清单已恢复：随后完成的历史水合不得再把 todoItems 清空（竞态）
                terminalTodoThreadRef.current = probeThread;
              }
            }
          }
        } catch {}
        if (replayProbeRef.current !== probeState) return; // 探测已被接管/取消：不得丢弃新主体的事件
        replayProbeRef.current = { pending: false, thread: null };
        const buffered = replayBufferRef.current;
        replayBufferRef.current = [];
        if (live) for (const ev of buffered) eventHandlerRef.current?.(ev);
        // 未命中 live：带 runId 的旧回放（含 stats/context_compacted）丢弃，只兜底透传无 runId 的非 Run 级事件。
        if (!live) {
          for (const ev of buffered) {
            const env = ev?.event || ev || {};
            const data = env?.data || {};
            if (!data?.runId) eventHandlerRef.current?.(ev);
          }
        }
      })();
      return undefined;
    }
    let cancelled = false;
    let inFlight = false;
    const refresh = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        let run = null;
        if (runId) {
          // F-IV-2：运行中对账只取状态/待办轻量字段（避免每 900ms 拉整条 Run 数百 KB 事件）；
          // 终态或需要补事件时再按需拉一次完整 Run。
          run = (await getRun(runId, { fields: "todo" }))?.run || null;
        } else {
          const result = await listRuns(threadId, 12, { cwd: workspace });
          run = (result?.runs || [])
            .filter((item) => item?.clientId === clientId && activeStatuses.includes(item.status))
            .sort((a, b) => String(b.startedAt || "").localeCompare(String(a.startedAt || "")))[0] || null;
        }
        if (cancelled || !run) return;
        // 校验：新 prompt 待确认、或已锚定到别的 Run 时，本对账的 run 是旧响应，整体丢弃。
        if (isStaleRunResponse(run.id)) return;
        // 无计划时不再回退到 steps（见上方 replay 探测同一口径）：空清单即空态。
        // HTTP 与 SSE 共用同一套 runId+序号判定（resolveTodoSnapshot）；
        // currentRunId 用当前权威锚点拦截迟到的旧 Run HTTP 回写。
        const nextTodos = Array.isArray(run.todos) ? run.todos : [];
        const resolved = resolveTodoSnapshot(todoSyncRef.current, { runId: run.id, seq: snapshotSeqOf(run), todos: run.todos }, { currentRunId: activeRunIdRef.current });
        if (resolved.accept) {
          todoSyncRef.current = { runId: resolved.runId, seq: resolved.seq };
          if (nextTodos.length || resolved.authoritative) setTodoItems((previous) => {
            if (previous === nextTodos) return previous;
            if (Array.isArray(previous) && previous.length === nextTodos.length) {
              try {
                if (JSON.stringify(previous) === JSON.stringify(nextTodos)) return previous;
              } catch {}
            }
            return nextTodos;
          });
        }
        const terminal = ["completed", "failed", "cancelled", "aborted"].includes(run.status);
        // 轻量对账没有 events：终态为补 run_finished 指标/明细再拉一次完整 Run。
        if (terminal && runId && !Array.isArray(run.events)) {
          try {
            const detail = await getRun(run.id);
            if (detail?.run) run = detail.run;
          } catch {}
          if (cancelled) return;
          if (isStaleRunResponse(run.id)) return;
        }
        // 运行中对账要同时守住两件事（刷新/切会话后事件窗口可能已被裁剪）：
        //   1) live 事实与恢复气泡不能被后续水合/快照替换丢掉（否则终止按钮消失）；
        //   2) 用单条 Run 的完整事件补齐 executionFlow 缺失的早期 turn_started/tool_start，
        //      轮次归属才不会全部退化到第 1 轮。
        if (!terminal && run.id) {
          probeLiveRunRef.current = { thread: threadId, runId: run.id, status: run.status };
          ensureLiveBubble(run.id, run.status);
          const currentEvents = executionEventsRef.current || [];
          const firstType = String(currentEvents[0]?.type || "");
          const hasHead = currentEvents.length > 0 && RUN_HEAD_FLOW_TYPES.has(firstType);
          // 只在实时轨迹明显缺头（水合被清空 / 回放窗口只剩尾部）且本轮尚未恢复时
          // 才补全事件；已有头事件时不再二次拉完整 Run，900ms 轻量对账恒定 1 次 fields=todo。
          const needsEventRestore = !hasHead && (!currentEvents.length || runEventsRestoreRef.current !== run.id);
          let fullRun = run;
          if (needsEventRestore && (!Array.isArray(fullRun.events) || !runId)) {
            try {
              const detail = await getRun(run.id);
              if (detail?.run) fullRun = detail.run;
            } catch {}
          }
          if (cancelled) return;
          // 二次 await（getRun 补全事件）返回后再校验：期间可能切轮/发送/锚定别的 Run。
          if (isStaleRunResponse(run.id)) return;
          let flowEvents = [];
          if (!hasHead) {
            flowEvents = (Array.isArray(fullRun.events) ? fullRun.events : [])
              .filter((event) => FLOW_EVENT_TYPES.has(event?.type))
              .map((event, eventIndex) => ({
                ...event,
                key: event.key || `run:${run.id}:${event.seq || eventIndex}`,
                // 打上归属：水合/后续 Run 判断事件属于哪一轮，不能只看 data.runId
                // （Run 落盘事件本身不带 runId）。
                data: { ...(event.data || {}), runId: event.data?.runId || run.id },
                at: event.at || new Date().toISOString(),
              }));
          }
          // 每轮只恢复一次——长 Run 的首事件永远不是 run_admitted，若不记住已恢复，
          // 900ms 对账会反复清空 80ms 队列并重渲染。
          if (hasHead) {
            runEventsRestoreRef.current = run.id;
          } else if (needsEventRestore && flowEvents.length) {
            replaceExecutionEvents(flowEvents);
            runEventsRestoreRef.current = run.id;
          }
        } else if (terminal && probeLiveRunRef.current?.runId === run.id) {
          probeLiveRunRef.current = null;
        }
        // 只有活动 Run 才能成为 SSE 过滤锚点；历史终态 Run 只用于展示，
        // 否则切回历史会话后，下一轮新 Run 的事件会被旧 ID 丢弃。
        if (!terminal && !activeRunIdRef.current && run.id) {
          // 2026-12-16 返工：对账确认活跃 Run 后确立锚点并冲刷该 Run 的早到缓冲事件。
          bindRunAnchor(run.id);
        }
        if (terminal && activeRunIdRef.current === run.id) activeRunIdRef.current = null;
        if (run.id && run.id !== runState.runId) {
          setRunState((state) => ({ ...state, runId: run.id, status: run.status, task: run.task || state.task, artifacts: run.artifacts || state.artifacts, references: run.references || state.references }));
        }
        if (terminal && !reconciledRunIdsRef.current.has(run.id)) {
          reconciledRunIdsRef.current.add(run.id);
          eventHandlerRef.current?.({
            id: `reconcile-${run.id}`,
            type: "run_finished",
            at: run.finishedAt || run.updatedAt || new Date().toISOString(),
            data: {
              runId: run.id,
              status: run.status,
              artifacts: run.artifacts || [],
              references: run.references || [],
              verificationStatus: run.verificationStatus || "not_checked",
              finalText: [...(run.events || [])].reverse().find((item) => item?.type === "assistant_final" && String(item?.data?.text || "").trim())?.data?.text || "",
              // 带上本轮事件：结果卡的「用时 / 每轮 token」明细由回合与用量事件归约而来，
              // SSE 的 run_finished 不带事件（体积考虑），只有这条对账路径能补齐，
              // 否则刚跑完的一轮要等重开会话才看得到指标。
              events: Array.isArray(run.events) ? run.events : [],
              recovered: true,
            },
          });
        }
      } catch {} finally {
        inFlight = false;
      }
    };
    void refresh();
    // stream_resync 等场景要求立即对账一次，不等下一个轮询周期
    const onForceReconcile = ({ detail } = {}) => {
      if (!detail || (detail.clientId === clientId && detail.threadId === threadId && detail.workspace === workspace)) void refresh();
    };
    window.addEventListener("oaw:force-reconcile", onForceReconcile);
    const timer = shouldReconcile ? window.setInterval(refresh, 900) : null;
    return () => {
      cancelled = true;
      window.removeEventListener("oaw:force-reconcile", onForceReconcile);
      if (timer) window.clearInterval(timer);
    };
  }, [clientId, threadId, workspace, runState.runId, runState.status, busy, replayFlagsTick, bindRunAnchor]);

  const acceptSystemEvent = useCallback((key) => {
    const value = String(key || "");
    if (!value) return true;
    if (systemEventKeysRef.current.has(value)) return false;
    systemEventKeysRef.current.add(value);
    // 限制长期运行的浏览器标签页内存增长。
    if (systemEventKeysRef.current.size > 600) {
      const first = systemEventKeysRef.current.values().next().value;
      if (first) systemEventKeysRef.current.delete(first);
    }
    return true;
  }, []);

  function handleEvent(ev) {
    const envelope = ev?.event || ev || {};
    const { type, data = {} } = envelope;
    const eventRunId = data?.runId || null;
    // 冷启动/切回探测期间先缓冲通道回放事件，探测完成后统一冲刷：
    // 避免探测竞态窗口内的 token/tool 事件因 busy/idle 门闩被静默丢弃（2026-11-06 冻结修复）。
    // 2026-12-16 返工：探测窗口只直通不带 runId 的非 Run 级事件（如 model_switched）；
    // 带 runId 的回放（含 stats/context_compacted）必须等探测确认 live 后再冲刷，避免旧 Run 回放污染当前用量/会话。
    const probePassThrough = !eventRunId;
    if (replayProbeRef.current.pending && replayProbeRef.current.thread === threadId && type !== "connected" && !probePassThrough) {
      if (replayBufferRef.current.length < 6000) replayBufferRef.current.push(ev);
      return;
    }
    // 终态围栏：Run 已经 run_finished 后，服务端/通道回放仍可能送来迟到增量。
    // 这些事件只允许 connected/run_finished/memory_extraction_* 通过——记忆抽取是
    // Run 成功后服务端异步补发的轻量状态行（执行句柄.mjs，不携带正文），归位到
    // C1/C2 时间线展示（2026-11-20 记忆归位），其余增量继续拦截以免界面复活。
    if (eventRunId && finishedRunIdsRef.current.has(String(eventRunId)) && !["connected", "run_finished"].includes(type) && !type.startsWith("memory_extraction")) return;
    // 重连会回放历史事件。已知当前 Run 时，旧 Run 的事件不能污染当前对话。
    if (eventRunId && activeRunIdRef.current && eventRunId !== activeRunIdRef.current) return;
    const runInProgress = runInProgressRef.current || busy || LIVE_RUN_STATUSES.has(runState.status);
    // 2026-12-16 返工（慢 POST 窗口）：运行中但本轮锚点尚未建立时，任何带 runId 的非锚点事件
    // 先按 runId 暂存，待 run_admitted/turn_started/HTTP runId/探测 live 确立锚点后只冲刷本轮事件；
    // 未登记旧 Run 的事件不会穿透写入新气泡/用量，合法早到事件（capability_plan/token 等）不丢。
    const confirmedRunId = String(probeLiveRunRef.current?.runId || "");
    const currentRunStateId = String(runStateRef.current?.runId || "");
    if (
      eventRunId
      && runInProgress
      && !activeRunIdRef.current
      && (awaitingPromptRunRef.current || !RUN_ANCHOR_EVENT_TYPES.has(type))
      && eventRunId !== confirmedRunId
      && eventRunId !== currentRunStateId
    ) {
      const bufferKey = String(eventRunId);
      const list = unanchoredEventsRef.current.get(bufferKey) || [];
      if (list.length < 800) list.push(ev);
      unanchoredEventsRef.current.set(bufferKey, list);
      if (unanchoredEventsRef.current.size > 6) {
        const firstKey = unanchoredEventsRef.current.keys().next().value;
        if (firstKey && firstKey !== bufferKey) unanchoredEventsRef.current.delete(firstKey);
      }
      return;
    }
    // 2026-12-16 F-IV-1：只有新 Run 建档/首回合类事件能确立锚点，且必须尚未被终态围栏登记。
    // 旧 Run 迟到的 stats/memory/工具事件不再能劫持 activeRunIdRef，导致新 Run 全部丢帧。
    if (
      eventRunId
      && !activeRunIdRef.current
      && !finishedRunIdsRef.current.has(String(eventRunId))
      && RUN_ANCHOR_EVENT_TYPES.has(type)
    ) {
      bindRunAnchor(eventRunId);
    }
    // Agent Teams：team_* 事件只更新只读投影，不进入消息气泡，也不改变运行态。
    // 独立于 FLOW_EVENT_TYPES，保证团队面板在后台 Run/重连回放时也能重建。
    if (type.startsWith("team_")) {
      const nextTeam = reduceTeamEvent(teamRef.current, {
        type,
        data,
        seq: Number(envelope.seq || envelope.id || 0) || 0,
        at: envelope.at,
      });
      if (nextTeam !== teamRef.current) emitTeam(nextTeam);
      // 2026-11-09：记录“本轮建议/是否建队”，用于 Run 收尾提示（不进入过程流）。
      if (type === "team_suggested") teamSuggestedRunRef.current = String(data?.runId || eventRunId || "");
      if (type === "team_started") teamStartedRunRef.current = String(data?.runId || eventRunId || "");
    }
    if (type !== "connected") agentEventAtRef.current = Date.now();
    // 首字延迟：首个 SSE 事件、首个正文增量分别打点（方案 §3.5）。
    // 这两个时刻与服务端的 provider 事件成对，可以把“服务端慢”和“前端渲染慢”分开。
    if (type !== "connected") markLatency("firstEventAt");
    if (type === "run_admitted" && data?.runId) patchLatencyMeta({ runId: data.runId });
    // 记忆抽取在 Run 收尾后异步补发（此时已不在运行态）：放行进执行流，
    // 只作为 C1/C2 时间线的状态行展示（2026-11-20 记忆归位）。
    const flowGateOpen = FLOW_EVENT_TYPES.has(type)
      && (runInProgress || eventRunId === activeRunIdRef.current || type.startsWith("memory_extraction"));
    if (flowGateOpen) {
      const sequence = Number(envelope.id || envelope.seq || 0);
      const eventKey = sequence ? `seq:${sequence}` : `${type}:${eventRunId || "current"}:${envelope.at || Date.now()}`;
      enqueueExecutionEvent({ key: eventKey, type, data, at: envelope.at || new Date().toISOString() });
    }
    let aid = assistantIdRef.current;
    // 当前 Run 气泡判定：水合历史消息的 createdAt 早于本页面挂载；
    // 有 runId 的事件必须匹配该 runId 或仍是无 runId 的本轮初始气泡。
    const isCurrentRunBubble = (id, runId = null) => {
      if (!id) return false;
      const bubble = (messagesRef.current || []).find((m) => m?.id === id);
      if (!bubble) return true; // 刚创建、尚未进 messagesRef
      if (runId) return bubble.runId === runId || (!bubble.runId && Number(bubble.createdAt || 0) >= pageMountedAtRef.current);
      return Number(bubble.createdAt || 0) >= pageMountedAtRef.current;
    };
    // 刷新、断线重连或切换回正在执行的子对话时，历史事件可能先于本地气泡到达。
    // 只在本轮仍处于运行态时恢复气泡，避免把已完成历史重复渲染一遍。
    const ensureAssistant = (force = false) => {
      if (assistantIdRef.current) {
        lastAssistantIdRef.current = assistantIdRef.current;
        return assistantIdRef.current;
      }
      // OAW_REPLAY_RECOVER：探测恢复的运行上下文经 ref 同步生效（state 可能尚未提交），
      // 故 runInProgressRef 也放行；flag 关时与基线判定完全一致。
      const replayRecoverGate = flag("replayRecover") && runInProgressRef.current;
      if (!force && !busy && !LIVE_RUN_STATUSES.has(runState.status) && !replayRecoverGate) return null;
      const recoveredId = newId();
      assistantIdRef.current = recoveredId;
      lastAssistantIdRef.current = recoveredId;
      streamingMsgIdRef.current = recoveredId;
      currentRunBubbleIdRef.current = recoveredId;
      streamBufRef.current = { text: "", thinking: "" };
      // 恢复出来的气泡必须带上当前 Run 锚点：否则 timelinePath=false，实时尾部会落到
      // 旧的 `.message-process-fold` 路径（"执行过程/实时" + 滚动容器），与正常运行形态不一致。
      const recoveredRunId = activeRunIdRef.current || runState.runId || null;
      setMessages((ms) => ms.some((message) => message.id === recoveredId)
        ? ms
        : [...ms, { id: recoveredId, role: "assistant", runId: recoveredRunId || undefined, runStatus: runState.status || undefined, blocks: [], status: "streaming", images: [], createdAt: Date.now(), threadId: threadId || undefined }]);
      aid = recoveredId;
      return recoveredId;
    };
    // 追加/更新 block 的辅助函数
    const appendToBlock = (type, field, text, makeNew) => {
      if (!aid) return;
      patch(aid, (m) => {
        const blocks = [...(m.blocks || [])];
        const last = blocks[blocks.length - 1];
        if (last && last.type === type) {
          last[field] = (last[field] || "") + text;
          return { ...m, blocks };
        }
        blocks.push(makeNew(text));
        return { ...m, blocks };
      });
    };
    switch (type) {
case "runtime_connecting":
        {
          const at = envelope.at || new Date().toISOString();
          const sequence = Number(envelope.id || envelope.seq || 0);
          runtimeConnectingEventRef.current = {
            key: sequence ? `seq:${sequence}` : `${type}:${eventRunId || "current"}:${at}`,
            type,
            data,
            at,
          };
        }
        setConnected(false);
        // 用户按下发送后最关心的是"模型在不在动"。这里保持"思考中"的措辞，
        // 只把当前在等什么作为括号补充，不再让状态行读起来像"还没开始"。
        setAgentPhase((current) => (/思考中/.test(String(current || "")) ? "思考中（准备运行时）" : "准备会话运行时"));
        break;
      case "runtime_init_failed":
        // 运行时初始化失败是终态：必须同时解除 busy 与运行锚点，
        // 否则界面会停留在“准备会话运行时”，输入框无法恢复。
        setConnected(false);
        setAgentPhase(data?.message || "会话运行时初始化失败");
        showModelMsg(data?.message || "会话运行时初始化失败，请重试或检查模型配置", { durationMs: 4200 });
        setBusy(false);
        runInProgressRef.current = false;
        setRunState((s) => (s.status === "failed" ? s : { ...s, status: "failed" }));
        break;
      case "stream_resync":
        // 游标与当前历史窗口已不连续（高频增量被淘汰 / 首连只回放了尾部）。
        // 不再要求"本地已知在运行"：清掉探测标记并重跑对账 effect，用服务端 Run 事实重建。
        setAgentPhase("事件流已重同步");
        // 2026-12-16 F-II-1/IV-3：空闲淘汰/重建后的重连需要补拉运行时用量快照。
        setUsageRefreshTick((t) => t + 1);
        replayProbedThreadsRef.current.delete(threadId);
        window.dispatchEvent(new CustomEvent("oaw:force-reconcile", { detail: { clientId, threadId, workspace } }));
        // P3 快照兜底（2026-11-30）：把会话定位交给 App，从持久 JSONL 重建
        // 消息基线——普通问答不再只依赖 Run 对账（切回/刷新"变样/丢内容"）。
        window.dispatchEvent(new CustomEvent("oaw:snapshot-hydrate", {
          detail: {
            sessionId: data?.snapshotHint?.sessionId || sessionId || "",
            threadId: threadId || "",
          },
        }));
        setReplayFlagsTick((t) => t + 1);
        break;
      case "connected":
        runtimeConnectingEventRef.current = null;
        setConnected(true);
        // 断线重连可能错过 interaction_* 事件：用服务端列表补一次对账（关闭时是 no-op）。
        if (interactionHubRef.current) refreshInteractionsRef.current?.();
        if (data.model && data.model !== model) {
          // 只同步本会话显示：这是服务端该 thread 运行时的真实模型，不是全局偏好。
          setModel(data.model);
          applyModelForSession(data.model);
          if (data.modelFallbackFrom) {
            showModelMsg(`旧模型连接失败，已恢复到 ${data.model}`, { durationMs: 3600 });
          }
        }
        break;
      case "run_admitting":
        setAgentPhase("准备任务");
        break;
      case "run_admitted":
        setAgentPhase("任务已受理");
        if (data.runId) {
          // Run ID 全局唯一；这里防御性移除，允许同一 ID 的恢复/重试重新进入运行态。
          finishedRunIdsRef.current.delete(String(data.runId));
          setRunState((s) => ({ ...s, runId: data.runId }));
          // 新 Run 默认没有团队；team_started 会在本 Run 内重新建立。
          if (teamRef.current?.runId && String(teamRef.current.runId) !== String(data.runId)) emitTeam(null);
        }
        // 新的一轮任务开始：上一轮的系统提示摘要不再跟随，避免长期堆在顶部
        clearSystemNotes();
        break;
      case "model_request_started":
        setAgentPhase("正在请求模型");
        break;
      case "agent_started":
        setAgentPhase("模型已开始处理");
        ensureAssistant();
        break;
      case "turn_started":
        setAgentPhase("模型正在生成");
        break;
      // 文本 token：节流合并到 blocks
      case "token": {
        setAgentPhase("生成回复");
        if (!aid) aid = ensureAssistant();
        if (aid) enqueueTextReveal(aid, data.text);
        markLatency("firstTextDeltaAt");
        // 状态栏 TTFT（方案 2026-12-04-001 §4.1）：首个正文 delta 落地即取一次活动探针快照，
        // 轮末再由 finalize 覆盖为权威值。优先用函数式更新，避免逐 token 重复写入。
        try {
          const snapshot = getActiveProbe()?.snapshot?.();
          const ttft = Number(snapshot?.submitToFirstTextDeltaMs);
          if (Number.isFinite(ttft) && ttft > 0) {
            setStatusTtftMs((previous) => (previous != null ? previous : ttft));
          }
        } catch {}
        // token/s 分母：同一 runId 内记首末 delta 时间；换轮则重开区间。
        const streamRunId = String(activeRunIdRef.current || "");
        const span = statusStreamRef.current;
        if (span.runId !== streamRunId) statusStreamRef.current = { runId: streamRunId, firstAt: Date.now(), lastAt: Date.now() };
        else span.lastAt = Date.now();
        break;
      }
      // 思考过程：节流合并到 blocks
      case "thinking":
        setAgentPhase("模型思考");
        if (!aid) aid = ensureAssistant();
        if (aid) scheduleFlush("thinking", data);
        break;
      case "subagent_start":
      case "subagent_planned":
      case "subagent_started":
        flushToolOutput();
        setAgentPhase("子 Agent 正在处理只读子任务");
        if (!aid) aid = ensureAssistant();
        if (aid) {
          // 子代理卡会插到文本之前，先把打字机缓冲里未落定的文字并回上一段文本块，
          // 否则同一句话会被子代理卡切成两截。
          flushTextReveal(aid);
          if (streamBufRef.current) flushNow(aid);
          const childId = data.childId || data.parentToolCallId || newId();
          const planned = type === "subagent_planned";
          patch(aid, (m) => m.blocks?.some((block) => block.type === "subagent" && block.id === childId)
            ? m
            : ({ ...m, blocks: [...(m.blocks || []), { type: "subagent", id: childId, parentToolCallId: data.parentToolCallId || null, role: data.role || "scout", agentName: data.agentName || data.agentId || "", agentIcon: data.agentIcon || "", agentColor: data.agentColor || "", task: data.task || "", status: planned ? "planned" : "running", activity: planned ? "子任务已编排，等待执行" : "正在准备隔离的只读会话", thinking: "", preview: "", summary: "", error: "", tools: [], transcript: [] }] }));
        }
        break;
      case "subagent_update":
      case "subagent_progress":
        if (!aid) aid = ensureAssistant();
        if (aid) {
          const childId = data.childId || data.parentToolCallId;
          patch(aid, (m) => {
            const blocks = [...(m.blocks || [])];
            let block = blocks.find((item) => item.type === "subagent" && item.id === childId);
            if (!block) {
              block = { type: "subagent", id: childId || newId(), parentToolCallId: data.parentToolCallId || null, role: data.role || "scout", agentName: data.agentName || data.agentId || "", agentIcon: data.agentIcon || "", agentColor: data.agentColor || "", task: data.task || "", status: "running", thinking: "", preview: "", summary: "", error: "", tools: [], transcript: [] };
              blocks.push(block);
            }
            Object.assign(block, {
              status: data.status || block.status,
              activity: data.activity || data.phase || block.activity,
              thinking: data.thinking ?? block.thinking,
              preview: data.preview ?? block.preview,
              agentIcon: data.agentIcon || block.agentIcon || "",
              agentColor: data.agentColor || block.agentColor || "",
              transcript: data.delta ? appendSubagentTrace(block.transcript, { kind: data.delta.kind, text: data.delta.text }) : (block.transcript || []),
            });
            // 批次 4 / B3：单次派发内的修订回环记一行尝试（同一阶段重复到达只记一次）。
            const reviseText = String(data.phase || data.activity || "");
            if (/修订|revise/i.test(reviseText)) {
              const notes = Array.isArray(block.attemptNotes) ? [...block.attemptNotes] : [];
              if (!notes.includes("按核验意见修订重跑")) notes.push("按核验意见修订重跑");
              block.attemptNotes = notes;
            }
            return { ...m, blocks };
          });
        }
        break;
      case "subagent_tool": {
        // 子代理内部工具调用：归到对应子代理卡片下，按子 toolCallId 去重（回放不重复）
        if (!aid) aid = ensureAssistant();
        if (aid) {
          const childId = data.childId || data.parentToolCallId;
          patch(aid, (m) => {
            const blocks = [...(m.blocks || [])];
            let block = blocks.find((item) => item.type === "subagent" && item.id === childId);
            if (!block) {
              block = { type: "subagent", id: childId || newId(), parentToolCallId: data.parentToolCallId || null, role: data.role || "scout", agentName: data.agentName || data.agentId || "", agentIcon: data.agentIcon || "", agentColor: data.agentColor || "", task: data.task || "", status: "running", thinking: "", preview: "", summary: "", error: "", tools: [], transcript: [] };
              blocks.push(block);
            }
            block.agentIcon = data.agentIcon || block.agentIcon || "";
            block.agentColor = data.agentColor || block.agentColor || "";
            const tools = [...(block.tools || [])];
            const tid = data.toolCallId ? String(data.toolCallId) : null;
            let tool = tid ? tools.find((item) => item.toolCallId === tid) : null;
            if (!tool) {
              tool = { toolCallId: tid, name: data.toolName || "read", status: "running", isError: false };
              tools.push(tool);
            }
            let transcript = block.transcript || [];
            if (data.status === "end") {
              tool.status = "done";
              tool.isError = data.isError === true;
              tool.result = data.result || tool.result || "";
              transcript = appendSubagentTrace(transcript, { kind: "tool_result", toolCallId: tid, isError: data.isError === true, result: data.result || "" });
            } else {
              tool.status = "running";
              tool.args = data.args || tool.args || "";
              transcript = appendSubagentTrace(transcript, { kind: "tool_call", toolName: data.toolName || "read", toolCallId: tid, args: data.args || "" });
            }
            block.tools = tools;
            block.transcript = transcript;
            return { ...m, blocks };
          });
        }
        break;
      }
      case "subagent_end":
        flushToolOutput();
        if (!aid) aid = ensureAssistant();
        if (aid) {
          const childId = data.childId || data.parentToolCallId;
          patch(aid, (m) => {
            const blocks = [...(m.blocks || [])];
            let block = blocks.find((item) => item.type === "subagent" && item.id === childId);
            if (!block) {
              block = { type: "subagent", id: childId || newId(), parentToolCallId: data.parentToolCallId || null, role: data.role || "scout", agentName: data.agentName || data.agentId || "", agentIcon: data.agentIcon || "", agentColor: data.agentColor || "", task: data.task || "", status: "running", thinking: "", tools: [], transcript: [] };
              blocks.push(block);
            }
            block.agentIcon = data.agentIcon || block.agentIcon || "";
            block.agentColor = data.agentColor || block.agentColor || "";
            // subagent_end 携带后端有界会话轨迹（含思考/文本/工具），回放与实时都据此重建详情
            if (Array.isArray(data.transcript) && data.transcript.length) block.transcript = data.transcript;
            Object.assign(block, { status: data.status || "completed", activity: data.status === "completed" ? "子任务已完成" : "子任务已结束", summary: data.summary || "", error: data.error || "" });
            return { ...m, blocks };
          });
        }
        break;
      case "subagent_result":
        // §3.4 契约：结构化结果（output/artifacts），与 subagent_end 语义互补
        if (!aid) aid = ensureAssistant();
        if (aid) {
          const childId = data.childId || data.parentToolCallId;
          patch(aid, (m) => {
            const blocks = [...(m.blocks || [])];
            const block = blocks.find((item) => item.type === "subagent" && item.id === childId);
            if (!block) return m;
            if (data.output) block.summary = String(data.output).slice(0, 9000);
            if (Array.isArray(data.artifacts) && data.artifacts.length) block.artifacts = data.artifacts.map((item) => String(item?.path || item || "")).filter(Boolean);
            if (data.status) block.status = String(data.status);
            block.agentIcon = data.agentIcon || block.agentIcon || "";
            block.agentColor = data.agentColor || block.agentColor || "";
            // 批次 4 / B3：实际执行次数（1 = 一次通过；>1 = 对抗式核验判 revise 后重跑过）。
            if (Number(data.toolStats?.rounds) > 0) block.rounds = Number(data.toolStats.rounds);
            return { ...m, blocks };
          });
        }
        break;
      case "subagent_verified":
        // 对抗式核验结论：pass / revise / fail，附检查清单
        if (!aid) aid = ensureAssistant();
        if (aid) {
          const childId = data.childId || data.parentToolCallId;
          patch(aid, (m) => {
            const blocks = [...(m.blocks || [])];
            const block = blocks.find((item) => item.type === "subagent" && item.id === childId);
            if (!block) return m;
            block.verdict = String(data.verdict || "");
            block.checklist = Array.isArray(data.checklist) ? data.checklist.slice(0, 40).map((item) => ({ item: String(item?.item || item || "").slice(0, 300), ok: item?.ok !== false })) : [];
            if (data.notes) block.verifyNotes = String(data.notes).slice(0, 1200);
            if (data.verdict === "revise") block.status = "running"; // 进入修订回环
            return { ...m, blocks };
          });
        }
        break;
      case "subagent_closed":
        if (!aid) aid = ensureAssistant();
        if (aid) {
          const childId = data.childId || data.parentToolCallId;
          patch(aid, (m) => {
            const blocks = [...(m.blocks || [])];
            const block = blocks.find((item) => item.type === "subagent" && item.id === childId);
            if (!block) return m;
            if (data.finalStatus) block.status = String(data.finalStatus);
            block.agentIcon = data.agentIcon || block.agentIcon || "";
            block.agentColor = data.agentColor || block.agentColor || "";
            // 批次 4 / B3：subagent_closed 也带 rounds（result 事件被裁掉时的兜底来源）。
            if (Number(data.rounds) > 0) block.rounds = Number(data.rounds);
            return { ...m, blocks };
          });
        }
        break;
      case "pipeline_started":
      case "pipeline_stage_started":
      case "pipeline_stage_finished":
      case "pipeline_finished": {
        // P2-A：编辑流水线阶段条（§5.2）——planner→writer→formatter→evaluator 可折叠展示
        if (!aid) aid = ensureAssistant();
        if (aid) {
          // 流水线卡会插到文本之前，先把打字机缓冲里未落定的文字并回上一段文本块。
          if (type === "pipeline_started") flushTextReveal(aid);
          if (streamBufRef.current && type === "pipeline_started") flushNow(aid);
          patch(aid, (m) => {
            const blocks = [...(m.blocks || [])];
            let block = blocks.find((item) => item.type === "pipeline" && item.id === (data.pipelineId || "pipeline"));
            if (!block) {
              block = { type: "pipeline", id: data.pipelineId || newId(), pipelineId: data.pipelineId || null, format: data.format || null, status: "running", stages: [], deliverable: "", templateTitle: "", presetLabel: "", isFallback: false };
              blocks.push(block);
            }
            if (type === "pipeline_started" && data.format) block.format = data.format;
            if (type === "pipeline_started") {
              if (data.templateTitle) block.templateTitle = String(data.templateTitle);
              if (data.presetLabel) block.presetLabel = String(data.presetLabel);
              block.isFallback = Boolean(data.isFallback);
            }
            const stageId = String(data.stage || "");
            if (stageId && type !== "pipeline_finished") {
              const stages = [...(block.stages || [])];
              let stage = stages.find((item) => item.stage === stageId);
              if (!stage) {
                stage = { stage: stageId, label: data.label || stageId, status: "running", checks: [], issues: [] };
                stages.push(stage);
              }
              if (type === "pipeline_stage_started") {
                stage.status = "running";
                if (data.label) stage.label = data.label;
              } else {
                stage.status = String(data.status || "done");
                if (data.artifact) stage.artifact = data.artifact;
                if (Array.isArray(data.checks)) stage.checks = data.checks.slice(0, 12);
                if (Array.isArray(data.issues)) stage.issues = data.issues.slice(0, 8);
              }
              block.stages = stages;
            }
            if (type === "pipeline_finished") {
              block.status = String(data.status || "completed");
              if (data.deliverable) block.deliverable = String(data.deliverable);
              if (Array.isArray(data.issues)) block.issues = data.issues.slice(0, 8);
              if (data.verdict) block.verdict = String(data.verdict);
              if (data.verdictLabel) block.verdictLabel = String(data.verdictLabel);
              block.reviseFailed = Boolean(data.reviseFailed);
            }
            return { ...m, blocks };
          });
        }
        break;
      }
      // 浏览器任务时间线（T6）：browser_step_* / browser_read 聚合成一张过程卡，
      // 不再在消息流里为每步刷一张工具卡。事件来自 agent.mjs 的 wrapBrowserStepTool。
      case "browser_step_start":
      case "browser_read":
      case "browser_step_end":
        if (!aid) aid = ensureAssistant();
        if (aid) patch(aid, (m) => {
          const blocks = [...(m.blocks || [])];
          let block = blocks.find((item) => item.type === "browser-steps");
          if (!block) {
            block = { type: "browser-steps", id: "browser-steps", steps: [] };
            blocks.push(block);
          }
          block.steps = reduceBrowserSteps(block.steps || [], type, data);
          return { ...m, blocks };
        });
        break;
      // 工具调用开始：推入新 tool block（按 toolCallId 去重，重放不产生重复卡片）
      case "tool_start": {
        if (data.name === "run_subagent") break;
        // 工具参数流式结束：取走本 toolCallId 的字符计数，交给真实工具行；
        // 之后活动行显示「正在写入 path +N 字符」，不再只是干等。
        const progressChars = takePendingToolProgress(data.toolCallId);
        // canvas_* 活动上报已迁全局流（2026-11-11-009），此处不再重复上报。
        // 历史 hydrate 已包含同一 toolCallId（回放的旧事件）：只更新那一块，不再新建，
        // 避免把旧工具追加到新内容后面造成错位/重复。
        if (findToolBlockOwner(data.toolCallId)) break;
        flushToolOutput();
        if (!aid) aid = ensureAssistant();
        // 工具卡要插到文本之前，先把打字机缓冲里未落定的文字并回上一段文本块：
        // 否则同一句话会被工具卡切成两截（前半句在工具卡前，后半句在工具卡后）。
        if (aid) flushTextReveal(aid);
        setAgentPhase(`调用工具：${data.name || "处理中"}`);
        // 浏览器活动统一通知外层拉起内置浏览器侧栏（2026-11-09：仅 browser_close 除外）：
        // 用户要实时看到 Agent 访问了哪些站点，snapshot/back 等只读浏览同样需要面板。
        // 这条通知替代了原先 App 常驻的 /api/browser/stream（只用它判断"浏览器活跃"），
        // 少一条长连接就少占一个同源连接槽位。
        const browserToolName = String(data.name || "");
        if (browserToolName.startsWith("browser_") && browserToolName !== "browser_close") onBrowserActivity?.();
        if (aid) {
          if (streamBufRef.current) flushNow(aid);
          patch(aid, (m) => {
            const blocks = m.blocks || [];
            if (data.toolCallId && blocks.some((block) => block.type === "tool" && (block.id === data.toolCallId || block.toolCallId === data.toolCallId))) {
              return m;
            }
            return {
              ...m,
              blocks: [...blocks, {
                type: "tool",
                id: data.toolCallId || newId(),
                toolCallId: data.toolCallId || null,
                name: data.name,
                input: data.input || "",
                writeChars: toolContentChars(data.name, data.input) || progressChars,
                streamChars: progressChars,
                output: "",
                done: false,
                isError: false,
                // 批次 1：落盘状态事件只带 runId，卡上记一份便于按轮次关联。
                runId: data.runId || null,
                startTime: Date.now(),
                duration: null,
              }],
            };
          });
        }
        break;
      }
      // 工具输出流：更新最后一个 tool block
      // tool_output_delta 是 P0-2 单帧护栏的增量帧（服务端开关 qoderToolOutputSplit 打开时才出现）：
      // 语义与 tool_output 完全一致（卸载 replace 标记后走「追加」分支），因此共用同一分支。
      case "tool_output":
      case "tool_output_delta":
        if (data.name === "run_subagent") break;
        {
          // 输出要回到「拥有该工具卡的那条消息」：hydrate 后实时尾部属于历史块时，
          // 不能再往当前气泡追加（否则输出与卡片分离、位置错乱）。
          const owner = findToolBlockOwner(data.toolCallId);
          if (owner) queueToolOutput(owner.messageId, data);
          else if (!aid) aid = ensureAssistant();
          if (!owner && aid) queueToolOutput(aid, data);
        }
        break;
      // 工具结束：标记完成；找不到对应 start（历史被截断/重连丢失）时创建恢复卡片
      case "tool_end":
        if (data.name === "run_subagent") break;
        flushToolOutput();
        {
          // 先跨消息找同一 toolCallId 的卡片：hydrate 快照里已有该工具时，
          // 只更新它，绝不新建（否则同一工具会重复出现且位置错乱）。
          const owner = findToolBlockOwner(data.toolCallId);
          if (owner) {
            patch(owner.messageId, (m) => {
              const blocks = [...(m.blocks || [])];
              const tool = blocks.find((block) => block.type === "tool" && (block.id === owner.block.id || block.toolCallId === data.toolCallId));
              if (!tool) return m;
              tool.done = true;
              tool.isError = !!data.isError;
              if (data.result) tool.result = data.result;
              if (tool.startTime) tool.duration = ((Date.now() - tool.startTime) / 1000).toFixed(1);
              return { ...m, blocks };
            });
            break;
          }
          if (!aid) aid = ensureAssistant();
          if (aid) patch(aid, (m) => {
            const blocks = [...(m.blocks || [])];
            const tool = data.toolCallId
              ? blocks.find((block) => block.type === "tool" && (block.id === data.toolCallId || block.toolCallId === data.toolCallId))
              : [...blocks].reverse().find((block) => block.type === "tool" && (!data.name || block.name === data.name));
            if (tool) {
              tool.done = true;
              tool.isError = !!data.isError;
              if (data.result) tool.result = data.result;
              if (tool.startTime) tool.duration = ((Date.now() - tool.startTime) / 1000).toFixed(1);
            } else if (data.toolCallId || data.name) {
              // tool_start 已被历史淘汰或重连丢失：创建带恢复标记的工具卡，
              // 保证界面工具数量与实际执行一致，而不是静默丢弃。
              blocks.push({
                type: "tool",
                id: data.toolCallId || newId(),
                toolCallId: data.toolCallId || null,
                name: data.name || "tool",
                input: "",
                output: "",
                result: data.result || "",
                done: true,
                isError: !!data.isError,
                startMissing: true,
                runId: data.runId || null,
                startTime: null,
                duration: null,
              });
            }
            return { ...m, blocks };
          });
        }
        break;
      // 批次 1 阶段 2：写入落盘四态回填。事件不带 toolCallId，按路径 + runId 关联；
      // 命中不到就保持缺省（不猜测），历史会话渲染因此与改动前一致。
      case "artifact_staged":
      case "artifact_materialized":
      case "artifact_conflict":
      case "write_cleaned":
        setMessages((ms) => applyPublishStateToMessages(ms, {
          type,
          data,
          pathOf: (block) => toolPathOf(block.input, toolKindOf(block.name)),
        }));
        break;
      // 人机协作中枢（D2）：interaction_* 统一驱动交互列表；旧 ask_user/审批事件保留（回放兼容）。
      case "interaction_open":
      case "interaction_settled":
      case "interaction_expired":
      case "interaction_assumption": {
        if (!interactionHubRef.current) break;
        const interactionId = String(data?.interactionId || "");
        if (type === "interaction_open") {
          // 事件只带最小载荷；补一次 GET 拿到 question/options/fields/previewFile。
          setInteractions((list) => sortInteractions(mergeInteractionEvent(list, { type, data })));
          refreshInteractionsRef.current?.();
        } else if (type === "interaction_settled" || type === "interaction_expired") {
          // 已决：从待处理列表移除，收一行回执（含假设时提供"改一下"入口）。
          setInteractions((list) => list.filter((item) => item.interactionId !== interactionId));
          const receipt = normalizeInteraction({
            ...data,
            status: type === "interaction_expired" ? (data?.assumed ? "settled" : "expired") : (data?.reason === "cancelled" ? "cancelled" : "settled"),
            settledReason: data?.reason || (data?.assumed ? "assumed" : "expired"),
          });
          if (receipt.interactionId) {
            setInteractionReceipts((list) => [...list.filter((item) => item.interactionId !== receipt.interactionId), receipt].slice(-6));
          }
        } else if (interactionId) {
          setInteractions((list) => sortInteractions(mergeInteractionEvent(list, { type, data })));
          setInteractionReceipts((list) => list.map((item) => (item.interactionId === interactionId ? { ...item, assumption: String(data?.assumption || "") } : item)));
        }
        break;
      }
      // agent 主动提问（ask_user 工具）：追加问题卡片，用户回答后 agent 继续
      case "ask_user": {
        // 人机协作中枢开启：不插入旧 ask 块（避免与 InteractionCard 双渲染），
        // 只保留草稿预览打开、等待态与 busy；交互详情由 interaction_* + /api/interactions 驱动。
        if (interactionHubRef.current) {
          const hubAskId = data.askId || `${data.runId || "ask"}:${data.question || ""}`;
          if (liveAskIdsRef.current.has(hubAskId)) break;
          liveAskIdsRef.current.add(hubAskId);
          if (!aid) aid = ensureAssistant();
          if (aid) {
            // 提问卡会插到文本之前，先把打字机缓冲里未落定的文字并回上一段文本块。
            flushTextReveal(aid);
            if (streamBufRef.current) flushNow(aid);
            setBusy(true);
            setAgentPhase("等待你的回答");
            if (data.previewFile) {
              try { onOpenFile?.(data.previewFile); } catch {}
            }
            setRunState((s) => ({ ...s, status: "waiting_user", runId: data.runId || s.runId || null }));
            refreshInteractionsRef.current?.();
          }
          break;
        }
        const askId = data.askId || `${data.runId || "ask"}:${data.question || ""}`;
        // 服务端握手指发与客户端对账可能同时到达：同线程内按 askId 只渲染一次。
        // 切线程时清空该集合，保证重新进入会话还能恢复提问卡。
        if (liveAskIdsRef.current.has(askId)) break;
        liveAskIdsRef.current.add(askId);
        if (!aid) aid = ensureAssistant();
        if (aid) {
          // 提问卡会插到文本之前，先把打字机缓冲里未落定的文字并回上一段文本块。
          flushTextReveal(aid);
          if (streamBufRef.current) flushNow(aid);
          setBusy(true);
          setAgentPhase("等待你的回答");
          // 计划 008：提问时若带草稿，自动打开预览，让用户先确认内容再回答。
          if (data.previewFile) {
            try { onOpenFile?.(data.previewFile); } catch {}
          }
          setRunState((s) => ({ ...s, status: "waiting_user", runId: data.runId || s.runId || null }));
          patch(aid, (m) => m.blocks?.some((block) => block.type === "ask" && block.id === askId)
            ? m
            : ({
              ...m,
              blocks: [...(m.blocks || []), {
                type: "ask",
                id: askId,
                question: data.question || "",
                options: data.options || [],
                ...(Array.isArray(data.fields) && data.fields.length ? { fields: data.fields } : {}),
                // Qoder P1-4：交互归属（服务端开关打开时才带；关闭时不显示归属标签）。
                owner: data.owner || null,
                // 时间窗口：服务端到点即不再接受回答，前端据此把卡片置为"已超时"。
                expiresAt: Number(Date.parse(data.expiresAt || "")) || (Date.now() + ASK_TIMEOUT_FALLBACK_MS),
                answer: "",
              }],
            }));
        }
        break;
      }
      // 工具审批请求（opencode 式 allow/ask/deny）：追加审批卡片，用户批准后 agent 继续
      case "tool_approval_request":
        if (!aid) aid = ensureAssistant();
        if (aid) {
          // 审批卡会插到文本之前，先把打字机缓冲里未落定的文字并回上一段文本块。
          flushTextReveal(aid);
          if (streamBufRef.current) flushNow(aid);
          setBusy(true);
          setAgentPhase("等待你的审批");
          setRunState((s) => ({ ...s, status: "waiting_user", runId: data.runId || s.runId || null }));
          const approvalId = data.id || `${data.runId || "approval"}:${data.tool}:${data.input || ""}`;
          patch(aid, (m) => m.blocks?.some((block) => block.type === "approval" && block.id === approvalId)
            ? m
            : ({
              ...m,
              blocks: [...(m.blocks || []), {
                type: "approval",
                id: approvalId,
                tool: data.tool || "",
                input: data.input || "",
                // Qoder P1-4：交互归属（服务端开关打开时才带）。
                owner: data.owner || null,
                decision: "",
              }],
            }));
        }
        break;
      case "tool_approval_resolved":
        if (aid) {
          const approvalId = data.id || `${data.runId || "approval"}:${data.tool}:${data.input || ""}`;
          patch(aid, (m) => {
            const blocks = [...(m.blocks || [])];
            const block = blocks.find((b) => b.type === "approval" && b.id === approvalId);
            if (!block) return m;
            block.decision = data.decision === "allow" ? "allow" : "deny";
            return { ...m, blocks };
          });
          setAgentPhase(data.decision === "allow" ? "审批已通过，继续执行" : "操作已被拒绝");
        }
        break;
      // 消息开始/结束
      case "message_start":
        if (data.role === "assistant") {
          setAgentPhase("模型已开始生成");
          aid = ensureAssistant();
          if (aid) {
            if (streamBufRef.current) flushNow(aid);
            patch(aid, (m) => ({ ...m, blocks: appendAssistantMessageBoundary(m.blocks || [], data.messageId) }));
          }
        }
        break;
      case "message_end":
        break;
      case "text_boundary":
        if (data.phase === "start") setAgentPhase("模型已开始生成");
        break;
      case "thinking_boundary":
        if (data.phase === "start") setAgentPhase("模型思考");
        break;
      case "tool_call_progress": {
        // 工具参数流式：只带 deltaLength，按 toolCallId 累加字符数，供活动行显示 +N。
        const phase = String(data.phase || "");
        const id = String(data.toolCallId || data.id || "");
        const name = String(data.name || "");
        const delta = Number(data.deltaLength) || 0;
        const previous = pendingToolProgressRef.current;
        if (phase === "start") {
          publishPendingToolProgress({ toolCallId: id, name, chars: 0, phase });
        } else if (phase === "delta") {
          const same = Boolean(previous) && (!previous.toolCallId || !id || previous.toolCallId === id);
          publishPendingToolProgress({
            toolCallId: id || previous?.toolCallId || "",
            name: name || previous?.name || "",
            chars: (same ? Number(previous?.chars || 0) : 0) + delta,
            phase,
          });
        } else if (phase === "end" && previous) {
          publishPendingToolProgress({ ...previous, phase: "end" });
        }
        if (name) setAgentPhase(`准备工具：${name}`);
        break;
      }
      case "agent_queue_update":
        setAgentPhase(data.steering ? "正在调整当前任务" : "正在等待后续任务");
        break;
      case "turn_ended":
        // 2026-12-07（方案 2026-12-07-006 §4.1）：服务端每个模型回合都会发 turn_ended，
        // 在这里就并入本轮；旧实现只在 agent_turn_end（整 Run 一次）合并，导致运行中
        // 只显示最后一个回合的数字、刷新后又变成所有回合求和。
        flushStatusTurn();
        break;
      case "agent_turn_end":
        // 回合收口兜底：turn 已被 turn_ended 清空时是 no-op。
        flushStatusTurn();
        if (!agentErrorRef.current) setAgentPhase("整理回复");
        break;
      case "stats": {
        // 2026-12-16 返工：空 stats（无任何正数用量分量）不视为新用量事件，不推进版本、不改状态。
        if (!statsEventHasUsageSignal(data)) break;
        usageEventVersionRef.current += 1;
        // 状态栏实时累计：同一回合可能来多条 stats，以最后一条为准；回合结束在 turn_ended 合并。
        const tokens = data.tokens || {};
        const usageRunId = String(activeRunIdRef.current || "");
        if (statusUsageRef.current.runId !== usageRunId) {
          statusUsageRef.current = { runId: usageRunId, turn: null, total: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, turnCount: 0 };
        }
        statusUsageRef.current.turn = {
          total: Number(tokens.totalTokens ?? tokens.total) || 0,
          input: Number(tokens.inputTokens ?? tokens.input) || 0,
          cacheRead: Number(tokens.cacheReadTokens ?? tokens.cacheRead) || 0,
          cacheWrite: Number(tokens.cacheWriteTokens ?? tokens.cacheWrite) || 0,
          output: Number(tokens.outputTokens ?? tokens.output) || 0,
        };
        setRunState((s) => ({
          ...s,
          // 2026-12-16 F-II-4：优先用服务端 contextTokens；仅 output 的残缺 stats 保留旧值并标 stale，
          // 不再把上下文圈压成 0%（旧实现直接 ...data.tokens 覆盖且丢弃 contextTokens）。
          usage: usageFromStatsEvent(s.usage, data),
          cost: data.cost ?? null,
        }));
        break;
      }
      case "context_usage": {
        // 2026-12-16 返工：null/0/unavailable 不推进版本、不改状态，避免误伤在途合法快照。
        if (!contextUsageEventHasSignal(data)) break;
        usageEventVersionRef.current += 1;
        // 2026-12-16 F-II-4：回合边界的 Pi SDK 精确上下文用量（旧实现完全未消费，整条丢弃）。
        setRunState((s) => {
          const nextUsage = usageFromContextUsageEvent(s.usage, data);
          return nextUsage && nextUsage !== s.usage ? { ...s, usage: nextUsage } : s;
        });
        break;
      }
      case "agent_retry":
        // Pi 结算失败后，工作台可能会在同一请求内重放一次。失败回合
        // 已经发出 agent_end 并清空了 assistant 引用，这里重新建立一个
        // 流式气泡，避免恢复后的 token 被丢弃。
        if (connectionTimerRef.current) { window.clearTimeout(connectionTimerRef.current); connectionTimerRef.current = null; }
        // Phase B：续跑发生 → 撤销提前落定的答案槽，避免把第一段终稿当成最终答案。
        if (finalSettleTimerRef.current) { window.clearTimeout(finalSettleTimerRef.current); finalSettleTimerRef.current = null; }
        if (currentRunBubbleIdRef.current) patch(currentRunBubbleIdRef.current, (m) => ({ ...m, finalSettled: false, finalRevealStart: 0 }));
          setConnectionNotice({ state: "retrying" });
          agentErrorRef.current = false;
          cancelTextReveal();
            stoppingRef.current = false;
            stopRequestedRef.current = false;
            roundStoppedRef.current = false;
            setStopping(false);
          setBusy(true);
          setRunState((s) => ({ ...s, status: "running" }));
        if (!assistantIdRef.current) {
          // 失败尝试往往没有正文：优先复用上一条空气泡，而不是每次重试都新开一条。
          // 一轮 6 次重试 + 1 次回退曾堆出多个只剩「复制」的旧式框。
          const last = [...(messagesRef.current || [])].reverse().find((m) => m?.role === "assistant");
          const reuseId = last?.id
            && !assistantMessageHasContent(last)
            && (last.status === "error" || last.status === "streaming")
            ? last.id
            : null;
          if (reuseId) {
            assistantIdRef.current = reuseId;
            lastAssistantIdRef.current = reuseId;
            streamingMsgIdRef.current = reuseId;
            currentRunBubbleIdRef.current = reuseId;
            streamBufRef.current = { text: "", thinking: "" };
            patch(reuseId, (m) => ({ ...m, status: "streaming", errorText: "", stopped: false }));
          } else {
            const retryAid = newId();
            assistantIdRef.current = retryAid;
            lastAssistantIdRef.current = retryAid;
            streamingMsgIdRef.current = retryAid;
            currentRunBubbleIdRef.current = retryAid;
            streamBufRef.current = { text: "", thinking: "" };
            setMessages((ms) => [...ms, {
              id: retryAid, role: "assistant", blocks: [],
              status: "streaming", images: [], createdAt: Date.now(),
              threadId, // 归属标记：水合合并按它判定气泡属于哪个会话（串页修复）
            }]);
          }
        } else {
          currentRunBubbleIdRef.current = assistantIdRef.current;
          patch(assistantIdRef.current, (m) => ({ ...m, status: "streaming", errorText: "" }));
        }
        setAgentPhase(`模型连接重试${data.attempt && data.maxAttempts ? `（${data.attempt}/${data.maxAttempts}）` : ""}`);
        const retryLabels = {
          network: "网络波动，正在重试…",
          timeout: "模型响应超时，正在重试…",
          rate_limit: "模型服务繁忙，正在重试…",
          auth: "模型授权校验失败，重试中…",
          quota: "模型额度不足，重试中…",
          configuration: "模型供应商未配置，当前重试可能仍会失败",
          request: "模型请求配置有误，重试中…",
        };
        setConnectionNotice({ state: "retrying", message: retryLabels[data.category] || "模型暂时没有响应，正在重试…" });
        break;
      case "agent_retry_end":
        if (data.success) {
          agentErrorRef.current = false;
          setAgentPhase(data.message || "模型连接已恢复");
          // A+B：恢复不再作为系统消息堆在对话里；改为输入框旁状态点，3.5s 后自动消失
          if (connectionTimerRef.current) window.clearTimeout(connectionTimerRef.current);
          setConnectionNotice({ state: "recovered", message: String(data.message || "") });
          connectionTimerRef.current = window.setTimeout(() => setConnectionNotice(null), 3500);
        } else {
          if (connectionTimerRef.current) window.clearTimeout(connectionTimerRef.current);
          connectionTimerRef.current = null;
          setConnectionNotice(null);
        }
        break;
      case "agent_model_fallback":
        if (data.to) {
          setModel(data.to);
          applyModelForSession(data.to);
          setAgentPhase("切换备用模型");
          // 持久提示：记录 from→to，供头部横幅展示并可一键切回。
          setModelFallbackNotice({ from: String(data.from || ""), to: String(data.to || ""), kind: "fallback" });
          pushSystem(data.message || `模型连接失败，已切换到 ${data.to}`, `agent_model_fallback:${data.from || "unknown"}:${data.to}`);
        }
        break;
      case "agent_model_fallback_failed":
        pushSystem(`备用模型切换失败：${data.message || "请在设置中检查模型授权"}`, `agent_model_fallback_failed:${data.from || "unknown"}`, { sticky: true });
        break;
      case "model_switched": {
        // 模型切换的统一事实来源：排队（本轮结束前不生效）/ 生效 / 通道回退 / 失败。
        const to = String(data.to || "").trim();
        // 审查 P1-2：先判定是否本窗口发起；其他窗口排队切换只更新本会话显示，不得越权改写全局偏好。
        const local = localModelSwitchRef.current;
        const fromSelf = (local.target === to && Date.now() - local.at < 8000)
          || (data.reason === "queued" && local.queued && local.target === to);
        if (data.effective === "after-run") {
          setPendingModel(to);
          showModelMsg(`本轮仍由 ${data.from || model || "当前模型"} 执行；已排队，本轮结束后切换为 ${to}`, { persistent: true });
          break;
        }
        if (data.effective === "failed") {
          setPendingModel("");
          // 2026-12-15-003：失败时把显示模型还原回 data.from（不再停留在未生效的目标上）。
          const previousModel = String(data.from || "").trim();
          if (previousModel) {
            setModel(previousModel);
            applyModelForSession(previousModel);
          }
          // 计划 006 D3：失败提示持久显示（不再 6s 自动消失），直到用户下次显式操作。
          showModelMsg(`模型切换失败：${data.message || to || "未知原因"}（仍在用原模型）`, { persistent: true });
          break;
        }
        if (data.reason === "queued") {
          // 2026-12-15-003：排队切换真正生效后，此时才切换显示模型。
          // 审查 P1-2：仅本窗口发起的排队切换才持久化全局偏好/会话缓存；外部窗口排队切换走会话级应用。
          if (to) {
            setModel(to);
            if (fromSelf) {
              applyModel(to);
              writeThreadModel(threadId, to);
              rememberModel(to);
              onModelChange?.(to);
            } else {
              applyModelForSession(to);
              rememberModel(to);
            }
          }
        } else if (to) {
          setModel(to);
          applyModelForSession(to);
          rememberModel(to);
          // 不再 onModelChange：通道回退/自动切换属于本会话事实，不能改全局偏好。
        }
        setPendingModel("");
        // 2026-12-16 F-II-3：模型已切换 —— 清掉旧模型的窗口/压缩线元数据并重拉运行时快照，
        // 避免 200k 模型的 compactThreshold 沿用到 32k 模型（出现 183,616 > 32,000 的怪线）。
        setRunState((s) => {
          const usage = s.usage;
          if (!usage || typeof usage !== "object") return s;
          const next = { ...usage };
          delete next.contextWindow;
          delete next.compactThreshold;
          delete next.compactThresholdSource;
          delete next.compactionMode;
          delete next.compactionReserveTokens;
          delete next.compactionKeepRecentTokens;
          return { ...s, usage: next };
        });
        setUsageRefreshTick((t) => t + 1);
        if (data.reason === "fallback") {
          // 计划 007 块 C：回退提示不再自动消失，改为持久提示条 + 一键切回/关闭。
          // 不再同时写同文案的 modelMsg：回退提示由 .model-fallback-chip 单处展示，
          // 同时保留其他独立提示（排队、失败、审批模式等）照常显示。
          setModelFallbackNotice({ from: String(data.from || ""), to, kind: "fallback" });
          break;
        }
        // 非本窗口发起的切换（其他标签页/窗口的模型选择同步过来）也要留痕：
        // 否则用户只会看到“模型自己变了”。同样只展示提示条，不追加重复的 modelMsg。
        // 2026-12-15-003：本窗口排队的切换不受 8s 窗口限制（长回合常超 8s），不会误报外部切换。
        if (!fromSelf) {
          setModelFallbackNotice({ from: String(data.from || ""), to, kind: "external" });
          local.queued = false;
          break;
        }
        // 生效后清掉持久提示，短时展示“已切换为”。
        persistentModelMsgRef.current = "";
        local.queued = false;
        showModelMsg(`已切换为 ${to}`, { durationMs: 4000 });
        break;
      }
      case "todo_updated": {
        // runId + 单调序号门闩：旧快照不覆盖新状态；更高序号的空清单清空旧计划；
        // 无序号旧事件仅在尚未建立基线时兼容接受（不覆盖已有版本状态）；
        // 显式携带 todos（含空数组）可清空，缺 todos 字段的旧事件不得清空。
        const todos = Array.isArray(data.todos) ? data.todos : [];
        const resolved = resolveTodoSnapshot(todoSyncRef.current, { runId: data.runId || null, seq: snapshotSeqOf(data), todos: data.todos }, { currentRunId: activeRunIdRef.current });
        if (!resolved.accept) break;
        todoSyncRef.current = { runId: resolved.runId, seq: resolved.seq };
        if (todos.length || resolved.authoritative) setTodoItems(todos);
        setRunState((s) => ({
          ...s,
          runId: data.runId || s.runId,
          todoProgress: data.todoProgress || s.todoProgress,
        }));
        break;
      }
      case "thinking_level":
        setRunState((s) => ({ ...s, thinkingLevel: data.effective || null }));
        if (data.effective) setAgentPhase(`设置思考深度：${data.effective === "low" ? "低" : data.effective === "medium" ? "标准" : data.effective === "high" ? "高" : "最大"}`);
        break;
      case "agent_queued":
        setAgentPhase(`任务排队${data.position ? `（第 ${data.position} 项）` : ""}`);
        setRunState((s) => ({ ...s, status: "queued", runId: data.runId || s.runId || null }));
        break;
      case "capability_plan":
        {
          const plan = data.plan || {};
          // 2026-12-16 F-IV-1：capability_plan 不再自行确立 Run 锚点（锚点只认 run_admitting/
          // run_admitted/turn_started），避免迟到的旧 Run capability_plan 劫持新 Run；
          // 紧跟其后的 run_admitted 会完成绑定。
          // 准备阶段要如实推进状态行：从"任务已受理"到"请求模型"之间还有能力/工具边界/
          // 思考深度几步（合计 1~2 秒），旧文案在这段时间是静止的，看起来就是"卡住了"。
          setAgentPhase("准备能力与工具边界");
          setRunState((s) => ({ ...s, capabilityPlan: plan }));
        }
        break;
      case "mode_policy":
        {
          const mode = normalizeUiMode(data.mode);
          setEditMode(forcedMode ? normalizeUiMode(forcedMode) : mode);
          setAgentPhase(`应用${mode === "chat" ? "只读" : mode === "review" ? "审查" : "执行"}工具边界`);
          setRunState((s) => ({ ...s, mode, modePolicy: data }));
        }
        break;
      case "assistant_final": {
        // 2026-12-07-004 A2：服务端标准错误收尾是 agent_error → assistant_final。
        // agent_error 会把当前气泡置 error 并清空 assistantIdRef；若这里直接 ensureAssistant()
        // 会新建第二个气泡，旧错误气泡没有终稿，头部“生成失败”会一直留着。
        // 因此优先复用当前 Run 的同步气泡 id（currentRunBubbleIdRef），让终稿回到同一气泡。
        // 不用 messagesRef：冷启动回放/同 batch 注入时它还没同步到刚创建的 error 气泡。
        if (!aid) {
          let reusableId = currentRunBubbleIdRef.current || "";
          if (reusableId && !isCurrentRunBubble(reusableId, data.runId || activeRunIdRef.current || null)) reusableId = "";
          if (reusableId) {
            aid = reusableId;
            assistantIdRef.current = reusableId;
            lastAssistantIdRef.current = reusableId;
            streamingMsgIdRef.current = reusableId;
            streamBufRef.current = { text: "", thinking: "" };
          } else {
            assistantIdRef.current = null;
            streamingMsgIdRef.current = null;
            aid = ensureAssistant(true);
            if (aid) currentRunBubbleIdRef.current = aid;
          }
        }
        if (aid && data.text) {
          authoritativeFinalTextRef.current = String(data.text);
          agentErrorRef.current = false;
          const finalRunId = data.runId || activeRunIdRef.current || runState.runId || null;
          patch(aid, (m) => ({
            ...m,
            runId: m.runId || finalRunId || undefined,
            runStatus: m.runStatus || runState.status || undefined,
            authoritativeFinalText: String(data.text),
            ...(Array.isArray(data.nextActions) ? { nextActions: data.nextActions } : {}),
            errorText: "",
            stopped: false,
            status: m.status === "error" ? "streaming" : m.status,
          }));
          enqueueTextReveal(aid, data.text, { authoritative: true });
        }
        break;
      }
      case "context_compacted":
        // 2026-12-16 返工：仅成功压缩推进用量版本；中止保留旧用量与上次成功压缩记录。
        if (data.aborted !== true) usageEventVersionRef.current += 1;
        setRunState((s) => {
          const estimated = Number(data.estimatedTokensAfter || 0);
          const aborted = data.aborted === true;
          return {
            ...s,
            // 2026-12-16 F-II-2/3：中止/失败不清用量；成功用 estimatedTokensAfter 且保留窗口/压缩线元数据，
            // 缺失估算时显式标 unknown（等待运行时快照或下一轮实测），不再 usage: null。
            usage: usageFromCompactionEvent(s.usage, data),
            compaction: aborted
              ? {
                // 2026-12-16 返工：中止不覆盖上次成功压缩的 count/tokensBefore/tokensAfter/messageCount/at，
                // 只记录失败信息，避免浮层“上次压缩”被中止事件改成错误数值。
                ...(s.compaction || {}),
                failed: true,
                lastFailedAt: envelope.at || new Date().toISOString(),
                lastErrorMessage: data.errorMessage || null,
                automatic: !!data.automatic,
              }
              : {
                count: Number(s.compaction?.count || 0) + 1,
                automatic: !!data.automatic,
                tokensBefore: Number(data.tokensBefore || 0),
                tokensAfter: estimated,
                messageCount: Number(data.messageCount || 0),
                at: envelope.at || new Date().toISOString(),
              },
          };
        });
        pushSystemNote({
          key: "compact",
          kind: "compact",
          text: data.aborted === true
            ? `上下文压缩未完成${data.errorMessage ? `：${data.errorMessage}` : "（已保留原有用量）"}`
            : `${data.automatic ? "已自动压缩上下文" : "已压缩上下文"}${Number(data.messageCount) > 0 ? ` · ${Number(data.messageCount)} 条` : ""}${data.tokensBefore ? ` · ${Number(data.tokensBefore).toLocaleString()} → ${Number(data.estimatedTokensAfter || 0).toLocaleString()} tokens` : ""}`,
        });
        setUsageRefreshTick((t) => t + 1);
        break;
      case "context_compacting":
        setAgentPhase("正在压缩上下文");
        pushSystemNote({ key: "compact", kind: "compact", text: "上下文较长，正在压缩重复过程信息…", pending: true });
        break;
      case "context_compact_warning":
        pushSystemNote({
          key: "compact-warning",
          kind: "compact",
          text: `自动压缩未完成：${data.message || "将继续使用当前上下文"}`,
          pending: true,
        });
        break;
      case "agent_end": {
        // 终态围栏：Run 已经 run_finished 后，Pi 的迟到 agent_end 不得把界面重新拉回
        // “收尾中/运行中”。只有本客户端确实认为还有在途运行时才处理。
        if (!runInProgressRef.current && !busy && !LIVE_RUN_STATUSES.has(String(runState.status || ""))) break;
        clearPendingToolProgress();
        // 在 agent_end 处理前的第一刻捕获跟尾意图：随后 flush/finishTextReveal 会改变高度，
        // 再看几何会把“原本在跟底”误判成“不跟底”。
        const followAtEnd = (() => {
          const body = bodyRef.current;
          const bodyFollow = body
            ? body.scrollHeight - body.scrollTop - body.clientHeight <= 80
            : true;
          // followLatestRef 是 onScroll 记录的“最后一次跟尾状态”：流式内容继续增高
          // 不会伪造 scroll 事件，比 agent_end 当刻的几何更可靠。
          return Boolean(followLatestRef.current) || bodyFollow || Boolean(scrollIntentRef.current?.isFollowing?.());
        })();
        // 2026-12-07-004 A2：已有权威终稿时，收尾阶段的 agent_error 不再把本轮置 failed；
        // 终稿正文照常显示，真实失败由 run_finished 的结果卡说明。
        const endedWithError = shouldEndRunWithError({ agentError: agentErrorRef.current, hasFinalText: Boolean(authoritativeFinalTextRef.current) });
        flushToolOutput();
        if (streamBufRef.current) flushNow(aid);
        const finalizeId = currentRunBubbleIdRef.current && isCurrentRunBubble(currentRunBubbleIdRef.current, activeRunIdRef.current)
          ? currentRunBubbleIdRef.current
          : null;
        // 2026-12-21（方案 2026-12-21-003 / ADR 0071）：settledFinal 的 agent_end 不再瞬时 flush。
        // 当刻冻结流式揭示队列并记下已揭示的终稿前缀，200ms 后由结论槽从该前缀按结论节奏续播；
        // 中断/失败/无 settledFinal 仍走 finishTextReveal 立即落定。
        const handoffFinal = Boolean(data.settledFinal) && !endedWithError && !roundStoppedRef.current && Boolean(finalizeId);
        let finalRevealStart = 0;
        if (handoffFinal) {
          const rawFinalText = String(authoritativeFinalTextRef.current || data.finalText || "").trim();
          // 与 Message 渲染同口径（工具标记与 prefill 清洗后再算前缀），避免前缀错位。
          const finalText = stripAnswerPrefill(stripToolMarkup(rawFinalText)).trim();
          const bubbleBlocks = (messagesRef.current || []).find((item) => item.id === finalizeId)?.blocks || [];
          finalRevealStart = 已揭示终稿前缀长度(bubbleBlocks, finalText);
          freezeTextReveal(finalizeId);
        } else if (finalizeId) {
          finishTextReveal(finalizeId);
        }
        // Phase B：服务端已给出“终稿已交付”的 settle 信号。等 200ms 确认没有
        // agent_retry 续跑后，把 finalSettled 落到消息上，答案槽立即出现在结论区；
        // 200ms 远小于 run_finished 的 2.7–9s 收尾等待，且给旧版多 settle 留了防线。
        if (handoffFinal) {
          if (finalSettleTimerRef.current) window.clearTimeout(finalSettleTimerRef.current);
          // followAtEnd 在 agent_end 处理前捕获（冻结/揭示之前）。
          finalSettleTimerRef.current = window.setTimeout(() => {
            finalSettleTimerRef.current = null;
            patch(finalizeId, (m) => ({ ...m, finalSettled: true, finalRevealStart, finalSettleFollow: followAtEnd }));
          }, 200);
        }
        assistantIdRef.current = null;
        streamBufRef.current = null;
        streamingMsgIdRef.current = null;
        // agent_end 只表示 Pi 当前回合结束；工作区快照、产物发布和
        // run_finished 仍可能在后台收尾。保持 busy 到权威终结事件，
        // 避免下一条排队消息抢先启动后又被旧 run_finished 清掉状态。
        // 例外：本轮已经按中断收尾（aborted 先到）——此时不能再把输入区拉回"运行中"，
        // 否则徽记说「已停止生成」而输入框还显示「中断」。run_finished 到达时照常收尾。
        if (!roundStoppedRef.current) {
          setBusy(true);
          runInProgressRef.current = true;
        }
        stoppingRef.current = false;
        stopRequestedRef.current = false;
        setStopping(false);
        setAgentPhase(endedWithError ? "模型调用失败" : "正在收尾（验收/发布产物）");
        setRunState((s) => ({ ...s, status: roundStoppedRef.current ? "aborted" : (endedWithError ? "failed" : "finishing") }));
        if (!endedWithError && onAgentEnd) onAgentEnd();
        break;
      }
      case "run_draining":
        // Qoder P0-3 前端收尾态（开关 qoderDrainOnAbort，默认关）：
        // 服务端中断后先发 run_draining，再做有界排空（默认 ≤1.5s，静默 300ms 即结束）。
        // 这里只把状态行切成「正在收尾」，让用户看到中断确实在收尾，而不是以为界面卡住；
        // 刻意不改 runState.status（LIVE_RUN_STATUSES / 对账逻辑的判定口径保持原样）。
        // 开关关闭时服务端不发该事件，本分支不会触发。
        if (flag("qoderDrainOnAbort")) {
          agentEventAtRef.current = Date.now();
          setAgentPhase("正在收尾（投递在途消息）");
        }
        break;
      case "agent_error":
        // 用户点了中断（或本轮已被标记取消）时，SDK 会以 "Request aborted" 之类收尾。
        // 这不是"生成失败"：早先这里会先打上错误徽记与「模型调用失败：Request aborted」，
        // 几秒后才被 aborted 改成「本轮已中断」——用户看到的就是"中断时先报错"。
        if (stoppingRef.current || stopRequestedRef.current) {
          const abortMessage = String(data.message || "");
          if (/abort|cancel|中断|已取消|interrupted/i.test(abortMessage)) {
            if (connectionTimerRef.current) window.clearTimeout(connectionTimerRef.current);
            connectionTimerRef.current = null;
            setConnectionNotice(null);
            flushToolOutput();
            agentErrorRef.current = false;
            cancelTextReveal({ preserveText: true });
            finalizeStopped();
            break;
          }
        }
        if (connectionTimerRef.current) window.clearTimeout(connectionTimerRef.current);
        connectionTimerRef.current = null;
        setConnectionNotice(null);
        flushToolOutput();
        const errorMessage = eventMessageText(data.message, data.category === "quota" ? "当前模型额度不足" : "模型调用失败");
        const errorLabels = {
          quota: "模型额度不足",
          auth: "模型授权失败",
          configuration: "模型供应商未配置",
          timeout: "模型响应超时",
          rate_limit: "模型服务繁忙",
          network: "模型网络连接失败",
          request: "模型请求无效",
        };
        const errorActions = {
          quota: "请检查模型额度或切换供应商",
          auth: "请检查供应商密钥和授权",
          configuration: "请在模型设置中配置该供应商",
          timeout: "可稍后重试或切换响应更快的模型",
          rate_limit: "请稍后重试，或降低并发",
          network: "请检查本机网络、代理和供应商服务状态",
          request: "请检查模型 ID 和请求参数",
        };
        const errorCategory = String(data.category || "unknown");
        const errorLabel = errorLabels[errorCategory] || "模型调用失败";
        const errorAction = errorActions[errorCategory] || (data.retryable === false ? "" : "请检查模型配置与网络后重试");
        const errorText = `${errorLabel}：${errorMessage}${errorAction ? `。${errorAction}` : ""}`;
        // 2026-12-07-004 A2：权威终稿已交付时，收尾阶段错误不把气泡/本轮置失败；
        // 保留终稿正文，真实失败交给 run_finished 结果卡。鉴权/额度等仍显示为连接提示。
        if (String(authoritativeFinalTextRef.current || "").trim()) {
          agentErrorRef.current = false;
          setConnectionNotice({ state: "recovered", message: errorText });
          setAgentPhase("正在收尾（验收/发布产物）");
          break;
        }
        agentErrorRef.current = true;
        cancelTextReveal({ preserveText: true });
        if (aid) patch(aid, (m) => ({ ...m, status: "error", errorText }));
        assistantIdRef.current = null;
        streamBufRef.current = null;
        streamingMsgIdRef.current = null;
        // 有 runId 时等待 run_finished 统一收尾；若只是 Runtime 握手错误
        // 没有关联 Run，才立即恢复输入框。
        const errorRunId = data.runId || runState.runId;
        setBusy(Boolean(errorRunId));
        runInProgressRef.current = Boolean(errorRunId);
        stoppingRef.current = false;
        stopRequestedRef.current = false;
        roundStoppedRef.current = false;
        setStopping(false);
        setAgentPhase(errorLabels[errorCategory] || "模型调用失败");
        setRunState((s) => ({ ...s, status: "failed", runId: data.runId || s.runId || null }));
        break;
      case "steer": {
        const source = String(data.source || "user");
        const message = String(data.message || data.text || "").trim();
        if (source === "turn-progress" || source.startsWith("turn-budget") || source === "todo-plan") {
          // 轮次/预算/todo-plan 补建提醒是 harness 对模型的内部控制事件，不把原始提示词展示给用户。
          // todo-plan（R6 无计划多步时的补建提醒）模型仍会收到 steer 指令，这里只不渲染为用户可见气泡。
        } else if (source === "office-pipeline") {
          // 写作路由的"改用编辑流水线"提醒同样是 harness 对模型的内部引导：
          // 用户不能对它做任何行动，渲染成"⟳ 插入新指令"会被误认为用户操作；
          // 且 pushSystem 加的是永久气泡（Run 结束后不清理、也不会因模型随后用了
          // 流水线而撤回），所以只记入可折叠的系统提示，不占消息流。
          pushSystemNote({
            key: "office-pipeline",
            kind: "progress",
            text: "已提醒模型改用编辑流水线（本轮尚未使用时触发一次）",
          });
        } else if (message) {
          pushSystem(`⟳ 插入新指令：${message.slice(0, 60)}${message.length > 60 ? "…" : ""}`, `steer:${message.slice(0, 40)}`);
        }
        break;
      }
      case "aborted":
        if (connectionTimerRef.current) window.clearTimeout(connectionTimerRef.current);
        connectionTimerRef.current = null;
        if (finalSettleTimerRef.current) { window.clearTimeout(finalSettleTimerRef.current); finalSettleTimerRef.current = null; }
        setConnectionNotice(null);
        flushToolOutput();
        expireOpenAsks();
        // 中断后服务端会取消活动交互，补一次对账清掉残留交互坞条目（关闭时是 no-op）。
        if (interactionHubRef.current) refreshInteractionsRef.current?.();
        finalizeStopped();
        break;
      case "file_changed":
        {
          const files = Array.isArray(data.files) ? data.files.filter(Boolean) : [];
          // 按轮次聚合：同一轮内多次改文件只保留一条摘要，条目内合并文件名
          pushSystemNote({
            key: "file_changed",
            kind: "file",
            text: `文件已更新：${files.join("、")}`,
            files,
          });
        }
        if (data.files?.length) onFileChanged(data.files);
        break;
      case "map_draft_changed":
        // 草稿层：地图面板实时刷新（onDraftChanged）；对话流不逐条播报，但按 batchId
        // 聚合出一条轻量摘要（方案 2026-11-18-002 A4），复用 pushSystemNote 既有系统提示
        // 聚合通道（不新增渲染通道），弥补"agent 画了草稿但对话流毫无感知"的断层。
        onDraftChanged?.(data);
        {
          const batchKey = String(data.batchId || data.draftId || "");
          if (batchKey) {
            draftBatchNotesRef.current.set(batchKey, {
              count: (draftBatchNotesRef.current.get(batchKey)?.count || 0) + Number(data.features || 0),
              names: [...new Set([...(draftBatchNotesRef.current.get(batchKey)?.names || []), String(data.name || "")].filter(Boolean))],
              demo: Boolean(draftBatchNotesRef.current.get(batchKey)?.demo || data.demo),
              action: data.action,
            });
            const note = draftBatchNotesRef.current.get(batchKey);
            pushSystemNote({
              key: `map_draft_batch:${batchKey}`,
              kind: "map-draft",
              text: `地图草稿${note.action === "remove" ? "已丢弃" : "已生成/更新"}：${note.names.join("、") || "未命名"}（${note.count} 要素 · 待确认固化${note.demo ? " · 含演示数据" : ""}）`,
            });
          }
        }
        break;
      case "canvas_changed":
        // 创作画布：统一由 App 的 /api/agent/events 全局流按 slug/boardPath 增量刷新，
        // 这里不再转发，避免同一事件触发两次重读。
        break;
      case "map_action":
        if (data && acceptSystemEvent(`map_action:${data.id || "analysis"}:${data.updatedAt || JSON.stringify(data.stats || {})}`)) {
          if (data.action === "clear_analysis") {
            pushSystem("已清除地图临时分析结果");
            setLastMapVisual(null);
            setMapVisualHint("");
          } else if (data.action === "project_created") {
            // 创建即交付（2026-11-11-004 §3.1）：不弹“地图分析已生成”，交 App 绑定会话并开预览。
          } else {
            // 2026-11-24：地图分析提示属于信息性消息，不再 sticky 常驻；默认 6s 淡出并
            // 从会话流移除，避免每生成一张图就堆一条永久系统卡片。地图结果本身在地图
            // 面板/产物里，用户仍可查看。需要常驻的只有错误/需用户行动的消息。
            pushSystem(`地图分析已生成：${data.title || data.analysis || "分析结果"}${data.source === "demo" ? "（演示数据）" : ""}`);
            // 阶段 4.4：记住最近一次地图可视化，结果区据此提示"临时，未保存"。
            // 数据源就是既有 map_action 事件（persist:false，不落盘），不新增 SSE。
            setMapVisualHint("");
            setLastMapVisual({
              id: data.id || "agent-analysis",
              title: data.title || data.analysis || "分析结果",
              demo: data.source === "demo",
              at: Date.now(),
            });
          }
          onMapAction?.(data);
        }
        break;
      case "agent_summary":
        // 对话结束总结条。
        // R04：agent_summary 在权威终态之前发出且可能不带 status，绝不能据此宣告完成——
        // 状态缺失时由 upsertRunSummary 显示“状态待同步”，等 run_finished 再定终态。
        {
          const key = `agent_summary:${data.runId || "unknown"}:${(data.products || []).join("|")}:${data.summary || ""}`;
          if (!acceptSystemEvent(key)) break;
        }
        upsertRunSummary({ ...data });
        break;
      case "run_finished":
        flushToolOutput();
        clearPendingToolProgress();
        {
          // 只清理「这个 Run」的 live 事实：重连回放/迟到帧里旧 Run 的 run_finished
          // 不能把新 Run 的探测锚点、恢复气泡与已恢复事件标记一起清掉。
          const finishedRunId = String(data?.runId || activeRunIdRef.current || "");
          const liveProbe = probeLiveRunRef.current;
          if (!finishedRunId || !liveProbe || liveProbe.runId === finishedRunId) probeLiveRunRef.current = null;
          const anchor = liveAnchorBubbleIdRef.current;
          if (!finishedRunId || !anchor?.runId || anchor.runId === finishedRunId) {
            liveAnchorBubbleIdRef.current = { runId: "", id: "" };
          }
          if (!finishedRunId || runEventsRestoreRef.current === finishedRunId) runEventsRestoreRef.current = "";
        }
        // 批次 1：任务结束仍是「已暂存」的卡片落到「未发布」。没进过暂存的卡片
        // （bash/officecli 直写、事件被回放窗口裁掉）保持缺省，不推断。
        setMessages((ms) => discardStagedOnRunFinish(ms, String(data?.runId || "")));
        if (finalSettleTimerRef.current) { window.clearTimeout(finalSettleTimerRef.current); finalSettleTimerRef.current = null; }
        // 一轮结束：交互应已结算或随 Run 取消，补一次对账清理残留（关闭时是 no-op）。
        if (interactionHubRef.current) refreshInteractionsRef.current?.();
        // 2026-11-09：系统建议了专家团队但本轮未建队 → 收尾处给一句可操作提示（不在过程流里打扰）。
        {
          const suggestedRunId = teamSuggestedRunRef.current;
          if (suggestedRunId && teamStartedRunRef.current !== suggestedRunId) {
            pushSystem("本轮系统建议使用专家团队，但未创建团队；如需要团队协作，可在下一条消息加 /team 指定（Work/Review）。", "team-suggest-skipped");
          }
          teamSuggestedRunRef.current = "";
          teamStartedRunRef.current = "";
        }
        // 同一个 Run 的 run_finished 只处理一次。重连回放/迟到帧不得再次触发
        // 自动打开、队列冲刷或文本补齐，否则任务结束后界面会被“重新收尾”一次。
        {
          const finishedRunId = String(data?.runId || "");
          if (finishedRunId && finishedRunIdsRef.current.has(finishedRunId)) {
            // 2026-12-21（ADR 0071）：重复的 completed 终态只做幂等收口，不再瞬时 flush；
            // 中断/失败等重复帧仍立即落定，避免遗留半截流式文本。
            if (String(data?.status || "") !== "completed") {
              const repeatId = lastAssistantIdRef.current;
              if (repeatId) finishTextReveal(repeatId);
            }
            break;
          }
        }
        // 首字延迟结算：run_finished 是本轮唯一的终态信号，
        // 成功后上报一次（sendBeacon，刷新/关闭页面也不丢）。
        // 返回值同时供输入卡下方状态栏使用（方案 2026-12-04-001 §4.1）。
        const latencySample = finalizeLatencyProbe({ runId: data?.runId || activeRunIdRef.current || runState.runId || null, finalStatus: data?.status || null });
        {
          const finalTtft = Number(latencySample?.submitToFirstTextDeltaMs);
          if (Number.isFinite(finalTtft) && finalTtft > 0) setStatusTtftMs(finalTtft);
        }
        // 终态兜底：最后一个回合可能没有 agent_turn_end（中断/失败），把残留回合并进本轮。
        flushStatusTurn();
        // SSE 可能只保留了终结事件，或 agent_end 先清理了本地气泡。
        // 服务端从 Pi 的 assistant_final 事件带回权威全文，在这里补齐回复。
        // 断线重连回放时旧 run 的 run_finished 会穿透 runId 过滤：只允许把
        // 权威全文注入当前活跃 run 的气泡，跨 run 的旧文本一律丢弃。
        // 无本地锚点且本地不在运行（恢复/重连）时，也允许用权威全文兜底补齐。
        const knownRunId = activeRunIdRef.current || runState.runId || null;
        const finalTextAllowed = data.runId && knownRunId
          ? data.runId === knownRunId
          : (!data.runId && !runInProgressRef.current && !busy);
        if (data.finalText && finalTextAllowed) {
          // 只允许当前 Run 的同步气泡；不能用 aid/assistantIdRef（历史水合可能指向上一轮），
          // 也不能用 lastAssistantIdRef。currentRunBubbleIdRef 为空时直接新建本轮终稿气泡，
          // 不依赖 ensureAssistant（它可能返回水合历史气泡）或 patch（新气泡尚未进 messages）。
          // 有 runId 时才可能复用当前 Run 气泡；无 runId 的收尾（恢复/历史路径）
          // 一律新建终稿气泡，绝不把终稿 patch 到水合历史气泡。
          let currentId = "";
          if (data.runId) {
            const candidate = currentRunBubbleIdRef.current;
            if (candidate && isCurrentRunBubble(candidate, data.runId)) currentId = candidate;
            // 2026-12-14：切回时恢复计划/按 runId 匹配的 streaming 气泡也必须同 id 收尾，
            // 否则会新建第二张终稿气泡，原恢复气泡永远停在 streaming。
            if (!currentId) {
              const planId = restorePlanRef.current?.bubbleId;
              if (planId && isCurrentRunBubble(planId, data.runId)) currentId = planId;
            }
            if (!currentId) {
              const match = (messagesRef.current || []).find((message) => (
                message?.role === "assistant"
                && String(message?.runId || "") === String(data.runId)
              ));
              if (match?.id && isCurrentRunBubble(match.id, data.runId)) currentId = match.id;
            }
          }
          const finalRunId = data.runId || activeRunIdRef.current || runState.runId || "run_finished_final";
          const finalText = String(data.finalText);
          const completedFinish = String(data.status || "") === "completed";
          if (!currentId) {
            currentId = newId();
            assistantIdRef.current = currentId;
            lastAssistantIdRef.current = currentId;
            streamingMsgIdRef.current = currentId;
            currentRunBubbleIdRef.current = currentId;
            authoritativeFinalTextRef.current = finalText;
            setMessages((ms) => [...ms, {
              id: currentId,
              role: "assistant",
              runId: finalRunId,
              runStatus: "completed",
              // 2026-12-21（ADR 0071）：completed 且无既存气泡时由结论槽从 0 按结论节奏揭示终稿，不再整段瞬显。
              blocks: completedFinish ? [] : [{ type: "text", text: finalText }],
              authoritativeFinalText: finalText,
              ...(completedFinish ? { finalSettled: true, finalRevealStart: 0 } : {}),
              status: "done",
              images: [],
              createdAt: Date.now(),
              threadId,
            }]);
            aid = currentId;
          } else {
            aid = currentId;
            lastAssistantIdRef.current = currentId;
            currentRunBubbleIdRef.current = currentId;
            authoritativeFinalTextRef.current = finalText;
            patch(currentId, (m) => ({
              ...m,
              runId: m.runId || finalRunId,
              runStatus: m.runStatus || runState.status || "completed",
              authoritativeFinalText: finalText,
            }));
            // completed 的终稿交接由下方终态分支统一处理，不在注入点用流式 0.15s 追赶抢跑。
            if (!completedFinish) enqueueTextReveal(currentId, finalText, { authoritative: true });
          }
        }
        if (data.runId && activeRunIdRef.current === data.runId) {
          activeRunIdRef.current = null;
          unanchoredEventsRef.current.clear();
        }
        {
          // R04：run_finished 是终态信号，但缺失 status 时不得谎报“完成”——显示“状态待同步”，
          // 同时照常释放 busy（运行确实已结束，不能永久卡在运行态）。
          const finalStatus = data.status || "unknown";
          // 计划轮终态：只有正常完成才亮计划条；失败/取消/未知都回收，避免执行半份计划。
          if (planGeneratingRef.current) {
            planGeneratingRef.current = false;
            setPlanPending(["completed", "success"].includes(String(finalStatus).toLowerCase()));
          }
          setRunState((s) => ({
            ...s,
            status: finalStatus,
            runId: data.runId || s.runId || null,
            artifacts: Array.isArray(data.artifacts) && data.artifacts.length ? data.artifacts : s.artifacts,
            references: data.references || s.references || [],
            verificationStatus: data.verificationStatus || s.verificationStatus || "not_checked",
          }));
          if (!["running", "queued", "waiting_user", "recovering", "cancel_requested"].includes(finalStatus)) {
            if (connectionTimerRef.current) window.clearTimeout(connectionTimerRef.current);
            connectionTimerRef.current = null;
            setConnectionNotice(null);
            // 用户已点中断且服务端已给终态：立刻收掉“未确认”计时器与停止态，
            // 否则 10/20 秒计时器会在 run_finished 之后仍弹一条误报。
            if (stopConfirmTimerRef.current) {
              window.clearTimeout(stopConfirmTimerRef.current);
              stopConfirmTimerRef.current = null;
            }
            if (stopRequestedRef.current) {
              stoppingRef.current = false;
              stopRequestedRef.current = false;
              roundStoppedRef.current = true;
              const stoppedId = aid || lastAssistantIdRef.current;
              if (stoppedId) patch(stoppedId, (m) => ({ ...m, status: "done", stopped: true, errorText: "" }));
            }
            setBusy(false);
            runInProgressRef.current = false;
            setStopping(false);
            setAgentPhase("");
            // 2026-12-07-004 A2：有权威终稿时不再把气泡置 error；completed 一律清错误，
            // failed 只有在没有终稿时才保留红字（真实失败仍由结果卡说明）。
            // 只用当前 Run 的同步气泡 id（currentRunBubbleIdRef）定位，绝不扫描历史终稿；
            // messagesRef 可能晚一帧，但 id 与 authoritativeFinalTextRef 是同步的。
            // 2026-12-14：恢复计划/按 runId 匹配的 streaming 气泡也纳入收尾，
            // 避免恢复气泡因锚点 ref 缺失而永久停在 streaming。
            let hint = currentRunBubbleIdRef.current || restorePlanRef.current?.bubbleId || "";
            if (!hint && data.runId) {
              const match = (messagesRef.current || []).find((message) => (
                message?.role === "assistant"
                && String(message?.runId || "") === String(data.runId)
              ));
              hint = match?.id || "";
            }
            const finalizeHint = hint && isCurrentRunBubble(hint, data.runId || null) ? hint : null;
            const finalMessage = finalizeHint ? (messagesRef.current || []).find((m) => m.id === finalizeHint) : null;
            const hasFinalText = Boolean(finalMessage?.authoritativeFinalText || authoritativeFinalTextRef.current);
            const terminalError = resolveRunFinishedErrorState({ finalStatus, hasFinalText });
            if (terminalError.keepError) agentErrorRef.current = true;
            else if (terminalError.clearError) agentErrorRef.current = false;
            // 即使没有权威终稿（failed/cancelled/无 finalText），也要把最后一个流式气泡
            // 从 streaming 收尾；否则它会永远停在四瓣/正在思考状态。
            const finalizeId = finalMessage?.id || finalizeHint;
            const completedFinish = String(finalStatus || "").toLowerCase() === "completed";
            if (finalizeId) {
              const rawFinalTxt = String(finalMessage?.authoritativeFinalText || authoritativeFinalTextRef.current || (finalTextAllowed ? data.finalText : "") || "").trim();
              const finalTxt = stripAnswerPrefill(stripToolMarkup(rawFinalTxt)).trim();
              if (completedFinish && finalTxt) {
                // 2026-12-21（ADR 0071）：completed 终态不截断揭示、不瞬时 flush。
                // 消息状态立即收口（done），结论揭示交给结论槽：
                // · 已 finalSettled：仅置 done，槽内揭示不受影响；
                // · 尚未 finalSettled（重连/无 agent_end/run_finished 先于 200ms 定时器）：补置并走同一交接。
                if (finalMessage?.finalSettled) {
                  patch(finalizeId, (m) => ({ ...m, status: "done", runStatus: m.runStatus || "completed" }));
                } else {
                  const revealStart = 已揭示终稿前缀长度(finalMessage?.blocks || [], finalTxt);
                  freezeTextReveal(finalizeId);
                  patch(finalizeId, (m) => ({
                    ...m,
                    status: "done",
                    runStatus: m.runStatus || "completed",
                    authoritativeFinalText: m.authoritativeFinalText || finalTxt,
                    finalSettled: true,
                    finalRevealStart: revealStart,
                  }));
                }
              } else {
                finishTextReveal(finalizeId);
              }
            }
            // 终态只保留有内容的助手气泡；重试/回退留下的空气泡不再占据对话流，
            // 失败原因由本轮结果卡统一说明（刷新后历史也会做同样的过滤）。
            setMessages((ms) => ms.filter((m) => m.role !== "assistant" || assistantMessageHasContent(m)));
            assistantIdRef.current = null;
            streamingMsgIdRef.current = null;
            authoritativeFinalTextRef.current = "";
            currentRunBubbleIdRef.current = "";
            if (!data.runId || restorePlanRef.current?.runId === data.runId) restorePlanRef.current = null;
          }
        }
        rememberFinishedRun(data?.runId);
        upsertRunSummary({ ...data, fresh: Boolean(data.runId) && data.runId === knownRunId });
        // 实时气泡补 Pi entry 坐标：否则运行结束后只能“复制/重新生成”，
        // 切回历史才会多出“分叉/版本”，同一轮在两种状态下操作条不一致。
        if (finalTextAllowed && data.finalText && sessionId && aid) void backfillAssistantEntryId(aid, String(data.finalText));
        // run_finished 才是本轮产物完整可用的时点；交给 App 自动打开首个产物。
        onRunFinished?.(data);
        if (data.runId && !["cancelled", "aborted"].includes(data.status)) flushQueued(true);
        break;
      case "memory_recall_selected": {
        // 2026-11-24：把「本轮用了哪几条记忆」作为过程行显示（原来只登记了标签，实际没进过程流）。
        const items = Array.isArray(data.items) ? data.items : [];
        const preview = items.slice(0, 3).map((item) => String(item?.content || "").slice(0, 30)).filter(Boolean).join("；");
        const fallback = Array.isArray(data.selected) ? data.selected.slice(0, 3).join("、") : "";
        if (!preview && !fallback) break;
        const targetRunId = data.runId || eventRunId || activeRunIdRef.current || runState.runId || null;
        const blockId = `memory-recall:${targetRunId || "current"}`;
        const note = `本轮记忆：${preview || fallback}${items.length > 3 ? ` 等 ${items.length} 条` : ""}`;
        if (!aid) aid = ensureAssistant();
        if (aid) {
          patch(aid, (m) => m.blocks?.some((block) => block.id === blockId)
            ? m
            : ({ ...m, blocks: [...(m.blocks || []), { type: "process_note", id: blockId, text: note }] }));
        }
        break;
      }
      case "memory_proposal": {
        // A03：记忆建议不再插入主消息流（会与任务结论争注意力），只挂到本轮结果卡的待审核入口；
        // 审核与状态在「设置 → 记忆」的待审核列表里进行。
        const proposalId = String(data.proposal?.id || "");
        if (proposalId && acceptSystemEvent(`memory_proposal:${proposalId}`)) {
          const targetRunId = activeRunIdRef.current || runState.runId || null;
          setMessages((ms) => {
            for (let i = ms.length - 1; i >= 0; i -= 1) {
              const item = ms[i];
              if (!item?.summary) continue;
              if (targetRunId && item.runId !== targetRunId) continue;
              const next = [...ms];
              next[i] = { ...item, memoryProposalIds: [...new Set([...(item.memoryProposalIds || []), proposalId])] };
              return next;
            }
            return ms;
          });
        }
        break;
      }
      case "memory_proposal_resolved": {
        // 审核完成后从结果卡入口移除，不再追加“第二篇任务总结”
        const resolvedId = String(data.proposal?.id || "");
        if (resolvedId) {
          setMessages((ms) => ms.map((m) => Array.isArray(m.memoryProposalIds) && m.memoryProposalIds.includes(resolvedId)
            ? { ...m, memoryProposalIds: m.memoryProposalIds.filter((id) => id !== resolvedId) }
            : m));
        }
        break;
      }
      default:
        break;
    }
  }

  // SSE 回调始终转发到最新的处理器，避免切换会话或模型后仍使用旧闭包。
  eventHandlerRef.current = handleEvent;
  // 测试钩子：把同一套事件处理器暴露到 window，供 L3 场景在真实事件路径上注入
  // （与 MapPanel 的 window.__oawMapBridge 同类：只读引用，不参与业务逻辑）。
  // 注意：handler 会先经 handleEvent 的"当前 Run 归属"过滤，行为与真实 SSE 一致。
  try { window.__oawChatEvents = { handle: handleEvent, cursor: () => eventCursorRef.current }; } catch {}

  // 立即刷新流式缓冲（工具边界、agent_end 前调用）
  const flushNow = useCallback((id) => {
    if (rafRef.current) { rafRef.current(); rafRef.current = null; }
    const buf = streamBufRef.current;
    if (id && buf && (buf.text || buf.thinking)) {
      const { text, thinking } = buf;
      patch(id, (m) => {
        let blocks = [...(m.blocks || [])];
        if (text) blocks = 追加流式文本块(blocks, text);
        if (thinking) blocks = 合并思考块(blocks, thinking);
        return { ...m, blocks };
      });
      buf.text = "";
      buf.thinking = "";
    }
  }, [patch]);

  const pushSystem = useCallback((text, key = text, options = {}) => {
    if (!mountedRef.current) return;
    if (!acceptSystemEvent(key)) return;
    // sticky=true 的提示必须常驻（错误 / 需用户行动 / 用户主动索取的信息），
    // 其余按一次性提示处理：到点淡出后从会话流移除（2026-11-15-004）。
    const sticky = options?.sticky === true;
    setMessages((ms) => [...ms, {
      id: newId(),
      role: "system",
      text,
      status: "done",
      createdAt: Date.now(),
      ...(sticky ? {} : { transient: true, expiresAt: Date.now() + TRANSIENT_NOTICE_TTL_MS }),
    }]);
  }, [acceptSystemEvent]);

  // 一次性提示的生命周期：到点标 leaving（淡出）→ 过渡结束后从 messages 移除。
  // 悬停暂停通过提示气泡上的 data-notice-id 做事件委托（不穿透 MemoMessage 的 props）。
  const noticeHoverIdRef = useRef(null);
  const transientNotices = messages.filter((m) => m?.transient && !m.leaving);
  useEffect(() => {
    const active = transientNotices.filter((m) => m.id !== noticeHoverIdRef.current);
    if (!active.length) return undefined;
    const nextAt = Math.min(...active.map((m) => Number(m.expiresAt) || 0));
    const timer = window.setTimeout(() => {
      const due = new Set(
        messages
          .filter((m) => m?.transient && !m.leaving && m.id !== noticeHoverIdRef.current && (Number(m.expiresAt) || 0) <= Date.now() + 50)
          .map((m) => m.id),
      );
      if (!due.size) return;
      setMessages((list) => list.map((m) => (due.has(m.id) ? { ...m, leaving: true } : m)));
    }, Math.max(0, nextAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [messages, transientNotices.length]);
  // 移除阶段只按「正在淡出的 id 集合」重排定时器：若依赖整个 messages，流式期间
  // 每 16ms 一次更新都会重置 220ms 定时器，提示就永远删不掉。
  const leavingNoticeIds = messages.filter((m) => m?.transient && m.leaving).map((m) => m.id);
  const leavingNoticesKey = leavingNoticeIds.join("|");
  useEffect(() => {
    if (!leavingNoticesKey) return undefined;
    const ids = new Set(leavingNoticesKey.split("|"));
    const timer = window.setTimeout(() => {
      setMessages((list) => list.filter((m) => !ids.has(m.id)));
    }, isMotionReduced() ? 0 : TRANSIENT_NOTICE_FADE_MS);
    return () => window.clearTimeout(timer);
  }, [leavingNoticesKey]);
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return undefined;
    const noticeIdOf = (node) => node?.closest?.(".msg.system[data-notice-id]")?.getAttribute("data-notice-id") || "";
    const onOver = (event) => {
      const id = noticeIdOf(event.target);
      if (!id || noticeHoverIdRef.current === id) return;
      noticeHoverIdRef.current = id;
      // 暂停：把到期时间推远，其它提示的计时不受影响。
      setMessages((list) => list.map((m) => (m.id === id && m.transient ? { ...m, expiresAt: Number.MAX_SAFE_INTEGER } : m)));
    };
    const onOut = (event) => {
      const id = noticeIdOf(event.target);
      if (!id || noticeHoverIdRef.current !== id) return;
      // 在提示内部移动（子元素之间）不算离开。
      if (event.relatedTarget && noticeIdOf(event.relatedTarget) === id) return;
      noticeHoverIdRef.current = null;
      setMessages((list) => list.map((m) => (m.id === id && m.transient ? { ...m, expiresAt: Date.now() + TRANSIENT_NOTICE_TTL_MS } : m)));
    };
    el.addEventListener("pointerover", onOver);
    el.addEventListener("pointerout", onOut);
    return () => {
      el.removeEventListener("pointerover", onOver);
      el.removeEventListener("pointerout", onOut);
    };
  }, []);

  // v0.13.0–v0.13.1：Goal 读写（会话级，经服务端 .oaw/goals 持久化）。
  const runGoalAction = useCallback(async (action, payload = {}) => {
    if (!sessionId) throw new Error("当前会话尚未保存，无法操作长期目标");
    const result = action === "clear"
      ? await clearSessionGoal(sessionId)
      : await sessionGoalAction(sessionId, action, payload);
    if (!result?.ok) throw new Error(result?.error || "目标操作失败");
    setGoal(result.goal || null);
    return result;
  }, [sessionId]);
  const saveGoal = useCallback(async (text, extra = {}) => {
    if (!sessionId) throw new Error("当前会话尚未保存，无法设置长期目标");
    const result = await setSessionGoal(sessionId, { text, ...extra });
    if (!result?.ok) throw new Error(result?.error || "目标保存失败");
    setGoal(result.goal || null);
    return result;
  }, [sessionId]);
  // `/goal` 在发送前拦截：创建/替换、clear、pause、resume、continue、edit、budget、查看。
  const handleGoalCommand = useCallback(async (rawText) => {
    const body = String(rawText || "").replace(/^\/goal\s*/i, "").trim();
    if (!body) {
      setGoalDetailsSignal((value) => value + 1);
      pushSystem(goal ? "已打开长期目标详情。" : "当前会话还没有长期目标；用 /goal <目标文本> 创建。", `goal-view:${Date.now()}`);
      return;
    }
    const [head, ...rest] = body.split(/\s+/);
    const arg = rest.join(" ").trim();
    try {
      let result = null;
      if (/^clear$/i.test(head)) result = await runGoalAction("clear");
      else if (/^(pause|resume|continue|complete)$/i.test(head)) result = await runGoalAction(head.toLowerCase());
      else if (/^edit$/i.test(head)) {
        if (!arg) throw new Error("用法：/goal edit <新目标文本>");
        result = await runGoalAction("edit", { text: arg });
      } else if (/^budget$/i.test(head)) {
        const budgetTokens = Number.parseInt(arg, 10);
        if (!Number.isFinite(budgetTokens) || budgetTokens < 0) throw new Error("用法：/goal budget <Token 数>");
        result = await runGoalAction("budget", { budgetTokens });
      } else {
        result = await saveGoal(body);
      }
      pushSystem(result?.goal ? `长期目标：${result.goal.text}（${result.goal.status}）` : "长期目标已清除。", `goal-command:${Date.now()}`);
    } catch (error) {
      pushSystem("目标操作失败：" + (error?.message || "未知错误"), `goal-error:${Date.now()}`, { sticky: true });
    }
  }, [goal, pushSystem, runGoalAction, saveGoal]);

  // 工作区存在 AGENTS.md 时，只在空态里给一行弱提示：不再写进消息流——
  // 写进消息流会让 messages.length > 0，欢迎卡片（初始化界面）永远不显示。
  const hasProjectInstructions = useMemo(
    () => Boolean(workspace) && (referenceFiles || []).some((name) => /(^|[\\/])AGENTS\.md$/i.test(String(name || ""))),
    [workspace, referenceFiles],
  );

  const upsertRunSummary = useCallback((data = {}) => {
    const runId = data.runId || null;
    if (!runId) return;
    const id = newId();
    const createdAt = Date.now();
    setMessages((messages) => {
      return upsertRunSummaryMessage(messages, data, {
        id,
        createdAt,
        workspace: workspace || "",
        runMode: runState.mode || "agent",
      });
    });
  }, [runState.mode, workspace]);

  // 工具卡展开状态由本层统一持有（expandedToolIds），不再写在消息块的 expanded 上。
  // 原因：同一 Run 的多个 assistant 消息会被聚合成一条渲染单元，块归属哪条消息并不稳定；
  // 把展开态写回消息会写错宿主，表现为「点击读取文件/编辑文件没有任何反应」。
  const [expandedToolIds, setExpandedToolIds] = useState(() => new Set());
  const toggleToolExpanded = useCallback((toolId) => {
    const key = String(toolId || "");
    if (!key) return;
    setExpandedToolIds((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // 脑图点击工具节点：在消息流中展开对应工具卡（工具卡默认折叠）
  const focusTool = useCallback((toolId) => {
    const value = String(toolId || "");
    if (!value) return;
    setExpandedToolIds((previous) => {
      if (previous.has(value)) return previous;
      const next = new Set(previous);
      next.add(value);
      return next;
    });
  }, []);

  const finalizeStopped = useCallback(() => {
    const id = assistantIdRef.current || streamingMsgIdRef.current;
    cancelTextReveal({ preserveText: true });
    // 中断收尾必须清掉错误文案：否则结果卡里会留一条「模型调用失败：Request aborted」，
    // 与「本轮已中断」并存，看起来像"中断顺带把模型弄坏了"。
    if (id) patch(id, (m) => ({ ...m, status: "done", stopped: true, errorText: "" }));
    assistantIdRef.current = null;
    streamBufRef.current = null;
    streamingMsgIdRef.current = null;
    activeRunIdRef.current = null;
    awaitingPromptRunRef.current = false;
    unanchoredEventsRef.current.clear();
    // 计划轮被中止：没有完整计划可执行，回收计划条，避免发空计划。
    if (planGeneratingRef.current) {
      planGeneratingRef.current = false;
      setPlanPending(false);
    }
    stoppingRef.current = false;
    stopRequestedRef.current = false;
    roundStoppedRef.current = true;
    if (stopConfirmTimerRef.current) {
      window.clearTimeout(stopConfirmTimerRef.current);
      stopConfirmTimerRef.current = null;
    }
    setStopping(false);
    setBusy(false);
    runInProgressRef.current = false;
    setRunState((s) => ({ ...s, status: "aborted" }));
  }, [cancelTextReveal, patch]);

  const send = async (overrideText, options = {}) => {
    // 2026-12-15-004 B8：本次发送所属会话；异步返回时若已切走，不得更新新会话的流式/busy/错误状态。
    const sendThread = threadId;
    if (frozen) {
      showModelMsg("当前会话已冻结，可查看历史或新建分支；如需继续请先解冻。", { durationMs: 3200 });
      return;
    }
    if (!agentReady) {
      showModelMsg("正在恢复会话，请稍候再发送。", { durationMs: 2600 });
      return;
    }
    // 压缩期间不允许发送：服务端会把新消息排到压缩之后，但界面必须与 AVA 的
    // “压缩中不可发送”语义一致，避免用户以为消息已进入当前回合。
    if (compacting) {
      showModelMsg("正在压缩上下文，请稍候再发送。", { durationMs: 2600 });
      return;
    }
    if (stoppingRef.current) return;
    const source = options.payload || {};
    const sourceImages = source.images || images;
    const sourceAttachments = source.attachments || attachments;
    const sourceReferences = source.references || references;
    // D4：非视觉模型发送图片前二次确认，避免静默失败或图片被忽略。
    if (!options.payload && sourceImages.length > 0 && !modelVision) {
      const proceed = await askConfirm(`当前模型「${model || "未选择"}」不支持图片输入，继续发送可能失败。是否仍然发送？`);
      if (!proceed) return;
    }
    let rawText = String(source.rawText ?? overrideText ?? input).trim();
    // 2026-12-07：/plan Plan-first。带任务时本轮强制走 Chat 只读工具集，
    // 只产出计划；/plan run 再在 Work 执行，/plan cancel 取消。
    let planOnly = false;
    let planRun = false;
    const planCommand = options.payload ? { kind: "none" } : parsePlanCommand(rawText);
    if (planCommand.kind !== "none") {
      clearInput();
      setComposerMenu(null);
      if (planCommand.kind === "cancel") {
        planGeneratingRef.current = false;
        setPlanPending(false);
        pushSystem("已取消计划模式。", "plan-cancel");
        return;
      }
      if (planCommand.kind === "run") {
        const decision = decidePlanRun({
          planPending,
          forcedMode: forcedMode ? normalizeUiMode(forcedMode) : "",
          busy,
          editMode: normalizeUiMode(editMode),
        });
        if (decision.action === "empty") {
          pushSystem(planGeneratingRef.current
            ? "计划还在生成；完成后才能执行。"
            : "还没有待执行的计划；先用 /plan <任务> 生成计划。", "plan-run-empty", { sticky: true });
          return;
        }
        // 只读检索等嵌入式对话用 forcedMode 锁死工具边界，/plan run 不得把它升级成 Work。
        if (decision.action === "readonly") {
          pushSystem("当前是只读检索对话，不能执行计划；请在主对话的 Work 中执行。", "plan-run-forced-readonly", { sticky: true });
          return;
        }
        // 计划还在生成或当前任务未结束：不排队、不降级成上下文，保留计划态等本轮结束。
        if (decision.action === "busy") {
          pushSystem("计划还在生成或当前任务未结束；等本轮结束后再点「执行」。", "plan-run-busy", { sticky: true });
          return;
        }
        planRun = true;
        // 计划轮会把 UI 切到 Chat；用户点“执行”就是确认执行，自动回 Work，不再要求手动切换。
        if (decision.switchToWork) {
          setEditMode(decision.nextMode);
          pushSystem("已切换到 Work，开始执行计划。", "plan-run-mode");
        }
        setPlanPending(false);
        rawText = "执行刚才的计划。";
      } else if (planCommand.kind === "help") {
        pushSystem(planPending
          ? "已生成待执行的计划；用 /plan run 执行，/plan cancel 取消。"
          : "用法：/plan <任务> 生成只读计划；/plan run 执行；/plan cancel 取消。", "plan-help", { sticky: true });
        return;
      } else {
        // 忙碌时不把计划丢进普通队列：队列 payload 没有 planOnly/planPrefix，
        // 会被当普通 Work 任务执行，计划边界和 /plan cancel 都会失效。
        if (decidePlanGenerate({ busy }).action === "busy") {
          pushSystem("当前任务未结束；等本轮结束后再生成计划。", "plan-busy", { sticky: true });
          updateInput((value) => value || rawText);
          return;
        }
        planOnly = true;
        rawText = planCommand.task;
        pushSystem("计划模式：本轮只读生成计划，不写文件；确认后用 /plan run 执行。", "plan-mode-on");
      }
    }
    // 2026-12-07：/team 分支要先判断模式，selectedEditMode 必须在这里就初始化；
    // 放到后面的“当前文件上下文”段会形成 TDZ，按 Enter 直接抛 ReferenceError。
    const selectedEditMode = planOnly ? "chat" : planRun ? normalizeUiMode(forcedMode || "agent") : normalizeUiMode(forcedMode || source.editMode || editMode);
    const planPrefix = planOnly
      ? "[计划模式：只读规划] 本轮只做只读分析与计划，不写文件、不执行修改、不调用 bash/Office/地图/画布写操作。请给出：目标、步骤、涉及文件、风险、验收、待办；用户确认后会执行。\n"
      : "";
    // 2026-11-09（/team）：Team 只需要在 Work/Review；命令可单独开启，也可 /team 任务 直接带任务。
    let teamRequiredForSend = teamRequired;
    if (!options.payload && /^\/team(?:\s|$)/i.test(rawText)) {
      const rest = rawText.replace(/^\/team(?:\s|$)/i, "").trim();
      clearInput();
      setComposerMenu(null);
      if (selectedEditMode === "chat") {
        pushSystem("专家团队只在 Work/Review 可用；请先切换到 Work 再使用 /team。", "team-mode-rejected", { sticky: true });
        return;
      }
      if (!flag("teamRequiredEntry")) {
        pushSystem("团队模式入口已关闭（服务端 OAW_TEAM_REQUIRED_ENTRY=0）。", "team-mode-disabled", { sticky: true });
        return;
      }
      teamRequiredForSend = true;
      setTeamRequired(true);
      if (!rest) {
        pushSystem("已开启团队模式：本轮要求必须使用专家团队（先建 ≥2 个可认领任务，再创建队友）。", "team-mode-on");
        return;
      }
      rawText = rest;
    }
    if (!rawText && sourceImages.length === 0 && sourceAttachments.length === 0 && sourceReferences.length === 0) return;
    // 失败兜底（D3）：统一面板开启时，发送前扫描无法识别的标记并明示，不静默降级为普通文字。
    if (composerUnified && !options.payload) {
      const lint = lintReferenceMarkers(rawText);
      setComposerNotice(lint.ok ? null : {
        tone: "warning",
        text: `有 ${lint.issues.length} 个引用无法识别：${lint.issues.slice(0, 3).map((item) => `${item.marker}（${item.message}）`).join("、")}${lint.issues.length > 3 ? " 等" : ""}；将按普通文本发送，可先移除再发送。`,
      });
    }
    if (!options.payload && /^\/goal(?:\s|$)/i.test(rawText)) {
      clearInput();
      setComposerMenu(null);
      return handleGoalCommand(rawText);
    }
    if (!options.payload && /^\/(?:compact|new|chat|agent|review|help)$/i.test(rawText)) {
      const command = rawText.toLowerCase();
      clearInput();
      setComposerMenu(null);
      if (command === "/compact") return compactContext();
      if (command === "/new") { onNewSession?.(workspace, { agentId: sessionAgentId }); return; }
      if (["/chat", "/agent", "/review"].includes(command)) {
        const mode = command.slice(1);
        setEditMode(mode);
        pushSystem("已切换到 " + (mode === "chat" ? "Chat（只读检索）" : mode === "review" ? "Review（审查与安全副本）" : "Work（执行与产出）") + "。");
        return;
      }
      pushSystem("输入帮助：/goal 设置长期目标；/plan 先只读规划、确认后执行；/compact 压缩上下文；/new 新建会话；/chat、/agent 或 /review 切换模式；/team 开启团队模式（Work/Review）；@ 选择文件；& 选择历史会话。", "composer-help", { sticky: true });
      return;
    }
    // 元素拾取上下文在输入区是 chip，发出去的文本必须补回 [元素上下文] 块：
    // 模型靠它定位，会话 JSONL 也靠它在重开时还原。排队来源（payload）排队时已展开过，不重复追加。
    const sentElementContexts = options.payload ? [] : elementContextsRef.current;
    const elementBlocks = sentElementContexts.map((item) => `[元素上下文]\n${item.body}\n[/元素上下文]`);
    const text = [rawText || (sourceImages.length ? "（图片消息）" : sourceAttachments.length ? "（附件消息）" : "（引用材料）"), ...elementBlocks].filter(Boolean).join("\n\n");
    scrollIntentRef.current?.toBottom(); // 跟底修复：发送即跟尾，intent 与镜像同步
    followLatestRef.current = true;
    const contextNotes = source.contextNotes || injectedContext;
    const contextImages = contextNotes.flatMap((note) => note.images || []);
    const contextAttachments = contextNotes.flatMap((note) => note.attachments || []);
    const allImages = [...contextImages, ...sourceImages];
    const allAttachments = [...contextAttachments, ...sourceAttachments];
    const imgs = allImages.map((i) => ({ mediaType: i.mediaType, data: i.data }));
    const atts = allAttachments.map((a) => ({ name: a.name, mediaType: a.mediaType, data: a.data }));
    const markerReferences = composerUnified ? parseUnifiedReferenceMarkers(text) : parseReferenceMarkers(text);
    const sendReferences = [...sourceReferences, ...markerReferences].filter((r, i, arr) => arr.findIndex((x) => x.id === r.id) === i);

    // 当前任务执行中：默认排队，另一种选择是只保存为下一轮上下文，不再隐式 steer 打断当前回复。
    // 但“当前有提问待答”是例外：本地队列要等 run_finished 才发，而 run 正卡在 ask 上，
    // 只在本地排队会一直等到 ask 的 30 分钟超时。此时直接把新指令提交服务端，
    // 由服务端结算 ask 并把本轮排到当前链之后（用户语义：新指令 = 旧提问作废）。
    const pendingAskOpen = messages.some((message) => (message.blocks || []).some((block) => block?.type === "ask" && !block.answer && !block.expired));
    if (busy && !options.force) {
      if (busyInputMode === "context") {
        // 注入下一轮：把引用展开成标记随文本一起保存，避免引用在注入轮丢失。
        const contextBody = expandReferenceMarkers(text, sourceReferences);
        setInjectedContext((prev) => [...prev, { text: contextBody, images: sourceImages, attachments: sourceAttachments }]);
        clearInput();
        clearReferences();
        setImages([]);
        setAttachments([]);
        setElementContexts([]);
        pushSystem("已加入待注入上下文，不会打断当前任务。", `context:${Date.now()}:${text.slice(0, 40)}`);
        return;
      }
      if (busyInputMode === "queue" && !pendingAskOpen) {
        const messageId = newId();
        const item = {
          id: messageId,
          messageId, // 兼容 send() 的既有 payload 字段
          channel: "queue",
          status: "waiting",
          text,
          rawText,
          images: sourceImages,
          attachments: sourceAttachments,
          references: sourceReferences,
          contextNotes,
          currentDoc,
          editMode,
          effort,
          createdAt: Date.now(),
        };
        const nextQueue = [...queueRef.current, item];
        queueRef.current = nextQueue;
        setQueuedMessages(nextQueue);
        writeQueueCache(threadId, nextQueue);
        setMessages((ms) => [...ms, {
          id: messageId, role: "user", text,
          images: sourceImages.map((i) => i.dataUrl).filter(Boolean),
          attachments: sourceAttachments.map((a) => a.name),
          references: sendReferences,
          status: "queued", queued: true, currentDoc,
          createdAt: Date.now(),
        }]);
        clearInput();
        clearReferences();
        setImages([]);
        setAttachments([]);
        setInjectedContext([]);
        setElementContexts([]);
        pushSystem(`已排队第 ${nextQueue.length} 条，当前任务完成后自动执行。`, `queue:${messageId}`);
        return;
      }
      if (pendingAskOpen) {
        expireOpenAsks();
        pushSystem("已作废旧提问，新指令将排队执行。", `ask_cancel:${Date.now()}:${rawText.slice(0, 40)}`);
      } else {
        // busyInputMode === "steer"：立即插入新指令（服务端 streamingBehavior=steer 打断当前回合）
        pushSystem("正在插入新指令，当前回合将被打断…", `steer_send:${Date.now()}:${rawText.slice(0, 40)}`);
      }
    }

    // 注入当前文件上下文。用户在本轮目标标签里移除当前文件后，本轮不再注入，
    // 但真正打开的文件和后续轮次不受影响。
    const selectedCurrentDoc = source.currentDoc ?? (contextFileDismissed ? null : currentDoc);
    // 发送用「有效档位」：当前模型不支持用户偏好时按降级档执行，而不是把不支持的档位发下去。
    const selectedEffort = source.effort ?? effectiveEffort;
    if (selectedEditMode === "review" && !selectedCurrentDoc && !sendReferences.some((item) => item?.kind === "file") && !allAttachments.length) {
      showModelMsg("Review 需要先打开、@ 引用或上传一份材料", { durationMs: 3200 });
      return;
    }
    // v0.12.6–v0.12.8：编辑/重新生成前先把会话树 leaf 移到目标分支点；
    // 旧分支保留在同一 JSONL 的兄弟节点里，不影响旧内容回看。
    const branch = pendingBranchRef.current;
    if (branch?.entryId) {
      try {
        await branchAgentSession(clientId, threadId, branch.entryId, { summarize: false });
        // 审查 P2-3：分支请求返回时若已切走会话，不得继续清理/发送到新会话。
        if (referencesThreadRef.current !== sendThread) return;
      } catch (error) {
        showModelMsg("无法创建消息分支：" + (error?.message || "未知错误"), { durationMs: 3600 });
        return;
      }
      pendingBranchRef.current = null;
      setPendingBranch(null);
      if (branch.messageId) {
        setMessages((previous) => {
          const index = previous.findIndex((message) => (message.entryId || message.id) === branch.messageId);
          return index >= 0 ? previous.slice(0, index) : previous;
        });
      }
      // 2026-12-16 F-II：分支已切到目标节点 —— 旧分支用量不再成立，置 unknown 并重拉快照；
      // 随后发送的新一轮会在本轮 stats/context_usage 到达后重新给出真实值。
      setRunState((s) => ({
        ...s,
        status: "idle", runId: null, artifacts: [], references: [], task: null, mode: selectedEditMode,
        usage: { usageState: USAGE_STATE.UNKNOWN, contextTokens: null, context: null, contextSource: "unknown" },
      }));
      setUsageRefreshTick((t) => t + 1);
      replaceExecutionEvents([]);
      setTodoItems([]);
      todoSyncRef.current = null;
      activeRunIdRef.current = null;
      runInProgressRef.current = false;
    }
    const contextPrefix = selectedCurrentDoc ? `[当前打开文件: ${selectedCurrentDoc}]\n` : "";
    const mapContextPrefix = mapProject
      ? `[当前地图项目: ${mapProject}${mapContext?.center ? `；视图中心 ${mapContext.center[0]},${mapContext.center[1]}；缩放 ${mapContext.zoom}；可视范围 ${mapContext.bounds?.join(",") || "未知"}` : ""}]\n`
      : mapContext?.center
        ? `[当前地图视图: 中心 ${mapContext.center[0]},${mapContext.center[1]}；缩放 ${mapContext.zoom}；可视范围 ${mapContext.bounds?.join(",") || "未知"}]\n`
        : "";
    const contextPrefixText = [
      contextText ? `## 当前检索上下文\n${contextText}` : "",
      contextNotes.length ? `## 已注入上下文\n${contextNotes.map((note) => note.text).join("\n\n")}` : "",
    ].filter(Boolean).join("\n\n");
    const contextPrefixWithSpacing = contextPrefixText ? `${contextPrefixText}\n\n` : "";
    const attachPrefix = allAttachments.length > 0
      ? `[已上传附件: ${allAttachments.map((a) => a.name).join(", ")}，文件已保存到工作区，可读取处理]\n`
      : "";
    // 能力规划必须只基于用户的原始意图、显式引用和结构化 task 字段。
    // 不能把“Agent 可以使用 Skills / Office CLI”之类的 UI 说明混入 text，
    // 否则普通输入也会被关键词规划器误判为 Office / Skills 任务。
    // v0.13.7：`@智能体[名称]` 提及在发送时注入角色指令与技能（注入层只在 prompt
    // 前缀，用户可见 text 与 task.goal 原文不变；@@ 转义形式不会被解析）。
    const mentionPrefix = buildMentionPrefix(rawText || text, agents);
    // 2026-11-11-005：引用在输入框里以 token 呈现，发出去的文本必须补回结构化标记——
    // 模型靠标记定位文件，会话 JSONL 也靠标记在重开时还原 chip。
    const expandedText = expandReferenceMarkers(text, sendReferences);
    const fullText = mentionPrefix + contextPrefix + mapContextPrefix + contextPrefixWithSpacing + attachPrefix + planPrefix + expandedText;

    if (!mountedRef.current) return;

    const queuedMessageId = source.messageId || source.id;
    if (queuedMessageId) {
      patch(queuedMessageId, (m) => ({ ...m, status: "done", queued: false, references: sendReferences }));
    } else {
      setMessages((ms) => [...ms, {
        id: newId(), role: "user", text,
        images: sourceImages.map((i) => i.dataUrl).filter(Boolean),
        attachments: sourceAttachments.map((a) => a.name),
        references: sendReferences,
        status: "done", currentDoc: selectedCurrentDoc,
        createdAt: Date.now(),
      }]);
    }
    setLastPrompt({ text: rawText || text, references: sendReferences, contextText, skills: source.skills || [] });
    const aid = newId();
    cancelTextReveal({ preserveText: true });
    lastAssistantIdRef.current = null;
    assistantIdRef.current = aid;
    lastAssistantIdRef.current = aid;
    streamingMsgIdRef.current = aid;
    currentRunBubbleIdRef.current = aid;
    streamBufRef.current = { text: "", thinking: "" };
    setMessages((ms) => [...ms, {
      id: aid, role: "assistant", blocks: [],
      // 记下本轮实际发出的模型：流式期间就能按轮显示"由谁执行"，也是切换分割线的依据。
      model: model || "",
      status: "streaming", images: [],
      createdAt: Date.now(),
      threadId, // 归属标记：水合合并按它判定气泡属于哪个会话（串页修复）
    }]);
    clearInput();
    setImages([]);
    setAttachments([]);
    // 本轮引用已随消息发送；清掉 token 与草稿引用，避免残留到下一轮。
    // payload/队列来源的引用属于那条排队消息，不清当前输入区（也不回填）。
    if (!options.payload) clearReferences();
    // 2026-12-16 F-II-3：发送失败回填草稿时也要恢复 injectedContext（地图视图/忙时注入上下文），
    // 先在本轮清空前快照一份；payload 来源不属于草稿。
    const sentInjectedContext = options.payload ? [] : (injectedContext || []);
    setInjectedContext([]);
    setElementContexts([]);
    setContextFileDismissed(false);
      setBusy(true);
      runInProgressRef.current = true;
      agentErrorRef.current = false;
      authoritativeFinalTextRef.current = "";
      roundStoppedRef.current = false;
      // 2026-12-16 F-IV-1：若冷启动探测仍在等待 listRuns，发送新消息即接管事件消费：
      // 取消探测令牌并把缓冲里的非 Run 级事件立即冲刷，避免随后被当成“无 live”整批丢掉。
      if (replayProbeRef.current?.pending) {
        replayProbeRef.current = { pending: false, thread: null };
        const bufferedProbeEvents = replayBufferRef.current;
        replayBufferRef.current = [];
        for (const ev of bufferedProbeEvents) {
          const env = ev?.event || ev || {};
          const data = env?.data || {};
          if (!data?.runId) eventHandlerRef.current?.(ev);
        }
      }
      unanchoredEventsRef.current.clear();
      awaitingPromptRunRef.current = true;
      activeRunIdRef.current = null;
      // 新一轮发送：清空上一 Run 的待办基线/展示。新 Run 的 todo 从 v1（新 runId）开始，
      // 不会被上一 Run 的高版本门槛拒绝（resolveTodoSnapshot 按 runId 隔离），也不会残留旧计划。
      setTodoItems([]);
      todoSyncRef.current = null;
    agentEventAtRef.current = 0;
    replaceExecutionEvents(runtimeConnectingEventRef.current ? [runtimeConnectingEventRef.current] : []);
    // 提交即显示"思考中"：用户按下回车后需要立刻看到模型在工作，
    // 而不是先看到一串"准备…"。后续阶段事件会把这个措辞细化（等待首个事件/正在生成）。
    setAgentPhase("思考中");
    // 2026-12-16 F-II-1：send() 不得整对象覆盖 runState，否则 usage/compaction/cost 被瞬间清空，
    // 上下文圈在首次 stats 前必然跌回 0%/0（若本轮失败/中断则永久停在 0）。展开旧 state 保留用量。
    // 同时推进用量事件版本：发送前发出的旧快照请求回来时不得覆盖本轮。
    usageEventVersionRef.current += 1;
    setRunState((s) => ({ ...s, status: "running", runId: null, artifacts: [], references: sendReferences, mode: selectedEditMode }));
    // 请求失败（网络/服务端拒绝）时把草稿放回输入框，用户可以直接重试，
    // 不用重新打一遍；队列来源的 payload 不属于草稿，不重复回填。
    const restoreDraft = () => {
      if (options.payload) return;
      // 切到别的会话后不要把旧 thread 的正文/引用回填到新会话；旧草稿只在发送时清过，
      // 这里不再尝试跨 thread 恢复（避免串页）。
      if (referencesThreadRef.current !== threadId) return;
      updateInput((value) => (value ? value : rawText));
      if (sourceReferences.length) {
        setReferences(sourceReferences);
        writeDraftReferences(threadId, sourceReferences);
      }
      if (sentElementContexts.length) setElementContexts(sentElementContexts);
      if (sentInjectedContext.length) setInjectedContext(sentInjectedContext);
      if (mountedRef.current) requestAnimationFrame(() => textareaRef.current?.focus());
    };
    try {
      // 状态栏（方案 2026-12-04-001 §4.1）：新一轮从零开始，
      // 避免同一会话上一轮的 TTFT / token-s 串到本轮。
      setStatusTtftMs(null);
      statusStreamRef.current = { runId: "", firstAt: 0, lastAt: 0 };
      resetStatusUsage();
      // 首字延迟分项（方案 §3.5）：提交即开始计时。
      startLatencyProbe({ model: model || null, mode: selectedEditMode || null, reducedMotion: isMotionReduced() });
      // prompt 是异步 admission；SSE 未完成握手时，本轮最早的 run_admitting/首个 token
      // 可能先于 EventSource 到达。但已经建立的连接没有任何理由再等——
      // 新连接的事件由服务端 channel.history 按游标回放补齐，不必用固定 3 秒门槛拦住发送。
      // 计划轮从请求真正发出时开始算；分支切换等提前 return 不应留下“生成中”状态。
      if (planOnly) planGeneratingRef.current = true;
      const currentStreamKey = JSON.stringify([workspace, clientId, threadId || ""]);
      const streamReady = streamReadyRef.current?.streamKey === currentStreamKey
        ? streamReadyRef.current.promise
        : null;
      let handshakeWaitMs = 0;
      if (streamReady && !connected) {
        // 早先这里等满 3 秒才开始 POST：SSE 没握手时用户每轮都要多等 3 秒才看到模型动。
        // 其实不需要等——服务端 channel.history 会按游标把错过的事件补回来，
        // 这里只留一个很短的窗口（连接刚好在建时避免重复建连）。
        const waitStartedAt = Date.now();
        await Promise.race([
          streamReady,
          new Promise((resolve) => window.setTimeout(resolve, 100)),
        ]);
        handshakeWaitMs = Date.now() - waitStartedAt;
      }
      patchLatencyMeta({ handshakeWaitMs, streamReadyAtSend: Boolean(connected) });
      const res = await fetch("/api/agent/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client: clientId,
          thread: threadId,
          // 2026-12-20：携带当前会话 id，服务端在 Runtime 重建时恢复原会话文件。
          sessionId: sessionIdRef.current || undefined,
          // 2026-11-29 P0：UI 自操作按 client+tab 定向；旧客户端不带 tab 时服务端拒绝而不广播。
          tab: getTabId(),
          text: fullText,
          // 能力规划只读用户原始意图；完整 prompt 仍走 text（含当前文件/地图/引用/附件）。
          intentText: text,
          images: imgs,
          attachments: atts,
          references: sendReferences,
          model,
           effort: selectedEffort,
           task: {
             goal: text,
            mode: selectedEditMode,
             workspace,
             projectId: project?.id || null,
             mapProject: mapProject || null,
             // 2026-11-20-003：当前创作画布 slug（与 mapProject 同款），供 canvas_* 工具定位。
             creativeCanvas: creativeCanvas || null,
             // 2026-12-15-005 H5：当前模块/图表工作台标签，供 Work 工具按域按需激活。
             activeModule: activeModule || null,
             chartWorkbench: chartWorkbench || null,
             focusedPreview: focusedPreview || null,
             currentFile: selectedCurrentDoc || null,
            references: sendReferences,
            workflowId: text.match(/@工作流\[([^\]]+)\]/)?.[1] || null,
            teamIntent: teamRequiredForSend ? "required" : "auto",
          },
        }),
      });
      if (!mountedRef.current) return;
      // 2026-12-10（审计 SSE-P0-6）：POST 返回时若已切到别的会话，
      // 不能把本会话的 runId/sessionId 写进当前会话（串页）。
      if (referencesThreadRef.current !== threadId) return;
      const d = await res.json().catch(() => ({}));
      awaitingPromptRunRef.current = false;
      // 2026-12-15-004 B8：解析响应期间也可能切走会话，再次校验后再更新当前会话状态。
      if (referencesThreadRef.current !== threadId) return;
      if (d.model && d.model !== model) {
        setModel(d.model);
        applyModelForSession(d.model);
        if (d.modelFallbackFrom) {
          showModelMsg(`旧模型连接失败，已恢复到 ${d.model}`, { durationMs: 3600 });
        }
      }
      // 上报 pi 会话 id（App 持久化，刷新后恢复当前对话）
      if (d.sessionId) onSessionChange?.(d.sessionId);
      if (d.accepted) {
        if (teamRequiredForSend) setTeamRequired(false);
        if (d.queued) setAgentPhase(`已排队（第 ${d.queuePosition || 1} 项）`);
        else if (!agentEventAtRef.current) {
          setAgentPhase("已接收，等待模型首个事件");
          // 10 秒内没有收到任何 SSE 事件（半开连接/重连失败）：强制重连拉取回放
          const sentAt = agentEventAtRef.current;
          if (forceReconnectTimerRef.current) window.clearTimeout(forceReconnectTimerRef.current);
          forceReconnectTimerRef.current = window.setTimeout(() => {
            forceReconnectTimerRef.current = null;
            if (!mountedRef.current) return;
            // 2026-12-15-004 B8：切会话后旧会话的强制重连不得影响新会话连接。
            if (referencesThreadRef.current !== sendThread) return;
            if (agentEventAtRef.current === sentAt && runInProgressRef.current) {
              window.dispatchEvent(new CustomEvent("oaw:force-reconnect", { detail: { clientId, threadId: sendThread, workspace } }));
            }
          }, 10000);
        }
      }
      if (d.runId) {
        // 2026-12-16 返工：POST 返回的 runId 确立锚点并冲刷本 Run 早到事件（丢弃未登记旧 Run 缓冲）。
        bindRunAnchor(d.runId);
        patch(aid, (m) => ({ ...m, runId: d.runId, task: d.task || null, references: d.task?.references || sendReferences }));
        setRunState((s) => ({ ...s, runId: d.runId, references: d.task?.references || sendReferences, task: d.task || s.task }));
      }
      if (!res.ok) {
        const sameThread = referencesThreadRef.current === threadId;
        if (!sameThread) return;
        patch(aid, (m) => ({ ...m, status: "error", errorText: d.error || "请求失败" }));
        assistantIdRef.current = null;
        lastAssistantIdRef.current = null;
        // 2026-12-15-004 B8：请求被拒绝时同样要收口运行中标记，否则后续队列/继续永远卡住。
        runInProgressRef.current = false;
        awaitingPromptRunRef.current = false;
        unanchoredEventsRef.current.clear();
        if (mountedRef.current) setBusy(false);
        setAgentPhase("请求失败");
        setRunState((s) => ({ ...s, status: "failed" }));
        if (planOnly && sameThread) {
          planGeneratingRef.current = false;
          setPlanPending(false);
        }
        if (planRun && sameThread) setPlanPending(true);
        restoreDraft();
        if (planOnly && sameThread) updateInput((value) => (value === rawText ? `/plan ${rawText}` : value));
      }
    } catch (e) {
      if (!mountedRef.current) return;
      const sameThread = referencesThreadRef.current === threadId;
      if (!sameThread) return;
      patch(aid, (m) => ({ ...m, status: "error", errorText: "请求未完成：" + e.message }));
      assistantIdRef.current = null;
      lastAssistantIdRef.current = null;
      // 2026-12-15-004 B8：网络异常时收口运行中标记（原实现漏清导致永久 busy）。
      runInProgressRef.current = false;
      awaitingPromptRunRef.current = false;
      unanchoredEventsRef.current.clear();
      if (mountedRef.current) setBusy(false);
      setAgentPhase("网络请求失败");
      setRunState((s) => ({ ...s, status: "failed" }));
      if (planOnly && sameThread) {
        planGeneratingRef.current = false;
        setPlanPending(false);
      }
      if (planRun && sameThread) setPlanPending(true);
      restoreDraft();
      if (planOnly && sameThread) updateInput((value) => (value === rawText ? `/plan ${rawText}` : value));
    }
  };

  // 中止当前 agent 运行
  const stop = async () => {
    if (!busy || stoppingRef.current) return;
    // 2026-12-15-004 B8：本次停止所属会话；异步返回/超时确认时若已切走，不得破坏新会话状态。
    const reqThread = threadId;
    stoppingRef.current = true;
    stopRequestedRef.current = true;
    setStopping(true);
    // 服务端收尾可能要等模型响应中断（实测数秒）。确认窗口不能小于服务端
    // 取消看门狗上限（15s），否则走看门狗路径时必然误报；服务端会在 abort
    // 响应里回传 settleDeadlineMs，这里先按 20s 兜底，拿到后按服务端时限重置。
    const defaultConfirmMs = 20000;
    const armStopConfirm = (ms) => {
      if (stopConfirmTimerRef.current) window.clearTimeout(stopConfirmTimerRef.current);
      const seconds = Math.max(1, Math.round(ms / 1000));
      stopConfirmTimerRef.current = window.setTimeout(() => {
        stopConfirmTimerRef.current = null;
        if (referencesThreadRef.current !== reqThread) return;
        if (!stoppingRef.current) return;
        finalizeStopped();
        pushSystem(`已受理中断，但服务端在 ${seconds} 秒内仍未确认收尾（可能卡在不响应中断的工具里）；如仍在输出可再点一次中断或刷新页面。`, "stop-unconfirmed", { sticky: true });
      }, ms);
    };
    armStopConfirm(defaultConfirmMs);
    try {
      const res = await fetch("/api/agent/abort", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client: clientId, thread: threadId }),
      });
      if (referencesThreadRef.current !== reqThread) return;
      if (!res.ok) throw new Error(`请求失败（${res.status}）`);
      const result = await res.json().catch(() => ({}));
      if (referencesThreadRef.current !== reqThread) return;
      const settleDeadlineMs = Number(result?.settleDeadlineMs || 0);
      if (settleDeadlineMs > 0 && stoppingRef.current && settleDeadlineMs !== defaultConfirmMs) {
        armStopConfirm(settleDeadlineMs);
      }
      // 服务端如实返回是否真的取消了：没有在跑的任务时不要谎报"已中断"。
      if (result && result.cancelled === false) {
        if (stopConfirmTimerRef.current) {
          window.clearTimeout(stopConfirmTimerRef.current);
          stopConfirmTimerRef.current = null;
        }
        stoppingRef.current = false;
        stopRequestedRef.current = false;
        setStopping(false);
        pushSystem("没有找到正在运行的任务，可能这一轮已经结束了。", "stop-nothing");
      }
      // 中断后服务端可能仍有排到 Pi 队列里的轮次；把条数如实回执给用户，
      // 避免“界面说停了、后台还在排队”的错觉。队列项本身保留，可继续编辑/发送。
      const retained = Number(result?.stillQueued || 0);
      if (retained > 0) {
        pushSystem(
          `已中断；保留 ${retained} 条排队消息，可在输入区队列中继续编辑或发送。`,
          `stop-retained:${Date.now()}`,
        );
        setModelMsg(`已中断，保留 ${retained} 条排队消息`);
        scheduleModelMsgClear(3600);
      }
    } catch (e) {
      if (referencesThreadRef.current !== reqThread) return;
      if (stopConfirmTimerRef.current) {
        window.clearTimeout(stopConfirmTimerRef.current);
        stopConfirmTimerRef.current = null;
      }
      stoppingRef.current = false;
      stopRequestedRef.current = false;
      setStopping(false);
      pushSystem(`中断失败：${e.message || "网络错误"}`, "stop-failed", { sticky: true });
    }
  };

  const updateQueue = useCallback((next) => {
    queueRef.current = next;
    setQueuedMessages(next);
    writeQueueCache(threadId, next);
  }, [threadId]);

  const updateQueueItem = useCallback((id, value) => {
    const text = String(value || "").trim();
    if (!id || !text) return;
    updateQueue(queueRef.current.map((item) => (item.id === id ? { ...item, text, rawText: text } : item)));
    setMessages((messages) => messages.map((message) => (
      message.id === id && message.queued ? { ...message, text } : message
    )));
  }, [updateQueue]);

  const deleteQueueItem = useCallback((id) => {
    if (!id) return;
    updateQueue(queueRef.current.filter((item) => item.id !== id));
    setMessages((messages) => messages.filter((message) => !(message.id === id && message.queued)));
  }, [updateQueue]);

  const clearQueue = useCallback(async () => {
    if (!queueRef.current.length) return;
    if (!(await askConfirm(`确认清空 ${queueRef.current.length} 条排队消息？`))) return;
    // 2026-12-15-004 B7：清空队列同时撤销待触发的自动发送，避免定时器把已删消息发出去。
    if (flushTimerRef.current) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    flushingQueueRef.current = false;
    updateQueue([]);
    setMessages((messages) => messages.filter((message) => !message.queued));
  }, [updateQueue]);

  // 把一条排队消息提升为插话/立即发送：先从队列移除，再走 send 的 force 分支。
  // send 会用同一个 id 把气泡从 queued 改成 done；失败时气泡保留错误态。
  const promoteQueueItem = useCallback((id) => {
    if (!id || compacting || frozen) return;
    const item = queueRef.current.find((entry) => entry.id === id);
    if (!item) return;
    updateQueue(queueRef.current.filter((entry) => entry.id !== id));
    send(undefined, {
      force: true,
      payload: { ...item, channel: "steer", status: "sending" },
    });
  }, [compacting, frozen, send, updateQueue]);

  // 当前回合结束后只启动一条队列消息，避免多个请求同时争抢同一个 Pi 会话。
  const flushQueued = (force = false) => {
    // 2026-12-15-004 B7：防重入（run_finished 与「继续」按钮并发触发时只允许一次自动发送）。
    if (flushingQueueRef.current) return;
    if (stoppingRef.current || (!force && busy) || compacting || frozen || !queueRef.current.length) return;
    // agent_end 事件先于服务端 prompt finally 到达，留出收尾时间再发下一条，避免被误判为 steer。
    // 2026-12-10（审计 SSE-P0-6）：延时期间切了会话就不要再发旧队列的消息。
    const queuedThread = threadId;
    flushingQueueRef.current = true;
    // 2026-12-15-004 B7：先占锁并延时，定时器触发时再校验会话/状态后弹队首；
    // 450ms 窗口内切会话或清空队列时队首完整保留在原会话队列缓存中，不丢失。
    flushTimerRef.current = window.setTimeout(() => {
      flushTimerRef.current = null;
      flushingQueueRef.current = false;
      if (referencesThreadRef.current !== queuedThread) return;
      if (stoppingRef.current || busyRef.current || compactingRef.current || frozenRef.current) return;
      if (!queueRef.current.length) return;
      const [next, ...rest] = queueRef.current;
      updateQueue(rest);
      send(undefined, { force: true, payload: { ...next, status: "sending" } });
    }, 450);
  };

  const handleMemoryApprove = async (id) => {
    try {
      const d = await approveMemoryProposal(id);
      if (d.proposal) setMessages((ms) => ms.map((m) => m.memoryProposal?.id === id ? { ...m, memoryProposal: d.proposal, text: "长期记忆建议已写入。" } : m));
    } catch (e) {
      setMessages((ms) => ms.map((m) => m.memoryProposal?.id === id ? { ...m, text: `记忆写入失败：${e.message}` } : m));
    }
  };

  const handleRollbackRun = async (runId, paths) => {
    if (!runId || !(await askConfirm("确认回滚本轮产物？这会恢复修改前的文件内容。"))) return;
    try {
      await rollbackRun(runId, paths);
      pushSystem("已回滚本轮可恢复的文件变更。");
      onFileChanged?.(paths || []);
    } catch (e) { pushSystem(`回滚失败：${e.message}`); }
  };

  const handleFilesNow = async (list) => {
    const reqThread = threadId;
    const incoming = Array.from(list || []);
    const addedImgs = [];
    const addedAtts = [];
    const skipped = [];
    const imageFiles = incoming.filter((f) => String(f?.type || "").startsWith("image/"));
    const otherFiles = incoming.filter((f) => !String(f?.type || "").startsWith("image/"));

    // 图片：去重 → 数量上限 → 压缩。已有图片也算进 8 张上限。
    const existingKeys = new Set((imagesRef.current || []).map((item) => item?.dedupeKey).filter(Boolean));
    const remaining = Math.max(0, 8 - (imagesRef.current || []).length);
    const { kept, rejected } = limitImages(imageFiles, remaining);
    for (const file of kept) {
      if (file.size > ATTACHMENT_SIZE_LIMIT) { skipped.push(`${imageFileName(file)}（超过 ${formatBytes(ATTACHMENT_SIZE_LIMIT)} 上限）`); continue; }
      // 内容哈希（异步）；剪贴板 same image 的 lastModified 不可靠。
      const key = await imageContentKey(file);
      if (existingKeys.has(key)) { skipped.push(`${imageFileName(file)}（重复图片）`); continue; }
      existingKeys.add(key);
      const compressed = await compressImage(file).catch(() => null);
      if (compressed) {
        addedImgs.push({ ...compressed, name: imageFileName(file), dedupeKey: key });
      } else {
        try {
          const { mediaType, data } = await fileToBase64(file);
          addedImgs.push({ mediaType, data, dataUrl: `data:${mediaType};base64,${data}`, name: imageFileName(file), dedupeKey: key, originalBytes: file.size, compressedBytes: file.size });
        } catch {}
      }
    }
    for (const file of rejected) skipped.push(`${imageFileName(file)}（最多 8 张图片）`);

    // 非图片附件：沿用白名单与 100MB 上限；单次最多 6 个，避免一次拖入过多。
    for (let index = 0; index < otherFiles.length; index += 1) {
      const f = otherFiles[index];
      if (index >= 6) { skipped.push(`${f.name}（单次最多 6 个附件）`); continue; }
      if (f.size > ATTACHMENT_SIZE_LIMIT) { skipped.push(`${f.name}（超过 ${formatBytes(ATTACHMENT_SIZE_LIMIT)} 上限）`); continue; }
      if (ATTACHMENT_ALLOWED_EXT.test(f.name)) {
        try {
          const { mediaType, data } = await fileToBase64(f);
          addedAtts.push({ mediaType, data, dataUrl: `data:${mediaType};base64,${data}`, name: f.name, size: f.size, mediaKind: mediaKindFor(f.name) });
        } catch {}
      } else {
        skipped.push(f.name);
      }
    }
    if (addedImgs.length) {
      // 队列串行化后同步更新 ref，避免两次粘贴在 compress 期间都按旧数量放行。
      imagesRef.current = [...(imagesRef.current || []), ...addedImgs];
      setImages(imagesRef.current);
    }
    if (addedAtts.length) setAttachments((at) => [...at, ...addedAtts]);
    const count = addedImgs.length + addedAtts.length;
    const savings = compressionSummary(addedImgs);
    if (count) {
      showModelMsg(`已加入 ${count} 个${savings ? `（图片${savings}）` : ""}`, { durationMs: 2400 });
    }
    if (skipped.length) {
      if (attachmentNoticeTimerRef.current) window.clearTimeout(attachmentNoticeTimerRef.current);
      attachmentNoticeTimerRef.current = window.setTimeout(() => {
        attachmentNoticeTimerRef.current = null;
        if (referencesThreadRef.current !== reqThread) return;
        showModelMsg(`已跳过 ${skipped.length} 个：${skipped.slice(0, 3).join("、")}${skipped.length > 3 ? " 等" : ""}`, { durationMs: 3600 });
      }, count ? 1400 : 0);
    }
  };

  // 图片选择/拖入串行执行：压缩是异步的，串行才能保证“已有 8 张”判断准确。
  const handleFiles = (list) => {
    const run = imageQueueRef.current.then(() => handleFilesNow(list));
    imageQueueRef.current = run.catch(() => {});
    return run;
  };

  const removeImageAt = (index) => {
    const next = (imagesRef.current || []).filter((_, itemIndex) => itemIndex !== index);
    imagesRef.current = next;
    setImages(next);
  };

  // v0.13.8：全区域拖拽——整个输入区容器（含附件栏）都接受拖入，显示高亮遮罩。
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);

  // 粘贴既可能是截图，也可能是从资源管理器复制的 Word/PPT/Excel 等文件；
  // 两类都交给 handleFiles 分流（图片压缩/去重，非图片走附件白名单与暂存）。
  // 纯文本粘贴没有 file 项，保持浏览器默认行为。
  const handleClipboardPaste = (e) => {
    const files = clipboardFiles(e);
    if (!files.length) return;
    e.preventDefault();
    handleFiles(files);
  };

  const compactContext = async () => {
    if (busy || compacting) return;
    const reqThread = threadId;
    const reqId = (compactingReqIdRef.current += 1);
    setCompacting(true);
    showModelMsg("正在压缩上下文…");
    const sameThread = () => referencesThreadRef.current === reqThread;
    try {
      const result = await compactAgentContext(clientId, reqThread);
      // 2026-12-16 返工：跨会话迟到响应隔离。请求期间切走（或被新请求接管）时，
      // 不得把 A 的用量/提示写到当前会话 B；仅当前离线线程且仍是本次请求才更新状态与提示。
      if (!sameThread() || compactingReqIdRef.current !== reqId) {
        if (sameThread()) setUsageRefreshTick((t) => t + 1);
        return;
      }
      if (result?.ok === false || result?.error) {
        showModelMsg(`压缩失败：${result?.error || "未知错误"}`, { durationMs: 2800 });
        return;
      }
      // 2026-12-16 F-II-2：不得在 HTTP 返回后无条件 usage:null —— SSE context_compacted 已给出
      // estimatedTokensAfter 时那会把它再次抹成 0%（旧 bug）；缺失时用返回值补，仍缺失则标 unknown，
      // 并重拉运行时快照对齐窗口/压缩线。
      const estimated = Number(result?.estimatedTokensAfter) || 0;
      if (estimated > 0) {
        setRunState((state) => ({
          ...state,
          usage: usageFromCompactionEvent(state.usage, { estimatedTokensAfter: estimated, automatic: false }),
        }));
      }
      setUsageRefreshTick((t) => t + 1);
      const count = Number(result?.messageCount) > 0 ? `，${Number(result.messageCount)} 条` : "";
      const before = result?.tokensBefore ? `，压缩前约 ${Number(result.tokensBefore).toLocaleString()} tokens` : "";
      showModelMsg(`压缩完成${count}${before}`, { durationMs: 2800 });
    } catch (e) {
      if (!sameThread() || compactingReqIdRef.current !== reqId) return;
      showModelMsg(`压缩失败：${e.message}`, { durationMs: 2800 });
    } finally {
      // 只清理本次请求对应的 compacting；切会话/新请求已推进 reqId 时不碰新状态。
      if (compactingReqIdRef.current === reqId) setCompacting(false);
    }
  };

  const handleMemoryReject = async (id) => {
    const reason = await askText("拒绝原因（可选）", "用户拒绝该记忆建议");
    if (reason === null) return;
    try {
      const d = await rejectMemoryProposal(id, reason);
      if (d.proposal) setMessages((ms) => ms.map((m) => m.memoryProposal?.id === id ? { ...m, memoryProposal: d.proposal, text: "长期记忆建议已拒绝。" } : m));
    } catch (e) {
      setMessages((ms) => ms.map((m) => m.memoryProposal?.id === id ? { ...m, text: `记忆拒绝失败：${e.message}` } : m));
    }
  };

  const injectMapContext = () => {
    if (!mapContext?.center) return;
    const text = `当前地图视图：中心 ${mapContext.center[0]},${mapContext.center[1]}，缩放 ${mapContext.zoom}，可视范围 ${mapContext.bounds?.join(",") || "未知"}。`;
    setInjectedContext((prev) => [...prev, { text }]);
    pushSystem("已将当前地图视图加入待注入上下文。", `map_context:${mapContext.updatedAt || text}`);
  };

  // 人机协作中枢（D2）：统一结算/假设入口。开关关闭时不会渲染交互坞/卡片，因此不会被调用。
  const settleHubInteraction = useCallback(async (target, payload = {}) => {
    const id = String(target?.interactionId || "");
    if (!id || interactionBusyRef.current) return { ok: false, ignored: true };
    interactionBusyRef.current = true;
    setInteractionBusyId(id);
    try {
      const response = await fetch(`/api/interactions/${encodeURIComponent(id)}/settle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload && typeof payload === "object" ? payload : {}),
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 409) {
        // 服务端已就地结算该交互（响应带 settled 后的记录）：移除卡片 + 落一行持久回执，
        // 不再只弹一闪而过的 toast——用户需要看到「Agent 已按假设继续、回答未进入上下文」。
        setInteractions((list) => list.filter((item) => item.interactionId !== id));
        const settled = result?.interaction ? normalizeInteraction(result.interaction) : null;
        if (settled?.interactionId) {
          setInteractionReceipts((list) => [...list.filter((item) => item.interactionId !== settled.interactionId), settled].slice(-6));
        }
        notifyError("回答窗口已关闭：Agent 已按默认假设继续，本次回答没有进入上下文；如需补充请直接发送新消息");
        refreshInteractionsRef.current?.();
        return { ok: false, expired: true };
      }
      if (!response.ok) {
        notifyError(result?.error || `交互提交失败（${response.status}）`);
        return { ok: false };
      }
      setInteractions((list) => list.filter((item) => item.interactionId !== id));
      if (result?.interaction) {
        const receipt = normalizeInteraction(result.interaction);
        setInteractionReceipts((list) => [...list.filter((item) => item.interactionId !== receipt.interactionId), receipt].slice(-6));
      }
      return { ok: true, interaction: result?.interaction || null };
    } catch (error) {
      notifyError(`交互提交失败：${error?.message || "网络错误"}`);
      return { ok: false };
    } finally {
      interactionBusyRef.current = false;
      setInteractionBusyId("");
    }
  }, []);
  const assumeHubInteraction = useCallback(async (target, assumption) => {
    const id = String(target?.interactionId || "");
    const text = String(assumption || "").trim();
    if (!id || !text) return { ok: false };
    try {
      const response = await fetch(`/api/interactions/${encodeURIComponent(id)}/assume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assumption: text }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        notifyError(result?.error || "假设更新失败");
        return { ok: false };
      }
      const patchAssumption = (list) => list.map((item) => (item.interactionId === id ? { ...item, assumption: text } : item));
      setInteractions(patchAssumption);
      setInteractionReceipts(patchAssumption);
      return { ok: true };
    } catch (error) {
      notifyError(`假设更新失败：${error?.message || "网络错误"}`);
      return { ok: false };
    }
  }, []);

  // 已决交互回执只保留最近 3 条；用户可手动收起，避免 ask 回执长期占住会话流。
  const dismissInteractionReceipt = useCallback((target) => {
    const id = String(target?.interactionId || "");
    if (!id) return;
    setInteractionReceipts((list) => list.filter((item) => item.interactionId !== id));
  }, []);

  // 消息列表把这些操作作为稳定回调传入 memo 子项；否则每个 SSE 事件都会
  // 生成一组新函数，抵消长历史消息的 memo 优化。
  const handleMessageAskAnswered = useCallback((messageId, blockId, answer) => {
    patch(messageId, (msg) => ({ ...msg, blocks: (msg.blocks || []).map((block) => block.id === blockId ? { ...block, answer } : block) }));
    setBusy(true);
    setAgentPhase("继续执行");
    setRunState((state) => ({ ...state, status: "running" }));
  }, [patch, setAgentPhase]);

  // 提问超时（服务端 30 分钟窗口已过）或回答被服务端拒绝时，把卡片标记为失效：
  // 卡片不再提供输入，输入栏的待处理条也随之收起。
  const markAskExpired = useCallback((messageId, blockId) => {
    if (!messageId || !blockId) return;
    patch(messageId, (msg) => (msg.blocks || []).some((block) => block.id === blockId && block.expired)
      ? msg
      : { ...msg, blocks: (msg.blocks || []).map((block) => (block.id === blockId ? { ...block, expired: true } : block)) });
  }, [patch]);

  /**
   * 审批卡结算（2026-11-23-001）。
   *
   * 弹窗与对话流卡片共用：把 block.decision 落定成 allow / always / deny / expired，
   * 卡片随「已结算」收起，弹窗因 pendingApproval 变 null 自然消失。
   * 不发请求——请求由调用方（弹窗回调 / ApprovalBlock.decide）负责，
   * 这里只做「前端状态收口」，保证无论哪条路径结算，卡片都不会残留。
   */
  const markApprovalResolved = useCallback((messageId, blockId, decision) => {
    if (!messageId || !blockId) return;
    const next = ["allow", "always", "deny", "expired"].includes(String(decision || "")) ? String(decision) : "expired";
    patch(messageId, (msg) => (msg.blocks || []).some((block) => block.id === blockId && block.decision)
      ? msg
      : { ...msg, blocks: (msg.blocks || []).map((block) => (block.id === blockId ? { ...block, decision: next } : block)) });
  }, [patch]);

  /** 按 block.id 反查所属消息后结算（弹窗只知道 block，不知道 messageId）。 */
  const settleApprovalById = useCallback((block, decision) => {
    const blockId = String(block?.id || "");
    if (!blockId) return;
    setMessages((messages) => {
      let hit = false;
      const next = messages.map((message) => {
        const blocks = message.blocks || [];
        if (!blocks.some((item) => item?.id === blockId && !item.decision)) return message;
        hit = true;
        return { ...message, blocks: blocks.map((item) => (item?.id === blockId && !item.decision ? { ...item, decision } : item)) };
      });
      return hit ? next : messages;
    });
  }, []);

  // 本轮被中断：把仍待回答的提问卡与仍待审批的审批卡统一置为失效。
  // 服务端已经结算 ask（不会再接受回答），卡片不能继续显示成可点击状态。
  //
  // 2026-11-23-001：原实现只管 `type === "ask"`，完全不管 `approval`——而审批卡的
  // "已结算"判定是 `!block.decision`，于是 Run 结束 / agent_error / 中断三处清理都
  // 不会给 approval 补 decision，卡片永久停在「待审批」（用户：「卡片一直留在对话栏」）。
  const expireOpenInteractions = useCallback(() => {
    setMessages((messages) => messages.map((message) => {
      const blocks = message.blocks || [];
      const hasAsk = blocks.some((block) => block?.type === "ask" && !block.answer && !block.expired);
      const hasApproval = blocks.some((block) => block?.type === "approval" && !block.decision);
      if (!hasAsk && !hasApproval) return message;
      return {
        ...message,
        blocks: blocks.map((block) => {
          if (block?.type === "ask" && !block.answer && !block.expired) return { ...block, expired: true, cancelled: true };
          // 审批用 decision="expired" 表达「本轮已结束/未获批准」，与 allow/deny/always 区分。
          if (block?.type === "approval" && !block.decision) return { ...block, decision: "expired" };
          return block;
        }),
      };
    }));
  }, []);

  // 兼容旧名（多处调用点）：语义扩展后仍走同一实现。
  const expireOpenAsks = expireOpenInteractions;

  const resendRef = useRef(null);
  resendRef.current = send;
  const handleMessageResend = useCallback((text) => resendRef.current?.(text), []);

  // v0.12.6：编辑用户消息——回填输入框、附件/引用与图片，记录分支点；下次发送前先切 leaf 再重发。
  const handleEditMessage = useCallback((message) => {
    if (busy || compacting || frozen || !message?.entryId || !message?.parentId) return;
    updateInput(message.text || "");
    // 历史图片是 dataURL；恢复成 composer 需要的 {mediaType, data, dataUrl, name} 形状。
    const restoredImages = (message.images || []).map((src, index) => {
      const match = /^data:([^;,]+);base64,(.+)$/.exec(String(src || ""));
      return match ? { mediaType: match[1], data: match[2], dataUrl: src, name: `历史图片${index + 1}` } : null;
    }).filter(Boolean);
    setImages(restoredImages);
    // 附件数据不进入 Pi 上下文，但文件名仍在原消息文本中；把名称恢复为文件引用，避免编辑时丢上下文。
    const attachmentNames = [...String(message.text || "").matchAll(/\[已上传附件:\s*([^\]]+)\]/g)]
      .flatMap((match) => match[1].replace(/[，,]\s*文件已保存到工作区[\s\S]*$/, "").split(/[,，]/).map((name) => name.trim()))
      .filter(Boolean);
    const restoredReferences = [...(message.references || []), ...attachmentNames.map((name) => ({
      id: referenceId("file", name), kind: "file", target: name, source: `@${name}`,
    }))].filter((ref, index, list) => list.findIndex((item) => item.id === ref.id) === index);
    setReferences(restoredReferences);
    setAttachments([]);
    setPendingBranch({ entryId: message.parentId, messageId: message.entryId, mode: "edit" });
    window.requestAnimationFrame(() => textareaRef.current?.focus?.());
  }, [busy, compacting, frozen, updateInput]);
  // v0.12.8：从末轮用户消息重新生成；旧回答作为兄弟分支保留，可切换回看。
  const handleRegenerateMessage = useCallback((message) => {
    if (busy || compacting || frozen || !message) return;
    const index = messages.findIndex((item) => item.id === message.id);
    const history = index >= 0 ? messages.slice(0, index) : messages;
    const lastUser = [...history].reverse().find((item) => item.role === "user" && item.entryId && String(item.text || "").trim());
    if (!lastUser) {
      showModelMsg("重新生成需要先有一条已保存的用户消息。", { durationMs: 3200 });
      return;
    }
    // 第一条用户消息没有父节点：直接重发，不做分支（服务端会追加为新回答）。
    const branch = lastUser.parentId ? { entryId: lastUser.parentId, messageId: lastUser.entryId, mode: "regenerate" } : null;
    pendingBranchRef.current = branch;
    setPendingBranch(branch);
    if (!branch) {
      const userIndex = messages.findIndex((item) => item.id === lastUser.id);
      if (userIndex >= 0) setMessages((previous) => previous.slice(0, userIndex));
    }
    void resendRef.current?.(lastUser.text, { force: true });
  }, [busy, compacting, frozen, messages]);
  // v0.12.7：从助手消息 fork 独立会话；live 运行中不可分叉。
  const handleForkMessage = useCallback(async (message) => {
    if (busy || frozen || !message?.entryId) return;
    if (!sessionId || typeof onForkSession !== "function") {
      showModelMsg("分叉需要已保存的会话。", { durationMs: 3200 });
      return;
    }
    try {
      await onForkSession(sessionId, `分支 · ${String(message.text || "消息").slice(0, 20)}`, { sourceMessageId: message.entryId });
    } catch (error) {
      showModelMsg("分叉失败：" + (error?.message || "未知错误"), { durationMs: 3600 });
    }
  }, [busy, frozen, sessionId, onForkSession]);
  // v0.12.8：切换回答版本——服务端把 leaf 指向目标分支并落盘，随后重读历史。
  const [versionSwitching, setVersionSwitching] = useState(false);
  const handleSwitchVersion = useCallback(async (leafId) => {
    if (!leafId || busy || versionSwitching) return;
    const reqThread = threadId;
    setVersionSwitching(true);
    try {
      await branchAgentSession(clientId, threadId, leafId, { summarize: false });
      if (referencesThreadRef.current !== reqThread) return;
      // 2026-12-16 F-II：切回旧版本分支后上下文已变，旧用量不得沿用；清为 unknown 并重拉快照。
      setRunState((state) => ({
        ...state,
        usage: { usageState: USAGE_STATE.UNKNOWN, contextTokens: null, context: null, contextSource: "unknown" },
      }));
      setUsageRefreshTick((t) => t + 1);
      await onReloadHistory?.();
    } catch (error) {
      if (referencesThreadRef.current !== reqThread) return;
      showModelMsg("切换版本失败：" + (error?.message || "未知错误"), { durationMs: 3600 });
    } finally {
      if (referencesThreadRef.current === reqThread) setVersionSwitching(false);
    }
  }, [busy, clientId, threadId, onReloadHistory, versionSwitching]);


  // 滚动：用户向上滑动查看历史时暂停自动滚动；在底部才自动滚到最新
  const scrollTimerRef = useRef(null);
  // v3：跟尾在 layout effect 里同帧写入（2026-12-11），不再排到下一帧 rAF。
  const scrollIntentRef = useRef(null);
  if (transcriptV3 && !scrollIntentRef.current) {
    scrollIntentRef.current = createScrollIntent({ threshold: FOLLOW_THRESHOLD_GRAY });
  }
  // 跟底修复（2026-11-20）：折叠补偿等程序滚动期间冻结跟随意图判定，
  // 防止动画中段的瞬时几何把 intent 翻成"阅读"又翻回来（视口抖动）。
  // 桥接走 window CustomEvent（与 oaw:force-reconcile / oaw:force-reconnect 同模式），
  // RunFoldBar 不必层层透传 intent 实例。
  useEffect(() => {
    if (!transcriptV3) return undefined;
    const onIntentLock = (event) => {
      const intent = scrollIntentRef.current;
      if (!intent) return;
      if (event.detail?.lock) intent.lock();
      else intent.unlock();
    };
    window.addEventListener("oaw:scroll-intent-lock", onIntentLock);
    return () => window.removeEventListener("oaw:scroll-intent-lock", onIntentLock);
  }, [transcriptV3]);
  // 跟底修复（2026-11-20）：展开/收起行明细（思考、命令行等 tl-detail grid-rows 过渡）
  // 会改变行高，把贴底的视口顶离底部。若跟尾意图仍为真，在过渡期间持续重挂底部
  // （约 300ms，覆盖 --dur-base 过渡）；期间用户上滚（意图翻转为阅读）则立即停手。
  useEffect(() => {
    if (!transcriptV3) return undefined;
    let raf = 0;
    const onFollowRepin = () => {
      const intent = scrollIntentRef.current;
      const el = bodyRef.current;
      if (!intent?.isFollowing?.() || !el) return;
      cancelAnimationFrame(raf);
      const startAt = performance.now();
      const tick = () => {
        if (!intent.isFollowing?.()) return; // 用户上滚 → 停止重挂
        // 2026-12-11：重挂跟底也是程序化滚动，必须瞬时落位并同步 pinned 目标；
        // 否则 smooth 会把 300ms 重挂拖成未完成的动画，下一次滚动事件又误判为阅读。
        lastPinTopRef.current = el.scrollHeight - el.clientHeight;
        scrollToInstant(el, el.scrollHeight);
        if (performance.now() - startAt < 300) raf = requestAnimationFrame(tick);
      };
      tick();
    };
    window.addEventListener("oaw:follow-repin", onFollowRepin);
    return () => {
      window.removeEventListener("oaw:follow-repin", onFollowRepin);
      cancelAnimationFrame(raf);
    };
  }, [transcriptV3]);
  const textareaRef = useRef(null);
  // 2026-11-29 P0（切片 B）：浏览器 Agent 操作结束后，若用户空闲则把焦点还给输入框。
  // 守卫：用户正在输入/选中文本/打开浮层时不抢焦点。
  useEffect(() => {
    const onFocusComposer = () => {
      const active = document.activeElement;
      const tag = String(active?.tagName || "").toLowerCase();
      if (["input", "textarea", "select"].includes(tag) || active?.isContentEditable === true) return;
      const selected = String(window.getSelection?.()?.toString?.() || "").trim();
      if (selected) return;
      if (document.querySelector(".pending-modal-mask, .fb-confirm-mask, .composer-panel, .mention-menu")) return;
      window.requestAnimationFrame(() => textareaRef.current?.focus?.({ preventScroll: true }));
    };
    window.addEventListener("oaw:focus-composer", onFocusComposer);
    return () => window.removeEventListener("oaw:focus-composer", onFocusComposer);
  }, []);
  // 按会话记录阅读位置：切回同一会话时恢复到上次停留处（只在用户主动滚离底部时记录，
  // 停在底部的会话下次仍跟到底部）。
  const scrollPositionsRef = useRef(new Map());
  const pendingScrollRestoreRef = useRef(null);
  const updateScrollFollowState = () => {
    const el = bodyRef.current;
    if (!el) return;
    // 2026-11-20 跟底修复：v3 跟随意图改由滚动意图状态机表达（手势中断/滚回恢复/
    // lock 冻结，阈值 40px 灰度）；followLatestRef 仅作镜像（既有写点与源码断言依赖）。
    // flag 关时 scrollIntentRef 为 null，保持基线 80px 判断不变。
    const intent = transcriptV3 ? scrollIntentRef.current : null;
    // 贴住最近一次程序跟底目标时直接保持跟尾：滚动事件是程序触发的，不是用户上滚；
    // 流式内容增高不应把意图翻成阅读。用户一旦上滚离开该目标，下面再走正常 onScroll。
    const pinned = followLatestRef.current && lastPinTopRef.current >= 0
      && el.scrollTop >= lastPinTopRef.current - 2;
    if (pinned) intent?.toBottom();
    const atBottom = pinned
      ? true
      : intent
        ? intent.onScroll({ scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight })
        : el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    followLatestRef.current = atBottom;
    if (atBottom) scrollPositionsRef.current.delete(threadId);
    else scrollPositionsRef.current.set(threadId, el.scrollTop);
    setShowScrollToBottom(!atBottom && el.scrollHeight > el.clientHeight + 80);
    if (atBottom) setUnreadBelow(0);
  };
  const scrollToLatest = () => {
    const el = bodyRef.current;
    if (!el) return;
    scrollIntentRef.current?.toBottom(); // 跟底修复：回到底部 = 重建跟尾意图
    followLatestRef.current = true;
    lastPinTopRef.current = el.scrollHeight - el.clientHeight;
    setShowScrollToBottom(false);
    setUnreadBelow(0);
    // 运行中内容还在持续增高：平滑滚动会被下一帧的新内容反复打断（观感就是"还在跳"），
    // 此时直接瞬时到底；空闲时仍保留动效（DESIGN 的动效基线）。
    if (runInProgressRef.current || busy) scrollToInstant(el, el.scrollHeight);
    else el.scrollTo({ top: el.scrollHeight, behavior: motionScrollBehavior() });
  };
  // v0.13.8 未读累计：以"最后一条助手消息 id"为准——只有尾部新到达的回复才计数，
  // 历史分页向头部插入旧消息、切会话重放都不会误增；离开底部期间到达才累计。
  useEffect(() => {
    const lastAssistant = [...messages].reverse().find((message) => message?.role === "assistant") || null;
    const lastId = lastAssistant?.id || null;
    const previousId = assistantSeenCountRef.current;
    assistantSeenCountRef.current = lastId;
    if (lastId && previousId && lastId !== previousId && !followLatestRef.current) {
      setUnreadBelow((count) => Math.min(999, count + 1));
    }
  }, [messages]);
  // v3 同帧贴底（2026-12-11，修复“文字先长高、视口晚一帧”的一行空隙）：
  // layout effect 在 DOM 提交后、浏览器绘制前写 scrollTop；rAF 版本会晚到下一帧，
  // 流式每帧都长一行时就会稳定落后一行，观感即“脱节”。
  // 阅读位置恢复的 layout effect 在本 effect 之前执行，会把 followLatestRef 置 false，
  // 因此恢复阅读位置/加载历史时不会被这里抢回底部。
  useLayoutEffect(() => {
    if (!transcriptV3 || !followLatestRef.current) return;
    const el = bodyRef.current;
    if (!el) return;
    const target = el.scrollHeight - el.clientHeight;
    lastPinTopRef.current = target;
    scrollToInstant(el, target);
  }, [messages, transcriptV3]);
  useEffect(() => {
    // 2026-11-07：跟底滚动不能被"高频 token"饿死。
    // 旧实现每次 messages 变化都 clearTimeout + 重新 60ms，流式打字每 ~16ms 就改一次
    // messages → 定时器永远等不到触发 → 表现为"有时跟、有时不跟"。
    // 改为：已有排队就复用，不再重置；定时器自己触发一次后清位。
    if (!followLatestRef.current) return;
    // v3 已由上面的 layout effect 同帧贴底；这里只保留基线（flag 关）的定时器路径。
    if (transcriptV3) return;
    if (scrollTimerRef.current) return;
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null;
      const el = bodyRef.current;
      if (!el || !followLatestRef.current) return;
      // 用用户滚动时记录的跟随意图，而不是在流式内容增高后重新判断距离。
      // 否则回复变长就会让滚动距离超过阈值，后续 token 留在视口外。
      // 2026-11-15-003：必须瞬时定位——CSS 的 scroll-behavior: smooth 会把
      // `behavior: "auto"` 也变成动画，60ms 一次的新跟随会不断打断上一次动画（"一直在跳"）。
      lastPinTopRef.current = el.scrollHeight - el.clientHeight;
      scrollToInstant(el, el.scrollHeight);
    }, 60);
  }, [messages, transcriptV3]);
  // 卸载时清掉排队中的跟底定时器（effect 本身不再每次清理，见上）。
  useEffect(() => () => {
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = null;
  }, []);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const maxHeight = 190;
    textarea.style.height = "0px";
    const nextHeight = Math.min(maxHeight, Math.max(54, textarea.scrollHeight));
    textarea.style.height = `${nextHeight}px`;
    textarea.style.overflowY = textarea.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [input]);

  const hint = currentDoc || "未打开文件";
  const emptyExample = EMPTY_EXAMPLES[normalizeUiMode(editMode)] || EMPTY_EXAMPLES.chat;
  // 目标上下文标签：只显示会随本轮发送的范围信息，且明确“引用≠授权写入”。
  const targetContextFile = contextFileDismissed ? "" : (currentDoc || "");
  // 2026-12-07-008：当前预览从独立一行并入目标 meta 行，没有内容时整行不渲染。
  const showPreviewChip = Boolean(focusedPreview && !previewChipHidden && (focusedPreview.path || focusedPreview.title));
  // 2026-12-20：当前预览就是「当前打开文件」时只保留文件 chip，不再重复渲染「当前预览：…」。
  const previewIsContextFile = Boolean(focusedPreview && focusedPreviewMatchesFile(focusedPreview, currentDoc));
  const showPreviewMetaChip = showPreviewChip && !previewIsContextFile;
  // 2026-11-11-005：图片 / 附件 / 引用统一为卡内只读 token（图标 + 短名 + ×，完整信息走 title）。
  // 引用不再在界面上展示完整路径；路径交给 title 与发送时的结构化 references。
  const composerTokens = useMemo(() => {
    const list = [];
    images.forEach((img, index) => {
      const bytes = Number(img.compressedBytes) || Number(img.originalBytes) || 0;
      list.push({
        key: `image:${img.dedupeKey || index}`,
        kind: "image",
        icon: "image",
        label: img.name || `图片 ${index + 1}`,
        meta: bytes ? formatBytes(bytes) : "",
        thumb: img.dataUrl,
        title: `${img.name || "图片"}${img.originalBytes ? ` · ${formatBytes(img.originalBytes)}` : ""}${img.compressedBytes && img.originalBytes && img.compressedBytes < img.originalBytes ? ` → ${formatBytes(img.compressedBytes)}（已压缩）` : ""}`,
        onRemove: () => removeImageAt(index),
      });
    });
    attachments.forEach((att, index) => {
      const mediaHint = att.mediaKind === "video" ? "（视频附件，不自动播放）" : att.mediaKind === "audio" ? "（音频附件）" : "";
      list.push({
        key: `attachment:${index}:${att.name || ""}`,
        kind: "file",
        icon: att.mediaKind === "video" ? "play" : att.mediaKind === "audio" ? "audio" : "file",
        label: att.name || `附件 ${index + 1}`,
        meta: att.size ? formatBytes(att.size) : "",
        title: `${att.name || "附件"}${att.size ? ` · ${formatBytes(att.size)}` : ""}${mediaHint}`,
        onRemove: () => setAttachments((prev) => prev.filter((_, itemIndex) => itemIndex !== index)),
      });
    });
    references.forEach((ref) => {
      const meta = REFERENCE_KIND_META[ref.kind] || REFERENCE_KIND_META.file;
      const label = referenceChipLabel(ref) || pathBaseName(ref.target || "") || ref.target || "引用";
      list.push({
        key: `reference:${ref.id}`,
        kind: "reference",
        icon: meta.icon || "file",
        label,
        title: `${meta.label || "引用"}：${ref.target || label}（仅作为参考上下文，不等于授权写入）`,
        onClick: ref.kind === "file" && onOpenFile ? () => onOpenFile(ref.metadata?.relativePath || ref.target) : undefined,
        onRemove: () => removeUnifiedReference(ref),
      });
    });
    // 元素拾取上下文：短标签 + ×，完整定位信息（文件/选择器/锚点/HTML 片段）走 title。
    elementContexts.forEach((item) => {
      list.push({
        key: item.id,
        kind: "reference", // 复用引用 chip 的强调样式，不新增样式类
        icon: "cursor",
        label: item.label,
        title: item.body,
        onRemove: () => setElementContexts((prev) => prev.filter((entry) => entry.id !== item.id)),
      });
    });
    return list;
  }, [images, attachments, references, elementContexts, onOpenFile, removeImageAt, removeUnifiedReference]);
  // 待审批卡片：审批是阻塞动作，运行态需要能一键定位到同一张卡片，
  // 不能只在对话流深处静静躺着。
  const pendingApproval = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const blocks = messages[index]?.blocks;
      if (!Array.isArray(blocks)) continue;
      const found = blocks.find((block) => block?.type === "approval" && !block.decision);
      if (found) return found;
    }
    return null;
  }, [messages]);
  // 输入栏常驻入口：折叠过程收起时也要能直接处理待审批/待回答（计划 B01）。
  // 已超时的提问不再进入待处理条：服务端已按假设继续，此时提交必然返回 no pending question。
  const pendingAsk = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const blocks = messages[index]?.blocks;
      if (!Array.isArray(blocks)) continue;
      const found = blocks.find((block) => block?.type === "ask" && !block.answer && !block.expired);
      if (found) return { ...found, messageId: messages[index].id };
    }
    return null;
  }, [messages]);
  // 2026-11-23-001：待审批卡片同样需要带上 messageId，弹窗结算时要按消息定位并收起。
  const pendingApprovalRef = useMemo(() => {
    if (!pendingApproval) return null;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const blocks = messages[index]?.blocks;
      if (!Array.isArray(blocks)) continue;
      if (blocks.some((block) => block?.id === pendingApproval.id)) {
        return { ...pendingApproval, messageId: messages[index].id };
      }
    }
    return pendingApproval;
  }, [messages, pendingApproval]);
  // 提问时间窗口（服务端 ASK_TIMEOUT_MS）：到点把卡片标记为已超时，不再等用户去撞 404。
  useEffect(() => {
    if (!pendingAsk?.expiresAt) return undefined;
    const remain = Number(pendingAsk.expiresAt) - Date.now();
    if (remain <= 0) {
      markAskExpired(pendingAsk.messageId, pendingAsk.id);
      return undefined;
    }
    const timer = setTimeout(() => markAskExpired(pendingAsk.messageId, pendingAsk.id), remain + 50);
    return () => clearTimeout(timer);
  }, [pendingAsk, markAskExpired]);
  const locateApproval = useCallback(() => {
    const container = bodyRef.current;
    if (!container) return;
    const pending = container.querySelector(".approval-block:not(.resolved)");
    if (!pending) return;
    pending.scrollIntoView({ behavior: motionScrollBehavior(), block: "center" });
    requestAnimationFrame(() => pending.querySelector(".approval-allow")?.focus?.());
  }, []);
  const locateAsk = useCallback(() => {
    const container = bodyRef.current;
    if (!container) return;
    const pending = container.querySelector(".ask-block:not(.answered)");
    if (!pending) return;
    pending.scrollIntoView({ behavior: motionScrollBehavior(), block: "center" });
    requestAnimationFrame(() => pending.querySelector(".ask-input")?.focus?.());
  }, []);
  // 人机协作中枢：优先滚到消息流内的交互卡片；卡片尚未渲染时聚焦交互坞内对应条目。
  const locateHubInteraction = useCallback((target) => {
    const id = String(target?.interactionId || "");
    if (!id) return;
    const container = bodyRef.current;
    const card = container
      ? Array.from(container.querySelectorAll("[data-interaction-id]")).find((node) => node.getAttribute("data-interaction-id") === id)
      : null;
    if (card) {
      card.scrollIntoView({ behavior: motionScrollBehavior(), block: "center" });
      requestAnimationFrame(() => card.querySelector("input, select, textarea, button")?.focus?.());
      return;
    }
    const dockItem = Array.from(document.querySelectorAll(".interaction-item")).find((node) => node.getAttribute("data-interaction-id") === id);
    dockItem?.scrollIntoView?.({ behavior: motionScrollBehavior(), block: "nearest" });
    dockItem?.focus?.();
  }, []);
  // 活动交互（消息流卡片 + 交互坞摘要共用同一份排序后的投影）。
  const interactionCards = useMemo(
    () => (interactionHub ? sortInteractions(normalizeInteractions(interactions).filter(isActiveInteraction)) : []),
    [interactionHub, interactions],
  );
  const interactionReceiptViews = useMemo(
    () => (interactionHub ? interactionReceipts.slice(-3) : []),
    [interactionHub, interactionReceipts],
  );
  // 2026-11-24-005：弹窗与消息流只由一方展示同一待处理交互，避免两份独立题号/草稿。
  // hub 开启时待答项从 interactions 列表来（ask_user 事件不再插旧 ask 块）。
  const pendingModalInteraction = useMemo(
    () => (interactionHub ? (interactionCards[0] || null) : null),
    [interactionHub, interactionCards],
  );
  const pendingModalInteractionId = String(pendingModalInteraction?.interactionId || "");
  // 新审批到达时只在用户本来就跟在底部时自动定位，避免把正在回看历史的用户拽走。
  const locatedApprovalRef = useRef("");
  useEffect(() => {
    const id = String(pendingApproval?.id || "");
    if (!id || id === locatedApprovalRef.current) return;
    locatedApprovalRef.current = id;
    if (followLatestRef.current) requestAnimationFrame(() => locateApproval());
  }, [pendingApproval, locateApproval]);
  // 任务圆环同时投影 todo 与团队任务：/team 建的任务此前只进 TeamPanel，圆环看不到。
  const taskOrbItems = useMemo(() => {
    const teamTasks = (teamSnapshot?.tasks || []).map((task, index) => {
      const status = String(task.status || "pending");
      const statusNote = status === "pending"
        ? "待认领"
        : status === "review"
          ? "待验收"
          : (status === "claimed" || status === "running")
            ? "进行中"
            : status === "failed"
              ? "失败"
              : status === "cancelled"
                ? "已取消"
                : "";
      const note = [task.ownerName ? `负责人 ${task.ownerName}` : "", statusNote].filter(Boolean).join(" · ");
      return {
        id: `team:${task.id || index}`,
        title: task.title || task.name || "团队任务",
        status,
        done: status === "done",
        terminal: ["done", "failed", "cancelled"].includes(status),
        note,
      };
    });
    return [...todoItems, ...teamTasks];
  }, [todoItems, teamSnapshot]);
  // 输入区子 Agent 状态条（方案 2026-12-15-005）：只看最后一条助手消息里的子代理 blocks；
  // 数据提取在纯函数里（可单测），这里只跟随消息更新。
  const subagentStripItems = useMemo(() => collectSubagentStripItems(messages), [messages]);
  // 运行态只讲“当前关键步骤 + 下一步”，详细事件留给可展开轨迹。
  const nextStepText = useMemo(() => {
    if (pendingApproval) return `等待你批准「${pendingApproval.tool || "工具"}」，批准后继续`;
    if (runState.status === "waiting_user") return "等待你的回答后继续";
    const nextTodo = taskOrbItems.find((item) => !(item.done || item.terminal || ["completed", "skipped", "done", "failed", "cancelled"].includes(item.status)));
    const label = String(nextTodo?.title || nextTodo?.name || "").trim();
    return label ? `下一步：${label}` : "";
  }, [pendingApproval, runState.status, taskOrbItems]);
  const hasDraft = Boolean(input.trim() || images.length || attachments.length || references.length);
  // 2026-12-07-008：投递方式文案与图标统一从 BUSY_DELIVERY_MODES 取，工具条控件与发送按钮不再各写一份。
  const busyMeta = busyDeliveryMeta(busyInputMode);
  const planExecuteBlocked = busy || Boolean(forcedMode && normalizeUiMode(forcedMode) !== "agent");
  const visibleStart = Math.max(0, messages.length - messageWindowSize);
  const visibleMessages = useMemo(
    () => associateRunMessages(messages.slice(visibleStart)),
    [messages, visibleStart],
  );
  // v0.12.5：先展开本地窗口，本地没有隐藏消息时再按游标向服务端续拉一页。
  const handleLoadOlder = useCallback(async () => {
    if (olderHistory.loading) return;
    const captureAnchor = () => {
      const el = bodyRef.current;
      if (el) scrollAnchorRef.current = { height: el.scrollHeight, top: el.scrollTop };
    };
    if (visibleStart > 0) {
      captureAnchor();
      setMessageWindowSize((size) => size + MESSAGE_PAGE_SIZE);
      return;
    }
    if (!historyWindow?.hasMore) {
      // 本地没有隐藏消息、服务端也没有更多：给出明确结论，而不是点了没反应。
      setOlderHistory({ loading: false, exhausted: true, status: "没有更早的历史了" });
      return;
    }
    if (typeof onLoadOlderHistory !== "function") {
      setOlderHistory({ loading: false, exhausted: false, status: "当前视图不支持加载更早历史" });
      return;
    }
    setOlderHistory((state) => ({ ...state, loading: true, status: "" }));
    captureAnchor();
    // 标记本次 historyMessages 变化来自分页追加（见 hydration effect）。
    historyAppendPendingRef.current = true;
    try {
      const result = await onLoadOlderHistory();
      const older = Array.isArray(result?.messages) ? result.messages : [];
      if (older.length) {
        setMessages((previous) => [...older, ...previous]);
        setMessageWindowSize((size) => size + older.length);
      }
      const total = Number(result?.total || 0);
      const loaded = Number(result?.loadedCount || 0);
      const exhausted = !result?.hasMore;
      // 三态可见反馈：加载成功（含条数）、已到最早、失败可重试。
      const status = exhausted
        ? `已到最早${loaded ? `（共 ${loaded} 条）` : ""}`
        : (loaded ? `已加载 ${loaded}${total ? ` / ${total}` : ""} 条` : "");
      setOlderHistory({ loading: false, exhausted, status });
    } catch (error) {
      setOlderHistory({ loading: false, exhausted: false, status: "" });
      showModelMsg("加载更早历史失败：" + (error?.message || "未知错误") + "（可再次点击重试）", { durationMs: 6000 });
    }
  }, [olderHistory.loading, visibleStart, historyWindow?.hasMore, onLoadOlderHistory]);
  const hiddenMessageCount = visibleStart;
  const runSummaryById = new Map(visibleMessages
    .filter((message) => message?.role === "system" && message.summary && message.runId)
    .map((message) => [message.runId, message]));
  const assistantRunIds = new Set(visibleMessages
    .filter((message) => message?.role === "assistant" && message.runId)
    .map((message) => message.runId));
  // 2026-12-15-006 阶段 1：最新 Run 的改动/产物计数（供右上角工作区与进度浮层展示）。
  const latestRunProgress = useMemo(() => {
    const summaryMessages = visibleMessages.filter((message) => message?.role === "system" && message.summary && message.runId);
    const latestSummary = summaryMessages[summaryMessages.length - 1] || null;
    const activeRunId = String(runState.runId || "");
    // 审查 P1-5：活跃 Run 已有新 runId 但尚未生成该轮 summary 时返回 0，不得回落到上一轮 summary 造成串轮。
    if (activeRunId && !runSummaryById.has(activeRunId)) return { changedCount: 0, artifactCount: 0 };
    const runId = activeRunId || latestSummary?.runId || "";
    const summary = (runId && runSummaryById.get(runId)) || latestSummary || null;
    const view = summary ? projectRunView(summary, Array.isArray(summary.events) ? summary.events : []) : null;
    const changes = Array.isArray(view?.changes) ? view.changes.filter((change) => change?.role !== "internal" && change?.relativePath) : [];
    const artifactSource = Array.isArray(summary?.artifacts) ? summary.artifacts : (Array.isArray(runState.artifacts) ? runState.artifacts : []);
    // 审查 P1-5：与工作产物面板对齐，排除 run-window/unattributed 疑似变更，不计入本轮产物数。
    const artifactCount = artifactSource.filter((artifact) => artifact && artifact.status !== "deleted"
      && artifact.source !== "run-window" && artifact.source !== "unattributed").length;
    return { changedCount: changes.length, artifactCount };
  }, [visibleMessages, runState.runId, runState.artifacts]);
  // 上报右上角工作区浮层：todo/team 进度 + 本轮改动/产物计数；切会话清空 todo 时自然上报空态。
  useEffect(() => {
    onTaskProgressChange?.({
      items: taskOrbItems,
      running: Boolean(busy),
      progress: runState.todoProgress || null,
      changedCount: latestRunProgress.changedCount,
      artifactCount: latestRunProgress.artifactCount,
    });
  }, [onTaskProgressChange, taskOrbItems, busy, runState.todoProgress, latestRunProgress.changedCount, latestRunProgress.artifactCount]);
  // 恢复链孤儿卡：summary 的 runId 与同窗 assistant 的 runId 不同（恢复前后的两个 run），
  // 气泡会被重复展示；时间窗重叠且折叠条已覆盖时不再渲染旧气泡（计划 2026-11-03-001 P0-1）。
  const overlappingLegacySummaryRunIds = hiddenLegacySummaryRuns(visibleMessages);
  // F-I-3：同一 runId 只允许在相邻真实用户提问之间成组；遇到真实用户消息立即切段，
  // 防止缺 runId 的恢复/孤儿过程卡把后续轮的助手回复聚合到首条位置。内部 harness 提醒不是边界。
  const runActivityGroups = [];
  const activeRunGroupByRunId = new Map();
  visibleMessages.forEach((message, index) => {
    if (message?.role === "user" && !message.internalProcess && !isInternalHarnessMessage(message)) {
      activeRunGroupByRunId.clear();
      return;
    }
    if (!message?.runId || (message.role !== "assistant" && !message.internalProcess)) return;
    let group = activeRunGroupByRunId.get(message.runId);
    if (!group) {
      group = { runId: message.runId, items: [], firstIndex: index };
      activeRunGroupByRunId.set(message.runId, group);
      runActivityGroups.push(group);
    }
    group.items.push({ message, index });
  });
  const runActivityGroupByMessageId = new Map();
  for (const group of runActivityGroups) {
    for (const { message } of group.items) runActivityGroupByMessageId.set(message.id, group);
  }
  const executionAnchorId = streamingMsgIdRef.current
    || lastAssistantIdRef.current
    || [...visibleMessages].reverse().find((message) => message?.role === "assistant")?.id
    || "";
  // 实时事件属于当前消息流，不做固定在对话上方的第二条状态栏；终态轨迹由 RunSummary 收纳。
  const showExecutionFlow = busy && (executionEvents.length > 0 || runInProgressRef.current);
  // 历史持久化（2026-12-08 方案 A）：首屏 listRuns(fields=summary) 不带 events，
  // 切回已结束会话时逐轮结构会退化。这里对可见窗口内最近 3 个已完成 Run 懒加载事件，
  // 写入 Run事件缓存；Message 直接按 runId 读取，切会话命中缓存不再请求。
  const [, setRunEventsVersion] = useState(0);
  // 统一的 Run 事件加载入口：懒加载效果与「展开老轮」都走这里，缓存/去重由模块负责。
  const fetchRunEvents = useCallback((runId) => (
    loadRunEvents(String(runId || ""), async (id) => {
      const result = await getRun(id);
      const run = result?.run || null;
      // 2026-12-10（审计 SSE-P1-6）：运行中的 Run 只由实时流负责，
      // 中途事件不写缓存冒充终态；加载失败返回 null，由缓存层拒绝缓存。
      if (!run || LIVE_RUN_STATUSES.has(String(run.status || ""))) return null;
      return run;
    })
  ), []);
  const requestRunEvents = useCallback((runId) => {
    const id = String(runId || "");
    if (!id) return Promise.reject(new Error("empty run id"));
    const cached = peekRunEvents(id);
    if (cached) return Promise.resolve(cached);
    return fetchRunEvents(id).then((events) => {
      // 失败（null）向上抛，RunFoldBar 据此允许再次展开重试。
      if (!Array.isArray(events)) throw new Error("run events unavailable");
      setRunEventsVersion((version) => version + 1);
      return events;
    });
  }, [fetchRunEvents]);
  const runEventCandidates = useMemo(() => {
    const ids = [];
    const currentRunId = String(runState.runId || "");
    for (const message of visibleMessages) {
      if (message?.role !== "assistant" || !message.runId) continue;
      const runId = String(message.runId);
      const summary = runSummaryById.get(runId);
      // 运行中的 Run 由实时执行流/恢复探针负责，不能把中途事件缓存成终态。
      const currentLive = Boolean(currentRunId && runId === currentRunId)
        && LIVE_RUN_STATUSES.has(String(runState.status || ""));
      if (currentLive || LIVE_RUN_STATUSES.has(String(summary?.runStatus || ""))) continue;
      if (Array.isArray(summary?.events) && summary.events.length) continue;
      ids.push(runId);
    }
    return [...new Set(ids)].slice(-3);
  }, [visibleMessages, runSummaryById, runState.runId, runState.status]);
  const runEventCandidateKey = runEventCandidates.join("|");
  useEffect(() => {
    let cancelled = false;
    let cachedHit = false;
    for (const runId of runEventCandidates) {
      if (peekRunEvents(runId)) { cachedHit = true; continue; }
      void fetchRunEvents(runId).then((events) => {
        if (!cancelled && Array.isArray(events)) setRunEventsVersion((version) => version + 1);
      });
    }
    // 缓存命中时也补一次渲染：上一次加载可能在候选切换的 cleanup 后才完成，
    // 本次 render 读到的还是 null；bump 一次让 Message 重新 peek 缓存。
    if (cachedHit) setRunEventsVersion((version) => version + 1);
    return () => { cancelled = true; };
    // 候选集合用字符串 key 稳定依赖，避免 visibleMessages 每次重建触发重复请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runEventCandidateKey, threadId]);

  return (
    <ErrorBoundary>
      <div className={`chat${embedded ? " chat-embedded" : ""}${compact ? " chat-compact" : ""}`}>
        {/* 会话历史抽屉（对话栏一侧，可折叠隐藏） */}
        <div className={`chat-hist ${histOpen ? "open" : ""}`}>
          <div
            className="chat-hist-head"
            role="button"
            tabIndex={0}
            aria-expanded={histOpen}
            onClick={() => setHistOpen((v) => !v)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              setHistOpen((v) => !v);
            }}
          >
            <span className="chat-hist-chevron"><Icon name={histOpen ? "chevronDown" : "chevronRight"} size={12} /></span>
            <Icon name="history" size={12} />
            <span className="chat-hist-title">{historyLoading ? "切换中…" : "历史"}</span>
            <span className="chat-hist-count">{sessions.length}</span>
            <button
              className="btn-xs chat-hist-refresh"
              onClick={(e) => { e.stopPropagation(); onRefreshSessions(); }}
              title="刷新会话"
            ><Icon name="refresh" size={12} /></button>
          </div>
          {histOpen && (
            <div className="chat-hist-list">
              <SessionList
                sessions={sessions}
                unreadByThread={unreadByThread}
                onSelect={async (s) => {
                  if (!onSelectSession || historyLoading) return;
                  setHistoryLoading(true);
                  try { await onSelectSession(s); setHistOpen(false); }
                  finally { setHistoryLoading(false); }
                }}
                onDelete={async (id) => { try { if (onDeleteSession) await onDeleteSession(id); else await deleteSession(id); onRefreshSessions(); } catch (e) { notifyError("删除失败: " + e.message); } }}
                onBatchDelete={onBatchDeleteSession || (async (ids) => { const result = await deleteSessions(ids); onRefreshSessions(); return result; })}
                onArchive={onArchiveSession || (async (id, archived) => { await archiveSession(id, archived); onRefreshSessions(); })}
                onBatchArchive={onBatchArchiveSession || (async (ids) => { const result = await archiveSessions(ids); onRefreshSessions(); return result; })}
                onRename={async (id, label) => { try { await renameSession(id, label); onRefreshSessions(); } catch (e) { notifyError("重命名失败: " + e.message); } }}
                onFork={onForkSession || (async (id) => { try { await forkSession(id); onRefreshSessions(); } catch (e) { notifyError("创建分支失败: " + e.message); } })}
                onPin={onPinSession}
                onFreeze={onFreezeSession}
              />
            </div>
          )}
        </div>
        <div className="chat-head">
          <span className="chat-title"><Logo size={16} /> {panelTitle}</span>
          <span className={`chat-mode-badge mode-${editMode}`} title={currentMode.title}>
            <Icon name={currentMode.icon} size={12} /> {currentMode.label}
          </span>
          {onPromoteToAgent && lastPrompt && editMode === "chat" && (
            <button
              className="btn-xs chat-promote-btn"
              onClick={() => onPromoteToAgent(lastPrompt)}
              title="保留本轮问题与引用，转到 Agent 执行"
            >转为 Agent</button>
          )}
          {project?.type && <span className="chat-project-badge" title={`项目分类：${project.type}`}>
            {project.type}
          </span>}
          <span className={`conn ${connected ? "on" : ""}`}>{connected ? "已连接" : "连接中..."}</span>
          <span className="doc-hint" title={hint}>{hint}</span>
        </div>
        {/* 阶段 4.2：地图场景常驻显示当前地图状态。
            用户要知道 Agent"看得见"当前地图，才敢说"就画这里"。
            数据来自既有 props（mapProject / mapContext），不新增状态。 */}
        {mapProject && (
          <div className="chat-map-status" title="Agent 会读到当前地图项目与视口范围">
            <Icon name="map" size={12} />
            <span className="cms-project">{mapProject}</span>
            {mapContext?.center && (
              <>
                <span className="cms-sep">·</span>
                <span className="cms-view">
                  {mapContext.regionName ? `${mapContext.regionName}附近 · ` : ""}缩放 {Math.round(Number(mapContext.zoom) || 0)}
                </span>
              </>
            )}
            <button
              type="button"
              className="cms-pin"
              onClick={injectMapContext}
              disabled={!mapContext?.center}
              title={mapContext?.center ? "将当前地图视图加入下一轮上下文" : "地图就绪后可固定当前视图"}
            >
              <Icon name="pin" size={12} /> 固定视图
            </button>
          </div>
        )}
        {/* 阶段 4.4：地图可视化是"不落盘"的临时层，Run 的 artifacts 里看不到。
            这里明确告知"临时，未保存"并给出保存入口，避免用户以为结果丢了。 */}
        {mapProject && lastMapVisual && (
          <div className="chat-map-visual" role="status">
            <div className="cmv-row">
              <Icon name="star" size={12} />
              <span className="cmv-text">
                已在地图上显示「{lastMapVisual.title}」<em>（临时，未保存）</em>
              </span>
              <button
                type="button"
                className="cmv-save"
                title={editMode === "chat" ? "保存正式图层需要切换到 Work 模式" : "保存为正式图层（Agent 会请求确认后写入项目）"}
                onClick={() => {
                  if (editMode === "chat") {
                    // 就地提示（不写 modelMsg——那在工具栏，地图紧凑模式下不显眼）
                    setMapVisualHint("保存正式图层需要切换到 Work 模式（临时可视化不会写入项目）");
                    return;
                  }
                  // Work 模式：把保存意图交给 Agent（走 map_save_analysis 与审批链路）
                  send(`把刚才的地图分析「${lastMapVisual.title}」保存为正式图层。`);
                }}
              >
                <Icon name="download" size={12} /> 保存为图层
              </button>
            </div>
            {mapVisualHint && <div className="cmv-hint" role="alert">{mapVisualHint}</div>}
          </div>
        )}
        {!compact && (editMode === "agent" || editMode === "review") && (
          <details className="agent-capability-preview" title="本轮 Agent 启动前能力预览">
            <summary><span>{editMode === "review" ? "Review" : "Work"}</span><span>能力已就绪 · 点击查看配置</span></summary>
            <div className="agent-capability-details">
              {/* v0.13.7：展示会话继承的 Agent（header agentId）；无则显示默认 */}
              <span>Agent：{sessionAgentId ? (agents.find((item) => item.id === sessionAgentId)?.name || sessionAgentId) : "未指定（默认）"}</span>
              <span>Profile：{project?.settings?.agentProfile || project?.agentProfile || "通用 Agent"}</span>
              <span>模型：{model || defaultModel || "按 Pi 配置"}</span>
              <span>Skills：{project?.settings?.skills?.length ? `${project.settings.skills.length} 项` : "按任务加载"}</span>
              <span>Office CLI：{editMode === "review" ? "读取材料/副本批注" : "自动判断"}</span>
              <span>写入：{editMode === "review" ? "确认前保护原文" : "受运行环境权限控制"}</span>
            </div>
          </details>
        )}

        <div className="chat-stream-shell">
          <div className="chat-body" data-transcript-v3={transcriptV3 ? "1" : undefined} data-task-orb={taskOrbItems.length > 0 ? "true" : undefined} ref={bodyRef} onScroll={updateScrollFollowState} onWheel={transcriptV3 ? (event) => {
            // 2026-11-20 跟底修复：仅「上滚意图」（deltaY<0）才中断跟尾——
            // 此前任意 wheel 都杀跟随，贴底向下滚/轻微误触也会被踢出，
            // 流式期间只能反复点「回到底部」。滚回 40px 阈值内由 onScroll 自动恢复。
            // （对标 DSH use-scroll-follow 手势中断语义；键盘/触摸板滚动由 onScroll 双向重算兜底。）
            const intent = scrollIntentRef.current;
            if (!intent || Number(event.deltaY || 0) >= 0) return;
            intent.interrupt();
            followLatestRef.current = false;
            const wheelEl = bodyRef.current;
            if (wheelEl && wheelEl.scrollHeight > wheelEl.clientHeight + 80) setShowScrollToBottom(true);
          } : undefined} aria-busy={historyHydrating || undefined}>
          {/* 切换历史会话且缓存未命中：渲染骨架屏，替代此前的空白等待。
              只在还没有任何消息时出现，避免覆盖正在进行的对话。 */}
          {historyHydrating && messages.length === 0 && (
            <div className="chat-history-skeleton" role="status" aria-live="polite">
              <span className="sr-only">正在载入会话历史</span>
              {[0, 1, 2, 3].map((index) => (
                <div className={`chat-history-skeleton-row ${index % 2 ? "is-assistant" : "is-user"}`} key={index}>
                  <span className="oaw-skeleton-block" style={{ width: `${[58, 76, 46, 68][index]}%` }} />
                  <span className="oaw-skeleton-block" style={{ width: `${[34, 52, 28, 40][index]}%` }} />
                </div>
              ))}
            </div>
          )}
          {messages.length === 0 && !historyHydrating && (
            <欢迎卡片
              mode={normalizeUiMode(editMode)}
              emptyExample={emptyExample}
              agents={agents}
              projectInstructions={hasProjectInstructions}
              onSend={(text) => send(text)}
            />
          )}
          {(hiddenMessageCount > 0 || (historyWindow?.hasMore && !olderHistory.exhausted)) && (
            <button
              className="chat-load-older"
              type="button"
              onClick={handleLoadOlder}
              disabled={olderHistory.loading}
              aria-busy={olderHistory.loading}
            >
              {hiddenMessageCount > 0
                ? `加载更早的 ${Math.min(MESSAGE_PAGE_SIZE, hiddenMessageCount)} 条消息（前面还有 ${hiddenMessageCount} 条）`
                : olderHistory.loading
                  ? "正在加载更早的历史…"
                  : `加载更早的 ${historyWindow?.pageSize || 50} 条历史`}
            </button>
          )}
          {/* 分页状态行：加载成功/已到最早/失败都留一句可见文案，
              避免"点了没反应"（加载失败另有 toast，但这里常驻说明当前进度）。 */}
          {olderHistory.status && (
            <div className="chat-history-status" role="status">{olderHistory.status}</div>
          )}
          {historyWindow?.hasMore && !olderHistory.status && (
            <div className="chat-history-window-note" role="status">
              历史较长，当前先加载最近 {historyWindow.end - historyWindow.start} 条以保持切换流畅；模型仍使用完整 Pi 会话上下文。
            </div>
          )}
          {(() => { let previousRoundModel = ""; const lastAssistantVisibleId = [...visibleMessages].reverse().find((message) => message?.role === "assistant")?.id || null; return visibleMessages.map((originalMessage, i) => {
            if (originalMessage?.role === "system" && originalMessage.summary && originalMessage.runId
              && (assistantRunIds.has(originalMessage.runId) || overlappingLegacySummaryRunIds.has(originalMessage.runId))) return null;
            let m = originalMessage;
            let firstIndex = i;
            const runGroup = m?.runId && (m.role === "assistant" || m.internalProcess)
              ? runActivityGroupByMessageId.get(m.id) || null
              : null;
            if (runGroup) {
              const runItems = runGroup.items;
              if (!runItems.length || runItems[0].index !== i) return null;
              firstIndex = runItems[0].index;
              const assistantMessages = runItems.filter(({ message }) => message.role === "assistant").map(({ message }) => message);
              const runSummaryForGroup = runSummaryById.get(m.runId) || null;
              // 系统轮次/收尾提醒只是 harness 指令：用它们识别 Run 边界，但不暴露原始提示词。
              // 运行中的 Run 在会话 JSONL 里会按回合落多条 assistant 消息：扁平化时
              // 必须保留消息边界（每条 assistant 消息 = 一个模型回合），刷新/切会话后
              // 轮次归属才能脱离易被裁剪的事件窗口（2026-12-08 轮次挤在一起根因）。
              const eventFinalText = [...(Array.isArray(runSummaryForGroup?.events) ? runSummaryForGroup.events : [])]
                .reverse().find((event) => event?.type === "assistant_final" && String(event?.data?.text || "").trim())?.data?.text || "";
              const latestAssistant = assistantMessages[assistantMessages.length - 1] || m;
              const authoritativeFinalText = [...assistantMessages].reverse().find((message) => String(message.authoritativeFinalText || "").trim())?.authoritativeFinalText
                || runSummaryForGroup?.finalText
                || eventFinalText;
              // 2026-12-10（审计 SSE-P0-5）：输入未变就复用上一份 m（含 blocks），
              // 让 memo 比较器能按引用命中，历史消息不随 token/进度重渲染。
              const signature = [firstIndex, runSummaryForGroup, authoritativeFinalText, ...runItems.map((item) => item.message)];
              const cachedGrouping = groupedMessageCache.get(originalMessage);
              if (cachedGrouping && sameGroupingSignature(cachedGrouping.signature, signature)) {
                m = cachedGrouping.value;
              } else {
                const blocks = [];
                let historyTurnCount = 0;
                for (const { message } of runItems) {
                  if (message.role !== "assistant") continue;
                  const messageBlocks = Array.isArray(message.blocks) ? message.blocks : [];
                  if (!messageBlocks.length) continue;
                  const firstIsBoundary = messageBlocks[0]?.type === "message_boundary";
                  const lastIsBoundary = blocks[blocks.length - 1]?.type === "message_boundary";
                  if (blocks.length && !firstIsBoundary && !lastIsBoundary) {
                    historyTurnCount += 1;
                    blocks.push({ type: "message_boundary", id: `history-boundary:${originalMessage.runId}:${historyTurnCount}` });
                  }
                  blocks.push(...messageBlocks);
                }
                m = { ...latestAssistant, runId: originalMessage.runId, blocks, authoritativeFinalText };
                groupedMessageCache.set(originalMessage, { signature, value: m });
              }
            }
            // 兜底：没有 runId/未被分组消费的提醒消息同样不渲染（例如终态后才到达的收尾提醒）。
            if (isInternalHarnessMessage(m)) return null;
            const runSummary = m?.role === "assistant" && m.runId ? runSummaryById.get(m.runId) || null : null;
            // 本轮实际使用的模型（服务端 run.model 优先，其次消息自带），用于按轮显示"由谁执行"。
            const roundModel = m?.role === "assistant" ? String(m.model || runSummary?.model || "") : "";
            // 相邻两轮的模型不同 → 中间插一条分割线，明确"从这里开始换了模型"。
            const showModelDivider = Boolean(roundModel) && Boolean(previousRoundModel) && roundModel !== previousRoundModel;
            previousRoundModel = roundModel || previousRoundModel;
            const summaryEvents = Array.isArray(runSummary?.events) ? runSummary.events : [];
            const isExecutionAnchor = m.id === executionAnchorId || Boolean(m.id && runActivityGroupByMessageId.get(executionAnchorId)?.items.some(({ message }) => message.id === m.id));
            // Run 刚结束、服务端 runSummary 还没带回 events 时，保留本轮实时事件作为回退：
            // 否则 busy 落假的瞬间轮次信息消失，已经按轮渲染的旁白/计数行会重新并成一块。
            // 只在事件 runId 与消息 runId 一致时回退（防止切会话/串轮混入别的 Run 的事件）；
            // 下一次发送会 replaceExecutionEvents 清空实时事件，且新气泡成为锚点，不会串轮。
            const messageRunId = String(m.runId || "");
            const liveEventsMatchRun = Boolean(messageRunId) && isExecutionAnchor
              && executionEvents.some((item) => String(item?.data?.runId || "") === messageRunId);
            const fallbackEvents = summaryEvents.length
              ? summaryEvents
              : (liveEventsMatchRun ? executionEvents : summaryEvents);
            const eventsForMessage = isExecutionAnchor && showExecutionFlow ? executionEvents : fallbackEvents;
            // 终态 Run（无事件）也要挂 executionFlow 以展示保留的分步清单：
            // 否则 todoItems 已由终态恢复写入，但 executionFlow=null，TodoStepList 拿不到 todos。
            const attachExecutionFlow = isExecutionAnchor && (showExecutionFlow || todoItems.length > 0) || fallbackEvents.length > 0;
            const executionFlow = attachExecutionFlow ? {
              events: eventsForMessage,
              running: isExecutionAnchor && showExecutionFlow ? busy : false,
              finishing: isExecutionAnchor && showExecutionFlow && runState.status === "finishing",
              onFocusTool: focusTool,
              notes: isExecutionAnchor ? systemNotes : EMPTY_FLOW_NOTES,
              hidden: isExecutionAnchor ? flowHidden : false,
              defaultExpanded: isExecutionAnchor && flowDefaultExpanded,
              onHiddenChange: setFlowHidden,
              nextStep: nextStepText,
              todos: isExecutionAnchor ? todoItems : EMPTY_TODO_ITEMS,
            } : null;
            return (
              <React.Fragment key={m.id}>
                {showModelDivider && (
                  <div className="model-switch-divider" role="separator" aria-label={`模型切换为 ${roundModel}`}>
                    <span>模型切换为 <b>{modelDisplayName(roundModel)}</b></span>
                  </div>
                )}
                <MemoMessage phase={m.id === lastAssistantVisibleId ? (connected ? agentPhase : "正在连接") : ""} m={m} index={visibleStart + firstIndex} prevRole={visibleMessages[firstIndex - 1]?.role} model={roundModel || model} clientId={clientId} threadId={threadId} sessionId={sessionId} workspace={workspace} isLastAssistant={m?.role === "assistant" && m.id === lastAssistantVisibleId} versionSwitching={versionSwitching} composerStatusVisible={!embedded} onOpenFile={onOpenFile} onMemoryApprove={handleMemoryApprove} onMemoryReject={handleMemoryReject} onRollbackRun={handleRollbackRun} onOpenRunChanges={onOpenRunChanges} onOpenRunArtifacts={onOpenRunArtifacts} onOpenSubagent={onOpenSubagent} onAskAnswered={handleMessageAskAnswered} onAskExpired={markAskExpired} onApprovalResolved={markApprovalResolved} onResend={handleMessageResend} onEditMessage={handleEditMessage} onForkMessage={handleForkMessage} onRegenerate={handleRegenerateMessage} onSwitchVersion={handleSwitchVersion} onToggleTool={toggleToolExpanded} expandedToolIds={expandedToolIds} runSummary={runSummary} executionFlow={executionFlow} runEvents={peekRunEvents(m.runId)} pendingToolProgress={isExecutionAnchor ? pendingToolProgress : null} onNeedRunEvents={requestRunEvents} onOpenSettings={onOpenSettings} unifiedComposer={composerUnified} />
              </React.Fragment>
            );
           }); })()}
          {/* 人机协作中枢：未决交互卡常驻折叠体外（ADR 0014），已决交互收一行回执。开关关闭时不渲染、不占位。
              2026-11-24-005：弹窗已展示当前待处理交互时，消息流不再重复渲染同一张卡——
              两份分页器各有独立题号与草稿，用户点到隐藏那份会看起来"点了没反应"。 */}
          {interactionHub && (interactionCards.length > 0 || interactionReceiptViews.length > 0) && (
            <div className="interaction-card-list" aria-label="人机协作交互">
              {interactionCards.map((item) => (
                item.interactionId === pendingModalInteractionId ? null : (
                <InteractionCard
                  key={item.interactionId}
                  interaction={item}
                  busy={Boolean(interactionBusyId)}
                  onSettle={settleHubInteraction}
                  onAssume={assumeHubInteraction}
                  onOpenFile={onOpenFile}
                />
                )
              ))}
              {interactionReceiptViews.map((item) => (
                <InteractionCard
                  key={`receipt:${item.interactionId}`}
                  interaction={item}
                  onAssume={assumeHubInteraction}
                  onDismiss={dismissInteractionReceipt}
                />
              ))}
            </div>
          )}
          </div>
          {showScrollToBottom && (
            <button type="button" className="chat-scroll-latest" onClick={scrollToLatest} title="回到底部" aria-label={unreadBelow > 0 ? `回到底部，${unreadBelow} 条未读` : "回到底部"}>
              <Icon name="chevronDown" size={14} />
              <span>{unreadBelow > 0 ? `回到底部 · ${unreadBelow} 条未读` : "回到底部"}</span>
            </button>
          )}
          {/* 会话消息目录栏：收纳在聊天滚动区右侧，靠近滚动条；悬停显示摘要。
              右侧栏（工作区画布）展开时显式隐藏，收起即恢复（2026-11-11-008）。 */}
          {loadSettings().showTimeline !== false && <ChatTimeline messages={visibleMessages} containerRef={bodyRef} hidden={Boolean(canvasOpen)} />}
        </div>

        {images.length > 0 && !modelVision && (
          <div className="vision-hint">当前模型可能不支持图片，建议切换 [V] 模型</div>
        )}
        {/* 2026-11-11-005：图片 / 附件 / 引用不再作为输入卡的兄弟节点飘在卡外，
            统一收进卡内 token 行（只读小 tab），见下方 .chat-compose 内的 ComposerTokenBar。 */}
        {teamRequired && (
          <div className="reference-bar team-mode-bar" aria-label="团队模式">
            <span className="reference-bar-label">团队模式</span>
            <span className="reference-chip team-mode-chip" title="本轮要求必须使用专家团队（先建 ≥2 个任务）">
              必须使用专家团队
              <button type="button" onClick={() => setTeamRequired(false)} aria-label="取消团队模式">×</button>
            </span>
          </div>
        )}
        {planPending && (
          <div className="reference-bar plan-mode-bar" aria-label="计划模式">
            <span className="reference-bar-label">计划模式</span>
            <span className="reference-chip plan-mode-chip" title="本轮只读生成计划；确认后在 Work 执行">
              只读规划
              <button type="button" onClick={() => void send("/plan run")} aria-label="执行计划" disabled={planExecuteBlocked} title={busy ? "计划生成中，完成后可执行" : planExecuteBlocked ? "当前为只读检索对话，不能执行计划" : "执行计划"}>{busy ? "生成中…" : "执行"}</button>
              <button type="button" onClick={() => void send("/plan cancel")} aria-label="取消计划模式">×</button>
            </span>
          </div>
        )}
        <QueueDock
          items={queuedMessages}
          busy={busy}
          compacting={compacting}
          onContinue={() => flushQueued()}
          onEdit={updateQueueItem}
          onDelete={deleteQueueItem}
          onPromote={promoteQueueItem}
          onClear={clearQueue}
        />
        {/* v0.13.1：GoalBar 在 QueueDock 之下、输入框之上；无目标/已完成时不占位。 */}
        <GoalBar
          goal={goal}
          busy={busy}
          openDetailsSignal={goalDetailsSignal}
          onAction={runGoalAction}
          onNotice={(text) => { showModelMsg(text, { durationMs: 3200 }); }}
        />
        {pendingBranch && (
          <div className="chat-pending-bar chat-branch-bar" aria-live="polite">
            <span><Icon name="backlink" size={12} /> 将从这条消息之前分支重发；旧分支保留</span>
            <button type="button" onClick={() => { pendingBranchRef.current = null; setPendingBranch(null); }}>取消分支</button>
          </div>
        )}
        {injectedContext.length > 0 && (
          <div className="chat-pending-bar" aria-live="polite">
            <span><Icon name="layers" size={12} /> 待注入上下文 {injectedContext.length} 条</span>
            <button type="button" onClick={() => setInjectedContext([])} title="清空待注入上下文">清空</button>
          </div>
        )}
        {/* 任务卡放在输入框之外：它表达的是"本轮进度"，不是输入内容。
            放在 .chat-input 里面时会被读成"被输入框吞掉的一块"，而且输入框按内容撑高，
            忙时状态会把对话区压到几十像素（实测 720px 窗口只剩 364px、420px 只剩 95px）。 */}
        <div
          className={`chat-compose${dragActive ? " drag-active" : ""}`}
          onDragEnter={(e) => { e.preventDefault(); dragDepthRef.current += 1; setDragActive(true); }}
          onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; }}
          onDragLeave={(e) => { e.preventDefault(); dragDepthRef.current = Math.max(0, dragDepthRef.current - 1); if (dragDepthRef.current === 0) setDragActive(false); }}
          onDrop={(e) => { e.preventDefault(); dragDepthRef.current = 0; setDragActive(false); handleFiles(e.dataTransfer?.files || []); }}
        >
          {dragActive && (
            <div className="compose-drag-mask" role="status" aria-label="松开以添加附件">
              <Icon name="file" size={22} />
              <span>松开以添加附件（视频/音频/文档 ≤100MB）</span>
            </div>
          )}
          {taskOrbItems.length > 0 && <TaskProgressCard tasks={taskOrbItems} running={busy} onOpenWorkspacePopover={onOpenWorkspacePopover} />}
          {/* 子 Agent 状态条：运行中展示每个 Agent 的当前动作，点击打开右侧完整过程；
              全部结束后自动收起为一行。无子 Agent 时不占位。 */}
          {subagentStripItems.length > 0 && (
            <SubagentStatusBar
              items={subagentStripItems}
              running={busy}
              onOpen={(block) => onOpenSubagent?.(block)}
            />
          )}
          <div className="chat-input">
          {/* F-I-1：模型排队/失败提示与回退提示独立成行置于输入卡顶部，脱离单行工具条；
              窄屏下可换行，避免把发送按钮顶出或与模型选择器重叠。 */}
          {(modelMsg || modelFallbackNotice?.to) && (
            <div className="chat-input-notices" role="status" aria-live="polite">
              {modelMsg && <span className={`model-msg${pendingModel ? " pending" : ""}`} title={pendingModel ? `已排队：本轮结束后切换为 ${pendingModel}` : modelMsg}>{modelMsg}</span>}
              {modelFallbackNotice?.to && (
                <span
                  className="model-fallback-chip"
                  role="status"
                  title={modelFallbackNotice.kind === "fallback"
                    ? "上游连接失败时服务端会自动切到备用模型；这条提示会一直保留，直到你切换模型或关闭"
                    : "本会话的模型被本窗口以外的操作切换了（例如另一个标签页/窗口修改了模型偏好）；这条提示会一直保留，直到你切换模型或关闭"}
                >
                  <Icon name="warning" size={11} />
                  <span>{modelFallbackNotice.kind === "fallback" ? "通道回退为" : "模型被切换为"} {modelFallbackNotice.to}</span>
                  {modelFallbackNotice.from && modelFallbackNotice.from !== modelFallbackNotice.to && (
                    <button type="button" className="btn-link" onClick={() => changeModel(modelFallbackNotice.from)}>切回 {modelFallbackNotice.from}</button>
                  )}
                  <button type="button" className="btn-link" aria-label="关闭模型变化提示" onClick={() => setModelFallbackNotice(null)}>知道了</button>
                </span>
              )}
            </div>
          )}
          {/* 本轮随输入发送的材料：图片 / 附件 / 引用统一为卡内只读 token。
              忙碌态投递方式已移到工具条，无 token 时不再占一整行。 */}
          <ComposerTokenBar tokens={composerTokens} />
          {/* 目标范围：发送前可检查这轮用哪个工作区、带上哪个文件、会不会写盘。
              2026-12-07-008：与“当前预览”合并为一行紧凑 meta；保留 chat-target-bar 锚点。 */}
          {(workspace || targetContextFile || showPreviewMetaChip) && (
            <div className="chat-target-bar" data-composer-meta="true" aria-label="本轮目标范围">
              {workspace ? (
                <span className="chat-target-chip scope" title={`会话工作区（跨轮生效，在左侧会话栏切换）：${workspace}`}>
                  <Icon name="folder" size={12} /> 工作区 {pathBaseName(workspace)}
                </span>
              ) : null}
              {targetContextFile && (
                <span
                  className="chat-target-chip file"
                  title={previewIsContextFile
                    ? `本轮会带上当前打开文件，它也是你当前查看的预览（需要正文时 Agent 会用 preview_read 只读读取）：${targetContextFile}`
                    : `本轮会带上当前打开文件：${targetContextFile}`}
                >
                  <Icon name="file" size={12} /> {pathBaseName(targetContextFile)}
                  {previewIsContextFile && focusedPreview?.selection?.text ? <span>· 已选 {focusedPreview.selection.text.length} 字</span> : null}
                  <button
                    type="button"
                    onClick={() => setContextFileDismissed(true)}
                    aria-label={`本轮不再带上当前文件 ${pathBaseName(targetContextFile)}`}
                    title="本轮不带当前文件（不改变已打开的文件）"
                  >×</button>
                </span>
              )}
              {showPreviewMetaChip && (
                <span className="composer-preview-chip" role="status" title="Agent 已知你当前查看的预览；需要正文时会用 preview_read 只读读取">
                  <Icon name="file" size={12} />
                  <span>当前预览：</span>
                  <strong>{focusedPreview.title || focusedPreview.path}</strong>
                  {focusedPreview.selection?.text ? <span>· 已选 {focusedPreview.selection.text.length} 字</span> : null}
                  <button type="button" onClick={() => setPreviewChipHidden(true)} aria-label="关闭当前预览提示">×</button>
                </span>
              )}
            </div>
          )}
          {connectionNotice && (
            <div className={`conn-status ${connectionNotice.state}`} role="status" aria-live="polite">
              <i /> {connectionNotice.message || (connectionNotice.state === "retrying" ? "模型正在重试…" : "连接已恢复")}
            </div>
          )}
          {/* 2026-11-23-001：待审批 / 待回答改成覆盖对话栏的弹窗（用户诉求）。
              原 `PendingActionBar` 是一条贴在输入栏上方的窄条，用户容易看不见、也容易被误以为"没反应"；
              弹窗把阻塞动作放大到眼前，结算即收起。 */}
          <PendingActionModal
            approval={pendingApprovalRef}
            ask={pendingAsk}
            // 2026-11-24-005：hub 开启时 ask_user 事件不再插旧 ask 块，待答项只能从
            // interactions 列表来。不接这个口子，批次卡就埋在消息流里要滚动找
            // （用户反馈「很容易看不到」）。取优先级最高的活动交互。
            interaction={pendingModalInteraction}
            now={Date.now()}
            // 注意：不传 `busy`。它在等待审批期间恒为 true（Agent 正在跑），
            // 会把这弹窗的三个按钮永久禁用（用户实测「允许一次是灰的、点不动」）。
            // 弹窗自带发送态防重复点击。
            onSettleInteraction={settleHubInteraction}
            onApprove={async (block, decision) => {
              // 走 api.js 通道（2026-11-23-001）：组件不再自己拼 URL，架构边界棘轮不涨。
              // 404 = 已超时/已在别处结算 → 收起卡片并说明；网络失败保留卡片可重试。
              try {
                await resolveAgentApproval(block.id, decision);
                settleApprovalById(block, decision);
                setAgentPhase(decision === "deny" ? "操作已被拒绝" : "审批已通过，继续执行");
              } catch (error) {
                // 2026-11-23-002 v2：409 = 磁盘仍有 pending，但本进程不持有 Promise。
                // 既不假装成功、也不断言「未执行」——执行结果未知，保留卡片让用户自查。
                if (Number(error?.status) === 409) {
                  notifyError(
                    "本次审批未能确认送达（可能服务已重启或运行在其他实例），该操作是否执行未知；"
                    + "请先查看本轮状态，再决定是否重发。",
                  );
                  return;
                }
                if (Number(error?.status) === 404) {
                  settleApprovalById(block, "expired");
                  notifyError("该审批已失效（已超时或已在别处处理）");
                  return;
                }
                notifyError(`审批提交失败：${error?.message || error}`);
              }
            }}
            onDeny={(block) => {
              void (async () => {
                try {
                  await resolveAgentApproval(block.id, "deny");
                } catch {}
                // 拒绝是用户的明确决定，无论服务端是否还在等待都收起卡片。
                settleApprovalById(block, "deny");
                setAgentPhase("操作已被拒绝");
              })();
            }}
            onAnswer={async (block, value) => {
              try {
                await answerAgentQuestion(clientId, threadId, { answer: value });
                handleMessageAskAnswered(block.messageId, block.id, value);
              } catch (error) {
                // 404（弹窗通道）/409（坞通道）：等待窗口已关闭，Agent 已按假设继续——
                // 卡片必须收起并给明确提示，否则用户重复提交只会反复失败（2026-11-23 桌面端反馈）。
                if (Number(error?.status) === 404 || Number(error?.status) === 409) {
                  markAskExpired(block.messageId, block.id);
                  notifyError("该问题已失效：Agent 已按默认假设继续，回答没有提交；如需补充请直接发送新消息");
                  return;
                }
                notifyError(`回答失败：${error?.message || error}`);
              }
            }}
            onSkip={(block) => {
              void (async () => {
                try {
                  await answerAgentQuestion(clientId, threadId, { skip: true });
                  handleMessageAskAnswered(block.messageId, block.id, "（已跳过，按专业判断继续）");
                } catch (error) {
                  if (Number(error?.status) === 404 || Number(error?.status) === 409) {
                    markAskExpired(block.messageId, block.id);
                    notifyError("该问题已失效：Agent 已按默认假设继续，无需再跳过");
                  } else notifyError(`跳过失败：${error?.message || error}`);
                }
              })();
            }}
            onExpire={(block) => {
              if (pendingApprovalRef) settleApprovalById(block, "expired");
              else markAskExpired(block.messageId, block.id);
            }}
            onOpenFile={onOpenFile}
          />
          {/* 旧窄条 PendingActionBar 已于 2026-11-23-001 删除：它和弹窗各自发一次
              /api/agent/approval 会造成重复结算。`locateApproval` / `locateAsk`
              仍保留，供「回到底部」等路径定位到卡片。 */}
          {/* 人机协作中枢交互坞：输入栏上方、PendingActionBar 附近；无交互不占位。 */}
          {interactionHub && (
            <InteractionDock
              interactions={interactionCards}
              busy={Boolean(interactionBusyId)}
              onSettle={settleHubInteraction}
              onAssume={assumeHubInteraction}
              onLocate={locateHubInteraction}
            />
          )}
          {runState.capabilityPlan?.hint?.code === "MODE_SWITCH_REQUIRED" && (
            <div className="pending-action-bar mode-switch-hint" role="status" aria-live="polite">
              <span className="pending-action-label">{runState.capabilityPlan.hint.message}</span>
              <span className="pending-action-buttons">
                <button type="button" className="btn-xs" onClick={() => setEditMode("agent")}>切到 Work</button>
              </span>
            </div>
          )}
          {/* 统一输入区（D3，flag 开）：未识别标记提示 + 引用 chip 条 + 唯一候选面板。
              flag 关闭时整块不渲染，旧 composer-suggestions / 提及菜单路径保持基线行为。 */}
          {composerUnified && (
            <Composer
              menu={unifiedComposer.menu}
              items={unifiedComposer.items}
              counts={unifiedComposer.counts}
              activeIndex={unifiedComposer.activeIndex}
              loading={{ reference: referenceSourceLoading, skill: skillCatalogLoading }}
              onGroupChange={unifiedComposer.switchGroup}
              onPick={pickUnifiedComposerItem}
              onHover={unifiedComposer.setActiveIndex}
              onClose={unifiedComposer.close}
              agentMentions={parseAgentMentions(input)}
              onRemoveReference={removeUnifiedReference}
              notice={composerNotice}
              onDismissNotice={() => setComposerNotice(null)}
            />
          )}
          <div className="chat-input-row">
            {composerSuggestOpen && (
              <div className="composer-suggestions" role="listbox" aria-label="输入建议">
                {composerItems.map((item, index) => (
                  <button
                    key={item.insert}
                    type="button"
                    role="option"
                    aria-selected={index === composerIndex}
                    className={index === composerIndex ? "active" : ""}
                    onMouseDown={(e) => { e.preventDefault(); insertComposerItem(item); }}
                  >
                    <span className="composer-suggestion-main">{item.insert}</span>
                    <span className="composer-suggestion-label">{item.label}</span>
                    <small>{item.hint}</small>
                  </button>
                ))}
              </div>
            )}
            {mentionOpen && (
              <提及菜单
                agents={mentionFiltered}
                query=""
                activeIndex={mentionIndex}
                onPick={pickMention}
                onClose={() => setMentionState(null)}
              />
            )}
            <textarea
              ref={textareaRef}
              data-ui-id="composer-input"
              value={input}
              disabled={frozen || !agentReady}
              placeholder={!agentReady ? "正在恢复会话，请稍候…" : frozen ? "会话已冻结，可新建分支继续分析" : busy ? "输入后可排队执行，或仅注入下一轮上下文…" : "输入消息…"}
              onKeyDown={(e) => {
                if (composerUnified) {
                  // 统一键盘分发（ADR-0029 §4.7）：composition 期间全部放行；
                  // 面板打开时 ↑↓/Tab/Enter/Esc/1–9 只作用于面板；面板关闭时 Enter 发送。
                  const decision = resolveComposerKey({
                    key: e.key,
                    shiftKey: e.shiftKey,
                    composition: e.nativeEvent?.isComposing === true || e.keyCode === 229,
                    menuOpen: Boolean(unifiedComposer.menu),
                    itemCount: unifiedComposer.items.length,
                    activeIndex: unifiedComposer.activeIndex,
                  });
                  if (decision.action === "move") { e.preventDefault(); unifiedComposer.moveActive(decision.delta); return; }
                  if (decision.action === "switch-group") { e.preventDefault(); unifiedComposer.switchGroupBy(decision.delta); return; }
                  if (decision.action === "pick") { e.preventDefault(); pickUnifiedComposerItem(unifiedComposer.currentItem(decision.index)); return; }
                  // Esc 只关一层：面板打开时只关面板（stopPropagation 避免顺带关掉「+」菜单）。
                  if (decision.action === "close") { e.preventDefault(); e.stopPropagation(); unifiedComposer.close(); return; }
                  if (decision.action === "send") { e.preventDefault(); send(); return; }
                  return;
                }
                if (mentionOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                  e.preventDefault();
                  setMentionIndex((index) => (index + (e.key === "ArrowDown" ? 1 : -1) + mentionFiltered.length) % mentionFiltered.length);
                  return;
                }
                if (mentionOpen && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  pickMention(mentionFiltered[mentionIndex] || mentionFiltered[0]);
                  return;
                }
                if (mentionOpen && e.key === "Escape") {
                  e.preventDefault();
                  setMentionState(null);
                  return;
                }
                if (composerSuggestOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                  e.preventDefault();
                  setComposerIndex((index) => (index + (e.key === "ArrowDown" ? 1 : -1) + composerItems.length) % composerItems.length);
                  return;
                }
                if (composerSuggestOpen && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  insertComposerItem(composerItems[composerIndex]);
                  return;
                }
                if (composerMenu && e.key === "Escape") {
                  e.preventDefault();
                  setComposerMenu(null);
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
              }}
              onCompositionEnd={(e) => {
                if (!composerUnified) return;
                // IME 组合结束后再重算触发（避免拼音中间态误开面板，审查 C-10）。
                const target = e.currentTarget;
                unifiedComposer.openFromText(target.value, target.selectionStart ?? target.value.length);
              }}
              onPaste={(e) => {
                handleClipboardPaste(e);
              }}
              onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; }}
              // 拖放统一交给外层 .chat-compose 的 onDrop 处理（含遮罩复位）；
              // textarea 不再单独处理，否则同一次拖放会冒泡成两次、非图片附件重复出现。
              onChange={(e) => {
                const value = e.target.value;
                updateInput(value);
                if (composerUnified) {
                  // 单一面板：旧 composer-suggestions 与独立提及弹层一律短路（ADR-0029 §4.1）。
                  setComposerMenu(null);
                  setMentionState(null);
                  unifiedComposer.openFromText(value, e.target.selectionStart ?? value.length);
                  return;
                }
                setComposerMenu(composerTrigger(value));
                // v0.13.7：@ 智能体提及检测（@@ 转义不触发；与 / 斜杠菜单互不干扰）
                setMentionState(detectMentionTrigger(value, e.target.selectionStart ?? value.length));
                setMentionIndex(0);
              }}
            />
          </div>
          {/* 输入栏工具条：左侧「添加 + 权限」，右侧「模型 · 发送」。
              2026-12-04-001：发送/停止三态从文本框右侧移到工具条最右，与模式切换、模型同一行；
              上下文用量与压缩入口移到输入卡下方的用量状态栏。 */}
          <div className="chat-toolbar">
            <input ref={fileInputRef} type="file" accept="image/*" multiple hidden onChange={(e) => { handleFiles(e.target.files); e.target.value = ""; }} />
            <input ref={attInputRef} type="file" accept=".docx,.xlsx,.pptx,.md,.markdown,.txt,.pdf,.html,.htm,.csv,.json,.mp4,.webm,.mov,.mp3,.wav,.m4a" multiple hidden onChange={(e) => { handleFiles(e.target.files); e.target.value = ""; }} />
            {/* 左：添加（图片 / 文件 / 当前地图视图） */}
            <div className="composer-add-wrap" ref={addMenuRef}>
              <button
                type="button"
                className={`ct-btn composer-add-btn ${addMenuOpen ? "active" : ""}`}
                aria-label="添加内容"
                aria-haspopup="menu"
                aria-expanded={addMenuOpen}
                title="添加图片、文件或当前地图视图"
                onClick={() => setAddMenuOpen((value) => !value)}
              >
                <Icon name="plus" size={14} />
              </button>
              {addMenuOpen && (
                <div className="composer-add-menu" role="menu" aria-label="添加内容">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setAddMenuOpen(false); fileInputRef.current?.click(); }}
                    title="上传图片（最多 8 张，自动压缩）"
                  >
                    <Icon name="image" size={13} /><span>图片</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setAddMenuOpen(false); attInputRef.current?.click(); }}
                    title="上传附件（docx/xlsx/pdf/md/txt 等）"
                  >
                    <Icon name="link" size={13} /><span>文件</span>
                  </button>
                  {mapContext?.center && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => { setAddMenuOpen(false); injectMapContext(); }}
                      title="将当前地图视图加入下一轮上下文"
                    >
                      <Icon name="locate" size={13} /><span>当前地图视图</span>
                    </button>
                  )}
                </div>
              )}
            </div>
            {/* 左：工具审批模式（每次询问 / 自动批准） */}
            <ApprovalModeControl mode={approvalMode} saving={approvalModeSaving} onChange={changeApprovalMode} />
            {/* 2026-12-08：语音输入（Web Speech API）；识别结果追加到草稿，不覆盖已有文字。 */}
            <语音输入按钮
              disabled={frozen || !agentReady}
              onTranscript={(text) => {
                updateInput((previous) => {
                  const base = String(previous || "");
                  const separator = base && !/\s$/.test(base) ? " " : "";
                  return `${base}${separator}${text}`;
                });
                requestAnimationFrame(() => textareaRef.current?.focus());
              }}
              onError={(message) => notifyError(message)}
            />
            {/* 2026-12-08：对话工作模式已上移到侧栏品牌行（侧栏收起时顶栏兜底），工具条不再重复渲染。 */}
            <span className="chat-toolbar-spacer" />
            {/* 右：上下文用量（含压缩入口）、模型与思考程度。
                2026-12-04 用户反馈：上下文必须保留原来的圆环入口，不能只留状态栏文字。 */}
            <ContextUsageRing
              variant="inline"
              usage={runState.usage}
              contextWindow={selectedContextWindow}
              contextTokens={selectedUsage.context}
              compactThreshold={selectedCompactThreshold}
              compactionMode={selectedCompactionMode}
              compactionReserveTokens={selectedCompactionReserve}
              compactionKeepRecentTokens={selectedCompactionKeepRecent}
              compaction={runState.compaction || null}
              model={selectedModelInfo}
              compacting={compacting}
              busy={busy}
              onCompact={compactContext}
            />
            {/* 模型与思考程度：统一入口，底层仍使用 Pi 配置 */}
            <div className="chat-toolbar-group toolbar-agent-group" title="Agent 设置：模型与思考程度">
              <span className="chat-toolbar-label">Agent</span>
              <div className="ct-popwrap model-control-wrap">
                <button
                  ref={modelTriggerRef}
                  className={`model-control-trigger ${modelOpen ? "active" : ""}`}
                  onClick={() => setModelOpen((value) => !value)}
                  aria-haspopup="dialog"
                  aria-expanded={modelOpen}
                  title={model ? `供应商：${selectedProviderMeta.label}；模型：${modelDisplayName(selectedModelInfo)}；思考：${selectedEffort.shortLabel}` : "选择供应商、模型与思考程度"}
                >
                  <ModelProviderMark model={selectedModelInfo} size={16} />
                  <span className="model-control-current">
                    <strong>{modelDisplayName(selectedModelInfo)}</strong>
                    {/* 2026-12-15-003：副标题恒定只展示供应商与思考深度并单行省略；modelMsg 只在输入卡顶部 .chat-input-notices .model-msg 单处展示 */}
                    <small>{`${selectedProviderMeta.label} · ${selectedEffort.shortLabel}`}</small>
                  </span>
                  <Icon name="chevronDown" size={12} />
                </button>
                {modelOpen && createPortal(
                  <div
                    className="ct-pop model-control-pop"
                    ref={modelPopRef}
                    role="dialog"
                    aria-label="选择模型与思考程度"
                    style={modelPopRect ? { position: "fixed", left: modelPopRect.left, ...(modelPopRect.top != null ? { top: modelPopRect.top } : { bottom: modelPopRect.bottom }), width: modelPopRect.width, maxWidth: "calc(100vw - 16px)", maxHeight: modelPopRect.maxHeight, right: "auto", zIndex: 400 } : { position: "fixed", left: 0, top: 0, visibility: "hidden" }}
                  >
                    <div className="model-control-head">
                      <div><ModelProviderMark model={selectedModelInfo} size={22} /><span><strong>{selectedProviderMeta.label}</strong><small>{model || "按 Pi 配置"}</small></span></div>
                      <span className="model-control-status">{selectedModelInfo?.available === false ? "不可用" : "可用"}</span>
                    </div>
                    {/* 供应商条：显式切换供应商，模型列表随之过滤（默认全部） */}
                    <div className="model-provider-strip" role="tablist" aria-label="供应商">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={modelProviderFilter === "all"}
                        className={`model-provider-chip ${modelProviderFilter === "all" ? "on" : ""}`}
                        onClick={() => setModelProviderFilter("all")}
                        title="显示全部供应商的模型"
                      >
                        全部<small>{usableModels.length}</small>
                      </button>
                      {providerChoices.map((provider) => (
                        <button
                          key={provider.id}
                          type="button"
                          role="tab"
                          aria-selected={modelProviderFilter === provider.id}
                          className={`model-provider-chip ${modelProviderFilter === provider.id ? "on" : ""}`}
                          onClick={() => setModelProviderFilter(provider.id)}
                          title={`只看 ${provider.label} 的模型`}
                        >
                          <ModelProviderMark model={provider.sample} size={13} />
                          {provider.label}<small>{provider.count}</small>
                        </button>
                      ))}
                    </div>
                    <input
                      className="ct-pop-search"
                      placeholder={modelProviderFilter === "all" ? "搜索模型…" : `在 ${providerChoices.find((p) => p.id === modelProviderFilter)?.label || "当前供应商"} 中搜索…`}
                      value={modelQ}
                      onChange={(e) => setModelQ(e.target.value)}
                      autoFocus
                    />
                    <div className="ct-pop-list model-control-list">
                      <button type="button" className="ct-pop-refresh" onClick={async (e) => { e.stopPropagation(); showModelMsg("扫描中…"); try { const d = await fetch("/api/models/refresh", { method: "POST" }).then((x) => x.json()); if (d.ok) { setModels(d.models || []); if (d.counts) setModelCounts(d.counts); showModelMsg(`可用 ${d.counts?.available ?? d.count ?? 0} / 配置 ${d.counts?.configured ?? "?"}`, { durationMs: 2500 }); } else showModelMsg("扫描失败: " + (d.error || ""), { durationMs: 2500 }); } catch (err) { showModelMsg("扫描失败: " + err.message, { durationMs: 2500 }); } }} title="重新扫描 Pi 模型目录与可用模型">
                        <Icon name="refresh" size={12} /> 重新扫描模型 <small>可用 {modelCounts.available || "—"}</small>
                      </button>
                      {modelSections.map((section) => (
                        <div className="model-pinned-section" key={section.key}>
                          <div className="model-provider-heading"><span>{section.title}</span><small>{section.items.length}</small></div>
                          {section.items.map((m) => (
                            <ModelOptionRow
                              key={`${section.key}:${m.id}`}
                              model={m}
                              current={m.id === model}
                              favorite={favoriteModels.includes(m.id)}
                              onPick={(id) => { changeModel(id); setModelOpen(false); }}
                              onToggleFavorite={toggleFavoriteModel}
                            />
                          ))}
                        </div>
                      ))}
                      {!modelQ.trim() && (
                        <>
                          <button
                            type="button"
                            className="ct-pop-refresh model-all-toggle"
                            onClick={() => setAllModelsOpen((value) => !value)}
                            aria-expanded={allModelsOpen}
                            title="展开全部模型列表（按供应商分组）"
                          >
                            <Icon name={allModelsOpen ? "chevronDown" : "chevronRight"} size={12} /> 全部模型（{modelGroups.reduce((sum, [, list]) => sum + list.length, 0)}）
                            <small>可用 {modelCounts.available || "—"}</small>
                          </button>
                          {allModelsOpen && (
                            <>
                              {modelGroups.map(([provider, providerModels]) => (
                                <div className="model-provider-group" key={provider}>
                                  <div className="model-provider-heading"><span><ModelProviderMark model={providerModels[0]} size={15} /> {modelProviderMeta(providerModels[0]).label}</span><small>{providerModels.length}</small></div>
                                  {providerModels.map((m) => (
                                    <ModelOptionRow
                                      key={`all:${m.id}`}
                                      model={m}
                                      current={m.id === model}
                                      favorite={favoriteModels.includes(m.id)}
                                      onPick={(id) => { changeModel(id); setModelOpen(false); }}
                                      onToggleFavorite={toggleFavoriteModel}
                                    />
                                  ))}
                                </div>
                              ))}
                            </>
                          )}
                        </>
                      )}
                      {modelQ.trim() && !modelGroups.length && (
                        <div className="ct-pop-empty">
                          没有匹配的模型
                          <button type="button" className="ct-pop-add-model" onClick={() => openModelSettings("new")}>+ 添加模型 / 供应商</button>
                        </div>
                      )}
                    </div>
                    <div className="model-pop-footer">
                      <button type="button" className="ct-pop-refresh" onClick={() => openModelSettings("manage")}>
                        <Icon name="gear" size={12} /> 管理模型与供应商
                      </button>
                      <button type="button" className="ct-pop-refresh" onClick={() => openModelSettings("new")}>
                        <Icon name="plus" size={12} /> 添加供应商
                      </button>
                    </div>
                    <div className="model-thinking-control">
                      <div className="model-thinking-head"><span><Icon name="info" size={12} /> 思考深度</span><strong>{selectedEffort.label}</strong></div>
                      <input
                        type="range"
                        min="0"
                        max={Math.max(1, availableThinkingOptions.length - 1)}
                        step="1"
                        value={Math.min(selectedEffortIndex, Math.max(0, availableThinkingOptions.length - 1))}
                        aria-label="思考深度"
                        aria-valuetext={`${selectedEffort.label}（${selectedEffort.desc}）`}
                        onChange={(e) => { const next = availableThinkingOptions[Number(e.target.value)] || selectedEffort; setEffort(next.id); localStorage.setItem(THINKING_KEY, next.id); }}
                      />
<div className="model-thinking-scale">{THINKING_OPTIONS.map((item) => {
  const disabled = !thinkingAvailable(item.id);
  return (
    <span
      key={item.id}
      className={`${item.id === effort ? "active" : ""}${disabled ? " disabled" : ""}`.trim()}
      aria-disabled={disabled}
      title={disabled ? "当前模型不支持此档位" : item.desc}
    >{item.label}</span>
  );
})}</div>
                      <small className="model-thinking-desc">{selectedEffort.desc}</small>
                      <small className="model-thinking-hint">“跟随默认”沿用模型默认档位；灰置档位表示当前模型不支持。高/极高/最大档位响应更慢，适合复杂任务</small>
                    </div>
                  </div>,
                  document.body,
                )}
              </div>
            </div>
            {/* 2026-12-07-008：忙碌态投递方式从 token 行移到工具条，紧邻发送/停止，空闲不占位。 */}
            {busy && (
              <BusyDeliveryControl
                mode={busyInputMode}
                onChange={setBusyInputMode}
                disabled={compacting || frozen || !agentReady}
              />
            )}
            {/* 发送/停止三态：2026-12-04-001 起从文本框右侧移到工具条最右，
                与模式切换、模型同一行；窄宽度靠容器查询把手写按钮收成图标，
                避免被 .chat-toolbar 的 overflow-x: clip 裁掉。 */}
            <div className="input-send">
              {busy ? (
                <>
                  {hasDraft && <button className="btn primary pending-send-btn" onClick={() => send()} disabled={compacting || !agentReady} title={!agentReady ? "正在恢复会话" : compacting ? "正在压缩上下文，请稍候" : `${busyMeta.hint}（Enter）`}>
                    <Icon name={busyMeta.icon} size={14} />
                    <span>{busyMeta.short}</span>
                  </button>}
                  <提示气泡 label={stopping ? "正在终止当前回复" : "终止当前回复"}>
                    <button className="btn danger stop-btn" onClick={stop} disabled={stopping} title={stopping ? "正在终止当前回复" : "终止当前回复"} aria-label={stopping ? "正在终止当前回复" : "终止当前回复"}>
                      <Icon name={stopping ? "loading" : "stop"} size={15} className={stopping ? "icon-loading" : ""} />
                    </button>
                  </提示气泡>
                </>
              ) : (
                <button
                  className="btn primary send-btn"
                  onClick={() => send()}
                  disabled={frozen || !agentReady || compacting || !hasDraft}
                  title={!agentReady ? "正在恢复会话" : frozen ? "会话已冻结" : compacting ? "正在压缩上下文，请稍候" : !hasDraft ? "请输入内容后发送" : "发送 (Enter)"}
                ><Icon name="send" size={14} /></button>
              )}
            </div>
          </div>
          </div>
          {/* 输入卡下方用量状态栏（方案 2026-12-04-001）：只放 TTFT / token/s / 缓存命中 / 本轮 tok；
              上下文圆环仍在工具条。embedded（检索对话）不渲染指标。 */}
          {!embedded && (
            <ComposerStatusBar
              ttftMs={statusTtftMs}
              tokensPerSec={statusTokensPerSec}
              cacheHitRatio={statusRunUsage ? statusCacheHitRatio : (statusLive ? null : statusCacheHitRatio)}
              turnInput={statusTurnInput}
              turnOutput={statusTurnOutput}
              turnCacheRead={statusTurnCacheRead}
              turnTotal={statusTurnTotal}
            />
          )}
        </div>
      </div>
    </ErrorBoundary>
  );
});

// ========== 超大消息保护：>100KB 转点击展开，避免 markdown 渲染卡死 ==========
const MAX_MARKDOWN_CHARS = 100000;

// 流式输出尚未闭合的 Markdown 可能暂时暴露 `##`、`**` 等标记；
// 进行中先用轻量清理显示可读文本，结束后仍由 SafeMarkdown 完整排版。
// 2026-12-07-004 A3：实现移到 会话流/流式显示文本.js（围栏/行内代码/表格感知），
// 旧路径与时间流共用同一实现，避免第二事实源。
function readableProgressText(value) {
  return stripStreamingMarkdown(value);
}

/** 正文已由 enqueueTextReveal 逐帧揭示，这里只清理 Markdown，避免二次排队。 */
function StreamingText({ text, className = "" }) {
  const display = useMemo(() => stripStreamingMarkdown(text), [text]);
  return <div className={className} aria-live="polite">{display}</div>;
}

/**
 * 思考文本排版收敛：模型偶尔会在汉字之间/行尾插入空格、连续空行，
 * pre-wrap 会原样保留，表现为“字间距很大、行距很散”。这里只做展示层归一化：
 * 去掉汉字之间的空白、压缩连续空行与行尾空格，不改正文/最终答复。
 */
function normalizeThinkingText(value) {
  return String(value || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+(?=\n)/g, "")
    .replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function SafeMarkdown({ text, onOpenFile, artifacts, numberSections = false, docToc = false, cwd = "" }) {
  const [showRaw, setShowRaw] = useState(false);
  if (!text) return null;
  // 结论正文开启「一、二、三」自动编号（渲染层确定性兜底，见 markdown规范化.js）：
  // 只有助手最终答复/结论才算分节文档；阶段小结、思考、工具输出不编号。
  if (text.length <= MAX_MARKDOWN_CHARS) return <MarkdownBody onOpenFile={onOpenFile} artifacts={artifacts} numberSections={numberSections} docToc={docToc} copyable={docToc} cwd={cwd}>{text}</MarkdownBody>;
  if (!showRaw) {
    return (
      <button className="large-msg-reveal" onClick={() => setShowRaw(true)}>
        <Icon name="warning" size={14} /> 内容过长（{(text.length / 1024).toFixed(0)} KB），点击查看全文
      </button>
    );
  }
  return <pre className="large-msg-raw">{text}</pre>;
}

/**
 * 结论内嵌产物 / 产物卡片的共同数据源：本轮投影 → 可点击产物清单。
 * 交付物在前、其余文件改动跟随，同一路径只保留一条；内部文件不进入结论。
 * 归属分两档（与服务端一致）：
 *   - confirmed：写入台账（write-ledger）或已验收/已固定的文件；
 *   - 待确认：本轮确有写入（台账只有 "."，即 bash/officecli 写了但没回报路径）且文件在
 *     运行窗口内发生变化（run-window）——归属本轮但不如精确台账可靠。
 * 只有"本轮没有任何写入证据"（unattributed）的文件才降级为线索，不参与产物计数。
 */
function artifactsFromView(view) {
  if (!view) return null;
  const byPath = new Map();
  const pick = (change) => String(change?.relativePath || change?.path || change?.name || "").replace(/\\/g, "/").trim();
  const confirmedOf = (change) => change?.source === "write-ledger" || change?.role === "deliverable";
  // run-window/unattributed 只是窗口内疑似变更，不能计成本轮“已归属产物”；
  // 它们会走 leadProducts（待确认线索）展示。
  const attributedOf = (change) => change?.attributed !== false && change?.source !== "unattributed" && change?.source !== "run-window";
  const put = (change, deliverable) => {
    const path = pick(change);
    if (!path) return;
    byPath.set(path, {
      path,
      deliverable,
      size: change.after?.size ?? null,
      confirmed: confirmedOf(change),
      attributed: attributedOf(change),
    });
  };
  for (const change of view.deliverables || []) {
    if (change?.role === "internal") continue;
    put(change, true);
  }
  for (const change of view.changes || []) {
    if (change?.role === "internal" || byPath.has(pick(change))) continue;
    put(change, false);
  }
  return byPath.size ? [...byPath.values()] : null;
}

function RunSummary({ m, onOpenFile, onRollbackRun, onOpenChanges, onOpenArtifacts, view: viewOverride = null, embedded = false, workspace = "" }) {
  // W1/A01：结果卡只消费「统一展示投影」，实时构建的消息与旧历史走同一条路径，
  // 不再各自拼装状态 / 产物 / 文件清单（R01/R02 的重复展示即源于此）。
  // 消息层已算过的投影直接复用（viewOverride），避免同一条消息归约两遍事件流。
  const view = useMemo(
    () => viewOverride || projectLegacyRunSummary(m, Array.isArray(m.events) ? m.events : []),
    [viewOverride, m],
  );
  const statusLabel = view.lifecycleLabel; // R04：状态缺失显示“状态待同步”，不默认“运行结束”
  const completion = view.outcome || m.completion || null;
  const finalAnswer = String(view.answer?.text || m.authoritativeFinalText || "").trim();
  // 终稿即整体结论：模型最终答复已在正文/结论区完整展示时，不再在结果卡里重复一段压缩摘要。
  // 只有历史记录缺少终稿时才退回完成摘要/正文。
  const summaryText = String(completion?.summary || m.summaryText || "").trim();
  const fallbackSummary = finalAnswer ? "" : (summaryText || String(m.text || "").trim());
  // 标题只用于非嵌入的历史摘要，优先取权威最终答复；收尾摘要只作为兼容标题。
  const conclusionSource = String(view.answer?.text || m.authoritativeFinalText || completion?.summary || m.text || m.task?.text || m.task?.goal || "").trim();
  const titleLine = conclusionSource.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] || "";
  const title = String(m.conclusion || titleLine || "本轮任务")
    .replace(/^\s*#{1,6}\s*/, "")
    .replace(/^[>*\-+\s]+/, "")
    .replace(/[*`_]/g, "")
    .slice(0, 140)
    .trim() || "本轮任务";
  // 工具明细与折叠摘要：沿用轨迹归约与统一投影，避免直接统计重复事件。
  const trace = useMemo(() => (Array.isArray(m.events) && m.events.length ? reduceRunTrace(m.events, m.runId) : null), [m.events, m.runId]);
  // 每轮用时与 token：来自持久化的 turn_started/turn_ended 与 stats 事件，实时与历史一致。
  const turnMetrics = useMemo(() => (Array.isArray(m.events) && m.events.length ? reduceTurnMetrics(m.events) : []), [m.events]);
  const turnTotals = useMemo(() => summarizeTurnMetrics(turnMetrics), [turnMetrics]);
  const metricsText = useMemo(() => turnMetricsText(turnTotals, { durationMs: trace?.durationMs }), [turnTotals, trace?.durationMs]);
  // 单一份文件集合：投影已按 runId 归并、去重并按语义标角色
  const changes = view.changes || [];
  const fileChanges = useMemo(() => changes.filter((change) => change.role !== "internal"), [changes]);
  const deliverables = view.deliverables || [];
  // A03：待审核记忆建议的入口（实时挂在消息上，历史从事件投影得到）
  const memoryProposalIds = useMemo(() => [...new Set([
    ...(view.memoryProposalIds || []),
    ...(Array.isArray(m.memoryProposalIds) ? m.memoryProposalIds : []),
  ])], [view.memoryProposalIds, m.memoryProposalIds]);
  const rollbackableCount = fileChanges.filter((change) => change.before?.reversible).length;
  // 只有真实需要用户行动时才提示（计划 A02-4：删除通用“下一步”）
  const actionNeeded = view.lifecycle === "waiting_approval"
    ? { kind: "approval", text: view.progress.waitingReason || "等待你审批后继续" }
    : view.lifecycle === "waiting_user"
      ? { kind: "ask", text: view.progress.waitingReason || "等待你回答后继续" }
      : completion?.status === "blocked"
        ? { kind: "blocked", text: "有受阻项需要你先处理" }
        : completion?.status === "partial"
          ? { kind: "partial", text: "有未完成项，需要你决定是否继续" }
          : view.lifecycle === "failed"
            ? { kind: "failed", text: "本轮失败，可重试或调整要求" }
            : null;
  const reviewSources = useMemo(() => {
    const sourceMap = new Map((Array.isArray(m.reviewSources) ? m.reviewSources : []).map((item) => [item.sourceId, { ...item }]));
    for (const event of Array.isArray(m.events) ? m.events : []) {
      const data = event?.data || {};
      if (event?.type === "review_source_read" && data.sourceId) sourceMap.set(data.sourceId, { ...(sourceMap.get(data.sourceId) || {}), ...data });
      if (["review_source_applied", "review_source_unused"].includes(event?.type) && data.sourceId) {
        sourceMap.set(data.sourceId, { ...(sourceMap.get(data.sourceId) || {}), ...data, status: event.type === "review_source_applied" ? "applied" : "read-not-applied" });
      }
    }
    return [...sourceMap.values()].filter((item) => item.sourceId);
  }, [m.events, m.reviewSources]);
  // 结果卡只在有文件、审查依据或需要用户处理的终态出现。
  // 单纯存在 completion/summary 不代表用户需要看到一张“0 项”卡。
  // 例外：被中断的一轮必须留下终态说明——否则用户只看到"话说了一半就没了"，
  // 分不清是中断、失败还是正常结束（实测用户反馈"中断后不对劲"的根因之一）。
  const interrupted = view.lifecycle === "cancelled" || completion?.status === "cancelled";
  const showResultCard = fileChanges.length > 0
    || deliverables.length > 0
    || reviewSources.length > 0
    || Boolean(actionNeeded)
    || interrupted
    || Boolean(fallbackSummary)
    || Boolean(completion?.incomplete?.length || completion?.blockers?.length);
  // 单一产物集合（交付优先、路径去重）＋ 类型/大小，供「本轮产物」tab 的卡片使用。
  const products = useMemo(() => artifactsFromView(view) || [], [view]);
  // 归到本轮的产物（含"待确认"）与"完全没有写入证据"的线索分开：后者不参与产物计数。
  const attributedProducts = useMemo(() => products.filter((item) => item.attributed), [products]);
  const confirmedProducts = useMemo(() => products.filter((item) => item.confirmed), [products]);
  const leadProducts = useMemo(() => products.filter((item) => !item.attributed), [products]);
  const productCards = useMemo(() => (attributedProducts.length ? buildArtifactIndex(attributedProducts).list : []), [attributedProducts]);
  // 结果区页签：本轮产物 / 文件改动 / 依据（依据仅在 Review 轮次有）
  const [resultTab, setResultTab] = useState("products");
  useEffect(() => {
    // 当前页签的数据不存在时（例如历史轮次没有依据）自动回到产物页
    if (resultTab === "sources" && !reviewSources.length) setResultTab(products.length ? "products" : "changes");
  }, [resultTab, reviewSources.length, products.length]);
  const runIsLive = LIVE_RUN_STATUSES.has(String(m.runStatus || ""));
  const hasSummaryText = Boolean(String(completion?.summary || m.summaryText || "").trim());
  // 运行中展开过程；完成后默认展开“本轮总结”，过程仍单独折叠。
  const [summaryOpen, setSummaryOpen] = useState(runIsLive || hasSummaryText);
  useEffect(() => setSummaryOpen(runIsLive || hasSummaryText), [runIsLive, hasSummaryText]);
  const hasRunDetails = showResultCard;
  // 单一文件清单的行类名：角色 + 内部弱化 + “本轮刚结束”的短时高亮（历史回放不重播）
  const changeClass = (change) => `summary-product clickable role-${change.role}${change.role === "internal" ? " internal" : ""}${m.flashFiles ? " fresh" : ""}`;
  // 每轮用时与 token 是独立于"有没有产物"的记录：纯问答轮也保留一行实测指标，不弹空结果卡。
  const hasTurnMetrics = turnMetrics.length > 0;
  if (!showResultCard && !hasTurnMetrics) return null;
  return (
    <div className={`msg system summary-msg ${embedded ? "embedded-run-summary" : ""}`}>
      <div className="bubble run-summary-bubble">
        {!embedded && <div className="run-summary-header">
          <span className={`run-summary-dot ${m.runStatus || "done"}`} />
          <span className="run-summary-title" title={title}>{title}</span>
          <span className="run-summary-meta">
            {statusLabel}
            {completion && (
              <span
                className={`flow-completion ${completion.status}`}
                title={completion.source === "inferred" ? "由回合结束推断（模型未显式声明完成状态）" : `模型显式声明${completion.summary ? `：${completion.summary}` : ""}`}
              >
                {completionLabel(completion.status)}{completion.source === "inferred" ? "（推断）" : ""}
              </span>
            )}
          </span>
        </div>}
        {hasRunDetails && (
        <details className={`run-result-fold ${embedded ? "embedded" : ""}`} open={summaryOpen} onToggle={(event) => setSummaryOpen(event.currentTarget.open)}>
          <summary>
            <Icon name="flow" size={12} />
            <span>{embedded ? "本轮状态" : "运行结果"}</span>
            <span className="run-result-fold-meta">
              {completion ? completionLabel(completion.status) : statusLabel}
              {products.length ? ` · ${products.length} 个文件` : ""}
              {view.progress.toolTotal ? ` · ${view.progress.toolTotal} 次工具调用` : ""}
            </span>
          </summary>
        <div className="run-result" aria-label="本轮结论与执行过程">
          <div className="run-result-grid">
            <div className="run-result-cell">
              <span className="run-result-label">目标达成</span>
              <b className={`run-result-value completion-${completion?.status || "unknown"}`}>
                {completion ? completionLabel(completion.status) : "模型未声明"}
              </b>
              {completion?.source === "inferred" && (
                <small className="run-result-flag" title="模型未显式声明完成状态，由回合结束推断">推断</small>
              )}
            </div>
            <div className="run-result-cell">
              <span className="run-result-label">文件变更</span>
              <b className="run-result-value">{fileChanges.length} 项</b>
              {rollbackableCount > 0 && (
                <small className="run-result-flag" title="其中可回滚的变更数量">可回滚 {rollbackableCount}</small>
              )}
            </div>
            <div className="run-result-cell">
              <span className="run-result-label">验证</span>
              <b className="run-result-value">{verificationLabel(trace?.verification || "not_checked")}</b>
              {completion?.verification && (
                <small className="run-result-flag" title={String(completion.verification)}>模型声明</small>
              )}
            </div>
          </div>
          {fallbackSummary && (
            <div className="run-result-fallback">
              <strong>本轮总结</strong>
              <SafeMarkdown text={fallbackSummary} onOpenFile={onOpenFile} artifacts={products.length ? products : null} numberSections cwd={workspace} />
            </div>
          )}
          {!!completion?.incomplete?.length && <div className="run-result-note warn">未完成：{completion.incomplete.join("；")}</div>}
          {!!completion?.blockers?.length && <div className="run-result-note warn">受阻：{completion.blockers.join("；")}</div>}
          {/* 计划 007 块 B：staging 后被再次修改而跳过落盘的文件，过去只写事件，界面完全看不到。 */}
          {Array.isArray(m.materializeSkipped) && m.materializeSkipped.length > 0 && (
            <div className="run-result-note warn" role="note">
              <strong>有 {m.materializeSkipped.length} 份文件未落盘：</strong>
              {m.materializeSkipped.map((item) => item.path).join("、")}
              <small>暂存后目标被再次修改，为避免覆盖已跳过写入；这不是展示问题，文件确实不在磁盘上，需要重新生成或换一个文件名。</small>
            </div>
          )}
          {/* 计划 007 块 B：中断/取消的一轮仍可能已写入文件，明确“文件在磁盘”，避免被当成产物丢失。 */}
          {interrupted && attributedProducts.length > 0 && (
            <div className="run-result-note" role="note">
              本轮已中断，但已写入的 {attributedProducts.length} 份文件已保存在磁盘，可在右侧「工作产物」面板查看与验收。
            </div>
          )}
          {!embedded && (trace?.tools?.length > 0 || view.progress.toolTotal > 0) && (
            <section className="run-process-details" aria-label="工具调用明细">
              <div className="run-process-heading"><Icon name="flow" size={12} /> 执行过程</div>
              <div className="run-trace-timeline" role="list" aria-label="按顺序排列的工具调用">
                {(trace?.tools || []).map((tool, index) => {
                  const detail = runToolDetailText(tool);
                  const preview = detail.length > 240 ? `${detail.slice(0, 240)}…` : detail;
                  const state = tool.status !== "done" ? "running" : tool.isError ? "error" : "ok";
                  const stateLabel = state === "running" ? "进行中" : state === "error" ? "失败" : "完成";
                  const duration = Number(tool.duration);
                  return (
                    <div key={tool.id || `${tool.name}-${index}`} className={`run-trace-step ${state}`} role="listitem">
                      <span className="run-trace-step-index">{index + 1}</span>
                      <div className="run-trace-step-content">
                        <div className="run-trace-step-heading">
                          <ToolIdentityIcon name={tool.name} size={12} />
                          <strong>{tool.name}{tool.startMissing ? "（恢复）" : ""}</strong>
                          <span className={`run-trace-step-status ${state}`}>{stateLabel}</span>
                          {Number.isFinite(duration) && duration >= 0 && <time>{formatDuration(duration * 1000)}</time>}
                        </div>
                        {preview && <p title={detail}>{preview}</p>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          {!embedded && <details className="run-result-tech">
            <summary>技术详情（运行 ID、事件与原始错误）</summary>
            <pre>{JSON.stringify({
              runId: m.runId || null,
              status: m.runStatus || null,
              mode: m.runMode || null,
              workspace: m.workspace || null,
              eventCount: m.eventCount || 0,
              completion,
              errors: (Array.isArray(m.events) ? m.events : [])
                .filter((event) => /error|failed/i.test(String(event?.type || "")))
                .slice(-5)
                .map((event) => ({ type: event.type, at: event.at, data: event.data })),
            }, null, 2)}</pre>
          </details>}
        </div>
        </details>
        )}
        {actionNeeded && <div className={`run-result-action ${actionNeeded.kind}`}><Icon name="arrowRight" size={12} /> {actionNeeded.text}</div>}
        {/* 被中断的轮次：明确写出终态与可继续的方式，不靠"内容戛然而止"让用户猜 */}
        {interrupted && !actionNeeded && (
          <div className="run-result-action cancelled" role="status">
            <Icon name="stop" size={12} /> 本轮已中断，已保留生成到一半的内容；可以重新发送、补充要求，或直接继续提问。
          </div>
        )}
        {/* 本轮用时与 token：明确到每一轮（回合）——总量常驻可见，逐轮明细一键展开 */}
        {hasTurnMetrics && (
          <div className="run-metrics" aria-label="本轮用时与 token">
            {/* 计划 007 块 B：纯回答/只读轮不写文件时明确说明，避免用户把“没有产物卡”当成产物丢失。 */}
            {!runIsLive && !products.length && !fileChanges.length && !interrupted && (
              <span className="run-metrics-text run-metrics-note">本轮没有写入文件（回答/只读轮）{onOpenArtifacts ? "；本会话已有产物可在「工作产物」查看" : ""}</span>
            )}
            {/* 一行小字：用时 · 轮数 · 输入/输出 token · 上下文；逐轮明细收在后面的小折叠里 */}
            <span className="run-metrics-text" title={metricsText}>
              用时 <b>{formatDuration(trace?.durationMs || turnTotals.durationMs || 0)}</b>
              <i>·</i><b>{turnMetrics.length}</b> 轮
              {Number.isFinite(turnTotals.input) && <><i>·</i>输入 <b>{formatTokenCount(turnTotals.input)}</b></>}
              {Number.isFinite(turnTotals.output) && <><i>·</i>输出 <b>{formatTokenCount(turnTotals.output)}</b> tokens</>}
              {Number.isFinite(turnTotals.context) && <><i>·</i>上下文 {formatTokenCount(turnTotals.context)}</>}
            </span>
            <details className="run-turns">
              <summary title="每轮用时来自回合开始/结束事件，token 来自每回合一次的用量事件（输入不含缓存读；上下文是该回合结束时的规模）">每轮明细</summary>
              <div className="run-turns-table" role="table" aria-label="每轮用时与 token">
                <div className="run-turns-row head" role="row">
                  <span role="columnheader">回合</span>
                  <span role="columnheader">用时</span>
                  <span role="columnheader">输出</span>
                  <span role="columnheader">输入</span>
                  <span role="columnheader">缓存读</span>
                  <span role="columnheader">上下文</span>
                  <span role="columnheader">工具</span>
                </div>
                {turnMetrics.map((turn) => (
                  <div className="run-turns-row" role="row" key={turn.index}>
                    <span role="cell">#{turn.index}</span>
                    <span role="cell">{Number.isFinite(turn.durationMs) ? formatDuration(turn.durationMs) : "—"}</span>
                    <span role="cell">{turn.tokens && Number.isFinite(turn.tokens.output) ? formatTokenCount(turn.tokens.output) : "—"}</span>
                    <span role="cell">{turn.tokens && Number.isFinite(turn.tokens.input) ? formatTokenCount(turn.tokens.input) : "—"}</span>
                    <span role="cell">{turn.tokens && Number.isFinite(turn.tokens.cacheRead) ? formatTokenCount(turn.tokens.cacheRead) : "—"}</span>
                    <span role="cell">{turn.tokens && Number.isFinite(turn.tokens.context) ? formatTokenCount(turn.tokens.context) : "—"}</span>
                    <span role="cell">{Number.isFinite(turn.toolCount) ? turn.toolCount : "—"}</span>
                  </div>
                ))}
              </div>
            </details>
          </div>
        )}
        {/* 本轮产物 tab：产物卡片 / 文件改动 / 依据，同一份投影的单一文件区域 */}
        {(products.length > 0 || fileChanges.length > 0 || reviewSources.length > 0) && (
          <div className="result-tabbed" aria-label="本轮结果">
            <div className="result-tabs" role="tablist" aria-label="本轮结果视图">
              {products.length > 0 && (
                <button type="button" role="tab" aria-selected={resultTab === "products"} className={`result-tab ${resultTab === "products" ? "active" : ""}`} onClick={() => setResultTab("products")}>
                  <Icon name="folder" size={12} /> 本轮产物 <span className="result-tab-count">{attributedProducts.length}</span>
                </button>
              )}
              {fileChanges.length > 0 && (
                <button type="button" role="tab" aria-selected={resultTab === "changes"} className={`result-tab ${resultTab === "changes" ? "active" : ""}`} onClick={() => setResultTab("changes")}>
                  <Icon name="edit" size={12} /> 文件改动 <span className="result-tab-count">{fileChanges.length}</span>
                </button>
              )}
              {reviewSources.length > 0 && (
                <button type="button" role="tab" aria-selected={resultTab === "sources"} className={`result-tab ${resultTab === "sources" ? "active" : ""}`} onClick={() => setResultTab("sources")}>
                  <Icon name="shield" size={12} /> 依据 <span className="result-tab-count">{reviewSources.length}</span>
                </button>
              )}
            </div>
            {resultTab === "products" && products.length > 0 && (
              <div className="result-tab-panel" role="tabpanel" aria-label="本轮产物">
                {/* 2026-11-11-011：本轮产物统一由 ArtifactCard 渲染（默认 3 条主要交付物 + 折叠 +
                    常驻打开方式）。此前这里另有一份内联副本，两处口径/上限不一致（6 vs 8），
                    且都被 .product-cards 的 320px 内部滚动裁掉第 6 条。 */}
                {productCards.length > 0 && (
                  <ArtifactCard products={productCards} onOpenFile={onOpenFile} onOpenPanel={onOpenArtifacts} onNotice={notifyError} workspace={m.workspace || workspace} />
                )}
                {productCards.length === 0 && (
                  <div className="product-cards-head">
                    <span><Icon name="folder" size={12} /> 交付产物 {deliverables.length} · 已确认 {confirmedProducts.length}</span>
                    {onOpenArtifacts && <button type="button" className="product-cards-link" onClick={() => onOpenArtifacts()} title="在右侧“产物”面板查看版本与固定">在产物面板查看</button>}
                  </div>
                )}
                {/* 未归属线索：本轮没有任何写入证据（纯读取的一轮）时，快照差异无法证明属于本轮，
                    只作线索列出，不参与"本轮产物"计数。 */}
                {leadProducts.length > 0 && (
                  <details className="product-leads">
                    <summary title="本轮没有写入台账（工具通过命令行写文件）时，快照差异无法证明文件归属；可能是并行运行或其他轮次写入的">
                      未归属线索 {leadProducts.length} · 可能来自其他运行，需人工确认
                    </summary>
                    <div className="product-leads-list">
                      {leadProducts.map((item) => (
                        <button type="button" className="product-lead" key={item.path} onClick={() => onOpenFile?.(item.path)} title={`${item.path}（未归属线索）`}>
                          <Icon name={item.icon || "file"} size={12} />
                          <span>{item.name}</span>
                          {item.sizeText && <em>{item.sizeText}</em>}
                        </button>
                      ))}
                    </div>
                    <p className="product-leads-note">这些文件在本轮前后的工作区快照里有变化，但本轮没有写入台账记录它们；同一工作区并行运行时会互相出现，请以文件树与“文件改动”页签为准。</p>
                  </details>
                )}
              </div>
            )}
            {resultTab === "changes" && fileChanges.length > 0 && (
              <div className="result-tab-panel" role="tabpanel" aria-label="文件改动">
                <div className="file-change-summary">
                  <span className="file-change-label">
                    <Icon name="folder" size={12} /> 本轮文件（{fileChanges.length}）
                    {deliverables.length ? ` · 交付 ${deliverables.length}` : ""}
                  </span>
                  {m.workspace && <small className="summary-workspace" title={m.workspace}>工作区：{m.workspace}</small>}
                  <div className="summary-products">
                    {fileChanges.map((change) => (
                      <span
                        key={change.relativePath}
                        className={changeClass(change)}
                        onClick={() => onOpenFile?.(change.relativePath)}
                        title={`${change.changeType} · ${change.confidence === "suspected" ? "疑似变更" : "已确认"} · ${change.relativePath}`}
                      >
                        <Icon name={change.changeType === "deleted" ? "trash" : "file"} size={12} /> {change.relativePath}
                      </span>
                    ))}
                  </div>
                </div>
                {/* 单一份文件清单：不再与 m.artifacts 各行重复；只保留“回滚本轮”这个真实动作 */}
                {(m.runId && rollbackableCount > 0) || onOpenChanges ? (
                  <div className="run-artifacts">
                    {m.runId && rollbackableCount > 0 && (
                      <button className="btn-xs" onClick={() => onRollbackRun?.(m.runId, fileChanges.filter((change) => change.before?.reversible).map((change) => change.relativePath))}>回滚本轮（{rollbackableCount} 项）</button>
                    )}
                    {onOpenChanges && <button className="btn-xs" onClick={() => onOpenChanges()} title="在右侧“改动”面板查看内容差异">查看内容差异</button>}
                  </div>
                ) : null}
              </div>
            )}
            {resultTab === "sources" && reviewSources.length > 0 && (
              <div className="result-tab-panel" role="tabpanel" aria-label="规范依据">
                <div className="review-source-summary">
                  <div className="file-change-label"><Icon name="shield" size={12} /> 规范依据（已读取 {reviewSources.length}）</div>
                  <div className="review-source-list">
                    {reviewSources.map((source) => (
                      <div className="review-source-row" key={source.sourceId}>
                        <strong>{source.sourceId}</strong>
                        <span title={`${source.relPath || ""}${source.rootName ? ` @ ${source.rootName}` : ""}`}>{source.title || source.relPath}</span>
                        <em className={`review-source-status ${source.status || "read"}`}>{source.status === "applied" ? "已采用" : source.status === "read-not-applied" ? "未采用" : source.status === "failed" ? "读取失败" : "已读取"}</em>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
        {memoryProposalIds.length > 0 && (
          <div className="run-result-links">
            <span className="run-result-chip muted" title={`有 ${memoryProposalIds.length} 条待审核记忆建议，在「设置 → 记忆」中确认或拒绝`}><Icon name="book" size={12} /> 记忆建议 {memoryProposalIds.length}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 运行中的 Run 摘要卡（刷新/恢复首帧只有摘要卡、还没有可归属的 assistant 时）。
 *
 * 2026-11-03 实测：运行中刷新后该卡曾被渲染成完整 RunSummary 结果卡，显示
 * 「目标未达成 / 文件变更 0 项 / 技术详情 JSON」等终态信息，被用户读成旧式
 * 结果气泡或报错。这里改为轻量状态条：运行中、已用时长、步数、等待提示；
 * 完成后实时事件会 upsert 同一张卡（run_finished）切回终态折叠条。
 */
function LiveRunSummaryBar({ m }) {
  const startedMs = Date.parse(m.startedAt || "") || 0;
  const elapsedMs = startedMs ? Math.max(0, Date.now() - startedMs) : 0;
  const steps = Number(m.stepCount || 0) || 0;
  return (
    <div className="msg system summary-msg live-run-msg" role="status" aria-live="polite">
      <div className="run-fold is-running open">
        <div className="run-fold-head" style={{ cursor: "default" }}>
          <span className="run-fold-dot running" aria-hidden="true" style={{ background: "var(--accent)" }} />
          <span className="run-fold-label">运行中</span>
          {elapsedMs > 0 && <span className="run-fold-steps">· 已用 {formatDuration(elapsedMs)}</span>}
          {steps > 0 && <span className="run-fold-steps">· {steps} 步</span>}
          <span className="run-fold-pending">正在执行，完成后自动汇总</span>
        </div>
      </div>
    </div>
  );
}

// ========== 消息组件（头部 + 无气泡长文 AI / 淡色气泡用户） ==========

/**
 * Phase B 固定答案槽（2026-12-07-007）：
 * agent_end(settledFinal) 后立即把终稿渲染在结论区；run_finished 只改过程区形态，
 * 答案槽保持同一父级/同一节点。首次挂载时若用户正在跟底，补一次贴底滚动；
 * 向上阅读时不做滚动，交给浏览器滚动锚定保持阅读位置。
 *
 * 2026-12-08（用户反馈「结论页没有打字机效果了」）：
 * 本组件原先直接 `<SafeMarkdown>` 静态渲染，finalSettled 一落定就把流式阶段那段
 * 逐字揭示整体换成静态文本——结论区因此看不到任何逐字效果。现在首次挂载时逐字揭示，
 * 揭示完再切 `SafeMarkdown`，Markdown 与分节编号等渲染能力不丢。
 * 减少动效（系统偏好或设置里关闭动效）时直接落定，不播打字机。
 */
function SettledAnswerSlot({ text, onOpenFile, artifacts, cwd, follow = true, initialShown = 0 }) {
  const ref = useRef(null);
  const currentText = String(text || "");
  const total = currentText.length;
  // 2026-12-21（方案 2026-12-21-003 / ADR 0071）：结论区恢复可感知打字机。
  // 挂载时从流式阶段已揭示的前缀（initialShown）续播，不从 0 重播；减少动效/关闭动效直接落定。
  const { instant } = useMotionGate();
  const startSeedRef = useRef(null);
  if (startSeedRef.current === null) {
    startSeedRef.current = Math.max(0, Math.min(total, Math.floor(Number(initialShown) || 0)));
  }
  const startSeed = startSeedRef.current;
  const [revealing, setRevealing] = useState(() => !instant && startSeed < total);
  const [shown, setShown] = useState(() => (instant || startSeed >= total ? total : startSeed));
  // 2026-12-10（审计 SSE-P0-4）：进度与 Markdown 解析解耦。
  // shown 逐帧推进用于字符计数；renderShown 约每 90ms 才更新一次，
  // 中间帧沿用同一棵 Markdown 元素树（useMemo 命中），不再 60fps 全量重解析。
  const [renderShown, setRenderShown] = useState(() => (instant || startSeed >= total ? total : startSeed));
  const shownRef = useRef(shown);
  const textRef = useRef(currentText);
  textRef.current = currentText;
  const prevTextRef = useRef(currentText);
  const lastParseAtRef = useRef(0);

  // 揭示途中切到「关闭动效」/系统减少动效：立即全文，不残留动画。
  useEffect(() => {
    if (!instant) return;
    shownRef.current = total;
    setShown(total);
    setRenderShown(total);
    setRevealing(false);
  }, [instant, total]);

  // 终稿文本变更（例如 run_finished 补 1 字）：同前缀增长从当前进度继续打新增部分；
  // 非前缀改写/缩短直接全文，不重播。
  useEffect(() => {
    const prev = prevTextRef.current;
    if (currentText === prev) return;
    prevTextRef.current = currentText;
    if (currentText.startsWith(prev)) {
      if (!instant && total > shownRef.current) setRevealing(true);
      return;
    }
    shownRef.current = total;
    setShown(total);
    setRenderShown(total);
    setRevealing(false);
  }, [currentText, total, instant]);

  useEffect(() => {
    if (!revealing || instant) return undefined;
    if (shownRef.current >= total) {
      setRevealing(false);
      return undefined;
    }
    let raf = 0;
    let last = performance.now();
    lastParseAtRef.current = last;
    const rhythm = {};
    const tick = (now) => {
      const elapsedMs = Math.max(1, now - last);
      last = now;
      const current = Math.min(shownRef.current, total);
      const remaining = total - current;
      if (remaining <= 0) {
        setRevealing(false);
        return;
      }
      const count = 计算展示字符数({
        remaining,
        elapsedMs,
        pending: textRef.current.slice(current),
        state: rhythm,
        normalPerSecond: TYPEWRITER_CONCLUSION_NORMAL_PER_SECOND,
        catchUpWindowSeconds: TYPEWRITER_CONCLUSION_CATCH_UP_WINDOW_SECONDS,
      });
      const next = Math.min(total, current + Math.max(0, count));
      shownRef.current = next;
      setShown(next);
      // 完成时必刷；其余帧按 90ms 节流重解析。
      if (next >= total || now - lastParseAtRef.current >= 90) {
        lastParseAtRef.current = now;
        setRenderShown(next);
      }
      if (next < total) {
        raf = 调度流式帧(tick);
      } else {
        setRevealing(false);
      }
    };
    raf = 调度流式帧(tick);
    return () => raf();
  }, [revealing, instant, total]);
  // 揭示走完（或终稿长度在揭示中变化）后切静态 Markdown；
  // 条件不再依赖 shouldReveal，保证 revealing 一定会收敛。
  useEffect(() => {
    if (revealing && total > 0 && shown >= total) setRevealing(false);
  }, [revealing, shown, total]);
  useLayoutEffect(() => {
    if (!follow) return undefined;
    const el = ref.current;
    if (!el) return undefined;
    const scroller = el.closest(".chat-body");
    if (!scroller) return undefined;
    let stopped = false;
    let lastTop = scroller.scrollTop;
    // 2026-12-11：逐字揭示期间的内容增高同样是程序化跟底；裸写 scrollTop 会被
    // `.chat-body` 的 scroll-behavior:smooth 动画化，揭示进度与视口不同步。
    const toBottom = () => { if (!stopped) scrollToInstant(scroller, scroller.scrollHeight); };
    // 同步贴底一次；其后由 ResizeObserver 在内容增高时补底。
    toBottom();
    let observer = null;
    try {
      observer = new ResizeObserver(toBottom);
      observer.observe(el);
    } catch {}
    // 用户上滑即交还滚动控制权，不再整段揭示期间锁死滚动条。
    const onScroll = () => {
      const top = scroller.scrollTop;
      if (top + 2 < lastTop) stopped = true;
      lastTop = top;
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer?.disconnect();
      scroller.removeEventListener("scroll", onScroll);
    };
    // 只在揭示态变化时建立跟随，不再依赖逐帧 shown 重建观察器。
  }, [follow, revealing]);
  // 揭示片段的 Markdown 元素树按 renderShown 缓存：中间帧不重建 DOM，排版不闪烁。
  const revealSlice = currentText.slice(0, Math.min(renderShown, total));
  const revealNode = useMemo(() => (
    <div data-final-revealing="true"><SafeMarkdown text={closeUnterminatedMarkdown(revealSlice)} onOpenFile={onOpenFile} artifacts={artifacts} cwd={cwd} /></div>
  ), [revealSlice, onOpenFile, artifacts, cwd]);
  return (
    <div className="tl-list tl-list-replies" data-final-answer-slot="true" data-final-settle-follow={String(follow)} ref={ref}>
      <div className="textblock flow-markdown assistant-final-answer">
        {revealing
          // 2026-12-08（用户要求）：揭示期也按 Markdown 渲染，让标题/粗体/列表逐字出现。
          // 2026-12-10（审计 SSE-P0-4）：改用低频重解析的元素树（revealNode），
          // 中间帧沿用上一份 DOM，不再每帧全量解析。
          ? revealNode
          : <SafeMarkdown text={currentText} onOpenFile={onOpenFile} artifacts={artifacts} numberSections cwd={cwd} />}
      </div>
    </div>
  );
}


function Message({ m, phase, model, onToggleTool, expandedToolIds = EMPTY_TOOL_IDS, onOpenFile, onMemoryApprove, onMemoryReject, onRollbackRun, onOpenRunChanges, onOpenRunArtifacts, onOpenSubagent, onAskAnswered, onAskExpired, onApprovalResolved, onResend, onEditMessage, onForkMessage, onRegenerate, onSwitchVersion, isLastAssistant = false, versionSwitching = false, composerStatusVisible = false, index, prevRole, clientId, threadId, sessionId = "", workspace = "", runSummary = null, executionFlow = null, runEvents = null, pendingToolProgress = null, onNeedRunEvents = null, onOpenSettings, unifiedComposer = false }) {
  // 会话流 v3 开关（计划 2026-11-14-001）。Message 与 ChatPanel 是两个同级组件，
  // 开关必须在各自作用域内读取；此前只在 ChatPanel 里声明，导致打开会话即
  // "transcriptV3 is not defined" 被错误边界捕获。
  const transcriptV3 = flag("transcriptV3");
  // 过程组详细/简洁（计划 2026-12-07-001 批次 1a，用户 2026-12-07）：开 = 过程组全部展开不自动收起（旧行为）。
  const processGroupDetail = flag("processGroupDetail");
  if (m.role === "system") {
    if (m.summary) {
      const runId = m.runId || null;
      // 运行中（含刷新恢复的 streaming 卡）走轻量状态条，不显示终态结果卡内容。
      if (m.runStatus === "running" || m.status === "streaming") {
        return <LiveRunSummaryBar m={m} />;
      }
      return (
        <RunSummary
          m={m}
          workspace={workspace}
          onOpenFile={onOpenFile}
          onRollbackRun={onRollbackRun}
          onOpenChanges={onOpenRunChanges ? () => onOpenRunChanges(runId) : undefined}
          onOpenArtifacts={onOpenRunArtifacts ? () => onOpenRunArtifacts(runId) : undefined}
        />
      );
    }
    return (
      <div
        className={`msg system${m.transient ? " transient" : ""}${m.leaving ? " is-leaving" : ""}`}
        data-notice-id={m.transient ? m.id : undefined}
      >
        <div className="bubble">
          {m.text}
          {m.memoryProposal && (
            <div className="memory-proposal-card" role="note">
              <div><strong>{m.memoryProposal.section}</strong>：{m.memoryProposal.content}</div>
              {m.memoryProposal.status === "pending" ? (
                <><button className="btn-xs primary" onClick={() => onMemoryApprove?.(m.memoryProposal.id)}>确认写入记忆</button><button className="btn-xs" onClick={() => onMemoryReject?.(m.memoryProposal.id)}>拒绝</button></>
              ) : <span className="memory-proposal-state">{m.memoryProposal.status === "approved" ? "✓ 已写入" : "未写入"}</span>}
            </div>
          )}
        </div>
      </div>
    );
  }
  const isUser = m.role === "user";
  // 2026-11-11-005：引用在输入区以 token 承载，发送时再展开成 `@文件[…]` 写进消息文本。
  // 因此用户气泡要反过来做一次“标记 → chip”：正文去掉结构化标记，chip 显示短名，
  // 否则气泡里会重新冒出被刻意隐藏的长路径。按 kind+target 去重（历史引用 id 与解析 id 算法不同）。
  const bubbleReferences = isUser
    ? [...(Array.isArray(m.references) ? m.references : []), ...parseReferenceMarkers(m.text || ""), ...parseAgentMentions(m.text || "")]
      .filter((item, itemIndex, arr) => arr.findIndex((x) => `${x.kind}:${x.target}` === `${item.kind}:${item.target}`) === itemIndex)
    : [];
  const bubbleText = isUser ? stripReferenceMarkers(m.text || "") : m.text;
  const blocks = m.blocks || [];
  const streaming = m.status === "streaming";
  const authoritativeFinalTextRaw = String(
    m.authoritativeFinalText
      || m.finalText
      || runSummary?.finalText
      || [...(Array.isArray(runSummary?.events) ? runSummary.events : [])].reverse().find((event) => event?.type === "assistant_final" && String(event?.data?.text || "").trim())?.data?.text
      || "",
  ).trim();
  // 模型偶尔把 <ask_user .../> 等工具意图写进正文；不能当成果渲染。
  const authoritativeFinalText = stripAnswerPrefill(stripToolMarkup(authoritativeFinalTextRaw));
  const toolMarkupStripped = Boolean(authoritativeFinalTextRaw && hasToolMarkup(authoritativeFinalTextRaw) && !authoritativeFinalText);
  // 2026-12-19 终态决策卡（ADR 0066）：SSE 实时写入 m.nextActions；刷新后从 runSummary 快照/事件重建。
  const finalNextActions = useMemo(() => {
    if (Array.isArray(m.nextActions) && m.nextActions.length) return m.nextActions;
    if (Array.isArray(runSummary?.finalNextActions) && runSummary.finalNextActions.length) return runSummary.finalNextActions;
    const event = [...(Array.isArray(runSummary?.events) ? runSummary.events : [])].reverse()
      .find((item) => item?.type === "assistant_final" && Array.isArray(item?.data?.nextActions));
    return Array.isArray(event?.data?.nextActions) ? event.data.nextActions : [];
  }, [m.nextActions, runSummary]);
  const triggerNextAction = (action) => {
    if (!action) return;
    if (action.kind === "reply" && action.prompt) { onResend?.(action.prompt); return; }
    if (action.kind !== "app_action") return;
    if (action.action === "open_artifacts") onOpenRunArtifacts?.(runSummary?.runId || m.runId);
    else if (action.action === "open_settings") onOpenSettings?.();
    else if (action.action === "continue_goal") onResend?.("继续推进当前目标");
  };
  const nextActionsNode = (!streaming && authoritativeFinalText && finalNextActions.length && flag("nextActionCard")) ? (
    <div className="next-action-chips" role="group" aria-label="后续操作建议">
      {finalNextActions.map((action) => (
        <button
          key={action.id || action.label}
          type="button"
          className={`next-action-chip${action.recommended ? " is-recommended" : ""}`}
          onClick={() => triggerNextAction(action)}
          title={action.kind === "reply" ? "点击发送该内容" : "打开对应面板"}
        >
          {action.label}
        </button>
      ))}
    </div>
  ) : null;
  // 本轮展示投影只算一次：结论内嵌产物与结果卡（tab）共用，避免重复归约事件流。
  const runCardSource = useMemo(
    () => (runSummary ? { ...runSummary, authoritativeFinalText } : null),
    [runSummary, authoritativeFinalText],
  );
  const runCardView = useMemo(
    () => (runCardSource ? projectLegacyRunSummary(runCardSource, Array.isArray(runCardSource.events) ? runCardSource.events : []) : null),
    [runCardSource],
  );
  // 结论里可点击的产物：交付物优先，其余文件改动跟随；同一路径只留一条。
  const answerArtifacts = useMemo(() => artifactsFromView(runCardView), [runCardView]);
  // 本轮改动（P2-1）：Run 展示投影里的 changes（去内部角色），供结论旁的「改动卡」使用。
  const runChanges = useMemo(() => {
    const list = Array.isArray(runCardView?.changes) ? runCardView.changes : [];
    // 2026-12-15-006：投影里的改动字段是 relativePath / changeType，RunChangesCard 消费 path / status，
    // 在这里做一次归一映射，避免「本轮文件变更」卡片因缺 path 永远不渲染。
    return list
      .filter((change) => change?.role !== "internal" && (change?.relativePath || change?.path))
      .map((change) => ({
        ...change,
        path: String(change?.relativePath || change?.path || ""),
        status: change?.changeType || change?.status || "",
      }));
  }, [runCardView]);
  // F-I-5：同一文件已由 ArtifactCard 展示时不再在 RunChangesCard 重复列出；
  // 全部重合时保留 ArtifactCard 头部的「查看 diff」操作，审批/错误提示照常独立渲染。
  const artifactChangeSplit = useMemo(
    () => splitChangesAgainstArtifacts(runChanges, answerArtifacts || []),
    [runChanges, answerArtifacts],
  );
  // 最后一段文本块：无论最终答复是否已单独渲染，都不折进“执行过程”
  let lastTextBlockIndex = -1;
  blocks.forEach((block, index) => { if (block?.type === "text") lastTextBlockIndex = index; });
  let finalTextBlockIndex = -1;
  if (authoritativeFinalText) {
    const normalizedFinal = authoritativeFinalText.replace(/\s+/g, " ").trim();
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const blockText = blocks[i]?.type === "text" ? String(blocks[i].text || "").replace(/\s+/g, " ").trim() : "";
      if (blockText && (blockText === normalizedFinal || blockText.endsWith(normalizedFinal) || normalizedFinal.endsWith(blockText))) {
        finalTextBlockIndex = i;
        break;
      }
    }
  }
  // 终稿边界：只有权威终稿匹配到的文本块才从时间流隐藏并单独渲染。
  // 没有权威终稿时不再把最后一段进度文本升级为“答案”（这是“think 变成果”的主因）。
  const finalAnswerBlockIndex = finalTextBlockIndex;
  const replaceLegacyFinalCandidate = false;
  // B02 回答详细程度：唯一答案出口在消息气泡，因此收窄只作用于此处，且只在非流式时生效。
  const answerDetail = useAppearance().answerDetail;
  const [answerExpanded, setAnswerExpanded] = useState(false);
  // 总结已经覆盖最终答复时只保留总结，避免同一段文字出现两次。
  const summaryCoversFinal = (() => {
    const summary = String(runSummary?.completion?.summary || m.completion?.summary || "").replace(/\s+/g, " ").trim();
    const final = String(authoritativeFinalText || "").replace(/\s+/g, " ").trim();
    return Boolean(summary && final && final.length > 20 && summary.includes(final));
  })();
  // v0.12.8：最后一条助手消息按需读取“第 N / M 版”；读取失败静默隐藏，不影响回答展示。
  const [versions, setVersions] = useState(null);
  useEffect(() => {
    if (!isLastAssistant || !m.entryId || !sessionId || streaming) { setVersions(null); return undefined; }
    let cancelled = false;
    getSessionMessageVersions(sessionId, m.entryId)
      .then((result) => { if (!cancelled) setVersions(result?.ok && result.total > 1 ? result : null); })
      .catch(() => { if (!cancelled) setVersions(null); });
    return () => { cancelled = true; };
  }, [isLastAssistant, m.entryId, sessionId, streaming, m.id]);
  const clampAnswer = (value) => {
    const lines = String(value || "").split(/\r?\n/).filter((line) => line.trim());
    return answerDetail === "brief" && !answerExpanded && lines.length > 3 ? `${lines.slice(0, 3).join("\n")}\n\n…` : value;
  };
  const answerClamped = answerDetail === "brief" && String(authoritativeFinalText || "").split(/\r?\n/).filter((line) => line.trim()).length > 3;
  const isTaskActivity = !isUser && Boolean(m.runId || runSummary || executionFlow);
  // 本轮是否被中断：本地标记只管当下，刷新/切回会话后靠 Run 终态
  const runInterrupted = /^(cancelled|aborted)$/.test(String(runSummary?.runStatus || m.runStatus || ""));
  const isTaskLive = streaming || Boolean(executionFlow?.running) || LIVE_RUN_STATUSES.has(String(runSummary?.runStatus || ""));
  // Phase B：agent_end(settledFinal) 后，终稿立即放进固定答案槽；run_finished 只改过程区形态。
  const showSettledAnswer = Boolean(transcriptV3 && m.finalSettled && String(authoritativeFinalText || "").trim());
  const normalizedFinalText = String(authoritativeFinalText || "").replace(/\s+/g, " ").trim();
  // 模型已结束但 Run 还在验收/发布产物：过程区仍展开，但标签必须是“收尾中”，
  // 不能再显示“实时”，否则用户会以为任务还在生成。
  const isTaskFinishing = Boolean(executionFlow?.finishing);
  // 本轮耗时：保留「已运行 xx」这条信息，但去掉运行框/折叠头（只留一行无框小字）。
  // 运行中按秒自增；结束后固定为实测用时（Run 轨迹的 durationMs 优先）。
  const [clockNow, setClockNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isTaskLive) return undefined;
    setClockNow(Date.now());
    const timer = window.setInterval(() => setClockNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isTaskLive]);
  const processBlockTypes = new Set(["thinking", "tool", "subagent", "pipeline", "ask", "approval", "process_note", "browser-steps"]);
  // 模型发言（text）不再归入过程区：它是这一小节的结论，必须留在消息正文里。
  // 过去只有"最后一个文本块"能留在外面，于是每写一段新小结，上一段就被折进
  // "思考与工具过程"，折叠后整轮只剩最终答复。现在只把思考、工具、审批、
  // 子代理与系统提醒收进可折叠的过程区。
  const isProcessBlock = (block) => Boolean(block) && processBlockTypes.has(block.type);
  const foldedProcessBlocks = blocks.filter(isProcessBlock);
  const lastThinkingBlockIndex = foldedProcessBlocks.reduce((last, block, blockIndex) => block.type === "thinking" ? blockIndex : last, -1);
  // 权威终稿若与某个文本块对应，该块由"最终答复"通道单独渲染，避免重复一份。
  // v3：最终答复不再走「隐藏文本块 + 单独渲染总结卡」的双通道，而是作为正文常显在折叠体外，
  // 因此不隐藏该文本块（否则 v3 下终稿会消失）。
  const hiddenFinalTextIndex = transcriptV3
    ? -1
    : (authoritativeFinalText && !streaming && finalTextBlockIndex >= 0 ? finalTextBlockIndex : -1);
  const visibleBlocks = blocks.filter((block, blockIndex) => {
    if (block?.type === "message_boundary" || isProcessBlock(block)) return false;
    return blockIndex !== hiddenFinalTextIndex;
  });
  // ---- 会话流改版（落地文档 2026-10-31-001）：Run 轮次走整轮折叠新路径（已转正，无开关）----
  // Review 轮次保留旧渲染（RunSummary 结果卡含审查依据页签）；纯问答消息（无 runId）走旧文本路径。
  const timelinePath = !isUser && Boolean(m.runId)
    && !/^review$/i.test(String(m.runMode || m.task?.mode || ""));
  // 事件源（精修计划 F7）：anchor 轮优先实时流 executionFlow.events——运行中秒数、
  // 当前动作与工具 run 状态点才能实时更新；历史/非 anchor 轮回退 runSummary.events。
  // 事件源优先级：实时执行流 → 服务端 Run 摘要事件 → 客户端缓存的 Run 持久事件。
  // 最后一级是本轮新增：历史首屏不带 events，切回已结束会话时用它恢复逐轮结构。
  const timelineEventsSource = timelinePath
    ? (Array.isArray(executionFlow?.events) && executionFlow.events.length
      ? executionFlow.events
      : (Array.isArray(runSummary?.events) && runSummary.events.length
        ? runSummary.events
        : (Array.isArray(runEvents) ? runEvents : [])))
    : [];
  // 本轮用量：与「执行过程」同一事件源归约，折叠头不承载 token，放在总结页脚（DESIGN §6.1）。
  // 批次 4 / C1：追加「重试 k 次」——同工具同参数连续调用且前次失败才计，无重试不显示。
  const timelineUsageText = useMemo(() => {
    if (!timelinePath || !timelineEventsSource.length) return "";
    const totals = summarizeTurnMetrics(reduceTurnMetrics(timelineEventsSource));
    return [
      totals.turnCount ? `${totals.turnCount} 轮` : "",
      Number.isFinite(totals.input) ? `输入 ${formatTokenCount(totals.input)} tokens` : "",
      Number.isFinite(totals.output) ? `输出 ${formatTokenCount(totals.output)} tokens` : "",
      Number.isFinite(totals.context) ? `上下文 ${formatTokenCount(totals.context)}` : "",
      formatRetryText(countToolRetries(timelineEventsSource)),
    ].filter(Boolean).join(" · ");
  }, [timelinePath, timelineEventsSource]);
  const runTraceForTimeline = useMemo(
    () => (timelinePath && timelineEventsSource.length ? reduceRunTrace(timelineEventsSource, m.runId) : null),
    [timelinePath, timelineEventsSource, m.runId],
  );
  // 终稿之后的块不再进入过程流：模型偶尔会在终稿后继续输出思考或正文，
  // 渲染出来就是"结论下面又跑一轮"和第二份结论（2026-11-18 用户反馈）。
  const timelineBlocks = useMemo(() => {
    if (!timelinePath) return [];
    const stopIndex = finalTextBlockIndex >= 0 ? finalTextBlockIndex : -1;
    return blocks.filter((block, blockIndex) => (
      blockIndex !== hiddenFinalTextIndex && (stopIndex < 0 || blockIndex <= stopIndex)
    ));
  }, [timelinePath, blocks, hiddenFinalTextIndex, finalTextBlockIndex]);
  const runTimeline = useMemo(
    () => (timelinePath ? buildRunTimeline({ blocks: timelineBlocks, trace: runTraceForTimeline }) : []),
    [timelinePath, timelineBlocks, runTraceForTimeline],
  );
  // 折叠头「N 步」只数真实过程条目：turn-divider 是轮次边界，不是一步（否则每轮 +1）。
  const runTimelineStepCount = useMemo(
    () => (Array.isArray(runTimeline) ? runTimeline.filter((item) => item?.kind !== "turn-divider").length : 0),
    [runTimeline],
  );
  // 过程按 turn 分组（PRD R3 / DESIGN §6.1，决策 B1）：多轮 Run 在时间流里插入轮次分隔行；
  // 单轮 / 无轮次信息时原样返回（不改变既有形态）。步数仍按未分组条目计算。
  const runTimelineView = useMemo(
    () => (timelinePath ? assignTimelineTurns(runTimeline, timelineEventsSource) : []),
    [timelinePath, runTimeline, timelineEventsSource],
  );
  // v3：把时间流切成「过程组 / 独立条目」。组头承载活动摘要（阶段 5，对标 DSH process-groups）。
  const runTimelineSegments = useMemo(
    () => (transcriptV3 && timelinePath ? buildProcessSegments(runTimelineView, { running: isTaskLive }) : null),
    [transcriptV3, timelinePath, runTimelineView, isTaskLive],
  );
  // R4（计划 2026-12-07-001）：用户手动展开/收起过的过程组，本轮内不再自动收起。
  // key = 消息 id + 组 id；放在父级 Map 而不是组件 state——组 id 因边界拆分变化导致
  // ProcessGroup 重挂载时状态也不丢（复审 P0-A 的落点之一）。值三态：true=手动开、
  // false=手动关、undefined=未动过（按 active/settled 默认落定）。
  const groupManualOpenRef = useRef(new Map());
  // 简洁运行态（计划 2026-12-07-010 §3.1）：v3 + 非详细模式 + 运行中 → 活动轮挂一条
  // 原地滚动替换的活动行（思考 → 运行命令 → 写入材料…），明细由计数行展开；
  // 全局「已 N 步 · 查看完整过程」入口已移除（每轮计数行即入口）。
  const liveCompact = Boolean(transcriptV3 && !processGroupDetail && isTaskLive && runTimelineSegments);
  // 2026-11-12：结构化小节（标题/表格/列表/长论述）不是「过程」，不能收进折叠体——
  // 从时间流里挑出来放到折叠体外按原顺序渲染，折叠体只留真正的过程（思考/工具/播报）。
  // 注意：失败/取消轮仍必须默认折叠（既有规范），所以不能靠「默认展开」绕过。
  // 2026-11-15-002：二分下沉到 splitRunTimelineSections（纯函数，可测）——
  //   运行中整条时间流直铺、不外提（旧实现会把中途过程文本立刻搬到消息底部）；
  //   收尾后只外提「最后一次过程条目之后」的结论小节，中段结构化文本留在过程原位。
  // （基线路径使用；v3 有自己的折叠归属机制，见 renderTimeline 段的 transcriptV3 门禁。）
  const { foldTimelineItems, liftedTimelineItems } = useMemo(() => {
    if (!timelinePath) return { foldTimelineItems: [], liftedTimelineItems: [] };
    return splitRunTimelineSections(runTimelineView, { live: isTaskLive });
  }, [timelinePath, runTimelineView, isTaskLive]);
  // v3 段落拆分（2026-11-15 用户口径 + 2026-11-17-001 方案融合远端「小节沉底」）：
  //   折叠体内 = 过程组 + 过程旁白；折叠体外 = 结构化小节（lifted）+ 最终答复。
  // 最终答复识别：优先用投影层 finalTextBlockIndex（block id 对齐），对不上回退"最后一个 text 条目"。
  // 2026-12-08 第六轮：回退只在整轮结束后生效——运行中还没有终稿，最后一段文本是这一轮的小结旁白，
  // 不能当成终稿排除出过程区（否则该轮旁白消失、无旁白的轮又被合并成一块，就是"每轮总结全挤在一起"）。
  // lifted 小节（远端 splitRunTimelineSections 外提项）在 v3 下同样归折叠体外，并从折叠体内剔除防重复；
  // 终稿本身也会被远端逻辑算进 lifted，需从 liftedOutside 里排除（终稿由 outside 单独渲染）。
  // 2026-12-21（方案 2026-12-21-003 / ADR 0071）：结论槽已接管终稿时，流式区（turnBlocks / liftedOutside）
  // 不再重复渲染同一段终稿文本块；匹配口径与 finalTextBlockIndex 相同（空白归一化互为前缀/相等），
  // 无匹配时排除末个 text 条目兜底；覆盖 isTaskLive=true 的收尾窗口（不依赖流式块 id）。
  const finalTextItemsToHide = useMemo(() => {
    if (!showSettledAnswer || !normalizedFinalText) return new Set();
    const textItems = (runTimelineView || []).filter((item) => item?.kind === "text");
    if (!textItems.length) return new Set();
    const matched = textItems.filter((item) => {
      const value = String(item?.text || "").replace(/\s+/g, " ").trim();
      return Boolean(value) && (value === normalizedFinalText || value.endsWith(normalizedFinalText) || normalizedFinalText.endsWith(value));
    });
    const target = matched.length
      ? matched[matched.length - 1]
      : [...textItems].reverse().find((item) => !isNarrationText(item?.text));
    return new Set(target ? [String(target.id)] : []);
  }, [showSettledAnswer, normalizedFinalText, runTimelineView]);
  const v3SegmentSplit = useMemo(() => {
    if (!transcriptV3 || !runTimelineSegments) return null;
    const isTextItem = (segment) => segment?.type === "item" && segment.item?.kind === "text";
    const liftedIds = new Set((liftedTimelineItems || []).map((item) => String(item.id)));
    const finalBlockId = finalTextBlockIndex >= 0 ? String(blocks[finalTextBlockIndex]?.id || "") : "";
    let finalItemId = finalBlockId;
    if (!finalItemId && !isTaskLive && !showSettledAnswer) {
      const texts = runTimelineSegments.filter(isTextItem);
      finalItemId = texts.length ? String(texts[texts.length - 1].item.id) : "";
    }
    const isLiftedSegment = (segment) => segment?.type === "item" && liftedIds.has(String(segment.item?.id || ""));
    return {
      finalItemId,
      inside: runTimelineSegments.filter((segment) => !isLiftedSegment(segment) && !(isTextItem(segment) && String(segment.item.id) === finalItemId)),
      outside: runTimelineSegments.filter((segment) => isTextItem(segment) && String(segment.item.id) === finalItemId),
      liftedOutside: (liftedTimelineItems || []).filter((item) => String(item.id) !== finalItemId && !finalTextItemsToHide.has(String(item.id))),
    };
  }, [transcriptV3, runTimelineSegments, liftedTimelineItems, finalTextBlockIndex, blocks, isTaskLive, finalTextItemsToHide, showSettledAnswer]);
  // 计划 2026-12-07-007 批次 A + 010 §3.1：按轮渲染（旁白直铺 + 计数行 + 轮摘要行 + 轮明细）。
  // 轮归属写在条目上（assignTimelineTurns），这里按轮切块并按旁白分段合并
  // （有旁白的轮各自成块，无旁白续轮并入上一块），
  // 沿用 v3SegmentSplit 的归属口径：外提小节（lifted）与最终答复不进过程区；turn-divider 不渲染。
  const turnManualOpenRef = useRef(new Map());
  // 手动开合只存 ref（跨重挂载保留）；这里加一个版本号让父级能重算
  // “活动轮明细是否展开”，从而在「明细展开」与「Run 级活动行」之间互斥。
  const [, setTurnManualVersion] = useState(0);
  const turnBlocks = useMemo(() => {
    if (!transcriptV3 || !timelinePath) return null;
    const liftedIds = new Set((liftedTimelineItems || []).map((item) => String(item.id)));
    const finalItemId = String(v3SegmentSplit?.finalItemId || "");
    const items = (runTimelineView || []).filter((item) => (
      item?.kind !== "turn-divider"
      && !liftedIds.has(String(item.id))
      && !finalTextItemsToHide.has(String(item.id))
      && !(item?.kind === "text" && String(item.id) === finalItemId)
    ));
    // 旁白 / 工具 / 计数行文案与轮明细组结构一并算好（渲染期不再重算，避免流式期间每帧重建分段）。
    // 2026-12-08 第六轮（ZCode 1:1）：每段旁白单独成块、与它引出的工具/计数行同块渲染；
    // 旁白在计数行上方直铺（运行中加粗），工具/思考/交互进折叠明细。
    return mergeSimilarTurns(groupTimelineByTurn(items)).map((block) => {
      // 2026-12-08：只有短进度播报算“轮旁白”直铺；结构化/长论述（isNarrationText=false）
      // 留在轮明细里随轮折叠，避免中段结论与最终答复在消息里出现两份“结论”。
      const isNarration = (item) => item?.kind === "text"
        && String(item.text || "").trim()
        && isNarrationText(item.text);
      const narrationItems = block.textItems.filter(isNarration);
      const bodyItems = block.items.filter((item) => !isNarration(item));
      return {
        ...block,
        narrationItems,
        bodyItems,
        countText: turnCallCountText(block.processItems),
        summary: turnSummaryText(block.processItems),
        summaryParts: turnSummaryParts(block.processItems),
        // 合并块恒为「已关闭轮」，因此 segments 固定 running:false（不出现 active 组头「正在…」）；
        // 轮内组只渲染组体（headless），组结构按轮内过程条目重算。
        segments: buildProcessSegments(bodyItems, { running: false }),
      };
    });
  }, [transcriptV3, timelinePath, runTimelineView, liftedTimelineItems, v3SegmentSplit, finalTextItemsToHide]);
  // 批次 B（D10）：回合耗时（turn_started → turn_ended）供思考行显示「本回合耗时 N 秒」；
  // 运行中未结束的回合按 startedAt 实时推算，取不到时间戳时回退既有「N 字」。
  const turnDurations = useMemo(() => {
    const map = new Map();
    if (!timelinePath) return map;
    for (const turn of reduceTurnMetrics(timelineEventsSource)) {
      if (!turn?.index) continue;
      map.set(turn.index, {
        ms: Number.isFinite(turn.durationMs) ? turn.durationMs : null,
        startedAt: turn.startedAt || null,
      });
    }
    return map;
  }, [timelinePath, timelineEventsSource]);
  const thinkingTimeTextOf = (item) => {
    // 边界分轮时 item.turn 是本地轮号，只有 eventTurn（服务端绝对回合号）能查耗时表；
    // 拿不到 eventTurn 就退回字数，绝不能用本地轮号误命中别的回合。
    const turnKey = item?.turnSource === "boundary" ? item?.eventTurn : item?.turn;
    const info = turnDurations.get(Number(turnKey) || 0);
    if (!info) return item?.timeText || "";
    const liveMs = isTaskLive && info.ms == null && info.startedAt
      ? clockNow - Date.parse(info.startedAt)
      : null;
    return thinkingTimeText({ durationMs: info.ms != null ? info.ms : liveMs, fallbackText: item?.timeText || "" });
  };
  // 「已运行 xx」：运行中按 startedAt 实时累加，结束后用实测总时长。
  // 不能整轮隐藏——用户需要一眼看到这一轮跑了多久；也不能再包回运行框。
  //
  // 历史轮兜底：服务端 listRuns 的 includeEvents 默认只给"活跃 Run + 列表第一条"带 events，
  // 切回旧会话时 runTraceForTimeline 为 null，此前会导致整条"已运行"消失。
  // 回退链：trace → runSummary（含 durationMs/起止）→ 消息自带的 startedAt/finishedAt。
  const runElapsedMs = timelinePath
    ? resolveRunElapsedMs({ live: isTaskLive, now: clockNow, trace: runTraceForTimeline, runSummary, message: m })
    : 0;
  const timelineCompletion = runCardView?.outcome || runSummary?.completion || null;
  // 本轮结语以模型终稿为准：完成摘要在推断来源下由终稿生成，历史会话可能是工具结构化产物。
  // 只有终稿不可用（未匹配到时间流文本块/缺失）时才退回完成摘要。
  const timelineSummaryText = String(timelineCompletion?.summary || "").trim();
  const timelineFinalText = !streaming ? authoritativeFinalText : "";
  const finalTextIsSummary = Boolean(timelineFinalText && finalTextBlockIndex >= 0);
  // 结论块的唯一优先来源是模型终稿：即使终稿没能和时间流里的文本块对上（历史/重试差异），
  // 也直接用它作为「整体结论」，而不是退化成一句被压缩过的完成摘要。
  const timelineSummarySource = timelineFinalText || timelineSummaryText;
  const summaryParts = useMemo(
    () => (timelinePath
      ? splitCompletionSummary(finalTextIsSummary ? "" : timelineSummarySource, finalTextIsSummary ? timelineFinalText : "")
      : { what: "", conclusion: "", detail: "" }),
    [timelinePath, finalTextIsSummary, timelineFinalText, timelineSummarySource],
  );
  // 总结展示条件：终稿已从时间流隐藏（匹配到文本块）→ 用终稿渲染；否则终稿/完成摘要存在即渲染。
  const showTimelineSummary = timelinePath && !streaming && (finalTextIsSummary || Boolean(timelineSummarySource));
  const runInterruption = m.interruption || runSummary?.interruption || null;
  const finalAnswerMissing = !streaming && !authoritativeFinalText && (
    runInterruption?.kind === "final_text_missing"
    || toolMarkupStripped
    || (Array.isArray(timelineCompletion?.incomplete) && timelineCompletion.incomplete.includes("final_answer_missing"))
  );
  const timelineActionNeeded = timelinePath && runCardView ? (() => {
    if (runInterruption?.kind === "final_text_missing") return null;
    if (runInterruption?.kind === "provider_auth") return { kind: "failed", text: runInterruption.label || "模型鉴权失败，请更新 API Key" };
    if (runInterruption?.kind === "provider_config") return { kind: "failed", text: runInterruption.label || "模型配置不兼容，本轮未执行" };
    if (runInterruption?.kind === "service_restart") return { kind: "cancelled", text: runInterruption.label || "服务重启导致中断，可继续" };
    if (runInterruption?.kind === "budget_hard") return { kind: "partial", text: runInterruption.label || "已达回合上限，进入受限收尾" };
    if (runInterruption?.kind === "pipeline_timeout") return { kind: "failed", text: runInterruption.label || "流水线超时，未产出终稿" };
    if (runInterruption?.kind === "watchdog") return { kind: "failed", text: runInterruption.label || "模型无响应，已自动中止" };
    if (runCardView.lifecycle === "waiting_approval") return { kind: "approval", text: runCardView.progress?.waitingReason || "等待你审批后继续" };
    if (runCardView.lifecycle === "waiting_user") return { kind: "ask", text: runCardView.progress?.waitingReason || "等待你回答后继续" };
    if (timelineCompletion?.status === "blocked") return { kind: "blocked", text: "有受阻项需要你先处理" };
    if (timelineCompletion?.status === "partial") return { kind: "partial", text: "有未完成项，需要你决定是否继续" };
    if (runCardView.lifecycle === "failed") return { kind: "failed", text: "本轮失败，可重试或调整要求" };
    if (runCardView.lifecycle === "cancelled" || timelineCompletion?.status === "cancelled") return { kind: "cancelled", text: "本轮已中断，已保留生成到一半的内容；可以重新发送、补充要求，或直接继续提问。" };
    return null;
  })() : null;
  // ask / 审批只在未决时常驻；已回答 / 已过期 / 已决后从消息流移除
  // （结果已在事件流与总结里体现，不能继续显示答题卡）。
  const timelineInteractionItems = timelinePath
    ? runTimeline.filter((item) => {
      const block = item.block || {};
      if (item.kind === "ask") return !block.answer && !block.expired;
      if (item.kind === "approval") return !block.decision;
      return false;
    })
    : [];
  // 折叠头终态与文案（规范 §2.1 + ADR 0014）：折叠的是过程，答案与可执行动作留在折叠体外。
  // 运行中不渲染折叠头（直铺时间流），因此这里只处理终态。
  const runFold = describeRunFold({
    interrupted: runInterrupted,
    // 兜底：历史轮可能没有 runCardView（详情未加载），此时按 Run 状态判定失败，
    // 否则缺 runSummary 的失败轮会显示成「已完成」（审查报告 P2-6）。
    failed: runCardView?.lifecycle === "failed"
      || String(runSummary?.runStatus || m.runStatus || "").toLowerCase() === "failed",
    risky: timelineCompletion?.status === "blocked" || timelineCompletion?.status === "partial",
    elapsedMs: runElapsedMs,
  });
  const runFoldPending = timelineInteractionItems.length
    ? (timelineInteractionItems.some((item) => item.kind === "approval") ? "等待你审批" : "等待你回答")
    : "";
  // 老轮次展开时再按需加载 Run 事件（最近 3 个已由 ChatPanel 预取）。
  const requestRunEventsOnOpen = m.runId && !runEvents && typeof onNeedRunEvents === "function"
    ? () => onNeedRunEvents(m.runId)
    : undefined;
  // 总结正文：结论段 + 详细展开合并为一篇连续 Markdown（v2.0 不再分栏、不再加标签）。
  const summaryBody = useMemo(
    () => (timelinePath ? [summaryParts.conclusion, summaryParts.detail].filter(Boolean).join("\n\n") : ""),
    [timelinePath, summaryParts],
  );
  const renderTimelineInteraction = (item) => {
    if (item.kind === "ask") {
      const question = String(item.block?.question || "").replace(/\s+/g, " ").slice(0, 40);
      return (
        <TimelineRow key={item.id} icon="comment" verb="等待你回答" obj={question} state="run" locked>
          <AskBlock
            block={item.block}
            clientId={clientId}
            threadId={threadId}
            onAnswered={(blockId, answer) => onAskAnswered?.(m.id, blockId, answer)}
            onExpired={(blockId) => onAskExpired?.(m.id, blockId)}
          />
        </TimelineRow>
      );
    }
    if (item.kind === "approval") {
      // 2026-11-23-001：未决审批不再在对话流的「等待审批」行里重复渲染——它由
      // PendingActionModal 覆盖展示（用户要求「做成弹窗覆盖对话栏」）。已结算的审批
      // 由下面的 timeline case 留一行只读回执。
      if (!item.block?.decision) return null;
      const toolName = String(item.block?.tool || item.block?.name || "工具");
      return (
        <TimelineRow key={item.id} icon="shield" verb={item.block.decision === "deny" ? "已拒绝" : item.block.decision === "expired" ? "已失效" : "已允许"} obj={toolName} state={item.block.decision === "deny" ? "err" : "ok"} locked>
          <ApprovalBlock block={item.block} />
        </TimelineRow>
      );
    }
    return null;
  };
  // 时间流锚点一次算清：避免每个条目都对整个时间流做两次 reduce（O(n²)）。
  const lastTextIndex = runTimeline.reduce((last, candidate, candidateIndex) => (candidate.kind === "text" ? candidateIndex : last), -1);
  const lastThinkingIndex = runTimeline.reduce((last, candidate, candidateIndex) => (candidate.kind === "thinking" ? candidateIndex : last), -1);
  // v3 段落渲染：组 → ProcessGroup（组头摘要 + 组体），其它条目回退单条渲染。
  // 注意 renderTimelineItem 定义在下方，这里只做闭包引用，调用发生在渲染期，不会踩 TDZ。
  const renderTimelineSegment = (segment, { autoFold = true } = {}) => {
    if (!segment || segment.type === "item") return renderTimelineItem(segment.item);
    const manualKey = `${m.id || m.entryId || "msg"}:${segment.id}`;
    return (
      <ProcessGroup
        key={segment.id}
        groupId={manualKey}
        label={segment.label}
        count={groupCallCount(segment.counts)}
        running={segment.running}
        active={segment.active}
        settled={segment.settled}
        detailMode={processGroupDetail}
        autoFold={autoFold}
        headless={!autoFold}
        userOpen={groupManualOpenRef.current.get(manualKey)}
        onManualToggle={(key, next) => { groupManualOpenRef.current.set(key, Boolean(next)); }}
      >
        {segment.members.map(renderTimelineItem)}
      </ProcessGroup>
    );
  };
  // 轮块渲染（2026-12-08 第三轮用户口径）：
  // 已完成轮 = 旁白（这轮摘要）+ 一行折叠计数（思考 N 次 · 查询 N 项 · 执行 N 命令 · 修改 N 文件），
  // 工具明细默认收起；当前轮不再展开工具卡，而是由 Run 级单活动行按时间顺序滚动替换
  // （思考 → 执行命令 → 修改文件），行内容用最新一条过程条目，完成后保持静态。
  // 摘要行是唯一折叠入口；纯文本轮无过程条目时不渲染摘要行。
  const renderTurnBlock = (block) => {
    const blocks = turnBlocks || [];
    const isLastTurn = blocks.length > 0 && block === blocks[blocks.length - 1];
    const settled = !isTaskLive || !isLastTurn;
    const running = block.processItems.some(isRunningItem);
    const { countText, summary } = block;
    const summaryParts = block.summaryParts || [];
    const summaryText = summaryParts.map((part) => part.text).join(" · ") || countText;
    const hasSummaryLine = Boolean(countText || summaryParts.length);
    const turns = block.turns || [block.turn];
    const manualKeys = turns.map((turn) => `${m.id || m.entryId || "msg"}:turn:${turn}`);
    const manualKey = manualKeys[0];
    const narrationItems = block.narrationItems || [];
    const bodyItems = block.bodyItems || [];
    return (
      <div className={`tl-turn-block${narrationItems.length > 0 ? " has-narration" : ""}`} key={`turn-${turns[0]}`}>
        {/* 每轮小总结：与计数行同字重，仅颜色更亮；下方紧跟本轮工具计数行。
            与 ZCode 一致：旁白在计数行上方，不再全部堆到消息末尾。 */}
        {narrationItems.length > 0 && (
          <div className={`tl-turn-narration${isTaskLive ? " is-live" : ""}`}>
            {narrationItems.map(renderTimelineItem)}
          </div>
        )}
        {hasSummaryLine ? (
          <ProcessTurnSummary
            turnId={manualKey}
            turn={turns[0]}
            countText={countText}
            summary={summary}
            summaryParts={summaryParts}
            ariaLabel={turns.length > 1 ? `共 ${turns.length} 轮：${summaryText}` : ""}
            running={running}
            settled={settled}
            live={isTaskLive}
            detailMode={processGroupDetail}
            defaultOpen={!settled ? Boolean(processGroupDetail) : undefined}
            userOpen={turnManualOpenRef.current.get(manualKey)}
            onManualToggle={(key, next) => {
              // 手动状态按轮存储：合并块写入全部成员轮，拆分重组时状态不丢。
              manualKeys.forEach((memberKey) => turnManualOpenRef.current.set(memberKey, Boolean(next)));
              setTurnManualVersion((version) => version + 1);
            }}
          >
            {(block.segments || []).map((segment) => renderTimelineSegment(segment, { autoFold: false }))}
          </ProcessTurnSummary>
        ) : (
          // 纯文本轮：没有过程条目可折叠，旁白直铺。
          bodyItems.map(renderTimelineItem)
        )}
      </div>
    );
  };
  // Run 级单活动行（2026-12-08 用户口径）：跨轮常驻同一节点，取最新一条过程条目，
  // 思考 / 工具 / 子代理按时间顺序滚动替换；运行中的行才扫光，完成后保持静态。
  // 用户手动展开当前轮明细时隐藏活动行，避免同一工具在工具卡与活动行里重复。
  const lastTurnBlock = (turnBlocks || [])[(turnBlocks || []).length - 1];
  const lastTurnKey = lastTurnBlock
    ? `${m.id || m.entryId || "msg"}:turn:${(lastTurnBlock.turns || [lastTurnBlock.turn])[0]}`
    : "";
  const activeDetailOpen = turnManualOpenRef.current.get(lastTurnKey) === true;
  // 工具参数还在流式（tool_start 之前）：写入类工具或累计超过 120 字符时，
  // 在活动行显示「正在写入文件 +N 字符」，避免写大文件时看起来卡住。
  const pendingProgressItem = pendingToolProgress
    && (Number(pendingToolProgress.chars) >= 120 || /write|edit|patch/i.test(String(pendingToolProgress.name || "")))
    ? {
        kind: "tool-progress",
        id: `tool-progress:${pendingToolProgress.toolCallId || pendingToolProgress.name || "pending"}`,
        state: "run",
        progress: pendingToolProgress,
      }
    : null;
  const liveStackItems = isTaskLive
    ? (liveCompact
        ? (activeDetailOpen
            ? (pendingProgressItem ? [pendingProgressItem] : [])
            : [...pickLiveStackItems((turnBlocks || []).flatMap((block) => block.processItems || [])), ...(pendingProgressItem ? [pendingProgressItem] : [])])
        // 详细模式：工具卡已直铺，但 tool_start 之前的参数流式还没有卡片，
        // 仍把写入 +N 进度单独显示在底部，避免“详细模式就看不到进度”。
        : (pendingProgressItem ? [pendingProgressItem] : []))
    : [];
  const showLiveActivity = Boolean(isTaskLive && liveStackItems.length > 0);
  // 单活动行（对标视频）：一行「图标 + 标签 + 渐变详情 + 可选耗时」，详情用 TextShimmer
  // 做文字渐变、右侧 mask 渐隐；LiveActivityStack 负责思考→命令的上下滚动替换。
  const renderLiveActivityRow = (item) => {
    const kind = item?.kind || "";
    const block = item?.block || {};
    const running = isRunningItem(item);
    const name = String(block.name || "");
    let label = "处理中";
    let detail = "";
    let icon = <Icon name="tool" size={13} />;
    let timeText = "";
    let sizeText = "";
    let statNode = null;
    let shimmer = running;
    if (kind === "tool-progress") {
      const progress = item.progress || {};
      const progressName = String(progress.name || "");
      const writeLike = /write|edit|patch/i.test(progressName);
      const commandLike = /bash|officecli|exec|terminal|command/i.test(progressName);
      label = writeLike ? (/edit|patch/i.test(progressName) ? "正在编辑文件" : "正在写入文件") : commandLike ? "正在准备命令" : "正在准备工具";
      detail = writeLike ? "接收写入内容…" : progressName;
      icon = <ToolIdentityIcon name={progressName || "tool"} size={13} />;
      sizeText = `+${formatLiveCount(progress.chars)} 字符`;
      shimmer = true;
    } else if (kind === "thinking") {
      const text = normalizeThinkingText(item.text || "");
      const line = text.split(/\r?\n/).map((value) => value.trim()).filter(Boolean).pop() || "";
      label = isTaskLive ? "正在思考" : "思考";
      detail = line;
      icon = <ToolIdentityIcon name="__thinking__" size={13} />;
      timeText = thinkingTimeTextOf(item);
      shimmer = isTaskLive;
    } else if (kind === "tool") {
      const done = block.done !== false;
      const isError = block.isError === true;
      const planLike = name === "todo" || name === "todo_write";
      const writeLike = /^(write|edit|apply_patch)$/.test(name);
      const editing = name === "edit" || name === "apply_patch";
      const change = writeLike ? toolDiffOf(name, block.input) : null;
      label = planLike
        ? (!done ? "正在更新任务清单" : isError ? "更新失败" : "已更新任务清单")
        : writeLike
          ? (!done ? (editing ? "正在编辑" : "正在写入") : isError ? (editing ? "编辑失败" : "写入失败") : (editing ? "已编辑" : "已写入"))
          : (!done ? "正在执行" : isError ? "执行失败" : "已执行");
      detail = planLike ? "" : String(itemDetail(item) || "").trim();
      if (!detail && !planLike) detail = toolPhrase(name, block.input, done);
      detail = detail.replace(/^(正在|已)(读取文件|读取图片|搜索代码|写入文件|修改文件|编辑文件|执行命令|运行代码|搜索网页|访问网页|协调子代理|更新计划|调用工具)\s*/, "");
      if (change?.path) detail = change.path;
      icon = <ToolIdentityIcon name={name || "tool"} size={13} />;
      const chars = Number(block.writeChars) || Number(block.streamChars) || 0;
      if (change && (change.added > 0 || change.removed > 0)) {
        statNode = <ToolDiffStat added={change.added} removed={change.removed} className="tl-live-activity-stat" />;
      } else if (writeLike && chars > 0) sizeText = `+${formatLiveCount(chars)} 字符`;
    } else if (kind === "subagent") {
      label = running ? "正在协调子代理" : "已协调子代理";
      detail = String(block.activity || block.preview || block.task || block.summary || "").trim();
      icon = <Icon name="robot" size={13} />;
    } else if (kind === "pipeline") {
      label = running ? "编辑流水线运行中" : "编辑流水线";
      detail = String(block.stage || block.name || block.title || "").trim();
      icon = <Icon name="layers" size={13} />;
    } else if (kind === "browser-steps") {
      label = "浏览器操作";
      const steps = Array.isArray(block.steps) ? block.steps : [];
      const last = steps[steps.length - 1] || {};
      detail = String(last.label || last.text || last.url || "").trim();
      icon = <Icon name="globe" size={13} />;
    } else {
      detail = String(itemDetail(item) || item.text || "").trim();
    }
    detail = detail.replace(/\s+/g, " ").slice(0, 140);
    return (
      <div className="tl-live-activity">
        <span className="tl-live-activity-icon" aria-hidden="true">{icon}</span>
        <span className="tl-live-activity-label">{label}</span>
        {detail ? (
          <span className="tl-live-activity-detail" title={detail}>
            <TextShimmer active={Boolean(shimmer)}>{detail}</TextShimmer>
          </span>
        ) : null}
        {statNode}
        {sizeText ? <span className="tl-live-activity-size">{sizeText}</span> : null}
        {timeText ? <span className="tl-live-activity-time">{timeText}</span> : null}
      </div>
    );
  };
  const renderTimelineItem = (item) => {
    switch (item.kind) {
      case "thinking": {
        // F2-b：流式思考——折叠态=单行跑马灯滚动预览（复用既有跑马灯，纳入动效闸门），展开态=打字机。
        // 2026-12-08（用户口径）：v3 下思考行始终用跑马灯展示思考过程（左右滚动），
        // 不再只有流式中才预览——结束后仍可看到「思考了什么」。
        const isLiveThinking = streaming && item === runTimeline[lastThinkingIndex];
        const thinkingText = normalizeThinkingText(item.text);
        const tail = thinkingText.replace(/\s+/g, " ").trim();
        const previewText = tail.length > 60 ? `…${tail.slice(-60)}` : tail;
        const objNode = transcriptV3 && tail
          ? <span className="tl-think-preview"><跑马灯文本 text={previewText} active title={tail} /></span>
          : item.obj;
        return (
          <TimelineRow key={item.id} icon={item.icon} verb={item.verb} obj={objNode} objTitle={item.obj} timeText={thinkingTimeTextOf(item)} state={item.state} shimmer={transcriptV3 && isLiveThinking} className={transcriptV3 ? (isLiveThinking ? "tl-row-think is-live" : "tl-row-think") : ""}>
            {isLiveThinking
              ? <TypewriterText text={thinkingText} enabled autoScroll className="tl-thinking-text" />
              : <div className="tl-thinking-text">{thinkingText}</div>}
          </TimelineRow>
        );
      }
      case "text": {
        const isStreamingText = streaming && item === runTimeline[lastTextIndex];
        // 流式中间态不显示「阶段结论」标签：模型还在吐字，此时只是半句；
        // 过短（<8 字）的碎片也不当作阶段结论，避免出现「阶段结论 15」之类的假结论。
        // 2026-11-12：结构化小节不是「阶段小结」，不加这个标签（它本来就属于结论）。
        // 2026-11-17-001（B 项）：v3 去掉「阶段小结」标签——位置不动（按模型输出时序），标签不要。
        const showCap = !transcriptV3 && !isStreamingText && String(item.text || "").trim().length >= 8 && isNarrationText(item.text);
        return (
          <div className="textblock flow-markdown" key={item.id}>
            {showCap && <div className="tb-cap">{item.cap}</div>}
            {isStreamingText
              ? <StreamingText text={item.text} className="flow-stream-text" />
              : <SafeMarkdown text={item.text} onOpenFile={onOpenFile} artifacts={answerArtifacts} cwd={workspace} />}
          </div>
        );
      }
      case "tool":
        return (
          <ToolCard
            key={item.id}
            tool={item.block}
            expanded={expandedToolIds.has(toolExpandKey(item.block, item.id))}
            onToggle={() => onToggleTool?.(toolExpandKey(item.block, item.id))}
            onOpenFile={onOpenFile}
            settled={!isTaskLive}
          />
        );
      case "ask": {
        // 未决 ask 由折叠体外的 renderTimelineInteraction 常驻；已答 / 已过期折进时间流一行，可展开回看（规范 §6）。
        const b = item.block || {};
        if (!b.answer && !b.expired) return null;
        const question = String(b.question || "").replace(/\s+/g, " ").trim().slice(0, 40);
        return (
          <TimelineRow key={item.id} icon="comment" verb={b.answer ? "已回答" : "已过期"} obj={question} state="ok">
            <AskBlock block={b} clientId={clientId} threadId={threadId} />
          </TimelineRow>
        );
      }
      case "approval": {
        // 同理：未决审批在折叠体外（由 PendingActionModal 展示）；已决审批在时间流里留一行只读回执。
        const b = item.block || {};
        if (!b.decision) return null;
        const toolName = String(b.tool || b.name || "工具");
        const verb = b.decision === "deny" ? "已拒绝" : b.decision === "expired" ? "已失效" : "已允许";
        return (
          <TimelineRow key={item.id} icon="shield" verb={verb} obj={toolName} state={b.decision === "deny" ? "err" : "ok"}>
            <ApprovalBlock block={b} />
          </TimelineRow>
        );
      }
      case "subagent": {
        // F3：子代理默认折叠为一行条目，展开才见完整卡。
        const b = item.block || {};
        const state = ["completed", "closed"].includes(String(b.status)) ? (b.isError ? "err" : "ok")
          : ["failed", "cancelled"].includes(String(b.status)) ? "err"
            : "run";
        const roleLabel = SUBAGENT_ROLE_LABELS[b.role] || b.role || "只读任务";
        // 2026-12-07-006 §4.4：专家派发的子代理显示来源（如「文本审查助手 · 审阅」）。
        const agentLabel = String(b.agentName || "").trim();
        const subjectLabel = agentLabel ? `${agentLabel} · ${roleLabel}` : roleLabel;
        const taskLabel = b.task ? String(b.task).replace(/\s+/g, " ").slice(0, 40) : "";
        const timeText = b.startAt && b.endAt
          ? (() => { const ms = new Date(b.endAt) - new Date(b.startAt); return Number.isFinite(ms) && ms >= 0 ? `${(ms / 1000).toFixed(1)} 秒` : ""; })()
          : "";
        return (
          <TimelineRow key={item.id} icon={item.icon} verb="子代理" obj={taskLabel ? `${subjectLabel} · ${taskLabel}` : subjectLabel} timeText={timeText} state={state}>
            <SubagentCard block={b} onOpenDetail={onOpenSubagent} />
          </TimelineRow>
        );
      }
      case "pipeline":
        return <PipelineCard key={item.id} block={item.block} onOpenFile={onOpenFile} />;
      case "turn-divider":
        // 轮次之间只留间距，不显示「第 N 轮」文字或分隔线：分组还在，视觉噪声去掉
        // （aria-label 仍给读屏用户轮次信息）。
        return <div className="tl-turn-sep" key={item.id} role="separator" aria-label={`第 ${item.turn} 轮`} />;
      case "browser-steps":
        return <BrowserStepsCard key={item.id} steps={item.block.steps || []} />;
      case "sys":
        return (
          <TimelineRow key={item.id} icon={item.icon} verb={item.verb} obj={item.obj} state={item.state} showState={false}>
            <div className="tl-sys-text">{item.text}</div>
          </TimelineRow>
        );
      default:
        return null;
    }
  };
  // 有序片段：连续的过程块合成一个可折叠区，模型发言（小节结论）留在原位置可见。
  // 于是渲染顺序就是模型真实的输出顺序——过程区 → 小节结论 → 新的过程区 → ……
  // 折叠只收起思考与工具，小节结论不会被后面的小节吞掉。
  // 结束后把中间小节/进度文本一并收进过程折叠：主阅读流只保留最终答复与总结。
  // 运行中仍按原顺序平铺，保证实时进度可见。
  const foldIntermediateText = !streaming && isTaskActivity;
  const renderSegments = [];
  let processOrder = -1;
  blocks.forEach((block, blockIndex) => {
    if (block?.type === "message_boundary" || blockIndex === hiddenFinalTextIndex) return;
    // 2026-11-12：只折叠「过程播报」，结构化结论（标题/表格/列表/长论述）必须留在正文。
    // 原实现只判断「是不是终稿块」，导致模型在两次工具调用之间写的 `##` 小节被整段吞进
    // 「执行过程」（用户反馈「结构化回复又被折叠了」）。
    const isIntermediateText = foldIntermediateText
      && block?.type === "text"
      && blockIndex !== finalAnswerBlockIndex
      && isNarrationText(block.text);
    if (isProcessBlock(block) || isIntermediateText) {
      processOrder += 1;
      const item = { block, blockIndex, processOrder };
      const tail = renderSegments[renderSegments.length - 1];
      if (tail?.kind === "process") tail.items.push(item);
      else renderSegments.push({ kind: "process", items: [item] });
      return;
    }
    renderSegments.push({ kind: "block", block, blockIndex });
  });
  const lastProcessSegmentIndex = renderSegments.reduce((last, segment, segmentIndex) => (segment.kind === "process" ? segmentIndex : last), -1);
  const renderProcessBlock = ({ block, blockIndex, processOrder }) => {
    const key = block.id || `block-${blockIndex}`;
    if (block.type === "thinking") {
      const text = normalizeThinkingText(block.text);
      if (!text.trim()) return null;
      const live = streaming && processOrder === lastThinkingBlockIndex;
      const tail = text.replace(/\s+/g, " ").trim();
      const previewText = tail.length > 60 ? `…${tail.slice(-60)}` : tail;
      // 思考统一走会话流条目（TimelineRow）：与新路径同一套无外框样式，
      // 旧的整块思考气泡（.thinking-block）已下线，避免同一条对话出现两种形态。
      return (
        <TimelineRow
          key={key}
          icon="brain"
          verb="思考"
          obj={live ? <span className="tl-think-preview"><跑马灯文本 text={previewText} active title={tail} /></span> : "内部推理"}
          objTitle={live ? tail : "内部推理"}
          timeText={`${text.length.toLocaleString()} 字`}
          state={live ? "run" : "ok"}
        >
          {live
            ? <TypewriterText text={text} enabled autoScroll className="tl-thinking-text" />
            : <div className="tl-thinking-text">{text}</div>}
        </TimelineRow>
      );
    }
    if (block.type === "tool") {
      const key = toolExpandKey(block, `block-${blockIndex}`);
      return <ToolCard key={key} tool={block} expanded={expandedToolIds.has(key)} onToggle={() => onToggleTool?.(key)} onOpenFile={onOpenFile} settled={!streaming} />;
    }
    if (block.type === "subagent") return <SubagentCard key={key} block={block} onOpenDetail={onOpenSubagent} />;
    if (block.type === "pipeline") return <PipelineCard key={key} block={block} onOpenFile={onOpenFile} />;
    if (block.type === "browser-steps") return <BrowserStepsCard key={key} steps={block.steps || []} />;
    if (block.type === "ask") return <AskBlock key={key} block={block} clientId={clientId} threadId={threadId} onAnswered={(blockId, answer) => onAskAnswered?.(m.id, blockId, answer)} onExpired={(blockId) => onAskExpired?.(m.id, blockId)} />;
    if (block.type === "approval") return <ApprovalBlock key={key} block={block} onExpire={(b, decision) => onApprovalResolved?.(m.id, b.id, decision)} />;    if (block.type === "text") return (
      <div className="flow-markdown process-narration" key={key}>
        <SafeMarkdown text={block.text} onOpenFile={onOpenFile} cwd={workspace} />
      </div>
    );
    if (block.type === "process_note") return (
      <div className="flow-markdown process-narration process-note" key={key}>
        <SafeMarkdown text={String(block.text || "").replace(/^\s*\[系统提醒\]\s*/, "")} cwd={workspace} />
      </div>
    );
    return null;
  };
  // 渲染时才读取 processOpenMap（状态声明在后面），因此这里是函数而不是常量数组。
  const renderMessageBlocks = () => renderSegments.map((segment, segmentIndex) => {
    if (segment.kind === "block") {
      const block = segment.block;
      if (block?.type !== "text") return null;
      // 旧消息没有权威终稿时，最后一个文本块承担最终答复，按回答详细程度收窄。
      const isFinalAnswerBlock = replaceLegacyFinalCandidate && block === blocks[lastTextBlockIndex];
      const shown = isFinalAnswerBlock ? clampAnswer(authoritativeFinalText) : block.text;
      return (
        <div className="flow-markdown" key={block.id || `text-${segment.blockIndex}`}>
          {streaming
            ? <div className="flow-stream-text" aria-live="polite">{readableProgressText(block.text)}</div>
            : <SafeMarkdown text={shown} onOpenFile={onOpenFile} artifacts={answerArtifacts} cwd={workspace} />}
        </div>
      );
    }
    const isLastProcess = segmentIndex === lastProcessSegmentIndex;
    const isLiveFold = isTaskLive && isLastProcess;
    const foldKey = `process-${segment.items[0]?.blockIndex ?? "flow"}`;
    const override = processOpenMap[foldKey];
    const open = typeof override === "boolean" ? override : isLiveFold;
    const runStartedAt = Date.parse(String(runSummary?.startedAt || ""));
    const runFinishedAt = Date.parse(String(runSummary?.finishedAt || ""));
    const processDurationMs = Number(runSummary?.durationMs)
      || (Number.isFinite(runStartedAt)
        ? Math.max(0, (Number.isFinite(runFinishedAt) ? runFinishedAt : (isLiveFold ? Date.now() : runStartedAt)) - runStartedAt)
        : 0);
    const processStepCount = Number(runSummary?.stepCount ?? m.stepCount) || 0;
    const processArtifactCount = Number(runSummary?.artifactCount ?? m.artifactCount) || 0;
    return (
      <details
        className={`message-process-fold ${isTaskActivity ? "run-activity-fold" : ""} ${isLiveFold ? "is-live" : ""}`}
        key={foldKey}
        open={open}
        onToggle={(event) => {
          const next = event.currentTarget.open;
          // <details> 的 toggle 对"用户点击"和"React 改 open 属性"都会触发。
          // 只把与本次渲染值不同的变化记为用户偏好，否则运行中自动展开的
          // 过程区会被记成"用户要它开着"，小节结束后再也收不回去。
          if (next === open) return;
          setProcessOpenMap((state) => (state[foldKey] === next ? state : { ...state, [foldKey]: next }));
          if (next && isLiveFold) followProcessTailRef.current = true;
        }}
      >
        <summary>
          <Icon name="flow" size={12} />
          {isTaskActivity ? "执行过程" : foldedProcessBlocks.some((block) => block.type === "tool") ? "思考与工具过程" : "思考记录"}
          {isTaskActivity && processDurationMs > 0 && (
            <span className="process-fold-meta">
              {isLiveFold ? "已用" : "运行了"} {formatDuration(processDurationMs)}
              {processStepCount ? ` · ${processStepCount} 步` : ""}
              {!isLiveFold && processArtifactCount ? ` · ${processArtifactCount} 个产物` : ""}
            </span>
          )}
          {isLiveFold && <span>{isTaskFinishing ? "收尾中" : "实时"}</span>}
        </summary>
        <div className="message-process-fold-body">
          <div className="message-process-scroll" ref={isLastProcess ? processScrollRef : undefined} onScroll={isLastProcess ? handleProcessScroll : undefined}>
            {/* 过程条目统一用会话流时间线容器（左侧 1px 竖线 + 2px 行距），
                与 Run 轮次的新路径视觉一致；旧的过程卡片样式不再使用。 */}
            <div className="tl-list">{segment.items.map(renderProcessBlock)}</div>
          </div>
        </div>
      </details>
    );
  });
  // 相邻同角色消息精简头部（连续 AI 回复/连续用户消息不再重复显示作者与时间）
  const hideHeader = prevRole === m.role;
  const hasContent = blocks.length > 0 || m.images?.length > 0;
  const [copied, setCopied] = useState(false);
  const [waitSec, setWaitSec] = useState(0);
  // 每个过程区各自开合：默认只有"最新（运行中）"的那一个展开，其余收成一行摘要，
  // 用户点过的过程区按用户选择保持（与事件流阶段分组同一套约定）。
  const [processOpenMap, setProcessOpenMap] = useState({});
  const processWasLiveRef = useRef(isTaskLive);
  const processScrollRef = useRef(null);
  const followProcessTailRef = useRef(true);

  useEffect(() => {
    if (isTaskLive && !processWasLiveRef.current) {
      followProcessTailRef.current = true;
      setProcessOpenMap({});
    } else if (!isTaskLive && processWasLiveRef.current) {
      // 运行结束：全部过程区收回一行摘要，只留小节结论与最终答复。
      setProcessOpenMap({});
    }
    processWasLiveRef.current = isTaskLive;
  }, [isTaskLive]);

  useLayoutEffect(() => {
    const list = processScrollRef.current;
    if (!isTaskLive || !list || !followProcessTailRef.current) return;
    list.scrollTop = list.scrollHeight;
  }, [blocks, executionFlow?.events, runSummary, isTaskLive, processOpenMap]);

  const handleProcessScroll = (event) => {
    const list = event.currentTarget;
    followProcessTailRef.current = list.scrollHeight - list.scrollTop - list.clientHeight <= 28;
  };

  // 等待首个内容块：显示"正在思考..." + 耗时计时
  useEffect(() => {
    if (!streaming || hasContent) return;
    setWaitSec(0);
    const started = Date.now();
    const t = setInterval(() => setWaitSec(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(t);
  }, [streaming, hasContent]);

  const copyText = async () => {
    try {
      const allText = blocks.map((b) => b.type === "text" ? b.text : b.type === "tool" ? (b.name + " " + (b.input || "")) : "").join("\n");
      await navigator.clipboard.writeText(allText || m.text || "");
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  const actionsVisible = (hasContent || m.errorText || m.stopped) && !streaming;
  // 首字延迟的最后一跳：正文真的出现在 DOM 里（方案 §3.5 预算：token→DOM P95 <100ms）。
  // 用 commit 后的 effect 打点，量到的是“用户能看见”，而不是“token 到了内存”。
  useEffect(() => {
    if (!streaming) return;
    const hasVisibleAnswer = visibleBlocks.some((block) => block?.type === "text" && String(block.text || "").trim());
    if (hasVisibleAnswer) markFirstDomText();
  }, [streaming, visibleBlocks]);
  // C4 删除后的常驻提示行：下一步与系统提示不再依赖「执行流」卡片，
  // 运行中/收尾后都在过程区附近可见。流式正文存在时关掉 next-step 的播报，
  // 保证任一时刻只有一条 aria-live 出口（正文由 .flow-stream-text 播报）。
  // 消息流里不再摊开 SSE 事件时间线（诊断信息留在右栏事件页签与任务中心）。
  const hasStreamingTextBlock = streaming && blocks.some((block) => block.type === "text" && String(block.text || "").trim());
  const flowNotes = Array.isArray(executionFlow?.notes) ? executionFlow.notes : [];
  // 分步清单（item 22 / R6）独立于过程折叠区常显：运行中 / finishing / 完成 / 失败 / 取消
  // 全程仅此一份，位于 RunFoldBar（run-fold-inner）外，默认无需点击折叠头即可看到。
  // 不放回 renderFlowExtras——后者被放进 RunFoldBar 的 run-fold-inner 内，默认收起时会被
  // overflow:hidden + 0 高度裁剪，肉眼看不到清单。无结构化计划时 TodoStepList 渲染 null。
  const renderTodoSteps = () => (
    <TodoStepList todos={executionFlow?.todos} ariaLive={hasStreamingTextBlock ? "off" : "polite"} />
  );
  const renderFlowExtras = () => (
    <>
      {executionFlow?.nextStep ? (
        <div className="tl-next-step" role="status" aria-live={hasStreamingTextBlock ? "off" : "polite"}>
          <Icon name="arrowRight" size={11} />
          <span>{executionFlow.nextStep}</span>
        </div>
      ) : null}
      {!executionFlow?.hidden && flowNotes.length > 0 ? (
        <details className="tl-system-notes">
          <summary><Icon name="info" size={12} /><span>系统提示 {flowNotes.length} 条</span></summary>
          <div className="tl-system-notes-list">
            {flowNotes.map((item) => (
              <div key={item.key} className={`tl-note-item kind-${item.kind || "info"}`}>
                <span className="tl-note-text">{item.text}</span>
                {Number(item.count) > 1 ? <span className="tl-note-count">×{item.count}</span> : null}
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </>
  );
  const renderFlowRestore = () => (
    <button type="button" className="tl-flow-restore" onClick={() => executionFlow?.onHiddenChange?.(false)}>
      <Icon name="eye" size={12} /> 过程区已隐藏 · 显示
    </button>
  );
  return (
    <div className={`msg ${isUser ? "user" : "assistant"} ${m.status || ""}`} data-msg-index={index}>
      <div className="msg-main">
        {/* 消息头（2026-12-08 用户口径）：不再显示模型名 / 时间 / 「已运行 · 当前动作」，
            只保留失败与中断徽记，避免运行中被长命令撑成多行、也不与 ZCode 的过程流抢注意力。 */}
        {!hideHeader && !isUser && (
          (shouldShowGenerationError(m, authoritativeFinalText) || m.stopped || runInterrupted) && (
            <div className="msg-header">
              {shouldShowGenerationError(m, authoritativeFinalText) && <span className="msg-error-badge">生成失败</span>}
              {/* 中断既要认本地标记，也要认 Run 的终态：刷新/切回会话后本地标记会丢，只有 runStatus 还在 */}
              {(m.stopped || runInterrupted) && <span className="msg-stopped-badge">{m.stopped ? "已停止生成" : "本轮已中断"}</span>}
            </div>
          )
        )}
        {isUser ? (
          <div className="bubble user-bubble">
            {m.images?.length > 0 && (
              <div className="msg-images">{m.images.map((src, i) => <img key={i} src={src} alt="" />)}</div>
            )}
            {m.currentDoc && <div className="msg-context">当前文件: {m.currentDoc}</div>}
            {bubbleReferences.length > 0 && <ReferenceChips references={bubbleReferences} onOpenFile={onOpenFile} unified={unifiedComposer} />}
            {bubbleText && <div className="msg-text">{bubbleText}</div>}
          </div>
        ) : timelinePath ? (
          <>
            {m.images?.length > 0 && (
              <div className="msg-images assistant-images">{m.images.map((src, i) => <img key={i} src={src} alt="Agent 附图" />)}</div>
            )}
            {/* 分步清单常显在折叠区外（RunFoldBar 之前），全程唯一一份；折叠头只折叠过程，不折叠清单。 */}
            {renderTodoSteps()}
            {/* 会话流（规范 v2.0 §2 + ADR 0014）：运行中直铺时间流；结束后把过程收进一行折叠头。
                折叠的只有过程——未决 ask/审批、结论正文、产物卡、需行动提示一律留在折叠体外，
                失败/取消同样默认折叠，可执行动作靠「需行动提示」在折叠外表达。 */}
            {showSettledAnswer ? (
              <>
                {/* Phase B：收尾中过程区保持直铺，不挂 RunFoldBar；终稿已在固定答案槽。
                    run_finished 到达后这里才切成折叠头，答案槽节点不迁移。 */}
                {executionFlow?.hidden ? renderFlowRestore() : (
                  isTaskLive ? (
                    <>
                      <div className="tl-list is-live">
                        {(turnBlocks || []).map((block) => renderTurnBlock(block))}
                        {showLiveActivity && (
                          <LiveActivityStack
                            key="run-live"
                            items={liveStackItems}
                            renderRow={renderLiveActivityRow}
                            reducedMotion={isMotionReduced()}
                          />
                        )}
                      </div>
                      <div className="tl-elapsed tl-finishing-hint" role="status">正在收尾（验收/发布产物）</div>
                    </>
                  ) : (
                    <RunFoldBar state={runFold.state} label={runFold.label} steps={runTimelineStepCount} pendingLabel={runFoldPending} defaultOpen={Boolean(executionFlow?.defaultExpanded)} v3 onFirstOpen={requestRunEventsOnOpen}>
                      <div className="tl-list">{(turnBlocks || []).map((block) => renderTurnBlock(block))}</div>
                      {renderFlowExtras()}
                    </RunFoldBar>
                  )
                )}
                {v3SegmentSplit?.liftedOutside?.length > 0 && (
                  <div className="tl-lifted-sections">{v3SegmentSplit.liftedOutside.map(renderTimelineItem)}</div>
                )}
                <SettledAnswerSlot text={authoritativeFinalText} onOpenFile={onOpenFile} artifacts={answerArtifacts} cwd={workspace} follow={Boolean(m.finalSettleFollow)} initialShown={Number(m.finalRevealStart) || 0} />
              </>
            ) : isTaskLive ? (
              <>
                {/* 2026-12-08：运行中不再显示「已运行 · 当前动作」消息头或独立行；
                    进度由 Run 级活动行与输入区任务圆环表达。 */}
                {executionFlow?.hidden ? renderFlowRestore() : (
                  // 计划 2026-12-07-010：简洁与详细共用同一套轮块结构，差别只在活动行
                  // （简洁 = Run 级单活动行、明细默认收起；详细 = 明细直铺）。全局「已 N 步」入口已移除。
                  <div className={`tl-list ${isTaskLive ? "is-live" : ""}`}>
                    {(turnBlocks || null) ? turnBlocks.map((block) => renderTurnBlock(block)) : foldTimelineItems.map(renderTimelineItem)}
                    {showLiveActivity && (
                      <LiveActivityStack
                        key="run-live"
                        items={liveStackItems}
                        renderRow={renderLiveActivityRow}
                        reducedMotion={isMotionReduced()}
                      />
                    )}
                  </div>
                )}
                {renderFlowExtras()}
              </>
            ) : v3SegmentSplit ? (
              <>
                {/* v3（2026-11-15 用户口径 + 2026-11-17-001 融合远端小节沉底）：
                    折叠体内 = 过程组 + 过程旁白（无「阶段小结」标签）；
                    折叠体外 = 结构化小节（liftedOutside，按时间序）+ 最终答复（常显、带编号目录）。
                    不再渲染「本轮总结」卡片，避免与模型正文重复。 */}
                {executionFlow?.hidden ? renderFlowRestore() : (
                  <RunFoldBar state={runFold.state} label={runFold.label} steps={runTimelineStepCount} pendingLabel={runFoldPending} defaultOpen={Boolean(executionFlow?.defaultExpanded)} v3 onFirstOpen={requestRunEventsOnOpen}>
                    <div className="tl-list">{(turnBlocks || []).map((block) => renderTurnBlock(block))}</div>
                    {renderFlowExtras()}
                  </RunFoldBar>
                )}
                {v3SegmentSplit.liftedOutside.length > 0 && (
                  <div className="tl-lifted-sections">{v3SegmentSplit.liftedOutside.map(renderTimelineItem)}</div>
                )}
                {v3SegmentSplit.outside.length > 0 ? (
                  <div className="tl-list tl-list-replies">
                    {/* 折叠外只放最终答复：不带「阶段小结」标签——它已经是本轮结论。
                        编号分节保留（numberSections）；目录条/复制按钮按用户口径去掉
                        （2026-11-18-001 D1：对话内结论不做文档页眉形态）。 */}
                    {v3SegmentSplit.outside.map((segment) => (
                      <div className="textblock flow-markdown assistant-final-answer" key={segment.item?.id || "final-reply"}>
                        <SafeMarkdown text={segment.item?.text || ""} onOpenFile={onOpenFile} artifacts={answerArtifacts} numberSections cwd={workspace} />
                      </div>
                    ))}
                  </div>
                ) : (showTimelineSummary && summaryBody ? (
                  // 兜底：历史会话的终稿可能没能对到时间流里的文本块（finalTextBlockIndex 匹配失败），
                  // 此时不能因为没有"最终答复条目"就不显示结论——直接用总结正文兜底渲染。
                  <div className="tl-list tl-list-replies">
                    <div className="textblock flow-markdown assistant-final-answer">
                      <SafeMarkdown text={summaryBody} onOpenFile={onOpenFile} artifacts={answerArtifacts} numberSections cwd={workspace} />
                    </div>
                  </div>
                ) : null)}
              </>
            ) : executionFlow?.hidden ? (
              renderFlowRestore()
            ) : (
              <RunFoldBar state={runFold.state} label={runFold.label} steps={runTimelineStepCount} pendingLabel={runFoldPending} defaultOpen={Boolean(executionFlow?.defaultExpanded)} v3={transcriptV3} onFirstOpen={requestRunEventsOnOpen}>
                <div className="tl-list">{runTimelineSegments ? runTimelineSegments.map(renderTimelineSegment) : foldTimelineItems.map(renderTimelineItem)}</div>
                {renderFlowExtras()}
              </RunFoldBar>
            )}
            {/* 结构化小节属结论、折叠体外按原顺序；仅基线渲染（v3 归属由 v3SegmentSplit 接管，避免重复）。 */}
            {!transcriptV3 && liftedTimelineItems.length > 0 && (
              <div className="tl-lifted-sections">{liftedTimelineItems.map(renderTimelineItem)}</div>
            )}
            {timelineInteractionItems.map(renderTimelineInteraction)}
            {nextActionsNode}
            {finalAnswerMissing && (
              <div className="final-answer-missing" role="status">
                <div className="fam-title"><Icon name="info" size={13} /> 本轮没有最终答复</div>
                <p>模型只输出了思考，没有给出正文结论；过程记录仍保留在上方执行过程中。</p>
                {toolMarkupStripped && <p>模型输出的工具调用标签格式不正确，已忽略。</p>}
                <div className="fam-actions">
                  <button type="button" className="btn-xs primary" onClick={() => onResend?.("继续")}>继续</button>
                  <button type="button" className="btn-xs" onClick={() => onRegenerate?.(m)}>重试</button>
                </div>
              </div>
            )}
            {/* v3 下不再渲染「本轮总结」卡片（与模型正文重复）；总结正文已由 v3SegmentSplit 兜底通道接管。 */}
            {showTimelineSummary && !transcriptV3 && (
              <SummaryBlock
                body={summaryBody}
                onOpenFile={onOpenFile}
                artifacts={answerArtifacts}
                cwd={workspace}
              />
            )}
            {!streaming && timelineUsageText && !(composerStatusVisible && isLastAssistant) && (
              <div className="tl-metrics" role="status" aria-label="本轮用时与用量">{timelineUsageText}</div>
            )}
            {/*
              2026-12-08（用户反馈「产物栏很多时候结论还没出来就跑出来了」）：
              实测产物落盘比终稿平均早 11–87 秒，而 ArtifactCard 原先无条件渲染，
              于是结论还没出现，产物卡已经在列文件了。改为两段式：
                · 运行中 → 只给一行「正在产出 N 个文件」轻量提示（保留过程透明，不抢结论区）；
                · 运行结束 → 才展开完整产物卡。
              用 isTaskLive（含收尾中）而非 streaming，避免收尾阶段又提前跳回完整卡。
            */}
            {isTaskLive && answerArtifacts?.length > 0 && (
              <div className="tl-artifacts-producing" role="status" aria-live="off">
                <Icon name="flow" size={13} /> 正在产出 {answerArtifacts.length} 个文件，完成后在这里列出
              </div>
            )}
            {!isTaskLive && (
              <ArtifactCard
                products={answerArtifacts || []}
                onOpenFile={onOpenFile}
                onOpenPanel={onOpenRunArtifacts ? () => onOpenRunArtifacts(runSummary?.runId || m.runId) : undefined}
                onNotice={notifyError}
                onOpenChanges={artifactChangeSplit.allDuplicate && onOpenRunChanges
                  ? () => onOpenRunChanges(runSummary?.runId || m.runId)
                  : undefined}
                workspace={m.workspace || workspace}
              />
            )}
            {!isTaskLive && artifactChangeSplit.uniqueChanges.length > 0 && (
              <RunChangesCard
                changes={artifactChangeSplit.uniqueChanges}
                duplicateCount={artifactChangeSplit.duplicateCount}
                onOpenChanges={onOpenRunChanges ? () => onOpenRunChanges(runSummary?.runId || m.runId) : undefined}
                onOpenFile={onOpenFile}
              />
            )}
            {timelineActionNeeded && !finalAnswerMissing && (
              <div className={`run-result-action ${timelineActionNeeded.kind}`}>
                <Icon name="arrowRight" size={12} /> {timelineActionNeeded.text}
                {runInterruption?.action === "continue" && (
                  <button type="button" className="btn-xs" onClick={() => onResend?.("继续")}>继续</button>
                )}
                {runInterruption?.action === "retry" && (
                  <button type="button" className="btn-xs" onClick={() => onRegenerate?.(m)}>重试</button>
                )}
                {runInterruption?.action === "open_settings" && onOpenSettings && (
                  <button type="button" className="btn-xs" onClick={() => onOpenSettings()}>打开设置</button>
                )}
              </div>
            )}
            {m.references?.length > 0 && <ReferenceChips references={m.references} onOpenFile={onOpenFile} unified={unifiedComposer} />}
            {streaming && !showLiveActivity && !showSettledAnswer && (
              <div className="msg-streaming-status" role="status" aria-live="off">
                <TextShimmer active={!hasContent && !isMotionReduced()}>{phase || (hasContent ? "正在生成" : "等待模型响应")}</TextShimmer>
                {!hasContent && waitSec > 0 && <span className="msg-streaming-elapsed">{waitSec}s</span>}
              </div>
            )}
            {shouldShowGenerationError(m, authoritativeFinalText) && <div className="err-badge" title={m.errorText}>{m.errorText || "处理失败，请重试"}</div>}
          </>
        ) : (
          <>
            {m.images?.length > 0 && (
              <div className="msg-images assistant-images">{m.images.map((src, i) => <img key={i} src={src} alt="Agent 附图" />)}</div>
            )}
            {/* 顺序即模型真实输出顺序：过程区（思考/工具）→ 小节结论（模型发言）→ 新的过程区。
                折叠只收起思考与工具，小节结论始终可见，不会被后面的小节替代。 */}
            <div className="msg-blocks">
              {renderMessageBlocks()}
              {answerClamped && (
                <button type="button" className="answer-detail-toggle" onClick={() => setAnswerExpanded((value) => !value)} aria-expanded={answerExpanded}>
                  {answerExpanded ? "收起完整答案" : "展开完整答案"}
                </button>
              )}
            </div>
            {!streaming && authoritativeFinalText && !replaceLegacyFinalCandidate && !summaryCoversFinal && (
              <>
                <div className="flow-markdown assistant-final-answer"><SafeMarkdown text={clampAnswer(authoritativeFinalText)} onOpenFile={onOpenFile} artifacts={answerArtifacts} numberSections cwd={workspace} /></div>
                {answerClamped && (
                  <button type="button" className="answer-detail-toggle" onClick={() => setAnswerExpanded((value) => !value)} aria-expanded={answerExpanded}>
                    {answerExpanded ? "收起完整答案" : "展开完整答案"}
                  </button>
                )}
              </>
            )}
            {finalAnswerMissing && (
              <div className="final-answer-missing" role="status">
                <div className="fam-title"><Icon name="info" size={13} /> 本轮没有最终答复</div>
                <p>模型只输出了思考，没有给出正文结论。</p>
                {toolMarkupStripped && <p>模型输出的工具调用标签格式不正确，已忽略。</p>}
                <div className="fam-actions">
                  <button type="button" className="btn-xs primary" onClick={() => onResend?.("继续")}>继续</button>
                  <button type="button" className="btn-xs" onClick={() => onRegenerate?.(m)}>重试</button>
                </div>
              </div>
            )}
            {/* 规范顺序：执行过程（可折叠）在上，结论与产物在下，且不随过程折叠隐藏 */}
            {runSummary && (
              <RunSummary
                m={runCardSource || runSummary}
                view={runCardView}
                embedded
                workspace={workspace}
                onOpenFile={onOpenFile}
                onRollbackRun={onRollbackRun}
                onOpenChanges={onOpenRunChanges ? () => onOpenRunChanges(runSummary.runId || m.runId) : undefined}
                onOpenArtifacts={onOpenRunArtifacts ? () => onOpenRunArtifacts(runSummary.runId || m.runId) : undefined}
              />
            )}
            {m.references?.length > 0 && <ReferenceChips references={m.references} onOpenFile={onOpenFile} unified={unifiedComposer} />}
            {/* 等待提示与活动行互斥，避免同时显示多个动效 */}
            {streaming && !showLiveActivity && !showSettledAnswer && (
              <div className="msg-streaming-status" role="status" aria-live="off">
                <TextShimmer active={!hasContent && !isMotionReduced()}>{phase || (hasContent ? "正在生成" : "等待模型响应")}</TextShimmer>
                {!hasContent && waitSec > 0 && <span className="msg-streaming-elapsed">{waitSec}s</span>}
              </div>
            )}
            {/* 已停止 / 错误标记 */}
            {shouldShowGenerationError(m, authoritativeFinalText) && <div className="err-badge" title={m.errorText}>{m.errorText || "处理失败，请重试"}</div>}
          </>
        )}
        {/* 操作条：常显微透明，hover 加深 */}
        {actionsVisible && (
          <div className="msg-actions">
            <button className="msg-action" onClick={copyText} title="复制">
              {copied ? <Icon name="check" size={12} /> : <Icon name="copy" size={12} />}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
            {isUser && (
              <button className="msg-action" onClick={() => onResend && onResend(m.text)} title="重新发送">
                <Icon name="refresh" size={12} />
                <span>重发</span>
              </button>
            )}
            {isUser && onEditMessage && m.entryId && m.parentId && (
              <button className="msg-action" onClick={() => onEditMessage(m)} title="编辑并从这条消息之前分支重发；旧分支保留">
                <Icon name="edit" size={12} />
                <span>编辑</span>
              </button>
            )}
            {!isUser && onForkMessage && m.entryId && (
              <button className="msg-action" onClick={() => onForkMessage(m)} title="从这条消息创建独立分支会话">
                <Icon name="backlink" size={12} />
                <span>分叉</span>
              </button>
            )}
            {!isUser && isLastAssistant && onRegenerate && (
              <button className="msg-action" onClick={() => onRegenerate(m)} title="从本轮用户消息重新生成，旧回答保留为上一版">
                <Icon name="refresh" size={12} />
                <span>重新生成</span>
              </button>
            )}
            {versions?.total > 1 && (
              <span className="msg-version-switch" aria-label={`回答版本 ${versions.currentVersion} / ${versions.total}`}>
                <button
                  type="button"
                  className="msg-action"
                  disabled={versionSwitching || versions.currentVersion <= 1}
                  onClick={() => onSwitchVersion?.(versions.versions[versions.currentVersion - 2]?.leafId)}
                  title="切换到上一版"
                >‹</button>
                <span className="msg-version-label">第 {versions.currentVersion} / {versions.total} 版</span>
                <button
                  type="button"
                  className="msg-action"
                  disabled={versionSwitching || versions.currentVersion >= versions.total}
                  onClick={() => onSwitchVersion?.(versions.versions[versions.currentVersion]?.leafId)}
                  title="切换到下一版"
                >›</button>
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// 流式消息变化时只重新计算被 patch 的那一条；长会话的历史 Markdown、工具卡
// 不应随每个 token 一起重新渲染。操作回调保持稳定，工作区/线程真正变化时
// 则仍由 onOpenFile、threadId 等关键属性触发必要更新。
const MemoMessage = React.memo(Message, (previous, next) => {
  return previous.m === next.m
    && previous.model === next.model
    && previous.index === next.index
    && previous.prevRole === next.prevRole
    && previous.clientId === next.clientId
    && previous.threadId === next.threadId
    && previous.sessionId === next.sessionId
    && previous.phase === next.phase
    && previous.isLastAssistant === next.isLastAssistant
    && previous.versionSwitching === next.versionSwitching
    && previous.composerStatusVisible === next.composerStatusVisible
    && previous.workspace === next.workspace
    && previous.onOpenFile === next.onOpenFile
    && previous.onOpenSubagent === next.onOpenSubagent
    && previous.onEditMessage === next.onEditMessage
    && previous.onForkMessage === next.onForkMessage
    && previous.onRegenerate === next.onRegenerate
    && previous.onSwitchVersion === next.onSwitchVersion
    // 统一输入区开关：切换后用户气泡要在“原文”与“chip”之间重渲染。
    && previous.unifiedComposer === next.unifiedComposer
    // 历史 Run 事件缓存 / 工具参数流式进度：两者都可能在不改 m 的情况下单独到达，
    // 不在比较器里就会跳过重渲染（进度行不出现 / 历史轮次恢复不出来）。
    && previous.runEvents === next.runEvents
    && previous.pendingToolProgress === next.pendingToolProgress
    // 展开态是工具卡的唯一真源：集合不变才允许跳过重渲染，否则点击「展开」不会有反应。
    && previous.expandedToolIds === next.expandedToolIds
    // 执行流（TodoStepList / 过程区 / 下一步提示）随 todos / events / 运行态独立变化，
    // 不随消息引用 m 变化。漏比这里会让 2/4→3/4 推进、终态保留清单等更新被 memo 吞掉
    // （2026-12-17 item 22 全链路 E2E 复现：todoItems 已更新但主对话清单不渲染）。
    && previous.executionFlow?.todos === next.executionFlow?.todos
    && previous.executionFlow?.events === next.executionFlow?.events
    && previous.executionFlow?.running === next.executionFlow?.running
    && previous.executionFlow?.finishing === next.executionFlow?.finishing
    && previous.executionFlow?.notes === next.executionFlow?.notes
    && previous.executionFlow?.hidden === next.executionFlow?.hidden
    && previous.executionFlow?.defaultExpanded === next.executionFlow?.defaultExpanded
    && previous.executionFlow?.nextStep === next.executionFlow?.nextStep;
});

const REFERENCE_STATUS_TEXT = { resolved: "已解析", pending: "待解析", missing: "缺失" };

function ReferenceChips({ references = [], onOpenFile, unified = false }) {
  if (!references.length) return null;
  // 统一输入区（D3，flag 开）：技能/插件/会话/智能体也渲染 chip，并带三态（已解析/待解析/缺失）。
  if (unified) {
    return (
      <div className="msg-references" aria-label="本轮引用">
        {references.map((r) => {
          const meta = REFERENCE_KIND_META[r.kind] || REFERENCE_KIND_META.file;
          const tone = referenceStatusTone(r);
          const label = referenceChipLabel(r);
          const canOpen = r.kind === "file" && !!onOpenFile && tone !== "missing";
          const title = `${meta.label}：${r.target || label} · ${REFERENCE_STATUS_TEXT[tone]}${r.message ? ` · ${r.message}` : ""}`;
          const content = (
            <>
              <Icon name={meta.icon} size={12} />
              <span className="msg-reference-symbol">{meta.symbol}</span>
              <span className="msg-reference-label">{label}</span>
              <span className={`msg-reference-status is-${tone}`} aria-label={REFERENCE_STATUS_TEXT[tone]} title={REFERENCE_STATUS_TEXT[tone]}>
                <Icon name={tone === "resolved" ? "check" : tone === "missing" ? "warning" : "more"} size={10} />
              </span>
            </>
          );
          return canOpen ? (
            <button type="button" className={`msg-reference-chip ${tone}`} key={r.id} onClick={() => onOpenFile(r.metadata?.relativePath || r.target)} title={`打开引用：${label}`}>{content}</button>
          ) : (
            <span className={`msg-reference-chip ${tone}`} key={r.id} title={title}>{content}</span>
          );
        })}
      </div>
    );
  }
  return (
    <div className="msg-references" aria-label="本轮引用">
      {references.map((r) => {
        // 2026-11-11-005：气泡里的引用同样只显示短名（完整路径进 title），不再裸露 @长路径。
        const meta = REFERENCE_KIND_META[r.kind] || REFERENCE_KIND_META.file;
        const label = referenceChipLabel(r) || r.metadata?.name || r.metadata?.relativePath || pathBaseName(r.target || "") || r.target;
        const canOpen = r.kind === "file" && !!onOpenFile && r.status !== "missing";
        const content = <><Icon name={meta.icon || "file"} size={12} /><span className="msg-reference-symbol">{meta.symbol || "@"}</span><span className="msg-reference-label">{label}</span></>;
        return canOpen ? (
          <button type="button" className={`msg-reference-chip ${r.status || ""}`} key={r.id} onClick={() => onOpenFile(r.metadata?.relativePath || r.target)} title={`打开引用：${r.target || label}`}>{content}</button>
        ) : (
          <span className={`msg-reference-chip ${r.status || ""}`} key={r.id} title={r.message || `${meta.label || "引用"}：${r.target || label}`}>{content}</span>
        );
      })}
    </div>
  );
}

// ========== 思考过程块（证据层，默认收起；真按钮 + ARIA，键盘可展开） ==========
function ThinkingBlock({ text, startTime, streaming, embedded = false }) {
  // 结论优先：思考属于可展开的证据层，默认收起；默认值尊重设置面板的 thinkingDefaultOpen。
  const [expanded, setExpanded] = useState(() => loadSettings().thinkingDefaultOpen === true);
  const [duration, setDuration] = useState(null);
  const idRef = useRef(null);
  if (idRef.current === null) idRef.current = `thinking-${Math.random().toString(36).slice(2, 9)}`;

  // 流式结束时：计算耗时
  useEffect(() => {
    if (streaming) return;
    if (startTime) setDuration(((Date.now() - startTime) / 1000).toFixed(1));
  }, [streaming, startTime]);

  if (embedded) {
    return (
      <section className={`thinking-process-inline ${streaming ? "is-streaming" : ""}`}>
        <div className="thinking-process-heading">
          <ToolIdentityIcon name="__thinking__" size={12} />
          <span>思考</span>
          {streaming ? <span>思考中…</span> : duration ? <span>思考了 {duration}s</span> : <span>{String(text || "").length} 字</span>}
        </div>
        <div className="thinking-text">{text}</div>
      </section>
    );
  }

  return (
    <div className={`thinking-block ${expanded ? "expanded" : ""}`}>
      <button
        type="button"
        className="thinking-header"
        aria-expanded={expanded}
        aria-controls={idRef.current}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="thinking-icon" aria-hidden="true"><Icon name={expanded ? "chevronDown" : "chevronRight"} size={12} /></span>
        <span className="thinking-label"><ToolIdentityIcon name="__thinking__" size={12} /> 思考</span>
        {streaming && <span className="thinking-status">思考中…</span>}
        {!streaming && duration && <span className="thinking-status">思考了 {duration}s</span>}
        {!streaming && !duration && <span className="thinking-status">{text.length} 字</span>}
      </button>
      {expanded && <div className="thinking-text" id={idRef.current}>{text}</div>}
    </div>
  );
}

/** 子代理轨迹追加：连续同类文本（思考/正文）合并，避免碎片化；有界存储。 */
function appendSubagentTrace(list, item) {
  const next = Array.isArray(list) ? list.slice() : [];
  if (!item) return next;
  const last = next[next.length - 1];
  if ((item.kind === "thinking" || item.kind === "text") && last && last.kind === item.kind) {
    next[next.length - 1] = { ...last, text: `${last.text || ""}${item.text || ""}`.slice(-20000) };
  } else {
    next.push(item);
  }
  if (next.length > 240) next.splice(0, next.length - 240);
  return next;
}

// ========== 编辑流水线阶段条（P2-A，方案 §5.2） ==========
/**
 * 阶段状态 → 图标/文案。skipped 是「sourceMarkdown 直通，跳过本阶段」，
 * 不是失败；revise 是验收要求修订，也不是失败。此前一律落到 close 图标，
 * 导致用户看到「规划结构 ✗ / 撰写正文 ✗」误以为流水线出错。
 */
function pipelineStageMeta(status) {
  const value = String(status || "running").toLowerCase();
  if (["done", "pass", "completed", "ok"].includes(value)) return { icon: "check", label: "完成", tone: "done" };
  if (["skipped", "skip"].includes(value)) return { icon: "minus", label: "跳过", tone: "skipped" };
  if (["revise", "needs_revision"].includes(value)) return { icon: "warning", label: "需修订", tone: "revise" };
  if (value === "revise_failed") return { icon: "close", label: "修订失败", tone: "failed" };
  if (["failed", "error"].includes(value)) return { icon: "close", label: "失败", tone: "failed" };
  if (["cancelled", "canceled", "aborted"].includes(value)) return { icon: "stop", label: "已取消", tone: "cancelled" };
  return { icon: "flow", label: "进行中", tone: "running" };
}

function PipelineCard({ block, onOpenFile }) {
  const [expanded, setExpanded] = useState(block.status === "running");
  const stages = Array.isArray(block.stages) ? block.stages : [];
  const runningStage = stages.find((stage) => stage.status === "running");
  const failed = stages.some((stage) => ["failed", "error"].includes(String(stage.status))) || block.status === "failed";
  const needsAttention = !failed && (block.reviseFailed || block.verdict === "revise" || stages.some((stage) => String(stage.status) === "revise_failed"));
  const statusText = block.status === "failed"
    ? "未通过验收"
    : block.status === "cancelled"
      ? "已取消"
      : block.reviseFailed
        ? "已生成首稿（修订未完成）"
        : block.status === "completed" && block.verdict === "revise"
          ? "已交付（有未通过项）"
          : block.status === "completed"
            ? "已交付"
            : runningStage
              ? `进行中：${runningStage.label || runningStage.stage}`
              : "进行中";
  const statusIcon = failed ? "close" : needsAttention ? "warning" : block.status === "completed" ? "check" : "flow";
  return (
    <section className={`pipeline-card ${block.status || "running"}`} aria-label={`编辑流水线（${block.format === "pptx" ? "PPT" : "Word"}）`}>
      <button type="button" className="pipeline-card-head" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}>
        <span className="pipeline-card-icon"><Icon name={statusIcon} size={14} /></span>
        <span className="pipeline-card-title">
          <strong>编辑流水线 · {block.format === "pptx" ? "PPT" : "Word"}</strong>
          <small>{stages.length ? stages.map((stage) => stage.label || stage.stage).join(" → ") : "规划 → 撰写 → 排版 → 验收"}</small>
          {(block.templateTitle || block.isFallback) && (
            <small className="pipeline-card-template">
              {block.isFallback
                ? "通用报告版式（未命中专项模板）"
                : `${block.templateTitle}${block.presetLabel ? ` · ${block.presetLabel}` : ""}`}
            </small>
          )}
        </span>
        <span className="pipeline-card-status">{block.status === "running" && <i />} {statusText}</span>
        <span className={`pipeline-card-chevron ${expanded ? "open" : ""}`}><Icon name="chevronRight" size={12} /></span>
      </button>
      {expanded && <div className="pipeline-card-body">
        <ol className="pipeline-stages">
          {stages.map((stage) => {
            const meta = pipelineStageMeta(stage.status);
            return (
              <li key={stage.stage} className={`pipeline-stage ${meta.tone}`}>
                <span className="pipeline-stage-icon"><Icon name={meta.icon} size={12} /></span>
                <div className="pipeline-stage-info">
                  <b>{stage.label || stage.stage}</b>
                  <em>{meta.label}{stage.artifact ? ` · ${stage.artifact}` : ""}</em>
                  {stage.issues?.length > 0 && <span className="pipeline-stage-issues">{stage.issues.slice(0, 3).join("；")}</span>}
                  {Array.isArray(stage.checks) && stage.checks.includes("qa_skipped_environment") && (
                    <span className="pipeline-stage-issues">验收跳过：环境不可用</span>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
        {block.deliverable && (
          <div className="pipeline-deliverable">
            <b>产物</b>
            {onOpenFile
              ? <button type="button" className="pipeline-open" onClick={() => onOpenFile(block.deliverable)}>{block.deliverable}</button>
              : <span>{block.deliverable}</span>}
          </div>
        )}
        {block.issues?.length > 0 && <div className="pipeline-issues" role="status">待改进：{block.issues.slice(0, 4).join("；")}</div>}
      </div>}
    </section>
  );
}

function SubagentCard({ block, onOpenDetail }) {
  const [expanded, setExpanded] = useState(block.status === "running");
  const statusText = SUBAGENT_STATUS_LABELS[block.status] || "执行中";
  const roleText = SUBAGENT_ROLE_LABELS[block.role] || "只读任务";
  const expertText = String(block.agentName || "").trim();
  const subjectText = expertText ? `${expertText} · ${roleText}` : roleText;
  const content = block.summary || block.preview || "";
  const tools = Array.isArray(block.tools) ? block.tools : [];
  const runningTools = tools.filter((tool) => tool.status !== "done").length;
  const verdictText = { pass: "核验通过", revise: "核验需修订", fail: "核验不通过", unverified: "核验未完成" }[block.verdict] || "";
  // 批次 4 / B3：同一次派发内的尝试时间线（单次执行返回空数组，不显示冗余字样）。
  const attempts = buildSubagentAttempts(block);
  return (
    <section className={`subagent-card ${block.status || "running"}`} aria-label={`子 Agent：${subjectText}`}>
      <button type="button" className="subagent-card-head" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}>
        <span className="subagent-card-icon">
          <子代理身份图标
            role={block.role}
            size={18}
            state={block.status}
            agentIcon={block.agentIcon}
            agentColor={block.agentColor}
          />
        </span>
        <span className="subagent-card-title"><strong>子 Agent · {subjectText}</strong><small>{block.activity || "隔离上下文 · 不继承主对话"}</small></span>
        {tools.length > 0 && <span className="subagent-card-toolcount">{runningTools ? `${tools.length} 个工具 · ${runningTools} 进行中` : `${tools.length} 个工具`}</span>}
        {attempts.length > 0 && <span className="subagent-card-rounds" title="同一次派发内的重跑次数">{`共 ${attempts.length} 次尝试`}</span>}
        <span className="subagent-card-status">{block.status === "running" && <i />} {statusText}</span>
        <span className={`subagent-card-chevron ${expanded ? "open" : ""}`}><Icon name="chevronRight" size={12} /></span>
      </button>
      {expanded && <div className="subagent-card-body">
        <div className="subagent-card-actions">
          <button type="button" className="subagent-open-detail" onClick={() => onOpenDetail?.(block)}>
            <Icon name="file" size={12} /> 在右侧查看完整过程
          </button>
        </div>
        {block.task && <div className="subagent-task"><b>子任务</b><span>{block.task}</span></div>}
        {block.thinking && <div className="subagent-thinking"><b>思考</b><span>{block.thinking}</span></div>}
        {tools.length > 0 && <div className="subagent-tools">
          <b>工具调用</b>
          <div className="subagent-tool-list">
            {tools.map((tool, index) => (
              <span key={tool.toolCallId || `${tool.name}-${index}`} className={`subagent-tool ${tool.status === "done" ? (tool.isError ? "error" : "done") : tool.status === "planned" ? "planned" : "running"}`}>
                <Icon name={toolIdentity(tool.name).icon} size={12} />
                <em>{tool.name}</em>
                <i>{tool.status === "done" ? (tool.isError ? "失败" : "完成") : tool.status === "planned" ? "计划" : "执行中"}</i>
              </span>
            ))}
          </div>
        </div>}
        {verdictText && <div className={`subagent-verdict ${block.verdict}`}><b>核验</b><span>{verdictText}</span></div>}
        {attempts.length > 0 && <div className="subagent-attempts">
          <b>尝试时间线</b>
          <ol>
            {attempts.map((attempt) => (
              <li key={attempt.index}><em>{`第 ${attempt.index} 次`}</em><span>{attempt.text}</span></li>
            ))}
          </ol>
        </div>}
        {block.error && <div className="subagent-error" role="alert">{block.error}</div>}
        {content && <div className={`subagent-result ${block.status === "running" ? "preview" : ""}`}>{block.status === "running" ? readableProgressText(content) : <SafeMarkdown text={content} />}</div>}
        {!content && !block.error && <div className="subagent-placeholder">子任务使用隔离上下文与受权工具执行，不继承主对话内容。</div>}
      </div>}
    </section>
  );
}


function AskBlock({ block, clientId, threadId, onAnswered, onExpired }) {
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  // 提问有 30 分钟时间窗口：服务端超时后按假设继续，卡片必须同步失效而不是继续接受输入。
  const expired = Boolean(block.expired);
  const cancelled = Boolean(block.cancelled);
  // v0.13.5：结构化表单（fields）与旧的快捷选项/单行输入兼容。
  const fields = Array.isArray(block.fields) ? block.fields : [];
  const [formValues, setFormValues] = useState({});
  const setFormField = (id, value) => setFormValues((previous) => ({ ...previous, [id]: value }));

  const submit = async (text) => {
    const answer = (text || "").trim();
    if (!answer || sending || expired) return;
    setSending(true);
    setError("");
    try {
      const res = await fetch("/api/agent/answer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client: clientId, thread: threadId, answer }),
      });
      const result = await res.json().catch(() => ({}));
      if (res.status === 404) {
        onExpired?.(block.id);
        throw new Error("该问题已失效（超过 30 分钟未回答或已在别处回答），回答未提交");
      }
      if (!res.ok) throw new Error(result.error || `回答失败（${res.status}）`);
      onAnswered?.(block.id, answer);
      setInput("");
    } catch (e) {
      setError(e.message || "回答失败，请重试");
    }
    setSending(false);
  };

  const submitForm = () => {
    const missing = fields.find((field) => {
      const value = formValues[field.id];
      return field.required && (Array.isArray(value) ? value.length === 0 : !String(value ?? "").trim());
    });
    if (missing) { setError(`请填写：${missing.label}`); return; }
    const answer = fields.map((field) => {
      const value = formValues[field.id];
      return `${field.label}：${Array.isArray(value) ? value.join("、") : String(value ?? "")}`;
    }).join("\n");
    setError("");
    submit(answer);
  };

  const skip = async () => {
    if (sending || expired) return;
    setSending(true);
    setError("");
    try {
      const res = await fetch("/api/agent/answer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client: clientId, thread: threadId, skip: true }),
      });
      const result = await res.json().catch(() => ({}));
      if (res.status === 404) {
        onExpired?.(block.id);
        throw new Error("该问题已失效（超过 30 分钟未回答或已在别处回答）");
      }
      if (!res.ok) throw new Error(result.error || `跳过失败（${res.status}）`);
      onAnswered?.(block.id, "（已跳过，按专业判断继续）");
    } catch (e) {
      setError(e.message || "跳过失败，请重试");
    }
    setSending(false);
  };

  // 已回答 / 已超时 / 已取消：不再保留可交互大卡片，只留一行回执，避免历史被问答块塞满。
  if (block.answer || expired) {
    const answerText = String(block.answer || "").replace(/\s+/g, " ").trim().slice(0, 120);
    const statusText = block.answer ? `已回答：${answerText || "（已跳过）"}` : cancelled ? "本轮已中断，问题已取消" : "已超时，Agent 已按假设继续";
    return (
      <div className={`ask-receipt ${block.answer ? "answered" : cancelled ? "cancelled" : "expired"}`} role="status" title={String(block.question || "")}>
        <Icon name={block.answer ? "check" : "info"} size={12} />
        <span className="ask-receipt-question">{String(block.question || "").replace(/\s+/g, " ").trim().slice(0, 80)}</span>
        <span className="ask-receipt-status">{statusText}</span>
      </div>
    );
  }

  return (
    <div className={`ask-block ${block.answer ? "answered" : ""} ${expired ? "expired" : ""}`}>
      <div className="ask-head">
        <Icon name="comment" size={12} />
        <span className="ask-title">需要你确认</span>
        {(() => { const 归属 = 交互归属文案(block.owner); return 归属 ? <span className="interaction-owner" title={归属.title}>{归属.text}</span> : null; })()}
        {block.answer && <span className="ask-status">✓ 已回答</span>}
        {!block.answer && expired && <span className="ask-status expired">{cancelled ? "已取消" : "已超时"}</span>}
      </div>
      <div className="ask-question">{block.question}</div>
      {block.answer ? (
        <div className="ask-answer">你的回答：{block.answer}</div>
      ) : expired ? (
        <div className="ask-expired" role="status">
          {cancelled
            ? "本轮已中断，该问题不再接受回答。如需继续，请直接在下方输入消息说明。"
            : "超过 30 分钟未回答，Agent 已按自己的假设继续（本轮不再接受该问题的回答）。如需修正，请直接在下方输入消息说明。"}
        </div>
      ) : fields.length ? (
        <div className="ask-form">
          {fields.map((field) => (
            <label className="ask-field" key={field.id}>
              <span className="ask-field-label">{field.label}{field.required ? " *" : ""}</span>
              {field.type === "select" ? (
                <select
                  className="ask-field-input"
                  value={String(formValues[field.id] ?? "")}
                  onChange={(e) => setFormField(field.id, e.target.value)}
                >
                  <option value="">请选择…</option>
                  {(field.options || []).map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                </select>
              ) : field.type === "radio" ? (
                <span className="ask-field-options">
                  {(field.options || []).map((opt) => (
                    <label key={opt}>
                      <input
                        type="radio"
                        name={`${block.id}:${field.id}`}
                        checked={String(formValues[field.id] ?? "") === opt}
                        onChange={() => setFormField(field.id, opt)}
                      />
                      {opt}
                    </label>
                  ))}
                </span>
              ) : field.type === "checkbox" ? (
                <span className="ask-field-options">
                  {(field.options || []).map((opt) => {
                    const selected = Array.isArray(formValues[field.id]) ? formValues[field.id] : [];
                    return (
                      <label key={opt}>
                        <input
                          type="checkbox"
                          checked={selected.includes(opt)}
                          onChange={() => setFormField(field.id, selected.includes(opt) ? selected.filter((value) => value !== opt) : [...selected, opt])}
                        />
                        {opt}
                      </label>
                    );
                  })}
                </span>
              ) : field.type === "file" ? (
                <input
                  className="ask-field-input"
                  type="file"
                  accept={field.accept || undefined}
                  onChange={(e) => setFormField(field.id, e.target.files?.[0]?.name || "")}
                />
              ) : (
                <input
                  className="ask-field-input"
                  placeholder={field.placeholder || "请输入…"}
                  value={String(formValues[field.id] ?? "")}
                  onChange={(e) => setFormField(field.id, e.target.value)}
                />
              )}
            </label>
          ))}
          <div className="ask-actions">
            <button className="btn primary ask-submit" onClick={submitForm} disabled={sending}>
              {sending ? "…" : "提交"}
            </button>
            <button className="btn ask-skip" onClick={skip} disabled={sending}>跳过并继续</button>
          </div>
          {error && <div className="ask-error" role="alert">{error}</div>}
        </div>
      ) : (
        <>
          {block.options?.length > 0 && (
            <div className="ask-options">
              {block.options.map((opt, i) => (
                <button key={i} className="ask-opt" onClick={() => submit(opt)}>{opt}</button>
              ))}
            </div>
          )}
          <div className="ask-input-row">
            <input
              className="ask-input"
              placeholder="输入你的回答…"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submit(input); } }}
            />
            <button className="btn primary ask-submit" onClick={() => submit(input)} disabled={sending}>
              {sending ? "…" : "发送"}
            </button>
            <button className="btn ask-skip" onClick={skip} disabled={sending}>跳过</button>
          </div>
          {error && <div className="ask-error" role="alert">{error}</div>}
        </>
      )}
    </div>
  );
}

// ========== 工具审批卡片（opencode 式：允许一次 / 总是允许 / 拒绝） ==========
/**
 * Qoder P1-4：交互归属文案。仅在服务端开关 qoderInteractionOwner 打开时，
 * ask_user / tool_approval_request 载荷才带 owner；关闭时 block.owner 为 null，不渲染标签。
 */
function 交互归属文案(owner) {
  const kind = String(owner?.kind || "");
  const id = String(owner?.id || "");
  const short = id.length > 18 ? `${id.slice(0, 15)}…` : id;
  if (kind === "subagent") return { text: `来自子代理${short ? ` · ${short}` : ""}`, title: `该交互由子代理 ${id} 发起` };
  if (kind === "turn") return { text: "来自本轮任务", title: `该交互属于本轮 Run ${id}` };
  if (kind === "session") return { text: "来自会话", title: `该交互属于会话 ${id}` };
  return null;
}

// 地图审批上下文（方案 2026-11-18-002 B）：固化卡展示影响半径（要素数/几何/演示标记），
// 数据取自既有草稿列表接口（mapDrafts），不新增事件；仅卡片未决时拉取一次。
const MAP_FIXATE_TOOL = "map_fixate_layer";
// 破坏性地图工具：审批卡须明示"不可自动撤销"（B2 可逆性声明）。
const MAP_DESTRUCTIVE_TOOLS = new Set(["map_reset", "map_edit", "map_import"]);
function useMapApprovalContext(tool, input, active) {
  const [info, setInfo] = useState(null);
  useEffect(() => {
    if (!active || String(tool || "").toLowerCase() !== MAP_FIXATE_TOOL) return undefined;
    const raw = String(input || "");
    const slash = raw.lastIndexOf("/");
    const project = slash > 0 ? raw.slice(0, slash) : "";
    const draftId = slash > 0 ? raw.slice(slash + 1) : "";
    if (!project || !draftId) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const r = await mapDrafts(project);
        const draft = (r?.drafts || []).find((d) => String(d.id) === draftId) || null;
        if (!cancelled) setInfo({ project, draftId, draft });
      } catch {
        if (!cancelled) setInfo({ project, draftId, draft: null });
      }
    })();
    return () => { cancelled = true; };
  }, [active, tool, input]);
  return info;
}

function ApprovalBlock({ block, onExpire }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const toolKey = String(block.tool || "").toLowerCase();
  const fixateInfo = useMapApprovalContext(block.tool, block.input, !block.decision);
  const toolNames = {
    officecli: "Office CLI", bash: "命令", write: "写入文件", map_edit: "地图样式编辑", map_import: "地图数据导入",
    map_fixate_layer: "地图草稿固化", map_reset: "地图基线重置",
  };
  const toolLabel = toolNames[toolKey] || block.tool || "工具";
  const destructive = MAP_DESTRUCTIVE_TOOLS.has(toolKey);

  const decide = async (decision) => {
    if (sending || block.decision) return;
    setSending(true);
    setError("");
    try {
      await resolveAgentApproval(block.id, decision);
      // 成功也立刻收起：不等 tool_approval_resolved 回传（重连/丢帧时可能漏发）。
      onExpire?.(block, String(decision));
    } catch (e) {
      if (Number(e?.status) === 409) {
        // 磁盘仍有 pending，但当前进程不持有 Promise（2026-11-23-002 v2）。
        // 保留卡片：执行结果未知，不能宣告成功、也不能断言未执行。
        setError("本次审批未能确认送达（可能服务已重启或运行在其他实例），该操作是否执行未知；请先查看本轮状态，再决定是否重发。");
        return;
      }
      if (Number(e?.status) === 404) {
        // 审批已超时/已在别处结算（服务端 APPROVAL_TIMEOUT_MS 5 分钟）。此时 Agent 侧
        // 早已 reject，点与不点都不会执行——直接收起卡片，避免用户反复点、每次都撞 404。
        onExpire?.(block, "expired");
        setError("该审批已失效（已超时或已在别处处理），本轮操作不会执行");
        return;
      }
      // 网络层失败（服务不可达）不能判为失效，保留卡片让用户重试。
      setError(e.message || "审批提交失败，请重试");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={`approval-block ${block.decision ? "resolved" : ""}`} data-approval-id={block.id || ""} tabIndex={-1}>
      <div className="approval-head">
        <Icon name="shield" size={12} />
        <span className="approval-title">需要审批：{toolLabel}</span>
        {(() => { const 归属 = 交互归属文案(block.owner); return 归属 ? <span className="interaction-owner" title={归属.title}>{归属.text}</span> : null; })()}
        {block.decision === "allow" && <span className="approval-status">✓ 已允许（仅本次）</span>}
        {block.decision === "always" && <span className="approval-status">✓ 已总是允许（全局规则）</span>}
        {block.decision === "deny" && <span className="approval-status denied">✕ 已拒绝</span>}
      </div>
      <div className="approval-command">{block.input}</div>
      {/* B1/B2 影响半径与可逆性声明（方案 2026-11-18-002）：固化卡回读真实草稿状态，
          避免用户只凭 agent 文字摘要无脑放行；安全语义（allow/always/deny）不变。 */}
      {toolKey === MAP_FIXATE_TOOL && !block.decision && (
        <div className="approval-impact">
          {fixateInfo?.draft ? (
            <>
              <div className="approval-impact-row">
                <b>影响半径</b>：固化 {fixateInfo.draft.features} 个要素（{fixateInfo.draft.geometryType || "未知几何"}{fixateInfo.draft.demo ? " · 演示数据" : ""}）→ 正式图层「{fixateInfo.draft.name || "未命名"}」
              </div>
              <div className="approval-impact-row">
                <b>可逆性</b>：固化生成新正式层，不进入回收站；回退须删除该正式层（需审批）或整体 map_reset 基线重置。
              </div>
              {/* B5 缩略预览（方案 2026-11-18-002）：复用只读小地图按 draftId 过滤回放，
                  不切面板即可核对；预览只读，不含固化/编辑入口。 */}
              <div className="approval-preview">
                <MiniMapPreview
                  project={fixateInfo.project}
                  height={140}
                  draftIdFilter={fixateInfo.draftId}
                  compact
                  refreshToken={fixateInfo.draft.revision || 0}
                />
              </div>
            </>
          ) : fixateInfo ? (
            <div className="approval-impact-row">草稿 {fixateInfo.draftId} 不存在或已被固化/丢弃，执行将返回失败。</div>
          ) : (
            <div className="approval-impact-row"><b>可逆性</b>：固化生成新正式层，不进入回收站；回退须删除该正式层（需审批）或整体 map_reset 基线重置。</div>
          )}
        </div>
      )}
      {destructive && !block.decision && (
        <div className="approval-impact">
          <div className="approval-impact-row"><b>可逆性</b>：该操作写入正式图层/基线，不可自动撤销；删除的图层进入回收站（.trash），基线重置不可撤销。</div>
        </div>
      )}
      {block.decision && (
        <div className="approval-scope resolved-scope">
          {block.decision === "always"
            ? "已写入本机全局规则：同类命令跨会话、跨项目、跨工作区不再询问，可在「设置 → 审批与权限」撤销。"
            : block.decision === "allow"
              ? "只放行本次调用，不影响后续同类命令。"
              : "已拒绝本次调用，Agent 不会再执行这条命令。"}
        </div>
      )}
      {!block.decision && (
        <>
          <div className="approval-actions">
            <button className="btn primary approval-allow" onClick={() => decide("allow")} disabled={sending}>
              {toolKey === MAP_FIXATE_TOOL && fixateInfo?.draft ? `固化 ${fixateInfo.draft.features} 个要素` : "允许一次"}
            </button>
            <button className="btn approval-always" onClick={() => decide("always")} disabled={sending} title="写入本机全局权限规则：同一工具的同类命令不再逐次询问，跨会话、跨项目立即生效，可在设置中撤销">总是允许</button>
            <button className="btn approval-deny" onClick={() => decide("deny")} disabled={sending}>拒绝</button>
          </div>
          <div className="approval-scope">
            「总是允许」会把规则写入本机全局配置（跨会话、跨项目、跨工作区生效），可在「设置 → 审批与权限」随时撤销。
          </div>
          {error && <div className="ask-error" role="alert">{error}</div>}
        </>
      )}
    </div>
  );
}

// ========== 上下文用量圈 ==========
// variant="text"：输入卡下方状态栏里的纯文本形态（「上下文 34%」），弹层向上展开；
// 弹层内容不变，仍提供「压缩上下文」入口。其余形态保留环形触发器。
function ContextUsageRing({ usage, contextWindow, contextTokens, compactThreshold, compactionMode, compactionReserveTokens, compactionKeepRecentTokens, compaction, model, compacting, busy, onCompact, variant = "default" }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const inline = variant === "inline";
  // 2026-12-16 F-II-3：四态展示（真零 0%·新会话 / 未知 — / 已知 / 旧值 stale），不再把未知压成 0%。
  const details = usageDetails(usage);
  const state = details.state;
  const contextKnown = state !== USAGE_STATE.UNKNOWN;
  const effectiveTokens = contextKnown ? Math.max(0, Number(contextTokens ?? details.context ?? 0) || 0) : null;
  const percentage = contextKnown ? Math.min(100, Math.round((effectiveTokens / Math.max(1, contextWindow)) * 100)) : 0;
  const hasThreshold = Number(compactThreshold) > 0;
  const thresholdPercentage = hasThreshold ? Math.min(100, Math.round((compactThreshold / Math.max(1, contextWindow)) * 100)) : null;
  const tone = state === USAGE_STATE.STALE ? "stale"
    : state === USAGE_STATE.UNKNOWN ? "unknown"
      : state === USAGE_STATE.ZERO ? "zero"
        : percentage >= 85 ? "danger" : percentage >= 60 ? "warning" : "ok";
  const percentageText = contextKnown ? `${percentage}%` : "—";
  const tokenText = state === USAGE_STATE.UNKNOWN ? "未知"
    : state === USAGE_STATE.ZERO ? "新会话"
      : state === USAGE_STATE.STALE ? `${formatTokenCount(effectiveTokens)}·旧`
        : formatTokenCount(effectiveTokens);
  const ringTitle = state === USAGE_STATE.UNKNOWN
    ? `上下文 未知 / ${formatTokenCount(contextWindow)} tokens${hasThreshold ? ` · 压缩线 ${formatTokenCount(compactThreshold)}` : ""}`
    : `上下文 ${formatTokenCount(effectiveTokens)} / ${formatTokenCount(contextWindow)} tokens${hasThreshold ? ` · 压缩线 ${formatTokenCount(compactThreshold)}` : ""}${state === USAGE_STATE.STALE ? " · 旧值（等待本轮实测）" : state === USAGE_STATE.ZERO ? " · 新会话" : ""}`;
  const reserveTokens = Number(compactionReserveTokens) > 0 ? Number(compactionReserveTokens) : 0;
  const keepRecentTokens = Number(compactionKeepRecentTokens) > 0 ? Number(compactionKeepRecentTokens) : 0;
  const compactCount = Number(compaction?.count || 0);
  const radius = inline ? 10 : 14;
  const viewBox = inline ? 28 : 36;
  const center = viewBox / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (circumference * percentage) / 100;

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (!wrapRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  return (
    <div className={`context-ring-wrap ${inline ? "inline" : ""} ${open ? "open" : ""}`} ref={wrapRef}>
      <button
        type="button"
        className={`context-ring-button ${tone} ${state}`}
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        data-usage-state={state}
        title={ringTitle}
      >
        <span className="context-ring-svg" aria-hidden="true">
          <svg viewBox={`0 0 ${viewBox} ${viewBox}`}>
            <circle className="context-ring-track" cx={center} cy={center} r={radius} />
            {contextKnown && <circle className="context-ring-progress" cx={center} cy={center} r={radius} style={{ strokeDasharray: circumference, strokeDashoffset: offset }} />}
          </svg>
          {!inline && <strong>{percentageText}</strong>}
        </span>
        {inline ? (
          <span className="context-ring-label inline"><b>{percentageText}</b><small>{tokenText}</small></span>
        ) : (
          <span className="context-ring-label"><b>上下文</b><small>{contextKnown ? tokenText : "—"}</small></span>
        )}
      </button>
      {open && (
        <div className="context-ring-pop" role="dialog" aria-label="上下文用量">
          <div className="context-ring-pop-head">
            <span><strong>上下文记录</strong><small>{modelDisplayName(model)}</small></span>
            <span className={`context-ring-percent ${tone}`}>{percentageText}</span>
          </div>
          {state !== USAGE_STATE.KNOWN && (
            <div className="context-ring-state-hint">
              {state === USAGE_STATE.ZERO
                ? "真实零：尚未产生上下文用量（新会话）"
                : state === USAGE_STATE.STALE
                  ? "旧值：本轮尚未拿到实测上下文用量，暂保留上次数据"
                  : usage?.contextSource === "unknown_after_compaction"
                    ? "未知：压缩已完成，等待下一轮实测或运行时快照同步"
                    : "未知：等待恢复/运行时快照同步"}
            </div>
          )}
          <div className="context-ring-meter">
            <i style={{ width: `${percentage}%` }} />
            {hasThreshold && thresholdPercentage < 100 && <em className="context-ring-marker" style={{ left: `${thresholdPercentage}%` }} title={`压缩线 ${thresholdPercentage}%`} />}
          </div>
          <div className="context-ring-stats">
            <span>当前 <b>{contextKnown ? effectiveTokens.toLocaleString() : "—"}</b></span>
            <span>上限 <b>{contextWindow.toLocaleString()}</b></span>
            <span>压缩机制 <b>{compactionMode === "pi-native" ? "Pi 自动" : compactionMode === "app-fallback" ? "未知模型兜底" : "手动"}</b></span>
          </div>
          <div className="context-ring-budget">
            <div className="crb-row">
              <span>压缩线</span>
              <b>{hasThreshold ? `${Number(compactThreshold).toLocaleString()} tokens（${thresholdPercentage}%）` : "已关闭"}</b>
            </div>
            <div className="crb-hint">
              {hasThreshold && reserveTokens > 0
                ? `= 窗口 ${contextWindow.toLocaleString()} − 预留 ${reserveTokens.toLocaleString()} tokens（留给回复与工具调用）`
                : "当前模型没有自动压缩线，需要手动压缩。"}
            </div>
            <div className="crb-row">
              <span>压缩后保留</span>
              <b>{keepRecentTokens > 0 ? `最近 ${keepRecentTokens.toLocaleString()} tokens` : "由服务端决定"}</b>
            </div>
            <div className="crb-row">
              <span>上次压缩</span>
              <b>
                {compactCount > 0
                  ? `${compactCount} 次${compaction?.at ? ` · ${new Date(compaction.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}` : ""}${Number(compaction?.messageCount) > 0 ? ` · ${Number(compaction.messageCount)} 条` : ""}${compaction?.tokensBefore ? ` · 压缩前 ${Number(compaction.tokensBefore).toLocaleString()}` : ""}`
                  : "本次会话尚未压缩"}
              </b>
            </div>
            <div className="crb-hint">进度圈变色（60% 提醒 / 85% 偏高）只是观感提示；真正触发压缩的是压缩线，不是这两个颜色。</div>
          </div>
          <div className="context-ring-breakdown">
            <span>输入 {details.input.toLocaleString()}</span>
            <span>缓存读 {details.cacheRead.toLocaleString()}</span>
            <span>缓存写 {details.cacheWrite.toLocaleString()}</span>
            <span>输出 {details.output.toLocaleString()}</span>
          </div>
          <button type="button" className="context-ring-compact" onClick={onCompact} disabled={busy || compacting}>
            <Icon name={compacting ? "loading" : "layers"} size={12} className={compacting ? "icon-loading" : ""} />
            {compacting ? "压缩中…" : busy ? "任务完成后可压缩" : "压缩上下文"}
          </button>
        </div>
      )}
    </div>
  );
}

// ========== 工具审批模式（每次询问 / 自动批准） ==========
// 输入栏左下的下拉选择：一眼看清当前档位，并能直接切换。
function ApprovalModeControl({ mode, saving, onChange }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const automatic = mode === "auto";

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (!wrapRef.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const pick = (next) => {
    setOpen(false);
    if (next !== mode) onChange(next);
  };

  return (
    <div className={`approval-mode-wrap ${open ? "open" : ""}`} ref={wrapRef}>
      <button
        type="button"
        className={`approval-mode-control ${automatic ? "auto" : "ask"}`}
        onClick={() => setOpen((value) => !value)}
        disabled={saving}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={automatic ? "工具审批：自动批准" : "工具审批：每次询问"}
        title={automatic ? "自动批准：放行原本需要逐次询问的操作，deny 规则仍然生效（本机全局，可在下拉里切换）" : "每次询问：工具写入或危险操作逐次确认（本机全局，可在下拉里切换）"}
      >
        <Icon name={automatic ? "shield" : "shieldPlain"} size={14} />
        <span>{automatic ? "自动" : "询问"}</span>
        <Icon name="chevronDown" size={11} className="approval-mode-chevron" />
      </button>
      {open && (
        <div className="approval-mode-menu" role="menu" aria-label="工具审批模式">
          <button
            type="button"
            role="menuitemradio"
            aria-checked={automatic}
            className={automatic ? "on" : ""}
            onClick={() => pick("auto")}
          >
            <Icon name="shield" size={13} />
            <span><strong>自动批准</strong><small>放行原本需询问的操作；deny 规则仍然生效</small></span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!automatic}
            className={!automatic ? "on" : ""}
            onClick={() => pick("ask")}
          >
            <Icon name="shieldPlain" size={13} />
            <span><strong>每次询问</strong><small>写入与危险操作逐次确认</small></span>
          </button>
          <p className="approval-mode-note">本机全局生效，跨会话与项目保持一致。</p>
        </div>
      )}
    </div>
  );
}

// ========== 输入框上方任务入口：点击查看，离开后自动收起 ==========
function TaskProgressCard({ tasks, running = false, onOpenWorkspacePopover = null }) {
  const [open, setOpen] = useState(false);
  // 点击打开后钉住：运行结束或鼠标移开都不能把用户正在看的清单收走。
  const [pinned, setPinned] = useState(false);
  const [panelMaxHeight, setPanelMaxHeight] = useState(260);
  const cardRef = useRef(null);
  const orbButtonRef = useRef(null);
  const closeTimerRef = useRef(null);
  const done = tasks.filter((t) => t.done || ["completed", "skipped"].includes(t.status)).length;
  const failed = tasks.filter((t) => t.status === "failed").length;

  useEffect(() => {
    if (!running && !pinned) setOpen(false);
  }, [running, pinned]);
  useEffect(() => () => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
  }, []);
  useEffect(() => {
    if (!open) return undefined;
    const handleOutsidePointer = (event) => {
      if (!cardRef.current?.contains(event.target)) {
        setPinned(false);
        setOpen(false);
      }
    };
    const handleKeyDown = (event) => {
      if (event.key !== "Escape") return;
      setPinned(false);
      setOpen(false);
      orbButtonRef.current?.focus();
    };
    document.addEventListener("pointerdown", handleOutsidePointer);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handleOutsidePointer);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);
  // 清单从卡片向上弹出，而外层容器（.center-chat-slot）是 overflow:hidden：
  // 矮窗口下按"卡片上方可用空间"夹取高度，否则清单顶部会被裁掉（实测 420px 窗口裁 25px、360px 裁 85px）。
  // 窗口尺寸变化会改变可用空间，所以要跟着 resize 重算，不能只在打开那一刻算一次。
  useLayoutEffect(() => {
    if (!open) return undefined;
    const measure = () => {
      const card = cardRef.current;
      if (!card) return;
      let clipTop = 8;
      let node = card.parentElement;
      while (node && node !== document.body) {
        const style = getComputedStyle(node);
        if (style.overflowY !== "visible" || style.overflow !== "visible") {
          clipTop = Math.max(clipTop, node.getBoundingClientRect().top);
        }
        node = node.parentElement;
      }
      const available = card.getBoundingClientRect().top - clipTop - 12;
      // 下限 96px：够显示 3 条左右（清单内部可滚动），同时在极矮窗口下也不会把面板顶出容器。
      setPanelMaxHeight(Math.max(96, Math.min(260, Math.round(available))));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, tasks.length]);
  const keepOpen = () => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    setOpen(true);
  };
  const scheduleClose = () => {
    if (pinned) return;
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => setOpen(false), 350);
  };
  const toggleOpen = () => {
    // 2026-12-15-006：传入右上角浮层入口时，点击小圆球优先唤起完整进度浮层；未传时保持原内部弹层。
    if (onOpenWorkspacePopover) {
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
      setPinned(false);
      setOpen(false);
      onOpenWorkspacePopover();
      return;
    }
    const next = !open;
    setPinned(next);
    setOpen(next);
  };
  const total = tasks.length;
  const percent = total ? Math.round((done / total) * 100) : 0;

  return (
    <div
      className={`task-card task-orb${open ? " open" : ""}${running ? " running" : ""}`}
      ref={cardRef}
      onMouseEnter={keepOpen}
      onMouseLeave={scheduleClose}
    >
      <button
        type="button"
        className="task-orb-btn"
        ref={orbButtonRef}
        onClick={toggleOpen}
        aria-expanded={open}
        aria-label={`任务进度：${done}/${total} 完成${failed ? `，${failed} 项失败` : ""}`}
        title={running ? "任务进行中，悬停查看任务清单" : "悬停查看任务清单"}
      >
        <span className="task-orb-ring" style={{ "--task-progress": percent }} aria-hidden="true" />
        <span className="task-orb-core" aria-hidden="true">
          {failed ? <Icon name="warning" size={12} /> : `${done}/${total}`}
        </span>
      </button>
      {open && (
        <div className="task-body task-orb-panel" style={{ maxHeight: panelMaxHeight }} role="dialog" aria-label="任务清单">
          <div className="task-orb-head">
            <span><Icon name="list" size={12} /> 任务</span>
            <small>{done}/{total} 完成{failed ? ` · ${failed} 失败` : ""}</small>
          </div>
          <div className="task-bar">
            <div className="task-bar-fill" style={{ width: `${percent}%` }} />
          </div>
          {tasks.map((t, i) => (
            <div key={t.id || i} className={`task-item ${t.done || ["completed", "skipped"].includes(t.status) ? "done" : ""} ${t.status === "failed" ? "failed" : ""}`}>
              <span className="task-status">{t.status === "failed" ? <Icon name="warning" size={12} /> : (t.done || ["completed", "skipped"].includes(t.status) ? <Icon name="check" size={12} /> : <span className="task-pending-dot" />)}</span>
              <span className="task-text">{t.title || t.name || t.text || "执行 Agent 任务"}</span>
              {t.note && <small title={t.note}>{t.note}</small>}
              {t.status === "running" || t.status === "in_progress" ? <small>进行中</small> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 写入类工具的内容字符数（用于活动行“+N 字符”）；解析失败返回 0。 */
function toolContentChars(name, input) {
  let source = input;
  if (typeof source === "string") {
    try { source = JSON.parse(source); } catch { return source.length; }
  }
  if (!source || typeof source !== "object") return 0;
  const tool = String(name || "");
  if (tool === "write") return String(source.content ?? source.text ?? "").length;
  if (tool === "edit") return String(source.new_string ?? source.newText ?? source.content ?? "").length;
  if (tool === "apply_patch") return String(source.patch ?? source.diff ?? "").length;
  return 0;
}

/** 活动行字符计数（千分位）。 */
function formatLiveCount(value) {
  return Number(value || 0).toLocaleString("zh-CN");
}

// ========== 工具语义短语（完成态/流式态短语） ==========
// 2026-12-08-002：实现已移到 client/src/工具展示.js，与 toolIdentity 同居「工具展示映射」模块，
// 供会话流与子代理详情面板共用同一份工具行动词（此前 ChatPanel 与详情面板各用一套，必然漂移）。

// ========== 浏览器任务时间线（T6，2026-11-06 批次） ==========
/**
 * 把 browser_step_start / browser_read / browser_step_end 三类事件归并成时间线行。
 * 按 toolCallId upsert：start 建行，read 附“读了什么”，end 定状态/耗时/失败原因。
 */
function reduceBrowserSteps(steps, type, data) {
  const id = String(data?.toolCallId || "");
  if (!id) return steps;
  const next = [...steps];
  let row = next.find((item) => item.toolCallId === id);
  if (!row) {
    row = { toolCallId: id, kind: String(data.kind || ""), status: "running", url: "", title: "", chars: 0, elementCount: 0, preview: "", durationMs: 0, error: "", warning: "" };
    next.push(row);
  }
  if (type === "browser_step_start") {
    row.kind = String(data.kind || row.kind || "");
    if (data.url) row.url = String(data.url);
    if (data.title) row.title = String(data.title);
  } else if (type === "browser_read") {
    if (data.url) row.url = String(data.url);
    if (data.title) row.title = String(data.title);
    row.chars = Number(data.chars) || 0;
    row.elementCount = Number(data.elementCount) || 0;
    row.preview = String(data.preview || "").slice(0, 300);
  } else if (type === "browser_step_end") {
    row.status = String(data.status || "done");
    row.durationMs = Number(data.durationMs) || 0;
    if (data.url) row.url = String(data.url);
    if (data.title) row.title = String(data.title);
    row.error = String(data.error || "");
    row.warning = String(data.warning || "");
  }
  while (next.length > 30) next.shift(); // 单轮护栏：极端长流程不无限增长
  return next;
}

/**
 * 浏览器任务时间线卡：一行一步（动词 + 目标 + 读了 N 字 + 耗时/失败），
 * 点行展开读取预览。挂在过程折叠区里，与工具卡同级。
 */
function BrowserStepsCard({ steps }) {
  const [open, setOpen] = useState(true);
  const [previewId, setPreviewId] = useState(null);
  if (!Array.isArray(steps) || !steps.length) return null;
  const running = steps.some((row) => row.status === "running");
  return (
    <div className="browser-steps-card" role="list" aria-label="浏览器任务时间线">
      <button type="button" className="bsc-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Icon name="globe" size={12} />
        <span className="bsc-title">浏览器任务</span>
        {running && <Icon name="loading" size={12} className="icon-loading bsc-live" />}
        <span className={`tool-chevron ${open ? "open" : ""}`}><Icon name="chevronRight" size={12} /></span>
      </button>
      {open && (
        <ol className="bsc-list">
          {steps.map((row, index) => {
            const verb = BROWSER_STEP_VERBS[row.kind] || String(row.kind || "浏览器操作");
            const host = browserStepHost(row.url);
            const title = String(row.title || "").trim();
            // 站点是主线索：有标题时“标题 · 站点”，标题过长只截标题，不丢站点。
            const target = [title.slice(0, 48), host].filter(Boolean).join(" · ");
            const isRunning = row.status === "running";
            const readable = Number(row.chars) > 0 || Number(row.elementCount) > 0;
            const showPreview = previewId === row.toolCallId && row.preview;
            return (
              <li key={row.toolCallId || index} className={`bsc-row ${row.status === "error" ? "err" : ""}`}>
                <button
                  type="button"
                  className={`bsc-line ${row.preview ? "" : "no-detail"}`}
                  onClick={() => setPreviewId((v) => (v === row.toolCallId ? null : row.toolCallId))}
                  disabled={!row.preview}
                  aria-expanded={Boolean(showPreview)}
                >
                  <span className={`bsc-state ${isRunning ? "run" : row.status === "error" ? "err" : "ok"}`}>
                    {isRunning ? <Icon name="loading" size={10} className="icon-loading" /> : <Icon name={row.status === "error" ? "close" : "check"} size={10} />}
                  </span>
                  <span className="bsc-verb">{verb}</span>
                  {target && <span className="bsc-target">{target}</span>}
                  {readable && <span className="bsc-chip">{row.elementCount ? `${row.elementCount} 个元素` : ""}{row.chars ? `${row.elementCount ? " · " : ""}${row.chars} 字` : ""}</span>}
                  {!isRunning && row.durationMs > 0 && <span className="bsc-chip">{(row.durationMs / 1000).toFixed(1)}s</span>}
                </button>
                {showPreview && <div className="bsc-preview">{row.preview}{row.preview.length >= 300 ? "…" : ""}</div>}
                {(row.warning || (row.status === "error" && row.error)) && (
                  <div className="bsc-error">{row.warning || row.error}</div>
                )}
                {row.url && <div className="bsc-url">{row.url}</div>}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

// ========== 工具调用行（状态图标 + 语义短语 + 展开详情） ==========
/**
 * 工具卡展开态的稳定键：优先用 toolCallId / block.id，其次退回调用方给的兜底键。
 * 同一 Run 的工具块会被聚合到一起，只有全局唯一的键才能让展开态跟着正确的卡片走。
 */
function toolExpandKey(block, fallback = "") {
  const id = String(block?.toolCallId || block?.id || "").trim();
  return id || String(fallback || "");
}

const EMPTY_TOOL_IDS = new Set();
// 稳定空数组：executionFlow 的 todos/notes 在非锚点分支用同一引用，避免 MemoMessage
// 比较器里新增的 executionFlow 字段因每次新建 [] 而失效（详见 MemoMessage 比较器）。
const EMPTY_TODO_ITEMS = [];
const EMPTY_FLOW_NOTES = [];

/**
 * 工具展示分型（typed tool card）：把"读 / 搜 / 命令 / 编辑"四类工具的明细
 * 渲染从一份通用 <pre> 拆开——读文档显示行号、搜索显示命中列表、命令行显示终端块。
 * 只按工具名归类，不猜输入的自然语言。
 */
const TOOL_KIND_RULES = [
  [/^(read|kb_read|context_read)$/i, "read"],
  [/^(grep|glob|find|ls|kb_search|skills_search|web_search|webSearch)$/i, "search"],
  [/^(bash|officecli|terminal|shell)$/i, "terminal"],
  [/^(write|edit|review_source_apply|skill_draft)$/i, "edit"],
];

function toolKindOf(name) {
  const value = String(name || "");
  for (const [pattern, kind] of TOOL_KIND_RULES) {
    if (pattern.test(value)) return kind;
  }
  return "generic";
}

/** 从工具输入里取可打开的文件路径；只在"看起来像路径"时采用，
 *  避免把 bash 的命令字符串当成文件路径渲染成可点击按钮。 */
function toolPathOf(input, kind = "generic") {
  try {
    const obj = typeof input === "object" && input ? input : JSON.parse(String(input || "{}"));
    const explicit = obj.file_path || obj.filePath || obj.path;
    if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
    if (kind === "terminal") return "";
    const args = obj.args;
    if (typeof args !== "string") return "";
    const value = args.trim();
    const looksLikePath = value && !/\s/.test(value) && /[\\/]|[.][A-Za-z0-9]{1,8}$/.test(value);
    return looksLikePath ? value : "";
  } catch {
    return "";
  }
}

/* 批次 1 阶段 2：落盘四态的归约逻辑在 ../会话流/落盘状态.js（纯函数，可单测），
 * 这里只负责把工具卡输入路径喂给它。 */

/** 行级增删统计：+N（绿） -M（红）；活动行与工具卡标题共用同一组件。 */
function ToolDiffStat({ added = 0, removed = 0, className = "" }) {
  const plus = Math.max(0, Number(added) || 0);
  const minus = Math.max(0, Number(removed) || 0);
  if (!plus && !minus) return null;
  return (
    <span className={`tool-diff-stat${className ? ` ${className}` : ""}`} title={`新增 ${plus} 行，删除 ${minus} 行`}>
      <span className="diff-added">+{formatLiveCount(plus)}</span>
      <span className="diff-removed">-{formatLiveCount(minus)}</span>
    </span>
  );
}

function ToolCard({ tool, expanded = false, onToggle, onOpenFile, settled = false }) {
  const { name, input, output, done, isError, duration } = tool;
  // 批次 1：落盘四态（只有收到 artifact_* / write_cleaned 的卡片才有；缺省 = 不猜）。
  const publishState = done && !isError ? (tool.publishState?.state || "") : "";
  const publishChip = PUBLISH_STATE_CHIP[publishState] || "";
  // 运行中的工具显示「已运行 Xs」：长命令/长检索期间通道没有新事件，缺这个活性提示
  // 用户会以为界面卡死（2026-11-06 实测：编译类 bash 静默数十秒）。
  const [, setElapsedTick] = useState(0);
  useEffect(() => {
    if (done) return undefined;
    if (settled) return undefined;
    const timer = window.setInterval(() => setElapsedTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [done, settled]);
  const pendingElapsed = !done && tool.startTime ? Math.max(0, Math.floor((Date.now() - tool.startTime) / 1000)) : 0;
  // 命令预览：bash/officecli 等命令行工具显示 $ 前缀
  // 注意：JSON.stringify(undefined) 返回 undefined，历史会话中 tool.input 可能缺失
  let inputStr = typeof input === "string" ? input : (input != null ? JSON.stringify(input, null, 2) : "");
  // 命令类工具的输入在事件里是 JSON **字符串**（"{\"command\":\"cd ...\"}"），也可能已是对象；
  // 两种形态都要取 command，标题行 `$ ...` 不能显示整段 JSON（真实数据见 2026-11-06 截图）。
  let inputObject = typeof input === "object" && input ? input : null;
  if (!inputObject && typeof input === "string" && /^\s*\{/.test(input)) {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object") inputObject = parsed;
    } catch {}
  }
  try {
    if (inputObject) {
      if (typeof inputObject.command === "string" && inputObject.command.trim()) inputStr = inputObject.command;
      else if (inputObject.args != null) inputStr = typeof inputObject.args === "string" ? inputObject.args : JSON.stringify(inputObject.args);
    }
  } catch {}
  const isCmd = name === "bash" || name === "officecli" || name === "find" || name === "grep" || name === "ls" || name === "cat";
  // 阶段 4.3：地图工具与普通文件工具区分（左侧色条 + 可读徽标）。
  // 判定沿用工具语义图标的同一来源（map_* 前缀），不另建映射。
  const isMapTool = /^map_/.test(String(name || ""));
  const fullInput = inputStr.replace(/\s+/g, " ").trim();
  const cmdPreview = isCmd ? `${fullInput.slice(0, 96)}${fullInput.length > 96 ? "…" : ""}` : fullInput.slice(0, 80);
  const outputPreview = output?.length > 300 ? output.slice(0, 300) + "..." : output;
  // 折叠态结果摘要：此前工具卡只有「动词 + 对象」，成功后看不出读了几行 / 退出码 / 失败原因。
  // 全部从已有 output/result 文本推导，不新增事件字段；拿不到就留空，不编造。
  const resultText = String(output || tool.result || "");
  const resultLineCount = resultText ? resultText.split(/\r?\n/).length : 0;
  const resultFirstLine = resultText.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
  const exitMatch = resultText.match(/(?:^|\n)\s*(?:exit\s*code|exitCode|exit_code)\s*[:=]?\s*(-?\d+)/i);
  const toolKind = toolKindOf(name);
  const toolPath = toolPathOf(input, toolKind);
  // 2026-12-21：write/edit/apply_patch 解析行级增删（+N -M），用于工具行统计与展开 diff 视图。
  const change = toolDiffOf(name, input);
  let toolPhraseText = toolPhrase(name, input, done);
  if (change) {
    const editing = name === "edit" || name === "apply_patch";
    const verb = !done
      ? (editing ? "正在编辑" : "正在写入")
      : isError
        ? (editing ? "编辑失败" : "写入失败")
        : (editing ? "已编辑" : "已写入");
    toolPhraseText = `${verb}${change.path ? ` ${change.path}` : ""}`;
  }
  // 明细分型渲染的上限：读文档最多列 400 行（超出给"还有 N 行"），避免大文件卡住渲染。
  const READ_LINE_LIMIT = 400;
  const readLines = toolKind === "read" && resultText ? resultText.split(/\r?\n/).slice(0, READ_LINE_LIMIT) : [];
  const readHiddenLines = toolKind === "read" && resultLineCount > READ_LINE_LIMIT ? resultLineCount - READ_LINE_LIMIT : 0;
  const searchHits = toolKind === "search" && resultText
    ? resultText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    : [];
  // 批次 2 / B1：测试输出提取为徽标。只认明确形态，解析不到留空——
  // 优先级必须高于 exit code：`node test.mjs` 同时会输出 `exit code 0`，
  // 排在 exit 之后永远显示不出来。
  const testBadge = done && !isError ? testResultBadge(parseTestResult(resultText)) : null;
  let resultChip = "";
  if (done && isError) resultChip = resultFirstLine ? resultFirstLine.slice(0, 60) : "执行失败";
  else if (done && publishChip) resultChip = publishChip;
  else if (done && testBadge) resultChip = testBadge.text;
  else if (done && exitMatch) resultChip = `exit ${exitMatch[1]}`;
  else if (done && (name === "read" || name === "kb_read") && resultLineCount > 1) resultChip = `${resultLineCount} 行`;
  else if (done && toolKind === "search" && searchHits.length) resultChip = `${searchHits.length} 条`;
  // O-P5：browser_screenshot 结果内嵌截图回看（结果 JSON 的 details.file 指向服务端落盘文件）
  let shotInfo = null;
  if (done && !isError && name === "browser_screenshot") {
    const raw = String(output || tool.result || "");
    const matched = raw.match(/"file"\s*:\s*"([^"]*?(?:shot|page)-[\w-]+\.(?:jpg|pdf))"/i);
    if (matched) shotInfo = { name: matched[1].split(/[\\/]/).pop() };
  }
  // O-P8（OAW_RECONCILE_HINT，默认关）：browser_* 工具报成功但面板帧流仍在重连时，追加对账提示
  const reconcilePending = done && !isError && flag("reconcileHint")
    && /^browser_/.test(String(name || ""))
    && getBrowserStreamState().status === "reconnecting"
    && Date.now() - getBrowserStreamState().since > 3000;

  const v3 = flag("transcriptV3");
  // 2026-11-17-001（E 项）：已完成轮次里缺终态事件的工具行按「未结转」中性显示，
  // 不再跑运行态动画（pulse / 旋转 / 扫光），避免历史会话看起来还在执行。
  const pendingUnknown = settled && !done;
  return (
    <div className={`tool-card ${done ? (isError ? "error" : "success") : "pending"} ${publishState ? `publish-${publishState}` : ""} ${pendingUnknown ? "is-unknown" : ""} ${isMapTool ? "tool-card-map" : ""}`}>
      <div
        className="tool-header"
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        aria-label={expanded ? "收起工具详情" : "展开工具详情"}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(); }
        }}
      >
        {/* v3 行式（计划 2026-11-19-001）：左侧 12px chevron 占位 + 16px 图标列，
            与时间线行头共用同一网格。图标列同时承担状态与语义：运行/未结转显示 spinner，
            完成/失败显示工具语义图标（失败态由 .tool-card.error 落到 --error）。 */}
        {v3 && <span className="tool-chevron-lead" aria-hidden="true" />}
        {v3 ? (
          <span className={`tool-icon ${done ? (isError ? "err" : "") : (pendingUnknown ? "unknown" : "run")}`}>
            {done
              ? <ToolIdentityIcon name={name} size={12} />
              : <Icon name="loading" size={12} className={pendingUnknown ? "" : "icon-loading"} />}
          </span>
        ) : (
          <>
            {/* 完成态不再显示对勾：勾色（--success）在过程流里过于抢眼，
                行首交给工具语义图标；失败态仍保留关闭标记，运行态保留加载指示。 */}
            {done ? (isError && (
              <span className="tool-icon err"><Icon name="close" size={12} /></span>
            )) : (
              <span className={`tool-icon ${pendingUnknown ? "unknown" : "run"}`}>
                <Icon name="loading" size={12} className={pendingUnknown ? "" : "icon-loading"} />
              </span>
            )}
            <ToolIdentityIcon name={name} size={12} className="tool-identity-inline" />
          </>
        )}
        <span className="tool-phrase" title={inputStr}>
          {v3 && !done && !pendingUnknown ? <TextShimmer active>{toolPhraseText}</TextShimmer> : toolPhraseText}
        </span>
        {change && !isError && <ToolDiffStat added={change.added} removed={change.removed} className="tool-header-diff" />}
        {isMapTool && <span className="tool-map-badge" title="地图操作：结果会实时反映到地图上">地图</span>}
        {resultChip && <span className={`tool-result-chip${isError || testBadge?.failed > 0 ? " err" : ""}${publishState ? ` publish-${publishState}` : ""}`} title={resultFirstLine || resultChip}>{resultChip}</span>}
        {tool.startMissing && <span className="tool-recovered" title="开始事件已丢失，状态由结束事件恢复">已恢复</span>}
        {pendingUnknown && <span className="tool-recovered" title="运行记录缺少结束事件，状态未知">未结转</span>}
        {isCmd && <code className="cmd-code" title={fullInput}>$ {cmdPreview}</code>}
        {duration && <span className="tool-duration">{duration}s</span>}
        {!done && !pendingUnknown && pendingElapsed >= 1 && <span className="tool-pending-elapsed">已运行 {pendingElapsed}s</span>}
        <span className={`tool-chevron ${expanded ? "open" : ""}`}><Icon name="chevronRight" size={12} /></span>
      </div>
      {expanded && (
        <div className={`tool-detail tool-detail-${toolKind}`}>
          {toolPath && (
            <div className="tool-section tool-path-row">
              <button type="button" className="tool-path" title={toolPath} onClick={() => onOpenFile?.(toolPath)}>{toolPath}</button>
            </div>
          )}
          {publishState && (
            <div className={`tool-section tool-publish-note publish-${publishState}`}>
              <div className="tool-section-label">落盘状态 · {publishChip}</div>
              <div className="tool-publish-text">{tool.publishState?.note || ""}</div>
            </div>
          )}
          {shotInfo && (
            <div className="tool-section tool-shot-preview">
              <div className="tool-section-label">截图回看</div>
              <img className="tool-shot-thumb" src={`/api/browser/shot?file=${encodeURIComponent(shotInfo.name)}`} alt="浏览器截图" loading="lazy" />
              <div><a className="btn-xs" href={`/api/browser/shot?file=${encodeURIComponent(shotInfo.name)}`} download={shotInfo.name}>下载截图</a></div>
            </div>
          )}
          {reconcilePending && (
            <div className="tool-section tool-reconcile-hint" role="status">画面暂不可达（面板重连中），操作已生效。</div>
          )}
          {toolKind === "read" && readLines.length ? (
            <div className="tool-section">
              <div className="tool-section-label">内容{resultLineCount ? ` · ${resultLineCount} 行` : ""}</div>
              <ol className="tool-read-lines">
                {readLines.map((line, index) => <li key={index}><code>{line || " "}</code></li>)}
              </ol>
              {readHiddenLines > 0 && (
                <div className="tool-read-more">…还有 {readHiddenLines} 行未展开（可在文件预览查看完整内容）</div>
              )}
            </div>
          ) : toolKind === "search" && searchHits.length ? (
            <div className="tool-section">
              <div className="tool-section-label">命中 · {searchHits.length} 条</div>
              <ul className="tool-search-hits">
                {searchHits.slice(0, 200).map((line, index) => <li key={index}><code>{line}</code></li>)}
              </ul>
              {searchHits.length > 200 && <div className="tool-search-more">…还有 {searchHits.length - 200} 条</div>}
            </div>
          ) : toolKind === "terminal" ? (
            <div className="tool-section">
              <div className="tool-section-label">{done ? "输出" : "输出（实时）"}{exitMatch ? ` · exit ${exitMatch[1]}` : ""}</div>
              <pre className={`tool-terminal ${isError ? "err" : ""}`}>{resultText || "(no output)"}</pre>
            </div>
          ) : (
            <>
              {/* 通用工具：写入类（write/edit/apply_patch）优先展示着色 diff 视图，其余保留输入参数 + 配对结果 */}
              {change && change.lines?.length > 0 ? (
                <div className="tool-section tool-diff-section">
                  <div className="tool-section-label">
                    <span>变更</span>
                    <ToolDiffStat added={change.added} removed={change.removed} />
                    {change.truncated ? <span className="tool-diff-note">· 仅显示前 {change.lines.length} 行（共 {change.added + change.removed} 行变更）</span> : null}
                  </div>
                  <div className="tool-diff" role="group" aria-label="文件变更差异">
                    {change.lines.map((line, lineIndex) => (
                      <div className={`tool-diff-line ${line.type}`} key={lineIndex}>
                        <span className="tool-diff-gutter" aria-hidden="true">{line.type === "insert" ? "+" : line.type === "delete" ? "-" : line.type === "separator" ? "…" : " "}</span>
                        <code className="tool-diff-code">{line.text || " "}</code>
                      </div>
                    ))}
                  </div>
                  {change.hiddenLines > 0 && <div className="tool-diff-more">…还有 {change.hiddenLines} 行未显示</div>}
                </div>
              ) : inputStr && (
                <div className="tool-section">
                  <div className="tool-section-label">输入</div>
                  <pre className={`tool-code ${isCmd ? "cmd" : ""}`}>{inputStr}</pre>
                </div>
              )}
              {(output || tool.result) && (
                <div className="tool-section">
                  <div className="tool-section-label">{done ? "结果" : "输出"}</div>
                  <pre className={`tool-code ${isError ? "err" : ""}`}>{expanded ? (output || tool.result) : outputPreview}</pre>
                </div>
              )}
              {done && !output && !tool.result && (
                <div className="tool-section">
                  <div className="tool-section-label">结果</div>
                  <pre className="tool-code empty">(no output)</pre>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
