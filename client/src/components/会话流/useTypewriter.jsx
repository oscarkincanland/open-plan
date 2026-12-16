import React, { useEffect, useRef, useState } from "react";
import { isMotionReduced } from "../../界面外观.js";
import { advanceTypewriter, resolveTypewriterShown } from "../../会话流投影.js";

/**
 * 打字机 hook（精修计划 2026-10-31-002 F2）：
 * enabled=true 时按 rAF 逐字揭示 fullText（复用 计算展示字符数 的节奏与积压追赶）；
 * enabled=false（流结束/历史回放）直接返回全文，不播动画。
 */
export default function useTypewriter(fullText, { enabled = false } = {}) {
  const total = String(fullText || "");
  // 2026-12-15-005 H2：total 存入 ref，rAF 循环 effect 仅依赖 [enabled]；
  // 文本增长时不再 cancelAnimationFrame + 重建 Effect（每个 token 都重置 rAF/节奏）。
  const totalRef = useRef(total);
  totalRef.current = total;
  const [shown, setShown] = useState(() => (enabled ? 0 : total.length));
  const shownRef = useRef(shown);
  // 拟人节奏的跨帧停顿债（方案 2026-11-20-001 E1）：换文本/重开时重置。
  const rhythmRef = useRef({});
  const startRef = useRef(null);

  useEffect(() => {
    rhythmRef.current = {};
    if (!enabled) {
      startRef.current = null;
      shownRef.current = totalRef.current.length;
      setShown(totalRef.current.length);
      return undefined;
    }
    let raf = 0;
    let active = true;
    let last = performance.now();
    const tick = (now) => {
      if (!active) return;
      raf = 0;
      const text = totalRef.current;
      const next = advanceTypewriter(text, shownRef.current, Math.max(1, now - last), isMotionReduced(), rhythmRef.current);
      last = now;
      if (next !== shownRef.current) {
        shownRef.current = next;
        setShown(next);
      }
      if (next < text.length) raf = requestAnimationFrame(tick);
    };
    startRef.current = () => {
      if (!active || raf) return;
      last = performance.now();
      raf = requestAnimationFrame(tick);
    };
    startRef.current();
    return () => {
      active = false;
      startRef.current = null;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };
  }, [enabled]);

  // 审查 P1-3：disabled 时全文增长同步 shown（避免 slice 永久截断）；enabled 时 total 变短 clamp。
  // total 增长时只唤醒已有循环（若已停）；不取消当前 rAF，不重建 Effect。
  useEffect(() => {
    if (!enabled) {
      const next = resolveTypewriterShown({ totalLength: total.length, shown: shownRef.current, enabled: false });
      shownRef.current = next;
      setShown(next);
      return;
    }
    if (shownRef.current > total.length) {
      const next = resolveTypewriterShown({ totalLength: total.length, shown: shownRef.current, enabled: true });
      shownRef.current = next;
      setShown(next);
      return;
    }
    if (shownRef.current < total.length) startRef.current?.();
  }, [total, enabled]);

  return shown;
}

/**
 * 打字机文本组件（hook 不能在循环里调用，故单独封装）。
 * autoScroll=true 时随每次揭示把独立滚动容器跟到尾部（思考过程跟随最新一行）；
 * 用户主动向上翻阅时暂停跟随，滚回底部后自动恢复。
 */
export function TypewriterText({ text, enabled = false, className = "", autoScroll = false }) {
  const shown = useTypewriter(text, { enabled });
  const scrollRef = useRef(null);
  const followTailRef = useRef(true);
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    followTailRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
  };
  useEffect(() => {
    const el = scrollRef.current;
    if (!autoScroll || !el || !followTailRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [shown, autoScroll]);
  return (
    <div
      ref={scrollRef}
      className={className}
      onScroll={autoScroll ? handleScroll : undefined}
      aria-live="polite"
    >
      {String(text || "").slice(0, shown)}
    </div>
  );
}
