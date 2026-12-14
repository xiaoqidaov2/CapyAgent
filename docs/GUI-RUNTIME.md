# GUI 真实服务与运行配置（Issue #27）

最后核对：2026-12-11，`main` @ `531f813`；历史描述与当前代码冲突时以代码为准。

GUI 默认走真实服务：`RealGuiService` 把 `GuiService` 接到真实设备、模型与运行循环。
演示数据只在显式 `--demo` 下使用，任何未接线的能力都会返回带「未接线」说明的错误，
不会回退到 `demo-fixtures.ts`。

## 三种启动方式

| 启动 | 服务 | 用途 |
|---|---|---|
| `npm run dev:gui` | `RealGuiService` | 本地开发与真实走查 |
| `npm run dev:gui:demo` | `DemoGuiService`（`--demo`） | 设计评审、离线演示 |
| `npm run start:gui` | `RealGuiService` | 真实设备/模型/Loop |
| `灵弈.exe --smoke` | 不打开窗口 | 打包冒烟：加载 Maa 与 pi-ai，打印版本后退出 |

`--smoke` 把结果写到 `LINGYI_SMOKE_OUT`（缺省 `<userData>/smoke.json`），退出码 0/1
比 stdout 可靠（Windows GUI 子系统进程没有稳定 stdout）。`piRuntimeLoaded` 无条件
验证 pi-ai 的 OpenAI 兼容模块已被装进产物；`modelConfigured` 单独表示本机有没有配密钥，
不影响 G0-6 的证据。

## 数据根

优先级：`LINGYI_DATA_ROOT` 环境变量 → Electron `userData/data`。
目录布局（TRD §9.1）：

```
<dataRoot>/
  gui-runtime.json          运行配置（下节）
  gui/sessions.json         会话、对话投影与运行摘要（原子写）
  schedules.json            定时任务（原子写；重启后恢复）
  schedule-history.jsonl    调度尝试历史（追加写）
  assets/                   本地资产库（CLI --root 指向同一个 dataRoot 即可共享）
  skill-selection.jsonl     每次运行的 Skill 选择审计（追加写；候选、分量分、选中 section）
  settings.json             非敏感设置（模型档案名称、默认预算、语言；原子写）
  settings-audit.jsonl      设置审计（who/at/changed；只追加）
  frames/blobs/sha256/      证据帧内容寻址存储
  traces/  checkpoints/
```

资产与设置的 IPC 通道（`lingyi:asset:*`、`lingyi:settings:*`）、`settings.json` 字段、
审计与密钥边界见 `docs/SETTINGS.md`。

## `gui-runtime.json`

放在 `<dataRoot>/gui-runtime.json`。相对路径按**配置文件所在目录**解析。

```json
{
  "executable": "../../../game/SlayTheSpire2.exe",
  "executableArgs": [],
  "gameProfilePath": "../../../game/game-profile.json",
  "allowRoots": ["../../../game"],
  "hostIntegrity": "medium",
  "recognizer": "maa",
  "taskGoalType": "custom",
  "goalAssertions": [
    {
      "kind": "pixel",
      "mode": "point",
      "color": "#7b1b15",
      "region": { "x": 0, "y": 0, "width": 1, "height": 1 },
      "point": { "x": 0.05, "y": 0.2 },
      "ledgerField": "screen.settings_open"
    }
  ],
  "budget": { "maxSteps": 12, "maxDurationMs": 600000, "maxTokens": 200000 },
  "modelTimeoutMs": 120000,
  "model": {
    "baseUrl": "https://api.deepseek.com",
    "endpointId": "local-endpoint",
    "modelId": "auto",
    "apiKeyFile": "model-key"
  },
  "settleMs": 0,
  "foreground": false
}
```

必填：`executable`、`gameProfilePath`、`goalAssertions`（至少一条；探索运行必须有目标
断言）。`hostIntegrity` 缺省 `medium`；`budget` 缺省 12 步 / 600 秒 / 200k token。

