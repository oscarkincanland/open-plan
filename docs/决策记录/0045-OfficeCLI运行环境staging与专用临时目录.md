# 0045 OfficeCLI 运行环境：工作区外 staging + 专用临时目录

- 状态：已采纳
- 记录日期：2026-11-23
- 决策者：用户（2026-11-23 确认按方案 P0+P1/P2 实施）
- 基线：develop @ `7a74623e`
- 关联：[2026-11-23-003 方案](../plans/2026-11-23-003-OfficeCLI运行环境与编辑流水线稳定性方案.md)、[ADR 0024](0024-桌面端采用壳优先与平台适配层.md)、[Office CLI 调用规约](../规范/Office%20CLI%20调用规约.md)

## 1. 背景

2026-11-23 实测：项目目录 `D:\Claude code文件\office-agent-web` 带 `Mandatory Label\Low Mandatory Level` 与 `Everyone:(CI)(DENY)(DC)` 标记，`bin/officecli.exe` 继承低完整性标签。该 exe 执行时需要写 `%TEMP%` 的命令（`query/get/validate/view`）全部报：

```text
Access to the path 'C:\Users\…\AppData\Local\Temp\tmpXXXX.tmp' is denied.
```

后果：

- Word 批注写入后无法用 `get/query` 定位、无法 `query comment` 回读；
- 外置工作区（如 `D:\老U盘\…`）的 CLI 写入被拒；
- docx 流水线的 `validate` 每次都失败，Evaluator 被迫 revise（当时 18 次 revise 中 12 次由该错误触发）；
- 错误被 `normalizeOfficeFailure` 归一成 `WORKSPACE_PERMISSION_DENIED`，提示词让用户改权限，排查方向错误。

对照组：同一 `officecli.exe` 复制到项目外（`D:\octest`、`D:\中文目录`、含空格目录、`%TEMP%`）后全部命令正常；把 `TEMP/TMP` 指到工作区内目录也能恢复。说明问题在**exe 所在目录的完整性/ACL 标记**，不是版本、参数或中文路径。

## 2. 决策

1. **不替换 OfficeCLI**：其批注/修订/raw-set/图表/渲染能力仍是长尾事实源；继续使用随包版本。
2. **工作区外 staging**：随包 exe 若位于项目目录内，运行时复制到 `localDataDir()/runtime/officecli/officecli-<sha12>.exe`（工作区外、按内容 hash 命名、复制后校验 hash 与 `--version`）。
3. **专用临时目录**：所有 CLI 子进程的 `TEMP/TMP/TMPDIR` 指向 `officecliRuntime().tempDir`；默认 `staging 根/temp`，不可写时回退 `localDataDir()/runtime/officecli-temp`；web 最后兜底 `PROJECT_DIR/.oaw/runtime/officecli-temp`，桌面端不可写直接报 `OFFICE_TEMP_DENIED`。
4. **单一执行入口**：所有 spawn 走 `server/平台/外部二进制.mjs` 的 `officecliRuntime()`；`workspace.mjs` 的 `OFFICECLI` 只保留为诊断/兼容导出。
5. **功能探测**：`checkOfficecli()` 不只跑 `--version`，还用原生引擎生成极小 docx 后跑 `validate`，返回 `environment=true/false/null`；未知不判 false。
6. **错误分流**：工作区内路径 → 真实权限/占用；工作区外 Temp/`officecli-temp` → `OFFICE_TEMP_DENIED`（503）；其它工作区外路径 → `OFFICE_EXTERNAL_PATH_DENIED`（403）。

## 3. 备选方案与取舍

| 方案 | 结论 |
|---|---|
| 直接把 `OFFICECLI_BIN` 指向全局安装（`%LOCALAPPDATA%\OfficeCLI`） | 可作为零代码临时绕过；但版本不受控、依赖用户是否安装，不作为主方案 |
| 改安装器直接装到 `%LOCALAPPDATA%` | 可行但影响安装链路与 CI；staging 在运行时完成，兼容 web/开发/桌面三种形态 |
| 只把 `TEMP` 指到工作区，不动 exe | 能修 Temp，但 exe 仍在低完整性目录；外置工作区写入仍可能被拒，且其它二进制会重复踩坑 |
| 自研原生 OOXML 编辑器替代 CLI | 不可行；2026-11-03-012 调研已否决 |

## 4. 后果

- 首次使用可能复制 ~33MB（本地 <100ms）；按 hash 命名，已存在且 hash 匹配则跳过；保留当前 + 最近 2 个版本，7 天后清理旧文件。
- 本机全局安装与随包版本可能不同；staging 优先锁定随包版本，staging 失败才回退全局安装并记录 warning。
- 低完整性 exe 回退态（staging 失败且无全局安装）仍无法写工作区外目录；此时错误码明确为 `OFFICE_TEMP_DENIED`/`OFFICE_EXTERNAL_PATH_DENIED`，不再冒充“文档权限”。
- 预览副本（`withPreviewCopy`/`startWatch`）也走专用临时目录，避免 CLI 子进程写不了系统 `%TEMP%`。

## 5. 验证

- `npm run test:office-cli-env`
- `npm run test:office-cli-policy`
- `npm run test:office-exec-gate`
- `npm run test:editorial-pipeline`
- `npm run test:phase6`
- `npm run test:office-cli-full:live`（真实二进制）
- 手工：`create → add paragraph → add comment → get → query comment → validate → view issues → close` 全部成功。
