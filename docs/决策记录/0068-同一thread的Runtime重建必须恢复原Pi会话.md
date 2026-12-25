# 0068 同一 thread 的 Runtime 重建必须恢复原 Pi 会话

- 状态：已采纳
- 记录日期：2026-12-20
- 决策者：用户（“开始帮我修好为止”）
- 基线：v0.13.30
- 关联：[方案 2026-12-20-002](../plans/2026-12-20-002-会话空闲淘汰后上下文归零修复方案.md)、[0058](0058-桌面壳统一由Proma壳承载并移除自研壳.md)、[0061](0061-Work工具按域按需激活与同会话只增不减.md)

## 1. 背景

用户反馈同一会话内上下文用量会突然归零、继续提问时模型看不到历史。核查发现：空闲淘汰（30 分钟或会话数 >8）、页面刷新、服务重启后重建 Runtime 时，`_create` 没有 `sessionPath`，直接 `SessionManager.create()` 新建空 Pi 会话；前端 SSE 重连不带 sessionId，刷新后还复用旧 `oaw_thread_id`。实测同一 `thread-843501ed-…` 下有 5 份 Pi 会话文件，135 个 thread 中 27 个存在多份会话文件。

## 2. 备选方案

1. **只改前端不传旧 thread**：无法覆盖服务重启 / 空闲淘汰后的 SSE 自动重连，模型仍会丢历史。
2. **只延长空闲淘汰时间/取消淘汰**：不解决页面刷新、服务重启与工作区不一致时的重建，且增加内存占用。
3. **会话身份随 thread 持久化，Runtime 重建时恢复原会话文件（采用）**：前端携带当前 sessionId，服务端按映射/运行时记录/会话头解析原 JSONL 再 `SessionManager.open`；只有确实找不到或显式新建时才创建新会话。

## 3. 决策

1. **同一 client::thread 的 Runtime 重建必须恢复原 Pi 会话文件**：`_create` 无显式 `sessionPath` 时按「`.oaw/thread-sessions.json` 映射 → `.oaw/运行时记录.json` 最近 sessionId → `.规聚会话` 会话头 threadId」解析；工作区不匹配的会话不得复用；`newThread` 显式 `forceNewSession` 跳过恢复。
2. **淘汰前保留关联**：`sweepIdleSessions` 在 dispose 前把 thread→会话文件映射落盘（`.oaw/thread-sessions.json`，最多 500 条，写失败静默降级）。
3. **前端携带会话身份**：SSE URL 带 `session=<currentSessionId>`，`/api/agent/prompt` 请求体带 `sessionId`；服务端只接受真实 Pi 会话文件（`header.type === "session"`）且工作区匹配；`connected` 事件不得用 Runtime 新会话 id 覆盖前端当前会话身份（避免破坏预览/文档归属）。
4. **刷新进入空白新会话使用全新 thread**：不再复用 `localStorage.oaw_thread_id` 作为启动 thread；该键保留给运行中刷新探测，拿到真实 sessionId 后再更新。
5. **恢复并发单飞**：`resumeThread` 与 `getOrCreate` 共用 `creates` 单飞锁；`resumeThread` 缺省 `expectedSessionId` 时读取会话头真实 id，并按会话文件路径兜底复用。

## 4. 影响

- 正面：空闲淘汰、SSE 重连、页面刷新、服务重启后上下文不再归零，模型可继续看到历史；同一会话不再分裂出新 JSONL。
- 代价：新增运行时元数据 `.oaw/thread-sessions.json`（非数据库、非业务数据）；首次重建需扫描会话头（只在映射/运行时记录缺失时）；历史已经分裂的多份会话文件不自动合并。

## 5. 验证

- `test:session-recovery`（解析优先级/淘汰保留映射/`_create` 恢复/`newThread` 强制新建/`resumeThread` 复用/前后端契约）。
- `test:session-recovery-e2e`（隔离服务：resume → 服务重启 → SSE 带 session / 不带 session / prompt 带 sessionId 均恢复旧会话）。
- `test:session-resume`、`test:session-preview`、`test:session-switch`、`test:stream-recovery`、`test:refresh-recovery`、`test:session-parallel-switch`、`npm run verify`。

## 6. 不做

- 不合并/删除历史已分裂的多份会话文件；不改 Pi SDK；不改空闲淘汰阈值与上限；不改变「刷新进入空白新会话」规则；不引入数据库。
