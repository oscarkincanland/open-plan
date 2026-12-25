import React, { useEffect, useState } from "react";
import Icon from "./Icon.jsx";
import { askConfirm } from "./Feedback.jsx";
import Logo from "./Logo.jsx";
import { 桌面窗口控制 } from "../平台/宿主.js";

/**
 * 桌面标题栏（ADR 0044 P5）。
 *
 * 桌面壳主窗口为 frameless（titleBarStyle:"hidden"），原生标题栏控制
 * 由桌面壳自身 renderer 的自绘标题栏承接；嵌入 open-plan 页面后该标题栏
 * 不存在，窗口会失去拖动区与最小化/最大化/关闭按钮。本组件在桌面宿主下
 * 渲染一条顶部标题栏补齐窗口语义：
 *   - 顶栏整体 `-webkit-app-region: drag`（可拖动窗口）
 *   - 右侧三键经宿主桥调用桌面壳既有 window:minimize/maximize/close IPC
 * 浏览器形态（isDesktopHost()===false）不渲染任何 DOM。
 */
export default function 桌面标题栏() {
  const [maximized, setMaximized] = useState(false);
  const controls = 桌面窗口控制();

  useEffect(() => {
    if (!controls) return undefined;
    document.body.classList.add("desktop-host");
    return () => document.body.classList.remove("desktop-host");
  }, [controls]);

  if (!controls) return null;

  const minimize = () => { controls.minimize(); };
  const toggleMaximize = () => {
    controls.toggleMaximize();
    // 桌面壳未提供 is-maximized 查询的桌面桥，按本地翻转近似渲染图标
    setMaximized((v) => !v);
  };
  const close = () => { controls.close(); };

  return (
    <div className="desktop-titlebar" role="toolbar" aria-label="窗口控制">
      <span className="titlebar-logo" aria-hidden="true">
        <Logo size={16} />
      </span>
      <span className="titlebar-spacer" />
      <button type="button" className="titlebar-btn" aria-label="重新加载窗口" title="重新加载窗口（返回新会话）" onClick={async () => {
        if (await askConfirm("重新加载窗口？未保存的输入或编辑可能丢失。刷新后将进入新会话，可从历史记录返回原任务。")) window.location.reload();
      }}>
        <Icon name="refresh" size={14} />
      </button>
      <button type="button" className="titlebar-btn" onClick={minimize} aria-label="最小化" title="最小化">
        <Icon name="minus" size={12} />
      </button>
      <button type="button" className="titlebar-btn" onClick={toggleMaximize} aria-label={maximized ? "还原" : "最大化"} title={maximized ? "还原" : "最大化"}>
        <Icon name={maximized ? "minimize" : "maximize"} size={12} />
      </button>
      <button type="button" className="titlebar-btn close" onClick={close} aria-label="关闭" title="关闭">
        <Icon name="close" size={12} />
      </button>
    </div>
  );
}
