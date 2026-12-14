# G0–G2 审计：漏做的与仍是假的

对照 `docs/PRD.md` §3.1 与 `docs/TRD.md` §8.9 / §8.10，逐项核对代码与测试。日期 2026-12-09，基线提交 `ac41f44`。

> **2026-12-09 更新（Issue #26）**：本地资产库（`src/core/store/asset-store.ts`）、单文件包导入导出（`package-io.ts`）与 CLI 七个命令（`src/cli/index.ts`）已落地，F-08/F-09/F-10 有测试并登记进故障矩阵。`run` 命令的真实装配仍依赖 #25 组合根，其余结论不变。下文保留审计当时的原貌。
>
> **2026-12-13 补注**：`src/core/scheduler/`、`src/core/store/` 与定时任务链路均已存在并接线；修复/自进化链（`src/core/repair`、`src/core/evolve`、`accept:repair`）已删除。下文“不存在/无代码”的结论只代表审计当时，不代表当前状态。
>
> **2026-12-09 更新（Issue #27）**：GUI 默认走 `RealGuiService`（`--demo` 才用 `DemoGuiService`），`goal:submit` 驱动与 CLI 同一条 `runComposition`，事件经 `RunEventBroker` 编号/合批/重放；打包产物已含 MaaFramework.dll 与 pi-ai，`--smoke` 实测 Maa 5.14.2 / pi-ai 1.8.0（G0-6 由 blocked 改为 passed）。仍未闭环：识别引擎是显式 `none`（OCR/模板/元素断言不可用）；录制/复跑模式未接组合根；`run:correct`/`pause`/`resume`/`interruptStep` 返回「未接线」；Candidate 只有 `workflow.json`、没有记录存储，审查/编辑/拒绝不可用；调度器未接 GUI；运行中 `run:snapshot` 因 `RunReport` 只有结束态字段而无法满足契约；授权事件当前由 GUI 授权门先发、循环重复的那条按 `authId` 丢弃。

> **2026-12-10 更新（G1/G2 假能力清零）**：以下各项已由代码与真机证据闭环，不再是「未接线」或「恒 miss」。
>
> - **识别引擎**：`Recognizer` 实装为 Maa Tasker 的 `post_recognition`（OCR/模板/特征/颜色），组合根与 CLI 默认 `maa`；OCR 模型缺失、模板未注册时抛 `DEVICE_RECOGNITION_MODEL_MISSING` / `DEVICE_RECOGNITION_TEMPLATE_MISSING`，不再返回假 `hit:false`。真机：杀戮尖塔2 截图 OCR 23 候选、目标 OCR 断言 passed@0.95；同一截图裁模板匹配 1.0，颜色覆盖 98.4%。
> - **Loop 控制**：取消当前步骤（TRD §4.3 三类边界）、暂停（安全点写 checkpoint）/恢复、纠正（Verifying→CorrectionPending→Observing，禁止 Verifying→Acting）、录制/复跑（`mode: explore|record|replay`）、运行中快照（`RunProgress`）全部落地；GUI 四个通道与运行中 `run:snapshot` 已接真实服务。
> - **候选与发布**：`candidate.json` 原子落库 + 追加式审计链，审查/编辑（白名单 JSON-pointer、父链）/拒绝可用；发布门含 `runs≥3`、`passRate=100`、断言与非后置断言检查、dangerous 逐项确认、注入/内存读取 API 扫描；发布写审计徽标，回滚保留，包导出携带。
> - **调度器与帧协议**：`schedules.json` 持久化、创建/取消 IPC、到点触发现有运行路径；含 dangerous 的定时任务拒绝创建；单活跃冲突记 `blocked`。`lingyi-frame://sha256/<hash>` 供渲染层加载证据帧（越界/不存在/非 PNG 显式错误）。
> - **两处真缺陷**：`lingyi run` 原先只转发三个参数（真实 CLI 跑不起来），已改为全参数原样转发；停止竞态在 `core` 的 `raceAbort` 产生未处理拒绝，已修根因并加确定性回归。
>
> 验证：干净构建 `npm run verify` **592/592**；真机 CLI run 终态 `Done`（1 步、1 次真实模型调用、OCR 断言 passed）；`build:gui` 产物含 MaaFramework.dll、无 DirectML，`灵弈.exe --smoke` 退出码 0。
>
> **仍余（如实列出）**：`record` 模式消费 `--trace-in` 动作日志，不是被动捕获真人输入（缺设备输入钩子）；`replay` 对 `launchApp/shell/read*/writeFile/os*/clipboard*/fetchEvidence` 报 `TRACE_INSUFFICIENT`；GUI 窗口内点击暂停/编辑未做（由组件测试覆盖）；真实定时触发端到端、干净 Win10/11 安装卸载未做。
>
> **2026-12-10 后续（G4 收口）**：人工录制改为被动钩子（真实输入 → trace → compile → replay，`modelCalls=0`）；模板资产可创建（`lingyi template add|crop|list|remove`，数据根加载，真实画面 `template:passed@1.00`）；GUI 窗口选择器接线；GUI 运行缺省 `maa`；冷启动就绪门（整版换屏 ≥2 次 + 1.5s 收敛）让 pilot 冷启动单次 `Done`（21/21 PASS）；NSIS 安装包与 LGPL 记录（替换 replace→0 / corrupt→1 / restore→0）、SBOM、BUILD-INFO 落地；`check:ocr` 拦住缺模型的静默缩水包；`npm run package` 显式 `--publish never`。

