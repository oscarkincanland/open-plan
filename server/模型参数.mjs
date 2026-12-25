/**
 * 模型常用参数归一化（P0 模型参数抽屉，2026-11-29-001）。
 *
 * 目标：只对「已接入供应商」下的本地模型编辑 9 个常用字段，其余字段
 * （cost / headers / compat / inputLimits / promptCache / samplingParamsByThinkingLevel /
 * 模型级 api、baseUrl 等）一律从旧条目原样保留，避免一次保存把 models.json 里的
 * 未展示配置抹掉。
 *
 * 语义约定（与方案 §2.1 一致）：
 * - thinkingLevelMap 缺省或 {} = 按供应商默认（支持到 high）；null = 明确不支持；
 * - 其他键值必须是字符串或 null；
 * - input 是单一事实源（["text"] / ["text","image"]），vision 只作旧客户端兼容别名。
 */

import { normalizeModelId } from "./模型标识.mjs";

export const MODEL_PARAM_LIMITS = Object.freeze({
  contextWindowMax: 10_000_000,
  maxTokensMax: 10_000_000,
  nameMaxLength: 160,
  temperature: [0, 2],
  topP: [0, 1],
});

export const THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function paramError(message, code = "MODEL_PARAM_INVALID") {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw paramError(`${label} 必须是对象`);
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw paramError(`${label} 包含非法键 ${key}`);
  }
  return value;
}

function normalizeBoolean(value, fallback) {
  if (value === undefined) return fallback;
  return value !== false;
}

function normalizeInteger(value, { label, max }) {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw paramError(`${label} 必须是正整数`);
  // 0 视为“未设置”（兼容旧配置的占位 0），按缺省处理而不是报错。
  if (number === 0) return undefined;
  const rounded = Math.floor(number);
  if (rounded > max) throw paramError(`${label} 不能超过 ${max}`);
  return rounded;
}

function normalizeNumberInRange(value, [min, max], label) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) throw paramError(`${label} 必须是数字`);
  if (number < min || number > max) throw paramError(`${label} 必须在 ${min}–${max} 之间`);
  return number;
}

function normalizeThinkingLevelMap(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  assertPlainObject(value, "思考档位");
  const next = {};
  for (const [level, raw] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(level)) throw paramError(`思考档位包含非法键 ${level}`);
    if (!THINKING_LEVELS.includes(level)) throw paramError(`未知的思考档位 ${level}`);
    if (raw === null) {
      next[level] = null;
      continue;
    }
    if (typeof raw !== "string") throw paramError(`思考档位 ${level} 的值必须是字符串或 null`);
    const text = raw.trim();
    if (text.length > 64) throw paramError(`思考档位 ${level} 的值过长`);
    next[level] = text || null;
  }
  return next;
}

function normalizeInput(value, previous = {}, input = {}) {
  if (Array.isArray(value)) {
    const list = value
      .map((item) => String(item || "").trim().toLowerCase())
      .filter((item) => item === "text" || item === "image");
    if (!list.includes("text")) list.unshift("text");
    return [...new Set(list)];
  }
  // legacy：input 存在时以 input 为准；只有 vision 布尔才派生 input。
  if (Array.isArray(previous.input)) return normalizeInput(previous.input, {}, {});
  if (input.vision !== undefined) return input.vision === true ? ["text", "image"] : ["text"];
  if (previous.vision === true) return ["text", "image"];
  return ["text"];
}

/**
 * 归一化单个模型条目：只处理 P0 可编辑字段，其余字段从 previous 原样保留。
 *
 * @param {object|null} previous 旧模型条目（models.json 里的对象）
 * @param {object} input 前端提交的模型条目
 * @returns {object} 可写回 models.json 的模型条目
 */
