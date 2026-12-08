/**
 * 技能依赖声明与只读预检（2026-11-08，D1；计划 2026-11-08-001 §9）
 * 2026-11-24 计划 2026-11-24-003：设备优先、分发名探测、run 级执行接线。
 *
 * 目标：把“技能需不需要运行环境、缺什么、能不能用”变成确定性、可解释、只读的检查：
 *   - 声明：SKILL.md frontmatter 的 `requires`（runtime/python/npm/exec/network/platform/install）；
 *   - 预检：不安装、不联网，只探测解释器、隔离环境、包是否可用；
 *   - 输出：ready / degraded / blocked + 人话原因，供 skills_read、/api/skills 与安装 UI 使用。
 *
 * 设计约束：
 *   - 依赖只允许安装到 `<workspace>/.oaw/skill-deps/<skill>/`，本模块只做只读探测；
 *   - 不写系统目录、不发起网络请求；包检测优先用 importlib.metadata（分发名），
 *     输出不可解析时只降级为 unknown，绝不用 import 名猜包（会误报 python-pptx/Pillow 等）；
 *   - 所有路径来自 workspace/skill，禁止越界读写。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { atomicWriteJson } from "./持久化工具.mjs";
import { readSkillDepsSettings } from "./Pi配置管理.mjs";

export const SKILL_DEPS_ROOT = path.join(".oaw", "skill-deps");
const PROBE_CACHE_TTL_MS = 60_000;
const PROBE_CACHE_MAX = 200;
const probeCache = new Map();

/** 技能名 → 安全目录名（只允许小写字母/数字/短横线/下划线）。 */
export function skillDirName(name = "") {
  const slug = String(name || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "skill";
}

/** 技能依赖目录（绝对路径，限制在 workspace 内）。 */
export function skillDepsDir(workspace = "", name = "") {
  const root = path.resolve(workspace || ".", SKILL_DEPS_ROOT);
  return path.join(root, skillDirName(name));
}

export function skillVenvPython(workspace = "", name = "", platform = process.platform) {
  const dir = skillDepsDir(workspace, name);
  return platform === "win32"
    ? path.join(dir, ".venv", "Scripts", "python.exe")
    : path.join(dir, ".venv", "bin", "python");
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function isDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * 可执行文件是否真的可用：存在、非空、非 Microsoft Store 的 0 字节应用别名。
 * WindowsApps\python.exe / python3.exe 是 App Installer 跳转壳，不是解释器。
 */
export function isUsableExecutable(file = "", { platform = process.platform } = {}) {
  const target = String(file || "");
  if (!target) return false;
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile() || stat.size <= 0) return false;
  } catch {
    return false;
  }
  if (platform === "win32") {
    const normalized = path.resolve(target).toLowerCase().replace(/\\/g, "/");
    if (/\/windowsapps\/(?:python3?|py)\.exe$/.test(normalized)) return false;
  }
  return true;
}

