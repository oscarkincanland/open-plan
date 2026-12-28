import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WORKSPACE_DIR } from "./workspace.mjs";
import { officeLimiter } from "./Pi运行时管理.mjs";
import { runNativeOfficeCommand } from "./文档引擎.mjs";
import { officecliRuntime, createOfficeTempDir } from "./平台/外部二进制.mjs";

const FILE_ARGUMENT_COMMANDS = new Set([
  "view", "get", "set", "batch", "query", "watch", "open", "close", "save", "validate", "refresh", "dump",
  "create", "add", "remove", "move", "swap", "delete", "import", "export",
]);

function createOfficeCliError(message, code, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

/**
 * Office CLI 的文件参数必须相对当前工作区，避免 WSL/Windows 绝对路径混用，
 * 也避免 Agent 越过当前工作区访问其它目录。
 */
export function validateOfficecliArgs(args, cwd = WORKSPACE_DIR) {
  if (!Array.isArray(args) || !args.length) {
    throw createOfficeCliError("Office CLI 命令不能为空", "OFFICECLI_ARGS_INVALID");
  }
  const command = String(args[0] || "").trim().toLowerCase();
  const file = FILE_ARGUMENT_COMMANDS.has(command) ? String(args[1] || "").trim() : "";
  if (!file) return { command, file: null, path: null };
  const root = path.resolve(cwd);
  const target = path.resolve(root, file);
  // 模型有时会直接复述上下文里的绝对路径。只要它仍在当前工作区内，
  // 归一化为相对路径后再交给 Office CLI；越出工作区的路径继续拒绝。
  if (path.isAbsolute(file)) {
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      throw createOfficeCliError("Office CLI 文件路径超出当前工作区范围", "OFFICE_PATH_SCOPE_ERROR", { command, file });
    }
    return { command, file: path.relative(root, target), path: target, absolute: true };
  }
  if (file.split(/[\\/]/).includes("..")) {
    throw createOfficeCliError("Office CLI 文件路径必须是当前工作区内的相对路径", "OFFICE_PATH_SCOPE_ERROR", { command, file });
  }
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw createOfficeCliError("Office CLI 文件路径超出当前工作区范围", "OFFICE_PATH_SCOPE_ERROR", { command, file });
  }
  return { command, file, path: target, absolute: false };
}

/**
 * Office CLI 子进程环境：统一走 officecliRuntime()，包含专用 TEMP/TMP 与
 * OFFICECLI_MAX_DOM_ELEMENTS（供应商默认 300 万会拒开大表）。
 */
function officecliEnv() {
  return officecliRuntime().env;
}

/** 是否"文件被其他进程占用"（OfficeCLI 会以 io_error + being used by another process 报出）。 */
export function isOfficeSharingViolation(result) {
  const text = `${result?.stderr || ""}\n${result?.stdout || ""}\n${result?.text || ""}`;
  return /being used by another process|sharing violation|正在被另一个进程使用/i.test(text);
}

const MUTATING_COMMANDS = new Set(["set", "batch", "add", "remove", "move", "swap", "delete", "create", "import", "save"]);

/** 中断错误：与超时/启动失败区分开，上层可据此不重试（计划 2026-11-03-001 P0-4）。 */
function officeCliAbortError(command) {
  return createOfficeCliError(`Office CLI 命令已被中断：${command.join(" ")}`, "OFFICECLI_ABORTED", { args: command });
}

/**
 * Run an officecli command inside the workspace directory.
 * Returns { code, stdout, stderr, json } — `json` is parsed when --json was used
 * or when output starts with {/[.
 * `signal` 是 Run 级中断信号：CLI 子进程收到 abort 即 SIGTERM；原生路径（纯 JS）
 * 无法杀进程，但用 Promise.race 让工具调用立刻返回 OFFICECLI_ABORTED。
 */