识别：`recognizer` 可选 `maa`（缺省）或 `none`。GUI 与 CLI `run` 走同一套识别引擎
（Maa OCR/模板/特征/颜色）；`none` 只用于显式关闭识别，此时像素断言仍可用。缺省
`maa` 时 OCR 模型必须就绪：模型目录缺文件会让运行在开始时失败，错误码
`DEVICE_RECOGNITION_MODEL_MISSING`，错误 message 写明「OCR 模型缺失：<目录>」，
不会静默降级成 `none`，也不会出现「运行成功但什么都没识别」。识别运行时的
Tasker/Resource 在运行结束（含失败）时随端口 `close()` 释放。

模型配置与 CLI 相同：`apiKeyFile` 是单行密钥文件；也可以走 `LINGYI_API_KEY` /
`DEEPSEEK_API_KEY` / `.secrets/`。密钥只在主进程模型适配层读取，永不进入 IPC。

## 首启配置（GUI「运行配置」）

`gui-runtime.json` 不再需要手写。GUI 提供可视化编辑，入口有三处：

- 标题栏「运行配置」（始终可见）；
- 右栏「连接与能力」：文件缺失时显示警告与入口；
- 空态：文件缺失时显示首启引导与入口。

界面通过 `lingyi:runtime-config:get` 读取、`lingyi:runtime-config:save` 保存。缺文件是
正常状态（`exists: false`、`config: null`、`error: null`）；文件存在但 JSON/字段/档案
不可用时，`error: { code, message }` 给出结构化原因，表单仍可打开修正。

表单字段（与服务端 `parseGuiRuntimeConfig` 共用同一套规则）：

| 字段 | 说明 |
|---|---|
| `executable` | 必填；目标程序路径 |
| `executableArgs` | 每行一个参数；空行忽略 |
| `gameProfilePath` | 必填；游戏档案，保存前会读取并校验 |
| `allowRoots` | 每行一个根目录；留空时按数据根 |
| `hostIntegrity` | `untrusted` / `low` / `medium` / `high` / `system`，缺省 `medium` |
| `recognizer` | `maa`（缺省）或 `none`；`none` 只关闭识别，像素断言仍可用 |
| `taskGoalType` | 缺省 `custom` |
| `goalAssertions` | 必填；JSON 数组，至少一条，保存前在表单里先解析 |
| `model.baseUrl` / `endpointId` / `modelId` | 可选；`baseUrl` 仅接受 http(s) |
| `model.apiKeyFile` | 只保存路径；界面与 IPC 都不读取、不显示密钥内容 |
| `budget.maxSteps` / `maxDurationMs` / `maxTokens` | 正整数；缺省 12 步 / 600 秒 / 200k token |
| `modelTimeoutMs` | 单次模型调用超时（毫秒）；正整数且 ≥ 1000，缺省 120000（Issue #91：带图调用实测 25–45 秒） |
| `settleMs` | 可空；省略即不额外等待，填 0 表示显式等待 0ms |
| `foreground` | 布尔；允许前台输入 |

保存语义：

1. 先按 `parseGuiRuntimeConfig` 完整校验（含读档案）；失败时**不落盘**，错误码
   `CONTRACT_PARAM_INVALID`，`detail` 是字段名（如 `goalAssertions[0]`），界面据此指到
   具体输入框。
2. 校验通过后原子写 `<dataRoot>/gui-runtime.json`（同目录临时文件 + fsync + rename）；
   用户输入的相对路径原样落盘，解析时按配置文件所在目录展开。
3. 成功后清掉进程内配置缓存：下一次 `goal:submit` / `capability:get` / 预算读取立即使用
   新值，**不需要重启**。保存回执显示落盘路径与时间。
4. 取消或关闭弹窗不发请求，文件保持原样。`--demo` 模式只提供示例预填并明确拒绝保存，
   不会创建任何真实文件。

## 已接线 / 未接线

已接线：会话与对话投影、目标提交（`explore` / `rerun`）、人工录制
（`record:start/stop/status`）、运行事件（seq 合批 + 重放）、停止、运行中纠正 / 暂停 /
恢复 / 立即中断、运行中快照（`run:snapshot`）、授权卡（危险动作逐项确认）、窗口能力/列表/
绑定/重探测、预算、今日活动、调度列表/创建/取消、运行配置读取与原子保存、候选审查
（`candidate:get/edit/reject/publish`，记录来自 `<dataRoot>/candidates/`）、发布前验证
（`candidate:validate` / `candidate:validate:cancel`）、资产查询与设置
读写（`asset:list/get/versions`、`settings:get/set`，界面入口见下）、真实识别引擎
（`recognizer` 缺省 `maa`，与 CLI 同一条 `createCliPorts` 装配）。窗口绑定后的输入
探测也用同一条真实装配：识别运行时 → 断言求值器 → `StateChangeVerifier`；没有
verifier 的 `WindowsDevice` 会把所有输入方式判成拒绝（Issue #92），GUI 不得再走那条路。

