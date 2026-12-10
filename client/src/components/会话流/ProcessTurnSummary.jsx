import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import Icon from "../Icon.jsx";
import { runFoldBatch, runUnfoldBatch, foldVisibleInViewport, enqueueFold } from "../../会话流/折叠驱动.js";
import { prefersReducedMotion } from "../../界面外观.js";

let turnSeq = 0;

/** 轮摘要三档 → 图标（复用 Icon 库，与工具行图标同风格）。 */
const STAT_ICONS = Object.freeze({ think: "brain", read: "eye", exec: "terminal", write: "edit", tools: "tool" });

/** 程序滚动期间冻结跟随意图（与 RunFoldBar / ProcessGroup 同一 window 桥接）。 */
const lockScrollIntent = (locked) => window.dispatchEvent(new CustomEvent("oaw:scroll-intent-lock", { detail: { lock: locked } }));
/** 收起让上方内容收缩后重挂底部（ChatPanel 的 oaw:follow-repin 监听负责判断跟尾意图）。 */
const repinFollow = () => window.dispatchEvent(new CustomEvent("oaw:follow-repin"));

/** 轮摘要进场动画时长（与滚动活动栈一致，取 --dur-base 量级）。 */
const ENTER_MS = 320;

/**
 * 轮摘要行（计划 2026-12-07-007 批次 A/C/D；2026-12-08 第六轮 ZCode 1:1）。
 *
 * 折叠单位从「组」上移到「轮」（D1）。本组件只渲染**每轮一行**摘要
 * （`已修改 N 文件 · 已查阅 N 项 · 已执行 N 命令`），同时是唯一的折叠入口：
 *   - 摘要行永远常显、整行可点，展开/收起本轮明细；三档全空时退化 `已调用工具 N 次`；
 *   - 这一轮的小结旁白由父级渲染在摘要行**上方**（运行中加粗），本组件不重复渲染；
 *   - 轮关闭（后面已出现新一轮 / 整轮结束）且轮内无运行成员 → 自动收起；
 *   - 运行中的轮永不自动折叠（对齐 DSH `turnProcessAlwaysOpen`）；
 *   - 用户手动展开过的轮本轮内不再自动收起（userOpen 由父级 Map 跨重挂载保留）；
 *   - 首次挂载直接落定、不播动画（R5）；历史回放不重播。
 *
 * 收起/展开复用整轮折叠的高度驱动 + 解析式滚动补偿（折叠驱动.js），与组级共用同一条
 * 串行队列；收起期间冻结跟随意图、结束后补发 oaw:follow-repin；收起态用
 * hidden="until-found" 保留 Cmd+F 命中；焦点在明细内时交回摘要行。
 * 不画左竖线（D3）；摘要行固定 13px / 400 / --muted，不抢上方加粗旁白。
 */
