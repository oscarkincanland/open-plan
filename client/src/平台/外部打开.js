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

/**
 * 调服务端原生接口并归一化结果。
 * 2026-12-17：服务端优先。桌面壳的 systemOpenFile 对 open-plan 工作区会静默拒绝
 * （路径授权按 Proma 自己的工作区算），先走服务端才能保证“点了就打开”。
 */
async function postNative(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let payload = null;
  try { payload = await res.json(); } catch {}
  const ok = res.ok && payload?.ok !== false;
  return {
    ok,
    error: ok ? "" : (payload?.error || `HTTP ${res.status}`),
    code: payload?.code || "",
    status: res.status,
  };
}

/** 只有“请求没到业务层”才回退桌面宿主：网络失败、路由不存在（无 code 的 404）、5xx。 */
function shouldFallbackToHost(result) {
  if (!result || result.ok) return false;
  if (result.code) return false;
  return result.status === 0 || result.status === 404 || result.status >= 500;
}

/** 用系统默认应用打开某路径。 */
export async function 用系统打开(target, cwd = "") {
  let result;
  try {
    result = await postNative("/api/system/open", { path: target, cwd });
  } catch (error) {
    result = { ok: false, error: String(error?.message || error), code: "", status: 0 };
  }
  if (result.ok || !shouldFallbackToHost(result)) return result;
  const bridge = hostBridge();
  if (typeof bridge?.openPath !== "function") return result;
  const bridged = await bridge.openPath(target, { cwd });
  return bridged?.ok
    ? { ok: true, error: "" }
    : { ok: false, error: bridged?.error || result.error, code: result.code || "" };
}

/** 在文件管理器中定位某路径。 */
export async function 在文件夹中显示(target, cwd = "") {
  let result;
  try {
    result = await postNative("/api/system/reveal", { path: target, cwd });
  } catch (error) {
    result = { ok: false, error: String(error?.message || error), code: "", status: 0 };
  }
  if (result.ok || !shouldFallbackToHost(result)) return result;
  const bridge = hostBridge();
  if (typeof bridge?.showItemInFolder !== "function") return result;
  const bridged = await bridge.showItemInFolder(target, { cwd });
  return bridged?.ok
    ? { ok: true, error: "" }
    : { ok: false, error: bridged?.error || result.error, code: result.code || "" };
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
