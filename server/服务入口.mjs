/**
 * 桌面宿主服务入口（ADR 0024 壳优先）。
 *
 * 为什么需要这一层：`server/index.mjs` 是「副作用式入口」——模块加载即监听，
 * 且 HOST/PORT 在模块顶层从 env 读取。桌面主进程要在**设置完 env 之后**再加载它，
 * 并拿到「端口 / token / 就绪信号」，所以用一个薄包装：
 *
 *   1. 选一个空闲端口（避免 3002 被其他程序占用）；
 *   2. 生成一次性 API token（只监听回环，仍强制鉴权，防本机其他进程直连）；
 *   3. 注入宿主 env（OAW_DESKTOP / OAW_USER_DATA_DIR / OAW_RESOURCES_DIR / OAW_CLIENT_DIST）；
 *   4. 动态 import index.mjs（此时才真正监听）；
 *   5. 轮询 /api/health（或根路径）确认就绪后返回句柄。
 *
 * 停止：服务与桌面主进程同进程，直接 `app.exit()` 即可；本模块额外提供
 * 尽力而为的优雅收尾（触发 SIGTERM 处理链会退出进程，故不在此调用）。
 */

import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

/** 桌面端上次成功监听的端口提示文件（userData 下）。 */
const PORT_HINT_NAME = "desktop-port.json";

function portHintFile(userDataDir) {
  return userDataDir ? path.join(String(userDataDir), PORT_HINT_NAME) : "";
}

function readPortHint(userDataDir) {
  const file = portHintFile(userDataDir);
  if (!file) return 0;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    const port = Number(value?.port);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0;
  } catch {
    return 0;
  }
}

function writePortHint(userDataDir, port) {
  const file = portHintFile(userDataDir);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ port, at: new Date().toISOString() }));
  } catch {}
}

/** 端口当前是否可监听（拿到立即释放，和 pickFreePort 同样的竞态窗口）。 */
function canListen(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/** 向系统要一个空闲端口（拿到后立刻释放，交给服务监听）。 */
export function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * 选择桌面端监听端口（2026-12-08）。
 *
 * 旧实现每次启动都 `listen(0)` 随机取端口，渲染进程的 origin 每次启动都不同；
 * localStorage 按 origin 隔离，导致主题/皮肤/画布标签/会话级预览在桌面端重启后
 * 全部丢失（用户反馈「调成黑色背景，刷新后变白」）。现在优先复用上次成功的端口，
 * 被占用时才换新端口并记住——只要端口没冲突，桌面端 origin 就长期稳定。
 */
export async function chooseDesktopPort(userDataDir) {  const envPort = Number(process.env.OAW_DESKTOP_PORT);
  const preferred = Number.isInteger(envPort) && envPort >= 1024 && envPort <= 65535
    ? envPort
    : readPortHint(userDataDir);
  if (preferred && await canListen(preferred)) {
    writePortHint(userDataDir, preferred);
    return preferred;
  }
  const port = await pickFreePort();
  writePortHint(userDataDir, port);
  return port;
}

async function waitForReady(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { method: "GET" });
      // 任何 HTTP 响应都说明监听成功（404/401 也算就绪）
      if (res.status > 0) {
        try { await res.arrayBuffer(); } catch {}
        return true;
      }
    } catch (error) {
      lastError = String((error && error.message) || error);
    }
    // 就绪轮询 50ms（2026-12-04 启动性能）：本机回环请求，密度高一点才能把
    // 「服务已监听 → 桌面壳建窗口」之间的空等压到最小；失败重试仍受 timeoutMs 约束。
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`服务在 ${timeoutMs}ms 内未就绪：${lastError}`);
}

/**
 * 启动桌面端内嵌服务。
 * @param {{projectDir:string, userDataDir:string, resourcesDir:string, clientDist:string}} options
 * @returns {Promise<{port:number, token:string, url:string, host:string, stop:()=>Promise<void>}>}
 */
export async function startDesktopService(options) {
  const { projectDir, userDataDir, resourcesDir, clientDist } = options || {};
  const port = await chooseDesktopPort(userDataDir);
  const token = crypto.randomBytes(24).toString("hex");
  const host = "127.0.0.1";

  // 关键：必须在 import index.mjs 之前注入，因为 HOST/PORT/API_TOKEN 在模块顶层读取。
  process.env.OAW_DESKTOP = "1";
  process.env.OAW_USER_DATA_DIR = String(userDataDir || "");
  process.env.OAW_RESOURCES_DIR = String(resourcesDir || "");
  process.env.OAW_CLIENT_DIST = String(clientDist || "");
  process.env.OAW_API_TOKEN = token;
  process.env.HOST = host;
  process.env.PORT = String(port);

  const entry = path.join(projectDir || process.cwd(), "server", "index.mjs");
  const url = `http://${host}:${port}`;

  // 动态 import：副作用式入口，加载即监听。
  // 2026-12-10（审计 B5）：必须走 pathToFileURL；手拼 file:// 在安装路径含 #/?/% 时
  // 会被当成 URL 片段/查询分隔符，桌面端启动直接崩溃。
  await import(pathToFileURL(entry).href);
  await waitForReady(`${url}/api/status`);

  return {
    port,
    token,
    url,
    host,
    /** 同进程内无需额外关闭 HTTP；保留签名供主进程统一调用。 */
    async stop() {
      return true;
    },
  };
}
