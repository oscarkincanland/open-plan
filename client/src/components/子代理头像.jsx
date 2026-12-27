import React, { useEffect, useRef, useState } from "react";

/**
 * 子代理角色头像（方案 2026-12-08-001，DESIGN §5.9.1；2026-12-10-002 扩为角色性格 + 状态表情）。
 *
 * 形态：圆角方形实色底 + 奶白软陶机器人脸（宽圆顶头、两只竖胶囊深色眼、腮红、头顶天线球）。
 * 与 .file-type-icon 同构（扁平实色底 + 前景字形），但属自有图形而非 Tabler 字形，
 * 因此独立成组件，不进 Icon.jsx 的 ICONS 映射。
 *
 * 颜色分工：**底色 = 角色**，不承载状态（状态由卡片左侧竖条与状态文字承担）。
 * 映射载体在 styles.css 的 `.subagent-avatar[data-role="…"]` 规则里，
 * 本组件只输出 data-role，JS 侧不持第二份映射表。
 *
 * 三层维度（2026-12-10-002）：
 *   1. **角色**（data-role）：7 种系统内置角色类型。底色 + 标志性配件 + 招牌动作。
 *   2. **状态**（data-state）：planned / running / completed / failed / cancelled，决定表情。
 *   3. **动效**：全部由 CSS 施加，不在 JS 里跑定时器。
 *      - .sa-eye   眨眼（纵向压扁）
 *      - .sa-face  轻微呼吸浮动
 *      - .sa-gaze  视线跟随（在两组眼位间平移）
 *      - .sa-antenna 天线球轻摆
 *      - 每个角色另有 1 项**签名动作**（CSS 覆盖参数，不新增节点）
 * 三档动效强度由 <html data-motion-level> 控制（full/calm/off），
 * 系统 prefers-reduced-motion 与产品"关闭动效"命中统一闸门
 * （styles.css 的 P3 统一动效闸门段，宿主已登记 .subagent-avatar 及其子元素）。
 *
 * 配件槽位（2026-12-10-002）：6 个**通用几何槽**（2 圆 + 3 矩形 + 1 斜条），
 * 造型、位置、颜色**全部由 CSS 按 data-role 决定**——JS 侧不持角色→造型表。
 * 槽位只在 size >= 28 时渲染（会话流 18px 场景不渲染，避免小尺寸糊成一团）。
 *
 * 注意：SVG 表现属性不解析 var()，所以 fill 一律由 CSS 规则施加
 * （.sa-base / .sa-face / .sa-eye / .sa-gaze / .sa-blush / .sa-prop-*），不要写成 fill="var(--…)"。
 */

/** 状态 → 表情 class。未知状态按 planned（待命）处理。 */
const STATE_CLASS = {
  planned: "is-idle",
  running: "is-live",
  completed: "is-done",
  failed: "is-fail",
  cancelled: "is-off",
};

/** 配件的最小渲染尺寸：低于此尺寸不渲染任何配件（更小已无法辨认任何形状）。 */
const PROP_MIN_SIZE = 18;
/** 小于该尺寸用简化造型：描边环在 18px 下只有 ~0.8px 实际宽 → 退化为实心块 / 点 / 粗条。 */
const PROP_DETAIL_SIZE = 28;

export default function 子代理头像({ role = "scout", size = 18, className = "", state = "" }) {
  // 未知角色回落 scout：与后端 resolveRole（server/子代理编排器.mjs）的归一方向一致，
  // 也与 styles.css 里 .subagent-avatar 基础规则的 --subagent-tone 兜底呼应。
  const key = String(role || "scout");
  // state 决定表情：running = 工作中，completed/failed/cancelled/planned 各有独立表情。
  const st = String(state || "planned").toLowerCase();
  const stateClass = STATE_CLASS[st] || "is-idle";
  const px = Number(size);
  const withProps = px >= PROP_MIN_SIZE;
  const small = withProps && px < PROP_DETAIL_SIZE;

  // 一次性反馈（完成点头 / 失败摇头）只在**状态转入终态**的那一轮播；
  // 首次挂载就是终态（历史回放 / 刷新恢复）时不播 ——
  // 会话流前端规范 §7 R5「首次挂载直接落定不播动画」「挂载 / 历史回放不播」。
  const prevState = useRef(st);
  const [feedback, setFeedback] = useState(false);
  useEffect(() => {
    if (prevState.current === st) return;
    prevState.current = st;
    setFeedback(st === "completed" || st === "failed");
  }, [st]);

  return (
    <span
      className={`subagent-avatar ${stateClass}${small ? " is-small" : ""}${feedback ? " is-feedback" : ""} ${className}`.trim()}
      data-role={key}
      data-state={st}
      aria-hidden="true"
    >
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
        {/* 配件槽位：通用几何 + CSS 按 data-role 造型（JS 零造型表）；小尺寸不渲染。
            放在最后绘制 —— 压脸上的配件（眼镜 / 扫描线）必须盖在脸之上，否则会被脸挡住。 */}
        {withProps ? (
          <g className="sa-props">
            <circle className="sa-prop sa-prop-dot1" />
            <circle className="sa-prop sa-prop-dot2" />
            <rect className="sa-prop sa-prop-r1" />
            <rect className="sa-prop sa-prop-r2" />
            <rect className="sa-prop sa-prop-r3" />
            <rect className="sa-prop sa-prop-bar1" />
          </g>
        ) : null}
      </svg>
    </span>
  );
}
