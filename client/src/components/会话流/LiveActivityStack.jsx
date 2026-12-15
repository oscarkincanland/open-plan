import React, { useEffect, useRef, useState } from "react";
import { isRunningItem } from "../../会话流/过程分组.js";

/**
 * 运行级滚动活动行（计划 2026-12-07-001 批次 1b；2026-12-08 用户口径改为 Run 级）。
 *
 * 2026-12-08 用户口径：当前轮只保留一条活动行，按时间顺序滚动替换
 * （思考 → 执行命令 → 修改文件）。组件取传入过程条目的最新一条：
 *   - 活动行提到 Run 级，跨轮不卸载，条目切换时旧行向上滑出、新行自下滑入；
 *   - 只有 `isRunningItem` 的条目挂 `is-running` 扫光；完成条目保持静态，
 *     留在行内直到下一条活动替换，不再出现“文字下方还在跑”的扫光误导。
 *
 * 约定：
 * - 只动 transform / opacity（规范 §8.1 红线）；reducedMotion / 无 rAF 环境一步落定；
 * - 首次挂载不播动画（R5）；条目 id 不变（流式增长）不触发动画，只有新活动才滚动；
 * - 只有 `is-running` 行才挂扫光（CSS 条件化），离场行不扫。
 */
export default function LiveActivityStack({ items = [], renderRow, reducedMotion = false }) {
  const list = Array.isArray(items) ? items : [];
  const current = list.length ? list[list.length - 1] : null;
  const currentId = current?.id || "";
  const [leaving, setLeaving] = useState(null); // { item, armed }
  // undefined = 首次挂载；null = 已经处于空闲（无运行项）
  const prevItemRef = useRef(undefined);
  const timerRef = useRef(null);

  useEffect(() => {
    const previous = prevItemRef.current;
    if (previous === undefined) {
      // 首次挂载直接落定，不播动画（R5）。
      prevItemRef.current = current;
      return undefined;
    }
    const previousId = previous?.id || "";
    if (currentId === previousId) {
      // 同一条目流式更新：只更新引用，不触发动画。
      prevItemRef.current = current;
      return undefined;
    }
    prevItemRef.current = current;
    if (!previous || reducedMotion || typeof requestAnimationFrame !== "function") {
      setLeaving(null);
      return undefined;
    }
    setLeaving({ item: previous, armed: false });
    // 先以正常态挂载离场行，下一帧再武装 is-leaving——否则没有起始态、过渡不播。
    requestAnimationFrame(() => setLeaving((state) => (state ? { ...state, armed: true } : state)));
    // CSS 过渡 200ms；留 280ms 兜底，避免离场行在新行已稳定后还压在槽位里。
    timerRef.current = window.setTimeout(() => setLeaving(null), 280);
    return undefined;
  }, [currentId, current, reducedMotion]);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const leavingItem = leaving?.item && String(leaving.item.id || "") !== currentId ? leaving.item : null;
  if (!current && !leavingItem) return null;
  return (
    // 单槽替换（2026-12-13）：当前行在文档流里占位，离场行绝对定位重叠淡出。
    // 这样替换期间容器高度不变，不会出现“旧行还在、新行下来”把视口顶一下的错觉。
    <div className="tl-live-stack">
      {leavingItem && (
        <div
          key={`leaving:${leavingItem.id}`}
          className={`tl-live-row${leaving?.armed ? " is-leaving" : ""}`}
          data-live-item-id={leavingItem.id}
          aria-hidden="true"
        >
          {renderRow(leavingItem)}
        </div>
      )}
      {current && (
        <div
          key={`current:${current.id}`}
          className={`tl-live-row${isRunningItem(current) ? " is-running" : ""}${leavingItem ? " is-entering" : ""}`}
          data-live-item-id={current.id}
        >
          {renderRow(current)}
        </div>
      )}
    </div>
  );
}
