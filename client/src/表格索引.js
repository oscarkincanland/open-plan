/**
 * 表格索引换算（2026-12-10，审计 B0-6）。
 *
 * 服务端 grids 使用 Excel 语义的 1-based 行列键（row[1]/A1），
 * x-data-spreadsheet 的 rows/cells 使用 0-based 键。两侧只在入库/出库各换算一次，
 * 否则整表右下错位一格，首行/A 列还会因 indexToCol(0) 为空串而静默丢失。
 */

/** 1-based 列号 → 列字母（1=A，26=Z，27=AA）。 */
export function indexToColumn(index) {
  let n = Number(index);
  let text = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    text = String.fromCharCode(65 + r) + text;
    n = Math.floor((n - r) / 26);
  }
  return text;
}

/** 0-based 行列索引 → Excel 单元格引用（(0,0)=A1）。 */
export function cellRef(rowIndex, colIndex) {
  const row = Number(rowIndex);
  const col = Number(colIndex);
  if (!Number.isFinite(row) || !Number.isFinite(col) || row < 0 || col < 0) return "";
  return `${indexToColumn(col + 1)}${row + 1}`;
}

/** 服务端 1-based rows → 前端 0-based rows（越界/非法键直接丢弃）。 */
export function toZeroBasedRows(rows = {}) {
  const next = {};
  for (const [ri, row] of Object.entries(rows || {})) {
    const rowIndex = Number(ri) - 1;
    if (!Number.isFinite(rowIndex) || rowIndex < 0) continue;
    const cells = {};
    for (const [ci, cell] of Object.entries(row?.cells || {})) {
      const colIndex = Number(ci) - 1;
      if (!Number.isFinite(colIndex) || colIndex < 0) continue;
      cells[colIndex] = cell;
    }
    next[rowIndex] = { ...row, cells };
  }
  return next;
}
