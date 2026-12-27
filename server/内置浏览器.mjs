import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { PROJECT_DIR } from "./workspace.mjs";
import { loadNetworkSettings } from "./Pi配置管理.mjs";
import { RUNTIME_FLAGS } from "./运行开关.mjs";
import { currentBrowserDriver, getEmbeddedBrowserHost } from "./平台/浏览器驱动.mjs";
import { redactApiToken } from "./导出鉴权.mjs";

/**
 * 内置浏览器：Agent 可直接操作的可视化浏览器。
 *
 * 实现方式（零外部依赖）：
 *   - 启动系统 Edge/Chrome（headless=new，独立 profile 保留登录态），开启 CDP；
 *   - Node 内置 WebSocket 直连页面级 CDP，执行导航 / 快照 / 点击 / 输入 / 滚动 / 截图；
 *   - Page.startScreencast 帧推送给前端面板，用户在“工作产物 → 浏览器”中实时观看并可接管。
 *
 * 观察方式与 Playwright MCP 一致：可访问性语义快照（编号元素），非像素识别。
 */

const PROFILE_DIR = process.env.OAW_BROWSER_PROFILE || path.join(PROJECT_DIR, ".oaw", "browser-profile");
const SHOT_DIR = path.join(PROJECT_DIR, ".oaw", "browser-shots");
// 导航页地址（2026-12-13）：server.listen 成功后用实际端口注入；测试可用 setBrowserHomeUrl 覆盖。
let browserHomeUrlValue = "";
function normalizeBrowserHomeUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:") return "";
    if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) return "";
    return parsed.href.replace(/\/$/, "");
  } catch {
    return "";
  }
}
browserHomeUrlValue = normalizeBrowserHomeUrl(process.env.OAW_BROWSER_HOME_URL);

/** 设置导航页地址（listen 回调 / 测试用）；非法或非回环时返回 false。 */
export function setBrowserHomeUrl(url) {
  const next = normalizeBrowserHomeUrl(url);
  if (!next) return false;
  browserHomeUrlValue = next;
  return true;
}

/** 当前导航页地址；未注入时按 PORT 推测（web 3002 / 桌面 sidecar 会在 listen 后注入）。 */
export function browserHomeUrl() {
  if (browserHomeUrlValue) return browserHomeUrlValue;
  const port = Number(process.env.PORT) || 3002;
  return `http://127.0.0.1:${port}/browser-home`;
}
// 以更接近桌面浏览器的视口启动，面板缩放时仍保持清晰的网页文字。
const VIEWPORT = { width: 1440, height: 900 };
const MAX_CAPTURE = { width: 2400, height: 1600 };
// 页面导航不能把 Agent 回合阻塞到 25 秒；超时后仍保留当前页面，
// 后续 browser_snapshot/browser_wait 类操作可以继续观察加载结果。
const NAV_TIMEOUT_MS = 8000;
// 就绪后的"内容稳定"观察窗：搜索结果页/SPA 在 readyState=complete 之后才由脚本
// 异步注入正文，不等这一段就会拿到空快照（必应首屏读不到结果即为此）。
const NAV_SETTLE_MS = 2500;
const NAV_SETTLE_POLL_MS = 200;
// 探测新文档是否已提交用 performance.timeOrigin（每个新文档必然不同），
// 比对比 URL 更可靠：重定向、跨域跳转都不会误判成"上一份文档已就绪"。
const NAV_DOC_PROBE = "({ ready: document.readyState, origin: Number(performance.timeOrigin) || 0 })";
const NAV_CONTENT_PROBE = "(() => { const body = document.body; const text = body ? body.innerText : ''; return text.length + ':' + (body ? body.getElementsByTagName('*').length : 0); })()";
// 帧流预算：以「面板可读」为先，限制质量/采样/最大边长，并给单帧设字节上限，
// 避免每帧几百 KB 的 JPEG 把 SSE、React 和浏览器主线程一起拖垮。
// 2026-11-06 基线调优（docs/plans/2026-11-06-001 T2）：面板实际显示宽度远小于 1600，
// quality 70 + 1600 宽会让内容密集页单帧达到 140–240KB（11fps ≈ 30Mbps 文本流）。
// 2026-12-10 视口适配：帧采样按设备尺寸动态计算，交互期 70ms、静止 250ms；
// 如需更高画质可用 OAW_BROWSER_FRAME_QUALITY / OAW_BROWSER_FRAME_MAX_WIDTH 覆盖。
const FRAME_INTERACTION_INTERVAL_MS = Math.max(40, Number(process.env.OAW_BROWSER_FRAME_INTERVAL) || 60);
const FRAME_IDLE_INTERVAL_MS = Math.max(FRAME_INTERACTION_INTERVAL_MS, Number(process.env.OAW_BROWSER_FRAME_IDLE_INTERVAL) || 250);
const FRAME_QUALITY = Math.min(100, Math.max(40, Number(process.env.OAW_BROWSER_FRAME_QUALITY) || 55));
const FRAME_EVERY_NTH = Math.max(1, Number(process.env.OAW_BROWSER_FRAME_EVERY_NTH) || 1);
const FRAME_MAX_WIDTH = Math.max(640, Number(process.env.OAW_BROWSER_FRAME_MAX_WIDTH) || 1600);
const FRAME_MAX_HEIGHT = Math.max(480, Number(process.env.OAW_BROWSER_FRAME_MAX_HEIGHT) || 1600);
const MAX_FRAME_BYTES = Math.max(120_000, Number(process.env.OAW_BROWSER_FRAME_MAX_BYTES) || 900_000);

// 视口预设：服务端是唯一事实来源，前端只消费 state.devices，不维护第二份宽高。
export const BROWSER_DEVICE_PRESETS = [
  { id: "responsive", label: "自适应", width: 0, height: 0, dpr: 1, mobile: false, touch: false },
  { id: "desktop", label: "桌面", width: 1440, height: 900, dpr: 1, mobile: false, touch: false },
  { id: "tablet", label: "平板", width: 820, height: 1180, dpr: 2, mobile: true, touch: true },
  { id: "mobile", label: "手机", width: 390, height: 844, dpr: 2, mobile: true, touch: true },
];

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * 归一化视口输入：preset + orientation + responsive 面板尺寸。
 * 任何情况下都不把 0 传给 Emulation；非法 preset 回退 responsive。
 */
export function normalizeBrowserViewport(input = {}, fallback = VIEWPORT) {
  const requested = String(input?.preset || "responsive");
  const preset = BROWSER_DEVICE_PRESETS.find((item) => item.id === requested) || BROWSER_DEVICE_PRESETS[0];
  const orientation = String(input?.orientation || "").toLowerCase() === "landscape" ? "landscape" : "portrait";
  if (preset.id === "responsive") {
    const width = clampNumber(Math.round(Number(input?.width) || Number(fallback?.width) || VIEWPORT.width), 320, MAX_CAPTURE.width);
    const height = clampNumber(Math.round(Number(input?.height) || Number(fallback?.height) || VIEWPORT.height), 240, MAX_CAPTURE.height);
    return {
      preset: preset.id,
      label: preset.label,
      width,
      height,
      dpr: 1,
      mobile: width < 600,
      touch: Boolean(input?.touch),
      orientation,
    };
  }
  const landscape = orientation === "landscape";
  return {
    preset: preset.id,
    label: preset.label,
    width: landscape ? preset.height : preset.width,
    height: landscape ? preset.width : preset.height,
    dpr: preset.dpr,
    mobile: preset.mobile,
    touch: preset.touch,
    orientation,
  };
}

/** 帧采样预算：按设备 CSS 尺寸 × DPR 计算，受 FRAME_MAX_* 上限约束。 */
export function deviceFrameBudget(device = {}) {
  const width = clampNumber(Number(device.width) || VIEWPORT.width, 320, MAX_CAPTURE.width);
  const height = clampNumber(Number(device.height) || VIEWPORT.height, 240, MAX_CAPTURE.height);
  const dpr = clampNumber(Number(device.dpr) || 1, 1, 3);
  return {
    maxWidth: clampNumber(Math.round(width * dpr), 320, FRAME_MAX_WIDTH),
    maxHeight: clampNumber(Math.round(height * dpr), 240, FRAME_MAX_HEIGHT),
    quality: FRAME_QUALITY,
    everyNthFrame: FRAME_EVERY_NTH,
    intervalMs: FRAME_INTERACTION_INTERVAL_MS,
    idleIntervalMs: FRAME_IDLE_INTERVAL_MS,
  };
}
const SUBSCRIBER_WATCHDOG_MS = 1500; // 面板空白时的恢复巡检间隔
const SCREENCAST_RETRY_MS = 4000; // 推流恢复的最小重试间隔
const FIRST_FRAME_GRACE_MS = 1200; // 启动推流后等待首帧的宽限期
// 操作记录：面板“操作记录”只展示数据，不做摘要。
// 明细保留最近 20 步；站点聚合单独累计（最多 50），避免长流程把最早访问的站点挤掉。
export const BROWSER_ACTION_LOG_LIMIT = 20;
export const BROWSER_SITE_LIMIT = 50;
// 控制台/异常缓冲（批次 3，方案 2026-12-12-002）：只给 Agent 只读观察页面用，
// 与面板“操作记录”相互独立；环形保留最近 N 条，单条文本截断，避免高频日志撑内存。
export const BROWSER_CONSOLE_LIMIT = 50;
export const BROWSER_CONSOLE_TEXT_MAX = 300;

const sessions = new Map(); // key -> BrowserSession
const subscribers = new Map(); // key -> Set<fn(type, data)>
// 控制台订阅只需挂一次/连接：三条启动路径都会 bindPageEvents，重复挂会重复记账。
const consoleBoundConnections = new WeakSet();

/** 某会话当前的帧流订阅者数量（前端“浏览器”面板打开时通常为 1）。 */
export function browserSubscriberCount(key) {
  const set = subscribers.get(key);
  return set ? set.size : 0;
}

// ---------- 用户接管仲裁（P1） ----------
// 用户操作浏览器时服务端持有短期 lease：期间 Agent 的写操作被拒绝并给出可解释原因，
// 用户显式交还或 lease 过期后自动恢复。前端按钮因此不再是“只改本地布尔值”。
const USER_TAKEOVER_LEASE_MS = Math.max(30_000, Number(process.env.OAW_BROWSER_USER_LEASE_MS) || 3 * 60 * 1000);

/** 真正的用户操作才算接管：布局同步(resize)、列表查询(tabs) 不算。 */
export const BROWSER_USER_ACTION_SET = new Set([
  "click", "pointer", "touch", "wheel", "type", "key", "scroll", "navigate", "back", "reload", "tab_new", "tab_switch", "tab_close",
]);

/** 归一化归属状态：lease 过期即自动回到 Agent，避免用户断线后永久锁死。 */
export function normalizeBrowserOwnership(ownership, nowMs = Date.now()) {
  const owner = ownership?.owner === "user" ? "user" : "agent";
  const leaseExpiresAt = Number(ownership?.leaseExpiresAt) || 0;
  const reason = String(ownership?.reason || "");
  if (owner === "user" && leaseExpiresAt <= nowMs) {
    return { owner: "agent", leaseExpiresAt: 0, reason: "用户接管已超时，自动交还 Agent", expiredFrom: "user" };
  }
  return { owner, leaseExpiresAt, reason, expiredFrom: null };
}

/** Agent 写操作是否被用户接管阻塞；返回 null 表示放行。 */
export function browserAgentWriteBlocked(ownership, nowMs = Date.now()) {
  const current = normalizeBrowserOwnership(ownership, nowMs);
  if (current.owner !== "user") return null;
  const remainingMs = Math.max(0, current.leaseExpiresAt - nowMs);
  return {
    code: "BROWSER_USER_TAKEOVER",
    message: `浏览器正在由用户操作（约 ${Math.ceil(remainingMs / 1000)} 秒后自动交还），Agent 的写操作已暂停`,
    retryAfterMs: remainingMs,
  };
}

/**
 * 会话键（client::thread）。
 * 注意：Agent 工具上下文里的 clientId 实际是复合 agentKey（client::thread），
 * 这里统一归一化为「原始 client + thread」，保证工具与前端面板订阅同一个键。
 */
export function browserSessionKey(clientId, threadId) {
  let client = String(clientId || "").trim();
  const thread = String(threadId || "").trim();
  if (thread && client.endsWith(`::${thread}`)) {
    client = client.slice(0, -(thread.length + 2));
  }
  return `${client}::${thread}`;
}

export function hasBrowserSession(key) {
  const session = sessions.get(key);
  return Boolean(session && session.state.active);
}

export function subscribeBrowser(key, handler) {
  if (!subscribers.has(key)) subscribers.set(key, new Set());
  subscribers.get(key).add(handler);
  cleanupSubscribers();
  return () => {
    const set = subscribers.get(key);
    if (!set) return;
    set.delete(handler);
    if (!set.size) subscribers.delete(key);
  };
}

function cleanupSubscribers() {
  for (const [key, set] of subscribers.entries()) {
    if (!set.size) subscribers.delete(key);
  }
}

export function broadcast(key, type, data) {
  const set = subscribers.get(key);
  if (!set) return;
  for (const handler of set) {
    try { handler(type, data); } catch {}
  }
}

function findBrowserExecutable() {
  const candidates = [
    process.env.OAW_BROWSER_PATH,
    // Windows
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    // macOS / Linux：Edge、Chrome 等以 .app 包分发，可执行文件在 Contents/MacOS 下
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    path.join(process.env.HOME || "", "Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
    path.join(process.env.HOME || "", "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    "/usr/bin/microsoft-edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  return candidates.find((item) => { try { return fs.existsSync(item); } catch { return false; } }) || null;
}

function sessionProfileDir(key) {
  const token = Buffer.from(String(key || "default"), "utf8").toString("base64url").slice(0, 96) || "default";
  return path.join(PROFILE_DIR, "sessions", token);
}

function browserProxyArgs() {
  try {
    const settings = loadNetworkSettings();
    if (settings.mode !== "manual" || !settings.proxyUrl) return [];
    const args = [`--proxy-server=${settings.proxyUrl}`];
    const bypass = String(settings.noProxy || "")
      .split(/[;,\s]+/)
      .map((item) => item.trim())
      .filter(Boolean)
      .join(";");
    if (bypass) args.push(`--proxy-bypass-list=${bypass}`);
    return args;
  } catch {
    return [];
  }
}

function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 清理占用指定 profile 的孤儿浏览器进程（服务被强杀/启动失败后常见）。 */
function killBrowserProcessesForProfile(profileDir) {
  return new Promise((resolve) => {
    const target = path.resolve(profileDir);
    if (process.platform === "win32") {
      const escaped = target.replace(/'/g, "''");
      const script = [
        `$p='${escaped}';`,
        "$procs = Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' or Name='chrome.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($p) };",
        "$n = 0;",
        "foreach ($proc in $procs) { try { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue; $n++ } catch {} }",
        "Write-Output $n",
      ].join(" ");
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 20000 }, (error, stdout) => {
        resolve(Number(String(stdout || "").trim()) || 0);
      });
      return;
    }
    // macOS/Linux：只清理命令行里出现「本会话专属 profile 目录」的浏览器进程，
    // 不会影响用户自己开的其他浏览器实例。
    const pattern = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    execFile("pgrep", ["-f", pattern], { timeout: 8000 }, (error, stdout) => {
      const pids = String(stdout || "")
        .split(/\s+/)
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0 && value !== process.pid);
      if (!pids.length) return resolve(0);
      execFile("kill", ["-9", ...pids.map(String)], { timeout: 8000 }, () => resolve(pids.length));
    });
  });
}

/** 是否存在仍在运行的、使用该 profile 的浏览器进程。 */
function hasLiveProfileProcess(profileDir) {
  return new Promise((resolve) => {
    const target = path.resolve(profileDir);
    if (process.platform === "win32") {
      const escaped = target.replace(/'/g, "''");
      // Windows 路径大小写不敏感；PowerShell 的 String.Contains 区分大小写，
      // 统一转小写比较，避免 cwd 盘符/目录大小写不同导致误判「没有存活实例」。
      const script = `@(Get-CimInstance Win32_Process -Filter "Name='msedge.exe' or Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains('${escaped.toLowerCase()}') }).Count`;
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 15000 }, (error, stdout) => {
        resolve(Number(String(stdout || "").trim()) > 0);
      });
      return;
    }
    const pattern = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    execFile("pgrep", ["-f", pattern], { timeout: 8000 }, (error, stdout) => {
      const pids = String(stdout || "").split(/\s+/).map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0 && value !== process.pid);
      resolve(pids.length > 0);
    });
  });
}

