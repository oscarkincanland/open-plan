/**
 * 产物打开方式（2026-12-11-001 阶段 B）。
 *
 * 为什么单独一个模块：`client/src/平台/外部打开.js` 属平台适配层，不得 import 业务模块
 * （scripts/平台边界检查.mjs R5），而这里需要复用 `client/src/api.js` 的请求封装
 * （架构边界棘轮：组件不得直接 fetch）。「系统默认应用 / 文件管理器」两条仍走平台层
 * （桌面宿主优先），这里只放「可用应用列表 / 指定应用打开 / 另存为」。
 */

import { listSystemOpeners, openWithApp, saveArtifactAs, fetchBlob } from "./api.js";

/** 可用应用只读列表；失败返回空数组（界面据此隐藏推荐组）。 */
export async function 读取可用应用() {
  try {
    const result = await listSystemOpeners();
    return Array.isArray(result?.apps) ? result.apps : [];
  } catch {
    return [];
  }
}

/** 用服务端检测白名单内的指定应用打开（appId 必须来自 读取可用应用）。 */
export async function 用指定应用打开(target, appId, cwd = "") {
  try {
    const result = await openWithApp(target, appId, cwd);
    return { ok: result?.ok !== false, error: "" };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

/**
 * 另存为：web 形态先走服务端系统对话框；桌面宿主（501 DIALOG_UNAVAILABLE）与失败时
 * 回退 showSaveFilePicker → <a download>。rawUrl 复用 /api/doc/<rel>/raw。
 */
export async function 另存为(target, { suggestedName = "", cwd = "", rawUrl = "" } = {}) {
  const name = String(suggestedName || "").trim() || String(target || "").split(/[\\/]/).pop() || "download";
  try {
    const result = await saveArtifactAs(target, name, cwd);
    if (result?.canceled) return { ok: false, canceled: true, error: "", via: "native-dialog" };
    return { ok: true, canceled: false, savedTo: result?.savedTo || "", via: "native-dialog" };
  } catch (error) {
    // 501 = 桌面宿主不弹服务端对话框（server/平台/系统对话框.mjs needsServerDialog）→ 走浏览器回退
    if (error?.status !== 501) {
      return { ok: false, canceled: false, error: String(error?.message || error), via: "native-dialog" };
    }
  }

  if (rawUrl && typeof window !== "undefined" && typeof window.showSaveFilePicker === "function") {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: name });
      await handle.write(await fetchBlob(rawUrl));
      return { ok: true, canceled: false, savedTo: handle.name || "", via: "save-picker" };
    } catch (error) {
      if (error?.name === "AbortError") return { ok: false, canceled: true, error: "", via: "save-picker" };
      // 继续走 <a download> 兜底
    }
  }

  if (!rawUrl) return { ok: false, canceled: false, error: "缺少下载地址，无法另存", via: "download" };
  try {
    const anchor = document.createElement("a");
    anchor.href = rawUrl;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return { ok: true, canceled: false, savedTo: "", via: "download" };
  } catch (error) {
    return { ok: false, canceled: false, error: String(error?.message || error), via: "download" };
  }
}