export function runOfficecli(args, { cwd = WORKSPACE_DIR, timeoutMs = 120000, executable = null, signal } = {}) {
  const command = Array.isArray(args) ? args.map(String) : [];
  if (signal?.aborted) return Promise.reject(officeCliAbortError(command));
  const bin = executable || officecliRuntime().executable;
  const viaCli = () => runOfficecliOnce(command, { cwd, timeoutMs, executable: bin, signal }).then(async (result) => {
    // 文件被 WPS/Word/Excel 打开时写入会失败：自动 close 释放句柄后重试一次，
    // 仍失败则标记 lockBlocked，由上层提示用户关闭文档（而不是让模型反复重试）。
    const file = MUTATING_COMMANDS.has(command[0]?.toLowerCase()) ? command[1] : "";
    if (result.code === 0 || !file || !isOfficeSharingViolation(result)) return result;
    try { await runOfficecliOnce(["close", file], { cwd, timeoutMs: 20000, executable: bin }); } catch {}
    const retry = await runOfficecliOnce(command, { cwd, timeoutMs, executable: bin });
    retry.lockRecoveryAttempted = true;
    if (!isOfficeSharingViolation(retry)) return retry;
    retry.lockBlocked = true;
    return retry;
  });
  // P1-A/P1-B/P2-C：原生文档引擎优先（create 全格式 / view text|outline|stats /
  // docx 全文查找替换），命中即免启动二进制、不占 officeLimiter；
  // 未命中或原生异常都回退 officecli，保证不因原生路径失败而中断（§5.5 降级策略）。
  // 注意：abort 拒绝不能被吞成 null 后继续 viaCli()（否则已取消的请求仍会跑 CLI 转换）。
  let onAbort = null;
  const abortPromise = signal ? new Promise((_, reject) => {
    onAbort = () => reject(officeCliAbortError(command));
    signal.addEventListener("abort", onAbort, { once: true });
  }) : null;
  return Promise.race([
    runNativeOfficeCommand(command, { cwd }),
    abortPromise,
  ].filter(Boolean))
    .catch((error) => {
      if (signal?.aborted || error?.code === "OFFICECLI_ABORTED") throw officeCliAbortError(command);
      return null;
    })
    .then((native) => {
      if (signal?.aborted) throw officeCliAbortError(command);
      return native || viaCli();
    })
    .finally(() => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    });
}

function runOfficecliOnce(command, { cwd = WORKSPACE_DIR, timeoutMs = 120000, executable = null, signal, env = null } = {}) {
  const runtime = officecliRuntime();
  const bin = executable || runtime.executable;
  const childEnv = env || runtime.env;
  return officeLimiter.run(() => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(officeCliAbortError(command));
      return;
    }
    let child;
    try {
      child = spawn(bin, command, { cwd, windowsHide: true, env: childEnv });
    } catch (error) {
      reject(createOfficeCliError(`Office CLI 启动失败（${bin}）：${error?.message || error}`, "OFFICECLI_START_FAILED", { executable: bin, cwd, args: command }));
      return;
    }
    let out = "";
    let err = "";
    let settled = false;
    let timedOut = false;
    let onAbort = null;
    if (signal) {
      onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill("SIGTERM"); } catch {}
        reject(officeCliAbortError(command));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const settle = (fn) => (value) => {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      fn(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
      if (!settled) {
        settled = true;
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        reject(createOfficeCliError(`Office CLI 超时（${timeoutMs}ms）：${command.join(" ")}`, "OFFICECLI_TIMEOUT", { executable: bin, cwd, args: command, timeoutMs }));
      }
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      const detail = e?.code === "ENOENT" ? `officecli not found: ${e.message}` : e.message;
      settle(reject)(createOfficeCliError(`Office CLI 启动失败（${bin}）：${detail}`, "OFFICECLI_START_FAILED", { executable: bin, cwd, args: command }));
    });
    child.on("close", (code) => {
      let json = null;
      const text = out.trim();
      if (text && (text.startsWith("{") || text.startsWith("["))) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      settle(resolve)({ code, stdout: out, stderr: err, text, json, command, executable: bin, cwd, timedOut });
    });
  }), { cwd, args: Array.isArray(command) ? command.slice(0, 8) : [] });
}

