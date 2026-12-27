/**
 * 模板入口纯函数（2026-12-16 Phase 0 补强）。
 *
 * 把模板库（/api/templates）条目映射为 `@` 引用项、并生成「用此模板生成」的分流提示词。
 * 纯逻辑、无 React/JSX 依赖，可被 Node 直接 import 单测（scripts/编辑流水线测试.mjs）。
 */

/** 分类标识（@ 面板 label 后缀 + hint）。 */
export const TEMPLATE_CATEGORY_TAG = Object.freeze({ sucaiku: "报告模板", htmlppt: "HTML PPT", htmlreport: "HTML 报告/看板" });

/**
 * 把 /api/templates 条目映射为 @ 引用项：报告模板（sucaiku）置顶，label 为可读 title + 分类标识。
 * 不再整片显示 example.html，14 份交通规划报告模板全部可达。
 * @param {Array} templates /api/templates 返回的 items
 * @returns {Array<{kind:string, target:string, label:string, category:string, hint:string}>}
 */
export function mapTemplatesToReferenceItems(templates = []) {
  const items = (Array.isArray(templates) ? templates : [])
    .map((item) => {
      const category = String(item?.category || "");
      const title = String(item?.title || item?.name || item?.relPath || "");
      const presetLabel = String(item?.presetLabel || "");
      const tag = TEMPLATE_CATEGORY_TAG[category] || "";
      // 报告模板在分类标识后追加版式档标签（公文档/报告档/PPT 主题），仍保留「报告模板」分类标识。
      const suffix = tag ? (presetLabel && category === "sucaiku" ? `${tag} · ${presetLabel}` : tag) : "";
      return {
        kind: "template",
        target: String(item?.relPath || item?.path || item?.name || ""),
        label: suffix ? `${title}（${suffix}）` : title,
        category,
        presetLabel,
        defaultFormat: String(item?.defaultFormat || ""),
        hint: presetLabel || tag || "模板",
      };
    })
    .filter((item) => item.target);
  // 稳定排序：sucaiku（报告模板）置顶，其余（htmlppt/htmlreport 等）保持原顺序可达。
  return items.sort((a, b) => (a.category === "sucaiku" ? 0 : 1) - (b.category === "sucaiku" ? 0 : 1));
}

/**
 * 「用此模板生成」提示词分流：.md 报告模板 → Word 报告（.docx）；.html 模板 → HTML PPT/网页。
 * @param {object} template 模板条目（含 relPath/name/type/ext）
 * @param {string} topic 用户输入的主题
 * @returns {string} 生成提示词（无模板或空主题返回空串）
 */
export function buildTemplateGeneratePrompt(template, topic) {
  const ref = String(template?.relPath || template?.name || "").trim();
  const trimmedTopic = String(topic || "").trim();
  if (!ref || !trimmedTopic) return "";
  const isMarkdownTemplate = String(template?.type || "") === "markdown"
    || String(template?.ext || "").toLowerCase() === "md"
    || /\.md$/i.test(ref); // Phase 1（NB-3）：缺省 type/ext 时按 .md 路径后缀兜底判为 Word 报告。
  const outputHint = isMarkdownTemplate
    ? `生成一份主题为「${trimmedTopic}」的 Word 报告（.docx）`
    : `生成一份主题为「${trimmedTopic}」的 HTML PPT 或网页`;
  return `@模板[${ref}] 请参考该模板的风格与结构，${outputHint}，保存到工作区后告诉我文件名`;
}
