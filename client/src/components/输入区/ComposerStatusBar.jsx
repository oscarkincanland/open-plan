import React from "react";
import { formatTokenCount } from "../../运行轨迹.js";

/**
 * 输入卡下方用量状态栏（方案 2026-12-04-001 §1.2）。
 *
 * 只做展示：数字全部由 ChatPanel 从既有事件派生后传入，**取不到就留空**——
 * 不用 0 冒充、不做估算。发送按钮与上下文圆环都在输入栏工具条，本组件不含按钮。
 *
 * 实时性：TTFT 在首个正文 delta 后即可显示；token/s、缓存命中、本轮 tok 在
 * 每个回合结束（agent_turn_end）时并入本轮，run_finished 兜底收口。
 */

function formatTtft(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "";
  return `${(value / 1000).toFixed(1)}s`;
}

export default function ComposerStatusBar({
  ttftMs = null,
  tokensPerSec = null,
  cacheHitRatio = null,
  turnTokens = null,
  className = "",
}) {
  const ttft = formatTtft(ttftMs);
  const speed = Number.isFinite(tokensPerSec) && tokensPerSec > 0 ? Math.round(tokensPerSec) : null;
  const cacheHit = Number.isFinite(cacheHitRatio) ? Math.round(cacheHitRatio * 100) : null;
  const tokens = Number.isFinite(turnTokens) && turnTokens > 0 ? formatTokenCount(turnTokens) : "";

  return (
    <div className={`composer-status-bar ${className}`.trim()} role="group" aria-label="本轮用量">
      {ttft && <span className="csb-item csb-ttft">TTFT <b>{ttft}</b></span>}
      {speed != null && <span className="csb-item csb-speed"><b>{speed}</b> token/s</span>}
      {cacheHit != null && <span className="csb-item csb-cache">缓存命中 <b>{cacheHit}%</b></span>}
      {tokens && <span className="csb-item csb-turn">本轮 <b>{tokens}</b> tok</span>}
    </div>
  );
}