// Office CLI 探测缓存：成功 10 分钟内复用，失败 30 秒内复用（2026-12-15-005 H3）。
// 每次 prompt admission 都可能触发 checkOfficecli()，避免反复 spawn officecli.exe。
// 缓存按「可执行文件 + 临时目录」区分，显式注入其他路径（如测试里的缺失 CLI）不会命中缓存。
const OFFICECLI_PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
const OFFICECLI_PROBE_FAIL_TTL_MS = 30_000;
const OFFICECLI_ENV_PROBE_TTL_MS = 10 * 60 * 1000;
const OFFICECLI_TEMP_DENIED = /Access to the path .*(?:[\\/]Temp[\\/]|officecli-temp[\\/]).*is denied/i;
let officecliProbeCache = null; // { key, result, expiresAt }
let officecliEnvProbeCache = null; // { key, result, expiresAt }

/** 只读探测缓存（不 spawn 进程）。供只读模式（如 Chat 的 env_probe）使用。 */
export function peekOfficecliProbe(executable = null) {
  const runtime = officecliRuntime();
  const key = `${String(executable || runtime.executable || "")}|${runtime.tempDir}`;
  const now = Date.now();
  if (officecliProbeCache && officecliProbeCache.key === key && now < officecliProbeCache.expiresAt) {
    return officecliProbeCache.result;
  }
  // 主探测缓存只有 60s，但临时目录探测有 10min；期间 /api/status 仍展示最近一次环境结论。
  if (officecliEnvProbeCache && officecliEnvProbeCache.key === key && now < officecliEnvProbeCache.expiresAt) {
    const env = officecliEnvProbeCache.result;
    return {
      available: true,
      environment: env.environment ?? null,
      environmentMessage: env.message || "",
      path: runtime.executable,
      source: runtime.source,
      tempDir: runtime.tempDir,
      code: null,
      version: null,
      message: env.message || "",
    };
  }
  return null;
}

/**
 * 临时目录功能探测：用原生引擎造一个极小 docx，再让 CLI validate。
 * - 成功 → environment=true
 * - Temp/officecli-temp 拒绝 → environment=false
 * - 原生关闭/生成失败/超时/其它错误 → environment=null（未知，不误判）
 */
async function probeOfficecliEnvironment(bin, runtime, timeoutMs = 8000, probeOverride = null) {
  if (typeof probeOverride === "function") {
    return probeOverride({ executable: bin, tempDir: runtime.tempDir, timeoutMs });
  }
  const fixture = path.join(runtime.tempDir, `oaw-officecli-probe-${process.pid}-${Date.now()}.docx`);
  try {
    fs.mkdirSync(runtime.tempDir, { recursive: true });
    const created = await runNativeOfficeCommand(["create", fixture], { cwd: runtime.tempDir });
    if (!created || created.code !== 0 || !fs.existsSync(fixture)) {
      return { environment: null, message: "原生引擎未启用或探测文档生成失败，跳过临时目录探测" };
    }
    const result = await runOfficecli(["validate", fixture, "--json"], {
      cwd: runtime.tempDir,
      timeoutMs: Math.max(1000, Math.min(Number(timeoutMs) || 5000, 5000)),
      executable: bin,
    });
    const text = `${result?.stderr || ""}\n${result?.stdout || ""}\n${result?.text || ""}`;
    if (Number(result?.code) === 0) return { environment: true, message: "临时目录可写" };
    if (OFFICECLI_TEMP_DENIED.test(text)) return { environment: false, message: "临时目录不可写（低完整性/沙箱）" };
    return { environment: null, message: `临时目录探测未结论：${text.trim().slice(0, 160)}` };
  } catch (error) {
    return { environment: null, message: `临时目录探测失败：${String(error?.message || error).slice(0, 160)}` };
  } finally {
    try { await runOfficecli(["close", fixture, "--json"], { cwd: runtime.tempDir, timeoutMs: 5000, executable: bin }); } catch {}
    try { fs.rmSync(fixture, { force: true }); } catch {}
  }
}