## 结论先说

三个门都"关"了，但关门判据只覆盖了**当时写下的那部分**。按 PRD §3.1 的"首版必须交付"清单核对，有两项**完全没有代码**，一项**只有演示壳**：

| 缺口 | 性质 | 依据 |
|---|---|---|
| 本地资产库（版本、发布、回滚、stale） | **无代码** | PRD §3.1 必须交付；TRD LY-10 |
| CLI | **无代码** | PRD §3.1 必须交付；TRD LY-11 |
| 桌面 GUI | **只连演示数据** | PRD §3.1 必须交付；TRD LY-12 |

另有四项属于"尽量交付"或测试登记缺口。

## 一、完全没有实现的

### 1. 本地资产库（LY-10）

`src/core/store/` 不存在。全仓库搜 `AssetStore` 零命中。TRD 要求的"发布新版本后一键回滚、旧版本哈希不变、同版本冲突拒绝"没有任何实现。

连带影响：
- **F-09**（Skill 包结构非法 → `SKILL_PACKAGE_INVALID`）只有错误码，无实现
- **F-10**（同版本不同内容 → `SKILL_VERSION_CONFLICT`）同上
- 发布门（`publishBlockers`）没有落点
- 包信任策略（PRD §10.2）没有落点

### 2. CLI（LY-11）

`src/cli/` 不存在。TRD 要求"生成、验证、运行、导入导出 CLI 集成用例，G2/G3 以 CLI 子进程执行"。现在 `accept:compile` / `accept:repair` 是独立脚本，不是 CLI 子命令。

注：`src/cli/composition.*` 正在由 #25 建，但那是**组合根**（装配端口），不是 CLI 命令集。

### 3. 调度器（LY-13，属"尽量交付"）

`src/core/scheduler/` 不存在。`RUN_ALREADY_ACTIVE` 与单活跃运行只由 `RunController` 覆盖，没有"定时触发"这一侧。TRD 要求的"定时任务不启含 `dangerous` 的 Workflow"无落点。

### 4. 单文件包导入导出（LY-14，属"尽量交付"）

`CHECKS.json`、导入校验链、导出打包全部无实现。契约里有 `skillPackageSchema`，但没有读写它的代码。F-06/F-07/F-08 靠编译器的 `progressFields` 与帧存储部分覆盖，不是真正的包导入。

## 二、有实现但是假的

### GUI 只连演示数据（LY-12）

`src/main/main.ts` 用的是 `DemoGuiService`——**它是 `GuiService` 的唯一实现**。全部数据来自 `demo-fixtures.ts`（会话、候选、预算、运行事件都是写死的）。GUI 从不接触真实设备、真实模型、真实 Loop。

同一件事还有第二层：`electron-builder.yml` 明确排除了原生依赖。

```yaml
- "!node_modules/@maaxyz/**"
- "!node_modules/@earendil-works/**"
```

打包产物 `dist-gui/win-unpacked/resources/` 只有 `app.asar`，**没有 MaaFramework.dll，也没有 pi-ai**。所以即使把 GUI 接到真实服务，打包后的程序也做不了设备操作、调不了模型。

