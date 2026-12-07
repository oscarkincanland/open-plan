# 桌面端 Proma fork 对抗性审查

> 日期：2026-11-22　性质：只读审计，未修改任何代码
> 审查对象：Proma fork（`oscarkincanland/Proma-open-plan`，检出于 `C:\Users\jijec\.cache\reference\proma-open-plan`，分支 `open-plan`）桌面端 9 个提交：`86d9dfb5..cf860207`
> 方法：独立子代理（general-purpose，与方案作者不共享上下文）只读对抗审查（§7.3 六维），审查者对全部「硬伤」级证据逐条实机复核（6/6 属实）
> 依据文档：[计划 2026-11-21-002](../plans/2026-11-21-002-Proma桌面端功能1对1落地计划.md)（§3 架构 / §4 D1–D7 / §7 不做清单 / §8 风险 / §10 方案级审查）× [ADR 0044](../决策记录/0044-桌面端第二形态基座采用Proma-fork并单仓迁入.md)
> 注意：行号基于审查时工作树（HEAD = cf860207），后续提交会使行号漂移；引用时以文件中的代码片段/符号为准。

---

## 0. 结论摘要

**一句话定位**：P5 产物层基本成立（目录包可运行、冒烟 25/25、AGPL 三项齐备），但**未达方案 P1–P5 完整验收口径**——壳侧监管链（sidecar 收尾、updater 禁用、token 外泄面、启动器安全）存在 5 处硬伤，P3 真机验收清单 8 项全部未勾选。

**核心结论（按严重度排序）**：

1. **electron-updater 未禁用，更新源指向上游 Proma**。方案 §7 与 ADR 0044 均要求「首期显式禁用」，但打包态无条件 `initAutoUpdater`（`apps/electron/src/main/index.ts:837-840`），`publish` 仍指向 `proma-ai/Proma`（`apps/electron/electron-builder.yml:236-239`）——用户机器上会向 Proma 官方检查并提示安装更新；交付目录「使用说明.txt」声称「自动更新已禁用」，文档与代码事实矛盾。
2. **token 可经系统浏览器外泄**。will-navigate / window.open 把所有 http(s) URL 交给 `shell.openExternal`（`apps/electron/src/main/index.ts:648-657`）；规聚 URL 携带全程有效的 `?token=`，SPA 内任何外跳都会把带 token 的完整 URL 送进系统浏览器。方案「既有拦截缓解外泄」的判断实为主动外发路径。
3. **sidecar 孤儿进程链**（与用户踩的「关闭后打不开」直接相关）：`waitForReady` 超时抛错后 child 不被 kill（`apps/electron/src/main/open-plan-sidecar.ts:224-232`）；Windows 下 `kill('SIGTERM')` = TerminateProcess 强杀，sidecar 入口优雅收尾永不执行（`open-plan-sidecar.ts:246`）；收尾只挂 before-quit，main 崩溃/taskkill 路径无 watchdog，Express 带 token 服务残留监听。
4. **启动器安全问题**：`--no-sandbox` 无条件写死（安全降级，未入方案/ADR）；`taskkill /IM OpenPlan.exe /F` 按映像名全局强杀，会误杀同机其他实例；交付目录残留 GBK 乱码运行日志（内容显示启动器曾出现命令解析失败）。
5. **夹带改动未留痕**：打包态默认启用 `GUIJU_EMBED_OPENPLAN`，与 `open-plan-sidecar.ts:13` 文件头注释及 ADR 的「默认关闭」口径漂移，无 ADR；cf860207、8ad080f9 两提交未同步变更日志（提交门禁 §7.1-6）。

**健康度速评**（10 分制，主观但逐项有证据）：

| 维度 | 分数 | 理由 |
|---|---|---|
| 进程模型（P1） | 5 | sidecar 隔离与 restart-on-exit 主体合规（上限 3 次+退避+dialog）；但孤儿收尾、Windows 强杀边界、就绪超时不 kill 三处破口 |
| 桌面融合（P2） | 5 | 宿主桥仅 127.0.0.1 + 时序安全 token、HTTP/WS 均校验；但未按 §9.2 拍板复用 Proma browser-controller，安全件（下载守卫/popup 白名单/CDP 恢复）全缺 |
| 契约与文档一致性 | 3 | updater 禁用、版本列车、默认开关口径、命名四方面与方案/ADR 漂移 |
| 打包交付（P5） | 7 | 目录包可跑、冒烟 25/25、AGPL 齐、无产物泄漏；updater 与启动器安全拖后腿 |
| 验收闭合 | 3 | P3 真机清单 8 项全部未勾选；壳侧监管行为零自动化 |

---

## 1. 审查范围与证据基线

