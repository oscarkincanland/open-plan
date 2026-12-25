# 0054 专家 Agent 定义与自动派发

> 状态：已采纳　日期：2026-12-07　关联：方案 2026-12-07-006、ADR-0023（Team Lite）、ADR-0032（团队按需触发）、`REQUIREMENTS.md` R2/R3、`DESIGN.md` §7/§9

## 背景

用户希望在一次对话里让主 Agent 自动调用「审查 / 数据分析 / 数据可视化 / 报告编制」等专家。现状是：

- 智能体广场已有四类内置 persona（`.oaw/agents.json`，可自定义名称/指令/技能），但「带入对话」只是把指令填进输入框，不是可派发的子代理；
- `run_subagent` 只有 scout/reviewer/planner/verifier/worker 五个固定角色，不能按专家定义派发；
- 子代理不继承主会话历史，只拿到 900 字 AGENTS.md 摘要，记忆需要自己 read；
- 团队（Team Lite）按 Run 生命周期，不能自定义角色，也不持久化。

## 决策

1. **专家定义复用智能体广场**，不新增第二套存储。`.oaw/agents.json` 增可选 `role`（scout/reviewer/planner/verifier/worker）与 `expert`（默认 true）；缺省 role 为 `reviewer`（只读最安全）。
2. **`run_subagent` 增可选 `agent`**（id 或名称，精确 → 名称 → 包含；歧义报错并列候选）。命中专家时：
   - 角色以专家 `role` 为准（`worker` 在无写权限模式自动降级 `scout`）；
   - 注入专家 `prompt` + 技能摘要（技能根复用 `资源发现.skillRootCandidates`）；
   - 数据/可视化类 worker 专家额外获得 `chart_* / board_* / data_*` 工具；**只读角色只保留 `*_read`**，防止 verifier 静默写入。
3. **自动派发靠提示词目录 + 能力计划，不靠服务端硬派发**。Chat/Work 系统提示注入 `<available_experts>`（名称/id/角色/简介），规则明确：单一可隔离子任务优先专家；≥2 个可认领任务或 `/team` 仍走团队。能力计划新增 `experts`（Chat/Work）。
4. **共享记忆只读**：所有子代理（含团队队友）系统提示注入 `memory/MEMORY.md` 的有界索引（1200 字），正文按需 read；不给子代理 `memory_update`，写入仍由主会话走记忆准入。
5. **不持久化子会话**：专家派发仍是一次性 `run_subagent`，用完 dispose，不跨 Run；不改变 Team Lite 的 3 人/20 任务/不嵌套边界。

## 后果

- 四类专家可被主 Agent 在一次对话中自动调用，子代理卡片显示专家来源；用户仍可手动「带入对话」。
- 专家能力受固定角色工具集限制：`reviewer` 只有文本只读工具，不能直接解析 docx/xlsx/pptx；数据/可视化专家拿到 chart 工具但审批 owner 仍归父会话（遗留项）。
- 技能摘要依赖实际存在的技能目录；内置专家技能名已改为仓库实际存在的项。
- 提示词多了一段目录；预算受 `buildSkillCatalog` 同样的有界策略约束，不影响首字基线。

## 放弃的方案

- **服务端按关键词直接派发**：不可控成本，且模型无法解释为何不用。
- **持久化 child session / 跨 Run 专家**：违反 ADR-0023 Team Lite 边界，收益与风险不匹配。
- **另建 `.pi/agents/*.md` 加载器**：仓库没有该运行时加载器，等于第二套事实源。
