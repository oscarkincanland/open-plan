/**
 * 产物快照（2026-11-29）。
 *
 * 为什么需要：验收与 OfficeCLI 检查都直接读产物原件，而这份文件很可能正被 Word / WPS 打开——
 * 实测 run_58a456ed（2026-11-29）四项验收检查全部 `io_error: ... being used by another process`，
 * 整份产物被迫降级成 manual_review；同一次检查里 `view issues` 的 resident 句柄还会让紧接着的
 * `validate` 失败。读共享（Word 默认）下复制是可行的，因此统一改成「先复制、再在副本上检查」。
 *
 * 只复制一次、用完即删；复制失败时抛出带 ARTIFACT_BUSY 的可读错误，由调用方转成明确提示，
 * 不再伪装成"检查结果不确定"。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ARTIFACT_BUSY_CODE = "ARTIFACT_BUSY";

/** 判断是否"文件被其他程序占用"类错误（跨中英文 Windows 文案）。 */
export function isArtifactBusyError(error) {
  if (error?.code === ARTIFACT_BUSY_CODE) return true;
  return /being used by another process|正由另一进程使用|另一个程序正在使用|EPERM|EBUSY/i.test(String(error?.message || ""));
}

/**
 * 创建产物副本。
 * @returns {{path:string, dir:string, cleanup:() => void}}
 * @throws {Error & {code:"ARTIFACT_BUSY"}} 文件不存在或无法读取
 */
export function createArtifactSnapshot(file) {
  const source = String(file || "");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oaw-artifact-"));
  const target = path.join(dir, `artifact${path.extname(source) || ""}`);
  try {
    fs.copyFileSync(source, target);
  } catch (error) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    const wrapped = new Error(
      `产物正被其他程序占用或不可读（${path.basename(source) || "未知文件"}）：${String(error?.message || error).slice(0, 200)}`,
    );
    wrapped.code = ARTIFACT_BUSY_CODE;
    wrapped.cause = error;
    throw wrapped;
  }
  return {
    path: target,
    dir,
    cleanup() {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
}
