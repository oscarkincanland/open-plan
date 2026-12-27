# Agent Harness 提速、KV 缓存修复与流式呈现优化方案（2026-12-15-005）

> 状态：**v2（已按独立对抗审查第一轮全部必修项与建议项修订并回填审查结论），用户已确认并全量实施（2026-12-15，采用全部推荐拍板项，阶段 1+2 H1–H7 全部落地并补 ADR 0061）**　分级：**S3（跨 `server/` 与 `client/` 模块，涉及 Pi 运行时上下文拼装、工具按域激活、Run 快照/事件存储与前端流式揭示队列）**
> 需求追溯：PRD `R2`（AI Agent 对话协作）、`R3`（对话流与运行可信度）、`R14`（记忆治理）、`R15`（模型供应商与配置）、`R16`（系统集成与体验）；合规条款：`AGENTS.md §4.3`（阶段 2 工具按域裁剪须经用户确认）与 `§5.1`（Pi SDK 调用统一经 `server/Pi运行时管理.mjs` 封装）。
> 适用对象：本方案设计为**可直接移交给独立编码 Agent 分阶段实施**；阶段 1（快赢提速）与阶段 2（架构减负）拆为两个独立提交分批验收。
> v1 → v2 修订摘要：修正 H1 `model.compat?.supportsMidConvoSystemMessages` 路径、`RUNTIME_FLAGS.memoryRecall` 守卫与独立 `memory` 段落避开 6000 字截断；明确 H2 同步更新 3 份节奏测试；H3 改为复用既有 `sessionIdIndex`（`:2671`）；H4 修正 `waitForFlush` 仅用 `onSnapshot` 回传、补 `validatableRunArtifacts` 复用，且 `finishRun` 仅在无暂存发布/无临时清理时复用快照；H5 保持 `toolPolicyForMode("agent")` 无参返回完整白名单并新增 `resolveActiveAgentTools(context)`；H6 改为后台异步预热 `snapshotHashCache` 保留 SHA1；H7 保留 `appendEvent` 同步落盘仅去单进程文件锁，并在 `Pi运行时管理.mjs` 封装 `completeText`。

---

## 1. 背景与实测根因（2026-12-15 代码审计）

用户反馈「Agent 运行偏慢、初始化慢，只有 DeepSeek 官方最快」。代码级实测确认了 **7 个叠加瓶颈**：