这直接对应 **G0-6**（"Electron 打包后原生依赖能加载"）：判据没达成，当时记为 blocked 并"推迟到 G1"，但 G1 交付的是**能启动的壳**，不是能干活的应用。G4 必须补。

## 三、有测试但没登记的

故障矩阵 43 行里有 5 行没绑定测试，其中 3 行其实**已有测试**：

| 行 | 情况 |
|---|---|
| F-35 相似度 >0.80 拦截 | `test/skill/repair.test.ts:325` 已有，矩阵未绑 |
| F-36 编辑预算 | `test/skill/repair.test.ts:290` 已有，矩阵未绑 |
| F-38 单活跃候选 | `test/skill/active-candidate.test.ts` 已有，矩阵未绑 |
| F-09 / F-10 | 确实没有实现（见第一节） |

`check:faults` 只校验"绑定了的测试是否存在"，不校验"每行是否都绑了"。所以这个缺口不会被 CI 拦住——**这是检查脚本本身的设计缺陷**。

## 四、测试口径与 TRD 不符的

| 需求 | TRD 要求 | 实际 |
|---|---|---|
| LY-03 人工录制 | `npm test` 覆盖"录制 → Trace 落盘 → 离线查看帧" | 只有 `scripts/golden/record.mjs` 这个脚本，无测试 |
| NFR-09 中文界面 | "字典键完整性测试（无缺失、无英文裸串）" | `zh-CN.ts` 272 行存在，**无完整性测试** |
| NFR-09 对比度 | "对比度令牌审计" | 无 |

## 五、逐门复核

### G0（选型验证）

| 项 | 记录 | 复核 |
|---|---|---|
| G0-0…G0-5、G0-7…G0-9 | passed | 与代码一致，G0 的实测证据可查 |
| **G0-6** | blocked，推迟 G1 | **仍未达成**。壳能启动，但打包产物不含原生依赖，也没有安装包 |

G0 的其余 9 项是真实的——真实游戏窗口、真实截图、真实点击、真实断言。

### G1（运行时）

记录：243 测试 / 9 项判据全过。现在 382 测试。

真实的：七步状态机、7 项护栏、预算四维、无进展检测、取消三边界、Trace/checkpoint/恢复、断言引擎、上下文六层。

不完整的：
- 没有组合根（#25 在建）→ **从"游戏没开"启动的完整 run 跑不起来**
- 没有 CLI
- 没有资产库
- GUI 只连演示数据

### G2（编译闭环）

记录：`accept:compile` 5/5，真实 Trace 编译后复跑 `Done` + `modelCalls: 0`。

真实的：编译等价、篡改检测、迁移只读、受控复跑——**这一门是扎实的**，我在真实游戏窗口上验过。

不完整的：
- 没有导入导出 → F-06…F-10 的"包"这一层缺失
- 没有资产库 → 编译出的 Candidate 无处发布

## 六、建议的处理顺序

1. **资产库 + CLI**（首版必须，当前为零）—— 两件事互相依赖：CLI 的命令要落资产库
2. **GUI 接真实服务**（首版必须，当前是演示）—— 取决于组合根
3. **Electron 打包纳入原生依赖**（G0-6/G4）—— 现在排除得很干净，等于发布了一个空壳
4. **故障矩阵检查脚本加"每行必须绑定"**（防止再漏）
5. NFR-09 字典与对比度测试
6. 调度器与导入导出（"尽量交付"）

---

## 七、2026-12-09 复核：按 PRD §3.1 / TRD 逐项重判

上一节是 #26/#27 合并前的审计。本节是合并 `feat/27-gui-real`（`6653d6b`）、
`feat/30-stable-frame`（`0e4b032`）与后置帧接入（`bd0ad83`）之后，自己跑出来的状态。
每条都给了可核对的落点，不带"已基本完成"这类话。

### G0：10/10 passed，且证据不再依赖本机密钥

`--smoke` 过去只在设了 `LINGYI_API_KEY` 时才 `loadOpenAICompletions()`——没密钥就跳过，
"pi-ai 能加载"这条证据是有条件的。现已改为无条件加载，`modelConfigured` 单独表示密钥。
实测（不设密钥）：`Maa 5.14.2 · pi-ai 1.8.0 · modelConfigured=false`，exit 0。
另外单独验证 `loadOpenAICompletions()` 不需要密钥即可 resolve。

### G1：仍是"能跑，但认不出东西"