/** 读取某个进程的命令行（用于确认 CDP 端口属于本 profile 的进程）。 */
function processCommandLine(pid) {
  return new Promise((resolve) => {
    const value = Number(pid);
    if (!Number.isFinite(value) || value <= 0) return resolve("");
    if (process.platform === "win32") {
      // 2026-12-08：PowerShell 5 重定向 stdout 默认用系统代码页（GBK），
      // 路径含中文（如 `D:\Claude code文件\...`）时被 Node 按 UTF-8 解码成乱码，
      // 导致 includes 永远不匹配 → 浏览器实例无法复用 → 每次导出冷启动 ~30s，
      // 并与旧实例争抢 profile 单例锁，最终报「浏览器连接已关闭」。
      const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter "ProcessId=${value}").CommandLine`;
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 8000 }, (error, stdout) => resolve(String(stdout || "").trim()));
      return;
    }
    execFile("ps", ["-p", String(value), "-o", "command="], { timeout: 5000 }, (error, stdout) => resolve(String(stdout || "").trim()));
  });
}

/**
 * Chromium 沙箱策略：默认开启系统沙箱。
 * 仅在受控开发环境通过 OAW_BROWSER_NO_SANDBOX=1 显式关闭（会打印告警，安全性下降）。
 */
function sandboxArgs() {
  const raw = String(process.env.OAW_BROWSER_NO_SANDBOX ?? "").trim().toLowerCase();
  if (!["1", "true", "yes", "on"].includes(raw)) return [];
  console.warn("[browser] ⚠ 已通过 OAW_BROWSER_NO_SANDBOX 关闭 Chromium 沙箱；仅限受控开发环境，不要在生产或浏览开放网页时使用。");
  return ["--no-sandbox", "--disable-setuid-sandbox"];
}

/** Chromium 写入 profile 的 DevToolsActivePort：第一行是端口，第二行是浏览器级 ws 路径。 */
function readDevToolsActivePort(profileDir) {
  try {
    const raw = fs.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8");
    const [portLine, wsPath] = String(raw).split(/\r?\n/);
    const port = Number(String(portLine || "").trim());
    if (!Number.isFinite(port) || port <= 0) return null;
    return { port, wsPath: String(wsPath || "").trim() };
  } catch {
    return null;
  }
}

function readPortFile(portFile) {
  try {
    const raw = String(fs.readFileSync(portFile, "utf8")).trim();
    if (!raw) return null;
    if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw);
      const port = Number(parsed.port);
      if (!Number.isFinite(port) || port <= 0) return null;
      return { port, pid: Number(parsed.pid) || 0, profileDir: String(parsed.profileDir || ""), startedAt: parsed.startedAt || null };
    }
    const port = Number(raw); // 兼容旧格式（纯端口号）
    return Number.isFinite(port) && port > 0 ? { port, pid: 0, profileDir: "", startedAt: null } : null;
  } catch {
    return null;
  }
}

function writePortFile(portFile, info) {
  try { fs.writeFileSync(portFile, JSON.stringify(info)); } catch {}
}

/**
 * 校验一个 CDP 端口确实属于「本会话的 profile」：
 *   1. profile 目录内的 DevToolsActivePort 必须指向同一端口（该文件只可能由使用本 profile 的浏览器写入）；
 *   2. 若记录了 pid，则该进程仍存活且命令行包含本 profile 目录。
 * 这样即使端口文件被残留/冒名，也不会接入别人的浏览器进程。
 */
export async function verifyCdpOwnership({ port, pid, profileDir }) {
  if (!Number.isFinite(Number(port)) || Number(port) <= 0) return { ok: false, reason: "端口记录无效" };
  const marker = readDevToolsActivePort(profileDir);
  // 标记存在时必须与端口一致（存在即权威）。
  if (marker && Number(marker.port) !== Number(port)) return { ok: false, reason: `DevToolsActivePort(${marker.port}) 与端口记录(${port}) 不一致` };
  // 进程归属是跨平台可靠的主要证明：记录的进程仍存活，且命令行包含本 profile 目录。
  if (pid) {
    const cmdline = await processCommandLine(pid);
    if (!cmdline) return { ok: false, reason: `记录的进程 ${pid} 已不存在` };
    // Windows 路径大小写不敏感：盘符/目录大小写差异不应导致拒绝复用。
    const haystack = process.platform === "win32" ? cmdline.toLowerCase() : cmdline;
    const needle = process.platform === "win32" ? path.resolve(profileDir).toLowerCase() : path.resolve(profileDir);
    if (!haystack.includes(needle)) return { ok: false, reason: `进程 ${pid} 的命令行不属于本 profile` };
    return { ok: true, marker };
  }
  // 没有 pid 时只能依赖标记；两者都没有则拒绝，避免接入别人的进程。
  if (marker) return { ok: true, marker };
  return { ok: false, reason: "既无 DevToolsActivePort 也无进程记录，无法确认 CDP 归属" };
}

/** 清掉 profile 里的 Chromium 单例锁（异常退出后残留会让新实例以退出码 21 退出）。 */
function clearProfileLocks(profileDir) {
  let cleared = 0;
  for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile"]) {
    const file = path.join(profileDir, name);
    try {
      if (fs.existsSync(file)) { fs.rmSync(file, { force: true, recursive: true }); cleared += 1; }
    } catch {}
  }
  return cleared;
}

/**
 * 强制释放某个浏览器会话：关掉 CDP、杀掉该 profile 的孤儿进程并清锁。
 * 用于 /api/browser/reset 与启动失败后的自救。
 */
export async function resetBrowserSession(key) {
  const session = getBrowserSession(key);
  const profileDir = session?.profileDir || sessionProfileDir(key);
  if (session) {
    try { await session.close(); } catch {}
  }
  const killed = await killBrowserProcessesForProfile(profileDir);
  const cleared = clearProfileLocks(profileDir);
  try { fs.rmSync(path.join(profileDir, ".oaw-devtools-port"), { force: true }); } catch {}
  return { profileDir, killed, cleared };
}

/** 页面内快照脚本：给可交互元素编号并输出语义清单 + 正文。
 * 注意：原生 WebContentsView 下 getComputedStyle/getBoundingClientRect/innerText
 * 与 setAttribute 同脚本组合会卡死渲染进程；这里只用 offsetParent + textContent。 */
const SNAPSHOT_SCRIPT = `(() => {
  const SELECTOR = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="searchbox"],[contenteditable="true"],[onclick]';
  document.querySelectorAll('[data-oaw-ref]').forEach((el) => el.removeAttribute('data-oaw-ref'));
  const lines = [];
  let counter = 0;
  for (const el of document.querySelectorAll(SELECTOR)) {
    if (counter >= 140) break;
    if (el.offsetParent === null && el.tagName !== 'BODY') continue;
    counter += 1;
    const ref = 'e' + counter;
    el.setAttribute('data-oaw-ref', ref);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag);
    const isField = tag === 'input' || tag === 'textarea' || tag === 'select';
    const rawName = isField
      ? (el.value || el.getAttribute('aria-label') || el.placeholder || el.title || el.name || '')
      : (el.textContent || el.getAttribute('aria-label') || el.title || '');
    const name = String(rawName).replace(/\\s+/g, ' ').trim().slice(0, 90);
    let extra = '';
    if (tag === 'a' && el.href) extra = ' → ' + String(el.href).slice(0, 140);
    else if ((tag === 'input' || tag === 'textarea') && el.value) extra = ' 值:"' + String(el.value).slice(0, 40) + '"';
    lines.push('[' + ref + '] ' + role + ' "' + name + '"' + extra);
  }
  const bodyText = String(document.body ? document.body.textContent : '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 5000);
  return { url: location.href, title: document.title, elements: lines, text: bodyText };
})()`;

/**
 * 把 CDP RemoteObject 压成一行可读文本（控制台缓冲用）。
 * 只求“看得懂、够定位”，不做完整序列化：对象取 preview 的前几个属性。
 */
function consoleArgText(arg) {
  if (arg === null || arg === undefined) return String(arg ?? "");
  if (typeof arg !== "object") return String(arg);
  const type = String(arg.type || "");
  if (type === "string") return String(arg.value ?? "");
  if (type === "number" || type === "boolean" || type === "bigint") return String(arg.unserializableValue ?? arg.value ?? "");
  if (type === "undefined") return "undefined";
  if (type === "symbol") return String(arg.description || "Symbol()");
  if (arg.subtype === "null") return "null";
  if (type === "function") return String(arg.description || "[Function]");
  if (arg.subtype === "error") return String(arg.description || arg.className || "Error");
  const preview = arg.preview;
  if (preview && Array.isArray(preview.properties)) {
    const inner = preview.properties.slice(0, 6).map((item) => `${item.name}: ${item.value ?? item.type ?? ""}`).join(", ");
    return `${arg.className || "Object"}{${inner}}`;
  }
  return String(arg.description || arg.className || type || "object");
}

class CdpConnection {
  constructor(wsUrl) {
    this.nextId = 1;
    this.pending = new Map();
    this.envelopes = new Map();
    this.listeners = new Map();
    this.closed = false;
    this.sessionId = null;
    this.ws = new WebSocket(wsUrl);
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP 连接超时")), 15000);
      this.ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
      this.ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP 连接失败")); });
    });
    this.ws.addEventListener("message", (event) => {
      let message = null;
      try { message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)); } catch { return; }

      // 使用浏览器级 CDP + Target.attachToTarget(flatten:false) 时，标签页事件
      // 会被包在 Target.receivedMessageFromTarget 中，需要还原成普通 CDP 消息。
      if (message.method === "Target.receivedMessageFromTarget") {
        if (message.params?.sessionId !== this.sessionId) return;
        try {
          const inner = JSON.parse(message.params.message || "{}");
          if (inner.id && this.pending.has(inner.id)) {
            const pending = this.pending.get(inner.id);
            this.pending.delete(inner.id);
            if (message.error || inner.error) pending.reject(new Error((message.error || inner.error).message || "CDP 命令失败"));
            else pending.resolve(inner.result || {});
            return;
          }
          if (inner.method) this.dispatchEvent(inner);
        } catch {}
        return;
      }

      // Target.sendMessageToTarget 的外层确认只表示消息已入队，真正的返回值
      // 在上面的 receivedMessageFromTarget 事件中到达；外层错误需要传给内层请求。
      if (message.id && this.envelopes.has(message.id)) {
        const innerId = this.envelopes.get(message.id);
        this.envelopes.delete(message.id);
        if (message.error && this.pending.has(innerId)) {
          const pending = this.pending.get(innerId);
          this.pending.delete(innerId);
          pending.reject(new Error(message.error.message || "CDP 命令失败"));
        }
        return;
      }

      if (message.id && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || "CDP 命令失败"));
        else pending.resolve(message.result || {});
        return;
      }
      this.dispatchEvent(message);
    });
    this.ws.addEventListener("close", () => {
      this.closed = true;
      for (const [id, pending] of this.pending.entries()) {
        pending.reject(new Error("浏览器连接已关闭"));
        this.pending.delete(id);
      }
      this.envelopes.clear();
    });
  }

  dispatchEvent(message) {
    if (!message?.method) return;
    const handlers = this.listeners.get(message.method);
    if (!handlers) return;
    for (const handler of handlers) { try { handler(message.params || {}); } catch {} }
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error("浏览器连接已关闭"));
    const id = this.nextId++;
    const envelopeId = this.sessionId ? this.nextId++ : null;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          if (envelopeId) this.envelopes.delete(envelopeId);
          reject(new Error(`CDP 命令超时：${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); if (envelopeId) this.envelopes.delete(envelopeId); reject(error); },
      });
      try {
        const message = this.sessionId
          ? { id: envelopeId, method: "Target.sendMessageToTarget", params: { sessionId: this.sessionId, message: JSON.stringify({ id, method, params }) } }
          : { id, method, params };
        if (this.sessionId) this.envelopes.set(envelopeId, id);
        this.ws.send(JSON.stringify(message));
      } catch (error) {
        this.pending.delete(id);
        if (envelopeId) this.envelopes.delete(envelopeId);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  /**
   * 浏览器级发送（不包 Target.sendMessageToTarget）：用于 attach 前安装
   * Target.setDiscoverTargets / 需要浏览器域命令的场景。返回同样走 pending 映射。
   */
  sendBrowser(method, params = {}, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error("浏览器连接已关闭"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 命令超时：${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

function normalizeNavUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) throw new Error("URL 不能为空");
  if (/^https?:\/\//i.test(value)) return value;
  if (/^[\w-]+(\.[\w-]+)+(\/|$)/.test(value)) return `https://${value}`;
  // 地址栏同时承担搜索入口：用户输入中文或普通关键词时，直接进入搜索结果页。
  // 仍然拒绝 file/javascript 等非网页协议，避免把本地协议交给浏览器进程。
  if (!/^[a-z][a-z\d+.-]*:/i.test(value)) {
    return `https://cn.bing.com/search?q=${encodeURIComponent(value)}`;
  }
  throw new Error(`无效的 URL：${value}（需 http/https 链接，或输入普通关键词搜索）`);
}

/**
 * 解析新标签 / 空地址的目标（2026-12-13，纯函数，离线测试直接 import）。
 * - 空串 → 导航页；
 * - about:blank → 空白页（显式请求时保留）；
 * - 其他 → normalizeNavUrl（网址或关键词搜索）。
 */
export function resolveBrowserTarget(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return { kind: "home", url: browserHomeUrl() };
  if (value === "about:blank") return { kind: "blank", url: "about:blank" };
  return { kind: "url", url: normalizeNavUrl(value) };
}

/** 是否恰好是内置导航页（URL 守卫只对它豁免域名白名单）。 */
function isBrowserHomeUrl(url) {
  try {
    return new URL(String(url)).href === new URL(browserHomeUrl()).href;
  } catch {
    return false;
  }
}

// B5：导航 URL 防护（OAW_BROWSER_URL_GUARD，默认关）。Agent 工具与用户接管共用同一策略：
// 在 normalizeNavUrl 之上做第二道防线（file:// 等本地协议拒绝）+ 可选域名白名单
// （OAW_BROWSER_URL_ALLOWLIST，逗号分隔；留空 = 放行全部 http/https）。
function assertUrlAllowed(url) {
  if (!RUNTIME_FLAGS.browserUrlGuard) return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw Object.assign(new Error(`URL 防护：无法解析 ${url}`), { code: "URL_GUARD_REJECTED" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw Object.assign(new Error(`URL 防护：已拦截非 http/https 链接（${parsed.protocol}//）`), { code: "URL_GUARD_REJECTED" });
  }
  const allowList = RUNTIME_FLAGS.browserUrlAllowlist;
  if (allowList.length && !allowList.some((domain) => parsed.hostname === domain || parsed.hostname.endsWith(`.${domain}`))) {
    throw Object.assign(new Error(`URL 防护：域名 ${parsed.hostname} 不在白名单内（OAW_BROWSER_URL_ALLOWLIST）`), { code: "URL_GUARD_REJECTED" });
  }
}

/**
 * 浏览器动作记录：按 toolCallId upsert，开始→结束只占一行。
 * 返回 created / urlChanged 供上层决定是否累计总步数与站点。
 */
export function upsertBrowserAction(log, entry, limit = BROWSER_ACTION_LOG_LIMIT) {
  const list = Array.isArray(log) ? log.slice() : [];
  const item = {
    toolCallId: String(entry?.toolCallId || ""),
    kind: String(entry?.kind || ""),
    url: String(entry?.url || ""),
    title: String(entry?.title || ""),
    status: String(entry?.status || "done"),
    note: String(entry?.note || ""),
    durationMs: Number(entry?.durationMs) || 0,
    at: Number(entry?.at) || Date.now(),
  };
  const index = item.toolCallId ? list.findIndex((row) => row?.toolCallId === item.toolCallId) : -1;
  const created = index < 0;
  const urlChanged = !created && String(list[index]?.url || "") !== item.url;
  if (created) list.push(item);
  else list[index] = { ...list[index], ...item };
  const cap = Math.max(1, Number(limit) || BROWSER_ACTION_LOG_LIMIT);
  while (list.length > cap) list.shift();
  return { list, created, urlChanged, entry: item };
}

/**
 * 站点聚合：只统计 http/https；同一站点合并计数并移到末尾（最近访问序）。
 * 与 20 条明细上限解耦，长流程不会丢最早访问的站点。
 */
export function mergeBrowserSites(sites, entry, limit = BROWSER_SITE_LIMIT) {
  const list = Array.isArray(sites) ? sites.slice() : [];
  let host = "";
  try {
    const parsed = new URL(String(entry?.url || ""));
    if (parsed.protocol === "http:" || parsed.protocol === "https:") host = parsed.host.replace(/^www\./, "");
  } catch {}
  if (!host) return list;
  const at = Number(entry?.at) || Date.now();
  const index = list.findIndex((row) => row?.host === host);
  if (index >= 0) {
    const next = { ...list[index], count: Number(list[index].count || 0) + 1, lastAt: at };
    list.splice(index, 1);
    list.push(next);
  } else {
    list.push({ host, count: 1, lastAt: at });
  }
  const cap = Math.max(1, Number(limit) || BROWSER_SITE_LIMIT);
  while (list.length > cap) list.shift();
  return list;
}

/**
 * 导航结果分类：只用于“站点归属”提示，不阻断导航。
 * chrome-error 是浏览器错误页的稳定信号；跨站跳转只提示，不拦截。
 */
export function classifyNavigation({ requestedUrl = "", finalUrl = "" } = {}) {
  const final = String(finalUrl || "");
  if (/^chrome-error:\/\//i.test(final)) {
    return { failed: true, code: "NAV_ERROR_PAGE", redirected: false, finalUrl: final, reason: "页面加载失败（站点不可达/证书/网络）" };
  }
  let requestedHost = "";
  let finalHost = "";
  try { requestedHost = new URL(String(requestedUrl)).host.replace(/^www\./, ""); } catch {}
  try { finalHost = new URL(final).host.replace(/^www\./, ""); } catch {}
  const redirected = Boolean(requestedHost && finalHost && requestedHost !== finalHost);
  return {
    failed: false,
    code: redirected ? "NAV_REDIRECTED" : "",
    redirected,
    finalUrl: final,
    requestedHost,
    finalHost,
    reason: redirected ? `已重定向到 ${finalHost}` : "",
  };
}

class BrowserSession {
  constructor(key) {
    this.key = key;
    this.profileDir = sessionProfileDir(key);
    this.portFile = path.join(this.profileDir, ".oaw-devtools-port");
    this.child = null;
    this.cdp = null;
    this.port = 0;
    this.browserStderr = "";
    this.frame = null;
    this.pendingFrame = null;
    this.frameBroadcastTimer = null;
    this.lastFrameAt = 0; // 最近一次成功产生画面的时间
    this.capturing = false; // 防止兜底截图并发堆积
    this.embedded = false; // 桌面宿主内嵌视图模式（无帧流）
    this.screencastOn = false;
    this.screencastError = "";
    this.screencastStartedAt = 0;
    this.lastScreencastAttemptAt = 0;
    this.subscriberCount = 0;
    this.watchdogTimer = null;
    this.firstFrameTimer = null;
    this.lastUserInputAt = 0;
    this.streamPausedByVisibility = false; // B3：面板不可见时暂停推流的标记
    // 接管仲裁：owner = agent | user，user 时带短期 lease
    this.ownership = { owner: "agent", leaseExpiresAt: 0, reason: "", updatedAt: new Date().toISOString() };
    this.activeTargetId = null;
    this.tabs = [];
    this.tabsTimer = null;
    // B2（2026-11-29 P0）：target watcher 记录弹窗归属（targetId → openerId）。
    // 只从 Target.targetCreated 取；CDP 不可用时不显示归属，标签仍由轮询发现。
    this.targetWatcher = false;
    this.targetOpeners = new Map();
    // 面板“操作记录”：只存数据，不做摘要。明细 20 条 + 站点聚合 50 个。
    this.actionLog = [];
    this.actionTotal = 0;
    this.actionSites = [];
    // 控制台/未捕获异常（批次 3）：只读缓冲，不进面板渲染；关闭会话时清空。
    this.consoleLog = [];
    this.consoleTotal = 0;
    this.consoleDropped = 0;
    // 导出互斥（2026-12-12）：整页截图/PDF 期间禁止切标签/关闭/新建，
    // 避免导出命中被替换的 CDP 连接（Agent 与用户操作都挡）。
    this.exporting = false;
    // 视口/帧预算：preset 变化时才重启 screencast，交互期临时升帧率。
    this.frameBudget = deviceFrameBudget({ width: VIEWPORT.width, height: VIEWPORT.height, dpr: 1 });
    this.interactionUntil = 0;
    this.idleTimer = null;
    this.viewportSeq = 0;
    this.touchEnabled = false;
    // 驱动：embedded = 桌面 WebContentsView 原生渲染；system = 外部 Edge/Chrome + 帧流。
    this.driver = currentBrowserDriver() === "embedded" ? "embedded" : "system";
    this.state = {
      active: false,
      url: "about:blank",
      title: "",
      loading: false,
      phase: "",
      viewport: { ...VIEWPORT },
      device: normalizeBrowserViewport({ preset: "responsive", width: VIEWPORT.width, height: VIEWPORT.height, touch: false }),
      startedAt: null,
      error: null,
      navigation: null,
    };
  }

  currentFrameInterval() {
    const budget = this.frameBudget || deviceFrameBudget(this.state.device);
    return Date.now() < (this.interactionUntil || 0) ? budget.intervalMs : budget.idleIntervalMs;
  }

  /** 交互后 1.5s 内升到交互帧率，随后自动回落到静止帧率。 */
  boostFrameRate() {
    this.interactionUntil = Date.now() + 1500;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.interactionUntil = 0;
    }, 1500);
  }

  queueFrameBroadcast(frame) {
    if (!frame?.data) return;
    // 单帧过大直接丢弃：宁可少一帧，也不要把 SSE 和前端一起拖死；下一帧/watchdog 会补上。
    if (frame.data.length > MAX_FRAME_BYTES) return;
    this.pendingFrame = frame;
    if (this.frameBroadcastTimer) return;
    this.frameBroadcastTimer = setTimeout(() => {
      this.frameBroadcastTimer = null;
      const next = this.pendingFrame;
      this.pendingFrame = null;
      if (next) broadcast(this.key, "frame", next);
    }, this.currentFrameInterval());
  }

  clearFrameBroadcast() {
    if (this.frameBroadcastTimer) clearTimeout(this.frameBroadcastTimer);
    this.frameBroadcastTimer = null;
    this.pendingFrame = null;
  }

  /**
   * 启动 CDP 推流。失败不再被静默吞掉：记录原因并交给 watchdog 重试，
   * 同时安排一次兜底截图，保证面板不会一直停在“正在获取画面…”。
   */
  async startScreencast() {
    // 内嵌视图模式：页面已经画在窗口里，不需要 JPEG 帧流（省掉编码/传输/解码全链路）
    if (this.embedded) return true;
    // 内嵌视图模式：页面已经画在窗口里，不需要 JPEG 帧流（省掉编码/传输/解码全链路）
    if (this.embedded) return true;
    if (!this.cdp || !this.state.active) return false;
    this.lastScreencastAttemptAt = Date.now();
    const budget = this.frameBudget || deviceFrameBudget(this.state.device);
    try { await this.cdp.send("Page.stopScreencast"); } catch {}
    try {
      await this.cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: budget.quality,
        maxWidth: budget.maxWidth,
        maxHeight: budget.maxHeight,
        everyNthFrame: budget.everyNthFrame,
        maxFramesInFlight: 2,
      });
      this.screencastOn = true;
      this.screencastStartedAt = Date.now();
      this.screencastError = "";
      if (typeof this.state.error === "string" && this.state.error.startsWith("画面推流启动失败")) this.state.error = null;
      if (this.firstFrameTimer) clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = setTimeout(() => {
        this.firstFrameTimer = null;
        // 宽限期内没有任何新帧（页面静态 / 推流被静默停掉）：主动截一帧兜底。
        if (this.state.active && (this.lastFrameAt || 0) < this.screencastStartedAt) this.captureFrame().catch(() => {});
      }, FIRST_FRAME_GRACE_MS);
      return true;
    } catch (error) {
      this.screencastOn = false;
      this.screencastError = String(error?.message || error).slice(0, 200);
      this.state.error = `画面推流启动失败，已改用定时截图兜底：${this.screencastError}`;
      this.emitState();
      return false;
    }
  }

  async stopScreencast() {
    this.screencastOn = false;
    if (this.firstFrameTimer) { clearTimeout(this.firstFrameTimer); this.firstFrameTimer = null; }
    if (!this.cdp) return;
    try { await this.cdp.send("Page.stopScreencast"); } catch {}
  }

  /** 截取当前画面（兜底与首帧）。系统繁忙时同一时刻只允许一个截图在途。 */
  async captureFrame() {
    // 内嵌视图模式：没有帧流，抓帧无意义（截图走 Page.captureScreenshot 独立方法）
    if (this.embedded) return null;
    // 内嵌视图模式：没有帧流，抓帧无意义（截图走 Page.captureScreenshot 独立方法）
    if (this.embedded) return null;
    if (!this.cdp || !this.state.active || this.capturing) return null;
    this.capturing = true;
    try {
      const budget = this.frameBudget || deviceFrameBudget(this.state.device);
      const result = await this.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: budget.quality });
      const data = result?.data || "";
      if (!data) return null;
      this.lastFrameAt = Date.now();
      this.frame = { data, at: this.lastFrameAt, width: this.state.viewport.width, height: this.state.viewport.height };
      this.queueFrameBroadcast({ data, at: this.frame.at, width: this.frame.width, height: this.frame.height });
      return this.frame;
    } catch {
      return null;
    } finally {
      this.capturing = false;
    }
  }

  /** 面板订阅者增减时调整推流：有人看才推流，没人看就停，省 CPU 与带宽。 */
  async noteSubscribers(count) {
    this.subscriberCount = Number(count) || 0;
    if (this.subscriberCount > 0) {
      this.ensureWatching();
      if (!this.screencastOn && !this.streamPausedByVisibility) this.startScreencast().catch(() => {});
      if (!this.frame) this.captureFrame().catch(() => {});
      return;
    }
    this.stopWatching();
    await this.stopScreencast();
  }

  /**
   * B3（OAW_BROWSER_ADAPTIVE_STREAM，默认关）：面板所在页面不可见时暂停 screencast 推流，
   * 回到可见即恢复。订阅者看门狗与 noteSubscribers 都尊重该标记，避免暂停被自动重启抵消。
   */
  async setStreamPaused(paused) {
    const wantPaused = Boolean(paused) && RUNTIME_FLAGS.browserAdaptiveStream;
    if (this.streamPausedByVisibility === wantPaused) return;
    this.streamPausedByVisibility = wantPaused;
    if (wantPaused) {
      await this.stopScreencast();
      return;
    }
    if (this.subscriberCount > 0 && !this.screencastOn) await this.startScreencast().catch(() => {});
  }

  /** 空白画面巡检：只要面板还开着且没有画面，就持续尝试恢复，确保一定会渲染。 */
  ensureWatching() {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      if (!this.state.active || this.subscriberCount <= 0) return;
      const now = Date.now();
      if (!this.frame) {
        if (!this.screencastOn && !this.streamPausedByVisibility && now - this.lastScreencastAttemptAt > SCREENCAST_RETRY_MS) this.startScreencast().catch(() => {});
        this.captureFrame().catch(() => {});
        return;
      }
      if (!this.screencastOn && !this.streamPausedByVisibility && now - this.lastScreencastAttemptAt > SCREENCAST_RETRY_MS) this.startScreencast().catch(() => {});
    }, SUBSCRIBER_WATCHDOG_MS);
  }

  stopWatching() {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
    if (this.firstFrameTimer) clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.interactionUntil = 0;
  }

  /** 当前归属（lease 过期自动回到 Agent）。 */
  ownershipView() {
    const current = normalizeBrowserOwnership(this.ownership);
    return {
      owner: current.owner,
      reason: current.reason || "",
      leaseExpiresAt: current.leaseExpiresAt || 0,
      secondsRemaining: current.owner === "user" ? Math.max(0, Math.ceil((current.leaseExpiresAt - Date.now()) / 1000)) : 0,
      expiredFrom: current.expiredFrom || null,
    };
  }

  /** 用户接管（真实操作或显式点击「接管操作」）。 */
  takeover(reason = "用户接管") {
    this.ownership = { owner: "user", leaseExpiresAt: Date.now() + USER_TAKEOVER_LEASE_MS, reason: String(reason || "用户接管"), updatedAt: new Date().toISOString() };
    this.lastUserInputAt = Date.now();
    this.emitState();
    return this.stateView();
  }

  /** 用户输入：只有真正的交互才算接管，resize/tabs 等同步动作不算。 */
  markUserActivity(action) {
    const value = String(action || "");
    if (!BROWSER_USER_ACTION_SET.has(value)) return;
    this.boostFrameRate();
    this.takeover(`用户正在操作（${value}）`);
  }

  /** 交还 Agent：恢复 Agent 的写权限。 */
  releaseToAgent(reason = "用户交还") {
    this.ownership = { owner: "agent", leaseExpiresAt: 0, reason: String(reason || "用户交还"), updatedAt: new Date().toISOString() };
    this.emitState();
    return this.stateView();
  }

  /** Agent 写操作守卫：用户接管期间拒绝，并给出可解释原因与剩余等待时间。 */
  assertAgentWrite(action = "") {
    const blocked = browserAgentWriteBlocked(this.ownership, Date.now());
    if (!blocked) return;
    const error = new Error(blocked.message);
    error.code = blocked.code;
    error.retryAfterMs = blocked.retryAfterMs;
    error.action = String(action || "");
    throw error;
  }

  /** 导出互斥守卫：整页截图/PDF 进行中时，标签结构不得变化。 */
  assertNotExporting(action = "") {
    if (!this.exporting) return;
    const error = new Error(`正在导出画面，暂不能${action || "切换标签页"}，请稍后重试`);
    error.code = "EXPORT_IN_PROGRESS";
    throw error;
  }

  /** 导出开始：校验目标标签未切走，并置互斥标记（调用方必须在 finally 调 endExport）。 */
  beginExport(expectedTabId = "", label = "导出") {
    this.assertNotExporting(label);
    if (expectedTabId && this.activeTargetId && expectedTabId !== this.activeTargetId) {
      const error = new Error("标签已切换，请重试");
      error.code = "TAB_CHANGED";
      throw error;
    }
    this.exporting = true;
  }

  endExport() {
    this.exporting = false;
  }

  /** 列出所有页面标签（id/标题/URL/是否激活）。按 targetId 去重，避免弹窗被发现两次。 */
  async fetchTargets() {
    if (this.embedded) {
      const host = getEmbeddedBrowserHost();
      if (!host || typeof host.listTabs !== "function") return [];
      try {
        const list = await host.listTabs(this.key);
        return (Array.isArray(list) ? list : []).filter((item) => item?.id);
      } catch {
        return [];
      }
    }
    if (!this.port) return [];
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(2500) });
      const list = await response.json();
      const seen = new Set();
      return (Array.isArray(list) ? list : []).filter((item) => {
        if (item?.type !== "page" || !item?.id || seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
    } catch {
      return [];
    }
  }

  /** 刷新标签列表并向面板广播（防抖合并）。 */
  async refreshTabs() {
    const targets = await this.fetchTargets();
    const activeId = this.activeTargetId || targets.find((item) => item.active)?.id || "";
    if (activeId) this.activeTargetId = activeId;
    const tabs = targets.map((item) => {
      // 导出视图 URL 可能带 OAW_API_TOKEN：标签文字与 URL 都必须先脱敏，
      // 否则无标题页面的 title 回退会把 token 直接显示在标签栏。
      const safeUrl = redactApiToken(String(item.url || ""));
      return {
        id: item.id,
        title: String(item.title || "").trim() || safeUrl.replace(/^https?:\/\//, "").slice(0, 40) || "新标签页",
        url: safeUrl,
        active: item.id === activeId,
        // 有 opener 归属的页面通常是 window.open / target=_blank 新建；仅作展示提示。
        openerId: this.targetOpeners.get(item.id) || "",
      };
    });
    const fingerprint = JSON.stringify(tabs);
    if (fingerprint !== this.lastTabsFingerprint) {
      this.lastTabsFingerprint = fingerprint;
      this.tabs = tabs;
      broadcast(this.key, "tabs", { tabs, activeId: this.activeTargetId });
    }
    return tabs;
  }

  scheduleTabsRefresh(delay = 400) {
    if (this.tabsTimer) clearTimeout(this.tabsTimer);
    this.tabsTimer = setTimeout(() => {
      this.tabsTimer = null;
      this.refreshTabs().catch(() => {});
    }, delay);
  }

  /** 新建标签页并切换过去。 */
  async newTab(url = "") {
    this.assertNotExporting("新建标签页");
    await this.ensureStarted();
    // 空 URL → 导航页；about:blank 保持空白；显式地址走 normalizeNavUrl。
    const target = resolveBrowserTarget(url).url;
    if (this.embedded) {
      const host = getEmbeddedBrowserHost();
      if (!host?.newTab) throw new Error("桌面宿主未提供标签页能力");
      const created = await host.newTab(this.key, target);
      await this.switchToTarget(created.tabId);
      return { tabId: created.tabId, url: created.url || target };
    }
    const endpoint = `http://127.0.0.1:${this.port}/json/new?${encodeURIComponent(target)}`;
    // 新版 Edge/Chrome 要求 PUT
    let created = null;
    try {
      const response = await fetch(endpoint, { method: "PUT", signal: AbortSignal.timeout(5000) });
      created = await response.json();
    } catch {
      try {
        const response = await fetch(endpoint, { signal: AbortSignal.timeout(5000) });
        created = await response.json();
      } catch {}
    }
    const targets = await this.fetchTargets();
    const targetInfo = (created?.id && targets.find((item) => item.id === created.id)) || targets[targets.length - 1] || null;
    if (!targetInfo) throw new Error("新建标签页失败");
    await this.switchToTarget(targetInfo.id);
    return { tabId: targetInfo.id, url: targetInfo.url };
  }

  /** 切换到指定标签页（重连 CDP 到该页面）。 */
  async switchToTarget(targetId) {
    this.assertNotExporting("切换标签页");
    if (this.embedded) {
      const host = getEmbeddedBrowserHost();
      if (!host?.switchTab || !host?.attach) throw new Error("桌面宿主未提供标签页切换能力");
      const info = await host.switchTab(this.key, targetId);
      try { this.cdp?.close(); } catch {}
      this.cdp = null;
      this.clearFrameBroadcast();
      this.frame = null;
      const transport = await host.attach(this.key);
      this.cdp = transport;
      await this.cdp.ready;
      await this.cdp.send("Page.enable");
      await this.cdp.send("Runtime.enable");
      this.bindPageEvents();
      if (this.state.device) {
        try { await this.applyEmulation(this.state.device); } catch {}
      }
      this.activeTargetId = info.tabId || targetId;
      this.state.url = info.url || this.state.url;
      this.state.title = "";
      this.state.loading = false;
      this.state.active = true;
      this.state.error = null;
      this.emitState();
      this.scheduleTabsRefresh(80);
      return this.stateView();
    }
    const targets = await this.fetchTargets();
    const target = targets.find((item) => item.id === targetId);
    if (!target) throw new Error("标签页不存在或已关闭");
    try { await fetch(`http://127.0.0.1:${this.port}/json/activate/${targetId}`, { signal: AbortSignal.timeout(3000) }); } catch {}
    try { this.cdp?.close(); } catch {}
    this.cdp = null;
    this.clearFrameBroadcast();
    this.frame = null;
    await this.connectToTarget(target);
    // Emulation 是页面级设置：切到新标签后必须重放当前设备视口。
    if (this.state.device) {
      try { await this.applyEmulation(this.state.device); } catch {}
    }
    this.activeTargetId = targetId;
    this.state.url = target.url || this.state.url;
    this.state.title = target.title || this.state.title;
    this.state.loading = false;
    if (this.subscriberCount > 0) this.captureFrame().catch(() => {});
    this.emitState();
    this.scheduleTabsRefresh(80);
    return this.stateView();
  }

  /** 关闭指定标签页；关掉当前页时自动切到剩余页。 */
  async closeTab(targetId) {
    this.assertNotExporting("关闭标签页");
    const targets = await this.fetchTargets();
    if (targets.length <= 1) throw new Error("至少保留一个标签页");
    if (this.embedded) {
      const host = getEmbeddedBrowserHost();
      if (!host?.closeTab) throw new Error("桌面宿主未提供标签页能力");
      const result = await host.closeTab(this.key, targetId);
      if (result.activeTabId) await this.switchToTarget(result.activeTabId);
      else {
        this.state.active = false;
        this.emitState();
      }
      return { closed: targetId };
    }
    await fetch(`http://127.0.0.1:${this.port}/json/close/${targetId}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
    await sleep(400);
    if (targetId === this.activeTargetId) {
      const remaining = await this.fetchTargets();
      const next = remaining[remaining.length - 1];
      if (next) await this.switchToTarget(next.id);
    } else {
      this.scheduleTabsRefresh(100);
    }
    return { closed: targetId };
  }

  async reload() {
    await this.ensureStarted();
    await this.cdp.send("Page.reload", {});
    await sleep(500);
    return { reloaded: true, url: this.state.url };
  }

  /**
   * 把面板坐标换算成页面 CSS 像素：
   * 面板发送归一化坐标（nx/ny ∈ [0,1]），这里按当前布局视口换算，
   * 不受帧缩放、设备像素比和面板宽度影响。
   */
  async resolvePoint(payload = {}) {
    await this.ensureStarted();
    let clientWidth = VIEWPORT.width;
    let clientHeight = VIEWPORT.height;
    if (this.embedded) {
      // 内嵌视图不做 Page.getLayoutMetrics 往返（debugger 同类命令已实测可能无应答）；
      // 设备仿真后的 CSS 视口即 state.viewport，由 resize/Emulation 维护。
      clientWidth = Number(this.state.viewport?.width) || clientWidth;
      clientHeight = Number(this.state.viewport?.height) || clientHeight;
    } else {
      try {
        const metrics = await this.cdp.send("Page.getLayoutMetrics");
        const viewport = metrics.cssLayoutViewport || {};
        if (viewport.clientWidth) clientWidth = Number(viewport.clientWidth);
        if (viewport.clientHeight) clientHeight = Number(viewport.clientHeight);
      } catch {}
    }
    const nx = Number(payload.nx);
    const ny = Number(payload.ny);
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      return {
        x: Math.round(Math.max(0, Math.min(1, nx)) * clientWidth),
        y: Math.round(Math.max(0, Math.min(1, ny)) * clientHeight),
      };
    }
    const x = Number(payload.x);
    const y = Number(payload.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("无效的点击坐标");
    return { x: Math.round(x), y: Math.round(y) };
  }

  /** 把设备视口下发到当前 CDP 目标（页面级；切标签后需要重放）。 */
  async applyEmulation(device = this.state.device || {}) {
    if (!this.cdp) return;
    const viewport = this.state.viewport || VIEWPORT;
    const width = Math.max(320, Math.round(Number(device.width) || viewport.width));
    const height = Math.max(240, Math.round(Number(device.height) || viewport.height));
    const dpr = Math.min(3, Math.max(1, Number(device.dpr) || 1));
    const touch = Boolean(device.touch);
    const screenOrientation = device.orientation === "landscape"
      ? { type: "landscapePrimary", angle: 90 }
      : { type: "portraitPrimary", angle: 0 };
    await this.cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: Boolean(device.mobile),
      screenWidth: width,
      screenHeight: height,
      screenOrientation,
    });
    if (this.touchEnabled !== touch) {
      try {
        await this.cdp.send("Emulation.setTouchEmulationEnabled", {
          enabled: touch,
          maxTouchPoints: touch ? 5 : 0,
        });
        this.touchEnabled = touch;
      } catch {}
    }
  }

  /**
   * 应用视口。兼容旧调用 resize(width, height) 与新调用 resize({ preset, orientation, width, height, touch })。
   * 设备仿真统一在这里下发；桌面宿主 setBounds 不再重复发 Emulation。
   */
  async resize(input = {}, heightArg) {
    await this.ensureStarted();
    const payload = input && typeof input === "object" ? input : { width: input, height: heightArg };
    const seq = ++this.viewportSeq;
    const previous = this.state.viewport || VIEWPORT;
    const next = normalizeBrowserViewport(payload, previous);
    const previousDevice = this.state.device;
    const deviceChanged = !previousDevice
      || previousDevice.preset !== next.preset
      || previousDevice.orientation !== next.orientation
      || previousDevice.mobile !== next.mobile
      || previousDevice.touch !== next.touch
      || previousDevice.dpr !== next.dpr;
    if (previous.width === next.width && previous.height === next.height && !deviceChanged) return this.stateView();
    await this.applyEmulation(next);
    // 快速切换 preset 时，旧请求返回后不得覆盖新视口。
    if (seq !== this.viewportSeq) return this.stateView();
    this.state.viewport = { width: next.width, height: next.height };
    this.state.device = next;
    const budget = deviceFrameBudget(next);
    const maxChanged = !this.frameBudget
      || this.frameBudget.maxWidth !== budget.maxWidth
      || this.frameBudget.maxHeight !== budget.maxHeight;
    this.frameBudget = budget;
    this.boostFrameRate();
    if (maxChanged && this.screencastOn) this.startScreencast().catch(() => {});
    // resize 后先发一张与新 viewport 匹配的帧，避免前端短暂拿旧帧尺寸计算点击坐标。
    try {
      const result = await this.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: budget.quality });
      const data = result.data || "";
      if (data) {
        this.frame = { data, at: Date.now(), width: next.width, height: next.height };
        this.queueFrameBroadcast({ data, at: this.frame.at, width: next.width, height: next.height });
      }
    } catch {}
    this.emitState();
    return this.stateView();
  }

  stateView() {
    return {
      active: this.state.active,
      // 导出视图 URL 可能带 OAW_API_TOKEN；状态对外只给脱敏地址，内部 state.url 仍保留原值供导航判断。
      url: redactApiToken(this.state.url),
      title: this.state.title,
      loading: this.state.loading,
      // T5：长等待细分阶段（navigating | settling | waiting-condition），前端显示“在等什么”
      phase: this.state.phase || "",
      viewport: this.state.viewport,
      // 视口契约：device 为当前设备，devices 为服务端预设（前端不维护第二份宽高）。
      device: this.state.device || null,
      devices: BROWSER_DEVICE_PRESETS.map((item) => ({ ...item })),
      // 画面来源：embedded=原生视图（无帧流）；system=外部浏览器 + 帧流。
      driver: this.driver,
      frameSize: this.frame ? { width: this.frame.width || null, height: this.frame.height || null } : null,
      error: this.state.error ? redactApiToken(String(this.state.error)) : null,
      navigation: this.state.navigation
        ? { ...this.state.navigation, finalUrl: redactApiToken(String(this.state.navigation.finalUrl || "")) }
        : null,
      // 调试工具能力：web 恒可用；桌面 embedded 取决于壳宿主是否实现可选方法。
      // 旧壳没有该字段/方法时前端按 embedded 保守禁用，升级后自动变为可用。
      devtoolsAvailable: this.driver === "embedded" ? typeof getEmbeddedBrowserHost()?.openDevTools === "function" : true,
      hasFrame: Boolean(this.frame),
      // 面板“操作记录”（无摘要）：最近 20 步 + 站点聚合 + 总步数徽标
      actions: (this.actionLog || []).map((item) => ({ ...item, url: redactApiToken(item?.url) })),
      actionTotal: this.actionTotal || 0,
      actionSites: this.actionSites || [],
      // 接管仲裁状态：前端据此显示“你在操作/等待交还”，而不是本地布尔值
      ownership: this.ownershipView(),
    };
  }

  emitState() {
    broadcast(this.key, "state", this.stateView());
  }

  /** 记录一条浏览器动作（开始/结束都调用，按 toolCallId 合并）。 */
  recordAction(entry) {
    const result = upsertBrowserAction(this.actionLog, entry);
    this.actionLog = result.list;
    if (result.created) this.actionTotal += 1;
    // 开始与结束 URL 不同（点击后导航/重定向）时，目标站点也要计入。
    if (result.created || result.urlChanged) {
      this.actionSites = mergeBrowserSites(this.actionSites, result.entry);
    }
    broadcast(this.key, "actions", {
      actions: this.actionLog,
      total: this.actionTotal,
      sites: this.actionSites,
    });
  }

  /**
   * T4：Agent 的可见操作下发给前端面板（虚拟鼠标/动作气泡）。
   * 复活面板已存在但此前从未收到事件的 agent-action 渲染路径（内置浏览器面板.jsx agentAction）。
   */
  emitAgentAction(action) {
    // Agent 操作同样进入交互帧率窗口，避免“Agent 点击后画面半秒不动”。
    this.boostFrameRate();
    const safe = action && typeof action === "object" && action.url
      ? { ...action, url: redactApiToken(action.url) }
      : action;
    broadcast(this.key, "agent-action", { ...safe, at: Date.now() });
  }

  /** 探活：复用外部实例时没有 exit 事件可依赖，必须主动确认 CDP 连接仍可用。 */
  async probeAlive() {
    if (!this.state.active) return false;
    if (this.embedded) {
      if (!this.cdp) return false;
      try {
        await Promise.race([
          this.cdp.send("Runtime.evaluate", { expression: "1", returnByValue: true }),
          new Promise((_, reject) => { setTimeout(() => reject(new Error("probe timeout")), 2500); }),
        ]);
        return true;
      } catch {
        return false;
      }
    }
    try {
      if (this.cdp) {
        await Promise.race([
          this.cdp.send("Browser.getVersion"),
          new Promise((_, reject) => { setTimeout(() => reject(new Error("probe timeout")), 2500); }),
        ]);
        return true;
      }
      if (this.port) {
        const response = await fetch(`http://127.0.0.1:${this.port}/json/version`, { signal: AbortSignal.timeout(1500) });
        if (response.ok) return true;
      }
    } catch {}
    return false;
  }

  async start() {
    // 桌面宿主（ADR 0024 §6）：页面由 Electron WebContentsView 原生渲染，
    // 无需 spawn 系统 Edge/Chrome，也无需 screencast 帧流。CDP 传输由宿主注入。
    if (currentBrowserDriver() === "embedded") {
      const host = getEmbeddedBrowserHost();
      if (host) {
        try {
          const transport = await host.attach(this.key);
          this.cdp = transport;
          this.embedded = true;
          this.driver = "embedded";
          await this.cdp.ready;
          // 预检：1×1 可见视图 + did-finish-load 后 Page.enable 仍超时，则回退 system。
          await Promise.race([
            (async () => {
              await this.cdp.send("Page.enable");
              await this.cdp.send("Runtime.enable");
            })(),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Page.enable 超时（3s）")), 3000)),
          ]);
          this.bindPageEvents();
          this.state.active = true;
          this.state.startedAt = this.state.startedAt || new Date().toISOString();
          this.state.error = null;
          this.frame = null;
          this.emitState();
          this.scheduleTabsRefresh(100);
          return;
        } catch (error) {
          try { await host.detach(this.key); } catch {}
          try { this.cdp?.close(); } catch {}
          this.cdp = null;
          this.embedded = false;
          this.driver = "system";
          this.state.active = false;
          this.state.error = `原生视图启动失败，已回退帧流：${String(error?.message || error)}`;
          this.emitState();
        }
      }
    }
    this.embedded = false;
    this.driver = "system";
    if (this.state.active && await this.probeAlive()) return;
    if (this.state.active) {
      // 进程已死但状态还挂着（复用的外部实例被强杀时没有 exit 事件）：
      // 清理连接、端口文件与单例锁，再走一次启动流程。
      try { this.cdp?.close(); } catch {}
      this.cdp = null;
      this.state.active = false;
      this.frame = null;
      try { fs.rmSync(this.portFile, { force: true }); } catch {}
      clearProfileLocks(this.profileDir);
      this.emitState();
    }
    const executable = findBrowserExecutable();
    if (!executable) { const error = new Error("未找到 Edge/Chrome，无法启动内置浏览器（可设置环境变量 OAW_BROWSER_PATH 指定浏览器路径）"); error.code = "BROWSER_NOT_FOUND"; throw error; }
    fs.mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.profileDir, 0o700); } catch {}
    // 1) 尝试复用上次启动且仍在运行的实例（服务重启后浏览器不中断）
    if (await this.tryReuse()) return;

    // 2) 启动，最多两次：第一次失败通常是被孤儿进程/单例锁占用（退出码 21），
    //    清理该 profile 的孤儿与锁后再试一次，避免"内置浏览器打不开"需要重启服务。
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        const killed = await killBrowserProcessesForProfile(this.profileDir);
        const cleared = clearProfileLocks(this.profileDir);
        console.warn(`[browser] 启动失败后清理 profile 占用：进程 ${killed} 个、锁文件 ${cleared} 个`);
      } else if (!(await hasLiveProfileProcess(this.profileDir))) {
        // 只有在确认没有存活实例时才清锁：避免把正在运行浏览器的单例锁删掉。
        clearProfileLocks(this.profileDir);
      }
      try {
        await this.launch(executable);
        return;
      } catch (error) {
        lastError = error;
        await this.close().catch(() => {});
      }
    }
    if (lastError && !lastError.code) lastError.code = "BROWSER_LAUNCH_FAILED";
    throw lastError || Object.assign(new Error("浏览器启动失败"), { code: "BROWSER_LAUNCH_FAILED" });
  }

  /** 真正拉起 Edge/Chrome 并等待 CDP 就绪（由 start 负责重试与清理）。 */
  async launch(executable) {
    this.port = await allocatePort();
    const headless = process.env.OAW_BROWSER_HEADLESS !== "0";
    const args = [
      `--remote-debugging-port=${this.port}`,
      // 只在本机回环地址上开放 CDP，避免调试端口暴露到局域网。
      "--remote-debugging-address=127.0.0.1",
      // DevTools 前端页面自身带 Origin 连 CDP；Chrome 111+ 默认拒绝非 devtools:// 的 Origin，
      // 只放行本端口自己的前端页面（用户点「打开调试工具」时使用）。
      `--remote-allow-origins=http://127.0.0.1:${this.port}`,
      `--user-data-dir=${this.profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      // 当前 Windows/Codex 环境中的 GPU 子进程会直接崩溃（GPU process isn't usable），
      // 导致浏览器虽然短暂打开，但 CDP 页面连接立即关闭。浏览器面板本身使用截图流，
      // 关闭 GPU 不影响用户接管，反而能保证 Edge/Chrome 在无 GPU 沙箱中稳定运行。
      "--disable-gpu",
      // 部分 Chromium 版本即使带 --disable-gpu 仍会启动独立 GPU 进程，
      // 而当前环境会让该子进程崩溃；内置 GPU 进程可避免 CDP 随浏览器退出。
      "--in-process-gpu",
      // 沙箱默认开启（见 sandboxArgs）：只有显式设置 OAW_BROWSER_NO_SANDBOX=1
      // 才降级关闭，且届时会打印告警。
      ...sandboxArgs(),
      "--disable-extensions",
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      "about:blank",
    ];
    args.splice(args.length - 1, 0, ...browserProxyArgs());
    if (headless) args.unshift("--headless=new");
    this.browserStderr = "";
    this.child = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    this.child.stderr?.on("data", (chunk) => {
      this.browserStderr = `${this.browserStderr}${String(chunk)}`.slice(-4000);
    });
    this.child.on("exit", () => {
      if (this.state.active) {
        this.state.active = false;
        this.emitState();
      }
    });

    // 等待 CDP 端点就绪。注意：Chromium 在 Windows 上可能"启动器进程先退出（退出码 0），
    // 真实浏览器进程随后才监听 CDP 端口"（单例接管/再执行），因此不能因为 child 退出就提前
    // 放弃，必须把探测窗口跑满；只有窗口内始终探测不到端点才算失败。
    let target = null;
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(2000) });
        const list = await response.json();
        target = list.find((item) => item.type === "page") || null;
        if (target?.webSocketDebuggerUrl) break;
      } catch {}
      await sleep(300);
    }
    if (!target?.webSocketDebuggerUrl) {
      const exited = this.child?.exitCode;
      const detail = this.browserStderr.trim().replace(/\s+/g, " ");
      const hints = [];
      if (exited === 21) hints.push("用户数据目录被其他浏览器进程占用（已尝试清理 profile 锁与孤儿进程）");
      if (/sandbox/i.test(detail)) {
        hints.push(
          process.platform === "darwin"
            ? "疑似沙箱启动失败：请确认浏览器来自官方渠道且未被隔离（可尝试 xattr -dr com.apple.quarantine），不要直接关闭沙箱"
            : "疑似沙箱启动失败：优先使用官方浏览器；仅在受控开发环境才考虑 OAW_BROWSER_NO_SANDBOX=1（会降低安全性）"
        );
      }
      if (process.platform === "win32") hints.push("Windows 可检查是否有残留 msedge/chrome 进程占用该 profile");
      if (process.platform === "darwin") hints.push("macOS 可用 OAW_BROWSER_PATH 指定 Edge/Chrome 路径");
      const hintText = hints.length ? `。诊断建议：${hints.join("；")}` : "";
      const launchError = new Error(`浏览器启动失败：CDP 端点不可用${exited !== null && exited !== undefined ? `（进程退出码 ${exited}）` : "（进程仍在运行但未监听调试端口）"}${hintText}${detail ? `。原始输出：${detail.slice(0, 800)}` : ""}`);
      launchError.code = exited === 21 ? "BROWSER_LAUNCH_FAILED" : "BROWSER_CDP_UNAVAILABLE";
      throw launchError;
    }
    // 归属校验：进程由我们自己拉起、端口是本次分配的，因此这里只做「交叉验证」——
    // profile 内的 DevToolsActivePort 存在且端口一致最好；该文件在部分平台/启动方式下
    // 根本不会生成（实测 macOS + 显式 --remote-debugging-port 即如此），缺失时只告警，
    // 不能因此拒绝启动，否则内置浏览器会直接打不开。严格的归属校验留给复用路径。
    const marker = readDevToolsActivePort(this.profileDir);
    if (marker && Number(marker.port) !== Number(this.port)) {
      const ownershipError = new Error(`浏览器启动异常：DevToolsActivePort(${marker.port}) 与分配端口(${this.port}) 不一致，已拒绝接入以避免连到非本会话的浏览器`);
      ownershipError.code = "BROWSER_OWNERSHIP_MISMATCH";
      throw ownershipError;
    }
    if (!marker) console.warn("[browser] profile 内未生成 DevToolsActivePort，跳过启动期标记校验（复用时会用进程归属二次校验）");
    writePortFile(this.portFile, { port: this.port, pid: Number(this.child?.pid) || 0, profileDir: this.profileDir, startedAt: new Date().toISOString() });
    await this.connectToTarget(target);
    // connectToTarget 成功后按键路径权限再收紧一次（Chromium 可能在启动时重建目录）。
    try { fs.chmodSync(this.profileDir, 0o700); } catch {}
  }

  /** 复用上次记录的浏览器实例（同 profile），复用前必须校验 CDP 归属。 */
  async tryReuse() {
    if (!fs.existsSync(this.portFile)) return false;
    const record = readPortFile(this.portFile);
    const discard = async (reason, cleanLocks = true) => {
      if (reason) console.warn(`[browser] 不复用旧实例：${reason}`);
      try { fs.rmSync(this.portFile, { force: true }); } catch {}
      // 只有确认没有存活实例时才清锁，避免破坏正在运行的浏览器单例。
      if (cleanLocks && !(await hasLiveProfileProcess(this.profileDir))) clearProfileLocks(this.profileDir);
      return false;
    };
    if (!record) return discard("端口文件无效");
    const ownership = await verifyCdpOwnership({ port: record.port, pid: record.pid, profileDir: this.profileDir });
    if (!ownership.ok) return discard(ownership.reason);
    try {
      const response = await fetch(`http://127.0.0.1:${record.port}/json/list`, { signal: AbortSignal.timeout(1500) });
      const list = await response.json();
      const target = list.find((item) => item.type === "page") || null;
      if (!target?.webSocketDebuggerUrl) return discard("CDP 未返回可用标签页", false);
      this.port = record.port;
      this.child = null; // 复用实例不持有子进程
      await this.connectToTarget(target);
      return true;
    } catch (error) {
      return discard(`CDP 不可达：${String(error?.message || error).slice(0, 120)}`);
    }
  }

  /**
   * B2：安装 browser 级 target watcher（attach 前调用）。
   * 新窗口 / target=_blank 由 Target.targetCreated 发现，并保留 openerId；
   * setDiscoverTargets 失败时退回现有 /json/list 轮询（只保证标签出现，不保证归属）。
   */
  installTargetWatcher() {
    if (this.targetWatcher || !this.cdp) return;
    this.targetWatcher = true;
    this.cdp.on("Target.targetCreated", (params) => {
      const info = params?.targetInfo || {};
      if (info.type !== "page" || !info.targetId) return;
      if (info.openerId) this.targetOpeners.set(info.targetId, String(info.openerId));
      this.scheduleTabsRefresh(120);
    });
    this.cdp.on("Target.targetDestroyed", (params) => {
      if (params?.targetId) this.targetOpeners.delete(String(params.targetId));
      this.scheduleTabsRefresh(120);
    });
    this.cdp.on("Target.targetInfoChanged", () => this.scheduleTabsRefresh(400));
    this.cdp.sendBrowser("Target.setDiscoverTargets", { discover: true }, 1500).catch(() => {
      // 浏览器级命令不可用：保留轮询兜底，不阻断页面操作。
      this.targetWatcher = false;
    });
  }

  /** 绑定页面事件（外部 CDP 与 Electron debugger 共用）。 */
  bindPageEvents() {
    if (!this.cdp) return;
    this.cdp.on("Page.screencastFrame", (params) => {
      this.lastFrameAt = Date.now();
      this.frame = {
        data: params.data,
        at: this.lastFrameAt,
        // deviceWidth/deviceHeight 是 Chromium 的屏幕元数据，不一定是截图 JPEG 的像素尺寸；
        // 交互坐标和前端显示都应以当前 CSS viewport 为准。
        width: this.state.viewport.width,
        height: this.state.viewport.height,
      };
      this.queueFrameBroadcast({ data: params.data, at: this.frame.at, width: this.frame.width, height: this.frame.height });
      this.cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
    });
    this.cdp.on("Page.frameNavigated", (params) => {
      const frame = params?.frame;
      if (!frame || frame.parentId) return;
      this.state.url = frame.url || this.state.url;
      if (frame.name) this.state.title = frame.name;
      this.emitState();
    });
    this.cdp.on("Page.loadEventFired", () => {
      this.state.loading = false;
      this.refreshTitle().catch(() => {});
      this.emitState();
      this.scheduleTabsRefresh();
      // 新文档加载完成后主动补一帧：有些情况下推流对新页面不会及时产生首帧，
      // 面板会停在旧画面/空白，这里保证加载完成后一定刷新。
      this.captureFrame().catch(() => {});
    });
    // 批次 3（方案 2026-12-12-002）：控制台日志与未捕获异常只进只读缓冲。
    // 不额外开启 CDP 的日志域 —— 三条启动路径都已 Runtime.enable，本域事件随之可达。
    if (!consoleBoundConnections.has(this.cdp)) {
      consoleBoundConnections.add(this.cdp);
      this.cdp.on("Runtime.consoleAPICalled", (params) => this.recordConsole(params));
      this.cdp.on("Runtime.exceptionThrown", (params) => this.recordException(params));
    }
  }

  recordConsoleEntry(entry) {
    this.consoleTotal += 1;
    this.consoleLog.push(entry);
    const overflow = this.consoleLog.length - BROWSER_CONSOLE_LIMIT;
    if (overflow > 0) {
      this.consoleLog.splice(0, overflow);
      this.consoleDropped += overflow;
    }
  }

  recordConsole(params = {}) {
    const args = Array.isArray(params?.args) ? params.args : [];
    const text = args.map(consoleArgText).filter(Boolean).join(" ").slice(0, BROWSER_CONSOLE_TEXT_MAX);
    if (!text) return;
    this.recordConsoleEntry({
      kind: "console",
      level: String(params?.type || "log").toLowerCase(),
      text,
      url: this.state.url || "",
      at: new Date().toISOString(),
      line: Number.isFinite(params?.lineNumber) ? params.lineNumber : null,
    });
  }

  recordException(params = {}) {
    const detail = params?.exceptionDetails || {};
    const exception = detail.exception || {};
    // CDP 的 detail.text 通常只有 "Uncaught"，真正的错误消息在 exception.description 首行。
    const firstLine = (value) => String(value || "").split("\n")[0].trim();
    const message = [firstLine(detail.text), firstLine(exception.description || exception.value)].filter(Boolean).join("：") || "未捕获异常";
    const line = Number.isFinite(detail.lineNumber) ? detail.lineNumber : null;
    this.recordConsoleEntry({
      kind: "exception",
      level: "error",
      text: message.slice(0, BROWSER_CONSOLE_TEXT_MAX),
      url: this.state.url || "",
      at: new Date().toISOString(),
      line,
      location: detail.url ? `${detail.url}:${(line ?? 0) + 1}` : null,
    });
  }

  async connectToTarget(target) {
    // 新版 Chromium 的页面级 websocket 在部分 Windows 环境中能握手但不返回
    // Page.enable 响应。使用浏览器级 websocket + flatten attach 是 DevTools
    // 自身的连接方式，兼容 Edge/Chrome 新版，也为多标签切换保留清晰的会话边界。
    let version = null;
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/json/version`, { signal: AbortSignal.timeout(2500) });
      version = await response.json();
    } catch {}
    const browserWs = version?.webSocketDebuggerUrl;
    if (!browserWs) throw new Error("浏览器 CDP 端点缺少浏览器级 websocket");
    this.cdp = new CdpConnection(browserWs);
    await this.cdp.ready;
    this.targetWatcher = false;
    this.installTargetWatcher();
    const attached = await this.cdp.send("Target.attachToTarget", { targetId: target.id, flatten: false });
    if (!attached?.sessionId) throw new Error("浏览器 CDP 未能 attach 当前标签页");
    this.cdp.sessionId = attached.sessionId;
    await this.cdp.send("Page.enable");
    await this.cdp.send("Runtime.enable");
    this.bindPageEvents();
    await this.startScreencast();
    if (target.id) this.activeTargetId = target.id;
    this.state.active = true;
    this.state.startedAt = this.state.startedAt || new Date().toISOString();
    // 原生视图回退原因要保留给用户看；普通启动成功仍清空旧错误。
    if (!String(this.state.error || "").startsWith("原生视图启动失败")) this.state.error = null;
    this.emitState();
    this.scheduleTabsRefresh(100);
  }

  async ensureStarted() {
    // 复用外部实例时进程被强杀不会有 exit 事件：必须探活，否则 navigate/snapshot
    // 会拿着已关闭的 CDP 连接报"浏览器连接已关闭"。
    if (this.state.active && await this.probeAlive()) return;
    await this.start();
  }

  async evaluate(expression) {
    await this.ensureStarted();
    // Electron 宿主：复杂 DOM 脚本走 executeJavaScript（debugger Runtime.evaluate 会死锁）。
    if (this.embedded && typeof this.cdp?.executeJavaScript === "function") {
      return this.cdp.executeJavaScript(expression);
    }
    const result = await this.cdp.send("Runtime.evaluate", { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || "页面脚本执行失败");
    return result.result?.value;
  }

  async refreshTitle() {
    const value = await this.evaluate("({ url: location.href, title: document.title })");
    if (value && typeof value === "object") {
      if (value.url) this.state.url = value.url;
      if (value.title) this.state.title = value.title;
    }
  }

  /**
   * 等待页面真正可用。分两段：
   *   1. 等新文档提交并 readyState=complete —— 用 previousOrigin 判断"确实换了文档"，
   *      否则 Page.navigate 刚发出时读到的还是上一份文档的 complete，会"秒回"；
   *   2. 等内容稳定（连续两次采样一致）—— 覆盖 complete 之后才异步注入正文的页面。
   * @param {number} timeoutMs 总预算
   * @param {{previousOrigin?: number, settleMs?: number, sameDocumentGraceMs?: number}} [options]
   *        previousOrigin：动作前文档的 performance.timeOrigin（判断"确实换了文档"）；
   *        settleMs：内容稳定观察窗（默认 NAV_SETTLE_MS，交互类可调小）；
   *        sameDocumentGraceMs：未观测到新文档时，多久后按"同文档已就绪"放行
   *        （点击/Esc 等不一定导航的动作必须给宽限，否则会白等满预算）
   */
  async waitForLoad(timeoutMs = NAV_TIMEOUT_MS, { previousOrigin = 0, settleMs = NAV_SETTLE_MS, sameDocumentGraceMs = 0 } = {}) {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const grace = Math.max(0, Number(sameDocumentGraceMs) || 0);
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const probe = await this.evaluate(NAV_DOC_PROBE);
        if (probe?.ready === "complete") {
          const navigated = !previousOrigin || probe.origin !== previousOrigin;
          if (navigated || Date.now() - startedAt >= grace) {
            ready = true;
            break;
          }
        }
      } catch {}
      await sleep(150);
    }
    if (!ready) return false;
    // 内容稳定窗口：正文长度与元素数连续两次采样不变即认为脚本注入已落定。
    this.state.phase = "settling"; // T5：进入稳定观察窗
    this.emitState();
    const budget = Math.max(0, Math.min(Number(settleMs) || 0, deadline - Date.now()));
    const settleDeadline = Date.now() + budget;
    let previous = "";
    while (Date.now() < settleDeadline) {
      let metric = "";
      try { metric = String(await this.evaluate(NAV_CONTENT_PROBE) || ""); } catch {}
      if (metric && metric === previous) { this.state.phase = ""; this.emitState(); return true; }
      previous = metric;
      await sleep(NAV_SETTLE_POLL_MS);
    }
    this.state.phase = "";
    this.emitState();
    return true;
  }

  async navigate(rawUrl) {
    const url = normalizeNavUrl(rawUrl);
    // 导航页是本机服务自己的页面，域名白名单不应把它拦掉；其余地址仍走守卫。
    if (!isBrowserHomeUrl(url)) assertUrlAllowed(url);
    await this.ensureStarted();
    this.state.loading = true;
    this.state.url = url;
    this.state.navigation = null;
    this.state.phase = "navigating"; // T5
    this.emitAgentAction({ kind: "navigate", url }); // T4
    this.emitState();
    // 导航前记录当前文档身份与地址：仅当目标确实是另一个文档时才要求
    // timeOrigin 变化（否则同文档的 hash 跳转会被误判成"没换页"而白等 8 秒）。
    const before = await this.evaluate("({ origin: Number(performance.timeOrigin) || 0, href: location.href })").catch(() => null);
    const stripHash = (value) => String(value || "").split("#")[0].replace(/\/+$/, "");
    const sameDocument = stripHash(before?.href) === stripHash(url);
    await this.cdp.send("Page.navigate", { url });
    await this.waitForLoad(NAV_TIMEOUT_MS, { previousOrigin: sameDocument ? 0 : Number(before?.origin || 0) });
    this.state.loading = false;
    this.state.phase = ""; // T5：导航等待结束（含超时）统一清零
    if (this.state.error && this.state.error.startsWith("页面加载超时")) this.state.error = null;
    await this.refreshTitle().catch(() => {});
    // 站点归属：错误页/重定向必须如实呈现，不能把 chrome-error 或登录页当成目标站点。
    let finalUrl = this.state.url;
    try {
      const observed = await this.evaluate("location.href");
      if (observed) finalUrl = String(observed);
    } catch {}
    const navigation = classifyNavigation({ requestedUrl: url, finalUrl });
    this.state.navigation = navigation;
    if (navigation.failed) this.state.error = navigation.reason;
    else if (this.state.error && this.state.error.startsWith("页面加载失败")) this.state.error = null;
    this.emitState();
    this.scheduleTabsRefresh();
    return this.stateView();
  }

  async snapshot() {
    const value = await this.evaluate(SNAPSHOT_SCRIPT);
    if (value?.url) this.state.url = value.url;
    if (value?.title) this.state.title = value.title;
    this.emitState();
    return value || { url: this.state.url, title: this.state.title, elements: [], text: "" };
  }

  /** 单指轻触（touch 设备）；touchEnd 的 touchPoints 按 CDP 约定传空数组。 */
  async tapPoint(point) {
    const touchPoint = { x: point.x, y: point.y, id: 1, radiusX: 1, radiusY: 1, force: 1 };
    await this.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [touchPoint] });
    await this.cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  async click(ref) {
    const safe = String(ref || "").trim();
    if (!/^e\d+$/.test(safe)) throw new Error(`无效的元素编号：${ref}（请先 browser_snapshot 获取）`);
    const box = await this.evaluate(`(() => {
      const el = document.querySelector('[data-oaw-ref="${safe}"]');
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, text: String(el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 80) };
    })()`);
    if (!box) throw new Error(`页面上没有编号 ${safe} 的元素，请重新 browser_snapshot`);
    const point = { x: Math.round(box.x), y: Math.round(box.y) };
    // 点击前记录文档身份：点链接/提交按钮会触发导航，需要等新文档而不是当前页的 complete。
    const previousOrigin = Number(await this.evaluate("Number(performance.timeOrigin) || 0").catch(() => 0)) || 0;
    // T4：广播虚拟鼠标位置与点击目标，让面板实时呈现 Agent 的动作
    this.emitAgentAction({
      kind: "click",
      nx: point.x / Math.max(1, this.state.viewport.width),
      ny: point.y / Math.max(1, this.state.viewport.height),
      text: box.text,
    });
    if (this.state.device?.touch) {
      await this.tapPoint(point);
    } else {
      await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none", clickCount: 0 });
      await this.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
      await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
    }
    await sleep(600);
    // 交互场景的稳定窗给短一些：多数点击只是局部刷新，不值得等满默认窗口。
    await this.waitForLoad(8000, { previousOrigin, settleMs: 1200, sameDocumentGraceMs: 800 }).catch(() => {});
    await this.refreshTitle().catch(() => {});
    // B2 兜底：点击可能触发 window.open / target=_blank；即使 target watcher 不可用，
    // 也在这里安排一次标签刷新，保证新标签最终出现在标签栏。
    this.scheduleTabsRefresh(400);
    this.emitState();
    return { clicked: safe, text: box.text, url: this.state.url };
  }

  async type(ref, text, { submit = false } = {}) {
    const safe = String(ref || "").trim();
    if (!/^e\d+$/.test(safe)) throw new Error(`无效的元素编号：${ref}（请先 browser_snapshot 获取）`);
    const focused = await this.evaluate(`(() => {
      const el = document.querySelector('[data-oaw-ref="${safe}"]');
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.focus();
      if (el.isContentEditable) { el.textContent = ''; } else { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
      return true;
    })()`);
    if (!focused) throw new Error(`页面上没有编号 ${safe} 的元素，请重新 browser_snapshot`);
    this.emitAgentAction({ kind: "type", text: String(text ?? "") }); // T4
    await this.cdp.send("Input.insertText", { text: String(text ?? "") });
    if (submit) {
      await this.press("Enter");
    } else {
      await sleep(200);
    }
    return { typed: safe, chars: String(text ?? "").length, submitted: Boolean(submit) };
  }

  async press(key) {
    const keyName = String(key || "Enter").trim() || "Enter";
    const map = {
      Enter: { code: "Enter", keyCode: 13, text: "\r" },
      Tab: { code: "Tab", keyCode: 9, text: "\t" },
      Escape: { code: "Escape", keyCode: 27, text: "" },
      Backspace: { code: "Backspace", keyCode: 8, text: "" },
      ArrowDown: { code: "ArrowDown", keyCode: 40, text: "" },
      ArrowUp: { code: "ArrowUp", keyCode: 38, text: "" },
      PageDown: { code: "PageDown", keyCode: 34, text: "" },
      PageUp: { code: "PageUp", keyCode: 33, text: "" },
    };
    const info = map[keyName] || map.Enter;
    await this.ensureStarted();
    this.emitAgentAction({ kind: "key", key: keyName }); // T4
    // 回车常触发搜索/表单提交（必然导航）：记录文档身份，等的是新页而不是当前页。
    const previousOrigin = Number(await this.evaluate("Number(performance.timeOrigin) || 0").catch(() => 0)) || 0;
    const base = { key: keyName, code: info.code, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode };
    // text/unmodifiedText 是表单回车提交的关键：缺省时多数页面不会触发提交行为
    const down = info.text ? { ...base, text: info.text, unmodifiedText: info.text } : base;
    await this.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...down });
    await this.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    await sleep(600);
    await this.waitForLoad(10000, { previousOrigin, sameDocumentGraceMs: 800 }).catch(() => {});
    await this.refreshTitle().catch(() => {});
    this.emitState();
    return { pressed: keyName };
  }

  async scroll(direction = "down", amount = 600) {
    const delta = direction === "up" ? -Math.abs(amount) : Math.abs(amount);
    this.emitAgentAction({ kind: "scroll", direction }); // T4
    const value = await this.evaluate(`(() => { window.scrollBy(0, ${Number(delta) || 600}); return { y: window.scrollY, height: document.body.scrollHeight }; })()`);
    await sleep(400);
    return value || {};
  }

  /**
   * 滚动 CSS 选择器指定的内部滚动容器（SPA 信息流常在内层容器滚动，导航键不生效），
   * 返回前后 scrollTop/scrollHeight/clientHeight 与 moved，便于 Agent 核验。
   */
  async scrollContainer(selector, direction = "down", amount = 600) {
    const delta = direction === "up" ? -Math.abs(amount) : Math.abs(amount);
    this.emitAgentAction({ kind: "scroll", direction, selector }); // T4
    const value = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(String(selector))});
      if (!el) return { found: false };
      const before = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
      el.scrollBy(0, ${Number(delta) || 600});
      const after = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
      return { found: true, before, after, moved: Math.abs(after.scrollTop - before.scrollTop) > 0 };
    })()`);
    await sleep(400);
    if (!value || value.found === false) {
      throw Object.assign(new Error(`未找到可滚动容器：${selector}`), { code: "CONTAINER_NOT_FOUND" });
    }
    return { selector, before: value.before, after: value.after, moved: value.moved };
  }

  async screenshot(options = {}) {
    // G7：支持 png（地图导出需要无损位图）；缺省 jpeg 保持既有行为零变化。
    const format = options.format === "png" ? "png" : "jpeg";
    await this.ensureStarted();
    const result = await this.cdp.send("Page.captureScreenshot", format === "png" ? { format: "png" } : { format: "jpeg", quality: 90 });
    const data = result.data || "";
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const file = path.join(SHOT_DIR, `shot-${Date.now()}${format === "png" ? ".png" : ".jpg"}`);
    try { fs.writeFileSync(file, Buffer.from(data, "base64")); } catch {}
    this.lastFrameAt = Date.now();
    this.frame = { data, at: this.lastFrameAt, width: this.state.viewport.width, height: this.state.viewport.height };
    this.queueFrameBroadcast({ data, at: this.frame.at, width: this.frame.width, height: this.frame.height });
    return { file, base64: data, bytes: Buffer.byteLength(data, "base64"), url: this.state.url };
  }

  /** B4（OAW_BROWSER_FULLPAGE，默认开）：整页 PNG（captureBeyondViewport），落盘并返回 base64。 */
  async fullpageScreenshot(expectedTabId = "") {
    await this.ensureStarted();
    this.beginExport(expectedTabId, "导出图片");
    try {
      const result = await this.cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      const data = result.data || "";
      if (!data) throw new Error("整页截图失败：浏览器未返回图像数据");
      fs.mkdirSync(SHOT_DIR, { recursive: true });
      const file = path.join(SHOT_DIR, `shot-full-${Date.now()}.png`);
      try { fs.writeFileSync(file, Buffer.from(data, "base64")); } catch {}
      return { file, base64: data, bytes: Buffer.byteLength(data, "base64"), url: redactApiToken(this.state.url) };
    } finally {
      this.endExport();
    }
  }

  /** B4（OAW_BROWSER_FULLPAGE，默认开）：整页 PDF（Page.printToPDF），落盘并返回 base64。 */
  async printToPdf(expectedTabId = "") {
    await this.ensureStarted();
    this.beginExport(expectedTabId, "导出 PDF");
    try {
      const result = await this.cdp.send("Page.printToPDF", { printBackground: true, preferCSSPageSize: true });
      const data = result.data || "";
      if (!data) throw new Error("PDF 导出失败：浏览器未返回数据");
      fs.mkdirSync(SHOT_DIR, { recursive: true });
      const file = path.join(SHOT_DIR, `page-${Date.now()}.pdf`);
      try { fs.writeFileSync(file, Buffer.from(data, "base64")); } catch {}
      return { file, base64: data, bytes: Buffer.byteLength(data, "base64"), url: redactApiToken(this.state.url) };
    } finally {
      this.endExport();
    }
  }

  async back() {
    await this.ensureStarted();
    this.emitAgentAction({ kind: "back" }); // T4
    const previousOrigin = Number(await this.evaluate("Number(performance.timeOrigin) || 0").catch(() => 0)) || 0;
    await this.evaluate("history.back()");
    await sleep(800);
    await this.waitForLoad(8000, { previousOrigin, sameDocumentGraceMs: 800 }).catch(() => {});
    await this.refreshTitle().catch(() => {});
    this.emitState();
    return this.stateView();
  }

  async close() {
    const child = this.child;
    const port = this.port;
    this.state.active = false;
    this.stopWatching();
    this.subscriberCount = 0;
    await this.stopScreencast();
    this.clearFrameBroadcast();
    this.frame = null;
    this.lastFrameAt = 0;
    // 关闭即清空操作记录：下次打开不应看到上一次会话的站点。
    this.actionLog = [];
    this.actionTotal = 0;
    this.actionSites = [];
    // 控制台缓冲同理：关闭后旧页面日志没有意义，也避免下次误读。
    this.consoleLog = [];
    this.consoleTotal = 0;
    this.consoleDropped = 0;
    this.state.navigation = null;
    this.emitState();
    broadcast(this.key, "closed", {});
    try { this.cdp?.close(); } catch {}
    this.cdp = null;
    if (this.embedded) {
      const host = getEmbeddedBrowserHost();
      try { await host?.detach?.(this.key); } catch {}
      this.embedded = false;
      this.driver = "system";
    }
    this.child = null;
    try { fs.rmSync(this.portFile, { force: true }); } catch {}
    if (port) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
        const list = await response.json();
        for (const target of list.filter((item) => item.type === "page")) {
          fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => {});
        }
      } catch {}
    }
    if (port) {
      // 复用模式（无子进程句柄）：通过浏览器级 CDP 优雅关闭
      try {
        const versionResponse = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
        const version = await versionResponse.json();
        if (version?.webSocketDebuggerUrl) {
          const browserConnection = new CdpConnection(version.webSocketDebuggerUrl);
          await browserConnection.ready;
          await browserConnection.send("Browser.close").catch(() => {});
          browserConnection.close();
        }
      } catch {}
    }
    // 按 profile 兜底清理进程：Chromium 在 Windows 上可能"启动器进程先退出"，
    // child.pid 不等于真实浏览器进程号，只靠 taskkill child 会留下孤儿进程。
    const killed = await killBrowserProcessesForProfile(this.profileDir);
    if (killed === 0 && child?.pid) {
      await new Promise((resolve) => {
        execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => resolve());
        setTimeout(resolve, 3000);
      });
    }
    // 关掉进程后清一次单例锁：避免下次启动因残留锁以退出码 21 失败
    clearProfileLocks(this.profileDir);
    this.state.processCount = killed;
  }
}

