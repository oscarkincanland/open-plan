/**
 * 程序化滚动瞬时定位（2026-12-11，SSE 自动跟底脱节修复；方案 2026-12-11-002）。
 *
 * 背景：`.chat-body` 的 `scroll-behavior: smooth` 也会接管 CSSOM 的 `scrollTop = x`。
 * 流式跟底 / 终稿揭示 / 折叠补偿每帧都要写一次目标位置；若每次都被 smooth 变成
 * 动画，会不断打断上一段动画、视口持续落后于内容增长，并让滚动意图的 pinned 判定
 * 把“程序跟底”误判成“用户上滑阅读”，自动跟随因此停掉（2026-11-15-003 已在非 v3
 * 分支用同类写法修过一次，这里提取成共享实现，v3 与折叠补偿不再各写一份）。
 *
 * 只关闭一次赋值的平滑：写完立即还原 inline 值。用户主动滚动 / 点「回到底部」仍走
 * `.chat-body` 的 smooth 基线。
 */

/**
 * 让一段同步/异步过程内对元素的**程序化**滚动保持瞬时。
 *
 * @param {HTMLElement|null} el 滚动容器；无 `style` 的非 DOM mock 返回 noop（折叠驱动单测用）
 * @returns {() => void} 还原函数（幂等，必须在 finally 中调用）
 */
export function holdInstantScroll(el) {
  const style = el && el.style;
  if (!style) return () => {};
  const previous = style.scrollBehavior;
  style.scrollBehavior = "auto";
  let released = false;
  return () => {
    if (released) return;
    released = true;
    style.scrollBehavior = previous;
  };
}

/**
 * 一次程序化滚动，瞬时落位。
 *
 * @param {HTMLElement|null} el
 * @param {number} top
 */
export function scrollToInstant(el, top) {
  if (!el) return;
  const release = holdInstantScroll(el);
  try {
    el.scrollTop = top;
  } finally {
    release();
  }
}
