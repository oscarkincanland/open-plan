import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Icon from "./Icon.jsx";
import 提示气泡 from "./提示气泡.jsx";
import { browserClose, browserDevtools, browserFullpage, browserInput, browserOpen, browserPdf, browserReset, browserState, browserStreamPause, getTabId } from "../api.js";
import { acquireStream, waitForStreamSlot } from "../长连接预算.js";
import { flag } from "../运行开关.js";
import { setBrowserStreamState } from "../浏览器联动.js";
import { BROWSER_STEP_VERBS, browserStepHost, formatClock } from "../浏览器动作.js";
import { 是内嵌浏览器视图, 浏览器会话键, 上报视图边界, 设置视图可见 } from "../平台/内嵌浏览器.js";
import { 用外部浏览器打开 } from "../平台/外部打开.js";

// 只有「启动 / profile 锁 / CDP 归属」这类异常才值得重置浏览器；
// 导航失败、URL 无效、用户接管都不应销毁标签与登录态。
const RECOVERABLE_BROWSER_CODES = new Set(["BROWSER_LAUNCH_FAILED", "BROWSER_NOT_FOUND", "BROWSER_OWNERSHIP_MISMATCH", "BROWSER_CDP_UNAVAILABLE"]);
const RECOVERABLE_BROWSER_PATTERN = /退出码 21|单例锁|用户数据目录被其他浏览器进程占用|CDP 端点不可用|DevToolsActivePort/;

function openError(result, fallback) {
  const error = new Error(result?.error || fallback);
  error.code = result?.code || "";
  return error;
}

function isRecoverableBrowserError(error) {
  if (RECOVERABLE_BROWSER_CODES.has(String(error?.code || ""))) return true;
  return RECOVERABLE_BROWSER_PATTERN.test(String(error?.message || ""));
}

/**
 * 内置浏览器面板（独立侧栏，与右栏工作产物面板并列）
 *
 * - Agent 调用 browser_* 写操作工具时，画面以帧流（CDP screencast）实时显示在这里；
 * - 用户可直接在画面上点击、输入，随时接管（登录、验证码等）；
 * - 只在有活动会话时建立帧流连接，避免空跑。
 */
/**
 * 地址栏输入解析：URL 原样打开；域名自动补 https://；其余内容当作搜索词走必应搜索。
 */