function splitList(value = "") {
  return String(value || "")
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .split(/[,，、\s]+/)
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function parseRuntime(value = "") {
  const out = [];
  const text = String(value || "");
  for (const match of text.matchAll(/\{([^}]*)\}/g)) {
    const body = match[1];
    const kind = (body.match(/kind\s*:\s*["']?([a-zA-Z0-9_+-]+)/) || [])[1] || "runtime";
    const version = (body.match(/version\s*:\s*["']?([^"',}]+)/) || [])[1] || "";
    out.push({ kind: kind.toLowerCase(), version: version.trim() });
  }
  return out;
}

/**
 * 解析 frontmatter 里的 `requires` 嵌套块文本。
 * @param {string} requiresText
 * @param {string} [installText] 顶层 `install:` 块文本
 */
export function parseRequires(requiresText = "", installText = "") {
  const text = String(requiresText || "");
  if (!text.trim()) return null;
  const result = {
    runtime: [],
    python: [],
    npm: [],
    exec: [],
    network: null,
    platform: [],
    install: { python: "", npm: "" },
  };
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === "runtime") result.runtime = parseRuntime(value);
    else if (key === "python") result.python = splitList(value);
    else if (key === "npm") result.npm = splitList(value);
    else if (key === "exec") result.exec = splitList(value);
    else if (key === "platform") result.platform = splitList(value).map((item) => item.toLowerCase());
    else if (key === "network") result.network = /^(true|yes|1)$/i.test(value) ? true : /^(false|no|0)$/i.test(value) ? false : null;
    else if (key === "install") {
      const nested = parseRequiresInstall(String(installText || ""));
      const legacy = splitList(value);
      if (legacy.length) result.install.python = legacy[0];
      if (nested.python) result.install.python = nested.python;
      if (nested.npm) result.install.npm = nested.npm;
    }
  }
  // install 可能是顶层键（与 requires 同级），单独解析
  const topInstall = parseRequiresInstall(String(installText || ""));
  if (topInstall.python) result.install.python = topInstall.python;
  if (topInstall.npm) result.install.npm = topInstall.npm;
  const hasAny = result.runtime.length || result.python.length || result.npm.length
    || result.exec.length || result.platform.length || result.network !== null
    || result.install.python || result.install.npm;
  return hasAny ? result : null;
}

/** 解析顶层 `install:` 块（python: requirements.txt / npm: package.json）。 */
export function parseRequiresInstall(installText = "") {
  const out = { python: "", npm: "" };
  for (const line of String(installText || "").split(/\r?\n/)) {
    const match = line.match(/^\s*(python|npm)\s*:\s*(.+)$/i);
    if (match) out[match[1].toLowerCase()] = match[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

/** PEP 503 归一化：小写、下划线/点 → 短横线。 */
export function normalizeDistributionName(name = "") {
  return String(name || "").trim().toLowerCase().replace(/[_.]+/g, "-");
}

/**
 * 解析单条包声明：`name`、`name>=1.2`、`name==1.2.3`、`name[extras]`。
 * @returns {{name:string, normalized:string, op:string, version:string, raw:string}|null}
 */
export function parsePackageSpec(raw = "") {
  const text = String(raw || "").trim();
  if (!text) return null;
  const withoutExtras = text.replace(/\[[^\]]*\]/g, "");
  const match = withoutExtras.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:(>=|<=|==|~=|>|<)\s*([0-9][0-9A-Za-z.+-]*))?$/);
  if (!match) return null;
  return {
    name: match[1],
    normalized: normalizeDistributionName(match[1]),
    op: match[2] || "",
    version: match[3] || "",
    raw: text,
  };
}

/** 解析包列表，按归一化名去重。 */
export function parsePackageSpecs(list = []) {
  const items = Array.isArray(list) ? list : splitList(list);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const spec = parsePackageSpec(item);
    if (!spec || seen.has(spec.normalized)) continue;
    seen.add(spec.normalized);
    out.push(spec);
  }
  return out;
}

/** 解析 requirements.txt：跳过注释、选项、URL/path/editable 依赖。 */
export function parseRequirementsSpecs(text = "") {
  const out = [];
  const seen = new Set();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    if (/^(-r|--requirement|-e|--editable|--index-url|--extra-index-url|--find-links|--trusted-host|--constraint|-c)\b/i.test(line)) continue;
    if (/^(https?|git\+|file):/i.test(line) || /^\.{1,2}[\\/]/.test(line) || /[\\/]/.test(line)) continue;
    const spec = parsePackageSpec(line);
    if (!spec || seen.has(spec.normalized)) continue;
    seen.add(spec.normalized);
    out.push(spec);
  }
  return out;
}

/** 版本比较：只取前导数字段，支持 >= > <= < == ~=；无法解析返回 null。 */
export function compareVersions(actual = "", op = "", wanted = "") {
  if (!op || !wanted) return true;
  const parse = (value) => {
    const match = String(value || "").match(/\d+(?:\.\d+)*/);
    return match ? match[0].split(".").map((part) => Number(part)) : null;
  };
  const left = parse(actual);
  const right = parse(wanted);
  if (!left || !right) return null;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index] || 0;
    const b = right[index] || 0;
    if (a === b) continue;
    const cmp = a > b ? 1 : -1;
    if (op === ">=" || op === "~=") return cmp >= 0;
    if (op === ">") return cmp > 0;
    if (op === "<=") return cmp <= 0;
    if (op === "<") return cmp < 0;
    if (op === "==") return false;
    return true;
  }
  if (op === ">") return false;
  if (op === "<") return false;
  return true;
}

/**
 * 在 PATH 中查找可执行文件（不启动子进程，避免沙箱管道限制）。
 * @returns {string|null}
 */
export function findExecutable(name = "", { pathEnv = process.env.PATH || "", platform = process.platform, pathext = process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM", includeUnusable = false } = {}) {
  const command = String(name || "").trim();
  if (!command) return null;
  const matches = (candidate) => includeUnusable ? isFile(candidate) : isUsableExecutable(candidate, { platform });
  if (path.isAbsolute(command)) return matches(command) ? command : null;
  const dirs = String(pathEnv || "").split(path.delimiter).filter(Boolean);
  const extensions = platform === "win32"
    ? String(pathext || "").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.join(dir, command + extension);
      if (matches(candidate)) return candidate;
    }
  }
  return null;
}

