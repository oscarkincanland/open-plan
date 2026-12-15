/**
 * 设置界面中英双语（ZCode 常规页对齐 P2，计划 2026-12-13-001）。
 *
 * 范围刻意收窄：只覆盖设置窗口的导航、页名/页描述、外观页与通用页的标签与提示，
 * 不做全应用文案抽取。中文是源码里的回退值，`t(key, 中文)` 在英文缺失时仍显示中文。
 * 语言持久化在 localStorage `oaw_locale`；切换派发 window 事件，设置窗口即时重渲染。
 */
import { useEffect, useState } from "react";

export const LOCALES = Object.freeze([
  { id: "zh", label: "中文" },
  { id: "en", label: "English" },
]);

const LOCALE_KEY = "oaw_locale";
const LOCALE_EVENT = "oaw_locale_changed";

const EN = Object.freeze({
  "settings.title": "Settings",
  "settings.back": "Back",
  "settings.search": "Search settings",
  "settings.done": "Done",

  "nav.group.common": "Common",
  "nav.group.agent": "Agent",
  "nav.group.workspace": "Workspace",
  "nav.group.connect": "Connections",
  "nav.group.system": "System",
  "nav.general": "General",
  "nav.appearance": "Appearance & Interaction",
  "nav.providers": "Models & Reasoning",
  "nav.permission": "Conversation & Permissions",
  "nav.memory": "Memory & Context",
  "nav.project": "Projects & Workspace",
  "nav.archive": "Archive",
  "nav.network": "Network & Search",
  "nav.basemap": "Maps & Basemaps",
  "nav.office": "Office & Runtime",
  "nav.flags": "Feature Flags",
  "nav.advanced": "Diagnostics & Logs",
  "nav.about": "About & Updates",
  "nav.empty": "No matching settings page",

  "page.general.desc": "Interface language, interface mode, notifications and the default model.",
  "page.appearance.desc": "Theme, fonts, comment highlight and motion.",
  "page.providers.desc": "Providers, default model and reasoning settings.",
  "page.permission.desc": "Always-allow rules and tool boundaries.",
  "page.memory.desc": "Long-term memory, context files and records.",
  "page.project.desc": "Projects, workspace and runtime settings.",
  "page.archive.desc": "Search, restore and clean archived sessions.",
  "page.network.desc": "Proxy, model network and search backends.",
  "page.basemap.desc": "Tianditu / MapTiler / Geoapify basemap services.",
  "page.office.desc": "Python interpreter, mirrors and isolated installs.",
  "page.flags.desc": "Runtime flags hot reload and sources.",
  "page.advanced.desc": "Diagnostics, recent failures and reset.",
  "page.about.desc": "Version, kernel and license.",

  "section.languageMode": "Language & Mode",
  "row.language": "Interface language",
  "hint.language": "The settings UI supports Chinese and English and applies immediately; other pages follow in later batches.",
  "row.interfaceMode": "Interface mode",
  "opt.office": "Office",
  "opt.coding": "Coding",
  "hint.interfaceMode": "Office mode favors conclusions and deliverables; Coding mode expands fuller answer details. It syncs “Answer detail”, which can still be adjusted separately in Appearance.",

  "section.notifications": "Notifications",
  "row.taskNotify": "Task notifications",
  "hint.taskNotify": "When the window is in the background, a system notification is sent when a task completes or fails.",
  "row.notifySound": "Notification sound",
  "hint.notifySound": "Play a short tone when a task finishes while the window is in the background.",
  "notify.denied": "System notifications are blocked. Allow notifications for this app in system settings to receive alerts.",

  "section.defaultModel": "Default model",
  "row.defaultModel": "Default model for new sessions",
  "placeholder.selectModel": "Select a default model",
  "badge.currentDefault": "Current default (unavailable or deduplicated)",
  "badge.availableModels": "Available models",
  "badge.saving": "Saving…",
  "status.saveFailed": "Save failed",
  "status.saved": "Saved; applies to new sessions",
  "note.defaultModel": "Only affects new sessions; the current session can still switch in the composer. Unavailable models are excluded and duplicates removed by model ID.",

  "section.appearanceBrand": "Appearance & Brand",
  "row.theme": "Interface theme",
  "opt.dark": "Dark",
  "opt.light": "Light",
  "opt.system": "Follow system",
  "row.skin": "Workbench style",
  "hint.skin": "Workbench style only changes accent colors; light/dark is controlled by the theme above. Pick each once.",
  "row.msgFont": "Message font",
  "font.small": "Small",
  "font.medium": "Medium",
  "font.large": "Large",
  "row.uiFont": "Interface font size",
  "opt.standard": "Standard",
  "hint.uiFont": "Only changes UI text size; icons and layout stay the same. The message body uses the message font above.",
  "row.codeFont": "Code font size",
  "hint.codeFont": "Applies to code blocks, the code viewer and diffs; not affected by the interface font size.",
  "row.fontSmoothing": "Font smoothing",
  "note.fontSmoothing": "Uses grayscale smoothing so text may look thinner; the effect varies by display.",
  "row.commentHighlight": "Comment highlight",
  "row.pageSize": "Page size",
  "hint.pageSize": "Adjusts the desktop window content size (like a web resolution); automatically clamped when it does not fit the screen.",
  "hint.pageSizeDesktopOnly": "Page size only applies to the desktop shell; not supported in browser mode.",
  "label.reading": "Reading…",
  "label.desktopOnly": "Desktop only",
});

export function getLocale() {
  try {
    return localStorage.getItem(LOCALE_KEY) === "en" ? "en" : "zh";
  } catch {
    return "zh";
  }
}

function applyLocaleDocument(locale) {
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale === "en" ? "en" : "zh-CN";
  }
}

/** 切换语言：持久化 + 落定 <html lang> + 通知所有订阅者。 */
export function setLocale(locale) {
  const next = locale === "en" ? "en" : "zh";
  try {
    localStorage.setItem(LOCALE_KEY, next);
  } catch {}
  applyLocaleDocument(next);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(LOCALE_EVENT, { detail: next }));
  }
  return next;
}

/** 应用启动时落定 <html lang>（与界面排版启动落定同一模式）。 */
export function applyLocale() {
  applyLocaleDocument(getLocale());
}

/** 取文案：英文缺键时回退到源码中文，避免出现空标签。 */
export function t(key, zh) {
  if (getLocale() !== "en") return zh;
  return EN[key] ?? zh;
}

/** 组件内订阅语言变化；返回的 t 为普通函数，语言变化会触发所在组件重渲染。 */
export function useLocale() {
  const [locale, setLocaleState] = useState(getLocale);
  useEffect(() => {
    const sync = () => setLocaleState(getLocale());
    window.addEventListener(LOCALE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(LOCALE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return { locale, setLocale, t };
}
