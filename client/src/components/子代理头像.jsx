import React from "react";

/**
 * 子代理角色头像（方案 2026-12-08-001，DESIGN §5.9.1）。
 *
 * 形态：圆角方形实色底 + 奶白软陶机器人脸（宽圆顶头、两只竖胶囊深色眼、腮红、头顶天线球）。
 * 与 .file-type-icon 同构（扁平实色底 + 前景字形），但属自有图形而非 Tabler 字形，
 * 因此独立成组件，不进 Icon.jsx 的 ICONS 映射。
 *
 * 颜色分工：**底色 = 角色**，不承载状态（状态由卡片左侧竖条与状态文字承担）。
 * 映射载体在 styles.css 的 `.subagent-avatar[data-role="…"]` 规则里，
 * 本组件只输出 data-role，JS 侧不持第二份映射表。
 *
 * 动效（2026-12-08-002）：全部由 CSS 施加，不在 JS 里跑定时器。
 *   - .sa-eye   眨眼（纵向压扁）
 *   - .sa-face  轻微呼吸浮动
 *   - .sa-gaze  视线跟随（在两组眼位间平移）
 *   - .sa-antenna 天线球轻摆
 * 三档动效强度由 <html data-motion-level> 控制（full/calm/off），
 * 系统 prefers-reduced-motion 与产品"关闭动效"命中统一闸门
 * （styles.css 的 P3 统一动效闸门段，宿主已登记 .subagent-avatar 及其子元素）。
 *
 * 注意：SVG 表现属性不解析 var()，所以 fill 一律由 CSS 规则施加
 * （.sa-base / .sa-face / .sa-eye / .sa-gaze / .sa-blush），不要写成 fill="var(--…)"。
 */
export default function 子代理头像({ role = "scout", size = 18, className = "", state = "" }) {
  // 未知角色回落 scout：与后端 resolveRole（server/子代理编排器.mjs）的归一方向一致，
  // 也与 styles.css 里 .subagent-avatar 基础规则的 --subagent-tone 兜底呼应。
  const key = String(role || "scout");
  // state 决定动效表现：running = 工作中的动效，静止态只保留极轻微呼吸。
  const live = state === "running" ? " is-live" : "";
  return (
    <span className={`subagent-avatar${live} ${className}`.trim()} data-role={key} aria-hidden="true">
      <svg width={size} height={size} viewBox="0 0 24 24" focusable="false">
        <rect className="sa-base" x="0" y="0" width="24" height="24" rx="5" />
        {/* 头顶天线球（独立摆动） */}
        <g className="sa-antenna">
          <rect className="sa-face" x="11.35" y="4.6" width="1.3" height="2.2" rx="0.65" />
          <circle className="sa-face" cx="12" cy="3.9" r="2.05" />
        </g>
        {/* 奶白宽圆顶头：顶部圆穹、底部圆弧收口（软陶脸型，非平底） */}
        <g className="sa-head">
          <path
            className="sa-face"
            d="M12 6.4c-4.5 0-7.6 2.7-7.6 6.6 0 3.7 3.4 6.8 7.6 6.8s7.6-3.1 7.6-6.8c0-3.9-3.1-6.6-7.6-6.6z"
          />
          {/* 腮红（脸颊两侧偏下，弱化不抢眼；避开眼睛下沿） */}
          <ellipse className="sa-blush" cx="6.9" cy="16.8" rx="1.75" ry="1" />
          <ellipse className="sa-blush" cx="17.1" cy="16.8" rx="1.75" ry="1" />
          {/* 竖胶囊眼 + 视线组（.sa-gaze 整体平移实现左右看） */}
          <g className="sa-gaze">
            <rect className="sa-eye" x="8.55" y="10.5" width="2.45" height="5" rx="1.22" />
            <rect className="sa-eye" x="13" y="10.5" width="2.45" height="5" rx="1.22" />
          </g>
        </g>
      </svg>
    </span>
  );
}