export function getBrowserSession(key) {
  return sessions.get(key) || null;
}

/**
 * 记录浏览器动作到面板“操作记录”（找不到会话时静默忽略）。
 * 关闭动作不是“访问的网站”，不入记录。
 */
export function recordBrowserStep(key, entry = {}) {
  if (String(entry.kind || "") === "close") return;
  const session = sessions.get(key);
  if (!session) return;
  try { session.recordAction(entry); } catch {}
}

/**
 * 获取活动会话；服务重启后若浏览器进程仍存活，自动复用重连（无需重新 open）。
 */
async function requireActiveSession(key) {
  let session = sessions.get(key);
  if (!session) {
    session = await sessionFor(key);
    const reused = await session.tryReuse().catch(() => false);
    if (!reused) {
      sessions.delete(key); // 复用失败不留空会话，保持注册表干净
      const error = new Error("浏览器尚未启动，请先调用 browser_open 打开网页");
      error.code = "BROWSER_NOT_STARTED";
      throw error;
    }
  }
  if (!session.state.active) {
    const error = new Error("浏览器尚未启动，请先调用 browser_open 打开网页");
    error.code = "BROWSER_NOT_STARTED";
    throw error;
  }
  return session;
}

async function sessionFor(key) {
  if (!sessions.has(key)) sessions.set(key, new BrowserSession(key));
  return sessions.get(key);
}

