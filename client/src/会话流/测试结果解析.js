/**
 * 测试输出解析（批次 2 / B1）。
 *
 * 只认明确形态，解析不到返回 null —— 不猜、不编造。
 * 为什么单独成文件：这层规则有真实边界（中英文、单复数、缺一侧数字、
 * 同一输出里多组数字），放在 JSX 里没法单测。
 */

/** 通过 N 项，失败 M 项（中英文混排、逗号/顿号/空格分隔） */
const CN_COMBINED = /通过\s*(\d+)\s*[项个][^\d\n]{0,6}?失败\s*(\d+)\s*[项个]?/;

/** 英文：N passed / M failed（可出现在同一行或不同行；顺序不定） */
const EN_PASSED = /(\d+)\s*passed/i;
const EN_FAILED = /(\d+)\s*failed/i;

/** 简写：fail 0 / failures 3 */
const SHORT_FAILED = /\b(?:fail|failures?)\s*[=:]?\s*(\d+)\b/i;
/** 简写：errors 2（单独出现歧义大，只在同时有通过数时采用） */
const SHORT_ERRORS = /\berrors?\s*[=:]?\s*(\d+)\b/i;

/** 全部通过但没有失败计数：通过 35 项 / 35 passed / all 35 tests passed */
const CN_PASSED_ONLY = /通过\s*(\d+)\s*[项个]/;
const EN_ALL_PASSED = /(?:all\s+)?(\d+)\s+(?:tests?\s+)?passed/i;

const MAX_TEXT = 200_000;

function toNumber(value) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 从工具输出文本里提取测试结果。
 * @param {string} text
 * @returns {{ passed: number|null, failed: number|null } | null}
 */
export function parseTestResult(text) {
  const raw = String(text ?? "").slice(0, MAX_TEXT);
  if (!raw.trim()) return null;

  // 1) 中英合并形态最可信：两侧数字在同一句里，直接取用。
  const combined = raw.match(CN_COMBINED);
  if (combined) {
    const passed = toNumber(combined[1]);
    const failed = toNumber(combined[2]);
    if (passed !== null && failed !== null) return { passed, failed };
  }

  // 2) 通过数 / 失败数分处两处（node:test / pytest / vitest 常见，顺序不定）。
  // 有通过数时，"fail 0 / failures 3 / errors 2" 都算失败计数；没有通过数时
  // 只认 fail/failures（"errors 2" 单独出现太容易误命中普通日志）。
  const passedMatch = raw.match(EN_PASSED);
  const failedMatch = raw.match(EN_FAILED)
    || (passedMatch ? raw.match(SHORT_ERRORS) : null);
  const shortFailed = raw.match(SHORT_FAILED);
  const passed = passedMatch ? toNumber(passedMatch[1]) : null;
  const failedCount = failedMatch ? toNumber(failedMatch[1])
    : (shortFailed ? toNumber(shortFailed[1]) : null);
  if (passed !== null || failedCount !== null) {
    // 只有 passed 且为 0、又没有失败计数：不能当作"全绿"，避免 0 passed 被误读。
    if (passed === 0 && failedCount === null) return null;
    // 只有失败计数、没有通过数：给 failed，passed 留空（不补 0）。
    return { passed, failed: failedCount };
  }

  // 3) 只有通过数：给 passed，failed 留空（不补 0，避免掩盖失败）。
  const passedOnly = raw.match(CN_PASSED_ONLY) || raw.match(EN_ALL_PASSED);
  if (passedOnly) {
    const only = toNumber(passedOnly[1]);
    if (only !== null && only > 0) return { passed: only, failed: null };
  }

  return null;
}

/**
 * 徽标文案与语气：有失败优先红；只有通过数时中性。
 * @param {{ passed: number|null, failed: number|null } | null} result
 * @returns {{ text: string, failed: number } | null}
 */
export function testResultBadge(result) {
  if (!result) return null;
  const passed = Number.isFinite(result.passed) ? result.passed : null;
  const failed = Number.isFinite(result.failed) ? result.failed : null;
  if (passed === null && failed === null) return null;
  const parts = [];
  if (passed !== null) parts.push(`✓ ${passed}`);
  if (failed !== null) parts.push(`✗ ${failed}`);
  return { text: parts.join(" / "), failed: failed ?? 0 };
}
