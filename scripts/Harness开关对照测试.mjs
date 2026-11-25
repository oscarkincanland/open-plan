#!/usr/bin/env node
/**
 * Harness 开关对照测试
 * 覆盖：开关齐备 / 类型正确 / 快照下发 / 默认关闭（无环境变量时）
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { RUNTIME_FLAGS, RUNTIME_FLAGS_FILE, runtimeFlagsSnapshot } from "../server/运行开关.mjs";

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (error) { failed = 1; console.error(`  ✗ ${name}: ${error.message}`); }
}

const booleanFlags = [
  "harnessAlign", "toolMetadata", "permissionAudit", "permissionAuditAllow", "toolResultArtifact",
  "usageLedger", "memoryRecall", "memoryExtract", "contextSections", "skillInjection",
  "hookEvents", "subagentProfile", "toolErrorEnvelope", "configSource",
  "workflowJournal", "pluginManifest", "planPersistence", "observabilityExport",
];

test("所有 H 线布尔开关存在且为布尔值", () => {
  for (const key of booleanFlags) {
    assert.equal(typeof RUNTIME_FLAGS[key], "boolean", `${key} 不是布尔值`);
  }
});

test("数值开关有效", () => {
  assert.ok(RUNTIME_FLAGS.toolResultMaxBytes >= 1024);
  assert.ok(RUNTIME_FLAGS.memoryRecallMaxBytes >= 1024);
  assert.ok(RUNTIME_FLAGS.skillInjectionMaxBytes >= 1024);
  assert.ok(RUNTIME_FLAGS.hookTimeoutMs >= 100);
});

test("快照包含全部 H 线开关", () => {
  const snapshot = runtimeFlagsSnapshot();
  for (const key of booleanFlags) assert.equal(typeof snapshot[key], "boolean", `快照缺少 ${key}`);
});

// ADR 0043（2026-11-19）：新功能开关默认打开；显式 env/配置文件可关闭。
// 这里只在「无 env、无持久化配置」的干净环境断言出厂默认值，避免误伤本机用户配置。
test("未显式配置时 H 线单开关按 ADR 0043 默认打开", () => {
  if (String(process.env.OAW_HARNESS_ALIGN || "").trim()) return;
  if (fs.existsSync(RUNTIME_FLAGS_FILE)) return;
  for (const key of booleanFlags.filter((item) => item !== "harnessAlign")) {
    assert.equal(RUNTIME_FLAGS[key], true, `${key} 出厂默认应为 true（ADR 0043）`);
  }
});

process.exitCode = failed ? 1 : 0;
