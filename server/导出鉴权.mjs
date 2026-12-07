/**
 * 导出视图鉴权（2026-11-24，地图/画布导出 401 修复）
 *
 * 问题：启用 OAW_API_TOKEN 后，导出视图由独立浏览器 profile 打开，不带主界面 Cookie；
 * 页面内 /api/* 请求全部 401，MapLibre 等拉不到数据，就绪标志永不置位，最终 45s 超时。
 *
 * 方案：只在“真正要打开导出视图”的最后一刻，把 token 追加到本地回环 URL 上；
 * 服务端 index.mjs 的鉴权中间件会用 query token 种下 HttpOnly Cookie，页面后续请求即通过。
 *
 * 约束：
 *   - 只处理 http(s)、回环主机、pathname 为 `/` 且带 `export` 的 URL；
 *   - 已有 token 参数时不覆盖；
 *   - 不修改 buildCanvasExportUrl 等会返回给调用方/UI 的 viewUrl，避免 token 进入对话与日志。
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function isLoopbackExportUrl(raw = "") {
  try {
    const parsed = new URL(String(raw || ""));
    return /^https?:$/.test(parsed.protocol)
      && LOOPBACK_HOSTS.has(parsed.hostname)
      && parsed.pathname === "/"
      && Boolean(parsed.searchParams.get("export"));
  } catch {
    return false;
  }
}

/** 给本地导出视图 URL 追加 token；非导出视图/非回环/已有非空 token 时原样返回。 */
export function appendApiToken(url = "", token = process.env.OAW_API_TOKEN) {
  const value = String(url || "");
  const secret = String(token || "").trim();
  if (!value || !secret) return value;
  let parsed;
  try { parsed = new URL(value); } catch { return value; }
  if (!/^https?:$/.test(parsed.protocol) || !parsed.searchParams.get("export")) return value;
  // 回环但 pathname 不是 "/"：说明 baseUrl 带了路径，导出视图路由对不上，注入也大概率失败；显式告警便于定位。
  if (!LOOPBACK_HOSTS.has(parsed.hostname) || parsed.pathname !== "/") {
    if (LOOPBACK_HOSTS.has(parsed.hostname)) {
      console.warn(`[export-auth] 未注入 token：导出视图 pathname 不是 /（${redactApiToken(value, secret)}）`);
    }
    return value;
  }
  if (parsed.searchParams.get("token")) return value;
  parsed.searchParams.set("token", secret);
  return parsed.toString();
}

/** 日志/错误/状态文本脱敏：把 token 参数替换为 ***（兼容 URLSearchParams 的各种编码）。 */
export function redactApiToken(text = "", token = process.env.OAW_API_TOKEN) {
  const secret = String(token || "").trim();
  const value = String(text || "");
  if (!value) return value;
  let output = value;
  if (secret) {
    for (const form of new Set([secret, encodeURIComponent(secret), new URLSearchParams({ token: secret }).toString().slice("token=".length)])) {
      if (form) output = output.split(form).join("***");
    }
  }
  return output.replace(/([?&]token=)[^&#\s]*/gi, "$1***");
}