/** Python 执行器：默认同步捕获 stdout；测试可注入 runner（返回 string 或 {stdout}）。 */
function defaultPythonRunner(pythonPath, args, { platform = process.platform, capture = false } = {}) {
  return execFileSync(pythonPath, args, {
    stdio: capture ? ["ignore", "pipe", "ignore"] : "ignore",
    encoding: capture ? "utf8" : undefined,
    timeout: 8000,
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
}

function runPython(pythonPath, args, { runner, platform = process.platform, capture = true } = {}) {
  if (typeof runner === "function") {
    const result = runner(pythonPath, args, { platform });
    if (typeof result === "string") return result;
    if (result && typeof result === "object") {
      if (typeof result.stdout === "string") return result.stdout;
      if (result.stdout !== undefined) return String(result.stdout ?? "");
    }
    return "";
  }
  return defaultPythonRunner(pythonPath, args, { platform, capture });
}

/** 读取解释器实际版本；拿不到输出时回退 exit-code 语义（版本记空）。 */
export function probePythonVersion(pythonPath = "", { runner, platform = process.platform } = {}) {
  try {
    const output = runPython(pythonPath, ["-c", "import sys; print(sys.version.split()[0])"], { runner, platform, capture: true });
    const version = String(output || "").trim().split(/\s+/)[0];
    if (/^\d+\.\d+/.test(version)) return { ok: true, version, detail: `Python ${version}` };
  } catch (error) {
    return { ok: false, version: "", error: String(error?.message || error), detail: "解释器无法执行" };
  }
  try {
    runPython(pythonPath, ["-c", "import sys; sys.exit(0)"], { runner, platform, capture: false });
    return { ok: true, version: "", detail: "Python 可用（版本未知）" };
  } catch (error) {
    return { ok: false, version: "", error: String(error?.message || error), detail: "解释器无法执行" };
  }
}

/** 解释器版本是否满足简单约束（>=3.10 / >=3 / *）。返回 {ok, detail, version}。 */
export function checkPythonVersion(pythonPath = "", version = "", {
  platform = process.platform,
  runner,
} = {}) {
  const constraint = String(version || "").trim();
  const probed = probePythonVersion(pythonPath, { runner, platform });
  if (!probed.ok) return { ok: false, version: "", detail: `Python 不可用：${probed.error || probed.detail}`, error: probed.error };
  if (!constraint) return { ok: true, version: probed.version, detail: "未声明版本约束" };
  const threshold = constraint.match(/(\d+)\.(\d+)/);
  const wanted = threshold ? `${threshold[1]}.${threshold[2]}` : "3.0";
  if (!probed.version) return { ok: true, version: "", detail: `Python 版本未知（按可用处理）` };
  const satisfied = compareVersions(probed.version, ">=", wanted);
  if (satisfied === false) {
    return { ok: false, version: probed.version, detail: `Python 版本低于 ${wanted}（当前 ${probed.version}）` };
  }
  return { ok: true, version: probed.version, detail: `Python ≥ ${wanted}（当前 ${probed.version}）` };
}

const METADATA_SCRIPT = [
  "import sys, json",
  "from importlib import metadata",
  "names = json.loads(sys.argv[1])",
  "out = {}",
  "for name in names:",
  "    try:",
  "        out[name] = metadata.version(name)",
  "    except Exception:",
  "        out[name] = None",
  "print(json.dumps(out))",
].join("\n");

/** 用 importlib.metadata 按分发名读取版本；失败返回 ok:false（调用方只能降级）。 */
export function readPythonMetadata(pythonPath = "", names = [], { runner, platform = process.platform } = {}) {
  const list = (Array.isArray(names) ? names : []).map((item) => String(item || "").trim()).filter(Boolean);
  if (!pythonPath || !list.length) return { ok: true, versions: {}, error: "", probeMode: "metadata" };
  try {
    const output = runPython(pythonPath, ["-c", METADATA_SCRIPT, JSON.stringify(list)], { runner, platform, capture: true });
    const text = String(output || "").trim();
    if (!text) throw new Error("metadata 输出为空");
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("metadata 输出格式非法");
    return { ok: true, versions: parsed, error: "", probeMode: "metadata" };
  } catch (error) {
    return { ok: false, versions: {}, error: String(error?.message || error), probeMode: "exit-code" };
  }
}

/**
 * 检查 Python 包（分发名 + 版本下限）。
 * 返回 {missing, unknown, checked, versions, probeMode, error}。
 * metadata 探测失败时返回 unknown，绝不返回 missing。
 */
export function checkPythonPackages(pythonPath = "", packages = [], {
  platform = process.platform,
  runner,
} = {}) {
  const specs = parsePackageSpecs(packages);
  if (!pythonPath || !specs.length) return { missing: [], unknown: [], checked: specs.length, versions: {}, probeMode: "metadata", error: "" };
  const meta = readPythonMetadata(pythonPath, specs.map((spec) => spec.name), { runner, platform });
  if (!meta.ok) {
    return {
      missing: [],
      unknown: specs.map((spec) => spec.raw || spec.name),
      checked: specs.length,
      versions: {},
      probeMode: meta.probeMode,
      error: meta.error,
    };
  }
  const missing = [];
  const versions = {};
  for (const spec of specs) {
    const actual = meta.versions[spec.name];
    if (actual === null || actual === undefined || actual === "") {
      missing.push(spec.raw || spec.name);
      continue;
    }
    versions[spec.name] = String(actual);
    if (!spec.op) continue;
    const satisfied = compareVersions(String(actual), spec.op, spec.version);
    if (satisfied === false) missing.push(`${spec.name}${spec.op}${spec.version}（当前 ${actual}）`);
  }
  return { missing, unknown: [], checked: specs.length, versions, probeMode: "metadata", error: "" };
}

/** 读取 npm 全局 node_modules 根；失败返回空串（只影响“识别”，不阻塞）。 */
const npmRootCache = new Map();
export function npmGlobalRoot(npmPath = "", { runner, platform = process.platform } = {}) {
  const command = String(npmPath || "");
  if (!command) return "";
  const cached = npmRootCache.get(command);
  if (cached && Date.now() - cached.at < PROBE_CACHE_TTL_MS) return cached.root;
  const parse = (output) => String(output || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] || "";
  let root = "";
  try {
    if (typeof runner === "function") {
      root = parse(runner(command, ["root", "-g"]));
    } else if (platform === "win32") {
      const comspec = process.env.ComSpec || "cmd.exe";
      root = parse(execFileSync(comspec, ["/d", "/s", "/c", `"${command}" root -g`], {
        encoding: "utf8",
        timeout: 8000,
        windowsHide: true,
      }));
    } else {
      root = parse(execFileSync(command, ["root", "-g"], { encoding: "utf8", timeout: 8000 }));
    }
  } catch {
    root = "";
  }
  npmRootCache.set(command, { root, at: Date.now() });
  return root;
}

function npmPackageName(raw = "") {
  return String(raw || "").trim().replace(/@[\d.^~<>=*| -]+$/, "");
}

function npmPackagesIn(dir, packages) {
  const modules = path.join(dir, "node_modules");
  if (!packages.length || !isDir(modules)) return packages.slice();
  return packages.filter((name) => {
    const clean = npmPackageName(name);
    if (!clean) return false;
    if (clean.startsWith("@")) {
      const [scope, namePart] = clean.split("/");
      return !isDir(path.join(modules, scope, namePart || ""));
    }
    return !isDir(path.join(modules, clean));
  });
}

/**
 * npm 包状态：工作区优先，其次全局。
 * @returns {{missing:string[], checked:number, source:"workspace"|"global"|"none", globalRoot:string}}
 */
export function npmPackagesInstalled(dir = "", packages = [], { globalRoot = "" } = {}) {
  const list = (Array.isArray(packages) ? packages : []).map(npmPackageName).filter(Boolean);
  if (!list.length) return { missing: [], checked: 0, source: "workspace", globalRoot: "" };
  const workspaceMissing = npmPackagesIn(dir, list);
  if (!workspaceMissing.length) return { missing: [], checked: list.length, source: "workspace", globalRoot: "" };
  if (globalRoot) {
    const globalMissing = npmPackagesIn(globalRoot, list);
    if (!globalMissing.length) return { missing: [], checked: list.length, source: "global", globalRoot };
  }
  return { missing: workspaceMissing, checked: list.length, source: "none", globalRoot };
}

/** 读取工作区 manifest（安装台账）。 */
export function readManifest(workspace = "", name = "") {
  try { return JSON.parse(fs.readFileSync(manifestFile(workspace, name), "utf8")); } catch { return null; }
}

/**
 * 解释器候选：工作区 venv → manifest 记录 → 用户配置 → PATH。
 * 只保留“可执行”的候选；顺序即优先级。
 */
export function resolvePythonCandidates({
  workspace = "",
  skillName = "",
  manifest = null,
  settings = {},
  pathEnv = process.env.PATH || "",
  platform = process.platform,
} = {}) {
  const out = [];
  const seen = new Set();
  const push = (file, source) => {
    const target = String(file || "");
    if (!target || !isUsableExecutable(target, { platform })) return;
    const key = path.resolve(target).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path: target, source });
  };
  push(skillVenvPython(workspace, skillName, platform), "workspace-venv");
  if (manifest?.pythonPath) push(manifest.pythonPath, "manifest");
  if (settings?.pythonPath) push(settings.pythonPath, "configured");
  for (const name of ["python3", "python"]) {
    push(findExecutable(name, { pathEnv, platform }), "path");
  }
  if (platform === "win32") push(findExecutable("py", { pathEnv, platform }), "path");
  return out;
}