- 壳侧代码改动共约 814 行（`git diff --stat 86d9dfb5..HEAD`）：`open-plan-sidecar.ts`（+260）、`open-plan-browser-host.ts`（+288）、`main/index.ts`（+25）、`main/ipc.ts`（+32）、`preload/index.ts`（+33）、`electron-builder.yml`（+33）、`apps/electron/package.json`（+3）、`scripts/guiju-smoke.mjs`（+130）、`README.md`（+14）。
- 迁入的 open-plan 应用树（`open-plan/`，1600+ 文件）不在本次审查范围——其质量由主仓库既有测试门禁与计划 2026-11-21-002 §10 的方案级审查覆盖。
- 交付物：`d:\Claude code文件\office-agent-web\release\GuiJu-win-unpacked\`（含 `启动规聚.cmd` 等启动器）。
- P3/P5 验收记录：`open-plan/docs/plans/2026-11-21-003`（fork 内）。

## 2. 六维审查结论

### 2.1 重复造轮子 —— 存疑（1 项）

1. **browser-host 未复用方案 §9.2 拍板的 Proma `browser-controller.ts`**：无任何相关 import（`open-plan-browser-host.ts:24-28` 仅 import `ws`/`electron`）；方案 P2 任务 3 与 ADR 0044「影响」段要求复用其下载守卫、popup 白名单、CDP 超时/debugger 恢复、trace——实现全部缺失，且跨进程 transport 契约差异未在任何文档声明。
2. 新增 `guiju:select-files` IPC 与 D3「只复用不新增 IPC 面」字面冲突，但 fork 变更日志已记录理由（`openFile` 语义重名陷阱）——可接受。

### 2.2 遗漏边界 —— 硬伤（4 项 + 3 项已核实无问题）

1. **main 异常终止时 sidecar 成孤儿**：`stopOpenPlanSidecar` 仅挂 before-quit（`main/index.ts:963-968`）；taskkill/崩溃路径无 SIGTERM、无 parent-pid watchdog，Express 带 token 服务残留监听——与用户「关闭后再打不开」的残留进程吻合；产物侧仅靠未入库的 taskkill 启动器兜底。
2. **`waitForReady` 超时后 child 未被 kill**（`open-plan-sidecar.ts:224-232` 无 catch-kill）：进程活着但 ready 文件缺失时，首启失败后无人接管也无人重试。
3. **Windows SIGTERM 语义失真**：`open-plan-sidecar.ts:246` `proc.kill('SIGTERM')` 在 Windows = TerminateProcess 强杀，sidecar 入口的优雅收尾链（`desktop-sidecar-entry.mjs:70-81`）永不执行，`open-plan-sidecar.ts:234`「优雅停止」注释失真。
4. **token 经 URL 外发路径可达**：window.open/will-navigate 拦截把所有 http(s) 交给 `shell.openExternal`（`main/index.ts:638-651、654-659`）——SPA 内任何 `target=_blank` 会把带 `?token=` 的完整 URL 送入系统浏览器；token 全程有效，外泄即长期可用。
5. **`--no-sandbox` 无条件写进「启动规聚.cmd」**，属安全降级且未入方案/ADR。
6. **托盘重开无代码级修复**：`second-instance → showAndFocusMainWindow` 路径存在（`main/index.ts:47-49、417-433`），但 cf860207/8ad080f9 未触碰单实例/托盘逻辑，用户踩坑的根因未修；bootstrap 期间 sidecar await 最长 60s，此时 second-instance 触发 `createWindow()` 有双窗口竞态。
7. 已核实无问题：restart-on-exit 上限 3 次+退避+dialog（`open-plan-sidecar.ts:29-31、170-176`）；开关关闭旁路干净（`:225` 直接 throw，桥不启动）；宿主桥仅 127.0.0.1 + 时序安全 token，HTTP 与 WS upgrade 均校验（`open-plan-browser-host.ts:55-58、258-267`）。

### 2.3 冲突 —— 硬伤（3 项 + 1 项无问题）

1. **electron-updater 未禁用**（见 §0 第 1 条）。
2. **D7 版本列车未落实**：`apps/electron/package.json:3` 仍 `0.19.58`，无 `-guiju` 后缀。
3. **命名不自洽**：appId/productName=OpenPlan（`electron-builder.yml:4-5`），但错误页/兜底对话框/单实例提示仍是「Proma 无法加载主界面」「Proma 启动遇到错误」「killall Proma」（`main/index.ts:554、933、24-25`），托盘/菜单零改动——GuiJu/OpenPlan/Proma 三层混用。
4. AGPL 三项齐备 ✓（仓库 LICENSE=AGPL、产物含 LICENSE、README 源码声明）；`win.sign: null` 有正当性注释（`electron-builder.yml:168-170`），风险 = 未签名告警，可接受。

### 2.4 不可行假设 —— 建议（3 项）

1. **`taskkill /IM OpenPlan.exe /F`（含 Proma.exe）按映像名全局强杀**，会误杀同机上游 Proma 或其他实例。
2. **启动器可靠性未收口**：交付目录残留 GBK 乱码日志「鍚姩鏃ュ織.txt」，内容为 `'e-logging' 不是内部或外部命令`——启动器已实际出现过命令解析失败。
3. **「安装目录零写入」未证实**：`--project-dir` 指向安装目录 `resources/open-plan`（`open-plan-sidecar.ts:133-139`），P1 验收依赖 P3 真机清单，而清单 8 项全部未勾选（`open-plan/docs/plans/2026-11-21-003` §3）。

### 2.5 测试缺口 —— 建议（3 项）

1. **壳侧监管行为零自动化**：guiju-smoke 25 项中 10 项为纯文件存在性；401 拒绝有自动化 ✓（`guiju-smoke.mjs:106-110`）；但 spawn 链路、restart-on-exit、托盘重开、崩溃恢复全部豁免给「真机 GUI 验证」（`guiju-smoke.mjs:9-10`），且真机清单未勾选。
2. **P3「18 通过 + 3 归因」满足失败可区分**（map-project=数据缺失、desktop=预期不适用、design-tokens=源仓既有 126/125），但均为文档自述，无命令输出留痕。
3. **变更日志缺口**：cf860207（show 窗口 fix）与 8ad080f9（品牌化+默认启用 embed）均未同步变更日志；「打包态默认启用 GUIJU_EMBED_OPENPLAN」与文件头注释/ADR 的「默认关闭、显式 =1」口径漂移且无 ADR（`open-plan-sidecar.ts:13` vs `:47-52`）。

### 2.6 范围与不做清单 —— 硬伤 + 缺失（2 + 2 项）

夹带（计划外但合理、缺记录）：`win.sign: null`、打包态默认启用 embed。
缺失（方案要求未做）：updater 禁用（§7 明确）；D4「首启动引导选择工作区」未见实现侧任何痕迹；托盘/菜单品牌化。
不做清单遵守项 ✓：main 零后端负载、safeStorage 未迁、无 macOS/Linux 打包、上游 main 未动。

## 3. 交付物卫生

- 主仓 `.gitignore` 含 `/release/` ✓、fork `.gitignore` 含 `out` ✓，两仓均无产物入库。
- 交付目录未混入用户数据/密钥/工作区内容，含 LICENSE 与使用说明 ✓。
- 混入一条运行时乱码日志（「鍚姩鏃ュ織.txt」），应清理。

## 4. 证据复核记录

审查者对独立子代理报告的全部「硬伤」级证据逐条实机复核，6/6 属实：

| # | 声称 | 复核方式 | 结果 |
|---|---|---|---|
| 1 | updater 打包态无条件启用 | 直读 `main/index.ts:830-864` | ✓ 属实（837-840） |
| 2 | publish 指向 proma-ai/Proma | 直读 `electron-builder.yml:232-243` | ✓ 属实（236-239） |
| 3 | 版本无 -guiju 后缀 | 直读 `apps/electron/package.json:1-6` | ✓ 属实（version 0.19.58） |
| 4 | token 经 openExternal 外发 | 直读 `main/index.ts:633-662` | ✓ 属实（648-657） |
| 5 | waitForReady 超时不 kill child + SIGTERM 强杀 | 直读 `open-plan-sidecar.ts:215-259` | ✓ 属实（224-232、246） |
| 6 | 启动器 --no-sandbox 无条件 + 全局 taskkill | 直读 `release/GuiJu-win-unpacked/启动规聚.cmd` | ✓ 属实（13-19 行） |

## 5. 修复清单（建议按此顺序闭环）

交付 / NSIS 发布前必须修复（硬伤）：

1. updater 禁用（或改 feed 为自有仓库），并同步更正「使用说明.txt」；
2. 启动器去掉无条件 `--no-sandbox`，改为故障开关（默认关闭、报 0x80000003 时提示启用）+ 收窄 taskkill 范围（按 PID 或窗口归属）；
3. sidecar 孤儿收尾：parent-pid watchdog（sidecar 侧监测父进程存活）+ main 侧 window-all-closed/app-exit 全路径收尾 + `waitForReady` 超时 catch-kill；
4. token 外发面：外跳前剥离 `?token=` 查询参数（或对携带 token 的 URL 拒绝 openExternal）；
5. 文档补齐：cf860207/8ad080f9 变更日志、打包态默认启用 embed 的 ADR（含 §7.1-6 口径）、命名收敛（GuiJu/OpenPlan/Proma 三层统一）。

NSIS 发布前硬性前置（验收闭合）：

6. P3 真机清单 8 项逐项打勾（restart-on-exit、托盘重开、安装目录零写入、真桥链路等）；
7. 壳侧监管行为至少补 1 条自动化口径（如 sidecar 孤儿回收的可测断言），避免「只断言文件存在」的假测试；
8. P2 拍板项落地确认：browser-host 是否补齐 Proma browser-controller 的下载守卫/popup 白名单，或在方案文档声明 transport 契约差异并留记录。
