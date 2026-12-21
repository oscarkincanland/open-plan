/**
 * 模型角色分层（ADR 0065 / 方案 2026-12-19-001 §5.5.1）。
 *
 * 角色：subagent（子代理）/ advisor（顾问）/ memory（记忆抽取）。
 * 默认全部「跟随主模型」（model=null）；配置存 APP_DATA_DIR 下独立文件（原子写），
 * 只回显模型标识，不含任何凭据。压缩模型不在角色内（Pi 1.7.0 无对应能力）。
 */
import path from "node:path";
import { APP_DATA_DIR } from "./Pi配置管理.mjs";
import { atomicWriteJson, ensureDirectory, readJsonFile } from "./持久化工具.mjs";
import { normalizeModelId } from "./模型标识.mjs";
import { RUNTIME_FLAGS } from "./运行开关.mjs";

export const MODEL_ROLE_KEYS = Object.freeze(["subagent", "advisor", "memory"]);
export const MODEL_ROLE_LABELS = Object.freeze({
  subagent: "子代理",
  advisor: "顾问",
  memory: "记忆抽取",
});

export function modelRolesFile() {
  return process.env.OAW_MODEL_ROLES_FILE || path.join(APP_DATA_DIR, "集成", "model-roles.json");
}

function normalizeRoleModel(value) {
  if (value === null || value === undefined) return null;
  const text = String(typeof value === "object" ? value.model ?? "" : value ?? "").trim();
  if (!text) return null;
  const normalized = normalizeModelId(text);
  // 角色模型必须是可解析的 provider/model 标识；非法值按 null（跟随主模型）落盘。
  if (!normalized || !normalized.includes("/")) return null;
  return normalized;
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const rolesSource = source.roles && typeof source.roles === "object" ? source.roles : {};
  const roles = {};
  for (const key of MODEL_ROLE_KEYS) {
    roles[key] = { model: normalizeRoleModel(rolesSource[key]) };
  }
  return {
    version: 1,
    roles,
    updatedAt: source.updatedAt || null,
  };
}

export function readModelRoleConfig() {
  return normalizeConfig(readJsonFile(modelRolesFile(), { version: 1, roles: {} }));
}

/** 对外投影（无凭据可脱敏）：{ version, roles: { subagent: {model}, advisor: {model}, memory: {model} }, labels } */
export function publicModelRoleConfig(config = readModelRoleConfig()) {
  return {
    version: config.version,
    roles: config.roles,
    labels: { ...MODEL_ROLE_LABELS },
    defaults: Object.fromEntries(MODEL_ROLE_KEYS.map((key) => [key, "follow-main"])),
  };
}

/**
 * 保存角色模型配置。只接受已知角色；model 为 null/空表示跟随主模型。
 * @param {{roles?: object}} input
 * @param {{availableModels?: string[]}} [options] 传入时校验模型存在且启用
 */
export function saveModelRoleConfig(input = {}, { availableModels = null } = {}) {
  const current = readModelRoleConfig();
  const patch = input?.roles && typeof input.roles === "object" ? input.roles : {};
  const unknown = Object.keys(patch).filter((key) => !MODEL_ROLE_KEYS.includes(key));
  if (unknown.length) return { ok: false, error: `未知的模型角色：${unknown.join("、")}` };
  const available = Array.isArray(availableModels) ? new Set(availableModels) : null;
  const next = { ...current, roles: { ...current.roles } };
  for (const key of MODEL_ROLE_KEYS) {
    if (!(key in patch)) continue;
    const raw = patch[key];
    const rawModel = raw && typeof raw === "object" ? raw.model : raw;
    const model = normalizeRoleModel(rawModel);
    if (rawModel !== null && rawModel !== undefined && String(rawModel).trim() && !model) {
      return { ok: false, error: `${MODEL_ROLE_LABELS[key]}模型标识无效（需要 provider/model 格式）` };
    }
    if (model && available && !available.has(model)) {
      return { ok: false, error: `${MODEL_ROLE_LABELS[key]}模型不存在或未启用：${model}` };
    }
    next.roles[key] = { model };
  }
  next.updatedAt = new Date().toISOString();
  try {
    ensureDirectory(path.dirname(modelRolesFile()));
    atomicWriteJson(modelRolesFile(), next);
  } catch (error) {
    return { ok: false, error: `角色模型配置写入失败：${error?.message || error}` };
  }
  return { ok: true, config: publicModelRoleConfig(next) };
}

/**
 * 角色 → 模型标识解析（纯函数）。
 * 回退链：显式指定（如专家 Agent 的 model）→ 角色配置（受 modelRoles 开关门控）→ 主模型。
 * @returns {{modelKey: string|null, source: "explicit"|"role"|"main"|"none"}}
 */
export function resolveRoleModel(role, { explicit = null, config = null, mainModel = null, enabled = RUNTIME_FLAGS.modelRoles } = {}) {
  const explicitKey = normalizeRoleModel(explicit);
  if (explicitKey) return { modelKey: explicitKey, source: "explicit" };
  const key = MODEL_ROLE_KEYS.includes(role) ? role : "";
  if (key && enabled) {
    const cfg = config || readModelRoleConfig();
    const roleKey = normalizeRoleModel(cfg?.roles?.[key]);
    if (roleKey) return { modelKey: roleKey, source: "role" };
  }
  const mainKey = normalizeRoleModel(mainModel);
  if (mainKey) return { modelKey: mainKey, source: "main" };
  return { modelKey: null, source: "none" };
}

/** 按 provider/model 标识在运行时目录或本地模型缓存中找模型对象。 */
export function findModelByKey(modelKey, modelRuntime = null, storedModels = []) {
  const spec = normalizeRoleModel(modelKey);
  if (!spec) return null;
  const separator = spec.indexOf("/");
  const provider = spec.slice(0, separator);
  const id = spec.slice(separator + 1);
  const fromRuntime = typeof modelRuntime?.getModel === "function" ? modelRuntime.getModel(provider, id) : null;
  if (fromRuntime) return fromRuntime;
  return (Array.isArray(storedModels) ? storedModels : []).find((item) => item?.provider === provider && item?.id === id) || null;
}

/** 从模型配置/缓存汇总可用模型 key（provider/id），供设置接口校验与前端下拉兜底。 */
export function listConfiguredModelKeys({ modelsConfig = null, modelsStore = null } = {}) {
  const keys = new Set();
  const collect = (providers) => {
    for (const [provider, value] of Object.entries(providers || {})) {
      if (value?.enabled === false) continue;
      for (const model of Array.isArray(value?.models) ? value.models : []) {
        if (model?.enabled === false) continue;
        const id = normalizeModelId(model?.id);
        if (!id) continue;
        keys.add(`${model?.provider || provider}/${id}`);
      }
    }
  };
  collect(modelsConfig?.providers);
  collect(modelsStore);
  return [...keys];
}
