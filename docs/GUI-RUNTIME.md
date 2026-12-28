# GUI 真实服务与运行配置

CapyAgent GUI 默认走真实服务（`RealGuiService`）：把窗口/桌面设备、模型与运行循环接到同一套护栏、断言、Trace 与授权规则上，适用于 Windows 10/11 x64。演示数据只在显式 `--demo` 下使用；未接线的通道返回明确的「未接线」错误，不会静默改读演示数据。

## 启动方式

| 启动 | 服务 | 用途 |
| --- | --- | --- |
| `npm run dev:gui` | `RealGuiService` | 本地开发与真实走查（先 `npm run build`） |
| `npm run dev:gui:demo` | `DemoGuiService`（`--demo`） | 设计评审、离线演示 |
| `npm run start:gui` | `RealGuiService` | 构建后启动真实 GUI |
| `CapyAgent.exe --smoke` | 不打开窗口 | 安装版冒烟：加载原生与模型模块、初始化、识别/模板/hook 分项结果 |

`--smoke` 把结果写到 `CAPYAGENT_SMOKE_OUT`（缺省 `<userData>/smoke.json`），退出码 0/1 比 stdout 可靠（Windows GUI 子系统进程没有稳定 stdout）。冒烟不接受密钥：不读取模型 API Key，也不发起外部模型请求。分项结果至少包含：

```json
{
  "ok": true,
  "maaFrameworkVersion": { "major": 5, "minor": 14, "patch": 2 },
  "binding": { "package": "@maaxyz/maa-node", "version": "5.14.2" },
  "piVersion": "1.8.0",
  "piRuntimeLoaded": true,
  "maaInitialized": true,
  "ocrRecognized": true,
  "templateMatched": true,
  "hookLifecycle": true,
  "uiOpened": true
}
```

每项必须来自真实调用（初始化、识别已知图、匹配模板、启停钩子、打开非 Demo UI），不能用文件存在代替。任一项失败时 `ok=false` 并记录错误码与脱敏原因，退出码 1。

## 数据根与目录布局

优先级：显式数据根（配置/环境覆盖）→ Electron `userData/data`；CLI 与 GUI 共用同一布局，不靠产品名推断旧目录。旧版本（0.1.x）目录只由迁移入口在用户确认后导入，见 [`docs/MIGRATION-0.2.md`](MIGRATION-0.2.md)。

```
<dataRoot>/
  gui-runtime.json          运行配置（模型端点、允许根、识别选择）
  settings.json             非敏感设置（见 docs/SETTINGS.md）
  settings-audit.jsonl      设置审计（只追加）
  sessions / gui/sessions.json  会话与运行投影（原子写）
  schedules.json            定时任务（原子写）
  schedule-history.jsonl    调度尝试历史（追加写）
  assets/                   本地资产库（Workflow/Skill/版本）
  skill-selection.jsonl     Skill 选择审计
  traces/<runId>/trace.jsonl
  checkpoints/<runId>/<seq>.json
  frames/blobs/sha256/      证据帧内容寻址存储
  candidates/               候选审查记录
  logs/runtime.jsonl        运行日志（白名单字段、轮转）
```

通道前缀统一为 `capyagent:`；完整通道表在 `src/contracts/ipc-channel-lists.ts` 与 `src/contracts/ipc.ts`。

## 运行配置（`gui-runtime.json`）

文件位于 `<dataRoot>/gui-runtime.json`；相对路径按**文件所在目录（数据根）**解析。GUI 的「运行配置」面板与 `capyagent:runtime-config:get/save` 读写同一文件，保存前完整校验（含读取游戏档案），校验通过才原子写。

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `executable` | 是 | 目标程序路径 |
| `executableArgs` | 否 | 参数数组；空数组表示无参数 |
| `gameProfilePath` | 是 | 游戏档案；保存前读取并校验 |
| `allowRoots` | 否 | 允许根目录；留空时为数据根 |
| `hostIntegrity` | 否 | `untrusted` / `low` / `medium`（缺省） / `high` / `system` |
| `recognizer` | 否 | `maa`（缺省）或 `none`；`none` 只关闭识别，像素断言仍可用 |
| `taskGoalType` | 否 | 缺省 `custom` |
| `goalAssertions` | 是 | 非空断言数组；探索运行必须有目标断言 |
| `model.baseUrl` | 否 | OpenAI 兼容端点基址（保留自定义前缀；本机回环支持 HTTP，远程要求 HTTPS） |
| `model.modelId` | 否 | 模型 ID；`modelId=auto` 按发现结果选择 |
| `model.apiKeyFile` | 否 | 密钥文件路径；只保存路径，IPC 与界面不读取、不回显内容 |
| `model.contextWindowTokens` / `maxOutputTokens` | 否 | 能力覆盖；未报告时按保守值，不冒充服务承诺 |
| `modelTimeoutMs` | 否 | 单次模型调用超时；缺省 120000ms，最小 1000ms |
| `settleMs` | 否 | 动作后显式等待；省略不额外等待 |
| `foreground` | 否 | 是否允许前台输入（仍须逐次授权） |

保存语义：

1. 先校验全部字段并读取游戏档案；失败不落盘，返回 `CONTRACT_PARAM_INVALID`，`detail` 指向字段名。未知/拼错字段直接拒绝（已退役的 `budget`、`model.endpointId/allowLoopback/apiKey` 识别后剥离）；`model` 必须是对象、`foreground` 必须是布尔、`allowRoots` 不能含空字符串。加载失败不缓存：按报错补好文件后下一次调用直接重试，不需要重启；只有真缺文件才报「未接线」，权限/IO 错误报读取失败。配置面全貌与审查记录见 [`docs/CONFIG-AUDIT-20261225.md`](CONFIG-AUDIT-20261225.md)。
2. 通过后原子写 `<dataRoot>/gui-runtime.json`（同目录临时文件 + fsync + rename）；相对路径原样落盘。
3. 成功后清进程内配置缓存，下一次 `goal:submit` / `capability:get`立即使用新值，不需要重启。
4. 取消或关闭弹窗不发请求；`--demo` 只回示例并拒绝保存，不创建真实文件。