export default function ProcessTurnSummary({
  turnId = "",
  turn = 0,
  countText = "",
  summary = "",
  summaryParts = [],
  ariaLabel = "",
  running = false,
  settled = false,
  live = false,
  detailMode = false,
  defaultOpen,
  userOpen,
  onManualToggle = null,
  children,
}) {
  // 初始开合：用户手动偏好优先 → 调用方显式 defaultOpen（活动轮运行中默认展开，
  // 关闭后由自动收起接管）→ 否则按「未关闭 / 有运行成员 / 详细模式」默认展开。
  const [open, setOpen] = useState(() => (
    typeof userOpen === "boolean"
      ? userOpen
      : typeof defaultOpen === "boolean"
        ? defaultOpen
        : Boolean(!settled || running || detailMode)
  ));
  const [revealing, setRevealing] = useState(false);
  const [folding, setFolding] = useState(false);
  const [entering, setEntering] = useState(() => Boolean(live && !settled) && !prefersReducedMotion());
  const idRef = useRef(null);
  const bodyRef = useRef(null);
  const headRef = useRef(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(false);
  const timerRef = useRef(null);
  const enterTimerRef = useRef(null);
  const userTouchedRef = useRef(typeof userOpen === "boolean");
  if (idRef.current === null) idRef.current = `tl-turn-${++turnSeq}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      if (enterTimerRef.current) clearTimeout(enterTimerRef.current);
    };
  }, []);

  // 轮摘要进场：只在整轮运行中新出现的轮播一次（历史回放 / 首次挂载不播，R5）。
  useEffect(() => {
    if (!entering) return undefined;
    enterTimerRef.current = window.setTimeout(() => setEntering(false), ENTER_MS);
    return () => { if (enterTimerRef.current) clearTimeout(enterTimerRef.current); };
  }, [entering]);

  // hidden 属性同步：React 18 把 hidden 当布尔属性，"until-found" 会被压成 hidden=""，
  // 浏览器查找（Cmd+F）就无法命中收起内容，这里显式走 DOM API。
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (open) {
      el.removeAttribute("hidden");
      return;
    }
    if (!busyRef.current) el.setAttribute("hidden", "until-found");
  }, [open]);

  // 高度显隐：非 busy 时把内联高度与 open 对齐；busy 期间由折叠驱动逐帧接管。
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (open) {
      el.style.height = "";
      el.style.opacity = "";
    } else if (!busyRef.current) {
      el.style.height = "0px";
      el.style.opacity = "0";
    }
  }, [open]);

  // 详细模式切换（false→true）时把已收起的轮展开；手动收起后不反复强开。
  const prevDetailRef = useRef(detailMode);
  useEffect(() => {
    if (detailMode && !prevDetailRef.current && !open && !busyRef.current) setOpen(true);
    prevDetailRef.current = detailMode;
  }, [detailMode, open]);

  const animateFold = async (el) => {
    busyRef.current = true;
    setFolding(true);
    const activeEl = typeof document === "undefined" ? null : document.activeElement;
    const focusLeaked = Boolean(activeEl && el.contains(activeEl));
    const scroller = el.closest?.(".chat-body") || null;
    // 视口保护：轮明细完全在视口下方时，折叠不影响视口上方内容，不做 scrollTop 补偿。
    let foldScroller = scroller;
    if (scroller) {
      const box = scroller.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      if (!foldVisibleInViewport({ anchorTop: rect.top - box.top, viewportHeight: box.height })) {
        foldScroller = null;
      }
    }
    try {
      lockScrollIntent(true);
      await runFoldBatch({ bodyEl: el, scroller: foldScroller, reducedMotion: prefersReducedMotion() });
      if (!mountedRef.current) return;
      setOpen(false);
      if (focusLeaked) headRef.current?.focus();
    } finally {
      lockScrollIntent(false);
      busyRef.current = false;
      setFolding(false);
      repinFollow();
    }
  };

  const animateUnfold = async (el) => {
    busyRef.current = true;
    try {
      // 先摘 hidden 再测自然高度：hidden 不摘则 scrollHeight 恒为 0，展开退化成瞬切。
      el.removeAttribute("hidden");
      el.style.height = "0px";
      el.style.opacity = "0";
      await runUnfoldBatch({ bodyEl: el, reducedMotion: prefersReducedMotion() });
    } finally {
      busyRef.current = false;
    }
    setOpen(true);
    // 行级联滑入（沿用批次 1c）：仅用户主动展开播一次，播完摘类；减少动效不播。
    if (!prefersReducedMotion()) {
      setRevealing(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setRevealing(false), 900);
    }
  };

  // 自动收起：轮已关闭且轮内无运行成员、用户没动过时收起；详细模式不自动收起。
  useEffect(() => {
    if (detailMode) return;
    if (!settled || running) return;
    if (userTouchedRef.current) return;
    if (!open || busyRef.current) return;
    const el = bodyRef.current;
    if (!el) return;
    enqueueFold(({ animated }) => {
      if (!mountedRef.current) return;
      if (userTouchedRef.current || busyRef.current) return;
      const node = bodyRef.current;
      if (!node) return;
      if (!animated || prefersReducedMotion()) {
        // 直接落定：信息不丢（hidden="until-found" 保留查找），只是不播动画。
        node.style.height = "0px";
        node.style.opacity = "0";
        node.setAttribute("hidden", "until-found");
        setOpen(false);
        repinFollow();
        return;
      }
      // 2026-12-10（审计 SSE-P1-3）：必须把动画 Promise 交回串行队列，
      // 否则 enqueueFold 会在动画未结束时放行下一条，多个折叠体同时改 scrollTop。
      return animateFold(node);
    });
  }, [settled, running, open, detailMode]);

  const toggle = async () => {
    if (busyRef.current) return;
    const next = !open;
    userTouchedRef.current = true;
    const el = bodyRef.current;
    if (el && !prefersReducedMotion()) {
      if (next) await animateUnfold(el);
      else await animateFold(el);
    } else {
      setOpen(next);
    }
    onManualToggle?.(turnId, next);
  };

  const isLive = Boolean(running || (live && !settled));
  const statText = summaryParts.length > 0
    ? summaryParts.map((part) => part.text).join(" · ")
    : (summary || countText);
  const headLabel = ariaLabel || (turn ? `第 ${turn} 轮：${statText}` : statText);

  return (
    <div className={`tl-turn${open ? " open" : ""}${isLive ? " is-live" : ""}${revealing ? " is-revealing" : ""}${entering ? " is-entering" : ""}`}>
      {/* 每轮一行摘要（对标 ZCode：`已修改 N 文件 · 已查阅 N 项 · 已执行 N 命令 ⌄`），
          整行可点展开/收起下方明细；与上方旁白同字重，只靠颜色深浅分层。
          运行中状态由 Run 级活动行表达，不在本行追加「正在执行命令」。
          图标列与工具/思考行同一 24px 网格。 */}
      <button
        type="button"
        className="tl-turn-summary"
        aria-expanded={open}
        aria-controls={idRef.current}
        aria-label={headLabel}
        onClick={toggle}
        ref={headRef}
      >
        {summaryParts.length > 0 ? summaryParts.map((part, index) => (
          <span className="tl-turn-stat" key={part.key || index}>
            {index > 0 && <span className="tl-turn-stat-sep" aria-hidden="true">·</span>}
            <span className="tl-turn-stat-icon" aria-hidden="true">
              <Icon name={STAT_ICONS[part.key] || "info"} size={13} />
            </span>
            <span className="tl-turn-stat-text">{part.text}</span>
          </span>
        )) : (
          <span className="tl-turn-stat">
            <span className="tl-turn-stat-icon" aria-hidden="true"><Icon name="tool" size={13} /></span>
            <span className="tl-turn-stat-text">{summary || countText}</span>
          </span>
        )}
        <span className="tl-turn-chev" aria-hidden="true"><Icon name="chevronRight" size={12} /></span>
      </button>
      {/* 轮明细：摘要行是折叠入口，明细展开在其下方。 */}
      <div
        className={`tl-turn-body${folding ? " is-folding" : ""}`}
        id={idRef.current}
        ref={bodyRef}
        aria-hidden={open ? undefined : true}
      >
        {children}
      </div>
    </div>
  );
}
