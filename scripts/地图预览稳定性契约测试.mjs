#!/usr/bin/env node
/**
 * 地图预览稳定性源码契约回归（方案 2026-12-08-002）
 *
 * 四条改动均为**源码级**断言：运行时重建行为与 idle 回调次数属 L3 手动验收，
 * 见 scripts/地图预览视口同步场景测试.mjs（test:map-viewport:live），
 * 不在本套件冒充。
 *
 * 独立成文件的原因：地图会话绑定测试与地图预览策略测试当前混有另一条
 * 并行工作的断言（unbound 只读预览），为避免一个提交表达两个意图而拆出。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let passed = 0;
const failures = [];
function test(label, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${label}`);
  } catch (error) {
    failures.push({ label, error });
    console.log(`  ✗ ${label} -> ${error.message}`);
  }
}

test("预览小地图不再按 updatedAt 重挂（改动 1）", () => {
  const mini = read("client/src/components/MiniMapPreview.jsx");
  const viewer = read("client/src/components/MapViewer.jsx");
  const app = read("client/src/App.jsx");
  assert.doesNotMatch(mini, /key=\{`\$\{project\}:\$\{view\?\.updatedAt/,
    "MapViewer 的 key 不得再含 view.updatedAt（每次 moveend 会整块重挂）");
  assert.match(mini, /key=\{`\$\{project\}:\$\{sessionId \|\| ""\}`\}/,
    "key 应为 project:sessionId（切项目/切会话才重建）");
  assert.match(mini, /applyView\?\.\(/, "MiniMapPreview 应通过 applyView 应用视口变化");
  assert.match(viewer, /applyView: \(next = \{\}\)/, "MapViewer 应暴露 applyView");
  assert.match(app, /sessionId=\{mapPreviewTab\.payload\?\.sessionId \|\| ""\}/,
    "App 应把预览会话 id 传给 MiniMapPreview");
});

test("视口判断复用纯函数、拦截非法值（改动 1 配套）", () => {
  const strategy = read("client/src/地图/预览策略.js");
  const mini = read("client/src/components/MiniMapPreview.jsx");
  assert.match(strategy, /export function shouldApplyPreviewView/, "应导出 shouldApplyPreviewView");
  assert.match(strategy, /Number\.isFinite/, "应拦截 NaN/Infinity，不让其进 jumpTo");
  assert.match(mini, /shouldApplyPreviewView\(/, "组件应复用该纯函数，不另写一套比较");
});

test("预览失败不拖垮整页（改动 2）", () => {
  const app = read("client/src/App.jsx");
  assert.match(app, /<ModuleBoundary label="地图预览">/, "画布槽的预览应包在 ModuleBoundary 内");
});

test("缺失瓦片走 404 兜底而非 Express 错误通道（改动 3）", () => {
  const server = read("server/index.mjs");
  assert.match(server, /fallthrough: true/, "静态挂载应 fallthrough，交给既有 404 JSON 兜底");
  assert.doesNotMatch(server, /fallthrough: false/, "不得再有 fallthrough: false（会打 stderr）");
});

test("applyStyle 的 idle 回调有去重令牌（改动 4）", () => {
  const viewer = read("client/src/components/MapViewer.jsx");
  assert.match(viewer, /applyStyleTokenRef/, "applyStyle 应有自增令牌");
  assert.match(viewer, /if \(isStale\(\)\) return;/, "idle/定时器回调应先判断令牌是否过期");
});

console.log(`\n地图预览稳定性契约：通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`);
if (failures.length) {
  for (const f of failures) console.error(`- ${f.label}: ${f.error.stack || f.error.message}`);
  process.exit(1);
}