| # | 阶段 | 根因与机制 | 精确证据（路径:行号） |
|---|---|---|---|
| **H1** | **每轮 Prefill（KV Cache 击穿）** | `memoryRecall` 默认开启，每轮 `before_agent_start` 将动态召回的 `<memory>` 写入 `systemPromptOptions.sections.memory`（mid-convo system 补丁）。Pi SDK（`pi-ai/dist/utils/transcript.js:96-104`）对 `model.compat?.supportsMidConvoSystemMessages !== true` 的所有模型（Anthropic / OpenAI / Gemini / 多数中转）会把补丁**合并回第 0 条 System Prompt**，每轮 100% 击穿头部 18k–30k tokens 的 KV Cache。唯有 DeepSeek 官方配了 `compat.supportsMidConvoSystemMessages: true` + 全自动块级前缀缓存 + 国内直连低 RTT，因此一骑绝尘。 | `server/pi-extensions-memory/记忆上下文.js:22-33`、`server/agent.mjs:8460-8468, 9021-9035`、`server/运行开关.mjs:134, 355` |
| **H2** | **前端流式人为限速** | 前端打字机硬限速 `55 字/秒`（砍半模型 100+ 字/秒输出）+ `0.6s` 滞后才追赶 + 标点强停 `120ms/50ms`；结论区禁用追赶且匀速播（最长封顶 `12s`，见 `ChatPanel.jsx:8550-8551`）；`agent_end` 后仍等打字机排空才标完成；且 `useTypewriter` 每次 `total` 变化就重置 rAF 与 `rhythmRef`。 | `client/src/components/流式文本队列.js:13, 30-31, 41-61`、`client/src/components/ChatPanel.jsx:3065-3068, 3121-3128, 8535-8551`、`client/src/components/会话流/useTypewriter.jsx:17-37` |
| **H3** | **准入期全量扫盘与整文件读头** | 单次 `/api/agent/prompt` 调用 2 次 `findSessionFile` + `readSessionHeader`：`findSessionFile`（`:3962`）每次无条件先跑全量 `listSessionFiles()` 重建已有 `sessionIdIndex`（`:2671`），新会话未落盘时还会同步遍历 368+ 历史 `.jsonl`；`readSessionHeader` 未复用同文件已有的 `readSessionHeaderCached`（`:3814`），同步整读 MB 级文件只取第 1 行；新会话还同步扫全量 `listRuns`（`:5838`）与 `checkOfficecli`（TTL 仅 60s，Windows 子进程 300–1500ms）。 | `server/index.mjs:2671, 3961-4001, 5785, 5838-5865, 5878-5879`、`server/office.mjs:179` |
| **H4** | **收尾重复全量快照 + 强制 1.5s–4.5s 轮询** | 本轮修改任意普通文件（即使未用 `officecli`），`waitForFlush` 都会强制 `setTimeout(1500)` 轮询最多 4 轮（4.5s）；紧接着 `validatableRunArtifacts`（`执行句柄.mjs:525`）与 `finishRun`（`runs.mjs:1635`）又各同步拍 1 次全量工作区快照（最多 3000 文件）。 | `server/执行句柄.mjs:87-102, 521-525`、`server/runs.mjs:1459-1462, 1634-1656` |
| **H5** | **Work 模式 81+ 工具全量下发 + 冷启动双重建** | Work 模式每轮全量发送 81+ 个工具 Schema（15 `map_*` + 15 `browser_*` + 12 `chart/board/data_*` + 5 `canvas_*` + 5 `team_*` + 2 `cad_*` 等），仅工具定义就占 12k–20k+ tokens；冷启动 `_create`（`:7191`）与 `_promptEntry`（`:8264`）连续触发 2 次 `setActiveTools` + 2 次 `_rebuildSystemPrompt`。 | `server/task.mjs:41-67, 176-193, 211-217`、`server/运行开关.mjs:319-329`、`server/agent.mjs:7181-7192, 8247-8264` |
| **H6** | **首次冷启动同步 3000 文件 SHA1 快照** | `tracksWorkspace` 路径在首字前同步阻塞调用 `snapshotWorkspace`（注释自述：服务重启后首次冷快照 ~1231ms，命中已有 `snapshotHashCache` 热快照 ~110ms）。 | `server/执行句柄.mjs:229-231`、`server/runs.mjs:305-307, 311-383` |
| **H7** | **每轮 10+ 次同步文件锁 + 后台记忆抽取重建完整 Runtime** | `appendEvent` 每条事件主线程同步建锁文件 `openSync("wx")` → 写盘 → `rmSync(lock)`（冲突时 `Atomics.wait`）；`extractMemory` 每轮结束调用 `this._create()` 重建完整 Pi Runtime（重载扩展 + 包装 81 工具），抢占 CPU/磁盘/并发配额。 | `server/事件存储.mjs:186-266`、`server/Pi运行时管理.mjs:689-693`、`server/agent.mjs:9207-9225` |

---

## 2. 用户体感与系统行为怎么变（改前 → 改后）

1. **首字延迟（TTFT）显著下降**：
   - 改前：非 DeepSeek 模型每轮重新 prefill 20k–30k tokens（3–10s），叠加准入期扫 368 会话 + 同步冷快照（0.5–2s）。
   - 改后：System Prompt + Tools 跨轮字节级稳定，Anthropic / OpenAI / Gemini / 代理模型恢复高缓存命中率；准入期扫盘降至 <20ms；常规对话/写作不再携带未使用的 49 个重型域工具。
2. **流式输出跟手、收尾干脆**：
   - 改前：前端 55 字/秒人为限速 + 标点 120ms 停顿 + 结论区匀速播最长 12s；模型说完后因 `waitForFlush` 再卡 1.5–4.5s。
   - 改后：正文与结论区紧跟真实 token 到达节奏，`agent_end` 立即收口；未调用 `officecli`/`bash` 时立即完成收尾，不再白等 1.5s–4.5s。

---

## 3. 复用清单（复用 X，新增 Y，不新增 Z）