async function probeEnvironmentCached(bin, runtime, timeoutMs, probeOverride) {
  if (typeof probeOverride === "function") return probeOfficecliEnvironment(bin, runtime, timeoutMs, probeOverride);
  const key = `${bin}|${runtime.tempDir}`;
  const now = Date.now();
  if (officecliEnvProbeCache && officecliEnvProbeCache.key === key && now < officecliEnvProbeCache.expiresAt) {
    return officecliEnvProbeCache.result;
  }
  const result = await probeOfficecliEnvironment(bin, runtime, timeoutMs);
  officecliEnvProbeCache = { key, result, expiresAt: now + OFFICECLI_ENV_PROBE_TTL_MS };
  return result;
}

export async function checkOfficecli(timeoutMs = 8000, executable = null, options = {}) {
  const runtime = officecliRuntime();
  const bin = executable || runtime.executable;
  const now = Date.now();
  const key = `${String(bin || "")}|${runtime.tempDir}`;
  const bypassCache = typeof options.probeEnvironment === "function";
  if (!bypassCache && officecliProbeCache && officecliProbeCache.key === key && now < officecliProbeCache.expiresAt) {
    return officecliProbeCache.result;
  }
  const probe = async () => {
    if (path.isAbsolute(bin) && !fs.existsSync(bin)) {
      return { available: false, environment: null, path: bin, code: null, source: runtime.source, tempDir: runtime.tempDir, message: `Office CLI 文件不存在：${bin}` };
    }
    try {
      let result = await runOfficecli(["--version"], { timeoutMs, executable: bin });
      // 兼容较早版本：如果没有 --version，但 --help 可用，仍应允许只读/编辑链路启动。
      if (result.code !== 0) {
        const fallback = await runOfficecli(["--help"], { timeoutMs, executable: bin });
        if (fallback.code === 0) result = { ...fallback, version: null };
      }
      const version = Object.prototype.hasOwnProperty.call(result, "version")
        ? result.version
        : (result.code === 0 ? (result.stdout || result.text || "").trim().split(/\r?\n/)[0].slice(0, 120) : null);
      const available = result.code === 0;
      const envProbe = available
        ? await probeEnvironmentCached(bin, runtime, timeoutMs, options.probeEnvironment)
        : { environment: null, message: "Office CLI 不可启动，跳过临时目录探测" };
      const baseMessage = available ? "Office CLI 可用" : (result.stderr || result.text || "Office CLI 返回异常").trim().slice(0, 500);
      return {
        available,
        environment: envProbe.environment ?? null,
        environmentMessage: envProbe.message || "",
        path: bin,
        source: runtime.source,
        tempDir: runtime.tempDir,
        code: result.code,
        version: version || null,
        message: envProbe.environment === false ? `${baseMessage}；但临时目录不可写：批注/回读/验收不可用` : baseMessage,
      };
    } catch (error) {
      return {
        available: false,
        environment: null,
        path: bin,
        source: runtime.source,
        tempDir: runtime.tempDir,
        code: null,
        message: String(error?.message || error || "Office CLI 不可用").slice(0, 500),
      };
    }
  };
  const result = await probe();
  if (!bypassCache) {
    const ttl = result.available ? OFFICECLI_PROBE_CACHE_TTL_MS : OFFICECLI_PROBE_FAIL_TTL_MS;
    officecliProbeCache = { key, result, expiresAt: now + ttl };
  }
  return result;
}

/** L1 read: view document in a mode. */
export async function view(file, mode, extra = []) {
  return runOfficecli(["view", file, mode, ...extra]);
}

/** L1 read: get node JSON. */
export async function get(file, path = "/", depth = 2) {
  return runOfficecli(["get", file, path, "--depth", String(depth), "--json"]);
}

/** L2 edit: set properties / find-replace. */
export async function set(file, path = "/", props = []) {
  const args = ["set", file, path];
  for (const p of props) args.push("--prop", p);
  return runOfficecli([...args, "--json"]);
}

