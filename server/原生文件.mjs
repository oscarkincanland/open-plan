import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { needsServerDialog } from "./平台/系统对话框.mjs";

/**
 * 本机原生能力（macOS / Windows / Linux）：
 *   - 文件 / 文件夹选择器（macOS 用 osascript 的 choose file / choose folder；Windows 用 PowerShell 对话框；Linux 尝试 zenity）
 *   - 用默认应用打开文件
 *   - 在文件管理器中显示（macOS Finder / Windows 资源管理器 / Linux 文件管理器）
 *
 * 安全约定：
 *   1. 全程使用 execFile + 参数数组，**不经过 shell**，文件名里的引号/分号/空格都不会被解释；
 *   2. 只接受绝对路径（绝对路径不可能被当成命令行选项）；
 *   3. 调用方（server/index.mjs）在执行前用工作区白名单校验路径。
 */

const PICKER_TIMEOUT_MS = Number(process.env.OAW_NATIVE_PICKER_TIMEOUT_MS) || 10 * 60 * 1000;
const ACTION_TIMEOUT_MS = 15 * 1000;

/**
 * Windows 系统二进制按绝对路径解析，不依赖 PATH。
 *
 * 为什么不直接 spawn("explorer")：execFile 不经过 shell，Node 只能靠 PATH 找可执行文件。
 * 而机器级 PATH 一旦缺少 C:\Windows\System32（精简镜像、手工改过、或被工具写坏），
 * explorer / cmd / powershell 会全部以 ENOENT 失败，表现为「打开本地文件」接口 500。
 * 注意 explorer.exe 不在 System32，而在 %SystemRoot% 根目录下，所以要单独兜底。
 */
const WINDOWS_BINARY_NAMES = {
  explorer: ["explorer.exe"],
  cmd: ["cmd.exe"],
  powershell: ["powershell.exe", "pwsh.exe"],
};

export function resolveWindowsBinary(file) {
  if (process.platform !== "win32") return file;
  const raw = String(file || "");
  if (!raw || path.isAbsolute(raw)) return raw;
  const key = raw.toLowerCase().replace(/\.exe$/i, "");
  const names = WINDOWS_BINARY_NAMES[key] || [`${raw}.exe`];
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const dirs = [
    path.join(root, "System32"),
    path.join(root, "System32", "WindowsPowerShell", "v1.0"),
    root,
  ];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {}
    }
  }
  // 找不到就原样返回，保持原有报错路径（PICKER_UNAVAILABLE / REVEAL_FAILED）。
  return raw;
}

export function nativePlatform() {
  return process.platform;
}

/** 本机能力与界面用词（前端据此显示“Finder / 资源管理器”等平台化措辞）。 */
export function nativeCapabilities() {
  const platform = process.platform;
  if (platform === "darwin") {
    return { platform, picker: true, pickerKind: "osascript", open: true, reveal: true, fileManagerName: "Finder", pickVerb: "从 Finder 选择文件" };
  }
  if (platform === "win32") {
    return { platform, picker: true, pickerKind: "powershell", open: true, reveal: true, fileManagerName: "资源管理器", pickVerb: "从资源管理器选择文件" };
  }
  return { platform, picker: platform === "linux", pickerKind: platform === "linux" ? "zenity" : "none", open: platform === "linux", reveal: platform === "linux", fileManagerName: "文件管理器", pickVerb: "从文件管理器选择文件" };
}

/* ------------------------------ 纯函数（可单测） ------------------------------ */