手动复跑（`goal:submit` 的 `rerun`）：按 `workflowRef{id,version,contentHash}` 解析已发布
Workflow，哈希或版本不符在受理前拒绝；执行走 `runWorkflowReplay`，`modelCalls=0`。

运行控制（TRD §4.3）：

- `run:correct` 只入队到下一次决策（`applyAt: "nextDecision"`），回执 `boundary` 描述注入时
  的位置；不撤回已发输入。
- `run:pause` 在下一个安全点生效，冻结 duration 预算并写 checkpoint；`run:resume` 从暂停点
  继续。存在 `pendingSideEffects` 时恢复被 `RUN_RESUME_BLOCKED` 拒绝，`detail` 列出待确认
  步骤。
- `run:interruptStep` 返回四种边界结果；`immediate` 只看守卫/发送状态，危险动作仍走待确认。
- 运行中 `run:snapshot` 由循环最近发布的进度 + 事件代理（`lastSeq`/`recent`）拼装，不含
  `terminal`；结束后仍返回终态报告。

候选审查：

- `candidate:get` 优先读审查库记录，找不到时兼容资产版本里的 `candidate.json`；证据帧的
  `available` 按 `<dataRoot>/frames/` 现查。
- `candidate:edit` 走白名单路径校验（参数默认值、阈值、超时、重试、窗口与进展字段），
  生成新候选并保留父链；父记录只追加一条 `edited` 审计。
- `candidate:reject` 写拒绝理由与审计；`candidate:publish` 在 `ready_for_review`、徽标
  全部确认、无其他阻塞项后，先由验证执行器按候选 Workflow 连续复跑 3 次（`mode=rerun`，
  `modelCalls=0`），把逐次结果、Trace 与时间写进候选 `validation`，全部通过才发布；
  任一失败、取消或超时的 `passRate<1` 或不完整，发布被拒并保留候选。
- `candidate:validate` 显式触发同一条验证执行器（并发请求汇合，不重复占用设备）；
  `candidate:validate:cancel` 按候选标识中止正在进行的验证，返回后候选内容不变。
- 会话重开（`session:open`）返回审查库里的全部候选；运行中还会带上 `activeRun` 快照。

`goal:submit` 的 `record` 返回明确错误（`detail: "unwired"`），录制改走 `record:start`；
这条不是缺口，其余通道均已接线。

`schedule:list` 返回 `schedules.json` 中的真实任务；创建/取消写同一文件并更新内存调度，
空列表就是真实空列表。左栏 Workflow 列表与资产/版本/日志/设置四个次级入口已接线（#42）：
`asset:list/get/versions`、`settings:get/set`、`logs:list/read` 均有 Sheet；Workflow 列表只读
已发布且为当前版本的资产，失败显示错误与重试。界面差异与走查表见
`docs/ui/GUI-IMPLEMENTATION.md` §5、§7。

## 定时任务（LY-13）

- 右栏「定时任务 → 管理」调用 `lingyi:schedule:create` / `lingyi:schedule:cancel`；列表来自
  `<dataRoot>/schedules.json`，写入走原子替换。
- 创建参数：`name`、五段式 `cron`、显式 IANA `timeZone`、`goalText`、可选 `budget`。
- 到点触发与 `goal:submit` 走同一个 `beginRun`：同一个运行锁、事件代理、授权门与
  `finishRun`；未绑定 Workflow 的任务，触发产生的会话标题就是 `goalText`。
- 与手动运行冲突：后到者立即得到 `RUN_ALREADY_ACTIVE`，不排队、不重试；调度历史记一条
  `outcome: "blocked"`，并写一条 warning 通知。
