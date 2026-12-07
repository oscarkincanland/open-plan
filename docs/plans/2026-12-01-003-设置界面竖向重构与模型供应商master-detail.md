# 设置界面竖向重构与模型供应商 master-detail（2026-12-01-003）

> 分级：S3（跨 `client/src/components/SettingsPanel.jsx`、`client/src/components/模型设置页.jsx`、`client/src/styles.css`、`client/src/App.jsx`、测试与文档）
> 用户指令：2026-12-01「应该是按照这个来做的呀，竖向的……需要把左侧的目录行都覆盖掉……我的模型供应商切换都切换不了……说好的是重构不是优化」。
> 设计依据：`docs/demos/2026-11-27-设置界面重构低保真.html` Board A（设置总览 / 通用）与 Board B（模型与推理）。
> 取代：`docs/plans/2026-12-01-002-设置界面按线框图重构.md`（该方案依据 2026-10-12 横向标签线框图，方向错误，仅保留为历史记录）。

## 1. 目标与范围

### 1.1 做

1. **设置窗口化**：设置打开后覆盖整个应用窗口（含左侧项目/会话目录），不再以主内容区浮层的形式保留左栏。
2. **竖向导航**：左侧按低保证 Board A 分组：
   - 常用：通用、外观与交互、模型与推理
   - Agent：对话与权限、能力与插件、记忆与上下文
   - 工作区：项目与工作区、归档历史
   - 连接：网络与搜索、地图与底图、Office 与运行环境
   - 系统：数据与隐私、功能开关（高级）、诊断与日志、关于与更新
3. **页面映射**：现有设置分区逐项落到新导航；不删除能力，不做双入口。
   - 通用：默认模型（复用现有 `agentSetDefaultModel`）、当前工作区/项目、启动与草稿等已有信息只读/可写项。
   - 外观与交互：现有主题、皮肤、字号、批注高亮、动效。
   - 模型与推理：现有模型页重排为 master-detail。
   - 对话与权限：现有审批与权限 + 对话行为项。
   - 能力与插件：现有服务集成中的 Skills / MCP / Pi 插件入口与摘要。
   - 记忆与上下文：现有项目/记忆策略中与记忆、上下文相关的项。
   - 项目与工作区：现有项目管理与项目运行设置。
   - 归档历史：原样迁移。
   - 网络与搜索：现有模型网络、代理、搜索后端与凭据。
   - 地图与底图、Office 与运行环境：从现有服务集成按类型拆出；本轮先复用现有卡片，不重写服务页。
   - 数据与隐私：本地数据路径、无遥测说明、导出/导入入口（P0 展示）。
   - 功能开关：原功能开关分区，降为「系统」下高级项。
   - 诊断与日志：现有高级/诊断内容。
   - 关于与更新：版本、Pi/OfficeCLI 版本、许可说明（只读）。
4. **模型页 master-detail**：左侧供应商列表（已接入 / 套餐 / 目录 / 自定义），右侧详情（详情头、默认模型与推理、上下文与压缩、模型清单、凭据与协议）；**点击供应商行即切换右侧详情**，不再使用右侧抽屉。
5. **设置搜索（P0）**：顶部搜索框过滤左侧导航与设置行关键词；至少支持导航页名、供应商名、模型 ID、代理/审批/字体等别名。
6. **真实 UI 测试**：把「设置页线框图测试」改为验证竖向导航、全窗口覆盖、供应商点击切换、右侧详情更新；不再用源码字符串断言冒充 UI 验证。

### 1.2 不做

- 不重写 Skills / MCP / Pi 插件 / 项目管理页；设置只放入口与摘要。
- 不实现 P1：分模式默认模型、上下文压缩阈值/超长策略白名单、拒绝规则新增、工作区信任切换（已有 API 的 UI 后置）、系统通知、服务端配置导入导出。
- 不实现 P2：应用内更新安装、插件热插拔、多窗口、i18n。
- 不取消审批；不新增 Office 模式；不做云同步/遥测；不引入数据库/新框架。
- 旧导航死代码（`navBody/renderPlansView/renderProvidersView/renderDetailDrawer/renderGroup` 等）已在 2026-12-01 收口删除，见 §7.5。

## 2. 界面与操作怎么变（用户视角）

**改前**：设置是主内容区里的横向标签页，左侧项目/会话目录仍然可见；模型页是「我的供应商」卡片列表，点行不切换，必须点「编辑」打开右侧抽屉。

