import React from "react";
import Icon from "./Icon.jsx";
import { CONVERSATION_MODES, MODE_META } from "../对话模式.js";

/**
 * 对话工作模式切换（Chat / Work / Review）。
 *
 * 2026-12-08 用户要求从输入栏工具条移到侧栏品牌行（图三红框位置）；
 * 侧栏收起时由 App 顶栏渲染 compact 兜底，保证模式入口不消失。
 * `compact` 只留图标 + title/aria，不显示文字。
 */
export default function 对话模式切换({
  mode = "chat",
  onChange,
  compact = false,
  disabled = false,
  className = "",
}) {
  const activeMode = CONVERSATION_MODES.includes(mode) ? mode : "chat";
  return (
    <div
      className={`conversation-mode-switch ${compact ? "is-compact" : ""} ${className}`.trim()}
      role="group"
      aria-label="对话工作模式"
    >
      {CONVERSATION_MODES.map((id) => {
        const meta = MODE_META[id];
        const active = activeMode === id;
        return (
          <button
            key={id}
            type="button"
            className={`conversation-mode-option ${id === "agent" ? "work" : id === "review" ? "review" : ""} ${active ? "active" : ""}`.trim()}
            aria-pressed={active}
            aria-label={meta.title}
            title={meta.title}
            disabled={disabled}
            onClick={() => { if (!active) onChange?.(id); }}
          >
            <Icon name={meta.icon} size={12} />
            <span>{meta.label}</span>
          </button>
        );
      })}
    </div>
  );
}