/** 打开/切换页面（首次调用会启动浏览器；URL 非法时不启动）。 */
export async function browserOpen(key, url) {
  const raw = String(url ?? "").trim();
  // 空地址 → 导航页；显式地址先校验，避免为无效地址启动浏览器。
  const target = raw ? normalizeNavUrl(raw) : browserHomeUrl();
  const session = await sessionFor(key);
  session.assertAgentWrite("open");
  await session.ensureStarted();
  return session.navigate(target);
}

/** 观察页面：可交互元素编号清单 + 正文摘要。 */
export async function browserSnapshot(key) {
  const session = await requireActiveSession(key);
  return session.snapshot();
}

/**
 * 读取当前页面的控制台日志与未捕获异常（批次 3，只读）。
 * 与 browserSnapshot 同口径：不加归属守卫，用户接管期间也能读，且不改变主人归属。
 */
export async function browserConsole(key, { levels = [], limit = 30 } = {}) {
  const session = await requireActiveSession(key);
  const wanted = new Set(
    (Array.isArray(levels) ? levels : [levels]).map((item) => String(item || "").toLowerCase()).filter(Boolean),
  );
  const all = Array.isArray(session.consoleLog) ? session.consoleLog.slice() : [];
  const filtered = wanted.size ? all.filter((entry) => wanted.has(String(entry.level || "").toLowerCase())) : all;
  const max = Math.max(1, Math.min(Number(limit) || 30, BROWSER_CONSOLE_LIMIT));
  const entries = filtered.slice(-max);
  const counts = { console: 0, exception: 0, error: 0, warning: 0, log: 0 };
  for (const entry of all) {
    if (entry.kind === "exception") counts.exception += 1;
    else counts.console += 1;
    const level = String(entry.level || "");
    if (level === "error") counts.error += 1;
    else if (level === "warning" || level === "warn") counts.warning += 1;
    else if (level === "log") counts.log += 1;
  }
  return {
    entries,
    truncated: filtered.length > entries.length,
    filteredOut: all.length - filtered.length,
    total: session.consoleTotal || all.length,
    dropped: session.consoleDropped || 0,
    counts,
    url: session.state.url || "",
    title: session.state.title || "",
  };
}

