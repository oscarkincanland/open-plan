/**
 * 宿主能力探测（平台适配层，ADR 0024）。
 *
 * 业务代码只问「能力有没有」，不问「是不是桌面」：
 *   if (平台能力.原生文件对话框) … 而不是 if (isDesktop) …
 *
 * 浏览器形态下 preload 不注入 window.__OAW_HOST__，所有原生能力自然为 false，
 * 调用方按各自回退路径执行（<input type=file> / 服务端接口）。
 */

/**
 * Proma 壳适配（ADR 0044 / 计划 2026-11-21-002 P2）。
 * Proma preload 暴露 window.electronAPI（白名单桥），把其既有能力映射为
 * open-plan 宿主契约（__OAW_HOST__）；缺口经 guiju:select-files IPC 最小追加。
 * 注意重名陷阱：Proma 的 openFile = 系统打开（≠ open-plan 的「选择文件」）。
 */
function createPromaBridge(api) {
  return {
    isDesktop: true,
    async openFile(options) {
      // selectFiles（ADR 0044 追加）：返回 {canceled, paths}，契约一致
      if (typeof api.selectFiles === "function") {
        return api.selectFiles({
          title: options?.title,
          filters: options?.filters,
        });
      }
      return { canceled: true, paths: [] };
    },
    async openDirectory(options) {
      if (typeof api.openFolderDialog === "function") {
        const result = await api.openFolderDialog();
        return result ? { canceled: false, paths: [result.path] } : { canceled: true, paths: [] };
      }
      return { canceled: true, paths: [] };
    },
    async openPath(target, options = {}) {
      if (typeof api.systemOpenFile === "function") {
        try {
          const cwd = String(options?.cwd || "").trim();
          // candidateBasePaths 只用于相对路径解析；绝对路径仍按壳的授权范围校验。
          // open-plan 工作区不在 Proma 的工作区集合里，所以业务层优先走服务端接口，
          // 这里只作为旧版壳/接口缺失时的兜底。
          await api.systemOpenFile(String(target), undefined, cwd ? { candidateBasePaths: [cwd] } : undefined);
          return { ok: true, error: "" };
        } catch (error) {
          return { ok: false, error: String(error?.message || error) };
        }
      }
      return { ok: false, error: "宿主未提供 systemOpenFile" };
    },
    async showItemInFolder(target, options = {}) {
      if (typeof api.showItemInFolder === "function") {
        try {
          const cwd = String(options?.cwd || "").trim();
          const ok = await api.showItemInFolder(String(target), cwd ? [cwd] : undefined);
          return { ok: Boolean(ok), error: ok ? "" : "宿主未能定位该文件" };
        } catch (error) {
          return { ok: false, error: String(error?.message || error) };
        }
      }
      return { ok: false, error: "宿主未提供 showItemInFolder" };
    },
    // 系统默认浏览器打开 http(s) 链接（Proma preload 已有 openExternal，仅 http/https）。
    async openExternal(url) {
      if (typeof api.openExternal === "function") {
        try {
          await api.openExternal(String(url));
          return { ok: true, error: "" };
        } catch (error) {
          return { ok: false, error: String(error?.message || error) };
        }
      }
      return { ok: false, error: "宿主未提供 openExternal" };
    },
    // 内嵌浏览器视图边界上报：preload IPC 直达（ADR 0044 P2，与自研壳 __OAW_HOST__.browser 同构）
    browser: {
      async setBounds(key, bounds) {
        if (typeof api.browserSetBounds !== "function") return { ok: false };
        try { return await api.browserSetBounds(String(key), bounds || {}); } catch { return { ok: false }; }
      },
      async setVisible(key, visible) {
        if (typeof api.browserSetVisible !== "function") return { ok: false };
        try { return await api.browserSetVisible(String(key), visible !== false); } catch { return { ok: false }; }
      },
    },
    // 窗口尺寸（2026-12-12）：Proma preload 提供 window:get/set-content-size，
    // 映射为 open-plan 宿主契约 windowSize（与自研壳同构），设置页「页面尺寸」据此启用。
    windowSize: {
      async get() {
        if (typeof api.windowGetContentSize !== "function") return { ok: false, error: "unsupported" };
        try {
          const result = await api.windowGetContentSize();
          if (!result?.ok) return { ok: false, error: String(result?.error || "窗口尺寸读取失败") };
          return { ok: true, width: Number(result.width) || 0, height: Number(result.height) || 0 };
        } catch (error) {
          return { ok: false, error: String(error?.message || error) };
        }
      },
      async set(width, height) {
        if (typeof api.windowSetContentSize !== "function") return { ok: false, error: "unsupported" };
        try {
          const result = await api.windowSetContentSize(Number(width) || 0, Number(height) || 0);
          if (!result?.ok) return { ok: false, error: String(result?.error || "窗口尺寸设置失败") };
          return { ok: true, width: Number(result.width) || 0, height: Number(result.height) || 0 };
        } catch (error) {
          return { ok: false, error: String(error?.message || error) };
        }
      },
    },
    // 窗口控制（ADR 0044 P5：Proma 壳 frameless 窗口的标题栏承接，
    // 复用 Proma preload 既有 window:minimize/maximize/close IPC，不新增通道）
    window: {
      async minimize() {
        if (typeof api.windowMinimize !== "function") return { ok: false };
        try { await api.windowMinimize(); return { ok: true }; } catch { return { ok: false }; }
      },
      async toggleMaximize() {
        if (typeof api.windowMaximize !== "function") return { ok: false };
        try { await api.windowMaximize(); return { ok: true }; } catch { return { ok: false }; }
      },
      async close() {
        if (typeof api.windowClose !== "function") return { ok: false };
        try { await api.windowClose(); return { ok: true }; } catch { return { ok: false }; }
      },
    },
  };
}