- **复用**：
  - 复用 `server/index.mjs:2671` 既有的 `sessionIdIndex` 与 `:3814` 的 `readSessionHeaderCached`（**不新建第二套索引**）。
  - 复用 `server/记忆注入桥.mjs` 与 `server/上下文段落.mjs` 既有段落拼装路径。
  - 复用 `server/task.mjs` 作为工具白名单唯一事实来源（遵守 `AGENTS.md §5`，保持 `toolPolicyForMode("agent")` 无参返回完整全集）。
  - 复用 `server/runs.mjs:311-372` 既有的 `snapshotHashCache`（改为启动/切工作区后台异步预热，100% 保留 SHA1 防伪变更与重命名检测能力）。
  - 复用 `server/Pi运行时管理.mjs` 封装 Pi SDK 轻量补全调用（遵守 `AGENTS.md §5.1`）。
  - 复用既有回归测试套件（详见 §7 完整清单）。
- **新增**：
  - `server/Pi运行时管理.mjs`：`supportsMidConvoSystemMessages(model)` 辅助函数与 `completeText(...)` 轻量补全封装；
  - `server/task.mjs`：`resolveActiveAgentTools(context)` 按域裁剪纯函数（阶段 2）；
  - `scripts/Harness提速与缓存稳定性回归测试.mjs`（`npm run test:harness-perf`）。
- **不新增**：
  - 不修改 `node_modules/` 或 Pi SDK 源码（遵守 `AGENTS.md §4.2`）；不新建第二套会话索引；不引入数据库或消息队列；不新增公开 REST/SSE 契约字段；不默认开启任何关闭态运行时开关。

---

## 4. 分阶段实施设计（拆为 2 个独立提交分批验收）

### 阶段 1：快赢提速（立降 TTFT 50%+ 与流式体感提速）

1. **H1 — 护住 KV Cache：动态 `<memory>` 移出头部 System Prompt**
   - **`server/Pi运行时管理.mjs`**：导出 `supportsMidConvoSystemMessages(model)`，读取真实路径 **`model?.compat?.supportsMidConvoSystemMessages === true`**（缺失 `compat` 的自定义/中转模型一律返回 `false`）。
   - **`server/agent.mjs:8421-8468` & `server/上下文段落.mjs`**：
     - 严格守卫 **`if (RUNTIME_FLAGS.memoryRecall && memoryText)`**（开关关闭时不注入，与原扩展 `:23` 语义一致）；
     - 仅当 `supportsMidConvoSystemMessages(entry.session?.model) === true` 时走既有 `putMemoryInjection(...)` → `sections.memory`（保持 `scripts/记忆治理生命周期测试.mjs:275-294` 零破坏）；
     - 当为 `false` 时，不写 `putMemoryInjection`，而是在 `server/上下文段落.mjs` 的 `renderContextSections` 之后（或新增独立尾部 `memory` 段落，**不塞进受 `budgetChars: 6000` 截断的 `dynamic-context` 段**）将 `[系统记忆背景｜不是用户发言] ... [/系统记忆背景]` 完整安全拼入本轮 User Message 尾部；
     - **会话内跨模型切换兜底**：若同一会话此前曾由 `true` 模型写入过 `sections.memory`，切到 `false` 模型后 `before_agent_start` 不再注入新 `sections.memory`，避免重复写双份记忆。
2. **H2 — 解除前端流式人为减速与 `useTypewriter` rAF 重建**
   - **`client/src/components/流式文本队列.js:13, 30-31, 41-61`**：
     - 若拍板点 1 采纳推荐（调整默认节奏）：将 `TYPEWRITER_NORMAL_PER_SECOND` 从 `55` 提升至 `180`，`TYPEWRITER_CATCH_UP_WINDOW_SECONDS` 从 `0.6` 降至 `0.15`，`RHYTHM_PAUSE` 改为 `{ strong: 0, soft: 0 }`；
     - **同步更新 3 条旧节奏契约测试**：`scripts/对话流性能回归测试.mjs:144, 341-346`、`scripts/动效治理测试.mjs:253`、`scripts/会话流时间线测试.mjs:338-357`（对齐新节奏基线）。
   - **`client/src/components/ChatPanel.jsx:3065-3068, 3121-3128, 8535-8551`**：
     - 首段节流从 `32ms` 降至 `16ms`（单帧，同步更新上述 `:144` / `:253`）；
     - 结论区（`:8535-8551`）恢复积压追赶（不再匀速拖满 12s）；
     - `agent_end`（`:3121-3128`）收到终态时立即 flush 剩余 `pending` 文本并标为 `done`。
   - **`client/src/components/会话流/useTypewriter.jsx:17-37`**：
     - 用 `totalRef.current = total` 保存最新文本，rAF 循环的 `useEffect` 仅依赖 `[enabled]`（`total` 增长时直接唤醒 rAF，不再每个 token `cancelAnimationFrame` 重建 Effect）。
