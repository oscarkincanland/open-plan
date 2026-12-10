import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import Icon from "../Icon.jsx";
import 跑马灯文本 from "../跑马灯文本.jsx";
import { runFoldBatch, runUnfoldBatch, foldVisibleInViewport, enqueueFold } from "../../会话流/折叠驱动.js";
import { prefersReducedMotion } from "../../界面外观.js";

let groupSeq = 0;

/** 程序滚动期间冻结跟随意图（与 RunFoldBar 同一 window 桥接，ChatPanel 统一消费）。 */
const lockScrollIntent = (locked) => window.dispatchEvent(new CustomEvent("oaw:scroll-intent-lock", { detail: { lock: locked } }));
/** 收起让上方内容收缩后重挂底部（ChatPanel 的 oaw:follow-repin 监听负责判断跟尾意图）。 */
const repinFollow = () => window.dispatchEvent(new CustomEvent("oaw:follow-repin"));

/**
 * 过程组（计划 2026-11-14-001 阶段 5 / 组级自动折叠 2026-12-07-001）。
 *
 * 把连续的思考/工具调用收敛成一行组头。折叠时机（v3 计划 §3）：
 *   - R1/R3：settled（后面已出现边界条目，或整轮结束）→ 自动收起；
 *   - R2：组内仍有运行成员（running）时不收起——宁可晚折、不可误折；
 *   - R4：用户手动展开过的组，本轮内不再自动收起（userOpen 由父级 Map 跨重挂载保留）；
 *   - R5：首次挂载直接落定（active 默认展开、settled 默认折叠），不播动画。
 * 收起/展开复用整轮折叠的高度驱动 + 解析式滚动补偿（折叠驱动.js）；收起期间冻结
 * 跟随意图，结束后补发 oaw:follow-repin；收起态用 hidden="until-found" 保留 Cmd+F 命中。
 *
 * autoFold=false（计划 2026-12-07-007 批次 A）：折叠单位上移到「轮」，组退为轮明细里的
 * 分节标题——此时组不再自动收起（否则展开轮摘要后还要再点一层组才能看到工具行）。
 */
