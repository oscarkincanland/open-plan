import React from "react";
import Icon from "../Icon.jsx";

/**
 * 主对话流分步清单（item 22 / R6 进度可见）：运行中/终态直接展示真实计划，
 * 每一步文案、当前高亮项、已完成/总数（如 2/4），不依赖输入框圆环或工作区浮层。
 *
 * - 无结构化计划（todos 为空）时渲染 null，绝不虚构步骤；
 * - 状态口径与任务中心/圆环一致：completed + skipped 算完成，in_progress 高亮，
 *   failed/blocked 显示失败样式；
 * - 纯展示组件：数据由调用方（ChatPanel 的 executionFlow.todos）提供。
 */
export default function TodoStepList({ todos = [], ariaLive = "polite", className = "" }) {
  const list = Array.isArray(todos) ? todos : [];
  if (!list.length) return null;
  const done = list.filter((t) => ["completed", "skipped"].includes(t.status)).length;
  return (
    <div className={`tl-todo-steps${className ? ` ${className}` : ""}`} role="status" aria-live={ariaLive}>
      <div className="tl-todo-steps-head">
        <Icon name="list" size={12} />
        <span>任务清单 {done}/{list.length}</span>
      </div>
      <ul className="tl-todo-steps-list">
        {list.map((t, i) => {
          const isDone = ["completed", "skipped"].includes(t.status);
          const isCurrent = t.status === "in_progress";
          const isFailed = t.status === "failed" || t.status === "blocked";
          return (
            <li key={t.id || `todo-${i}`} className={`tl-todo-step${isDone ? " done" : ""}${isCurrent ? " current" : ""}${isFailed ? " failed" : ""}`}>
              <span className="tl-todo-step-status">
                {isDone ? <Icon name="check" size={11} /> : isFailed ? <Icon name="warning" size={11} /> : <span className="tl-todo-step-dot" />}
              </span>
              <span className="tl-todo-step-text">{t.title || t.name || t.text}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