3. **H3 — 消除准入期全量扫盘与重复探针（复用既有 `sessionIdIndex`）**
   - **`server/index.mjs:3961-4001`**：
     - `readSessionHeader` 内部直接复用 `readSessionHeaderCached(filePath)`，彻底消灭整文件 `readSessionTextCached` + `split`；
     - `findSessionFile` 改为先查既有 `sessionIdIndex.get(id)`（`:2671`）并校验 `fs.existsSync`，命中即 O(1) 返回；未命中时，若该会话属于已知内存中尚未落盘的新会话则直接返回 `null`，否则再刷新目录并兜底用 `readSessionHeaderCached` 查找，不再每次调用都先无条件跑 `listSessionFiles()` + 扫 368+ 文件。
   - **`server/index.mjs:5838-5849`**：新会话（尚无落盘文件）直接跳过 `listRuns({ limit: 1 })` 扫盘。
   - **`server/office.mjs:179`**：将 `checkOfficecli()` 成功结果缓存 TTL 从 `60s` 延长至 `10 分钟`（失败结果仍短缓存 30s），服务启动空闲时后台预热一次。
4. **H4 — 收尾 `waitForFlush` 按需轮询 + `validatableRunArtifacts` / `finishRun` 安全复用快照**
   - **`server/执行句柄.mjs:87-102, 521-525`**：
     - `waitForFlush(before, workspace, options = {})` **严格保持数组返回值**且**保留 `for (let i = 0; i < 4; i++) { const snapshot = snapshotWorkspace(workspace);` 循环头**（100% 兼容 `scripts/首字延迟修复测试.mjs:35, 44, 52` 与 `scripts/执行句柄契约测试.mjs`）；
     - 循环体内：当 `options.needsFlushPoll === false` 时首轮拍照后直接 `break`（执行句柄调用点仅当本轮调用过 `officecli` 或 `bash` 时传 `true`，纯 `write/edit` 传 `false`，省去 1.5s–4.5s 等待），并通过 `options.onSnapshot?.(lastSnapshot)` 回传最新快照；
     - `validatableRunArtifacts` / `listRunArtifacts`（`server/runs.mjs:1459-1462`）增加可选 `afterSnapshot` 参数复用该快照，省去第 2 次全量快照；
   - **`server/runs.mjs:1608-1636`**（`finishRun`）：
     - 接收可选 `afterSnapshot` 参数；**仅当 `staged.length === 0 && cleaned.length === 0 && afterSnapshot` 时**才直接复用，只要发生过 `publishStagedRun` 落盘或 `cleanupRunTempArtifacts` 清理就必须重拍（或对受影响路径做增量更新），确保 `after` 快照 100% 真实无失真。

### 阶段 2：架构减负（Work 工具按域按需激活 + 快照预热 + 轻量记忆抽取与无锁事件写）

