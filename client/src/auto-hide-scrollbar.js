/**
 * 滚动条随滚动显形（方案 2026-12-04-001 §1.3 / 阶段 4）。
 *
 * 全局滚动条平时隐藏（滑块 transparent），只在两种情况下显形：
 *   1. 鼠标移入滚动容器 —— 纯 CSS `:hover` 已覆盖；
 *   2. 容器正在滚动 —— scroll 事件不冒泡，但可以在文档捕获阶段监听到。
 *
 * 这里只做第 2 件事：给正在滚动的元素打 `data-scrolling="1"`，停手 800ms 后移除。
 * 样式侧只认这个属性，**不改滚动条宽度与 scrollbar-gutter**：
 * `.chat-body` 的 8px 预留位与输入区 `translateX(-4px)` 对齐都依赖它，
 * 改宽会导致上下错位（test:chat-layout-columns 守护）。
 *
 * 任何异常都在内部吞掉：滚动条外观不得影响交互。
 */

const IDLE_MS = 800;
const timers = new WeakMap();
let installed = false;

function isScrollable(el) {
  return el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth;
}

function onScroll(event) {
  try {
    const target = event.target;
    // document 自身的滚动不在本次范围（应用外壳 overflow: hidden）。
    if (!(target instanceof Element) || !isScrollable(target)) return;
    if (target.getAttribute("data-scrolling") !== "1") target.setAttribute("data-scrolling", "1");
    const previous = timers.get(target);
    if (previous) window.clearTimeout(previous);
    timers.set(target, window.setTimeout(() => {
      timers.delete(target);
      try { target.removeAttribute("data-scrolling"); } catch { /* 元素可能已卸载 */ }
    }, IDLE_MS));
  } catch {
    /* 外观增强失败不得影响滚动 */
  }
}

/** 安装一次即可（main.jsx 调用）；重复调用自动去重。 */
export function installAutoHideScrollbar() {
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
}
