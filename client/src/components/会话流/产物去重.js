import { normalizeArtifactPath } from "../../产物类型.js";

/** 产物/改动路径统一去重键：反斜杠归一、忽略大小写（Windows 工作区常见）。 */
export function artifactDedupeKey(value) {
  return normalizeArtifactPath(value).toLowerCase();
}

/**
 * 同一批文件同时出现在「本轮产物」与「本轮文件变更」时，把已在产物卡里展示过的
 * 变更从改动卡中剔除，只留未展示的改动；全部重合时由 ArtifactCard 头部承接
 * 「查看 diff」入口，不再重复渲染第二张文件卡。
 *
 * 仅影响展示列表，不改动传入的 change 对象，也不触碰审批/错误提示/操作回调。
 */
export function splitChangesAgainstArtifacts(changes = [], artifacts = []) {
  const artifactKeys = new Set(
    (Array.isArray(artifacts) ? artifacts : [])
      .map((item) => artifactDedupeKey(item?.path || item?.relativePath))
      .filter(Boolean),
  );
  const uniqueChanges = [];
  const duplicateChanges = [];
  const seen = new Set();
  for (const change of Array.isArray(changes) ? changes : []) {
    const rawPath = change?.path || change?.relativePath || "";
    const key = artifactDedupeKey(rawPath);
    if (!key) { uniqueChanges.push(change); continue; }
    if (seen.has(key)) continue;
    seen.add(key);
    if (artifactKeys.has(key)) duplicateChanges.push(change);
    else uniqueChanges.push(change);
  }
  return {
    uniqueChanges,
    duplicateChanges,
    duplicateCount: duplicateChanges.length,
    totalCount: uniqueChanges.length + duplicateChanges.length,
    allDuplicate: duplicateChanges.length > 0 && uniqueChanges.length === 0,
  };
}