/** L2 batch edit: array of {command, path, props|parent|type|...} */
export async function batch(file, commands) {
  const args = ["batch", file, "--commands", JSON.stringify(commands), "--json"];
  return runOfficecli(args);
}

/**
 * 只读预览也可能被 OfficeCLI/底层 Office 进程短暂打开并加锁。
 * 预览统一操作临时副本，避免和 Agent 的 set/add/批注写入争用正式文档。
 */
async function withPreviewCopy(file, operation) {
  const dir = createOfficeTempDir("规聚预览-");
  const previewFile = path.join(dir, path.basename(file));
  try {
    await fs.promises.copyFile(file, previewFile);
    return await operation(previewFile, dir);
  } finally {
    try { await fs.promises.rm(dir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Render docx/pptx to self-contained HTML。
 * D03：改为 OfficeCLI 文件输出（--out）：stdout/JSON 通道对超大文档有大小上限
 * （254MB PPTX 走 stdout 会以 JSON 超限失败，--out 实测 3.1s 产出 181.5MB 自包含 HTML）；
 * 同时 OfficeCLI 非零退出必须明确失败，不能只把 stdout 当成功。
 * 相对资源引用会在临时副本删除后失效，发现即告警（实测 10-杨勇/6-贺向阳/7-刘业全 均为 0 引用）。
 */
export async function renderHtml(file, options = {}) {
  const timeoutMs = Number(options?.timeoutMs) > 0 ? Number(options.timeoutMs) : 120000;
  return withPreviewCopy(file, async (previewFile, cwd) => {
    const outFile = path.join(cwd, "preview.html");
    const r = await runOfficecli(["view", previewFile, "html", "--out", outFile], { cwd, timeoutMs });
    if (Number(r.code) !== 0) {
      const detail = String(r.stderr || r.text || "").trim().slice(0, 300);
      const error = new Error(`OfficeCLI 渲染失败（退出码 ${r.code}）${detail ? `：${detail}` : ""}`);
      error.code = "OFFICECLI_RENDER_FAILED";
      throw error;
    }
    const html = await fs.promises.readFile(outFile, "utf8").catch(() => "");
    if (!String(html).trim()) {
      const error = new Error("OfficeCLI 渲染失败：输出为空");
      error.code = "OFFICECLI_RENDER_FAILED";
      throw error;
    }
    const relative = [...String(html).matchAll(/(?:src|href)="(?!data:|https?:|#|mailto:)([^"]+)"/g)].map((m) => m[1]);
    if (relative.length) {
      console.warn(`[preview] 高保真 HTML 含 ${relative.length} 个相对资源引用，临时副本删除后可能失效（样例：${relative.slice(0, 3).join(", ")}）`);
    }
    return html;
  });
}

/** Read Office comments without letting the preview process open the source file. */
export async function queryComments(file) {
  return withPreviewCopy(file, async (previewFile, cwd) => {
    return runOfficecli(["query", previewFile, "comment", "--json"], { cwd });
  });
}

// ---------- watch 模式管理 ----------
// 按文件维护 watch 进程，提供实时预览 URL。agent 修改文件后 watch 自动刷新。
const watchProcs = new Map(); // file -> { child, port }
const PORT_RANGE = { start: 26315, end: 26400 };
let nextPort = PORT_RANGE.start;

/** 启动（或复用）某文件的 watch 进程，返回 { url, port }。 */
export function startWatch(file) {
  if (watchProcs.has(file)) return watchProcs.get(file);
  // 找空闲端口
  let port = nextPort++;
  if (port > PORT_RANGE.end) port = PORT_RANGE.start;
  // watch 进程常驻，不能直接持有正式文档；用临时副本承载预览，并把后续
  // 修改同步过去。这样预览关闭/重启不会阻塞 Agent 的 OfficeCLI 写入。
  const previewDir = createOfficeTempDir("规聚预览-");
  const previewFile = path.join(previewDir, path.basename(file));
  try {
    fs.copyFileSync(file, previewFile);
  } catch (error) {
    try { fs.rmSync(previewDir, { recursive: true, force: true }); } catch {}
    throw error;
  }
  const runtime = officecliRuntime();
  const child = spawn(runtime.executable, ["watch", previewFile, "--port", String(port)], {
    cwd: previewDir,
    windowsHide: true,
    env: runtime.env,
  });
  const entry = { child, port, file, previewFile, previewDir, ready: false };
  watchProcs.set(file, entry);
  child.on("exit", () => {
    fs.unwatchFile(file, entry.syncPreview);
    watchProcs.delete(file);
    setTimeout(() => { try { fs.rmSync(previewDir, { recursive: true, force: true }); } catch {} }, 200);
  });
  entry.syncPreview = () => {
    const next = `${previewFile}.${Date.now()}.tmp`;
    try {
      fs.copyFileSync(file, next);
      fs.renameSync(next, previewFile);
    } catch {
      try { fs.rmSync(next, { force: true }); } catch {}
    }
  };
  fs.watchFile(file, { interval: 800 }, entry.syncPreview);
  // 等待 ready
  return new Promise((resolve) => {
    let out = "";
    child.on("error", (error) => {
      entry.error = error?.message || "OfficeCLI watch 启动失败";
      if (!entry.ready) {
        entry.ready = true;
        resolve(entry);
      }
    });
    const onData = (d) => {
      out += d;
      if (!entry.ready && /http:\/\/localhost:\d+/i.test(out)) {
        entry.ready = true;
        resolve(entry);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    setTimeout(() => {
      if (!entry.ready) {
        entry.ready = true;
        resolve(entry);
      }
    }, 5000);
  });
}

/** 停止某文件的 watch 进程。 */
export function stopWatch(file) {
  const entry = watchProcs.get(file);
  if (entry) {
    try { entry.child.kill(); } catch {}
    fs.unwatchFile(file, entry.syncPreview);
    watchProcs.delete(file);
    try { fs.rmSync(entry.previewDir, { recursive: true, force: true }); } catch {}
  }
}

/** 停止所有 watch 进程（服务关闭时调用）。 */
export function stopAllWatches() {
  for (const [file, entry] of watchProcs) {
    try { entry.child.kill(); } catch {}
    fs.unwatchFile(file, entry.syncPreview);
    try { fs.rmSync(entry.previewDir, { recursive: true, force: true }); } catch {}
  }
  watchProcs.clear();
}

/** Read xlsx sheet as structured JSON. */
export async function sheetJson(file, sheet = null) {
  const target = sheet ? `/${sheet}` : "/";
  const r = await runOfficecli(["get", file, target, "--depth", "3", "--json"]);
  return r;
}

/** Workbook structure: sheets + dimensions. */
export async function workbookInfo(file) {
  const r = await runOfficecli(["get", file, "/", "--depth", "1", "--json"]);
  return r;
}

/**
 * 批量排版参数构造（O-19）：一次 batch 应用多属性，默认原子回滚。
 * 单独导出便于单测，不依赖 officecli 二进制。
 */
export function buildBatchArgs(file, commands, { bestEffort = false, stopOnError = false } = {}) {
  const args = ["batch", file, "--commands", JSON.stringify(Array.isArray(commands) ? commands : []), "--json"];
  if (bestEffort) args.push("--best-effort");
  if (stopOnError) args.push("--stop-on-error");
  return args;
}

/** 批量排版：失败整批回滚（officecli 默认原子模式）。 */
export async function batchProps(file, commands, options = {}) {
  return runOfficecli(buildBatchArgs(file, commands, options));
}

/** 渲染抽检参数构造（O-22）。 */
export function buildScreenshotArgs(file, outFile, extra = []) {
  return ["view", file, "screenshot", "-o", outFile, ...(Array.isArray(extra) ? extra : [])];
}

/** 渲染抽检：导出 PNG，供人工 L4 或后续视觉验收使用。 */
export async function screenshot(file, outFile, extra = []) {
  return runOfficecli(buildScreenshotArgs(file, outFile, extra));
}