/** 读取 preload 注入的宿主桥（不存在即浏览器形态）。 */
export function hostBridge() {
  if (typeof window === "undefined") return null;
  if (window.__OAW_HOST__) return window.__OAW_HOST__;
  const api = window.electronAPI;
  if (api && typeof api === "object" && typeof api.selectFiles === "function") {
    // 缓存适配桥，保证多次调用返回同一对象
    if (!window.__OAW_PROMA_BRIDGE__) window.__OAW_PROMA_BRIDGE__ = createPromaBridge(api);
    return window.__OAW_PROMA_BRIDGE__;
  }
  return null;
}

/** 是否桌面宿主。 */
export function isDesktopHost() {
  return Boolean(hostBridge()?.isDesktop);
}

/** 桌面窗口控制能力（仅 Proma 壳提供；浏览器形态返回 null）。 */
export function 桌面窗口控制() {
  if (!isDesktopHost()) return null;
  return hostBridge()?.window || null;
}

/**
 * 桌面窗口尺寸能力（2026-12-07-008）。
 * 与 `桌面窗口控制()` 分开命名：自研壳有系统边框，不提供 minimize/toggleMaximize/close，
 * 不能因为新增尺寸方法就触发 `桌面标题栏`；浏览器形态返回 null。
 */
export function 桌面窗口尺寸控制() {
  if (!isDesktopHost()) return null;
  const size = hostBridge()?.windowSize;
  if (!size || typeof size.get !== "function" || typeof size.set !== "function") return null;
  return size;
}

/** 能力表：每一项都是「有没有」，不是「什么形态」。 */
export const 平台能力 = {
  get 原生文件对话框() { return typeof hostBridge()?.openFile === "function"; },
  get 原生目录对话框() { return typeof hostBridge()?.openDirectory === "function"; },
  get 系统打开文件() { return typeof hostBridge()?.openPath === "function"; },
  get 文件管理器定位() { return typeof hostBridge()?.showItemInFolder === "function"; },
  /** 系统默认浏览器打开 http(s) 链接（桌面宿主走 openExternal；浏览器形态用 window.open 回退）。 */
  get 外部浏览器() { return typeof hostBridge()?.openExternal === "function"; },
  /** 桌面端内置浏览器走原生视图（无帧流）；浏览器端走系统 Edge + CDP。 */
  get 内嵌浏览器视图() { return Boolean(hostBridge()?.isDesktop && hostBridge()?.browser); },
  /** 桌面窗口内容尺寸可读写（宿主提供 windowSize 通道时才为真；浏览器与未接线的壳为 false）。 */
  get 窗口尺寸() { return typeof 桌面窗口尺寸控制()?.set === "function"; },
};

/** 宿主信息（异步，仅在桌面宿主可用）。 */
export async function 宿主信息() {
  const bridge = hostBridge();
  if (!bridge?.info) return null;
  try { return await bridge.info(); } catch { return null; }
}

/** 等待主进程下发服务地址（端口 + token），浏览器形态立即返回 null。 */
export function onHostReady(callback) {
  const bridge = hostBridge();
  if (!bridge?.onReady) return () => {};
  return bridge.onReady(callback) || (() => {});
}
