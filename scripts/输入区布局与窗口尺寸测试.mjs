#!/usr/bin/env node
/**
 * 输入区布局与窗口尺寸契约（计划 2026-12-07-008）。
 *
 * 覆盖：
 *   1. 输入卡与消息列统一 900px 上限（calc(100% - 16px) 兜底），textarea 54px，目标+预览合并一行；
 *   2. 忙碌投递控件在工具条、token 行不再因 busy 占整行；
 *   3. QueueDock 默认折叠一行、1 条不展开、清空后复位；
 *   4. 窗口尺寸独立 windowSize 命名空间 + 主进程 userData 持久化；
 *   5. 真实浏览器几何：输入卡高度、左右内缩、无附件时 token 行不存在。
 *
 * 用法: node scripts/输入区布局与窗口尺寸测试.mjs [baseUrl]
 * 退出码: 0 = 通过, 1 = 断言失败, 2 = 服务不可达/浏览器不可用
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.argv[2] || process.env.OAW_SMOKE_BASE || "http://127.0.0.1:3002";
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
let failed = 0;
function ok(msg) { console.log(`  ✓ ${msg}`); }
function bad(msg) { console.error(`  ✗ ${msg}`); failed = 1; }
function test(name, fn) {
  try { fn(); ok(name); } catch (error) { bad(`${name}: ${error?.message || error}`); }
}

function loadChromium() {
  const candidates = [
    path.join(ROOT, "node_modules"),
    path.join(ROOT, "client", "node_modules"),
    path.join(ROOT, "..", "pi-web", "node_modules"),
    path.join(process.env.APPDATA || "", "npm", "node_modules"),
  ];
  for (const dir of candidates) {
    try {
      const require = createRequire(path.join(dir, "noop.js"));
      return require("playwright").chromium;
    } catch {}
  }
  return null;
}

const chat = read("client/src/components/ChatPanel.jsx");
const tokenBar = read("client/src/components/输入区/ComposerTokenBar.jsx");
const queueDock = read("client/src/components/QueueDock.jsx");
const styles = read("client/src/styles.css");
const host = read("client/src/平台/宿主.js");
const windowSize = read("client/src/平台/窗口尺寸.js");
const settings = read("client/src/components/SettingsPanel.jsx");
const sessionSidebar = read("client/src/components/SessionSidebar.jsx");
const modeSwitch = read("client/src/components/对话模式切换.jsx");
const voiceButton = read("client/src/components/输入区/语音输入按钮.jsx");
const preload = read("desktop/src/preload.cjs");
const main = read("desktop/src/main.cjs");

console.log("输入区布局与窗口尺寸契约");

console.log("\n▶ 输入区结构");
test("投递控件在工具条内、发送按钮之前；token 行不再接 busy", () => {
  const toolbarAt = chat.indexOf('<div className="chat-toolbar">');
  const busyAt = chat.indexOf("<BusyDeliveryControl");
  const sendAt = chat.indexOf('<div className="input-send">');
  assert.ok(toolbarAt > 0, "缺少工具条");
  assert.ok(busyAt > toolbarAt, "BusyDeliveryControl 应在工具条内");
  assert.ok(sendAt > busyAt, "投递控件应位于发送/停止之前");
  assert.doesNotMatch(chat, /<ComposerTokenBar[\s\S]{0,200}busy=/, "ComposerTokenBar 不应再接 busy");
  assert.match(tokenBar, /if \(!tokens\.length\) return null;/, "token 行应在无 token 时不渲染");
  assert.doesNotMatch(tokenBar, /\{busy \? <BusyDeliveryControl/, "token 行仍在渲染投递控件");
});

test("textarea 下限 54 同时写在 CSS 与 JS；目标/预览合并 meta", () => {
  assert.match(chat, /Math\.max\(54, textarea\.scrollHeight\)/, "JS 自动增高下限未同步 54");
  assert.match(styles, /\.center-chat-slot:not\(\.map-mode\) \.chat-input textarea \{[\s\S]{0,100}?min-height: 54px;[\s\S]{0,40}?height: 54px;/, "CSS textarea 未降到 54px");
  assert.match(chat, /data-composer-meta="true"/, "目标范围没有合并 meta 标记");
  assert.match(chat, /showPreviewChip/, "预览 chip 未并入 meta 行");
  assert.match(chat, /busyDeliveryMeta\(busyInputMode\)/, "发送按钮文案未复用 BUSY_DELIVERY_MODES");
});

test("输入卡上限规则：与消息列同宽 900px、10px 底距、无 translateX", () => {
  assert.match(styles, /--msg-content-max: min\(100%, 900px\);/, "消息列上限未改为 900px");
  assert.match(styles, /\.center-chat-slot:not\(\.map-mode\) \.chat-compose \{[\s\S]{0,180}?width: min\(var\(--msg-content-max\), calc\(100% - 16px\)\);[\s\S]{0,80}?margin: 0 auto 10px;[\s\S]{0,40}?transform: none;/, "缺少输入卡上限 compose 规则");
  assert.match(styles, /\.center-chat-slot:not\(\.map-mode\) \.chat-compose > \.task-orb \{[\s\S]{0,80}?left: calc\(50% - 4px\);/, "task-orb 未补偿 4px");
  assert.match(styles, /\.center-chat-slot:not\(\.map-mode\) \.chat-goal-bar,[\s\S]{0,160}?\.chat-queue-dock \{[\s\S]{0,140}?width: min\(var\(--msg-content-max\), calc\(100% - 16px\)\);/, "GoalBar/QueueDock 未与输入卡同宽");
});

console.log("\n▶ 队列坞");
test("默认折叠、1 条不展开、清空复位", () => {
  assert.match(queueDock, /useState\(true\)/, "默认应为折叠");
  assert.match(queueDock, /const expanded = !collapsed \|\| Boolean\(editingId\)/, "展开公式未去掉 items.length<=1");
  assert.doesNotMatch(queueDock, /items\.length <= 1/, "仍按单条强制展开");
  assert.match(queueDock, /setCollapsed\(true\)/, "清空后未复位折叠");
  assert.match(queueDock, /chat-queue-peek/, "折叠头缺少首条预览");
});

test("折叠态样式与投递菜单窄容器规则存在", () => {
  assert.match(styles, /\.chat-queue-dock \{[\s\S]{0,120}?border: 0;/, "折叠态应去边框");
  assert.match(styles, /\.chat-queue-dock\.open \{[\s\S]{0,160}?border: 1px solid var\(--border\);/, "展开态应有边框");
  assert.match(styles, /\.chat-toolbar \.busy-delivery-trigger \{[\s\S]{0,120}?height: 28px;/, "投递 chip 未对齐 28px");
  assert.match(styles, /@container \(max-width: 360px\)[\s\S]{0,160}\.busy-delivery-menu \{ width: 180px; \}/, "窄容器菜单未缩窄");
  assert.doesNotMatch(styles, /\.composer-token-bar \.busy-delivery \{ display: none; \}/, "旧的极矮窗口隐藏规则仍存在");
});

console.log("\n▶ 模式切换与语音输入");
test("模式切换在侧栏品牌行下方（完整文字），输入栏不再重复；侧栏收起顶栏兜底", () => {
  assert.match(sessionSidebar, /<div className="sidebar-mode-row">/, "侧栏品牌行下方缺少模式切换行");
  assert.match(sessionSidebar, /<对话模式切换/, "侧栏缺少模式切换组件");
  assert.match(sessionSidebar, /className="sidebar-mode-switch"/, "侧栏模式切换缺少样式锚点");
  const modeBlock = sessionSidebar.slice(sessionSidebar.indexOf("<对话模式切换"), sessionSidebar.indexOf("<对话模式切换") + 220);
  assert.doesNotMatch(modeBlock, /\bcompact\b/, "侧栏模式切换不应再使用 compact（用户要求显示 Chat/Work/Review）");
  assert.doesNotMatch(chat, /conversation-mode-switch composer-mode-switch/, "输入栏仍保留模式切换");
  assert.match(chat, /侧栏品牌行（侧栏收起时顶栏兜底）/, "输入栏缺少迁移注释");
  assert.match(modeSwitch, /CONVERSATION_MODES/, "模式切换组件未复用统一模式表");
  assert.match(modeSwitch, /is-compact/, "模式切换缺少 compact 形态（顶栏兜底可用）");
  const app = read("client/src/App.jsx");
  assert.match(app, /className="topbar-mode-switch"/, "侧栏收起时顶栏缺少兜底");
  assert.match(app, /changeConversationMode/, "缺少统一模式切换入口");
});

test("语音输入：Web Speech API、追加草稿、无内核时明确报错", () => {
  assert.match(chat, /语音输入按钮/, "输入栏未接入语音按钮");
  assert.match(chat, /onTranscript=\{\(text\) =>/, "语音结果未接入草稿");
  assert.match(voiceButton, /SpeechRecognition \|\| window\.webkitSpeechRecognition/, "缺少语音识别能力探测");
  assert.match(voiceButton, /onTranscript\?\.\(text\)/, "未把最终识别文本交给输入框");
  assert.match(voiceButton, /当前环境不支持语音识别/, "无内核时缺少明确提示");
  assert.match(voiceButton, /recognition\.lang = lang/, "未设置识别语言");
  assert.match(voiceButton, /interimResults = true/, "未启用中间结果（用于实时反馈）");
  assert.match(voiceButton, /voiceRecognitionStatus/, "语音按钮未优先查询本地识别");
  assert.match(voiceButton, /voiceTranscribe/, "语音按钮未调用本地识别");
  assert.match(voiceButton, /aria-pressed=\{phase === "listening"\}/, "语音按钮缺少按下状态");
});

console.log("\n▶ 页面尺寸桥");
test("宿主能力独立、浏览器可降级", () => {
  assert.match(host, /export function 桌面窗口尺寸控制\(\)/, "缺少 桌面窗口尺寸控制");
  assert.match(host, /hostBridge\(\)\?\.windowSize/, "尺寸控制未读取 windowSize");
  assert.match(host, /get 窗口尺寸\(\) \{ return typeof 桌面窗口尺寸控制\(\)\?\.set === "function"; \}/, "平台能力未登记窗口尺寸");
  assert.match(windowSize, /WINDOW_SIZE_PRESETS/, "缺少尺寸预设");
  assert.match(windowSize, /applyWindowSizePreset/, "缺少 applyWindowSizePreset");
  assert.match(windowSize, /matchWindowSizePreset/, "缺少 matchWindowSizePreset");
  assert.match(windowSize, /return WINDOW_SIZE_PRESETS\.find\(\(item\) => item\.id === id\) \|\| DEFAULT_PRESET/, "非法 preset 未回退默认");
  assert.match(settings, /WINDOW_SIZE_PRESETS/, "设置面板未渲染预设");
  assert.match(settings, /disabled=\{!windowSizeAvailable \|\| windowSizeSaving\}/, "无能力宿主未禁用");
});

test("preload 独立命名空间；主进程 useContentSize + userData 持久化", () => {
  assert.match(preload, /windowSize:\s*\{/, "preload 缺少 windowSize");
  assert.match(preload, /window:getContentSize/, "preload 缺少 get");
  assert.match(preload, /window:setContentSize/, "preload 缺少 set");
  assert.match(main, /useContentSize: true/, "BrowserWindow 未使用内容尺寸");
  assert.match(main, /window-state\.json/, "缺少窗口状态文件");
  assert.match(main, /readWindowState\(\)/, "启动未读取窗口状态");
  assert.match(main, /writeWindowState\(/, "设置后未写入窗口状态");
  assert.match(main, /ipcMain\.handle\("window:getContentSize"/, "缺少 get handler");
  assert.match(main, /ipcMain\.handle\("window:setContentSize"/, "缺少 set handler");
  assert.match(main, /const \{ app, BrowserWindow, shell, dialog, ipcMain, screen \} = require\("electron"\)/, "main 未引入 screen");
  assert.match(main, /win\.isMaximized\(\)[\s\S]{0,260}?once\("unmaximize"/, "最大化时序不对：应先判 isMaximized 再注册事件");
});

console.log("\n▶ 真实浏览器几何");
async function browserGeometry() {
  const chromium = loadChromium();
  if (!chromium) throw Object.assign(new Error("未找到 playwright"), { code: 2 });
  let payload = null;
  try {
    payload = await fetch(`${BASE}/api/sessions`).then((r) => r.json());
  } catch {
    throw Object.assign(new Error(`服务不可达：${BASE}`), { code: 2 });
  }
  const list = Array.isArray(payload?.sessions) ? payload.sessions : [];
  const target = list.find((s) => s.id && s.cwd) || list.find((s) => s.id) || null;
  let browser = null;
  for (const opts of [{ channel: "msedge" }, { channel: "chrome" }, {}]) {
    try { browser = await chromium.launch({ headless: true, ...opts }); break; } catch {}
  }
  if (!browser) throw Object.assign(new Error("无可用 Chromium（msedge/chrome）"), { code: 2 });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(`${BASE}/?session=${encodeURIComponent(target?.id || "")}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".center-chat-slot .chat-input", { timeout: 15000 });
    await page.waitForTimeout(800);
    const data = await page.evaluate(() => {
      const rect = (el) => el ? el.getBoundingClientRect() : null;
      const input = document.querySelector(".center-chat-slot .chat-input");
      const chat = document.querySelector(".center-chat-slot > .chat");
      const textarea = document.querySelector(".center-chat-slot .chat-input textarea");
      const inputRect = rect(input);
      const chatRect = rect(chat);
      return {
        inputHeight: inputRect ? Math.round(inputRect.height) : 0,
        inputWidth: inputRect ? Math.round(inputRect.width) : 0,
        textareaHeight: textarea ? Math.round(rect(textarea).height) : 0,
        leftGap: inputRect && chatRect ? Math.round(inputRect.left - chatRect.left) : -1,
        rightGap: inputRect && chatRect ? Math.round(chatRect.right - inputRect.right) : -1,
        tokenBar: Boolean(document.querySelector(".composer-token-bar")),
        metaRow: Boolean(document.querySelector('.chat-target-bar[data-composer-meta="true"]')),
        workspaceChip: Boolean(document.querySelector(".chat-target-chip.scope")),
        queueDock: Boolean(document.querySelector(".chat-queue-dock")),
        busyControl: Boolean(document.querySelector(".chat-toolbar .busy-delivery")),
        sidebarModeSwitch: Boolean(document.querySelector(".sidebar-mode-row .sidebar-mode-switch")),
        modeLabels: [...document.querySelectorAll(".sidebar-mode-row .conversation-mode-option span")].map((el) => el.textContent.trim()),
        voiceButton: Boolean(document.querySelector('[data-ui-id="voice-input"]')),
      };
    });
    assert.ok(data.inputHeight > 0, "未找到输入卡");
    assert.ok(data.inputHeight <= 135, `输入卡高度 ${data.inputHeight}px > 135px`);
    assert.ok(data.inputWidth >= 850 && data.inputWidth <= 900, `输入卡宽度 ${data.inputWidth}px 不在 850–900px 上限内`);
    assert.equal(data.textareaHeight, 54, `textarea 高度 ${data.textareaHeight}px ≠ 54px`);
    assert.ok(data.leftGap >= 24, `输入卡左侧留白 ${data.leftGap}px 太小（上限生效后应留空间）`);
    assert.ok(data.rightGap >= 24, `输入卡右侧留白 ${data.rightGap}px 太小（上限生效后应留空间）`);
    assert.ok(Math.abs(data.leftGap - data.rightGap) <= 2, `输入卡未居中：左 ${data.leftGap}px / 右 ${data.rightGap}px`);
    assert.equal(data.tokenBar, false, "空闲无附件时 token 行仍占位");
    assert.equal(data.metaRow, data.workspaceChip, "有工作区 chip 时必须落在 data-composer-meta 行内");
    assert.equal(data.busyControl, false, "空闲时工具条仍显示投递控件");
    assert.equal(data.sidebarModeSwitch, true, "侧栏品牌行下方未渲染模式切换");
    assert.deepEqual(data.modeLabels, ["Chat", "Work", "Review"], "模式切换必须显示 Chat/Work/Review 完整文字");
    assert.equal(data.voiceButton, true, "输入栏未渲染语音输入按钮");
    ok(`浏览器几何：${data.inputWidth}×${data.inputHeight}px，左右留白 ${data.leftGap}/${data.rightGap}px，textarea ${data.textareaHeight}px`);

    // 浏览器形态：页面尺寸行可见但禁用（不能假装可调窗口）。
    await page.locator('[data-ui-id="nav-settings"]').click({ timeout: 8000 });
    await page.waitForSelector('[data-ui-id="settings-window"]', { timeout: 8000 });
    await page.locator('[data-ui-id="settings-nav-appearance"]').click({ timeout: 8000 });
    await page.waitForSelector("#settings-appearance", { timeout: 8000 });
    const pageSize = await page.evaluate(() => {
      const section = document.querySelector("#settings-appearance");
      const row = [...(section?.querySelectorAll(".sp-row") || [])].find((item) => item.textContent.includes("页面尺寸"));
      return {
        found: Boolean(row),
        disabled: row ? [...row.querySelectorAll("button")].every((button) => button.disabled) : false,
        value: row?.querySelector(".sp-val")?.textContent?.trim() || "",
      };
    });
    assert.equal(pageSize.found, true, "设置面板缺少页面尺寸行");
    assert.equal(pageSize.disabled, true, "浏览器形态页面尺寸按钮应禁用");
    assert.match(pageSize.value, /仅桌面端/, "浏览器形态应提示仅桌面端");
    ok("浏览器形态：页面尺寸行存在且禁用（仅桌面端）");

    // 运行中：无附件也不应出现整行 token；投递控件应在工具条内且 28px。
    await page.evaluate(() => {
      window.__oawChatEvents?.handle?.({ type: "agent_retry", data: { attempt: 1, maxAttempts: 2, category: "network" } });
    });
    await page.waitForTimeout(350);
    const busy = await page.evaluate(() => {
      const trigger = document.querySelector(".chat-toolbar .busy-delivery-trigger");
      return {
        tokenBar: Boolean(document.querySelector(".composer-token-bar")),
        trigger: Boolean(trigger),
        height: trigger ? Math.round(trigger.getBoundingClientRect().height) : 0,
      };
    });
    assert.equal(busy.tokenBar, false, "运行中无附件时仍出现整行 token 控件");
    assert.equal(busy.trigger, true, "运行中工具条未出现投递控件");
    assert.equal(busy.height, 28, `投递控件高度 ${busy.height}px ≠ 28px`);
    ok("运行中投递控件在工具条内（28px），无附件不占 token 行");
  } finally {
    await browser.close().catch(() => {});
  }
}

try {
  await browserGeometry();
} catch (error) {
  if (Number(error?.code) === 2) {
    console.error(`\n⚠ 浏览器几何跳过：${error.message}`);
    process.exitCode = 2;
  } else {
    bad(`浏览器几何：${error?.message || error}`);
  }
}

if (failed) {
  console.error("\n✗ 输入区布局与窗口尺寸契约存在失败");
  process.exitCode = 1;
} else if (!process.exitCode) {
  console.log("\n✓ 输入区布局与窗口尺寸契约全部通过");
}
