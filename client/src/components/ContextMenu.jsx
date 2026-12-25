import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import Icon from "./Icon.jsx";

/**
 * 右键菜单组件
 *
 * 2026-12-11-001 阶段 B：
 *   - 支持分组标题项（`header: true`：不可聚焦、不可点击）；
 *   - 越界修正按实测尺寸计算（原先硬编码 200px / 36px，项数不定时会失准）；
 *   - 关闭后把焦点还给打开菜单前的元素。
 */
export default function ContextMenu({ x, y, items, onClose, autoFocus = false }) {
  const menuRef = useRef(null);
  const itemRefs = useRef([]);
  const previousFocusRef = useRef(null);
  const [size, setSize] = useState(null);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        onClose();
      }
    };
    const handleEscape = (e) => {
      if (e.key === "Escape") onClose();
    };

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [onClose]);

  // 焦点归还：菜单卸载时把焦点还给打开它的按钮（右键打开时 activeElement 可能是 body，直接忽略）。
  useEffect(() => {
    previousFocusRef.current = document.activeElement;
    return () => {
      const node = previousFocusRef.current;
      if (!node || typeof node.focus !== "function" || !document.contains(node)) return;
      try { node.focus({ preventScroll: true }); } catch {}
    };
  }, []);

  useEffect(() => {
    if (!autoFocus) return;
    const first = itemRefs.current.find((node) => node && !node.classList.contains("disabled"));
    first?.focus();
  }, [autoFocus]);

  // 实测尺寸：项数与分组标题都会改变高度，不能再按固定行高估算。
  useLayoutEffect(() => {
    const node = menuRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    setSize((previous) => (previous
      && Math.abs(previous.width - rect.width) < 1
      && Math.abs(previous.height - rect.height) < 1
      ? previous
      : { width: rect.width, height: rect.height }));
  }, [items]);

  const handleKeyDown = (event) => {
    const enabled = itemRefs.current.filter((node) => node && !node.classList.contains("disabled"));
    if (!enabled.length) return;
    const activeIndex = enabled.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = activeIndex < 0 ? (delta > 0 ? 0 : enabled.length - 1) : (activeIndex + delta + enabled.length) % enabled.length;
      enabled[next]?.focus();
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      (event.key === "Home" ? enabled[0] : enabled[enabled.length - 1])?.focus();
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      document.activeElement?.click?.();
    }
  };

  // 调整位置，防止超出屏幕（实测前用估算值兜底）。
  const width = size?.width || 200;
  const height = size?.height || items.length * 36 + 20;
  const adjustedX = Math.max(8, Math.min(x, window.innerWidth - width - 8));
  const adjustedY = Math.max(8, Math.min(y, window.innerHeight - height - 8));

  return (
    <div
      ref={menuRef}
      className="context-menu"
      style={{ left: adjustedX, top: adjustedY }}
      role="menu"
      onKeyDown={handleKeyDown}
    >
      {items.map((item, i) => {
        if (item.separator) {
          itemRefs.current[i] = null;
          return <div key={i} className="context-menu-separator" />;
        }
        if (item.header) {
          itemRefs.current[i] = null;
          // 分组标题用内联样式（设计令牌，无新色值），不新增样式类。
          return (
            <div
              key={i}
              role="presentation"
              style={{ padding: "5px 10px 3px", color: "var(--dim)", fontSize: "10px", lineHeight: 1.4, userSelect: "none" }}
            >
              {item.label}
            </div>
          );
        }
        return (
          <div
            key={i}
            ref={(node) => { itemRefs.current[i] = node; }}
            role="menuitem"
            tabIndex={item.disabled ? -1 : 0}
            className={`context-menu-item ${item.disabled ? "disabled" : ""} ${item.danger ? "danger" : ""}`}
            onClick={() => {
              if (!item.disabled) {
                item.onClick();
                onClose();
              }
            }}
          >
            {item.icon && <span className="context-menu-icon"><Icon name={item.icon} size={14} /></span>}
            <span className="context-menu-text">{item.label}</span>
            {item.shortcut && <span className="context-menu-shortcut">{item.shortcut}</span>}
          </div>
        );
      })}
    </div>
  );
}