1. **H5 — Work 模式工具按域按需激活（向后兼容 10+ 既有测试）**
   - **唯一事实来源仍在 `server/task.mjs`**（遵守 `AGENTS.md §5`）：
     - **`toolPolicyForMode("agent")` 无 `context` 参数时必须继续返回完整 Work 白名单**，确保 `allModeToolNames()`（`task.mjs:211-217`）向 Pi session 注册全集，且 `能力契约测试.mjs`、`地图模板测试.mjs`、`团队面板测试.mjs`、`界面操作测试.mjs`、`预览读取测试.mjs`、`运行开关热更测试.mjs`、`工具元数据契约测试.mjs` 等 10+ 份既有测试全部零破坏；
     - 新增导出 **`resolveActiveAgentTools({ mode, activeModule, mapProject, creativeCanvas, chartWorkbench, text, references, previousTools })`**：
       - 核心常驻组（~20 个：读写/检索、`bash`、`officecli`、`todo`、`ask_user`、`kb_*`、`skills_*`、`env_probe`、`web_*`、`memory_update`、`job_*`、`editorial_pipeline`、`run_subagent`）；
       - 按域工具组：`map`（15 个）、`browser`（15 个）、`chart`（12 个）、`canvas`（5 个）、`team`（5 个）、`cad`（2 个）、`ui`（3 个）；
       - **同会话只增不减**（合并 `previousTools`），激活后不再撤回，护住工具缓存；
       - 与 `planTaskCapabilities` 同步对齐，保证声明的能力均有对应工具可调。
     - **`server/agent.mjs:7191, 8264`**：`_create` 仅在显式传入 `options.mode` 时按该模式初始化激活工具（`resumeSession` 未传 `mode` 时保持既有逻辑），并在 `_promptEntry` 确保首轮仍正常广播 `mode_policy`（兼容 `对话流性能回归测试.mjs:238`），消除冗余的第二次 `_rebuildSystemPrompt`。
2. **H6 — 后台异步预热 `snapshotHashCache`（100% 保留 SHA1 语义）**
   - **不删除 `before` 快照的 SHA1**（保护 `server/runs.mjs:1271` `sameContent` 防伪变更与 `:1427` 重命名检测）；
   - 在服务启动与切换工作区时，启动低优先级异步分批预热 `snapshotHashCache`（`server/runs.mjs:311-372`，每批 `setImmediate` 让出事件循环），将重启后首次冷快照从 ~1231ms 压至热快照水平（~110ms 以下）。
3. **H7 — 记忆抽取轻量封装 + 事件存储去单进程同步文件锁 + Runtime 持久化防抖**
   - **`server/Pi运行时管理.mjs` & `server/agent.mjs:9207-9225`**：
     - 在 `server/Pi运行时管理.mjs` 新增 `completeText({ model, system, prompt })` 封装（遵守 `AGENTS.md §5.1`，不在 `agent.mjs` 直接 import Pi SDK）；
     - `extractMemory` 改为调用 `piRuntimeManager.completeText(...)`，不再 `this._create()` 新建完整 Pi Runtime、重载扩展与包装 81 工具（**行为变更说明**：原 `extractMemory` 带有 `read/grep/find/ls` 4 个只读工具，改为无工具单次文本抽取，输入仍为本轮对话摘要与工作区记忆索引，大幅降低后台开销且天然不产生垃圾 `.jsonl` 会话文件）。
   - **`server/事件存储.mjs:186-266`**：
     - **保持 `appendEvent` 同步落盘与 `rotateEventLog` 语义**（100% 兼容 `scripts/事件流归档测试.mjs:29-36` 与跨进程读）；
     - 单进程模式下通过进程内独占标记省略每条事件的 `openSync(lock, "wx")` / `rmSync(lock)` / `Atomics.wait` 系统调用开销（保留多进程环境变量切换回文件锁的能力）。
   - **`server/Pi运行时管理.mjs:689-693`**：
     - `trimAndPersist` 改为 300ms debounce 合并写盘，并注册 `beforeExit` / `SIGINT` / `SIGTERM` 同步刷盘钩子防止丢失最后一次运行时状态。

---

## 5. 这次明确不做（不做清单）

- 不修改 `node_modules/@earendil-works/pi-coding-agent` 或 `pi-ai` 源码。
- 不改变用户默认思考深度（`effort`）设置，不强行关闭思考模式。
- 不更改 `Chat` / `Review` 模式的能力边界与审批策略；不放松地图/画布/Office CLI 审批门禁。
- 不删除 `before` 快照的 SHA1 内容校验（不以牺牲 `sameContent`/重命名精度换取提速）。
- 不改变 `.oaw/` Run JSONL 文件格式与公开 `/api/runs`、`/api/agent/stream` 契约。
- 不在本批修改工作区面板与本轮产物面板 UI（归入**方案 B `2026-12-15-006`**）。

