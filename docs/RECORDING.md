# 人工录制（被动捕获真实输入）

录制让真人操作目标窗口，CapyAgent 只观察并产出一份可回放、可编译的 Trace；录制期间不调用模型。适用 Windows 10/11 x64；其他平台返回 `ENVIRONMENT_UNSUPPORTED`（`input_hook_unavailable`）。

以下命令用构建目录入口 `node dist/src/cli/index.js`（安装器不承诺把命令加入 `PATH`）。

```powershell
node dist/src/cli/index.js record --executable <path> --game-profile <file> --data-root <dir> [--out <dir>] [--goal <text>]
```

## 它做什么

1. 绑定（必要时启动）目标窗口，复用与运行相同的 `ensureBoundWindow` 与设备端口。
2. 启动 `resources/input-hook/hook.ps1`：PowerShell 5.1 + 内联 C#，安装 `WH_KEYBOARD_LL` / `WH_MOUSE_LL` 两个低级钩子。**只观察**：不注入输入、不读写目标进程内存、不修改目标窗口。
3. 只有目标窗口在前台时才记录事件；屏幕坐标按目标窗口客户区换算成 0–1 归一化坐标。
4. 每个动作（点击 / 按键 / 等待）前后各截一帧，帧进内容寻址存储；动作写成 `TraceStep`。
5. 停止时产出 `trace.jsonl`（逐条动作，回放用）与 `trace.json`（完整 Trace，编译用）。

## 使用步骤

```powershell
# 1) 先让目标窗口画好并切到前台（首帧截图要在你操作之前完成）
# 2) 开始录制
node dist/src/cli/index.js record `
  --executable "C:\Windows\System32\notepad.exe" `
  --game-profile .\docs\g0-evidence\game-profile.json `
  --data-root .\data `
  --goal "在记事本里输入 ab"

# 3) 看到「录制中」后，切回目标窗口，按真实节奏操作
# 4) 按 Ctrl+Alt+F12 停止（或在本终端按 Ctrl+C）
```

`Ctrl+Alt+F12` 这一组合会被钩子吞掉，不会送进目标窗口。Ctrl+C 与停止文件等价：两种都是「人主动结束」，都会写 Trace。GUI 录制走 `capyagent:record:start/stop/status`，同一套钩子与落盘规则。

参数：

| 参数 | 说明 |
| --- | --- |
| `--executable <path>` | 目标程序；窗口没开时用它启动 |
| `--game-profile <file>` | 游戏档案 JSON（窗口模式、客户区、探测目标） |
| `--data-root <dir>` | 数据根；缺省 `--root` / `$CAPYAGENT_DATA_ROOT` / 当前目录 |
| `--out <dir>` | 输出目录；缺省 `<data-root>/recordings/<traceId>` |
| `--goal <text>` | Trace 的目标描述，默认 `manual recording` |
| `--task-goal-type <text>` | `goal.taskGoalType`，默认 `reference` |
| `--host-integrity <level>` | 宿主完整性级别声明，默认 `medium`（写进 `env`） |
| `--allow-injected` | 连注入事件一起录（自动化验收用；真人录制不要开） |
| `--hook <file>` | 覆盖钩子脚本路径（也认 `CAPYAGENT_INPUT_HOOK`） |

## 产物

```
<out>/
  trace.json         完整 Trace（compile 读它）
  trace.jsonl        逐条动作的 JSONL（run --mode replay 读它）
  input-events.jsonl 钩子的原始事件流（复核用，不属于契约）
  final-frame.png    停止时的画面（Trace 没有「终点帧」字段，留作证据）
  frames/blobs/sha256/<xx>/<sha256>.png   内容寻址的帧
```

`trace.jsonl` 使用 `FileTraceSink` 的信封格式（`{"schemaVersion":1,"type":"step",...}`），与运行期写出的 Trace 一致，`readTraceSteps` 直接可读。

## 动作映射

| 钩子事件 | Trace 动作 | 说明 |
| --- | --- | --- |
| 左键 down → up，同一处 | `tap` | 坐标取按下点；`target.region` 是点击点周围 0.12 的方框 |
| 按键 down → up | `key` | 修饰键先按、主键后按合并成和弦（`Ctrl+a`） |
| 两次动作之间 > 500ms | `wait` | 停止前的最后一段空档也补一个尾随 `wait` |
| 拖拽（按下与抬起相距 > 0.02） | 不录 | 记为 `ignoredDrags`，不写成点击 |
| 右键 / 中键 | 不录 | 记为 `ignoredPointer` |
| 没有可回放键名的键（标点、小键盘运算符） | 不录 | 记为 `unmappedKeys`，不猜名字 |
| 两个主键同时按下 | 不录 | 记为 `unsupportedChords`（`DevicePort.key` 只接受「修饰键 + 一个主键」） |
| 注入事件（SendInput / 宏） | 默认不录 | `--allow-injected` 才录 |

每个动作的 `until` 是「动作之后画面变成了什么样」：从后帧里挑 3 个像素点，优先取与前一帧不同的点（没有变化时退到稳定点），写成 `pixel` 点断言。停止时用同样的办法生成 `goal.goalAssertions`（带 `ledgerField: 'screen'`），并要求「至少有一个点相对初始帧发生了变化」。多帧一致才入选，因此闪烁的光标、动画帧不会被写成断言。

