/**
 * docx 后处理（O-18）：目录域与页码域修正。
 *
 * 这些是生成器库的已知坑（与 ZCode 逆向结论一致）：
 *   - docx-js 生成的 TOC 需要 updateFields，否则打开后目录为空；
 *   - 页码域必须写 `PAGE \* arabic`，写 `decimal` 会在 WPS 显示成 "1decimal"；
 *   - 空 `<w:pgNumType/>` 会让 WPS 困惑。
 *
 * 所有操作幂等，可重复执行。
 */
import fs from "node:fs";
import JSZip from "jszip";

const SETTINGS = "word/settings.xml";
const DOCUMENT = "word/document.xml";

function countOccurrences(text, needle) {
  return String(text).split(needle).length - 1;
}

/**
 * `w:updateFields` 在 CT_Settings 的 sequence 里位置固定，不能直接追加到 `</w:settings>` 前。
 *
 * 2026-11-29：此前一律插在 settings 末尾，带目录的文档 schema 校验报
 * "unexpected child element ... updateFields / Path: /w:settings[1]"（OfficeCLI validate 退出码 1），
 * 整份产物因此判 revise。这里按 schema 顺序：插在这些"必须排在它之后"的元素之前。
 */
const SETTINGS_AFTER_UPDATE_FIELDS = Object.freeze([
  "w:hdrShapeDefaults", "w:footnotePr", "w:endnotePr", "w:compat", "w:docVars", "w:rsids",
  "m:mathPr", "w:themeFontLang", "w:clrSchemeMapping", "w:doNotIncludeSubdocsInStats",
  "w:doNotAutoCompressPictures", "w:forceUpgrade", "w:captions", "w:readModeInkLockDown",
  "w:shapeDefaults", "w:doNotEmbedSmartTags", "w:decimalSymbol", "w:listSeparator", "sl:schemaLibrary",
]);

function insertUpdateFields(xml, node) {
  let at = -1;
  for (const tag of SETTINGS_AFTER_UPDATE_FIELDS) {
    const index = xml.search(new RegExp(`<${tag}(?:\\s|/|>)`));
    if (index >= 0 && (at < 0 || index < at)) at = index;
  }
  if (at >= 0) return `${xml.slice(0, at)}${node}${xml.slice(at)}`;
  if (/<\/w:settings>/.test(xml)) return xml.replace(/<\/w:settings>/, `${node}</w:settings>`);
  return null;
}

/** 确保 settings.xml 开启 updateFields（并在 schema 合法位置）。 */
export function ensureUpdateFields(settingsXml) {
  const xml = String(settingsXml || "");
  // 已存在时先摘出来，再按正确位置放回：旧文档的"末尾追加"写法同样要被纠正。
  const existing = xml.match(/<w:updateFields\b[^>]*\/>/);
  const want = '<w:updateFields w:val="true"/>';
  const stripped = existing ? xml.replace(existing[0], "") : xml;
  const next = insertUpdateFields(stripped, want);
  if (!next) return { xml, changed: false };
  return { xml: next, changed: next !== xml };
}

/** 修正页脚/页眉里的 PAGE 域开关。 */
export function fixPageFieldSwitch(xml) {
  const source = String(xml || "");
  const next = source
    .replace(/PAGE\s+\\\*\s+decimal/gi, "PAGE \\* arabic")
    .replace(/PAGE\s+\\\*\s+Arabic/gi, "PAGE \\* arabic");
  return { xml: next, changed: next !== source };
}

/** 清理空 pgNumType，并按需写入 start=1。 */
export function fixPageNumberType(documentXml, { start = 1 } = {}) {
  let xml = String(documentXml || "");
  let changed = false;
  if (/<w:pgNumType\s*\/>/.test(xml)) {
    xml = xml.replace(/<w:pgNumType\s*\/>/g, `<w:pgNumType w:start="${start}"/>`);
    changed = true;
  }
  if (!/<w:pgNumType\b/.test(xml)) {
    // 只改最后一个 sectPr（正文节），避免给封面节也加页码
    const index = xml.lastIndexOf("</w:sectPr>");
    if (index >= 0) {
      xml = `${xml.slice(0, index)}<w:pgNumType w:start="${start}"/>${xml.slice(index)}`;
      changed = true;
    }
  }
  return { xml, changed };
}

