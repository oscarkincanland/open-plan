/**
 * 文档预览内的「定位」几何工具（单一事实来源）。
 *
 * 为什么需要它：Word 预览默认「适应宽度」，会对滚动容器设置 CSS `zoom`
 * （A4 794px 塞进右侧栏，常见 70–85%）。此时
 *   - `getBoundingClientRect()` 返回**视觉像素**（已被 zoom 缩放）；
 *   - 滚动容器的 `scrollTop` 是**布局像素**（未被缩放）。
 * 两者相差 1/zoom 倍，直接拿视觉差值去改 scrollTop 会**系统性滚过头**
 * （zoom 0.7 → 多滚 ~43%），表现为「目录点了停不准、批注越靠后偏得越多」。
 *
 * 因此所有「把某个元素滚进视野」的动作都必须经过这里换算，禁止各处自己算。
 */

/** 读取元素实际生效的 CSS zoom（未设置/浏览器不支持时返回 1）。 */
export function readZoomFactor(el) {
  if (!el) return 1;
  let raw = 0;
  try { raw = parseFloat(getComputedStyle(el).zoom); } catch { raw = 0; }
  if (!Number.isFinite(raw) || raw <= 0) {
    // 老浏览器 getComputedStyle().zoom 可能返回 "normal" 或空串：回退读内联样式
    raw = parseFloat(el.style?.zoom);
  }
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

/**
 * 把容器内的元素滚到视野内。
 * @param {HTMLElement} container 滚动容器（有 overflow 的那个）
 * @param {HTMLElement} el 目标元素
 * @param {{offset?: number, center?: boolean, behavior?: ScrollBehavior}} [options]
 * @returns {boolean} 是否执行了滚动（容器不可滚动时返回 false）
 */
export function scrollToElementInContainer(container, el, options = {}) {
  if (!container || !el) return false;
  const { offset = 16, center = false, behavior = "auto" } = options;
  const zoomFactor = readZoomFactor(container);
  const rect = el.getBoundingClientRect();
  const base = container.getBoundingClientRect();

  if (center) {
    // 视觉中心距 → 布局像素
    const visualDelta = rect.top - base.top - (base.height - rect.height) / 2;
    const next = container.scrollTop + visualDelta / zoomFactor;
    container.scrollTo({ top: Math.max(0, next), behavior });
    return true;
  }

  if (container.scrollHeight <= container.clientHeight + 4) {
    // 容器本身不可滚动（例如外层页面滚动）：退化为原生 scrollIntoView
    el.scrollIntoView({ behavior, block: "center" });
    return true;
  }
  const layoutDelta = (rect.top - base.top) / zoomFactor;
  container.scrollTo({ top: Math.max(0, container.scrollTop + layoutDelta - offset), behavior });
  return true;
}

/* ------------------------------ 元素拾取定位符 ------------------------------ */
// 预览元素拾取（2026-12-11-001 阶段 A）：把「元素 → 可复述的定位符」做成纯函数，
// 输入必须是可序列化的普通对象，Node 测试可用伪 DOM 数据直接驱动（scripts/文档定位测试.mjs）。

/** 语义属性优先级：命中即用它定位，避免生成一长串 nth-of-type。 */
const SEMANTIC_ATTRS = ["data-screen-label", "data-testid", "data-oaw-ref", "name", "aria-label", "role"];
const SAFE_IDENTIFIER = /^[A-Za-z][\w-]*$/;

function quoteAttrValue(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * 自底向上的祖先链 → CSS 选择器路径。
 * @param {Array<{tag:string, id?:string, attrs?:Record<string,string>, index?:number, total?:number}>} chain 自底向上（自身在前）
 * @param {{maxDepth?:number}} [options] 最多取几层（默认 8）
 * @returns {string} 形如 `section[data-screen-label="07"] > div:nth-of-type(2)`；空链返回空串
 */
export function buildSelectorFromChain(chain = [], options = {}) {
  const maxDepth = Math.max(1, Number(options.maxDepth) || 8);
  const parts = [];
  for (const node of Array.isArray(chain) ? chain : []) {
    if (parts.length >= maxDepth) break;
    const tag = String(node?.tag || "").trim().toLowerCase();
    if (!tag) continue;
    const id = String(node?.id || "").trim();
    if (id) {
      // id 在文档内唯一，链到此为止；含特殊字符时退化成属性选择器，避免生成非法 CSS。
      parts.push(SAFE_IDENTIFIER.test(id) ? `#${id}` : `${tag}[id=${quoteAttrValue(id)}]`);
      break;
    }
    const attrs = node?.attrs && typeof node.attrs === "object" ? node.attrs : {};
    const hit = SEMANTIC_ATTRS.find((name) => String(attrs[name] || "").trim());
    if (hit) {
      parts.push(`${tag}[${hit}=${quoteAttrValue(attrs[hit])}]`);
      continue;
    }
    const total = Number(node?.total) || 1;
    const index = Number(node?.index) || 1;
    parts.push(total > 1 && index >= 1 ? `${tag}:nth-of-type(${index})` : tag);
  }
  return parts.reverse().join(" > ");
}

/**
 * 元素定位信息 → 插入输入框的文本块正文。
 * 不含 `[元素上下文]` 包裹（由 ChatPanel.insertContext 统一包裹），避免出现两层包裹。
 * @param {{fileName?:string, locator?:{selector?:string, tag?:string, text?:string, anchor?:{before?:string, after?:string, occurrence?:number}, outerHTML?:string}}} input
 * @returns {string} 没有任何有效定位信息时返回空串
 */
export function formatElementContext({ fileName = "", locator = {} } = {}) {
  const selector = String(locator?.selector || "").trim();
  const tag = String(locator?.tag || "").trim().toLowerCase();
  const text = String(locator?.text || "").replace(/\s+/g, " ").trim();
  const html = String(locator?.outerHTML || "").replace(/\s+/g, " ").trim();
  const anchor = locator?.anchor && typeof locator.anchor === "object" ? locator.anchor : null;
  if (!selector && !text && !html) return "";
  const lines = [];
  const name = String(fileName || "").trim();
  if (name) lines.push(`文件：${name}`);
  if (selector) lines.push(`选择器：${selector}`);
  if (tag) lines.push(`标签：<${tag}>`);
  if (text) lines.push(`文本：${text.slice(0, 120)}`);
  if (anchor && (anchor.before || anchor.after)) {
    const occurrence = Number.isFinite(Number(anchor.occurrence)) ? Number(anchor.occurrence) + 1 : 1;
    lines.push(`上下文：前「${String(anchor.before || "").slice(-30)}」后「${String(anchor.after || "").slice(0, 30)}」第 ${occurrence} 处`);
  }
  if (html) lines.push(`HTML：${html.slice(0, 400)}`);
  return lines.join("\n");
}

/**
 * 元素上下文 chip 的短标签（输入区 token 行用；完整定位信息走 title）。
 * @param {{fileName?:string, locator?:{selector?:string, tag?:string}}} input
 * @returns {string} 形如 `鹈鹕骑单车.html · path:nth-of-type(3)`；无 selector 时回退 `<tag>` 或文件名
 */
export function elementContextLabel({ fileName = "", locator = {} } = {}) {
  const name = String(fileName || "").trim();
  const selector = String(locator?.selector || "").trim();
  const tag = String(locator?.tag || "").trim().toLowerCase();
  const tail = selector ? selector.split(" > ").pop() : tag ? `<${tag}>` : "";
  const head = name || "元素";
  return tail ? `${head} · ${tail}` : head;
}
