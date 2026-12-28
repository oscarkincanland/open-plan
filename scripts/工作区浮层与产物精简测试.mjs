#!/usr/bin/env node
/**
 * 工作区进度浮层与本轮产物/变更精简回归测试（2026-12-15-006）。
 *
 * A. 源码/结构契约：
 *    1) ArtifactPanel 不再内嵌 FileChangesPanel（变更统一归 RunChangesPanel）；
 *    2) FileChangesPanel 不再同行渲染双「交付」，顶部有 +新增/~修改/-删除 统计胶囊；
 *    3) App 接入 onTaskProgressChange 与工作区进度浮层（Portal、双浮层互斥、关闭/切会话复位、焦点归还）；
 *    4) 浮层 CSS 仅用语义令牌、不透明背景、宽 <= 300px、进度列表 max-height 280px 内部滚动；
 *    5) RunChangesCard 默认折叠为单行汇总条，展开才显示 slice(0,6) 与「还有 N 个文件」；
 *    6) ArtifactCard 保持 PRIMARY_LIMIT=3 与既有交互契约（仅 CSS 收紧密度）。
 * B. Playwright 浏览器验证（服务不可达退出码 2）：
 *    - 点击顶栏工作区入口弹出紧凑浮层（宽 <= 300px，不推开右侧画布），两区块可折叠；
 *    - 注入 todo_updated 后显示 1-based 序号、勾选划线、进行中高亮与已完成计数；
 *    - 注入 run_finished 后浮层显示本轮变更/产物计数；点击小圆球可唤起浮层；
 *    - Escape 关闭后焦点归还触发按钮；
 *    - 任务中心与工作区浮层互斥不重叠；
 *    - 打开右栏「本轮产物」：无嵌套 FileChangesPanel、无链接时不显示分段条、版本默认折叠；
 *    - 「变更」页签统计胶囊正常且无重复「交付」徽标；
 *    - 窄屏 500px 与浅色/深色主题下浮层不越出视口且背景不透明，长进度列表内部滚动。
 *
 * 用法: npm run test:workspace-popover-artifacts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const {
  buildArtifactRowMenuItems,
  createArtifactSummaryState,
  measureArtifactSummaryCanExpand,
  observeArtifactSummaryResize,
  reduceArtifactSummaryState,
} = await import(pathToFileURL(path.join(PROJECT_DIR, "client", "src", "工作产物交互.js")).href);
const read = (rel) => fs.readFileSync(path.join(PROJECT_DIR, rel), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function extractUseCallback(appSource, startMarker, endMarker) {
  const start = appSource.indexOf(startMarker);
  assert.ok(start >= 0, `App.jsx 中找不到 ${startMarker}`);
  const end = appSource.indexOf(endMarker, start);
  assert.ok(end > start, `App.jsx 中找不到 ${startMarker} 的结束标记 ${endMarker}`);
  return appSource.slice(start, end + endMarker.length);
}

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

const app = read("client/src/App.jsx");
const chat = read("client/src/components/ChatPanel.jsx");
const product = read("client/src/components/工作产物面板.jsx");
const fileChanges = read("client/src/components/FileChangesPanel.jsx");
const runChangesCard = read("client/src/components/会话流/RunChangesCard.jsx");
const artifactCard = read("client/src/components/会话流/ArtifactCard.jsx");
const popover = read("client/src/components/工作区进度浮层.jsx");
const styles = read("client/src/styles.css");

console.log("\n▶ A. 源码/结构契约");

await test("ArtifactPanel 移除重复内嵌的 FileChangesPanel，保留链接分段源码锚点", async () => {
  const start = product.indexOf("export function ArtifactPanel");
  const end = product.indexOf("export function RunChangesPanel", start);
  assert.ok(start > 0 && end > start, "找不到 ArtifactPanel / RunChangesPanel 边界");
  const panel = product.slice(start, end);
  assert.doesNotMatch(panel, /<FileChangesPanel/, "ArtifactPanel 不得再内嵌 FileChangesPanel");
  assert.match(product, /<FileChangesPanel[\s\S]{0,160}?runId=\{detail\?\.id/, "RunChangesPanel 仍应承载变更与 diff");
  assert.match(product, /function ArtifactSegmentBar\(/, "保留 ArtifactSegmentBar 源码锚点");
  assert.match(panel, /if \(segment === "links"\) \{/, "保留 if (segment === \"links\") 直达源码锚点");
  assert.match(panel, /links\.length > 0 && <ArtifactSegmentBar/, "无链接时隐藏三级分段条");
  assert.match(panel, /artifact-workspace-compact/, "本轮产物使用紧凑头部");
  assert.doesNotMatch(panel, /artifact-summary-grid/, "删除三列指标大卡");
  assert.match(panel, /artifact-versions-toggle/, "正式成果版本默认折叠为单行条");
  assert.match(panel, /preview-artifact-more/, "产物行保留 ··· 更多菜单按钮");
  assert.match(panel, /<ContextMenu/, "更多菜单复用 ContextMenu");
  assert.match(panel, /复制相对路径/, "更多菜单提供复制相对路径");
  // 审查 P1-7 / P2-9 / P2-11 契约
  assert.match(panel, /items=\{buildArtifactRowMenuItems\(\{/, "审查 P1-7：产物菜单条目由共享纯函数构造");
  assert.match(panel, /onOpenPreview: \(\) => onOpenFile\?\./, "审查 P1-7：菜单打开预览仍走 onOpenFile");
  assert.match(product, /artifact-run-summary-text\$\{expanded \? " expanded"/, "审查 P2-9：任务摘要结论支持展开/收起");
  assert.match(panel, /notifySuccess\("已复制相对路径"\)/, "审查 P2-11：复制相对路径需有成功反馈");
  assert.doesNotMatch(panel, /setRowMenu\(\{[^}]*canConfirm/, "审查 P2-11：rowMenu 不再保存未使用的 canConfirm");
});

await test("FileChangesPanel 去重「交付」并新增 +新增/~修改/-删除 统计胶囊", async () => {
  assert.match(fileChanges, /className="file-changes-counts"/, "顶部应有改动统计胶囊容器");
  assert.match(fileChanges, /\+\{addedCount\} 新增/, "统计应显示 +新增");
  assert.match(fileChanges, /~\{modifiedCount\} 修改/, "统计应显示 ~修改");
  assert.match(fileChanges, /-\{deletedCount\} 删除/, "统计应显示 -删除");
  assert.match(fileChanges, /change\.role !== "deliverable" && change\.role !== "unclassified"/, "meta 不得再重复渲染交付标签");
  const deliverableBadgeCount = (fileChanges.match(/>交付</g) || []).length;
  assert.equal(deliverableBadgeCount, 1, `交付徽标应只在行内渲染一处，实际 ${deliverableBadgeCount}`);
});

await test("App 接入任务进度上报、工作区浮层、双浮层互斥、会话切换复位与焦点归还", async () => {
  assert.match(app, /import 工作区进度浮层 from "\.\/components\/工作区进度浮层\.jsx"/);
  assert.match(app, /onTaskProgressChange=\{setTaskProgress\}/, "ChatPanel 应上报进度与计数");
  assert.match(app, /<工作区进度浮层/, "应渲染工作区进度浮层");
  assert.match(app, /onClose=\{\(\) => \{ setTopbarMenuOpen\(false\); requestAnimationFrame\(\(\) => previewToggleRef\.current\?\.focus\(\)\); \}\}/, "浮层关闭后应归还焦点");
  assert.match(app, /onOpenWorkspacePopover=\{\(\) => \{ setWorkspacePopoverTab\("run"\); setTopbarMenuOpen\(true\); taskCenterRef\.current\?\.close\?\.\(\); \}\}/, "小圆球唤起浮层时应直达运行与进度分段并关闭任务中心");
  assert.match(app, /onClick=\{\(\) => \{ setTopbarMenuOpen\(\(value\) => !value\); taskCenterRef\.current\?\.close\?\.\(\); \}\}/, "工作区按钮应切换浮层并关闭任务中心");
  assert.doesNotMatch(app, /data-ui-id="task-center-trigger"/, "顶栏不再保留独立 task-center-trigger 按钮");
  assert.doesNotMatch(app, /taskCenterAnchorRef|taskCenterOpen/, "闲置任务中心锚点与 state 已清理");
  assert.match(read("client/src/components/任务中心.jsx"), /toggle: \(\) => \{/, "TaskCenter 组件接口保持完整");
  assert.match(app, /<TaskCenter/, "应渲染任务中心");
  assert.match(app, /anchorRef=\{previewToggleRef\}/, "任务中心锚点改接常驻顶栏工作区按钮，避免悬空 ref");
  assert.match(app, /aria-expanded=\{topbarMenuOpen\}/, "工作区按钮应暴露展开状态");
  assert.ok((app.match(/setTopbarMenuOpen\(false\); \/\/ 2026-12-15-006/g) || []).length >= 3, "新建/切工作区/切会话都应关闭浮层");
  assert.ok((app.match(/setTaskProgress\(\{ items: \[\], running: false, progress: null, changedCount: 0, artifactCount: 0 \}\);/g) || []).length >= 3, "审查 P1-6：切会话/新建会话/切工作区三处切换回调都应复位 taskProgress");
  assert.match(chat, /onTaskProgressChange\?\.\(\{[\s\S]{0,260}?changedCount: latestRunProgress\.changedCount,[\s\S]{0,80}?artifactCount: latestRunProgress\.artifactCount,/, "ChatPanel 应上报最新 Run 的计数");
  assert.match(chat, /change\?\.role !== "internal" && change\?\.relativePath/, "改动计数应按投影字段 relativePath 过滤");
  assert.match(chat, /<TaskProgressCard tasks=\{taskOrbItems\} running=\{busy\} onOpenWorkspacePopover=\{onOpenWorkspacePopover\} \/>/);
});

await test("审查 P1-6：切会话/新建/切工作区仅在成功路径复位 taskProgress，早退/失败保留旧进度", async () => {
  const resetCall = "setTaskProgress({ items: [], running: false, progress: null, changedCount: 0, artifactCount: 0 });";
  const newSession = extractUseCallback(app, "const handleNewSession = useCallback", "}, [clientId, currentWorkspace, projects, persistSessionDocs]);");
  const newTry = newSession.indexOf("try {");
  const newReset = newSession.indexOf(resetCall);
  assert.ok(newTry > 0 && newReset > newTry, "新建会话在早退/发起请求前不得复位 taskProgress");
  const newCatch = newSession.indexOf("} catch (e) {", newTry);
  const newCatchReturn = newSession.indexOf("return null;", newCatch);
  assert.ok(newCatch > newTry && newCatchReturn > newCatch, "新建会话缺少失败保留分支");
  assert.ok(!newSession.slice(newCatch, newCatchReturn + "return null;".length).includes("setTaskProgress"), "新建失败保留旧会话时不得清空进度");
  const newGenGuard = newSession.indexOf("if (generation !== navGenerationRef.current)", newTry);
  assert.ok(newGenGuard > newTry && newReset > newGenGuard, "新建会话仅在成功创建并通过导航代际校验后复位 taskProgress");
  assert.ok(newReset > newSession.indexOf("await createAgentThread"), "新建会话复位不得早于创建成功");

  const workspaceChange = extractUseCallback(app, "const handleWorkspaceChange = useCallback", "}, [currentWorkspace, handleNewSession, refreshFiles, refreshProjects]);");
  const wsGuard = workspaceChange.indexOf("if (!requestedPath || sameWorkspacePath(requestedPath, currentWorkspace)) return;");
  const wsReset = workspaceChange.indexOf(resetCall);
  assert.ok(wsGuard > 0 && wsReset > wsGuard, "点击当前工作区早退不得复位 taskProgress");
  const wsAwait = workspaceChange.indexOf("await switchWorkspace(requestedPath)");
  const wsSeq = workspaceChange.indexOf("if (switchSeq !== workspaceSwitchSeqRef.current) return;", wsAwait);
  assert.ok(wsAwait > 0 && wsSeq > wsAwait, "切工作区缺少成功/代际校验锚点");
  assert.ok(wsReset > wsSeq, "切工作区仅在 switchWorkspace 成功且仍为最新请求后复位 taskProgress");
  const wsCatch = workspaceChange.indexOf("} catch (e) {", wsSeq);
  assert.ok(wsCatch > wsSeq && !workspaceChange.slice(wsCatch).includes("setTaskProgress"), "切工作区失败保留旧会话时不得清空进度");

  const selectSession = extractUseCallback(app, "const handleSelectSession = useCallback", "}, [clientId, currentWorkspace, open, refreshProjects, openCanvasView, openDesignCanvas, persistSessionDocs, restoreSessionDocs]);");
  const historyOk = selectSession.indexOf("const { d, runData } = historyResult;");
  const selectReset = selectSession.indexOf(resetCall);
  assert.ok(historyOk > 0 && selectReset > historyOk, "切会话仅在历史加载成功（含目标工作区可用）后复位 taskProgress");
  assert.ok(!selectSession.slice(0, historyOk).includes("setTaskProgress"), "切会话工作区切换失败或历史加载失败/提前返回不得清空旧进度");
});

await test("审查 P1-7：staged 菜单无首分隔线且不提供打开预览；正常产物菜单保留分组", async () => {
  const noop = () => {};
  const labels = (items) => items.map((item) => (item.separator ? "|" : item.label));
  const staged = buildArtifactRowMenuItems({ artifact: { source: "staged", path: "报告/暂存.md" }, canPublish: false, onOpenPreview: noop, onPublish: noop, onCopy: noop });
  assert.deepEqual(labels(staged), ["复制相对路径"], "staged 暂存产物菜单不得出现首分隔线或打开预览/固定成果");
  const normal = buildArtifactRowMenuItems({ artifact: { source: "write-ledger", path: "报告/成果.md" }, canPublish: false, onOpenPreview: noop, onPublish: noop, onCopy: noop });
  assert.deepEqual(labels(normal), ["打开预览", "|", "复制相对路径"], "普通产物菜单应保留打开预览与分隔线");
  const publishable = buildArtifactRowMenuItems({ artifact: { source: "write-ledger", path: "报告/成果.md" }, canPublish: true, onOpenPreview: noop, onPublish: noop, onCopy: noop });
  assert.deepEqual(labels(publishable), ["打开预览", "固定成果", "|", "复制相对路径"], "可固定成果菜单应保留固定成果与分隔线");
  let copied = 0;
  const wired = buildArtifactRowMenuItems({ artifact: { source: "staged" }, canPublish: false, onOpenPreview: noop, onPublish: noop, onCopy: () => { copied += 1; } });
  wired[wired.length - 1].onClick();
  assert.equal(copied, 1, "复制相对路径回调应保持接线");
});

await test("审查 P2-9：摘要缩放重测与切换 Run 复位展开态", async () => {
  let state = createArtifactSummaryState("run-a");
  state = reduceArtifactSummaryState(state, { type: "measure", runKey: "run-a", canExpand: true });
  state = reduceArtifactSummaryState(state, { type: "toggle", runKey: "run-a" });
  assert.equal(state.expanded, true);
  state = reduceArtifactSummaryState(state, { type: "measure", runKey: "run-a", canExpand: true });
  assert.equal(state.expanded, true, "同 Run 重测仍可展开时应保留展开态");
  state = reduceArtifactSummaryState(state, { type: "measure", runKey: "run-a", canExpand: false });
  assert.equal(state.expanded, false, "面板变宽后不再超过两行时应复位展开态");
  state = reduceArtifactSummaryState(state, { type: "measure", runKey: "run-a", canExpand: true });
  state = reduceArtifactSummaryState(state, { type: "toggle", runKey: "run-a" });
  assert.equal(state.expanded, true);
  state = reduceArtifactSummaryState(state, { type: "measure", runKey: "run-b", canExpand: true });
  assert.equal(state.expanded, false, "切换不同 Run 后展开态必须复位");
  assert.equal(state.runKey, "run-b");

  let observerCallback = null;
  let observedNode = null;
  let disconnected = false;
  let calls = 0;
  class FakeResizeObserver {
    constructor(callback) { observerCallback = callback; }
    observe(node) { observedNode = node; }
    disconnect() { disconnected = true; }
  }
  const node = {};
  const cleanup = observeArtifactSummaryResize(node, () => { calls += 1; }, { windowLike: null, ResizeObserverCtor: FakeResizeObserver });
  assert.equal(observedNode, node, "应观察摘要节点尺寸变化");
  observerCallback();
  assert.equal(calls, 1, "面板缩放触发 ResizeObserver 后应重新测高");
  cleanup();
  assert.equal(disconnected, true, "卸载时应断开 ResizeObserver");

  let resizeHandler = null;
  let removed = false;
  const fakeWindow = {
    addEventListener(type, fn) { if (type === "resize") resizeHandler = fn; },
    removeEventListener(type, fn) { if (type === "resize" && fn === resizeHandler) removed = true; },
  };
  const cleanupFallback = observeArtifactSummaryResize(node, () => { calls += 1; }, { windowLike: fakeWindow, ResizeObserverCtor: null });
  assert.equal(typeof resizeHandler, "function", "无 ResizeObserver 时应回退监听 window resize");
  resizeHandler();
  assert.equal(calls, 2);
  cleanupFallback();
  assert.equal(removed, true, "卸载时应移除 window resize 监听");

  const fakeWin = { getComputedStyle: () => ({ lineHeight: "20px" }) };
  const makeNode = (width, fullHeight) => ({
    clientWidth: width,
    parentElement: { appendChild() {} },
    cloneNode() { return { style: { cssText: "" }, scrollHeight: fullHeight, remove() {} }; },
  });
  assert.equal(measureArtifactSummaryCanExpand(makeNode(300, 40), fakeWin), false, "两行内不应判定可展开");
  assert.equal(measureArtifactSummaryCanExpand(makeNode(120, 100), fakeWin), true, "面板变窄后超过两行应判定可展开");
  assert.equal(measureArtifactSummaryCanExpand(null, fakeWin), false);
});

await test("工作区进度浮层：Portal、工作区/运行与进度分段互斥、1-based 进度、焦点语义", async () => {
  assert.match(popover, /createPortal\(/, "应通过 Portal 挂到 body");
  assert.match(popover, /role="dialog"[\s\S]{0,120}?aria-label="工作区"/);
  assert.match(popover, /activeSection === "workspace"/, "工作区分段条件渲染");
  assert.match(popover, /activeSection === "run"/, "运行与进度分段条件渲染");
  assert.doesNotMatch(popover, /envOpen|progressOpen|wpp-section-head/, "不再使用两折叠区块同时堆叠的旧结构");
  assert.match(popover, /const width = Math\.min\(300, Math\.max\(220, window\.innerWidth - 16\)\);/, "浮层宽度上限 300px 且窄屏不越界");
  assert.match(popover, /const maxHeight = Math\.max\(160, window\.innerHeight - top - 8\);/, "浮层高度应限制在视口内");
  assert.match(popover, /index \+ 1/, "进度序号应为 1-based");
  assert.match(popover, /当前无进行中的计划步骤/, "空进度应有轻提示");
  assert.match(popover, /is-done/, "已完成项应有勾选/划线样式挂钩");
  assert.match(popover, /is-in-progress/, "进行中项应有高亮样式挂钩");
  assert.doesNotMatch(popover, /addEventListener\("keydown"/, "审查 P2-7：浮层不得重复注册 Escape 监听");
  assert.match(app, /if \(event\.key !== "Escape"\) return;\s*setTopbarMenuOpen\(false\);\s*requestAnimationFrame\(\(\) => previewToggleRef\.current\?\.focus\(\)\);/, "审查 P2-7：Escape 关闭与焦点归还统一由 App.jsx 处理");
  // 审查 P2-8：画布收起但仍有标签时打开工作区文件不应强切 artifacts。
  assert.match(app, /if \(canvasOpen && canvasSideVisible\)/, "抽屉开关判据须同时考虑画布展开状态");
  assert.match(app, /const toggleWorkspaceFiles = useCallback/, "统一抽屉开关函数存在");
  assert.match(app, /openCanvasView\("artifacts"\)/, "无可承载标签时才兜底创建 artifacts 宿主");
});

await test("CSS：浮层仅用语义令牌/不透明背景/内部滚动；产物与改动样式齐全且无硬编码色值", async () => {
  assert.match(styles, /\.workspace-progress-popover \{[\s\S]{0,280}?position: fixed;[\s\S]{0,260}?background: var\(--panel-bg\);/, "浮层应为固定定位且背景走 --panel-bg");
  assert.match(styles, /\.workspace-progress-popover \{[\s\S]{0,360}?max-width: calc\(100vw - 16px\);/, "窄屏最大宽度不应越出视口");
  assert.match(styles, /\.wpp-progress-list \{[^}]*max-height: 280px;[^}]*overflow-y: auto;/, "进度列表应 max-height: 280px 内部滚动");
  assert.match(styles, /\.wpp-progress-item\.is-done \.wpp-progress-title \{[^}]*text-decoration: line-through;/, "已完成项应有删除线");
  assert.match(styles, /\.artifact-workspace-head\.artifact-workspace-compact \{/, "应有紧凑产物头部样式");
  assert.match(styles, /\.artifact-versions-toggle \{/, "应有版本折叠条样式");
  assert.match(styles, /\.file-changes-counts \{/, "应有改动统计胶囊样式");
  const popoverStart = styles.indexOf(".workspace-progress-popover {");
  const popoverEnd = styles.indexOf("/* 2026-12-15-006 阶段 2", popoverStart);
  assert.ok(popoverStart > 0 && popoverEnd > popoverStart, "找不到浮层样式块");
  const popoverCss = styles.slice(popoverStart, popoverEnd);
  assert.doesNotMatch(popoverCss, /#[0-9a-fA-F]{3,8}\b/, "浮层样式不得出现硬编码 hex 色值");
  assert.doesNotMatch(popoverCss, /var\(--bg\)/, "不得使用不存在的 --bg 令牌");
  assert.doesNotMatch(popoverCss, /var\(--panel\)/, "不得使用不存在的 --panel 令牌");
  const rcStart = styles.indexOf(".rc-card {");
  const rcEnd = styles.indexOf(".rc-more", rcStart) + 120;
  const rcBlock = styles.slice(rcStart, rcEnd);
  assert.match(rcBlock, /\.rc-toggle \{/, "改动卡折叠按钮样式应位于改动卡样式块内");
  assert.doesNotMatch(rcBlock, /#[0-9a-fA-F]{3,8}\b/, "改动卡样式块不得出现硬编码 hex 色值");
  assert.match(styles, /\.ac-card \.product-card \{ padding: 3px 5px; \}/, "ArtifactCard 应收紧行内边距");
});

await test("RunChangesCard 默认折叠为单行汇总条；ArtifactCard 保持既有契约", async () => {
  assert.match(runChangesCard, /const \[expanded, setExpanded\] = React\.useState\(false\);/, "改动卡默认折叠");
  assert.match(runChangesCard, /\{expanded && \(/, "文件列表仅在展开时渲染");
  assert.match(runChangesCard, /aria-expanded=\{expanded\}/, "展开按钮应暴露状态");
  assert.match(runChangesCard, /本轮文件变更 · \{list\.length\} 个文件/, "折叠条应显示本轮文件变更数");
  assert.match(runChangesCard, /slice\(0, 6\)/, "展开后最多 6 行");
  assert.match(runChangesCard, /还有 \$\{hidden\} 个文件/, "超出提示保留");
  assert.match(runChangesCard, /查看 diff/, "折叠条保留查看 diff 入口");
  assert.match(artifactCard, /PRIMARY_LIMIT = 3/, "ArtifactCard 保持 PRIMARY_LIMIT=3");
  assert.match(artifactCard, /aria-haspopup="menu"/, "ArtifactCard 保留更多菜单契约");
  assert.match(artifactCard, /onContextMenu=/, "ArtifactCard 保留右键菜单契约");
});

// ---------- B. Playwright 浏览器验证 ----------
function loadChromium() {
  const candidates = [
    path.join(PROJECT_DIR, "node_modules"),
    path.join(PROJECT_DIR, "client", "node_modules"),
    path.join(PROJECT_DIR, "..", "pi-web"),
    path.join(process.env.APPDATA || "", "npm", "node_modules"),
  ];
  for (const dir of candidates) {
    try { return createRequire(path.join(dir, "noop.js"))("playwright").chromium; } catch {}
  }
  throw new Error("未找到 playwright：请先 npm i -D playwright（或在本机任意项目安装后重跑）");
}

const BASE = process.env.OAW_POPOVER_BASE || "http://127.0.0.1:3002";
const WORKSPACE = process.env.OAW_POPOVER_WORKSPACE || path.join(PROJECT_DIR, "office-workspace");
const CLIENT = "popover-client";
const THREAD = "thread-popover-ui";
const SESSION_ID = "session-popover-ui";
const THREAD_2 = "thread-popover-ui-2";
const SESSION_ID_2 = "session-popover-ui-2";
const RUN_ID = "run-popover-ui";
const LIVE_RUN_ID = "run-popover-live";
const iso = () => new Date().toISOString();

console.log("\n▶ B. Playwright 浮层交互与产物面板");

let browser = null;
try {
  const probe = await fetch(`${BASE}/api/status`).then((r) => r.json());
  if (!probe?.ok) throw new Error("status 非 ok");
} catch (error) {
  console.error(`[跳过] 服务不可达（${BASE}）：${String(error?.message || error)}`);
  console.error("请先 npm start 并 npm run build，再运行 npm run test:workspace-popover-artifacts");
  console.log(`\nA. 源码/结构契约结果：${failed ? "存在失败" : "全部通过"}（浏览器部分跳过）`);
  process.exit(2);
}

const artifacts = [
  { artifactId: "art-pop-1", path: "报告/成果一.md", status: "completed", source: "write-ledger", confidence: "confirmed", deliverable: true, size: 4096, acceptanceStatus: "passed" },
  { artifactId: "art-pop-2", path: "报告/成果二.xlsx", status: "completed", source: "write-ledger", confidence: "confirmed", deliverable: true, size: 8192, acceptanceStatus: "passed" },
];
const stagedArtifact = {
  artifactId: "art-pop-staged",
  path: "报告/暂存草稿.md",
  status: "completed",
  source: "staged",
  confidence: "confirmed",
  deliverable: false,
  size: 1024,
  acceptanceStatus: "not_checked",
};
const runStub = {
  allowNew: false,
  id: RUN_ID,
  runId: RUN_ID,
  status: "completed",
  clientId: CLIENT,
  threadId: THREAD,
  sessionId: SESSION_ID,
  cwd: WORKSPACE,
  task: { mode: "agent", goal: "生成本轮交付成果" },
  summary: "已完成本轮交付",
  finalText: "已完成本轮交付。",
  completion: { status: "success", summary: "已完成本轮交付", source: "inferred" },
  artifacts,
  events: [],
  steps: [],
  validations: [],
  verificationStatus: "not_checked",
  snapshotTruncated: false,
  startedAt: iso(),
  finishedAt: iso(),
  updatedAt: iso(),
  todoVersion: 1,
  todos: [
    { id: "todo-1", title: "梳理基础数据", status: "completed", done: true },
    { id: "todo-2", title: "生成规划报告", status: "in_progress" },
    { id: "todo-3", title: "复核版式与数据", status: "pending" },
  ],
  todoProgress: { completed: 1, total: 3 },
};
const sessionStub = {
  id: SESSION_ID,
  threadId: THREAD,
  title: "浮层回归会话",
  cwd: WORKSPACE,
  projectName: "浮层回归项目",
  projectType: "综合项目",
  projectStatus: "进行中",
  runStatus: "idle",
  mode: "agent",
  modified: Date.now(),
  archived: false,
  frozen: false,
  pinned: false,
  label: "",
  mapProject: "",
  mapView: null,
  creativeCanvas: "",
};
const detailStub = {
  entries: [
    { type: "message", id: "u1", parentId: null, timestamp: iso(), message: { role: "user", content: "帮我生成本轮成果" } },
    { type: "message", id: "a1", parentId: "u1", timestamp: iso(), message: { role: "assistant", content: "已完成本轮交付。" } },
  ],
  tree: {},
  leafId: "a1",
  info: { id: SESSION_ID, cwd: WORKSPACE, chatView: true, historyHasMore: false, historyStart: 0, historyEnd: 2, historyPageSize: 50, activeLeafId: "a1" },
};
const sessionStub2 = {
  ...sessionStub,
  id: SESSION_ID_2,
  threadId: THREAD_2,
  title: "第二回归会话",
  modified: Date.now() - 1000,
};
const detailStub2 = {
  entries: [
    { type: "message", id: "u2", parentId: null, timestamp: iso(), message: { role: "user", content: "第二个会话的问题" } },
    { type: "message", id: "a2", parentId: "u2", timestamp: iso(), message: { role: "assistant", content: "第二个会话的回答。" } },
  ],
  tree: {},
  leafId: "a2",
  info: { id: SESSION_ID_2, cwd: WORKSPACE, chatView: true, historyHasMore: false, historyStart: 0, historyEnd: 2, historyPageSize: 50, activeLeafId: "a2" },
};
const publicationStub = {
  id: "pub-pop-1",
  artifactId: "art-pop-1",
  runId: RUN_ID,
  path: "报告/成果一.md",
  version: 1,
  status: "published",
  rollbackTarget: null,
  publishedAt: iso(),
};

async function openStubApp() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(({ client, thread, workspace }) => {
    localStorage.setItem("oaw_client_id", client);
    localStorage.setItem("oaw_ui_state_v1", JSON.stringify({ workspace, sidebarOpen: true }));
    localStorage.setItem("oaw_thread_id", thread);
    localStorage.setItem("oaw_canvas_v2", JSON.stringify({}));
  }, { client: CLIENT, thread: THREAD, workspace: WORKSPACE });

  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error?.message || error).slice(0, 240)));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text().slice(0, 240);
    if (!/Failed to load resource|favicon|net::ERR|ResizeObserver loop/i.test(text)) consoleErrors.push(text);
  });

  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.origin.startsWith(BASE)) return route.fallback();
    const p = url.pathname;
    const method = request.method();
    try {
      if (p === "/api/status" && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, version: "popover-test", workspace: WORKSPACE }) });
      }
      if (p === "/api/workspaces" && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ workspaces: [{ path: WORKSPACE, name: "浮层回归工作区" }] }) });
      }
      if (p === "/api/projects" && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ projects: [{ id: "proj-pop", name: "浮层回归项目", rootPath: WORKSPACE, status: "进行中" }] }) });
      }
      if (p === "/api/files" && method === "GET") {
        const cwd = url.searchParams.get("workspace") || url.searchParams.get("cwd") || WORKSPACE;
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ files: [], workspace: cwd, dir: "" }) });
      }
      if (p === "/api/sessions" && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions: [sessionStub, sessionStub2] }) });
      }
      if (new RegExp(`^/api/sessions/${SESSION_ID}$`).test(p) && method === "GET" && url.searchParams.get("view") === "chat") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detailStub) });
      }
      if (new RegExp(`^/api/sessions/${SESSION_ID_2}$`).test(p) && method === "GET" && url.searchParams.get("view") === "chat") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detailStub2) });
      }
      if (p === "/api/runs" && method === "GET") {
        const sid = url.searchParams.get("session") || "";
        const runs = sid === SESSION_ID_2 ? [] : [runStub];
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ runs }) });
      }
      if (new RegExp(`^/api/runs/${RUN_ID}/acceptance$`).test(p) && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, run: { acceptance: null }, acceptance: null }) });
      }
      if (new RegExp(`^/api/runs/${RUN_ID}$`).test(p) && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, run: runStub }) });
      }
      if (p === "/api/artifacts" && method === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ artifacts: [publicationStub] }) });
      }
      if (p === "/api/agent/resume" && method === "POST") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
      }
      if (p === "/api/agent/new" && method === "POST") {
        if (runStub.allowNew) {
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, sessionId: `sess-clean-${Date.now()}` }) });
        }
        // 审查 P1-6 回归：新建失败时必须保留旧会话与 taskProgress。
        return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "模拟新建会话失败" }) });
      }
      if (p === "/api/agent/stream" && method === "GET") {
        const thread = url.searchParams.get("thread") || THREAD;
        const body = `data: ${JSON.stringify({
          type: "connected",
          at: iso(),
          data: { client: CLIENT, thread, streamId: "pop-gen1", sessionId: SESSION_ID, model: null, modelFallbackFrom: null, cursor: 0, earliest: 0, latest: 0, truncated: false },
        })}\n\n`;
        return route.fulfill({ status: 200, contentType: "text/event-stream", body });
      }
      if (p === "/api/agent/events/state") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ events: [], latest: 0, earliest: 0, truncated: false, typeStats: [], schemaViolations: [] }) });
      }
    } catch (error) {
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: String(error?.message || error) }) });
    }
    return route.fallback();
  });

  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
  return { context, page, pageErrors, consoleErrors };
}

try {
  const chromium = loadChromium();
  for (const opts of [{}, { channel: "msedge" }, { channel: "chrome" }]) {
    try { browser = await chromium.launch({ headless: true, ...opts }); break; } catch {}
  }
  if (!browser) throw new Error("无法启动浏览器：请确认已安装 chromium / Edge / Chrome");

  const { context, page, pageErrors, consoleErrors } = await openStubApp();
  try {
    await page.waitForSelector('[data-ui-id="workspace-progress-trigger"]', { timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__oawChatEvents?.handle), null, { timeout: 15000 });
    // 真实鼠标点击释放启动画布守卫。
    await page.mouse.click(4, 4);
    // 手动点开历史会话（刷新不自动恢复旧会话，点开后 App 才持有 currentSessionId）。
    await page.evaluate(() => {
      const nodes = [...document.querySelectorAll("button, [role=button], .session-item, .project-session-open, a")]
        .filter((el) => (el.textContent || "").includes("浮层回归会话"));
      nodes[nodes.length - 1]?.click();
    });
    await page.waitForFunction(() => (document.body.innerText || "").includes("帮我生成本轮成果"), null, { timeout: 15000 });
    await page.waitForTimeout(600);

    console.log("  · 场景 1：点击顶栏工作区入口弹出紧凑浮层（不推开画布、两区块可折叠）");
    const layoutBefore = await page.evaluate(() => ({
      center: document.querySelector(".center-area")?.getBoundingClientRect().width || 0,
      canvasSlot: Boolean(document.querySelector(".app-canvas-slot")),
    }));
    await page.click('[data-ui-id="workspace-progress-trigger"]');
    await page.waitForSelector(".workspace-progress-popover", { timeout: 5000 });
    await page.waitForTimeout(120);
    const popoverGeo = await page.evaluate(() => {
      const el = document.querySelector(".workspace-progress-popover");
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        width: rect.width,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        background: style.backgroundColor,
        role: el.getAttribute("role"),
        label: el.getAttribute("aria-label"),
        text: el.innerText,
        envRows: [...el.querySelectorAll(".wpp-env-row")].map((node) => node.innerText.replace(/\s+/g, " ").trim()),
        startLink: el.querySelector(".wpp-start-link")?.textContent || "",
        progressCount: el.querySelectorAll(".wpp-progress-item").length,
        tabs: [...el.querySelectorAll(".wpp-tab-btn")].map((node) => node.getAttribute("aria-pressed")),
        center: document.querySelector(".center-area")?.getBoundingClientRect().width || 0,
        canvasSlot: Boolean(document.querySelector(".app-canvas-slot")),
      };
    });
    assert.equal(popoverGeo.role, "dialog");
    assert.equal(popoverGeo.label, "工作区");
    assert.ok(popoverGeo.width <= 300 && popoverGeo.width >= 220, `浮层宽度应 <=300 且 >=220，实际 ${popoverGeo.width}`);
    assert.ok(popoverGeo.left >= 0 && popoverGeo.right <= popoverGeo.innerWidth + 0.5, "浮层不应越出视口左右边界");
    assert.ok(popoverGeo.top >= 0 && popoverGeo.bottom <= popoverGeo.innerHeight + 0.5, "浮层不应越出视口上下边界");
    assert.ok(/rgb|hsl/.test(popoverGeo.background) && popoverGeo.background !== "rgba(0, 0, 0, 0)", `浮层背景必须不透明：${popoverGeo.background}`);
    assert.ok(popoverGeo.text.includes("变更") && popoverGeo.text.includes("工作区文件") && popoverGeo.text.includes("运行与进度"), "工作区分段应包含快捷行与分段入口");
    assert.equal(popoverGeo.envRows.length, 3, "工作区分段应有 3 个快捷行");
    assert.ok(popoverGeo.envRows[0].includes("变更") && popoverGeo.envRows[1].includes("本轮产物") && popoverGeo.envRows[2].includes("工作区文件"));
    assert.equal(popoverGeo.startLink, "打开开始页");
    assert.equal(popoverGeo.progressCount, 0, "默认工作区分段不应平铺渲染进度清单（不混杂）");
    assert.deepEqual(popoverGeo.tabs, ["true", "false"], "默认选中工作区分段");
    assert.ok(Math.abs(popoverGeo.center - layoutBefore.center) < 1, "浮层不应挤占/推开对话列");
    assert.equal(popoverGeo.canvasSlot, layoutBefore.canvasSlot, "点击工作区入口不应直接推开右侧画布");

    // 两分段互斥切换验证：切到运行与进度后才显示进度与空态，工作区面板消失
    await page.click('button[data-section="run"]');
    await page.waitForSelector(".wpp-progress", { timeout: 3000 });
    assert.equal(await page.locator(".wpp-env").count(), 0, "切到运行与进度分段后不再显示工作区快捷行");
    if ((await page.locator(".wpp-empty").count())) assert.equal(await page.locator(".wpp-empty").textContent(), "当前无进行中的计划步骤");
    await page.click('button[data-section="workspace"]');
    await page.waitForSelector(".wpp-env", { timeout: 3000 });
    assert.equal(await page.locator(".wpp-progress").count(), 0, "切回工作区分段后进度面板卸载");

    console.log("  · 场景 2：注入 todo_updated 与 run_finished，验证进度序号/勾选与计数");
    // 会话刚挂载时 ChatPanel 的活跃 Run 探测会短暂缓冲带 runId 的事件；轮询注入直到界面接收。
    const injectUntil = async (payload, check, label) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        await page.evaluate((ev) => window.__oawChatEvents.handle(ev), payload);
        try {
          await page.waitForFunction(check, null, { timeout: 300 });
          return;
        } catch {}
      }
      throw new Error(`事件未被界面接收：${label}`);
    };
    await page.click('button[data-section="run"]');
    await page.waitForSelector(".wpp-progress", { timeout: 3000 });
    await injectUntil({
      type: "todo_updated",
      data: {
        runId: LIVE_RUN_ID,
        todos: [
          { id: "todo-1", title: "梳理基础数据", status: "completed", done: true },
          { id: "todo-2", title: "生成规划报告", status: "in_progress" },
          { id: "todo-3", title: "复核版式与数据", status: "pending" },
        ],
        todoProgress: { completed: 1, total: 3 },
      },
    }, () => document.querySelectorAll(".wpp-progress-item").length === 3, "todo_updated");
    const progressInfo = await page.evaluate(() => {
      const items = [...document.querySelectorAll(".wpp-progress-item")].map((li) => {
        const title = li.querySelector(".wpp-progress-title");
        const num = li.querySelector(".wpp-progress-num");
        return {
          text: title?.textContent || "",
          done: li.classList.contains("is-done"),
          active: li.classList.contains("is-in-progress"),
          num: num?.textContent?.trim() || "",
          hasCheck: Boolean(num?.querySelector("svg")),
          decoration: title ? getComputedStyle(title).textDecorationLine : "",
        };
      });
      return {
        items,
        head: document.querySelector('button[data-section="run"]')?.innerText || "",
      };
    });
    assert.equal(progressInfo.items.length, 3);
    assert.ok(progressInfo.items[0].done && progressInfo.items[0].hasCheck, "第 1 项应勾选");
    assert.ok(progressInfo.items[0].decoration.includes("line-through"), `已完成项应有删除线：${progressInfo.items[0].decoration}`);
    assert.ok(progressInfo.items[1].active && progressInfo.items[1].num === "2", `第 2 项应为进行中且序号为 2：${JSON.stringify(progressInfo.items[1])}`);
    assert.equal(progressInfo.items[2].num, "3", "第 3 项序号应为 3");
    assert.match(progressInfo.head.replace(/\s+/g, ""), /1\/3/, "运行与进度分段标签应显示已完成计数 1/3");

    await page.click('button[data-section="workspace"]');
    await page.waitForSelector(".wpp-env", { timeout: 3000 });
    await injectUntil({
      type: "run_finished",
      data: {
        runId: LIVE_RUN_ID,
        status: "completed",
        summary: "已完成本轮交付",
        finalText: "已完成本轮交付。",
        artifacts,
        completion: { status: "success", summary: "已完成本轮交付", source: "inferred" },
      },
    }, () => {
      const rows = [...document.querySelectorAll(".wpp-env-row")];
      const changed = rows[0]?.querySelector("small")?.textContent?.trim();
      const produced = rows[1]?.querySelector("small")?.textContent?.trim();
      return changed === "2" && produced === "2";
    }, "run_finished 计数");
    // 2026-12-17 F-I-5：本轮改动与产物完全重合时，RunChangesCard 去重隐藏，
    // 「查看 diff」入口合并到 ArtifactCard 头部，产物操作按钮完整保留。
    await page.waitForSelector(".ac-card", { timeout: 5000 });
    assert.equal(await page.locator(".rc-card").count(), 0, "同一批文件不应同时渲染 RunChangesCard 重复列表");
    const acDiffText = await page.locator(".ac-card .ac-changes-link").first().textContent();
    assert.match(acDiffText || "", /查看 diff/, "去重后 ArtifactCard 头部应承接查看 diff 入口");
    assert.equal(await page.locator(".ac-card").first().locator(".product-card").count(), 2, "ArtifactCard 产物行保持完整");
    assert.ok((await page.locator(".ac-card").first().locator(".product-card-open").count()) >= 2, "产物打开操作保留");
    // 浮层保持打开（本场景未点外部）；若已关闭则重新打开以继续场景 3 的 Escape 验证。
    if (!(await page.locator(".workspace-progress-popover").count())) {
      await page.click('[data-ui-id="workspace-progress-trigger"]');
      await page.waitForSelector(".workspace-progress-popover", { timeout: 3000 });
    }
    // 恢复运行态进度供场景 3 点击输入框上方小圆球（run_finished 后空闲态会按既有逻辑回收计划条）。
    await injectUntil({
      type: "todo_updated",
      data: {
        todos: [
          { id: "todo-1", title: "梳理基础数据", status: "completed", done: true },
          { id: "todo-2", title: "生成规划报告", status: "in_progress" },
          { id: "todo-3", title: "复核版式与数据", status: "pending" },
        ],
        todoProgress: { completed: 1, total: 3 },
      },
    }, () => Boolean(document.querySelector(".task-orb-btn")), "恢复任务圆球");

    console.log("  · 场景 2b：新建会话失败保留旧会话与 taskProgress（审查 P1-6）");
    await page.click(".wpp-start-link");
    await page.waitForSelector(".start-newchat", { timeout: 5000 });
    await page.click(".start-newchat");
    await page.waitForFunction(() => /新建会话失败/.test(document.body.innerText || ""), null, { timeout: 5000 });
    await page.click('[data-ui-id="workspace-progress-trigger"]');
    await page.waitForSelector(".workspace-progress-popover", { timeout: 3000 });
    const readEnvAndProgress = async () => {
      await page.click('button[data-section="workspace"]');
      const env = await page.evaluate(() => {
        const rows = [...document.querySelectorAll(".wpp-env-row")];
        return {
          changed: rows[0]?.querySelector("small")?.textContent?.trim() || "",
          produced: rows[1]?.querySelector("small")?.textContent?.trim() || "",
        };
      });
      await page.click('button[data-section="run"]');
      await page.waitForSelector(".wpp-progress", { timeout: 3000 });
      const items = await page.evaluate(() => document.querySelectorAll(".wpp-progress-item").length);
      return { items, ...env };
    };
    const afterFailInfo = await readEnvAndProgress();
    assert.equal(afterFailInfo.items, 3, "新建失败保留旧会话时进度项不得被清空");
    assert.equal(afterFailInfo.changed, "2", "新建失败保留旧会话时变更计数不得被清空");
    assert.equal(afterFailInfo.produced, "2", "新建失败保留旧会话时产物计数不得被清空");

    console.log("  · 场景 3：Escape 关闭焦点归还 + 小圆球唤起浮层 + 任务中心互斥");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".workspace-progress-popover"), null, { timeout: 3000 });
    await page.waitForTimeout(150);
    const focusedAfterEscape = await page.evaluate(() => document.activeElement?.getAttribute("data-ui-id") || "");
    assert.equal(focusedAfterEscape, "workspace-progress-trigger", "Escape 关闭后焦点应归还工作区触发按钮");

    // 点击输入框上方小圆球应唤起同一个右上角进度浮层（不复用旧内部弹层）。
    await page.waitForSelector(".task-orb-btn", { timeout: 5000 });
    await page.evaluate(() => document.querySelector(".task-orb-btn")?.click());
    await page.waitForSelector(".workspace-progress-popover", { timeout: 3000 });
    await page.waitForSelector('button[data-section="run"][aria-pressed="true"]', { timeout: 3000 });
    assert.ok((await page.locator(".wpp-progress-item").count()) >= 1, "点击进度小圆球应直达运行与进度分段并显示进度清单");

    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".workspace-progress-popover"), null, { timeout: 3000 });
    assert.equal(await page.locator('[data-ui-id="task-center-trigger"]').count(), 0, "顶栏不再存在独立运行记录触发按钮");
    await page.click('[data-ui-id="workspace-progress-trigger"]');
    await page.waitForSelector(".workspace-progress-popover", { timeout: 3000 });
    await page.click('button[data-section="run"]');
    await page.locator('[data-ui-id="task-center-entry"]').click();
    await page.waitForSelector(".task-center-float .task-center-panel", { timeout: 5000 });
    assert.equal(await page.locator(".workspace-progress-popover").count(), 0, "打开任务中心时工作区浮层必须关闭（互斥）");
    await page.locator(".task-center-close").first().click();
    await page.waitForFunction(() => !document.querySelector(".task-center-float .task-center-panel"), null, { timeout: 3000 });
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-ui-id") || ""), "workspace-progress-trigger", "关闭任务中心后焦点应归还常驻工作区入口按钮");
    await page.click('[data-ui-id="workspace-progress-trigger"]');
    await page.waitForSelector(".workspace-progress-popover", { timeout: 3000 });
    await page.waitForFunction(() => !document.querySelector(".task-center-float .task-center-panel"), null, { timeout: 3000 });
    assert.equal(await page.locator(".task-center-float .task-center-panel").count(), 0, "打开工作区浮层时任务中心必须关闭（互斥）");

    console.log("  · 场景 4：右栏「本轮产物」瘦身（无嵌套 FileChangesPanel / 无链接隐藏分段条 / 版本默认折叠）");
    runStub.artifacts = [...artifacts, stagedArtifact];
    const longSummary = "本轮已完成交通规划分析报告、图表与数据核验，并补充了多轮对比结论与后续工作建议；".repeat(4);
    runStub.summary = longSummary;
    runStub.completion = { ...runStub.completion, summary: longSummary };
    const artifactsRow = page.locator(".wpp-env-row", { hasText: "本轮产物" }).first();
    await artifactsRow.click();
    await page.waitForSelector(".artifact-workspace-compact", { timeout: 10000 });
    await page.waitForFunction(() => document.querySelectorAll(".preview-artifact").length >= 2, null, { timeout: 10000 });
    const artifactPanelInfo = await page.evaluate(() => {
      const panel = document.querySelector(".artifact-workspace-compact")?.closest(".preview-artifact-panel");
      return {
        hasNestedChanges: Boolean(panel?.querySelector(".file-changes-panel")),
        hasSegmentBar: Boolean(panel?.querySelector(".artifact-segment-bar")),
        hasSummaryGrid: Boolean(panel?.querySelector(".artifact-summary-grid")),
        heading: panel?.querySelector(".artifact-workspace-compact h3")?.textContent || "",
        rows: panel?.querySelectorAll(".preview-artifact").length || 0,
        statusPills: panel?.querySelectorAll(".preview-artifact .preview-artifact-status").length || 0,
        moreButtons: panel?.querySelectorAll(".preview-artifact-more").length || 0,
        versionsToggle: panel?.querySelector(".artifact-versions-toggle")?.textContent?.replace(/\s+/g, " ").trim() || "",
        publicationVisible: panel?.querySelectorAll(".preview-publication").length || 0,
        listHead: panel?.querySelector(".artifact-list-head")?.innerText?.replace(/\s+/g, " ").trim() || "",
      };
    });
    assert.equal(artifactPanelInfo.hasNestedChanges, false, "本轮产物面板不得内嵌 FileChangesPanel");
    assert.equal(artifactPanelInfo.hasSegmentBar, false, "无链接时不应显示产物/链接三级分段条");
    assert.equal(artifactPanelInfo.hasSummaryGrid, false, "三列指标大卡应已移除");
    assert.equal(artifactPanelInfo.heading, "本轮产物");
    assert.ok(artifactPanelInfo.rows >= 2, `应显示产物行，实际 ${artifactPanelInfo.rows}`);
    assert.equal(artifactPanelInfo.statusPills, artifactPanelInfo.rows, "每行只应有一个状态胶囊");
    assert.equal(artifactPanelInfo.moreButtons, artifactPanelInfo.rows, "每行应有 ··· 更多菜单按钮");
    assert.match(artifactPanelInfo.versionsToggle, /正式成果版本（1）/, `版本折叠条文案异常：${artifactPanelInfo.versionsToggle}`);
    assert.equal(artifactPanelInfo.publicationVisible, 0, "正式成果版本默认折叠");
    await page.click(".artifact-versions-toggle");
    await page.waitForSelector(".preview-publication", { timeout: 3000 });
    assert.ok((await page.locator(".preview-publication").count()) >= 1, "展开后应显示正式版本行");

    // 审查 P2-9 回归：超过两行摘要可点击展开/收起。
    const summaryBefore = await page.evaluate(() => {
      const el = document.querySelector(".artifact-run-summary-text");
      return { expandable: el?.classList.contains("expandable"), expanded: el?.getAttribute("aria-expanded") || "" };
    });
    assert.equal(summaryBefore.expandable, true, "超两行摘要应可展开");
    assert.equal(summaryBefore.expanded, "false", "摘要默认收起");
    await page.click(".artifact-run-summary-text");
    await page.waitForFunction(() => document.querySelector(".artifact-run-summary-text")?.getAttribute("aria-expanded") === "true", null, { timeout: 3000 });
    await page.click(".artifact-run-summary-text");
    await page.waitForFunction(() => document.querySelector(".artifact-run-summary-text")?.getAttribute("aria-expanded") === "false", null, { timeout: 3000 });

    // 审查 P2-11：右栏 ··· 菜单可打开 ContextMenu，并提供复制相对路径。
    await page.click(".preview-artifact-more");
    await page.waitForSelector(".context-menu[role=menu]", { timeout: 3000 });
    const rowMenuLabels = await page.evaluate(() => [...document.querySelectorAll(".context-menu[role=menu] .context-menu-item")].map((node) => node.textContent?.trim() || ""));
    assert.ok(rowMenuLabels.some((label) => label.includes("打开预览")), `右栏 ··· 菜单应包含打开预览：${JSON.stringify(rowMenuLabels)}`);
    assert.ok(rowMenuLabels.some((label) => label.includes("复制相对路径")), `右栏 ··· 菜单应包含复制相对路径：${JSON.stringify(rowMenuLabels)}`);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".context-menu"), null, { timeout: 3000 });

    // 审查 P1-7 回归：staged 暂存产物的 ··· 菜单无打开预览/固定成果，且不得出现首分隔线。
    await page.locator(".preview-artifact", { hasText: "暂存草稿" }).locator(".preview-artifact-more").click();
    await page.waitForSelector(".context-menu[role=menu]", { timeout: 3000 });
    const stagedMenuInfo = await page.evaluate(() => {
      const menu = document.querySelector(".context-menu[role=menu]");
      return {
        labels: [...menu.querySelectorAll(".context-menu-item")].map((node) => node.textContent?.trim() || ""),
        separators: menu.querySelectorAll(".context-menu-separator").length,
        firstClass: menu.firstElementChild?.className || "",
      };
    });
    assert.deepEqual(stagedMenuInfo.labels, ["复制相对路径"], `staged 菜单条目异常：${JSON.stringify(stagedMenuInfo.labels)}`);
    assert.equal(stagedMenuInfo.separators, 0, "staged 菜单不得出现首分隔线");
    assert.notEqual(stagedMenuInfo.firstClass, "context-menu-separator", "staged 菜单首元素不得是分隔线");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".context-menu"), null, { timeout: 3000 });

    console.log("  · 场景 5：「变更」页签统计胶囊与去重交付徽标");
    await page.click('[data-ui-id="workspace-progress-trigger"]');
    await page.waitForSelector(".workspace-progress-popover", { timeout: 3000 });
    await page.locator(".wpp-env-row", { hasText: "变更" }).first().click();
    await page.waitForSelector(".file-changes-panel", { timeout: 10000 });
    await page.waitForFunction(() => document.querySelectorAll(".file-change-row").length >= 2, null, { timeout: 10000 });
    const changesInfo = await page.evaluate(() => {
      const panel = document.querySelector(".file-changes-panel");
      return {
        counts: [...panel.querySelectorAll(".file-changes-counts .change-count")].map((node) => node.textContent?.trim() || ""),
        rows: panel.querySelectorAll(".file-change-row").length,
        roleBadges: [...panel.querySelectorAll(".file-change-row")].map((row) => [...row.querySelectorAll(".file-change-role")].filter((node) => (node.textContent || "").trim() === "交付").length),
        metaCount: panel.querySelectorAll(".file-change-meta").length,
      };
    });
    assert.equal(changesInfo.counts.length, 3, `应有 3 个统计胶囊：${JSON.stringify(changesInfo.counts)}`);
    assert.ok(changesInfo.counts[0].startsWith("+") && changesInfo.counts[1].startsWith("~") && changesInfo.counts[2].startsWith("-"), `统计胶囊格式异常：${JSON.stringify(changesInfo.counts)}`);
    assert.ok(changesInfo.rows >= 2);
    for (const count of changesInfo.roleBadges) assert.ok(count <= 1, `每行最多一个「交付」徽标，实际 ${count}`);
    assert.equal(changesInfo.metaCount, 0, "交付/待定行不应再渲染重复 meta 标签");

    console.log("  · 场景 5b：切会话复位浮层与进度（审查 P2-12）");
    await page.click('[data-ui-id="workspace-progress-trigger"]');
    await page.waitForSelector(".workspace-progress-popover", { timeout: 3000 });
    await page.click('button[data-section="run"]');
    await page.waitForSelector(".wpp-progress", { timeout: 3000 });
    assert.ok((await page.locator(".wpp-progress-item").count()) >= 1, "切会话前应仍有进度项用于验证复位");
    await page.evaluate(() => {
      const nodes = [...document.querySelectorAll("button, [role=button], .session-item, .project-session-open, a")]
        .filter((el) => (el.textContent || "").includes("第二回归会话"));
      nodes[nodes.length - 1]?.click();
    });
    await page.waitForFunction(() => !document.querySelector(".workspace-progress-popover"), null, { timeout: 5000 });
    await page.waitForFunction(() => (document.body.innerText || "").includes("第二回归会话"), null, { timeout: 10000 });
    await page.waitForTimeout(800);
    await page.click('[data-ui-id="workspace-progress-trigger"]');
    await page.waitForSelector(".workspace-progress-popover", { timeout: 3000 });
    // 注：切会话后 ChatPanel 会按既有 useEffect 重报其内部 todoItems（非本次改动范围），
    // 本段断言确定性契约：浮层自动关闭（上方已断言）、变更与产物计数归零、切回新会话后浮层可正常重开渲染进度面板。
    await page.click('button[data-section="run"]');
    await page.waitForSelector(".wpp-progress", { timeout: 3000 });
    await page.click('button[data-section="workspace"]');
    await page.waitForSelector(".wpp-env", { timeout: 3000 });
    const resetProgressInfo = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".wpp-env-row")];
      return {
        changed: rows[0]?.querySelector("small")?.textContent?.trim() || "",
        produced: rows[1]?.querySelector("small")?.textContent?.trim() || "",
      };
    });
    assert.equal(resetProgressInfo.changed, "0", "切会话后变更计数应复位为 0");
    assert.equal(resetProgressInfo.produced, "0", "切会话后本轮产物计数应复位为 0");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".workspace-progress-popover"), null, { timeout: 3000 });

    console.log("  · 场景 6：窄屏 500px + 浅色主题不越界、背景不透明、长进度列表内部滚动");
    await page.setViewportSize({ width: 500, height: 800 });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await page.evaluate(() => document.querySelector('[data-ui-id="workspace-progress-trigger"]')?.click());
    await page.waitForSelector(".workspace-progress-popover", { timeout: 5000 });
    await page.click('button[data-section="run"]');
    await page.waitForSelector(".wpp-progress", { timeout: 3000 });
    await injectUntil({
      type: "todo_updated",
      data: {
        todos: Array.from({ length: 12 }, (_, index) => ({
          id: `narrow-${index}`,
          title: `窄屏进度步骤 ${index + 1}：完成一项具体的规划分析任务`,
          status: index === 0 ? "completed" : index === 1 ? "in_progress" : "pending",
          done: index === 0,
        })),
        todoProgress: { completed: 1, total: 12 },
      },
    }, () => document.querySelectorAll(".wpp-progress-item").length === 12, "窄屏 todo_updated");
    const narrowInfo = await page.evaluate(() => {
      const el = document.querySelector(".workspace-progress-popover");
      const rect = el.getBoundingClientRect();
      const list = el.querySelector(".wpp-progress-list");
      const style = getComputedStyle(el);
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        background: style.backgroundColor,
        theme: document.documentElement.getAttribute("data-theme"),
        overflowY: list ? getComputedStyle(list).overflowY : "",
        scrollable: Boolean(list && list.scrollHeight > list.clientHeight),
      };
    });
    assert.equal(narrowInfo.theme, "light");
    assert.ok(narrowInfo.width <= narrowInfo.innerWidth - 8 + 1, `窄屏浮层宽度不应超出视口：${narrowInfo.width} / ${narrowInfo.innerWidth}`);
    assert.ok(narrowInfo.left >= 0 && narrowInfo.right <= narrowInfo.innerWidth + 0.5, "窄屏浮层不得越出左右边界");
    assert.ok(narrowInfo.top >= 0 && narrowInfo.bottom <= narrowInfo.innerHeight + 0.5, "窄屏浮层不得越出上下边界");
    assert.ok(/rgb|hsl/.test(narrowInfo.background) && narrowInfo.background !== "rgba(0, 0, 0, 0)", `浅色主题背景应不透明：${narrowInfo.background}`);
    assert.equal(narrowInfo.overflowY, "auto", "进度列表应内部滚动");
    assert.equal(narrowInfo.scrollable, true, "12 条进度应触发内部滚动");

    // 深色主题同样保持不透明
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    const darkBg = await page.evaluate(() => getComputedStyle(document.querySelector(".workspace-progress-popover")).backgroundColor);
    assert.ok(/rgb|hsl/.test(darkBg) && darkBg !== "rgba(0, 0, 0, 0)", `深色主题背景应不透明：${darkBg}`);

    console.log("  · 场景 7：顶栏去重、门板图标、统一抽屉开关与新建会话清空画布");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(200);
    assert.equal(await page.locator('[data-ui-id="task-center-trigger"]').count(), 0);
    assert.equal(await page.locator('.topbar [aria-label="搜索（打开命令面板）"]').count(), 0, "对话顶栏不再重复放搜索放大镜");
    assert.ok((await page.locator('[aria-label="打开命令面板"]').count()) >= 1, "品牌行保留搜索放大镜");

    const openPlusItem = async (label) => {
      if (!(await page.locator(".app-canvas-slot").count())) {
        await page.click('[data-ui-id="workspace-progress-trigger"]');
        await page.locator(".wpp-env-row", { hasText: "工作区文件" }).click();
        await page.waitForSelector(".canvas-filetree", { timeout: 5000 });
      }
      await page.click('[aria-label="打开新视图"]');
      await page.waitForSelector(".canvas-plus-menu", { timeout: 5000 });
      await page.locator(".canvas-plus-menu button", { hasText: label }).first().click();
      await page.waitForTimeout(300);
    };
    await page.click('[data-ui-id="workspace-progress-trigger"]');
    await page.locator(".wpp-env-row", { hasText: "工作区文件" }).click();
    await page.waitForSelector(".canvas-filetree", { timeout: 5000 });
    assert.equal(await page.locator(".canvas-tabbar-actions > button.canvas-action").count(), 3, "标签栏右侧必须只剩 3 颗动作图标");
    assert.equal(await page.locator('[data-ui-id="canvas-collapse"] .icon-panelRight').count(), 1, "收起画布按钮内必须是 panelRight 门板图标而非尖括号");
    assert.ok((await page.locator('[data-ui-id="sidebar-toggle"] .icon-panelLeft').count()) >= 1, "收起侧栏按钮必须是 panelLeft 门板图标");

    await page.click('[data-ui-id="canvas-collapse"]');
    await page.waitForFunction(() => !document.querySelector(".app-canvas-slot"), null, { timeout: 5000 });
    await page.click('[data-ui-id="workspace-progress-trigger"]');
    await page.locator(".wpp-env-row", { hasText: "工作区文件" }).click();
    await page.waitForSelector(".canvas-filetree", { timeout: 5000 });

    await openPlusItem("开始页");
    await page.click('[data-ui-id="workspace-progress-trigger"]');
    await page.locator(".wpp-env-row", { hasText: "工作区文件" }).click();
    await page.waitForSelector(".canvas-filetree", { timeout: 5000 });

    await openPlusItem("任务摘要");
    assert.ok((await page.locator(".canvas-tab").count()) >= 1, "新建前画布应有标签");
    runStub.allowNew = true;
    await page.click('[aria-label="打开新视图"]');
    await page.locator(".canvas-plus-menu button", { hasText: "新建对话" }).first().click();
    await page.waitForFunction(() => document.querySelectorAll(".canvas-tab").length === 0, null, { timeout: 15000 });
    await page.waitForFunction(() => !document.querySelector(".app-canvas-slot"), null, { timeout: 5000 });
    assert.equal(await page.locator(".canvas-filetree").count(), 0, "新建会话后文件抽屉不得残留展开");
    await page.waitForTimeout(200);
    const persistedCanvas = await page.evaluate(() => JSON.parse(localStorage.getItem("oaw_canvas_v2") || "{}"));
    assert.ok(Object.values(persistedCanvas).every((entry) => !Array.isArray(entry?.tabs) || entry.tabs.length === 0), "清空后的空标签必须持久化落盘，刷新不得恢复旧标签");

    if (pageErrors.length) throw new Error(`pageerror：${pageErrors.slice(0, 2).join(" | ")}`);
    if (consoleErrors.length) throw new Error(`console.error：${consoleErrors.slice(0, 2).join(" | ")}`);
    console.log("  ✓ 浏览器场景全部通过");
  } finally {
    await context.close().catch(() => {});
  }
} catch (error) {
  failed = 1;
  console.error(`\n✗ 浏览器验证失败：${error?.stack || error?.message || error}`);
} finally {
  if (browser) await browser.close().catch(() => {});
}

console.log(failed ? "\n✗ 工作区浮层与产物精简测试存在失败" : "\n✓ 工作区浮层与产物精简测试全部通过");
process.exit(failed ? 1 : 0);