/** AppleScript 字符串字面量转义。 */
export function appleScriptString(value) {
  return `"${String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** 扩展名归一化：接受 "docx" / ".docx" / "*.docx"，去重并保留顺序。 */
export function normalizeExtensions(extensions) {
  const list = Array.isArray(extensions) ? extensions : [];
  const out = [];
  for (const item of list) {
    const ext = String(item || "").trim().replace(/^\*?\.?/, "").toLowerCase();
    if (!ext || !/^[a-z0-9]+$/.test(ext)) continue;
    if (!out.includes(ext)) out.push(ext);
  }
  return out;
}

/** 生成 `choose file` 的 -e 参数（不含 osascript 本体）。 */
export function buildPickFilesScript({ prompt = "选择要打开的文件", multiple = false, extensions = [] } = {}) {
  const exts = normalizeExtensions(extensions);
  const typeClause = exts.length ? ` of type {${exts.map((ext) => appleScriptString(ext)).join(", ")}}` : "";
  const promptPart = ` with prompt ${appleScriptString(prompt)}`;
  if (!multiple) {
    return ["-e", `set theChoice to choose file${promptPart}${typeClause}`, "-e", "return POSIX path of theChoice"];
  }
  return [
    "-e", `set theChoices to choose file${promptPart}${typeClause} with multiple selections allowed`,
    "-e", "set theOutput to \"\"",
    "-e", "repeat with theFile in theChoices",
    "-e", "set theOutput to theOutput & (POSIX path of theFile) & linefeed",
    "-e", "end repeat",
    "-e", "return theOutput",
  ];
}

/** 生成 `choose folder` 的 -e 参数。 */
export function buildPickFolderScript({ prompt = "选择文件夹" } = {}) {
  return ["-e", `return POSIX path of (choose folder with prompt ${appleScriptString(prompt)})`];
}

/** 解析 osascript 输出：逐行 POSIX 路径（自动跳过空行）。 */
export function parseAppleScriptOutput(stdout) {
  return String(stdout || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 用户点了取消（AppleScript 错误码 -128 / User canceled）。 */
export function isAppleScriptCancel(error) {
  const text = `${error?.stderr || ""} ${error?.message || ""}`;
  return /-128\b|User canceled|用户已取消|\/-1743\b/.test(text);
}

/** 生成 Windows OpenFileDialog 的 PowerShell 脚本（同样用 TopMost owner 保证窗口在前台）。 */
export function buildWindowsPickFilesScript({ prompt = "选择要打开的文件", multiple = false, extensions = [] } = {}) {
  const exts = normalizeExtensions(extensions);
  const filter = exts.length
    ? `${exts.join("/")} (${exts.map((ext) => `*.${ext}`).join(";")})|${exts.map((ext) => `*.${ext}`).join(";")}|所有文件 (*.*)|*.*`
    : "所有文件 (*.*)|*.*";
  return [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.TopMost = $true",
    "$owner.ShowInTaskbar = $false",
    "$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized",
    "$owner.Show()",
    "$dialog = New-Object System.Windows.Forms.OpenFileDialog",
    `$dialog.Title = ${JSON.stringify(prompt)}`,
    `$dialog.Filter = ${JSON.stringify(filter)}`,
    `$dialog.Multiselect = ${multiple ? "$true" : "$false"}`,
    "$result = $dialog.ShowDialog($owner)",
    "$owner.Close()",
    "if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $dialog.FileNames | ForEach-Object { Write-Output $_ } }",
  ].join("; ");
}

/**
 * 生成 Windows 文件夹选择器的 PowerShell 脚本。
 *
 * FolderBrowserDialog 没有 owner 时常常出现在浏览器窗口**后面**，用户看不到就以为
 * "选择文件夹失效了"。这里用一个 TopMost 的隐藏窗体当 owner，把对话框强制带到前台。
 */
export function buildWindowsPickFolderScript({ prompt = "选择文件夹" } = {}) {
  return [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.TopMost = $true",
    "$owner.ShowInTaskbar = $false",
    "$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized",
    "$owner.Show()",
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
    `$dialog.Description = ${JSON.stringify(prompt)}`,
    "$dialog.ShowNewFolderButton = $true",
    "$result = $dialog.ShowDialog($owner)",
    "$owner.Close()",
    "if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $dialog.SelectedPath }",
  ].join("; ");
}

function nativeError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/* ------------------------------ 命令执行 ------------------------------ */

/**
 * 正在等待用户操作的选择器进程。系统对话框是独立进程，用户点「取消等待」或再点一次
 * 「选择文件夹」时必须能把它收掉——否则桌面上会留下没人管的弹窗，用户以为界面卡死。
 */
let activePicker = null;

/** 收掉正在等待的选择器进程；返回是否真的收掉了。 */
export function cancelActivePicker() {
  const current = activePicker;
  activePicker = null;
  if (!current) return false;
  current.cancelled = true;
  try { current.child.kill(); } catch {}
  return true;
}

export function activePickerInfo() {
  if (!activePicker) return null;
  return { kind: activePicker.kind, startedAt: activePicker.startedAt, pid: activePicker.child?.pid || null };
}

/**
 * 运行一个"等待用户操作"的选择器进程（仍走 execFile + 参数数组，不经 shell）。
 * execFile 返回的子进程句柄让我们可以主动收掉对话框：用户点「取消等待」或再点一次
 * 「选择文件夹」时，桌面上不该留下没人管的弹窗。
 */
function runPicker(file, args, { timeout = PICKER_TIMEOUT_MS, kind = "" } = {}) {
  // 新的选择请求先收掉上一个：重复点击不应该在桌面上堆出多个对话框。
  cancelActivePicker();
  return new Promise((resolve, reject) => {
    let entry = null;
    const child = execFile(resolveWindowsBinary(file), args, { timeout: Math.max(5000, timeout), maxBuffer: 1024 * 1024, encoding: "utf8", windowsHide: false }, (error, stdout, stderr) => {
      if (activePicker === entry) activePicker = null;
      if (entry?.cancelled) return reject(nativeError("已取消等待系统选择器", "PICKER_CANCELLED"));
      if (error?.killed) return reject(nativeError("选择器等待超时", "PICKER_TIMEOUT"));
      if (error) {
        error.stderr = stderr;
        return reject(error);
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
    entry = { child, kind, startedAt: Date.now(), cancelled: false };
    activePicker = entry;
  });
}

/** 区分「进程根本没起来」与「起来了但退出码非零」。前者 error.code 是字符串系统错误码，后者是数字退出码。 */
function isSpawnFailure(error) {
  if (!error) return false;
  return typeof error.code === "string" || Boolean(error.syscall);
}

function run(file, args, { timeout = ACTION_TIMEOUT_MS, tolerateNonZeroExit = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(resolveWindowsBinary(file), args, { timeout, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr;
        // tolerateNonZeroExit：explorer 这类 shell 进程成功时也会返回非零退出码，
        // 只有 ENOENT / EACCES 这类「压根没启动」才算真失败。
        if (!(tolerateNonZeroExit && !isSpawnFailure(error))) {
          reject(error);
          return;
        }
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

/** 原生文件选择器；返回绝对路径数组。用户取消时 canceled=true。 */
export async function pickFiles({ prompt = "选择要打开的文件", multiple = false, extensions = [] } = {}) {
  const capability = nativeCapabilities();
  if (!capability.picker) throw nativeError("当前平台没有可用的原生文件选择器", "PICKER_UNSUPPORTED");
  try {
    if (capability.pickerKind === "osascript") {
      const { stdout } = await runPicker("osascript", buildPickFilesScript({ prompt, multiple, extensions }), { kind: "files" });
      const paths = parseAppleScriptOutput(stdout);
      return paths.length ? { canceled: false, paths } : { canceled: true, paths: [] };
    }
    if (capability.pickerKind === "powershell") {
      const { stdout } = await runPicker("powershell.exe", ["-NoProfile", "-STA", "-Command", buildWindowsPickFilesScript({ prompt, multiple, extensions })], { kind: "files" });
      const paths = parseAppleScriptOutput(stdout);
      return paths.length ? { canceled: false, paths } : { canceled: true, paths: [] };
    }
    // Linux：zenity（未安装则明确报错，不静默失败）
    const args = ["--file-selection", "--separator", "\n", `--title=${prompt}`];
    if (multiple) args.push("--multiple");
    for (const ext of normalizeExtensions(extensions)) args.push(`--file-filter=${ext} | *.${ext}`);
    const { stdout } = await runPicker("zenity", args, { kind: "files" });
    const paths = parseAppleScriptOutput(stdout);
    return paths.length ? { canceled: false, paths } : { canceled: true, paths: [] };
  } catch (error) {
    if (error?.code === "PICKER_CANCELLED" || isAppleScriptCancel(error)) return { canceled: true, paths: [] };
    if (error?.code === "ENOENT") throw nativeError(`未找到系统选择器（${capability.pickerKind}）`, "PICKER_UNAVAILABLE");
    if (error?.killed) throw nativeError("选择器等待超时", "PICKER_TIMEOUT");
    throw nativeError(`选择器执行失败：${error?.message || error}`, "PICKER_FAILED");
  }
}

/** 原生文件夹选择器；返回单个绝对路径。 */
export async function pickFolder({ prompt = "选择文件夹" } = {}) {
  const capability = nativeCapabilities();
  if (!capability.picker) throw nativeError("当前平台没有可用的原生文件夹选择器", "PICKER_UNSUPPORTED");
  try {
    if (capability.pickerKind === "osascript") {
      const { stdout } = await runPicker("osascript", buildPickFolderScript({ prompt }), { kind: "folder" });
      const paths = parseAppleScriptOutput(stdout);
      return paths.length ? { canceled: false, path: paths[0] } : { canceled: true, path: "" };
    }
    if (capability.pickerKind === "powershell") {
      const { stdout } = await runPicker("powershell.exe", ["-NoProfile", "-STA", "-Command", buildWindowsPickFolderScript({ prompt })], { kind: "folder" });
      const paths = parseAppleScriptOutput(stdout);
      return paths.length ? { canceled: false, path: paths[0] } : { canceled: true, path: "" };
    }
    const { stdout } = await runPicker("zenity", ["--file-selection", "--directory", `--title=${prompt}`], { kind: "folder" });
    const paths = parseAppleScriptOutput(stdout);
    return paths.length ? { canceled: false, path: paths[0] } : { canceled: true, path: "" };
  } catch (error) {
    if (error?.code === "PICKER_CANCELLED" || isAppleScriptCancel(error)) return { canceled: true, path: "" };
    if (error?.code === "ENOENT") throw nativeError(`未找到系统选择器（${capability.pickerKind}）`, "PICKER_UNAVAILABLE");
    if (error?.killed) throw nativeError("选择器等待超时", "PICKER_TIMEOUT");
    throw nativeError(`选择器执行失败：${error?.message || error}`, "PICKER_FAILED");
  }
}

/** 用系统默认应用打开文件（只接受绝对路径）。 */
export async function openWithDefaultApp(absPath) {
  const target = String(absPath || "");
  if (!path.isAbsolute(target)) throw nativeError("需要绝对路径", "PATH_NOT_ABSOLUTE");
  try {
    // 放在 try 内，让外层统一包装成「打开失败：…」保持既有错误契约。
    if (!fs.existsSync(target)) throw new Error("文件不存在");
    if (process.platform === "darwin") await run("open", [target]);
    else if (process.platform === "win32") await run("cmd", ["/c", "start", "", target]);
    else await run("xdg-open", [target]);
    return { ok: true, path: target };
  } catch (error) {
    throw nativeError(`打开失败：${error?.message || error}`, "OPEN_FAILED");
  }
}

/** 在文件管理器中显示（macOS 选中该文件）。 */
export async function revealInFileManager(absPath) {
  const target = String(absPath || "");
  if (!path.isAbsolute(target)) throw nativeError("需要绝对路径", "PATH_NOT_ABSOLUTE");
  // explorer 成功时也会返回非零退出码，所以「路径不存在」必须在这里显式挡掉，
  // 不能指望退出码——否则不存在的路径会被当成成功，白白弹一次资源管理器。
  // 放在 try 内，让外层统一包装成「在文件管理器中显示失败：…」。
  try {
    if (!fs.existsSync(target)) throw new Error("文件不存在");
    if (process.platform === "darwin") await run("open", ["-R", target]);
    else if (process.platform === "win32") await run("explorer", [`/select,${target}`], { tolerateNonZeroExit: true });
    else await run("xdg-open", [path.dirname(target)]);
    return { ok: true, path: target };
  } catch (error) {
    throw nativeError(`在文件管理器中显示失败：${error?.message || error}`, "REVEAL_FAILED");
  }
}

/* ------------------------------ 打开方式 / 另存为（2026-12-11-001 阶段 B） ------------------------------ */

/**
 * 候选应用白名单：只探测固定安装位置与 PATH，**不接受客户端传入可执行路径**。
 * 路径一律由环境变量拼装，禁止写死用户目录（scripts/平台边界检查.mjs R4）。
 */
const CODE_EXTENSIONS = ["md", "markdown", "txt", "json", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "go", "html", "htm", "css", "yml", "yaml", "xml", "sh", "sql", "csv"];
const OPENER_CANDIDATES = [
  {
    id: "trae",
    label: "Trae CN",
    extensions: CODE_EXTENSIONS,
    command: "trae.cmd",
    paths: (env) => [
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Trae CN", "Trae CN.exe"),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Trae", "Trae.exe"),
      env.PROGRAMFILES && path.join(env.PROGRAMFILES, "Trae CN", "Trae CN.exe"),
    ],
  },
  {
    id: "vscode",
    label: "Visual Studio Code",
    extensions: CODE_EXTENSIONS,
    command: "code.cmd",
    paths: (env) => [
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe"),
      env.PROGRAMFILES && path.join(env.PROGRAMFILES, "Microsoft VS Code", "Code.exe"),
      env["PROGRAMFILES(X86)"] && path.join(env["PROGRAMFILES(X86)"], "Microsoft VS Code", "Code.exe"),
    ],
  },
  {
    id: "word",
    label: "Word",
    extensions: ["docx", "doc", "docm", "dotx"],
    command: "winword.exe",
    paths: (env) => [
      env.PROGRAMFILES && path.join(env.PROGRAMFILES, "Microsoft Office", "root", "Office16", "WINWORD.EXE"),
      env["PROGRAMFILES(X86)"] && path.join(env["PROGRAMFILES(X86)"], "Microsoft Office", "root", "Office16", "WINWORD.EXE"),
    ],
  },
  {
    id: "excel",
    label: "Excel",
    extensions: ["xlsx", "xls", "xlsm", "csv"],
    command: "excel.exe",
    paths: (env) => [
      env.PROGRAMFILES && path.join(env.PROGRAMFILES, "Microsoft Office", "root", "Office16", "EXCEL.EXE"),
      env["PROGRAMFILES(X86)"] && path.join(env["PROGRAMFILES(X86)"], "Microsoft Office", "root", "Office16", "EXCEL.EXE"),
    ],
  },
  {
    id: "powerpoint",
    label: "PowerPoint",
    extensions: ["pptx", "ppt", "pptm"],
    command: "powerpnt.exe",
    paths: (env) => [
      env.PROGRAMFILES && path.join(env.PROGRAMFILES, "Microsoft Office", "root", "Office16", "POWERPNT.EXE"),
      env["PROGRAMFILES(X86)"] && path.join(env["PROGRAMFILES(X86)"], "Microsoft Office", "root", "Office16", "POWERPNT.EXE"),
    ],
  },
  {
    id: "wps",
    label: "WPS",
    extensions: ["docx", "doc", "xlsx", "xls", "pptx", "ppt"],
    command: "wps.exe",
    paths: (env) => [
      env.PROGRAMFILES && path.join(env.PROGRAMFILES, "WPS Office", "office6", "wps.exe"),
      env["PROGRAMFILES(X86)"] && path.join(env["PROGRAMFILES(X86)"], "WPS Office", "office6", "wps.exe"),
    ],
  },
];

const OPENERS_TTL_MS = 60_000;
let openersCache = { at: 0, apps: [] };

function resolveCandidateExecutable(candidate, env = process.env) {
  for (const candidatePath of candidate.paths(env).filter(Boolean)) {
    try { if (fs.existsSync(candidatePath)) return candidatePath; } catch {}
  }
  return "";
}

/** PATH 兜底：where（Windows）/ which（POSIX），仍走 execFile + 参数数组。 */
async function findOnPath(command) {
  if (!command) return "";
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await run(finder, [command], { timeout: 5000 });
    return String(stdout || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] || "";
  } catch {
    return "";
  }
}

async function resolveOpener(candidate) {
  return resolveCandidateExecutable(candidate) || await findOnPath(candidate.command);
}

/**
 * 检测可用的"打开方式"（只读，60s 缓存）。
 * @returns {Promise<Array<{id:string, label:string, extensions:string[]}>>} 不返回可执行路径。
 */
export async function detectOpeners() {
  if (Date.now() - openersCache.at < OPENERS_TTL_MS) return openersCache.apps;
  const apps = [];
  for (const candidate of OPENER_CANDIDATES) {
    if (!(await resolveOpener(candidate))) continue;
    apps.push({ id: candidate.id, label: candidate.label, extensions: [...candidate.extensions] });
  }
  openersCache = { at: Date.now(), apps };
  return apps;
}

/** 用白名单内的指定应用打开文件（只接受绝对路径与检测列表中的 id）。 */
export async function openWithApp(absPath, appId) {
  const target = String(absPath || "");
  if (!path.isAbsolute(target)) throw nativeError("需要绝对路径", "PATH_NOT_ABSOLUTE");
  if (process.platform !== "win32") throw nativeError("当前平台不支持指定应用打开", "OPEN_WITH_UNSUPPORTED");
  const candidate = OPENER_CANDIDATES.find((item) => item.id === String(appId || "").trim());
  if (!candidate) throw nativeError(`未识别的应用：${appId || "（空）"}`, "OPEN_WITH_UNKNOWN_APP");
  const executable = await resolveOpener(candidate);
  if (!executable) throw nativeError(`未检测到应用：${candidate.label}`, "OPEN_WITH_APP_MISSING");
  if (!fs.existsSync(target)) throw nativeError("文件不存在", "OPEN_WITH_FAILED");
  try {
    const child = spawn(executable, [target], { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {}); // detached + unref 后仍要挂监听，避免未捕获的 error 事件
    child.unref();
    return { ok: true, path: target, appId: candidate.id, label: candidate.label };
  } catch (error) {
    throw nativeError(`打开失败：${error?.message || error}`, "OPEN_WITH_FAILED");
  }
}

/** Windows 另存为对话框脚本（纯函数，可单测）。 */
export function buildWindowsSaveFileScript({ suggestedName = "" } = {}) {
  return [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.TopMost = $true",
    "$owner.ShowInTaskbar = $false",
    "$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized",
    "$owner.Show()",
    "$dialog = New-Object System.Windows.Forms.SaveFileDialog",
    "$dialog.Title = '另存为'",
    `$dialog.FileName = ${JSON.stringify(String(suggestedName || ""))}`,
    "$dialog.OverwritePrompt = $true",
    "$result = $dialog.ShowDialog($owner)",
    "$owner.Close()",
    "if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $dialog.FileName }",
  ].join("; ");
}

/** macOS 另存为脚本（纯函数，可单测）。 */
export function buildAppleScriptSaveFile({ suggestedName = "" } = {}) {
  return [
    "-e", `set theChoice to choose file name with prompt ${appleScriptString("另存为")} default name ${appleScriptString(String(suggestedName || ""))}`,
    "-e", "return POSIX path of theChoice",
  ];
}

/**
 * 另存为：系统对话框选目标 → 复制源文件。
 * 桌面宿主不弹服务端对话框（由渲染进程直接调原生对话框），返回 DIALOG_UNAVAILABLE。
 */
export async function saveFileAs(absPath, suggestedName = "") {
  const target = String(absPath || "");
  if (!path.isAbsolute(target)) throw nativeError("需要绝对路径", "PATH_NOT_ABSOLUTE");
  if (!fs.existsSync(target)) throw nativeError("文件不存在", "SAVE_AS_FAILED");
  if (!needsServerDialog()) throw nativeError("桌面端由宿主提供保存对话框", "DIALOG_UNAVAILABLE");
  const suggested = String(suggestedName || "").trim() || path.basename(target);
  const capability = nativeCapabilities();
  let destination = "";
  try {
    if (capability.pickerKind === "osascript") {
      const { stdout } = await runPicker("osascript", buildAppleScriptSaveFile({ suggestedName: suggested }), { kind: "save" });
      destination = parseAppleScriptOutput(stdout)[0] || "";
    } else if (capability.pickerKind === "powershell") {
      const { stdout } = await runPicker("powershell.exe", ["-NoProfile", "-STA", "-Command", buildWindowsSaveFileScript({ suggestedName: suggested })], { kind: "save" });
      destination = String(stdout || "").replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] || "";
    } else if (capability.pickerKind === "zenity") {
      const { stdout } = await runPicker("zenity", ["--file-selection", "--save", "--confirm-overwrite", "--title=另存为", `--filename=${suggested}`], { kind: "save" });
      destination = String(stdout || "").trim();
    } else {
      throw nativeError("当前平台没有可用的保存对话框", "DIALOG_UNAVAILABLE");
    }
  } catch (error) {
    if (error?.code === "PICKER_CANCELLED" || isAppleScriptCancel(error)) return { ok: false, canceled: true, path: target };
    if (error?.code === "ENOENT") throw nativeError("未找到系统保存对话框", "DIALOG_UNAVAILABLE");
    if (error?.code === "DIALOG_UNAVAILABLE") throw error;
    if (error?.code === "PICKER_TIMEOUT") throw error;
    throw nativeError(`保存对话框执行失败：${error?.message || error}`, "SAVE_AS_FAILED");
  }
  if (!destination) return { ok: false, canceled: true, path: target };
  try {
    fs.copyFileSync(target, destination);
  } catch (error) {
    throw nativeError(`另存失败：${error?.message || error}`, "SAVE_AS_FAILED");
  }
  return { ok: true, canceled: false, path: target, savedTo: destination };
}
