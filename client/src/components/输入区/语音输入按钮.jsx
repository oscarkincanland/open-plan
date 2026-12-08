import React, { useEffect, useRef, useState } from "react";
import Icon from "../Icon.jsx";
import 提示气泡 from "../提示气泡.jsx";
import { voiceRecognitionStatus, voiceTranscribe } from "../../api.js";

/**
 * 语音输入按钮（2026-12-08 用户新增；同日改为本地优先）。
 *
 * 1) 本机/桌面形态：优先调用服务端本地识别（Windows `System.Speech`，离线）。
 *    因为 Electron 33 的 `webkitSpeechRecognition` 依赖 Google 在线服务，
 *    直接 start() 会返回 `network`，桌面端不能只靠 Web Speech。
 * 2) 浏览器/远程形态：本地识别不可用时退回 Web Speech API。
 * 3) 两者都不可用/失败时明确报错，不伪造“正在听”。
 *
 * 最终文本通过 `onTranscript` 追加到草稿；中间结果不写入。
 */
function recognitionCtor() {
  if (typeof window === "undefined") return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function isLocalHost() {
  if (typeof window === "undefined") return false;
  return ["127.0.0.1", "localhost", "::1"].includes(window.location.hostname);
}

function webSpeechErrorText(code) {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "麦克风权限被拒绝，请在系统/浏览器设置中允许麦克风后重试";
    case "audio-capture":
      return "没有找到可用麦克风，请检查设备后重试";
    case "no-speech":
      return "没有识别到语音，请靠近麦克风后重试";
    case "network":
      return "语音识别服务不可达（Electron 内置语音识别依赖在线服务，建议使用本地识别）";
    case "language-not-supported":
      return "当前语音服务不支持中文识别";
    default:
      return `语音识别失败：${code || "未知错误"}`;
  }
}

function localSpeechErrorText(code) {
  switch (code) {
    case "no-recognizer":
    case "no-zh-recognizer":
      return "当前系统未安装中文语音识别组件，请在 Windows 设置中安装中文语音包";
    case "no-speech":
      return "没有识别到语音，请靠近麦克风后重试";
    case "low-confidence":
      return "没有听清，请靠近麦克风、放慢语速后重试";
    case "busy":
      return "上一次语音识别还没结束，请稍候";
    case "not-windows":
      return "当前系统不支持本地语音识别";
    case "powershell-failed":
      return "本地语音识别组件启动失败，请检查 Windows 语音识别与麦克风权限";
    default:
      return `语音识别失败：${code || "未知错误"}`;
  }
}

export default function 语音输入按钮({
  disabled = false,
  onTranscript,
  onError,
  lang = "zh-CN",
}) {
  const [phase, setPhase] = useState("idle"); // idle | preparing | listening
  const recognitionRef = useRef(null);
  const busy = phase !== "idle";
  const supportedWebSpeech = Boolean(recognitionCtor());

  useEffect(() => () => {
    try { recognitionRef.current?.abort(); } catch {}
    recognitionRef.current = null;
  }, []);

  const stopWebSpeech = () => {
    try { recognitionRef.current?.stop(); } catch {}
  };

  const startWebSpeech = () => {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      onError?.(isLocalHost()
        ? "本地语音识别不可用，且当前内核不支持 Web Speech"
        : "当前环境不支持语音识别（需要 Chromium/Edge 的语音识别能力）");
      setPhase("idle");
      return;
    }
    let recognition;
    try {
      recognition = new Ctor();
    } catch (error) {
      setPhase("idle");
      onError?.(`语音识别初始化失败：${error?.message || error}`);
      return;
    }
    recognition.lang = lang;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.onstart = () => setPhase("listening");
    recognition.onresult = (event) => {
      let finalText = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        if (!result?.isFinal) continue;
        finalText += String(result[0]?.transcript || "");
      }
      const text = finalText.replace(/\s+/g, " ").trim();
      if (text) onTranscript?.(text);
    };
    recognition.onerror = (event) => {
      const code = String(event?.error || "");
      setPhase("idle");
      if (code === "aborted") return;
      onError?.(webSpeechErrorText(code));
    };
    recognition.onend = () => {
      setPhase("idle");
      recognitionRef.current = null;
    };
    recognitionRef.current = recognition;
    try {
      recognition.start();
    } catch (error) {
      setPhase("idle");
      recognitionRef.current = null;
      onError?.(`语音识别启动失败：${error?.message || error}`);
    }
  };

  const start = async () => {
    if (disabled) return;
    if (busy) {
      if (recognitionRef.current) stopWebSpeech();
      return;
    }
    if (isLocalHost()) {
      setPhase("preparing");
      let localReason = "";
      try {
        const status = await voiceRecognitionStatus();
        if (status?.available) {
          setPhase("listening");
          const result = await voiceTranscribe(8);
          setPhase("idle");
          if (result?.ok && result.text) {
            onTranscript?.(String(result.text).trim());
          } else {
            onError?.(localSpeechErrorText(result?.error));
          }
          return;
        }
        localReason = String(status?.reason || "");
      } catch {}
      setPhase("idle");
      // Electron 的 Web Speech 没有可用在线服务，本地识别不可用时直接说明原因，
      // 不要再让用户等一次必然失败的 network 错误。
      if (localReason && /Electron/i.test(navigator.userAgent)) {
        onError?.(localSpeechErrorText(localReason));
        return;
      }
      // 浏览器形态：继续走 Web Speech。
    }
    startWebSpeech();
  };

  const label = phase === "preparing"
    ? "正在准备本地麦克风…"
    : phase === "listening"
      ? (recognitionRef.current ? "正在听，点击停止" : "正在听，请说话（说完稍等）")
      : supportedWebSpeech
        ? "语音输入（本机优先，中文）"
        : "语音输入（点击尝试）";

  return (
    <提示气泡 label={label}>
      <button
        type="button"
        className={`ct-btn voice-input-btn ${phase === "listening" ? "listening" : ""} ${phase === "preparing" ? "preparing" : ""}`.trim()}
        data-ui-id="voice-input"
        aria-label={label}
        aria-pressed={phase === "listening"}
        title={label}
        disabled={disabled || phase === "preparing"}
        onClick={() => void start()}
      >
        <Icon name="mic" size={14} />
      </button>
    </提示气泡>
  );
}
