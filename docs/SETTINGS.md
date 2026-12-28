# 设置、凭据与权限规则

这份文档说明 CapyAgent 0.2.0 候选如何保存非敏感设置、模型凭据与三档权限，以及哪些入口能改、哪些数据不写入一般配置文件。适用 Windows 桌面与 Linux CLI；其他平台见 [`README.md`](../README.md) 的支持矩阵。

## 单一配置与凭据入口

由 `ConfigAuthority` 统一提交设置和凭据。CLI 与 GUI 共用校验、事务与审计；新凭据不写入 `gui-runtime.json` 或旧版明文文件。

- **非敏感配置**：`<dataRoot>/settings.json`，原子写（同目录临时文件 + fsync + rename）。0.2.0 使用 `schemaVersion: 2`，包含 `rev`（版本号）、语言、端点（id、baseUrl、credentialRef 引用）、模型选择（`auto`/`pinned`）、模型上下文信息、权限模式、规则与更新时间；旧版 `schemaVersion: 1` 只在读取时显式迁移，不把旧字段解释成新语义。
- **凭据**：密钥只进系统凭据库（Windows Credential Manager，经 `@napi-rs/keyring`）或当前用户的受限文件；库按当前 OS 用户与端点范围隔离。`settings.json` 与 `gui-runtime.json` 只保存引用（`credentialRef`），不保存明文；`settings:get`/`model:*` 对界面只返回 `hasKey` 与来源。
- **提交顺序**：先生成事务 ID 和凭据引用并持久化不含 Key 的意图日志，再写受保护的凭据并回读，临时配置 fsync 后原子替换，审计按事务 ID 幂等追加，成功后才回收旧引用。任一步中断，重启只看到一组可用配置，不丢旧数据、不回填明文；后台未完成事务不能报告成功。
- **撤销**：撤权、删除凭据或切换端点立即中止活动运行的后续请求；旧端点的迟到响应不写入新端点，旧 Key 不发送给新地址。

Linux 没有可用的系统凭据库时，使用私有目录中的 0600 文件。保存后重启无需重填，更换地址须重新绑定。旧 0.1.x `.secrets/model-key` 仅在用户确认后经迁移入口导入匹配端点，回读并提交成功后清理旧明文；拒绝导入时引导删除旧密钥并重新连接，不自动带入。

## 本地命令与插件隔离（0.3 开发分支）

本地 shell 和 stdio 插件都必须通过系统隔离器启动。授权不等于解除隔离；隔离器缺失、内核能力不足或初始化失败时拒绝启动。源码构建时 Linux 需要 C 编译器，运行需要启用 Landlock（ABI ≥ 6）和 seccomp。Windows 使用 AppContainer 与作业对象，仍待 Windows 真机核实。

- 命令只在获准的工作目录中读写。不要把含凭据或其他私人文件的目录指定为工作目录。命令和本地插件不能直接联网。
- Linux 命令只在 `/usr/local/bin:/usr/bin:/bin` 查找程序，不读取个人主目录配置。仅安装在个人目录或其他自定义路径的工具（如 npm）可能提示「找不到命令」。
- 在「设置 → 插件」中单独填写程序绝对路径和参数，每行一个参数。路径里有空格时不要加 shell 引号，脚本也用绝对路径。stdio 只读启动依赖，不自动取得工作目录访问权。插件需要额外数据文件或动态加载依赖时可能无法启动。
- 只有已连接、清单匹配且隔离已核实的 Linux x64 本地服务显示「本机已隔离」。未连接或未核实的平台不显示此结论。HTTPS 连接的是远程服务，无法据此判断对方如何运行程序。清单仅说明经过审核的用途和上限，不证明隔离，也不替代每次操作的授权。

## 设置通道

| 通道 | 请求 | 响应 | 说明 |
| --- | --- | --- | --- |
| `capyagent:settings:get` | `{}` | `SettingsView` | 缺省不发文件，返回默认值与当前权限模式 |
| `capyagent:settings:set` | `SettingsUpdate`（含期望 `rev`） | `SettingsView` | 至少一个字段；校验版本后原子写 + 审计；旧 rev 被拒且输入保留 |
| `capyagent:model:discover` | `{baseUrl, revision, ...}` | 模型列表与推荐 | Key 由主进程事务句柄使用，不在载荷里回显；失败给稳定错误与下一步 |
| `capyagent:model:save` | 模型选择与端点 | `SettingsView` | 保存 `auto` 或 `pinned`；`pinned` 不被静默替换 |
| `capyagent:runtime-config:get/save` | 运行配置 | 运行配置视图 | 兼容旧数据与首启向导；保存仍走同一校验与原子写 |
| `capyagent:asset:list/get/versions` | 资产查询 | 只读元数据 | 文件正文永不过 IPC；版本与哈希见 [`docs/SKILL.md`](SKILL.md) |

