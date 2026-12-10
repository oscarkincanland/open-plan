#!/usr/bin/env node
/**
 * Excel 在线编辑索引换算回归（2026-12-10，审计 B0-6）。
 *
 * 背景：服务端 grids 是 Excel 语义 1-based，x-data-spreadsheet 是 0-based；
 * 旧实现 `indexToCol(ci) + ri` 让整表右下错位一格，indexToCol(0) 还是空串，
 * 首行/A 列保存时静默丢失。
 *
 * 覆盖：
 *   1. 纯函数：1-based 列字母、0-based → A1 引用、服务端 rows → 0-based rows；
 *   2. 接线：ExcelGrid 使用换算模块并补传 workspace；服务端保存路由接受 workspace。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indexToColumn, cellRef, toZeroBasedRows } from "../client/src/表格索引.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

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

console.log("▶ 索引换算");

check("1-based 列号 → 列字母", () => {
  assert.equal(indexToColumn(1), "A");
  assert.equal(indexToColumn(26), "Z");
  assert.equal(indexToColumn(27), "AA");
  assert.equal(indexToColumn(52), "AZ");
  assert.equal(indexToColumn(53), "BA");
});

check("0-based 行列 → Excel 引用（首行首列是 A1）", () => {
  assert.equal(cellRef(0, 0), "A1");
  assert.equal(cellRef(0, 1), "B1");
  assert.equal(cellRef(1, 0), "A2");
  assert.equal(cellRef(9, 25), "Z10");
  assert.equal(cellRef(0, 26), "AA1");
  assert.equal(cellRef(-1, 0), "");
  assert.equal(cellRef(0, -1), "");
});

check("服务端 1-based rows → 前端 0-based rows", () => {
  const source = {
    1: { cells: { 1: { text: "A1" }, 2: { text: "B1" } } },
    2: { cells: { 1: { text: "A2" } } },
  };
  assert.deepEqual(toZeroBasedRows(source), {
    0: { cells: { 0: { text: "A1" }, 1: { text: "B1" } } },
    1: { cells: { 0: { text: "A2" } } },
  });
  assert.deepEqual(toZeroBasedRows({}), {});
  assert.deepEqual(toZeroBasedRows({ 0: { cells: { 0: { text: "bad" } } } }), {}, "0 键不是合法的 1-based 输入");
});

console.log("▶ 接线");

check("ExcelGrid 使用换算模块并补传 workspace", () => {
  const grid = read("client/src/components/ExcelGrid.jsx");
  assert.match(grid, /import \{ cellRef, toZeroBasedRows \} from "\.\.\/表格索引\.js";/);
  assert.match(grid, /cells\.push\(\{ ref: cellRef\(Number\(ri\), Number\(ci\)\), value: cv \}\)/);
  assert.match(grid, /toZeroBasedRows\(grids\?\.\[s\]\?\.rows/, "加载入口统一换算");
  assert.match(grid, /saveCells\(name, sname, cells, workspace\)/, "保存补传 workspace");
});

check("DocViewer 传入当前预览工作区", () => {
  const viewer = read("client/src/components/DocViewer.jsx");
  assert.match(viewer, /<ExcelGrid[^>]*workspace=\{doc\.identity\?\.workspaceId \|\| doc\.identity\?\.cwd \|\| ""\}/);
});

check("保存接口与路由接受 workspace", () => {
  const api = read("client/src/api.js");
  assert.match(api, /export const saveCells = \(name, sheet, cells, workspace = ""\)/);
  assert.match(api, /\.\.\.\(workspace \? \{ workspace \} : \{\}\)/);
  const server = read("server/index.mjs");
  assert.match(server, /const requested = normalizeWorkspace\(String\(req\.body\?\.workspace \|\| ""\)\)/);
  assert.match(server, /withWriteLockAsync\(\{ workspace: requested, targetPath: p/);
});

if (failed) {
  console.error(`\n表格索引测试：存在 ${failed} 项失败`);
  process.exit(1);
}
console.log("\n表格索引测试：全部通过");
