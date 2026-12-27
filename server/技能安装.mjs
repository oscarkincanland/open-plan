/**
 * 技能依赖安装（2026-11-08，D1；计划 2026-11-08-001 §9）
 * 2026-11-24 计划 2026-11-24-003：设备优先（auto）、同技能单 job、取消竞态、lock 文件。
 *
 * 硬规则：
 *   - 只能由用户在技能广场/设置里显式确认触发，Agent 不得自动调用；
 *   - 只安装到 `<workspace>/.oaw/skill-deps/<skill>/`（隔离 venv / node_modules）；
 *   - 不写系统 Python、全局 npm、用户 home；不执行 npm 的 postinstall（--ignore-scripts）；
 *   - auto：设备解释器已满足声明时只写 manifest，不建 venv、不下载；
 *   - 复用 `.oaw/jobs` 后台任务机制：有 jobId、进度日志、超时、可取消；
 *   - 安装结果写 manifest.json 与 requirements.lock（技能、包、解释器、镜像、时间）。
 */
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createJob, appendJobOutput, finishJob, publicJob, getJob } from "./后台任务.mjs";
import { readSkillDepsSettings } from "./Pi配置管理.mjs";
import {
  parseRequires,
  findExecutable,
  resolvePythonCandidates,
  selectPython,
  checkPythonPackages,
  probePythonVersion,
  npmPackagesInstalled,
  resolveRequirementSpecs,
  skillDepsDir,
  skillVenvPython,
  writeManifest,
  readManifest,
  removeSkillDeps,
  invalidateSkillDepsCache,
} from "./技能依赖.mjs";

const INSTALL_TIMEOUT_MS = Math.max(30_000, Number.parseInt(process.env.OAW_SKILL_INSTALL_TIMEOUT_MS || "600000", 10) || 600_000);
const active = new Map(); // jobId -> { child, aborted, key, jobId }
const activeBySkill = new Map(); // workspace::skill -> jobId

/** 默认命令执行器（生产路径）：流式输出 + 超时 + 可取消。 */
export function defaultInstallRunner(command, args, { cwd = "", onData = null, timeoutMs = INSTALL_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child?.kill(); } catch {}
      finish({ exitCode: 124, timedOut: true });
    }, timeoutMs);
    try {
      child = spawn(command, args, {
        cwd: cwd || undefined,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PIP_DISABLE_PIP_VERSION_CHECK: "1" },
      });
    } catch (error) {
      finish({ exitCode: 1, error: String(error?.message || error) });
      return;
    }
    child.stdout?.on("data", (chunk) => onData?.(String(chunk)));
    child.stderr?.on("data", (chunk) => onData?.(String(chunk)));
    child.on("error", (error) => finish({ exitCode: 1, error: String(error?.message || error) }));
    child.on("close", (code) => finish({ exitCode: code ?? 1 }));
  });
}

function emitStep(onEvent, step, status, detail = "") {
  try { onEvent?.({ type: "step", step, status, detail }); } catch {}
}

function describeRequires(requires) {
  return {
    python: requires?.python || [],
    npm: requires?.npm || [],
    runtime: requires?.runtime || [],
    exec: requires?.exec || [],
    install: requires?.install || { python: "", npm: "" },
  };
}

function skillKey(workspace, name) {
  return `${path.resolve(workspace || ".")}::${String(name || "").trim()}`;
}