/**
 * 选择解释器：第一个“版本满足 + 包齐全”的候选；否则返回最接近者（satisfied=false）。
 * @returns {{python:string, source:string, version:string, packageCheck:object|null, satisfied:boolean, reasons:string[]}}
 */
export function selectPython(candidates = [], {
  runtimeSpec = null,
  specs = [],
  mode = "full",
  runner,
  platform = process.platform,
} = {}) {
  const reasons = [];
  let best = null;
  for (const candidate of candidates) {
    const version = checkPythonVersion(candidate.path, runtimeSpec?.version || "", { runner, platform });
    if (!version.ok) {
      reasons.push(`${candidate.source}：${version.detail || "不可用"}`);
      continue;
    }
    const entry = {
      python: candidate.path,
      source: candidate.source,
      version: version.version || "",
      packageCheck: null,
      satisfied: true,
      reasons: [],
    };
    if (mode === "full" && specs.length) {
      const packageCheck = checkPythonPackages(candidate.path, specs.map((spec) => spec.raw || spec.name), { runner, platform });
      entry.packageCheck = packageCheck;
      entry.satisfied = packageCheck.missing.length === 0 && packageCheck.unknown.length === 0;
      if (entry.satisfied) return entry;
      const missingCount = packageCheck.missing.length;
      reasons.push(`${candidate.source}：${missingCount ? `缺 ${missingCount} 个包` : "包状态未知"}`);
      if (!best || (best.packageCheck?.missing?.length ?? Number.MAX_SAFE_INTEGER) > missingCount) best = entry;
    } else {
      return entry;
    }
  }
  if (best) return { ...best, satisfied: false, reasons };
  return { python: "", source: "", version: "", packageCheck: null, satisfied: false, reasons };
}

/** 解析 Python：保留旧签名，内部走同一套候选与选择。 */
export function resolvePython({ workspace = "", skillName = "", pathEnv = process.env.PATH || "", platform = process.platform, settings = {}, manifest = null } = {}) {
  const candidates = resolvePythonCandidates({ workspace, skillName, manifest, settings, pathEnv, platform });
  const selected = selectPython(candidates, { mode: "declared", platform });
  return selected.python ? { path: selected.python, source: selected.source } : null;
}

