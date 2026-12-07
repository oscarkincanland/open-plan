# 0049 UI 自操作采用动作白名单与 HTTP pending 队列

- 状态：已采纳
- 记录日期：2026-11-30
- 决策者：用户（2026-11-29 确认按方案 2026-11-29-001 全量实施 P0）
- 基线：develop @ `9d2b9389`
- 关联：[2026-11-29-001 P0 实施方案](../plans/2026-11-29-001-P0实施方案-模型参数浏览器预览与UI自操作.md)、[REQUIREMENTS.md](../../REQUIREMENTS.md) R19、`DESIGN.md` §7.1、`server/界面操作.mjs`

## 1. 背景

对标 Proma 的界面自操作能力后，P0 只落地 L0（观察）与 L1（视图操作）：Agent 读取当前模块/标签/侧栏状态，并能打开设置分区、打开画布标签、收起侧栏、最大化画布、高亮控件与显示 toast。

实现上曾有两条候选路径：新增 SSE 事件把动作请求广播给前端，或复用既有 `ask_user` 的“服务端挂起、客户端回传”模式。

## 2. 决策

1. **不新增 SSE 事件**。`server/事件存储.mjs` 对非 persist 事件直接返回 `null`，事件流收不到；强行 persist 又会在重连时被回放，导致界面动作被重复执行。UI 动作改走 HTTP pending 队列：
   - `GET /api/agent/ui-actions/pending?client=&tab=&thread=` 由目标标签轮询取动作；
   - `POST /api/agent/ui-actions/result` 回传执行结果；
   - pending 绑定 `clientId + tabId + threadId`，`requestId` 只消费一次，不一致或重复回传返回 409。
2. **动作白名单**：`state.read`、`module.open`、`settings.open`、`canvas.tab.open`、`canvas.tab.focus`、`sidebar.toggle`、`canvas.collapse`、`canvas.maximize`、`ui.highlight`、`ui.toast`。禁止关闭标签、修改主题/外观、任意 DOM/CSS/JS、文件操作与退出应用；`module.open` 排除 `map`，`canvas.tab.open` 排除 `mapPreview/design/chartWorkbench`。
3. **默认关闭**：运行开关 `uiSelfOperation`（env `OAW_UI_SELF_OPERATION`）默认 false；关闭时工具可见但执行直接返回 `UI_SELF_OPERATION_DISABLED`，不产生副作用。
4. **只在 Work 暴露**：`ui_state` / `ui_action` 只进 Work 白名单；Chat / Review 不声明、不持有。
5. **可审计、有限流**：每次动作写 `.oaw/ui-actions.jsonl`（action/params/ok/error，不写页面正文与密钥）；每分钟 ≤30 次；连续 3 次失败暂停 60 秒；3 秒超时返回 `UI_ACTION_TIMEOUT`，不自动重试。
6. **客户端约束**：只按 `data-ui-id` 查找控件，不接受 selector/XPath/JS；`ui.highlight` 只接受白名单 id，2 秒后移除；`ui.toast` 只渲染纯文本。轮询仅在开关开启、当前 thread 有活跃 Run、页面可见时以 400ms 运行。
7. **已知限制**：目标标签隐藏或关闭时不轮询会超时（`UI_TARGET_TAB_MISSING` / `UI_ACTION_TIMEOUT`），不广播到同客户端其他标签；P1 再评估“可见标签优先 + leader 兜底”。

## 3. 备选方案

- **A. SSE 事件投递**（放弃）：非 persist 收不到、persist 会回放；且全局事件流按 clientId 过滤，无法定向到具体窗口。
- **B. WebSocket 双向通道**（本批不做）：需要新增长连接类型与配额，收益不足以抵成本。
- **C. 客户端本地代执行 + 服务端只记意图**（放弃）：无法保证“执行了才返回”，模型会拿到假结果。

## 4. 影响

### 正面

- 动作定向、可回传结果、可审计；不会污染事件流与历史回放。
- 默认关闭 + 白名单 + 限流，误用面小。
- 复用 `pendingAsks` 的挂起/回传模式，不引入新依赖。

### 负面 / 代价

- 新增两个 HTTP 接口与客户端轮询；隐藏标签是 P0 已知限制。
- 工具可见但被拒绝，模型需要读懂 `UI_SELF_OPERATION_DISABLED` 并提示用户开启。

### 回滚

- 关闭 `uiSelfOperation` 即停用；还原 `server/界面操作.mjs`、`server/index.mjs` 路由、`server/agent.mjs` 两个工具、`server/task.mjs` 白名单与 `client/src/平台/界面操作总线.js` 即可。

## 5. 实施约束

- `ui_state` 只读、`sideEffectScope: none`；`ui_action` `sideEffectScope: userInteraction`、`riskLevel: low`。
- 不修改 `server/事件注册表.mjs`。
- 动作执行后不得主动抢输入框焦点；复用切片 B 的 `oaw:focus-composer` 只做“用户空闲时恢复”。

## 6. 验证与验收

- `test:ui-actions` 覆盖动作白名单、禁止动作、目标 tab 过滤、超时/限流、默认关闭、工具元数据。
- `test:runtime-flags-file`、`test:capability-contract`、`test:ui-smoke`、`npm run verify` 通过。
- 手工：开启开关后 Agent 打开设置 → 模型页并高亮；双标签验证只有目标标签执行；检查审计文件。
