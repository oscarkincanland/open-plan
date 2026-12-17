/**
 * 工作产物面板的纯交互逻辑（与 React 解耦，Node 可直接单测）。
 * 菜单条目、任务摘要测高与展开态归约集中在此维护，避免组件内联逻辑成为第二份事实源。
 */

/** 构造右栏产物行「···」菜单条目；分隔线只出现在实际有前序操作时。 */
export function buildArtifactRowMenuItems({ artifact, canPublish, onOpenPreview, onPublish, onCopy }) {
  const items = [];
  if (artifact?.source !== "staged") {
    items.push({ icon: "externalLink", label: "打开预览", onClick: onOpenPreview });
  }
  if (canPublish) {
    items.push({ icon: "check", label: "固定成果", onClick: onPublish });
  }
  if (items.length > 0) items.push({ separator: true });
  items.push({ icon: "copy", label: "复制相对路径", onClick: onCopy });
  return items;
}

/** 克隆摘要节点测量完整高度，判断是否超过两行（> 2 * lineHeight + 1）。 */
export function measureArtifactSummaryCanExpand(node, win = typeof window !== "undefined" ? window : null) {
  if (!node || !win || typeof node.cloneNode !== "function") return false;
  const lineHeight = Number.parseFloat(win.getComputedStyle?.(node)?.lineHeight) || 20;
  const clone = node.cloneNode(true);
  clone.className = "artifact-run-summary-text";
  clone.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;display:block;-webkit-line-clamp:unset;overflow:visible;width:${node.clientWidth || 1}px`;
  node.parentElement?.appendChild(clone);
  const fullHeight = clone.scrollHeight;
  clone.remove?.();
  return fullHeight > lineHeight * 2 + 1;
}

/** 摘要卡片尺寸变化监听：优先 ResizeObserver，缺失时回退 window resize。 */
export function observeArtifactSummaryResize(node, measure, options = {}) {
  if (!node || typeof measure !== "function") return () => {};
  const ResizeObserverCtor = options.ResizeObserverCtor
    ?? (typeof ResizeObserver !== "undefined" ? ResizeObserver : null);
  if (ResizeObserverCtor) {
    const observer = new ResizeObserverCtor(() => measure());
    observer.observe(node);
    return () => observer.disconnect?.();
  }
  const win = options.windowLike ?? (typeof window !== "undefined" ? window : null);
  if (win?.addEventListener && win?.removeEventListener) {
    const onChange = () => measure();
    win.addEventListener("resize", onChange);
    return () => win.removeEventListener("resize", onChange);
  }
  return () => {};
}

export function createArtifactSummaryState(runKey = "") {
  return { runKey, expanded: false, canExpand: false };
}

/** 任务摘要展开态归约：measure 更新可展开性并在切 Run/不再溢出时复位，toggle 切换展开。 */
export function reduceArtifactSummaryState(state, action) {
  if (action?.type === "measure") {
    const canExpand = Boolean(action.canExpand);
    const runChanged = state.runKey !== action.runKey;
    if (!runChanged && state.canExpand === canExpand) return state;
    return {
      runKey: action.runKey,
      canExpand,
      expanded: runChanged || !canExpand ? false : state.expanded,
    };
  }
  if (action?.type === "toggle" && state.canExpand && action.runKey === state.runKey) {
    return { ...state, expanded: !state.expanded };
  }
  return state;
}
