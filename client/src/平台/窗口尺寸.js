/**
 * 桌面窗口内容尺寸预设（计划 2026-12-07-008）。
 *
 * 只处理「预设 → 尺寸」与宿主调用；可用性统一问 `平台能力.窗口尺寸`，
 * 不在业务层判断是不是 Electron/桌面。浏览器与 Proma 壳没有 `windowSize`
 * 命名空间时返回 null / unsupported，设置面板据此显示禁用态。
 *
 * 持久化在主进程 `userData/window-state.json`：桌面端每次启动服务端口随机，
 * 渲染进程 localStorage 按 origin 隔离，不能用来存窗口尺寸。
 */
import { 平台能力, 桌面窗口尺寸控制 } from "./宿主.js";

export const WINDOW_SIZE_PRESETS = Object.freeze([
  { id: "default", label: "默认", width: 1440, height: 920 },
  { id: "compact", label: "紧凑", width: 1280, height: 800 },
  { id: "standard", label: "标准", width: 1440, height: 900 },
  { id: "wide", label: "宽屏", width: 1680, height: 1050 },
  { id: "fullhd", label: "全高清", width: 1920, height: 1080 },
]);

const DEFAULT_PRESET = WINDOW_SIZE_PRESETS[0];

/** 未知/非法 preset 回退默认，避免历史脏值把窗口设成 0×0。 */
export function windowSizePreset(id) {
  return WINDOW_SIZE_PRESETS.find((item) => item.id === id) || DEFAULT_PRESET;
}

/** 精确匹配当前内容尺寸；没有匹配返回空串（界面显示“自定义 w×h”）。 */
export function matchWindowSizePreset(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h)) return "";
  return WINDOW_SIZE_PRESETS.find((item) => item.width === w && item.height === h)?.id || "";
}

/** 读取当前内容尺寸；宿主不可用时返回 null。 */
export async function readWindowSize() {
  if (!平台能力.窗口尺寸) return null;
  const control = 桌面窗口尺寸控制();
  if (!control) return null;
  try {
    const result = await control.get();
    if (!result?.ok) return null;
    const width = Number(result.width);
    const height = Number(result.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
    return { width, height };
  } catch {
    return null;
  }
}

/** 应用预设；返回主进程夹取后的实际内容尺寸。 */
export async function applyWindowSizePreset(id) {
  if (!平台能力.窗口尺寸) return { ok: false, error: "unsupported" };
  const control = 桌面窗口尺寸控制();
  if (!control) return { ok: false, error: "unsupported" };
  const preset = windowSizePreset(id);
  try {
    const result = await control.set(preset.width, preset.height);
    if (!result?.ok) return { ok: false, error: String(result?.error || "窗口尺寸设置失败") };
    return {
      ok: true,
      width: Number(result.width) || preset.width,
      height: Number(result.height) || preset.height,
    };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}
