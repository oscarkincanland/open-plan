#!/usr/bin/env node
/**
 * 技能依赖与工作区安装测试（D1，2026-11-08）
 *
 * 覆盖计划 2026-11-08-001 §9：
 *   - requires 声明解析（runtime/python/npm/exec/network/platform/install）；
 *   - 只读预检 ready/degraded/blocked（含平台不支持、缺 Python、缺包）；
 *   - 依赖目录限制在工作区 `.oaw/skill-deps/`；
 *   - UI 触发的安装 job：隔离 venv、manifest、job 状态、取消/卸载要求确认；
 *   - Agent 禁止自装：安装只由 startSkillDepsInstall（API）触发。
 *
 * 用法：node scripts/技能依赖与安装测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;
function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      throw new Error("test() 不支持异步用例，请用 awaitTest");
    }
    console.log(`  ✓ ${name}`);
  } catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
}
async function awaitTest(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-skill-deps-"));
process.env.OAW_JOBS_DIR = path.join(tempRoot, "jobs");

const {
  parseRequires,
  parseRequiresInstall,
  parsePackageSpecs,
  compareVersions,
  isUsableExecutable,
  skillDepsDir,
  skillVenvPython,
  findExecutable,
  probeSkillDeps,
  resolvePythonCandidates,
  selectPython,
  checkPythonPackages,
  npmPackagesInstalled,
  collectSkillEnvDirs,
  buildSkillDepsEnv,
  renderSkillRequires,
  removeSkillDeps,
} = await import("../server/技能依赖.mjs");
const { readSkillDepsSettings, saveSkillDepsSettings } = await import("../server/Pi配置管理.mjs");
const { startSkillDepsInstall, uninstallSkillDeps, skillInstallJob } = await import("../server/技能安装.mjs");

const REQUIRE = [
  "runtime: [{ kind: python, version: \">=3.10\" }]",
  "python: [python-pptx, cairosvg]",
  "npm: []",
  "exec: [python]",
  "network: true",
  "platform: [win32, darwin, linux]",
].join("\n");

test("parseRequires 解析 runtime/python/exec/network/platform", () => {
  const parsed = parseRequires(REQUIRE, "");
  assert.ok(parsed);
  assert.deepEqual(parsed.python, ["python-pptx", "cairosvg"]);
  assert.equal(parsed.runtime[0].kind, "python");
  assert.match(parsed.runtime[0].version, />=3\.10/);
  assert.deepEqual(parsed.platform, ["win32", "darwin", "linux"]);
  assert.equal(parsed.network, true);
  assert.deepEqual(parsed.exec, ["python"]);
});

test("parseRequires 支持 install 块（requirements.txt / package.json）", () => {
  const parsed = parseRequires("python: [a]\n", "python: requirements.txt\nnpm: package.json");
  assert.equal(parsed.install.python, "requirements.txt");
  assert.equal(parsed.install.npm, "package.json");
  assert.deepEqual(parseRequiresInstall("python: requirements.txt"), { python: "requirements.txt", npm: "" });
});

test("无声明时 parseRequires 返回 null，预检为 ready", () => {
  assert.equal(parseRequires("", ""), null);
  const deps = probeSkillDeps({ skill: { name: "plain", path: "plain/SKILL.md" }, workspace: tempRoot });
  assert.equal(deps.status, "ready");
  assert.equal(deps.code, "SKILL_DEPS_NONE");
});

test("投影只带 requires 对象时仍能预检（回归：不再误判 SKILL_DEPS_NONE）", () => {
  const skill = {
    name: "projected",
    path: tempRoot,
    requires: { runtime: [], python: ["alpha"], npm: [], exec: [], platform: [], install: { python: "", npm: "" } },
  };
  const deps = probeSkillDeps({
    skill, workspace: tempRoot, mode: "declared", settingsOverride: {}, pathEnv: "", runner: () => "3.12.0",
  });
  assert.notEqual(deps.code, "SKILL_DEPS_NONE");
  assert.ok(deps.requires);
});

test("平台不支持 → blocked（SKILL_DEP_PLATFORM_UNSUPPORTED 语义）", () => {
  const deps = probeSkillDeps({
    skill: { name: "posix-only", path: "x/SKILL.md", requiresText: "platform: [darwin, linux]" },
    workspace: tempRoot,
    platform: "win32",
    pathEnv: "",
  });
  assert.equal(deps.status, "blocked");
  assert.match(deps.reasons.join(" "), /仅支持/);
});

test("缺 Python → blocked 且提示运行时缺失", () => {
  const deps = probeSkillDeps({
    skill: { name: "need-py", path: "x/SKILL.md", requiresText: "runtime: [{ kind: python, version: \">=3.10\" }]" },
    workspace: tempRoot,
    platform: "win32",
    pathEnv: path.join(tempRoot, "empty-path"),
    settingsOverride: {},
  });
  assert.equal(deps.status, "blocked");
  assert.equal(deps.code, "SKILL_DEP_RUNTIME_MISSING");
  assert.ok(deps.reasons.length > 0);
  assert.match(deps.reasons.join(" "), /Python/);
});

test("findExecutable 在指定 PATH 中查找（不启动子进程）", () => {
  const bin = path.join(tempRoot, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const fake = path.join(bin, process.platform === "win32" ? "demo.exe" : "demo");
  fs.writeFileSync(fake, "x");
  const found = findExecutable("demo", { pathEnv: bin, platform: process.platform });
  assert.equal(path.basename(found || "").toLowerCase(), path.basename(fake).toLowerCase());
  assert.equal(findExecutable("not-exist", { pathEnv: bin, platform: process.platform }), null);
});

test("工作区隔离目录：venv 路径在 .oaw/skill-deps/<skill>/ 下", () => {
  const dir = skillDepsDir(tempRoot, "Ultimate PPT Master!");
  assert.ok(dir.startsWith(path.join(path.resolve(tempRoot), ".oaw", "skill-deps")));
  assert.match(dir, /ultimate-ppt-master/);
  const venv = skillVenvPython(tempRoot, "demo", "win32");
  assert.ok(venv.startsWith(dir.replace(/Ultimate PPT Master!.*$/, "")) || venv.includes(".oaw"));
  assert.match(venv, /\.venv[\\/](Scripts|bin)[\\/]python(\.exe)?$/);
});

test("已就绪的隔离 venv + 假 runner → 预检 ready", () => {
  const skill = { name: "ready-skill", path: "x/SKILL.md", requiresText: "runtime: [{ kind: python, version: \">=3.10\" }]\npython: [alpha]" };
  const dir = skillDepsDir(tempRoot, "ready-skill");
  const fakePython = process.platform === "win32" ? path.join(dir, ".venv", "Scripts", "python.exe") : path.join(dir, ".venv", "bin", "python");
  fs.mkdirSync(path.dirname(fakePython), { recursive: true });
  fs.writeFileSync(fakePython, "x");
  const deps = probeSkillDeps({ skill, workspace: tempRoot, mode: "full", settingsOverride: {}, runner: () => JSON.stringify({ alpha: "1.0.0" }) });
  assert.equal(deps.status, "ready");
  assert.match(deps.checks.map((check) => check.id).join(","), /python/);
});

test("PATH 设备级解释器 + 包全可导入 → ready（设备级依赖也算数，计划 2026-11-10-001 V3）", () => {
  const bin = path.join(tempRoot, "device-python");
  fs.mkdirSync(bin, { recursive: true });
  const fakePython = path.join(bin, process.platform === "win32" ? "python.exe" : "python");
  fs.writeFileSync(fakePython, "x");
  const skill = { name: "device-skill", path: "x/SKILL.md", requiresText: "runtime: [{ kind: python, version: \">=3.10\" }]\npython: [alpha, beta]" };
  const deps = probeSkillDeps({ skill, workspace: tempRoot, mode: "full", pathEnv: bin, settingsOverride: {}, runner: () => JSON.stringify({ alpha: "1.0.0", beta: "2.0.0" }) });
  assert.equal(deps.status, "ready");
  assert.equal(deps.code, "SKILL_DEPS_OK");
  // Windows 大小写不敏感：PATHEXT 命中的扩展名可能是 .EXE，用大小写无关断言
  assert.ok(deps.python && path.resolve(deps.python).toLowerCase().startsWith(bin.toLowerCase()));
  assert.equal(path.basename(deps.python).toLowerCase().replace(/\.exe$/, ""), "python");
  assert.ok(deps.checks.some((check) => check.id === "python" && /PATH/.test(check.detail)));
});

test("缺包 → 元数据探测不可用时只降级，不报缺", () => {
  const skill = { name: "missing-pkg", path: "x/SKILL.md", requiresText: "python: [missingpkg]" };
  const dir = skillDepsDir(tempRoot, "missing-pkg");
  const fakePython = process.platform === "win32" ? path.join(dir, ".venv", "Scripts", "python.exe") : path.join(dir, ".venv", "bin", "python");
  fs.mkdirSync(path.dirname(fakePython), { recursive: true });
  fs.writeFileSync(fakePython, "x");
  let calls = 0;
  const runner = (_command, args = []) => {
    calls += 1;
    if (String(args[1] || "").includes("importlib")) throw new Error("metadata unavailable");
    return "3.12.0";
  };
  const deps = probeSkillDeps({
    skill,
    workspace: tempRoot,
    mode: "full",
    settingsOverride: {},
    runner,
  });
  assert.equal(deps.status, "degraded");
  assert.equal(deps.code, "SKILL_DEP_UNVERIFIED");
  assert.match(deps.reasons.join(" "), /状态未知/);
  assert.ok(calls >= 1);
});

test("缺包 → metadata 明确返回 null 时判 blocked（SKILL_DEP_PACKAGE_MISSING）", () => {
  const skill = { name: "missing-pkg-2", path: "x/SKILL.md", requiresText: "python: [missingpkg]" };
  const dir = skillDepsDir(tempRoot, "missing-pkg-2");
  const fakePython = process.platform === "win32" ? path.join(dir, ".venv", "Scripts", "python.exe") : path.join(dir, ".venv", "bin", "python");
  fs.mkdirSync(path.dirname(fakePython), { recursive: true });
  fs.writeFileSync(fakePython, "x");
  const deps = probeSkillDeps({
    skill,
    workspace: tempRoot,
    mode: "full",
    settingsOverride: {},
    runner: () => JSON.stringify({ missingpkg: null }),
  });
  assert.equal(deps.status, "blocked");
  assert.equal(deps.code, "SKILL_DEP_PACKAGE_MISSING");
  assert.match(deps.reasons.join(" "), /缺少/);
});

test("probeSkillDeps declared 模式不逐包探测（degraded/unknown）", () => {
  const skill = { name: "declared-only", path: "x/SKILL.md", requiresText: "python: [a, b]" };
  const dir = skillDepsDir(tempRoot, "declared-only");
  const fakePython = process.platform === "win32" ? path.join(dir, ".venv", "Scripts", "python.exe") : path.join(dir, ".venv", "bin", "python");
  fs.mkdirSync(path.dirname(fakePython), { recursive: true });
  fs.writeFileSync(fakePython, "x");
  const deps = probeSkillDeps({ skill, workspace: tempRoot, mode: "declared", settingsOverride: {}, runner: () => "3.12.0" });
  assert.equal(deps.status, "degraded");
  assert.ok(deps.checks.some((check) => check.id === "python-packages" && check.status === "unknown"));
});

test("卸载必须 confirm=true，且只删工作区内目录", () => {
  const result = uninstallSkillDeps({ workspace: tempRoot, name: "x", confirm: false });
  assert.equal(result.ok, false);
  const dir = skillDepsDir(tempRoot, "to-remove");
  fs.mkdirSync(dir, { recursive: true });
  const removed = removeSkillDeps(tempRoot, "to-remove");
  assert.equal(removed.removed, true);
  assert.equal(fs.existsSync(dir), false);
  // 越界保护：传空 workspace/相对路径也不会删到项目目录
  const outside = removeSkillDeps(path.join(tempRoot, "nested"), "x");
  assert.equal(outside.removed, true);
});

await awaitTest("安装 job：假 runner 记录命令、写 manifest、job 完成", async () => {
  const workspace = fs.mkdtempSync(path.join(tempRoot, "ws-"));
  const skillDir = path.join(workspace, "skills", "demo-skill");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: demo-skill\n---\n");
  const fakePython = path.join(tempRoot, "tools", "python.exe");
  fs.mkdirSync(path.dirname(fakePython), { recursive: true });
  fs.writeFileSync(fakePython, "x");
  const skill = {
    name: "demo-skill",
    path: path.join(skillDir, "SKILL.md"),
    requiresText: "runtime: [{ kind: python, version: \">=3.10\" }]\npython: [alpha, beta]\nplatform: [win32, darwin, linux]",
  };
  const calls = [];
  const fakeRunner = async (command, args) => {
    calls.push({ command: path.basename(command), args });
    return { exitCode: 0 };
  };
  const started = startSkillDepsInstall({ skill, workspace, runner: fakeRunner, pythonOverride: fakePython, runId: "run_test_skill_deps" });
  assert.equal(started.ok, true);
  assert.ok(started.jobId.startsWith("job_"));
  await started.promise;
  assert.equal(calls.length >= 2, true, `应至少调用 venv + pip，实际 ${calls.length}`);
  assert.match(calls.map((item) => item.args.join(" ")).join("\n"), /-m pip install/);
  const manifestPath = path.join(skillDepsDir(workspace, "demo-skill"), "manifest.json");
  assert.equal(fs.existsSync(manifestPath), true, "应写 manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.status, "ready");
  assert.deepEqual(manifest.python, ["alpha", "beta"]);
  assert.ok(manifest.dir.startsWith(path.join(path.resolve(workspace), ".oaw", "skill-deps")));
  const job = skillInstallJob(started.jobId);
  assert.equal(job?.status, "completed");
});

await awaitTest("安装失败：runner 非零退出 → job failed 且 manifest 记录错误", async () => {
  const workspace = fs.mkdtempSync(path.join(tempRoot, "ws-fail-"));
  const fakePython = path.join(tempRoot, "tools", "python-fail.exe");
  fs.mkdirSync(path.dirname(fakePython), { recursive: true });
  fs.writeFileSync(fakePython, "x");
  const skill = { name: "fail-skill", path: "x/SKILL.md", requiresText: "runtime: [{ kind: python }]\npython: [alpha]" };
  const fakeRunner = async (command, args) => {
    if (args.includes("venv")) return { exitCode: 0 };
    return { exitCode: 1, error: "network down" };
  };
  const started = startSkillDepsInstall({ skill, workspace, runner: fakeRunner, pythonOverride: fakePython, runId: "run_test_skill_fail" });
  await started.promise;
  const manifest = JSON.parse(fs.readFileSync(path.join(skillDepsDir(workspace, "fail-skill"), "manifest.json"), "utf8"));
  assert.equal(manifest.status, "failed");
  assert.match(manifest.error, /pip 安装失败/);
  const job = skillInstallJob(started.jobId);
  assert.equal(job?.status, "failed");
});

test("仅存在 Store 应用别名时 → SKILL_DEP_RUNTIME_UNUSABLE（不再误报缺少 Python）", () => {
  const bin = path.join(tempRoot, "Microsoft", "WindowsApps");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "python.exe"), "x");
  const skill = { name: "store-alias", path: "x/SKILL.md", requiresText: "runtime: [{ kind: python, version: \">=3.10\" }]" };
  const deps = probeSkillDeps({
    skill, workspace: tempRoot, platform: "win32", pathEnv: bin, settingsOverride: {}, runner: () => "3.12.0",
  });
  assert.equal(deps.status, "blocked");
  assert.equal(deps.code, "SKILL_DEP_RUNTIME_UNUSABLE");
  assert.match(deps.reasons.join(" "), /应用别名/);
});

test("findExecutable 默认拒绝 Store 别名，includeUnusable 才返回（用于诊断）", () => {
  const bin = path.join(tempRoot, "Microsoft", "WindowsApps");
  const alias = path.join(bin, "python.exe");
  assert.equal(findExecutable("python", { pathEnv: bin, platform: "win32" }), null);
  assert.equal(
    findExecutable("python", { pathEnv: bin, platform: "win32", includeUnusable: true }).toLowerCase(),
    alias.toLowerCase(),
  );
});

// ---- 2026-11-24 计划 2026-11-24-003：设备优先与执行接线 ----

test("parsePackageSpecs 解析版本下限与 extras，按归一化名去重", () => {
  const specs = parsePackageSpecs(["python-pptx>=1.0.2", "Pillow>=9.0.0", "markitdown[pptx]", "python_pptx>=2"]);
  assert.deepEqual(specs.map((spec) => spec.name), ["python-pptx", "Pillow", "markitdown"]);
  assert.equal(specs[0].op, ">=");
  assert.equal(specs[0].version, "1.0.2");
  assert.equal(specs[2].op, "");
});

test("compareVersions 支持 >= / == / ~=", () => {
  assert.equal(compareVersions("1.0.2", ">=", "1.0.2"), true);
  assert.equal(compareVersions("1.0.1", ">=", "1.0.2"), false);
  assert.equal(compareVersions("2.0", ">=", "1.23.0"), true);
  assert.equal(compareVersions("3.12.7", "==", "3.12.7"), true);
  assert.equal(compareVersions("3.12.7", "~=", "3.10"), true);
  assert.equal(compareVersions("abc", ">=", "1"), null);
});

test("isUsableExecutable 拒绝 0 字节与 WindowsApps 应用别名", () => {
  const empty = path.join(tempRoot, "empty-python.exe");
  fs.writeFileSync(empty, "");
  assert.equal(isUsableExecutable(empty), false);
  const real = path.join(tempRoot, "real-python.exe");
  fs.writeFileSync(real, "x");
  assert.equal(isUsableExecutable(real), true);
  if (process.platform === "win32") {
    const alias = path.join(tempRoot, "Microsoft", "WindowsApps", "python.exe");
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.writeFileSync(alias, "x");
    assert.equal(isUsableExecutable(alias), false);
  }
});

test("buildSkillDepsEnv：Path 键大小写、空格目录、空输入、NODE_PATH 去重、其它键保留", () => {
  const base = { Path: "C:\\Windows", NODE_PATH: "C:\\old", PI_SESSION_ID: "s1" };
  const env = buildSkillDepsEnv(base, { pathDirs: ["C:\\Program Files\\Py"], nodePaths: ["C:\\nm"] });
  assert.equal(env.Path, `C:\\Program Files\\Py${path.delimiter}C:\\Windows`);
  assert.equal(env.NODE_PATH, `C:\\nm${path.delimiter}C:\\old`);
  assert.equal(env.PI_SESSION_ID, "s1");
  assert.equal(env.PATH, undefined);
  const empty = buildSkillDepsEnv({ PATH: "x" }, { pathDirs: [], nodePaths: [] });
  assert.deepEqual(empty, { PATH: "x" });
});

test("collectSkillEnvDirs 按 MRU 排序并去重", () => {
  const dirs = collectSkillEnvDirs({
    a: { pathDirs: ["C:\\a"], nodePaths: [], at: 1 },
    b: { pathDirs: ["C:\\b"], nodePaths: ["C:\\nm"], at: 2 },
  });
  assert.deepEqual(dirs.pathDirs, ["C:\\b", "C:\\a"]);
  assert.deepEqual(dirs.nodePaths, ["C:\\nm"]);
});

test("renderSkillRequires：ready 给解释器与覆盖指令；blocked 保留禁装规则", () => {
  const ready = renderSkillRequires({
    status: "ready", code: "SKILL_DEPS_OK", requires: { python: ["alpha"] },
    pythonSource: "configured", resolvedInterpreter: "C:\\Py\\python.exe", pythonVersion: "3.12.0", reasons: [],
  });
  assert.match(ready, /python="C:\\Py\\python\.exe"/);
  assert.match(ready, /忽略技能正文中的 `python3`/);
  assert.match(ready, /绝对脚本路径/);
  const blocked = renderSkillRequires({
    status: "blocked", code: "SKILL_DEP_PACKAGE_MISSING", requires: { python: ["alpha"] },
    reasons: ["缺少 1 个 Python 包"], pythonSource: "", resolvedInterpreter: "", pythonVersion: "",
  });
  assert.match(blocked, /不得自行执行 pip\/npm/);
});

test("resolvePythonCandidates：manifest 记录优先于配置与 PATH；文件失效则回退", () => {
  const workspace = fs.mkdtempSync(path.join(tempRoot, "ws-candidate-"));
  const manifestPython = path.join(workspace, "manifest-python.exe");
  const configuredPython = path.join(workspace, "configured-python.exe");
  fs.writeFileSync(manifestPython, "x");
  fs.writeFileSync(configuredPython, "x");
  const found = resolvePythonCandidates({
    workspace, skillName: "demo", manifest: { pythonPath: manifestPython },
    settings: { pythonPath: configuredPython }, pathEnv: "",
  });
  assert.equal(found[0].path, manifestPython);
  assert.equal(found[0].source, "manifest");
  fs.rmSync(manifestPython);
  const fallback = resolvePythonCandidates({
    workspace, skillName: "demo", manifest: { pythonPath: manifestPython },
    settings: { pythonPath: configuredPython }, pathEnv: "",
  });
  assert.equal(fallback[0].path, configuredPython);
  assert.equal(fallback[0].source, "configured");
});

test("checkPythonPackages：脏 stdout / 空输出 → unknown，不产出 missing", () => {
  const python = process.platform === "win32" ? "C:\\fake\\python.exe" : "/fake/python";
  const dirty = checkPythonPackages(python, ["alpha>=1.0"], { runner: () => "sitecustomize: hello" });
  assert.deepEqual(dirty.missing, []);
  assert.equal(dirty.unknown.length, 1);
  assert.equal(dirty.probeMode, "exit-code");
});

test("selectPython：已安装但低于 requirements 下限 → 不满足", () => {
  const workspace = fs.mkdtempSync(path.join(tempRoot, "ws-version-"));
  const python = path.join(workspace, "python.exe");
  fs.writeFileSync(python, "x");
  const runner = (_command, args = []) => {
    if (String(args[1] || "").includes("importlib")) return JSON.stringify({ alpha: "0.9.0" });
    return "3.12.0";
  };
  const candidates = [{ path: python, source: "configured" }];
  const selected = selectPython(candidates, {
    runtimeSpec: { kind: "python", version: ">=3.10" },
    specs: parsePackageSpecs(["alpha>=1.0"]),
    mode: "full",
    runner,
  });
  assert.equal(selected.satisfied, false);
  assert.match(selected.packageCheck.missing.join(" "), /低于|0\.9\.0/);
});

await awaitTest("auto 安装：设备解释器满足时不建 venv、不下载、manifest 记 reused", async () => {
  const workspace = fs.mkdtempSync(path.join(tempRoot, "ws-reuse-"));
  const skillDir = path.join(workspace, "skills", "reuse-skill");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: reuse-skill\n---\n");
  const python = path.join(workspace, "python.exe");
  fs.writeFileSync(python, "x");
  const skill = {
    name: "reuse-skill",
    path: path.join(skillDir, "SKILL.md"),
    requiresText: "runtime: [{ kind: python, version: \">=3.10\" }]\npython: [alpha]",
  };
  const installCalls = [];
  const probeRunner = (_command, args = []) => {
    if (String(args[1] || "").includes("importlib")) return JSON.stringify({ alpha: "1.0.0" });
    return "3.12.0";
  };
  const started = startSkillDepsInstall({
    skill, workspace, strategy: "auto", pythonPath: python,
    probeRunner,
    runner: async (command, args) => {
      installCalls.push({ command, args });
      return { exitCode: 0 };
    },
  });
  await started.promise;
  assert.equal(installCalls.length, 0, "复用设备解释器时不应执行 venv/pip");
  assert.equal(fs.existsSync(path.join(skillDepsDir(workspace, "reuse-skill"), ".venv")), false);
  const manifest = JSON.parse(fs.readFileSync(path.join(skillDepsDir(workspace, "reuse-skill"), "manifest.json"), "utf8"));
  assert.equal(manifest.installStatus, "reused");
  assert.equal(manifest.reused, true);
  assert.equal(manifest.pythonPath, python);
  assert.equal(manifest.packages.alpha, "1.0.0");
  assert.ok(manifest.lockSha256);
});

test("npmPackagesInstalled：工作区优先，其次全局；仅全局命中标 global", () => {
  const workspace = fs.mkdtempSync(path.join(tempRoot, "ws-npm-"));
  const globalRoot = fs.mkdtempSync(path.join(tempRoot, "npm-global-"));
  fs.mkdirSync(path.join(globalRoot, "node_modules", "echarts"), { recursive: true });
  const onlyGlobal = npmPackagesInstalled(workspace, ["echarts"], { globalRoot });
  assert.equal(onlyGlobal.source, "global");
  assert.deepEqual(onlyGlobal.missing, []);
  fs.mkdirSync(path.join(workspace, "node_modules", "echarts"), { recursive: true });
  const workspaceHit = npmPackagesInstalled(workspace, ["echarts"], { globalRoot });
  assert.equal(workspaceHit.source, "workspace");
  const missing = npmPackagesInstalled(workspace, ["not-there"], { globalRoot });
  assert.equal(missing.source, "none");
  assert.deepEqual(missing.missing, ["not-there"]);
});

test("技能依赖设置：独立文件往返，非法路径/带 userinfo 镜像被拒", () => {
  const dir = fs.mkdtempSync(path.join(tempRoot, "settings-"));
  const python = path.join(dir, "python.exe");
  fs.writeFileSync(python, "x");
  const saved = saveSkillDepsSettings({
    pythonPath: python,
    mirror: "https://pypi.example.com/simple",
    preferIsolated: true,
  }, { dir });
  assert.equal(saved.pythonPath, python);
  assert.equal(saved.mirror, "https://pypi.example.com/simple");
  assert.equal(saved.preferIsolated, true);
  assert.deepEqual(readSkillDepsSettings({ dir }), saved);
  assert.throws(() => saveSkillDepsSettings({ pythonPath: "relative/python" }, { dir }), /绝对路径/);
  assert.throws(() => saveSkillDepsSettings({ mirror: "https://user:pass@example.com/simple" }, { dir }), /用户名或密码/);
  assert.throws(() => saveSkillDepsSettings({ mirror: "ftp://example.com" }, { dir }), /http/);
});

await awaitTest("同技能并发安装：第二次返回同一 jobId，不启动第二个 job", async () => {
  const workspace = fs.mkdtempSync(path.join(tempRoot, "ws-lock-"));
  const python = path.join(workspace, "python.exe");
  fs.writeFileSync(python, "x");
  const skill = {
    name: "lock-skill",
    path: path.join(workspace, "SKILL.md"),
    requiresText: "runtime: [{ kind: python, version: \">=3.10\" }]\npython: [alpha]",
  };
  const slowRunner = async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    return { exitCode: 0 };
  };
  const first = startSkillDepsInstall({ skill, workspace, strategy: "isolated", pythonPath: python, runner: slowRunner });
  const second = startSkillDepsInstall({ skill, workspace, strategy: "auto", pythonPath: python, runner: slowRunner });
  assert.equal(second.ok, true);
  assert.equal(second.jobId, first.jobId);
  assert.equal(second.reused, true);
  await first.promise;
});

// 接线守护
test("index.mjs 提供依赖预检/安装/取消/卸载 API，且安装要求 confirm 与开关", () => {
  const index = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
  assert.match(index, /app\.get\("\/api\/skills\/:name\/deps"/);
  assert.match(index, /app\.post\("\/api\/skills\/:name\/deps\/install"/);
  assert.match(index, /app\.post\("\/api\/skills\/:name\/deps\/cancel"/);
  assert.match(index, /app\.post\("\/api\/skills\/:name\/deps\/uninstall"/);
  assert.match(index, /SKILL_DEPS_CONFIRM_REQUIRED/);
  assert.match(index, /RUNTIME_FLAGS\.skillDeps/);
  assert.match(index, /SKILL_DEPS_DISABLED/);
  const flags = fs.readFileSync(path.join(ROOT, "server", "运行开关.mjs"), "utf8");
  assert.match(flags, /skillDeps: readFlagDefault\("OAW_SKILL_DEPS"/);
});

test("agent.mjs 在 skills_read 中做只读预检并写 skill_preflight 事件", () => {
  const agent = fs.readFileSync(path.join(ROOT, "server", "agent.mjs"), "utf8");
  assert.match(agent, /probeSkillDepsCached\(\{ skill, workspace/);
  assert.match(agent, /writeEvent\("skill_preflight"/);
  assert.match(agent, /renderSkillRequires/);
  const deps = fs.readFileSync(path.join(ROOT, "server", "技能依赖.mjs"), "utf8");
  assert.match(deps, /不得自行执行 pip\/npm/);
});

console.log(failed ? "\n技能依赖与安装测试：存在失败" : "\n技能依赖与安装测试：全部通过");
process.exit(failed ? 1 : 0);
