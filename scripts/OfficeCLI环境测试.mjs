#!/usr/bin/env node
/**
 * OfficeCLI 运行环境测试（P0）：
 * - staging 决策（项目内 exe → stage；项目外 → use；显式 env 优先）
 * - 专用临时目录/本地数据根
 * - Temp/工作区/工作区外错误分流
 * - 错误码表匹配
 * 不启动真实 OfficeCLI；用 tiny fake exe 验证 staging，不需要 33MB 二进制。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  planOfficecliRuntime,
  officecliRuntime,
  officecliRuntimeDir,
  officecliTempDir,
  __resetOfficecliRuntime,
} from "../server/平台/外部二进制.mjs";
import { PROJECT_DIR, localDataDir } from "../server/平台/宿主信息.mjs";
import { normalizeOfficeFailure, workspaceWriteHttpStatus } from "../server/文件权限错误.mjs";
import { lookupErrorCode } from "../server/错误码表.mjs";
import { isOfficeEnvironmentFailure } from "../server/office规范/officecli检查.mjs";
import { checkOfficecli } from "../server/office.mjs";

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
};

const prev = {
  runtimeDir: process.env.OAW_OFFICECLI_RUNTIME_DIR,
  tempDir: process.env.OAW_OFFICECLI_TEMP_DIR,
  bin: process.env.OFFICECLI_BIN,
  localData: process.env.OAW_LOCAL_DATA_DIR,
};

try {
  console.log("\n▶ staging 决策");
  const outside = path.join(os.tmpdir(), "officecli-fake.exe");
  test("项目外 exe → use", () => {
    const plan = planOfficecliRuntime({ source: outside, projectDir: PROJECT_DIR });
    assert.equal(plan.action, "use");
    assert.equal(plan.executable, path.resolve(outside));
  });
  test("项目内 exe → stage", () => {
    const plan = planOfficecliRuntime({ source: path.join(PROJECT_DIR, "bin", "officecli.exe"), projectDir: PROJECT_DIR });
    assert.equal(plan.action, "stage");
    assert.ok(plan.sourcePath.endsWith("officecli.exe"));
  });
  test("显式 OFFICECLI_BIN 项目外 → env/use", () => {
    const plan = planOfficecliRuntime({ source: path.join(PROJECT_DIR, "bin", "officecli.exe"), explicit: outside, projectDir: PROJECT_DIR });
    assert.equal(plan.action, "use");
    assert.equal(plan.source, "env");
  });

  console.log("\n▶ 本地数据根与 staging");
  const fakeProjectDir = fs.mkdtempSync(path.join(PROJECT_DIR, ".tmp-officecli-env-"));
  const fakeSource = path.join(fakeProjectDir, "officecli-fake.exe");
  fs.writeFileSync(fakeSource, "fake-exe");
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-cli-runtime-"));
  process.env.OAW_OFFICECLI_RUNTIME_DIR = runtimeDir;
  process.env.OFFICECLI_BIN = fakeSource;
  __resetOfficecliRuntime();
  test("tiny fake exe 被 stage 到运行时目录", () => {
    const runtime = officecliRuntime();
    assert.equal(runtime.source, "staged");
    assert.ok(runtime.executable.startsWith(runtimeDir), runtime.executable);
    assert.ok(fs.existsSync(runtime.executable));
    assert.ok(runtime.tempDir.startsWith(runtimeDir), runtime.tempDir);
    assert.equal(runtime.env.TEMP, runtime.tempDir);
    assert.equal(runtime.env.TMP, runtime.tempDir);
  });
  test("runtimeDir/tempDir 可由 env 覆盖", () => {
    assert.equal(officecliRuntimeDir(), path.resolve(runtimeDir));
    assert.ok(officecliTempDir().startsWith(runtimeDir));
  });

  const localOverride = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-local-data-"));
  process.env.OAW_LOCAL_DATA_DIR = localOverride;
  test("OAW_LOCAL_DATA_DIR 覆盖 localDataDir", () => {
    assert.equal(localDataDir(), path.resolve(localOverride));
  });

  console.log("\n▶ 错误分流");
  const denied = (target) => new Error(`Office CLI 执行失败：Access to the path '${target}' is denied.`);
  test("系统 Temp 路径 → OFFICE_TEMP_DENIED", () => {
    const error = normalizeOfficeFailure(denied(path.join(os.tmpdir(), "tmpabc.tmp")), ["query"]);
    assert.equal(error.code, "OFFICE_TEMP_DENIED");
    assert.equal(workspaceWriteHttpStatus(error), 503);
  });
  test("officecli-temp 路径 → OFFICE_TEMP_DENIED", () => {
    const target = path.join(os.homedir(), "open-plan", "runtime", "officecli-temp", "tmpabc.tmp");
    const error = normalizeOfficeFailure(denied(target), ["validate"]);
    assert.equal(error.code, "OFFICE_TEMP_DENIED");
  });
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-workspace-"));
  test("工作区内路径 → WORKSPACE_PERMISSION_DENIED", () => {
    const error = normalizeOfficeFailure(denied(path.join(workspace, "报告.docx")), ["set"], null, { workspace });
    assert.equal(error.code, "WORKSPACE_PERMISSION_DENIED");
    assert.equal(workspaceWriteHttpStatus(error), 403);
  });
  test("工作区外路径 → OFFICE_EXTERNAL_PATH_DENIED", () => {
    const target = path.join(os.homedir(), "outside-workspace", "报告.docx");
    const error = normalizeOfficeFailure(denied(target), ["set"], null, { workspace });
    assert.equal(error.code, "OFFICE_EXTERNAL_PATH_DENIED");
    assert.equal(workspaceWriteHttpStatus(error), 403);
  });
  test("旧三参签名保持 WORKSPACE_PERMISSION_DENIED（兼容阶段六）", () => {
    const error = normalizeOfficeFailure(denied("E:\\项目\\报告.docx"), ["set"]);
    assert.equal(error.code, "WORKSPACE_PERMISSION_DENIED");
  });

  console.log("\n▶ 错误码表");
  test("Temp 与 officecli-temp 都命中 OFFICE_TEMP_DENIED", () => {
    assert.equal(lookupErrorCode("Access to the path 'C:\\x\\Temp\\tmp1.tmp' is denied.").code, "OFFICE_TEMP_DENIED");
    assert.equal(lookupErrorCode("Access to the path 'D:\\x\\officecli-temp\\tmp2.tmp' is denied.").code, "OFFICE_TEMP_DENIED");
  });
  test("工作区外提示命中 OFFICE_EXTERNAL_PATH_DENIED", () => {
    assert.equal(lookupErrorCode("[OFFICE_EXTERNAL_PATH_DENIED] 目标在工作区外").code, "OFFICE_EXTERNAL_PATH_DENIED");
  });
  test("isOfficeEnvironmentFailure 识别 Temp/officecli-temp，不误伤普通错误", () => {
    assert.equal(isOfficeEnvironmentFailure({ stderr: "Access to the path 'C:\\x\\Temp\\a.tmp' is denied" }), true);
    assert.equal(isOfficeEnvironmentFailure({ stderr: "Access to the path 'D:\\x\\officecli-temp\\a.tmp' is denied" }), true);
    assert.equal(isOfficeEnvironmentFailure({ stderr: "file not found" }), false);
  });

  // 恢复真实 runtime 再做 checkOfficecli 功能探测（fake exe 不能跑 --version）
  for (const [key, value] of Object.entries({
    OAW_OFFICECLI_RUNTIME_DIR: prev.runtimeDir,
    OAW_OFFICECLI_TEMP_DIR: prev.tempDir,
    OFFICECLI_BIN: prev.bin,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  __resetOfficecliRuntime();
  try {
    const probe = await checkOfficecli(8000, null, {
      probeEnvironment: async () => ({ environment: false, message: "fake temp denied" }),
    });
    assert.equal(probe.available, true);
    assert.equal(probe.environment, false);
    assert.match(probe.message, /临时目录不可写/);
    console.log("  ✓ checkOfficecli 注入 environment=false 时文案与字段正确");
  } catch (error) {
    failed = 1;
    console.error(`  ✗ checkOfficecli 注入 environment=false: ${error.message}`);
  }

  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(localOverride, { recursive: true, force: true });
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.rmSync(fakeProjectDir, { recursive: true, force: true });
} finally {
  for (const [key, value] of Object.entries({
    OAW_OFFICECLI_RUNTIME_DIR: prev.runtimeDir,
    OAW_OFFICECLI_TEMP_DIR: prev.tempDir,
    OFFICECLI_BIN: prev.bin,
    OAW_LOCAL_DATA_DIR: prev.localData,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  __resetOfficecliRuntime();
}

if (failed) {
  console.error("\nOfficeCLI 环境测试：存在失败");
  process.exit(1);
}
console.log("\nOfficeCLI 环境测试：全部通过");
