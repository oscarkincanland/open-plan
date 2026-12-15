#!/usr/bin/env node
/**
 * 设置界面 P1/P2 行为回归（方案 2026-12-13-001 §8.3/§8.5）。
 *
 * 覆盖三块已实现但此前没有测试的设置能力，全部是行为断言（不靠"字符串存在"）：
 *   1. 界面排版（`client/src/界面排版.js`）：界面字号只写文字比例、代码字号夹取、字体平滑开关；
 *   2. 设置窗口中英双语（`client/src/i18n.js`）：默认中文、切换即时生效、缺键回退、双语边界；
 *   3. 任务通知（`client/src/任务通知.js`）：只在后台提醒、完成/失败文案、取消不提醒、声音与通知开关相互独立。
 *
 * 模块都在调用时读取全局（document / localStorage / window / Notification），因此这里装最小替身，
 * 不引入 jsdom，也不渲染 React（useLocale 的渲染行为由界面冒烟覆盖）。
 *
 * 用法：node scripts/设置界面排版与通知测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const 排版 = await load("client/src/界面排版.js");
const i18n = await load("client/src/i18n.js");
const 通知 = await load("client/src/任务通知.js");

let failed = 0;
const test = async (名, 函数) => {
  try { await 函数(); console.log(`  ✓ ${名}`); }
  catch (错误) { failed = 1; console.error(`  ✗ ${名}: ${错误.message}`); }
};

/** 装最小 DOM/全局替身；返回本次用例的观测点与还原函数。 */
function 装环境({ visibility = "hidden", permission = "granted", settings = null, 有音频 = true } = {}) {
  const store = new Map();
  if (settings) store.set("oaw_settings", JSON.stringify(settings));
  const 事件 = [];
  const 通知实例 = [];
  let 聚焦 = 0;
  let 音频创建数 = 0;

  const documentElement = {
    attrs: {},
    lang: "",
    setAttribute(key, value) { this.attrs[key] = String(value); },
    getAttribute(key) { return this.attrs[key]; },
    style: { props: {}, setProperty(key, value) { this.props[key] = String(value); } },
  };

  class 假通知 {
    static permission = permission;
    constructor(title, options) {
      this.title = title;
      this.options = options || {};
      this.closed = false;
      通知实例.push(this);
    }
    close() { this.closed = true; }
  }

  class 假音频 {
    constructor() { 音频创建数 += 1; this.state = "running"; this.currentTime = 0; this.destination = {}; }
    resume() { return Promise.resolve(); }
    createOscillator() { return { type: "sine", frequency: { value: 0 }, connect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    close() { return Promise.resolve(); }
  }

  const 备份 = {
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    window: globalThis.window,
    Notification: globalThis.Notification,
  };

  globalThis.document = { documentElement, visibilityState: visibility };
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
    clear: () => store.clear(),
  };
  globalThis.window = {
    dispatchEvent: (event) => { 事件.push(event); return true; },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: () => 0,
    focus() { 聚焦 += 1; },
    ...(有音频 ? { AudioContext: 假音频 } : {}),
  };
  globalThis.Notification = 假通知;

  return {
    documentElement,
    store,
    事件,
    通知实例,
    取聚焦次数: () => 聚焦,
    取音频创建数: () => 音频创建数,
    还原() {
      globalThis.document = 备份.document;
      globalThis.localStorage = 备份.localStorage;
      globalThis.window = 备份.window;
      globalThis.Notification = 备份.Notification;
    },
  };
}

console.log("\n▶ 界面排版（P1：界面字号 / 代码字号 / 字体平滑）");

await test("界面字号写入 data-ui-font 与 --ui-font-scale（只给文字用，图标与布局不受影响）", () => {
  const 环境 = 装环境();
  try {
    排版.applyTypographySettings({ uiFontSize: "small", codeFontSize: 13, fontSmoothing: true });
    assert.equal(环境.documentElement.attrs["data-ui-font"], "small");
    assert.equal(环境.documentElement.style.props["--ui-font-scale"], String(排版.UI_FONT_SCALES.small));
    assert.equal(环境.documentElement.style.props["--code-font-size"], "13px");
    assert.equal(环境.documentElement.attrs["data-font-smoothing"], "on");

    排版.applyTypographySettings({ uiFontSize: "large" });
    assert.equal(环境.documentElement.attrs["data-ui-font"], "large");
    assert.equal(环境.documentElement.style.props["--ui-font-scale"], String(排版.UI_FONT_SCALES.large));
  } finally { 环境.还原(); }
});

await test("未知界面字号回退「标准」，不写脏值", () => {
  const 环境 = 装环境();
  try {
    排版.applyTypographySettings({ uiFontSize: "xl" });
    assert.equal(环境.documentElement.attrs["data-ui-font"], "medium");
    assert.equal(环境.documentElement.style.props["--ui-font-scale"], "1");
  } finally { 环境.还原(); }
});

await test("代码字号夹取到 10–24px，非法值回退 13px", () => {
  const 环境 = 装环境();
  try {
    for (const [输入, 期望] of [[9, "10px"], [99, "24px"], ["abc", "13px"], [16, "16px"], [13.6, "14px"]]) {
      排版.applyTypographySettings({ codeFontSize: 输入 });
      assert.equal(环境.documentElement.style.props["--code-font-size"], 期望, `输入 ${输入}`);
    }
  } finally { 环境.还原(); }
});

await test("字体平滑关闭写 data-font-smoothing=off，缺省为 on", () => {
  const 环境 = 装环境();
  try {
    排版.applyTypographySettings({ fontSmoothing: false });
    assert.equal(环境.documentElement.attrs["data-font-smoothing"], "off");
    排版.applyTypographySettings({});
    assert.equal(环境.documentElement.attrs["data-font-smoothing"], "on");
  } finally { 环境.还原(); }
});

await test("启动落定与设置页共用同一实现（applyTypographyFromStorage 读 oaw_settings）", () => {
  const 环境 = 装环境({ settings: { uiFontSize: "large", codeFontSize: 18, fontSmoothing: false } });
  try {
    排版.applyTypographyFromStorage();
    assert.equal(环境.documentElement.attrs["data-ui-font"], "large");
    assert.equal(环境.documentElement.style.props["--code-font-size"], "18px");
    assert.equal(环境.documentElement.attrs["data-font-smoothing"], "off");
    assert.equal(排版.readCodeFontSize(), 18);
  } finally { 环境.还原(); }
});

await test("oaw_settings 缺失或损坏时回退默认（13px / 标准 / 平滑开）", () => {
  const 环境 = 装环境();
  try {
    assert.equal(排版.readCodeFontSize(), 13);
    环境.store.set("oaw_settings", "{ 不是 JSON");
    assert.equal(排版.readCodeFontSize(), 13);
    排版.applyTypographyFromStorage();
    assert.equal(环境.documentElement.attrs["data-ui-font"], "medium");
    assert.equal(环境.documentElement.style.props["--code-font-size"], "13px");
    assert.equal(环境.documentElement.attrs["data-font-smoothing"], "on");
  } finally { 环境.还原(); }
});

console.log("\n▶ 设置窗口中英双语（P2：界面语言）");

await test("默认中文：t 返回源码中文，<html lang> 为 zh-CN", () => {
  const 环境 = 装环境();
  try {
    assert.equal(i18n.getLocale(), "zh");
    assert.equal(i18n.t("row.language", "界面语言"), "界面语言");
    i18n.applyLocale();
    assert.equal(环境.documentElement.lang, "zh-CN");
  } finally { 环境.还原(); }
});

await test("切到英文：命中英文词条，切换即时生效并派发事件", () => {
  const 环境 = 装环境();
  try {
    assert.equal(i18n.setLocale("en"), "en");
    assert.equal(i18n.getLocale(), "en");
    assert.equal(环境.store.get("oaw_locale"), "en");
    assert.equal(环境.documentElement.lang, "en");
    assert.equal(环境.事件.length, 1, "必须派发一次语言变化事件，设置窗口才能重渲染");
    assert.equal(环境.事件[0].detail, "en");
    assert.equal(i18n.t("row.language", "界面语言"), "Interface language");
  } finally { 环境.还原(); }
});

await test("英文缺键回退源码中文，不出现空标签", () => {
  const 环境 = 装环境();
  try {
    i18n.setLocale("en");
    assert.equal(i18n.t("app.send", "发送"), "发送");
    assert.equal(i18n.t("row.language", "界面语言"), "Interface language");
  } finally { 环境.还原(); }
});

await test("非法语言值回退中文并落盘", () => {
  const 环境 = 装环境();
  try {
    assert.equal(i18n.setLocale("fr"), "zh");
    assert.equal(i18n.getLocale(), "zh");
    assert.equal(环境.store.get("oaw_locale"), "zh");
    assert.equal(环境.documentElement.lang, "zh-CN");
  } finally { 环境.还原(); }
});

await test("双语范围：设置窗口导航与外观/通用两页已覆盖，应用其余文案仍为中文", () => {
  const 环境 = 装环境();
  try {
    i18n.setLocale("en");
    const 期望 = [
      ["nav.general", "通用", "General"],
      ["nav.appearance", "外观与交互", "Appearance & Interaction"],
      ["page.general.desc", "界面语言、界面模式、通知与新会话默认模型。", "Interface language, interface mode, notifications and the default model."],
      ["section.languageMode", "语言与模式", "Language & Mode"],
      ["row.interfaceMode", "界面模式", "Interface mode"],
      ["section.notifications", "通知", "Notifications"],
      ["row.taskNotify", "任务通知", "Task notifications"],
      ["row.notifySound", "通知声音", "Notification sound"],
      ["row.theme", "界面主题", "Interface theme"],
      ["opt.system", "跟随系统", "Follow system"],
      ["row.uiFont", "界面字号", "Interface font size"],
      ["row.codeFont", "代码字号", "Code font size"],
      ["row.fontSmoothing", "字体平滑", "Font smoothing"],
    ];
    for (const [键, 中文, 英文] of 期望) {
      assert.equal(i18n.t(键, 中文), 英文, `设置窗口键 ${键} 应有英文`);
    }
    // 边界：设置窗口以外的页面文案不在本批范围，必须回退中文（不能出现半英半中的空标签）
    assert.equal(i18n.t("composer.placeholder", "输入消息…"), "输入消息…");
  } finally { 环境.还原(); }
});

console.log("\n▶ 任务通知（P2：任务通知 / 通知声音）");

await test("窗口可见时不提醒（不弹通知、不出声）", () => {
  const 环境 = 装环境({ visibility: "visible", settings: { taskNotifications: true, notificationSound: true } });
  try {
    通知.notifyRunFinished({ status: "completed", runId: "run_1" });
    assert.equal(环境.通知实例.length, 0);
    assert.equal(环境.取音频创建数(), 0);
  } finally { 环境.还原(); }
});

await test("后台 + 任务完成 → 弹「任务完成」，silent 且 tag 带 runId", () => {
  const 环境 = 装环境({ settings: { taskNotifications: true, notificationSound: false } });
  try {
    通知.notifyRunFinished({ status: "completed", runId: "run_42" });
    assert.equal(环境.通知实例.length, 1);
    const 实例 = 环境.通知实例[0];
    assert.equal(实例.title, "规聚 · 任务完成");
    assert.equal(实例.options.silent, true, "系统提示音由通知声音开关单独控制，避免叠加");
    assert.equal(实例.options.tag, "oaw-run-run_42");
    assert.equal(环境.取音频创建数(), 0, "声音开关关闭时不得出声");
  } finally { 环境.还原(); }
});

await test("后台 + 失败/未知状态 → 弹「任务未完成」", () => {
  const 环境 = 装环境({ settings: {} });
  try {
    通知.notifyRunFinished({ status: "failed", runId: "run_1" });
    通知.notifyRunFinished({ status: "error" });
    assert.equal(环境.通知实例.length, 2);
    assert.equal(环境.通知实例[0].title, "规聚 · 任务未完成");
    assert.equal(环境.通知实例[1].title, "规聚 · 任务未完成");
    assert.equal(环境.通知实例[1].options.tag, "oaw-run-latest");
  } finally { 环境.还原(); }
});

await test("取消/中止不提醒", () => {
  const 环境 = 装环境({ settings: { taskNotifications: true, notificationSound: true } });
  try {
    通知.notifyRunFinished({ status: "cancelled" });
    通知.notifyRunFinished({ status: "aborted" });
    assert.equal(环境.通知实例.length, 0);
    assert.equal(环境.取音频创建数(), 0);
  } finally { 环境.还原(); }
});

await test("任务通知关闭 → 不弹通知；声音开关独立（仍出声）", () => {
  const 环境 = 装环境({ settings: { taskNotifications: false, notificationSound: true } });
  try {
    通知.notifyRunFinished({ status: "completed" });
    assert.equal(环境.通知实例.length, 0);
    assert.equal(环境.取音频创建数(), 1, "声音独立于通知开关");
  } finally { 环境.还原(); }
});

await test("未获系统通知授权 → 不弹通知，声音仍按开关", () => {
  const 环境 = 装环境({ permission: "default", settings: { taskNotifications: true, notificationSound: true } });
  try {
    通知.notifyRunFinished({ status: "completed" });
    assert.equal(环境.通知实例.length, 0);
    assert.equal(环境.取音频创建数(), 1);
  } finally { 环境.还原(); }
});

await test("点击通知 → 聚焦窗口并关闭通知", () => {
  const 环境 = 装环境({ settings: { taskNotifications: true } });
  try {
    通知.notifyRunFinished({ status: "completed", runId: "run_7" });
    const 实例 = 环境.通知实例[0];
    assert.equal(typeof 实例.onclick, "function");
    实例.onclick();
    assert.equal(环境.取聚焦次数(), 1);
    assert.equal(实例.closed, true);
  } finally { 环境.还原(); }
});

console.log("\n▶ 接线（辅助断言，行为由上面用例覆盖）");

await test("App 启动落定排版与语言，并在每轮结束时走任务通知", () => {
  const app = read("client/src/App.jsx");
  assert.match(app, /import \{ applyTypographyFromStorage \} from "\.\/界面排版\.js"/);
  assert.match(app, /import \{ applyLocale \} from "\.\/i18n\.js"/);
  assert.match(app, /import \{ notifyRunFinished \} from "\.\/任务通知\.js"/);
  assert.match(app, /applyTypographyFromStorage\(\)/);
  assert.match(app, /applyLocale\(\)/);
  assert.match(app, /notifyRunFinished\(result\)/);
});

await test("设置页：界面模式切换同步「回答详细程度」，不另造第二套展示开关", () => {
  const panel = read("client/src/components/SettingsPanel.jsx");
  assert.match(panel, /const INTERFACE_MODES = \[[\s\S]*?answerDetail: "brief"[\s\S]*?answerDetail: "detailed"/);
  assert.match(panel, /setInterfaceMode\(id\);[\s\S]*?setAppearance\(\{ answerDetail: mode\.answerDetail \}\)/);
});

if (failed) {
  console.error("\n设置界面排版与通知回归：存在失败");
  process.exit(1);
}
console.log("\n设置界面排版与通知回归：全部通过");
