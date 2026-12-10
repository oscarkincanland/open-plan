#!/usr/bin/env node
/**
 * 模型常用参数抽屉（P0，2026-11-29）：
 * 1. normalizeModelParams 只归一化 9 个常用字段，未编辑字段从旧条目保留；
 * 2. thinkingLevelMap 语义：缺省 = 供应商默认，空对象 = 默认，null = 清空该键（不得落盘）；
 * 3. input 为事实源，vision 只作兼容别名；
 * 4. 非法值与原型污染被拒绝；
 * 5. 前端模型页保留新字段并接入抽屉（源码契约）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeModelParams,
  mergeModelParamsList,
  publicModelParams,
  THINKING_LEVELS,
} from "../server/模型参数.mjs";
import { getPiConfigPaths, migrateModelsConfigNullThinkingLevelMap } from "../server/Pi配置管理.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), "utf8");

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name}: ${error.message}`);
  }
}

console.log("▶ normalizeModelParams");

check("9 个常用字段可归一化", () => {
  const model = normalizeModelParams(null, {
    id: "deepseek-chat",
    name: "DeepSeek Chat",
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: true,
    thinkingLevelMap: { low: "LOW", high: "HIGH" },
    vision: true,
    temperature: 0.7,
    top_p: 0.9,
    enabled: false,
  });
  assert.equal(model.id, "deepseek-chat");
  assert.equal(model.name, "DeepSeek Chat");
  assert.equal(model.contextWindow, 128000);
  assert.equal(model.maxTokens, 8192);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.thinkingLevelMap, { low: "LOW", high: "HIGH" });
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.enabled, false);
  assert.equal(model.samplingParams.temperature, 0.7);
  assert.equal(model.samplingParams.top_p, 0.9);
  assert.equal("vision" in model, false, "input 是事实源，不应写回 vision");
});

check("旧条目的 cost / headers / compat / inputLimits / promptCache 原样保留", () => {
  const previous = {
    id: "m1",
    name: "M1",
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    headers: { "X-Test": "1" },
    compat: { supportsDeveloperRole: true },
    inputLimits: { maxImageBytes: 1024 },
    promptCache: { enabled: true },
    samplingParamsByThinkingLevel: { high: { temperature: 1 } },
    api: "anthropic-messages",
    baseUrl: "https://example.com/anthropic",
  };
  const model = normalizeModelParams(previous, { id: "m1", name: "M1 改名", temperature: 0.2 });
  assert.deepEqual(model.cost, previous.cost);
  assert.deepEqual(model.headers, previous.headers);
  assert.deepEqual(model.compat, previous.compat);
  assert.deepEqual(model.inputLimits, previous.inputLimits);
  assert.deepEqual(model.promptCache, previous.promptCache);
  assert.deepEqual(model.samplingParamsByThinkingLevel, previous.samplingParamsByThinkingLevel);
  assert.equal(model.api, "anthropic-messages");
  assert.equal(model.baseUrl, "https://example.com/anthropic");
  assert.equal(model.name, "M1 改名");
  assert.equal(model.samplingParams.temperature, 0.2);
});

check("thinkingLevelMap：缺省保留旧值；空对象=默认；null=删除该键（审计 SUB-P0-4）", () => {
  const withMap = normalizeModelParams({ id: "m", thinkingLevelMap: { high: "H" } }, { id: "m" });
  assert.deepEqual(withMap.thinkingLevelMap, { high: "H" });
  const empty = normalizeModelParams({ id: "m" }, { id: "m", thinkingLevelMap: {} });
  assert.deepEqual(empty.thinkingLevelMap, {});
  // null 是“清空”信号：不能把 null 写进 models.json（Pi 会整份拒绝）。
  const none = normalizeModelParams({ id: "m", thinkingLevelMap: { high: "H" } }, { id: "m", thinkingLevelMap: null });
  assert.equal(Object.prototype.hasOwnProperty.call(none, "thinkingLevelMap"), false);
  const perLevelNull = normalizeModelParams(null, { id: "m", thinkingLevelMap: { max: null, [THINKING_LEVELS[1]]: "MIN" } });
  assert.deepEqual(perLevelNull.thinkingLevelMap, { max: null, minimal: "MIN" });
});

check("input 为单一事实源；旧 vision 派生 input", () => {
  const fromVision = normalizeModelParams({ id: "m", vision: true }, { id: "m" });
  assert.deepEqual(fromVision.input, ["text", "image"]);
  const fromInput = normalizeModelParams({ id: "m", vision: false, input: ["text", "image"] }, { id: "m", vision: false });
  assert.deepEqual(fromInput.input, ["text", "image"]);
});

check("采样参数支持清除（null）", () => {
  const model = normalizeModelParams({ id: "m", samplingParams: { temperature: 0.5, top_p: 0.8 } }, { id: "m", temperature: null });
  assert.equal("temperature" in model.samplingParams, false);
  assert.equal(model.samplingParams.top_p, 0.8);
});

check("非法值与原型污染被拒绝", () => {
  assert.throws(() => normalizeModelParams(null, { id: "m", contextWindow: -1 }), /上下文窗口/);
  assert.throws(() => normalizeModelParams(null, { id: "m", maxTokens: 10_000_001 }), /最大输出/);
  assert.throws(() => normalizeModelParams(null, { id: "m", temperature: 3 }), /温度/);
  assert.throws(() => normalizeModelParams(null, { id: "m", top_p: -0.1 }), /Top P/);
  assert.throws(() => normalizeModelParams(null, { id: "m", thinkingLevelMap: { ultra: "x" } }), /未知的思考档位/);
  const polluted = JSON.parse('{"id":"m","__proto__":{"polluted":true}}');
  assert.throws(() => normalizeModelParams(null, polluted), /非法键/);
});

check("按 id 合并：新模型不带旧字段，同 id 保留旧字段", () => {
  const merged = mergeModelParamsList(
    [{ id: "a", cost: { input: 1 }, headers: { h: "1" } }],
    [{ id: "a", name: "A2" }, { id: "b", name: "B" }],
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].cost, { input: 1 });
  assert.deepEqual(merged[0].headers, { h: "1" });
  assert.equal(merged[1].id, "b");
});

check("publicModelParams 同时回传 input 与派生 vision", () => {
  const view = publicModelParams({ id: "m", input: ["text", "image"], maxTokens: "4096", thinkingLevelMap: { high: "H" }, samplingParams: { temperature: 0.3 } });
  assert.equal(view.maxTokens, 4096);
  assert.deepEqual(view.input, ["text", "image"]);
  assert.equal(view.vision, true);
  assert.deepEqual(view.thinkingLevelMap, { high: "H" });
  assert.equal(view.samplingParams.temperature, 0.3);
});

console.log("▶ 前端与保存链路源码契约");
const page = read("client/src/components/模型设置页.jsx");
const drawer = read("client/src/components/模型参数抽屉.jsx");
const indexSource = read("server/index.mjs");
const css = read("client/src/styles.css");

check("模型页保留新字段并接入抽屉", () => {
  assert.match(page, /import 模型参数抽屉 from "\.\/模型参数抽屉\.jsx"/);
  assert.match(page, /\.\.\.model/);
  assert.match(page, /maxTokens: model\?\.maxTokens/);
  assert.match(page, /thinkingLevelMap/);
  assert.match(page, /samplingParams/);
  assert.match(page, /setParamIndex/);
  assert.match(page, />参数</);
  assert.match(drawer, /缺省 = 供应商默认（支持到 high）/);
  assert.match(drawer, /更多参数（cost、headers、compat 等）在 P1 开放/);
});

check("服务端保存以旧条目为基底合并", () => {
  assert.match(indexSource, /mergeModelParamsList\(previous\.models, input\.models\)/);
  assert.match(indexSource, /model\.api \|\| input\.api/);
  assert.match(indexSource, /publicModelParams\(merged\)/);
});

check("存量迁移：清理 thinkingLevelMap:null，且损坏文件不被覆盖", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-models-migrate-"));
  try {
    const paths = getPiConfigPaths(tmp);
    fs.mkdirSync(path.dirname(paths.modelsPath), { recursive: true });
    fs.writeFileSync(paths.modelsPath, JSON.stringify({
      providers: { p: { models: [{ id: "a", thinkingLevelMap: null }, { id: "b", thinkingLevelMap: { high: "H" } }] } },
    }));
    const result = migrateModelsConfigNullThinkingLevelMap({ dir: tmp });
    assert.equal(result.migrated, true);
    assert.equal(result.changed, 1);
    const after = JSON.parse(fs.readFileSync(paths.modelsPath, "utf8"));
    assert.equal(Object.prototype.hasOwnProperty.call(after.providers.p.models[0], "thinkingLevelMap"), false);
    assert.deepEqual(after.providers.p.models[1].thinkingLevelMap, { high: "H" });
    // 损坏文件：只报告，不覆盖原字节（避免把坏文件清成空对象）。
    fs.writeFileSync(paths.modelsPath, "{ broken");
    const bad = migrateModelsConfigNullThinkingLevelMap({ dir: tmp });
    assert.equal(bad.migrated, false);
    assert.equal(fs.readFileSync(paths.modelsPath, "utf8"), "{ broken");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

check("抽屉样式存在且走令牌", () => {
  assert.match(css, /\.model-param-drawer \{/);
  assert.match(css, /\.model-param-warning/);
  assert.match(css, /@media \(max-width: 768px\)|width: min\(540px/);
});

if (failed) {
  console.error(`\n模型参数测试：存在 ${failed} 项失败`);
  process.exit(1);
}
console.log("\n模型参数测试：全部通过");