**改后**：点「设置」后整个窗口切换为设置窗口：左侧是竖向分组导航（常用 / Agent / 工作区 / 连接 / 系统），右侧是当前页内容，应用左栏被完全覆盖。进入「模型与推理」后，左侧是供应商列表，右侧是选中供应商详情；**点任意供应商行，右侧标题、状态、模型清单立即切换**；测试连接、设为默认、删除、模型参数抽屉、URL 拉取、凭据编辑仍在右侧详情内完成。

## 3. 复用清单（复用 X，新增 Y，不新增 Z）

- **复用**：
  - `SettingsPanel.jsx` 现有各 section 的表单、状态与 API（外观、网络、服务、项目、归档、权限、开关、高级）。
  - `模型设置页.jsx` 现有数据加载、`renderDetail()` 内容、`模型参数抽屉`、URL 拉取、套餐接入、目录导入、`probeAgentModel`、`diagnoseAgentModel`。
  - `ProviderIcon`、`btn-sm`/`btn-xs`、`sp-section`/`sp-row`/`sp-badge`/`sp-input` 等既有样式与令牌。
  - 设置搜索复用现有 `Icon` 与输入样式，不新建组件库。
- **新增**：
  - 设置窗口壳：`.settings-window`（全窗口 fixed/inset）、`.settings-window-nav`（竖向分组）、`.settings-window-content`。
  - 模型 master-detail：`.model-master`（左侧列表） + `.model-master-detail`（右侧详情）；从 `renderDetail()` 抽取为 `renderProviderDetail()`，去掉抽屉容器。
  - 设置搜索状态与过滤函数（导航页 + 行关键词）。
- **不新增**：供应商数据源、第二套模型列表、第二套审批/网络/项目设置、后端新接口（诊断接口已存在）。

## 4. 验收

1. 打开设置后：应用左栏（项目/会话目录）不可见；设置窗口覆盖整个视口。
2. 左侧竖向导航包含上述 5 组；逐项点击，右侧标题与内容切换；默认落在「通用」。
3. 模型与推理：
   - 左侧供应商列表可见，含已接入/套餐/目录分组。
   - 点击任一供应商行，右侧详情标题、状态徽标、模型清单随之切换；页面不再出现右侧抽屉。
   - 详情内「测试连接」「设为默认」「模型清单」「参数」「凭据与协议」可用；`测连接` 仍显示每模型结论。
4. 设置搜索输入「模型」「代理」「审批」能过滤导航或高亮对应行。
5. 既有设置能力可到达且不回归：外观、网络、服务、项目、归档、权限、功能开关、高级。
6. 真实浏览器测试通过（竖向导航、全窗口覆盖、供应商切换、详情更新、无 pageerror）；`test:settings-model`、`test:provider-catalog`、`test:ui-smoke`、`npm run verify` 通过。
7. 已知无关失败（`test:design-tokens`/`test:ui-guard`/`test:component-spec`）按基线单独说明，不混入本次结论。

## 5. 风险与回滚

- 风险：设置壳大改导致所有设置页选择器失效；模型页从抽屉改 master-detail 可能漏掉详情入口；全窗口覆盖可能影响其他 module（成果/任务中心）的布局。
- 对策：只给 settings module 加覆盖类 `body.desktop-host .module-view.settings-module { inset: 34px 0 0 0; }`（普通 Web 下 `inset: 0`），不改其他 module；模型详情复用 `renderDetail()` 内容，仅换容器；切换供应商前对未保存 draft 做确认；保留旧 section id 供 UI 自操作与测试；测试改用真实点击与可见性断言。
- 回滚：还原 `SettingsPanel.jsx`、`模型设置页.jsx`、`styles.css`、`App.jsx` 对应改动；不涉及数据迁移。

## 6. 对抗审查

- 审查者：独立子代理（Plan，只读；与方案作者不共享上下文）
- 日期：2026-12-01
- 结论：方向可行，但原方案不能直接交付——与 DESIGN 明文冲突、覆盖左栏的 CSS 特异性不足、三个既有测试必红/假通过、模型页状态生命周期未定义。
- 证据与处置：