/** 单路径探测（设置页“检测”按钮用）。 */
export function probePythonPath(pythonPath = "", { runner, platform = process.platform } = {}) {
  const target = String(pythonPath || "").trim();
  if (!target) return { ok: false, usable: false, path: "", version: "", error: "未填写解释器路径" };
  if (!path.isAbsolute(target)) return { ok: false, usable: false, path: target, version: "", error: "必须是绝对路径" };
  if (!isUsableExecutable(target, { platform })) {
    return { ok: false, usable: false, path: target, version: "", error: "文件不存在、为空或为 Microsoft Store 应用别名" };
  }
  const probed = probePythonVersion(target, { runner, platform });
  if (!probed.ok) return { ok: false, usable: false, path: target, version: "", error: probed.error || probed.detail };
  return { ok: true, usable: true, path: target, version: probed.version, error: "" };
}

/** 兼容 /api/skills 投影：它只带解析后的 requires 对象，不再带 requiresText。 */
function asRequires(value = null) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const hasShape = Array.isArray(value.runtime) || Array.isArray(value.python) || Array.isArray(value.npm)
    || Array.isArray(value.exec) || Array.isArray(value.platform) || value.install;
  if (!hasShape) return null;
  return {
    runtime: Array.isArray(value.runtime) ? value.runtime : [],
    python: Array.isArray(value.python) ? value.python : [],
    npm: Array.isArray(value.npm) ? value.npm : [],
    exec: Array.isArray(value.exec) ? value.exec : [],
    platform: Array.isArray(value.platform) ? value.platform : [],
    network: value.network === true ? true : value.network === false ? false : null,
    install: value.install && typeof value.install === "object"
      ? { python: String(value.install.python || ""), npm: String(value.install.npm || "") }
      : { python: "", npm: "" },
  };
}