模型端点发现与选择（`capyagent:model:discover`）只把用户输入送到指定地址；切换地址或 Key 时旧响应被版本淘汰，旧 Key 不发给新地址。凭据提交与保存以 T03 的凭据入口为准；`gui-runtime.json` 中的路径字段不替代系统凭据库。

## 运行与控制

- `capyagent:goal:submit` 支持 `explore`、`rerun`、`work` 三种模式；`record` 不再走提交，而是 `capyagent:record:start/stop/status`。
- `rerun` 按 `workflowRef{id,version,contentHash}` 解析已发布 Workflow，执行确定性回放，`modelCalls=0`；哈希或版本不符在受理前拒绝。
- 运行控制：`run:correct` 只入队到下一决策；`run:pause` 在下一安全点暂停计时并写 checkpoint；`run:resume` 区分暂停续跑与从 checkpoint 重建；`run:interruptStep` 返回四类边界结果，危险动作仍走逐项确认。
- 待确认副作用存在时恢复返回 `RUN_RESUME_BLOCKED`，`detail` 列出待确认步骤；`run:snapshot` 返回最近进度与事件，不含终态。
- 授权事件来自主进程授权门；拒绝、超时、关窗或撤销后效果计数必须为 0，迟到回执不重发。

## 首次连接

填写模型服务地址与 API Key 后自动发现模型。保存后重启无需再输入 Key，在主对话中发送任务，实际操作按风险单独授权。取消或失败时保留可解释错误（地址、状态码、重试/更换 Key），不预填假模型，不把 Key 写入日志、URL 查询或 IPC 回显。窗口/工作区的选择由目标解析与用户意图决定，不要求用户填写 HWND、PID、进程名或 exe 路径。

## 窗口绑定与识别

- 已绑定窗口的输入走 `WindowsDevice` + Maa；识别选择缺省 `maa`，OCR 模型缺失时运行在开始前失败（`DEVICE_RECOGNITION_MODEL_MISSING`），不静默降级为 `none`。
- 目标窗口按语义目标解析；存在多个候选/同名账号且无法区分时停下询问意图，不选第一个。
- 未绑定窗口的 Work 运行不启动设备、不截图，只用宿主与模型端口；接入设备后共用同一执行面。

## 证据帧协议（`capyagent-frame://`）

- 只接受 `capyagent-frame://sha256/<64 位小写十六进制>`，读取 `<dataRoot>/frames/blobs/sha256/<前两位>/<hash>.png`。
- 非法 URL/哈希 → 400；数据根外或符号链接越界 → 403；文件不存在 → 404；非 PNG → 415。
- 渲染层只在 `frameSha256` 合法且 `available=true` 时渲染 `<img>`；候选证据与运行卡当前帧都走该协议，不拼接绝对路径。

## 运行资源解析

GUI 与安装版 CLI 共用 `src/app/resources.ts` 的 `resolveResources({packaged, resourcesPath, devRoot})`，返回 `{root, maa, ocr, templates, hook, workers}`：

- 安装版（`packaged=true`）的 `root === process.resourcesPath`，与启动 cwd 无关（TEMP、带空格/中文路径、开始菜单/桌面快捷方式均相同）。
- 资源从 `resources/maa`（含实际 OCR 模型清单）、`resources/templates`、`resources/input-hook/hook.ps1` 定位；原生模块由 electron-builder 解包到 `app.asar.unpacked`，按 ABI 加载。
- 被移走或缺失的打包资源返回明确的资源错误，**不回退**到开发目录；开发模式必须显式注入 `devRoot`（仓库根）。
- worker 入口由解析结果给出并可启动；GUI 与 CLI 不各自拼路径。

## 打包与冒烟

`npm run build:gui` 依次：编译 → `scripts/build/stage-gui.mjs` 暂存运行时依赖 → electron-builder（`dist-gui/win-unpacked`）→ `check:directml` → `check:gui-package`（`app.asar` 含 pi-ai/Maa JS、`app.asar.unpacked` 含 `MaaFramework.dll`/`MaaNode.node`、渲染内联清单与 SBOM 一致）。

`npm run package` 额外执行 `check:ocr`、`replace-check`、`compliance` 与 NSIS 打包，产出 `dist-gui/CapyAgent-0.2.0-setup.exe`；安装根目录随带 `LICENSE`、`NOTICE`、`LICENSES/`、`THIRD_PARTY_NOTICES.md`、`SBOM.json`、`BUILD-INFO.json`、`LGPL-COMPLIANCE.*` 与 `replacement-verification.json`。解释：`beforeBuild` 返回 false 是因为暂存脚本已处理运行时依赖，跳过 electron-builder 对未安装可选 Provider 的依赖树校验。

## 已知边界

- 只支持窗口化/无边框可视窗口；独占全屏与受保护内容不保证可用。
- 授权、用量、取消与恢复只有一套规则；GUI、CLI、Work 与子代理不共享授权或句柄，只共享执行规则。
- 定时轮询只在真实服务进程内启动，`--demo` 不启动调度与写入口。
- 详细通道清单与失败码以 `src/contracts` 与相关测试为准：`test/main/runtime-config.test.ts`、`test/main/real-service.test.ts`、`test/renderer/ipc-router.test.ts`。