## 编译与回放

```powershell
# 编译：goal 断言带 ledgerField 'screen'，所以进度字段用 screen
node dist/src/cli/index.js compile --trace .\data\recordings\<traceId>\trace.json --out recorded --progress-fields screen

# 回放：模型调用必须为 0；--goal-assertion 用 record 打印出来的那一条
node dist/src/cli/index.js run --mode replay `
  --trace-in .\data\recordings\<traceId>\trace.json `
  --executable "C:\Windows\System32\notepad.exe" `
  --game-profile <file> --data-root .\data `
  --goal "在记事本里输入 ab" `
  --goal-assertion '{"kind":"pixel","mode":"point","color":"#000000","region":{"x":0,"y":0,"width":1,"height":1},"point":{"x":0.5,"y":0.5},"ledgerField":"screen"}' `
  --host-integrity medium --recognizer none --unattended
```

`record` 结束时会直接打印可粘贴的 `compile` / `replay` 两行。

## 隐私边界

- **只在录制期间**：钩子随 `record` 启动、随停止退出；进程退出后不驻留。
- **只看目标窗口**：目标窗口不在前台时事件直接丢弃，不落盘。
- **只观察**：不注入输入、不读目标进程内存、不修改窗口；唯一的例外是停止热键 `Ctrl+Alt+F12` 被吞掉（不送进目标窗口）。
- **默认不录注入事件**：`--allow-injected` 只给自动化验收用，真人录制不要开。
- **不录密码输入场景**：钩子看到的是原始虚拟键码，任何前台输入都会进事件流；不要在有敏感输入的应用上录制。

## 已知限制

- **Windows-only**：其他平台 `ENVIRONMENT_UNSUPPORTED`（`input_hook_unavailable`）。
- **截图慢的机器要留间隔**：一次截图约 2 秒时，录制按「画面先变化、再连续两帧相同」取后帧，动作之间最好留 3–5 秒，否则相邻动作的证据会挤在一起。超时没等到稳定帧会计入 `frames unsettled` 并打印出来，不冒充稳定帧。
- **首帧**：绑定后的第一次截图要连控制器；Maa 帧池的第一帧可能是窗口激活前的旧画面。录制按「先付掉连接开销 → 等目标窗口到前台 → 丢弃一帧 → 连续两帧相同」取初始帧，之后才提示「录制中」；因此第一个动作不会被算进初始画面。
- **目标窗口必须在前台**：初始帧也要求前台；不在前台时录制等到 `focusTimeoutMs`（默认 60 秒）后显式失败。
- **拖拽不录**：`recordedAction` 没有拖拽类型，编译器也没有对应动作；拖拽只计数不落盘。
- **多窗口同进程**：按目标解析结果绑定；同一进程有多个窗口或同名账号而无法用语义区分时停止并询问，不自行选取第一个。
- **模板锚点**：录制锚点只写 `normalized` + `region`；模板需先进入模板资产目录才有意义。

## 端到端验收（本机实跑）

本机没有可录制的游戏时，仓库带了一个真实 Win32 窗口作为验收目标：`resources/input-hook/record-target.cs`（自绘，处理 `WM_LBUTTONDOWN` / `WM_KEYDOWN` / `WM_CHAR`，接受 `post_message` 输入，不进入产品运行时）。

```powershell
# 编译验收窗口（csc 随 .NET Framework 提供，不新增依赖；exe 已 gitignore）
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo `
  /out:resources\input-hook\record-target.exe `
  resources\input-hook\record-target.cs `
  /reference:System.Windows.Forms.dll /reference:System.Drawing.dll
```

实跑记录（2026-12-10 基线；0.2.0 候选的安装版验证归 T29 W06）：`--allow-injected` 下录到 `tap`、`wait`、`key b`、尾随 `wait` 四个动作，生成 3 条像素 goal 断言；`compile` 退出码 0 并生成候选；`run --mode replay` 达到 `terminal Done`、`modelCalls=0`。合法差异：goal 在第 3 个动作后成立时，尾随 `wait` 不再执行。0.2.0 的输入/租约改动后，以 `test/device/input-recorder.test.ts`、`test/device/input-events.test.ts` 与 `test/integration/input-roundtrip.test.ts` 为准。

## 失败即失败

| 情况 | 结果 |
| --- | --- |
| 钩子脚本不存在 | `ENVIRONMENT_UNSUPPORTED/input_hook_unavailable`，并给出路径 |
| 钩子没报 start（崩溃/窗口找不到） | `ENVIRONMENT_UNSUPPORTED`，带退出码与 stderr |
| 钩子中途退出、没有 stop 行 | `ENVIRONMENT_UNSUPPORTED`，带退出码与 stderr |
| 目标窗口消失 | `DEVICE_WINDOW_LOST` |
| 一个动作都没录到（全被过滤） | `TRACE_INSUFFICIENT/incomplete`，并打印被过滤的数量 |
| 画面从头到尾没变化 | `TRACE_INSUFFICIENT/goal_not_verified`，不写 Trace |
| 截图解不开 / 尺寸中途变化 | `DEVICE_CAPTURE_FAILED`（`decode_failed` / `frame_size_changed`） |

失败时 `trace.json` 不会写；`trace.jsonl` 可能已有落盘的动作（追加写），但不会被当成一次成功的录制。
