# 日志只读通道与脱敏

这份文档说明 CapyAgent 0.2.0 的日志/审计只读通道能读什么、围栏在哪、上限多少，以及故障报告如何脱敏。适用 Windows 10/11 x64 候选版；运行日志与 Trace/截图分开存放。

## 日志与审计文件

| 文件（相对数据根） | area | 写入者 | 内容 |
| --- | --- | --- | --- |
| `settings-audit.jsonl` | `settings` | `SettingsStore` / 配置入口 | 设置实际变更（`who`、`changed`、`before`/`after`） |
| `skill-selection.jsonl` | `skill` | 组合根 Skill 选择 | 查询上下文、候选排序、选中 section 与审计 ID |
| `schedule-history.jsonl` | `schedule` | 调度器 | 每次触发尝试（`outcome`、`runId`、错误码） |
| `traces/<runId>/trace.jsonl` | `trace` | 运行循环 | 步骤、动作、断言、模型调用摘要与预算 |
| `candidates/<candidateId>/audit.jsonl` | `candidate` | 候选存储 | 编辑/拒绝/发布审计 |
| `publish-audits/<assetId>/<version>.json` | `publish` | 发布门 | 发布决定与验证摘要 |
| `logs/runtime.jsonl` | 运行日志 | 主进程 | IPC/模型/设备失败的白名单字段；按 10 MiB 轮转保留 5 份，不通过日志读取通道暴露原始细节 |

`traces/` 目录本身不存截图；证据帧在 `frames/blobs/sha256/`，只通过 `capyagent-frame://` 读取（见 [`docs/GUI-RUNTIME.md`](GUI-RUNTIME.md)）。

## 可选的 OTLP 跟踪导出（0.3 开发分支）

默认关闭。只在启动应用前设置 `CAPYAGENT_OTEL_ENABLED=1` 并指定以下一个目标时导出。取消该开关并重启即可关闭，不影响上面的本地日志和审计。

- **先写本地文件**：`CAPYAGENT_OTEL_FILE=/绝对路径/traces.ndjson`。先创建仅自己可访问的目录，新建文件在 Linux 上仅当前用户可读写。每行是一批 OTLP JSON。只要设置了文件变量，即使路径无效也不会转发到网络。
- **再接收集器**：移除文件变量，设置完整的 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`，例如 `http://127.0.0.1:4318/v1/traces`。远程请用 HTTPS。只发送 JSON POST，不携带凭据、不跟随重定向。地址不能带用户名、密码、查询或片段，也不要在路径中放密钥。

记录运行、模型决策与摘要、工具、子代理和插件的固定操作名、随机跟踪与父子标识、时间和成功或失败状态。不导出提示词、回答、工具参数和结果、密钥、文件路径或异常原文。运行前的历史摘要可能是独立跟踪。队列满、目标不可用或进程中断时数据可能丢失，不重试、不改变任务结果；不能代替审计记录。

## 通道

| 通道 | 请求 | 响应 | 说明 |
| --- | --- | --- | --- |
| `capyagent:logs:list` | `{ area? }`（`settings\|skill\|schedule\|trace\|candidate\|publish`） | `LogFileSummary[]` | 只列登记的相对路径；缺失文件不是错误 |
| `capyagent:logs:read` | `{ fileId, maxLines? }` | `LogReadResponse` | 返回文件末尾行；`maxLines` 默认 200，上限 1000 |

`fileId` 是相对数据根的登记路径，不是任意文件路径。响应不含数据根绝对路径、文件正文以外的字段或任何密钥；没有清空、写入、删除通道。

## 围栏与上限

- 路径模式只允许 `[A-Za-z0-9][A-Za-z0-9._+-]*` 的目录/文件段；`fileId` 不能是绝对路径、含 `..`、反斜杠或 NUL，必须先匹配登记模式。
- 先做词法包含检查，再 `realpath` 后做第二次包含检查：目录链接/符号链接不能把读取带出数据根；目标必须是普通文件，符号链接本身拒绝。
- 文件大于 1 MiB（1,048,576 字节）直接拒绝，不返回截断内容冒充成功。
- 响应从尾部按 `maxLines` 取行，再按 256 KiB 字符预算收敛；每行最多 2000 字符；`truncated=true` 表示尾部之外还有内容或预算截掉了更早的行。
- 列表每类目录最多扫描 200 个子目录，总结果最多 200 条，按修改时间倒序。

## 脱敏规则

- 密钥、token、凭据引用、完整命令/参数、文件完整路径、提示词、截图与原始异常堆栈**不进入** `logs/runtime.jsonl`、错误消息或公开证据。
- 日志字段只保留稳定错误码、阶段、耗时、`requestId`/`runId`/`agentId`/`stepId` 等关联标识与脱敏建议。
- 故障报告只附脱敏日志片段与证据 ID；私有原始记录单独限权保存，公开清单只带摘要、哈希和证据 ID。
- 导出诊断包前先按 [`docs/LOGS.md`](LOGS.md) 的围栏与白名单核对；不要直接打包整个数据根。

## 错误码

| 场景 | 错误码 |
| --- | --- |
| 路径越界、未登记、绝对路径、反斜杠、符号链接 | `LOG_PATH_DENIED` |
| 登记的路径在列表之后被删除 | `LOG_FILE_NOT_FOUND` |
| 文件超过 1 MiB | `LOG_FILE_TOO_LARGE` |
| 请求字段非法（area、maxLines、多余字段） | `IPC_PAYLOAD_INVALID` |

错误经路由层回契约信封；日志正文与绝对路径不进入错误消息。

## 界面

0.3 从「数据 → 日志」打开只读面板；0.2 入口在左栏底部。

- 左侧列出登记文件、area、字节数与修改时间；右侧显示末尾行，等宽字体、只读。
- 顶部固定「只读」标识；不提供清空、编辑或删除按钮。
- 列表失败显示错误码与「重试」，不显示空列表；只有主进程返回空集合才显示空态。
- 读取失败保留文件列表并给「重试」；文件过大时显示 `LOG_FILE_TOO_LARGE`。

## 测试

- `test/contract/logs.test.ts`：白名单、请求上限、响应字段边界。
- `test/main/logs-service.test.ts`：真实临时数据根上的列表、尾部行、越界路径、目录链接、超大文件、缺失文件、路由出口 Zod。
- `test/renderer/sheets.test.ts`：四态、只读无清空、错误与重试。