| # | 问题（证据） | 处置 |
|---|---|---|
| P0-1 | `DESIGN.md:367` 仍写「顶部状态条 + 横向标签页」，`:373` 写「不再使用左栏供应商列表、详情统一右侧抽屉」，与本方案相反 | 实施第一步先改 DESIGN §7.1 为「全窗口 + 左侧竖向导航 + 模型 master-detail」；旧横向描述删除或标注被取代 |
| P0-2 | `styles.css:10016` `.module-view { inset:0 0 0 var(--sidebar-w) }`，`:260` `body.desktop-host .module-view` 特异性更高；只写 `.module-view.settings-module { left:0 }` 不生效 | 改为 `body.desktop-host .module-view.settings-module { inset:34px 0 0 0; }` 并在 `App.jsx:3808` 加 `settings-module` class |
| P0-3 | `设置页线框图测试.mjs:104-105` 断言横向 10 标签；`设置导航与模型页测试.mjs:36-48/:72` 断言 `settings-hero/SETTINGS_TABS/model-detail-drawer`；`供应商目录与一键导入测试.mjs:170-180` 断言旧标签与 `model-page-body`；`设置导航与模型页测试.mjs:105` 对 `.settings-nav` 的断言命中的是废弃 CSS，属假通过 | 三个测试逐条改为竖向导航、全窗口覆盖、master-detail、点击切换；删除对 `model-detail-drawer` 的断言；新增真实点击断言 |
| P1-4 | `模型设置页.jsx:286-293` 切换供应商会重置 `draft`；`:374-382/:723-732` 的 `drawerOpen` 在删抽屉后成死代码 | 删除 `drawerOpen/openDetail/closeDetail/renderDetailDrawer`；切换前用 `askConfirm` 保护未保存 draft；`selection.type=new/catalog/plan/library/diagnostics` 都在右侧常驻详情呈现 |
| P1-5 | 现有搜索只有页内局部搜索；验收写「过滤或高亮」不可证伪 | P0 收敛为**导航级过滤 + 选中页高亮**：搜索框过滤左侧页面项与别名（模型/供应商/代理/审批/字体），不承诺跨 15 页行级过滤；无结果时显示「没有匹配的设置页」 |
| P1-6 | `App.jsx:3809-3821` 仍有「设置/记忆与沉淀」module-head 页签，与新竖向导航双标题 | 移除 settings 的 module-head；SettingsPanel 自带 titlebar（三点、搜索、完成）；「记忆与沉淀」并入竖向导航「记忆与上下文」，`onOpenSettings("memory")` 映射到该页 |
| P1-7 | 现有测试对无供应商/无未配置行直接跳过；点行切换可能假通过 | 运行时测试必须：设置容器 `rect.left===0`、应用侧栏不可见、点击第二个供应商后 `.model-detail-head h4` 文本变化、`.model-detail-drawer` 数量为 0、5 组导航文案存在、搜索后导航项数下降 |
| P2-8 | `styles.css:10070-10080` 已有竖向 `.settings-nav` 样式但无引用；`:10092` 已有 `.model-page-body` 两栏 grid 被 `:16145 display:block` 覆盖 | 复用 `.settings-nav` 类名与样式并扩展；模型页复用 `.model-page-body` grid，删除覆盖规则；不另造第二套命名 |
| P2-9 | S3 一次做全窗壳、15 页、master-detail、搜索，无分阶段 | 分三段：A 壳+竖向导航（复用现有 section）；B 模型 master-detail；C 导航搜索。每段跑对应测试，最后统一 verify |

- 已确认可行：`.module-view` 相对视口绝对定位，正确特异性下可覆盖左栏；`renderDetail()` 内容完整、由 selection 驱动，可搬入常驻右栏；供应商数据/API 复用清单属实。

## 7.5 第二轮独立评审（用户 2026-12-01 追加：精简/开关/模型重复/不可用模型）