function resolveTarget(draft) {
  const value = String(draft || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  if (/^localhost(:\d+)?([/?#].*)?$/i.test(value)) return `http://${value}`;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(value)) return `https://${value}`;
  return `https://cn.bing.com/search?q=${encodeURIComponent(value)}`;
}

export default function BrowserPanel({ clientId, threadId, visible = true, fullscreen = false, onToggleFullscreen }) {
  const [state, setState] = useState({ active: false, url: "", title: "", loading: false, viewport: { width: 1280, height: 800 }, hasFrame: false, ownership: null, actions: [], actionTotal: 0, actionSites: [] });
  const [tabs, setTabs] = useState([]);
  const [hasFrame, setHasFrame] = useState(false);
  const [frameSize, setFrameSize] = useState({ width: 0, height: 0 });
  const [urlDraft, setUrlDraft] = useState("");
  const [openDraft, setOpenDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [actionsOpen, setActionsOpen] = useState(false);
  const [connected, setConnected] = useState(false);
  const imgRef = useRef(null);
  const viewRef = useRef(null);
  const keyboardRef = useRef(null);
  const composingRef = useRef(false);
  const sourceRef = useRef(null);
  // 画面是否已出现：img 元素只在有帧后渲染，监听器必须等它挂载后再绑定；
  // 用布尔值而不是帧字符串做依赖，避免每帧导致监听器反复重建、拖拽状态被重置。
  // 操作记录：只展示数据（站点 chip + 逐条动作），收起态不写摘要。
  const actions = Array.isArray(state.actions) ? state.actions : [];
  const actionSites = Array.isArray(state.actionSites) ? state.actionSites : [];
  const actionTotal = Number(state.actionTotal) || 0;

  // 帧流走 Blob URL + rAF 合并：每帧只更新 <img>.src，不再 setState，
  // 避免 8–15fps 的帧数据触发整个面板 reconcile。
  const frameUrlBacklogRef = useRef([]);
  const frameUrlRef = useRef(null);
  const pendingFrameRef = useRef(null);
  const pendingFrameUrlRef = useRef(null);
  const frameRafRef = useRef(0);
  const applyFrame = useCallback((base64) => {
    if (!base64) return;
    pendingFrameRef.current = base64;
    if (frameRafRef.current) return;
    frameRafRef.current = window.requestAnimationFrame(() => {
      frameRafRef.current = 0;
      const data = pendingFrameRef.current;
      pendingFrameRef.current = null;
      if (!data) return;
      let url = "";
      try {
        const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
        url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
      } catch { return; }
      frameUrlBacklogRef.current.push(url);
      while (frameUrlBacklogRef.current.length > 3) {
        URL.revokeObjectURL(frameUrlBacklogRef.current.shift());
      }
      frameUrlRef.current = url;
      if (imgRef.current) {
        imgRef.current.src = url;
      } else {
        pendingFrameUrlRef.current = url;
        setHasFrame(true);
      }
    });
  }, []);
  useEffect(() => {
    if (!hasFrame) return;
    const url = pendingFrameUrlRef.current;
    if (!url) return;
    pendingFrameUrlRef.current = null;
    if (imgRef.current) imgRef.current.src = url;
  }, [hasFrame]);
  const clearFrames = useCallback(() => {
    if (frameRafRef.current) window.cancelAnimationFrame(frameRafRef.current);
    frameRafRef.current = 0;
    pendingFrameRef.current = null;
    pendingFrameUrlRef.current = null;
    frameUrlRef.current = null;
    for (const url of frameUrlBacklogRef.current) URL.revokeObjectURL(url);
    frameUrlBacklogRef.current = [];
    if (imgRef.current) imgRef.current.removeAttribute("src");
    setHasFrame(false);
  }, []);

  // 桌面宿主：页面由 Electron WebContentsView 原生渲染（ADR 0024 §6）。
  // 前端不再接收帧，改为把面板矩形与可见性上报给主进程；web 形态下全部为 no-op。
  // 能力存在还不够：服务端 Page.enable 失败会回退 system，以 state.driver 为准。
  const 内嵌能力 = useMemo(() => 是内嵌浏览器视图(), []);
  const 内嵌视图 = 内嵌能力 && state.driver === "embedded";
  const 会话键 = useMemo(() => 浏览器会话键(clientId, threadId), [clientId, threadId]);
  useEffect(() => {
    if (!内嵌视图) return undefined;
    const node = viewRef.current;
    if (!node) return undefined;
    let last = "";
    let timer = null;
    const report = () => {
      const rect = node.getBoundingClientRect();
      const payload = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        preset: state.device?.preset || "responsive",
        deviceWidth: Number(state.device?.width) || 0,
        deviceHeight: Number(state.device?.height) || 0,
        dpr: Number(state.device?.dpr) || 1,
        mobile: Boolean(state.device?.mobile),
        touch: Boolean(state.device?.touch),
        orientation: state.device?.orientation === "landscape" ? "landscape" : "portrait",
      };
      const signature = `${payload.x},${payload.y},${payload.width},${payload.height},${payload.preset},${payload.deviceWidth},${payload.deviceHeight},${payload.dpr},${payload.mobile},${payload.touch},${payload.orientation}`;
      if (signature === last) return;
      last = signature;
      void 上报视图边界(会话键, payload);
    };
    const schedule = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(report, 80);
    };
    report();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (observer) observer.observe(node);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    return () => {
      if (timer) window.clearTimeout(timer);
      if (observer) observer.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, [内嵌视图, 会话键, state.active, state.device?.height, state.device?.preset, state.device?.width, fullscreen]);

  // 可见性同步：面板切走/页面隐藏/全屏遮罩/模块页（设置、地图、知识库等）出现时把原生视图藏起来，
  // 避免原生 WebContentsView 永远盖在 DOM 之上（2026-12-12 用户反馈：设置页被浏览器窗口遮住）。
  useEffect(() => {
    if (!内嵌视图) return undefined;
    const sync = () => {
      const hidden = typeof document !== "undefined" && document.hidden;
      const modal = typeof document !== "undefined" && document.querySelector(".pending-modal-mask, .fb-confirm-mask, .module-view");
      void 设置视图可见(会话键, visible && !hidden && !modal && state.active);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    const observer = typeof MutationObserver !== "undefined"
      ? new MutationObserver(sync)
      : null;
    if (observer) observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      document.removeEventListener("visibilitychange", sync);
      observer?.disconnect();
      void 设置视图可见(会话键, false);
    };
  }, [内嵌视图, 会话键, visible, state.active]);
  // 卸载时兜底回收：帧流仍活跃时卸载组件，rAF 与 Blob URL 都要清理。
  useEffect(() => () => {
    if (frameRafRef.current) window.cancelAnimationFrame(frameRafRef.current);
    frameRafRef.current = 0;
    pendingFrameRef.current = null;
    pendingFrameUrlRef.current = null;
    for (const url of frameUrlBacklogRef.current) URL.revokeObjectURL(url);
    frameUrlBacklogRef.current = [];
  }, []);

  // Agent 虚拟鼠标：Agent 的点击/输入/滚动等操作以事件流下发，这里叠加显示，与用户鼠标区分。
  const [agentAction, setAgentAction] = useState(null);
  const [agentPoint, setAgentPoint] = useState({ nx: 0.5, ny: 0.5 });
  const [agentVisible, setAgentVisible] = useState(false);
  // B1（2026-11-29 P0）：Agent 写操作期间面板呼吸光；只依赖 agent-action，1.2s 无新动作熄灭。
  const [agentOperating, setAgentOperating] = useState(false);
  const agentOperatingTimerRef = useRef(null);
  const [imgBox, setImgBox] = useState(null); // 帧画面相对 .browser-view 的像素位置，用于叠加定位
  const agentSeqRef = useRef(0);
  const agentHideTimerRef = useRef(null);

  // B2（2026-11-29 P0）：缩放按标签记忆（仅客户端画面，不改服务端页面 zoom）。
  const [zoomByTab, setZoomByTab] = useState({});
  const activeTabId = useMemo(() => String((tabs || []).find((tab) => tab.active)?.id || "__single__"), [tabs]);
  const activeTab = useMemo(() => (tabs || []).find((tab) => tab.active) || null, [tabs]);
  // 外部打开用「当前激活标签」的地址：state.url 走 SSE 异步广播，切标签瞬间可能还是旧页。
  // 服务端已对 tabs[].url 做 token 脱敏；含 *** 的导出视图不允许交给系统浏览器。
  const externalUrl = String(activeTab?.url || state.url || "");
  const externalOpenable = useMemo(() => {
    const value = externalUrl;
    return /^https?:\/\//i.test(value)
      && !value.includes("***")
      && !state.navigation?.failed
      && !/^页面加载失败/.test(String(state.error || ""));
  }, [externalUrl, state.navigation, state.error]);
  // 桌面壳是否已实现 DevTools：旧壳没有 devtoolsAvailable 字段，按 embedded 保守禁用。
  const devtoolsAvailable = state.devtoolsAvailable === true
    || (state.devtoolsAvailable === undefined && state.driver !== "embedded");
  const exportTabId = activeTab?.id && activeTab.id !== "__single__" ? activeTab.id : "";
  const zoomKey = activeTabId;
  const zoom = Math.min(2, Math.max(0.5, Number(zoomByTab[zoomKey]) || 1));
  const setZoom = useCallback((next) => {
    setZoomByTab((value) => {
      const clamped = Math.min(2, Math.max(0.5, Math.round(Number(next) * 100) / 100));
      if (clamped === 1) {
        const copy = { ...value };
        delete copy[zoomKey];
        return copy;
      }
      return { ...value, [zoomKey]: clamped };
    });
  }, [zoomKey]);

  // 设备视口：按会话记忆（Emulation 作用于当前页面目标；切标签由服务端重放）。
  // 预设列表由服务端 state.devices 下发，前端不维护第二份宽高。
  const [viewportPreset, setViewportPreset] = useState("responsive");
  const [viewportOrientation, setViewportOrientation] = useState("portrait");
  const devices = Array.isArray(state.devices) ? state.devices : [];
  const viewportToastTimerRef = useRef(null);
  const viewportTouchedRef = useRef(false);
  // 其他客户端改了设备时，本地未手动选择过则跟随服务端。
  useEffect(() => {
    if (viewportTouchedRef.current) return;
    const preset = state.device?.preset;
    if (!preset) return;
    setViewportPreset(preset);
    setViewportOrientation(state.device?.orientation === "landscape" ? "landscape" : "portrait");
  }, [state.device?.orientation, state.device?.preset]);

  const addressEditingRef = useRef(false);
  const inputQueueRef = useRef(Promise.resolve());

  // 先读取状态，再订阅帧流；这样用户切回“浏览器”页签时不会先看到旧的未启动状态。
  // T1（visible）：画布标签不是激活页时断开帧流（隐藏 ≠ 停挂载），复用同一 effect 的清理
  // 逻辑释放长连接槽位——服务端订阅数归 0 后会自动停 screencast，切回时重新走订阅路径。
  useEffect(() => {
    if (!clientId || !visible) return undefined;
    let stopped = false;
    let source = null;
    let retryTimer = null;
    let retryCount = 0;
    let slot = null;
    let cancelWaiting = null;

    const syncState = async () => {
      try {
        const result = await browserState(clientId, threadId || "");
        if (!stopped && result?.state) {
          setState((previous) => ({ ...previous, ...result.state }));
          if (result.state.frameSize) {
            const { width, height } = result.state.frameSize;
            setFrameSize((previous) => previous.width === width && previous.height === height ? previous : { width, height });
          }
        }
      } catch {}
    };

    const connect = () => {
      if (stopped) return;
      const params = new URLSearchParams({ client: clientId, tab: getTabId(), thread: threadId || "", frames: "1" });
      source = new EventSource(`/api/browser/stream?${params.toString()}`);
      slot?.attach(() => source?.close());
      sourceRef.current = source;
      source.onopen = () => { retryCount = 0; setConnected(true); setBrowserStreamState("ok"); };
      source.onerror = () => {
        setConnected(false);
        setBrowserStreamState("reconnecting"); // O-P8：向对话工具卡广播重连状态（对账提示用）
        try { source.close(); } catch {}
        if (!stopped) {
          const delay = Math.min(10000, 1000 * (2 ** Math.min(retryCount, 3)));
          retryCount += 1;
          retryTimer = setTimeout(connect, delay);
        }
      };
      source.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data || "{}");
          if (payload.type === "state") {
            setState((previous) => ({ ...previous, ...(payload.data || {}) }));
            if (payload.data?.frameSize) {
              const { width, height } = payload.data.frameSize;
              setFrameSize((previous) => previous.width === width && previous.height === height ? previous : { width, height });
            }
          } else if (payload.type === "actions") {
            // 操作记录只推数据，不拼摘要句。
            setState((previous) => ({
              ...previous,
              actions: Array.isArray(payload.data?.actions) ? payload.data.actions : [],
              actionTotal: Number(payload.data?.total) || 0,
              actionSites: Array.isArray(payload.data?.sites) ? payload.data.sites : [],
            }));
          } else if (payload.type === "tabs") {
            setTabs(Array.isArray(payload.data?.tabs) ? payload.data.tabs : []);
          } else if (payload.type === "frame" && payload.data?.data) {
            applyFrame(payload.data.data);
            if (payload.data.width && payload.data.height) {
              const { width, height } = payload.data;
              setFrameSize((previous) => previous.width === width && previous.height === height ? previous : { width, height });
            }
          } else if (payload.type === "agent-action") {
            const data = payload.data || {};
            if (Number.isFinite(data.nx) && Number.isFinite(data.ny)) setAgentPoint({ nx: data.nx, ny: data.ny });
            setAgentAction({ ...data, seq: ++agentSeqRef.current });
            setAgentVisible(true);
            setAgentOperating(true);
            if (agentHideTimerRef.current) clearTimeout(agentHideTimerRef.current);
            agentHideTimerRef.current = setTimeout(() => setAgentVisible(false), 6000);
            // B1：1.2s 无新动作 → 熄灭呼吸光；用户空闲时把焦点还给输入框（不抢正在输入/选中文本）。
            if (agentOperatingTimerRef.current) clearTimeout(agentOperatingTimerRef.current);
            agentOperatingTimerRef.current = setTimeout(() => {
              setAgentOperating(false);
              try {
                const active = document.activeElement;
                const tag = String(active?.tagName || "").toLowerCase();
                const inInput = ["input", "textarea", "select"].includes(tag) || active?.isContentEditable === true;
                const hasSelection = String(window.getSelection?.()?.toString?.() || "").trim().length > 0;
                const floating = document.querySelector(".pending-modal-mask, .fb-confirm-mask, .composer-panel, .mention-menu");
                if (!inInput && !hasSelection && !floating) {
                  window.dispatchEvent(new CustomEvent("oaw:focus-composer", { detail: { source: "browser" } }));
                }
              } catch {}
            }, 1200);
          } else if (payload.type === "closed") {
            clearFrames();
            setFrameSize({ width: 0, height: 0 });
            setTabs([]);
            setAgentOperating(false);
            setState((previous) => ({ ...previous, active: false, hasFrame: false, actions: [], actionTotal: 0, actionSites: [] }));
          }
        } catch {}
      };
    };

    // 帧流是可放弃的长连接：此槽位不够时宁可不连（保持"等待连接"），
    // 也不能挤掉对话流/全局事件流，或把切工作区这类控制面请求堵死。
    const start = () => {
      if (stopped) return;
      slot = acquireStream("browser-frames", { priority: 3, label: "浏览器帧流" });
      if (!slot) {
        setConnected(false);
        cancelWaiting = waitForStreamSlot(() => {
          cancelWaiting = null;
          start();
        });
        return;
      }
      connect();
    };

    void syncState();
    start();

    return () => {
      stopped = true;
      try { source?.close(); } catch {}
      if (retryTimer) clearTimeout(retryTimer);
      if (agentHideTimerRef.current) clearTimeout(agentHideTimerRef.current);
      if (agentOperatingTimerRef.current) clearTimeout(agentOperatingTimerRef.current);
      cancelWaiting?.();
      sourceRef.current = null;
      slot?.release();
      setBrowserStreamState("idle");
    };
  }, [applyFrame, clearFrames, clientId, threadId, visible]);

  // B3（OAW_BROWSER_ADAPTIVE_STREAM，默认关）：面板所在页面不可见或画布标签非激活时暂停推流，回可见即恢复。
  useEffect(() => {
    if (!clientId || !flag("browserAdaptiveStream")) return undefined;
    const notify = () => {
      browserStreamPause({ client: clientId, thread: threadId || "", paused: document.hidden || !visible }).catch(() => {});
    };
    document.addEventListener("visibilitychange", notify);
    // visible 变化时立即同步一次：仅 document.hidden 无法感知画布标签切换
    if (!visible) notify();
    return () => {
      document.removeEventListener("visibilitychange", notify);
      browserStreamPause({ client: clientId, thread: threadId || "", paused: false }).catch(() => {});
    };
  }, [clientId, threadId, visible]);

  // 所有 CDP 输入都经过同一条队列，保证 down → move → up、滚轮和键盘不会乱序。
  const queueBrowserInput = useCallback((payload) => {
    const run = inputQueueRef.current
      .catch(() => {})
      .then(() => browserInput({ client: clientId, thread: threadId || "", ...payload }));
    inputQueueRef.current = run.catch(() => {});
    return run;
  }, [clientId, threadId]);

  // 切换设备视口：只改 Emulation 视口，不重载页面；预设列表来自服务端。
  const applyViewport = useCallback((preset, orientation = viewportOrientation) => {
    const nextPreset = devices.some((item) => item.id === preset) ? preset : "responsive";
    const nextOrientation = orientation === "landscape" ? "landscape" : "portrait";
    viewportTouchedRef.current = true;
    setViewportPreset(nextPreset);
    setViewportOrientation(nextOrientation);
    const rect = viewRef.current?.getBoundingClientRect();
    const payload = { action: "resize", preset: nextPreset, orientation: nextOrientation };
    if (nextPreset === "responsive") {
      if (rect?.width) payload.width = Math.max(320, Math.floor(rect.width));
      if (rect?.height) payload.height = Math.max(240, Math.floor(rect.height));
      payload.touch = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)")?.matches === true;
    }
    queueBrowserInput(payload).catch(() => {});
    const meta = devices.find((item) => item.id === nextPreset);
    const label = meta?.label || nextPreset;
    setMessage(nextPreset === "responsive" ? "已切回自适应视口" : `${label} · ${nextOrientation === "landscape" ? "横屏" : "竖屏"}`);
    if (viewportToastTimerRef.current) clearTimeout(viewportToastTimerRef.current);
    viewportToastTimerRef.current = setTimeout(() => setMessage(""), 1500);
  }, [devices, queueBrowserInput, viewportOrientation]);

  useEffect(() => {
    if (!addressEditingRef.current) setUrlDraft(state.url || "");
  }, [state.url]);

  const send = useCallback(async (payload) => {
    setBusy(true);
    setMessage("");
    try {
      const result = await queueBrowserInput(payload);
      if (result?.ok === false) setMessage(result.error || "操作失败");
      // 归属由服务端 ownership 驱动（state.ownership → userOwns），交互后不再做本地布尔置位。
    } catch (error) {
      setMessage(String(error.message || error));
    } finally {
      setBusy(false);
    }
  }, [queueBrowserInput]);

  const openUrl = useCallback(async (url) => {
    // 空地址表示「打开导航页」：服务端 browserOpen 会把空串解析成 /browser-home。
    const raw = String(url ?? "").trim();
    const target = raw ? resolveTarget(raw) : "";
    if (raw && !target) return;
    setBusy(true);
    setMessage("");
    const applyState = (result) => {
      if (result?.state) setState((previous) => ({ ...previous, ...result.state }));
      // 回填服务端解析后的最终地址：空 URL（导航页）与重定向都靠这里，
      // 否则复用一个已停在导航页的会话时 state.url 不变，草稿会被清空。
      const resolved = String(result?.state?.url || target || "");
      setOpenDraft(resolved);
      addressEditingRef.current = false;
      setUrlDraft(resolved);
    };
    try {
      const result = await browserOpen(clientId, threadId || "", target);
      if (result?.ok === false) throw openError(result, "打开网页失败");
      applyState(result);
    } catch (error) {
      // 只在「已识别的启动/profile 锁异常」时重置浏览器（杀孤儿 + 清锁 + 重试一次）。
      // 普通导航失败、URL 无效、用户接管等情况必须保留当前标签与登录态，不能销毁会话。
      if (!isRecoverableBrowserError(error)) {
        setMessage(String(error?.message || error));
        return;
      }
      try {
        setMessage("正在修复浏览器环境…");
        await browserReset(clientId, threadId || "");
        const retry = await browserOpen(clientId, threadId || "", target);
        if (retry?.ok === false) throw openError(retry, "打开网页失败");
        applyState(retry);
      } catch (retryError) {
        setMessage(String(retryError?.message || retryError || error?.message || error));
      }
    } finally {
      setBusy(false);
    }
  }, [clientId, threadId]);

  // 页面页签并入顶部画布页签行：slot 由 App 在 browserOpen 时常驻渲染，
  // 非激活时只加 hidden class；这里用 layout effect 在绘制前拿到节点，避免首帧闪回。
  const [pageTabSlot, setPageTabSlot] = useState(null);
  useLayoutEffect(() => {
    if (!visible) return;
    setPageTabSlot(document.getElementById("canvas-browser-tabs-slot"));
  }, [visible]);

  // 归一化坐标：不受帧缩放与设备像素比影响，由服务端按真实视口换算
  const normalizedPoint = useCallback((event) => {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const sourceWidth = Number(frameSize.width) || Number(state.viewport?.width) || 1440;
    const sourceHeight = Number(frameSize.height) || Number(state.viewport?.height) || 900;
    const scale = Math.max(rect.width / sourceWidth, rect.height / sourceHeight);
    const renderedWidth = sourceWidth * scale;
    const renderedHeight = sourceHeight * scale;
    const cropX = Math.max(0, (renderedWidth - rect.width) / 2);
    const cropY = Math.max(0, (renderedHeight - rect.height) / 2);
    const localX = (event.clientX - rect.left) + cropX;
    const localY = (event.clientY - rect.top) + cropY;
    return {
      nx: Math.max(0, Math.min(1, localX / renderedWidth)),
      ny: Math.max(0, Math.min(1, localY / renderedHeight)),
    };
  }, [frameSize.height, frameSize.width, state.viewport?.height, state.viewport?.width]);

  // 让 Chromium 的 CSS viewport 跟右侧栏同步，网页本身按真实面板宽度排版，
  // 避免把固定 1440×900 的截图硬塞进窄栏后再裁切/放大。
  useEffect(() => {
    const node = viewRef.current;
    if (!node || !state.active || typeof ResizeObserver === "undefined") return undefined;
    // 固定设备预设不跟随面板尺寸；切回自适应时再重新绑定。
    if (viewportPreset !== "responsive") return undefined;
    let timer = null;
    let last = "";
    const resize = () => {
      const rect = node.getBoundingClientRect();
      const width = Math.max(320, Math.floor(rect.width));
      const height = Math.max(240, Math.floor(rect.height));
      const signature = `${width}x${height}`;
      if (!width || !height || signature === last) return;
      last = signature;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        queueBrowserInput({
          action: "resize",
          preset: "responsive",
          width,
          height,
          touch: typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)")?.matches === true,
        }).catch(() => {});
      }, 120);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    resize();
    return () => {
      observer.disconnect();
      if (timer) window.clearTimeout(timer);
    };
  }, [queueBrowserInput, state.active, viewportPreset]);

  // 指针接管：鼠标走 pointer 动作，触控走 touch 动作；按下 → 拖动 → 抬起。
  const dragRef = useRef({ active: false, pointerType: "mouse", lastSentAt: 0, pointerId: null });
  const sendPointer = useCallback((phase, point, pointerType = "mouse") => {
    if (pointerType === "touch") {
      const touchPhase = phase === "down" ? "start" : phase === "up" ? "end" : "move";
      return queueBrowserInput({ action: "touch", phase: touchPhase, nx: point.nx, ny: point.ny });
    }
    return queueBrowserInput({ action: "pointer", phase, pointerType: "mouse", nx: point.nx, ny: point.ny });
  }, [queueBrowserInput]);
  useEffect(() => {
    const img = imgRef.current;
    if (!img || !state.active) return undefined;
    const onDown = (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      // 触屏不抢键盘焦点，避免软键盘自动弹出；鼠标保持点击后可直输。
      if (event.pointerType !== "touch") {
        try { img.focus({ preventScroll: true }); keyboardRef.current?.focus({ preventScroll: true }); } catch {}
      }
      const point = normalizedPoint(event);
      if (!point) return;
      dragRef.current.active = true;
      dragRef.current.pointerType = event.pointerType || "mouse";
      dragRef.current.pointerId = event.pointerId;
      dragRef.current.lastSentAt = Date.now();
      try { img.setPointerCapture?.(event.pointerId); } catch {}
      sendPointer("down", point, dragRef.current.pointerType);
    };
    const onMove = (event) => {
      if (!dragRef.current.active) return;
      if (dragRef.current.pointerId !== null && event.pointerId !== dragRef.current.pointerId) return;
      const now = Date.now();
      if (now - dragRef.current.lastSentAt < 24) return;
      const point = normalizedPoint(event);
      if (!point) return;
      dragRef.current.lastSentAt = now;
      sendPointer("move", point, dragRef.current.pointerType);
    };
    const onUp = (event) => {
      if (!dragRef.current.active) return;
      if (dragRef.current.pointerId !== null && event.pointerId !== dragRef.current.pointerId) return;
      dragRef.current.active = false;
      const point = normalizedPoint(event);
      if (point) sendPointer("up", point, dragRef.current.pointerType);
      try { img.releasePointerCapture?.(event.pointerId); } catch {}
      dragRef.current.pointerId = null;
    };
    const onCancel = (event) => {
      if (!dragRef.current.active) return;
      dragRef.current.active = false;
      const point = normalizedPoint(event);
      if (point) sendPointer("up", point, dragRef.current.pointerType);
      dragRef.current.pointerId = null;
    };
    img.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      img.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      dragRef.current.active = false;
      dragRef.current.pointerId = null;
    };
    // 注意：不要把帧本身放进依赖（每帧重建监听器会重置拖拽状态）；用 hasFrame 布尔值。
  }, [state.active, hasFrame, normalizedPoint, sendPointer]);

  // 浏览器关闭 / 状态切到未启动时熄灭呼吸光（不依赖 browser_step_end）。
  useEffect(() => {
    if (!state.active) setAgentOperating(false);
  }, [state.active]);

  // 滚轮接管：把面板滚轮转发为页面滚动（节流合并，避免刷屏）
  const wheelRef = useRef({ deltaX: 0, deltaY: 0, frame: null, point: null });
  useEffect(() => {
    const img = imgRef.current;
    if (!img || !state.active) return undefined;
    const flush = () => {
      const pending = wheelRef.current;
      pending.frame = null;
      if (!pending.point || (!pending.deltaX && !pending.deltaY)) return;
      const { deltaX, deltaY, point } = pending;
      pending.deltaX = 0;
      pending.deltaY = 0;
      queueBrowserInput({ action: "wheel", nx: point.nx, ny: point.ny, deltaX, deltaY }).catch(() => {});
    };
    const onWheel = (event) => {
      // B2：Ctrl/Cmd + 滚轮 / 触控板捏合 = 面板缩放，不转发给页面。
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        setZoom(zoom + (event.deltaY < 0 ? 0.1 : -0.1));
        return;
      }
      event.preventDefault();
      const point = normalizedPoint(event);
      if (!point) return;
      const pending = wheelRef.current;
      pending.point = point;
      pending.deltaX += event.deltaX;
      pending.deltaY += event.deltaY;
      if (!pending.frame) pending.frame = window.requestAnimationFrame(flush);
    };
    img.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      img.removeEventListener("wheel", onWheel);
      if (wheelRef.current.frame) window.cancelAnimationFrame(wheelRef.current.frame);
      wheelRef.current.frame = null;
    };
  }, [state.active, hasFrame, queueBrowserInput, normalizedPoint, setZoom, zoom]);

  // 测量帧画面在面板中的实际位置，供 Agent 虚拟鼠标叠加定位（标题栏显隐、面板缩放时自动更新）
  useLayoutEffect(() => {
    const measure = () => {
      const img = imgRef.current;
      const view = viewRef.current;
      if (!img || !view) { setImgBox(null); return; }
      const imgRect = img.getBoundingClientRect();
      const viewRect = view.getBoundingClientRect();
      const next = { left: imgRect.left - viewRect.left, top: imgRect.top - viewRect.top, width: imgRect.width, height: imgRect.height };
      setImgBox((previous) => {
        if (previous
          && Math.abs(previous.left - next.left) < 0.5
          && Math.abs(previous.top - next.top) < 0.5
          && Math.abs(previous.width - next.width) < 0.5
          && Math.abs(previous.height - next.height) < 0.5) return previous;
        return next;
      });
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (observer) {
      if (imgRef.current) observer.observe(imgRef.current);
      if (viewRef.current) observer.observe(viewRef.current);
    }
    window.addEventListener("resize", measure);
    return () => {
      if (observer) observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [hasFrame, state.title, fullscreen]);

  const agentBubble = useMemo(() => {
    if (!agentAction) return "";
    const { kind } = agentAction;
    if (kind === "type") return `输入「${String(agentAction.text || "").slice(0, 40)}」`;
    if (kind === "navigate") return `打开 ${String(agentAction.url || "").replace(/^https?:\/\//, "").slice(0, 46)}`;
    if (kind === "key") return `按键 ${agentAction.key || "Enter"}`;
    if (kind === "scroll") return agentAction.direction === "up" ? "向上滚动" : "向下滚动";
    if (kind === "tab") return agentAction.action === "new" ? "新建标签页" : agentAction.action === "close" ? "关闭标签页" : "切换标签页";
    if (kind === "back") return "返回上一页";
    if (kind === "click") return agentAction.text ? `点击「${String(agentAction.text).slice(0, 28)}」` : "";
    return "";
  }, [agentAction]);

  // 键盘直输：点击画面后把本地键盘焦点交给不可见捕获层，再通过 CDP
  // Input.insertText/dispatchKeyEvent 转发到真实网页，支持中文输入法。
  const sendQuiet = useCallback((payload) => queueBrowserInput(payload), [queueBrowserInput]);
  const flushKeyboardText = useCallback((target) => {
    if (composingRef.current) return;
    const text = target.value;
    if (!text) return;
    target.value = "";
    sendQuiet({ action: "type", text });
  }, [sendQuiet]);
  const handleKeyboardKeyDown = useCallback((event) => {
    if (!state.active) return;
    const key = event.key;
    const specialKeys = ["Backspace", "Tab", "Enter", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", "Delete"];
    if (specialKeys.includes(key)) {
      event.preventDefault();
      sendQuiet({ action: "key", key });
    }
  }, [state.active, sendQuiet]);

  useEffect(() => {
    if (!state.active) return undefined;
    const onKey = (event) => {
      if ((event.ctrlKey || event.metaKey) && (event.key === "0" || event.code === "Digit0")) {
        event.preventDefault();
        setZoom(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state.active, setZoom]);

  const handleClose = useCallback(async () => {
    setBusy(true);
    try {
      const result = await browserClose(clientId, threadId || "", { force: true });
      clearFrames();
      setState((previous) => ({ ...previous, active: false }));
      setMessage(result?.closed ? "浏览器已关闭" : result?.message || "浏览器未关闭");
    } catch (error) {
      setMessage(String(error.message || error));
    } finally {
      setBusy(false);
    }
  }, [clientId, threadId]);

  // 接管/交还都走服务端：前端不再只改本地布尔值，Agent 写操作由服务端仲裁。
  const ownership = state.ownership || { owner: "agent", secondsRemaining: 0 };
  const userOwns = ownership.owner === "user";
  // O-P6：接管倒计时本地逐秒递减（服务端 state 事件到达时以最新 leaseExpiresAt 重同步），
  // 修复"lease 空闲期间显示固定秒数"的不连贯观感。
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!userOwns || !ownership.leaseExpiresAt) return undefined;
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [userOwns, ownership.leaseExpiresAt]);
  const secondsRemainingLocal = userOwns && ownership.leaseExpiresAt
    ? Math.max(0, Math.ceil((ownership.leaseExpiresAt - nowTick) / 1000))
    : (ownership.secondsRemaining || 0);

  // B4（OAW_BROWSER_FULLPAGE，默认关）：整页截图 / 整页 PDF —— 服务端 CDP 能力，前端触发下载。
  const downloadBase64 = (base64, filename, mime) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  };
  const captureFullpage = useCallback(async () => {
    setBusy(true);
    setMessage("");
    try {
      const result = await browserFullpage({ client: clientId, thread: threadId || "", tabId: exportTabId });
      if (result?.ok === false) throw new Error(result.error || "整页截图失败");
      downloadBase64(result.base64, String(result.file || "shot-full.png").split(/[\\/]/).pop(), "image/png");
      setMessage("整页 PNG 已导出并下载（同时保留在 .oaw/browser-shots/）");
    } catch (error) {
      setMessage(String(error.message || error));
    } finally {
      setBusy(false);
    }
  }, [clientId, threadId, exportTabId]);
  const exportPdf = useCallback(async () => {
    setBusy(true);
    setMessage("");
    try {
      const result = await browserPdf({ client: clientId, thread: threadId || "", tabId: exportTabId });
      if (result?.ok === false) throw new Error(result.error || "PDF 导出失败");
      downloadBase64(result.base64, String(result.file || "page.pdf").split(/[\\/]/).pop(), "application/pdf");
      setMessage("整页 PDF 已导出并下载（同时保留在 .oaw/browser-shots/）");
    } catch (error) {
      setMessage(String(error.message || error));
    } finally {
      setBusy(false);
    }
  }, [clientId, threadId, exportTabId]);

  // 在系统默认浏览器打开当前激活标签（桌面 openExternal；web window.open）。
  const openExternal = useCallback(async () => {
    if (!externalOpenable) {
      setMessage("当前页面不可在系统浏览器打开");
      return;
    }
    const result = await 用外部浏览器打开(externalUrl);
    if (!result.ok) setMessage(result.error || "系统浏览器打开失败");
  }, [externalOpenable, externalUrl]);

  // 打开调试工具：web 由系统浏览器打开 DevTools 前端；桌面由壳原生打开。
  const openDevtools = useCallback(async () => {
    if (!devtoolsAvailable) {
      setMessage("当前桌面壳版本不支持调试工具");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const result = await browserDevtools({ client: clientId, thread: threadId || "" });
      if (result?.ok === false) throw openError(result, "调试工具打开失败");
      if (result?.url) {
        const opened = await 用外部浏览器打开(result.url);
        if (!opened.ok) throw new Error(opened.error || "无法在系统浏览器打开调试工具");
        setMessage("调试工具已在系统浏览器打开");
      } else {
        setMessage("已在桌面端打开调试工具");
      }
    } catch (error) {
      setMessage(String(error.message || error));
    } finally {
      setBusy(false);
    }
  }, [clientId, threadId, devtoolsAvailable]);

  const toggleOwnership = useCallback(async () => {
    const action = userOwns ? "release" : "takeover";
    setBusy(true);
    try {
      const response = await queueBrowserInput({ action, reason: action === "release" ? "用户交还" : "用户主动接管" });
      const nextState = response?.result || response?.state;
      if (nextState) setState((previous) => ({ ...previous, ...nextState }));
      setMessage(action === "release" ? "已交还 Agent，Agent 可以继续编排网页" : "已接管：Agent 写操作会暂停，点击画面即可操作网页");
    } catch (error) {
      setMessage(String(error.message || error));
    } finally {
      setBusy(false);
    }
  }, [queueBrowserInput, userOwns]);

  const statusText = useMemo(() => {
    if (!state.active) return "未启动";
    // T5：长等待细分阶段，“在等什么”直接可见
    if (state.phase === "navigating") return "正在导航…";
    if (state.phase === "settling") return "稳定内容中…";
    if (state.phase === "waiting-condition") return "等待条件…";
    if (state.loading) return "加载中…";
    return "运行中";
  }, [state.active, state.loading, state.phase]);

  // 页面页签渲染体：既用于顶部画布页签行的 portal，也保留给后续可能的独立面板形态。
  const renderPageTabs = () => (
    <div
      className="browser-tabs browser-tabs--inline"
      role="tablist"
      aria-label="浏览器页面页签"
      // 页签在画布页签栏内部：Delete/Ctrl+W 等按键不能冒泡去关画布「浏览器」标签。
      onKeyDown={(event) => event.stopPropagation()}
    >
      {tabs.map((tab) => (
        <div
          key={tab.id}
          role="tab"
          aria-selected={tab.active}
          tabIndex={0}
          className={`browser-tab ${tab.active ? "active" : ""}`}
          onClick={() => { if (!busy && !tab.active) send({ action: "tab_switch", tabId: tab.id }); }}
          onKeyDown={(event) => {
            if (busy || tab.active) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              send({ action: "tab_switch", tabId: tab.id });
            }
          }}
          onAuxClick={(event) => {
            // 中键关闭（与桌面浏览器一致）；导出/切换期间 busy 时忽略。
            if (event.button !== 1 || busy) return;
            event.preventDefault();
            send({ action: "tab_close", tabId: tab.id });
          }}
          title={tab.url || tab.title}
        >
          <span className="browser-tab-title">{tab.title || "新标签页"}</span>
          {tab.openerId && <span className="browser-tab-newbadge" title="由页面弹窗/新窗口打开">新</span>}
          <button
            type="button"
            className="browser-tab-close"
            title="关闭标签页"
            disabled={busy}
            onClick={(event) => { event.stopPropagation(); send({ action: "tab_close", tabId: tab.id }); }}
          >✕</button>
        </div>
      ))}
      <button
        type="button"
        className="browser-tab-new"
        onClick={() => send({ action: "tab_new", url: "" })}
        disabled={busy}
        title="新建标签页（导航页）"
      >＋</button>
    </div>
  );

  if (!state.active && !hasFrame) {
    return (
      <div className="browser-panel browser-panel-idle">
        <div className="browser-idle-card">
          <div className="browser-idle-icon"><Icon name="globe" size={22} /></div>
          <div className="browser-idle-heading"><strong>Open Plan 浏览器</strong><span>Agent 与你共用的可视化网页空间</span></div>
          <p>Agent 打开网页后，画面会实时出现在这里。你可以直接点击、拖动、滚动、输入，接管登录、验证码或网页操作；地址栏输入关键词可直接搜索。</p>
          <form className="browser-idle-open" onSubmit={(event) => { event.preventDefault(); openUrl(openDraft); }}>
            <Icon name="link" size={14} />
            <input value={openDraft} onChange={(event) => setOpenDraft(event.target.value)} placeholder="输入网址或搜索内容，例如：浙江省综合交通规划" spellCheck={false} />
            <button type="submit" className="browser-primary-btn" disabled={busy || !openDraft.trim()}><Icon name="arrowRight" size={13} />打开</button>
          </form>
          <div className="browser-quick-links">
            <span>快速打开</span>
            <button type="button" onClick={() => openUrl("")} disabled={busy}>导航页</button>
            <button type="button" onClick={() => openUrl("https://cn.bing.com")} disabled={busy}>必应</button>
            <button type="button" onClick={() => openUrl("https://www.baidu.com")} disabled={busy}>百度</button>
            <button type="button" onClick={() => openUrl("https://example.com")} disabled={busy}>示例页</button>
          </div>
          <p className="browser-idle-hint">也可以直接对 Agent 说：<em>“打开浏览器，搜索浙江省综合交通规划 2026”</em></p>
          {message && <div className="browser-msg">{message}</div>}
        </div>
      </div>
    );
  }

  return (
    <div className={`browser-panel ${agentOperating && !userOwns ? "agent-active" : ""}`}>
      {/* 页面页签已并入顶部画布页签行；这里只消费 portal 目标，不在面板内重复渲染。 */}
      {pageTabSlot ? createPortal(renderPageTabs(), pageTabSlot) : null}
      <div className="browser-toolbar">
        <div className="browser-nav-actions">
          <提示气泡 label="后退"><button className="btn-icon" onClick={() => send({ action: "back" })} disabled={busy} aria-label="后退"><Icon name="back" size={14} /></button></提示气泡>
          <提示气泡 label="刷新页面"><button className="btn-icon" onClick={() => send({ action: "reload" })} disabled={busy} aria-label="刷新页面"><Icon name="refresh" size={14} /></button></提示气泡>
        </div>
        <form
          className="browser-url-form"
          onSubmit={(event) => { event.preventDefault(); if (urlDraft.trim()) openUrl(urlDraft.trim()); }}
        >
          <Icon name="lock" size={12} />
          <input
            className="browser-url-input"
            value={urlDraft}
            onChange={(event) => setUrlDraft(event.target.value)}
            onFocus={() => { addressEditingRef.current = true; }}
            onBlur={() => { addressEditingRef.current = false; }}
            placeholder="输入网址或搜索内容后回车"
            spellCheck={false}
          />
        </form>
        {devices.length > 0 && (
          <>
            <select
              className="browser-device-select"
              value={viewportPreset}
              onChange={(event) => applyViewport(event.target.value, viewportOrientation)}
              disabled={busy || !state.active}
              title="网页视口预设"
              aria-label="网页视口预设"
            >
              {devices.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
            {viewportPreset !== "responsive" && (
              <button
                type="button"
                className="browser-orientation-toggle"
                onClick={() => applyViewport(viewportPreset, viewportOrientation === "landscape" ? "portrait" : "landscape")}
                disabled={busy}
                title="切换横竖屏"
              >
                {viewportOrientation === "landscape" ? "横屏" : "竖屏"}
              </button>
            )}
          </>
        )}
        {(viewportPreset === "mobile" || viewportPreset === "tablet") && !内嵌视图 && (
          <button
            type="button"
            className="browser-keyboard-toggle"
            onClick={() => keyboardRef.current?.focus({ preventScroll: true })}
            disabled={busy}
            title="打开键盘输入"
          >键盘</button>
        )}
        <span className={`browser-status ${state.loading ? "loading" : state.active ? "active" : ""}`} title={state.error || "浏览器连接状态"}>
          <i /> {statusText}
        </span>
        {agentOperating && !userOwns && (
          <span className="browser-agent-pill" title="Agent 正在操作浏览器"><i />Agent 操作中 · 点击 / 输入 / 读取</span>
        )}
        <span className={`browser-connection ${connected ? "online" : "offline"}`}><i />{connected ? "同步中" : "重连中"}</span>
        <span className={`browser-takeover ${userOwns ? "is-user" : "is-agent"}`} title={userOwns ? `${ownership.reason || "你正在操作"}；Agent 写操作已暂停，交还或等待 ${secondsRemainingLocal}s 后自动恢复` : "Agent 可继续使用此浏览器"}>
          <i />{userOwns ? `你在操作${secondsRemainingLocal ? ` · ${secondsRemainingLocal}s` : ""}` : "Agent 可用"}
        </span>
        <button
          type="button"
          className={`browser-control-toggle ${userOwns ? "active" : ""}`}
          onClick={toggleOwnership}
          disabled={busy}
          title={userOwns ? "交还 Agent 继续操作（Agent 写操作恢复）" : "接管操作：Agent 写操作会暂停，避免与你抢焦点/误提交"}
        >
          <Icon name="cursor" size={12} />{userOwns ? "交还 Agent" : "接管操作"}
        </button>
        {/* 2026-11-25：全屏 + 关闭收进一组并贴右，窄画布换行时两颗按钮不再被拆成单独一行 */}
        <div className="browser-toolbar-tail">
          {/* 2026-12-12：四项操作统一入口。桌面端页面由原生视图渲染，DOM 浮层会被盖住，
              因此不做下拉菜单，四颗图标常驻贴右。 */}
          <提示气泡 label={externalOpenable ? "在默认浏览器中打开" : "当前页面不可在系统浏览器打开"}>
            <button
              type="button"
              className="btn-icon"
              onClick={openExternal}
              disabled={busy || !state.active || !externalOpenable}
              aria-label="在默认浏览器中打开"
              title={externalOpenable ? "在默认浏览器中打开" : "当前页面不可在系统浏览器打开"}
            >
              <Icon name="externalLink" size={14} />
            </button>
          </提示气泡>
          {flag("browserFullpage") && (
            <>
              <提示气泡 label="导出整页 PNG"><button type="button" className="btn-icon" onClick={captureFullpage} disabled={busy || !state.active} aria-label="导出整页 PNG" title="导出整页 PNG"><Icon name="image" size={14} /></button></提示气泡>
              <提示气泡 label="导出整页 PDF"><button type="button" className="btn-icon" onClick={exportPdf} disabled={busy || !state.active} aria-label="导出整页 PDF" title="导出整页 PDF"><Icon name="download" size={14} /></button></提示气泡>
            </>
          )}
          <提示气泡 label={devtoolsAvailable ? "打开调试工具" : "当前桌面壳版本不支持调试工具"}>
            <button
              type="button"
              className="btn-icon"
              onClick={openDevtools}
              disabled={busy || !state.active}
              aria-label="打开调试工具"
              title={devtoolsAvailable ? "打开调试工具" : "当前桌面壳版本不支持调试工具"}
            >
              <Icon name="tool" size={14} />
            </button>
          </提示气泡>
          <提示气泡 label={fullscreen ? "退出浏览器全屏" : "浏览器铺满工作区"}>
            <button
              type="button"
              className="browser-fullscreen-toggle"
              onClick={onToggleFullscreen}
              aria-label={fullscreen ? "退出浏览器全屏" : "浏览器铺满工作区"}
            >
              <Icon name={fullscreen ? "minimize" : "maximize"} size={14} />
            </button>
          </提示气泡>
          <提示气泡 label="关闭浏览器"><button className="btn-icon" onClick={handleClose} disabled={busy} aria-label="关闭浏览器"><Icon name="close" size={14} /></button></提示气泡>
        </div>
      </div>
      {actions.length > 0 && (
        <details
          className="browser-actions-log"
          open={actionsOpen}
          onToggle={(event) => setActionsOpen(event.currentTarget.open)}
        >
          <summary>
            <Icon name="history" size={12} /> 操作记录
            {actionTotal > 0 && <span className="bal-count">{actionTotal}</span>}
          </summary>
          {actionSites.length > 0 && (
            <div className="bal-sites">
              {actionSites.map((site) => (
                <span key={site.host} className="bal-site" title={`${site.host} · 访问 ${site.count} 次`}>
                  {site.host}{Number(site.count) > 1 ? ` ×${site.count}` : ""}
                </span>
              ))}
            </div>
          )}
          <ol className="bal-list">
            {actions.map((row, index) => (
              <li key={row.toolCallId || `${row.at}-${index}`} className={row.status === "error" ? "err" : ""}>
                <span className="bal-time">{formatClock(row.at)}</span>
                <span className="bal-verb">{BROWSER_STEP_VERBS[row.kind] || String(row.kind || "操作")}</span>
                <span className="bal-host" title={row.url || ""}>{browserStepHost(row.url)}</span>
                {row.status === "running" && <span className="bal-live" aria-label="进行中" />}
                {row.note && <span className="bal-note">{row.note}</span>}
              </li>
            ))}
          </ol>
        </details>
      )}
      {state.title && <div className="browser-title" title={state.title}>{state.title}</div>}
      <div ref={viewRef} className="browser-view" title="滚轮滚动 · Ctrl/Cmd+滚轮缩放 · 单击接管 · 按住拖动可操作滑块">
        {zoom !== 1 && <span className="browser-zoom-badge" title="Ctrl/Cmd+0 重置缩放">{Math.round(zoom * 100)}%</span>}
        {!内嵌视图 && (
          <textarea
            ref={keyboardRef}
            className="browser-keyboard-capture"
            aria-label="网页键盘输入"
            tabIndex={-1}
            onInput={(event) => flushKeyboardText(event.currentTarget)}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              flushKeyboardText(event.currentTarget);
            }}
            onKeyDown={handleKeyboardKeyDown}
          />
        )}
        {内嵌视图 ? (
          // 桌面宿主（ADR 0024 §6）：页面由 Electron WebContentsView 原生绘制在这个矩形里，
          // 前端不再接收帧，只上报矩形与可见性。下面的占位块保证布局高度正确。
          <div className="browser-embedded-host" aria-label="内嵌浏览器视图">
            <span>页面由原生视图渲染（无帧流）</span>
          </div>
        ) : hasFrame ? (
          <img
            ref={imgRef}
            alt="浏览器画面"
            draggable={false}
            style={{
              ...(frameSize.width && frameSize.height ? { aspectRatio: `${frameSize.width} / ${frameSize.height}` } : {}),
              ...(zoom !== 1 ? { transform: `scale(${zoom})`, transformOrigin: "center center" } : {}),
            }}
          />
        ) : (
          <div className="browser-placeholder"><span>{state.loading ? "正在加载网页…" : "正在获取画面…"}</span><button className="btn-sm" onClick={() => send({ action: "reload" })} disabled={busy}>重新连接</button></div>
        )}
        {state.active && agentAction && imgBox && (
          <div
            className={`browser-agent-cursor kind-${agentAction.kind} ${agentVisible ? "visible" : ""}`}
            style={{ left: imgBox.left + imgBox.width * agentPoint.nx, top: imgBox.top + imgBox.height * agentPoint.ny }}
            title={agentBubble || "Agent 正在操作"}
          >
            <span key={agentAction.seq} className="browser-agent-ripple" />
            <svg width="18" height="24" viewBox="0 0 18 24" aria-hidden="true">
              <path d="M2 1.5 L2 19.5 L6.6 15.2 L9.6 22 L12.6 20.6 L9.7 14 L16 14 Z" fill="#8b5cf6" stroke="#ffffff" strokeWidth="1.2" strokeLinejoin="round" />
            </svg>
            <span className="browser-agent-tag">Agent</span>
            {agentBubble && <span className="browser-agent-bubble">{agentBubble}</span>}
          </div>
        )}
      </div>
      <div className="browser-hint"><Icon name="cursor" size={12} /> {userOwns ? "你正在接管：Agent 写操作已暂停，点击「交还 Agent」后恢复" : "点击网页控件后直接键盘输入 · 滚轮滚动 · 按住拖动滑块/验证码 · 回车提交"}</div>
      {state.error && (
        <div className="browser-msg browser-msg-error">
          <span>{state.error}</span>
          {state.navigation?.failed && (
            <button type="button" className="btn-sm" onClick={() => send({ action: "reload" })} disabled={busy}>重试</button>
          )}
        </div>
      )}
      {message && <div className="browser-msg">{message}</div>}
    </div>
  );
}