| 项 | 2026-12-09 状态 | 落点（2026-12-10 复核） |
|---|---|---|
| OCR / 模板 / 元素 / 颜色断言 | **恒为 miss** | `src/cli/composition.ts:265` `NoRecognition` 按 kind 全返回 `hit:false`；组合根硬编码 `recognizer: 'none'`（`real-service.ts:515`） |
| 录制 / 复跑 | **未接线** | 2026-12-09：`real-service.ts:652` 非 `explore` 直接抛，组合根只装配 `mode: 'explore'`。2026-12-10 现状：GUI `beginExploreRun` 仍只接受 `explore`（`real-service.ts:834`）；CLI `lingyi record` 已用被动输入钩子（`docs/RECORDING.md`） |
| 纠正 / 暂停 / 恢复 | **未接线** | 2026-12-09：`real-service.ts:909/920/924` 显式抛「未接线」。2026-12-10 现状：`correctRun`（`real-service.ts:1140`）、`pauseRun`（`:1165`）、`resumeRun`（`:1174`）已接活动运行控制器 |
| 中断步骤 | **未接线** | 2026-12-09：`RunController.cancelStepRequested` 没有被 `runLoop` 消费。2026-12-10 现状：`interruptStep`（`real-service.ts:1157`）调用 `controller.cancelStep({ immediate: true })`，循环在安全点消费 |
| 运行中 `run:snapshot` | **不可能诚实实现** | `RunReport` 只有结束态字段（terminal/envFingerprint/traceRef） |
| 调度器 | **未接 GUI** | `listSchedules()` 返回 `[]`；没有创建/存储入口 |
| 授权事件顺序 | **顺序反了** | 循环在拿到授权决定之后才发 `authorization.required`，GUI 授权门重复的那条按 `authId` 丢弃 |
| 后置帧 | **本次已补** | `loop.ts` 改走 `screenshotStable`，`VerifyResult.frameStability` 透出判定 |

2026-12-10 复核补充：窗口选择器已接线——`src/renderer/App.tsx:407` 调用 `lingyi:capability:listWindows`，服务端实现在 `real-service.ts:1388`。

**为什么"识别恒 miss"是最严重的一条**：PRD §3.1 的验收写的是"能自己看画面找牌/找按钮"。
现在的真实链路只有模型看图 + 像素断言。也就是说，模板、OCR、元素这三类断言写进技能里都只会失败，
而失败会被当成"目标没达成"——用户看到的是一个什么都认不出来的 agent，而不是一个报错说"识别没装"的 agent。

### G2：编译闭环是扎实的，缺的是"发布之后"

| 项 | 状态 | 落点 |
|---|---|---|
| 编译等价 / 篡改检测 / 迁移只读 / 受控复跑 | **真的** | `accept:compile` 5/5 |
| 资产库、版本、回滚、stale | **已有** | `src/core/store/asset-store.ts`（#26） |
| 单文件包导入导出 + F-06/F-08/F-09 | **已有** | `src/core/store/package-io.ts`（#26） |
| Candidate 记录存储 | **缺** | 资产库只有 `workflow.json`，没有 `candidate.json`；`candidate:get/publish` 无真实数据源，`edit/reject` 未接线 |
| 帧协议 `lingyi-frame://` | **缺** | 候选证据帧无法在界面加载 |
| 发布审计徽标 | **缺** | 徽标没有落到审计记录 |

### 已修的一条真问题（不是补丁）

`stopRun` 的幂等判定原先在生成新回执之后才查缓存：运行还活着时连续两次 stop 会换时间戳。
已改为先查 `stopReceipts` 再查 `active.stopReceipt`，最后才生成新回执。间歇性失败的测试是它的探针。

### 仍未验证

- 打包后的 GUI 没有做过端到端交互走查，只跑了 `--smoke`。
- 干净 Win10/11 上的安装/卸载、G4 合规产物（`resources/maa/`、LICENSES、SBOM、
  LGPL-COMPLIANCE、BUILD-INFO）都没做。
- 真机只验了 Slay the Spire 2 一个游戏。它的菜单背景持续动画，
  `screenshotStable` 实测 `stable=false` / `observedChange=true` / 8 次截图 / 1292ms——
  **任何硬性要求 `stable===true` 的调用方在这个游戏上都会超时**，只有 `observedChange` 可用。
