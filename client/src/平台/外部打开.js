/**
 * 外部打开 / 文件管理器定位（平台适配层，ADR 0024）。
 *
 * 桌面：Electron shell（openPath / showItemInFolder）；
 * 浏览器：回退到服务端接口（/api/system/open、/api/system/reveal），行为与历史一致。
 *
 * 2026-11-11-011：本模块此前指向并不存在的 /api/native/*，且全仓无引用，属死代码；
 * 改为真实端点后由产物卡的「打开方式」按钮复用。
 * 2026-12-11-001 阶段 B：两条通道接受 cwd（历史会话的产物属于当时的工作区）。
 *
 * 注意：本文件属平台适配层，**不得 import 业务模块**（scripts/平台边界检查.mjs R5），
 * 因此「用指定应用打开 / 另存为」放在业务层的 `client/src/产物打开.js`（走 api.js 封装）。
 */

import { hostBridge } from "./宿主.js";

/** 用系统默认应用打开某路径。 */
export async function 用系统打开(target, cwd = "") {
  const bridge = hostBridge();
  if (typeof bridge?.openPath === "function") {
    const result = await bridge.openPath(target);
    return { ok: Boolean(result?.ok), error: result?.error || "" };
  }
  try {
    const res = await fetch("/api/system/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: target, cwd }),
    });
    let payload = null;
    try { payload = await res.json(); } catch {}
    return { ok: res.ok && payload?.ok !== false, error: res.ok ? "" : (payload?.error || `HTTP ${res.status}`) };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

/** 在文件管理器中定位某路径。 */
export async function 在文件夹中显示(target, cwd = "") {
  const bridge = hostBridge();
  if (typeof bridge?.showItemInFolder === "function") {
    const result = await bridge.showItemInFolder(target);
    return { ok: Boolean(result?.ok), error: "" };
  }
  try {
    const res = await fetch("/api/system/reveal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: target, cwd }),
    });
    let payload = null;
    try { payload = await res.json(); } catch {}
    return { ok: res.ok && payload?.ok !== false, error: res.ok ? "" : (payload?.error || `HTTP ${res.status}`) };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

/**
 * 用系统默认浏览器打开 http(s) 链接（内置浏览器「在默认浏览器中打开」）。
 *
 * 桌面宿主优先走 preload 的 openExternal；浏览器形态回退 window.open。
 * 只接受 http/https，其余协议直接拒绝，避免把 file:// 等交给系统。
 */
export async function 用外部浏览器打开(url) {
  const value = String(url || "").trim();
  if (!/^https?:\/\//i.test(value)) return { ok: false, error: "仅支持 http/https 链接" };
  const bridge = hostBridge();
  if (typeof bridge?.openExternal === "function") {
    const result = await bridge.openExternal(value);
    return { ok: Boolean(result?.ok), error: result?.error || "" };
  }
  try {
    const opened = typeof window !== "undefined" ? window.open(value, "_blank", "noopener,noreferrer") : null;
    return opened ? { ok: true, error: "" } : { ok: false, error: "浏览器拦截了新窗口" };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}
