/**
 * 预览身份注入（纯函数，供 server/index.mjs 与测试共用）
 *
 * 背景：OfficeCLI 1.0.163 起在 docx/xlsx/pptx 的 HTML 预览里注入
 * `<meta http-equiv="Content-Security-Policy" content="... script-src 'nonce-<32hex>' 'strict-dynamic' ...">`。
 * 浏览器只执行带该 nonce 的脚本；如果身份消息脚本没有 nonce，会被 CSP 拒绝，
 * PptxViewer/DocViewer 收不到 ready/身份消息，状态停在“部分内容”。
 *
 * 规则（与上游 PreviewCsp.cs 对齐）：
 *   - 只取首个 CSP meta；
 *   - nonce 为 16 字节随机数的 32 位小写 hex；
 *   - 存在多条 CSP（文档自带）时返回 warning，由调用方记录，不静默假设。
 */

const CSP_META_GLOBAL = /<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/gi;
const SCRIPT_NONCE = /'nonce-([0-9a-f]{32})'/i;

/**
 * 从预览 HTML 提取 CSP nonce。
 * @returns {{ nonce: string, warning: string }}
 */
export function extractPreviewNonce(html) {
  const src = String(html || "");
  const metas = src.match(CSP_META_GLOBAL) || [];
  if (!metas.length) return { nonce: "", warning: "" };
  const nonces = metas.map((meta) => SCRIPT_NONCE.exec(meta)?.[1] || "");
  const first = nonces[0];
  if (!first) return { nonce: "", warning: "CSP meta 存在但未找到 32 位小写 hex nonce" };
  const distinct = new Set(nonces.filter(Boolean));
  if (distinct.size > 1) return { nonce: first, warning: `检测到 ${metas.length} 条 CSP 且 nonce 不一致，使用首条` };
  if (metas.length > 1) return { nonce: first, warning: `检测到 ${metas.length} 条 CSP，使用首条 nonce` };
  return { nonce: first, warning: "" };
}

/**
 * 在预览 HTML 的 </body> 前注入一条受控消息（同源父窗口可用，携带文件身份）。
 * 若页面带 CSP，注入脚本会带上同一 nonce；无 CSP 时行为与旧版一致。
 */
export function injectPreviewIdentityMessage(html, identity, type = "ready", detail = "") {
  const src = String(html || "");
  const payload = JSON.stringify({ __oawPreview: true, type, identity, message: detail ? String(detail).slice(0, 300) : "" });
  const { nonce } = extractPreviewNonce(src);
  const nonceAttr = nonce ? ` nonce="${nonce}"` : "";
  const script = `<script${nonceAttr}>(function(){try{var d=${payload};if(window.parent&&window.parent!==window){window.parent.postMessage(d,"*");}}catch(e){}})();<\/script>`;
  const idx = src.toLowerCase().lastIndexOf("</body>");
  if (idx >= 0) return src.slice(0, idx) + script + src.slice(idx);
  return src + script;
}
