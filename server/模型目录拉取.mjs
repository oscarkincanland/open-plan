import { createPiNetworkAdapter } from "./Pi网络代理.mjs";
import { AGENT_DIR, loadNetworkSettings } from "./Pi配置管理.mjs";

/**
 * 从供应商接口拉取模型目录（OpenAI 兼容 GET /models）。
 *
 * 这里集中处理三件曾经让「从接口拉取远程模型」必失败的事：
 *
 *   1. 目录路径拼法：不同供应商把模型目录放在 /models 或 /v1/models，
 *      Anthropic 一类固定在 /v1/models。只拼一种必然有一半供应商 404，
 *      所以按协议排先后次序、两种拼法依次尝试。
 *   2. 凭据回落：前端在「地址已填、Key 用存档」的组合下会同时传 baseUrl 和 provider，
 *      后端必须能用 provider 去读已保存的 Key，否则永远提示缺少 API Key。
 *   3. 网络通道：请求必须走规聚自己的网络适配器，才能用上设置里配置的代理/直连模式；
 *      Node 原生 fetch 既不读 Windows 系统代理，也读不到规聚的网络设置，
 *      本机系统代理开着（127.0.0.1:7897）时直连必然失败。
 */

/** 模型目录候选路径：协议决定先后，末尾统一补全。 */
export function modelCatalogUrls(baseUrl, api = "") {
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!base) return [];
  if (/\/v\d+(beta\d*)?$/i.test(base)) return [`${base}/models`];
  const protocol = String(api || "").toLowerCase();
  if (protocol.includes("google-generative-ai")) {
    return [`${base}/v1beta/models`, `${base}/v1/models`, `${base}/models`];
  }
  if (/anthropic|mistral|bedrock|vertex/.test(protocol)) {
    return [`${base}/v1/models`, `${base}/models`];
  }
  return [`${base}/models`, `${base}/v1/models`];
}

/**
 * 拉取模型目录。
 *
 * @param {object} options
 * @param {string} options.baseUrl 接口地址（不含 /models）
 * @param {string[]} [options.urls] 显式候选地址；给出时不再按 baseUrl 拼接 /models
 * @param {string} [options.apiKey] API Key；为空且 requireKey 为真时抛错
 * @param {string} [options.api] 协议（anthropic-messages 等），只影响候选路径顺序
 * @param {boolean} [options.requireKey] 是否强制要求 Key（公开目录传 false）
 * @param {number} [options.timeoutMs] 单次请求超时
 * @returns {Promise<{response: Response, body: any, tried: string[], url: string}>}
 */
export async function fetchModelCatalog({ baseUrl, urls: explicitUrls, apiKey = "", api = "", requireKey = true, timeoutMs = 15000, fetchImpl = null } = {}) {
  const urls = Array.isArray(explicitUrls) && explicitUrls.length
    ? explicitUrls.map((item) => String(item || "").trim()).filter(Boolean)
    : modelCatalogUrls(baseUrl, api);
  if (!urls.length) throw new Error("接口地址必须以 http:// 或 https:// 开头");
  const key = String(apiKey || "").trim();
  if (requireKey && !key) throw new Error("缺少 API Key：请先保存凭据，或临时填写 Key");

  // 网络设置来自规聚自己的配置（设置面板里保存的代理/直连模式），不是系统代理。
  // fetchImpl 仅供测试注入（避免测试打桩 globalThis.fetch 时仍走 undici 适配器）；
  // 生产调用不传，保持走规则代理/直连适配器。
  const adapter = typeof fetchImpl === "function" ? null : createPiNetworkAdapter(loadNetworkSettings({ dir: AGENT_DIR }));
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : adapter.fetch;
  try {
    const tried = [];
    let response = null;
    for (const url of urls) {
      tried.push(url);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers = { Accept: "application/json", "Content-Type": "application/json" };
        if (key) headers.Authorization = `Bearer ${key}`;
        response = await doFetch(url, { headers, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      // 只有 404 说明路径拼法不对，换下一个候选继续；其余状态码直接交给调用方判断。
      if (response.status !== 404) break;
    }
    const body = await response.json().catch(() => null);
    return { response, body, tried, url: tried[tried.length - 1] || "" };
  } finally {
    adapter?.close?.();
  }
}

/** 从拉取结果里取出模型 ID 列表（OpenAI 兼容的 data[]，另兼容裸数组与 Anthropic 的 display_name）。 */
export function extractModelIds(body) {
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
  return [...new Set(list.map((item) => String(item?.id || "").trim()).filter(Boolean))];
}
