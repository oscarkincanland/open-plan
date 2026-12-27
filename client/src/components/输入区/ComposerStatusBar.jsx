import React from "react";
import { formatTokenCount } from "../../运行轨迹.js";

/**
 * 输入卡下方用量状态栏（方案 2026-12-04-001 §1.2；口径修正 2026-12-07-006 §4.1）。
 *
 * 只做展示：数字全部由 ChatPanel 从既有事件派生后传入，**取不到就留空**——
 * 不用 0 冒充、不做估算。发送按钮与上下文圆环都在输入栏工具条，本组件不含按钮。
 *
 * 口径：
 * - 输入 / 输出 / 缓存命中分开展示，避免把整段上下文（含缓存）误读成「本轮生成量」；
 * - `turnTotal` 只进 tooltip，并注明含缓存读/写、不等于生成量；
 * - token/s 是整轮平均，分母含工具停顿（provider 级纯生成时间当前拿不到）。
 */

function formatTtft(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "";
  return `${(value / 1000).toFixed(1)}s`;
}

function formatCount(value) {
  if (!Number.isFinite(value) || value < 0) return "";
  return formatTokenCount(value);
}

export default function ComposerStatusBar({
  ttftMs = null,
  tokensPerSec = null,
  cacheHitRatio = null,
  turnInput = null,
  turnOutput = null,
  turnCacheRead = null,
  turnTotal = null,
  className = "",
}) {
  const ttft = formatTtft(ttftMs);
  const speed = Number.isFinite(tokensPerSec) && tokensPerSec > 0 ? Math.round(tokensPerSec) : null;
  const cacheHit = Number.isFinite(cacheHitRatio) ? Math.round(cacheHitRatio * 100) : null;
  const input = formatCount(turnInput);
  const output = formatCount(turnOutput);
  const cacheRead = formatCount(turnCacheRead);
  const total = Number.isFinite(turnTotal) && turnTotal > 0 ? formatTokenCount(turnTotal) : "";
  const turnTitle = total
    ? `本轮合计 ${total} tokens（输入 + 输出 + 缓存读 + 缓存写，含缓存，不等于生成量）`
    : "本轮用量";

  return (
    <div className={`composer-status-bar ${className}`.trim()} role="group" aria-label="本轮用量">
      {ttft && <span className="csb-item csb-ttft">TTFT <b>{ttft}</b></span>}
      {speed != null && (
        <span className="csb-item csb-speed" title="整轮平均输出速度；分母含工具调用与思考停顿，不是纯生成速度">
          <b>{speed}</b> token/s
        </span>
      )}
      {cacheHit != null && <span className="csb-item csb-cache">缓存命中 <b>{cacheHit}%</b></span>}
      {(input || output) && (
        <span className="csb-item csb-turn" title={turnTitle}>
          本轮
          {input && <> 输入 <b>{input}</b></>}
          {output && <> · 输出 <b>{output}</b></>}
          {!input && cacheRead && <> · 缓存读 <b>{cacheRead}</b></>}
        </span>
      )}
    </div>
  );
}
