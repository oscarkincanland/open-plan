#!/usr/bin/env node
/**
 * 产物清单发布回填回归（2026-12-15 缺陷：本轮产物出不来）。
 *
 * 缺陷：run 收尾时 `run.artifacts` 被快照 diff 的重算结果整体覆盖，
 * 而发布成功的文件只写进 `run.staging.files`。工作区过大导致快照截断、
 * 或同工作区有并行 Run 使 mtime 扫描被禁用时，重算结果为空，已经写进工作区的
 * 文件就从「本轮产物」里消失（连带没有「在外部打开」的入口）。
 *
 * 这里直接测 `mergePublishedArtifacts` 的合并口径，全部是行为断言。
 *
 * 用法：node scripts/产物清单发布回填测试.mjs
 */
import assert from "node:assert/strict";
import { changeIdForPath, mergePublishedArtifacts } from "../server/runs.mjs";

let failed = 0;
const test = (名, 函数) => {
  try { 函数(); console.log(`  ✓ ${名}`); }
  catch (错误) { failed = 1; console.error(`  ✗ ${名}: ${错误.message}`); }
};

const 已发布 = (path, extra = {}) => ({
  path,
  status: "published",
  kind: "write",
  size: 9274,
  baseExisted: false,
  publishedAt: "2026-12-15T02:26:22.922Z",
  ...extra,
});

console.log("\n▶ 发布回填：快照没认出时必须补上已经落盘的文件");

test("快照重算为空 + 发布成功 → 产物清单非空，且是交付物", () => {
  const merged = mergePublishedArtifacts([], [已发布("回报/2026-12-15-龙泉汇报框架梳理（新四段）.md")]);
  assert.equal(merged.length, 1, "已发布文件必须进入产物清单");
  const item = merged[0];
  assert.equal(item.path, "回报/2026-12-15-龙泉汇报框架梳理（新四段）.md");
  assert.equal(item.deliverable, true, "发布结果必须标为交付物，前端才会计入本轮产物");
  assert.equal(item.publicationStatus, "published");
  assert.equal(item.source, "write-ledger", "来源必须是台账确认，否则前端显示「待确认」");
  assert.equal(item.confidence, "confirmed");
  assert.equal(item.attributed, true);
  assert.equal(item.size, 9274);
  assert.equal(item.changeType, "added");
  assert.equal(item.changeId, changeIdForPath(item.relativePath));
  assert.deepEqual(item.blobs, { before: false, after: true });
});

test("已存在的编辑 → changeType 记为 modified", () => {
  const merged = mergePublishedArtifacts([], [已发布("回报/旧稿.md", { baseExisted: true })]);
  assert.equal(merged[0].changeType, "modified");
  assert.deepEqual(merged[0].blobs, { before: true, after: true });
});

test("反斜杠路径归一，且与快照条目按同一路径去重", () => {
  const snapshot = [{ path: "回报\\旧稿.md", relativePath: "回报/旧稿.md", source: "write-ledger" }];
  const merged = mergePublishedArtifacts(snapshot, [已发布("回报\\旧稿.md")]);
  assert.equal(merged.length, 1, "同一文件不能出现两条");
  assert.equal(merged[0].publishedAt, "2026-12-15T02:26:22.922Z", "应补上发布事实");
});

test("快照已认出的文件保留原证据，不重建条目", () => {
  const snapshot = [{
    path: "回报/旧稿.md",
    relativePath: "回报/旧稿.md",
    changeType: "modified",
    source: "write-ledger",
    blobs: { before: true, after: true },
    after: { hash: "abc", size: 100 },
  }];
  const merged = mergePublishedArtifacts(snapshot, [已发布("回报/旧稿.md")]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].after.hash, "abc", "快照的 after 证据不能被覆盖");
  assert.equal(merged[0].publicationStatus, "published");
});

console.log("\n▶ 边界：只认真正落地的发布结果");

test("skipped / 未发布 / 空路径一律不进清单", () => {
  const merged = mergePublishedArtifacts([], [
    { path: "tmp/a.md", status: "skipped" },
    { path: "tmp/b.md", status: "staged" },
    { path: "", status: "published" },
    null,
  ]);
  assert.deepEqual(merged, []);
});

test("冲突副本保留并带 conflictPath（文件也写了盘）", () => {
  const merged = mergePublishedArtifacts([], [{
    ...已发布("回报/旧稿.md"),
    status: "conflict",
    conflictPath: "回报/旧稿.conflict-run_1.md",
  }]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].publicationStatus, "conflict");
  assert.equal(merged[0].conflictPath, "回报/旧稿.conflict-run_1.md");
});

test("空输入与非法输入不抛错", () => {
  assert.deepEqual(mergePublishedArtifacts(), []);
  assert.deepEqual(mergePublishedArtifacts(null, null), []);
  assert.deepEqual(mergePublishedArtifacts([], "oops"), []);
});

test("多个已发布文件保持发布顺序（交付在前的展示顺序）", () => {
  const merged = mergePublishedArtifacts([], [已发布("A.md"), 已发布("B.md"), 已发布("C.md")]);
  assert.deepEqual(merged.map((item) => item.path), ["A.md", "B.md", "C.md"]);
});

if (failed) {
  console.error("\n产物清单发布回填回归：存在失败");
  process.exit(1);
}
console.log("\n产物清单发布回填回归：全部通过");
