# 0067 桌面端去 Proma 品牌与最新功能同步

- 状态：已采纳
- 记录日期：2026-12-20
- 决策者：用户
- 基线：v0.13.30 / 桌面壳 0.19.60
- 关联：[方案 2026-12-20-001](../plans/2026-12-20-001-桌面端去Proma品牌与最新功能同步方案.md)、[ADR 0044](0044-桌面端第二形态基座采用Proma-fork并单仓迁入.md)、[ADR 0058](0058-桌面壳统一由Proma壳承载并移除自研壳.md)、[桌面端构建与发布规范](../规范/桌面端构建与发布规范.md)

## 1. 背景

桌面形态由 `D:\GuiJu-160` 之外的 `D:\GuiJu-Desktop`（Proma fork）Electron 壳 + `D:\GuiJu-Portable` 便携版承载，默认加载内嵌 open-plan 应用内核（sidecar）。用户要求：对齐桌面端与 web 端最新功能，并去掉任何 Proma 相关内容。用户拍板：本仓 + 桌面端一起改；保留 Electron 壳但彻底去品牌；对齐最新功能同时保留桌面特色（多标签、内置浏览器原生视图、窗口三键/尺寸、托盘、启动页、更新、原生文件对话框）；历史文档保留原文。

## 2. 问题

1. 本仓活跃代码/当前文档仍残留 Proma 皮肤名、桥接函数名与注释；
2. 桌面壳主进程用户可见文案（菜单/托盘/弹窗/启动错误/桥接文案）、品牌资源目录（`proma-logos`、`startup-splash`）与说明文件仍出现 Proma；更新源与发布日志仍指向 Proma 仓库；
3. 桌面端内嵌 `open-plan` 副本与便携版 `resources/open-plan` 停留在 2026-12-15 基线，缺少 2026-12-19 Harness 补齐（工具按需检索、角色模型、顾问 Beta、终态决策卡、Agent 预设、Goal 80% 提示）。

## 3. 决策

1. **保留 Electron 壳，彻底去品牌**：本仓皮肤 `proma`（「Proma 清晰」）→ `clarity`（「清晰」），旧值自动迁移；`createPromaBridge` → `createElectronBridge`；活跃注释与当前生效文档改中性表述。桌面壳用户可见品牌、菜单、托盘、弹窗、启动页、资源目录/文件名、当前说明统一改为 Open Plan 规聚；自动更新/发布日志源不再指向 Proma。
2. **内部兼容标识保留**：`@proma/*` workspace 包名、`~/.proma` / `%APPDATA%\@proma` 数据目录、`proma-file://` 协议、`PROMA_*` 环境变量、SQLite `proma_entity_id` 列、内部函数/类型名保留，避免升级丢失用户配置/凭据/会话与大面积破坏；如需一并改名另立 ADR 做数据迁移。
3. **历史文档保留原文**：既有 ADR/审计/已完成计划/旧变更日志不改；本轮新增本 ADR 与方案/实施记录。
4. **对齐最新功能**：从 office-agent-web 当前工作区同步 `server/client/shared/templates/docs/scripts/lib/package` 等到 `D:\GuiJu-Desktop\open-plan` 与 `D:\GuiJu-Portable\resources\open-plan`，保留桌面专属文件 `server/desktop-sidecar-entry.mjs` 与用户数据目录；重建 `client/dist`。
5. **便携版更新方式**：按既有 asar 追加替换单文件流程（`D:\GuiJu-Staging\asar-patch-main.mjs` 思路，保留 header/unpacked 标记）替换 `dist/main.cjs`；先备份 `app.asar`；NSIS 安装包本轮不重打。
6. **打包态 fail-closed 保留**：sidecar 未就绪时只显示规聚错误页，不加载 Proma renderer；`app.asar` 内未使用 renderer 资产本轮不剔除（体积优化另议）。
7. **AGPL 合规**：`LICENSE` 与版权归属声明保留；仅改产品品牌展示。

## 4. 理由

- 保留 Electron 壳原生能力与桌面特色，避免重写壳或丢失多标签/内置浏览器/托盘/更新等体验。
- 只改品牌层与兼容标识分离，保证已有便携版用户升级后配置、凭据、会话、地图与工作区不丢。
- 历史文档不改，符合 AGENTS.md「禁止删除或重写历史决策记录、审计报告、已完成计划」。

## 5. 影响

### 正面

- web 与桌面端不再出现 Proma 品牌；桌面端与 web 功能对齐到 2026-12-19 基线并保留桌面特色。
- 老用户皮肤 `proma` 自动迁移到 `clarity`，首帧不闪回默认皮肤。

### 负面 / 代价

- 内部包名/数据目录/协议等兼容标识仍含 `proma` 字样（不可见、不对外展示）。
- 便携版仍需人工/脚本同步 open-plan 代码与补丁 `app.asar`，存在同步成本。

### 迁移与回滚

- 迁移：皮肤旧值读取时映射；桌面端先备份 `open-plan` 与 `app.asar`（`.bak-20261220`）；便携版用户数据不动。
- 回滚：恢复备份目录与 `app.asar` 备份；本仓改动可 `git checkout` 对应文件。

## 6. 验证

- 本仓：`npm run verify`、`test:a11y`、`test:design-tokens`、`test:ui-guard`、`test:chat-flow`、`test:ui-smoke`、Harness 新增测试；活跃代码 `grep -i proma` 仅剩兼容迁移与白名单。
- 桌面端：`bun run typecheck`（如可用）、`node apps/electron/scripts/guiju-smoke.mjs --dir D:\GuiJu-Portable`、`app.asar` 条目/unpacked 校验（23418/380）、便携版启动与 `/api/status.version`、新文件存在性检查、fail-closed 页面检查。

## 7. 不做

- 不重命名内部兼容标识与数据目录；不删历史文档。
- 不重写 Electron 壳；不删桌面特色；不重打 NSIS 安装包；不剔除 `app.asar` 内未使用 renderer 资产。
- 不覆盖用户工作区/会话/地图数据。

## 8. 复审触发条件

- 需要连内部兼容标识一起改名（另立 ADR 做数据迁移）。
- 桌面壳升级/重打包流程变化，或要从 `app.asar` 剔除 Proma renderer 资产。
