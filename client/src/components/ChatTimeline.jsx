import React, { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { motionScrollBehavior } from "../界面外观.js";
import { Command } from "cmdk";
import Icon from "./Icon.jsx";
import { 提取消息展示文本 } from "./流式文本队列.js";

/**
 * 会话消息目录栏（ZCode 风格细横杠时间线 + 悬停弹层）
 * - 右侧一条竖直的"刻度条"：每条用户提问一根短横杠（等长、等距、右对齐；当前项只换色）
 * - 悬停/点击刻度 → 弹层（cmdk 命令面板组件）按「轮」列出本会话：我的问题 + 部分回答；
 *   顶部搜索框按问题与回答过滤；当前阅读项高亮并自动滚到可见位置；点条目跳转；
 *   ↑/↓ 移动高亮、Enter 跳转、Esc 关闭；底部「顶部 / 底部」快捷跳转
 * - 当前滚动位置所在的刻度高亮
 */

function 摘要文本(message) {
  const text = String(提取消息展示文本(message) || "").replace(/\s+/g, " ").trim();
  if (text) return text;
  if (Array.isArray(message?.images) && message.images.length) return "（图片）";
  if (Array.isArray(message?.attachments) && message.attachments.length) return "（附件）";
  return "（空消息）";
}

export default function ChatTimeline({ messages, containerRef, hidden = false }) {
  const railRef = useRef(null);
  const popupRef = useRef(null);
  const closeTimerRef = useRef(0);
  const [hoverIdx, setHoverIdx] = useState(null);   // 悬停的刻度（未固定时决定弹层锚点）
  const [pinned, setPinned] = useState(false);      // 点击刻度后固定弹层（窄屏 / 键盘用）
  const [cursorIdx, setCursorIdx] = useState(null); // 弹层里高亮的消息下标
  const [activeIdx, setActiveIdx] = useState(null); // 当前阅读位置（跟随滚动）
  const [popupTop, setPopupTop] = useState(null);   // 弹层垂直位置（px，夹在轨道内）
  // 2026-12-15（用户反馈）：弹层从"锚点前后 10 条"改为本会话全量目录 + 搜索，
  // 刻度条仍按用户轮次定位，两者各管一件事。
  const [query, setQuery] = useState("");
  // 2026-11-11-008：显示门槛之一——容器宽 ≥640px 才挂载轨道。
  // 右侧栏展开导致的收窄不再用宽度间接推导（那会把导轨整条藏掉），
  // 改由上层传入 hidden 显式控制；640px 只兜极窄窗口。
  // 用 ResizeObserver 监听对话区宽度，跨过门槛时保持其余状态。
  const [wideEnough, setWideEnough] = useState(() => {
    const width = containerRef?.current?.clientWidth || 0;
    return width === 0 ? true : width >= 640;
  });
  // 2026-12-15（用户反馈）：刻度要「挤在一起」——按固定间距在竖直方向居中排列，
  // 不再按百分比铺满整个对话高度。这里跟踪容器高度，用于计算间距与起点。
  const [railHeight, setRailHeight] = useState(() => containerRef?.current?.clientHeight || 0);
  useEffect(() => {
    const root = containerRef?.current;
    if (!root || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setWideEnough(entry.contentRect.width >= 640);
        setRailHeight(entry.contentRect.height || 0);
      }
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [containerRef]);

  // 历史消息是渐进挂载的：目标消息可能还没进 DOM。这时退到最近的一条已挂载消息，
  // 保证"点了有反应"，而不是静默什么都不做。
  const scrollToMsg = useCallback((idx) => {
    const root = containerRef.current;
    if (!root) return false;
    let el = root.querySelector(`[data-msg-index="${idx}"]`);
    if (!el) {
      const nodes = [...root.querySelectorAll("[data-msg-index]")];
      let best = null;
      for (const node of nodes) {
        const value = Number(node.getAttribute("data-msg-index"));
        if (!Number.isFinite(value)) continue;
        if (value <= idx) best = node;
        else if (!best) { best = node; break; }
      }
      el = best;
    }
    if (el) el.scrollIntoView({ behavior: motionScrollBehavior(), block: "start" });
    return Boolean(el);
  }, [containerRef]);

  // 滚动跟随：把视口上沿附近的那条消息记为"当前刻度"。用 rAF 合帧，滚动本身不做别的活。
  // F-IV-2：只在消息条数变化时重绑监听/初始化阅读位置——流式 token 同条消息内容变化不再每帧 getBoundingClientRect 强制重排。
  useEffect(() => {
    const root = containerRef?.current;
    if (!root) return undefined;
    let raf = 0;
    const update = () => {
      raf = 0;
      const nodes = root.querySelectorAll("[data-msg-index]");
      if (!nodes.length) return;
      const threshold = root.getBoundingClientRect().top + Math.min(120, root.clientHeight * 0.25);
      let current = null;
      for (const node of nodes) {
        if (node.getBoundingClientRect().top <= threshold) current = Number(node.getAttribute("data-msg-index"));
        else break;
      }
      setActiveIdx(current);
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
    root.addEventListener("scroll", onScroll, { passive: true });
    update();
    return () => {
      root.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [containerRef, messages.length]);

  // 目录条目：用户 + 助手消息都进列表（角色徽标区分）；相邻重复的用户消息合并成一条。
  const entries = useMemo(() => {
    const list = [];
    for (let i = 0; i < (messages || []).length; i += 1) {
      const message = messages[i];
      if (message?.role !== "user" && message?.role !== "assistant") continue;
      const summary = 摘要文本(message);
      const previous = list[list.length - 1];
      if (previous && previous.role === message.role && previous.summary === summary) {
        previous.count += 1;
        previous.idx = i;
        previous.time = message.createdAt || previous.time;
        previous.error ||= message.status === "error";
        continue;
      }
      list.push({
        idx: i,
        role: message.role,
        summary,
        time: message.createdAt || null,
        error: message.status === "error",
        count: 1,
      });
    }
    return list;
  }, [messages]);

  // 刻度：只取用户消息（相邻重复只留一个定位点）。
  // 一条提问一根；固定间距（24px）竖直居中排成一列，容器装不下时自动压缩间距。
  const beads = useMemo(() => {
    const raw = entries
      .filter((entry) => entry.role === "user")
      .map((entry) => ({
        idx: entry.idx,
        summary: entry.summary.slice(0, 40),
        error: entry.error,
        count: entry.count,
      }));
    const count = raw.length;
    if (!count) return [];
    const height = railHeight || 600; // 首帧还没测到高度时先按 600 估算，测量后重排
    const gap = count > 1 ? Math.max(6, Math.min(24, (height - 40) / (count - 1))) : 0;
    const total = (count - 1) * gap;
    const start = Math.max(12, (height - total) / 2);
    return raw.map((bead, index) => ({ ...bead, top: start + index * gap }));
  }, [entries, railHeight]);
  // v0.13.8：显示门槛之二——用户轮次 ≥2（1 轮会话无需轨道导航）。
  const userTurnCount = useMemo(() => entries.filter((entry) => entry.role === "user").length, [entries]);

  // 高亮"当前刻度"：取不超过滚动位置的那条；没有则落到第一条。
  const activeKey = (() => {
    if (activeIdx == null) return beads.length ? beads[beads.length - 1].idx : null;
    let current = beads.length ? beads[0].idx : null;
    for (const bead of beads) {
      if (bead.idx <= activeIdx) current = bead.idx;
      else break;
    }
    return current;
  })();

  // 弹层锚点：优先悬停刻度，其次固定时用的刻度，最后落到当前阅读位置。
  const anchorBead = useMemo(() => {
    const targetIdx = hoverIdx ?? (pinned ? cursorIdx : null) ?? activeKey;
    if (targetIdx == null) return beads.length ? beads[beads.length - 1] : null;
    let found = beads.length ? beads[0] : null;
    for (const bead of beads) {
      if (bead.idx <= targetIdx) found = bead;
      else break;
    }
    return found || (beads.length ? beads[beads.length - 1] : null);
  }, [hoverIdx, pinned, cursorIdx, activeKey, beads]);

  const anchorEntryIndex = useMemo(() => {
    if (!anchorBead) return 0;
    const at = entries.findIndex((entry) => entry.idx >= anchorBead.idx && entry.role === "user");
    return at >= 0 ? at : Math.max(0, entries.length - 1);
  }, [anchorBead, entries]);

  const open = hoverIdx != null || pinned;

  // 打开弹层时把高亮放到锚点条目上；随后用键盘/点击移动。
  useEffect(() => {
    if (open) setCursorIdx(entries[anchorEntryIndex]?.idx ?? null);
  }, [open, anchorEntryIndex, entries]);

  // 目录按「轮」组织：一条 = 我的问题 + 这一轮回答的开头。
  // 2026-12-15（用户反馈）：角色徽标 / 时间 / 合并数太杂，只留问题与部分回答。
  const turns = useMemo(() => {
    const list = [];
    for (const entry of entries) {
      if (entry.role === "user") {
        list.push({ idx: entry.idx, question: entry.summary, answer: "" });
        continue;
      }
      const last = list[list.length - 1];
      if (!last || last.answer) continue;
      const text = String(entry.summary || "").trim();
      if (!text || text === "（空消息）") continue;
      last.answer = text;
    }
    return list;
  }, [entries]);

  const filteredTurns = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return turns;
    return turns.filter((turn) => `${turn.question} ${turn.answer}`.toLowerCase().includes(keyword));
  }, [turns, query]);

  const closePopup = useCallback(() => {
    setHoverIdx(null);
    setPinned(false);
    setCursorIdx(null);
    setPopupTop(null);
    setQuery("");
  }, []);

  const scheduleClose = useCallback(() => {
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      if (!pinned) { setHoverIdx(null); setCursorIdx(null); setPopupTop(null); }
    }, 220);
  }, [pinned]);

  const cancelClose = useCallback(() => {
    window.clearTimeout(closeTimerRef.current);
  }, []);

  useEffect(() => () => window.clearTimeout(closeTimerRef.current), []);

  // 键盘：输入框聚焦时交给 cmdk 自己处理；焦点不在输入框时（悬停打开）保留全局 ↑↓/Enter/Esc。
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape") { event.preventDefault(); closePopup(); return; }
      const active = document.activeElement;
      const inInput = active?.tagName === "INPUT" || active?.tagName === "TEXTAREA" || active?.isContentEditable;
      if (inInput) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const current = filteredTurns.findIndex((turn) => turn.idx === cursorIdx);
        const step = event.key === "ArrowDown" ? 1 : -1;
        const next = Math.min(filteredTurns.length - 1, Math.max(0, (current >= 0 ? current : 0) + step));
        setCursorIdx(filteredTurns[next]?.idx ?? null);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const turn = filteredTurns.find((item) => item.idx === cursorIdx) || filteredTurns[0];
        if (turn) { scrollToMsg(turn.idx); closePopup(); }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, filteredTurns, cursorIdx, scrollToMsg, closePopup]);

  // 搜索把当前高亮过滤掉时，把高亮落到第一条匹配项，避免"看得见列表、按 Enter 却跳走"。
  useEffect(() => {
    if (!open || !filteredTurns.length) return;
    if (filteredTurns.some((turn) => turn.idx === cursorIdx)) return;
    setCursorIdx(filteredTurns[0].idx);
  }, [open, filteredTurns, cursorIdx]);

  // 高亮条目始终可见由 cmdk 负责（它会在选中项变化时滚到可见位置），这里不再重复处理。

  // 弹层垂直位置：跟随锚点刻度，但夹在轨道范围内，避免贴边被裁掉。
  useLayoutEffect(() => {
    if (!open) return;
    const rail = railRef.current;
    const popup = popupRef.current;
    if (!rail || !popup || !anchorBead) return;
    const railHeight = rail.clientHeight;
    const popupHeight = popup.offsetHeight;
    if (!railHeight || !popupHeight) return;
    const anchorPx = anchorBead.top; // 刻度 top 已是像素
    const half = popupHeight / 2;
    const clamped = Math.min(Math.max(anchorPx, half + 6), Math.max(half + 6, railHeight - half - 6));
    setPopupTop(clamped);
  }, [open, anchorBead, filteredTurns.length]);

  if (hidden) return null; // 右侧栏（工作区画布）展开：显式隐藏导轨，收起即恢复（2026-11-11-008）
  if (!messages || messages.length === 0 || !beads.length) return null;
  // v0.13.8 门槛：用户轮次 ≥2 且容器 ≥640px；设置开关仍然优先（原有行为保留）。
  if (userTurnCount < 2 || !wideEnough) return null;

  // 当前阅读位置对应的那一轮（提问目录按"最后一轮 idx 不超过阅读位置"判定）。
  const activeTurnIdx = (() => {
    let current = turns.length ? turns[0].idx : null;
    for (const turn of turns) {
      if (activeIdx == null || turn.idx <= activeIdx) current = turn.idx;
      else break;
    }
    return current;
  })();

  return (
    <div className="chat-timeline beads" aria-label="对话定位" ref={railRef}>
      {beads.map((b) => (
        <div
          key={b.idx}
          className={`timeline-bead${b.idx === activeKey ? " active" : ""}${b.error ? " error" : ""}${open && anchorBead?.idx === b.idx ? " anchored" : ""}`}
          style={{ top: `${b.top}px` }}
          onMouseEnter={() => { cancelClose(); setHoverIdx(b.idx); setPinned(false); }}
          onMouseLeave={scheduleClose}
          onClick={(event) => {
            event.stopPropagation();
            // 单击定位到该消息；同时固定弹层（窄屏/触屏没有 hover，用点击打开）
            scrollToMsg(b.idx);
            setPinned(true);
            setHoverIdx(b.idx);
          }}
          title={`${b.summary}${b.count > 1 ? `（合并 ${b.count} 条重复消息）` : ""}`}
        >
          <span className="bead-dot" />
        </div>
      ))}
      {open && (
        <Command
          className="timeline-popup"
          ref={popupRef}
          style={popupTop != null ? { top: `${popupTop}px` } : { top: `${anchorBead?.top || 0}px`, transform: "translateY(-50%)" }}
          // 目录已按「轮」在本地过滤：关掉 cmdk 的模糊匹配，键盘/无障碍仍由它负责。
          shouldFilter={false}
          value={cursorIdx == null ? "" : String(cursorIdx)}
          onValueChange={(next) => setCursorIdx(next ? Number(next) : null)}
          label="会话导航"
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        >
          <div className="timeline-popup-head">
            <span>会话导航</span>
            <span className="timeline-popup-count">
              {query.trim() ? `匹配 ${filteredTurns.length} / ${turns.length} 个提问` : `${turns.length} 个提问`}
            </span>
            <button type="button" className="timeline-popup-close" onClick={closePopup} aria-label="关闭会话导航"><Icon name="close" size={12} /></button>
          </div>
          <div className="timeline-popup-search">
            <Icon name="search" size={12} />
            <Command.Input
              type="search"
              value={query}
              onValueChange={setQuery}
              onKeyDown={(event) => { if (event.key === "Escape") { event.currentTarget.value = ""; setQuery(""); } }}
              placeholder="搜索本会话内容…"
              aria-label="搜索本会话内容"
            />
            {query && (
              <button type="button" onClick={() => setQuery("")} aria-label="清除搜索" title="清除搜索"><Icon name="close" size={11} /></button>
            )}
          </div>
          <Command.List className="timeline-popup-list">
            <Command.Empty className="timeline-popup-empty">没有匹配的内容</Command.Empty>
            {filteredTurns.map((turn) => (
              <Command.Item
                key={turn.idx}
                value={String(turn.idx)}
                className={`timeline-popup-item${turn.idx === cursorIdx ? " cursor" : ""}${turn.idx === activeTurnIdx ? " current" : ""}`}
                onSelect={() => { scrollToMsg(turn.idx); closePopup(); }}
              >
                <span className="timeline-popup-q">{turn.question}</span>
                <span className="timeline-popup-a">{turn.answer || "（本轮没有文字回答）"}</span>
              </Command.Item>
            ))}
          </Command.List>
          <div className="timeline-popup-foot">
            <button type="button" onClick={() => { const first = turns[0]; if (first) { scrollToMsg(first.idx); closePopup(); } }}>↑ 顶部</button>
            <button type="button" onClick={() => { const last = turns[turns.length - 1]; if (last) { scrollToMsg(last.idx); closePopup(); } }}>↓ 底部</button>
            <span className="timeline-popup-hint">↑↓ 选择 · Enter 跳转 · Esc 关闭</span>
          </div>
        </Command>
      )}
    </div>
  );
}
