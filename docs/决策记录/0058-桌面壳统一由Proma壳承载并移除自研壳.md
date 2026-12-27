# 0058 桌面壳统一由 Proma 壳承载并移除本仓自研壳

> 状态：已采纳　日期：2026-12-11　关联：[ADR 0024](0024-桌面端采用壳优先与平台适配层.md)、[ADR 0044](0044-桌面端第二形态基座采用Proma-fork并单仓迁入.md)、[ADR 0057](0057-桌面壳Electron升级至35对齐Node22.md)、[方案 2026-12-10-003](../plans/2026-12-10-003-内置浏览器渲染链路与多端视口适配方案.md)

## 背景

- 本仓自研桌面壳 `desktop/`（ADR 0024：Electron 主进程内跑 Express/Pi 服务）在本机与受限环境长期无法稳定拉起 GUI；ADR 0057 把 Electron 升到 35 后也只做到「无 GUI 的静态契约测试」。
- Proma 壳（源码 `D:\GuiJu-Desktop`，分发包 `D:\GuiJu-Portable`）是当前稳定在用、真实可启动的桌面形态（ADR 0044 的双版本列车）。
- 内置浏览器 P1–P4 的设备视口 / 触控 / 多标签能力已按本仓契约在 Proma 壳侧实现，并完成真实 Electron 与便携版端到端验收。

## 决策

1. **本仓不再维护自研桌面壳**：移除 `desktop/`、`scripts/桌面/`（打包/便携/冒烟/随包二进制/内嵌 E2E）、`scripts/桌面端契约测试.mjs`，以及根 `package.json` 中 `desktop:*`、`test:desktop`、`test:desktop:embedded` 脚本。
2. **桌面形态统一由 Proma 壳承载**。壳侧负责：原生 `WebContentsView` 多标签、设备视口与触控 Emulation、鼠标/键盘/滚轮输入映射、窗口尺寸、启动页与更新。壳源码与打包不进本仓。
3. **本仓只保留与壳无关的平台契约**：`server/平台/*`、`client/src/平台/*`、远程浏览器宿主契约（`installRemoteBrowserHostFromEnv` / `installEmbeddedBrowserHost`）、`server/服务入口.mjs` 的桌面端口提示逻辑。壳只能通过这些契约注入能力，不得把 Electron 依赖带回共享层（R1/R2 继续生效）。
4. **平台边界检查废弃 R3**（`desktop/` 壳文件白名单）；R1 / R2 / R4 / R5 / R6 继续生效。
5. 浏览器相关契约改动仍在本仓开发，再以 patch 同步到壳内 `open-plan/` 副本；壳侧行为验收在 `D:\GuiJu-Desktop` / `D:\GuiJu-Portable` 进行。

## 后果

- **正面**：桌面壳只有一个事实源；不再为两套壳各维护一份契约测试与打包脚本；内置浏览器能力只在一处演进。
- **代价**：本仓不能再自测壳行为（`test:desktop`、`desktop:smoke` 等命令消失），壳内 `open-plan/` 与本仓存在同步成本；历史计划/审计中出现的 `desktop:*/test:desktop` 引用只作历史记录，不再可执行。
- **回滚**：`desktop/` 的 7 个跟踪文件可从 git 历史恢复；构建脚本与源码副本另存 `D:\GuiJu-Staging\old-desktop-shell-20261211`。
- **不影响**：web 形态、`server/`、`client/` 业务代码与 `test:desktop-port`（纯服务端端口选择逻辑）保持不变。

## 验证

- 便携版 `D:\GuiJu-Portable`：仅替换 `app.asar` 内 `dist/main.cjs`（保留原包 23418 条目中 380 个 `unpacked` 标记），实测 `driver=embedded`；responsive 900×700 点击 / 输入 / 滚轮（`scrollY=600`）；多标签 2 个；手机竖屏 390×844、`maxTouchPoints=5`、`pointer: coarse`、触摸 tap 与输入、横屏 844×390 全部通过。
- 便携版窄面板与标签切换：responsive 420×600 → `innerWidth=420` 且 `mobile` 自动置位，回宽 900 后复位；`tab_switch` 在 `tab-1`/`tab-2` 往返，`state.url` 跟随且两页均可求值。
- 本仓：`test:platform-boundary`、`test:browser-viewport`（12/12）、`test:boot-screen`（26/26）、`test:desktop-port`（3/3）、`npm run verify` 通过（见 `变更日志.md`）；`test:composer-layout` 的「运行中投递控件」真实浏览器断言为既有失败，与本次删壳无关。

## 不做

- 不把壳源码重新迁回本仓；不修改 `server/平台` 与 `client/src/平台` 的能力边界；不改 PRD 中桌面形态的范围与验收口径。

## 补充（2026-12-12）

- 壳侧补齐两条与设置页相关的契约：`window:get-content-size` / `window:set-content-size`（映射为前端 `windowSize`，设置页「页面尺寸」可用，按工作区夹取）；内嵌浏览器面板在 `.module-view`（设置/地图/知识库等全屏模块）出现时 `setVisible(false)`，返回对话后恢复，避免原生视图盖住 DOM。
- 窗口预设同步下调（默认 1280×800、紧凑 1120×720），避免小屏工作区把全部预设夹到同一尺寸。
