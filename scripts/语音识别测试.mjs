#!/usr/bin/env node
/**
 * 语音输入测试（2026-12-08）。
 *
 * 背景：Electron 33 的 webkitSpeechRecognition 依赖 Google 在线服务，start() 返回
 * network；桌面端必须走本机 Windows System.Speech。本测试验证：
 *   1. 服务端本地识别模块与回环路由存在；
 *   2. 客户端优先调用 /api/voice/status + /api/voice/transcribe，Web Speech 只兜底；
 *   3. Windows 环境下识别器可用，并用合成 WAV 走通一次识别（不依赖真人麦克风）。
 *
 * 用法: node scripts/语音识别测试.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { voiceRecognitionStatus, transcribeVoice } from "../server/语音识别.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
let failed = 0;
function ok(msg) { console.log(`  ✓ ${msg}`); }
function bad(msg) { console.error(`  ✗ ${msg}`); failed = 1; }
function test(name, fn) {
  try { fn(); ok(name); } catch (error) { bad(`${name}: ${error?.message || error}`); }
}

const server = read("server/语音识别.mjs");
const script = read("server/语音识别.ps1");
const index = read("server/index.mjs");
const api = read("client/src/api.js");
const voice = read("client/src/components/输入区/语音输入按钮.jsx");

console.log("语音识别测试");

console.log("\n▶ 服务端本地识别");
test("Windows System.Speech 脚本与识别器列表", () => {
  assert.match(script, /System\.Speech/, "脚本未加载 System.Speech");
  assert.match(script, /SetInputToDefaultAudioDevice/, "脚本未使用默认麦克风");
  assert.match(script, /DictationGrammar/, "脚本未加载听写语法");
  assert.match(script, /\$List/, "脚本缺少识别器列表模式");
  assert.match(server, /voiceRecognitionStatus/, "缺少状态查询");
  assert.match(server, /transcribeVoice/, "缺少识别入口");
  assert.match(server, /no-zh-recognizer|zh-cn/, "未校验中文识别器");
});

test("只对本机回环开放，且一次只录一个", () => {
  assert.match(index, /app\.get\("\/api\/voice\/status"/, "缺少状态路由");
  assert.match(index, /app\.post\("\/api\/voice\/transcribe"/, "缺少识别路由");
  assert.match(index, /isLoopbackRequest/, "缺少回环校验");
  assert.match(index, /loopback-only/, "回环外请求未拒绝");
  assert.match(server, /if \(recording\) return \{ ok: false, error: "busy" \}/, "缺少并发录音锁");
});

test("低置信度噪声不写入草稿", () => {
  assert.match(server, /confidence < 0\.1/, "缺少低置信度过滤");
  assert.match(server, /low-confidence/, "缺少 low-confidence 结果");
  assert.match(voice, /low-confidence/, "客户端未提示低置信度");
});

console.log("\n▶ 客户端接线");
test("本机优先本地识别，Web Speech 兜底", () => {
  assert.match(voice, /voiceRecognitionStatus/, "客户端未查询本地识别状态");
  assert.match(voice, /voiceTranscribe/, "客户端未调用本地识别");
  assert.match(voice, /isLocalHost/, "客户端未判断本机形态");
  assert.match(voice, /startWebSpeech/, "缺少 Web Speech 兜底");
  assert.match(voice, /Electron/, "Electron 无在线语音服务时未直接说明原因");
  assert.match(api, /voiceRecognitionStatus/, "api.js 缺少语音状态出口");
  assert.match(api, /voiceTranscribe/, "api.js 缺少语音识别出口");
  assert.doesNotMatch(voice, /fetch\(/, "语音组件不应绕过 api.js 直接 fetch");
});

console.log("\n▶ 本机识别实测");
async function runtime() {
  if (process.platform !== "win32") {
    console.log("  - 非 Windows：跳过 System.Speech 实测");
    return;
  }
  const status = await voiceRecognitionStatus({ force: true });
  assert.equal(status.available, true, `本机中文识别器不可用：${JSON.stringify(status)}`);
  ok(`识别器可用：${status.recognizers.map((item) => `${item.culture}/${item.name}`).join("、")}`);

  const wav = path.join(os.tmpdir(), `oaw-asr-test-${process.pid}-${Date.now()}.wav`);
  const quote = (value) => String(value).replace(/'/g, "''");
  const synth = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${quote(wav)}'); $s.Speak('你好，测试语音输入'); $s.Dispose()`;
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", synth], { timeout: 20_000 });
    const result = await transcribeVoice({ wavPath: wav, timeoutSeconds: 6 });
    assert.equal(result.ok, true, `合成音频识别失败：${JSON.stringify(result)}`);
    assert.ok(String(result.text || "").length >= 2, "识别结果为空");
    ok(`合成音频识别：${result.text}（置信度 ${Number(result.confidence).toFixed(2)}）`);
  } finally {
    try { fs.unlinkSync(wav); } catch {}
  }
}

try {
  await runtime();
} catch (error) {
  bad(`本机识别实测：${error?.message || error}`);
}

if (failed) {
  console.error("\n✗ 语音识别测试存在失败");
  process.exitCode = 1;
} else {
  console.log("\n✓ 语音识别测试全部通过");
}