/** 交互后补一帧：保证面板与页面同步，不依赖 CDP 推流是否健康（推流静默失效时也能刷新）。 */
function syncFrameSoon(session, delay = 60) {
  if (!session || session.subscriberCount <= 0) return;
  // 推流正常时不再额外截整帧：screencast 会推变化帧，重复截图只会增加编码与带宽。
  if (session.screencastOn) return;
  setTimeout(() => { session.captureFrame().catch(() => {}); }, delay);
}

function shouldSyncFrame(action, payload = {}) {
  if (action === "pointer") return String(payload.phase || "") === "up";
  if (action === "touch") return ["tap", "end", "up"].includes(String(payload.phase || "tap"));
  return ["click", "wheel", "type", "key", "scroll", "navigate", "back", "reload", "tab_new", "tab_switch", "tab_close"].includes(action);
}

/** 开关校验统一入口：与既有 FLAG_DISABLED 语义一致（关时抛错、不进入会话）。 */
function assertBrowserFlag(enabled, envName, label) {
  if (!enabled) {
    throw Object.assign(new Error(`${label}未开启（${envName}=1）`), { code: "FLAG_DISABLED" });
  }
}

/** 构造等待条件表达式：urlFragment / text / selector 三选一（优先级 selector > text > urlFragment），用 JSON.stringify 拼参防注入。 */
function waitConditionExpression(condition = {}) {
  const selector = String(condition.selector || "").trim();
  const text = String(condition.text || "");
  const urlFragment = String(condition.urlFragment || "").trim();
  if (selector) return { kind: "selector", expr: `Boolean(document.querySelector(${JSON.stringify(selector)}))` };
  if (text) return { kind: "text", expr: `(document.body ? document.body.innerText : '').includes(${JSON.stringify(text)})` };
  if (urlFragment) return { kind: "urlFragment", expr: `location.href.includes(${JSON.stringify(urlFragment)})` };
  throw Object.assign(new Error("等待条件为空：请提供 urlFragment / text / selector 之一"), { code: "INVALID_WAIT_CONDITION" });
}