- 审查者：独立子代理（Plan，只读；与实现作者不共享上下文）
- 结论：返回键/三圆点已修；但“简化模型配置”仍有死代码，裸 ID 去重会误合并跨网关同名模型，开关有双滑块回归，只读残留未清。
- 处置：
  - P0 死代码：`模型设置页.jsx` 的 `renderPlansView/renderProvidersView/renderDetailDrawer/navBody/renderGroup` 等旧渲染函数不再被调用，其中 `renderProvidersView` 引用了已删除的 `libraryRows`。**已删除**（2026-12-01 收口），同时补回误删的 `selectedModelInfo/availableModels/hasUnsavedDraft`。
  - P1 裸 ID 去重误合并：已改为 **网关 + 模型裸 ID** 去重；`/api/models` 增加 `gateway`（来自供应商 Base URL host），跨网关同名模型保留，同网关套餐/普通供应商只保留当前/默认的一条。
  - P1 默认模型选中值丢失：General 默认模型 select 增加「当前默认（不可用或已去重）」兜底项。
  - P1 开关双滑块：设置内原生 checkbox 统一样式，`input:not(.sp-switch)` 排除既有 `.sp-switch`，不再叠加 `::before/::after`。
  - P1 只读残留：移除 Office「服务集成」纯展示块、权限页只读“当前模式”、诊断页重复版本/字体；能力与插件、数据与隐私两个纯展示页从导航移除（13 页）。
  - P1 Ctrl K 假承诺：设置窗口内 Ctrl/Cmd+K 聚焦设置搜索并阻止全局命令面板。
  - P2 同网关判定：仍按 Base URL host；同 host 不同 path 可能多标，但只作为提示，不自动删除。
  - P2 测试：`test:settings-wireframe` 34 项通过（含无三圆点、对话模型选择器无不可用/无重复 ID）；`test:chat` 冒烟改用新返回键；`test:flags-e2e` 判据 1–10 通过。
- 遗留：上游 Key/套餐过期与网络错误无法由前端根治，只能通过“同网关”提示、连接诊断与模型可用性过滤降低误用；用户可在 `⋯ → 删除供应商` 手动移除冗余套餐配置。

## 7. 实施记录

- 设置外壳：`SettingsPanel.jsx` 改为 `.settings-window`（标题栏 + 左侧 `.settings-nav` 竖向 5 组 / 15 页 + 右侧 `.settings-window-content`）；`App.jsx` 的 settings module 加 `settings-module`，移除旧 module-head 与「设置/记忆与沉淀」页签，`onOpenSettings("memory")` 映射到「记忆与上下文」；`styles.css` 用 `body.desktop-host .module-view.settings-module { inset: 34px 0 0 0; }`（普通 Web `inset: 0`）覆盖应用左栏。
- 模型页：`模型设置页.jsx` 改为 `.model-page-body` 两栏 master-detail（复用既有 `.model-page-nav` / `.model-nav-item` / `.model-page-detail` 样式）；左侧列已接入 / 套餐 / 目录（Pi 内置库、连接诊断、自定义供应商），右侧常驻 `renderDetail()`；点击供应商行切换详情，不再调用 `renderDetailDrawer()`。连接诊断新增 `renderDiagnosticsDetail()`；Pi 内置库复用既有 `供应商库` 组件。切换供应商前用 `askConfirm` 保护未保存 draft。
- 导航搜索：`SETTINGS_SEARCH_ALIASES` + 导航级过滤；无结果显示「没有匹配的设置页」；清空恢复 15 页。
- 新增页面：通用（模型/项目/工作区/外观/运行状态）、能力与插件（入口与摘要）、数据与隐私（本地路径/重置）、关于与更新（版本/许可）；地图与底图、Office 与运行环境从原服务集成按块拆分；记忆与上下文复用 `MemoryTab`。
- 测试：
  - `scripts/设置页线框图测试.mjs` 重写为真实浏览器：设置窗口 `rect.left=0`、`elementFromPoint` 命中设置窗口、5 组/15 页、默认通用、点击供应商行详情变化、无抽屉、Pi 库/连接诊断时间线、搜索过滤、逐页切换、无 pageerror。实测 **32 项通过 / 0 项失败，RESULT: PASS**。
  - `scripts/设置导航与模型页测试.mjs`、`scripts/供应商目录与一键导入测试.mjs` 更新到竖向导航与 master-detail；`scripts/开关设置端到端测试.mjs` 改用标题栏「完成」并修复 canvas 展开/React 绑定轮询，实测判据 1–10 通过。
  - `test:settings-model`、`test:provider-catalog`、`test:ui-actions`、`test:motion`、`test:css-syntax`、`test:ui-smoke`、`test:flags-e2e`、`npm run verify` 通过。
- 遗留：P1（分模式默认模型、推理档位、上下文压缩策略）与 P2（更新安装、插件热插拔、多窗口、i18n）未做；能力与插件/数据与隐私已从导航移除（纯展示），关于与更新仅保留版本信息；模型页头已移除重复的「当前 Agent 模型」下拉，改由输入栏切换。
