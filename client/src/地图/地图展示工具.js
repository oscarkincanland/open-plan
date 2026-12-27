/**
 * 地图展示纯函数（第二批 F-III-1 / F-III-2）：
 * - styleHash：完整文本 FNV-1a，等长样式修改不再碰撞；
 * - createPopupTable：DOM 节点 + textContent 构建属性弹窗，禁止拼 HTML 导致 XSS；
 * - 区划字段候选与动态匹配：兼容任意等长/字段名差异的路网数据。
 */

export function styleHash(text) {
  const source = String(text ?? "");
  let hash = 0x811c9dc5;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${source.length}:${(hash >>> 0).toString(16)}`;
}

export function createPopupTable(properties = {}, doc = globalThis.document) {
  const table = doc.createElement("table");
  table.className = "mp-pop";
  for (const [key, value] of Object.entries(properties || {})) {
    if (value === "" || value === null || value === undefined) continue;
    const row = doc.createElement("tr");
    const keyCell = doc.createElement("td");
    keyCell.className = "mp-pop-key";
    keyCell.textContent = String(key);
    const valueCell = doc.createElement("td");
    valueCell.textContent = typeof value === "object" ? JSON.stringify(value) : String(value);
    row.append(keyCell, valueCell);
    table.append(row);
  }
  return table;
}

export function regionFieldCandidates(source) {
  const fixed = source === "roads-province"
    ? ["XZQDM"]
    : source === "roads-trunk"
      ? ["区划编码", "XZQDM"]
      : [];
  return [...fixed, "city_code", "county_code", "adcode", "行政区划代码", "行政区划编码"];
}

/**
 * 按候选顺序从已加载要素属性里匹配首个真实存在的字段。
 * propertySets 为空或显式 fallback 时返回约定兜底字段，避免首屏瓦片未加载时无过滤。
 */
export function pickRegionField(source, propertySets = [], { fallback = false } = {}) {
  const candidates = regionFieldCandidates(source);
  const sets = Array.isArray(propertySets) ? propertySets.filter((item) => item && typeof item === "object") : [];
  for (const candidate of candidates) {
    if (sets.some((properties) => Object.prototype.hasOwnProperty.call(properties, candidate))) return candidate;
    // 真实历史 GeoJSON 中偶见尾部被替换成 U+FFFD 的字段名（区划编码 → 区划编�）：
    // 返回数据里真实存在的键名，保证 MapLibre 的 get 表达式能取到值，而不是全部滤空。
    if (candidate === "区划编码") {
      for (const properties of sets) {
        const actual = Object.keys(properties).find((key) => key.startsWith("区划编") && key.includes("\uFFFD"));
        if (actual) return actual;
      }
    }
  }
  if (!fallback) return null;
  return source === "roads-province" ? "XZQDM" : source === "roads-trunk" ? "区划编码" : null;
}
