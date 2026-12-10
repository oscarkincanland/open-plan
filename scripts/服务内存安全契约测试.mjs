#!/usr/bin/env node
/**
 * 服务内存安全契约回归（方案 2026-12-08-003）
 *
 * 背景：服务曾长期占用 1.1GB+ 并被 Windows 以 0xC0000409（V8 fail-fast）杀掉。
 * 根因是三处「只有条目数上限、没有字节上限」的缓存，加上启动时全量解析
 * 1500+ 个 Run 文件。本套件用源码契约锁住这些约束，防止回退。
 *
 * 运行时内存水位属 L3 观测（见 /api/status 的 memory 字段），不在本套件冒充。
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

test("会话全文缓存必须有总字节上限", () => {
  const src = read("server/index.mjs");
  assert.match(src, /SESSION_TEXT_CACHE_BYTES_LIMIT\s*=\s*\d+\s*\*\s*1024\s*\*\s*1024/,
    "sessionTextCache 需要字节上限常量（单会话可达 8MB，仅条目数上限会到 GB 级）");
  assert.match(src, /sessionTextCacheBytes\s*>\s*SESSION_TEXT_CACHE_BYTES_LIMIT/,
    "淘汰循环必须同时比较字节数");
  assert.match(src, /function dropSessionText\(/, "删除必须走统一入口以同步扣减字节计数");
});

test("Run 缓存必须有总字节上限", () => {
  const src = read("server/runs.mjs");
  assert.match(src, /RUN_CACHE_BYTES_LIMIT\s*=\s*\d+\s*\*\s*1024\s*\*\s*1024/,
    "runCache 需要字节上限（单 Run 可达 2MB，500 条 ≈ 1GB）");
  assert.match(src, /runCacheBytes\s*>\s*RUN_CACHE_BYTES_LIMIT/, "淘汰循环必须同时比较字节数");
  assert.match(src, /function dropRunCache\(/, "删除必须走统一入口以同步扣减字节计数");
});

test("Run 恢复不得全量解析全部文件", () => {
  const src = read("server/runs.mjs");
  assert.match(src, /CANDIDATE_MAX_AGE_MS/, "恢复必须按 mtime 预筛，不能逐个 loadRun");
  assert.match(src, /元数据|status 位于 Run JSON 的头部|只读头部|headStatus/,
    "旧文件需用只读头部判断状态，不解析全文");
});

test("会话查找不得把全部会话正文读入缓存", () => {
  const src = read("server/index.mjs");
  assert.match(src, /function fileContainsToken\(/, "批量检索需要流式 token 查找");
  assert.match(src, /readFileHead\(f\.fullPath/, "findSessionFile 兜底应只读文件头");
});

test("shutdown 必须关闭全部工作区 memory watcher", () => {
  const src = read("server/index.mjs");
  assert.doesNotMatch(src, /if \(memoryWatcher\)/,
    "memoryWatcher 是未定义变量，会让 shutdown 抛 ReferenceError");
  assert.match(src, /for \(const \[dir, watcher\] of memoryWatchers\)/,
    "应遍历 memoryWatchers Map 逐个 close");
});

test("/api/status 暴露内存快照与压力等级", () => {
  const src = read("server/index.mjs");
  assert.match(src, /function memorySnapshot\(/, "需要内存快照函数");
  assert.match(src, /heapRatio/, "要给出堆用量/上限比例，才能判断离 V8 上限多远");
  assert.match(src, /pressure:\s*heapRatio >= MEMORY_CRITICAL_RATIO/, "需要 ok/warn/critical 分级");
  assert.match(src, /memory:\s*memorySnapshot\(\)/, "status 响应必须带上 memory 字段");
});

test("监督器启动服务时开启崩溃报告", () => {
  const src = read("scripts/服务监督.mjs");
  assert.match(src, /--report-on-fatalerror/, "V8 致命错误需要诊断报告才能定位");
  assert.match(src, /--report-directory=/, "报告要落到可检索的目录");
});

test("会话运行时应空闲淘汰（LRU）", () => {
  const src = read("server/agent.mjs");
  assert.match(src, /sweepIdleSessions\(/, "需要空闲会话清理");
  assert.match(src, /this\.sessions\.delete\(key\)/, "清理必须真正移除会话");
  assert.match(src, /!entry\.busy[\s\S]{0,120}!entry\.compacting/, "busy/compacting 会话不得清理");
  assert.match(src, /idleSweepTimer/, "需要定时触发清理");
});

test("会话全文缓存按真字节计数", () => {
  const src = read("server/index.mjs");
  assert.match(src, /bytes = Buffer\.byteLength\(text, "utf8"\)/, "按 UTF-8 字节计数（CJK 约 2 倍字符数）");
  assert.match(src, /previous\.bytes/, "覆盖条目必须先扣旧字节");
});

test("Run 事件单条载荷有 32KB 上限", () => {
  const src = read("server/runs.mjs");
  assert.match(src, /RUN_EVENT_DATA_MAX_BYTES = 32 \* 1024/, "单事件上限 32KB");
  assert.match(src, /compactRunEventData\(type, data\)/, "recordRunEvent 必须走压缩");
  assert.match(src, /Buffer\.byteLength\(raw, "utf8"\)/, "缓存字节数直接取磁盘 JSON 长度");
});

console.log(`\n服务内存安全契约：通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`);
if (failures.length) {
  for (const f of failures) console.error(`- ${f.label}: ${f.error.stack || f.error.message}`);
  process.exit(1);
}
