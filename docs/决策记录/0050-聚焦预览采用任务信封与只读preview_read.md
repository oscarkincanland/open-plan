# 0050 聚焦预览采用任务信封元数据与只读 preview_read

- 状态：已采纳
- 记录日期：2026-11-30
- 决策者：用户（2026-11-29 确认按方案 2026-11-29-001 全量实施 P0）
- 基线：develop @ `9d2b9389`
- 关联：[2026-11-29-001 P0 实施方案](../plans/2026-11-29-001-P0实施方案-模型参数浏览器预览与UI自操作.md)、[REQUIREMENTS.md](../../REQUIREMENTS.md) R1/R4、`server/task.mjs`、`server/agent.mjs`

## 1. 背景

用户希望 Agent 知道“当前正在看哪个预览”，并能主动读取当前 HTML / Markdown / 文本预览的正文，而不是让用户复制粘贴或重新描述路径。

同页点击、滚动、元素 ref 与高亮属于更强的预览桥（P1），P0 只做元数据 + 只读正文。

## 2. 决策

1. **任务信封新增可选 `focusedPreview`**：`{ tabId, kind, title, path, page?, scroll?, selection?{text}, updatedAt }`。`path` 必须是工作区相对路径；`selection.text` 截断 2000 字符且不传 HTML；无选区省略 `selection`；无预览时为 `null`。`createTaskEnvelope` 必须显式放行该字段（白名单信封不会透传未知字段）。
2. **客户端以 App 的 `activeCanvasTab` 为唯一事实源**：切换/关闭标签时清理对应的 `previewContexts`；DocViewer 对 HTML iframe / Markdown / 文本预览去抖 300ms 上报滚动与选区，PDF/DOCX/PPTX 能拿到页码就带，拿不到不阻塞。
3. **只读工具 `preview_read`（仅 Work）**：
   - 参数 `{ mode?: "text"|"outline", maxChars?: number }`，默认 text / 12000，上限 30000；
   - 读取 `entry.task.focusedPreview.path`；先 `path.resolve(workspace, rel)` + `isInside`，再 `resolveReadablePath`，并对最终可读路径再次 `isInside`；
   - 拒绝 `.oaw/`、`.sessions/`、`.规聚会话/`、`node_modules/` 与工作区外路径；
   - `.html/.htm` 用既有 `htmlToMarkdown`；`.md/.txt` 直接读；其他格式返回“P0 只支持 HTML / Markdown / 文本”；
   - 不写文件、不触发预览刷新、不把正文写进事件/审计。
4. **提示词注入摘要**：`buildDynamicContext` 增加一行「当前聚焦预览」摘要（kind / title / path / page / selection 字符数），提示模型按需调用 `preview_read`，不注入全文。
5. **能力计划**：`planTaskCapabilities` 在 `task.focusedPreview?.path` 且 Work 时声明 `preview` 能力；Chat / Review 白名单不含 `preview_read`。

## 3. 备选方案

- **A. 每轮直接把预览全文塞进任务信封**（放弃）：token 膨胀、与用户实际选区无关，还可能包含敏感内容。
- **B. 前端提供通用 fetch/eval 接口给 Agent**（放弃）：越过只读边界，无法审计。
- **C. 新增 SSE 预览桥请求**（推迟到 P1）：需要新事件与非 persist 通道；P0 先用工具内读取闭环。

## 4. 影响

### 正面

- Agent 能回答“当前预览是什么/正文写了什么”，不需要用户重复描述。
- 路径双重校验 + 运行时目录黑名单，读取边界清晰。
- 信封只带元数据，token 成本可控。

### 负面 / 代价

- 非 HTML/MD/TXT 的正文读取要到 P1；DOCX/PPTX 页码能力取决于现有预览组件。
- 前端需要维护 `previewContexts` 并清理，存在“标签已切换但上下文未更新”的测试要求。

### 回滚

- 移除信封字段与工具即可；旧任务信封没有 `focusedPreview` 时工具返回可解释错误，不影响其他能力。

## 5. 实施约束

- 不在事件注册表新增事件。
- `preview_read` 元数据：`readOnly: true`、`sideEffectScope: "none"`、`riskLevel: "low"`、结果预算 16KB。
- 不把选区文本或正文写入 Run 事件、审计或日志。

## 6. 验证与验收

- `test:preview-context` 断言信封包含 `focusedPreview`、路径相对化、选区截断、切换/关闭清理。
- `test:preview-read` 用临时工作区验证 HTML/MD/TXT 读取、路径穿越拒绝、非支持格式提示。
- `test:capability-contract` 验证 `preview_read` 只在 Work；`test:preview-render` 不回归。
