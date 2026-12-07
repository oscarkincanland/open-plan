/**
 * 模型连接诊断（2026-12-01 设置页线框图）：DNS → 代理 → Base URL → 首个模型。
 *
 * 只做真实探测，不伪造时间线：
 * - DNS 用 node:dns/promises.lookup；
 * - 代理/Base URL 复用 Pi 网络适配器（与真实模型请求同一套 direct/system/manual 逻辑）；
 * - 首个模型由调用方注入 agentManager.probeModel，避免本模块依赖智能体内核。
 */

import dns from "node:dns/promises";
import { createPiNetworkAdapter } from "./Pi网络代理.mjs";

const PROXY_PROBE_URL = "https://www.gstatic.com/generate_204";

function step(id, label, ok, ms, detail) {
  return { id, label, ok: ok === true, ms: Math.max(0, Math.round(ms)), detail: String(detail || "").slice(0, 300) };
}

function hostnameOf(baseUrl) {
  try {
    return new URL(String(baseUrl || "")).hostname;
  } catch {
    return "";
  }
}

export async function diagnoseModelProvider({
  provider = "",
  baseUrl = "",
  model = "",
  network = {},
  probe = null,
  timeoutMs = 8000,
} = {}) {
  const startedAt = Date.now();
  const steps = [];
  const host = hostnameOf(baseUrl);
  const mode = ["direct", "system", "manual"].includes(String(network.mode || "")) ? network.mode : "direct";

  // 1) DNS
  if (host) {
    const start = Date.now();
    try {
      const looked = await dns.lookup(host);
      steps.push(step("dns", "DNS", true, Date.now() - start, looked.address || host));
    } catch (error) {
      steps.push(step("dns", "DNS", false, Date.now() - start, error?.code || error?.message || "解析失败"));
    }
  } else {
    steps.push(step("dns", "DNS", false, 0, "Base URL 为空或不是合法 URL"));
  }

  const adapter = createPiNetworkAdapter({
    mode,
    proxyUrl: network.proxyUrl || "",
    noProxy: network.noProxy || "",
    timeoutMs,
  });

  // 2) 代理链路：直连/系统代理也走同一适配器，确认“连出去”可用。
  {
    const start = Date.now();
    try {
      const response = await adapter.fetch(PROXY_PROBE_URL, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
      try { await response.body?.cancel?.(); } catch {}
      steps.push(step("proxy", "代理", true, Date.now() - start, `${mode === "manual" ? "手动代理" : mode === "system" ? "系统代理" : "系统直连"} · HTTP ${response.status}`));
    } catch (error) {
      steps.push(step("proxy", "代理", false, Date.now() - start, error?.code || error?.message || "连接失败"));
    }
  }

  // 3) Base URL：只要拿到 HTTP 响应就说明域名/TLS/代理链路可达（401/404 也算）。
  if (baseUrl) {
    const start = Date.now();
    try {
      const response = await adapter.fetch(baseUrl, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
      try { await response.body?.cancel?.(); } catch {}
      steps.push(step("baseUrl", "Base URL", response.status < 500, Date.now() - start, `HTTP ${response.status}`));
    } catch (error) {
      steps.push(step("baseUrl", "Base URL", false, Date.now() - start, error?.code || error?.message || "请求失败"));
    }
  } else {
    steps.push(step("baseUrl", "Base URL", false, 0, "供应商未配置 Base URL"));
  }

  // 4) 首个模型：真实最小请求，由调用方注入 probe。
  if (model) {
    const start = Date.now();
    if (typeof probe !== "function") {
      steps.push(step("model", "首个模型", false, 0, "当前环境未提供模型探测"));
    } else {
      try {
        const result = await probe(model, { timeoutMs: Math.max(timeoutMs, 12000) });
        const ok = result?.ok !== false;
        steps.push(step("model", "首个模型", ok, result?.latencyMs || Date.now() - start, ok ? "真实请求成功" : (result?.diagnostic?.message || result?.diagnostic?.category || "模型请求失败")));
      } catch (error) {
        steps.push(step("model", "首个模型", false, Date.now() - start, error?.message || "模型请求失败"));
      }
    }
  } else {
    steps.push(step("model", "首个模型", false, 0, "供应商没有启用模型"));
  }

  try { adapter.close(); } catch {}
  return {
    ok: steps.every((item) => item.ok),
    provider,
    host,
    mode,
    totalMs: Date.now() - startedAt,
    checkedAt: new Date().toISOString(),
    steps,
  };
}
