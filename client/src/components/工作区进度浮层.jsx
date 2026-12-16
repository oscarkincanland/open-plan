import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
 * 工作区与进度浮层（2026-12-15-006 阶段 1）。
 *
 * MiniMax Code 风格紧凑浮层：createPortal 挂到 body，按 anchorRef 右对齐定位，
 * 包含「环境信息」与「编号进度清单」两个可折叠区块；全部使用语义主题令牌，自动适配浅/深色。
 */
export default function 工作区进度浮层({
  open = false,
  anchorRef = null,
  workspaceName = "",
  mode = "chat",
  changedCount = 0,
  artifactCount = 0,
  hasArtifactNotice = false,
  progressItems = [],
  running = false,
  onOpenChanges,
  onOpenArtifacts,
  onOpenFiles,
  onOpenStartPage,
  onClose,
}) {
  const [envOpen, setEnvOpen] = useState(true);
  const [progressOpen, setProgressOpen] = useState(true);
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

  // 审查 P2-7：Escape 监听统一收口到 App.jsx（含焦点归还），浮层自身不再重复注册。
  const items = Array.isArray(progressItems) ? progressItems : [];
  const doneCount = useMemo(() => items.filter(itemDone).length, [items]);
  const activeCount = items.filter(itemActive).length;

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={panelRef}
      className="workspace-progress-popover"
      role="dialog"
      aria-label="工作区与进度"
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

      <section className={`wpp-section${envOpen ? " open" : ""}`}>
        <button
          type="button"
          className="wpp-section-head"
          aria-expanded={envOpen}
          onClick={() => setEnvOpen((value) => !value)}
        >
          <Icon name={envOpen ? "chevronDown" : "chevronRight"} size={12} />
          <span>环境信息</span>
          <small>{running ? "运行中" : "待命"}</small>
        </button>
        {envOpen && (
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
            <button type="button" className="wpp-env-row" onClick={() => onOpenFiles?.()}>
              <Icon name="folder" size={12} />
              <span className="wpp-env-label">工作区文件</span>
              <small />
            </button>
            <button type="button" className="wpp-start-link" onClick={() => onOpenStartPage?.()}>打开开始页</button>
          </div>
        )}
      </section>

      <section className={`wpp-section${progressOpen ? " open" : ""}`}>
        <button
          type="button"
          className="wpp-section-head"
          aria-expanded={progressOpen}
          onClick={() => setProgressOpen((value) => !value)}
        >
          <Icon name={progressOpen ? "chevronDown" : "chevronRight"} size={12} />
          <span>进度</span>
          <small>{items.length ? `已完成 ${doneCount}/${items.length}` : "无计划步骤"}{activeCount ? ` · 进行中 ${activeCount}` : ""}</small>
        </button>
        {progressOpen && (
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
        )}
      </section>
    </div>,
    document.body,
  );
}
