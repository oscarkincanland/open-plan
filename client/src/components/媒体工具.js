// v0.13.8 音视频附件与大小约束的纯逻辑（无 JSX，供 ChatPanel 与测试共用）：
// 附件白名单扩展音视频（mp4/webm/mov、mp3/wav/m4a）；音视频不作为图片进模型，
// 作为附件暂存、由 Agent 通过工作区读取；单文件上限 100MB，超限提示不阻塞输入。
export const ATTACHMENT_SIZE_LIMIT = 100 * 1024 * 1024;
export const ATTACHMENT_ALLOWED_EXT = /\.(docx|xlsx|pptx|md|markdown|txt|pdf|html|htm|csv|json|mp4|webm|mov|mp3|wav|m4a)$/i;
const AUDIO_EXT = /\.(mp3|wav|m4a)$/i;
const VIDEO_EXT = /\.(mp4|webm|mov)$/i;

// 从 paste 事件取所有文件（图片与非图片）：优先 clipboardData.items（带 getAsFile），
// 回退 clipboardData.files。纯文本粘贴两者均为空，交回浏览器默认行为。
// Windows 浏览器把「资源管理器复制的文件」放进 files/items（kind=file），因此
// Word/PPT/Excel 可直接 Ctrl+V 进输入框；后续仍由 handleFiles 按白名单与上限分流。
export function clipboardFiles(event) {
  const data = event?.clipboardData;
  if (!data) return [];
  const fromItems = Array.from(data.items || [])
    .filter((item) => item?.kind === "file")
    .map((item) => item.getAsFile?.())
    .filter(Boolean);
  if (fromItems.length) return fromItems;
  return Array.from(data.files || []);
}

// 媒体分类：video / audio / document（图片走 images 通道，不经过这里）
export function mediaKindFor(name = "") {
  const value = String(name || "");
  if (VIDEO_EXT.test(value)) return "video";
  if (AUDIO_EXT.test(value)) return "audio";
  return "document";
}

// 附件卡片大小展示（B/KB/MB/GB，保留一位小数）
export function formatBytes(size) {
  const n = Number(size);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(1)}GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${n}B`;
}