/** 移除 docx-js 无条件写入的空 <w:pgNumType/>（页码禁用时属噪声，避免 WPS 困惑）。 */
export function stripEmptyPageNumberType(documentXml) {
  const xml = String(documentXml || "");
  const next = xml.replace(/<w:pgNumType\s*\/>/g, "");
  return { xml: next, changed: next !== xml };
}

/**
 * NB-D：对 word/document.xml 内 <wp:docPr .../> 按出现顺序递增重编号为 1, 2, 3...。
 *
 * docx 9.x 在单文档嵌入 ≥2 张图片时可能写出重复的 `id`（`Attribute 'id' should have
 * unique value`，officecli validate Semantic 错误）。这里只重排 `wp:docPr`（DrawingML
 * 非可视属性），不碰 `wp14:docPr` / `pic:cNvPr` / `wps:cNvPr` 等其他命名空间的 docPr，
 * 并保留 `name` / `descr` 等其余属性。幂等：id 已为 1,2,3... 时不变更。
 */
export function renumberDocPrIds(documentXml) {
  const xml = String(documentXml || "");
  let counter = 0;
  const next = xml.replace(/<wp:docPr\b[^>]*>/g, (tag) => {
    counter += 1;
    return tag.replace(/\bid="[^"]*"/, `id="${counter}"`);
  });
  return { xml: next, changed: next !== xml };
}

/**
 * 对 docx 执行后处理。
 * @param {string} file docx 绝对路径
 * @param {{toc?:boolean,pageNumbers?:boolean,start?:number}} [options]
 * @returns {Promise<{changes:string[]}>}
 */
export async function postProcessDocx(file, { toc = false, pageNumbers = false, start = 1 } = {}) {
  const changes = [];
  const buffer = await fs.promises.readFile(file);
  const zip = await JSZip.loadAsync(buffer);

  if (toc) {
    const entry = zip.file(SETTINGS);
    if (entry) {
      const current = await entry.async("string");
      const result = ensureUpdateFields(current);
      if (result.changed) {
        zip.file(SETTINGS, result.xml);
        changes.push("已开启 updateFields（目录可更新）");
      }
    }
  }

  // 页码域开关：所有 header/footer
  for (const name of Object.keys(zip.files)) {
    if (!/^word\/(?:header|footer)\d*\.xml$/.test(name)) continue;
    const entry = zip.file(name);
    if (!entry) continue;
    const current = await entry.async("string");
    const result = fixPageFieldSwitch(current);
    if (result.changed) {
      zip.file(name, result.xml);
      changes.push(`${name} 页码域修正为 arabic`);
    }
  }

  if (pageNumbers) {
    const entry = zip.file(DOCUMENT);
    if (entry) {
      const current = await entry.async("string");
      const result = fixPageNumberType(current, { start });
      if (result.changed) {
        zip.file(DOCUMENT, result.xml);
        changes.push(`已设置正文页码起始为 ${start}`);
      }
    }
  } else {
    // 页码禁用时移除空 <w:pgNumType/>（P1-4：显式 false 覆盖契约，去除 docx-js 无条件写入的空节点）。
    const entry = zip.file(DOCUMENT);
    if (entry) {
      const current = await entry.async("string");
      const result = stripEmptyPageNumberType(current);
      if (result.changed) {
        zip.file(DOCUMENT, result.xml);
        changes.push("已移除空 pgNumType（页码禁用）");
      }
    }
  }

  // NB-D：多图文档的 wp:docPr id 唯一化（无条件执行，覆盖所有 docx 生成路径）。
  {
    const entry = zip.file(DOCUMENT);
    if (entry) {
      const current = await entry.async("string");
      const result = renumberDocPrIds(current);
      if (result.changed) {
        zip.file(DOCUMENT, result.xml);
        changes.push("已重编号 wp:docPr（多图唯一 id）");
      }
    }
  }

  if (changes.length) {
    const output = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    await fs.promises.writeFile(file, output);
  }
  return { changes };
}
