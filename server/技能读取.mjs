/**
 * skill_read 安全读取与依赖未知状态回退（批次四 F-VI-3）。
 *
 * 读取失败不允许抛出裸 ENOENT 中断工具流：返回可读错误 + 建议，由调用方清目录缓存并提示；
 * 依赖预检异常不再假装 ready，而是明确的 unknown 状态，且不阻断技能正文读取。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { skillRootCandidates } from "./资源发现.mjs";

export function readSkillFile(skill = {}, { reader = (file) => fs.readFileSync(file, "utf8") } = {}) {
  const target = String(skill?.path || "").trim();
  const name = String(skill?.name || "").trim();
  if (!target) {
    return { ok: false, code: "SKILL_PATH_MISSING", error: `读取 Skill「${name || "未知"}」失败：技能路径为空` };
  }
  try {
    const raw = reader(target);
    return { ok: true, raw: String(raw ?? "") };
  } catch (error) {
    const code = String(error?.code || "SKILL_READ_FAILED");
    const reason = String(error?.message || error || "未知错误");
    return { ok: false, code, error: `读取 Skill「${name || "未知"}」失败（${code}）：${reason}；请确认技能文件存在且可读。` };
  }
}

/**
 * 在目录扫描已因缺失 SKILL.md 而丢弃该技能时，仍定位对应入口路径；
 * 供 skills_read 区分“技能不存在”（未找到）与“文件存在但读取失败/被删除”（可读错误）。
 */
export function locateUnlistedSkillPath(name = "", {
  workspace = "",
  agentDir = "",
  userProfile = process.env.USERPROFILE || os.homedir(),
  projectDir = "",
} = {}) {
  const key = String(name || "").trim().toLowerCase();
  if (!key) return "";
  for (const root of skillRootCandidates({ agentDir, projectDir, userProfile, workspace })) {
    let entries = [];
    try { entries = fs.readdirSync(root.path, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const lower = entry.name.toLowerCase();
      if (entry.isDirectory() && lower === key) return path.join(root.path, entry.name, "SKILL.md");
      if (entry.isFile() && lower.endsWith(".md") && lower.slice(0, -3) === key) return path.join(root.path, entry.name);
    }
  }
  return "";
}

export function formatSkillUnknownDepsNotice(reason = "") {
  const detail = String(reason || "依赖预检异常").replace(/\s+/g, " ").trim().slice(0, 300) || "依赖预检异常";
  const safe = detail.replace(/"/g, "'");
  return [
    "",
    "",
    `<skill_requires status="unknown" reason="${safe}">`,
    "依赖预检暂时不可用（状态未知，不阻断技能说明的读取与使用）；不要自行执行 pip/npm 安装，按技能说明谨慎尝试并明确告知用户依赖状态未知。",
    "</skill_requires>",
  ].join("\n");
}
