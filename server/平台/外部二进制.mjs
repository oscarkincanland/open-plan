/**
 * 外部二进制解析（平台适配层，ADR 0024）。
 *
 * 三类外部工具，解析优先级统一为「显式 env → 随包目录 → 系统 PATH → 常见安装路径」：
 *   officecli       文档引擎（docx/xlsx/pptx 高保真、批注查询）
 *   dwg2dxf         LibreDWG，DWG → DXF（**随包**，覆盖 DWG 读取）
 *   ODAFileConverter ODA，DWG 读写双向（**不随包**，仅原格式写回需要）
 *
 * 随包目录：桌面端 `resources/bin`，web 端仓库 `bin/`。
 * 本模块不 import electron、不承载业务逻辑。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resourcesDir, PROJECT_DIR, isDesktop, localDataDir } from "./宿主信息.mjs";

const isWin = process.platform === "win32";

/** 随包二进制目录：优先 resources/bin，其次仓库 bin/（web 与开发态）。 */
export function bundledBinDir() {
  const fromResources = path.join(resourcesDir(), "bin");
  try { if (fs.existsSync(fromResources)) return fromResources; } catch {}
  return path.join(PROJECT_DIR, "bin");
}

function existsFile(p) {
  try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; }
}

function findOnPath(names) {
  const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsFile(candidate)) return candidate;
    }
  }
  return null;
}

// ---------------- OfficeCLI ----------------

/** 历史行为保留：Windows 官方安装脚本的默认落盘位置。 */
export function officecliInstallFallback() {
  const localAppData = process.env.LOCALAPPDATA
    || path.join(process.env.USERPROFILE || process.env.HOME || ".", "AppData", "Local");
  return path.join(localAppData, "OfficeCLI", isWin ? "officecli.exe" : "officecli");
}

/** OfficeCLI staging 根：工作区外、可写、按版本 hash 存放。 */
export function officecliRuntimeDir() {
  const explicit = String(process.env.OAW_OFFICECLI_RUNTIME_DIR || "").trim();
  return explicit ? path.resolve(explicit) : path.join(localDataDir(), "runtime", "officecli");
}

/** OfficeCLI 默认临时目录（与 staged exe 同级的 temp）。 */
export function officecliTempDir() {
  const explicit = String(process.env.OAW_OFFICECLI_TEMP_DIR || "").trim();
  return explicit ? path.resolve(explicit) : path.join(officecliRuntimeDir(), "temp");
}

/** OfficeCLI 回退临时目录（默认目录不可写时；web 再兜底 .oaw）。 */
export function officecliFallbackTempDir() {
  const explicit = String(process.env.OAW_OFFICECLI_TEMP_DIR || "").trim();
  return explicit ? path.resolve(explicit) : path.join(localDataDir(), "runtime", "officecli-temp");
}

