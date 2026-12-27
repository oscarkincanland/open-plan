/**
 * 任务通知（ZCode 常规页对齐 P2，计划 2026-12-13-001）。
 *
 * 只在窗口处于后台时提醒，避免用户正看着对话却被系统通知和提示音打断。
 * 设置沿用 `oaw_settings`：taskNotifications（默认开）、notificationSound（默认关）。
 * 声音用 WebAudio 合成两声短提示音，不引入音频资源文件。
 */
const SETTINGS_KEY = "oaw_settings";

function readSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function playTone() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    if (ctx.state === "suspended") void ctx.resume?.();
    const now = ctx.currentTime;
    for (const [freq, offset] of [[880, 0], [660, 0.16]]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.12, now + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.13);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.15);
    }
    window.setTimeout(() => { try { void ctx.close(); } catch {} }, 800);
  } catch {}
}

/**
 * 一轮任务结束时的提醒入口（App.handleRunFinished）。
 * 取消/中止不提醒；窗口可见时不提醒。
 */
export function notifyRunFinished(result = {}) {
  const status = String(result.status || "completed").toLowerCase();
  if (["cancelled", "aborted"].includes(status)) return;
  if (typeof document === "undefined" || document.visibilityState !== "hidden") return;
  const settings = readSettings();
  const ok = ["completed", "success"].includes(status);
  if (settings.notificationSound === true) playTone();
  if (settings.taskNotifications === false) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const notification = new Notification(ok ? "规聚 · 任务完成" : "规聚 · 任务未完成", {
      body: ok ? "当前会话的一轮任务已结束，点击返回查看结果。" : "当前会话的一轮任务失败或中断，点击查看原因。",
      tag: `oaw-run-${result.runId || "latest"}`,
      // 声音由 notificationSound 单独控制，避免系统音与提示音叠加。
      silent: true,
    });
    notification.onclick = () => {
      try {
        window.focus();
        notification.close();
      } catch {}
    };
  } catch {}
}
