import React from "react";
import Icon from "./Icon.jsx";
import 子代理头像 from "./子代理头像.jsx";

/**
 * 子 Agent 的身份位图标（方案 2026-12-15-005）。
 *
 * 专家派发时事件会带 `agentIcon/agentColor`：优先显示专家自己的图标（实色方底 + 白色字形，
 * 与智能体广场 `.agent-icon` 同族）；普通派发没有专家图标时回落到角色头像。
 * 卡片、详情面板、输入区状态条三处共用，避免各写一份判断。
 */
export default function 子代理身份图标({
  role = "scout",
  state = "",
  agentIcon = "",
  agentColor = "",
  size = 18,
  className = "",
}) {
  const icon = String(agentIcon || "").trim();
  if (!icon) {
    return <子代理头像 role={role} size={size} state={state} className={className} />;
  }
  const px = Math.max(12, Number(size) || 18);
  return (
    <span
      className={`subagent-identity ${className}`.trim()}
      data-agent-icon={icon}
      style={{ width: px, height: px, background: agentColor || "var(--accent)" }}
      aria-hidden="true"
    >
      <Icon name={icon} size={Math.max(10, Math.round(px * 0.62))} />
    </span>
  );
}
