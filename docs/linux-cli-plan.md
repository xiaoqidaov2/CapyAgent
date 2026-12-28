# CapyAgent Linux CLI（T-74）Implementation Plan

> **执行状态：** 12 项已完成本地实施与检查；模型、X11 和 Wayland 仍有外部验收项。勾选仅表示本地步骤已执行。见[执行核对](#执行核对)和[桌面与 Linux 反馈核对](#桌面与-linux-反馈核对)。后续反馈明确要求桌面与 Linux 共改运行控制、模型设置和退出路径，不改 Windows 打包。

**Goal:** Linux 用户不用虚拟机，一句中文就能开始有工具、受控权限、可续聊的工作，游戏窗口只是电脑操作场景之一。对标 omp 的可观察、可中断、可追溯，不以命令数量或演示动画验收。

**Architecture:** 现有 `capyagent` 可执行入口增加交互/单轮两种驱动，复用 `runWorkComposition → composeRun → runLoop`。TUI 显示事件，不执行模型生成的文本；授权、记账、设备、工具和父子 broker 保持原权责。Windows Electron 不导入 Linux 适配器。

**Tech Stack:** Node ≥22.19、TypeScript ESM、Node 终端/进程、pi-ai、Zod、已有 MCP SDK、Linux 用户会话的独立工具/动态库。

**Spec:** 工作台 T-74「CapyAgent Linux CLI兼容版 plan+移植」。本文件同时记录设计、分工、验证证据与偏差，放在 `docs/` 与 `HARNESS.md` 同层，避免混入 Windows 打包或发布记录。计划先落盘再执行，不等二次批准。

## Global Constraints

- 仅当前 `xiaoqidao/capyagent-0.2.0`，基线 `9c5fb4e`。不覆盖、回滚、提交原有 `compliance/*`、`electron-builder.yml`、`scripts/build/runtime-packages.mjs`、`scripts/check/gui-package.mjs`、`resources/templates/README.md`、安装包、便携包、dist-gui/dist-pack；不动线上目录。无推送、发布、签名或替用户验收。Windows 本地包已成，真机未验，保持原有 `verify` 门禁。
- 不换框架、不接第二个 agent 循环、不另定模型配置。不访问实际密钥，运行时只走现有凭据解析；禁止把凭据放进参数、日志、会话、子进程、示例和证据。用隔离临时根测试。LGPL 只动态链接或独立进程，Linux 自有合规记录。
- 并行任务只写分配文件及对应新测试；主线独占 `src/cli/index.ts`、`composition.ts`、集成与本计划。CLI 只有 `composition*.ts` / `index.ts` 引用 device/model，app 不引用两者，core 不引用 app。每项先写消费者测试，完成后编译执行各组测试，终局统一 `npm run verify`。同一办法两次失败转查根因，不掩盖外部门禁。

## Review Focus

1. CLI 退出/取消、粘贴或管道不能误批下一次危险操作；撤销、超时、过期审批必须失败。
2. 崩溃后用错目录、未收敛副作用、跨会话 runId 不能重复执行；长历史和子代理账本不丢。
3. 流式 JSON 片段、图片、工具结果和外部终端转义不可成为授权或伪造成功的依据；密钥不外流。
4. X11 焦点、PID、尺寸或租约变化必须拒发；Wayland 不因有 DISPLAY 冒认 X11；无图形会话仍能正常工作。
5. 包离开源码目录后仍能启动、派工、读配置；更新失败保留上一版及用户数据。

## Phase 0：盘点与取舍

证据以 `src/contracts/ipc-channel-lists.ts`、`src/main/{main,preload}.ts`、`src/main/services/real-service.ts` 和真实组合为准；`docs/HARNESS.md` 不是可达性证明。下表是开发前差距，不是完成声明。

|桌面/仓库现状|Linux 对应和边界|类型/任务|
|---|---|---|
|Electron + React App、run 订阅/快照、工作区选择、暂停纠偏|终端滚动记录、状态、可编辑输入、斜杠命令、一次运行/管道|新 1,2|
|`src/model/{runtime,config,port,discovery,prompt}.ts`，结构化动作；旧 work 只打印终态|pi-ai 真增量、决策原因、done 答复、工具结果；非流端点不模拟打字|适配 1,3|
|`ConfigAuthority`、`StoredSettingsV2`、vault、模型发现/自动/固定|相同 `settings`、`/model`、`/models`；仓库无 Magpie 专属协议，按兼容端点验证，禁猜地址/模型/密钥|复用 1,3；外部账号待验|
|模型支持帧，非任意附件 UI|显式图片输入、视觉能力校验、计入单次上下文和用量，不持久化 base64|新增 3|
|`HostPort` 与 Windows 通用执行层，`WorkToolStore`|Linux shell、结构化进程、读写编辑/检索、应用启动、剪贴板、工具构建验证运行回退|适配 4|
|`work/sessions.json` 与 GUI `sessions.json` 不同，trace/checkpoint 是恢复凭证|列表、新会话、载入继续、崩溃恢复；不直接覆盖 GUI 会话|复用 1|
|`worker.ts` fork、`worker-{pool,broker,entry,resources}`、`worker.updated`|真实模型派发、join/cancel、父子状态、用量和证据|复用 1|
|`EffectAuthorizationGate`、规则、`PlanModeController`|observe/ask/rules 三档、审批卡与撤销；只读调查→计划修订→显式确认→执行|适配 1,2,5|
|`session/history`、`loop/context`、`attempt-ledger`|保留历史、压缩与降级、分层 token/耗时/成本，未知非零价|复用 1,3|
|`memory-store`、`skill/runtime,relevance,evolve`、候选审查与资产库|记忆确认/遗忘/范围召回；Skill 加载、演化、审查、拒绝、显式发布/回退|适配 6|
|`plugin-host`、`mcp-transport`、manifest 与 disclosure|登记、启停、删除、披露、真实调用/结果回填|适配 7|
|`core/logs`、Trace、候选、录制、调度、今日活动、模板、包导入导出|脱敏回放、任务管理与受限执行、资产/模板沿用 CLI，窗口行为另验|适配 8,9|
|`device/windows`、Maa/Win32、`app/target-resolver`、租约|按意图自动查找或从可信启动项启动；绑定、截图、纯画面识别、鼠键、再观察|新 9,10|
|Win32 钩子、Maa 特定探测、后台消息、ACE|Linux 不伪造 HWND/探测通过，不取引擎内数据、不规避反作弊；无权或被拦截即报告|平台限制 9,10|
|Windows 安装/便携、启动迁移；未找到在线自动升级或跨端同步服务|独立 Linux 构建安装、手动本地更新/回退；跨平台自动同步标无，不当作迁移|新 11|

**方案选择**：不在 Linux 运行 Electron，也不让 TUI 反复解析旧 `work` stdout（丢掉审批回调、取消和真实答案）。直接用 Node readline/TTY + ANSI，非 TTY 纯文本；相对全屏重绘保留终端滚动记录和复制，对中文宽度、resize、Ctrl+C 做 PTY 验收。界面例：`模型 · 会话 · ask · token/费用`，`› 输入任务或 /help`，运行中展示 `工具 → 审批 → 结果 → 答复`。

**Linux 图形选择**：X11 用同用户 X 授权，EWMH [wmctrl -lpGx](https://manpages.debian.org/bookworm/wmctrl/wmctrl.1.en.html) 或直接 Xlib 枚举，检查 `_NET_WM_PID`、进程启动时间、归属、客户区，XGetImage/等效独立进程截帧，[XTEST/xdotool](https://github.com/jordansissel/xdotool) 前台输入；没有窗口管理器时不能只依赖 EWMH。Wayland 的 XWayland 只覆盖子集，通用协议不开放全局找窗绑 PID。[ScreenCast](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html) 要用户选源、PipeWire 受限 fd，流像素不等于逻辑坐标；[RemoteDesktop](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html) 另需设备授权、会话生命周期和流映射。GNOME/KDE/wlroots 以探测后端为准；单次 [Screenshot](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Screenshot.html) 不赋予输入权。无授权/失焦/无法可靠映射停止发送，不用 root、全局 hook 或模拟成功。当前 Linux 有 Xvfb、无现成图形会话；虚拟显示实测与用户真机分栏。

**数据**：新入口显式传统一 `resolveDefaultDataRoot`，优先 `--data-root` / `CAPYAGENT_DATA_ROOT`，Linux `$XDG_CONFIG_HOME/CapyAgent/data`（默认 `~/.config/CapyAgent/data`）。旧 `work` 要继续用原 `<workspace>/.capyagent` 就显式指向它。Windows 导出非敏感资产，Linux 导入；通过 `settings set` 重选端点和模型、在目标系统重连凭据，路径和规则重新授权，绝不搬凭据库、租约或跨 OS 执行 checkpoint。

**盘点修正**：`real-service.ts:4750–4776` 会把每条候选投影成 Workflow，Skill 候选不能直接写入 GUI 的候选库。共用配置、已发布资产和兼容会话合同，Linux Skill 草稿/审查另设子目录；`candidate-review.ts:960–979` 有合成通过回退，禁止用它验收，须真实配对运行或显示缺证。`compose-run.ts:440–443` 的窗口帧在 `frames/<run>/<lease>`，不能只靠 `model/port.ts` 现有最新帧读取器；按受权 observation 交付模型，切窗、过期和取消时清空。模型设置与旧 `gui-runtime.json` 执行链分开，Linux 不复制旧配置文件。计划模式提交后第一步把本文落入 `docs/linux-cli-plan.md`，再执行下述任务。

### 五路交叉核对后的执行约定

1. 先将计划存入仓库；主线建立隔离根集成测试和 `WorkPorts`/回合事件接缝。2、3、4、9、10 各持自己的文件，9 消费 10 的能力探测。1 在接入 2/3/4 后先验纯终端工作链；5、6、7、8 使用回合上下文，只有主线改共享组合根、`app/compose-run.ts` 与 `core/loop/loop.ts` 的 opt-in 参数。涉及设备契约的增量先由 9 定义、主线审核；8 和 9 共用回放测试，11 等 worker 和辅助程序入口稳定后封包。每组交付独立审查与实测，禁止用子代理结论替代验收。
2. 主线 `chat` 负责路由和生命周期，给各命令同一个 `{dataRoot, workspaceRoot, sessionId, signal, print, confirm}`；模型/Host/设备由 `composition-*.ts` 建好后交给 `runWorkComposition({config, ports, signal, control, planMode?, pluginHost?})`，不把 SDK 暴露给 CLI。`/new`、`/sessions`、`/resume <session>` 继续新轮，`/recover <run>` 只续中断轮；`/agents`、`/cancel <agent>`、`/pause`、`/continue`、`/correct`、`/stop`、`/usage`、`/logs`、`/replay`、`/image`、`/memory`、`/skill`、`/mcp`、`/plugin`、`/plan`、`/permissions`、`/model[s]`、`/doctor` 和 `/help` 共用同一命令表。保留旧 `list` 的资产语义与未知命令错误；不把拼错的旧命令静默送给供应商。`settings` 旧选项为 `--root`，`chat --data-root` 指同一路径。
3. 本机前置盘点（不是运行验收）：Linux x86_64，Node v24.22.1、npm 10.9.4、`script`、`xvfb-run`、gdbus、gcc、X11/libpng 开发库可见；未发现 DISPLAY、WAYLAND_DISPLAY、wmctrl、xdotool、libXtst、Tesseract、GStreamer CLI。优先独立 Xlib 捕获，XTEST 传输可选，执行时探测服务端扩展；缺组件应给可执行的安装说明，不擅自修改系统。依赖真实合成器、Secret Service 或第三方服务的结果单列。

## Phase 1：一句话到会话和真实子任务（2、3、4、9、10 可并行）

### Task 1: 独占集成与会话

- [x] 先写 `test/integration/linux-chat.test.ts`，隔离根启动真实 bin，回环协议端点依次请求读文件、派工、join、done；换进程续聊必须拿到前轮结论，拒批不写文件，非同一 run 无法恢复。
- [x] `src/cli/index.ts` 懒加载 `src/cli/chat.ts` 和 `composition-chat.ts`。TTY 无参、`chat`、直接自然语言及 `-p` 非交互；保留旧子命令。组合快照、`LoopControl`、`runWorkComposition`、扩展端口；开始前记 goal/run，结束仅提交一次真实结论；预检失败不污染中断轮。使用 `WorkSessionStore`、`deriveHistoryLayer`、现有 checkpoint gate，不让 CLI 越过副作用对账。事件展示/持久化父子关系、工具、token 和未知成本，禁存未脱敏流；会话和历史区分重新提问与续跑。
- [x] 集成验收同时执行 `test/integration/work-{session,checkpoint-resume}`、`worker-{budget,leases}`、`test/app/worker-broker` 和旧 CLI 测试；风险是跨工作区混淆、子进程入口漏包、错误地把 done 说成已验证。
- [x] `listStoredSessions` 只读列 GUI/Work 并区分 source；`restoreSession` 可能修复 journal/Trace，只在明确恢复时使用。`WorkSessionStore.update` 在发模型请求前登记 `runs` 与 `runExtras.startedAt`。已有 `writeCheckpoint` 未保存轮内轨迹；补 Linux opt-in 的连续性和派发 intent/receipt，按 checkpoint 的 traceSeq 重建已提交摘要与工具结果，不恢复旧授权。覆盖安全点 SIGKILL、发送中断未知结果、工作区变更、Trace 截断；不确定状态只提供对账，禁止自动重发。
- [x] `deriveHistoryLayerWithProvenance` 保留最近三轮及更早轮次的模型/确定性摘要，摘要调用带取消与同一 AttemptLedger；溢出仅在无外部效果时允许一次重压缩。恢复后验证累计用量不重置，未知费用显示“未知”及已知小计。用 `test/loop/{context,summary,attempt-ledger}.test.ts` 和 `test/cli/work-cli.test.ts` 作基线。`worker-broker.ts` 的 host 路径当前不传 signal 且可能将非零退出记为 ok；只在 Linux 组合注入可取消、可区分退出/超时的执行路径。明确子代理可见工具子集，不宣称递归或插件派发；没有 worker 入口就报安装异常。

### Task 2: 中文 TUI

- [x] 新 `src/cli/terminal.ts` 与 `test/cli/terminal.test.ts`，暴露输入、状态、提示、流、命令补全、单次审批和中断；中文编辑、历史、多行、按键提示、退出清理和非 TTY 纯文本。异步事件不覆盖草稿，Ctrl+C/Esc 和审批互斥，不把排队文本当同意。
- [x] 测试非交互拒批、控制符清理、信号/退出；主线在 PTY 实际操作、观察状态与输入。

### Task 3: 模型和图片

- [x] `src/model/port.ts` 增加 opt-in 流观察、图片和实际回答通道，`src/cli/composition-model.ts` 接 `createModelRuntimeFromSnapshot` 等；不更改默认 GUI 请求。给模型准确的工具入参、可用能力、中文答案约束。`/models` 发现、`/model` 固定或自动，下轮新快照。图片检查类型/大小和模型能力；显式输入才外发。
- [x] `test/model/linux*.test.ts` 本地协议覆盖切片、重试记账、图片内容、文本模型拒绝、缺凭据与取消；验收 provider 真增量而非伪造思考，最终仅接纳校验动作，`model/{port,runtime,discovery}` 回归。外部 Magpie 只在已有有效配置下实测。
- [x] `ConfigAuthority.snapshot(rev)` → 发现/固定 → pi-ai 的 OpenAI 兼容 `GET /models` 与 `POST /chat/completions`，保留 base URL 前缀、仅允许回环 HTTP；无模型目录时显式 pinned，不能直接换供应商。挂钩 SDK 的 stream 事件并去除终端控制字符；最终答复取验证后的 `done.reason`，只有 core 终态决定是否已验证。禁止展示私有隐藏推理、持久化原始 reasoning 或把不完整片段当指令。Linux keyring 后端要以跨进程/重启取回能力验收，不把 `persistent: true` 标志当实证。没有现成凭据只测无密钥错误和回环临时夹具。

### Task 4: Linux HostPort

- [x] `src/device/linux/host.ts` 独立实现或复用经核实的平台无关文件原语；`/bin/sh` 与结构化 argv 分流，真实退出/超时/取消、进程树回收、输出限额、环境净化、路径与符号链接围栏。启动必须校验授权的可执行身份；无未授权全局输入。不能把任意 shell 宣传为沙箱。
- [x] `test/device/linux-host.test.ts` 真进程、文件修改/歧义、逃逸、超时、缺图形通道。接入 1 后断言模型收到真实 stdout 和错误反馈。

## Phase 2：同一个 gate 上补齐 harness

### Task 5: 审批与计划

- [x] `src/cli/permissions.ts` 接配置、精确授权、规则管理、计划模式。交互显示操作对象/参数/风险、允许一次、拒绝、停止和允许的精确规则；管道不得自动批准。计划只读调查、显示/修订、显式确认或拒绝，确认不替代效果审批，过期版本不得执行。
- [x] `test/cli/permissions.test.ts` 覆盖三档、拒绝、过期、撤销、计划修订，以及子代理不继承更大权力；回归 `integration/plan-mode`、`app/authorization`。
- [x] `src/cli/composition.ts` 的旧 `exactCliAuthorizationGate` 固定 ask 且只转摘要，直接沿用会遮住 `composeRun` 的配置门。新路径按运行快照构造一次共享 gate，消费完整 `AuthorizationPrompt`，绑定 requester/step/风险/规范参数/版本；不沿用整轮授权或环境变量接受计划。计划确认需绑定当前 `configRev`、工作区和计划修订号，主动变更清空旧票据。将用户明确批准的规则及撤销结果持久化，重开验证生效。

### Task 6: 记忆与技能

- [x] `src/cli/knowledge.ts` 对接真实库、会话作用域和回合前后钩子；列出/明确保存/遗忘记忆，加载已发布技能、生成候选、展示证据、审查拒绝或确认后发布、支持回滚。候选不可默认入提示或自动发布。
- [x] `test/cli/knowledge.test.ts` 跨轮召回、隔离、遗忘、候选到发布前后读回；回归 `integration/{memory,skill-evolution}`。
- [x] `MemoryStore` 走 `expectedRev` 与确认态，不将压缩摘要自动转为记忆。Work 回合显式注入 `SkillSection`，只加载已发布且作用域匹配的版本；`proposeSkill → evaluateSkill` 使用真实对照证据，`CandidateReviewService.reviewCandidate` 绑定候选 id、rev、hash 和明确用户决定。拒绝、过时或无证据不得移动 `CURRENT`；不走只处理 Workflow 的旧 `review --approve`。测试重启后旧草稿仍不生效且不影响 GUI 候选读取。

### Task 7: MCP 与插件

- [x] `src/cli/plugins.ts` 接现有清单和传输，管理命令、工具披露、运行注入 `PluginToolPort`、共享批准与取消，结果不可信，停用或退出清理进程。
- [x] `test/cli/plugins.test.ts` 连接本地 stdio 服务，拒绝/停用时不得调用，允许后真实结果回模型；回归 `integration/{plugin-policy,mcp-transport}`。未知服务器严禁隐式自启动。
- [x] `PluginHost.beginRun/invokePlugin/endRun` 包围整个回合，模型只见已授权工具的 schema；`McpTransport` 分测 stdio 和 HTTPS，重启后需再启用，凭据只经 vault 的绑定引用解析。测试恶意工具输出不可批准下一次请求，失败、取消、撤权都释放传输。清单不是系统沙箱，执行前展示真实外部进程权限边界。

### Task 8: 日志、资产与调度

- [x] `src/cli/operations.ts` 用 `core/logs`、Trace 和既有资产接口实现按 run 查看、回放、证据、候选与活动；接 core scheduler 与桌面任务合同，列/加/取消及受控无人值守执行，避免并发重复触发。回放不执行历史动作。模板、编译、资产版本、导入导出复用现有入口。
- [x] `test/cli/operations.test.ts` 日志脱敏/路径、候选保护、调度幂等/取消与无人值守拒绝；回归日志、调度、候选与资产测试。
- [x] `/replay` 是只读日志/证据时间线，`/rerun` 另行选择 Trace 动作复演或发布的 Workflow 执行，仍走授权、断言、租约和版本校验；不支持的手势或丢失参数必须在动作前拒绝，不能把右键双击默认为单击。改进 Linux 录制→回放手势保真，验收真实拖动/滚轮和终态。重验无人值守资格（含嵌套 failureHandler），禁止重新探索替代发布流程。GUI 未共用触发认领文件，CLI 调度用独立命名空间与单实例认领，显式前台启动，不在登录时偷偷运行；显示原始 blocked 原因。

## Phase 3：图形与工作区同步推进

### Task 9: X11 视觉、目标与输入

- [x] 在 `src/device/linux` 和 `src/cli/composition-desktop.ts` 实现惰性 X11 后端、进程和 `.desktop` 意图解析、唯一匹配自动绑定/获批启动再发现，歧义列候选；截图回给模型、像素/OCR/模板定位、点击键盘拖动等、前后帧验证、解绑、会话取消与可支持的录制。走现有权限和租约；平台特有字段不得编造 Win32 值。
- [x] `test/device/linux-desktop.test.ts` 验证无显示、目标丢失、缩放/过期、Xvfb 自有窗口真实截帧与动作反馈；不以虚拟窗口代替真实游戏。游戏、Proton、独占全屏及 ACE 不承诺，失败保留信号。
- [x] `contracts/device.ts` 当前 `platform: 'windows'`，新增 Linux 判别分支或专用窄端口，保留 Windows 原校验；不可填假 `windowsBuild`、Maa 版本或 `post_message`。给 `TargetDiscoveryDeps` 注入 `windows/processes/shortcuts/windowDetails`，Linux 可执行路径大小写敏感，`.desktop` Exec 不经 shell。`DesktopCoordinator` 不提供 foreground 时默认放行，Linux 必须注入真实焦点与输入释放。仅前台明确授权目标可录制，排除自身注入和敏感输入；Wayland 不用整机按键记录替代。补 `test/app/target-resolver.test.ts`、`test/device/input-recorder.test.ts` 对应的 Linux 场景。

### Task 10: Wayland

- [x] `src/device/linux/portal.ts` 独立 portal 探测、授权截图与可用的受权输入路径，权限拒绝/超时/撤销回收；无可靠输入条件时明确受阻，禁止冒用 X11。输出能力诊断供 9 使用。
- [x] `test/device/linux-portal.test.ts` 模拟授权协议边界、无总线、拒绝或缺后端，真合成器验证另列；保留外部依赖和用户选源说明。

## Phase 4：可安装交付和证据

### Task 11: Linux 安装、更新与合规

- [x] 独立 `scripts/build/linux-cli.mjs` 等构建可搬运 Linux 包，按锁定运行时闭包带上 worker、系统依赖说明、许可证/第三方清单，排除 Electron、Windows 产物和秘密。用户前缀安装，手工指定已核验本地包升级与回退，不改线上目录、不自动下载运行代码。
- [x] `test/cli/linux-package.test.ts` 或独立打包烟测，在临时前缀和不同 cwd 启动、升级/回退、拒绝异常包；主线检查实际产物与安装后对话。
- [x] 产物按架构命名，独立 staging 只复制实际 CLI 运行闭包，含 `dist/src/cli/worker.js`、必要模板及可替换的 Linux 辅助程序。安装到用户前缀的版本目录，原子切换 `current`，用户 bin 建 `capyagent` 入口；保留旧版本和卸载途径。检查包路径穿越、可执行位、依赖许可证及动态替换说明。用户侧成本包括 Node、可选图形依赖、审批交互和供应商按量费用；交付时记录实际包大小及依赖条件，未获授权不运行线上升级。

### Task 12: 收口

- [x] 审查并合并各组代码，按组 `node --test dist/test/<组>/*.test.js`（选相应文件），最后 `npm run verify`（Biome、三套 typecheck、边界、故障、单元集成、报告与 DirectML）。若门禁失败分离原有打包/平台问题和新增问题，不削弱断言。
- [x] 在 Linux PTY 和独立临时数据根实际运行 `capyagent`、`capyagent -p '…'`、`/sessions`、`/resume`、工具修改与子任务，验证外部模型可用性；无配置则记录具体失败，另用本机 HTTP 协议夹具走真实生产路径并明确标记。记录命令、输出摘要、费用、局限，不记录敏感原文。
- [x] 更新下方核对表：每项完成/部分/受阻/桌面无此项、对应测试及未核实项。待用户决定仅限发布/签名、真实供应商账号、真实桌面选源与游戏环境授权。回退：停止 CLI、切回前一安装目录或卸载本入口，保留数据；不变更 Windows 包或服务。

## 执行核对

勾选表示已完成代码与本地检查，不代表真机或用户验收。测试名相对 `test/`，省略 `.test.ts`。以下证据来自 Linux x86_64、Node v24.22.1，工作区和数据根隔离；模型请求使用本机 OpenAI 兼容协议夹具。

|任务|状态|已验证的行为与证据|未覆盖或限制|
|---|---|---|---|
|1 入口、会话与子代理|完成|`integration/linux-chat`、`worker-{budget,leases}`：父子读写与汇合、历史压缩、逐次记账、另一进程续聊、强杀恢复，拒绝错工作区、损坏轨迹和未对账效果。|恢复不重发结果未知的外部操作。|
|2 中文终端|完成|`cli/terminal`、安装版 PTY：无参进入、流式状态、中文输入、Tab、历史、38→90 列、Ctrl+C 退出，单轮与管道不隐式批准。|未覆盖所有终端模拟器。|
|3 模型、配置、图片|部分（本地通过）|`model/{linux-model,discovery,runtime}`、`app/credential-vault`：兼容端点流式与非流式、自动选择与固定模型、图片能力与单请求容量、凭据隔离和持久化。未配置时返回 `MODEL_AUTH_FAILED`，未发送请求。|未接真实 Magpie 或其他供应商，未验证原生钥匙串跨重启。|
|4 文件、命令与进程|完成|`device/linux-host`、`app/worker-broker`：路径围栏、非零退出、超时、取消、后台子进程继承或重定向输出时的同组回收。|允许执行 shell 不等于提供系统沙箱。|
|5 审批和计划|完成|`cli/permissions`、`integration/plan-mode`：三档权限、精确规则、撤销、过期和版本变更；确认计划不等于批准操作。|连续拒写后不再索取第三次授权，目标文件不存在。|
|6 记忆和技能|完成|`cli/knowledge`、`integration/{memory,skill-evolution}`：显式保存与遗忘、作用域隔离、配对证据、人工审查、发布和回退。|测试使用隔离数据与受控任务，不代表生产任务收益。|
|7 MCP 和插件|完成|`cli/plugins`、`integration/{mcp-transport,plugin-policy}`：本地 stdio 进程、HTTPS 凭据范围、禁用、拒绝、取消和回收。|未连接外部生产服务。|
|8 日志、资产和调度|完成|`cli/operations`、`compiler`、`workflow`、`scheduler`：回放与复演分离、画面进展、嵌套手势预检、非成功退出码、版本复核及重复触发保护。|实际录制见 9；CLI 调度显式前台运行。|
|9 X11|部分|`device/linux-desktop`：匹配目标与可信启动项、Xvfb 自有窗口真实像素和输入反馈；失焦、缩放、过期或身份变化拒发。手势保真另有测试。|Xvfb 没有物理指针，拒绝录制；真实录制及途中撤权、OCR 实机、游戏、Proton、独占全屏和 ACE 未验。|
|10 Wayland|部分|`device/linux-portal`、`cli/linux-portal-command`：D-Bus 协议夹具覆盖授权、截图、指针映射、超时和撤权；无图形会话不冒认 X11。|无真实合成器、Portal 选源及 PipeWire 流实测；无通用自动绑窗或全局录制承诺。|
|11 安装和回退|完成|`scripts/check/linux-cli-package.test.mjs` 7/7；在源码树外安装启动、派工、升级、回退、损坏包拒绝、卸载保护用户数据。|仅本机构建的 x64 GNU 目录包；未发布、签名或改动 Windows 包。|
|12 集成与复核|完成|下列分组、全量检查、安装版 PTY 和反馈回归。|外部验收与本地结果分列，不将夹具当作真实服务。|

**桌面无此项：** 未找到跨平台自动同步或在线自动升级服务。跨系统只迁移非敏感资产，在目标机重设模型凭据、路径和权限；本地更新与回退见 11。

### 回归结果与复现命令

在 Bash 中先运行 `node_modules/.bin/tsc -p tsconfig.test.json --pretty false`（`tsc-t74.log`，退出 0），再运行下列四组命令。日志在本机 `.superpowers/sdd/linux-cli-plan/proof.ReQNpfMn/`，不随包分发。

```bash
# linux-t74.log：61 通过
xvfb-run -a node --test --test-concurrency=2 dist/test/device/{linux-*,input-recorder}.test.js dist/test/app/target-resolver.test.js dist/test/cli/linux-portal-command.test.js
# gui-t74.log：477 通过，1 跳过
node --test --test-concurrency=3 dist/test/cli/{knowledge,operations,composition,permissions,plugins}.test.js dist/test/compiler/*.test.js dist/test/workflow/*.test.js dist/test/renderer/*.test.js dist/test/main/*.test.js dist/test/integration/gui-resume.test.js
# runtime-t74.log：300 通过
node --test --test-concurrency=3 dist/test/model/*.test.js dist/test/loop/*.test.js dist/test/integration/{linux-chat,worker-budget,worker-leases,harness}.test.js dist/test/app/{worker-broker,worker-pool}.test.js
# session-t74.log：251 通过
node --test --test-concurrency=3 dist/test/cli/{cli,work-cli,settings-cli,run-resume,terminal,template-cli,recognition-wiring}.test.js dist/test/integration/{work-session,work-checkpoint-resume,work-tools,plan-mode,plugin-policy,mcp-transport,memory,skill-evolution,production-paths,resources}.test.js dist/test/app/{authorization,config-authority,config-cli,credential-vault,candidate-validation}.test.js dist/test/{store,scheduler,skill}/*.test.js
```

- `npm run verify` 退出 0（`verify-t74.log`）：Biome 457 文件、73 条警告；三套类型检查、导入边界 253 文件 0 违规、故障矩阵 43 行（G1 25/25、G2 11/11、75 个测试绑定）、报告及 DirectML 检查通过。主测试 1,447 通过、10 跳过、0 失败；脚本 11/11。与分组重叠，不累加。9 项依赖 Windows PowerShell 5.1；root 跳过的目录权限测试在隔离副本以 UID 65534 单跑通过（`permission-t74.log`）。

### Linux 目录包与安装实测

- `node scripts/build/linux-cli.mjs --compiled dist --output "$PROOF/bundle-t74"`（`PROOF` 指向上述本地证据目录；`bundle-t74.log`） → `capyagent-0.2.0-linux-x64-gnu-1b0d08b7cdd1`，18,661,348 字节、25 个第三方包。清单 SHA-256：`1b0d08b7cdd1853ae0d2cdfb711ea273de6f629f923cbe6828366d959e8675b9`。需匹配 Linux ABI、Node ≥22.19、/bin/sh 和 readlink -f；可选图形依赖、许可与替换方式见包内 `INSTALL.txt`、`THIRD_PARTY_NOTICES.txt`。校验和不是签名。回退前停止 CLI，按安装说明切回保留版本或卸载入口，保留用户数据。
- 指向新包和清单摘要后执行 `node --test scripts/check/linux-cli-package.test.mjs`，7/7。`node "$PROOF/smoke.mjs" "$CAPYAGENT_LINUX_BUNDLE" "$CAPYAGENT_LINUX_MANIFEST_SHA256"` 使用临时前缀、工作区和数据根，不使用真实密钥。
- 安装后 `capyagent -p '没有供应商配置'` 在未配置时明确拒绝。配置回环服务后，无参 `capyagent` 与 `capyagent -p --resume <会话> '继续报告'`，核对 `/sessions`、`/resume`、`/usage`。实测读取、批准写入、子代理读回与汇合，返回“比对相符 7482”；另一进程续聊返回“历史保留 7482”。会话 `chat-7c2d…` 的两轮 `chat-213e…`、`chat-e068…` 共 1,232 token，费用未知、已知小计 $0，不代表免费。整个夹具收到 10 次完成请求、3 次发现请求。见 `package-t74.log`、`pty-t74.log`、`terminal-confirm-t74.log`、`doctor-t74.log`。

`/doctor` 检测为无图形会话，未发起模型请求。Xvfb 测试独立于此会话。未执行 Windows GUI 构建、打包、线上安装或发布。

### 桌面与 Linux 反馈核对

|项|实现与验证|
|---|---|
|1 任务步数和耗时|两端共用的循环不按总步数或总耗时停止。`loop/loop` 预置历史用量和模拟时钟，中断后恢复至 1,003 步、610 秒并完成；仍保留取消、权限、无进展保护和单次操作超时。|
|2 用量和费用|同一测试已知费用小计 $3，另有一次未知费用，最终累计 210,095 token；`integration/linux-chat` 在 131,072 token 的模型窗口下三次调用累计 315,093 token，重启后读数一致。超出单次模型窗口的文本或图片在发送前拒绝，未报告容量或价格时不冒充已知。|
|3 简化连接|设置、CLI 和引导均不要求用户提供标识或启用本机 HTTP。`cli/settings-cli`、`integration/production-paths`、`store/settings-store` 拒绝已移除字段和选项。内部标识仍用于凭据隔离与旧记录关联；会话覆盖也必须匹配规范地址。|
|4 持久凭据|系统库优先，不可用时使用私有文件。安装后只在配置进程传临时凭据，检查唯一含密钥的文件为 0600，后续进程自动读取。`app/credential-vault`、`main/runtime-config` 覆盖同地址会话覆盖、不同地址隔离、旧文件凭据与识别设置互不干扰。|
|5 地址处理|`model/{discovery,runtime}`：粘贴 `http://127.0.0.1:3425/v1/models` 得到基址 `http://127.0.0.1:3425/v1`，自动请求 `GET /v1/models`；覆盖 localhost、IPv6、HTTPS、重复斜杠、非回环 HTTP 拒绝。回环直连不复用空闲连接，未为断连加入可能重复计费的 POST 重发。|
|6 自动发现|任务从对话输入；模型页显示当前选择、来源和上下文，保留手动固定。`renderer/{onboarding-wizard,settings-panel,context-display}` 及 Chromium + 本地 IPC 桥验证连接、发现、保存和重载（`renderer-t74.log`、`model-settings-t74.webp`，夹具报告 65,536 token）。端点不支持模型目录时可明确指定并验证模型，目录损坏不当作不支持。|
|7 窗口退出|`Object has been destroyed`：销毁后不能再读取 `WebContents.id` 或操作窗口。关联时保存发送方身份，销毁时解绑并释放凭据；晚到事件、异步继续和聚焦先核对 `isDestroyed()`，退出时先撤 IPC 再清理服务。`main/renderer-ipc` 覆盖已销毁对象、重建和重复释放；另测提交凭据中关窗。未做真实 Electron 进程退出验收。|
|8 残留复查|`rg -n -i` 按 1–7 分组并扩查 `src/`、`scripts/`、`README.md`、`docs/*.md`、`docs/ui/*.md` 与界面和 CLI 选项（`residue-t74.log`）。`residue-scope-t74.log` 和 `residue-tests-t74.log` 区分旧记录读取、旧参数拒绝、局部上下文容量和操作超时。保留 `BudgetExhausted` 等旧终态用于回放，不据此终止新任务；`docs/archive/` 和 `docs/ui/evidence/` 是历史设计和原始证据。|
