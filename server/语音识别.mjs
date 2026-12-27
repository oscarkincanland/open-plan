/**
 * 本地语音识别（2026-12-08）。
 *
 * Electron 33 的 `webkitSpeechRecognition` 依赖 Google 在线语音服务，桌面壳
 * 没有对应 API key，调用会直接返回 `network`。这里在 Windows 上用系统自带的
 * `System.Speech` 做一次离线听写，作为本机桌面/本机浏览器的优先通道；
 * Web Speech 仅作为浏览器兜底。
 *
 * 只在本机回环请求上暴露（路由层校验），不把服务器所在机器的麦克风暴露给远程页面。
 * 一次只允许一个录音，避免并发抢占默认输入设备。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "语音识别.ps1");
const IS_WINDOWS = process.platform === "win32";
const STATUS_TTL_MS = 60_000;

let statusCache = null;
let statusCachedAt = 0;
let recording = false;

function parseJsonOutput(stdout, stderr) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.startsWith("{")) continue;
    try { return JSON.parse(line); } catch {}
  }
  const detail = String(stderr || "").trim();
  throw new Error(detail || "语音识别进程没有返回 JSON");
}

async function runPowerShell(args, timeoutMs) {
  const { stdout, stderr } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT_PATH, ...args],
    { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, encoding: "utf8" },
  );
  return parseJsonOutput(stdout, stderr);
}

/** 查询本机是否有可用的中文语音识别器；非 Windows 返回 unsupported。 */
export async function voiceRecognitionStatus({ force = false } = {}) {
  if (!IS_WINDOWS) {
    return { available: false, platform: process.platform, reason: "not-windows", recognizers: [] };
  }
  if (!force && statusCache && Date.now() - statusCachedAt < STATUS_TTL_MS) return statusCache;
  try {
    const data = await runPowerShell(["-List"], 12_000);
    const recognizers = Array.isArray(data?.recognizers) ? data.recognizers : [];
    const available = recognizers.some((item) => String(item?.culture || "").toLowerCase() === "zh-cn");
    statusCache = {
      available,
      platform: "win32",
      reason: available ? "" : "no-zh-recognizer",
      recognizers,
    };
    statusCachedAt = Date.now();
    return statusCache;
  } catch (error) {
    statusCache = {
      available: false,
      platform: "win32",
      reason: "powershell-failed",
      error: String(error?.message || error),
      recognizers: [],
    };
    statusCachedAt = Date.now();
    return statusCache;
  }
}

/**
 * 录一次语音并返回最终文本。
 * `wavPath` 只给测试用（用合成音频验证识别器），生产调用不传，使用默认麦克风。
 */
export async function transcribeVoice({ timeoutSeconds = 8, wavPath = "" } = {}) {
  if (!IS_WINDOWS) return { ok: false, error: "not-windows" };
  if (recording) return { ok: false, error: "busy" };
  recording = true;
  const seconds = Math.max(3, Math.min(15, Number(timeoutSeconds) || 8));
  try {
    const args = ["-TimeoutSeconds", String(seconds), "-Culture", "zh-CN"];
    if (wavPath) args.push("-WavPath", String(wavPath));
    const data = await runPowerShell(args, (seconds + 10) * 1000);
    if (!data?.ok) return { ok: false, error: String(data?.error || "no-speech") };
    const text = String(data.text || "").replace(/\s+/g, " ").trim();
    if (!text) return { ok: false, error: "no-speech" };
    const confidence = Number(data.confidence) || 0;
    // 默认麦克风会把环境噪声识别成低置信度短语（实测 0.002 的“窝儿哪儿”），
    // 低于阈值不写入草稿，避免把噪声当指令。
    if (confidence < 0.1) return { ok: false, error: "low-confidence", confidence };
    return { ok: true, text, confidence };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  } finally {
    recording = false;
  }
}