契约在 `src/contracts/ipc.ts`：请求与响应双向 Zod，`strictObject` 拒绝多余字段。`settings:set` 的 `who` 由服务端固定为 `gui` 或 `cli`，不接受自报身份；请求里不接受 `dataRoot`、文件路径或密钥。

### 权限矩阵（0.2.0）

| 模式 | 范围内只读 | 会产生效果的操作 | 无人值守 |
| --- | --- | --- | --- |
| `observe`（只读） | 允许非敏感只读；剪贴板/屏幕等敏感读取另问 | 一律拒绝；计划模式强制此上限 | 仅已授权的只读 |
| `ask`（逐项确认，默认） | 同上 | 每个启动、写、命令、输入、外发、插件调用分别确认 | 缺响应停止并保留原因 |
| `rules`（受限规则） | 同上 | 仅精确匹配的低风险命令或明确限定的后台动作按规则逐项出回执，其余仍问 | 仅命中且允许无人值守的低风险项，否则停 |

没有“全部放行”模式。确认计划不是同意派发；记忆和插件不能授予权限。拒绝、撤销、超时与未知效果不自动重试。所有入口依次经过：硬拒绝 → scope/plan → 当前撤权标记 → 精确规则或逐项询问 → 派发前再核对资源、内容摘要、前台与截止时间 → 消费 → 审计。

### 规则与撤销

规则保存为精确匹配项，至少绑定：`ruleId`、主体、工作区、可执行文件真实路径与哈希、`argv`、`cwd` 真实路径、环境摘要、工具版本、scope 版本、失效时间与是否允许无人值守。匹配使用绝对可信程序与分离参数，不做字符串前缀、通配、别名或 PATH 命中；脚本/解释器、组合 shell、重定向、提权、破坏性写、剪贴板外发、未知插件与前台输入不可凭规则放行。

设置页可列出、禁用、删除规则并即时撤销；撤销不影响已终结运行的历史证据，但让所有新派发前复核失败。界面、CLI 参数、调度与插件不能降低执行器围栏。

## `settings.json` 与审计

非敏感设置示例（0.2.0 字段以 `src/contracts` 的 schema 为准）：

```json
{
  "schemaVersion": 2,
  "rev": 3,
  "language": "zh-CN",
  "endpoint": { "id": "default", "baseUrl": "http://127.0.0.1:3425/v1" },
  "modelId": "auto",
  "selection": "auto",
  "limits": { "contextWindowTokens": null, "maxOutputTokens": null },
  "permissionMode": "ask",
  "rules": [],
  "updatedAt": "2026-12-23T00:00:00.000Z"
}
```

- 缺文件是正常状态：`settings:get` 返回默认值，不创建文件。
- 文件存在但不合法（坏 JSON、缺字段、未知字段）时读写都拒绝，错误码 `CONTRACT_PARAM_INVALID`，原文件保持不变，不静默回退默认值。
- 每次**实际改变**字段的写入向 `<dataRoot>/settings-audit.jsonl` 追加一行（只追加、fsync），含 `schemaVersion`、时间、`who`、`changed` 与 `before`/`after` 的变更字段；同值写入是 no-op。
- 审计与配置只含非敏感字段；密钥、token、完整路径与 baseUrl 认证参数不进入审计。

## CLI

```bash
node dist/src/cli/index.js settings get --root <dataRoot>
node dist/src/cli/index.js settings set --base-url http://127.0.0.1:3425/v1/models --api-key-env MY_API_KEY --language zh-CN --root <dataRoot>
```

密钥由环境变量读入一次并保存；不要把密钥直接放在参数中。用 `--clear-key` 撤销。直接填写地址即可，末尾的 `/models`、`/chat/completions`、`/responses` 会归一为基址；HTTP 仅支持回环。无需输入端点标识。

任务不设步数、时长、累计 Token 或费用上限。模型上下文用于单次请求，费用只统计展示。`settings set` 与 GUI 共用同一入口与审计，`who=cli`。CLI 仅按已绑定的引用读取凭据，不扫描旧版明文文件。

## 错误语义
| 场景 | 错误码 |
| --- | --- |
| 资产或版本不存在 | `STORE_VERSION_NOT_FOUND` |
| 请求字段非法（kind、空 query、多余字段） | `IPC_PAYLOAD_INVALID` |
| 设置字段非法 / `settings.json` 坏 / 旧 rev | `CONTRACT_PARAM_INVALID`（`detail` 给出字段或 `staleRev`） |
| 凭据不可用或未授权端点 | `MODEL_REQUEST_FAILED`（不泄露旧 Key 或端点凭据） |
| 演示模式写设置或保存运行配置 | `CONTRACT_PARAM_INVALID`（`detail: "unwired"`） |