export default function ProcessGroup({
  label = "",
  count = 0,
  running = false,
  active = false,
  settled = false,
  detailMode = false,
  autoFold = true,
  headless = false,
  groupId = "",
  userOpen,
  onManualToggle = null,
  children,
}) {
  // R5 / R4：有用户手动偏好时以其为准；详细模式（detailMode）全部展开（旧行为）；
  // 否则活动尾默认展开、已封口默认折叠；轮内组（autoFold=false）默认展开。
  const [open, setOpen] = useState(() => (
    typeof userOpen === "boolean" ? userOpen : Boolean(active || detailMode || !autoFold)
  ));
  // hidden 延迟到收起动画结束再置上（display:none 会掐断高度动画）；
  // 首次挂载即收起的组没有动画，直接置 hidden。
  const [settledHidden, setSettledHidden] = useState(!open);
  // 批次 1c：用户主动展开时给组体挂行级联滑入动画（is-revealing），播完即摘。
  const [revealing, setRevealing] = useState(false);
  const revealTimerRef = useRef(null);
  const idRef = useRef(null);
  const bodyRef = useRef(null);
  const headRef = useRef(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(false);
  // R4：用户动过这个组后，自动收起不再接管（手动收起同样算"动过"）。
  const userExpandedRef = useRef(typeof userOpen === "boolean");
  if (idRef.current === null) idRef.current = `tl-group-${++groupSeq}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
    };
  }, []);

  // hidden 属性同步：React 18 把 hidden 当布尔属性，"until-found" 会被压成 hidden=""，
  // 浏览器查找（Cmd+F）就无法命中收起内容，这里显式走 DOM API。
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (open) {
      el.removeAttribute("hidden");
      setSettledHidden(false);
      return;
    }
    if (!busyRef.current) {
      el.setAttribute("hidden", "until-found");
      setSettledHidden(true);
    }
  }, [open]);

  // 高度显隐（v3）：非 busy 时把内联高度与 open 对齐；busy 期间由折叠驱动逐帧接管。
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

  // 详细模式切换（false→true）时把已收起的组展开（旧行为：全部展开）；手动收起后
  // 不反复强开——只有档位切换那一次生效。
  const prevDetailRef = useRef(detailMode);
  useEffect(() => {
    if (detailMode && !prevDetailRef.current && !open && !busyRef.current) setOpen(true);
    prevDetailRef.current = detailMode;
  }, [detailMode, open]);

  const animateFold = async (el) => {
    busyRef.current = true;
    const activeEl = typeof document === "undefined" ? null : document.activeElement;
    const focusLeaked = Boolean(activeEl && el.contains(activeEl));
    const scroller = el.closest?.(".chat-body") || null;
    // 视口保护（复审 P0-C 缺口①）：组完全在视口下方时，折叠不影响视口上方内容，
    // 不做 scrollTop 补偿——无条件补偿会让视口凭空上跳。几何读取在动画帧外，
    // 符合折叠驱动「帧内只写不读」的约束。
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
      setSettledHidden(true);
      // 收起时焦点在组体内则交回组头，避免焦点掉进不可见区域。
      if (focusLeaked) headRef.current?.focus();
    } finally {
      lockScrollIntent(false);
      busyRef.current = false;
      repinFollow();
    }
  };

  const animateUnfold = async (el) => {
    busyRef.current = true;
    try {
      // 先用 DOM API 摘掉 hidden 再测自然高度：hidden 不摘则 scrollHeight 恒为 0，
      // 展开会退化成瞬切（复审 P0-B 指出的 runUnfoldBatch 测高缺陷，这里绕开）。
      el.removeAttribute("hidden");
      setSettledHidden(false);
      el.style.height = "0px";
      el.style.opacity = "0";
      await runUnfoldBatch({ bodyEl: el, reducedMotion: prefersReducedMotion() });
    } finally {
      busyRef.current = false;
    }
    setOpen(true);
    // 行级联滑入（批次 1c）：仅用户主动展开播一次，播完摘类；减少动效不播。
    if (!prefersReducedMotion()) {
      setRevealing(true);
      if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
      revealTimerRef.current = window.setTimeout(() => setRevealing(false), 900);
    }
  };

  // 自动收起（R1/R3，受 R2/R4 约束）：settled 翻真且组内无运行成员、用户没动过时收起。
  // 详细模式（detailMode）不自动收起——旧行为，全部展开；轮内组（autoFold=false）同理。
  useEffect(() => {
    if (detailMode || !autoFold) return;
    if (!settled || running) return;
    if (userExpandedRef.current) return;
    if (!open || busyRef.current) return;
    const el = bodyRef.current;
    if (!el) return;
    enqueueFold(({ animated }) => {
      if (!mountedRef.current) return;
      // 排队期间用户手动接管 / 已在动画中 → 不再自动收起。
      if (userExpandedRef.current || busyRef.current) return;
      const node = bodyRef.current;
      if (!node) return;
      if (!animated || prefersReducedMotion()) {
        // 直接落定：信息不丢（hidden="until-found" 保留查找），只是不播动画。
        node.style.height = "0px";
        node.style.opacity = "0";
        node.setAttribute("hidden", "until-found");
        setOpen(false);
        setSettledHidden(true);
        repinFollow();
        return;
      }
      // 2026-12-10（审计 SSE-P1-3）：交回动画 Promise，保证组级折叠串行。
      return animateFold(node);
    });
  }, [settled, running, open, detailMode, autoFold]);

  const toggle = async () => {
    if (busyRef.current) return;
    const next = !open;
    userExpandedRef.current = true;
    const el = bodyRef.current;
    if (el && !prefersReducedMotion()) {
      if (next) await animateUnfold(el);
      else await animateFold(el);
    } else {
      setOpen(next);
    }
    onManualToggle?.(groupId, next);
  };

  const live = Boolean(active || running);

  // 轮内组（headless）：轮摘要已是本轮的统计抬头，组头「调用工具 N 次」会与它重复，
  // 因此只渲染组体、不渲染组头与折叠按钮（2026-12-08 对标 TRAE：展开后直接是运行命令行）。
  if (headless) {
    return <div className="tl-group tl-group-headless"><div className="tl-group-body">{children}</div></div>;
  }

  return (
    <div className={`tl-group${open ? " open" : ""}${active ? " is-live" : ""}${revealing ? " is-revealing" : ""}`}>
      <button
        type="button"
        className="tl-group-head"
        aria-expanded={open}
        aria-controls={idRef.current}
        onClick={toggle}
        ref={headRef}
      >
        <span className="tl-group-chev-lead" aria-hidden="true" />
        <span className="tl-group-dot-slot" aria-hidden="true">
          <span className={`tl-group-dot${live ? "" : " done"}`} />
        </span>
        <span className="tl-group-label">
          {live
            // 运行态摘要跑马灯滚动（2026-11-20-003）：完整展示"正在… · 详情"，不静态截断；
            // 短摘要不溢出时跑马灯自动保持静止。结束后回退纯文本（CSS ellipsis 截断）。
            ? <span className="tl-group-label-marquee"><跑马灯文本 text={label} active title={label} /></span>
            : label}
        </span>
        {/* 批次 1c：计数汇总进组头文案（「执行命令 1 次 · 读取文件 1 次」），不再重复渲染右侧总数徽标 */}
        <span className="tl-group-chev" aria-hidden="true"><Icon name="chevronRight" size={12} /></span>
      </button>
      <div className="tl-group-body" id={idRef.current} ref={bodyRef} aria-hidden={open ? undefined : true}>
        {children}
      </div>
    </div>
  );
}
