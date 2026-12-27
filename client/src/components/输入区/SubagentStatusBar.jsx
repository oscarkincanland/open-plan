import React, { useEffect, useRef, useState } from "react";
import Icon from "../Icon.jsx";
import 子代理身份图标 from "../子代理身份图标.jsx";
import { isSubagentTerminal, subagentRoleLabel, subagentStatusLabel } from "../../会话流/子代理概览.js";

/**
 * 输入框上方的子 Agent 状态条（方案 2026-12-15-005，对标 ZCode 的 Agent 总览）。
 *
 * 只做展示：数据由 ChatPanel 用 `collectSubagentStripItems(messages)` 算好后传入。
 * - 运行中默认展开，能看到每个 Agent 当前在干什么；
 * - 全部结束后自动收起成一行「子 Agent N · 全部结束」，点开可回看；
 * - 点击任意 chip → onOpen(block)，由上层打开右侧「子代理详情」完整过程；
 * - 无子 Agent 时返回 null，不占输入区高度。
 */
function activityTextOf(item) {
  const status = String(item?.status || "");
  if (status === "running") return String(item?.activity || "").trim() || "执行中";
  if (status === "planned") return String(item?.activity || "").trim() || "已编排，等待执行";
  return subagentStatusLabel(status);
}

export default function SubagentStatusBar({ items = [], running = false, onOpen = null }) {
  const list = Array.isArray(items) ? items : [];
  const [open, setOpen] = useState(() => Boolean(running));
  const prevRunningRef = useRef(Boolean(running));
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = Boolean(running);
    // 运行开始展开、运行结束自动收起；用户手动开合在当前挂载内优先（由 open 状态保留）。
    if (running) setOpen(true);
    else if (wasRunning) setOpen(false);
  }, [running]);
  if (!list.length) return null;

  const activeCount = list.filter((item) => !isSubagentTerminal(item.status)).length;
  const headText = activeCount
    ? `子 Agent ${list.length} · ${activeCount} 进行中`
    : `子 Agent ${list.length} · 全部结束`;

  return (
    <div className="subagent-strip" data-subagent-strip={list.length} role="group" aria-label="子 Agent 状态">
      <button
        type="button"
        className="subagent-strip-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-label={`${headText}，${open ? "收起" : "展开"}列表`}
      >
        <Icon name="flow" size={12} />
        <span className="subagent-strip-title">{headText}</span>
        <span className={`subagent-strip-chevron${open ? " open" : ""}`}><Icon name="chevronRight" size={12} /></span>
      </button>
      {open && (
        <div className="subagent-strip-list">
          {list.map((item) => {
            const roleLabel = subagentRoleLabel(item.role);
            const nameLabel = item.name || roleLabel;
            const activity = activityTextOf(item);
            const terminal = isSubagentTerminal(item.status);
            const title = [
              item.name ? `${item.name}（${roleLabel}）` : roleLabel,
              subagentStatusLabel(item.status),
              String(item.block?.task || "").replace(/\s+/g, " ").slice(0, 200),
            ].filter(Boolean).join(" · ");
            return (
              <button
                key={item.id}
                type="button"
                className={`subagent-chip ${item.status || "running"}${terminal ? " is-terminal" : ""}`}
                data-subagent-id={item.id}
                data-status={item.status || "running"}
                data-agent-icon={item.agentIcon || undefined}
                title={title}
                aria-label={`${nameLabel}：${subagentStatusLabel(item.status)}${activity ? `，${activity}` : ""}。点击查看完整过程`}
                onClick={() => onOpen?.(item.block)}
              >
                <子代理身份图标
                  role={item.role}
                  state={item.status}
                  agentIcon={item.agentIcon}
                  agentColor={item.agentColor}
                  size={20}
                />
                <span className="subagent-chip-name">{nameLabel}</span>
                <span className="subagent-chip-act">{activity}</span>
                {!terminal && <i className="subagent-chip-dot" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
