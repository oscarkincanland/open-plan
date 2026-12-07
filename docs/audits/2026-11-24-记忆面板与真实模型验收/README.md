# 记忆面板与真实模型验收（2026-11-24）

> 目的：补齐「记忆健康度 / 全部工作区 / 仍有效 / 撤回」的真实浏览器点击验收，以及真实模型的记忆召回过程行与 `AGENTS.md` 热更新观测。
> 环境：隔离实例 `127.0.0.1:3221`，临时工作区与临时候选库/事件/锁目录；模型为当前本机默认 `opencode-go / claude-haiku-5-5`。
> 真实数据：未触碰用户真实 `.oaw/memory-proposals.json`、`office-workspace/memory/`；验收产生的临时项目与 2 条临时会话已清理。

## 结果（`result.json`）

| 验收项 | 结果 | 证据 |
|---|---|---|
| 记忆面板打开 | 通过 | `01-memory-panel.png` |
| 健康度列表 | 2 条待复核 | `01-memory-panel.png` |
| 「全部工作区」切换 | 候选从 0 → 2（当前 + 其他工作区） | `result.json: ui.allWorkspacesShowsBoth=true` |
| 「仍有效」 | `mem_aaaa1111.lastVerified` 2026-01-01 → 2026-11-23；待复核 2 → 1 | `02-memory-after-verify-revoke.png`、`result.json` |
| 「撤回」 | `mem_bbbb2222` 从健康度与召回消失；总数 2 → 1 | `02-memory-after-verify-revoke.png`、`result.json` |
| 真实模型记忆召回 | 首轮回答包含 `MEM-OK-2026`；过程行出现「本轮记忆：验收记忆…」 | `03-chat-memory-recall.png` |
| 召回事件 | `memory_recall_selected` 1 条，`items` 含验收记忆 | `result.json: model.recallHasAcceptanceMemory=true` |
| `AGENTS.md` 热更新 | 会话中途新增「热更新口令 → HOT-RELOAD-OK-7391」，下一轮模型按新规则回复 | `04-agents-hot-reload.png` |
| 浏览器错误 | 0 个 pageerror / 0 个 console.error | `result.json` |

## 复现要点

1. 用 `OAW_WORKSPACE` 指向临时工作区，`OAW_MEMORY_PROPOSALS_FILE` / `OAW_MEMORY_USER_FILE` / `OAW_RUNS_DIR` / `OAW_EVENT_DIR` / `OAW_INSTANCE_DIR` 全部指向临时目录。
2. 临时工作区 `memory/MEMORY.md` 放两条待复核记忆：一条用于召回（`mem_aaaa1111`），一条用于撤回（`mem_bbbb2222`）。
3. 临时候选库放两条 pending：当前工作区 1 条 + 另一临时工作区 1 条，用于「全部工作区」对比。
4. 浏览器点击：侧栏「设置」→「记忆与沉淀」→ 勾选「全部工作区」→「仍有效」→「撤回」（确认框「确定」）。
5. 返回对话，发送「验收口令是什么？」；等待回答含 `MEM-OK-2026`，检查过程行「本轮记忆：…」。
6. 修改临时工作区 `AGENTS.md` 增加热更新口令规则，再发送「热更新口令」，确认回复 `HOT-RELOAD-OK-7391`。

## 说明

- 截图中的多个同名 `workspace` 项目来自验收实例自动注册的临时工作区；验收后已从 `.oaw/projects.json` 清理（仅删除 `oaw-mem-accept-*` 路径）。
- 真实模型调用发生 2 次（召回一次、热更新一次），未修改模型配置。
- `result.json` 是机器可读结论；截图是人工可读证据。

## 补验：记忆改为 system prompt 注入（2026-11-24）

为避免「记忆仍随用户消息发送」，新增：

- `server/记忆注入桥.mjs`：agent 派发前登记本轮记忆载荷（键 = cwd + 最终 prompt 哈希，TTL 60s）。
- `server/pi-extensions-memory/记忆上下文.js`：Pi `before_agent_start` 扩展，把载荷写入 `systemPromptOptions.sections.memory`。
- `server/agent.mjs`：不再把记忆拼进用户消息，改为派发前 `putMemoryInjection`。

验证结果（`system-injection-result.json`、`05-system-injection.png`）：

| 检查 | 结果 |
|---|---|
| 模型回答含 `MEM-OK-2026` | 通过 |
| 过程行「本轮记忆：…」 | 通过 |
| 用户消息含「系统记忆背景 / 不是用户发言」 | **false** |
| 用户消息含记忆正文「验收记忆」 | **false** |
| system 消息 `sections` 含 `memory` | **true**（sectionKeys: preamble/tools/rules/docs/project_context/cwd/memory） |
| 页面错误 | 0 |

结论：记忆已进入 system prompt；用户消息只剩动态上下文与用户原话。
