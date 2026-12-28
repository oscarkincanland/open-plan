import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Icon from "./Icon.jsx";

const MODE_LABELS = { chat: "Chat", agent: "Work", review: "Review", office: "Work" };
const DONE_STATUS = new Set(["completed", "skipped", "done"]);
const ACTIVE_STATUS = new Set(["in_progress", "running", "claimed", "active", "review"]);

function itemDone(item) {
  return Boolean(item?.done || DONE_STATUS.has(String(item?.status || "")));
}

function itemActive(item) {
  return !itemDone(item) && ACTIVE_STATUS.has(String(item?.status || ""));
}

/**
 * 工作区单入口浮层（2026-12-27-003 精简修订）。
 *
 * 顶部「工作区 / 运行与进度」分段互斥切换，默认落在工作区分段：
 * - 工作区分段：变更 / 本轮产物 / 工作区文件（统一开关右侧文件抽屉）+ 打开开始页；
 * - 运行与进度分段：编号进度清单 + 全部运行记录（打开既有任务中心）+ 恢复连接（手动强制重连）。
 * createPortal 挂到 body，按 anchorRef 右对齐定位；全部使用语义主题令牌。
 */
export default function 工作区进度浮层({
  open = false,
  anchorRef = null,
  activeSection = "workspace",
  onSectionChange,
  workspaceName = "",
  mode = "chat",
  changedCount = 0,
  artifactCount = 0,
  hasArtifactNotice = false,
  progressItems = [],
  running = false,
  filesVisible = false,
  unreadCount = 0,
  onOpenChanges,
  onOpenArtifacts,
  onOpenFiles,
  onOpenStartPage,
  onOpenTaskCenter,
  onReconnect,
  onClose,
}) {
  const [rect, setRect] = useState(null);
  const panelRef = useRef(null);

  useLayoutEffect(() => {
    if (!open) return undefined;
    const measure = () => {
      const anchor = anchorRef?.current;
      if (!anchor) return;
      const box = anchor.getBoundingClientRect();
      const width = Math.min(300, Math.max(220, window.innerWidth - 16));
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, box.right - width));
      const top = Math.max(8, Math.min(window.innerHeight - 160, box.bottom + 6));
      const maxHeight = Math.max(160, window.innerHeight - top - 8);
      setRect({ left, top, width, maxHeight });
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, anchorRef]);

  // Escape 监听统一收口到 App.jsx（含焦点归还），浮层自身不重复注册。
  const items = Array.isArray(progressItems) ? progressItems : [];
  const doneCount = useMemo(() => items.filter(itemDone).length, [items]);
  const activeCount = items.filter(itemActive).length;

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={panelRef}
      className="workspace-progress-popover"
      role="dialog"
      aria-label="工作区"
      style={rect ? { left: rect.left, top: rect.top, width: rect.width, maxHeight: rect.maxHeight } : { visibility: "hidden" }}
    >
      <div className="wpp-head">
        <span className="wpp-head-title">
          <span className={`wpp-mode-dot${running ? " running" : ""}`} aria-hidden="true" />
          <strong>{workspaceName || "工作区"}</strong>
          <small>{MODE_LABELS[String(mode || "chat")] || "Chat"}</small>
        </span>
        <button type="button" className="wpp-close" aria-label="关闭工作区浮层" title="关闭（Esc）" onClick={() => onClose?.()}>
          <Icon name="close" size={12} />
        </button>
      </div>

      <div className="wpp-tabs" role="group" aria-label="浮层视图切换">
        <button
          type="button"
          data-section="workspace"
          className={`wpp-tab-btn${activeSection === "workspace" ? " active" : ""}`}
          aria-pressed={activeSection === "workspace"}
          onClick={() => onSectionChange?.("workspace")}
        >工作区</button>
        <button
          type="button"
          data-section="run"
          className={`wpp-tab-btn${activeSection === "run" ? " active" : ""}`}
          aria-pressed={activeSection === "run"}
          onClick={() => onSectionChange?.("run")}
        >
          <span>运行与进度</span>
          {(items.length > 0 || running) && (
            <small className="wpp-tab-meta">{items.length > 0 ? `${doneCount}/${items.length}` : "运行中"}</small>
          )}
        </button>
      </div>

      {activeSection === "workspace" && (
        <div className="wpp-workspace-panel">
          <div className="wpp-env">
            <button type="button" className="wpp-env-row" onClick={() => onOpenChanges?.()}>
              <span className="wpp-env-mark" aria-hidden="true">±</span>
              <span className="wpp-env-label">变更</span>
              <small>{changedCount}</small>
            </button>
            <button type="button" className="wpp-env-row" onClick={() => onOpenArtifacts?.()}>
              <span className="wpp-env-mark" aria-hidden="true">◆</span>
              <span className="wpp-env-label">本轮产物</span>
              <small>{artifactCount}</small>
              {hasArtifactNotice && <i className="wpp-dot" aria-label="有新产物" />}
            </button>
            <button type="button" className="wpp-env-row" aria-pressed={Boolean(filesVisible)} onClick={() => onOpenFiles?.()}>
              <Icon name="folder" size={12} />
              <span className="wpp-env-label">工作区文件</span>
              <small className="wpp-file-state">{filesVisible ? "已展开" : ""}</small>
            </button>
          </div>
          <div className="wpp-start-row">
            <button type="button" className="wpp-start-link" onClick={() => onOpenStartPage?.()}>打开开始页</button>
          </div>
        </div>
      )}

      {activeSection === "run" && (
        <div className="wpp-run-panel">
          <div className="wpp-progress">
            {items.length === 0 ? (
              <div className="wpp-empty">当前无进行中的计划步骤</div>
            ) : (
              <ol className="wpp-progress-list">
                {items.map((item, index) => {
                  const done = itemDone(item);
                  const active = itemActive(item);
                  const title = String(item?.title || item?.name || item?.label || "未命名步骤");
                  const note = String(item?.note || "");
                  return (
                    <li
                      key={item?.id || `${index}-${title}`}
                      className={`wpp-progress-item${done ? " is-done" : ""}${active ? " is-in-progress" : ""}`}
                      title={note || title}
                    >
                      <span className="wpp-progress-num" aria-hidden="true">
                        {done ? <Icon name="check" size={11} /> : index + 1}
                      </span>
                      <span className="wpp-progress-title">{title}</span>
                      {active && <small className="wpp-progress-tag">进行中</small>}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
          <div className="wpp-run-actions">
            <button type="button" className="wpp-action-row" data-ui-id="task-center-entry" onClick={() => onOpenTaskCenter?.()}>
              <Icon name="list" size={13} />
              <span>{unreadCount > 0 ? `全部运行记录（${unreadCount} 未读）` : "全部运行记录（任务中心）"}</span>
            </button>
            <button
              type="button"
              className="wpp-action-row"
              aria-label="恢复连接"
              title="恢复连接（强制重连会话流，保留当前任务）"
              onClick={() => onReconnect?.()}
            >
              <Icon name="refresh" size={14} />
              <span>恢复连接</span>
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
