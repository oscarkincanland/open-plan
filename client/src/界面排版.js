/**
 * 界面排版设置（ZCode 外观页对齐 P1，2026-12-13-001）。
 *
 * ZCode 的「界面字号」只改文字、不改图标与布局，因此这里只产出 CSS 变量与 data-*：
 *   --ui-font-scale   由各文字选择器用 calc(基准 * var(--ui-font-scale)) 消费
 *   --code-font-size  代码块 / 代码查看器字号
 *   data-font-smoothing  字体平滑开关
 * 设置值仍持久化在 `oaw_settings`（SettingsPanel 的 useSetting）。
 */
export const UI_FONT_SCALES = Object.freeze({ small: 0.92, medium: 1, large: 1.08 });
export const UI_FONT_OPTIONS = Object.freeze([
  { id: "small", label: "小" },
  { id: "medium", label: "标准" },
  { id: "large", label: "大" },
]);
export const CODE_FONT_OPTIONS = Object.freeze([12, 13, 14, 16, 18]);

function clampCodeSize(value) {
  const size = Number(value);
  if (!Number.isFinite(size)) return 13;
  return Math.min(24, Math.max(10, Math.round(size)));
}

/** 把排版设置写到 <html>（幂等；未知值回退默认）。 */
export function applyTypographySettings(settings = {}) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const ui = UI_FONT_SCALES[settings.uiFontSize] ? settings.uiFontSize : "medium";
  root.setAttribute("data-ui-font", ui);
  root.style.setProperty("--ui-font-scale", String(UI_FONT_SCALES[ui]));
  root.style.setProperty("--code-font-size", `${clampCodeSize(settings.codeFontSize)}px`);
  root.setAttribute("data-font-smoothing", settings.fontSmoothing === false ? "off" : "on");
}

/** 应用启动时从 localStorage 落定一次，保证不打开设置页也生效。 */
export function applyTypographyFromStorage() {
  try {
    applyTypographySettings(JSON.parse(localStorage.getItem("oaw_settings") || "{}"));
  } catch {
    applyTypographySettings({});
  }
}

/** 代码查看器初始字号：优先取设置里的代码字号。 */
export function readCodeFontSize() {
  try {
    return clampCodeSize(JSON.parse(localStorage.getItem("oaw_settings") || "{}").codeFontSize);
  } catch {
    return 13;
  }
}
