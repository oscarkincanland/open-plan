# 0063 工具按需检索采用 Pi 原生 tool_search 与白名单过滤桥接

- 状态：已采纳
- 记录日期：2026-12-19
- 决策者：用户
- 基线：v0.13.30
- 关联：[方案 2026-12-19-001](../plans/2026-12-19-001-对标通用Harness能力补齐方案.md)、[ADR 0061](0061-Work工具按域按需激活与同会话只增不减.md)、`server/工具检索.mjs`、`server/task.mjs`、`server/agent.mjs`、`REQUIREMENTS.md` R20

## 1. 背景

Work 模式已有按域常驻激活（ADR 0061，普通问答约 23 个核心工具），但意图正则漏判、跨域组合与近义描述仍会缺工具。Pi 1.7.0 自带 `tool_search` 扩展（BM25 检索 + 会话记录），但其候选集只看工具定义的静态 `exposure`（`deferred`/`codemode`），而规聚四模式共用同一批工具定义，静态标记会击穿模式白名单。

## 2. 问题

如何在不自研检索、不引入第二份工具白名单、不破坏按域激活与模式边界的前提下，给 Work 模型一个「发现并加载未激活工具」的兜底入口？

## 3. 备选方案

### 方案 A：自研 tool_search 与检索算法

- 做法：在规聚侧实现检索工具与排序。
- 优点：完全可控。
- 代价/风险：与 Pi 自带能力重复（违反 AGENTS §4.2 不重复造轮子），且需自行维护会话 transcript 记录。

### 方案 B：复用 `createToolSearchExtension()` + 白名单过滤 Proxy（采用）

- 做法：`server/工具检索.mjs` 导出 `createToolSearchBridge({ getAllowedTools, onLoaded })`，对 `ExtensionAPI` 套 `Proxy`：`getAllTools` 实时返回「`toolPolicyForMode(当前模式).tools` ∩ 未激活」并只在该层伪装 `exposure: "deferred"`；`setActiveTools` 拦截越权名称抛 `TOOL_SEARCH_ESCALATION`；`registerTool` 包装以在检索后触发 `tool_search_loaded` 事件。工具本体、BM25、`limit=8`、精确名优先与 transcript 记录全部走 Pi 原生导出。
- 优点：零自研检索；候选集天然满足模式边界与开关门控；只用包公开导出，不深导入。
- 代价/风险：依赖 Pi 1.7.0 `ExtensionAPI` 形状与 `exposure` 语义，升级内核需回归 `test:tool-search`。

### 方案 C：给域工具静态标 `exposure: "deferred"` 并直接启用扩展

- 做法：把 57 个域工具定义改为 deferred，直接加载 Pi 扩展。
- 优点：接线最少。
- 代价/风险：Chat 一旦激活 `tool_search` 即可搜出并加载 `write`/`bash`/`map_*`，绕过 `task.mjs` 唯一白名单；`cad_*`/`canvas_*`/`chart_*` 由运行开关在调用期求值，静态字段感知不到。

## 4. 决策

选择**方案 B**。适用边界：仅 Work（`agent`）模式；`tool_search` 只进 Work 白名单；默认开启，`OAW_TOOL_SEARCH=0` 回退；与 ADR 0061 按域激活**两层并存**（按域常驻为主，`tool_search` 兜底）；Chat / Office / Review 与子会话不启用。

## 5. 理由

- 唯一事实源：可检索集由 `toolPolicyForMode(mode).tools` 运行时求值，不新增第二份可检索白名单。
- 可回滚：开关关闭时不注册扩展、白名单不含 `tool_search`，行为与改动前一致。
- 会话连续性：策略重算时保留「已检索加载 ∩ 当前模式白名单」；恢复会话从 transcript 系统消息重放 `toolsAdded/toolsRemoved` 还原上次激活集，不把创建期全量激活带进正式集合。

## 6. 影响

### 正面

- Work 模型在按域正则未命中时可主动检索并加载白名单内工具，减少「工具不可用」类硬失败。
- 核心常驻组 23 → 24，仍满足 `test:harness-perf` 的 `core.length <= 25`。

### 负面 / 代价

- 工具集合变化会使工具前缀缓存失效一次；仅模型真正检索时发生，`limit` 默认 8。
- 中文切词依赖 `Intl.Segmenter`，必要时只补工具描述关键词，不改内核。

### 迁移与回滚

- 迁移步骤：无数据迁移；新事件 `tool_search_loaded` 随注册表登记。
- 回滚方式：`OAW_TOOL_SEARCH=0` 或在设置页关闭「工具按需检索」。
- 数据/契约兼容性：新增可选事件；不改既有事件/API 形状。

## 7. 验证

- 新增 `scripts/工具检索契约测试.mjs`（`test:tool-search`）：白名单边界、越权拒绝、中英文/精确名检索、策略重算保留、恢复会话首轮不污染、开关回退。
- 守护：`test:event-registry`、`test:event-emission`、`test:event-payload`、`test:tool-metadata`、`test:tool-presentation`、`test:harness-perf`、`test:capability-contract`、`npm run verify`。

## 8. 复审触发条件

- Pi 内核升级或 `ExtensionAPI`/`exposure` 语义变化。
- 核心常驻组 > 35 或 Work 工具总数 > 120。
- 出现通过 `tool_search` 越权加载工具的缺陷报告。

## 9. 参考

- [方案 2026-12-19-001](../plans/2026-12-19-001-对标通用Harness能力补齐方案.md) §5.1、§13
- [ADR 0061](0061-Work工具按域按需激活与同会话只增不减.md)
- `node_modules/@earendil-works/pi-coding-agent/dist/extensions/tool-search/*`