- 当前 GUI 轮询间隔 15 秒；只在真实服务进程内启动，`--demo` 不启动。
- 可选 `workflowRef`：创建与每次启动加载时都从本地资产库读取，只接受「已发布且为当前
  版本」的 Workflow；创建时先跑 `findUnattendedViolation`，含 `dangerous` 或
  `unattendedAllowed=false` 的步骤直接拒绝（`AUTHORIZATION_REQUIRED` /
  `dangerous_step_unconfirmed`），不写文件。
- **执行范围**：绑定 Workflow 的任务到点按 `mode=rerun` 触发：goal 与断言来自该 Workflow，
  执行体是确定性回放（`modelCalls=0`），预算缺省用 rerun 默认。重启加载时按 `workflowRef`
  重新解析并恢复步骤，`findUnattendedViolation` 对恢复后的步骤继续生效；解析失败保留原记录
  并显式报错，不降级 explore。
- 未绑定 Workflow 的任务仍按 `goalText` 走 explore。

## 证据帧协议（`lingyi-frame://`）

- 只接受 `lingyi-frame://sha256/<64 位小写十六进制>`，读取
  `<dataRoot>/frames/blobs/sha256/<前两位>/<hash>.png`。
- 主进程在 ready 前登记为特权、标准、安全协议；`index.html` 的 CSP `img-src` 已放行。
- 非法 URL/哈希 → 400；root 外或符号链接越界 → 403；文件不存在 → 404；非 PNG → 415。
- 渲染层只在 `frameSha256` 合法且 `available=true` 时渲染 `<img>`；Candidate 证据与运行卡
  当前帧都走该协议，不拼接绝对路径。

## 打包

`npm run build:gui` 会：

1. 编译主进程/preload/渲染进程；
2. `scripts/build/stage-gui.mjs` 复制运行时需要的文件到 `dist-pack/`。
   `node_modules` 放在 `dist-pack/dist/node_modules`——Node 的解析会从
   `dist/src/main` 逐级向上找到它，而 electron-builder 对 app 根下的 `node_modules`
   有硬编码排除；
3. 运行 electron-builder，产物在 `dist-gui/win-unpacked`；
4. `check:directml` 扫描产物（DirectML.dll 不得出现）；
5. `gui-package` 断言 `app.asar` 含 pi-ai/Maa JS、`app.asar.unpacked` 含
   `MaaFramework.dll` / `MaaNode.node`。

`beforeBuild` 返回 `false`：node_modules 由暂存脚本外部处理，跳过 electron-builder
的依赖树校验（pi-ai 声明了本机未安装的可选 Provider，只有懒加载时才会 import）。

## 验证命令

```bash
npm run verify          # lint/typecheck/boundaries/directml/faults + node --test
npm run build:gui       # 含打包断言
LINGYI_SMOKE_OUT=./smoke.json "dist-gui/win-unpacked/灵弈.exe" --smoke
```

`--smoke` 输出示例（无需密钥）：

```json
{
  "ok": true,
  "maaFrameworkVersion": { "major": 5, "minor": 14, "patch": 2 },
  "binding": { "package": "@maaxyz/maa-node", "version": "5.14.2" },
  "piVersion": "1.8.0",
  "piRuntimeLoaded": true,
  "modelConfigured": false
}
```

## 已知缺口（不属 #27 范围）

- 窗口选择器已接线：标题栏「选择窗口」调用 `lingyi:capability:listWindows` 并通过
  `capability:bind` 绑定；提交目标前仍要求已有绑定，未绑定时界面提示先选择窗口。
- 授权事件目前由 GUI 授权门先发、循环随后重复的那条按 `authId` 丢弃；长期应在
  `runLoop` 里改为「先发事件、再等待决定」。
- 运行中止时，循环可能在信号已中止后才丢弃设备查询；`raceAbort` / `raceWithTimeout`
  的「已中止」早退分支现在会消费底层设备/模型 promise 的迟到拒绝（`src/core/loop/loop.ts`），
  未处理拒绝不再结束主进程。`src/main` 里的空 catch 兜底仍保留，与循环层幂等。
- G4 合规产物已生成：`resources/maa/`、`compliance/LICENSES`、`SBOM.json`、`LGPL-COMPLIANCE.json`、`BUILD-INFO.json` 均已入仓；OCR 模型等大文件仍需按 `check:ocr` 在本地补齐。
