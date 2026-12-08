/**
 * Electron 主进程入口（ADR 0024「壳优先」）。
 *
 * 为什么用 CJS 而不是 ESM：Electron 33 的 ESM 主进程在加载内置 `electron`
 * 模块时会触发 `cjsPreparseModuleExports` 崩溃（`module.exports` 为 undefined），
 * 属于运行时兼容问题。改用 CJS 外壳、内部用 `await import()` 加载 ESM 的服务端，
 * 既稳定又不影响 server/ 保持 ESM。
 *
 * 职责只有四件：
 *   1. 单实例锁 + 窗口生命周期；
 *   2. 在进程内启动现有 Express 服务（见 服务宿主.mjs）；
 *   3. 通过 preload 把「服务地址 + token + 宿主能力」交给渲染进程；
 *   4. 原生能力（文件/目录对话框、系统打开）。
 *
 * 业务代码一律不在本目录：client/ 与 server/ 是唯一事实源（平台边界检查守护）。
 */

const { app, BrowserWindow, shell, dialog, ipcMain, screen } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { createEmbeddedBrowserHost } = require("./浏览器视图.cjs");

const DEV_PROJECT_DIR = path.resolve(__dirname, "..", "..");
const isPackaged = app.isPackaged;
const PROJECT_DIR = isPackaged ? path.join(process.resourcesPath, "app") : DEV_PROJECT_DIR;

const state = { service: null, window: null, splash: null, quitting: false };

/** 桌面端可写目录：Electron userData（与 server/平台/宿主信息.mjs 的约定一致）。 */
function resolveUserDataDir() {
  const dir = app.getPath("userData");
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

function resolveClientDist() {
  if (isPackaged) return path.join(PROJECT_DIR, "client", "dist");
  return path.join(DEV_PROJECT_DIR, "client", "dist");
}

/**
 * 窗口内容尺寸持久化（2026-12-07-008）。
 * 不写渲染进程 localStorage：桌面服务每次启动用随机端口，localStorage 按 origin 隔离。
 * 文件只存两个正整数；非法/损坏内容直接忽略，回落到默认 1440×920。
 */
function windowStatePath() {
  return path.join(resolveUserDataDir(), "window-state.json");
}

function readWindowState() {
  try {
    const raw = JSON.parse(fs.readFileSync(windowStatePath(), "utf8"));
    const width = Number(raw?.width);
    const height = Number(raw?.height);
    if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
    if (width < 1024 || width > 3840 || height < 640 || height > 2160) return null;
    return { width, height };
  } catch {
    return null;
  }
}

function writeWindowState(width, height) {
  const payload = JSON.stringify({ width, height, updatedAt: new Date().toISOString() });
  const target = windowStatePath();
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, payload, "utf8");
    fs.renameSync(tmp, target);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    try { fs.writeFileSync(target, payload, "utf8"); } catch {}
  }
}

/** 边框差：BrowserWindow 构造/尺寸参数与内容区之间的外框开销。 */
function windowFrameSize(win) {
  try {
    const bounds = win.getBounds();
    const content = win.getContentBounds();
    return {
      width: Math.max(0, bounds.width - content.width),
      height: Math.max(0, bounds.height - content.height),
    };
  } catch {
    return { width: 16, height: 39 };
  }
}

/** 把内容尺寸夹到当前显示器工作区（减去外框），保证外窗不越屏。 */
function clampContentSize(win, width, height) {
  const frame = windowFrameSize(win);
  let display = screen.getPrimaryDisplay();
  try {
    const bounds = win.getBounds();
    if (bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y)) {
      display = screen.getDisplayMatching(bounds);
    }
  } catch {}
  const workArea = display?.workAreaSize || display?.workArea || { width: 1920, height: 1080 };
  const maxWidth = Math.max(1024, Number(workArea.width) - frame.width - 8);
  const maxHeight = Math.max(640, Number(workArea.height) - frame.height - 8);
  return {
    width: Math.min(width, maxWidth),
    height: Math.min(height, maxHeight),
    display,
  };
}

/** 在当前显示器 workArea 内居中（不调用可能跳回主屏的 win.center()）。 */
function centerInDisplay(win, display) {
  try {
    if (!display?.workArea) return;
    const bounds = win.getBounds();
    const x = Math.round(display.workArea.x + (display.workArea.width - bounds.width) / 2);
    const y = Math.round(display.workArea.y + (display.workArea.height - bounds.height) / 2);
    win.setPosition(x, y);
  } catch {}
}

/** 窗口从最小化/全屏/最大化回到可设置尺寸的状态；只在需要时等待事件。 */
async function restoreForResize(win) {
  if (win.isFullScreen()) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; resolve(); };
      win.once("leave-full-screen", finish);
      win.setFullScreen(false);
      setTimeout(finish, 500);
    });
  }
  if (win.isMinimized()) {
    win.restore();
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  if (win.isMaximized()) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; resolve(); };
      win.once("unmaximize", finish);
      win.unmaximize();
      setTimeout(finish, 500);
    });
  }
}