/** 从技能目录解析 requirements.txt（若声明且存在）。 */
function resolveRequirementsFile(skill = null, requires = null) {
  const installPath = String(skill?.installText || "").match(/python\s*:\s*(.+)/i)?.[1]?.trim().replace(/^["']|["']$/g, "")
    || String(requires?.install?.python || "").trim();
  if (!installPath) return "";
  const skillRoot = skill?.path && /SKILL\.md$/i.test(String(skill.path)) ? path.dirname(skill.path) : String(skill?.path || "");
  if (!skillRoot) return "";
  const file = path.resolve(skillRoot, installPath);
  return isFile(file) ? file : "";
}

/** 技能声明的包规格：requirements.txt 优先，与 SKILL.md 列表合并去重。 */
export function resolveRequirementSpecs(skill = null, requires = null) {
  const specs = [];
  const seen = new Set();
  const add = (spec) => {
    if (!spec || seen.has(spec.normalized)) return;
    seen.add(spec.normalized);
    specs.push(spec);
  };
  const requirementsFile = resolveRequirementsFile(skill, requires);
  if (requirementsFile) {
    try {
      for (const spec of parseRequirementsSpecs(fs.readFileSync(requirementsFile, "utf8"))) add(spec);
    } catch {}
  }
  for (const spec of parsePackageSpecs(requires?.python || [])) add(spec);
  return { specs, requirementsFile };
}

function probeCacheKey({ skill, workspace, mode, settings, manifest }) {
  const name = String(skill?.name || "").toLowerCase();
  const root = path.resolve(workspace || ".");
  const statOf = (file) => { try { const s = fs.statSync(file); return `${s.mtimeMs}:${s.size}`; } catch { return "0:0"; } };
  const skillStat = statOf(skill?.path || "");
  const requirementsFile = resolveRequirementsFile(skill, asRequires(skill?.requires));
  const requirementsStat = requirementsFile ? statOf(requirementsFile) : "";
  const settingsSig = JSON.stringify({
    pythonPath: String(settings?.pythonPath || ""),
    mirror: String(settings?.mirror || ""),
  });
  const manifestSig = manifest?.pythonPath ? String(manifest.pythonPath) : "";
  return `${root}|${name}|${skillStat}|${requirementsStat}|${settingsSig}|${manifestSig}|${mode || "full"}`;
}

/** 清空某技能的预检缓存（name 为空时清空全部）。 */
export function invalidateSkillDepsCache(name = "") {
  const key = String(name || "").toLowerCase();
  if (!key) { probeCache.clear(); return; }
  for (const cacheKey of probeCache.keys()) {
    if (cacheKey.toLowerCase().includes(`|${key}|`)) probeCache.delete(cacheKey);
  }
}

/**
 * 只读预检。
 * @param {object} input
 * @param {object} input.skill 技能目录项（含 requiresText / installText / path / name）
 * @param {string} input.workspace 工作区绝对路径
 * @param {"full"|"declared"} [input.mode] full=检查包；declared=只检查声明与平台/可执行
 * @param {object} [input.settingsOverride] 测试用；不传则读取真实设置
 * @param {string} [input.npmRootOverride] 测试用；不传则执行 npm root -g
 * @returns {{status:"ready"|"degraded"|"blocked", code:string, reasons:string[], checks:object[], requires:object|null, dir:string, manifest:object|null}}
 */
export function probeSkillDeps({
  skill = null,
  workspace = "",
  mode = "full",
  platform = process.platform,
  pathEnv = process.env.PATH || "",
  runner,
  versionRunner,
  settingsOverride,
  npmRootOverride,
} = {}) {
  const name = String(skill?.name || "");
  const dir = skillDepsDir(workspace, name);
  const requires = parseRequires(skill?.requiresText || "", skill?.installText || "") || asRequires(skill?.requires);
  const manifest = readManifest(workspace, name);
  if (!requires) {
    return {
      status: "ready", code: "SKILL_DEPS_NONE", reasons: [], checks: [], requires: null, dir,
      manifest, python: "", pythonSource: "", pythonVersion: "", resolvedInterpreter: "",
      pythonCandidates: [], packageVersions: {}, probeMode: "none", npmSource: "", recommendation: "none",
    };
  }
  let settings = {};
  try {
    settings = settingsOverride && typeof settingsOverride === "object" ? settingsOverride : readSkillDepsSettings();
  } catch {
    settings = {};
  }
  const { specs, requirementsFile } = resolveRequirementSpecs(skill, requires);
  const checks = [];
  const reasons = [];
  let blocked = false;
  let degraded = false;

  if (requires.platform.length && !requires.platform.includes(platform)) {
    blocked = true;
    reasons.push(`该技能声明仅支持 ${requires.platform.join("/")}，当前 ${platform}`);
    checks.push({ id: "platform", status: "blocked", detail: platform });
  } else {
    checks.push({ id: "platform", status: "ok", detail: platform });
  }

  const needsPython = requires.runtime.some((item) => item.kind === "python") || requires.python.length > 0 || requires.exec.includes("python");
  let selected = null;
  let pythonCandidates = [];
  let pythonRawCandidates = [];
  if (needsPython) {
    const pythonRuntime = requires.runtime.find((item) => item.kind === "python") || null;
    pythonRawCandidates = [];
    const venv = skillVenvPython(workspace, name, platform);
    pythonRawCandidates.push({ path: venv, source: "workspace-venv" });
    if (manifest?.pythonPath) pythonRawCandidates.push({ path: manifest.pythonPath, source: "manifest" });
    if (settings?.pythonPath) pythonRawCandidates.push({ path: settings.pythonPath, source: "configured" });
    for (const candidateName of ["python3", "python", ...(platform === "win32" ? ["py"] : [])]) {
      const found = findExecutable(candidateName, { pathEnv, platform, includeUnusable: true });
      if (found) pythonRawCandidates.push({ path: found, source: "path" });
    }
    pythonCandidates = resolvePythonCandidates({ workspace, skillName: name, manifest, settings, pathEnv, platform });
    selected = selectPython(pythonCandidates, {
      runtimeSpec: pythonRuntime,
      specs,
      mode,
      runner: runner || versionRunner,
      platform,
    });
    const usable = pythonCandidates.length > 0;
    const unusableFound = pythonRawCandidates.filter((item) => isFile(item.path) && !isUsableExecutable(item.path, { platform }));
    if (!usable || !selected?.python) {
      blocked = true;
      if (selected?.reasons?.length) {
        reasons.push(`没有满足要求的 Python：${selected.reasons.join("；")}`);
        checks.push({ id: "python-version", status: "blocked", detail: "版本不满足" });
      } else if (unusableFound.length) {
        reasons.push(`找到的 Python 不可用（${unusableFound[0].path}）：可能是 Microsoft Store 应用别名或 0 字节文件`);
        checks.push({ id: "python", status: "blocked", detail: "解释器不可用" });
      } else {
        reasons.push("缺少 Python 运行时（未找到 python/python3，工作区也没有隔离 venv）");
        checks.push({ id: "python", status: "blocked", detail: "未找到 Python" });
      }
    } else {
      checks.push({ id: "python", status: "ok", detail: `${selected.source === "workspace-venv" ? "工作区隔离 venv" : selected.source === "configured" ? "用户配置" : selected.source === "manifest" ? "已复用解释器" : "PATH"}：${selected.python}` });
      const versionCheck = checkPythonVersion(selected.python, pythonRuntime?.version || "", { platform, runner: runner || versionRunner });
      if (!versionCheck.ok) {
        blocked = true;
        reasons.push(versionCheck.detail);
        checks.push({ id: "python-version", status: "blocked", detail: versionCheck.detail });
      } else {
        checks.push({ id: "python-version", status: "ok", detail: versionCheck.detail });
      }
      if (mode === "full" && specs.length) {
        const packageCheck = selected.packageCheck || checkPythonPackages(selected.python, specs.map((spec) => spec.raw || spec.name), { platform, runner });
        if (packageCheck.missing.length) {
          blocked = true;
          reasons.push(`缺少 ${packageCheck.missing.length} 个 Python 包：${packageCheck.missing.slice(0, 6).join("、")}${packageCheck.missing.length > 6 ? "…" : ""}`);
          checks.push({ id: "python-packages", status: "blocked", detail: `缺 ${packageCheck.missing.length}/${packageCheck.checked}` });
        } else if (packageCheck.unknown.length) {
          degraded = true;
          reasons.push(`有 ${packageCheck.unknown.length} 个 Python 包状态未知（元数据探测不可用）`);
          checks.push({ id: "python-packages", status: "unknown", detail: `未知 ${packageCheck.unknown.length}/${packageCheck.checked}` });
        } else {
          checks.push({ id: "python-packages", status: "ok", detail: `${packageCheck.checked} 个包可用` });
        }
      } else if (specs.length) {
        degraded = true;
        checks.push({ id: "python-packages", status: "unknown", detail: `声明 ${specs.length} 个包（未逐包探测）` });
      }
    }
  }

  let npmSource = "";
  let npmRoot = "";
  if (requires.npm.length) {
    const npm = findExecutable("npm", { pathEnv, platform });
    if (!npm) {
      blocked = true;
      reasons.push("缺少 npm（技能声明了 npm 依赖）");
      checks.push({ id: "npm", status: "blocked", detail: "未找到 npm" });
    } else {
      npmRoot = npmRootOverride !== undefined ? String(npmRootOverride || "") : npmGlobalRoot(npm, { platform });
      const installed = npmPackagesInstalled(dir, requires.npm, { globalRoot: npmRoot });
      npmSource = installed.source;
      if (installed.missing.length) {
        if (mode === "full") {
          blocked = true;
          reasons.push(`缺少 ${installed.missing.length} 个 npm 包：${installed.missing.slice(0, 6).join("、")}`);
        } else {
          degraded = true;
        }
        checks.push({ id: "npm-packages", status: mode === "full" ? "blocked" : "unknown", detail: `缺 ${installed.missing.length}/${installed.checked}` });
      } else if (installed.source === "global") {
        degraded = true;
        reasons.push("识别到全局 npm 包；ESM 脚本可能无法解析，建议隔离安装");
        checks.push({ id: "npm-packages", status: "unknown", detail: "全局 npm（建议隔离安装）" });
      } else {
        checks.push({ id: "npm-packages", status: "ok", detail: `${installed.checked} 个包可用` });
      }
    }
  }

  for (const executable of requires.exec) {
    if (executable.toLowerCase() === "python") continue;
    const found = findExecutable(executable, { pathEnv, platform });
    if (!found) {
      blocked = true;
      reasons.push(`缺少可执行文件：${executable}`);
      checks.push({ id: `exec:${executable}`, status: "blocked", detail: "未找到" });
    } else {
      checks.push({ id: `exec:${executable}`, status: "ok", detail: found });
    }
  }

  const nodeRuntime = requires.runtime.find((item) => item.kind === "node");
  if (nodeRuntime) {
    const node = findExecutable("node", { pathEnv, platform });
    if (!node) {
      blocked = true;
      reasons.push("缺少 Node.js 运行时（技能声明了 node）");
      checks.push({ id: "node", status: "blocked", detail: "未找到 node" });
    } else {
      try {
        const output = execFileSync(node, ["-v"], { encoding: "utf8", timeout: 8000, windowsHide: true });
        const version = String(output || "").trim().replace(/^v/, "");
        const satisfied = nodeRuntime.version ? compareVersions(version, ">=", nodeRuntime.version.replace(/^[^\d]*/, "")) : true;
        if (satisfied === false) {
          blocked = true;
          reasons.push(`Node.js 版本低于 ${nodeRuntime.version}（当前 ${version || "未知"}）`);
          checks.push({ id: "node", status: "blocked", detail: `当前 ${version}` });
        } else {
          checks.push({ id: "node", status: "ok", detail: version ? `Node ${version}` : node });
        }
      } catch {
        checks.push({ id: "node", status: "unknown", detail: "版本探测失败" });
      }
    }
  }

  if (requires.network) {
    checks.push({ id: "network", status: "unknown", detail: "技能声明需要网络（预检不联网）" });
  }

  const status = blocked ? "blocked" : degraded ? "degraded" : "ready";
  const code = blocked
    ? (reasons.some((item) => /Python 运行时/.test(item)) ? "SKILL_DEP_RUNTIME_MISSING" : reasons.some((item) => /不可用/.test(item)) ? "SKILL_DEP_RUNTIME_UNUSABLE" : reasons.some((item) => /包/.test(item)) ? "SKILL_DEP_PACKAGE_MISSING" : "SKILL_DEP_BLOCKED")
    : degraded ? "SKILL_DEP_UNVERIFIED" : "SKILL_DEPS_OK";
  const needsInstall = Boolean((needsPython && !selected?.satisfied) || (requires.npm.length && npmSource !== "workspace"));
  const recommendation = status === "blocked" ? "none" : needsInstall ? "isolated" : "reuse";
  return {
    status,
    code,
    reasons,
    checks,
    requires,
    dir,
    manifest,
    python: selected?.python || pythonCandidates[0]?.path || "",
    pythonSource: selected?.source || "",
    pythonVersion: selected?.version || "",
    resolvedInterpreter: selected?.python || "",
    pythonCandidates: pythonCandidates.map((item) => ({ path: item.path, source: item.source })),
    packageVersions: selected?.packageCheck?.versions || {},
    probeMode: selected?.packageCheck?.probeMode || (specs.length ? "none" : "none"),
    npmSource,
    npmRoot,
    requirementsFile,
    recommendation,
  };
}

/** 带 60s 缓存的预检（API/Agent 用；测试直接调 probeSkillDeps）。 */
export function probeSkillDepsCached(input = {}) {
  const skill = input.skill || null;
  const name = String(skill?.name || "");
  if (!name) return probeSkillDeps(input);
  let settings = input.settingsOverride;
  if (!settings) {
    try { settings = readSkillDepsSettings(); } catch { settings = {}; }
  }
  const manifest = readManifest(input.workspace || "", name);
  const key = probeCacheKey({ skill, workspace: input.workspace, mode: input.mode, settings, manifest });
  const now = Date.now();
  const hit = probeCache.get(key);
  if (hit && now - hit.at < PROBE_CACHE_TTL_MS) return hit.value;
  const value = probeSkillDeps({ ...input, settingsOverride: settings });
  probeCache.set(key, { at: now, value });
  if (probeCache.size > PROBE_CACHE_MAX) {
    const oldest = [...probeCache.entries()].sort((left, right) => left[1].at - right[1].at)[0];
    if (oldest) probeCache.delete(oldest[0]);
  }
  return value;
}

// ---------- manifest ----------

export function manifestFile(workspace = "", name = "") {
  return path.join(skillDepsDir(workspace, name), "manifest.json");
}

export function writeManifest(workspace = "", name = "", data = {}) {
  const file = manifestFile(workspace, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteJson(file, { skill: name, ...data });
  return file;
}

/** 删除工作区内的技能依赖目录（只允许 .oaw/skill-deps 下）。 */
export function removeSkillDeps(workspace = "", name = "") {
  const dir = skillDepsDir(workspace, name);
  const root = path.resolve(workspace || ".", SKILL_DEPS_ROOT);
  const resolved = path.resolve(dir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return { removed: false, reason: "越界路径，拒绝删除" };
  try {
    fs.rmSync(resolved, { recursive: true, force: true });
    invalidateSkillDepsCache(name);
    return { removed: true, dir: resolved };
  } catch (error) {
    return { removed: false, reason: String(error?.message || error) };
  }
}

// ---------- 执行接线（纯函数，供 agent.mjs 与测试使用） ----------

/** 从 run 级 pin 收集 PATH 目录与 NODE_PATH，按最近使用优先（MRU）。 */
export function collectSkillEnvDirs(pins = {}, { orderBy = "mru" } = {}) {
  const list = Object.values(pins || {}).filter(Boolean);
  if (orderBy === "mru") list.sort((left, right) => (right.at || 0) - (left.at || 0));
  const pathDirs = [];
  const nodePaths = [];
  const seenPath = new Set();
  const seenNode = new Set();
  for (const pin of list) {
    for (const dir of pin.pathDirs || []) {
      const key = String(dir || "").toLowerCase();
      if (!dir || seenPath.has(key)) continue;
      seenPath.add(key);
      pathDirs.push(dir);
    }
    for (const dir of pin.nodePaths || []) {
      const key = String(dir || "").toLowerCase();
      if (!dir || seenNode.has(key)) continue;
      seenNode.add(key);
      nodePaths.push(dir);
    }
  }
  return { pathDirs, nodePaths };
}

/** 在 env 上覆盖 PATH/NODE_PATH；键名大小写不敏感，其余键原样保留。 */
export function buildSkillDepsEnv(baseEnv = {}, { pathDirs = [], nodePaths = [] } = {}) {
  const env = { ...(baseEnv || {}) };
  if (!pathDirs.length && !nodePaths.length) return env;
  const findKey = (name) => Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase());
  if (pathDirs.length) {
    const key = findKey("PATH") || (process.platform === "win32" ? "Path" : "PATH");
    env[key] = [...pathDirs, env[key]].filter(Boolean).join(path.delimiter);
  }
  if (nodePaths.length) {
    const key = findKey("NODE_PATH") || "NODE_PATH";
    env[key] = [...nodePaths, env[key]].filter(Boolean).join(path.delimiter);
  }
  return env;
}

/** 生成 <skill_requires> 注入块（纯函数，便于断言）。 */
export function renderSkillRequires(deps = null) {
  if (!deps || !deps.requires) return "";
  const attributes = [`status="${deps.status}"`];
  if (deps.code) attributes.push(`code="${deps.code}"`);
  if (deps.pythonSource) attributes.push(`source="${deps.pythonSource}"`);
  if (deps.resolvedInterpreter) attributes.push(`python="${deps.resolvedInterpreter}"`);
  if (deps.pythonVersion) attributes.push(`version="${deps.pythonVersion}"`);
  const lines = ["", `<skill_requires ${attributes.join(" ")}>`];
  for (const reason of deps.reasons || []) lines.push(`- ${reason}`);
  if (deps.status === "ready" || deps.status === "degraded") {
    if (deps.resolvedInterpreter) {
      lines.push("- 直接运行 `python <绝对脚本路径>`；本轮 PATH 已前置该解释器。");
      lines.push("- 忽略技能正文中的 `python3` 与 `${SKILL_DIR}/.venv/...` 路径，统一用本解释器；本机没有可用的 `python3`。");
    } else if (Array.isArray(deps.requires?.npm) && deps.requires.npm.length) {
      lines.push("- npm 依赖已就绪，直接用 `node` 执行技能脚本；本轮已前置工作区 node_modules。");
    }
    lines.push("- 若同时使用多个技能的解释器，请用上面的绝对路径；脚本路径必须绝对（写作路由只放行技能目录内脚本）。");
  } else {
    lines.push("- 不得自行执行 pip/npm/git clone 等安装命令；改用产品已有能力（editorial_pipeline/officecli/内置图表/地图工具），或请用户在技能广场点击「安装到工作区」。");
  }
  lines.push("</skill_requires>");
  return lines.join("\n");
}