---

## 6. 需要用户拍板的点（逐条给推荐）

1. **前端打字机节奏是否更新默认基线（将同步更新 3 份节奏契约测试，替代 2026-11-20 E1 拟人停顿与 55 字/秒基线）**
   - **推荐**：更新默认基线为 **180 字/秒 + 0.15s 追赶 + 去掉 120ms/50ms 标点停顿 + 结论区恢复追赶 + `agent_end` 立即 flush**，同步更新 `对话流性能回归测试.mjs`、`动效治理测试.mjs`、`会话流时间线测试.mjs`。
   - 备选：保留旧默认参数不动，在设置页新增“流式极速模式”开关（缺点：默认新用户仍感觉慢，且增加设置项）。
2. **【`AGENTS.md §4.3` 需用户确认】阶段 2 是否启用 Work 模式 81 工具按域按需激活（并补架构 ADR）**
   - **推荐：启用**（`toolPolicyForMode("agent")` 无参保持完整全集，运行期经 `resolveActiveAgentTools(context)` 按“同会话只增不减”原则按域裁剪，每轮省 10k–15k+ input tokens；并保留环境变量回退全量开关）。
   - 备选：本批先只实施阶段 1（护 KV Cache + 去限速 + 去扫盘 + 去冗余快照），阶段 2 后续单独立项。

---

## 7. 验收口径与测试

- **新增测试**：`scripts/Harness提速与缓存稳定性回归测试.mjs`（`npm run test:harness-perf`）
  1. **KV Cache 稳定性单测（按真实 Pi Model 结构）**：分别构造 `{ compat: { supportsMidConvoSystemMessages: false } }`、`{ compat: { supportsMidConvoSystemMessages: true } }`、以及无 `compat` 的自定义模型三种输入，验证：
     - `false` 与缺失 `compat` 时连续两轮不同 `<memory>` 召回，`sections.memory` 为 `undefined`、System Prompt 字节 100% 相同、完整记忆落在 User Message 尾部且不被 6000 字截断；
     - `true` 时仍走 `sections.memory`；
     - `RUNTIME_FLAGS.memoryRecall === false` 时两路径均不注入记忆。
  2. **准入与收尾回归单测**：验证 `readSessionHeader` 走 `readSessionHeaderCached`、`findSessionFile` 命中 `sessionIdIndex` 不扫全目录、`waitForFlush(..., { needsFlushPoll: false, onSnapshot })` 返回数组且耗时 < 100ms、`finishRun` 在 `staged.length > 0` 时必重拍而在无暂存/无清理时复用快照。
  3. **前端流式队列单测**：311 字与 1000 字文本按新基线揭示显著提速，`agent_end` 立即 flush，且 `useTypewriter` `total` 变化不取消已有 rAF。
  4. **阶段 2 域工具单测**：`toolPolicyForMode("agent")` 无参仍返回全量工具；`resolveActiveAgentTools` 普通问答仅激活核心组（<= 25 工具），命中地图/浏览器/画布意图后对应域激活且同会话只增不减。
- **必跑回归测试（全部须绿）**：
  - `npm run test:harness-perf`（新增）
  - `node scripts/首字延迟修复测试.mjs`
  - `node scripts/执行句柄契约测试.mjs`
  - `node scripts/记忆治理生命周期测试.mjs`
  - `node scripts/记忆抽取会话过滤回归测试.mjs`
  - `node scripts/对话流性能回归测试.mjs`（阶段 1 按拍板点 1 同步更新后须绿）
  - `node scripts/动效治理测试.mjs`（同上）
  - `node scripts/会话流时间线测试.mjs`（同上）
  - `node scripts/事件流归档测试.mjs`
  - `node scripts/事件流回放窗口测试.mjs`
  - 阶段 2 加跑：`npm run test:capability-contract`、`node scripts/地图模板测试.mjs`、`node scripts/团队面板测试.mjs`、`node scripts/工具元数据契约测试.mjs`
  - `npm run test:ui-smoke`
  - `npm run test:known-failures`
  - `npm run check:commit-gate`
  - `npm run verify`

---

## 8. 风险、回滚与文档同步

