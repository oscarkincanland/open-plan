/**
 * 冲突副本识别（批次 2 / A2）。
 *
 * 命名口径必须与 server/文件版本.mjs 的 conflictCopyPath 一致：
 *   base.conflict-<runId 清洗后末 8 位>[-序号].ext
 * runId 形如 `run_<uuid>`，清洗保留字母数字与 `-`，因此后缀可能含连字符；
 * 同一目标多次冲突会追加 `-2`、`-3`，原始扩展名保留在最后。
 *
 * 只做名称判定，不改图标组件（共用图标组件被产物卡与预览使用，
 * 在那一层加特例会污染其它场景）。
 */

const CONFLICT_COPY = /\.conflict-[0-9a-zA-Z_-]{1,8}(?:-\d+)?(?=\.|$)/;

export const CONFLICT_COPY_HINT = "与另一会话并发写入冲突时自动备份，确认内容后可删除";

/** 文件名是否为并发写入产生的冲突副本。 */
export function isConflictCopyName(name) {
  const value = String(name || "").trim();
  if (!value) return false;
  return CONFLICT_COPY.test(value);
}