/** 轮询等待条件成立；超时返回 matched:false（不抛错，调用方据此判断）。 */
async function waitForCondition(session, condition, { timeoutMs = 15000, intervalMs = 300 } = {}) {
  const { kind, expr } = waitConditionExpression(condition);
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(1000, Number(timeoutMs) || 15000);
  const interval = Math.max(100, Number(intervalMs) || 300);
  const readView = () => session.evaluate("({ url: location.href, title: document.title })").catch(() => null);
  session.state.phase = "waiting-condition"; // T5
  session.emitState();
  while (Date.now() < deadline) {
    let matched = false;
    try { matched = (await session.evaluate(expr)) === true; } catch {}
    if (matched) {
      session.state.phase = "";
      session.emitState();
      const view = await readView();
      return { matched: true, kind, elapsedMs: Date.now() - startedAt, url: view?.url || session.state.url, title: view?.title || session.state.title };
    }
    await sleep(interval);
  }
  session.state.phase = "";
  session.emitState();
  const view = await readView();
  return { matched: false, kind, elapsedMs: Date.now() - startedAt, url: view?.url || session.state.url, title: view?.title || session.state.title };
}

/** 抽取表达式：text 走 innerText；markdown 走自研基础块级/行内序列化（标题/列表/链接/强调）。 */
function extractExpression(selector, format) {
  const scope = selector ? `document.querySelector(${JSON.stringify(selector)})` : "document.body";
  if (format !== "markdown") {
    return `(() => {
      const scope = ${scope};
      if (!scope) return { found: false };
      return { found: true, text: String(scope.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim(), url: location.href, title: document.title };
    })()`;
  }
  return `(() => {
    const root = ${scope};
    if (!root) return { found: false };
    const lines = [];
    const inline = (el) => {
      let out = '';
      for (const node of el.childNodes) {
        if (node.nodeType === 3) { out += String(node.nodeValue || '').replace(/\\s+/g, ' '); continue; }
        if (node.nodeType !== 1) continue;
        const tag = node.tagName.toLowerCase();
        if (tag === 'br') { out += '\\n'; continue; }
        if (tag === 'a') {
          const href = node.getAttribute('href') || '';
          const t = inline(node).trim();
          out += (href && !href.startsWith('javascript:')) ? '[' + t + '](' + href + ')' : t;
          continue;
        }
        if (tag === 'strong' || tag === 'b') { out += '**' + inline(node).trim() + '**'; continue; }
        if (tag === 'em' || tag === 'i') { out += '*' + inline(node).trim() + '*'; continue; }
        if (tag === 'img') { const src = node.getAttribute('src') || ''; if (src) out += '![' + (node.getAttribute('alt') || '') + '](' + src + ')'; continue; }
        out += inline(node);
      }
      return out;
    };
    const block = (el) => {
      for (const node of el.children) {
        const tag = node.tagName.toLowerCase();
        if (/^h[1-6]$/.test(tag)) { lines.push('#'.repeat(Number(tag[1])) + ' ' + inline(node).trim(), ''); continue; }
        if (tag === 'li') { lines.push('- ' + inline(node).trim()); continue; }
        if (['ul','ol','div','section','article','main','nav','header','footer','aside'].includes(tag)) { block(node); continue; }
        const t = inline(node).trim();
        if (t) lines.push(t, '');
      }
    };
    block(root);
    return { found: true, text: lines.join('\\n').replace(/\\n{3,}/g, '\\n\\n').trim(), url: location.href, title: document.title };
  })()`;
}

