# 0057 桌面壳 Electron 升级至 35 以对齐 Node 22

> 状态：被 [0058](0058-桌面壳统一由Proma壳承载并移除自研壳.md) 替代（2026-12-11：自研壳已移除，本 ADR 结论不再适用）　日期：2026-12-11　关联：[方案 2026-12-10-003](../plans/2026-12-10-003-内置浏览器渲染链路与多端视口适配方案.md)、[ADR 0024](0024-桌面端采用壳优先与平台适配层.md)、`desktop/package.json`

## 背景

- 自研桌面壳 `desktop/` 在 Electron 主进程内启动 Express/Pi 服务（ADR 0024）。
- Electron 33 内置 Node 20.18；Pi SDK 1.7 的 `package-manager.js` 使用 `node:fs` 的 `globSync`（Node 22 新增）。
- 实际启动验证报错：

```text
SyntaxError: The requested module 'node:fs' does not provide an export named 'globSync'
at @earendil-works/pi-coding-agent/dist/core/package-manager.js
```

因此桌面端在服务启动阶段退出，内置浏览器原生视图宿主虽已注入，但永远走不到。

## 决策

1. 将 `desktop/package.json` 的 Electron 从 `^33.4.11` 升级到 `^35.7.5`（Node 22.14 线），继续保留“主进程内跑 Express/Pi 服务”的 ADR 0024 架构。
2. `electron-builder` 暂保留 `^25.1.8`，先验证开发启动与原生浏览器；打包（`desktop:dist`）若报兼容问题，再单独升级 builder 并补 ADR/验证。
3. 不采用 `fs.globSync` monkey-patch：Pi SDK 还依赖 Node 22 的其他行为，补丁会制造第二套运行时语义。
4. 不改为 Node 22 sidecar：那是 Proma 壳的架构，自研壳迁移成本高，非本次浏览器适配目标。
5. 开发态项目根判定改为 `app.isPackaged && !process.defaultApp`：Electron 35 在 `electron <dir>` 形态下仍可能把 `isPackaged` 报成 true，单用 `app.isPackaged` 会指向 `resources/app`。

## 后果

- **正面**：Pi 服务可在 Electron 内启动；`undici` 8 与 Node 22 兼容；`WebContentsView` 原生浏览器可进入验收；与 AGENTS 声明的 Node 22 运行时一致。
- **代价/风险**：Electron 二进制体积与下载量增加；Windows 10+ 基线不变；electron-builder 25 的打包兼容性待验证；Proma 壳仍需单独确认是否接线。
- **回滚**：回退 `desktop/package.json` 的 Electron 版本并重装依赖；不影响 web 形态与 server 代码。

## 验证

- Electron 35 下导入 `server/服务入口.mjs` 与 `startDesktopService` 成功。
- `cd desktop; npm install; npm start` 能创建窗口并加载工作台。
- 打开内置浏览器：`state.driver=embedded`、无 `<img>` 帧流、多标签切换正常。
- 若原生视图异常，`OAW_BROWSER_DRIVER=system` 仍可回退帧流。