function isInsideDir(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function ensureWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * 纯决策：给定源 exe、显式 env、项目根，判断 use / stage。
 * 供单测直接断言，不复制文件。
 */
export function planOfficecliRuntime({
  source = "",
  explicit = "",
  projectDir = PROJECT_DIR,
  runtimeDir = officecliRuntimeDir(),
  tempDir = officecliTempDir(),
} = {}) {
  const explicitPath = explicit ? path.resolve(String(explicit)) : "";
  const sourcePath = explicitPath || path.resolve(String(source || ""));
  const insideProject = Boolean(sourcePath) && isInsideDir(projectDir, sourcePath);
  if (insideProject) {
    return {
      action: "stage",
      sourcePath,
      source: explicitPath ? "env" : "bundled",
      runtimeDir,
      tempDir,
    };
  }
  return {
    action: "use",
    executable: sourcePath,
    source: explicitPath ? "env" : "bundled",
    runtimeDir,
    tempDir,
  };
}

function cleanupRuntimeDir(dir, currentTarget) {
  try {
    const now = Date.now();
    const keep = new Set([path.basename(currentTarget)]);
    const entries = fs.readdirSync(dir)
      .map((name) => {
        const full = path.join(dir, name);
        try { return { name, full, mtimeMs: fs.statSync(full).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean);
    const oldExes = entries
      .filter((item) => /^officecli-[a-f0-9]{12}(?:\.exe)?$/i.test(item.name))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of oldExes.slice(0, 2)) keep.add(item.name);
    for (const item of entries) {
      if (keep.has(item.name)) continue;
      const stale = now - item.mtimeMs > 7 * 24 * 60 * 60 * 1000;
      if (!stale) continue;
      if (/^officecli-/i.test(item.name) || /^tmp/i.test(item.name) || item.name.endsWith(".lock")) {
        try { fs.unlinkSync(item.full); } catch {}
      }
    }
  } catch {}
}

function stageOfficecli(sourcePath, runtimeDir, warnings) {
  try {
    if (!existsFile(sourcePath)) return null;
    ensureWritableDir(runtimeDir);
    const sourceHash = sha256File(sourcePath);
    const target = path.join(runtimeDir, `officecli-${sourceHash.slice(0, 12)}${isWin ? ".exe" : ""}`);
    cleanupRuntimeDir(runtimeDir, target);
    if (existsFile(target) && sha256File(target) === sourceHash) return target;
    const tmp = path.join(runtimeDir, `.tmp-${process.pid}-${Date.now()}${isWin ? ".exe" : ""}`);
    try { fs.copyFileSync(sourcePath, tmp); } catch (error) { throw error; }
    try {
      if (sha256File(tmp) !== sourceHash) throw new Error("staged hash mismatch");
      try {
        fs.renameSync(tmp, target);
      } catch (error) {
        if (existsFile(target) && sha256File(target) === sourceHash) {
          try { fs.unlinkSync(tmp); } catch {}
          return target;
        }
        throw error;
      }
      return target;
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      throw error;
    }
  } catch (error) {
    warnings.push(`OfficeCLI staging 失败：${String(error?.message || error).slice(0, 200)}`);
    return null;
  }
}

function fallbackTempDir(source, warnings) {
  const candidates = source === "workspace-fallback"
    ? [officecliFallbackTempDir()]
    : [officecliTempDir(), officecliFallbackTempDir()];
  if (!isDesktop()) candidates.push(path.join(PROJECT_DIR, ".oaw", "runtime", "officecli-temp"));
  for (const dir of candidates) {
    if (ensureWritableDir(dir)) {
      if (dir !== officecliTempDir()) warnings.push(`OfficeCLI 临时目录回退：${dir}`);
      return dir;
    }
  }
  warnings.push(`OfficeCLI 临时目录不可写：${officecliTempDir()}`);
  return officecliTempDir();
}

let officecliRuntimeCache = null;

/** 测试钩子：清空进程内 runtime 缓存。 */
export function __resetOfficecliRuntime() {
  officecliRuntimeCache = null;
}

/**
 * OfficeCLI 实际运行环境：staged/非工作区 exe + 专用临时目录。
 * 说明：本函数同步执行（首次可能复制 ~33MB），同步初始化在 Node 单线程内天然单飞。
 */
export function officecliRuntime() {
  if (officecliRuntimeCache) return officecliRuntimeCache;
  const warnings = [];
  const sourcePath = resolveOfficecli();
  const plan = planOfficecliRuntime({
    source: sourcePath,
    explicit: process.env.OFFICECLI_BIN || "",
    projectDir: PROJECT_DIR,
  });
  let executable = plan.executable || sourcePath;
  let source = plan.source;
  if (plan.action === "stage") {
    const staged = stageOfficecli(plan.sourcePath, plan.runtimeDir, warnings);
    if (staged) {
      executable = staged;
      source = "staged";
    } else {
      const install = officecliInstallFallback();
      if (existsFile(install)) {
        executable = install;
        source = "install-fallback";
        warnings.push("OfficeCLI 使用本机全局安装（版本可能与随包不同）");
      } else {
        executable = plan.sourcePath;
        source = "workspace-fallback";
      }
    }
  }
  if (!existsFile(executable)) source = "missing";
  const tempDir = fallbackTempDir(source, warnings);
  const env = { ...process.env, TEMP: tempDir, TMP: tempDir, TMPDIR: tempDir };
  if (!env.OFFICECLI_MAX_DOM_ELEMENTS) env.OFFICECLI_MAX_DOM_ELEMENTS = "8000000";
  officecliRuntimeCache = { executable, source, tempDir, env, warnings };
  return officecliRuntimeCache;
}

/** 预览副本临时目录：staged/Medium 时优先系统 Temp；回退态优先 runtime temp。 */
export function createOfficeTempDir(prefix = "officecli-preview-") {
  const runtime = officecliRuntime();
  const candidates = [];
  if (["staged", "install-fallback", "env"].includes(runtime.source)) candidates.push(os.tmpdir());
  candidates.push(path.join(runtime.tempDir, "preview"), os.tmpdir());
  for (const base of candidates) {
    try {
      fs.mkdirSync(base, { recursive: true });
      return fs.mkdtempSync(path.join(base, prefix));
    } catch {}
  }
  throw new Error("无法创建 OfficeCLI 预览临时目录");
}

/**
 * 解析 officecli 路径。
 * 顺序：OFFICECLI_BIN → 随包 bin/ → PATH（非 Windows）→ Windows 安装默认路径。
 * 注意：返回路径**不保证存在**（历史契约如此，调用方用 checkOfficecli 探测）。
 */
export function resolveOfficecli() {
  if (process.env.OFFICECLI_BIN) return process.env.OFFICECLI_BIN;
  const bundled = path.join(bundledBinDir(), isWin ? "officecli.exe" : "officecli");
  if (existsFile(bundled)) return bundled;
  if (!isWin) {
    const onPath = findOnPath(["officecli"]);
    if (onPath) return onPath;
  }
  return officecliInstallFallback();
}

// ---------------- LibreDWG（随包） ----------------

/** 随包 LibreDWG 的 dwg2dxf 路径（不存在返回 null）。 */
export function bundledLibreDwg() {
  const p = path.join(bundledBinDir(), "libredwg", isWin ? "dwg2dxf.exe" : "dwg2dxf");
  return existsFile(p) ? p : null;
}

// ---------------- ODA（不随包） ----------------

/** 随包 ODA 路径（本项目不随包，保留探测以兼容用户自行放置）。 */
export function bundledOda() {
  const p = path.join(bundledBinDir(), "oda", isWin ? "ODAFileConverter.exe" : "ODAFileConverter");
  return existsFile(p) ? p : null;
}

/**
 * 解析 DWG 转换器。
 * @param {"read"|"write"} _purpose 保留参数（读=DWG→DXF，写=DXF→DWG）
 * @returns {{program: string, kind: "oda"|"libredwg", source: string} | null}
 */
export function resolveDwgConverter(purpose = "read") {
  const explicit = String(process.env.OAW_DWG_CONVERTER || "").trim();
  if (explicit) {
    const name = path.basename(explicit).toLowerCase();
    return { program: explicit, kind: name.startsWith("dwg2dxf") ? "libredwg" : "oda", source: "env" };
  }
  const lb = bundledLibreDwg();
  if (lb && purpose === "read") return { program: lb, kind: "libredwg", source: "bundled" };
  const oda = bundledOda();
  if (oda) return { program: oda, kind: "oda", source: "bundled" };
  const onPath = findOnPath(["dwg2dxf", "dwg2dxf.exe"]);
  if (onPath && purpose === "read") return { program: onPath, kind: "libredwg", source: "path" };
  const odaPath = findOnPath(["ODAFileConverter", "ODAFileConverter.exe"]);
  if (odaPath) return { program: odaPath, kind: "oda", source: "path" };
  if (isWin) {
    const programFiles = [process.env["ProgramFiles"], process.env["ProgramFiles(x86)"]].filter(Boolean);
    for (const pf of programFiles) {
      const candidate = path.join(pf, "ODA", "ODAFileConverter 25.12.0", "ODAFileConverter.exe");
      if (existsFile(candidate)) return { program: candidate, kind: "oda", source: "install" };
    }
  }
  return null;
}

/** 诊断用：三个外部工具的可解析结果（不含敏感信息）。 */
export function externalBinaryReport() {
  return {
    bundledBinDir: bundledBinDir(),
    officecli: resolveOfficecli(),
    libreDwg: bundledLibreDwg(),
    oda: bundledOda(),
    dwgConverterRead: resolveDwgConverter("read"),
    dwgConverterWrite: resolveDwgConverter("write"),
  };
}