- **风险 1（阶段 2 域工具漏判）**：缓解：① 前端已打开对应模块/标签时无条件激活对应域；② 同会话激活后只增不减；③ 保留环境变量紧急回退全量 81 工具（默认关闭）。
- **风险 2（`extractMemory` 改为无工具单次补全）**：抽取质量若依赖读额外文件可能略降；因输入已含本轮完整对话摘要与已有记忆索引，常规记忆沉淀不受影响，可按实测观察决定是否保留回退开关。
- **回滚**：阶段 1 与阶段 2 分两个独立提交，各自可 `git revert`。
- **文档同步**：更新 `变更日志.md`；阶段 2 落地工具按域激活时补一条架构 ADR（经用户确认后实施）。

---

## 9. 对抗审查（AGENTS §7.3）

### 第一轮（2026-12-15，v1）

> 审查者：独立只读子代理（`Plan A Harness Reviewer`，与方案作者不共享上下文）。
> 结论：**不通过，需修订**（存在 7 条必修漏洞与 4 条建议项：H2 改参直接打红 3 份既有测试；H4 `finishRun` 复用 `waitForFlush` 快照在存在暂存发布/临时清理时会失真且漏了 `validatableRunArtifacts` 与 `waitForFlush` 数组返回值/循环头断言；H1 `supportsMidConvoSystemMessages` 漏了 `compat` 层级且塞进 `dynamicText` 撞 6000 字截断、漏判 `memoryRecall` 开关；H3 重复造轮子未复用已有 `sessionIdIndex`；H5 改 `toolPolicyForMode("agent")` 默认返回会破坏 `allModeToolNames()` 与 10+ 既有测试；H6 `before` 去 SHA1 破坏 `sameContent` 与重命名检测且时序矛盾；H7 `appendEvent` 改异步打红归档测试且 `extractMemory` 未经 `Pi运行时管理.mjs` 封装）。

已采纳并落到 v2 的修订：

| 审查意见 | v2 处理 |
|---|---|
| 必修 1（H2）：3 份节奏测试冲突（`对话流性能回归测试`、`动效治理测试`、`会话流时间线测试`） | 已在 §4 H2 与 §6 拍板点 1 明示同步更新 3 份测试基线，并补入 §7 必跑清单 |
| 必修 2（H4）：`finishRun` 暂存发布/清理后快照失真 + `validatableRunArtifacts` 漏复用 + `waitForFlush` 返回值/循环头测试约束 | 已改为 `onSnapshot` 回传（保数组返回与循环头）、补 `validatableRunArtifacts` 复用、`finishRun` 仅在 `staged.length === 0 && cleaned.length === 0` 时复用 |
| 必修 3（H1）：真实路径 `model.compat?.supportsMidConvoSystemMessages` + `memoryRecall` 守卫 + 避开 6000 字 `dynamic-context` 截断 + 跨模型切换兜底 | 全部修订落入 §4 H1 与 §7 真实 `model.compat` 单测 |
| 必修 4（H3）：`server/index.mjs:2671` 已有 `sessionIdIndex` | 已删除 `sessionFileIndex`，改为复用既有 `sessionIdIndex` |
| 必修 5（H5）：`toolPolicyForMode("agent")` 无参改子集破坏 `allModeToolNames()` 与 10+ 既有测试 | 已改为无参保持完整白名单、新增 `resolveActiveAgentTools(context)`，并在 `_promptEntry` 保留首轮 `mode_policy` 广播 |
| 必修 6（H6）：`before` 去 SHA1 破坏 `sameContent`/重命名且 `touchedPaths` 时序矛盾 | 已废弃去 SHA1，改为后台异步预热 `snapshotHashCache` |
| 必修 7（H7）：`appendEvent` 改异步打红归档测试；`extractMemory` 须经 `Pi运行时管理.mjs` 封装并明示去工具影响；`trimAndPersist` 补退出刷盘 | 全部修订落入 §4 H7 |
| 建议 1–4：修正结论区 12s 封顶细节、补全回归清单、防止 KV Cache 假测试、拍板点 2 标注 `AGENTS.md §4.3` | 全部采纳 |

遗留项：无（v2 需在实施前由用户确认 §6 两项拍板点）。