function writeLockFile(dir, lines) {
  const file = path.join(dir, "requirements.lock");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${lines.filter(Boolean).join("\n")}\n`, "utf8");
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  return { file, sha256 };
}

function lockLinesFromVersions(versions = {}) {
  return Object.entries(versions)
    .filter(([, version]) => version !== null && version !== undefined && version !== "")
    .map(([name, version]) => `${name}==${version}`)
    .sort();
}

const execFileAsync = promisify(execFile);

/**
 * 批次四 F-VI-3：`pip freeze` 改为异步执行，安装 job 期间不再同步阻塞 Express 事件循环
 * （此前 `execFileSync` 最长 60 秒会冻结 SSE 心跳、对话请求与控制面接口）。
 * 失败保持 best-effort：返回空数组，由 writeLockFile 的 fallback 写 `name==unknown`。
 */
async function pipFreezeLines(pythonPath = "") {
  if (!pythonPath) return [];
  try {
    const { stdout } = await execFileAsync(pythonPath, ["-m", "pip", "freeze"], {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return String(stdout || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 启动安装 job。
 * @param {{skill:object, workspace:string, runId?:string, threadId?:string, mirror?:string, onEvent?:Function, runner?:Function, probeRunner?:Function, strategy?:"auto"|"isolated", pythonPath?:string}} input
 * @returns {{ok:boolean, jobId?:string, dir?:string, error?:string, code?:string}}
 */
export function startSkillDepsInstall({
  skill = null,
  workspace = "",
  runId = "",
  threadId = "",
  mirror = "",
  onEvent = null,
  runner = defaultInstallRunner,
  probeRunner,
  strategy = "auto",
  pythonOverride = "",
  pythonPath = "",
} = {}) {
  const name = String(skill?.name || "").trim();
  if (!name) return { ok: false, error: "缺少技能名", code: "SKILL_INVALID" };
  if (!workspace) return { ok: false, error: "缺少工作区", code: "SKILL_INVALID" };
  const requires = parseRequires(skill.requiresText || "", skill.installText || "")
    || (skill?.requires && typeof skill.requires === "object" ? skill.requires : null);
  if (!requires) return { ok: false, error: "该技能没有声明 requires，无需安装", code: "SKILL_DEPS_NONE" };

  const key = skillKey(workspace, name);
  const existingJobId = activeBySkill.get(key);
  if (existingJobId) {
    const existingJob = getJob(existingJobId);
    if (existingJob && existingJob.status === "running") {
      return { ok: true, jobId: existingJobId, dir: skillDepsDir(workspace, name), reused: true, promise: Promise.resolve() };
    }
    activeBySkill.delete(key);
  }

  const dir = skillDepsDir(workspace, name);
  fs.mkdirSync(dir, { recursive: true });
  const job = createJob({
    runId: runId || `skill_${path.basename(dir)}`,
    threadId,
    kind: "skill_deps",
    command: `install skill deps: ${name}`,
    cwd: workspace,
    mutating: true,
  });
  const state = { child: null, aborted: false, key, jobId: job.jobId, skillName: name, workspace };
  active.set(job.jobId, state);
  activeBySkill.set(key, job.jobId);
  const write = (text) => {
    if (!text) return;
    appendJobOutput(job, text);
    try { onEvent?.({ type: "output", text }); } catch {}
  };
  const track = (child) => { state.child = child; };

  const promise = (async () => {
    emitStep(onEvent, "start", "running", `安装目录：${dir}`);
    write(`[install] skill=${name} dir=${dir} strategy=${strategy}\n`);
    const summary = describeRequires(requires);
    const { specs, requirementsFile } = resolveRequirementSpecs(skill, requires);
    const configured = String(pythonPath || pythonOverride || "").trim();
    let settings = {};
    try { settings = readSkillDepsSettings(); } catch { settings = {}; }
    const effectiveSettings = { ...settings, pythonPath: configured || settings.pythonPath || "" };
    const manifestBefore = readManifest(workspace, name);
    const installed = { python: specs.map((spec) => spec.name), npm: requires.npm.slice(), mirror: mirror || "", startedAt: new Date().toISOString() };
    let pythonReuse = null;
    let installPython = false;
    let installNpm = false;
    let pythonPathUsed = "";
    let pythonVersionUsed = "";
    let packageVersions = {};

    try {
      const needsPython = requires.runtime.some((item) => item.kind === "python") || requires.python.length > 0 || requires.exec.includes("python");
      const pythonRuntime = requires.runtime.find((item) => item.kind === "python") || null;
      if (needsPython && strategy !== "isolated") {
        const candidates = resolvePythonCandidates({
          workspace,
          skillName: name,
          manifest: manifestBefore,
          settings: effectiveSettings,
        });
        const selected = selectPython(candidates, {
          runtimeSpec: pythonRuntime,
          specs,
          mode: "full",
          runner: probeRunner,
        });
        if (selected.satisfied) {
          pythonReuse = selected;
          pythonPathUsed = selected.python;
          pythonVersionUsed = selected.version || "";
          packageVersions = selected.packageCheck?.versions || {};
          write(`[reuse] 使用本机 Python ${selected.python}${selected.version ? `（${selected.version}）` : ""}，未下载任何包\n`);
          emitStep(onEvent, "python-reuse", "done", selected.python);
        }
      }
      installPython = Boolean(needsPython && !pythonReuse);
      const workspaceNpm = requires.npm.length
        ? npmPackagesInstalled(dir, requires.npm, { globalRoot: "" })
        : { source: "workspace" };
      installNpm = Boolean(requires.npm.length && workspaceNpm.source !== "workspace");
      if (!installNpm && requires.npm.length) {
        write(`[reuse] 工作区 node_modules 已满足 ${requires.npm.length} 个 npm 包\n`);
      }

      if (installPython) {
        const python = configured
          ? { path: configured, source: "override" }
          : candidatesForInstall({ workspace, skillName: name, manifest: manifestBefore, settings: effectiveSettings });
        if (!python) {
          throw Object.assign(new Error("缺少 Python 运行时（未找到 python/python3）"), { code: "SKILL_DEP_RUNTIME_MISSING" });
        }
        const venvDir = path.join(dir, ".venv");
        const venvPython = skillVenvPython(workspace, name);
        if (!fs.existsSync(venvPython)) {
          emitStep(onEvent, "venv", "running", `创建隔离 venv：${venvDir}`);
          write(`[venv] ${python.path} -m venv .venv\n`);
          const result = await runner(python.path, ["-m", "venv", venvDir], { cwd: workspace, onData: write, timeoutMs: 180_000 });
          if (state.aborted) throw Object.assign(new Error("安装已取消"), { code: "SKILL_DEP_INSTALL_CANCELLED" });
          if (result.exitCode !== 0) {
            throw Object.assign(new Error(`创建 venv 失败（exit ${result.exitCode}）${result.error ? `：${result.error}` : ""}`), { code: "SKILL_DEP_VENV_FAILED" });
          }
        }
        emitStep(onEvent, "venv", "done", venvPython);

        const pipArgs = ["-m", "pip", "install", "--disable-pip-version-check", "--no-input"];
        if (mirror) pipArgs.push("--index-url", mirror);
        const hasRequirementsFile = requirementsFile && fs.existsSync(requirementsFile);
        if (hasRequirementsFile) pipArgs.push("-r", requirementsFile);
        if (specs.length) pipArgs.push(...specs.map((spec) => spec.raw));
        if (hasRequirementsFile || specs.length) {
          emitStep(onEvent, "python-packages", "running", `安装 ${specs.length || "requirements.txt"} 个 Python 依赖`);
          write(`[pip] ${pipArgs.join(" ")}\n`);
          const result = await runner(venvPython, pipArgs, { cwd: workspace, onData: write, timeoutMs: INSTALL_TIMEOUT_MS });
          if (state.aborted) throw Object.assign(new Error("安装已取消"), { code: "SKILL_DEP_INSTALL_CANCELLED" });
          if (result.exitCode !== 0) {
            throw Object.assign(new Error(`pip 安装失败（exit ${result.exitCode}）`), { code: "SKILL_DEP_INSTALL_FAILED" });
          }
          installed.python = specs.map((spec) => spec.name);
          emitStep(onEvent, "python-packages", "done", `${installed.python.length} 个包`);
        }
        pythonPathUsed = venvPython;
        const versionInfo = probePythonVersion(venvPython, {});
        pythonVersionUsed = versionInfo.version || "";
        const packageCheck = checkPythonPackages(venvPython, specs.map((spec) => spec.raw), {});
        packageVersions = packageCheck.versions || {};
      }

      if (installNpm) {
        const npm = findExecutable("npm");
        if (!npm) throw Object.assign(new Error("缺少 npm"), { code: "SKILL_DEP_RUNTIME_MISSING" });
        const npmArgs = ["install", "--prefix", dir, "--ignore-scripts", "--no-audit", "--no-fund"];
        if (mirror) npmArgs.push(`--registry=${mirror}`);
        npmArgs.push(...requires.npm);
        emitStep(onEvent, "npm-packages", "running", `安装 ${requires.npm.length} 个 npm 依赖`);
        write(`[npm] ${npmArgs.join(" ")}\n`);
        const result = await runner(npm, npmArgs, { cwd: workspace, onData: write, timeoutMs: INSTALL_TIMEOUT_MS });
        if (state.aborted) throw Object.assign(new Error("安装已取消"), { code: "SKILL_DEP_INSTALL_CANCELLED" });
        if (result.exitCode !== 0) {
          throw Object.assign(new Error(`npm 安装失败（exit ${result.exitCode}）`), { code: "SKILL_DEP_INSTALL_FAILED" });
        }
        installed.npm = requires.npm.slice();
        emitStep(onEvent, "npm-packages", "done", `${installed.npm.length} 个包`);
      }

      if (state.aborted) throw Object.assign(new Error("安装已取消"), { code: "SKILL_DEP_INSTALL_CANCELLED" });

      const reused = !installPython && !installNpm;
      const lockLines = installPython
        ? await pipFreezeLines(pythonPathUsed)
        : lockLinesFromVersions(packageVersions);
      const lock = writeLockFile(dir, lockLines.length ? lockLines : installed.python.map((pkg) => `${pkg}==unknown`));
      const pythonSource = pythonReuse
        ? (pythonReuse.source === "workspace-venv" ? "workspace-venv" : "device")
        : installPython ? "workspace-venv" : "none";
      const manifest = {
        status: "ready",
        installStatus: reused ? "reused" : "installed",
        source: { python: pythonSource, npm: requires.npm.length ? "workspace" : "none" },
        reused,
        python: installed.python,
        npm: installed.npm,
        runtime: summary.runtime,
        mirror: installed.mirror,
        dir,
        jobId: job.jobId,
        strategy,
        pythonPath: pythonPathUsed,
        pythonVersion: pythonVersionUsed || undefined,
        packages: packageVersions,
        lockPath: lock.file,
        lockSha256: lock.sha256,
        requirementsFile: requirementsFile || undefined,
        installedAt: new Date().toISOString(),
      };
      writeManifest(workspace, name, manifest);
      invalidateSkillDepsCache(name);
      write(`[manifest] ${JSON.stringify(manifest)}\n`);
      finishJob(job, {
        status: "completed",
        exitCode: 0,
        summary: reused ? `reused ${pythonPathUsed || "workspace"} (no download)` : `installed ${installed.python.length + installed.npm.length} packages`,
      });
      emitStep(onEvent, "done", "completed", JSON.stringify(manifest));
      try { onEvent?.({ type: "finished", status: "completed", manifest }); } catch {}
    } catch (error) {
      const code = error?.code || "SKILL_DEP_INSTALL_FAILED";
      const message = String(error?.message || error);
      const cancelled = state.aborted || code === "SKILL_DEP_INSTALL_CANCELLED";
      write(`[error] ${code}: ${message}\n`);
      try {
        writeManifest(workspace, name, {
          status: cancelled ? "cancelled" : "failed",
          installStatus: cancelled ? "cancelled" : "failed",
          error: message,
          code,
          dir,
          jobId: job.jobId,
          strategy,
        });
      } catch {}
      invalidateSkillDepsCache(name);
      finishJob(job, { status: cancelled ? "cancelled" : "failed", exitCode: cancelled ? 130 : 1, error: message });
      emitStep(onEvent, "done", cancelled ? "cancelled" : "failed", message);
      try { onEvent?.({ type: "finished", status: cancelled ? "cancelled" : "failed", error: message, code }); } catch {}
    } finally {
      active.delete(job.jobId);
      if (activeBySkill.get(key) === job.jobId) activeBySkill.delete(key);
    }
  })();

  return { ok: true, jobId: job.jobId, dir, promise };
}

/** 隔离安装用的解释器：优先配置，其次候选（不要求包已满足）。 */
function candidatesForInstall({ workspace, skillName, manifest, settings }) {
  const candidates = resolvePythonCandidates({ workspace, skillName, manifest, settings });
  return candidates[0] || null;
}

/** 取消安装（jobId）。 */
export function cancelSkillDepsInstall(jobId = "") {
  const state = active.get(String(jobId || ""));
  const job = getJob(jobId);
  if (!job) return { ok: false, reason: "job 不存在或已结束" };
  if (state) {
    state.aborted = true;
    try { state.child?.kill(); } catch {}
  }
  finishJob(job, { status: "cancelled", exitCode: 130, error: "用户取消安装" });
  return { ok: true };
}

/** 安装 job 的公开快照（供 UI 轮询）。 */
export function skillInstallJob(jobId = "") {
  return publicJob(getJob(jobId));
}

/** 卸载工作区内的技能依赖。 */
export function uninstallSkillDeps({ workspace = "", name = "", confirm = false } = {}) {
  if (confirm !== true) return { ok: false, error: "卸载需要 confirm=true", code: "SKILL_DEPS_CONFIRM_REQUIRED" };
  const result = removeSkillDeps(workspace, name);
  invalidateSkillDepsCache(name);
  return result.removed
    ? { ok: true, dir: result.dir }
    : { ok: false, error: result.reason || "卸载失败", code: "SKILL_DEPS_UNINSTALL_FAILED" };
}

export { readManifest };
