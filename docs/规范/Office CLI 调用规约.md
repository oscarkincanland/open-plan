# Office CLI 调用规约

> 状态：生效　版本：1.2　基线：v0.13.26（develop @ 7a74623e）　更新：2026-12-14
> 关联：[AGENTS.md](../../AGENTS.md) §5 / [REQUIREMENTS.md](../../REQUIREMENTS.md) R1 / [DESIGN.md](../../DESIGN.md) / [017 计划](../plans/2026-11-05-017-对话终稿任务中断与OfficeCLI调用规约收敛计划.md) / [2026-12-14-002 方案](../plans/2026-12-14-002-写作风格卡与公文lint及OfficeCLI三层分工方案.md) / `server/office规范/OfficeCLI调用规约.mjs`
> 唯一判定源：`officeCliPolicy({ mode, route, command, args, clarificationPending, manualAllowed })`。本规范与实现冲突时，以该函数与测试为准并同步修正本文件。
> v1.2（2026-12-14，方案 2026-12-14-002 §4.5）：**三层分工**——能力层交给 agent（写作路由不再按"管线是否产出"硬拦，改为软引导）、安全层保持硬约束、质量层写后强制 `validate` + `view issues` + 风格 lint。

## 1. 基本原则

1. 所有 Office 文档操作必须通过 `officecli` 工具，不允许 `bash officecli`。
2. 新建/套模板**优先** `editorial_pipeline`/原生生成，生成后再用 CLI 精修；是否改用 CLI 由 agent 按任务判断（软引导，不硬拦）。
3. 只读查看不得写；写操作必须有明确的编辑意图和目标文件。
4. 未知子命令按写处理；放行时随结果返回可用命令清单。
5. 结构性编辑按 `@paraId` 定位，不按段落序号批量删改；批量删除把 `@paraId` 清单放进一次 `batch`，只需一次审批确认。

## 2. 模式

| 模式 | 是否暴露 `officecli` |
|---|---|
| Chat | 否；误调用返回 `OFFICE_TOOL_UNAVAILABLE` |
| Work (`agent`) | 是 |
| Review | 是；只对副本/批注副本写，原文写回需确认 |
| Office（历史兼容） | 是，按 Work 处理 |

## 3. 路由

| 路由 | 触发条件 | CLI 策略 |
|---|---|---|
| `edit` | 既有 Office 文件 + 修改/编辑/替换/删除/批注等意图 | 首选；读写都允许；不澄清；不强制流水线；预检阻塞 |
| `template` | 显式 `@模板[...]`，或没有既有文件且命中模板关键词 + 生成意图 | 读写都允许（能力层交给 agent）；写命令带软引导（优先 `editorial_pipeline`）；澄清前置；预检惰性；写后强制质量层 |
| `generate` | 有生成意图 + Office 意图，无既有文件/无模板 | 同 `template` |
| `read` | 其余 | 只读允许；写命令拒绝 `OFFICE_READONLY_ONLY`（可申请一次性写入授权，见下） |

短句“继续/继续修改”在当前文件是 Office、上一轮是 `edit/template/generate` 时沿用上一轮路由；不得重新按文件名匹配模板。

**写作跟进继承（2026-11-29，ADR 0048）**：「生成第 X 章 / 把图插进去 / 再试一次」这类跟进不重述"文档"，
判定时若上一轮是写作路由且（命中跟进措辞 **或** 命中文档结构词 + 写作动作）则继承上一轮路由；
"今天天气"这类无关闲聊不继承，"生成一张风景图片"仍按 read。

**一次性写入授权（2026-11-29，ADR 0048）**：`read`（含未知）路由下，`agent` 模式要执行**改内容**命令
（`create/add/set/batch/import/remove/move/swap/delete/raw-set/add-part/merge/refresh`）时，
先弹一次审批（"本轮 Office 写入权限"）；允许后本次 Run 内放行，Run 结束即失效。
审批模式为 `auto` 也必须真的问一次；用户显式「总是允许」规则直通；显式 `deny` 不可绕过；
Chat 仍不可用，Review 维持原语义；`close` 只释放 resident，只读路由直接放行。

## 4. 命令分级

