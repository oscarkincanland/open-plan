#!/usr/bin/env node
/**
 * 第三批回归测试（F-I 全部：对话界面整改）。
 *
 * 覆盖：
 *   F-I-1 窄屏工具栏/提示布局：modelMsg 与 modelFallbackNotice 位于 .chat-input 顶部独立行，
 *         脱离 .chat-toolbar；.btn-link 有令牌样式；≤480px 模型组限宽裁切；上下文圈保留；
 *   F-I-2 历史引用解析统一：App 复用 parseReferenceMarkers（无 historyReferences 重复实现），
 *         ChatPanel 旧解析器委托共享解析器，@文件[...] 只产出一个文件引用；
 *   F-I-3 孤儿 Run/活动分组：按真实 user 边界切段、内部 harness 提醒不切段；
 *   F-I-4 PendingActionModal 焦点/草稿重置、LiveActivityStack 定时器与 rAF 清理；
 *   F-I-5 同一产物去重（ArtifactCard + RunChangesCard 合并展示，保留操作/审批/错误提示）、
 *         重复消息去重保留审批/错误事实、双处指标去重、中文孤行排版。
 *
 * 用法: node scripts/批次三回归测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error?.message || error}`); }
};

console.log("\n▶ F-I-1 窄屏工具栏 / 模型提示 / .btn-link");
await test("modelMsg 与 modelFallbackNotice 位于 .chat-input 顶部独立提示行，不在 .chat-toolbar 内", () => {
  const chat = read("client/src/components/ChatPanel.jsx");
  const cardAt = chat.indexOf('<div className="chat-input">');
  const noticeAt = chat.indexOf('<div className="chat-input-notices"');
  const tokenAt = chat.indexOf("<ComposerTokenBar", cardAt);
  const toolbarAt = chat.indexOf('<div className="chat-toolbar">');
  assert.ok(cardAt > 0 && noticeAt > cardAt && noticeAt < tokenAt, "提示行应位于 .chat-input 顶部、token 行之前");
  assert.ok(toolbarAt > noticeAt, "工具条应在提示行之后");
  const toolbarBlock = chat.slice(toolbarAt, chat.indexOf("</div>\n          </div>\n          {/* 输入卡下方用量状态栏", toolbarAt));
  assert.ok(!toolbarBlock.includes("{modelMsg"), "modelMsg 必须移出工具条");
  assert.ok(!toolbarBlock.includes("model-fallback-chip"), "modelFallbackNotice 必须移出工具条");
  const noticesBlock = chat.slice(noticeAt, chat.indexOf("</div>", noticeAt));
  assert.match(noticesBlock, /\{modelMsg && <span className=\{`model-msg/);
  assert.match(noticesBlock, /model-fallback-chip/);
  assert.match(noticesBlock, /切回 \{modelFallbackNotice\.from\}/);
  assert.match(noticesBlock, /知道了/);
});
await test("CSS：.btn-link 令牌样式、提示行可换行、≤480px 模型组 max-width:120px + overflow:hidden、上下文圈保留", () => {
  const css = read("client/src/styles.css");
  const btn = css.slice(css.indexOf(".btn-link {"), css.indexOf(".btn-link {") + 520);
  assert.match(btn, /background: transparent;/, ".btn-link 不得白底");
  assert.match(btn, /color: var\(--accent\);/, ".btn-link 应用主题强调色");
  assert.match(btn, /border: 0;/, ".btn-link 不应保留原生边框");
  assert.match(btn, /cursor: pointer;/);
  assert.match(css, /\.chat-input-notices \{[^}]*flex-wrap: wrap;/, "提示行应可换行");
  assert.match(css, /\.chat-input-notices \.model-fallback-chip \{[^}]*flex-wrap: wrap;/, "回退提示窄屏可换行保留操作按钮");
  assert.match(css, /@container \(max-width: 480px\) \{[\s\S]{0,220}\.chat-toolbar > \.toolbar-agent-group \{ max-width: 120px; overflow: hidden; \}/);
  assert.match(css, /@media \(max-width: 480px\) \{[\s\S]{0,120}\.chat-toolbar > \.toolbar-agent-group \{ max-width: 120px; overflow: hidden; \}/);
  const chat = read("client/src/components/ChatPanel.jsx");
  assert.match(chat, /<ContextUsageRing[\s\S]{0,260}variant="inline"/, "上下文圈必须保留在工具条");
});

await test("F-I-1 v2：顶栏 ≤480px 模式切换只留图标并收紧间距，保障 360/390 工作区按钮不裁切", () => {
  const css = read("client/src/styles.css");
  assert.match(css, /@media \(max-width: 480px\) \{[\s\S]{0,420}\.topbar \.topbar-mode-switch \.conversation-mode-option > span \{ display: none; \}/);
  assert.match(css, /@media \(max-width: 480px\) \{[\s\S]{0,320}\.center-content > \.topbar \{ gap: 6px; padding-left: 10px; padding-right: 10px; \}/);
  assert.match(css, /@media \(max-width: 420px\) \{[\s\S]{0,160}\.center-content > \.topbar \{ gap: 4px; padding-left: 8px; padding-right: 8px; \}/);
  assert.match(css, /\.topbar \.topbar-title \{ min-width: 0; flex: 1 1 0; \}/);
});
await test("F-I-1 v2：model_switched fallback/外部切换不重复写 modelMsg；保留切回/关闭与其他独立提示", () => {
  const chat = read("client/src/components/ChatPanel.jsx");
  const fallbackAt = chat.indexOf('if (data.reason === "fallback") {');
  const externalAt = chat.indexOf('if (!fromSelf) {', fallbackAt);
  assert.ok(fallbackAt > 0 && externalAt > fallbackAt, "定位不到 fallback/external 分支");
  const fallbackBranch = chat.slice(fallbackAt, externalAt);
  assert.match(fallbackBranch, /setModelFallbackNotice\(\{ from: String\(data\.from \|\| ""\), to, kind: "fallback" \}\)/);
  assert.ok(!fallbackBranch.includes("showModelMsg("), "fallback 分支不得同时写同文案 modelMsg");
  const externalBlock = chat.slice(externalAt, chat.indexOf("break;", externalAt) + 6);
  assert.match(externalBlock, /setModelFallbackNotice\(\{ from: String\(data\.from \|\| ""\), to, kind: "external" \}\)/);
  assert.ok(!externalBlock.includes("已切换为"), "外部切换不得同时追加重复 modelMsg");
  const notices = chat.slice(chat.indexOf('<div className="chat-input-notices"'), chat.indexOf("</div>", chat.indexOf('<div className="chat-input-notices"')));
  assert.match(notices, /切回 \{modelFallbackNotice\.from\}/, "保留切回入口");
  assert.match(notices, /aria-label="关闭模型变化提示" onClick=\{\(\) => setModelFallbackNotice\(null\)\}>知道了/, "关闭只收起提示条，不清理其他独立 modelMsg");
  assert.match(notices, /\{modelMsg && <span/, "独立 modelMsg 仍可显示");
});

console.log("\n▶ F-I-2 历史引用解析统一");
const { parseReferenceMarkers } = await import("../client/src/引用标记.js");
await test("共享解析器：@文件[调查数据.xlsx] 只产出一个 file 引用，无破损 target", () => {
  const refs = parseReferenceMarkers("读一下 @文件[调查数据.xlsx] 并总结");
  const files = refs.filter((ref) => ref.kind === "file");
  assert.equal(files.length, 1, `应只解析 1 个文件引用，实际 ${files.length}`);
  assert.equal(files[0].target, "调查数据.xlsx");
  assert.ok(!refs.some((ref) => String(ref.target || "").includes("文件[")), "不得产生破损 target");
  for (const marker of ["@文件[a.docx]", "#技能[ppt]", "#插件[mcp]", "&会话[s1]", "@画布[designs/x.json]"]) {
    const parsed = parseReferenceMarkers(marker);
    assert.equal(parsed.length, 1, `${marker} 应解析为 1 个引用`);
  }
});
await test("App 删除 historyReferences 重复实现并复用 parseReferenceMarkers；ChatPanel 委托统一解析", () => {
  const app = read("client/src/App.jsx");
  assert.ok(!app.includes("historyReferences"), "不得保留 historyReferences 重复函数/调用");
  assert.ok(!app.includes("history_ref_"), "不得保留历史重复引用 id 前缀");
  assert.match(app, /import \{ parseReferenceMarkers, referenceMarker \} from "\.\/引用标记\.js"/);
  assert.match(app, /references: parseReferenceMarkers\(text\)/);
  const chat = read("client/src/components/ChatPanel.jsx");
  assert.match(chat, /function parseReferenceMarkers\(text = ""\) \{[\s\S]{0,180}return parseUnifiedReferenceMarkers\(text\);/);
});

console.log("\n▶ F-I-3 缺 runId 孤儿与活动分组");
await test("ChatPanel 活动分组遇真实用户消息清空当前组；App 孤儿卡按用户边界切段且跳过内部提醒", () => {
  const chat = read("client/src/components/ChatPanel.jsx");
  assert.match(chat, /if \(message\?\.role === "user" && !message\.internalProcess && !isInternalHarnessMessage\(message\)\) \{[\s\S]{0,120}activeRunGroupByRunId\.clear\(\);/);
  assert.match(chat, /const runActivityGroupByMessageId = new Map\(\);/);
  const app = read("client/src/App.jsx");
  assert.match(app, /import \{ mergeRunSummaries, isInternalHarnessMessage \} from "\.\/运行展示投影\.js"/);
  assert.match(app, /const orphanSet = new Set\(/);
  assert.match(app, /if \(message\?\.role === "user" && !message\.internalProcess && !isInternalHarnessMessage\(message\)\) \{[\s\S]{0,120}groups\.push\(current\)/);
  assert.match(app, /return groups\.map\(\(group, index\) => \{/);
  assert.match(app, /const suffix = groups\.length > 1 \? `-\$\{index \+ 1\}` : "";/);
});

console.log("\n▶ F-I-4 弹窗焦点 / 草稿重置 / 活动定时器");
await test("PendingActionModal：dialogRef 与 inputRef 分离、聚焦输入框、按 id 重置 batchDraft 与分页器", () => {
  const modal = read("client/src/components/交互/PendingActionModal.jsx");
  assert.match(modal, /const dialogRef = useRef\(null\);\s*\n\s*const inputRef = useRef\(null\);/);
  assert.match(modal, /ref=\{dialogRef\}/);
  assert.match(modal, /ref=\{inputRef\}/);
  assert.ok(!/ref=\{inputRef\}\s*\n\s*>\s*\n\s*<div className="pending-modal-head">/.test(modal), "inputRef 不得再挂在弹窗容器上");
  assert.match(modal, /setBatchDraft\(\{\}\);/);
  assert.match(modal, /}, \[id\]\);/);
  assert.match(modal, /const target = inputRef\.current[\s\S]{0,220}target\?\.focus\?\.\(\);/);
  assert.match(modal, /<问题分页器\s*\n\s*key=\{String\(id\)\}/);
  assert.match(modal, /\}, \[visible, isApproval, id\]\);/);
});
await test("LiveActivityStack：仅换行/降级/卸载清理动画句柄；同 id 流式更新不取消离场定时器与 rAF", () => {
  const live = read("client/src/components/会话流/LiveActivityStack.jsx");
  assert.match(live, /const rafRef = useRef\(null\);/);
  assert.match(live, /const latestCurrentRef = useRef\(current\);/);
  assert.match(live, /const clearAnimationHandles = \(\) => \{/);
  assert.match(live, /window\.clearTimeout\(timerRef\.current\)/);
  assert.match(live, /cancelAnimationFrame\(rafRef\.current\)/);
  assert.match(live, /\}, \[currentId, reducedMotion\]\);/, "换行动画 effect 不得依赖 current 对象引用");
  assert.doesNotMatch(live, /\}, \[currentId, current, reducedMotion\]\);/, "旧依赖会导致同 id 更新触发 cleanup 取消离场定时器");
  assert.doesNotMatch(live, /return clearAnimationHandles;/, "换行 effect 不应作为 cleanup 在每次依赖变化时清动画句柄");
  assert.match(live, /同 id 流式更新[\s\S]{0,400}prevItemRef\.current = current;/, "同 id 更新只刷新离场内容引用");
  assert.match(live, /\}, \[currentId, current\]\);/, "同 id 更新使用独立 effect");
  assert.match(live, /useEffect\(\(\) => \(\) => clearAnimationHandles\(\), \[\]\);/);
  assert.ok(fs.existsSync(path.join(ROOT, "scripts", "批次三LiveActivity行为测试.mjs")), "缺少真实渲染行为测试脚本");
});

await test("中断提示语义保留：孤儿卡仍带 cancelled 语义，已中断徽记/取消提示不删除", () => {
  const app = read("client/src/App.jsx");
  const chat = read("client/src/components/ChatPanel.jsx");
  const orphanStart = app.indexOf("function buildOrphanRunCards");
  const orphanBlock = app.slice(orphanStart, orphanStart + 3000);
  assert.match(orphanBlock, /runStatus: "cancelled"/, "孤儿运行卡仍标记取消语义");
  assert.match(chat, /className="msg-stopped-badge"/, "保留已中断/已停止徽记");
  assert.match(chat, /run-result-action cancelled/, "保留取消提示区");
  assert.match(chat, /本轮已中断，已保留生成到一半的内容/, "保留中断语义文案");
});

console.log("\n▶ F-I-5 同一产物去重 / 操作审批错误保留 / 指标与排版");
const { splitChangesAgainstArtifacts } = await import("../client/src/components/会话流/产物去重.js");
await test("产物去重纯函数：重合路径剔除、唯一改动保留、全部重合标记 allDuplicate", () => {
  const split = splitChangesAgainstArtifacts(
    [{ path: "报告/成果一.md" }, { path: "报告/成果二.xlsx" }, { path: "报告/附加说明.txt" }],
    [{ path: "报告\\成果一.md" }, { path: "报告/成果二.xlsx" }],
  );
  assert.equal(split.duplicateCount, 2);
  assert.equal(split.uniqueChanges.length, 1);
  assert.equal(split.uniqueChanges[0].path, "报告/附加说明.txt");
  assert.equal(split.allDuplicate, false);
  const all = splitChangesAgainstArtifacts([{ path: "报告/成果一.md" }], [{ path: "报告/成果一.md" }]);
  assert.equal(all.allDuplicate, true);
  assert.equal(all.uniqueChanges.length, 0);
});
await test("ChatPanel 接线：产物与改动双卡去重、ArtifactCard 承接 diff，操作/审批/错误提示保留", () => {
  const chat = read("client/src/components/ChatPanel.jsx");
  assert.match(chat, /import \{ splitChangesAgainstArtifacts \} from "\.\/会话流\/产物去重\.js";/);
  assert.match(chat, /const artifactChangeSplit = useMemo\(/);
  assert.match(chat, /onOpenChanges=\{artifactChangeSplit\.allDuplicate && onOpenRunChanges/);
  assert.match(chat, /changes=\{artifactChangeSplit\.uniqueChanges\}/);
  assert.match(chat, /duplicateCount=\{artifactChangeSplit\.duplicateCount\}/);
  assert.match(chat, /artifactChangeSplit\.uniqueChanges\.length > 0 && \(/);
  // 操作与错误提示仍在
  assert.match(chat, /onNotice=\{notifyError\}/);
  assert.match(chat, /<PendingActionModal\b/);
  assert.match(chat, /shouldShowGenerationError\(m, authoritativeFinalText\)/);
  const artifact = read("client/src/components/会话流/ArtifactCard.jsx");
  for (const key of ["onOpenChanges = null", "ac-changes-link", "查看 diff", "onClick={() => openExternally(item)}", "onClick={() => revealItem(item)}", "aria-haspopup=\"menu\"", "onContextMenu"]) {
    assert.ok(artifact.includes(key), `ArtifactCard 应保留操作/入口：${key}`);
  }
  const rc = read("client/src/components/会话流/RunChangesCard.jsx");
  assert.match(rc, /duplicateCount = 0/);
  assert.match(rc, /另有 \$\{duplicateCount\} 个已在产物中/);
});
await test("历史消息去重保留审批/交互/错误事实；最新轮 tl-metrics 与 ComposerStatusBar 不重复", () => {
  const chat = read("client/src/components/ChatPanel.jsx");
  assert.match(chat, /const preserveInteractive = Boolean\(/);
  assert.match(chat, /blocks\.some\(\(block\) => \["approval", "ask", "interaction", "error"\]\.includes\(String\(block\?\.type \|\| ""\)\)\)/);
  assert.match(chat, /assistantFingerprints\.has\(fingerprint\) && !preserveInteractive/);
  assert.match(chat, /errorText: compact\(message\?\.errorText\)/);
  assert.match(chat, /id: block\?\.id \|\| ""/);
  assert.match(chat, /decision: block\?\.decision \|\| ""/);
  assert.match(chat, /!\(composerStatusVisible && isLastAssistant\)/);
  assert.match(chat, /composerStatusVisible=\{!embedded\}/);
  const css = read("client/src/styles.css");
  assert.match(css, /\.chat-empty \.hint \{[^}]*text-wrap: pretty;/);
  assert.match(css, /\.context-ring-state-hint \{[^}]*text-wrap: pretty;/);
});

console.log(failed ? "\n批次三回归测试：存在失败" : "\n批次三回归测试：全部通过");
process.exitCode = failed ? 1 : 0;