export async function browserClick(key, ref) {
  const session = await requireActiveSession(key);
  session.assertAgentWrite("click");
  const result = await session.click(ref);
  syncFrameSoon(session);
  return result;
}

export async function browserType(key, ref, text, options = {}) {
  const session = await requireActiveSession(key);
  session.assertAgentWrite("type");
  const result = await session.type(ref, text, options);
  syncFrameSoon(session);
  return result;
}

export async function browserPress(key, pressKey) {
  const session = await requireActiveSession(key);
  session.assertAgentWrite("press");
  const result = await session.press(pressKey);
  syncFrameSoon(session);
  return result;
}

export async function browserScroll(key, direction, amount, options = {}) {
  const selector = String(options?.selector || "").trim();
  // 无 selector：与历史基线逐字一致（window 滚动，返回 { y, height }）。
  if (!selector) {
    const session = await requireActiveSession(key);
    session.assertAgentWrite("scroll");
    const result = await session.scroll(direction, amount);
    syncFrameSoon(session);
    return result;
  }
  // 带 selector：内部滚动容器（开关 OAW_BROWSER_SCROLL_CONTAINER）。
  assertBrowserFlag(RUNTIME_FLAGS.browserScrollContainer, "OAW_BROWSER_SCROLL_CONTAINER", "容器滚动");
  const session = await requireActiveSession(key);
  session.assertAgentWrite("scroll");
  const result = await session.scrollContainer(selector, direction, amount);
  syncFrameSoon(session);
  return result;
}

/** 原子 A1：等待 URL 片段 / 可见文本 / CSS 选择器成立（开关 OAW_BROWSER_WAIT_FOR）。 */
export async function browserWaitFor(key, condition, options = {}) {
  assertBrowserFlag(RUNTIME_FLAGS.browserWaitFor, "OAW_BROWSER_WAIT_FOR", "浏览器等待");
  const session = await requireActiveSession(key);
  return waitForCondition(session, condition, options);
}

/** 原子 A2：点击 ref 并等待一个条件成立（合并 click + wait，开关 OAW_BROWSER_ACT）。 */
export async function browserAct(key, ref, condition, options = {}) {
  assertBrowserFlag(RUNTIME_FLAGS.browserAct, "OAW_BROWSER_ACT", "点击并等待");
  const session = await requireActiveSession(key);
  session.assertAgentWrite("click");
  const clicked = await session.click(ref);
  const waited = await waitForCondition(session, condition, options);
  syncFrameSoon(session);
  return {
    clicked: clicked.clicked,
    text: clicked.text,
    url: waited.url || clicked.url,
    matched: waited.matched,
    kind: waited.kind,
    elapsedMs: waited.elapsedMs,
  };
}

/** 原子 A4：从 body 或 CSS 选择器区域抽取限长 text / 基础 Markdown（开关 OAW_BROWSER_EXTRACT）。 */
export async function browserExtract(key, options = {}) {
  assertBrowserFlag(RUNTIME_FLAGS.browserExtract, "OAW_BROWSER_EXTRACT", "区域正文抽取");
  const session = await requireActiveSession(key);
  const selector = String(options.selector || "").trim();
  const format = options.format === "markdown" ? "markdown" : "text";
  const maxChars = Math.max(200, Math.min(20000, Number(options.maxChars) || 4000));
  const value = await session.evaluate(extractExpression(selector, format));
  if (!value || value.found === false) {
    throw Object.assign(new Error(`未找到抽取区域：${selector || "body"}`), { code: "EXTRACT_TARGET_NOT_FOUND" });
  }
  const full = String(value.text || "");
  const truncated = full.length > maxChars;
  return {
    url: value.url || session.state.url,
    title: value.title || session.state.title,
    selector: selector || "body",
    format,
    text: truncated ? full.slice(0, maxChars) : full,
    truncated,
    chars: full.length,
  };
}

