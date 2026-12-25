#!/usr/bin/env node
/**
 * 测试结果解析测试（批次 2 / B1）。
 *
 * 守护三件事：
 *   1) 全绿输出与含失败输出都能给出正确数字；
 *   2) 各匹配形态（中英合并 / 英文分列 / fail 0 / 只有通过数）都能命中；
 *   3) 解析不到时返回 null —— 不猜、不编造（这是本功能的信任底线）。
 *
 * 用法：node scripts/测试结果解析测试.mjs
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { parseTestResult, testResultBadge } = await import(
  pathToFileURL(path.join(ROOT, "client", "src", "会话流", "测试结果解析.js")).href
);

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed = 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}

console.log("\n▶ 全绿输出");

test("中文「通过 35 项，失败 0 项」", () => {
  assert.deepEqual(parseTestResult("通过 35 项，失败 0 项"), { passed: 35, failed: 0 });
});
test("英文「Tests: 35 passed, 0 failed」", () => {
  assert.deepEqual(parseTestResult("Tests: 35 passed, 0 failed"), { passed: 35, failed: 0 });
});
test("简写「35 passed / fail 0」", () => {
  assert.deepEqual(parseTestResult("35 passed\nfail 0"), { passed: 35, failed: 0 });
});
test("全绿徽标为 ✓ 35 / ✗ 0，失败数为 0", () => {
  assert.deepEqual(testResultBadge({ passed: 35, failed: 0 }), { text: "✓ 35 / ✗ 0", failed: 0 });
});

console.log("\n▶ 含失败输出");

test("中文「通过 30 项，失败 5 项」", () => {
  assert.deepEqual(parseTestResult("通过 30 项，失败 5 项"), { passed: 30, failed: 5 });
});
test("英文「30 passed, 5 failed」", () => {
  assert.deepEqual(parseTestResult("30 passed, 5 failed"), { passed: 30, failed: 5 });
});
test("只有失败数「failures 3」", () => {
  assert.deepEqual(parseTestResult("failures 3"), { passed: null, failed: 3 });
});
test("含失败徽标为 ✓ 30 / ✗ 5，失败数 5（前端据此标红）", () => {
  assert.deepEqual(testResultBadge({ passed: 30, failed: 5 }), { text: "✓ 30 / ✗ 5", failed: 5 });
});

console.log("\n▶ 缺一侧数字");

test("只有通过数：passed 有值，failed 留空（不补 0）", () => {
  assert.deepEqual(parseTestResult("通过 12 项"), { passed: 12, failed: null });
  assert.deepEqual(testResultBadge({ passed: 12, failed: null }), { text: "✓ 12", failed: 0 });
});
test("0 passed 且无失败计数：不当作全绿，返回 null", () => {
  assert.equal(parseTestResult("0 passed"), null);
});

console.log("\n▶ 解析不到时不编造");

test("普通命令输出返回 null", () => {
  assert.equal(parseTestResult("$ npm run build\nbuilt in 3.2s"), null);
});
test("空输入与空白返回 null", () => {
  assert.equal(parseTestResult(""), null);
  assert.equal(parseTestResult("   \n  "), null);
  assert.equal(parseTestResult(null), null);
});
test("徽标函数对 null 返回 null", () => {
  assert.equal(testResultBadge(null), null);
  assert.equal(testResultBadge({ passed: null, failed: null }), null);
});
test("大文件不会拖垮解析（截断后仍能命中）", () => {
  const big = `${"x".repeat(50_000)}\n通过 7 项，失败 1 项`;
  assert.deepEqual(parseTestResult(big), { passed: 7, failed: 1 });
});

console.log(failed ? "\n测试结果解析测试：存在失败" : "\n测试结果解析测试：全部通过");
process.exitCode = failed ? 1 : 0;