export function normalizeModelParams(previous, input = {}) {
  const base = previous && typeof previous === "object" && !Array.isArray(previous) ? { ...previous } : {};
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  for (const key of Object.keys(source)) {
    if (FORBIDDEN_KEYS.has(key)) throw paramError(`模型参数包含非法键 ${key}`);
  }
  const id = normalizeModelId(source.id ?? base.id);
  if (!id) throw paramError("模型 ID 不能为空，且不能包含空格、反斜线或路径穿越");

  const name = String(source.name ?? base.name ?? id).trim().slice(0, MODEL_PARAM_LIMITS.nameMaxLength) || id;
  const contextWindow = normalizeInteger(source.contextWindow ?? base.contextWindow, {
    label: "上下文窗口",
    max: MODEL_PARAM_LIMITS.contextWindowMax,
  });
  const maxTokens = normalizeInteger(source.maxTokens ?? base.maxTokens, {
    label: "最大输出",
    max: MODEL_PARAM_LIMITS.maxTokensMax,
  });
  const reasoning = normalizeBoolean(source.reasoning, base.reasoning !== false);
  const enabled = normalizeBoolean(source.enabled, base.enabled !== false);
  const thinkingLevelMap = normalizeThinkingLevelMap(source.thinkingLevelMap === undefined ? base.thinkingLevelMap : source.thinkingLevelMap);
  const modelInput = normalizeInput(source.input, base, source);

  const previousSampling = base.samplingParams && typeof base.samplingParams === "object" && !Array.isArray(base.samplingParams)
    ? assertPlainObject(base.samplingParams, "采样参数")
    : {};
  const samplingSource = source.samplingParams && typeof source.samplingParams === "object" && !Array.isArray(source.samplingParams)
    ? assertPlainObject(source.samplingParams, "采样参数")
    : {};
  const temperature = normalizeNumberInRange(
    samplingSource.temperature !== undefined ? samplingSource.temperature : source.temperature,
    MODEL_PARAM_LIMITS.temperature,
    "温度",
  );
  const topP = normalizeNumberInRange(
    samplingSource.top_p !== undefined ? samplingSource.top_p : source.top_p,
    MODEL_PARAM_LIMITS.topP,
    "Top P",
  );
  const samplingParams = { ...previousSampling };
  if (temperature !== undefined) {
    if (temperature === null) delete samplingParams.temperature;
    else samplingParams.temperature = temperature;
  }
  if (topP !== undefined) {
    if (topP === null) delete samplingParams.top_p;
    else samplingParams.top_p = topP;
  }

  const next = {
    ...base,
    id,
    name,
    reasoning,
    enabled,
    input: modelInput,
  };
  if (contextWindow) next.contextWindow = contextWindow;
  else delete next.contextWindow;
  if (maxTokens) next.maxTokens = maxTokens;
  else delete next.maxTokens;
  // 2026-12-10（审计 SUB-P0-4）：Pi 的 models.json 是整份 TypeBox 校验，
  // 任意模型写入 thinkingLevelMap: null 会让整份配置被静默丢弃。
  // 前端“清空思考档位”以 null 表达，这里改为删除该键（不写 null）。
  if (thinkingLevelMap === null) delete next.thinkingLevelMap;
  else if (thinkingLevelMap !== undefined) next.thinkingLevelMap = thinkingLevelMap;
  if (Object.keys(samplingParams).length || base.samplingParams !== undefined) next.samplingParams = samplingParams;
  // vision 只是旧客户端兼容别名：input 已是事实源，不再写回 vision。
  delete next.vision;
  return next;
}

/** 批量归一化：按 id 匹配旧条目做基底合并。 */
export function mergeModelParamsList(previousModels, incomingModels) {
  const previousById = new Map();
  for (const model of Array.isArray(previousModels) ? previousModels : []) {
    const id = normalizeModelId(model?.id);
    if (id) previousById.set(id, model);
  }
  return (Array.isArray(incomingModels) ? incomingModels : []).map((model) => (
    normalizeModelParams(previousById.get(normalizeModelId(model?.id)) || null, model)
  ));
}

/** 对外投影：同时回传 input 与派生的 vision，前端以 input 为准。 */
export function publicModelParams(model = {}) {
  const input = normalizeInput(model.input, model, {});
  return {
    maxTokens: Number(model.maxTokens) > 0 ? Math.floor(Number(model.maxTokens)) : null,
    thinkingLevelMap: model.thinkingLevelMap === null
      ? null
      : (model.thinkingLevelMap && typeof model.thinkingLevelMap === "object" ? { ...model.thinkingLevelMap } : undefined),
    samplingParams: model.samplingParams && typeof model.samplingParams === "object" ? { ...model.samplingParams } : {},
    input,
    vision: input.includes("image"),
  };
}