/** 原子 A5：对原生 <select> 按 value/label/index 选择（开关 OAW_BROWSER_SELECT_OPTION）。 */
export async function browserSelectOption(key, ref, options = {}) {
  assertBrowserFlag(RUNTIME_FLAGS.browserSelectOption, "OAW_BROWSER_SELECT_OPTION", "原生下拉选择");
  const session = await requireActiveSession(key);
  session.assertAgentWrite("select");
  const safe = String(ref || "").trim();
  if (!/^e\d+$/.test(safe)) throw new Error(`无效的元素编号：${ref}（请先 browser_snapshot 获取）`);
  const mode = options.value != null ? "value" : (options.label != null ? "label" : (options.index != null ? "index" : ""));
  if (!mode) {
    throw Object.assign(new Error("请提供 value / label / index 之一"), { code: "INVALID_SELECT_OPTION" });
  }
  const valueJson = JSON.stringify(options.value == null ? "" : String(options.value));
  const labelJson = JSON.stringify(options.label == null ? "" : String(options.label));
  const indexJson = JSON.stringify(options.index == null ? -1 : Number(options.index));
  const expr = `(() => {
    const el = document.querySelector('[data-oaw-ref="${safe}"]');
    if (!el) return { found: false };
    if (el.tagName !== 'SELECT') return { found: true, isSelect: false, tag: el.tagName.toLowerCase() };
    const opts = Array.from(el.options);
    const mode = ${JSON.stringify(mode)};
    let target = -1;
    if (mode === 'value') target = opts.findIndex((o) => o.value === ${valueJson});
    else if (mode === 'label') target = opts.findIndex((o) => String(o.label) === ${labelJson});
    else target = Number(${indexJson});
    if (target < 0 || target >= opts.length) {
      return { found: true, isSelect: true, matched: false, options: opts.map((o) => ({ value: o.value, label: o.label })).slice(0, 50) };
    }
    el.selectedIndex = target;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const selected = el.options[el.selectedIndex];
    return { found: true, isSelect: true, matched: true, selected: { value: selected.value, label: selected.label, index: el.selectedIndex } };
  })()`;
  const result = await session.evaluate(expr);
  if (!result || result.found === false) throw new Error(`页面上没有编号 ${safe} 的元素，请重新 browser_snapshot`);
  if (result.isSelect === false) {
    throw Object.assign(new Error(`编号 ${safe} 不是原生 <select>（实际为 <${result.tag}>）`), { code: "NOT_A_SELECT" });
  }
  if (result.matched === false) {
    throw Object.assign(new Error(`未匹配到选项（可用：${JSON.stringify(result.options || [])}）`), { code: "OPTION_NOT_FOUND" });
  }
  await sleep(400);
  await session.waitForLoad(4000, { sameDocumentGraceMs: 600 }).catch(() => {});
  await session.refreshTitle().catch(() => {});
  session.emitState();
  syncFrameSoon(session);
  return { ref: safe, selected: result.selected };
}

/**
 * 拼接 DevTools 前端地址（纯函数，离线测试直接 import）。
 * 非法端口/空 targetId 返回空串，由调用方给出可解释错误。
 */
export function buildDevtoolsUrl(port, targetId) {
  const value = Number(port);
  const id = String(targetId || "").trim();
  if (!Number.isInteger(value) || value <= 0 || value > 65535 || !id) return "";
  return `http://127.0.0.1:${value}/devtools/inspector.html?ws=127.0.0.1:${value}/devtools/page/${encodeURIComponent(id)}`;
}

/**
 * 带 Origin 的 WebSocket Upgrade 探测（2026-12-12）。
 *
 * 为什么需要：Chrome/Edge 111+ 会拒绝 DevTools 前端页面（Origin=http://127.0.0.1:PORT）
 * 连 CDP，除非启动时带 `--remote-allow-origins`。复用的旧浏览器进程可能没有该参数，
 * 服务端无法从 HTTP 200 看出问题，必须模拟前端带 Origin 握手：
 *   101 → 放行；403 → Origin 被拒绝；其他 → 不可用。
 * 用 node:http 手写握手，不新增 `ws` 依赖。
 */
export function probeDevtoolsOrigin(port, targetId, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const value = Number(port);
    const id = String(targetId || "").trim();
    if (!Number.isInteger(value) || value <= 0 || value > 65535 || !id) {
      resolve({ ok: false, status: 0, code: "INVALID" });
      return;
    }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { request.destroy(); } catch {}
      resolve(result);
    };
    const request = http.request({
      host: "127.0.0.1",
      port: value,
      path: `/devtools/page/${encodeURIComponent(id)}`,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        Origin: `http://127.0.0.1:${value}`,
      },
    }, (response) => {
      const status = Number(response.statusCode) || 0;
      response.resume();
      finish({ ok: false, status, code: status === 403 ? "ORIGIN_REJECTED" : `HTTP_${status}` });
    });
    request.setTimeout(Math.max(500, Number(timeoutMs) || 3000), () => {
      finish({ ok: false, status: 0, code: "TIMEOUT" });
    });
    request.on("upgrade", () => finish({ ok: true, status: 101, code: "" }));
    request.on("error", (error) => finish({ ok: false, status: 0, code: String(error?.code || "ERROR") }));
    request.end();
  });
}

/** 打开当前标签的调试工具：web 返回 DevTools 前端 URL；embedded 由壳宿主原生打开。 */
export async function browserOpenDevtools(key) {
  const session = await requireActiveSession(key);
  if (session.embedded) {
    const host = getEmbeddedBrowserHost();
    if (typeof host?.openDevTools !== "function") {
      throw Object.assign(new Error("当前桌面壳版本不支持调试工具"), {
        code: "DRIVER_UNSUPPORTED",
        hint: "请升级规聚桌面版后重试",
      });
    }
    await host.openDevTools(session.key);
    return { mode: "embedded", url: "" };
  }
  if (!session.activeTargetId) await session.refreshTabs().catch(() => {});
  const targetId = String(session.activeTargetId || "");
  if (!targetId) throw Object.assign(new Error("当前没有活动标签页"), { code: "NO_ACTIVE_TAB" });
  const probe = await probeDevtoolsOrigin(session.port, targetId);
  if (!probe.ok) {
    const rejected = probe.code === "ORIGIN_REJECTED";
    const error = new Error(rejected
      ? "调试工具被浏览器 Origin 校验拒绝，请关闭内置浏览器后重新打开再试"
      : "调试工具不可用，请确认内置浏览器已启动后重试");
    error.code = rejected ? "DEVTOOLS_ORIGIN_REJECTED" : "DEVTOOLS_UNAVAILABLE";
    error.hint = rejected ? "请关闭内置浏览器后重新打开再试" : "请确认内置浏览器已启动后重试";
    throw error;
  }
  return { mode: "cdp", url: buildDevtoolsUrl(session.port, targetId) };
}

export async function browserScreenshot(key, options = {}) {
  return (await requireActiveSession(key)).screenshot(options);
}

/** B4：整页 PNG（开关 OAW_BROWSER_FULLPAGE）。options.tabId 用于防止导出期间切标签。 */
export async function browserFullpageScreenshot(key, options = {}) {
  if (!RUNTIME_FLAGS.browserFullpage) {
    throw Object.assign(new Error("整页截图未开启（OAW_BROWSER_FULLPAGE=1）"), { code: "FLAG_DISABLED" });
  }
  return (await requireActiveSession(key)).fullpageScreenshot(String(options?.tabId || ""));
}

/** B4：整页 PDF 导出（开关 OAW_BROWSER_FULLPAGE）。options.tabId 用于防止导出期间切标签。 */
export async function browserPrintToPdf(key, options = {}) {
  if (!RUNTIME_FLAGS.browserFullpage) {
    throw Object.assign(new Error("PDF 导出未开启（OAW_BROWSER_FULLPAGE=1）"), { code: "FLAG_DISABLED" });
  }
  return (await requireActiveSession(key)).printToPdf(String(options?.tabId || ""));
}

/** B3：面板可见性联动暂停/恢复推流（开关 OAW_BROWSER_ADAPTIVE_STREAM）。 */
export async function browserSetStreamPaused(key, paused) {
  const session = getBrowserSession(key);
  if (!session) return;
  await session.setStreamPaused(paused);
}

// ---- G7 批量导出所需的底座包装（仅服务端编排使用，不暴露 HTTP 路由） ----

/** 调整视口尺寸（Emulation.setDeviceMetricsOverride，上限 MAX_CAPTURE）。 */
export async function browserResize(key, width, height) {
  const session = await sessionFor(key);
  return session.resize(width, height);
}

/** 轮询等待页面表达式为真（G7 导出视图就绪信号 window.__OAW_EXPORT_READY）。 */
export async function browserWaitForExpression(key, expression, { timeoutMs = 30000, intervalMs = 300 } = {}) {
  const session = await requireActiveSession(key);
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 30000);
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const value = await session.evaluate(`Boolean(${expression})`);
      if (value === true) return true;
    } catch (e) {
      lastError = String(e?.message || e);
    }
    await sleep(Number(intervalMs) || 300);
  }
  throw new Error(`等待页面就绪超时（${Math.round((Date.now() - deadline + timeoutMs) / 1000)}s）${lastError ? `：${lastError}` : ""}`);
}

/** 只读取值（G7 执行器读取页面状态标记用；不做写入型 evaluate，不暴露 HTTP 路由）。 */
export async function browserEvaluateValue(key, expression) {
  const session = await requireActiveSession(key);
  return session.evaluate(String(expression));
}

const SHOT_FILE_PATTERN = /^[\w-]+\.(jpg|png|pdf)$/;

/** 校验并解析截图/导出文件名 → 绝对路径；防目录穿越，只允许 SHOT_DIR 下的合法产物。 */
export function browserShotFile(name) {
  const clean = String(name || "").trim();
  if (!SHOT_FILE_PATTERN.test(clean)) throw Object.assign(new Error("非法的截图文件名"), { code: "INVALID_SHOT_NAME" });
  const file = path.join(SHOT_DIR, clean);
  if (!file.startsWith(SHOT_DIR)) throw Object.assign(new Error("非法的截图文件名"), { code: "INVALID_SHOT_NAME" });
  if (!fs.existsSync(file)) throw Object.assign(new Error("截图文件不存在或已被清理"), { code: "SHOT_NOT_FOUND" });
  return file;
}

export async function browserBack(key) {
  const session = await requireActiveSession(key);
  session.assertAgentWrite("back");
  const result = await session.back();
  syncFrameSoon(session);
  return result;
}

/** 用户接管：把面板上的点击/输入/导航/滚轮转发到页面。 */
async function dispatchBrowserUserInput(session, action, payload = {}) {
  if (action === "navigate") return session.navigate(payload.url);
  if (action === "click") {
    const point = await session.resolvePoint(payload);
    const useTouch = Boolean(session.state.device?.touch) && payload.pointerType !== "mouse";
    if (useTouch) {
      await session.tapPoint(point);
    } else {
      await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none", clickCount: 0 });
      await session.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1, buttons: 1 });
      await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1, buttons: 0 });
    }
    return { clicked: point, touch: useTouch };
  }
  // 拖拽（滑块验证码、画布、文本选择等）：按下 → 多次移动 → 抬起
  if (action === "pointer") {
    const point = await session.resolvePoint(payload);
    const phase = String(payload.phase || "move");
    const useTouch = payload.pointerType === "touch"
      || (Boolean(session.state.device?.touch) && payload.pointerType !== "mouse");
    if (useTouch) {
      const touchPoint = { x: point.x, y: point.y, id: 1, radiusX: 1, radiusY: 1, force: 1 };
      if (phase === "down") {
        await session.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [touchPoint] });
      } else if (phase === "up") {
        await session.cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await session.cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [touchPoint] });
      }
      return { pointer: phase, point, touch: true };
    }
    if (phase === "down") {
      await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none", clickCount: 0 });
      await session.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1, buttons: 1 });
    } else if (phase === "up") {
      await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1, buttons: 0 });
    } else {
      await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "left", buttons: 1 });
    }
    return { pointer: phase, point };
  }
  if (action === "touch") {
    const point = await session.resolvePoint(payload);
    const phase = String(payload.phase || "tap");
    if (phase === "tap") {
      await session.tapPoint(point);
      return { touch: "tap", point };
    }
    const touchPoint = { x: point.x, y: point.y, id: 1, radiusX: 1, radiusY: 1, force: 1 };
    if (phase === "start" || phase === "down") {
      await session.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [touchPoint] });
    } else if (phase === "end" || phase === "up") {
      await session.cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await session.cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [touchPoint] });
    }
    return { touch: phase, point };
  }
  if (action === "resize") return session.resize(payload);
  if (action === "wheel") {
    const point = await session.resolvePoint(payload);
    const deltaY = Math.max(-3000, Math.min(3000, Number(payload.deltaY) || 0));
    const deltaX = Math.max(-3000, Math.min(3000, Number(payload.deltaX) || 0));
    await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: point.x, y: point.y, deltaX, deltaY, button: "none" });
    return { wheel: { deltaX, deltaY } };
  }
  if (action === "type") {
    await session.cdp.send("Input.insertText", { text: String(payload.text ?? "") });
    return { typed: String(payload.text ?? "").length };
  }
  if (action === "key") return session.press(payload.key || "Enter");
  if (action === "scroll") return session.scroll(payload.direction || "down", payload.amount);
  if (action === "back") return session.back();
  if (action === "reload") return session.reload();
  if (action === "tab_new") return session.newTab(String(payload.url ?? ""));
  if (action === "tab_switch") return session.switchToTarget(String(payload.tabId || ""));
  if (action === "tab_close") return session.closeTab(String(payload.tabId || ""));
  if (action === "tabs") return { tabs: await session.refreshTabs() };
  throw new Error(`不支持的操作：${action}`);
}

/** 面板输入入口：先处理归属（接管/交还），再派发；派发完成后补一帧。 */
export async function browserUserInput(key, payload = {}) {
  const session = await requireActiveSession(key);
  const action = String(payload.action || "");
  // 显式交还 / 主动接管：服务端持有归属，前端不再是“只改本地布尔值”
  if (action === "release") return session.releaseToAgent(payload.reason || "用户交还");
  if (action === "takeover") return session.takeover(payload.reason || "用户主动接管");
  // 只有真正的交互才算接管（resize / tabs 列表不再被误算）
  session.markUserActivity(action);
  const result = await dispatchBrowserUserInput(session, action, payload);
  if (shouldSyncFrame(action, payload)) syncFrameSoon(session);
  return result;
}

/** Agent 侧标签页管理：list / new / switch / close。 */
export async function browserTabs(key, action = "list", tabId = "", url = "") {
  const session = await requireActiveSession(key);
  if (action === "list") return { tabs: await session.refreshTabs() };
  session.assertAgentWrite(`tab_${action}`); // 新建/切换/关闭属于写操作，用户接管期间应等待
  const result = action === "new" ? await session.newTab(String(url ?? ""))
    : action === "switch" ? await session.switchToTarget(String(tabId || ""))
      : action === "close" ? await session.closeTab(String(tabId || ""))
        : (() => { throw new Error(`不支持的标签页操作：${action}`); })();
  syncFrameSoon(session);
  return result;
}

/**
 * 关闭浏览器。默认保护用户接管：用户 3 分钟内操作过时拒绝关闭，
 * 只有面板的“强制关闭”（force）或用户明确要求才真正关闭。
 */
export async function browserClose(key, { force = false, reason = "" } = {}) {
  const session = sessions.get(key);
  if (!session) return { closed: false, message: "没有运行中的浏览器" };
  const recent = session.lastUserInputAt && Date.now() - session.lastUserInputAt < 3 * 60 * 1000;
  if (!force && recent) {
    return {
      closed: false,
      kept: true,
      message: "用户刚刚在浏览器中操作过，已保留浏览器（如确需关闭，请让用户点击面板右上角关闭，或稍后再试）。",
    };
  }
  await session.close();
  sessions.delete(key);
  return { closed: true, reason };
}

/** 服务退出时清理所有浏览器进程（含孤儿进程与 profile 锁）。 */
export async function shutdownBrowsers() {
  const tasks = [];
  for (const [key, session] of sessions.entries()) {
    const profileDir = session.profileDir;
    tasks.push(
      Promise.resolve()
        .then(() => session.close())
        .catch(() => {})
        .then(() => killBrowserProcessesForProfile(profileDir))
        .then(() => clearProfileLocks(profileDir))
        .catch(() => {}),
    );
    sessions.delete(key);
  }
  await Promise.all(tasks);
}

process.on("exit", () => {
  for (const session of sessions.values()) {
    if (session.child?.pid) {
      try { session.child.kill(); } catch {}
    }
  }
});

export function browserStoreInfo() {
  return {
    profileDir: PROFILE_DIR,
    shotDir: SHOT_DIR,
    executable: findBrowserExecutable(),
    headless: process.env.OAW_BROWSER_HEADLESS !== "0",
    sessions: [...sessions.keys()],
  };
}