| 级别 | 命令 | 说明 |
|---|---|---|
| 只读 | `view` `get` `query` `validate` `dump` `help` `watch` `unwatch` | 可随时执行（编辑路由/模板路由均允许） |
| 写 | `create` `add` `set` `batch` `import` `remove` `move` `swap` `delete` `save` `close` | 受路由/流水线/澄清约束 |
| 未知 | 任意其他 | 按写处理；放行时随结果返回可用命令清单（2026-12-14） |

`save`/`close` 会落盘或触发 flush，按写处理。复制/移动/打包 docx 不是“生成 docx”，不触发流水线闸门；Review 用 `review_copy`。

## 5. 预检

| 路由 | 预检 |
|---|---|
| `edit` | 阻塞式 `checkOfficecli()`；`available=false` 拒绝 admission；`environment=false`（临时目录不可写）放行但标注“批注/回读/验收不可用”，不误伤 `set/add` 写入 |
| `template/generate` | 后台惰性预检，不阻塞生成主链 |
| `read` | 无 |

## 6. 明确禁止

- Chat 模式调用 `officecli`。
- `read` 路由写文件。
- 用 `bash` 执行 `officecli`；用 `bash` 生成/转换 Office 文档；用 `write/edit` 直接写 Office 二进制或文档生成脚本。
- 按段落序号批量 `remove`；必须先取 `@paraId` 并回读（批量删除用一次 `batch` + 一次确认）。
- 把 `cp/copy/mv/move` 当成“生成 docx”拦截；复制不是生成。
- 绕过写后质量层：内容写命令成功后必须跑 `validate` + `view issues` + 风格 lint，有 error 先修再继续。

## 6.1 质量层（2026-12-14）

内容写命令（`create/add/set/batch/import/remove/move/swap/delete/raw-set/add-part/merge/refresh`）作用于 `.docx/.pptx` 成功后，
工具自动在副本上跑 `view issues` + `validate`，并对成稿文本跑风格 lint（`server/office规范/风格检查.mjs`），
结果以 `[写后质检]` 随工具返回：OfficeCLI error 与风格 lint A 类 error 必须先修；B 类文风提示不阻塞。
样式契约仍是"失败后提示"（`parseStyleNotFound`），不升级为前置闸门。

## 7. 测试

- `npm run test:office-cli-policy`
- `npm run test:office-cli-env`
- `npm run test:office-exec-gate`
- `npm run test:office-route`

## 8. 运行环境与临时目录（2026-11-23）

1. **唯一执行入口**：所有 OfficeCLI 子进程必须走 `officecliRuntime()`（`server/平台/外部二进制.mjs`），禁止裸 `spawn(OFFICECLI)`。`workspace.mjs` 的 `OFFICECLI` 仅为诊断/兼容导出。
2. **staging**：随包 exe 若位于项目目录内，运行时复制到 `localDataDir()/runtime/officecli/officecli-<sha12>.exe`（工作区外、带 hash 校验）；staging 失败依次回退全局安装、随包 exe。
3. **专用临时目录**：子进程 `TEMP/TMP/TMPDIR` 指向 `officecliRuntime().tempDir`；不得依赖系统 `%TEMP%`。回退/预览副本同样走 `officecliTempDir()`，不得只改 exe 不改目录。
4. **功能探测**：`checkOfficecli()` 不只跑 `--version`；`environment=true/false/null` 表示临时目录可用/不可写/未知。`environment=false` 时批注、回读、`validate` 不可用，但不应据此拒绝 `set/add` 写入。
5. **错误分流**：`Access to the path` 先抽取路径——工作区内 → 真实权限/占用；工作区外 Temp/`officecli-temp` → `OFFICE_TEMP_DENIED`（环境，503）；其它工作区外路径 → `OFFICE_EXTERNAL_PATH_DENIED`（403）。禁止把 Temp 拒绝统一归为 `WORKSPACE_PERMISSION_DENIED`。
6. **验收口径**：流水线 Evaluator 遇到 `environment=true` 时把 `validate` 标为 `qa_skipped_environment`，不触发内容 revise；`view issues` 的真实问题仍参与判定。
