# 0066 终态决策卡采用 assistant_final 可选 nextActions 与 Run 落盘

- 状态：已采纳
- 记录日期：2026-12-19
- 决策者：用户
- 基线：v0.13.30
- 关联：[方案 2026-12-19-001](../plans/2026-12-19-001-对标通用Harness能力补齐方案.md)、`server/终稿.mjs`、`server/runs.mjs`、`client/src/components/ChatPanel.jsx`、`REQUIREMENTS.md` R2/R3/R20

## 1. 背景

终稿后只有文字，用户需要自己再输入下一步（如「继续补第 3 章」「查看产物」）。交互中枢与 `ask_user` 批量已覆盖运行中交互，但终态没有轻量的可选后续动作入口。

## 2. 问题

如何让终稿附带最多 3 个可点击的后续选项，且刷新/回放后仍在、旧事件不显示、不引入任意 HTML/脚本内联渲染？

## 3. 备选方案

### 方案 A：新增独立事件 `assistant_next_actions`

- 做法：终稿后单独发一条事件并单独落盘。
- 代价/风险：与 `assistant_final` 的「唯一终稿写入点」分裂，前端需要处理两条事件的到达顺序与去重；刷新回放依赖额外事件。

### 方案 B：`assistant_final` 增加可选 `nextActions` 并由 `runs.mjs` 唯一落盘（采用）

- 做法：
  - 契约：`assistant_final` payload 增加可选 `nextActions: Array<{ id, label, kind: "reply" | "app_action", prompt?, action?, recommended? }>`，最多 3 条，缺省不显示；向后兼容，不升 `PROTOCOL_VERSION`。
  - 来源：模型在终稿末尾输出约定 JSON 尾块，由 `server/终稿.mjs` 纯函数解析剥离（不进正文）并做元素级校验：`app_action` 只允许白名单枚举（`open_artifacts` / `open_settings` / `continue_goal`）；`reply.prompt` ≤ 200 字；解析失败 / 超 3 条 / 全不合法 → 静默不显示。
  - 落盘：`runs.mjs` 的 `recordRunFinalText` 增加 `nextActions` 参数与持久化字段；同文本重复写入时合并/更新 `nextActions`，文本修正时同步替换；迟到事件同口径。
  - 前端：终稿下方渲染 chips（`recommended` 置前高亮）；`reply` 等价发送；`app_action` 调既有面板入口；无 `nextActions` 的旧事件不渲染。
- 优点：单一终稿写入点与单一事件；刷新/回放天然一致；纯文本、无 HTML 注入面。
- 代价/风险：模型不按格式输出时静默降级（不显示）；需要在实施时逐一核对前端消费方对 `assistant_final` data 形状的断言。

### 方案 C：由前端根据正文猜测后续动作

- 代价/风险：不可靠、不可测，容易误导用户。

## 4. 决策

选择**方案 B**。适用边界：`nextActionCard` 开关默认开启；动作仅限白名单；不改变 `assistant_final` 的文本语义与 `runs.mjs` 唯一写入点。

## 5. 理由

- 终稿与后续动作原子落盘，SSE 实时与刷新回放共用同一份数据。
- 白名单与长度上限保证可预期、无越权动作；解析失败静默降级不影响终稿本身。

## 6. 影响

### 正面

- 终稿下方出现最多 3 个可点选项，点击即发送或打开面板；刷新后仍在。

### 负面 / 代价

- 提示词需约定尾块格式，模型可能偶发不输出；此时与现状一致（无 chips）。

### 迁移与回滚

- 迁移步骤：无数据迁移；旧 Run 事件无 `nextActions` 时不渲染。
- 回滚方式：关闭 `nextActionCard` 开关。
- 数据/契约兼容性：`assistant_final` 仅追加可选字段，不升协议版本。

## 7. 验证

- 新增 `scripts/终态决策卡测试.mjs`（`test:next-action`）：解析/剥离/白名单/超限丢弃/元素校验（纯函数）；行为级（复用事件注入方式）chips 数量、`recommended` 置前、`reply` 点击等价发送、`app_action` 白名单外不渲染、解析失败不显示、无 `nextActions` 不渲染、SSE 与刷新一致、重复写入/文本修正更新。
- 回归：`test:event-payload`、`test:run-payload`、`test:run-view`、`npm run verify`。

## 8. 复审触发条件

- 模型侧尾块格式命中率低，或需要更多动作类型（如任意命令/内联配置卡）。

## 9. 参考

- [方案 2026-12-19-001](../plans/2026-12-19-001-对标通用Harness能力补齐方案.md) §5.3.1、§13
- `server/终稿.mjs`、`server/runs.mjs`、`client/src/components/ChatPanel.jsx`
