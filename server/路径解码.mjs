/**
 * 路径参数解码（2026-12-10，审计 B0-4）。
 *
 * Express 5 已对路由参数（req.params）解码一次。若业务代码再 decodeURIComponent，
 * 文件名里合法的 "%"（如「增长100%报告.docx」）会抛 URIError，路由直接 500。
 * 这里把「路由参数原样使用」与「原始编码串容错解码」分成两个显式入口，避免二次解码。
 */

/** 路由参数：Express 已解码，原样字符串化，不再解码。 */
export function routeParam(value) {
  return String(value ?? "");
}

/** 原始百分号编码串（req.path / cookie 等）：仅在含合法 %XX 时尝试一次，失败保留原文。 */
export function safeDecode(value) {
  const raw = String(value ?? "");
  if (!raw || !/%[0-9A-Fa-f]{2}/.test(raw)) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