/**
 * 启动页（2026-12-04 启动性能）：服务在进程内 import 需要数秒，主窗口又必须等服务
 * 就绪后才有 URL；此前这段时间用户看到的是「双击后没有任何窗口」。这里先建一个
 * 无边框小窗显示品牌与进度，主窗口 ready-to-show 后再关闭，避免空窗。
 */
function createSplashWindow() {
  const splash = new BrowserWindow({
    width: 420,
    height: 260,
    center: true,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    show: false,
    skipTaskbar: true,
    backgroundColor: "#0f1110",
    title: "Open Plan 规聚",
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  splash.once("ready-to-show", () => {
    if (!splash.isDestroyed()) splash.show();
  });
  splash.on("closed", () => {
    if (state.splash === splash) state.splash = null;
  });
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
html,body{height:100%;margin:0}
body{background:#0f1110;color:#e8eae6;font-family:"Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;display:grid;place-items:center;overflow:hidden;user-select:none}
.wrap{display:flex;flex-direction:column;align-items:center;gap:14px}
.mark{width:64px;height:64px;border-radius:18px;background:linear-gradient(145deg,rgba(212,255,79,.2),rgba(212,255,79,.04));border:1px solid rgba(212,255,79,.35);display:grid;place-items:center;font-size:26px;font-weight:700;color:#d4ff4f}
.name{font-size:15px;letter-spacing:.08em;color:rgba(232,234,230,.82)}
.bar{width:132px;height:3px;border-radius:2px;background:rgba(232,234,230,.12);overflow:hidden}
.bar i{display:block;width:40%;height:100%;background:#d4ff4f;border-radius:2px;animation:flow 1.2s ease-in-out infinite}
.tip{font-size:12px;color:rgba(232,234,230,.5)}
@keyframes flow{0%{transform:translateX(-110%)}100%{transform:translateX(360%)}}
@media (prefers-reduced-motion: reduce){.bar i{animation:none;width:100%;opacity:.6}}
</style></head><body><div class="wrap"><div class="mark">规</div><div class="name">Open Plan 规聚</div><div class="bar"><i></i></div><div class="tip">正在启动本地服务…</div></div></body></html>`;
  splash.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html)).catch(() => {});
  return splash;
}

function closeSplash() {
  const splash = state.splash;
  state.splash = null;
  if (!splash || splash.isDestroyed()) return;
  try { splash.destroy(); } catch {}
}

function createWindow(service) {
  const saved = readWindowState();
  const initialWidth = saved?.width || 1440;
  const initialHeight = saved?.height || 920;
  const win = new BrowserWindow({
    width: initialWidth,
    height: initialHeight,
    // 构造参数与设置预设都表示内容尺寸（否则首启实际约 1424×881，设置页显示“自定义”）。
    useContentSize: true,
    minWidth: 1080,
    minHeight: 720,
    show: false,
    backgroundColor: "#0f1110",
    title: "Open Plan 规聚",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webSecurity: true,
      spellcheck: false,
    },
  });

  // 启动尺寸夹取：窗口尚隐藏，先按当前屏幕工作区收紧，避免首帧超出屏幕。
  try {
    const clamped = clampContentSize(win, initialWidth, initialHeight);
    if (clamped.width !== initialWidth || clamped.height !== initialHeight) {
      win.setContentSize(clamped.width, clamped.height);
    }
    centerInDisplay(win, clamped.display);
  } catch {}

  win.once("ready-to-show", () => {
    closeSplash();
    win.show();
  });

  // 外部链接一律交给系统浏览器，禁止应用内开窗
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    const allowed = service && url.startsWith(service.url);
    if (!allowed) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });
  win.webContents.on("did-finish-load", () => {
    win.webContents.send("host:ready", {
      port: service.port,
      token: service.token,
      url: service.url,
      version: app.getVersion(),
      isPackaged,
    });
  });

  win.on("closed", () => { state.window = null; });
  return win;
}

/** 加载渲染进程：优先走服务地址（与 web 形态同源），缺构建产物则给明确指引。 */
async function loadRenderer(win, service) {
  const indexFile = path.join(resolveClientDist(), "index.html");
  if (fs.existsSync(indexFile)) {
    await win.loadURL(`${service.url}/?token=${encodeURIComponent(service.token)}`);
    return;
  }
  const hint = [
    "未找到前端构建产物：",
    indexFile,
    "",
    "请先在仓库根执行：",
    "  npm run build",
    "然后重新启动桌面端。",
  ].join("\n");
  await win.loadURL(
    "data:text/html;charset=utf-8," +
      encodeURIComponent(`<pre style="font:14px/1.7 monospace;padding:24px;white-space:pre-wrap">${hint}</pre>`),
  );
}

/** 原生能力：只暴露白名单方法（渲染进程拿不到 ipcRenderer 本体）。 */
function registerNativeBridges() {
  ipcMain.handle("native:openFile", async (_event, options = {}) => {
    const opts = options || {};
    const result = await dialog.showOpenDialog(state.window, {
      properties: opts.directory ? ["openDirectory"] : ["openFile"],
      filters: opts.filters || undefined,
      title: opts.title || "选择文件",
      defaultPath: opts.defaultPath || undefined,
    });
    return { canceled: result.canceled, paths: result.filePaths || [] };
  });
  ipcMain.handle("native:openPath", async (_event, target) => {
    if (typeof target !== "string" || !target) return { ok: false, error: "路径为空" };
    const error = await shell.openPath(target);
    return error ? { ok: false, error } : { ok: true };
  });
  ipcMain.handle("native:showItem", async (_event, target) => {
    if (typeof target !== "string" || !target) return { ok: false };
    shell.showItemInFolder(target);
    return { ok: true };
  });
  // 内嵌浏览器视图：渲染进程上报面板矩形与可见性（ADR 0024 §6）
  ipcMain.handle("browser:setBounds", async (_event, payload = {}) => {
    if (!state.browserHost) return { ok: false, error: "browser host not ready" };
    try {
      return { ok: await state.browserHost.setBounds(payload.key || "", payload.bounds || {}) };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  });
  ipcMain.handle("browser:setVisible", async (_event, payload = {}) => {
    if (!state.browserHost) return { ok: false };
    try {
      return { ok: await state.browserHost.setVisible(payload.key || "", payload.visible !== false) };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  });
  // 窗口内容尺寸（2026-12-07-008）：与既有 window:* 标题栏通道分开，避免自研壳被误判为可自绘标题栏。
  ipcMain.handle("window:getContentSize", async () => {
    const win = state.window;
    if (!win || win.isDestroyed()) return { ok: false, error: "window not ready" };
    try {
      const [width, height] = win.getContentSize();
      return { ok: true, width, height };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  });
  ipcMain.handle("window:setContentSize", async (_event, payload = {}) => {
    const win = state.window;
    if (!win || win.isDestroyed()) return { ok: false, error: "window not ready" };
    const width = Number(payload?.width);
    const height = Number(payload?.height);
    if (!Number.isInteger(width) || !Number.isInteger(height)) return { ok: false, error: "invalid-size" };
    if (width < 1024 || width > 3840 || height < 640 || height > 2160) return { ok: false, error: "out-of-range" };
    try {
      await restoreForResize(win);
      const clamped = clampContentSize(win, width, height);
      win.setContentSize(clamped.width, clamped.height);
      centerInDisplay(win, clamped.display);
      const [actualWidth, actualHeight] = win.getContentSize();
      writeWindowState(actualWidth, actualHeight);
      return { ok: true, width: actualWidth, height: actualHeight };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  });
  ipcMain.handle("native:info", async () => ({
    browserDriver: "embedded",
    platform: process.platform,
    version: app.getVersion(),
    userData: resolveUserDataDir(),
    resources: isPackaged ? process.resourcesPath : DEV_PROJECT_DIR,
  }));
}

/** 在进程内启动服务（ESM 动态导入，保证 env 先就位）。 */
async function bootService() {
  const entry = path.join(PROJECT_DIR, "server", "服务入口.mjs");
  const mod = await import(pathToFileURL(entry).href);
  return mod.startDesktopService({
    projectDir: PROJECT_DIR,
    userDataDir: resolveUserDataDir(),
    resourcesDir: isPackaged ? process.resourcesPath : DEV_PROJECT_DIR,
    clientDist: resolveClientDist(),
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (state.window) {
      if (state.window.isMinimized()) state.window.restore();
      state.window.focus();
    }
  });

  app.whenReady().then(async () => {
    registerNativeBridges();
    // 先出启动页，再等进程内服务完成模块加载与监听，避免「双击后无窗口」。
    state.splash = createSplashWindow();
    try {
      state.service = await bootService();
    } catch (error) {
      closeSplash();
      dialog.showErrorBox("服务启动失败", String((error && (error.stack || error.message)) || error));
      app.quit();
      return;
    }
    state.window = createWindow(state.service);
    // 注入浏览器原生视图宿主：服务侧的 browser_* 工具将改用内嵌视图（无帧流）
    try {
      state.browserHost = createEmbeddedBrowserHost({ getWindow: () => state.window });
      const driverMod = await import(pathToFileURL(path.join(PROJECT_DIR, "server", "平台", "浏览器驱动.mjs")).href);
      driverMod.installEmbeddedBrowserHost(state.browserHost);
    } catch (error) {
      console.warn("[desktop] 内嵌浏览器宿主注入失败，将回退系统浏览器驱动：", String((error && error.message) || error));
    }
    try {
      await loadRenderer(state.window, state.service);
    } catch (error) {
      // 服务已就绪但页面加载失败：让出启动页并显示窗口，错误提示交给页面自身。
      closeSplash();
      if (state.window && !state.window.isDestroyed()) state.window.show();
      console.warn("[desktop] 渲染进程加载失败：", String((error && error.message) || error));
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("activate", () => {
    if (!state.window && state.service) state.window = createWindow(state.service);
  });

  app.on("before-quit", async (event) => {
    if (state.quitting) return;
    event.preventDefault();
    state.quitting = true;
    try { if (state.browserHost) await state.browserHost.disposeAll(); } catch {}
    try { if (state.service) await state.service.stop(); } catch {}
    app.exit(0);
  });
}
