/**
 * 清洗正文里误输出的工具调用标签与思考块。
 *
 * 模型偶尔会把 `<ask_user .../>`、`<tool .../>` 等工具意图写进 text，
 * 这些内容不是给用户看的答复；按 Markdown 原样渲染会变成“推理变成果”。
 * 这里只做保守的标签剥离，不尝试解析成真实工具调用。
 *
 * 2026-12-01（方案 2026-12-01-004 第 2 层）：`<think>` 思考块清理并入这里，
 * 具体实现放在 `shared/文本清理.mjs`——服务端落盘前也要用同一条规则，
 * 两端各写一份正则会造成「同一规则两处实现」。该函数已做围栏感知，
 * 且**未闭合的 think 块不删除**（避免截断到文末造成内容丢失）。
 */
import { stripThinkBlocks } from "../../shared/文本清理.mjs";

export function stripToolMarkup(text) {
  const source = String(text || "");
  // 先剔成对 think 块（行扫描 + 围栏感知），再做工具标签剥离。
  const withoutThink = source ? stripThinkBlocks(source).text : "";
  return withoutThink
    .replace(/<ask_user\b[\s\S]*?\/>/gi, "")
    .replace(/<tool(?:_call)?\b[\s\S]*?\/>/gi, "")
    .replace(/<function_calls>[\s\S]*?<\/function_calls>/gi, "")
    .replace(/<antml:function_calls>[\s\S]*?<\/antml:function_calls>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 是否含工具调用标签。
 *
 * 注意（2026-12-01 对抗审查）：这里**不包含** `<think>` 判定。
 * `hasToolMarkup` 驱动的是 `ChatPanel` 里「模型输出的工具调用标签格式不正确，已忽略」这条文案；
 * 把 think 块并进来会让「只有思考、没有正文」误报成工具标签格式错误，属语义污染。
 * think 块由 `stripToolMarkup` 内部静默处理即可。
 */
export function hasToolMarkup(text) {
  return /<ask_user\b|<tool(?:_call)?\b|<function_calls>|<antml:function_calls>/i.test(String(text || ""));
}

/**
 * 清除模型偶尔写进终稿的"预填前缀"：重复的 `Final summary.` / `Summary:` /
 * `最终总结：`。真实样本里出现过 `Final summary.Final summary.Final summary.`
 * 连续重复，会直接顶在结论区第一行。
 *
 * 只处理行首、且只认这几个明确的预填标记，避免误删用户要求正文以"总结："开头的内容。
 */
const ANSWER_PREFILL_PATTERNS = [
  /^\s*final\s+summary\s*[.。:：]\s*/i,
  /^\s*summary\s*[.。:：]\s*/i,
  /^\s*最终总结\s*[.。:：]\s*/,
];

export function stripAnswerPrefill(text) {
  let out = String(text || "");
  // 连续重复的前缀逐轮剥离（上限 10 轮，防御异常输入死循环）。
  for (let guard = 0; guard < 10; guard += 1) {
    const before = out;
    for (const pattern of ANSWER_PREFILL_PATTERNS) out = out.replace(pattern, "");
    out = out.replace(/^\s*\n+/, "");
    if (out === before) break;
  }
  return out.trim();
}
