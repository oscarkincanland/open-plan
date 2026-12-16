/**
 * 文体必备要素检出（方案 2026-12-14-002 §4.4；Phase 3 升级为通用模板要素检出器）。
 *
 * 模板"必须覆盖章节"降为告警后，公文这类有硬性要素的文体改由本模块检出：
 * 主送机关、发文机关署名、成文日期、附件说明（仅在正文提到附件时要求）。
 *
 * Phase 3：升级为声明式通用检出器，消费 ResolvedTemplateProfile.review.essentials，
 * 支持检测类型 salutation / signer / date / attachment / heading_match / table_columns_match / regex_present；
 * 报错前缀由模板名动态生成（公文保持「公文必备要素缺失」既有口径，其他模板如「工程可行性研究报告」必备要素缺失）。
 */
import { loadSceneStyleCard } from "./风格卡.mjs";

const ORG_SUFFIX_RE = /(?:人民政府|办公室|委员会|领导小组|指挥部|办公厅|部|厅|局|处|科|院|中心|公司|集团|协会|署|办)$/;
const CN_DATE_RE = /^[〇零一二三四五六七八九十]{2,4}年[一二三四五六七八九十]{1,3}月[一二三四五六七八九十]{1,3}日$/;
const ARABIC_DATE_RE = /^\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日$/;
const ATTACHMENT_LINE_RE = /^附件\s*(?:[：:]|\d)/;

function isPlainLine(line) {
  return !/^#{1,6}\s/.test(line) && !/^\|/.test(line) && !/^[-*+]\s/.test(line);
}

const SALUTATION_EXCLUDE_RE = /如下|现将|根据|依据|按照|为了|为做好|特此|附件|印发给你们|收悉/;

function buildRegex(pattern) {
  try {
    return new RegExp(String(pattern || ""));
  } catch {
    return null;
  }
}

const DETECTORS = Object.freeze({
  /** 主送机关：开头 5 行内以全角冒号结尾的顶格称谓行（排除"现将……通知如下："这类正文引导句）。 */
  salutation(lines) {
    return lines.slice(0, 5).some((line) => isPlainLine(line) && /[：:]$/.test(line) && line.length <= 40 && !SALUTATION_EXCLUDE_RE.test(line) && !ATTACHMENT_LINE_RE.test(line));
  },
  /** 成文日期：末 10 行内的日期行（汉字或阿拉伯数字，汉字写法另由 date_cn 规则把关）。 */
  date(lines) {
    return lines.slice(-10).some((line) => CN_DATE_RE.test(line) || ARABIC_DATE_RE.test(line));
  },
  /** 发文机关署名：末 6 行内以机关后缀结尾的短行。 */
  signer(lines) {
    return lines.slice(-6).some((line) => isPlainLine(line) && line.length <= 40 && !/[。；，、：:]$/.test(line) && ORG_SUFFIX_RE.test(line));
  },
  /** 附件说明：以"附件："或"附件1"开头的行。 */
  attachment(lines) {
    return lines.some((line) => ATTACHMENT_LINE_RE.test(line));
  },
  /** 标题/章节匹配：任一行命中 pattern 正则（如"主要结论"章节、"第十四章"条文）。 */
  heading_match(lines, _fullText, item) {
    const re = buildRegex(item?.pattern);
    if (!re) return false;
    return lines.some((line) => { re.lastIndex = 0; return re.test(line); });
  },
  /** 正则存在：全文命中 pattern 正则（如"不可避让""耕地补划"）。 */
  regex_present(lines, fullText, item) {
    const re = buildRegex(item?.pattern);
    if (!re) return false;
    re.lastIndex = 0;
    return re.test(fullText);
  },
  /** 表格列匹配：columns 全部在正文中出现（如交评五列对照表）。 */
  table_columns_match(lines, fullText, item) {
    const columns = Array.isArray(item?.columns) ? item.columns.map((col) => String(col || "")).filter(Boolean) : [];
    if (!columns.length) return false;
    return columns.every((col) => fullText.includes(col));
  },
});

function mentionsAttachment(lines) {
  return lines.some((line) => /附件/.test(line) && !ATTACHMENT_LINE_RE.test(line));
}

/** 报错前缀：公文保持既有「公文必备要素缺失」口径；其余模板按名称动态输出「X」必备要素缺失。 */
function essentialPrefix(profile, sceneId) {
  if (!profile) {
    return sceneId === "official-doc" ? "公文必备要素缺失" : "必备要素缺失";
  }
  if (profile.profileId === "official-doc" || String(sceneId || "") === "official-doc") {
    return "公文必备要素缺失";
  }
  const title = String(profile?.title || "").trim();
  return title ? `「${title}」必备要素缺失` : "必备要素缺失";
}

/**
 * @param {string} text 产物文本（一行一段）
 * @param {{sceneId?:string, profile?:object}} [options]
 *   profile：已解析的 ResolvedTemplateProfile（消费 review.essentials；缺省回退文体风格卡.json 的公文要素表）
 * @returns {{passed:boolean, issues:Array, checks:string[], checked:number}}
 */
export function checkGenreEssentials(text, { sceneId = "", profile = null } = {}) {
  const profileEssentials = Array.isArray(profile?.review?.essentials) ? profile.review.essentials : [];
  const scene = loadSceneStyleCard(sceneId);
  const essentials = profileEssentials.length
    ? profileEssentials
    : (Array.isArray(scene?.essentials) ? scene.essentials : []);
  if (!essentials.length) return { passed: true, issues: [], checks: [], checked: 0 };
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const fullText = lines.join("\n");
  const prefix = essentialPrefix(profile, sceneId);
  const issues = [];
  let checked = 0;
  for (const item of essentials) {
    // 纪要/公告/通告没有主送机关：标题或开头出现即豁免。
    if (Array.isArray(item.exemptWhen) && item.exemptWhen.some((word) => lines.slice(0, 6).some((line) => line.includes(word)))) continue;
    if (item.onlyWhenMentioned && !mentionsAttachment(lines)) continue;
    const detect = DETECTORS[item.detect];
    if (typeof detect !== "function") continue;
    checked += 1;
    if (detect(lines, fullText, item)) continue;
    issues.push({
      rule: "genre_essentials",
      severity: "error",
      message: `${prefix}：${item.label}`,
      context: lines.slice(-6).join(" / ").slice(0, 160),
    });
  }
  const missing = issues.map((item) => item.message.replace(/^.*?必备要素缺失：/, ""));
  const checks = [`文体必备要素 ${checked - issues.length}/${checked}${missing.length ? `（缺：${missing.join("、")}）` : ""}`];
  return { passed: issues.length === 0, issues, checks, checked };
}
