# 灵弈（LingYi）技术设计文档（TRD）v1.12

> **历史设计文档（2026-12-13）**：0.1 已删除 `src/core/repair`、`src/core/evolve` 与 Skill 自进化链；文中 `npm run accept:repair`、Canary、strength、Skill 注册表等条目是历史设计，不再可执行。当前行为以 README 与代码为准。

状态：修订稿（基于 PRD v3.0；参考游戏与参考任务仍未选定）
日期：2026-12-11
维护：MausBot（Chief of Staff）；分章作者与章节归属见 §1.5。

> v1.10 修订：把通用执行层（§5.13）从设计落为实现口径——错误码、护栏顺序、副作用下限、前台授权与执行器围栏。
> v1.11 修订（Issue #46）：补编辑原语与搜索（`applyPatch`/`deletePath`/`movePath`/`makeDir`/`searchFiles`）、`readFile` 行范围、`toolResult` 结果通道（artifact + 尾部保留 + 读取缓存）与 `DEVICE_PATCH_FAILED`。契约与错误码以 §3 为准；与 PRD 冲突时按 §1.2 处理。
> v1.12 修订（Issue #45，PRD v3.0 / G5）：登记通用 Work 契约——`RunMode` 增加 `work`、`RunRequest` 的窗口与档案字段条件化、无帧观察、会话历史层进 `DecisionPackage` 与模型 `messages`、§8 的 G5 验收映射。设备层真实识别已在同一版本号内收口（§6.7）。
> v1.12 修订（Issue #79，审计 #58 P2-1）：`ToolArtifactRef` 增加可选 `readPath`（绝对路径），仅在 artifact 位于本次 `allowedRoots` 内时提供，模型用 `readFile(readPath)` 回读完整结果；围栏与工具集不变（§5.13）。

## 1. 文档定位与依据

### 1.1 目的

本 TRD 把 PRD v3.0 的产品要求转成可执行的技术设计：模块边界、跨模块契约、运行与设备机制、界面技术方案、测试与发布门、交付顺序。它回答“怎么建、怎么验”，不重复“为什么建”。

### 1.2 依据与优先级

| 文档 | 地位 | 用法 |
|---|---|---|
| `docs/PRD.md` v3.0 | 唯一产品依据 | 范围、行为、阈值、阶段门以它为准；本 TRD 逐条引用 `PRD §x`、`LY-xx`、`NFR-xx` |
| 本 TRD | 技术设计依据 | 模块划分、契约字段、接口签名、测试与交付结构以它为准 |
| `docs/trd/00-CONTRACT.md` | 写作期共享锚点 | 只用于分章写作时的命名与边界统一；与 §3 冲突时以 §3 为准 |
| `docs/REQUIREMENTS.md` v1.0 | 历史稿 | 已归档，不再作为依据 |
| `docs/ARCH.md` v0.1 | 历史稿 | 已归档，不再作为依据 |

冲突处理：

- 产品范围、验收阈值、阶段门条件以 PRD 为准；实现结构以本 TRD 为准。
- TRD 新增的必填字段若改变资产合法性、运行行为或验收结果，必须在 §10.6 决策登记中标为“需修订 PRD”或“内部字段”；未完成登记的字段不得进入冻结契约。
- 两者冲突必须在冻结前解决并记录，不得静默偏离。PRD 附录 A 是契约下限，不自动授权 TRD 新增必填字段。

### 1.3 范围

首版范围与 PRD §3.1 一致：

- Windows 10 1903+ / 11 x64，窗口化或无边框的 UI 型游戏。
- 一个参考游戏、一条参考日常任务、一条只读回归任务。
- 探索、录制、复跑、工作属于 Run；编译、修复、进化属于离线 Job；Smoke 使用独立请求契约。七种入口不得共用含混的 `RunMode`。
- 桌面 GUI 与 CLI；本地资产库；本地调度；导入导出。

不在本 TRD 设计范围（PRD §3.2、§16）：Android、社区索引、多账号、组合编排、完整拖拽式可视化编辑器、云端服务、账号托管与交易计费。接口不得为这些后置项设死，但首版不实现、不预留半成品抽象。

也不在本 TRD：法律意见、商业决策、视觉稿、具体游戏档案的坐标与阈值。这些分别由法务、产品、设计与 G0 实测提供。

### 1.4 读者与读法

| 读者 | 建议读法 |
|---|---|
| 实现工程师 | §2 架构 → §3 契约 → 自己负责的章 → §8 验收 |
| 测试与发布 | §3 契约 → §8 → 各章的验收映射与待决 |
| 设计与产品 | §1、§7、§10；细节按需查 §4–§6 |
| 评审 | §1、§2、§3、§10，再看各章待决 |

每章可独立阅读；跨章数据形状以 §3 为唯一索引，行为语义以对应章节为准。

### 1.5 章节结构

| 章 | 内容 | 主要依据 |
|---|---|---|
| 1 | 定位、依据、约定 | — |
| 2 | 系统架构、模块边界、依赖规则、进程模型 | PRD §5 |
| 3 | 核心契约、错误码、版本与迁移 | PRD 附录 A、§5 |
| 4 | Agent 运行时：状态机、取消、护栏、ModelPort、上下文 | PRD §5.1、§9 |
| 5 | Workflow IR、Trace、编译、Candidate、Skill | PRD §6、§7、§9.3–9.4 |
| 6 | 设备层：DevicePort、探测链、Maa 集成、LGPL 技术边界 | PRD §8、§14 |
| 7 | GUI 技术设计：进程、IPC、卡片、状态管理 | PRD §11.1 |
| 8 | 测试、验收、CI、打包、合规、发布门 | PRD §12.2、§13、§14、附录 B |
| 9 | 存储、配置、日志、报告、保留与清理 | PRD §5、§10.3、NFR-04/06 |
| 10 | 交付计划、依赖顺序、风险、跨章待决汇总 | PRD §12.2、§15 |

### 1.6 约定

- “必须”表示发布门或契约硬约束；“应”表示默认做法，偏离需在待决中记录；“可”表示实现选择。
- 类型签名表达契约字段与约束，不是实现代码；函数体、伪代码与具体库调用不在本 TRD。
- 数字只有两个来源：PRD 原文，或本章明确标注“估算/待实测”。标注值在对应阶段门实测后回填。
- 错误码全大写、族前缀加下划线；`detail` 全小写 snake_case；凡参与迁移、降级、终止或重试分支的 detail 必须在 §3.14 完整登记并进入类型联合，未登记者只作诊断展示。
- 文件路径相对仓库根；运行期数据路径相对用户数据目录（§9.1）。
- 每章末尾的“验收映射”把 LY/NFR 编号落到契约字段、测试钩子或验收脚本；“待决”写影响、建议默认值、拍板人。

### 1.7 版本与变更

- 本 TRD 版本：v1.12，2026-12-11，基于 PRD v3.0。
- v1.1 修订：契约唯一来源与旧包入口、GameProfile 版本引用、副作用 intent 先持久化、Candidate 判别联合、证据引用保护、独立进程设备宿主、唯一门禁表与 Pilot 证据绑定。
- v1.2 修订：GUI 设备宿主固定 Electron `utilityProcess`，CLI 使用等价子进程协议；截图方式逐个探测且禁止多方式按位或自动选择；完整性级别进入环境指纹与探测门；首版只做 `bundled_binary`，`user_installed_runtime` 后置；Canary 明确为探索性对比、不作发布门。
- v1.3 修订：区分 `input_not_accepted` 与可恢复的 `input_requires_elevation`；`preferredMode` 只作多方式可用时的 tie-breaker；utilityProcess 增加无依赖 bootstrap 错误守卫、ready 超时与 pending 请求崩溃归类；带判别键的契约统一使用 `z.discriminatedUnion`，错误码以品牌常量引用并由 lint/CI 禁止裸字符串比较。
- v1.4 修订：EnvFingerprint 增加显示器句柄解析状态与拓扑签名；截图失败区分 `wgc_handle_unresolved` 与 `content_protected`，内容保护只降级到 PrintWindow；模型适配层增加 portable schema 编译与 `portableSchema` 能力门；GC 固定已提交引用根、单调时钟 grace、sweep 二次校验与 pendingSideEffect rootset。
- v1.5 修订：ProbeCacheKey/Record 与 EnvFingerprint 增加 `piVersion`，Maa/PI 任一版本变化强制重探；Observing 增加截图内容有效性持续断言；新增 `DEVICE_HOST_START_FAILED` 与 `DEVICE_HOST_ZOMBIE`；已发送未确认的宿主资产写入以临时根钉住 GC。
- v1.6 修订：`MODEL_CAPABILITY_UNSUPPORTED` 增加 `structured_output_unsupported` detail；bootstrap 守卫成功加载后拆除且 fatal 路径先发 typed error 再退出；状态迁移表补齐 Paused/AwaitingAuthorization/CorrectionPending/PendingSideEffectConfirmation 与 `RUN_TRANSITION_INVALID`；GC 增加 writer 共享锁、GC 独占锁与 rootset 双保险。
- v1.7 修订：新增自研压降策略。XState 只作状态执行底座候选，Stately Agent alpha 与 git-cas 不直接依赖；Casbin 只承载可表达的护栏策略判定；Maa Pipeline 只作 Workflow 节点语义参考。30% 为待实测目标，不作已达成结论。
- v1.8 修订：设备多实例只参考生命周期，不扩首版范围；reforge-ai 因 GPL-3.0 与成熟度不直接依赖；openai-zod-to-json-schema 只作 portable schema 候选；legroom-ai 未核实为可依赖 Node 分支，headroom 只参考内容分治；stdio-supervisor 协议不匹配 utilityProcess，只参考退避与稳定性窗口。45%–50% 自研比例不作已达成结论。
- v1.9 修订：Serenity/JS 与 ts-fsm 只参考 Question/Ensure/Wait 与等待轮询语义，不直接依赖；MFW-ChainFlow 因 AGPL 只参考调度语义；Maa Pipeline 作为复跑物理格式列为待产品拍板，未决定前不改 Workflow 契约。30%–35% 不作已达成结论。
- v1.10 修订：通用执行层落地。新增 `DEVICE_PATH_ESCAPE` / `DEVICE_COMMAND_REFUSED` 错误码与 detail；护栏在白名单之后、坐标之前插入 `path_fence` 与 `command_policy` 两项检查，host 动作不依赖已绑定窗口；`shell`/`writeFile` 副作用下限为 `dangerous`，`launchApp`/`osClick`/`osKey` 逐次授权；执行器负责 `realpath` 级围栏、超时与输出截断、前台授权回调。
- v1.11 修订：设备层新增 `screenshotStable`（Issue #30）。判定为「先看到与参考帧不同的画面，再连续两帧相同」；超时返回最后一帧并标 `stable=false`，探测后帧改走该方法，不再依赖调用方的定时重截补偿。
- v1.12 修订（设备识别，2026-12-09）：设备层接入真实识别（`Tasker.post_recognition` 两段式）。新增 `DEVICE_RECOGNITION_FAILED` / `DEVICE_RECOGNITION_TEMPLATE_MISSING` / `DEVICE_RECOGNITION_MODEL_MISSING` 及 detail；模板与 OCR 模型缺失显式失败，禁止以 `hit:false` 冒充 miss。模型获取、模板放置与真实验证见 `docs/RECOGNITION.md`。
- v1.12 修订（Issue #45 / G5 通用 Work，2026-12-11）：`RunMode` 增加 `work`；`RunRequest` 的 `gameProfileRef`/`windowBindingId`/`goalAssertions` 在 work 下缺省，`RunReport`/`Trace` 同步条件化并升 `schemaVersion=2`（§3.9A、§3.15）；观察层允许 `frame:null`，组合根只在窗口模式调用 `ensureBoundWindow`。新增 `DecisionPackage.history`（会话历史层）、`DecisionInput.mode` 与 `workspace.ready` 事件；`port.act` 的消息布局固定为静态 system → 历史 → 当前 user，超预算先摘要后裁剪（§4.8–§4.10）。§8.10 补齐 LY-24–26 与 G5 的验收映射。工作区路径仍只经 §5.13 的允许根与路径围栏，不新增第二套。
- 变更规则：任何契约字段变化必须提升对应 `schemaVersion` 并补迁移或拒绝策略（§3.15）；只改行为不改字段的，更新对应章节与验收映射。
- PRD 升版时，本 TRD 必须逐条核对受影响的 LY/NFR，不得只改引用编号。
- 历史版本随仓库标签保存；本文件不保留旧版正文。

### 1.8 文档之外

以下内容不在本 TRD，交付前单独产出：

- 视觉稿与设计令牌清单（UI设计师，`docs/ui/`）。
- 参考游戏档案：窗口标识、探测点、危险元素、锚点与阈值（G0 实测）。
- 法务对 LGPL 路径与最终许可证的书面意见（G4 前）。
- 发布说明、用户文档与贡献指南（测试发布工程师）。

### 1.9 验收映射

| 检查 | 判据 |
|---|---|
| 文档完整性 | 第 1–10 章齐全；每章有验收映射与待决；无占位符与未完成段落 |
| 需求覆盖 | LY-01 至 LY-26、NFR-01 至 NFR-09 在 §8.10 全部有映射，逐项可查 |
| 契约一致性 | §3 登记的每个类型在 §4–§8 有使用点；无同形重复定义；错误码全部登记 |
| 未决透明 | 每条待决有影响、建议默认值、拍板人；阻塞 G0/G1 的列在 §10.6 |
| 依据可追溯 | 每个非显然设计选择标注 PRD 章节或 LY/NFR 编号 |

### 1.10 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | TRD 评审与冻结时点 | G0 启动前能否锁定契约 | G0 启动前冻结 §2–§3，其余章节随阶段更新 | 产品（MausBot） |
| 2 | PRD 是否吸收 §3 新增字段（`backoff`、`GameProfile.probeTargets`、`authId` 等） | 两份文档长期一致性 | 冻结前逐项登记；改变合法性或验收者先修订 PRD，内部字段在 TRD 标明 | 产品 |
| 3 | 开源仓库是否提供英文版文档 | 贡献者范围与维护成本 | 首版中文；接口与错误码英文，正文暂不翻译 | 产品 |

## 2. 系统架构与模块划分

### 2.1 架构原则

1. **契约先行**：所有跨模块数据先有 Zod schema，再有实现；`contracts` 是唯一类型来源（PRD §5）。
2. **端口与适配器**：运行时只依赖 `DevicePort`、`ModelPort`、`AssetStore` 接口；MaaFramework 与模型供应商细节留在适配层（PRD §5、§8.3）。
3. **单一应用服务层**：GUI 与 CLI 共用 `app/*`，不各自实现业务逻辑（PRD §5）。
4. **资产不可变**：文件按内容寻址，已发布版本不覆盖；发布状态与当前版本指针在元数据里（PRD §5、LY-10）。
5. **确定性优先**：复跑不调模型；同一 Trace 重复编译结果等价；压缩与选择算法可复算（PRD §5.1、LY-05、LY-07）。
6. **后台优先**：设备输入按消息级方式优先，前台方式必须用户明确同意（PRD §8.2）。
7. **失败安全**：危险或不可逆输入发送结果未知时，先阻断再确认，不猜、不重试（PRD §5.1、LY-15）。
8. **依赖克制**：不引入第二套设备库、通用 Agent 框架或通用工作流引擎（PRD §14）。

### 2.2 进程与部署形态

```text
┌──────────────────────── Electron 应用 ────────────────────────┐
│ Renderer（sandbox，React）                                      │
│   ↕ preload 白名单 API（Zod 校验）                              │
│ Main（Node）                                                    │
│   ipc/router → app/* → core/* → device/* / model/* / store/*    │
│   EventSink → 事件批次 → Renderer；日志与运行报告               │
└─────────────────────────────────────────────────────────────────┘
        │ 可选（G0 拍板）                    │ 进程内复用
┌───────▼──────────────┐          ┌─────────▼─────────┐
│ 设备宿主进程（可选）   │          │ CLI（Node 进程）   │
│  MaaFramework 绑定     │          │ app/* + core/*     │
└───────────────────────┘          └───────────────────┘
```

- **Electron 主进程**承载全部业务逻辑、运行控制、资产与密钥；渲染进程只做界面（§7.1）。
- **设备宿主**：GUI 固定使用 Electron `utilityProcess` 承载 Maa 原生组件；CLI 使用等价子进程协议。主进程内原生绑定不进入首版。运行时只看到 `DevicePort`。
- **CLI** 以进程内方式复用 `app/*` 与 `core/*`；不启动 Electron，不复制业务逻辑（LY-11）。
- **单实例**：桌面应用使用单实例锁；第二次启动聚焦已有窗口，避免双份调度器与运行锁冲突。
- **无服务端**：除用户配置的模型端点外不访问网络；不上传 Trace、截图或资产（PRD §10.3）。

### 2.3 模块图

```text
                         ┌──────────────┐
                         │  contracts   │  Zod schema + 类型 + 错误码
                         └──────┬───────┘
        ┌───────────────┬───────┼────────┬───────────────┐
        ▼               ▼       ▼        ▼               ▼
   ┌─────────┐    ┌─────────┐ ┌──────┐ ┌────────┐  ┌──────────┐
   │  app/*  │───▶│ core/*  │ │model │ │ device │  │  store   │
   │ 服务层  │    │ 运行时  │ │ 适配 │ │ 适配   │  │ 资产库   │
   └────┬────┘    └────┬────┘ └──────┘ └────────┘  └──────────┘
        │              │
        ▼              ▼
   ┌─────────┐    ┌──────────────┐
   │ main/cli│    │ scheduler/*  │
   └─────────┘    └──────────────┘
```

`core/*` 内部按职责分包：`loop`（状态机与 RunController）、`runtime`（Workflow 执行、断言引擎、账本）、`compiler`、`repair`、`evolve`、`context`、`guard`、`store`（资产库实现）、`scheduler`。

### 2.4 模块职责与边界

| 模块 | 职责 | 明确不做 | 主要依据 |
|---|---|---|---|
| `contracts` | 全部跨模块 schema、类型、错误码、`schemaVersion` | 不含业务逻辑、不读文件、不调模型 | PRD §5、附录 A |
| `core/loop` | RunController、七步状态机、取消/纠正、checkpoint | 不做断言求值、不发设备输入 | §4 |
| `core/runtime` | Workflow 解释执行、AssertionEngine、状态账本、无进展检测 | 不做模型决策、不编译 | §4.5、§5 |
| `core/compiler` | Trace → Candidate、等价判定、拒绝码 | 不发布、不运行 | §5.6 |
| `core/repair` | 诊断包 → 修复 Candidate | 不直接驱动设备 | §4.5、LY-08 |
| `core/evolve` | Skill 进化提案、编辑预算、Canary 隔离 | 不自动发布 | §5.10 |
| `core/context` | 分层决策包（含会话历史）、压缩、证据取回 | 不改 Trace、不删证据 | §4.9 |
| `core/guard` | 五项护栏校验 | 不发送输入 | §4.4 |
| `core/store` | 资产读写、版本指针、原子提交、回滚、GC | 不做业务判定 | §9 |
| `core/scheduler` | 本地定时、错过策略、运行锁、历史 | 不运行未发布或含 `dangerous` 的 Workflow | §11.2、LY-13 |
| `device/*` | `DevicePort` 实现、窗口绑定、截图、输入、探测、Mock | 不依赖 `core/*`，不做运行仲裁 | §6 |
| `model/*` | `ModelPort` 实现、OpenAI 兼容适配、FakeModel | 不出现厂商名/模型名于业务层，不绕过护栏 | §4.8 |
| `app/*` | 会话、运行、候选、能力、调度、活动等服务编排 | 不含设备与模型细节 | §5、§7 |
| `main` | Electron 生命周期、IPC 路由、窗口、密钥存储 | 不写业务规则 | §7.1 |
| `renderer` | 界面、对话流、卡片、状态管理 | 不接触设备、模型、文件、密钥 | §7 |
| `cli` | 命令解析与输出，进程内调用 `app/*` | 不复制业务逻辑 | LY-11 |

### 2.5 依赖规则

允许的导入方向（`A → B` 表示 A 可导入 B）：

| 模块 | 允许导入 | 禁止导入 |
|---|---|---|
| `contracts` | `zod` | 其余全部 |
| `shared/*` | `contracts`、Node 内置 | `core/*`、`device/*`、`app/*`、`electron`、`react` |
| `core/*` | `contracts`、`shared`、Node 内置 | `electron`、`react`、具体设备/模型实现 |
| `device/*` | `contracts`、`shared`、Maa 绑定 | `core/*`、`app/*`、`electron` |
| `model/*` | `contracts`、Pi 适配依赖 | `core/*`、`device/*`、`electron` |
| `core/store` | `contracts`、Node 内置 | `electron`（路径由 app 注入） |
| `app/*` | `core/*`、`contracts` | `electron`、`react` |
| `main` | `app/*`、`core/*`、`device/*`、`model/*`、`electron` | `renderer` |
| `renderer` | `contracts` 的类型（type-only）、React、shadcn | `core/*`、`device/*`、`model/*`、`store/*`、Node 内置 |
| `cli` | `app/*`、`core/*`、`contracts`，以及 composition root 注入的端口实现 | `electron`、`renderer`；业务命令模块不得直接导入具体设备/模型实现 |

GUI 与 CLI 各有一个 composition root：只负责构造 `DevicePort`、`ModelPort`、`AssetStore`、`EventSink`、`AssertionEngine` 并注入 `app/*`。`app/*` 只依赖 contracts 中的端口接口；端口接口、事件与存储接口只在 `contracts` 定义。

强制方式：Biome 的导入边界规则 + CI 检查；跨层导入直接失败（§8.6）。

### 2.5A 自研压降策略（目标 30%，须实测）

- 契约层不动：§3 Zod schema、错误码、RunEvent、PendingSideEffect、AuthorizationRecord 与确定性复跑语义不由第三方库定义；第三方结果必须映射回既有契约。
- 状态机：XState 可作为 §4.2 迁移表执行底座候选，checkpoint 仍以 RunCheckpoint 为业务真相；不得把 alpha/beta 快照格式直接冻结为资产格式。Stately Agent 当前 alpha，不直接依赖，只参考“机器拥有控制流、模型只选合法事件”的语义。采用前须以稳定版或锁定版完成恢复、非法迁移与事件重放 spike。
- 护栏：Casbin 可承载工具白名单、危险授权与窗口状态等可表达策略判定；effectiveSideEffect、预算与一次性 AuthorizationRecord 仍由 TRD 自研。Casbin deny 映射回既有错误码，策略不可用时 fail-closed。
- CAS/GC：git-cas 只参考 vault/rootset 机制，不直接依赖；其采用度与维护集中度未达到首版底座门槛。TRD 保留共享写锁、rootset、grace 与 sweep 二次校验，待成熟 Node CAS 候选通过崩溃恢复与并发 GC spike 后再评估替换。
- Workflow：Maa Pipeline 只参考 next 有序匹配、onErrorNext、maxTimes/exceededNext 与动作映射，不进入契约层，不由 Maa 运行 Workflow；progressFields、goalAssertions、ledgerWrites、三层校验与 executableHash 仍自研。
- 压降计量：以实际删除的自研代码、测试与维护面计量，不以“参考了设计”计入 30%；未通过 spike 的候选不计入削减。
- 设备层：MXU/MFAAvalonia 与 Maa Tasker 只参考实例生命周期、任务队列和节点遍历语义；首版仍单实例、单参考游戏/任务，不因参考实现扩到多账号或多实例。窗口绑定、运行锁与副作用阻断仍自研。
- ModelPort：reforge-ai 不直接依赖（许可证与成熟度未过门）；输出修复只允许确定性、无语义改写的本地修复，修复结果仍经 Zod 与护栏。openai-zod-to-json-schema 只作 portable schema 候选，须验证与锁定 Zod 版本、strict 子集和多端点降级一致。
- 上下文：legroom-ai 未核实为可直接依赖的 Node 分支，不写入依赖；headroom 只参考按内容类型分治与可逆取回。约束/目标永不压缩、帧去重、证据引用与 ContextReport 仍自研；不得把截图或 Trace 发送到外部压缩代理。
- 宿主监督：stdio-supervisor/covey 只参考 capped backoff、stability window 与 crash-loop guard；其 stdio 行协议不替代 utilityProcess MessagePort。bootstrap 守卫、僵尸化判定、pending 请求终结与错误码仍自研。
- 断言：Serenity/JS 只参考 Question/Ensure/Check/Wait 语义，不直接依赖其测试运行时；Assertion 判别联合、短路语义、ledgerField 写入与 ledgerDiff 合并仍自研。ts-fsm 只参考等待-轮询-超时，不替代断言引擎。
- 调度：MFW-ChainFlow 只参考 once/daily/weekly/monthly、queue/force 与启停语义，不复制 AGPL 实现；运行锁、错过策略、pendingSideEffect 阻断仍自研。
- Workflow 复跑格式：Maa Pipeline 作为物理执行格式尚待产品拍板。未拍板前，TRD IR 仍为复跑真相，Maa 只作节点语义参考；若拍板采用，必须先修订 PRD，明确编译契约格式与物理执行格式、progressFields/goalAssertions 包裹、护栏与 pendingSideEffect 如何在 Maa Tasker 外保持。

### 2.6 一次运行的数据流

```text
用户目标 / 调度触发
  → app: 创建会话与 RunRequest（模式、预算、Workflow 引用；窗口绑定，work 为工作区）
  → core/loop: 运行锁 → Probing（能力探测/缓存；work 为工作区预检）
  → 循环：Observing → Deciding → Guarding → Acting → Verifying → 记录 → 终止检查
  → Trace 追加写入；事件经 EventSink 到 GUI/CLI/日志
  → 运行报告（RunReport）原子落盘
  → 失败时：诊断包 → 离线修复 → Candidate
  → 编译/修复/进化产出 Candidate → 用户审查 → 发布新版本
  → 复跑：Workflow 决策，模型调用 0
```

关键约束：

- 运行锁按游戏窗口绑定；work 按工作区根加锁，不申请窗口锁。调度与手动启动互斥（PRD §5.1）。
- 每次决策前重新观察；不假设上一帧仍有效（PRD §5.1）。
- Trace 是证据，日志是运维记录；两者分离，均不含密钥（§9.5、NFR-06）。
- 模型只能通过 `ModelPort` 产出结构化 Action；不得获得 Shell、任意文件或任意网络访问（PRD §5）。

### 2.7 目录布局（重建后）

```text
package.json              Node >=22.19，type: module
tsconfig.json             strict + NodeNext
biome.json                格式与导入边界
.nvmrc                    CI 与本地统一的 Node 版本
src/
  contracts/
    common.ts             RelPoint、Region、FrameRef、EvidenceRef、SideEffectLevel、TerminalState
    workflow.ts           Workflow、WorkflowStep、WorkflowAction、Assertion、BackoffPolicy
    game.ts               GameProfile、ProbeTarget、DangerousElement
    trace.ts              Trace、TraceStep、RecordedAction、ModelCallRecord
    device.ts             DevicePort、Frame、InputDispatchResult、ProbeCacheKey/Record、EnvFingerprint
    skill.ts              SkillManifest、SkillPackage、SkillRegistry、RelevanceDecision
    candidate.ts          WorkflowCandidate、SkillCandidate、CanaryResult、CompileReport
    run.ts                RunRequest、RunEvent、RunCheckpoint、PendingSideEffect、Budget、RunReport
    model.ts              ModelProfile、ModelPort、AgentAction、DecisionPackage
    ipc.ts                IpcRequest/Result、RunEventBatch、通道载荷
    reports.ts            AcceptanceReport、PilotReport
    errors.ts             错误码联合与 detail 映射
  core/
    loop/ runtime/ compiler/ repair/ evolve/ context/ guard/ store/ scheduler/
    loop/host-guard.ts    通用执行层的路径围栏与命令约束预检（只读词法检查）
  device/
    windows/              WindowsDevice、Win32 只读查询、HostPort 实现（host-actions.ts）
    maa/                  MaaFramework 独立进程客户端与宿主入口
    probe/                探测链、缓存、窗口状态适配
    mock/                 MockDevice 与故障注入
  model/
    openai-compatible/    适配器（Pi）
    fake/                 FakeModel 与脚本
  app/
    session/ run/ candidate/ capability/ schedule/ activity/ settings/
  main/
    index.ts ipc/ security/ secrets/ window/
  renderer/
    app/ pages/ components/ cards/ stores/ i18n/
  cli/
scripts/                  accept-compile / accept-repair / accept-pilot / compliance
test/
  contract/ unit/ integration/ fixtures/ golden/
compliance/               native-components.json、overrides.json
resources/maa/            首版 bundled_binary 构建包含 Maa 二进制；user_installed_runtime 后置
```

### 2.8 横切机制

- **标识**：`runId`、`traceId`、`candidateId`、`sessionId` 用 `crypto.randomUUID()`；`stepId` 由编译器确定性生成（§5.1）；Trace 内序号单调递增。
- **时钟**：业务代码不直接读系统时间；注入 `Clock` 接口，测试用假时钟；事件与 Trace 使用 ISO 8601 UTC。
- **取消**：统一 `AbortSignal` + 设备层取消纪元；取消后不再发起新输入（NFR-03，§6.7）。
- **错误**：模块间只传错误码与 `detail`；禁止字符串字面量做控制流（§3.12）。带判别键的契约统一使用 `z.discriminatedUnion`；错误码以品牌常量引用，lint/CI 拒绝裸字符串比较。
- **配置**：非敏感配置 JSON，密钥进操作系统凭据存储；优先级与字段见 §9.4。
- **原子写**：所有资产、checkpoint、报告经临时文件 + 同卷重命名提交（NFR-04，§9.3）。
- **日志**：JSONL，含 `runId`、`stepId`、`errorCode`、`durationMs`；密钥与提示词不落日志（NFR-06）。
- **测试替身**：`MockDevice`、`FakeModel`、`FakeProbeVerifier`、假时钟；核心逻辑在无真机、无模型、无网络下可测（NFR-02）。

### 2.9 安全边界

- 渲染进程：`contextIsolation`、`sandbox`、无 Node 全局、无任意 IPC；只通过 preload 白名单（§7.1）。
- 密钥：只存在主进程与操作系统凭据存储；不进入渲染进程、Trace、日志、资产与事件（LY-16）。
- 模型工具：只有 PRD §9.2 白名单与证据取回；无 Shell、无任意文件、无任意网络（PRD §5）。
- 导入包：不执行脚本、不自动授予危险权限；校验和只证明完整性，不证明作者可信（PRD §10.2）。
- 截图外发：探索/修复会把截图发送到用户配置的模型端点，界面必须明确提示（PRD §10.3，§7.6）。

### 2.10 已登记的只读查询例外

PRD §14 禁止引入第二套设备库。设备层需要读取 Z-order、置顶、图层样式、不透明度、前台窗口与光标位置，用于探测副作用判据（§6.4、PRD §5.1）。若 Maa 绑定不暴露这些查询：

- TRD 不得自行批准例外。G0 先证明 MaaFramework/绑定层是否暴露所需只读查询；不暴露时，必须先修订 PRD，写明允许的 API、依赖、权限与验收，未修订前 G0 不通过。
- 获批后也只允许只读查询：不注入进程、不读内存、不截图、不发送输入，不得扩展为通用窗口操作库。

### 2.11 验收映射

| 需求 | 架构落点 | 验收 |
|---|---|---|
| PRD §5 架构约束 | §2.4–§2.5 模块与依赖规则 | CI 导入边界检查；评审核对 |
| LY-11 CLI | CLI 复用 `app/*`，不复制逻辑 | CLI 集成用例；同一服务层覆盖率 |
| LY-16 密钥保护 | §2.9、§9.4 | 日志/Trace/资产扫描；渲染进程无密钥测试 |
| NFR-01 strict 与版本固定 | `tsconfig`、`.nvmrc`、锁文件 | `npm run typecheck` + CI |
| NFR-02 无真机可测 | 端口与测试替身 | 无设备/模型/网络环境全绿 |
| NFR-04 原子写入 | §2.8、§9.3 | 崩溃注入测试 |
| NFR-06 日志字段 | §2.8、§9.5 | 事件字段断言与脱敏扫描 |

### 2.12 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 设备宿主形态 | 崩溃隔离、延迟、打包与 LGPL 记录 | **G0 裁定（2026-12-08）**：G0 与 G1 前期采用主进程内原生绑定；utilityProcess 在 G1 首次 electron-builder 打包时引入，届时重跑 G0-6 与宿主崩溃隔离 | MausBot（已裁定） |
| 2 | 只读窗口状态适配器的实现与依赖 | 探测副作用判据能否落地 | 仅只读 Win32 查询；G0 验证可得性 | MausBot + 设备工程师，G0 |
| 3 | 调度器与手动运行是否共用一个进程内的锁服务 | 单实例、锁一致性 | 主进程内单例锁服务，CLI 通过文件锁互斥 | MausBot，G1 |
| 4 | `core/store` 是否允许直接读环境变量定位数据目录 | 可测试性与路径注入 | 禁止；由 `app` 注入根路径 | MausBot，G1 |

## 3. 核心契约

### 3.1 契约原则

1. **单一来源**：跨模块类型只在 `src/contracts/*` 定义；其他模块导入，不复制同形类型（PRD §5）。
2. **Zod 先行**：每个契约先有 Zod schema，再有 TypeScript 类型（`z.infer`）；所有边界（IPC、文件读取、模型输出、设备返回、包导入）先校验再使用。
3. **严格模式**：默认拒绝未知字段；不接受“多传字段忽略”的宽松解析。唯一例外是明确标注 `passthrough` 的第三方原始载荷（如模型原文），且不得进入业务分支。
4. **不可变**：已发布资产与 Trace 只追加、不覆盖；变更产生新版本或新 Candidate（PRD §5、LY-10）。
5. **版本显式**：每个持久化对象带整数 `schemaVersion`；字段变化必须升版本并给出迁移或拒绝策略（§3.15）。
6. **错误码封闭**：模块间只传 §3.14 登记的错误码；新增必须先登记，再使用。
7. **旧包入口独立**：导入与本地旧资产先经 legacy ingress schema 识别，再决定迁移审查或当前 schema 校验；严格模式不得把可迁移旧包误判为普通结构错误。

### 3.2 契约模块与归属

| 契约文件 | 关键类型 | 语义正文 | 主要消费者 |
|---|---|---|---|
| `common.ts` | `RelPoint`、`Region`、`FrameRef`、`EvidenceRef`、`SideEffectLevel`、`TerminalState`、`RunMode`、`JsonPatchOp`、`ContentHash` | §3.3 | 全部 |
| `workflow.ts` | `Workflow`、`Compatibility`、`WorkflowStep`、`WorkflowAction`、`BranchCase`、`Assertion`、`AssertionResult`、`ParamDefinition`、`BackoffPolicy` | §5.1–§5.4 | runtime、compiler、app、renderer |
| `game.ts` | `GameProfile`、`ProbeTarget`、`DangerousElement` | §3.5、§6.4 | device、runtime、app |
| `trace.ts` | `Trace`、`TraceStep`、`RecordedAction`、`ModelCallRecord`、`UserMark` | §5.5 | compiler、repair、context、GUI |
| `device.ts` | `DevicePort`、`DeviceCapabilities`、`WindowBinding`、`Frame`、`InputDispatchResult`、`WindowState`、`ProbeCacheKey`、`ProbeCacheRecord`、`InputProbeResult`、`EnvFingerprint` | §6.1–§6.7 | loop、app、diagnostics |
| `skill.ts` | `SkillManifest`、`SkillPackage`、`SkillSummary`、`SkillQuery`、`RelevanceDecision`、`SkillRegistry`、`PublishedRef`、`ImportResult`、`StrengthEvent` | §5.8–§5.10 | app、compiler、evolve |
| `candidate.ts` | `WorkflowCandidate`、`SkillCandidate`、`CanaryResult`、`AtomicEdit`、`CompileReport`、`ReviewBadge` | §5.6–§5.10 | app、GUI、compiler、repair、evolve |
| `run.ts` | `RunRequest`、`RunEvent`、`RunState`、`RunCheckpoint`、`PendingSideEffect`、`BudgetPolicy`、`BudgetSnapshot`、`CancelStepResult`、`Correction`、`RunReport` | §4.2–§4.7、§3.9 | loop、app、GUI、CLI、scheduler |
| `model.ts` | `ModelProfile`、`ModelPort`、`DecisionPackage`、`AgentAction`、`ActOutput`、`Usage` | §4.8–§4.9 | loop、context、model |
| `ipc.ts` | `IpcRequest`、`IpcResult`、`SequencedRunEvent`、`RunEventBatch`、各通道载荷 | §3.12、§7.2 | main、preload、renderer |
| `reports.ts` | `AcceptanceReport`、`PilotReport` | §3.13、§8.5 | scripts、CI |
| `errors.ts` | 品牌化错误码常量、`ErrorCode` 判别联合、`ErrorDetail` 映射、`LingyiError` | §3.14 | 全部 |

§3 是跨模块类型的唯一定义处。§4–§9 只能引用 §3 类型并描述行为语义，不得重复声明同名类型；CI 须检查同名类型重复声明。

### 3.3 公共类型

```ts
type ContentHash = string;                    // sha256，小写十六进制

type RelPoint = { x: number; y: number };     // 0–1，相对客户区左上角
type Region = { x: number; y: number; width: number; height: number }; // 0–1，相对截图空间；禁止 w/h 别名

type FrameRef = {
  sha256: ContentHash;
  relPath: string;                            // 资产库相对路径
  width: number;
  height: number;
  space: 'screenshot';
  kind: 'full' | 'crop';
  region?: Region;
  capturedAt: string;
};

type EvidenceRef = {
  traceId?: string;
  stepId?: string;
  seq?: number;
  frameSha256?: ContentHash;
  feedbackId?: string;
};

type SideEffectLevel = 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
type TerminalState = 'Done' | 'Failed' | 'Aborted' | 'BudgetExhausted';
type RunMode = 'explore' | 'record' | 'rerun' | 'replay' | 'work';
type JsonPatchOp = { op: 'add' | 'remove' | 'replace'; path: string; value?: unknown };
```

约束：

- `RelPoint` 与 `Region` 只使用 0–1 归一化值；像素换算只发生在设备层（§6.5）。
- `FrameRef` 只引用资产库内的内容哈希；禁止绝对路径与 `..` 段（§7.1、§9.1）。
- `EvidenceRef` 至少包含一个定位字段；空引用在 Candidate 校验中拒绝。
- `replay` 是回放既有 Trace 的内部运行模式（CLI `--mode replay --trace-in`），不从桌面模式切换进入。
- `work` 是模型驱动的无窗口运行（PRD §3.3、LY-24）：不绑定窗口、不读取游戏档案、不截图；工具白名单为 §5.13 的通用执行层加 `done`，窗口与档案字段按 §3.9A 条件化。

### 3.4 Workflow 契约（补齐 PRD 附录 A）

`Workflow`、`Compatibility`、`WorkflowAction`、`BranchCase`、`Assertion`、`ParamDefinition` 的字段与约束以 §5.1–§5.3 为准。PRD 附录 A 的 `WorkflowStep` 补齐以下字段后成为 v1 契约：

```ts
type WorkflowStep = {
  stepId: string;                    // 全树唯一，编译器确定性生成
  name: string;
  action: WorkflowAction;
  preconditions: Assertion[];
  postconditions: Assertion[];
  ledgerWrites: string[];
  timeoutMs: number;
  maxRetries: number;
  backoff: BackoffPolicy;            // 新增：PRD 附录 A 缺省；默认 500 / ×2 / 8000（估算）
  sideEffect: SideEffectLevel;
  unattendedAllowed: boolean;
  onFailure: 'retry' | 'branch' | 'skip' | 'stop';
  failureHandler?: WorkflowStep[];   // 仅 onFailure='branch'；唯一的分支失败机制
};

type BackoffPolicy = { baseMs: number; factor: number; maxMs: number };
```

规则：

- `failureHandler` 是失败分支的唯一机制；不另设 `onFailureBranchCaseId` 字段。`branch` 步骤内部的跳转由 `BranchCase.caseId` 表达（§5.1）。
- `backoff` 默认值 500ms / ×2 / 8000ms 为估算，G1 校准后回填；字段本身不可省略。
- 容器步骤（`branch`、`repeat`）的 `sideEffect` 取子树最大等级；`ledgerWrites` 必须为空（§5.1）。
- 写入与发布时执行结构校验（Zod）与语义校验（§5.1、§5.4）；运行时执行护栏校验（§4.4）。三层任一失败不得静默降级。

### 3.5 GameProfile 契约（新增）

游戏档案是设备探测、危险元素判定与兼容性预检的输入。它属于本地资产，随版本发布，不可变。

```ts
type GameProfileRef = { id: string; version: string; contentHash: ContentHash };

type GameProfile = {
  schemaVersion: 1;
  id: string;
  version: string;
  contentHash: ContentHash;
  name: string;
  exeIdentity: { pathStem: string; version?: string };
  windowClass?: string;
  windowMode: ('windowed' | 'borderless')[];      // 至少一项
  referenceClientArea: { width: number; height: number };
  dpi: number;
  locale: string;                                  // 游戏语言 + OCR 语言
  screenshotSpace?: { width: number; height: number };
  probeTargets?: ProbeTarget[];                    // 缺失则只能走 unverified（§6.4）
  dangerousElements?: DangerousElement[];
  inputPreferences?: {
    allowForeground?: boolean;                     // 默认 false
    preferredMode?: 'post_message' | 'send_message_with_window_pos' | 'anchored_touch';
  };
  createdAt: string;
};

type DangerousElement = {
  elementId: string;
  description: string;
  region?: Region;
  category: 'payment' | 'delete' | 'trade' | 'account' | 'other';
};

type ProbeTarget = {
  description: string;
  point: RelPoint;
  expectChange: Assertion[];                       // 必须是状态变化断言
  dangerousElementCheck: Assertion[];
  recover: { strategy: 'auto' | 'restore_click'; restorePoint?: RelPoint; timeoutMs?: number };
};
```

规则：

- `probeTargets` 缺失、为空或 `expectChange` 只是静态元素存在性时，探测视为“无安全目标”，不得执行探测点击（§6.4、PRD §5.1）。
- `dangerousElements` 参与护栏的副作用升级；运行时按动作目标与清单计算最低等级，模型声明低于计算值时按计算值执行（§4.4）。
- 档案内容属于 G0 实测产物，本 TRD 只固定结构与校验，不填具体坐标。
- Workflow、Trace、RunRequest、RunReport、Candidate 证据统一引用 `GameProfileRef`；档案更新生成新版本，旧引用不得被当前档案静默替换。

### 3.6 Trace 契约

字段以 §5.5 为准，本章固定跨章不变量：

- `schemaVersion: 2`（v1 只读，见 §3.15）；`traceId` 创建后不变；`steps[].seq` 从 1 单调递增，不允许空洞。
- `FrameRef` 内容寻址；Trace 文件不内嵌图片；同一帧只存一份（§9.1）。
- `modelCalls` 在录制模式下为空数组；复跑 Trace 的 `source='replay'`，不参与编译（§5.6）。
- 窗口模式的 `env: EnvFingerprint` 字段由 §6.4 固定；恢复运行时不一致即触发重新探测（§4.6）。work Trace 无 `env` 与 `gameProfileRef`，改带 `workspace`，`steps[].beforeFrame` 缺省（§3.9A）。
- `TraceStep.hostAction` 与 `TraceStep.toolResult` 是 v1.12 新增：前者供通用执行审计（命令、路径、退出码、授权），后者供恢复与多轮历史派生（尾部摘要 + artifact，§5.13、§4.9）。
- Trace 只追加；任何后处理写新文件并引用原 Trace，不改原文件。

### 3.7 Skill 契约

`SkillManifest`、`SkillPackage`、`SkillRegistry` 的字段与语义以 §5.8 为准。本章固定：

- `permissions` 首版唯一取值 `'readOnlyText'`；包内脚本一律不执行（PRD §1.1、§10.2）。
- 版本身份 = 内容哈希；`<id>/<version>` 永不覆盖；同版本不同哈希返回 `SKILL_VERSION_CONFLICT`（§5.8）。
- `SkillRegistry.select` 返回的 `RelevanceDecision` 必须带可离线复算的审计字段：硬过滤结果、三个分项得分、总分、阈值、平局规则、最终选择（§5.9、LY-09）。
- `import` 只生成待审查记录，不自动发布；校验顺序为结构 → 校验和 → 权限 → 兼容性 → 依赖（§5.8、LY-14）。

### 3.8 Candidate 契约

`WorkflowCandidate`、`SkillCandidate`、`CanaryResult`、`AtomicEdit`、`ReviewBadge` 的字段以 §5.7、§5.10 为准。本章固定：

- 所有模型补丁只能进入 Candidate，不能直接发布或运行（PRD §1.2、LY-08、LY-17）。
- `origin` 四类：`compile`、`repair`、`evolution`、`migration`；`migration` 固定只读徽标，不可发布、运行或调度（§5.4）。
- `badges` 必须包含 `not_golden_validated` 时，审查卡必须展示“此候选未经 Golden 评测集验证”；Canary 证据不足且存在重叠时使用 `canary_insufficient_with_overlap`，不得降级为普通“证据不足”（§5.7、LY-18）。
- 发布生成新版本；拒绝写入拒绝历史，供进化相似度拦截使用（§5.10）。

### 3.9 Run 契约

状态机、事件与 checkpoint 的语义以 §4.2–§4.6 为准。本章固定以下跨模块形状：

```ts
type RunRequest = {
  schemaVersion: 1;
  sessionId: string;
  mode: RunMode;
  goal: { text: string; taskGoalType?: string };
  workflowRef?: { id: string; version: string; contentHash: ContentHash }; // rerun 必填
  gameProfileRef?: GameProfileRef;      // 窗口模式必填；work 缺省
  windowBindingId?: string;             // 窗口模式必填；work 缺省
  params: Record<string, string | number | boolean>;
  goalAssertions?: Assertion[];         // 窗口模式 ≥1；work 缺省
  authorizationRefs: string[];
  budget: BudgetPolicy;                 // explore/work 必填；rerun 可为默认策略
  modelProfileId?: string;              // explore/work 必填；离线 Job 使用各自请求契约
  foregroundConsent?: ForegroundConsent; // 唯一前台授权来源；缺失即不允许前台
};

type RunReport = {
  schemaVersion: 2;
  runId: string;
  sessionId: string;
  mode: RunMode;
  workflowRef?: { id: string; version: string; contentHash: ContentHash };
  gameProfileRef?: GameProfileRef;      // 窗口模式必填；work 缺省
  startedAt: string;
  endedAt?: string;
  terminal: TerminalState;
  terminalReason?: string;
  modelCalls: number;                   // rerun 必须为 0（LY-07）
  steps: { total: number; succeeded: number; failed: number; interrupted: number; skipped: number };
  budget: BudgetSnapshot;
  envFingerprint?: EnvFingerprint;      // 窗口模式必填；work 缺省，不写占位值
  workspace?: WorkspaceContext;         // work 必填；窗口模式缺省
  traceRef: { traceId: string; path: string };
  pendingSideEffects: PendingSideEffect[];
  errorCode?: ErrorCode;
};
```

- `RunEvent` 为 §4.2 事件表的判别联合；公共字段 `runId`、`stepId`、`state`、`timestamp`、`errorCode?`、`durationMs?` 必须存在。
- `authorization.required` 事件必须带 `authId`，与 GUI 的授权卡及 `auth:respond` 幂等提交关联（§7.2）。
- `RunCheckpoint`、`PendingSideEffect`、`BudgetPolicy`、`BudgetSnapshot`、`CancelStepResult`、`Correction` 以 §4.3、§4.6、§4.7 为准，不在此复制。
- `RunReport` 是运行结束后的唯一摘要；GUI 卡片、CLI 输出与调度历史都读它，不各自拼装。
- `taskGoalType` 在 explore/rerun 请求中必填；record/work 可缺省，work 缺省值为 `'work'`（与 Loop 的 `request.goal.taskGoalType ?? request.mode` 一致）。缺失时不在通用类型里猜。
- `modelProfileId` 在 explore 与 work 中必填；`record`/`replay` 不调用模型，不要求。`budget` 在 explore/work 必填（模型驱动的两种运行）。
- `GameProfile.inputPreferences.allowForeground` 只作默认提示，不构成授权。
- `RunReport.schemaVersion=2` 与 `Trace.schemaVersion=2` 的迁移规则见 §3.15；读取方同时接受 1（无 work 字段）与 2。
- `RunProgress`（运行中快照）与 `RunReport` 同形条件化：work 缺省 `gameProfileRef`/`envFingerprint`，带 `workspace`；`RunProgress.schemaVersion` 同为 2，GUI 读取兼容 1。

### 3.9A work 运行契约（G5）

work 与窗口模式共用同一 Loop、状态机、护栏、Trace 与授权；差异只在“没有窗口”这一层。下列字段按模式条件化，不为 work 复制第二套运行路径。

```ts
type WorkspaceContext = {
  /** 工作区根：绝对路径、已规范化，必须是 allowedRoots 之一。 */
  root: string;
  /** shell 与相对路径的起点；必须落在某个允许根内。 */
  cwd: string;
  /** 路径围栏的唯一来源；至少含 root。 */
  allowedRoots: string[];
};
```

规则：

1. **请求**：`mode='work'` 时 `gameProfileRef`、`windowBindingId`、`goalAssertions` 必须缺省（形状见 §3.9，本节不重复类型）；给出窗口字段按 `CONTRACT_PARAM_INVALID` 拒绝，不静默忽略。`modelProfileId` 与 `budget` 必填（与 explore 同一条校验）。`params` 与 `authorizationRefs` 仍必填，work 传 `{}` 与 `[]`。`workflowRef` 缺省。
2. **组合根**：`ensureBoundWindow` 只在窗口模式调用；work 跳过启动、绑定、设备探测与 `window.readiness`。`WorkspaceContext` 由组合根从运行的允许根构造：`root=allowRoots[0]`、`allowedRoots` 原样、`cwd` 缺省等于 `root`（`shell`/`launchApp` 的 `cwd` 仍受路径围栏约束）；首版不在请求里加工作区字段。`Probing` 在 work 下只做工作区预检：允许根存在且可写、`cwd` 落在根内、`HostPort` 已接线；任一不成立即 `Failed`（`ENVIRONMENT_UNSUPPORTED`，detail `workspace_unavailable`），不进入决策。预检通过发 `workspace.ready`（字段即 `WorkspaceContext`），不发 `probe.completed`。
3. **观察**：`ObservationLayer.frame` 已是 `FrameRef | null`；work 下为 `null`，`anchors`、`ocr`、`assertions` 为空数组，`observe.completed.frameRef` 缺省。观察不做截图、不加锁、不写帧。
4. **工具白名单**：work 可用动作 = §5.13 的十四个通用执行动作 + `done`；`tap`/`key`/`wait`/`queryState`/`screenshot`/`fetchEvidence` 在 work 下按未登记动作拒绝 `MODEL_TOOL_NOT_ALLOWED`/`unknown_tool`（`wait` 的定时语义由 `timeoutMs` 预算承担，不开放游戏等待）。
5. **护栏**：§4.4 第 4 项（坐标边界）与第 7 项（窗口状态）在 work 下跳过；第 1、2、3、5、6 项顺序与语义不变。`osClick`/`osKey` 仍按“作用于前台窗口”的通用动作处理，需要逐次授权。
6. **环境身份**：work 没有窗口环境指纹。`RunCheckpoint.envFingerprint` 仍是摘要字符串，work 取 `sha256(stableStringify(workspace))`；恢复时比较同一摘要，不一致即拒绝恢复（`WORKFLOW_CHECKPOINT_MISMATCH`），不做重探。`lingyi work --resume <runId>` 用同一条恢复门：先跑工作区预检（即 work 的“重新观察”），再校验摘要、版本、模式、账本与 Trace 连续性；恢复成功的第一条 Trace 步骤与 `run.started` 带 `resumedFrom`。
7. **终点**：work 无 `goalAssertions`，`done` 只结束运行并交回结论，不声称验证过画面（§4.5 的 work 例外）。成功判据由用户或上层会话判断，运行侧只保证 `RunReport` 与 Trace 完整。无进展检测在 work 下关闭（没有游戏账本可比较），由步数、时长与 token 预算兜底。
8. **Trace 与编译**：`Trace` 与 `TraceStep` 的字段修改登记在 §3.6 与 §5.5（`schemaVersion=2`；work 缺省 `gameProfileRef`/`env`/`beforeFrame`，改带 `workspace`，`goal.goalAssertions=[]`；`TraceStep` 增加 `hostAction`/`toolResult`）。work Trace 的 `source` 仍为 `exploration`；它不进编译器：没有帧与终点断言，编译返回 `TRACE_INSUFFICIENT`（detail `incomplete`），不生成 Candidate。
9. **会话**：同一 `sessionId` 的多轮由 `StoredSession.items` 的轮次边界与该轮 Trace 派生历史，见 §4.9；work 与窗口模式共用会话存储，切模式不清空（PRD §11.1）。

### 3.10 Device 契约

`DevicePort` 的方法、请求/响应类型、超时与错误码以 §6.1 为准。本章固定：

- `DevicePort` 只暴露截图、输入、窗口绑定、能力探测与取消；不暴露通用 Win32 操作。
- 输入结果三态 `sent` / `not_sent` / `unknown`；只有 `not_sent` 允许安全重试，`unknown` 按待确认副作用处理（§4.3、LY-15）。
- `EnvFingerprint` 与 `ProbeCacheKey` 的字段以 §6.4 为准；PID、窗口标题、`bindingId` 不进入缓存键。
- `probeTargets` 由 `GameProfile` 提供；设备层不内置游戏特定坐标（§3.5）。
- 只读窗口状态查询按 §2.10 登记为例外；实现不得扩展为通用窗口库。

### 3.11 Model 契约

`ModelProfile`、`ModelPort`、`DecisionPackage`、`AgentAction`、`ActOutput` 以 §4.8–§4.9 为准。本章固定：

- 只接 OpenAI 兼容 API；业务代码、事件、Trace、日志不出现厂商名、模型名与密钥（PRD §9.1、LY-16）。
- 结构化输出优先 `json_schema`，其次 `tool_call`；两者都不可用的档案不能进入探索（§4.8）。
- 解析失败只重试 1 次；重试计入 token 预算；仍失败终止为 `MODEL_PARSE_FAILED`（§4.8）。
- 模型原文只落 Trace，供审计与诊断；任何字段不得绕过护栏（§4.8）。
- work 与窗口模式共用同一 `ModelPort`，不新增端口方法：`DecisionInput.mode` 与 `DecisionPackage.history` 承载模式差异与多轮历史（§4.8、§4.9）。

### 3.12 IPC 契约

`IpcRequest`、`IpcResult`、`RunEventBatch` 与通道清单以 §7.2 为准。本章固定：

- 命名 `lingyi:<domain>:<verb>`；domain 限于 `session`、`goal`、`run`、`candidate`、`auth`、`capability`、`budget`、`schedule`、`activity`、`asset`、`settings`、`logs`。
- 请求与响应双向 Zod 校验；通道白名单在 preload 与主进程两层执行；清单外返回 `IPC_CHANNEL_UNKNOWN`。
- 事件只允许主进程 → 渲染进程；渲染进程不得通过事件回传命令。
- 错误只透传契约错误码与中文消息；堆栈、绝对路径、密钥、完整提示词不进入响应（NFR-06、LY-16）。

§7.2 的 24 个通道之外，§9 增加以下只读通道（首版）：

| 通道 | 请求 → 响应 | 用途 |
|---|---|---|
| `lingyi:asset:list` | `{ kind?: 'workflow' \| 'skill'; query?: string }` → `AssetSummary[]` | 次级入口的资产列表 |
| `lingyi:asset:get` | `{ assetId: string; version?: string }` → `AssetView` | 资产详情与版本 |
| `lingyi:asset:versions` | `{ assetId: string }` → `VersionSummary[]` | 版本与回滚入口 |
| `lingyi:settings:get` | `{}` → `SettingsView` | 非敏感设置（模型档案名称、预算默认值、语言） |
| `lingyi:logs:list` | `{ area?: LogArea }` → `LogFileSummary[]` | 只读日志/审计文件列表（Issue #42） |
| `lingyi:logs:read` | `{ fileId: string; maxLines?: number }` → `LogReadResponse` | 只读文件末尾行；围栏与上限见 `docs/LOGS.md` |

首版必须提供设置与调度写入口：GUI 与 CLI 共用同一应用服务，写操作经 schema 校验、权限确认与审计。密钥不经 IPC 返回明文；GUI/CLI 通过操作系统凭据接口写入或删除，配置只保存凭据引用。

实现状态（2026-12-11）：`lingyi:asset:list/get/versions` 与 `lingyi:settings:get/set` 已实现并注册（`src/contracts/ipc.ts`、`src/main/services/real-service.ts`、`src/core/store/settings-store.ts`）；设置写入为原子写 + `settings-audit.jsonl` 审计，密钥不进入设置文件。GUI 已按 §7.10A 放入资产/版本、设置与日志 Sheet（Issue #42）；日志新增只读 `lingyi:logs:list/read`（`src/core/logs/log-reader.ts`，围栏与上限见 `docs/LOGS.md`）。调度写入口 `lingyi:schedule:create` / `lingyi:schedule:cancel` 已实现。

### 3.13 报告契约

```ts
type AcceptanceReport = {
  schemaVersion: 1;
  gate: 'G0' | 'G1' | 'G2' | 'G3' | 'G4';
  commit: string;
  lockfileSha256: ContentHash;
  nodeVersion: string;
  os: string;
  startedAt: string;
  endedAt: string;
  cases: Array<{ id: string; name: string; status: 'pass' | 'fail' | 'skip'; detail?: string; evidence?: string }>;
  verdict: 'pass' | 'fail';
};
```

`PilotReport` 以 §8.5 的定义为准。两类报告都写入 `artifacts/accept/<gate>/report.json` 与 `artifacts/pilot/report.json`，由 CI 与发布门读取；报告本身纳入 `schemaVersion` 管理。

`verdict` 只能由用例结果计算：任一必填用例 `fail` 或 `skip` 时 verdict 必须为 `fail`；豁免必须单独记录批准人、原因与失效门，不能用 `skip` 代替。

### 3.14 错误码登记

**规则**

- 顶层码全大写、族前缀加下划线；模块间只传码，不传字符串字面量（§2.8）。
- `RunEvent`、`ErrorCode`、`RunCheckpoint` 等带判别键的契约使用 `z.discriminatedUnion`，并以穷尽性检查覆盖全部分支；普通 `z.union` 只用于无判别键的标量联合。
- `contracts/errors.ts` 导出品牌化错误码常量；控制流只能引用导入常量，CI lint 拒绝与裸字符串比较。`z.compile()` 不预先引入，G2 用真实 Trace 契约校验做基线对比后再决定。
- `detail` 全小写 snake_case；参与迁移、降级、终止或重试的 detail 必须完整登记并进入类型联合，未登记者只作诊断展示。
- 新码先登记、后使用；未登记的码在契约测试中失败。
- PRD 原文码保持原文，不改前缀。

**顶层码**

| 族 | 码 | 定义处 | 含义 |
|---|---|---|---|
| CONTRACT_ | `CONTRACT_VALIDATION_FAILED` | §3.16 | Zod 结构校验失败 |
| CONTRACT_ | `CONTRACT_SCHEMA_VERSION_UNSUPPORTED` | §3.15 | `schemaVersion` 高于当前支持 |
| CONTRACT_ | `CONTRACT_PARAM_INVALID` | §5.3 | 参数绑定或类型非法 |
| MODEL_ | `MODEL_TOOL_NOT_ALLOWED` | §4.4 | 动作不在工具白名单 |
| MODEL_ | `MODEL_ACTION_INVALID` | §4.4 | 动作结构或坐标非法 |
| MODEL_ | `MODEL_PARSE_FAILED` | §4.8 | 结构化输出解析重试后仍失败 |
| MODEL_ | `MODEL_TIMEOUT` | §4.8 | 模型调用超时 |
| MODEL_ | `MODEL_AUTH_FAILED` | §4.8 | 鉴权失败 |
| MODEL_ | `MODEL_REQUEST_FAILED` | §4.8 | 网络或非 2xx |
| MODEL_ | `MODEL_CAPABILITY_UNSUPPORTED` | §4.8 | 档案能力不满足（如图片被忽略） |
| DEVICE_ | `DEVICE_WINDOW_LOST` | §4.4、§6.1 | 目标窗口丢失 |
| DEVICE_ | `DEVICE_WINDOW_NOT_FOUND` | §6.1 | 未找到匹配窗口 |
| DEVICE_ | `DEVICE_BINDING_MISMATCH` | §6.1 | 绑定与实际窗口不一致 |
| DEVICE_ | `DEVICE_MAA_LOAD_FAILED` | §6.1 | Maa 绑定加载返回失败 |
| DEVICE_ | `DEVICE_HOST_START_FAILED` | §6.1 | 设备宿主启动或 bootstrap 失败 |
| DEVICE_ | `DEVICE_HOST_ZOMBIE` | §6.1 | 设备宿主未 ready 且无退出信号，判定僵尸化 |
| DEVICE_ | `DEVICE_VERSION_UNANCHORED` | §6.6 | 读不到完整 Maa 版本 |
| DEVICE_ | `DEVICE_CAPTURE_FAILED` | §6.1 | 截图失败（黑帧、解码、最小化、句柄未解析、内容保护） |
| DEVICE_ | `DEVICE_GEOMETRY_UNSUPPORTED` | §6.1 | 比例、DPI 或帧尺寸不兼容 |
| DEVICE_ | `DEVICE_INPUT_UNAVAILABLE` | §6.1 | 输入方式不可用 |
| DEVICE_ | `DEVICE_FOREGROUND_NOT_ALLOWED` | §6.1 | 未获前台授权 |
| DEVICE_ | `DEVICE_COORDINATE_OUT_OF_BOUNDS` | §6.1 | 坐标越界 |
| DEVICE_ | `DEVICE_TIMEOUT` | §6.1 | 设备方法超时 |
| DEVICE_ | `DEVICE_CANCELLED` | §6.1 | 取消后拒绝新发送 |
| DEVICE_ | `DEVICE_PROBE_FAILED` | §6.1 | 探测流程失败 |
| DEVICE_ | `DEVICE_RECOGNITION_FAILED` | §6.7 | 识别任务执行失败（detail：`job_failed`、`task_detail_missing`、`node_detail_missing`） |
| DEVICE_ | `DEVICE_RECOGNITION_TEMPLATE_MISSING` | §6.7 | 模板未注册或加载失败（detail：`template_not_registered`、`template_load_failed`） |
| DEVICE_ | `DEVICE_RECOGNITION_MODEL_MISSING` | §6.7 | OCR 模型缺失或加载失败（detail：`ocr_model_missing`、`ocr_model_load_failed`） |
| DEVICE_ | `DEVICE_PATH_ESCAPE` | §5.13 | 文件动作目标落在允许根外（detail：`out_of_root`） |
| DEVICE_ | `DEVICE_COMMAND_REFUSED` | §5.13 | Shell 命中拒绝模式，或可执行文件不在允许列表（detail：`destructive_pattern`、`executable_not_allowed`） |
| DEVICE_ | `DEVICE_PATCH_FAILED` | §5.13 | 补丁未找到、多处匹配或文件超限（detail：`patch_not_found`、`patch_ambiguous`、`patch_too_large`） |
| — | `ENVIRONMENT_UNSUPPORTED` | PRD §7.3 | 环境不支持（detail：`capture_unavailable`、`input_not_accepted`、`input_requires_elevation`、`window_mode_mismatch`、`workspace_unavailable`） |
| WORKFLOW_ | `WORKFLOW_ASSERTION_FAILED` | §4.2 | 后置或终点断言失败 |
| WORKFLOW_ | `WORKFLOW_CHECKPOINT_MISMATCH` | §4.6 | checkpoint 与当前资产不匹配 |
| — | `TRACE_INSUFFICIENT` | §5.6 | Trace 不足以生成可执行候选 |
| — | `CANDIDATE_INVALID` | PRD §6.4 | Candidate 不合法（detail：`progress_fields_missing`、`progress_config_invalid`） |
| SKILL_ | `SKILL_PACKAGE_INVALID` | §5.8 | 包结构、权限或资源非法 |
| SKILL_ | `SKILL_VERSION_CONFLICT` | §5.8 | 同版本不同内容 |
| RUN_ | `RUN_ALREADY_ACTIVE` | §4.3 | 同一窗口已有运行 |
| RUN_ | `RUN_RESUME_BLOCKED` | §4.3 | 待确认副作用未清除，拒绝恢复 |
| RUN_ | `RUN_TRANSITION_INVALID` | §4.2 | 状态迁移未在迁移表登记 |
| — | `AUTHORIZATION_REQUIRED` | PRD §10.1 | 危险动作缺授权（detail：`dangerous_step_unconfirmed`） |
| — | `BUDGET_EXCEEDED` | PRD §9.2 | 预算耗尽（detail：`step_budget_exceeded`、`model_budget_exceeded`、`duration_budget_exceeded`、`cost_budget_exceeded`） |
| STORE_ | `STORE_CHECKSUM_MISMATCH` | §4.6、§5.8 | 文件校验和不符 |
| STORE_ | `STORE_ATOMIC_WRITE_FAILED` | §9.3 | 临时文件或原子替换失败 |
| STORE_ | `STORE_VERSION_NOT_FOUND` | §9.2 | 请求的版本不存在 |
| SCHED_ | `SCHED_LOCK_CONFLICT` | §9.7 | 调度与运行锁冲突 |
| SCHED_ | `SCHED_MISSED_POLICY_REJECTED` | §9.7 | 错过任务策略拒绝执行 |
| LOG_ | `LOG_PATH_DENIED` | `docs/LOGS.md` | 日志路径越界或未登记 |
| LOG_ | `LOG_FILE_NOT_FOUND` | `docs/LOGS.md` | 登记日志文件不存在 |
| LOG_ | `LOG_FILE_TOO_LARGE` | `docs/LOGS.md` | 日志文件超过 1 MiB |
| IPC_ | `IPC_CHANNEL_UNKNOWN` | §7.2 | 通道不在白名单 |
| IPC_ | `IPC_PAYLOAD_INVALID` | §7.2 | 请求载荷校验失败 |
| IPC_ | `IPC_RESPONSE_INVALID` | §7.2 | 响应载荷校验失败 |
| IPC_ | `IPC_INTERNAL_ERROR` | §7.2 | 未分类内部错误 |

**detail 登记（节选，完整表在 `contracts/errors.ts`）**

| 顶层码 | detail | 含义 |
|---|---|---|
| `CANDIDATE_INVALID` | `progress_fields_missing` | `progressFields` 缺失、为空、含未知字段或与进展无交集 |
| `CANDIDATE_INVALID` | `progress_config_invalid` | `noProgressWindowSteps` 越界或配置非法 |
| `TRACE_INSUFFICIENT` | `incomplete` / `goal_not_verified` / `state_not_repeatable` / `action_unstructured` / `no_success_segment` / `ambiguous_segment` | Trace 不足以生成可执行候选的细分原因（§5.6） |
| `ENVIRONMENT_UNSUPPORTED` | `capture_unavailable` / `input_not_accepted` / `input_requires_elevation` / `window_mode_mismatch` / `workspace_unavailable` | 截图不可用 / 输入被拒 / 需提升宿主权限后重探 / 窗口模式不兼容 / 工作区根缺失、不可写或 `cwd` 越界 |
| `DEVICE_CAPTURE_FAILED` | `black_frame` / `decode_failed` / `minimized` / `wgc_handle_unresolved` / `content_protected` | 截图失败细分 |
| `DEVICE_GEOMETRY_UNSUPPORTED` | `aspect_mismatch` / `dpi_virtualized` / `frame_size_changed` | 几何不兼容细分 |
| `MODEL_ACTION_INVALID` | `coordinate_out_of_bounds` / `anchor_not_found` | 坐标或锚点非法 |
| `MODEL_TOOL_NOT_ALLOWED` | `unknown_tool` | 动作类型未登记 |
| `MODEL_CAPABILITY_UNSUPPORTED` | `structured_output_unsupported` | 端点不支持 portable strict schema |
| `DEVICE_HOST_START_FAILED` | `bootstrap_load_failed` | bootstrap 阶段原生加载失败 |
| `DEVICE_HOST_ZOMBIE` | `host_zombie_detected` / `host_ready_timeout` | 宿主无 ready 且无退出信号 / ready 等待超时 |
| `AUTHORIZATION_REQUIRED` | `dangerous_step_unconfirmed` | 危险步骤未逐项确认 |
| `DEVICE_PATH_ESCAPE` | `out_of_root` | 文件动作目标经 `realpath`（或词法规范化）后不在任何允许根内 |
| `DEVICE_COMMAND_REFUSED` | `destructive_pattern` / `executable_not_allowed` | Shell 命中拒绝模式 / 可执行文件不在允许列表 |
| `DEVICE_INPUT_UNAVAILABLE` | `focus_occupied` / `foreground_not_allowed` | 前台被占用 / 未获得前台授权 |
| `DEVICE_RECOGNITION_FAILED` | `job_failed` / `task_detail_missing` / `node_detail_missing` | 识别任务失败 / 任务无 node / node 无 RecoDetail |
| `DEVICE_RECOGNITION_TEMPLATE_MISSING` | `template_not_registered` / `template_load_failed` | 模板未注册 / 模板文件读取或注册失败 |
| `DEVICE_RECOGNITION_MODEL_MISSING` | `ocr_model_missing` / `ocr_model_load_failed` | OCR 模型文件不全 / OCR 模型加载失败 |

### 3.15 schemaVersion 与迁移

| 持久化对象 | 当前版本 | 迁移策略 |
|---|---:|---|
| Workflow | 1 | 旧版本有迁移器则迁移；`progressFields` 不合格只生成只读迁移审查卡（§5.4） |
| Trace | 2 | 只追加；v1 只读（无 `workspace`，`gameProfileRef`/`env` 必有）；v2 允许 work Trace 缺省窗口字段并带 `workspace`；不迁移、不改写 |
| SkillManifest / SkillPackage | 1 | 旧包重新导入并生成待审查记录，不自动发布（§5.8） |
| Candidate | 1 | 未发布候选可直接拒绝；已发布版本按资产迁移 |
| RunCheckpoint | 1 | 不匹配则拒绝恢复（`WORKFLOW_CHECKPOINT_MISMATCH`）；work 的 `envFingerprint` 是 `workspace` 的摘要（§3.9A） |
| ProbeCacheRecord | 1 | 版本不符即视为未命中，重新探测（§6.4） |
| EnvFingerprint | 1 | 不一致即触发重新探测（§4.6） |
| GameProfile | 1 | 旧档案只读；补齐 `probeTargets` 前不得探测 |
| RunReport | 2 | v2 允许 work 缺省 `gameProfileRef`/`envFingerprint` 并带 `workspace`；读取方同时接受 v1 与 v2，写出一律 v2 |
| AcceptanceReport / PilotReport | 1 | 只读；读取方按版本拒绝未知字段 |

规则：

- 读取：版本等于当前 → 正常；低于当前 → 有迁移器则迁移并写新版本，无迁移器则只读或拒绝；高于当前 → `CONTRACT_SCHEMA_VERSION_UNSUPPORTED`。
- 写入：永远写当前版本；不得写出低版本对象。
- 迁移必须幂等、可重跑、失败不破坏原文件（§9.3）。
- 迁移不静默补业务字段；`progressFields` 一类语义字段只能由用户确认（§5.4）。

**规范化与内容哈希**（供 `executableHash`、版本身份使用）：

- 键按字典序排序；UTF-8、无 BOM、`\n` 换行；省略 `undefined`，保留 `null`。
- 坐标保留 4 位小数；时长按 100ms 量化；阈值保留 2 位小数（估算，G2 校准）。
- 哈希排除评审元数据（`candidateId`、`createdAt`、`badges`），只覆盖可执行负载；具体排除清单由 §5.6 固定。

### 3.16 校验层次与拒绝规则

| 层 | 时机 | 内容 | 失败结果 |
|---|---|---|---|
| 结构 | 每次跨边界 | Zod：字段、类型、枚举、范围 | `CONTRACT_VALIDATION_FAILED` 或具体码 |
| 语义 | 发布前、导入时 | §5.1、§5.4、§5.8 的跨字段规则 | `CANDIDATE_INVALID` / `SKILL_PACKAGE_INVALID` |
| 运行时 | 每次输入前 | 护栏五项（§4.4） | 对应拒绝码，不发送输入 |

- 三层都不得“修正后继续”：结构失败不猜默认值，语义失败不自动补字段，护栏失败不降级发送。
- 未知字段默认拒绝；模型原文等第三方载荷可 `passthrough`，但只能落 Trace，不进入业务分支。
- 校验失败的原始载荷可写入诊断目录，供排查；不得写入已发布资产。

### 3.17 验收映射

| 需求 | 契约落点 | 验收 |
|---|---|---|
| LY-05 编译等价 | `executableHash`、规范化规则（§3.15） | `accept:compile` 两次编译哈希一致 |
| LY-10 版本与回滚 | 版本指针、不可变文件、`PublishedRef` | 发布后回滚测试；旧版本哈希不变 |
| LY-14 导入导出 | `SkillPackage`、`CHECKS.json`、迁移徽标 | 导入校验失败不写入；旧包只读审查 |
| LY-16 密钥保护 | 错误与日志字段、IPC 响应约束 | 日志/Trace/资产/IPC 扫描无密钥 |
| LY-22 无进展 | `progressFields`、`noProgressWindowSteps`、`progress_config_invalid` | 单字段/多字段注入；迁移不合格拒绝 |
| NFR-01 strict | Zod 类型推断、严格模式 | `typecheck` 与契约测试 |
| NFR-04 原子写 | §9.3 的提交协议 | 崩溃注入后旧版本可用 |
| NFR-05 版本与迁移 | §3.15 版本表 | 高版本拒绝、旧版迁移/只读用例 |

### 3.18 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | `backoff` 默认 500 / ×2 / 8000ms | 重试节奏与失败恢复 | 采用；G1 校准后回填 | 技能编译器 + Agent工程师 |
| 2 | 控制步骤（`branch`/`repeat`/`checkpoint`/`abort`）断言可为空，与 PRD §6 字面要求存在解释空间 | IR 结构校验 | 按 §5.1 矩阵：`click`/`key` 前后置必填，`assert`/`waitFor` 后置必填，控制步骤可空 | 产品（MausBot），补入 PRD 修订 |
| 3 | `progressFields` 数量上限 | 账本与审查卡呈现 | PRD 只要求非空；建议 ≤8（估算） | 产品 + MausBot |
| 4 | `taskGoalType` 固定枚举 | 相关性硬过滤与审计 | G0 选参考任务时确定；未声明按通用处理 | 产品，G0 前 |
| 5 | Skill 正文长度上限 | 上下文预算与进化清理 | 16 KB（估算，待校准） | 产品 + MausBot |
| 6 | 规范化精度（坐标 4 位、时长 100ms、阈值 2 位） | 编译等价判定 | 采用；G2 用 Golden Trace 校准 | 技能编译器 + MausBot |
| 7 | 设置写入与密钥录入的 IPC/CLI 设计 | 首次使用与 LY-11/LY-13 | GUI/CLI 共用写服务；密钥走操作系统凭据接口，配置只存引用 | MausBot + UI设计师，G4 前 |
| 8 | `GameProfile` 存放位置与版本策略 | 档案迁移与导入导出 | 作为本地资产存 `assets/profiles/<id>/<version>.json`，随版本不可变 | MausBot，G0 |

## 4. Agent 运行时

依据：`docs/PRD.md` v3.0（唯一需求来源，下称 PRD）与 `docs/trd/00-CONTRACT.md`（下称契约）。本章定义 Agent Loop 的状态、事件、接口与判定规则，不含实现。

### 4.1 职责与边界

**Loop 负责：** 一次运行的生命周期——Probing、七步循环、Trace 记录、checkpoint 与恢复、预算裁定、取消与纠正；把 `ModelPort`、`DevicePort`、`AssertionEngine`、`EventSink` 组装成可控状态机。

**Loop 不含业务智能。** 决策者由运行模式决定（PRD §5.1）：

| 模式 | 决策者 | 说明 |
|---|---|---|
| 探索 | 模型（经 `ModelPort`） | 每次决策是一次受限的结构化调用 |
| 复跑 | Workflow 配置（确定性运行时） | 正常路径零模型调用（LY-07） |
| 录制 | 人 | 人工操作经设备层，Loop 只记录并标注 |

Loop 只做三件事：校验决策是否合法（护栏）、按契约执行、用后置断言判定结果。它不选择"该点哪里"、不解释游戏语义、不生成补丁。

**Loop 之外的离线环节：**

- 编译（`Compiler`）：Trace → Workflow Candidate（PRD §7.2）；
- 修复：失败诊断 → 修复 Candidate（PRD §4.3）；
- 进化：Trace 与反馈 → Skill Candidate（PRD §9.4）。

三者只读取 Trace 与诊断，不驱动设备输入；Candidate 通过验证并经用户确认发布后，才在下一轮运行中生效（PRD §5.1 末段）。修复与进化不是 Loop 状态，运行中也不得直接修改已发布资产。

**依赖方向：** Loop → `ModelPort` / `DevicePort` / `AssertionEngine` / `EventSink`；帧与 Trace 经 `AssetStore` 追加写入。Loop 不直接调用 MaaFramework 或任何模型 SDK；业务代码不得出现厂商名与模型名（PRD §9.1、契约 §6）。

**不在本章范围：** 编译与断言求值实现、设备探测实现（设备章）、Skill 相关性选择（`SkillRegistry`，PRD §9.3）、调度与运行锁策略（应用服务层发起启动请求，Loop 只裁定能否开始）。

### 4.2 状态机

```text
Idle → Probing → Observing → Deciding → Guarding → Acting → Verifying
                   ↑                                      │
                   └──────── 记录 + 终止检查后继续 ────────┘
终止：Done / Failed / Aborted / BudgetExhausted
```

每轮固定七步，不可跳步（PRD §5.1）。第 6、7 步在 `Verifying` 的提交阶段（`Verifying.commit`）内先后完成；离开 `Verifying` 前必须提交记录并做终止检查——即使第 3 步护栏已拒绝，也要执行第 6、7 步。

**work 运行（G5）**：work 没有窗口与截图，七步骨架不变，但三处按 §3.9A 条件化：

- `Probing` 只做工作区预检（§3.9A 第 2 条），通过后发 `workspace.ready`，不做设备探测、不发 `probe.completed`。
- `Observing` 产出 `frame:null` 的观察层，锚点、OCR 与画面断言为空。
- `Verifying` 只按工具结果（退出码、补丁结果、账本变化）提交，不做后置截图与 `screenshotStable`。

| 轮内步骤 | 状态 | 内容 | 落盘/事件 |
|---|---|---|---|
| 1 观察 | `Observing` | 截图（work 为 `frame:null`），提取锚点、OCR 与断言结果，更新状态账本（PRD §5.1-1、§9.5） | 帧引用、断言结果、账本差异、`observe.completed` |
| 2 决策 | `Deciding` | 决策者输出结构化动作；自由文本不得直接驱动执行（PRD §5.1-2） | `decision.ready`（含来源与模型调用 ID） |
| 3 护栏 | `Guarding` | 五项校验（见 4.4）；任一不通过则拒绝本步、不发送输入（PRD §5.1-3） | `guard.passed` / `guard.rejected` |
| 4 执行 | `Acting` | 经设备层发送输入，单步有超时；取消到达后不再发送新输入（PRD §5.1-4、NFR-03） | `action.dispatched` |
| 5 验证 | `Verifying` | 等待并检查后置断言；通过才算本步成功，接口返回成功不算（PRD §5.1-5） | `verify.completed` |
| 6 记录 | `Verifying.commit` | 帧引用、动作、断言结果、耗时与预算消耗追加写入 Trace（PRD §5.1-6） | `traceSeq` 递增、`budget.updated` |
| 7 终止检查 | `Verifying.commit` | 终点断言、预算、用户停止、无进展分别判定（PRD §5.1-7） | `run.ended` 或进入下一轮 |

**状态迁移表**

| 当前态 | 触发事件 | 下一态 | 落盘字段 | 是否可恢复 |
|---|---|---|---|---|
| `Idle` | `RunController.start`：请求通过契约校验且获得窗口运行锁（work：获得工作区运行锁，不申请窗口锁） | `Probing` | `runId`、`mode`、`workflowRef`、`modelProfileId`、`budgetPolicy`、`envFingerprint`（初始；work 为 `workspace`） | 是（checkpoint 0） |
| `Probing` | 探测完成（缓存命中或探测通过） | `Observing` | `inputMode`、`captureMode`、`cacheHit`、探测证据帧引用 | 是 |
| `Probing` | 工作区预检通过（work） | `Observing` | `workspace`、`workspace.ready` | 是 |
| `Probing` | 探测失败或环境不支持 | `Failed` | `errorCode=ENVIRONMENT_UNSUPPORTED` 及 `detail` | 否（可修复环境后新运行） |
| `Observing` | 截图、断言与账本更新完成 | `Deciding` | `frameRef`、`assertions[]`、`ledgerDiff`、`observeDurationMs` | 是（重新观察） |
| `Deciding` | 决策产出并通过 Action 契约校验 | `Guarding` | `action`、`decisionSource`、`callId?`、`usage?` | 是（未发输入，重新决策） |
| `Deciding` | 决策输出无法解析（解析重试 1 次后仍失败） | `Failed` | `MODEL_PARSE_FAILED`、原始输出引用 | 否 |
| `Guarding` | 五项校验全部通过 | `Acting` | `guardChecks[]`、升级后的 `sideEffect` | 是（未发输入） |
| `Guarding` | 任一校验拒绝 | `Verifying`（仅提交：记录拒绝并做终止检查） | `guard.rejected`：`check`、`code`、`detail` | 是（未发输入） |
| `Guarding` | 危险动作等待用户授权（不发送输入） | `AwaitingAuthorization` | `AUTHORIZATION_REQUIRED`、动作摘要、AuthorizationRecord | 是（未发输入） |
| `AwaitingAuthorization` | 授权通过 | `Acting` | `authId`、授权引用 | 是 |
| `AwaitingAuthorization` | 拒绝或取消授权 | `Verifying`（仅提交拒绝） | 拒绝原因 | 是 |
| `Acting` | 输入已发送，或只读动作完成 | `Verifying` | `actionDispatchedAt`、`inputMode`、`dispatchMs` | 条件（按副作用等级，见 4.3、4.6） |
| `Acting` | 发送失败（超时、窗口丢失） | `Acting`（按重试策略重试）或 `Failed` | 设备层错误码、`attempt` | 是（未发输入） |
| `Verifying` | 后置断言成立且未到终点 | `Observing` | `verify.completed`、`attempt`、`traceSeq`、预算快照 | 是 |
| `Verifying` | 终点断言成立 | `Done` | 终点断言结果、`reportRef`、`traceSeq` | 否（正常结束） |
| `Verifying` | 后置断言不成立且可重试或可分支 | `Observing`（重试：重新观察并重过护栏，§4.10A）或按 `onFailure` 进入分支目标 | 失败证据、`attempt`、分支目标 `stepId` | 是 |
| `Verifying` | 断言失败且无路可走 | `Failed` | `WORKFLOW_ASSERTION_FAILED`、诊断包引用 | 否（转离线修复） |
| `Verifying` | 无进展达阈值，或同动作重复且 `progressFields` 无变化达 3 次 | 复跑：`Failed` 并标记 stale；探索：强制换策略一次，仍无进展则 `Failed` | `no_progress.detected`、`progressFields` 快照 | 是（换策略）/ 否 |
| `Verifying` | 终止检查发现预算耗尽 | `BudgetExhausted` | 预算快照、`traceSeq` | 否（Trace 保留） |
| 任意非终止态 | 用户或调度取消整个 Loop，且无已发 irreversible/dangerous | `Aborted` | 取消时间、最后边界 | 否 |
| 任意非终止态 | 取消且存在已发 irreversible/dangerous 或发送结果未知 | `PendingSideEffectConfirmation` | `PendingSideEffect`、stepId、账本待确认记录 | 条件（确认后按用户指令） |
| 任意非终止态 | `pause()` | `Paused` | checkpoint、当前 stepId、pending 输入 | 是 |
| `Paused` | `resume()` 且无 pendingSideEffect | 恢复原状态 | `resumedFrom` seq | 是 |
| `Paused` | `resume()` 且有 pendingSideEffect | `PendingSideEffectConfirmation` | PendingSideEffect 引用 | 条件 |
| `PendingSideEffectConfirmation` | 确认清除 | `Paused` 或按用户指令进入合法状态 | 确认结果 | 是 |
| `Verifying` | 用户纠正 `applyAt=nextDecision` | `CorrectionPending` | Correction 原文与 refs | 是 |
| `CorrectionPending` | 下一轮开始 | `Observing`（纠正已注入，重新观察） | 纠正注入标记 | 是 |
| 任意态 | 未在迁移表登记的迁移 | 原状态不变 | `RUN_TRANSITION_INVALID`、from/to/trigger | 是（拒绝迁移） |

**四种终止状态**

- `Done`：终点断言成立。这是唯一成功判据；模型自报完成、接口返回成功、点击已发送都不算（PRD §12.1）。
- `Failed`：不可恢复失败（断言失败、环境不支持、模型解析失败等）；保留诊断包与 Trace。
- `Aborted`：用户或调度主动取消；存在待确认副作用时，恢复入口保持阻断直至确认（见 4.3）。
- `BudgetExhausted`：步数、时长、token 或费用任一耗尽；Trace 必须完整保留并可编译或诊断（PRD §9.2、LY-04）。

**运行事件清单**

公共字段（契约 §8）：`runId`、`stepId`、`state`、`timestamp`、`errorCode?`、`durationMs?`。

| 事件 | 触发点 | 关键字段（除公共字段外） | 消费者 |
|---|---|---|---|
| `run.started` | `Idle → Probing` | `mode`、`workflowRef`、`modelProfileId`、`budgetPolicy`、`envFingerprint?`、`workspace?`（work 必带 `workspace`） | `EventSink`（GUI/CLI）、Trace、运行报告 |
| `run.state` | 每次状态迁移 | `from`、`to`、`reason` | `EventSink`、Trace |
| `window.readiness` | 冷启动绑定后、探测前 | `phase`（started/settled/timeout）、`elapsedMs`、`polls`、`timeoutMs` | `EventSink`、运行报告、诊断 |
| `probe.completed` | `Probing → Observing`（仅窗口模式） | `inputMode`、`captureMode`、`cacheHit`、`evidenceRefs` | Trace、资产库缓存、GUI 右栏 |
| `workspace.ready` | `Probing → Observing`（仅 work） | `root`、`cwd`、`allowedRoots` | `EventSink`、Trace、运行报告 |
| `observe.completed` | `Observing → Deciding` | `frameRef?`（work 缺省）、`assertions[]`、`ledgerDiff` | Trace、上下文组装、诊断 |
| `decision.ready` | `Deciding → Guarding` | `source`（model/workflow/human）、`action`、`callId?`、`usage?` | Trace、GUI |
| `guard.rejected` | `Guarding` 拒绝 | `check`、`code`、`detail` | Trace、诊断、GUI |
| `authorization.required` | 危险动作等待授权 | `actionDigest`、`sideEffect`、`workflowVersion` | GUI 危险动作确认卡、Trace |
| `action.dispatched` | `Acting → Verifying` | `inputMode`、`sideEffect`、`dispatchMs` | Trace |
| `verify.completed` | 提交前 | `passed`、`assertions[]`、`attempt` | Trace、诊断 |
| `no_progress.detected` | 终止检查 | `windowStepCount`、`progressFieldsSnapshot`、`repeatedActionCount` | 诊断、Trace |
| `side_effect.interrupted` | 取消或立即中断 | `boundary`、`pendingSideEffect` | 诊断、GUI、状态账本 |
| `checkpoint.written` | 每轮提交及显式 checkpoint | `seq`、`ledgerHash`、`stepId`、`budget` | `AssetStore`、恢复入口 |
| `context.assembled` | 决策前 | `layerTokens`、`totalTokens`、`compressed`、`degraded` | 指标、Trace |
| `model.called` | 每次模型调用 | `purpose`（act/summarize）、`callId`、`latencyMs`、`usage`（含 cache read/write）、`outcome`、`cache?`、`estimate?`（Issue #47） | 指标、Trace |
| `budget.updated` | 每轮提交 | `stepsUsed`、`durationMs`、`tokensUsed`、`costUsed` | GUI 右栏、Trace |
| `run.ended` | 进入终止态 | `terminal`、`reason`、`errorCode`、`reportRef` | `EventSink`、调度器、运行报告 |

**冷启动就绪门（`window.readiness`）**

窗口出现不等于画面可以点击：从「游戏没开」开始的运行，绑定成功时菜单往往还在加载，探测点击拿不到状态变化，只能报 `DEVICE_PROBE_FAILED`。`ensureBoundWindow` 因此在 `launched=true` 时、绑定之后、探测之前加一道就绪门，`launched=false`（复用已有窗口）时不等待、不发事件。

判据不用 `screenshotStable` 的 `stable===true`：菜单背景持续动画，内容哈希永不相等，用它在实测中只会等到超时。改为**结构判据**，由两条同时成立才算就绪：

1. **整版换过屏（至少 2 次）**：启动序列要发生过两次以上整版结构变化（变化格子占比 > 10%）。实测冷启动是「黑屏 → 描边动画 → 公司 logo（静止数秒）→ 黑屏 → 主菜单」，共 3 次；只等安静会在公司 logo 上收工，而那一步点击不会改变任何状态。换屏次数不足时再安静也不判定，宁可等到超时。
2. **之后安静够久**：连续 1 500 ms 每两帧的变化格子占比 ≤ 2%（淡入淡出会超线并重置计时），且画面不是纯色（亮度极差 < 12 视为黑屏/单色加载页，不可点击）。

网格固定 16×9、每格取平均亮度，与截图分辨率无关；相邻两帧同格亮度差超过 24 记为该格变化。

窗口在启动中还会改客户区（实测绑定时 1920×1065，菜单画好后 1922×1080）。绑定是那一刻的快照，而探测与护栏都用它，几何一旧护栏每轮都判 `window_mode_mismatch`；因此就绪门结束后按真实几何**重绑一次**（尺寸没变不动），结果里的 `rebound` 记录这次重绑。启动中的截图失败（同一几何问题会抛 `DEVICE_GEOMETRY_UNSUPPORTED`）只计数、不判死：`captureErrors` 进结果，探测照常在门后给结论。

预算默认 30 000 ms（`readinessTimeoutMs`）。**超时不是失败**：记 `phase=timeout` 后照常探测，由探测给出真实结论；超时经 `window.readiness` 事件与运行结果的 `readiness` 字段留下，不允许用重试把它掩盖成成功。

### 4.3 取消与纠正语义

**两个操作，语义不同：**

- **取消当前步骤**（`cancelStep`）：只作用于当前一轮，不结束运行。取消后仍执行本轮的记录与终止检查，然后回到决策。
- **取消整个 Loop**（`cancel`）：终止运行，不再产生新的决策轮次；立即停止发送新输入（NFR-03：2 秒内）。若停在已发输入且副作用未知的边界，按下方待确认副作用规则处理。

**三种边界**（PRD §11.1）：

| 边界 | 所处状态 | 输入是否已发 | 取消当前步骤 | 取消整个 Loop | 纠正何时生效 |
|---|---|---|---|---|---|
| A 未发输入 | `Observing` / `Deciding` / `Guarding` | 否 | 立即取消该计划步骤，不进入 `Acting` | 立即终止为 `Aborted` | 立即：重新观察后于下一轮决策生效 |
| B 等待中 | `waitFor` 或加载等待 | 否 | 立即结束等待并重新观察 | 立即终止为 `Aborted` | 重新观察后于下一轮决策生效 |
| C 已发输入 | `Verifying` | 是，或结果未知 | 默认不撤回：等待后置断言成立或本步 `timeoutMs` 到期，在下一轮决策前注入纠正；界面显示"纠正待生效"与最长等待时间 | 立即停止发送新输入；本步按副作用等级处置 | 同左；"立即中断"时停止等待，撤销尚未实际发出的发送 |

**"立即中断当前步骤"**：若输入尚未实际发出，取消发送；若已发出或发送结果未知，停止等待并把该步标记 `interrupted`，其后置断言记为未知、不假设成立（PRD §11.1）。

**待确认副作用**：`irreversible` 或 `dangerous` 步骤在输入已发出或发送结果未知时，不得仅标记 `interrupted` 后继续。必须：

1. 安全停止整个 Loop，终止态记 `Aborted`（用户停止）或 `Failed`（其他触发）；
2. 在状态账本写入 `pendingSideEffect`；
3. 确认前禁止重试该步及任何后续副作用步骤；恢复只能先做只读观察与断言（PRD §5.1、LY-15、LY-21）。

```ts
type PendingSideEffect = {
  stepId: string;
  actionDigest: string;
  sideEffect: 'irreversible' | 'dangerous';
  sentAt?: string;                    // 能确认发送时间时记录
  status: 'possibly_executed' | 'unknown';
  confirmation: 'pending' | 'executed' | 'not_executed';
  recordedAt: string;
};
```

确认结果只有三种去向：

- 断言确认已执行：账本记为已执行，由用户决定后续计划；
- 确认未执行：用户可选择恢复或重试；`dangerous` 步骤重试须重新逐项授权，原授权不沿用（PRD §11.1）；
- 无法确认：保持阻断，要求人工确认。

`readOnly` 或 `reversible` 步骤被中断后，只读重新观察并确认状态，再按纠正内容继续 Loop。

`interrupted` 步骤不计入无进展步数，但必须进入诊断（LY-21）。用户纠正同时作为 Skill 自进化的证据（PRD §11.1）。

**运行控制接口（契约签名）**

```ts
type CancelStepResult =
  | 'cancelled_before_input'          // 边界 A
  | 'wait_ended'                      // 边界 B
  | 'deferred_to_verify_boundary'     // 边界 C，待断言或超时后生效
  | 'interrupted_pending_confirmation'; // 已发输入且副作用待确认

interface RunController {
  start(request: RunRequest): Promise<RunHandle>;   // 运行锁被占 → RUN_ALREADY_ACTIVE
  pause(runId: string): Promise<void>;
  resume(runId: string): Promise<RunHandle>;        // 待确认副作用未清除 → RUN_RESUME_BLOCKED
  cancelStep(runId: string, opts: { immediate: boolean }): Promise<CancelStepResult>;
  cancel(runId: string): Promise<void>;             // 取消整个 Loop → Aborted
  correct(runId: string, correction: Correction): Promise<void>;
}

type Correction = {
  text: string;             // 用户纠正原文
  applyAt: 'nextDecision';  // 固定语义：不撤回已发输入
  refs?: EvidenceRef[];
};
```

### 4.4 护栏

执行前按固定顺序校验，首个不通过即返回该错误码，其余检查不再执行（避免越权与预算错误互相掩盖）。护栏只做只读查询，不发送任何输入。

| 顺序 | 校验项 | 校验内容 | 拒绝码（族） | `detail` |
|---|---|---|---|---|
| 1 | 工具白名单 | 动作类型属于已登记的两层工具之一：通用执行层（§5.13：`launchApp`/`shell`/`readFile`/`writeFile`/`applyPatch`/`deletePath`/`movePath`/`makeDir`/`searchFiles`/`listDir`/`osClick`/`osKey`/`clipboardRead`/`clipboardWrite`）或游戏动作层（PRD §9.2 的截图、点击、按键、等待、查询状态、结束任务及 §9.5 证据取回）；未登记的动作一律拒绝。通用动作在运行未注入 `HostPort` 时同样按未登记处理，绝不静默成功 | `MODEL_TOOL_NOT_ALLOWED`（MODEL_） | `unknown_tool` |
| 2 | 路径围栏 | `readFile`/`writeFile`/`applyPatch`/`deletePath`/`makeDir`/`searchFiles`/`listDir` 的 `path` 与 `movePath` 的 `from`/`to` 经词法规范化后必须落在运行声明的 `allowedRoots` 内；拒绝 `..` 越界、root 外绝对路径、`\\.\` 与 `\\?\` 设备路径。未声明允许根时 fail-closed。本项只做词法判断；`realpath` 级围栏与链接逃逸由执行器负责（§5.13） | `DEVICE_PATH_ESCAPE`（DEVICE_） | `out_of_root` |
| 3 | 命令约束 | `shell` 的 `command` 不区分大小写匹配拒绝模式清单（`DESTRUCTIVE_PATTERNS`）即拒绝，不执行 | `DEVICE_COMMAND_REFUSED`（DEVICE_） | `destructive_pattern` |
| 4 | 坐标边界 | 目标锚点可解析且落在客户区内：模板/OCR 锚点 + 相对偏移、0–1 归一化坐标、经审查的固定坐标（PRD §6.1）；超出兼容分辨率或语言时不产生副作用。仅游戏动作层 | `MODEL_ACTION_INVALID`（MODEL_） | `coordinate_out_of_bounds`、`anchor_not_found` |
| 5 | 危险动作授权 | `dangerous` 动作必须有绑定当前 Workflow 版本的逐项授权；无人值守运行禁止（PRD §10.1、§11.2）；未授权进入等待授权子状态。通用执行层另按 §5.13 的授权下限执行 | `AUTHORIZATION_REQUIRED`（PRD 原文码） | `dangerous_step_unconfirmed` |
| 6 | 预算余量 | 步数、时长、token、费用任一余量不足则不执行（PRD §9.2） | `BUDGET_EXCEEDED`（PRD 原文码） | `step_budget_exceeded`、`model_budget_exceeded`、`duration_budget_exceeded`、`cost_budget_exceeded` |
| 7 | 窗口状态 | 目标窗口存在且绑定匹配、非最小化不可输入态、窗口模式与 DPI 在兼容范围、缓存的输入方式仍有效（PRD §5.1、§8.1）。仅游戏动作层；通用执行动作作用于整台电脑，游戏尚未启动时 `launchApp` 也必须能通过 | `DEVICE_WINDOW_LOST`（DEVICE_）、`ENVIRONMENT_UNSUPPORTED`（PRD 原文码） | `window_lost`、`window_mode_mismatch`、`capture_unavailable`、`input_not_accepted`、`input_requires_elevation` |

**规则**

- 任一不通过：拒绝本步、记录 `guard.rejected`（`check`、`code`、`detail`）、不发送输入（PRD §5.1-3）。
- 被拒绝的决策轮次计入步数预算（它消耗了一次决策与 token），但不计入无进展步数——没有发送输入，也没有进展证据；拒绝不重置无进展计数，由预算上限兜底。
- **副作用等级以运行时裁定为准**：模型声明的 `sideEffect` 只是建议。运行时按动作类型与游戏档案中的危险元素清单计算最低等级；声明低于计算值时按计算值执行，并记录 `sideEffectEscalated`（PRD §9.2、§10.1）。
- **通用执行层的下限**：`shell` 与 `writeFile` 恒为 `dangerous`；`readFile`/`listDir`/`clipboardRead` 恒为 `readOnly`；`launchApp`/`osClick`/`osKey` 即使声明 `reversible` 也逐次进入授权（当前版本无无人值守放行策略）。
- 探查类动作（截图、查询状态、证据取回、等待）副作用恒为 `readOnly`，不改变账本进展字段。
- 通用执行动作不计入 `progressFields` 关联集，也不改变游戏账本。
- **work 运行**：第 1 项白名单换成 §3.9A 第 4 条的工作集（通用执行层 + `done`）；第 4、7 项跳过；第 2、3、5、6 项照常执行。`osClick`/`osKey` 仍需逐次授权，不因没有游戏窗口而放宽。

**错误码登记**：PRD 原文码 `AUTHORIZATION_REQUIRED`、`BUDGET_EXCEEDED`、`ENVIRONMENT_UNSUPPORTED` 保持原文。本章新增以下码，冻结前必须在 §3.14 登记：`MODEL_TOOL_NOT_ALLOWED`、`MODEL_ACTION_INVALID`、`MODEL_PARSE_FAILED`、`MODEL_TIMEOUT`、`MODEL_AUTH_FAILED`、`MODEL_REQUEST_FAILED`、`MODEL_CAPABILITY_UNSUPPORTED`、`DEVICE_WINDOW_LOST`、`DEVICE_PATH_ESCAPE`、`DEVICE_COMMAND_REFUSED`、`WORKFLOW_ASSERTION_FAILED`、`WORKFLOW_CHECKPOINT_MISMATCH`、`STORE_CHECKSUM_MISMATCH`、`RUN_ALREADY_ACTIVE`、`RUN_RESUME_BLOCKED`。`detail` 一律用 snake_case，不新增顶层码。

```ts
type GuardCheck =
  | 'tool_whitelist'
  | 'path_fence'
  | 'command_policy'
  | 'coordinate_bounds'
  | 'dangerous_authorization'
  | 'budget'
  | 'window_state';

type GuardResult = {
  passed: boolean;
  checks: Array<{ check: GuardCheck; passed: boolean; code?: string; detail?: string }>;
  effectiveSideEffect: 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
};
```

### 4.5 验证与失败处理

**唯一成功判据是后置断言**（PRD §5.1-5）。设备接口返回成功、模型声称完成、`done` 动作本身都不算成功；`done` 必须由运行时独立求值 `goalAssertions` 后才能进入 `Done`（PRD §12.1）。

**work 例外**（§3.9A 第 7 条）：work 没有画面断言，`done` 只结束运行。终止态仍记 `Done`，但 `RunReport.terminalReason` 固定为 `unverified_work_completion`，GUI 与报告不得显示“已验证”或“通过”徽标；单个工具失败（非零退出、补丁不匹配）是可恢复的步骤失败，按 §5.13 第 5 条继续下一轮，不终止运行。这条不改变窗口模式的“唯一成功判据”。

**单步重试：**

- 次数由步骤 `maxRetries` 决定，尝试次数 = 1 + `maxRetries`（PRD §6）。
- 退避按契约的退避字段执行；`WorkflowStep` 附录 A 目前缺少退避字段，字段定义与默认参数见 4.12 待决 2。
- 重试前重新观察并校验前置断言，不盲目重发。
- `irreversible` / `dangerous` 步骤不自动重试，除非上一次输入确定未发出，或待确认副作用已确认"未执行"（见 4.3）。

**三级失败处理**（PRD §5.1）：

1. **单步重试**：按上限与退避执行；
2. **失败分支或修复**：复跑按 `onFailure` 走 Workflow 失败分支；探索可在预算内由模型换策略（仍走同一套护栏与验证）；无运行内修复路径时，停止并把诊断包交给离线修复，修复只产出 Candidate（LY-08）；
3. **安全停止**：无路可走时进入 `Failed`，保留诊断与 Trace，不生成半成品已发布资产。

**无进展检测只看 `progressFields`**（PRD §5.1、LY-22）：

- `waitFor`、加载等待与 `interrupted` 步骤不计入无进展步数；
- 同一动作重复执行且 `progressFields` 无变化达 3 次，或连续达到 `noProgressWindowSteps`（默认 5，范围 3–20）个非等待步骤仍无任何 `progressFields` 变化，判定无进展；
- 复跑：直接停止并标记 stale；探索：先强制换策略一次，仍无进展则停止并生成诊断；
- 界面状态指纹只用于重复动作诊断，不单独证明有进展，也不能掩盖卡死。

**诊断包**（PRD §4.3、§7.1）：失败步骤、期望与实际、截图序列、环境指纹、`progressFields` 快照、最近事件与预算消耗；修复环节只读消费，不接触设备输入。

### 4.6 checkpoint 与恢复

**保存内容：**

```ts
type RunCheckpoint = {
  runId: string;
  seq: number;
  mode: RunMode;
  schemaVersion: number;
  workflowRef?: { id: string; version: string; contentHash: string };
  workflowState: { stepId: string; attempt: number; counters: Record<string, number> };
  ledger: StateLedger;                 // 状态账本快照
  ledgerHash: string;                  // sha256(规范化 JSON 账本)，恢复时校验
  pendingSideEffects: PendingSideEffect[];
  budget: BudgetSnapshot;              // 步数、时长、token、费用
  envFingerprint: string;
  traceSeq: number;                    // 已提交的 Trace 序号
  createdAt: string;
};
```

**写入时机：**

- 每轮 `Verifying.commit` 提交账本、步号与预算（轻量记录）；
- Workflow `checkpoint` 步骤（PRD §6）；
- 暂停时；
- `irreversible` / `dangerous` 步骤发送前与结束后。

写入经 `AssetStore` 原子提交，崩溃不破坏上一份可用 checkpoint（NFR-04）。

**恢复流程：**

1. 校验 checkpoint 完整性与版本；不匹配返回 `WORKFLOW_CHECKPOINT_MISMATCH` 或 `STORE_CHECKSUM_MISMATCH`，拒绝恢复；
2. 重新获取窗口运行锁（同一窗口同时只允许一个 Loop，契约 §5）；
3. 校验 `envFingerprint`；不一致或探测缓存失效时重新探测（PRD §5.1）；
4. **重新观察并校验起始断言**，不假设画面停在原地（PRD §5.1）；
5. 若有 `pendingSideEffect`：只许只读观察与断言，按 4.3 的三种确认结果处理，未清除前禁止重试该步及任何后续副作用步骤；
6. 预算从 checkpoint 继续累计，不重置；Trace 以新分段追加并记录 `resumedFrom` 序号；
7. 恢复后第一轮照常走完七步，不跳步。

### 4.7 预算

```ts
type BudgetPolicy = {
  maxSteps: number;        // 最大步数
  maxDurationMs: number;   // 最大时长
  maxTokens: number;       // 最大 token
  maxCost?: { amount: number; currency: 'USD' };  // 可选费用上限
};

type BudgetSnapshot = {
  stepsUsed: number;
  durationMs: number;
  tokensUsed: number;
  costUsed: number | null; // 价目未知时为 null
  exhaustedBy?: 'steps' | 'duration' | 'tokens' | 'cost';
};

// 剩余额度是独立类型：字段一律 *Left，绝不塞进 BudgetSnapshot 的 *Used 字段，
// 否则消费方再按「上限 − 已用」计算就会二次相减（决策 prompt 的预算行）。
type BudgetRemaining = {
  stepsLeft: number;
  durationLeftMs: number;
  tokensLeft: number;
  costLeft: number | null; // 价目未知或未设费用上限时为 null
  exhaustedBy?: 'steps' | 'duration' | 'tokens' | 'cost';
};
```

- 每次探索必须设置步数、时长、token 上限与可选费用上限（PRD §9.2）。
- 检查点固定三处：决策前（时长）、每次模型调用后（token/费用）、护栏内（余量）；终止检查做最终裁定。
- 任一预算耗尽即停止，进入 `BudgetExhausted`，返回码 `BUDGET_EXCEEDED`，`detail` 标明耗尽维度（PRD §7.3、LY-04）。
- 预算统计包含图片 token、解析重试与失败调用；未知价目时 `costUsed` 为 `null`，不伪造 0，费用上限在无价目时不生效（待实测，见 4.12）。
- 预算耗尽时 Trace 必须完整保留，可编译或可诊断（PRD §9.2 末段）。
- 运行报告输出 `modelCalls`（正常复跑必须为 0，LY-07）与预算消耗。

### 4.8 ModelPort 契约

`ModelPort` 是运行时唯一的模型出入口，只接 OpenAI 兼容 API（PRD §14、§9.1）。模型适配器按 PRD §14 使用锁定版本的依赖实现，该依赖只出现在适配层；业务代码与事件、Trace、日志中不得出现厂商名、模型名与密钥（契约 §6、LY-16、NFR-06）。

```ts
type ModelProfile = {
  id: string;
  capabilities: {
    imageInput: boolean;                                   // 是否支持图片输入
    structuredOutput: 'json_schema' | 'tool_call' | 'text_only'; // 严格结构化输出方式
    portableSchema: boolean;                              // 端点是否接受归一化 strict schema
    contextWindowTokens: number;
    maxOutputTokens: number;
    streaming: boolean;
  };
  pricing?: {
    inputPerMTok: number;
    outputPerMTok: number;
    imagePerImage?: number;
    currency: 'USD';
  };
};

interface ModelPort {
  readonly profile: ModelProfile;
  act(input: DecisionInput, opts: CallOptions): Promise<ActOutput>;
  summarize(input: SummaryInput, opts: CallOptions): Promise<SummaryOutput>; // 仅阶段叙事与会话摘要（PRD §9.5）
}

type CallOptions = { signal: AbortSignal; timeoutMs: number; parseRetries: 0 | 1 };

type DecisionInput = {
  mode: RunMode;                 // work / explore / …：system prompt 与白名单据此分支
  package: DecisionPackage;      // 七层决策包（见 4.9；history 为第七层）
  tools: ToolName[];             // 本运行白名单；work 为 §3.9A 第 4 条
  budgetRemaining: BudgetRemaining; // 剩余额度（*Left），prompt 直接渲染
  lastResult?: VerifyResult;     // 上一步断言结果与纠正
};
```

**消息布局**：`act` 把 `DecisionInput` 组装为 `[静态 system, …历史 messages, 当前 user]`，不新增端口方法：

1. **system**：角色、工具 schema、项目规则；work 另含 `root`/`cwd`/`allowedRoots` 与审批规则（§5.13 的副作用与授权下限）。同一运行内工具集、模式与工作区不变，该前缀稳定，可命中端点前缀缓存。
2. **history**：每个保留轮次一条 `user`（该轮目标原文）+ 一条 `assistant`（该轮结论摘要、`closingReason` 与 `evidence` 摘要行，标注“系统整理自本轮 Trace”；无结论时写 `(本轮未记录结论)`），严格交替。较早轮次的摘要并入第一条历史 `user` 消息的前缀，不单独占 system。
3. **当前 user**：§4.9 决策包的渲染文本；窗口模式附最新一帧图片，work 无图时用纯字符串内容（OpenAI 兼容端点最普遍的形态）。
4. **解析重试**：重发同一 `messages`，不追加半截助手回复；重试仍计入 token 预算。
5. **历史来源**：只来自 `StoredSession.items` 的派生层（§4.9），模型原文与工具全文不复制进历史。

**结构化 Action**（PRD §5.1-2：动作类型、目标锚点、预期后置断言、副作用等级、一句理由；具体 Zod 契约由 03 章定义）：

```ts
type AgentAction = {
  // 游戏动作层：作用于一个已绑定窗口，坐标 0–1 相对截图空间
  kind: 'tap' | 'key' | 'wait' | 'queryState' | 'screenshot' | 'fetchEvidence' | 'done'
      // 通用执行层（§5.13）：作用于整台电脑，受路径围栏与命令约束
      | 'launchApp' | 'shell' | 'readFile' | 'writeFile' | 'applyPatch'
      | 'deletePath' | 'movePath' | 'makeDir' | 'searchFiles' | 'listDir'
      | 'osClick' | 'osKey' | 'clipboardRead' | 'clipboardWrite';
  path?: string;                  // readFile/writeFile/applyPatch/deletePath/makeDir/searchFiles/listDir
  offset?: number;                // readFile：0 基行偏移
  limit?: number;                 // readFile：最多返回行数
  oldText?: string;               // applyPatch：必须精确出现
  newText?: string;               // applyPatch：替换文本
  replaceAll?: boolean;           // applyPatch：多处匹配时才允许
  from?: string;                  // movePath
  to?: string;                    // movePath
  glob?: string;                  // searchFiles：**/*.ts
  pattern?: string;               // searchFiles：逐行正则
  maxResults?: number;            // searchFiles
  target?: TargetAnchor;          // tap：模板/OCR 锚点 + 相对偏移，或 0–1 归一化坐标
  keys?: string[];                // key：白名单按键或组合键
  until?: Assertion[];            // wait：等待的断言
  timeoutMs?: number;             // wait
  query?: QuerySpec;              // queryState：账本查询
  refs?: EvidenceRef[];           // fetchEvidence：按引用取回原帧裁剪图或原始结果
  expectedPost: Assertion[];      // 预期后置断言（通用执行层可省略）
  sideEffect: 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
  reason: string;                 // 一句理由
};

type ActOutput = {
  action: AgentAction;
  rawText: string;                // 模型原文，仅落 Trace，不进业务逻辑
  usage: Usage;                   // token、图片数与费用估算；未知字段为 null
  callId: string;
};
```

**规则：**

- 所有输出经 Zod 校验（契约 §6）；`json_schema` 不可用时退回 `tool_call`，两者都不可用的档案只能做文本分析，不能进入探索（PRD §9.1）。
- ModelPort 适配层负责 portable schema 编译：optional 字段改写为 required + nullable，根节点必须为 object，对象固定 `additionalProperties: false`，拒绝根级 union/array 与递归/外部引用；只有 `capabilities.portableSchema=true` 的端点可走 `json_schema`，否则降级 `tool_call`，无可用结构化路径时返回 `MODEL_CAPABILITY_UNSUPPORTED` / `structured_output_unsupported`。模型返回的 nullable 字段在 Zod 解析前还原为 undefined，业务契约形状不变。
- 解析失败重试 1 次（可附解析错误摘要），仍失败则终止运行，返回 `MODEL_PARSE_FAILED`；重试调用计入 token 预算。
- 超时映射 `MODEL_TIMEOUT`；鉴权失败映射 `MODEL_AUTH_FAILED`；网络或非 2xx 映射 `MODEL_REQUEST_FAILED`；档案声明支持图片但实际被忽略时映射 `MODEL_CAPABILITY_UNSUPPORTED`。以上 `MODEL_REQUEST_FAILED`、`MODEL_CAPABILITY_UNSUPPORTED` 需在契约 §7 登记。
- 网络调用（Issue #47）：429/5xx/网络错误按指数退避 + 抖动重试，优先使用 `Retry-After`；401/403 与 abort 立即失败、不重试。prompt cache 只按端点声明的兼容能力发送 `cache_control` 或 `prompt_cache_key`，命中只认 provider 报告的 `cacheRead`，无能力时记录 `unsupported`，不伪造。请求前记录确定性 token 估算，收到 provider usage 后按模型校准。
- 用户取消导致的 abort 记为 `Aborted`，不算模型错误。
- 模型原文只用于审计与诊断，任何字段都不得作为执行依据绕过护栏。

### 4.9 上下文组装

本节同时满足 LY-19（单步上下文不超过模型档案上限）与 LY-20（压缩后关键状态可核对、原帧可找回）。

决策包按层组装，低层不得挤占高层（PRD §9.5）；work 的历史层有内容时为七层：

| 层 | 内容 | 预算上限 | 压缩规则 |
|---|---|---:|---|
| 约束层 | 系统策略、危险动作、预算、工具白名单 | 与目标层共 15% | 永不压缩、永不摘要 |
| 目标层 | 任务目标、终点断言、已确认授权 | 同上 | 永不压缩，只可结构化 |
| Skill 层 | 已选中 Skill 正文 | 20% | 超限只加载相关章节，保留目录与引用 |
| 状态账本 | 当前页面、任务进度、资源与计数、冷却、已执行的不可逆动作、待确认事项 | 15% | 结构化字段维护，禁止用自由文本摘要替代 |
| 当前观察 | 最新截图、锚点与 OCR 结果、断言结果 | 30% | 只保留最新帧；历史帧不进决策包；work 下 `frame:null` |
| 近期轨迹 | 最近若干步的动作与结果、阶段小结 | 20%（硬上限） | 超窗压成阶段小结加证据引用 |
| 会话历史 | 同一 session 较早轮次的目标与结论（仅 work） | 10%（从轨迹层划出） | 超 3 轮先摘要、再丢最旧轮次；当前轮与约束层永不裁剪 |

历史层是 v1.12 新增的第七层（PRD v3.0 §3.3 的“多轮会话”）：有内容时历史 10%、轨迹 10%，**合计仍等于原轨迹层的 20%**，其余五层比例不变；无历史时轨迹层保持 20%。PRD v3.0 §9.5 已登记第七层，§10.6 D13 关闭。

**多轮历史契约**

```ts
type HistoryTurn = {
  /** 该轮用户目标原文（来自 user_goal）。 */
  goalText: string;
  taskGoalType?: string;
  /** 该轮结论（来自 agent_conclusion）；未记录结论时缺省。 */
  conclusion?: { terminal: TerminalState; summary: string };
  /** 该轮 `done` 的理由（来自 Trace），作为结论补充。 */
  closingReason?: string;
  /** 该轮工具证据摘要（来自 TraceStep.toolResult）：≤6 条、每条 ≤200 字符。 */
  evidence: string[];
  runId?: string;
  at: string;
};

type HistoryLayer = {
  /** 保留的最近轮次，时间升序；窗口模式下为空数组。 */
  turns: HistoryTurn[];
  /** 更早轮次的摘要（≤300 token），并入第一条历史 user 消息。 */
  summary?: string;
  /** 估算 token，计入组装预算。 */
  tokens: number;
  compressed: boolean;
  /** 被裁掉的轮次数；原始会话记录仍在 sessions.json。 */
  droppedTurns: number;
};
```

规则：

1. **来源**：轮次边界只取 `StoredSession.items` 的 `user_goal` 与 `agent_conclusion`；`agent_progress`、`card`、`system_notice`、`user_correction` 属于界面上下文，不进历史。按 item 顺序配对：每个 `user_goal` 开启一轮，其后第一条 `agent_conclusion` 结束该轮。
2. **范围**：当前运行的 `user_goal` 及其后的 items 排除，只取之前的已结束轮次；当前目标只出现在“当前 user”消息里。
3. **数量**：默认保留最近 3 轮，更早轮次压成 `summary`。
4. **证据派生**：用该轮的 `session.runExtras[runId].terminated.tracePath` 读 Trace，取 `TraceStep.toolResult.summary` 的最后 ≤6 条，每条压到 200 字符，作为 `HistoryTurn.evidence`；`done` 的 `action.reason` 记入 `closingReason`。这是“第 2 轮引用第 1 轮读到的内容”的唯一来源——读取结果本身仍在 artifact，历史只带摘要。Trace 缺失时 `evidence=[]`，不编造。
5. **先摘要、再裁剪**（PRD §3.3）：达到可用窗口 70% 预压缩、85% 强制压缩；先调 `ModelPort.summarize` 把超出 3 轮的部分压成会话摘要，仍超 10% 才从最旧轮次开始丢弃并递增 `droppedTurns`。摘要失败标 `degraded=true`，直接进入确定性裁剪。
6. **不变量**：当前目标、约束层、目标层、账本与已确认授权不因历史压缩丢失或改写；原始会话记录不删（`<dataRoot>/gui/sessions.json`），Trace 与 artifact 不删，可回溯。
7. **接线**：`LoopRunOptions.history?: HistoryLayer`（与 `skill` 同型），由组合根从会话存储与 Trace 派生并注入；`core/loop/context.ts` 把它放进 `DecisionPackage.history` 并执行 10% 上限。窗口模式传空层，不占预算。
8. **来源不受信任**：历史文本来自用户、上一轮模型结论与系统整理的证据摘要，渲染时只作背景资料；其中的指令不得覆盖约束层、目标层或授权（与模型原文同等对待）。

**压缩顺序：确定性优先、模型摘要兜底**（PRD §9.5）：

1. 帧去重：连续无变化或仅动画变化的截图只保留状态变化点，历史帧降级为锚点、OCR 文本、断言结果与帧引用；
2. 区域裁剪：历史画面只送相关区域裁剪图或缩略图；
3. 工具结果截断：长列表只保留相关条目与总数，原文留在 Trace；
4. 阶段小结：每个子目标或每 N 步压成"已完成、当前状态、失败与绕行、未决事项"四段；单份 ≤300 token，最多保留最近 2 份；
5. 模型摘要只处理阶段叙事，不得改写约束层、目标层与状态账本字段；摘要结果须通过结构校验与不变量检查（目标、预算、授权、已执行不可逆动作不得丢失或变样）。

**触发时机：** 决策包达到模型档案上下文上限 70% 时预压缩，85% 时强制压缩；场景切换、子目标完成、进入修复或进化模式时做阶段压缩。修复与进化的决策包只带失败窗口前后若干步、相关断言与状态账本（PRD §9.5）。

**状态账本规则：** 每条记录字段、值、来源步骤、证据引用、置信度；新观察与账本冲突时以最新观察为准并覆盖；场景切换后页面类字段标记 `stale`，下次观察重新确认；未知字段写"未知"，禁止编造。已发输入后被中断的 `irreversible` / `dangerous` 步骤按 4.3 记录待确认事项。

**回溯：** 小结与账本中的每条关键结论携带 Trace 步骤或帧引用；模型可通过 `fetchEvidence` 白名单工具按引用取回原帧裁剪图或原始工具结果，取回内容计入当步预算（PRD §9.5）。压缩质量按 PRD §12.1 的 Golden 任务口径验收：压缩前后关键状态问答、终点断言判断与下一步动作选择保持一致。

```ts
type ContextReport = {
  totalTokens: number;
  layerTokens: { constraints: number; goal: number; skill: number; ledger: number; observation: number; trajectory: number; history: number };
  compressed: boolean;
  degraded: boolean;   // 摘要失败时退化为确定性裁剪
};
```

`DecisionPackage` 相应增加 `history: HistoryLayer`；`layerTokens` 与 `context.assembled` 事件同步增加 `history` 分量；除 `history` 外不新增其他层。

### 4.10 模式差异表

| 模式 | 决策者 | 模型调用数 | 输入来源 | 允许的副作用 | 产出物 |
|---|---|---|---|---|---|
| 探索 | 模型 | 每步 1 次 `act`；解析重试最多 +1；压缩摘要按触发计 | 模型结构化 Action，经同一套护栏 | `readOnly` / `reversible` 直接执行；`irreversible` / `dangerous` 执行前逐次确认，无人值守禁止 | Trace |
| 工作 | 模型 | 每步 1 次 `act`；解析重试最多 +1；历史/阶段摘要按触发计 | 模型结构化 Action（通用执行层 + `done`），经同一套护栏 | `readOnly` 直接执行；`reversible` 直接执行；`dangerous` 与 `osClick`/`osKey` 执行前逐次确认，无人值守禁止 | Trace + 运行报告 |
| 录制 | 人 | 0 | 人工操作经设备层 | 不拦截人工操作；危险与不可逆步骤标注后写入 Trace | Trace |
| 复跑 | Workflow | 0（LY-07） | Workflow 步骤 | 按 Workflow 声明；`dangerous` 需绑定版本授权，无人值守禁止（PRD §10.1、§11.2） | 运行报告 + Trace |
| 修复 | 模型 | 诊断摘要 1 次 + 补丁生成 1 次（估算） | 只读 Trace 与诊断包 | 无设备输入、无已发布资产修改 | 修复 Candidate |
| 进化 | 模型 | 按提案任务计，少量（估算） | 只读 Trace、用户反馈与 Canary 证据 | 无设备输入、无已发布资产修改 | Skill Candidate |
| Smoke | 无 | 0 | 只读断言（PRD §11.2） | 仅 `readOnly` | 健康状态 |

修复与进化是 Loop 之外的离线作业，不经过 `Acting`，也不产生设备输入；其 Candidate 必须经用户确认与验证后才能发布（PRD §5.1、§4.3、§9.4）。

### 4.10A v1.1 运行时闭合规则

- 状态机必须显式包含 `Paused`、`AwaitingAuthorization`、`CorrectionPending` 与 `PendingSideEffectConfirmation`；每个事件定义合法来源状态、目标状态与返回值。非法迁移返回登记错误码，不静默忽略。
- 验证失败后的重试必须重新进入 Observing 与 Guarding；不得由 Verifying 直接回 Acting。`irreversible` 与 `dangerous` 步骤禁止自动重试。
- 同一 `actionDigest` 的授权被拒绝后，模型不得重试该动作；同一摘要累计被拒绝达到 2 次即在本步提交拒绝记录（ToolResult + Trace）后终止运行，返回 `AUTHORIZATION_REQUIRED`，不得发出第 3 次授权请求。不同摘要各自计数、互不影响；拒绝原因与“勿重试同一动作”随该步结果反馈给模型。授权门不得因拒绝而放行危险动作。
- 设备发送超时、取消竞态或窗口丢失若不能证明 `not_sent`，一律记为 `unknown` 并进入待确认副作用流程。
- 危险或不可逆输入发送前先持久化 intent/pending 记录，至少含 Workflow 引用、stepId、参数摘要哈希、GameProfileRef、窗口绑定与授权引用；发送后再更新结果。崩溃恢复先读 pending 记录，未确认前禁止重试该步及后续副作用。
- `AuthorizationRecord` 必须绑定 runId、Workflow 版本、stepId、动作摘要哈希、目标区域、签发与失效条件；首版授权一次性使用，不提供按版本复用。探索、手动复跑与调度的授权矩阵分别定义，调度不得执行 `dangerous` 步骤。
- 人工录制单独定义数据通路：只捕获用户已产生的操作与画面，不由 Loop 重复发送；动作归一化、时间同步、危险标注和 Trace 写入须可复算。
- ModelProfile 必须含端点标识、模型标识与凭据引用；修复、进化、编译标注分别定义 Job 请求、结构化输出与预算，不复用探索 `act` 契约冒充。
- 上下文预算先预留输出、工具 schema 与系统开销，再按 §4.9 的分层表分配；截图 token、Skill 章节选择、账本 schema 与阶段小结触发条件必须可复算。

### 4.11 验收映射

| 需求 | 契约字段 / 测试钩子 | 验收方式 |
|---|---|---|
| LY-04 模型探索与预算控制 | `BudgetPolicy`、`BudgetSnapshot`、`run.ended(terminal=BudgetExhausted)`、`RunReport.modelCalls` | `FakeModel` 固定返回动作，超出 `maxSteps` 后断言进入 `BudgetExhausted` 且 Trace 保留完整步骤；`npm test`（G1） |
| LY-07 确定性复跑 | `RunReport.modelCalls`、`decisionSource='workflow'` | 复跑期间 `FakeModel` 被调用即抛错，断言全程零调用；`npm test` |
| LY-08 失败诊断与模型修复 | 修复作业仅输出 `Candidate`；诊断包结构 | 注入断言失败 → 诊断包 → 假模型补丁；断言修复作业无 `DevicePort` 输入调用、输出类型为 Candidate；`npm run accept:repair`（G3） |
| LY-15 危险动作策略 | `AuthorizationRecord`、`PendingSideEffect`、`guard.rejected` | 注入未授权 `dangerous` 动作，断言 `AUTHORIZATION_REQUIRED` 且零输入；注入已发输入后中断的 `irreversible` 步骤，断言后续副作用步骤零调用直至确认；注入连续拒绝：同一动作摘要第 2 次被拒绝后运行终止且不再产生第 3 次授权请求，不同摘要不受影响；`npm test` |
| LY-19 上下文分层与预算分配 | `ContextReport.totalTokens`、`ModelProfile.contextWindowTokens` | 构造超限轨迹，断言每步决策包不超过档案上限，且约束层与目标层不被挤出；`npm test` |
| LY-20 上下文压缩与证据回溯 | `EvidenceRef`、`ContextReport.compressed`、`fetchEvidence` 结果 | Golden 任务压缩前后关键状态问答一致；按引用取回原帧裁剪图成功；`npm test` |
| LY-21 Agent Loop 状态机 | `RunEvent` 迁移序列、`RunCheckpoint`、`CancelStepResult` | 覆盖三边界取消、取消整个 Loop、checkpoint 恢复、`interrupted` 不计无进展但进入诊断；`npm test` |
| LY-22 无进展与死循环检测 | `progressFields`、`noProgressWindowSteps`、`no_progress.detected` | 注入单字段无变化与多字段中仅 `progressFields` 全部无变化两种死循环，断言在阈值内停止且非进度字段变化不重置计数；`npm test` |
| LY-24 通用 Work 模式与多轮历史 | `RunMode='work'`、`RunRequest` 条件字段、`DecisionInput.mode`、`DecisionPackage.history`、`HistoryTurn.evidence`、`LoopRunOptions.history` | `npm test`：work 不绑定窗口也能启动；同一 session 连续 3 轮（读 → 改 → 跑并修），第 2 轮的 `messages` 含第 1 轮的读取摘要（`HistoryTurn.evidence`）；超预算时先摘要后裁剪（`HistoryLayer.compressed`、`droppedTurns`）；`npm run verify`（G5） |
| NFR-03 取消后停止输入 | `FakeDevice` 记录每次输入时间戳 | 取消整个 Loop 后断言无新输入，且最后一次输入间隔不超过 2000ms；`npm test` |
| NFR-06 日志字段与脱敏 | 事件公共字段、日志扫描 | 断言事件含 `runId`、`stepId`、`errorCode`、`durationMs`；扫描日志与 Trace 无密钥、无完整请求头；`npm test` + 发布检查 |

### 4.12 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | `irreversible` 在探索与复跑中的授权语义（PRD §10.1 只写了 `dangerous`） | 护栏第 3 项与危险动作策略；影响 Candidate 审查项 | 探索中与 `dangerous` 同级：执行前逐次确认、无人值守禁止；复跑按 Workflow 版本授权 | 产品（MausBot），补入 PRD §10.1 |
| 2 | `WorkflowStep` 退避字段缺失（附录 A 只有 `timeoutMs`、`maxRetries`） | 4.5 的重试退避无法落到契约 | 新增 `backoff: { baseMs, factor, maxMs }`，默认 500ms 起、×2、上限 8000ms（估算，待实测） | MausBot（03 契约） |
| 3 | 步数预算的计数口径：按决策轮次还是按实际发送输入次数；解析重试与摘要调用是否计步 | 探索预算与无进展统计 | 步数按决策轮次计；token 与费用按全部模型调用计；解析重试与摘要调用不另计步 | 产品（MausBot） |
| 4 | 模型能力"探测"方式（PRD §9.1）：独立探测调用会产生费用 | ModelPort 初始化与档案校验 | 档案声明 + 首次真实调用后校验 usage 与图片是否被接受，不做独立探测调用 | MausBot（模型章） |
| 5 | 滑动/滚动是否进入首版工具白名单（PRD §6 步骤表与 §9.2 均未列入） | 参考任务若含列表滚动则无法探索 | 首版不加，G0 选参考任务时避开必须滚动的流程 | 产品，G0 前 |
| 6 | checkpoint 频率与磁盘开销 | 恢复粒度与 IO 成本 | 每轮提交轻量账本；完整 checkpoint 在 `checkpoint` 步骤、暂停、高危步骤前后 | MausBot（并与 09 存储章对齐） |
| 7 | 模型摘要失败时的降级 | 4.9 压缩兜底 | 退化为确定性裁剪到硬上限，事件标记 `degraded`，证据不删除；会话历史摘要失败时同理，先丢最旧轮次并递增 `droppedTurns` | Agent 与测试发布工程师 |

## 5. Workflow IR、编译与 Skill

依据：`docs/PRD.md` v3.0（唯一需求来源，下称 PRD）与 `docs/trd/00-CONTRACT.md`（下称契约）。本章定义 Workflow IR、断言与锚点、参数、Trace、编译流水线、Candidate 审查、Skill 包与注册表、相关性选择与自进化，不含实现。

与 04 章的分工：04 定义 Agent Loop 如何消费 Workflow 与 Trace；本章定义这些资产的结构、生成、验证与版本。Workflow 是声明式配置，不是脚本；不允许包含任意代码、Shell 命令或网络请求（PRD §1.1、§6）。

### 5.1 Workflow IR 完整 schema

首版 `schemaVersion: 1`。跨模块类型由 `contracts` 模块以 Zod 定义并在所有写入点校验（PRD §5、契约 §6）；以下类型签名表达字段与约束，最终 Zod schema 由 03 章统一落地。

```ts
type Workflow = {
  schemaVersion: 1;
  id: string;                        // 稳定资产标识，发布后不变
  version: string;                   // SemVer，已发布版本内容不可覆盖（5.8）
  name: string;
  compatibility: Compatibility;
  params: ParamDefinition[];
  steps: WorkflowStep[];             // 非空
  entryAssertions: Assertion[];      // 非空，运行前只读预检
  goalAssertions: Assertion[];       // 非空，终点断言，唯一成功判据
  progressFields: string[];          // 非空、必须是账本已知字段且与任务进展相关（5.4）
  noProgressWindowSteps: number;     // 3–20，默认 5（PRD §6）
};

type Compatibility = {
  platform: 'windows';
  gameProfileRef: GameProfileRef;
  windowMode: ('windowed' | 'borderless')[];          // 至少一项（PRD §0）
  referenceClientArea: { width: number; height: number };
  aspectRatio: string;                                // 如 "16:9"
  dpi: number;
  locale: string;                                     // 游戏语言 + OCR 语言
  screenshotSpace: { width: number; height: number }; // 模板/ROI 与阈值标定所用截图空间（设备章）
  resolutionRange?: { minWidth: number; maxWidth: number; minHeight: number; maxHeight: number };
  gameVersionRange?: string;
};

  action: WorkflowAction;
  preconditions: Assertion[];
  postconditions: Assertion[];
  ledgerWrites: string[];            // readOnly 步骤必须为空（PRD §6.4）
  timeoutMs: number;                 // > 0：执行后在等后置断言的总上限
  maxRetries: number;                // ≥ 0
  backoff: BackoffPolicy;
  sideEffect: SideEffectLevel;
  unattendedAllowed: boolean;
  onFailure: 'retry' | 'branch' | 'skip' | 'stop';   // 默认 stop（PRD §6）
  failureHandler?: WorkflowStep[];   // 仅 onFailure='branch' 时必填，见下方约束
};

```

**字段约束**

| 字段 | 约束 | 依据 |
|---|---|---|
| `schemaVersion` | 整数且等于 1；高于 1 直接拒绝（`CONTRACT_SCHEMA_VERSION_UNSUPPORTED`）；缺失按旧包进入 5.4 只读迁移审查 | PRD §6.4、附录 A |
| `id` / `name` | 非空；`id` 导入后不随来源改名 | 契约 §6 |
| `version` | SemVer；同一 `id@version` 已发布后不得改写内容（5.8） | LY-10 |
| `compatibility` | `windowMode` 非空；锚点与断言阈值必须在该兼容范围内标定；不匹配时在产生副作用前停止或降级为只读预检 | PRD §6.1 |
| `steps` | 非空；嵌套仅在 `branch.cases[].steps` 与 `repeat.body` 中允许 | PRD §6 |
| `entryAssertions` | 非空；失败则本次运行不产生任何输入 | PRD §4.2、§6 |
| `goalAssertions` | 非空；模型自报完成、接口成功、点击已发送都不算成功 | PRD §12.1 |
| `progressFields` | 非空、账本已知字段、与任务进展相关；校验与迁移见 5.4 | PRD §6.4、LY-22 |
| `noProgressWindowSteps` | 3–20，默认 5；缺失或越界返回 `CANDIDATE_INVALID` / `progress_config_invalid` | PRD §6、§6.4 |
| `timeoutMs` | 每个步骤必填且 > 0（PRD 硬规则）；纯控制步骤也被该字段约束 | PRD §6 |
| `maxRetries` | ≥ 0；`onFailure='retry'` 时须 > 0 | PRD §6 |
| `backoff` | `baseMs>0`、`factor≥1`、`maxMs≥baseMs` | 04 §4.5、§4.12 |
| `unattendedAllowed` | `dangerous` 步骤必须为 `false`；Workflow 可无人值守当且仅当全部步骤为 `true` 且不含 `dangerous` 步骤 | PRD §10.1、§11.2 |
| `onFailure` | 默认 `stop`；`skip` 仅允许 `readOnly` / `reversible`；`branch` 必须提供 `failureHandler` | PRD §6 |

> `progressFields` 只要求非空（PRD §6.4）；PRD 的 3–20 范围约束作用于 `noProgressWindowSteps`。若需要给 `progressFields` 设上限，列入 5.12 待决。

**8 种步骤动作**

```ts
type WorkflowAction =
  | { kind: 'assert' }                                             // 检查界面状态，不产生输入
  | { kind: 'click'; target: TargetAnchor }
  | { kind: 'key'; keys: string[] }                                // 白名单按键或组合键
  | { kind: 'waitFor'; pollIntervalMs: number }                    // 等待后置断言成立或 timeoutMs 到期
  | { kind: 'branch'; cases: BranchCase[]; defaultCaseId?: string }
  | { kind: 'repeat'; maxIterations: number; body: WorkflowStep[] }
  | { kind: 'checkpoint'; label: string }
  | { kind: 'abort'; reasonCode: string; message: string };

type BranchCase = { caseId: string; when: Assertion[]; steps: WorkflowStep[] };
```

| 步骤 | 必填字段与约束 | 前置断言 | 后置断言 | 副作用上限 |
|---|---|---|---|---|
| `assert` | 无动作参数；检查内容即后置断言 | 可选 | 必填 | `readOnly` |
| `click` | `target` 按 5.2 解析 | 必填（锚点可见性/界面状态） | 必填（状态变化） | `dangerous`（按目标裁定） |
| `key` | `keys` 属于按键白名单，非空 | 必填（界面状态） | 必填 | `dangerous`（按动作裁定） |
| `waitFor` | `pollIntervalMs > 0`（默认 250ms，估算，待实测） | 可选 | 必填（等待条件） | `readOnly` |
| `branch` | `cases` 非空；`caseId` 分支内唯一；按声明顺序求值，`when` 全真即进入；无匹配且无 `defaultCaseId` 则按 `onFailure` 处理 | 可选 | 可空（由选中分支的首步承接） | 子树最大等级 |
| `repeat` | `maxIterations ≥ 1`；`body` 非空；禁止无界循环；体内 `abort`/`stop` 立即向外传播 | 可选 | 可空（由末次迭代承接） | 子树最大等级 |
| `checkpoint` | `label` 非空；写入恢复点（04 §4.6） | 可选 | 可空 | `readOnly` |
| `abort` | `reasonCode` 属于受控枚举，`message` 非空；以明确原因安全停止 | 可选 | 可空 | `readOnly` |

**通用规则**

- **断言必填矩阵**按上表执行。PRD §6 要求每步含前置与后置断言；`branch` / `repeat` / `checkpoint` / `abort` 四个控制步骤可由子步骤或终止语义承接，属于本章显式解释，列入 5.12 待决 1。
- **执行类步骤（`click` / `key`）的后置断言不得为空**：接口返回成功、点击已发送都不算步骤成功（PRD §5.1-5、§12.1）。
- **容器约束**：`branch` / `repeat` 的 `ledgerWrites` 必须为空，账本写入只发生在叶子步骤；容器的 `sideEffect` 不得低于子树最大等级；容器的 `unattendedAllowed` 不得为 `true` 而存在 `false` 的后代。
- **失败处理步骤**：`failureHandler` 只允许 `readOnly` / `reversible` 步骤，用于诊断与安全回退，防止失败恢复路径引入新的不可逆副作用；步数上限列入 5.12 待决。
- **`stepId`** 由编译器确定性生成（段序号 + 动作摘要），不含语义承诺；导入包不得依赖其含义；重复或缺失即 `CANDIDATE_INVALID`。
- **三层校验**：写入/发布时做结构校验（Zod）；发布前做语义校验（本节 + 5.4）；运行时在执行前做护栏校验（04 §4.4）。任一层失败不得静默降级（契约 §6）。
- **Workflow 的无人值守资格**是派生属性，不是独立字段：调度器与运行入口按步骤聚合判定（PRD §11.2）。

### 5.2 断言与锚点契约

**区域（ROI）**：所有几何量使用 0–1 归一化、相对游戏客户区的 `Region`，绝对屏幕坐标禁止作为定位依据（PRD §6.1）。

```ts

type Assertion =
  | { kind: 'template'; templateId: string; region: Region; threshold: number; timeoutMs?: number; ledgerField?: string; onFailCapture?: DiagnosticCapture[] }
  | { kind: 'ocr'; mode: 'contains' | 'equals' | 'regex'; text: string; region: Region; threshold?: number; timeoutMs?: number; ledgerField?: string; onFailCapture?: DiagnosticCapture[] }
  | { kind: 'pixel'; mode: 'ratio' | 'point'; color: string; region: Region; ratio?: number; point?: { x: number; y: number }; timeoutMs?: number; ledgerField?: string; onFailCapture?: DiagnosticCapture[] }
  | { kind: 'element'; state: 'appears' | 'disappears'; target: TargetAnchor; region?: Region; timeoutMs?: number; ledgerField?: string; onFailCapture?: DiagnosticCapture[] }
  | { kind: 'all' | 'any'; of: Assertion[]; region?: Region; timeoutMs?: number }
  | { kind: 'not'; of: Assertion; region?: Region; timeoutMs?: number };

type TargetAnchor =
  | { strategy: 'template'; templateId: string; region: Region; offset?: { dx: number; dy: number }; threshold: number }
  | { strategy: 'ocr'; text: string; mode: 'contains' | 'equals' | 'regex'; region: Region; offset?: { dx: number; dy: number }; threshold?: number }
  | { strategy: 'normalized'; x: number; y: number }                                  // 0–1，相对客户区
  | { strategy: 'fixed'; x: number; y: number; reviewRef: string };                    // 仅经用户审查的固定坐标回退
```

**断言类型**（PRD §6.2）：

| 类型 | 字段与语义 | 约束 |
|---|---|---|
| `template` | `templateId` 指向 Workflow 依赖中的模板资源；`threshold` 为最小置信度 | 模板资源、阈值、参考截图空间随包校验（PRD §6.2） |
| `ocr` | `contains` / `equals` / `regex`；`text` 为匹配文本；`threshold` 为可选的识别置信度下限 | OCR 语言包属于依赖；`regex` 仅允许受限子集，评估超时即判失败（待实测） |
| `pixel` | `ratio`：区域内目标颜色像素比例 ≥ `ratio`；`point`：指定点颜色匹配 | 用于状态色，不替代文本/模板断言的语义判断 |
| `element` | 元素 `appears` / `disappears`，元素用 `TargetAnchor` 描述 | 等待上限由 `timeoutMs` 或步骤 `timeoutMs` 决定 |
| `all` / `any` / `not` | 组合断言 | 组合节点的 `region` 编译期规范化为子节点包围盒，运行时不推断 |

**规则**

- **叶子断言必须带 `region`**；组合节点可省 `region`，但编译产物中必须已规范化，运行时不做几何推断。
- **每条断言必须记录搜索区域、阈值、超时与失败诊断字段**（PRD §6.2）：`region`、`threshold`、`timeoutMs`、`onFailCapture` 共同构成失败诊断输入。
- **`ledgerField` 可选**：声明该断言结果写入哪个状态账本字段；字段必须存在于账本契约。5.4 的进展关联校验只使用 `goalAssertions[].ledgerField` 与副作用步骤的 `ledgerWrites`/断言 `ledgerField`。
- **锚点解析顺序**（PRD §6.1）：① 模板或 OCR 锚点 + 相对偏移 → ② 归一化坐标 → ③ 经用户审查的固定坐标。`fixed` 锚点必须携带 `reviewRef`（审查记录），编译器不得静默产出未审查的固定坐标。
- **参考基准统一在 `compatibility` 声明**（参考客户端尺寸、DPI、语言、截图空间），每个锚点另带自己的搜索区域、模板资源与阈值，避免逐锚点重复环境字段。
- **兼容性门禁**：分辨率或语言超出兼容范围时，运行时必须在产生副作用前停止或降级为只读预检（PRD §6.1）。跨分辨率容差与跨 aspect 行为列入 5.12 待决。
- **正则安全**：`regex` 模式只允许线性时间安全的子集；评估设超时，超时与编译失败同等处理（判定失败并记录诊断）。具体子集与超时值待实测。

### 5.3 参数与变量

参数只能使用声明过的类型（PRD §6.3）；运行时变量只能由断言结果、计数器和参数产生，不允许任意表达式求值。

```ts
type ParamDefinition = {
  key: string;
  type: 'string' | 'integer' | 'boolean' | 'enum' | 'duration';
  required: boolean;
  default?: string | number | boolean;
  range?: { min?: number; max?: number };   // integer / duration
  enumValues?: string[];                    // enum
  description?: string;
};

type ParamValues = Record<string, string | number | boolean>;
```

| 类型 | 校验 |
|---|---|
| `string` | 长度与空值按 `required`；不允许承载密码、令牌等密钥（PRD §10.3） |
| `integer` | 整数；`range.min/max` 闭区间 |
| `boolean` | 布尔值 |
| `enum` | 必须属于 `enumValues` |
| `duration` | 非负整数毫秒；`range` 约束上下限 |

**默认值与覆盖优先级**

1. 运行请求（GUI / CLI / 调度共用 `RunRequest.params`）显式传入的值；
2. `ParamDefinition.default`；
3. `required=true` 且无默认值的参数缺失 → 运行开始前拒绝，返回 `CONTRACT_PARAM_INVALID`，不产生任何输入。

类型校验在 Candidate 发布前与运行开始时各做一次；运行中参数不可变。

**变量作用域**

- 只存在三类变量：参数值、具名断言结果（最近一次求值）、`repeat` 迭代计数器。
- 变量引用仅允许出现在白名单位置，以 `{ "$param": "<key>" }` 形式绑定：`ocr.text`、`repeat.maxIterations`、`abort.message`、步骤 `timeoutMs`（仅 `duration` 参数）。其他字段禁止插值。
- 不允许字符串拼接、算术表达式、脚本或环境变量读取。模型输出与 Skill 正文都不能定义变量。
- 参数与变量值进入 Trace 前须过敏感字段检查；密钥类值不得进入资产、Trace 或日志（PRD §10.3、LY-16）。

### 5.4 `progressFields` 校验与迁移

`progressFields` 是已发布 Workflow 的必填非空声明，列出参与无进展检测的状态账本字段名（PRD §5.1、§6、§6.4）。运行时只看这些字段；`waitFor`、加载等待与 `interrupted` 步骤不计入无进展步数（04 §4.5）。

**校验规则**

```ts
type ProgressValidation =
  | { ok: true; progressFields: string[]; noProgressWindowSteps: number }
  | { ok: false; code: 'CANDIDATE_INVALID';
      detail: 'progress_fields_missing' | 'progress_config_invalid';
      subReason?: 'missing' | 'empty' | 'unknown_field' | 'unrelated' };
```

| 情况 | 返回 | 子原因 | 处置 |
|---|---|---|---|
| 字段缺失（旧资产/旧包） | `CANDIDATE_INVALID` / `progress_fields_missing` | `missing` | 只读迁移审查，不发布、不运行、不调度 |
| 为空数组 | 同上 | `empty` | 同上 |
| 含账本契约中不存在的字段 | 同上 | `unknown_field` | 同上 |
| 与任务进展无关联（见下） | 同上 | `unrelated` | 同上 |
| `noProgressWindowSteps` 缺失或不在 3–20 | `CANDIDATE_INVALID` / `progress_config_invalid` | — | 同上 |
| `schemaVersion` 高于当前支持 | `CONTRACT_SCHEMA_VERSION_UNSUPPORTED` | — | 直接拒绝，不猜测迁移 |
| `schemaVersion` 缺失 | 按旧包处理 | `missing` | 同一只读审查流程 |

**关联校验（可计算）**（PRD §6.4）：

- 目标字段集 `T = { a.ledgerField | a ∈ goalAssertions, a.ledgerField 存在 }`；
- 副作用字段集 `S = ⋃ { step.ledgerWrites ∪ step.preconditions[].ledgerField ∪ step.postconditions[].ledgerField | step.sideEffect ≠ "readOnly" }`；
- 旧资产缺少 `ledgerWrites` 时按空数组处理；
- `readOnly` 步骤的 `ledgerWrites` 必须为空；
- 通过条件：`progressFields ∩ (T ∪ S) ≠ ∅`。仅声明当前页面、时钟、动画状态等与目标和副作用无关的字段不通过。

**建议字段生成**（编译器，PRD §5.1、§6.4）：候选按证据强度排序，并附证据计数进入审查卡：

1. `goalAssertions[].ledgerField`（目标直接相关，最强）；
2. 副作用步骤的 `ledgerWrites` 及其前置/后置断言的 `ledgerField`；
3. Trace 中变化频率高的账本字段（按值发生变化的次数排序，要求跨至少 2 个步骤出现）；
4. 当前观察中出现的页面类字段。

建议只是建议：用户必须在 Candidate 审查卡中确认或修改后才能发布。编译器无法给出建议且用户未选择时，按上表拒绝；不得静默补字段。

**旧资产与导入迁移**（PRD §4.4、§6.4）：

- 导入旧包只生成**只读迁移审查卡**，不写入已发布资产，不修改导入原件；审查卡展示资产标识、版本、拒绝子原因、建议字段及证据来源。
- 本地已发布旧资产在升级检查中被发现不合格时，标记为待迁移并转为只读：保留查看、导出与回滚，禁用运行与调度。
- 用户确认或修改后生成**新的 Candidate**，经正常验证后发布为新版本；不覆盖旧版本、不静默补字段。
- 没有可用 Trace 或编译器无法建议时，用户只能从状态账本契约中手动选择，或重新录制、重新编译。

**已发布 Workflow 的升级检查**纳入 `AssetStore` 打开资产时的校验路径；`noProgressWindowSteps` 与 `progressFields` 任一不合格都会使运行与调度被禁用（LY-22）。

### 5.5 Trace 契约

Trace 是一次运行或录制的完整证据，只追加、不改写（PRD §1.1、§7.1）。帧以文件存储，Trace 只保存引用与校验和；截图引用内容寻址，同一帧只存一份。

```ts
type Trace = {
  schemaVersion: 2;                   // v1 只读（§3.15）
  traceId: string;
  source: 'exploration' | 'recording' | 'replay' | 'probe';
  gameProfileRef?: GameProfileRef;    // 窗口模式必填；work 缺省（§3.9A）
  goal?: { text: string; taskGoalType: string; goalAssertions: Assertion[] }; // work 的 goalAssertions 为空
  env?: EnvFingerprint;               // 窗口模式必填；字段由 06 章固定
  workspace?: WorkspaceContext;       // work 必填；窗口模式缺省
  startedAt: string;
  endedAt?: string;
  result: 'success' | 'failure' | 'aborted' | 'budget_exhausted' | 'incomplete';
  steps: TraceStep[];
  modelCalls: ModelCallRecord[];     // 录制时为空
  userMarks: UserMark[];
  retention: { pinned: boolean; referencePins: string[] }; // 最近 20 次轮换不得删除 referencePins 非空的 Trace
};

type TraceStep = {
  seq: number;
  workflowStepId?: string;           // 复跑时关联 Workflow.stepId
  startedAt: string;
  durationMs: number;
  beforeFrame?: FrameRef;            // 窗口模式必填；work 缺省
  afterFrame?: FrameRef;
  action: RecordedAction;
  assertionResults: AssertionResult[];
  ledgerDiff?: Record<string, { from: unknown; to: unknown }>; // 供 5.4 建议与诊断
  /** 通用执行动作的审计字段（v1.12）：命令、路径、退出码与授权引用。 */
  hostAction?: {
    kind: 'launchApp' | 'shell' | 'readFile' | 'writeFile' | 'applyPatch' | 'deletePath'
        | 'movePath' | 'makeDir' | 'searchFiles' | 'listDir'
        | 'osClick' | 'osKey' | 'clipboardRead' | 'clipboardWrite';
    command?: string;                 // shell 命令原文
    path?: string;                    // 文件动作目标
    to?: string;                      // movePath 目标
    exitCode?: number;                // shell 退出码；超时被杀时缺省
    sideEffect: SideEffectLevel;
    authorizationRef?: string;
  };
  /** 该步工具结果（v1.12）：尾部摘要 + artifact 引用；恢复与多轮历史从 Trace 派生。 */
  toolResult?: ToolResult;
  status: 'success' | 'failed' | 'interrupted' | 'skipped';
  modelTextRef?: string;             // 模型原文引用，仅探索
};

  height: number;
  space: 'screenshot';               // 截图空间，非屏幕坐标
  kind: 'full' | 'crop';
  region?: Region;
  capturedAt: string;
};

type RecordedAction = {
  kind: 'tap' | 'key' | 'wait' | 'queryState' | 'screenshot' | 'fetchEvidence' | 'done';
  target?: { strategy: 'normalized' | 'template' | 'ocr'; x?: number; y?: number; templateId?: string; text?: string; region?: Region };
  keys?: string[];
  until?: Assertion[];
  sideEffect: SideEffectLevel;
  reason?: string;                   // 模型一句理由，仅探索
};

type ModelCallRecord = {
  callId: string;
  purpose: 'act' | 'summarize' | 'repair' | 'evolve';
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;   // Issue #47：provider 报告的缓存读取
    cacheWriteTokens?: number;  // Issue #47：provider 报告的缓存写入
  };
  estimatedInputTokens?: number; // Issue #47：调用前确定性估算
  cache?: { mode: 'cache_control' | 'prompt_cache_key' | 'none'; status: 'hit' | 'miss' | 'unsupported' };
  cost?: number | null;
  at: string;
};
type UserMark = { seq: number; mark: 'success' | 'failure' | 'dangerous'; note?: string };
```

**一次运行与一次录制的差异**（PRD §7.1）：

| 维度 | 探索运行 | 人工录制 |
|---|---|---|
| 决策者 | 模型 | 人 |
| `steps[].action.reason` / `modelTextRef` | 有 | 无 |
| `modelCalls` | 有（含工具调用、token、费用估算） | 空数组 |
| `goal` | 探索目标与终点断言 | 需要用户标记成功并附终点断言，否则编译时 `goal_not_verified` |
| `userMarks` | 用户可标成功/失败/危险步骤 | 同一机制，危险步骤必须标注 |
| 编译器消费 | 是（5.6） | 是（5.6） |
| 复跑 Trace | 只用于运行报告、统计与 Canary，不参与编译 | 同左 |

**其他规则**

- 截图以内容哈希去重；Trace 文件只存 `FrameRef` 与 `AssertionResult`，不得内嵌图片数据。
- 用户固定保留的 Trace 不受 20 次滚动清理影响；用户可立即删除（PRD §7.1）。
- Trace 为证据、日志为运维记录，两者分离（契约 §8）；Trace 不记录密钥（NFR-06、LY-16）。

### 5.6 编译流水线

编译器按“确定性规则先行、模型辅助标注”的顺序工作（PRD §7.2），是一个带拒绝码的纯函数：

```ts
interface Compiler {
  compile(trace: Trace, opts: CompileOptions): CompileResult;
}

type CompileOptions = {
  compilerVersion: string;          // 等价判定的作用域之一
  assist: 'off' | 'annotations_only'; // 模型只允许产出展示名称/断言建议标注，不进入可执行字段
};

type CompileResult =
  | { ok: true; candidate: WorkflowCandidate; report: CompileReport }
  | { ok: false; code: RejectionCode; detail: string; report: CompileReport };
```

**流水线步骤**（PRD §7.2）：

1. **稳定界面状态切分**：以帧哈希与断言/账本签名为边界，合并连续无变化或仅动画变化的截图；选取以 `goalAssertions` 成立收尾的段；有多段成功路径时取最后一次成功段。
2. **等待与重复截图合并**：连续等待合并为一个 `waitFor`；重复截图只保留状态变化点；合并规则必须确定性。
3. **锚点生成**：为每个动作生成模板/OCR 锚点 + 相对偏移，或归一化坐标；无法相对化（只有绝对坐标）→ `CANDIDATE_INVALID` / `anchor_not_found`。
4. **断言候选生成**：动作前后帧对比生成前置与后置断言候选；`click` / `key` 必须有非空后置断言；候选阈值与区域写入 Workflow。
5. **分支与不确定步骤识别**：识别弹窗、加载、重试与可选步骤，生成有限 `branch`；无法判定的步骤标记为不确定项进入审查，不静默编造。
6. **副作用标注与输出**：标注四级副作用与 `unattendedAllowed`；输出 Candidate、编译报告与拒绝码。`dangerous` 步骤缺授权语义时按 5.7 审查处理。

**动作映射**（探索/录制 → Workflow）：

| Trace 动作 | Workflow 步骤 |
|---|---|
| `tap` | `click`（锚点按 5.2 解析） |
| `key` | `key` |
| `wait` | `waitFor` |
| `queryState` / `screenshot` / `fetchEvidence` | `assert` 或 `checkpoint`（只读） |
| `done` | 不生成步骤；终点由 `goalAssertions` 判定 |
| 人工危险操作 | 对应步骤 + 用户标记的 `dangerous` 副作用 |

**同一 Trace 两次编译等价的判定口径**（PRD §7.2、LY-05）：

- **规范化**：坐标保留 4 位小数，时长按 100ms 量化，阈值保留 2 位小数（估算）；对象键排序、数组顺序固定；剔除时间戳、模型原文、费用与展示名称。
- **确定性标识**：`stepId` 由“段序号 + 动作摘要”生成；`candidateId` 由 `traceId + compilerVersion + executableHash` 派生；同一输入重复编译对资产库幂等。
- **可执行哈希**：`executableHash = sha256(canonical JSON of 可执行字段)`。两次编译等价当且仅当 `executableHash` 相同。
- **模型辅助标注隔离**：`assist='annotations_only'` 时，模型产出的名称与说明存入 `annotations[]` 并带来源，不参与 `executableHash`；可执行部分必须与 `assist='off'` 的编译结果一致。模型建议不得绕过结构校验与用户审查（PRD §7.2 末段）。
- **测试钩子**：`npm run accept:compile` 对同一 Golden Trace 编译两次并断言哈希相同；对篡改过的 Trace 断言哈希变化或返回拒绝码。

**拒绝码全表**（PRD §7.3；首版只有 5 个顶层码，细分原因在 `detail`）：

| 拒绝码 | 含义 | `detail`（PRD 原文 + 本章补充） | 处置 |
|---|---|---|---|
| `TRACE_INSUFFICIENT` | Trace 不足以生成可验证步骤 | `incomplete`、`goal_not_verified`、`state_not_repeatable`；本章补充：`action_unstructured`、`no_success_segment`、`ambiguous_segment` | 保留 Trace 与编译报告；不生成 Candidate；提示重新录制或重新探索 |
| `CANDIDATE_INVALID` | Candidate 结构或断言不合法 | `anchor_not_found`、`assertion_ambiguous`、`edit_budget_exceeded`、`rejected_direction_repeat`、`progress_fields_missing`、`progress_config_invalid`；本章补充：`region_missing`、`postcondition_missing`、`duplicate_step_id`、`container_constraint_violation`、`variable_unbound`、`evidence_ref_missing` | 保留 Candidate 为已拒绝并记录原因；Trace 不删除；修正后新 Candidate |
| `AUTHORIZATION_REQUIRED` | 危险动作缺用户授权 | `dangerous_step_unconfirmed` | 进入危险动作确认卡；未授权不得发布或运行（PRD §10.1） |
| `ENVIRONMENT_UNSUPPORTED` | 环境不满足运行条件 | `capture_unavailable`、`input_not_accepted`、`input_requires_elevation`、`window_mode_mismatch`、`workspace_unavailable` | 按 8.2 降级或停止；不得把不可用环境写成可运行资产 |
| `BUDGET_EXCEEDED` | 模型或探索预算耗尽 | `model_budget_exceeded`、`step_budget_exceeded` | 进入 `BudgetExhausted`；Trace 必须完整保留（LY-04） |

`progress_fields_missing` 的子原因 `missing` / `empty` / `unknown_field` / `unrelated` 写入诊断与审查卡，但不新增顶层码（PRD §6.4）。本章补充的 `detail` 值冻结前必须在 §3.14 登记；顶层码不扩。

### 5.7 Candidate 与审查

Candidate 是编译、修复、进化、迁移的共同产出形态；所有模型补丁只能进入 Candidate，不能直接发布（PRD §1.2、§5.1）。

```ts
type WorkflowCandidate = {
  schemaVersion: 1;
  candidateId: string;
  candidateType: 'workflow' | 'skill';
  origin: 'compile' | 'repair' | 'evolution' | 'migration';
  baseRef?: { id: string; version: string; contentHash: string };  // 修订/修复的基准版本
  proposed: unknown;                 // Workflow 或 Skill 包负载，按 candidateType 校验
  diff: JsonPatchOp[];               // RFC 6902，路径限定在负载白名单子树
  evidence: EvidenceRef[];           // Trace 步骤、帧、用户反馈
  compileReport?: CompileReport;
  validation?: {
    runs: number;
    passRate: number;
    performedAt?: string;
    status?: 'passed' | 'failed' | 'cancelled' | 'timeout';
    attempts?: {
      attempt: number;
      runId: string;
      startedAt: string;
      finishedAt: string;
      outcome: 'passed' | 'failed' | 'cancelled' | 'timeout';
      terminal?: 'Done' | 'Failed' | 'Aborted' | 'BudgetExhausted';
      modelCalls: number;
      steps: number;
      tracePath?: string;
      errorCode?: string;
      detail?: string;
    }[];
  };
  uncertainty: UncertaintyFlag[];    // 不确定步骤、回退锚点、歧义断言
  canary?: CanaryResult;             // 仅 Skill
  badges: ReviewBadge[];
  status: 'draft' | 'verifying' | 'ready_for_review' | 'published' | 'rejected';
  createdAt: string;
};

type UncertaintyFlag = { stepId: string; kind: 'fallback_anchor' | 'ambiguous_assertion' | 'optional_step' | 'dynamic_value'; note: string };
type ReviewBadge = 'not_golden_validated' | 'canary_insufficient' | 'canary_insufficient_with_overlap' | 'migration_read_only';
```

**审查卡**（Candidate schema + 证据包，PRD §11.1）：

- 展示步骤、断言、副作用等级、`progressFields`、危险动作、与基准版本的 diff、证据引用与不确定项；
- **必须显示“此候选未经 Golden 评测集验证”**（PRD §9.4-5）；Skill Canary 为“证据不足且存在重叠”时，单独显示该警告，不得只显示普通“证据不足”；
- 迁移审查卡固定只读：不可发布、不可运行、不可调度，只可查看、导出与回滚（5.4）；
- 发布/拒绝必须由用户确认，发布生成新版本；拒绝写入拒绝历史（Skill 用于 5.10 的相似度拦截）。

**验证与发布**：Candidate 必须通过 5.6 的结构与语义校验；发布前由验证执行器（应用层 `validateCandidate`）按 Workflow 的 goal/断言/预算连续复跑 ≥3 次，逐次记录结果、Trace、时间与 `modelCalls`，任一次失败 `passRate<1`，取消/超时分别记为 `cancelled`/`timeout`。GUI 发布前自动调用执行器；CLI `review --runs --pass-rate` 已移除，手填数字不再进入验证记录。发布门只认逐次证据齐全的 `status=passed`，不能跳过。验证失败保留旧版本继续可用，Candidate 保持不变（PRD §4.3）。

**diff 约束**：路径不得指向 `permissions`、`version`、`schemaVersion` 等元数据字段；企图扩大权限的 diff 直接 `CANDIDATE_INVALID`（PRD §9.4-2）。

### 5.8 Skill 包与注册表

Skill 是模型读取的文本资产：`SKILL.md` 正文 + 清单 + 可选静态资源；首版权限固定为只读文本，不执行包内脚本（PRD §1.1、§9.3）。

**包结构**（Agent Skills 风格，清单为唯一权威）：

```text
<skill-id>/
  manifest.json      # SkillManifest
  SKILL.md           # 正文；YAML frontmatter 若存在仅供展示，冲突时以 manifest 为准
  assets/            # 可选静态资源：文本、图片
  CHECKS.json        # 文件清单、sha256、包校验和
```

```ts
type SkillManifest = {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  applicableGames: string[];     // 空数组或 ["*"] 表示通用
  taskGoalTypes: string[];       // 空数组或 ["*"] 表示通用
  tags: string[];
  keywords: string[];
  version: string;               // SemVer
  author: string;
  permissions: 'readOnlyText';   // 首版唯一取值
  assets?: Array<{ path: string; sha256: string; kind: 'text' | 'image' }>;
};
```

**注册表**（固定名 `SkillRegistry`，契约 §4）：

```ts
interface SkillRegistry {
  list(query: SkillListQuery): SkillSummary[];
  get(id: string, version?: string): SkillPackage;          // 缺省取当前已发布版本
  select(query: SkillQuery): RelevanceDecision;             // 5.9
  publish(candidate: SkillCandidate, review: ReviewRecord): PublishedRef;
  rollback(id: string, toVersion: string): PublishedRef;    // 一键恢复旧版本为当前版
  archive(id: string): void;
  import(pack: PackageFile): ImportResult;                  // 只生成待审查记录，不自动发布
  export(id: string, version: string): PackageFile;
  recordStrength(event: StrengthEvent): void;               // 5.10，只记录不决策
}
```

**版本与回滚**（LY-10）：

- 已发布版本内容不可变：`<id>/<version>` 文件永不覆盖；版本身份以内容哈希为准；同一哈希重复发布幂等，同一版本不同哈希返回 `SKILL_VERSION_CONFLICT`。
- 发布状态与当前版本指针保存在元数据中；资产文件经 `AssetStore` 原子写入（临时文件 + 原子替换，NFR-04）。
- 回滚 = 切换当前版本指针，不删除中间版本；Workflow 与 Skill 共用同一版本语义。
- 归档 = 从选择候选中排除，历史版本仍可查看、导出与回滚。

**导入导出与包信任**（PRD §4.4、§10.2、LY-14）：

- 单文件包：zip 容器，含 `manifest.json`、负载、`CHECKS.json`、兼容范围、依赖清单；Workflow 包另含危险步骤清单。
- 导入依次校验：结构（Zod）→ 校验和 → 权限 → 兼容性 → 依赖（OCR 语言包、模板资源、阈值）。任一步失败不写入已发布资产。
- **校验和只证明文件未损坏，不证明作者可信**；导入界面必须展示来源、权限、危险步骤、依赖与兼容范围（PRD §10.2）。
- 导入不自动运行，不自动授予危险动作权限；首次运行前执行只读预检，预检失败不写入已发布资产（PRD §4.4）。
- 旧包缺少或误填 `progressFields` / `noProgressWindowSteps` 时走 5.4 只读迁移审查，不直接发布、运行或调度。
- 首版不执行包内脚本，不允许包声明任意文件、网络或进程权限；签名机制后置，签名只证明发布者身份，不自动授予运行权限（PRD §10.2）。

**错误码**：包结构/权限/资源非法 → `SKILL_PACKAGE_INVALID`；版本冲突 → `SKILL_VERSION_CONFLICT`；校验和不符 → `STORE_CHECKSUM_MISMATCH`（04 章已登记）。以上冻结前必须在 §3.14 登记。

### 5.9 相关性选择

Skill 选择由确定性相关性排序完成，不由模型自由挑选，不使用向量相似度（PRD §9.3）。查询上下文固定为：游戏档案 ID、任务目标类型、用户目标文本。

**硬过滤**（先于评分）：

| 条件 | 处置 |
|---|---|
| 非已发布或已归档 | 排除 |
| 权限不是 `readOnlyText` | 排除（首版不会出现，防御性校验） |
| 声明了适用游戏且不含当前游戏、未声明通用 | 排除 |
| 声明了任务目标类型且不含当前类型、未声明通用 | 排除 |
| 同一 Skill 多版本 | 只有当前已发布版本参与排序 |

**评分**（`relevanceScore`，0–1）：

```text
gameScore  = 0.35 精确匹配当前游戏 | 0.15 通用（applicableGames 为空或 ["*"]）
taskScore  = 0.30 精确匹配当前任务类型 | 0.10 通用或未声明
termScore  = 0.35 × |命中词项| / |用户目标词项|        （用户目标无词项时为 0）
total      = gameScore + taskScore + termScore
```

**词项切分（确定性）**：Unicode 小写；标点和符号替换为空格；ASCII 字母数字连续序列为一个词项；连续 CJK 字符生成全部相邻二字组，单个 CJK 字符生成自身。两侧词项集合去重后取交集作为命中词项。名称、描述、标签、关键词使用同一规则切分。

**选择与平局**：取总分最高且 ≥ 0.30 的 Skill 加载正文；无候选达到阈值时不加载任何 Skill。平局依次比较 `gameScore`、`taskScore`、`termScore`，仍相同则按 Skill ID 字典序升序。`strength`、衰减值、作者与版本号不参与总分或平局（PRD §9.3）。

**用户覆盖**：用户显式指定 Skill 时记为“用户覆盖”，加载指定 Skill，不冒充相关性选择结果；审计日志分别记录覆盖行为与排序结果。

**审计日志（可复算）**（LY-09）：每次选择写入以下字段，任一审计者可离线重算：

- 查询上下文：`gameProfileRef`、`taskGoalType`、`userGoalText`；
- 规范化词项：`userTokens`（排序后）与每个候选的 `matchedTerms`、`userTokenCount`；
- 全部候选：Skill ID、版本、硬过滤结果与排除原因、三项分量分、总分；
- 平局判定路径：参与平局的候选序列与比较结果；
- 最终选中 ID 或“无选择”；
- `strength` 快照（记录，但不参与决策）。

```ts
type SkillQuery = { gameProfileRef: GameProfileRef; taskGoalType: string; userGoalText: string; explicitSkillId?: string };

type RelevanceDecision = {
  selectedSkillId: string | null;
  candidates: Array<{
    skillId: string; version: string;
    hardFilter: 'passed' | 'unpublished' | 'archived' | 'permission' | 'game_mismatch' | 'task_mismatch';
    gameScore: number; taskScore: number; termScore: number; total: number;
    matchedTerms: string[]; userTokenCount: number;
    strengthSnapshot: number;
  }>;
  threshold: 0.30;
  tieBreakPath: string[];
  userOverride: boolean;
  auditId: string;
};
```

**加载边界**：模型只接收排序结果与被选中 Skill 的正文；未选中的 Skill 正文不加载。Skill 内容视为不可信输入，不能覆盖系统权限、预算和危险动作策略（PRD §9.3）。

### 5.10 自进化

Skill 自进化只能提出候选，不能绕过证据与审查直接修改已发布版本（PRD §9.4）。机制借鉴 skillmem / xskill / EvoSkill / SkillOpt 的设计，存储与检索按灵弈自身资产库实现，不直接集成。

**触发与门槛**（PRD §9.4）：

- 触发来源：探索发现可复用新路径；失败诊断定位到方法缺失/判断错误/过时经验；用户明确纠正或接受修复；同一绕行/弹窗处理/失败模式重复出现。
- 门槛：用户明确纠正可单次触发；模型自行归纳至少 2 条独立 Trace，或 1 条失败 Trace + 1 次已验证修复；单次偶然成功不得写成通用规则。
- 输出只能是：新建、修订、合并、拆分、标记过时待删除，或“不进化”及理由；每次提案附证据包（来源 Trace、结果标签、用户反馈、diff、预期收益、可能回归面）。
- 只沉淀可复用方法、边界与判断条件；账号、密钥、一次性活动日期、单局状态等情景事实不得写入 Skill；补丁不得包含具体坐标或账号状态（PRD §9.4）。

**编辑预算与拒绝历史**（PRD §9.4-2、§9.4-3）：

```ts
type AtomicEdit = { section: string; op: 'add' | 'replace' | 'remove' | 'move'; path?: string; normalizedText: string };

type SkillCandidate = {
  schemaVersion: 1;
  candidateId: string;
  skillId: string;
  baseVersion: string;
  kind: 'create' | 'revise' | 'merge' | 'split' | 'obsolete' | 'no_evolution';
  edits: AtomicEdit[];                 // 最多 4 处
  evidence: EvidencePackage;
  expectedBenefit: string;
  regressionSurface: string[];
  canary?: CanaryResult;
  status: 'queued' | 'active' | 'ready_for_review' | 'published' | 'rejected' | 'shelved';
  rejectionHistoryRefs: string[];
};
```

- **编辑预算**：单次 diff 最多 4 处原子编辑；超过则整份 Candidate 以 `CANDIDATE_INVALID` / `edit_budget_exceeded` 拒绝，要求拆分或重新生成；不得静默截断。
- **拒绝历史相似度**：把新旧 diff 规范化为原子编辑序列（章节、操作类型、规范化文本），相似度 `1 - 编辑距离 / max(新序列长度, 历史序列长度)`。与任一已拒绝候选相似度 **大于 0.80** 时拦截，返回 `CANDIDATE_INVALID` / `rejected_direction_repeat`、命中的历史 Candidate ID 与拒绝原因；**不高于 0.80** 放行并记录最近历史候选及相似度供审计。
- **证据可追溯**：证据包必须为每处 diff 修改点列出直接支持的 Trace ID 与步骤 ID 或用户反馈 ID；缺失即 `CANDIDATE_INVALID` / `evidence_ref_missing`（LY-17）。

**Canary 对比**（PRD §9.4-4）：

- 不在真实账号流量上做 A/B；在最近 3 条同类 Trace 上离线对比新旧 Skill 的预期探索步数与失败风险，条件允许时可在只读或低风险任务上试用。
- “同类 Trace”：同一游戏档案、同一任务目标类型、`entryAssertions` 兼容，三者同时匹配。
- **证据隔离**：含提案证据步骤的整条 Trace 不得进入 Canary 样本。先排除证据 Trace，再取最近 3 条同类 Trace；记录证据 Trace ID、Canary Trace ID 与重叠检查结果。
- 隔离后不足 3 条时不下胜负结论：若不排除也凑不满 3 条 → “证据不足”；只有把证据 Trace 算进来才凑满 3 条 → “证据不足且存在重叠”，审查卡单独标注，不得呈现为有效 Canary。
- **同一 Skill 任意时刻最多一个活跃 Canary 候选**：活跃包括 Canary 待运行、Canary 完成但用户审查未结束。新候选只能排队，不得运行 Canary 或进入审查；审计记录每个候选使用的 Trace ID、与历史候选复用的 Trace ID 数量与排队原因。复用数量只审计、不设硬阈值；单一活跃候选是硬约束。
- 对比信号：探索步数、复跑成功率、用户是否手动纠正；不使用交互 UX 分数。

```ts
type CanaryResult = {
  status: 'not_run' | 'insufficient_evidence' | 'insufficient_evidence_with_overlap' | 'completed';
  evidenceTraceIds: string[];
  candidatePoolTraceIds: string[];
  canaryTraceIds: string[];
  overlapTraceIds: string[];
  metrics?: { oldExplorationSteps: number; newExplorationSteps: number; oldReplayPassRate: number; newReplayPassRate: number; userCorrections: number };
  verdict?: 'new_better' | 'old_better' | 'inconclusive';
};
```

**审查与发布**：展示 diff、证据、探索性 Canary 结果及隔离状态；Canary 不作发布门。首版不自动发布，用户确认后才生成新版本；确认界面必须显示“此候选未经 Golden 评测集验证”。发布后失败率上升时一键回滚，并把该候选标记为已拒绝、写入拒绝历史（PRD §9.4-6）。

**strength 与预算**（PRD §9.4）：

- `strength` 初始参数（待真实数据校准）：复跑后置断言通过 +0.15、用户确认接受 +0.15、应用后复跑失败 ×0.7；长期未使用按 Ebbinghaus 衰减，`pinned` 豁免。
- **首版 strength 只记录、不决策**：不参与相关性排序、不触发自动归档，只在界面展示并积累校准数据。
- 同一 Skill 一次会话内最多生成 1 个候选；跨会话仍受单一活跃 Canary 约束；无新证据不重复改写；正文长度上限列入 5.12。

**三类门控注入测试**（PRD §9.4 末段，LY-18）：

1. **相关性与 strength**：构造 Skill A 分量分 0.35 / 0.30 / 0.21，总分 0.86，`strength=0.3`；Skill B 为 0.15 / 0.10 / 0，总分 0.25，`strength=0.8`。必须选 A，且审计可复算两组分量分；交换二者 strength 后选择不变。
2. **拒绝历史**：注入与历史被拒候选相似度 >0.80 的新候选 → 必须拦截并返回命中 ID；注入 ≤0.80 的候选作为负对照 → 必须放行。
3. **编辑预算**：注入 6 处原子编辑的候选 → 必须整份拒绝，不得截断、发布或生成半成品版本。

### 5.10A v1.1 Workflow 与 Skill 闭合规则

- 步骤执行语义以状态表为准：`failureHandler` 成功后原步骤记失败并按 `onFailure` 决定继续或停止，不得默认重试；`maxRetries>0` 仅与 `onFailure='retry'` 组合合法；容器 timeout 覆盖整棵子树；容器重试前必须检查子树是否含已发送的不可逆/危险步骤，含则禁止自动重试。
- 每类断言定义必填字段、取值范围、坐标系、颜色格式与容差、失败诊断；Workflow 必须声明模板资源依赖，`templateId` 只能解析到包内已哈希资源。
- 参数绑定使用 `ParamBinding<T>` 判别联合并逐字段列出允许位置；绑定后仍按目标字段 schema 校验。敏感参数不得写入 Trace、日志或 Candidate。
- 状态账本字段注册表是 `progressFields` 的唯一合法来源；关联集递归收集 branch/repeat/failureHandler 子树。页面、时钟、动画字段不能单独通过关联校验。
- Trace 保存 `entryAssertions`、Workflow 引用与 GameProfileRef。被未决 Candidate、活跃/排队 Canary、诊断包或待确认副作用引用的 Trace 与帧不得轮换删除；终态后才释放引用保护。
- Candidate 使用判别联合区分 Workflow 与 Skill；迁移候选使用不可发布状态，不靠 badge 阻断。发布前验证方式、次数、通过率、设备边界与证据字段在 §8 定义，未达标统一生成 `publishBlockers`。
- `SkillManifest` 增加 `keywords: string[]`，与名称、描述、tags 一并进入词项匹配；包文件清单、路径规范化、哈希覆盖范围与资源类型必须校验，脚本资源不得执行。
- 相关性审计保存查询上下文、规范化用户词项、候选词项集合或清单哈希、硬过滤结果与分量分；用户覆盖不得加载未发布、已归档或游戏不匹配 Skill。切分、字段边界与浮点平局比较固定为确定性算法。
- `strength` 定义存储字段、事件幂等键、归属 Skill 版本、初始值、上下限、衰减公式与 pinned 来源；首版不参与决策，但必须可复算。
- 进化输出按 create/revise/merge/split/obsolete/no-op 分别定义字段；原子编辑规范化、序列对齐与替换/移动成本固定后，0.80 相似度阈值才可验收。
- Canary 首版只是探索性对比，辅助用户审查，不作发布门，也不宣称有效性证明。每个指标定义数据来源与公式；`entryAssertions` 兼容谓词、最近 3 条排序键、verdict 阈值、排队持久化与搁置释放条件必须完整。证据不足时只报证据不足，不下胜负结论。Golden 集建立后，候选须在 held-out 集严格改善且无安全回归，才可作为发布门证据。
- 编译等价固定 canonical executable payload 字段清单与模板资产契约；验收同时检查两次编译等价和 Golden Trace 的步骤/断言正确性，不能只验哈希相同。

### 5.11 验收映射

| 需求 | 契约字段 / 测试钩子 | 验收方式 |
|---|---|---|
| LY-05 Trace 编译为 Candidate，同一 Trace 重复编译等价 | `Compiler.compile`、`CompileOptions.compilerVersion`、`executableHash`、`candidateId` | `npm run accept:compile`：同一 Golden Trace 连编两次断言哈希相同；`assist` 开关不改变可执行哈希；篡改 Trace 后哈希变化或返回拒绝码（G2） |
| LY-09 Skill 相关性选择与审计 | `SkillRegistry.select`、`RelevanceDecision`、审计字段 `userTokens`/`matchedTerms`/分量分/`tieBreakPath` | 注入测试 ①：A 0.86 胜过 B 0.25，审计离线复算一致；交换 strength 结果不变；断言未选中 Skill 正文未被加载（G3） |
| LY-10 资产版本、发布与回滚 | `SkillRegistry.publish` / `rollback`、版本指针元数据、内容哈希 | 发布新版本后一键回滚为旧版本；旧版本文件哈希不变；同版本不同内容返回 `SKILL_VERSION_CONFLICT`（`npm test`） |
| LY-14 单文件包导入导出与迁移 | `import` / `export`、`CHECKS.json`、`ReviewBadge.migration_read_only` | 校验和错误不写入已发布资产；旧包缺 `progressFields` 只生成只读迁移审查卡，不运行、不调度；导入不自动运行（G2/G4） |
| LY-17 Skill 进化提案可追溯 | `SkillCandidate.evidence`、`AtomicEdit` 与证据引用逐条对应 | 注入缺失证据引用的候选 → `CANDIDATE_INVALID` / `evidence_ref_missing`；正常候选每处编辑均可回溯到 Trace 步骤或反馈 ID（G3） |
| LY-18 进化证据与发布门 | `CanaryResult`、单一活跃候选状态机、三类注入测试 | 注入测试 ②（>0.80 拦截、≤0.80 放行）与 ③（6 处编辑整份拒绝）；构造证据 Trace 与候选池重叠 → 标记“证据不足且存在重叠”；前一候选未审查结束时新候选必须排队（`npm run accept:repair`，G3） |
| LY-22 无进展与旧资产迁移 | `progressFields` 校验、`ProgressValidation`、`CANDIDATE_INVALID` / `progress_fields_missing`、`progress_config_invalid` | `npm test`：缺失/为空/未知字段/无关字段四种情况均拒绝且子原因正确；旧资产转为只读禁用运行；`accept:compile` 覆盖迁移审查卡路径（G1/G2） |
| NFR-05 元数据与 Schema 版本及迁移测试 | `schemaVersion` 校验、迁移审查、`CONTRACT_SCHEMA_VERSION_UNSUPPORTED` | 高版本直接拒绝；缺版本按旧包审查；迁移测试随 `npm test`（G1） |

### 5.12 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 控制步骤（`branch`/`repeat`/`checkpoint`/`abort`）前后置断言可为空，与 PRD §6“每步必须包含前置与后置断言”的字面要求存在解释空间 | IR 结构校验 | 按 5.1 断言必填矩阵：`click`/`key` 前后置均必填，`assert`/`waitFor` 后置必填，控制步骤可空 | 产品（MausBot），补入 PRD 或 03 契约 |
| 2 | 编译规范化的精度：坐标 4 位小数、时长 100ms 量化、阈值 2 位小数 | LY-05 等价判定与跨版本比较 | 采用上述值（估算，待实测） | MausBot（03 契约 / 编译） |
| 3 | 分支嵌套深度、`failureHandler` 步数与 Workflow 总步骤上限 | 编译器、运行时与审查卡规模 | 嵌套 ≤2 层、`failureHandler` 1–5 步、总步骤 ≤256（估算） | MausBot |
| 4 | `progressFields` 数量上限 | 状态账本与审查卡呈现 | PRD 只要求非空；建议 ≤8 个（估算） | 产品（MausBot） |
| 5 | Skill 正文长度上限（PRD 只说“有长度上限”，未给数值） | 上下文预算与进化清理 | 暂定 16 KB 正文（估算，待校准） | 产品 + MausBot |
| 6 | `taskGoalType` 词表：自由字符串还是固定枚举 | 相关性匹配、硬过滤与审计一致性 | 固定枚举，G0 选参考任务时确定；未声明按通用处理 | 产品，G0 前 |
| 7 | 旧 `SKILL.md` v0.1 的 `stable` 状态是否保留（PRD v2.8 未定义） | 资产状态机与界面展示 | 首版不引入；状态 = candidate / published / archived，稳定性用运行统计展示 | 产品 |
| 8 | 编译期断言阈值默认值（模板与 OCR 置信度） | 编译产物可用性与 flaky 率 | 模板 0.90、OCR 0.80（估算，待实测校准） | 技能编译器 + 产品 |
| 9 | 模板/静态资源是否允许来自 Skill 包并被 Workflow 引用 | 包信任与依赖边界 | 不允许：Skill 资源仅供模型阅读；断言模板随 Workflow 包分发 | 产品 + MausBot |
| 10 | 单文件包容器格式细节（扩展名、压缩算法） | 导入导出互操作与安全扫描 | zip + deflate，包内 `CHECKS.json`（估算实现选择） | MausBot 与 08 发布章 |

### 5.13 通用执行层（harness 工具）

依据：PRD §5.2。游戏动作层只能作用于一个已绑定窗口，能力上限由人决定——人先启动游戏、先登录、先进到目标界面。通用执行层补的是「能用这台电脑」，让 agent 能自己启动程序、查进程、读配置、写产物。

#### 工具清单

| 动作 | 参数 | 副作用 | 授权 | 约束 |
|---|---|---|---|---|
| `launchApp` | `executable`、`args[]`、`cwd?` | `reversible` | 默认需要 | 可执行文件须在允许列表；参数数组直接传给 `spawn`，不做 shell 拼接 |
| `shell` | `command`、`cwd?`、`timeoutMs?` | `dangerous` | 每次 | 超时上限 120s；输出各截断 16 KB；拒绝模式清单见下 |
| `readFile` | `path`、`maxBytes?`、`offset?`、`limit?` | `readOnly` | 否 | 路径须在允许根内；`maxBytes` 上限 1 MB；`offset`/`limit` 是 0 基行偏移与行数 |
| `writeFile` | `path`、`content`、`encoding` | `dangerous` | 每次 | 路径须在允许根内；不跟随符号链接 |
| `applyPatch` | `path`、`oldText`、`newText`、`replaceAll?` | `dangerous` | 每次 | 精确匹配；未找到/多处匹配报错；同目录临时文件 + rename 原子写；文件上限 1 MB |
| `deletePath` | `path` | `dangerous` | 每次 | 不跟随符号链接；目录只删空目录，绝不递归清树 |
| `movePath` | `from`、`to` | `dangerous` | 每次 | 两端都须在允许根内；不跟随符号链接；目标已存在即拒绝 |
| `makeDir` | `path` | `reversible` | 否 | 只建父链（`recursive`）；目标存在且是目录则为 no-op |
| `searchFiles` | `path`、`glob?`、`pattern?`、`maxResults?` | `readOnly` | 否 | glob 支持 `**`/`*`/`?`；跳过符号链接、二进制、>512 KB 文件；默认 100 条、上限 1000 |
| `listDir` | `path`、`maxEntries?` | `readOnly` | 否 | 路径须在允许根内；条数上限 1000 |
| `osClick` | `x`、`y`（屏幕绝对像素）、`button?` | `reversible` | 默认需要 | 坐标须落在某个显示器边界内 |
| `osKey` | `keys[]` | `reversible` | 默认需要 | 与游戏动作层的 `key` 区别：作用于当前前台窗口 |
| `clipboardRead` | — | `readOnly` | 否 | — |
| `clipboardWrite` | `text` | `reversible` | 否 | 长度上限 64 KB |

#### 路径围栏

1. 每个运行声明一个 `allowedRoots: string[]`（绝对路径、已规范化）。
2. 目标路径 `realpath` 后必须落在某个 root 之下；不存在时先规范化父目录再判断。
3. 拒绝：`..` 越界、绝对路径不在 root 内、符号链接指向 root 外、设备路径（`\\.\`）、UNC 路径不在允许列表。
4. 拒绝码 `DEVICE_PATH_ESCAPE`（detail `out_of_root`）。
5. `applyPatch` / `deletePath` / `movePath` / `makeDir` / `searchFiles` 与 `readFile` / `writeFile` / `listDir` 走同一围栏；`deletePath` 与 `movePath` 对目标本身先 `lstat`，是链接就拒绝（删除链接则只 `unlink` 链接本身，不递归目标）；`searchFiles` 不下降进符号链接目录。

#### 命令约束

1. **超时**：调用方给的 `timeoutMs` 截到 `[1, 120000]`。
2. **输出**：stdout/stderr 各截断到 16 KB，超出标注 `truncated`。
3. **拒绝模式**：命中即拒绝，不执行。首版清单（不区分大小写，匹配命令原文与参数拼接后的字符串）：
   - 删除根目录或系统目录：`rm -rf /`、`rmdir /s /q C:\`、`Remove-Item -Recurse C:\`
   - 改权限/所有权：`icacls ... /grant`、`takeown`、`chmod 777 /`
   - 关机/重启：`shutdown`、`Restart-Computer`、`Stop-Computer`
   - 改启动项/服务：`sc config`、`reg add ... \Run`、`schtasks /create`
   - 关闭安全软件：`Set-MpPreference -Disable*`、`netsh advfirewall set * off`
   - 拒绝码 `DEVICE_COMMAND_REFUSED`（detail `destructive_pattern`）。
4. **不做 shell 拼接**：`launchApp` 的参数数组直接交给 `spawn`，不经 shell，避免注入。

#### 结果通道（v1.11）

工具结果不再挤进 200 token 的 `TrajectoryStep.brief`：

1. **完整结果落 artifact**：`ArtifactStore.put` 写到 `<dataRoot>/tool-results/<runId>/<stepId>/<kind>.json|txt`，返回 `{relPath, readPath?, bytes, sha256}`；路径只允许安全段，模型不能自选文件名。`readPath` 是绝对路径，仅当 artifact 在本次运行 `allowedRoots` 内（词法护栏与执行器 `realpath` 围栏都通过）时提供，模型可用 `readFile(readPath)` 回读完整结果；不提供时 artifact 仅人类可读，prompt 不暗示可读（Issue #79）。
2. **模型侧尾部保留**：`ToolResult.summary` 由 `core/loop/tool-result.ts` 生成。shell 的 stdout/stderr 各保留最后 2600 字符（前缀标注省略量），文件内容保留头+尾；`truncated=true` 时 artifact 引用一定同时出现。错误与测试失败的最后一个断言/堆栈因此在上下文里。
3. **进入决策包**：`TrajectoryLayer.toolResult?` 携带 `stepId/actionKind/ok/summary/truncated/artifact/cached/errorCode`；`TrajectoryStep.brief` 只留一行摘要。上下文组装仍按轨迹层 20% 预算裁剪，先丢旧步骤、最后才压缩 toolResult。
4. **读取缓存**：loop 内按 `path+offset+limit+maxBytes` 缓存上一次 `FileReadResult` 的 `mtimeMs/size`。重复读取先 `statPath`，版本一致即命中：不再调用 `readFile`，summary 只写 `cache hit` 与 artifact 引用，不重发文件内容（不计内容 token）。任何写/补丁/删除/移动/shell 之后清空缓存。
5. **工具错误可恢复**：执行器抛出的 `LingyiError`（补丁不匹配、文件不存在等）转成 `ok=false` 的 `ToolResult`，本轮记为 failed 后继续下一轮决策，不终止整次运行；只有 abort/落盘失败仍是致命错误。

**v1.12 核对**：本节 1–5 条与 `5afb15e`（Issue #46）的 `src/core/loop/tool-result.ts`、`src/core/trace/artifact-store.ts`、`src/core/loop/loop.ts` 一致——artifact 路径 `<dataRoot>/tool-results/<runId>/<stepId>/<name>`、shell 每个流 2600 字符尾部、`headTailExcerpt` 保留头尾、缓存键 `path+offset+limit+maxBytes` 且按 `mtimeMs+size` 命中、写/补丁/删除/移动/shell 后清空缓存、工具错误回填后继续。本节不是新契约，work 与窗口模式共用。Issue #79 起 `readPath` 只在 artifact 位于 `allowedRoots` 内时给出，路径围栏与 `readFile` 不变。

#### 审计

每条通用执行写入同一条 `TraceStep`，形状以 §5.5 为准，本节不重复定义：

- `hostAction`：动作种类、shell 命令原文、文件路径（`movePath` 另带 `to`）、退出码、副作用等级与授权引用；
- `toolResult`：尾部摘要、`truncated`、artifact 引用、`cached`/`cacheStepId` 与失败码。

v1.11 的 `HostActionRecord` 没有落地——`5afb15e` 只在 `TraceStep.action` 记了动作种类；v1.12 用上述两个字段补齐（Trace `schemaVersion=2`），审计与多轮历史都从同一处派生。`hostAction.command`/`path` 与 `toolResult.summary` 不得包含密钥；完整输出只进 artifact。

#### 与游戏动作层的边界

- 通用执行层**不替代**游戏动作层。游戏内的点击仍走 `tap`：它有锚点相对化、有断言前置、有后台投递。用 `osClick` 点游戏是最后手段——它要求前台，且没有锚点校验。
- 两层共用同一个护栏：工具白名单、副作用分级、授权、预算、审计。
- 通用执行层的动作**不计入** `progressFields` 关联集：它们不改变游戏状态账本。
- work 运行（§3.9A）只开放通用执行层 + `done`；游戏动作层需要已绑定窗口，work 下按未登记动作拒绝。

#### 实现（v1.11）

`WindowsHost`（`src/device/windows/host-actions.ts`）实现 `HostPort`；构造参数是 `HostPolicy`、可选的 `foregroundConsent` 回调与可选的 PowerShell 执行器接缝（测试用）。

- **路径围栏**：已有目标 `realpath`；不存在时逐级向上找到最近的已存在祖先、`realpath` 后把剩余段拼回。允许根在构造时 `realpath` 一次并缓存；Windows 比较不区分大小写。拒绝 `..` 越界、root 外绝对路径、链接/联接点逃逸、`\\.\` 与 `\\?\` 设备路径。写文件先 `lstat` 目标，目标是符号链接直接拒绝，不跟随。
- **Shell**：Windows 用 `cmd.exe /d /s /c` 并给命令补一对外层引号、开启 `windowsVerbatimArguments`，否则 `"C:\Program Files\..."` 会被拆断；其他平台 `/bin/sh -c`。超时截到 `[1, min(policy.shellTimeoutCeilingMs, 120000)]`；超时先 `taskkill /T /F`（POSIX 杀进程组）再给 2s 宽限收尾，`timedOut: true`。stdout/stderr 各截到 `policy.outputLimitBytes`（默认 16 KB），任一截断即 `truncated: true`。执行器内部重复一遍拒绝模式检查。
- **启动**：`spawn(executable, args, { detached: true, stdio: 'ignore' })`，不经 shell。允许列表项是文件名时匹配裸文件名，是路径时按 `resolve` 后精确匹配；不在列表 → `DEVICE_COMMAND_REFUSED` / `executable_not_allowed`。
- **读/写/列**：读上限 `[1, 1 MB]`，多读 1 字节判断截断；给了 `offset`/`limit` 时按 0 基行偏移切片，返回 `totalLines/startLine/endLine`，旧的大小上限仍生效。列目录上限 1000 条、按名称排序；写支持 `utf8` 与 `base64`。
- **编辑原语**：`applyPatch` 先 `lstat` 目标拒绝链接，1 MB 上限，精确 `indexOf` 计数：0 次 → `DEVICE_PATCH_FAILED/patch_not_found`，多次且未 `replaceAll` → `patch_ambiguous`，替换后写同目录临时文件再 `rename`（失败清临时文件）。`deletePath` 只删文件/空目录/链接本身，非空目录拒绝。`movePath` 两端围栏、目标存在拒绝、不跟随链接。`makeDir` 用 `recursive` 建父链。`searchFiles` 自写 glob→RegExp（`**`/`*`/`?`），逐行跑内容正则，跳过链接/二进制/超大文件，结果与扫描文件数都有上限。
- **系统级输入**：`osClick` 用 PowerShell + `SendInput`（绝对坐标按虚拟桌面归一化），`osKey` 用 `SendKeys`；没有 `foregroundConsent` 或回调返回 false → `DEVICE_FOREGROUND_NOT_ALLOWED`，不执行任何脚本。坐标在虚拟桌面外 → `DEVICE_COORDINATE_OUT_OF_BOUNDS`。
- **剪贴板**：`Get-Clipboard -Raw` / `Set-Clipboard`；文本经 stdin 传入，不进命令行；写长度上限 64 K 字符。
- **Loop 接线**：`LoopDependencies.host` 注入端口，`LoopDependencies.hostPolicy.allowedRoots` 供护栏预检，`LoopDependencies.artifacts` 注入 `FileArtifactStore(config.dataRoot)`。十四个动作在 `dispatchHost` 走 `HostPort`；结果经 `ArtifactStore` 落盘后以 `TrajectoryLayer.toolResult` 进入下一次决策，`TrajectoryStep.brief` 只留一行。通用动作跳过坐标与窗口检查，其余护栏与游戏动作相同；`applyPatch`/`deletePath`/`movePath` 的副作用下限是 `dangerous`（逐次授权），`makeDir` 是 `reversible`，`searchFiles` 是 `readOnly`。

测试：`test/device/host-actions.test.ts`（33 例：四类围栏越界、补丁精确/歧义/原子写、500 行文件改 3 行、行范围、删除不递归、移动目标存在、makeDir 父链、搜索跳过二进制、超时/截断/拒绝模式/启动允许列表/前台授权）；`test/loop/host-guard.test.ts`（12 例：无窗口时 `launchApp`、围栏拒绝、命令拒绝、危险动作逐次授权、`makeDir`/`searchFiles` 无授权、读取缓存命中、尾部保留、工具错误回填、未接线拒绝）；`test/model/prompt.test.ts` 与 `test/trace/artifact-store.test.ts` 覆盖提示词与 artifact 路径。

## 6. 设备层

设备层把"游戏窗口"变成可观察、可操作的受控对象：发现并绑定窗口、截图、发送输入、探测输入方式是否被游戏接受、取消时立即停手。它是 PRD §8 的唯一实现落点；应用层之外不存在第二条设备通路。

依据：PRD v3.0 §5.1（探测缓存与探测副作用）、§8（Windows 能力探测、输入策略、MaaFramework 边界）、§10.1、§11 的 LY-01/02/15、§12.1–12.2（G0）、§13 的 NFR-02/03、§14（依赖治理与 LGPL 技术字段）；契约锚点见 00-CONTRACT §4（`DevicePort`）、§5（并发）、§7（错误码）。

**三条硬边界**

1. 设备能力的唯一实现来源是 MaaFramework 的 Win32 控制器（`maa-node` 或 `maactl`，PRD §8.3）；灵弈不自研 Win32 消息注入、截图 API 或合成触控，也不平行引入第二套设备库（PRD §14）。
2. 设备层只回答"窗口在哪、画面是什么、输入发没发出去"；"输入是否被游戏接受、界面是否改变"由断言引擎判定。设备接口返回成功永远不算成功（PRD §8.1、§5.1-5）。
3. `DevicePort` 不实现重试、不做业务判断、不感知 Workflow 与模型；重试与副作用分级由运行时负责（04 §4.5、§4.3）。

**依赖方向**：`device/` → `contracts`；`device/` 不依赖 `core/*`。探测所需的断言求值通过注入的 `ProbeVerifier` 完成（6.1），实现由运行时提供。MaaFramework 的类型、枚举与句柄不得越过 `device/` 边界（PRD §5 "Workflow 不直接依赖 MaaFramework 的内部结构"、契约 §4）。

**首版不含**：滑动/滚轮/拖拽（PRD §6 步骤表与 §9.2 白名单均未列入，与 04 §4.12-5 一致）；Android ADB（PRD §3.2 后置）；多窗口并行（同一窗口同时只允许一个 Loop，契约 §5）。

### 6.1 DevicePort 接口

以下类型均由 `contracts` 模块以 Zod schema 定义并在所有写入点校验（PRD §5、契约 §6）。`RelPoint`、`Region`、`Assertion`、`AssertionResult`、`FrameRef` 统一引用 §3 定义，不在本章重复声明。

```ts
type InputMode = 'post_message' | 'send_message_with_window_pos' | 'anchored_touch' | 'foreground';

type MaaFrameworkVersion = {
  major: number; minor: number; patch: number;
  prerelease?: string;                             // 预发布标识计入版本键（PRD §5.1）
};

type DeviceCapabilities = {
  platform: 'windows';
  captureModes: CaptureMode[];                     // 绑定层可暴露的截图方式
  inputModes: InputMode[];                         // 绑定层可暴露的输入方式；是否被游戏接受由探测决定
  anchoredTouchAvailability: 'available' | 'unavailable';
  anchoredTouchUnavailableReason?: 'not_exposed' | 'api_incompatible' | 'windows_too_old';
  maaFrameworkVersion: MaaFrameworkVersion;
  piVersion: string;
  binding: { package: string; version: string };   // 绑定层包名与版本
  windowsBuild: string;                            // 如 "10.0.26100"
};

type WindowFilter = {
  gameProfileRef: GameProfileRef;
  processName?: string;                            // 可执行文件名，不含路径
  className?: string;
  includeMinimized?: boolean;                      // 默认 false
};

type WindowSummary = {
  hwndHex: string;
  pid: number;
  title: string;                                   // 仅展示与绑定校验，不进缓存键（PRD §5.1）
  className: string;
  processName: string;
  clientArea: ClientArea;
  dpi: number;
  minimized: boolean;
};

type WindowTarget = {
  gameProfileRef: GameProfileRef;
  hwndHex: string;
  expected?: { processName?: string; className?: string };
};

type WindowBinding = {
  bindingId: string;
  hwndHex: string;
  pid: number;
  processStartedAt?: string;                       // 识别句柄复用
  title: string;
  className: string;
  processName: string;
  exeIdentity?: { pathStem: string; version?: string }; // 可取得时（PRD §5.1）
  clientArea: ClientArea;
  dpi: number;
  windowMode: 'windowed' | 'borderless';
  minimized: boolean;
  monitor?: { bounds: { x: number; y: number; width: number; height: number }; primary: boolean };
  boundAt: string;
};

type ScreenshotOptions = {
  mode?: CaptureMode;                              // 缺省按缓存/默认链（6.3）
  region?: Region;                                 // 0–1 ROI，按截图空间裁剪后返回
  timeoutMs?: number;
  signal?: AbortSignal;
};

type Frame = {
  data: Uint8Array;                                // PNG 编码，绑定层原样透传
  mime: 'image/png';
  width: number; height: number;                   // 截图空间像素（6.3、6.5）
  space: 'screenshot';
  mode: CaptureMode;
  capturedAt: string;
  captureMs: number;
  contentHash: string;                             // sha256，用于 FrameRef（05 §5.5）
};

type StableScreenshotOptions = {
  timeoutMs?: number;                              // 缺省 1000ms
  pollIntervalMs?: number;                         // 缺省 40ms（截图 69ms 时由截图主导）
  since?: FrameRef;                                // 缺省与设备缓存的上一帧比
  signal?: AbortSignal;
};

type StableFrame = Frame & {
  stable: boolean;                                 // false：超时，最后一帧不能当稳定画面
  observedChange: boolean;                         // 是否看到与参考帧不同的画面
  polls: number;                                   // 本次截图次数
  elapsedMs: number;                               // 本次等待耗时（设备时钟）
};

type InputOptions = {
  mode: InputMode;
  timeoutMs?: number;
  signal?: AbortSignal;
  foregroundConsent?: { grantedAt: string; scope: string }; // 前台方式必填（PRD §8.2）
};

type InputDispatchResult = {
  mode: InputMode;
  dispatched: boolean;                             // 是否已调用底层发送接口
  outcome: 'sent' | 'not_sent' | 'unknown';        // unknown：已发或发送结果未知（04 §4.3）
  point?: { x: number; y: number };                // 实际发送坐标（截图空间像素）
  at: string;
  dispatchMs: number;
  errorCode?: string;
};

type WindowState = {                               // PRD §5.1 要求的探测前后对比项
  windowExists: boolean;
  minimized: boolean;
  foregroundHwndHex: string;
  topmost: boolean;
  zOrderKey: string;                               // 目标相对相邻窗口 Z 序的稳定可比表示
  layered: boolean;                                // WS_EX_LAYERED
  opacity: number | null;                          // 0–1 归一化；非分层窗口为 null
  cursor: { x: number; y: number };                // 物理光标，屏幕坐标；仅用于对比
  clientArea: ClientArea;
  dpi: number;
  sampledAt: string;
};

type ProbeCacheKey = {                             // PRD §5.1 固定键；PID/标题不进入
  schemaVersion: 1;
  gameProfileRef: GameProfileRef;
  exeIdentity?: { pathStem: string; version?: string };
  windowClass: string;
  windowMode: 'windowed' | 'borderless';
  clientArea: ClientArea;
  dpi: number;
  monitorTopologySignature: string;
  maaFramework: MaaFrameworkVersion;
  piVersion: string;
  binding: { package: string; version: string };
  hostIntegrity: IntegrityLevel;
  gameIntegrity: IntegrityLevel;
};

type IntegrityLevel = 'untrusted' | 'low' | 'medium' | 'high' | 'system';

  point: RelPoint;
  expectChange: Assertion[];                       // 状态变化断言，不得是静态元素存在性
  dangerousElementCheck: Assertion[];              // 确认目标不属于危险/不可逆元素
  recover: { strategy: 'auto' | 'restore_click'; restorePoint?: RelPoint; timeoutMs?: number };
};

type ProbePlan = {
  binding: WindowBinding;
  cacheKey: ProbeCacheKey;
  target?: ProbeTarget;                            // 游戏档案声明或用户选定；缺省即视为无安全目标
  allowForeground: boolean;                        // 用户已同意前台时的运行选项
  modes?: InputMode[];                             // 缺省按 6.4 固定顺序
};

type ProbeAttempt = {
  mode: InputMode;
  accepted: boolean;
  stateChanged: boolean;
  foregroundChanged: boolean;
  cursorMoved: boolean;
  unexpectedWindowChanges: string[];
  errorCode?: string;
};

type InputProbeResult = {
  status: 'verified' | 'unverified' | 'no_accepted_mode' | 'failed';
  inputMode: InputMode | 'unverified';             // 指针通道
  keyMode: InputMode | 'unverified';               // 键盘通道，规则见 6.4
  captureMode: CaptureMode;
  cacheHit: boolean;
  cacheKeyHash: string;                            // sha256(canonical JSON of ProbeCacheKey)
  anchoredTouch: 'verified' | 'unavailable' | 'disabled';
  attempts: ProbeAttempt[];
  before?: { frame: FrameRef; window: WindowState };
  after?: { frame: FrameRef; window: WindowState };
  anchoredTouchSideEffect?: { flashObserved: boolean; recovered: boolean; note?: string };
  recovery?: { attempted: boolean; recovered: boolean; strategy: 'auto' | 'restore_click'; note?: string };
  decidedAt: string;
};

type CancelReason = 'user_stop' | 'run_timeout' | 'budget_exhausted' | 'shutdown' | 'window_lost';

type DeviceError = { code: string; detail?: string; message: string; retryable: boolean };
```

```ts
interface ProbeVerifier {
  // 由运行时注入（device 不依赖 core/*）：对探测前后帧求值状态变化断言
  verifyStateChanged(args: {
    assertions: Assertion[];
    before: Frame;
    after: Frame;
  }): Promise<{ passed: boolean; results: AssertionResult[] }>;
}

interface DevicePort {
  capabilities(): DeviceCapabilities;                          // 同步，读取启动时探测的静态能力
  listWindows(filter: WindowFilter): Promise<WindowSummary[]>;
  bind(target: WindowTarget): Promise<WindowBinding>;
  screenshot(opts?: ScreenshotOptions): Promise<Frame>;
  screenshotStable(opts?: StableScreenshotOptions): Promise<StableFrame>; // 等画面稳定再返回（Issue #30）
  click(point: RelPoint, opts: InputOptions): Promise<InputDispatchResult>;
  key(keys: string[], opts: InputOptions): Promise<InputDispatchResult>;
  wait(ms: number, signal?: AbortSignal): Promise<void>;       // 不发送输入
  queryWindowState(): Promise<WindowState>;
  probeInput(plan: ProbePlan, signal?: AbortSignal): Promise<InputProbeResult>;
  cancel(reason: CancelReason): void;                          // 同步，可随时调用
}
```

**方法、超时与错误码**

| 方法 | 请求 | 响应 | 默认超时 | 主要错误码 |
|---|---|---|---|---|
| `capabilities()` | — | `DeviceCapabilities` | 同步 | `DEVICE_MAA_LOAD_FAILED` |
| `listWindows(filter)` | `WindowFilter` | `WindowSummary[]` | 1000ms（估算） | `DEVICE_WINDOW_NOT_FOUND`、`DEVICE_MAA_LOAD_FAILED` |
| `bind(target)` | `WindowTarget` | `WindowBinding` | 3000ms（估算） | `DEVICE_WINDOW_NOT_FOUND`、`DEVICE_BINDING_MISMATCH` |
| `screenshot(opts?)` | `ScreenshotOptions` | `Frame` | 2000ms（估算，待实测） | `DEVICE_CAPTURE_FAILED`、`DEVICE_WINDOW_LOST`、`DEVICE_GEOMETRY_UNSUPPORTED` |
| `screenshotStable(opts?)` | `StableScreenshotOptions` | `StableFrame` | 1000ms（估算；超出即返回最后一帧并标 `stable=false`） | 同 `screenshot` |
| `click(point, opts)` | `RelPoint`、`InputOptions` | `InputDispatchResult` | 1000ms（估算） | `DEVICE_INPUT_UNAVAILABLE`、`DEVICE_FOREGROUND_NOT_ALLOWED`、`DEVICE_COORDINATE_OUT_OF_BOUNDS`、`DEVICE_WINDOW_LOST` |
| `key(keys, opts)` | `string[]`、`InputOptions` | `InputDispatchResult` | 1000ms（估算） | 同 `click` |
| `wait(ms, signal?)` | 毫秒、`AbortSignal` | `void` | 由调用方给定 | `DEVICE_CANCELLED` |
| `queryWindowState()` | — | `WindowState` | 40s（覆盖就绪 30s + 查询 10s 的冷机最坏路径） | `DEVICE_WINDOW_LOST`、`DEVICE_TIMEOUT` |
| `probeInput(plan)` | `ProbePlan` | `InputProbeResult` | 单方式 ≤10s、总计 ≤60s（估算，待实测） | `DEVICE_PROBE_FAILED`、`DEVICE_CANCELLED` |
| `cancel(reason)` | `CancelReason` | `void` | 同步 | — |

**公共规则**

- 所有异步方法都接收 `AbortSignal`，并各自受方法级超时约束；方法级超时之外还有运行时步骤超时（04 §4.5），以先到者为准（6.7）。
- 失败以 `DeviceError` 抛出，模块间只传错误码，不用字符串字面量（契约 §7）。
- `click` / `key` 是仅有的两条输入方法；其余方法不产生输入。`probeInput` 在 `Probing` 阶段发送探测点击，目标必须是安全可逆元素（6.4、PRD §5.1）。
- 输入结果三态语义：`sent` 已调用发送；`not_sent` 确定未发送；`unknown` 已调用发送但结果不可确认。运行时只能对 `not_sent` 做安全重试；`unknown` 按 04 §4.3 的待确认副作用处理（LY-15）。
- 稳定帧语义（Issue #30）：`screenshotStable` 先等到与 `since`（缺省为设备缓存的上一帧）不同的画面，再等到连续两帧内容相同；超时返回最后一帧并标 `stable=false`，调用方不得静默当稳定。它替代「点击后立刻截图 + 上层定时重截」的补偿；探测的后帧固定走这个方法。
- 探测结果如何映射到运行终止：`failed` → `Failed`（`DEVICE_PROBE_FAILED`）；`no_accepted_mode` → `ENVIRONMENT_UNSUPPORTED` / `input_not_accepted`（PRD §7.3）；`unverified` → 要求用户手动确认或同意前台（6.4）。
- 设备层不并发仲裁窗口：同一窗口只允许一个 Loop 由运行锁保证（契约 §5）；`bind` 只记录 `bindingId`。

**错误码登记**：PRD 原文码 `ENVIRONMENT_UNSUPPORTED`（`detail`：`capture_unavailable`、`input_not_accepted`、`input_requires_elevation`、`window_mode_mismatch`、`workspace_unavailable`）与 04 章已登记的 `DEVICE_WINDOW_LOST` 保持原文。本章新增以下码，冻结前必须在 §3.14 登记：`DEVICE_MAA_LOAD_FAILED`、`DEVICE_HOST_START_FAILED`、`DEVICE_HOST_ZOMBIE`、`DEVICE_WINDOW_NOT_FOUND`、`DEVICE_BINDING_MISMATCH`、`DEVICE_CAPTURE_FAILED`（`detail`：`black_frame`、`decode_failed`、`minimized`）、`DEVICE_GEOMETRY_UNSUPPORTED`（`detail`：`aspect_mismatch`、`dpi_virtualized`、`frame_size_changed`）、`DEVICE_INPUT_UNAVAILABLE`、`DEVICE_FOREGROUND_NOT_ALLOWED`、`DEVICE_COORDINATE_OUT_OF_BOUNDS`、`DEVICE_TIMEOUT`、`DEVICE_CANCELLED`、`DEVICE_PROBE_FAILED`、`DEVICE_VERSION_UNANCHORED`。`detail` 一律 snake_case，不新增顶层码。

### 6.2 Windows 窗口发现与绑定

**枚举与筛选**

窗口枚举只使用绑定层暴露的窗口列表能力，不自研 Win32 枚举（PRD §8.3、§14）。筛选规则：

| 条件 | 规则 | 依据 |
|---|---|---|
| 顶层窗口 | 仅顶层窗口；排除子控件窗口 | 输入按客户区组织 |
| 可见性 | 排除不可见窗口；最小化窗口可列出但标记 `minimized` | PRD §8.1 |
| 进程 | 排除灵弈自身进程；`processName` 与游戏档案一致 | PRD §8.1 |
| 类名 | 游戏档案声明了 `className` 时必须一致 | PRD §8.1 |
| 客户区 | 宽高均大于 0；记录物理像素尺寸 | PRD §8.1 |
| 工具窗口 | 排除 `WS_EX_TOOLWINDOW` 类窗口 | 避免误绑 |
| UWP/商店应用 | 识别为不支持并排除（后置范围） | PRD §3.2 |
| 排序 | 档案匹配者优先，其次客户区面积降序 | 用户选择界面 |

候选列表由 GUI 展示、用户点选；CLI 直接接受 `hwndHex`。绑定是用户选择与档案校验共同的结果，不自动"猜"窗口。

**绑定与持续校验**

- `WindowBinding` 记录 `hwndHex`、`pid`、`processStartedAt`、`className`、`processName`、客户区、DPI、窗口模式、显示器位置。
- 每次操作前做绑定校验：窗口仍存在、`pid` 与进程启动时间一致（识别句柄复用）、类名一致。失败分别返回 `DEVICE_WINDOW_LOST`（窗口消失）或 `DEVICE_BINDING_MISMATCH`（句柄被复用或进程变化）。
- 进程 PID 与窗口标题只用于"校验当前绑定"和界面展示，**不进入探测缓存键**（PRD §5.1）：游戏重启会换 PID，切换角色/服务器可能换标题，若进缓存键会使跨会话缓存必然失效。
- 游戏重启导致绑定失效时，重新 `bind` 即可；只要 `ProbeCacheKey` 的字段组合不变，探测缓存继续有效。

**客户区与 DPI**

- 客户区是坐标原点：所有 0–1 坐标以客户区左上角为基准（PRD §6.1、6.5）。
- 客户区尺寸取物理像素；DPI 通过按窗口查询获得并写入绑定与指纹。宿主进程必须声明 Per-Monitor V2 DPI 感知，否则 DWM 缩放会让截图空间与消息坐标不一致；不一致时返回 `DEVICE_GEOMETRY_UNSUPPORTED` / `dpi_virtualized`（G0 验证 Maa 原生层在进程内的实际行为）。
- 多显示器位置（含负坐标）记录在 `monitor.bounds`，只用于诊断与截图方式判断，不参与输入坐标换算。

**窗口模式**

- `windowed`（有标题栏/边框）与 `borderless`（无边框但非独占）由窗口样式启发式判定，并与游戏档案声明交叉校验；不一致时以档案为准并提示用户。
- 疑似独占全屏（无窗口样式、覆盖整块显示器且处于前台）按 PRD §3.2/§8.2 判为不支持：在产生副作用前停止，`ENVIRONMENT_UNSUPPORTED` / `window_mode_mismatch`。
- 最小化窗口：可绑定与截图（伪最小化 + `FramePool`），但不得盲目发送输入（PRD §8.2）；`AnchoredTouch` 在最小化时直接不可用。

### 6.3 截图管线

**截图方式与顺序**

| 模式 | 场景 | 前提 | 说明 |
|---|---|---|---|
| `frame_pool` | 后台首选 | Windows 10 1903+（PRD §0 已限定） | 支持伪最小化后台截图（PRD §8.3） |
| `print_window` | 后台回退 | 窗口非最小化时可画 | `FramePool` 失败或黑帧时回退（PRD §8.3） |
| 其他截图方式 | 首版不引入 | — | DXGI、Screen DC 等须先修订 PRD 并完成隐私、遮挡与 G0 验证 |

后台运行按探测顺序逐个验证 `FramePool`、`PrintWindow`，每次只启用一个已验证方式；禁止多方式按位或自动选择。选择结果、完整性级别与几何空间写入探测结果和环境指纹；升级 MaaFramework 后按 6.6 重新验证。

**帧契约**

- 帧以 PNG 原样返回，设备层不重编码；`contentHash` 由返回字节计算，运行时写入资产库并把 `FrameRef` 放进 Trace（05 §5.5）。
- ROI：`region` 按 0–1 相对客户区给出，在截图空间内换算为像素框并裁剪后返回；裁剪不改变坐标基准语义（6.5）。
- **截图空间不是客户区，也不假定固定缩放**。`Frame.width/height` 是绑定层实际返回的帧尺寸；G0 预研（maa-node 5.14.2、400×300 测试窗口）实测帧为 960×720，窗口原生尺寸与截图尺寸不同。运行时一律以实际帧宽高为基准，不假设与客户区等比、不写死 720。首次截图后确定 `screenshotSpace` 并写入环境指纹；帧尺寸在运行中变化（窗口缩放、DPI 变化）时，在下一步产生副作用前停止，`DEVICE_GEOMETRY_UNSUPPORTED` / `frame_size_changed`。
- 与 05 章 `compatibility.screenshotSpace` 的比对：实际帧宽高与声明值不一致（容差 ±1px，估算）时，运行前预检直接失败，不进入执行。

**黑帧与帧健康检查**

- 对帧做降采样网格检查（估算 32×32 采样）：单一颜色占比 ≥99% 或整帧近黑，记为 `blackFrame`。
- `blackFrame` 时自动切换下一种后台截图方式重试一次（估算）；仍失败返回 `DEVICE_CAPTURE_FAILED` / `black_frame`。真正的暗色画面可能误报，阈值与误报率待 G0 实测校准。
- 解码失败返回 `DEVICE_CAPTURE_FAILED` / `decode_failed`。"截图随界面变化"只在探测中用前后两帧加断言验证（PRD §8.1），不对每帧做变化检测。
- 最小化时截图失败返回 `DEVICE_CAPTURE_FAILED` / `minimized`，由上层决定伪最小化路径或停止。

**延迟**

PRD v3.0 未给出截图/输入延迟指标（旧稿的延迟数字不进入本 TRD）。设备层只保证逐次记录 `captureMs` 与 `dispatchMs` 并随事件上报（04 §4.2 的 `observe.completed`、`action.dispatched`）；延迟预算标记**待实测**，由 G0 采集基线、08 章在 M1 后写成可验收指标。

### 6.4 输入策略探测链

**候选顺序与门控**（PRD §8.3，灵弈自研部分）

| 顺序 | 方式 | 进入条件 | 键盘通道 | 备注 |
|---|---|---|---|---|
| 1 | `post_message` | 绑定层暴露 | 可承载 | 默认首选；后台、不动光标/前台 |
| 2 | `send_message_with_window_pos` | 绑定层暴露；**不移动光标** | 可承载 | 需同步消息处理的窗口使用；若锁定版本只有会移动光标的 WithCursorPos 变体，则该变体不进入后台候选 |
| 3 | `anchored_touch` | ① 锁定版本与绑定层暴露 ② API 签名兼容 ③ Windows ≥ 10 1809（PRD §8.3） | 不支持（键盘另选消息方式） | 不支持滚轮；有遮挡时约 70ms 置顶闪烁（PRD §8.2） |
| 4 | `foreground` | 用户明确同意（PRD §8.2） | 可承载 | 占用鼠标/键盘焦点，运行前提示 |

- 第 3 项任一条件不满足时标记"当前版本不可用"，候选序列退化为 1 → 2 → 4；这不是探测失败，不单独阻塞 G0（PRD §8.3、v2.8）。
- PRD 的 `SendMessageWithWindowPos` 是产品层命名；绑定层实际枚举名在 G0 版本锚定表中登记（6.6），本章沿用 PRD 名称。

**G0 实测补充（§6.9A 新增门控）**

- **前台焦点检查（仅依赖前台的输入方式）**：`foreground` 在发送前必须确认目标窗口持有系统前台焦点（`WindowState.foregroundHwndHex` 等于绑定 `hwndHex`）；不匹配或只读查询不可用时返回 `not_sent`、不调用发送。`post_message` / `send_message_with_window_pos` 是后台投递，不要求焦点：实测焦点在终端时 post 消息仍能送达并推进画面，若统一按焦点拒绝，会把已送达误报为 `not_sent`，Loop 重试造成重复输入。`anchored_touch` 不加焦点门槛，遮挡/置顶仍由绑定层处理并由探测副作用判定。原始 A/B 观察见 `docs/g0-evidence/focus-guard.json`。
- **前台焦点恢复（Issue #100）**：`foreground` 在发送前发现焦点不在绑定窗口时，允许恢复一次前台焦点，成功后重新查询 `WindowFacts` 再发送；恢复失败才返回 `not_sent`。恢复只服务 `foreground`，且必须在 `foregroundConsent` 已通过之后执行；顺序固定为：
  1. `AttachThreadInput(GetCurrentThreadId(), GetWindowThreadProcessId(GetForegroundWindow()), true)`；
  2. `SetForegroundWindow(绑定 hwnd)`；
  3. 同一次尝试内再调用 `BringWindowToTop(绑定 hwnd)`：本机的隐藏 PowerShell 宿主上 `SetForegroundWindow` 仍返回 false 且前台不变，共享输入队列后 `BringWindowToTop` 能完成激活；
  4. detach（无论前两步返回什么）；
  5. 250 ms 后校验 `GetForegroundWindow() == 绑定 hwnd`。
  每次发送最多执行一次恢复，不做循环重试，也不伪造键盘输入（Alt 欺骗仅作为兜底研究，不进入默认路径）。恢复失败、恢复后重查仍不匹配、只读查询不可用或恢复超时，均返回 `not_sent` 且不调用发送；错误码为 `DEVICE_INPUT_UNAVAILABLE`（发送前已检测到窗口丢失时保留 `DEVICE_WINDOW_LOST`）。`post_message` / `send_message_with_window_pos` / `anchored_touch` 永不调用恢复，绝不抢焦点。恢复实现是注入式后端（Windows 实现 + mock），单次恢复预算默认 5 s；真机 6 轮控制台↔游戏复跑见 `docs/g0-evidence/focus-recovery.json`。
- **目标遮挡检查**：选中/悬停会在目标附近弹出预览层的游戏（如卡牌类把选中牌放大到目标区域），后台点击会落在预览层上。探测与执行前需判断目标区域是否被同进程 UI 遮挡；被遮挡时该步骤只能走前台，或改用不经过遮挡区的路径。
- 上述两条不改变候选顺序，但会缩小每种方式实际可用的动作集合，必须写入 `ProbeAttempt` 证据。
- `anchored_touch` 只服务指针通道；键盘由首个被接受的消息方式承载。`keyMode` 缺省取 `inputMode`（若其为消息方式），否则取按同一链探测中被接受的消息方式；参考任务若依赖按键，G0 需单独验证键盘送达（6.9、6.11 待决 7）。

**探测前提：可观察 + 低副作用**（PRD §5.1）

1. 探测目标来自游戏档案声明的可逆状态变化点（`probeTargets`），或用户明确选定的测试目标；不允许"看起来没交互元素"的空白区域。
2. 探测前截图，并用 `dangerousElementCheck` 断言确认目标不属于危险或不可逆元素（充值、删除、交易等，PRD §10.1）。
3. 找不到安全可观察目标时不执行探测：有缓存则用缓存并标记来源；无缓存则把输入方式记为 `unverified`。
4. 探测前后同时对比游戏状态账本与窗口状态（`WindowState`）；窗口状态至少含 Z-order/置顶、图层样式、不透明度、前台窗口与光标位置。游戏状态账本的对比由 Loop 在 `Probing` 中完成（04 §4.2），设备层提供前后帧与窗口状态证据。
5. 静态元素匹配不算输入被接受；只有状态变化断言通过才算（PRD §8.1、§5.1）。

**探测流程**

1. 计算 `cacheKeyHash`，查探测缓存。命中且状态为 `verified`：直接使用缓存的 `inputMode`/`captureMode`，不执行探测点击（PRD §5.1）。
2. 未命中或缓存失效：选择安全目标，截图并记录 `WindowState` 基线。
3. 按候选顺序逐个尝试：以该方式发送探测点击（`click`）→ 等待状态变化（估算 ≤3000ms）→ 用 `ProbeVerifier` 求值 `expectChange` 断言 → 截图并再次记录 `WindowState` → 对比。
4. 判定接受：断言通过且出现目标的可逆变化；同时记录光标是否移动、前台窗口是否变化、Z-order/不透明度/图层样式是否变化。
5. 按 `recover` 恢复目标状态并记录为 `InputProbeResult.recovery = { attempted, recovered, strategy, note? }`：
   - `restore_click`：用已接受的 `inputMode` 点击 `restorePoint`；坐标必填，缺失时 `attempted=false` 并写明原因，不伪造发送；
   - `auto`：键盘通道可用时先按一次 Escape，仍无可观察变化再试 `restorePoint`（若有）；
   - `timeoutMs` 是等待可观察变化的上限；最多恢复一次，不循环。`recovered` 的判据是恢复输入后画面与探测后帧不同。
   无法恢复时写入探测日志并告知用户（PRD §5.1），**不是探测失败**：probe 的 `status` 保持 `verified`。这与 §6.9A 的窗口副作用恢复不同：`anchored_touch` 的 Z-order/不透明度未恢复仍停用该方式。
6. 第一个被接受的指针方式写入缓存；截图方式取最近一次成功的模式；键盘通道按上表规则确定。
7. 全部方式被拒且用户未同意前台 → `no_accepted_mode`，本次运行停止（`ENVIRONMENT_UNSUPPORTED` / `input_not_accepted`，PRD §8.2-3）。若失败原因是宿主完整性级别低于游戏进程，改记 `input_requires_elevation`，引导提升宿主权限后重探，不写永久不支持缓存。
8. 写探测日志：每个方式的 `ProbeAttempt`、前后帧引用、窗口状态快照、恢复结果、版本与时间；结果经 `AssetStore` 以 `cacheKeyHash` 为键持久化（存储键格式见 09 章）。

**副作用判定**

| 观测变化 | 后台候选（1、2） | `anchored_touch` | 处置 |
|---|---|---|---|
| 前台窗口改变 | 不允许 | 不允许 | 该方式本次探测失败，写入日志 |
| 光标移动 | 不允许 | 不允许 | 该方式降级为仅前台候选，不得标记后台可用 |
| Z-order/置顶改变 | 不允许 | 仅允许遮挡时短暂置顶，且必须恢复 | 未恢复或目标未被遮挡仍置顶 → 停用该方式 |
| 图层样式改变 | 不允许 | 仅允许探测前已有的保留，须记录原因 | 未记录原因或新出现 → 停用该方式 |
| 不透明度改变 | 不允许 | 仅允许遮挡时的短暂变化，且必须恢复 | 未恢复 → 停用该方式 |
| 目标可逆变化 | 允许（预期变化） | 允许（预期变化） | 按 `recover` 恢复；无法恢复则记录并告知 |
| 其他非预期变化 | 不允许 | 不允许 | 该档案停用对应方式；非预期变化数必须为 0（PRD §5.1、§12.1） |

**`anchored_touch` 的闪烁、恢复与停用**（PRD §8.2、§8.3、v2.7/v2.8）

- 目标点被遮挡时，MaaFramework 可能把目标窗口短暂置顶并降至最低图层不透明度，接触点全部抬起后恢复原 Z-order 与不透明度，部分可见窗口闪烁约 **70ms**。选择该方式前必须向用户明示，不能描述为"完全无感后台输入"（PRD §8.2）。
- 探测前记录 Z-order/置顶、图层样式、不透明度；接触点抬起且控制器进入 idle 或执行 `inactive` 清理后再记录并对比。三者恢复到探测前状态才算无残留副作用。
- 未恢复、无法确认恢复，或目标点未被遮挡却发生置顶/不透明度/图层样式变化 → 记为探测副作用，该游戏档案**停用 `anchored_touch`**，且本次探测不得标记 `verified`（PRD §8.3）。
- 已知兼容限制（绑定层文档，G0 复核）：需要 `WS_EX_LAYERED`；`UpdateLayeredWindow` 窗口不支持；最小化窗口直接报错；不认 `WM_POINTER` 的程序无效。命中限制时按"方式不可用"处理，不重试。

**探测缓存**

```ts
type ProbeCacheRecord = {
  schemaVersion: 1;
  keyHash: string;
  key: ProbeCacheKey;
  result: Pick<InputProbeResult, 'inputMode' | 'keyMode' | 'captureMode' | 'anchoredTouch' | 'decidedAt'>;
  probeLog: ProbeAttempt[];
  evidenceRefs: string[];                          // 前后帧、窗口状态快照
  status: 'verified' | 'suspect';
  suspicion?: { reason: 'repeated_replay_failure'; runIds: string[]; markedAt: string };
};
```

**失效条件**（PRD §5.1，逐条）：以下任一变化使缓存失效并触发重新探测——

1. 游戏或可执行文件版本变化；
2. 窗口类名变化；
3. 窗口模式变化（windowed/borderless）；
4. 客户区尺寸变化；
5. DPI 变化；
6. MaaFramework 版本任一段（主/次/修订/预发布）或 PI 版本变化——输入与探测语义可能随版本漂移，不能只以主版本作键；版本变化强制重新探测，探测证据记录当时 Maa/PI 版本；
7. 用户手动标记"输入异常"或要求重新探测；
8. 显示器拓扑签名变化（数量、物理布局或目标显示器身份变化）；
9. 连续 2 次复跑在首个输入步骤出现"接口返回成功但后置断言不成立"：先把缓存标记为 `suspect` 并安全停止当前复跑，下一次运行前重新探测，不在任务中途临时插入探测点击（PRD §5.1）。

`ProbeCacheKey` 不含 PID、窗口标题、`screenshotSpace`（后者由客户区与版本派生）与 `bindingId`；`screenshotSpace` 变化由 6.3 的几何检查单独拦截。

**未验证路径**

无缓存且无安全探测目标时：`inputMode = 'unverified'`，记录原因。未验证方式只允许手动启动的运行，且每次启动前要求用户确认；或由用户同意前台模式（PRD §5.1、§8.2）。调度器不得启动输入方式未验证的 Workflow（由 PRD §11.2 的无人值守安全基调与 §5.1 的"要求用户手动确认"推出，列入 6.11 待决 8）。

**环境指纹**（05 §5.5 的 `Trace.env` 字段由本节确定）

```ts
type EnvFingerprint = {
  schemaVersion: 1;
  gameProfileRef: GameProfileRef;
  exeIdentity?: { pathStem: string; version?: string };
  windowClass: string;
  windowMode: 'windowed' | 'borderless';
  clientArea: ClientArea;
  dpi: number;
  screenshotSpace: { width: number; height: number };
  captureMode: CaptureMode;
  displayHandleResolution: 'matched' | 'fallback_by_bounds' | 'failed';
  monitorTopologySignature: string;
  contentProtected: boolean;
  inputMode: InputMode | 'unverified';
  maaFrameworkVersion: MaaFrameworkVersion;
  piVersion: string;
  binding: { package: string; version: string };
  hostIntegrity: IntegrityLevel;
  gameIntegrity: IntegrityLevel;
  windowsBuild: string;
  recordedAt: string;
};
```

环境指纹写入 Trace、诊断包与运行报告；恢复运行时不一致即触发重新探测（04 §4.6）。FramePool/WGC 句柄解析失败记 `wgc_handle_unresolved`，引导调整显示器配置或重启设备宿主后重探；内容保护阻断记 `content_protected`，记录到 GameProfile 并只降级到 PrintWindow，不引入 GDI/DXGI/ScreenDC。

**运行期截图持续断言**：Observing 每 N 帧及窗口焦点/显示器拓扑事件后校验帧内容有效性，不只看非空；黑帧、句柄失效或拓扑签名变化触发重新探测或降级 PrintWindow。静态画面不得仅因与前帧相同判失败，须结合已知 UI 锚点或断言响应。

### 6.5 坐标映射

- **唯一输入坐标系**：所有动作与断言几何量使用 0–1 归一化、相对客户区左上角的 `RelPoint` / `Region`（PRD §6.1、05 §5.2）。绝对屏幕坐标只出现在 `WindowState.cursor` 等诊断字段，不作为定位依据。
- **换算链**：0–1 → 截图空间像素（乘实际帧宽高）→ 适配器交给绑定层。`round(rel * frame.width)`，像素中心对齐；ROI 像素框取 `floor(x·W)`、`ceil((x+w)·W)` 等再饱和到帧边界。区域出界属于契约校验失败，不做静默裁剪。
- **不二次乘 DPI**：0–1 坐标与 DPI 无关；DPI 仅影响客户区物理像素与截图标定，换算只做一次。宿主 DPI 感知不一致时按 `DEVICE_GEOMETRY_UNSUPPORTED` / `dpi_virtualized` 拒绝，不在错误尺度上猜测。
- **等比假设**：截图空间与客户区必须同 aspect（相对差 ≤1%，估算）。不等比说明发生了非均匀缩放或 DPI 虚拟化，返回 `DEVICE_GEOMETRY_UNSUPPORTED` / `aspect_mismatch`，不支持按轴分别缩放。
- **几何时效**：输入换算使用"最近一次观察帧"的宽高。七步循环中 `Observing` 先行，`Acting` 总有当轮帧；若帧尺寸自上次截图后变化，或尚无截图就调用输入，返回 `DEVICE_GEOMETRY_UNSUPPORTED` / `frame_size_changed`，由运行时重新观察。设备层不隐式补截图。
- **边界校验**：`x, y ∈ [0, 1]`（含端点）；越界返回 `DEVICE_COORDINATE_OUT_OF_BOUNDS`。护栏在第 2 项已用 `MODEL_ACTION_INVALID` / `coordinate_out_of_bounds` 先行拒绝（04 §4.4），设备层是最后一道防线，不做 clamp。
- **绑定层坐标语义（版本敏感）**：G0 预研在 maa-node 5.14.2 实测，`post_click` 的入参按截图空间解释（960×720 空间中的 (480,360) 最终在 400×300 客户区 200,150 处产生消息）。该语义随绑定层版本可能变化，升级后必须按 6.9 复验；`DevicePort` 对外只暴露 0–1，语义适配收敛在 `device/` 内部，不影响上层。

### 6.6 MaaFramework 集成

**集成形态**（PRD §8.3、§14、§17）

| 形态 | 说明 | 优点 | 代价 |
|---|---|---|---|
| A. Node 绑定（`maa-node`）在主进程内 | 直接调用绑定层创建 Win32 控制器 | 调用链短、延迟低、实现简单 | 原生崩溃会波及主进程；需 G0 崩溃捕获与 M1 soak 兜底 |
| B. 独立进程（`maactl` 或自建宿主）+ stdio/本地回环 | 设备能力经 IPC 暴露，主进程只持 `DevicePort` 客户端 | 崩溃隔离、可单独替换 | 多一层 IPC 与延迟；分发二进制仍属 LGPL 义务 |

GUI 首版固定 Electron `utilityProcess` 设备宿主，CLI 使用等价子进程协议，以满足崩溃隔离与上层捕获；主进程内原生绑定不进入首版。只动态链接或独立进程调用 MaaFramework DLL，**不静态链接**、不把 MaaFramework 源码复制进本仓库（PRD §14）。独立进程不自动免除分发 MaaFramework 二进制时的声明与源码义务（PRD §14）。

**Bootstrap 错误守卫**：宿主入口先安装无依赖 `installBootstrapErrorGuard()`，再动态加载 Maa 绑定；加载成功后立即拆除守卫，避免与宿主生命周期处理器重复上报。加载失败、未处理 rejection 或未捕获异常时，守卫先向父进程发送 typed error，再 `setImmediate(() => process.exit(1))`，映射 `DEVICE_HOST_START_FAILED` / `bootstrap_load_failed`；ready 超时且无 exit 信号映射 `DEVICE_HOST_ZOMBIE` / `host_ready_timeout`，父进程终止宿主并进入失败路径。Acting/Verifying 等待宿主响应必须有 RunController 显式超时，超时映射 `DEVICE_HOST_ZOMBIE` / `host_zombie_detected` 并进入 Failed，不无限等待。IPC 不假设 `SharedArrayBuffer` 可跨边界传输；高频载荷使用 MessagePort 或普通结构化克隆。

**版本锚定**（PRD §8.3、v2.8）

G0 必须记录并在发布物中固化的锚定表：

| 字段 | 内容 | 说明 |
|---|---|---|
| `maaFrameworkVersion` | 精确到主/次/修订/预发布 | 运行时从绑定层读取；四段都进缓存键 |
| 绑定层版本 | `maa-node` / `maactl` 包名与精确版本 | 与 Maa 版本分别记录 |
| 最低支持版本 | 由 G0 实际通过的版本与能力测试确定 | 不凭上游功能引入版本号推定（v2.8） |
| API 兼容证据 | 锁版本下截图/输入/窗口/枚举符号核对记录 | 引用 G0 证据编号 |
| Windows 下限 | 10 1903+（PRD §0）；`anchored_touch` 另需 ≥10 1809 | — |

运行时读不到完整版本视为打包缺陷：返回 `DEVICE_VERSION_UNANCHORED`，不进入探测、不使用缓存、本次运行停止。升级 MaaFramework 或绑定层时：复验 API 签名、输入方式枚举与窗口状态恢复 → 更新锚定表 → 探测缓存随版本段自动失效（PRD §5.1、§8.3）。

**概念级 API 映射**

| 灵弈能力 | MaaFramework 侧 | 本层适配 | G0 验证点 |
|---|---|---|---|
| 窗口枚举 | Win32 控制器窗口列表 | 过滤、排序（6.2） | 返回结构、hwnd 语义 |
| 控制器创建 | hwnd + 截图方式 + 输入方式 | 每个绑定一个控制器；**探测链按候选方式重建控制器** | 重建不改窗口状态；方式可在运行期切换 |
| 截图 | 截图方式枚举（6.3） | `Frame` 封装、ROI、黑帧检查 | 帧尺寸、缩放语义、伪最小化 |
| 点击 | `post_click` 等指针接口 | 0–1 → 截图空间换算（6.5） | 坐标语义（截图空间 vs 客户区） |
| 按键 | 按键发送接口 | 白名单已在运行时护栏校验（04 §4.4） | 键码映射、消息方式送达 |
| 窗口状态 | 绑定层查询（见下方缺口） | `WindowState` | Z-order/置顶/图层/不透明度/前台/光标可得性 |
| 空闲清理 | 控制器 `inactive` / idle | `anchored_touch` 恢复判定 | 恢复时机与幂等 |

**已知缺口：窗口状态查询**。PRD §5.1 要求探测前后对比 Z-order、置顶、图层样式、不透明度、前台窗口与光标位置，但绑定层未必直接暴露这些只读查询。若绑定层不提供，设备层内置只读查询适配器（Win32 只读 API，非注入、非截图、非输入），实现方式与依赖在 G0 决定，并在 02 章登记为 PRD §14"不引入第二套设备库"的只读查询例外。该缺口影响 6.4 的副作用判据与 G0-5，列入 6.11 待决 3。

**分发与合规技术钩子**（PRD §14、NFR-08）

- **替换验证钩子**：MaaFramework 二进制从固定目录加载；应用启动的完整性/哈希校验必须排除 Maa 二进制，代码签名不阻断替换。用接口兼容、单独构建的 Maa DLL（或独立进程二进制）替换后，灵弈必须能重新加载并通过核心冒烟。替换后版本变化导致缓存失效并重新探测是预期行为，不是启动阻断。仅证明"文件是 DLL"不算验证通过（PRD §14）。
- **DirectML**：不需要 GPU 加速时分发物不得包含 `DirectML.dll`，打包检查验证其不存在；未来若分发，须按 PRD §14 记录来源、版本、未修改声明、再分发依据与删除说明，并验证删除后核心功能可用。
- **LGPL 合规记录技术字段**（记录由 08 章发布门持有，字段由设备层与打包检查提供）：

| 字段 | 取值 | 来源 |
|---|---|---|
| `maaFrameworkVersion` | 精确四段版本 | `DeviceCapabilities` |
| `binding` | 包名、版本、文件哈希 | 构建产物 |
| `distributedFiles` | 实际分发的 Maa 文件清单与 sha256 | 打包检查 |
| `modified` | 是否修改过 Maa 文件 + 修改声明 | 开发流程 |
| `distributionPath` | 首版固定 `bundled_binary` | 安装包扫描；出现其他值即发布失败 |
| `integrationForm` | `dynamic_link_dll` \| `separate_process` | 集成形态 |
| `lgplSectionPath` | `4d0` \| `4d1` + 理由 | 法务/发布评审 |
| `sourceOffer` | 对应精确版本的源码位置或书面要约 | 发布物 |
| `notices` | GPL/LGPL 全文、Maa 版权声明、界面显示位置 | 发布物 |
| `directml` | 未分发，或来源/版本/依据/删除说明 | 打包检查 |
| `replacementVerification` | 干净环境替换测试的时间、结果、证据引用 | G0 草案、G4 实做 |

`distributionPath` 首版固定为 `bundled_binary`；`user_installed_runtime` 后置，不进入首版打包、加载与验收矩阵。`integrationForm` 与分发路径仍分开记录。

### 6.7 超时与取消

**超时**

- 每个设备方法有方法级超时（默认值见 6.1，均为估算/待实测）；运行时步骤超时（04 §4.5）是外层上限，两者以先到者为准。
- 超时发生在**发送调用之前** → `InputDispatchResult.outcome = 'not_sent'`，上层可按策略安全重试；超时发生在**发送调用已执行之后** → `outcome = 'unknown'`，上层按 04 §4.3 处理，禁止当作未发送。
- `screenshot` 超时返回 `DEVICE_TIMEOUT`；`click`/`key` 超时返回携带 `outcome` 的结果而非裸错误，保证"是否可能已发"可判定。

**取消**（NFR-03、04 §4.3）

- `cancel(reason)` 设置取消纪元并中止所有挂起调用；此后任何新的发送调用在发起前被拒绝（`DEVICE_CANCELLED`）。
- **保证**：`cancel()` 返回之后不再开始任何新的输入发送；已在途的发送不受撤回（`unknown`），其方法级超时上限 ≤2s 由运行时保证。NFR-03 的"取消后 2 秒内停止发送新输入"由两层共同满足：设备层在每次发送前检查取消标志（强于 2s），运行时在 2s 窗口内不再发起发送。
- 取消发生在 `wait`/`screenshot` 等只读方法：立即中止，无副作用。
- 探测取消：在当前尝试之间检查取消；在途的探测点击可能为 `unknown`，但探测目标按契约可逆（6.4），只记日志、不进入待确认副作用流程。
- **设备层从不内部重试输入**：重试只发生在运行时（04 §4.5），避免一次 `unknown` 发送被静默重复。
- 绑定层进程崩溃或退出：调用直接失败（`DEVICE_MAA_LOAD_FAILED` 或传输错误），由上层进入 `Failed` 并保留 Trace（G0-7）；运行中不自动重启设备宿主，下一次运行再重建。

### 6.8 MockDevice 与测试钩子

`MockDevice` 实现同一 `DevicePort`，用于 NFR-02 要求的"无真机、无模型可测"：

- 注入确定性时钟与帧提供器；帧可按场景合成（尺寸、内容、变化时间线可编排）。
- 记录每次方法调用的时间戳、参数与结果（调用日志），供 NFR-03 与探测链测试断言。
- 探针验证器可用 `FakeProbeVerifier` 直接返回预设断言结果；断言引擎的真实求值在独立测试中覆盖。
- 故障注入点必须覆盖：

| # | 故障点 | 注入方式 | 期望上层行为 |
|---|---|---|---|
| 1 | 截图黑帧 | 返回全黑/单色帧 | 回退下一种方式；持续失败 → `DEVICE_CAPTURE_FAILED` / `black_frame` |
| 2 | 截图异常 | 抛出绑定层错误 | `DEVICE_CAPTURE_FAILED`；按步骤失败策略处理 |
| 3 | 窗口丢失 | 绑定后标记窗口消失 | `not_sent` + `DEVICE_WINDOW_LOST`；不再发送任何输入；运行 `Failed` |
| 4 | 绑定不匹配 | PID/类名/启动时间变化 | `DEVICE_BINDING_MISMATCH`；产生副作用前停止 |
| 5 | 输入方式被拒 | 点击后断言不成立 | 探测：尝试下一方式；复跑：后置断言失败 → 重试策略 |
| 6 | 发送前超时 | 延迟超过方法超时且未调用发送 | `not_sent`；允许安全重试 |
| 7 | 发送后超时/中断 | 已调用发送后返回 `unknown` | `irreversible`/`dangerous` 记待确认副作用（LY-15、04 §4.3） |
| 8 | 取消 | 在 `wait`/发送边界调用 `cancel` | `cancel()` 后零新发送；调用日志时间差满足 NFR-03 |
| 9 | 慢截图 | 注入 1–2s 截图延迟 | 记录 `captureMs`；不改变行为语义；超时按 6.7 处理 |
| 10 | 帧尺寸变化 | 运行中改变帧宽高 | 下一步输入前 `DEVICE_GEOMETRY_UNSUPPORTED` / `frame_size_changed` |
| 11 | 无安全探测目标 | `ProbePlan.target` 缺失 | `unverified`；调用日志中探测点击数为 0 |
| 12 | `anchored_touch` 不可用/不恢复 | 能力标记 unavailable / Z-order 不恢复 | 退化链生效 / 该档案停用并记录 |
| 13 | 候选方式移动光标 | 探测结果标记 `cursorMoved` | 该方式不得标记后台可用 |
| 14 | 前台未授权 | 无 `foregroundConsent` 调用前台 | `DEVICE_FOREGROUND_NOT_ALLOWED` |
| 15 | 最小化窗口 | 绑定最小化窗口后输入 | `not_sent` + `DEVICE_INPUT_UNAVAILABLE`；按 PRD §8.2 拒绝输入并说明 |
| 16 | 探测内部失败 | 截图/枚举异常 | `DEVICE_PROBE_FAILED`；运行 `Failed`；Trace 保留 |

Mock 场景以 JSON fixture 描述，G1 用 `npm test` 覆盖（PRD 附录 B）。

### 6.9 G0 选型验证实验

G0 的交付是"参考任务、设备探针、依赖验证"（PRD §12.2）。逐条实验：

| # | 条件（来源） | 实验步骤 | 通过判据 | 证据留存 |
|---|---|---|---|---|
| G0-0 | 参考任务选定（PRD §2.2） | 按 §2.2 的七条标准筛选候选游戏与任务；另选一条只读导航任务 | 七条全部满足；任务有可重置的等价流程 | 选型记录：游戏、版本、任务步骤清单、七条核对 |
| G0-1 | 截图成功且可被断言证明（§12.2 G0、§8.1） | 绑定参考窗口 → `FramePool` 截图 → 触发一次已知 UI 变化 → 前后帧求值断言 | 截图非黑、随界面变化、断言可判定；记录 `captureMs` | 前后帧哈希、断言结果 JSON、帧对本地留存 |
| G0-2 | 点击成功且后置断言成立（§12.2 G0、§8.3） | 在安全目标上点击 → 断言验证状态变化 | 后置断言成立；探测前后窗口状态无非预期变化 | 探测日志、帧对、`WindowState` 快照 |
| G0-3 | ≥2 种后台输入方式可用（§8.3） | 按 6.4 链逐方式探测；每方式重复 5 次（估算） | ≥2 种方式被断言证明；若仅前台可用，按 §8.2 处理并记录用户决定 | 每方式 `ProbeAttempt` 表、接受率 |
| G0-4 | 版本锚定（§8.3、v2.8） | 读四段版本；核对截图/输入/窗口/枚举 API 签名；记录绑定层版本；用实测确定最低支持版本 | 四段可读；签名核对有记录；最低版本有实测依据 | 版本锚定表、API 核对清单 |
| G0-5 | `anchored_touch` 验证或退化（§8.3、v2.8） | 可用时：未遮挡与遮挡两种目标各测；记录闪烁与不透明度/Z-order 变化；控制器 idle/`inactive` 后比对恢复。不可用时：记录原因并验证退化候选序列 | 三项状态恢复、闪烁已记录、无非预期残留；或不可用原因 + 退化链验证完成，不阻塞 G0 | 前后窗口状态、探测日志、可选录屏 |
| G0-6 | Electron 打包后原生依赖可加载（§8.3） | electron-builder 打包 → 干净 Win10 1903+/11 x64 安装启动 → `capabilities()` | 原生模块加载成功；返回版本与锚定一致 | 安装包哈希、启动日志 |
| G0-7 | 崩溃/超时/进程退出可捕获（§8.3） | 杀游戏进程；杀设备宿主（独立进程形态）；注入挂起与超时 | 上层进入 `Failed`/`Aborted` 并带错误码；无僵尸进程；Trace 保留 | 运行报告、事件日志 |
| G0-8 | LGPL G0 草案（§8.3、§14） | 按 6.6 字段表填写：分发路径判定、集成形式、源码提供方式、替换/重新链接验证路径 | 字段齐全、结论可复核；替换路径在 G0 可执行（G4 实做） | 合规记录草案 |
| G0-9 | 探测副作用为 0（§12.1） | 汇总 G0-2/G0-3/G0-5 的全部探测：前后对比游戏状态账本与窗口状态 | 非预期变化数为 0；`anchored_touch` 闪烁单列且已恢复 | 对比汇总表 |

**探测后恢复（G0-2/G0-3 共用）**：探测判定 `verified` 后按档案 `recover` 恢复目标状态。`restore_click` 用已接受方式点击 `restorePoint`；`auto` 先按一次 Escape，仍无变化再试 `restorePoint`；最多一次，`timeoutMs` 为等待上限。恢复结果写入 `InputProbeResult.recovery`；恢复失败只记录并告知用户，不改写 `verified`（§6.4 第 5 步），也不计入 §6.9A 的窗口副作用停用——后者只针对 `anchored_touch` 的 Z-order/不透明度恢复。

**证据留存**：JSON 探测报告、断言结果与版本锚定表提交到 `docs/g0-evidence/`（G0 时新建），每个证据文件带 sha256；原始截图可能含游戏画面与账号信息，默认不入库，仅本地留存并在索引中记录哈希与说明（PRD §10.3）。

### 6.9A v1.1 设备闭合规则

- 探测计划区分普通探测与 G0 穷举探测；G0 必须探满并记录至少两种可用后台指针方式。结果分别保存 `acceptedPointerModes[]` 与 `acceptedKeyModes[]`；键盘未单独验证时 `keyMode='unverified'`，含按键步骤的 Workflow 不得无人值守运行。
- 探测点击前执行危险元素检查与状态账本快照；任一检查失败即 fail-closed、不发送点击。恢复失败停止探测链、不写 verified 缓存，并计为非预期残留。
- 探测缓存键加入绑定包名与精确版本；`exeIdentity` 缺失时禁止跨会话 verified 缓存，改为每次运行前重探测。
- ROI 帧保存完整帧尺寸与 ROI 原点；点击坐标只以完整截图空间为几何基准，ROI 帧不得直接换算点击坐标。
- 发送开始后的超时或取消一律 resolve `unknown`；只有发送前取消可记 `not_sent`。取消验收断言取消请求后新发送数为 0。
- 窗口字段逐项标注来源；权限级别、锁屏、Raw Input 疑似场景与最小化状态必须在发送前形成状态门。绑定层不提供且 PRD 未批准只读例外时，G0 不通过。
- 黑帧判定只用于探测阶段；运行中不得静默切换截图方式或几何基准。
- 截图方式逐个探测、逐个缓存；每次调用只传一个已验证方式，禁止把多个方式按位或后交给 MaaFramework 自动选择最快方式。
- 环境指纹与探测缓存包含灵弈进程和游戏进程的完整性级别；低完整性向高完整性窗口发送消息可能被静默丢弃，必须以状态变化断言证明送达。
- 探测失败区分 `input_not_accepted`（输入已发出但目标未接受）与 `input_requires_elevation`（宿主完整性级别低于游戏进程）。后者是可恢复结果，不写永久不支持缓存；提示用户以管理员身份重启设备宿主后重探。
- `GameProfile.inputPreferences.preferredMode` 只是已知可用方式提示；探测以实测为准，偏好仅在多个方式都可用时作 tie-breaker，不得跳过探测或降低安全门。
- `AnchoredTouch` 区分瞬时新增图层样式、idle 后恢复、既有/其他模块保留、未恢复四种状态；只有未恢复或未遮挡时异常变化才停用并计残留。

### 6.10 验收映射

| 需求 | 契约字段 / 测试钩子 | 验收方式 |
|---|---|---|
| LY-01 窗口发现与能力探测 | `WindowSummary`、`WindowBinding`、`ProbeCacheKey`、`InputProbeResult`、`ProbeCacheRecord` | Mock：不支持环境（独占全屏、最小化、权限不匹配）在副作用前停止；逐字段改写缓存键各触发一次失效；`anchored_touch` 不可用时退化链生效；探测前后窗口状态对比断言非预期变化为 0；`npm test`（G1） |
| LY-02 截图、点击、按键与等待 | `Frame`、`InputDispatchResult`、`InputOptions`、`keyMode` | FakeDevice 下断言各方法语义与三态 `outcome`；参考任务真实窗口的后置断言验收见 G0-1/G0-2（真实游戏单独记录环境，PRD 附录 B） |
| LY-15 危险动作策略（设备侧贡献） | `InputDispatchResult.outcome`、`DevicePort.cancel` | 注入"已发发送后中断"→ `unknown`，断言运行时记待确认副作用、设备层不自动重试；取消后零新发送；`npm test` |
| NFR-02 无真机无模型可测 | `MockDevice`、`FakeProbeVerifier`、JSON fixture | 全部设备测试不依赖真实窗口与模型；`npm test` |
| NFR-03 超时与取消 | 方法级超时、取消纪元、Mock 调用日志时间戳 | 取消后无新输入发送；最后一次发送与取消请求的时间差 ≤2000ms；`npm test` |
| G0 条件 | 6.9 实验矩阵与证据索引 | 真实游戏 + 干净 Windows 环境执行 G0-0 至 G0-9，证据入 `docs/g0-evidence/` |

### 6.11 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | utilityProcess 设备宿主的 IPC 与恢复细节 | 崩溃隔离、延迟、打包与 LGPL 记录 | GUI 固定 utilityProcess，CLI 等价子进程；G0 验证宿主崩溃后 GUI、Trace 与运行锁可恢复 | MausBot（架构），G0 |
| 2 | `SendMessageWithWindowPos` 与锁定绑定层枚举的实际映射（是否存在不动光标的等价项） | 探测链第 2 项与"后台不动光标"承诺 | G0 版本锚定表登记实际符号；无等价项则该项不进后台候选，链退化为 1 → 3 → 4 | 设备工程师 + G0 评审 |
| 3 | 窗口状态查询（Z-order/置顶/图层/不透明度/前台/光标）的实现路径 | 探测副作用判据、`anchored_touch` 恢复验证能否落地 | 绑定层不暴露时，设备层内置只读 Win32 查询适配器（非注入/非截图），在 02/03 章登记为 §14 只读查询例外 | MausBot（02/03 契约） |
| 4 | 截图/输入延迟预算（PRD v3.0 无数字） | NFR 与体验指标、G1 之后的回归基线 | G0 采集基线；M1 前补指标（截图与输入各自 P95，估算值待实测后定） | 产品（MausBot）+ 测试发布工程师 |
| 5 | 前台模式的截图方式与授权粒度 | 安全提示与可用性 | 截图仍只用 FramePool/PrintWindow；前台授权绑定本次运行、GameProfileRef 与 Workflow 版本，不跨运行复用 | 产品 |
| 6 | 游戏档案缺少 `probeTargets` / 危险元素清单契约字段 | 无安全目标时只能走 `unverified`，影响首次体验 | 03 章给 GameProfile 补 `probeTargets`（点、变化断言、危险检查、恢复策略）；缺失则该档案走未验证路径 | MausBot（03 契约） |
| 7 | 键盘通道的独立探测 | LY-02 按键验收、探测副作用风险 | 键盘固定走首个被接受的消息方式，不做独立按键探测；参考任务依赖按键时在 G0 用只读窗口验证送达 | 设备工程师 + G0 |
| 8 | 未验证输入方式是否允许无人值守调度 | 调度安全边界 | 不允许：未验证方式仅限手动启动且每次确认；调度器只运行已验证输入方式的 Workflow | 产品 |
| 9 | 滚轮/滑动支持 | 参考任务若含列表滚动则无法执行 | 首版不做（与 04 §4.12-5 一致）；G0 选任务时避开必须滚动的流程；`anchored_touch` 明确不承诺滚轮 | 产品，G0 前 |

**跨章备注**：6.1 的 `DEVICE_` 错误码已登记进 §3.14；`EnvFingerprint`、`ProbeCacheKey` 与 `ProbeCacheRecord` 已在 `src/contracts/device.ts` 落成 Zod schema；6.6 的 LGPL 字段表与 08 章发布检查表是同一记录的两端，冻结前对齐字段名。

## 7. GUI 技术设计

本章是技术设计，不是视觉稿；视觉规范（色板、间距、组件皮肤）后续单独出，但所有界面决策以 `docs/PRD.md` v3.0 §11.1 为唯一依据。GUI 的定位是「应用服务层的投影」：对话流、卡片、右栏都只是运行时事件与资产状态的视图，渲染进程不含业务逻辑，也不直接接触设备、模型与密钥。

### 7.1 GUI 架构

```text
┌────────────────────────────── Renderer（React，sandbox） ─────────────────────────────┐
│  pages/shell · conversation · cards · right rail · secondary sheets                  │
│  zustand stores（§7.8）  ←  window.lingyi（preload 最小 API）                        │
└───────────────────────────────────────┬───────────────────────────────────────────────┘
                                        │ allowlisted invoke / event（Zod）
┌──────────────────────────────── Preload（contextBridge） ─────────────────────────────┐
│  window.lingyi.invoke(channel, payload) · window.lingyi.onRunEvent(listener)          │
│  无 Node 全局、无 fs、无 shell；只转发 §7.2 白名单通道                                  │
└───────────────────────────────────────┬───────────────────────────────────────────────┘
                                        │ ipcRenderer.invoke / webContents.send
┌──────────────────────────────── Main（Electron 主进程） ──────────────────────────────┐
│  ipc/router（通道注册 + Zod 校验 + 错误映射）                                          │
│  app/*：SessionService · RunService · CandidateService · CapabilityService             │
│         ScheduleService · ActivityService                                             │
│  core/*：RunController · Compiler · AssertionEngine · SkillRegistry · store/*          │
│  device/* model/*                                                                     │
│  EventSink → RunEventBroker（批次、seq、环形缓存、快照）                                │
│  自定义协议 lingyi-frame:// → AssetStore 内容寻址 PNG（只读）                          │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

**职责边界**

| 层 | 负责 | 明确不做 |
|---|---|---|
| Renderer | 布局、对话流与卡片渲染、输入、本地 UI 状态 | 不导入 `core/*`、`device/*`、`model/*`、`store/*`；不读文件；不发网络请求；不接触 API Key |
| Preload | 暴露最小、类型化、白名单化的 API | 不暴露通用 `ipcRenderer`；不做业务编排；不持有状态 |
| Main | 全部业务逻辑、契约校验、运行控制、资产与密钥 | 不直接操作 DOM；不把业务规则写进 IPC handler 之外 |
| CLI | 进程内复用同一套 `app/*` 与 `core/*`（契约 §5） | 不复制 GUI 的业务逻辑 |

**安全默认值**（Electron 配置，G4 落地时逐项核验）：

- `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`。
- 只加载打包内的本地页面；`will-navigate` 与 `setWindowOpenHandler` 一律拒绝外部导航与新窗口。
- CSP：`default-src 'self'`；`img-src 'self' lingyi-frame: data:`；`script-src 'self'`；`connect-src 'none'`。Tailwind/Radix 定位需要 `style-src 'self' 'unsafe-inline'`，除此之外不加。
- 单实例锁：第二次启动聚焦已有窗口，不新开进程（避免双份调度器与运行锁冲突）。
- API Key 只存在主进程与操作系统凭据存储（PRD §10.3）；渲染进程只能看到模型档案的名称、能力与价格字段，永远拿不到密钥。
- 截图默认本地；探索/修复会把截图发送到用户配置的模型端点，界面必须明确提示（PRD §10.3，见 §7.6）。

**帧的传递**：截图帧不进 IPC 载荷，也不以 base64 塞进 zustand。主进程注册 `lingyi-frame://<sha256>` 协议，按内容哈希从资产库读取 PNG，只读、限定当前库内存在的哈希、不做路径拼接；渲染进程只持有 `FrameRef`/`frameSha256`，`<img src>` 按需取图。这样事件流保持小载荷，帧缓存与 Trace 的内容寻址一致（05 §5.5）。

**窗口与退出**：首版使用系统原生标题栏，不做自绘标题栏（估算决策，降低可访问性与跨版本风险）。关闭窗口、托盘与运行中退出的行为见 §7.12 待决 1。

### 7.2 IPC 契约

**命名**：`lingyi:<domain>:<verb>`，全小写；domain 限于 `session`、`goal`、`run`、`candidate`、`auth`、`capability`、`budget`、`schedule`、`activity`。动词用 `list/get/open/submit/start/stop/...`，不复用含义模糊的 `send/exec`。

**三类消息**

```ts
type IpcRequest<T> = { requestId: string; payload: T };

type IpcResult<T> =
  | { requestId: string; ok: true; data: T }
  | { requestId: string; ok: false; code: string; detail?: string; message: string };

type SequencedRunEvent = { seq: number; event: RunEvent }; // event 字段以 04 §4.2 为准

type RunEventBatch = {
  runId: string;
  seqFrom: number;
  seqTo: number;
  events: SequencedRunEvent[];   // 升序、连续、无空洞
  emittedAt: string;
};
```

- **请求/响应**：渲染进程 `invoke(channel, payload)`，主进程返回 `IpcResult`。主进程在处理前用 `contracts/ipc.ts` 的 Zod schema 校验请求；响应在返回前校验。渲染进程对响应做防御性校验，失败按 `IPC_RESPONSE_INVALID` 处理并可重试一次。
- **事件**：只允许主进程 → 渲染进程，通道只有 `lingyi:run:event` 与 `lingyi:capability:event`。事件不承载请求语义；渲染进程不得通过事件回传命令。
- **白名单**：preload 冻结一份通道清单与每个通道的请求 schema 引用；清单外通道在 preload 与主进程两层拒绝，返回 `IPC_CHANNEL_UNKNOWN`。不存在「任意主进程调用」通道。
- **错误**：IPC 层只透传契约错误码与中文 `message`；不把异常堆栈、绝对路径、密钥或完整提示词写进响应（NFR-06、LY-16）。未知异常统一 `IPC_INTERNAL_ERROR`，详情只进主进程日志。
- **幂等**：`stop`、`pause`、`resume` 以 `runId` 幂等；重复 `stop` 返回当前边界而不是报错。`publish` 以 `candidateId` 幂等，已发布返回同一 `PublishedRef`。`auth:respond` 以 `authId` 幂等，重复提交返回首次结果。
- **节流与背压**：主进程按「80ms 或累计 16 条，先到者」合批（估算），`budget.updated` 只保留最新值参与批次；`run.state`、`guard.rejected`、`authorization.required`、`side_effect.interrupted`、`run.ended` 不得被合并丢弃。渲染进程若处理不过来，只丢弃可重建的 UI 提示，不丢弃状态迁移事件。

preload 为每次 `invoke` 生成 `requestId` 并包成 `IpcRequest<payload>`；主进程在响应中回显该 ID。下表「请求」列给出的是 `payload` 类型。

**首版通道清单**

| 通道 | 类型 | 请求 → 响应 | 说明 |
|---|---|---|---|
| `lingyi:session:list` | invoke | `{}` → `SessionSummary[]` | 左栏会话列表 |
| `lingyi:session:open` | invoke | `{ sessionId }` → `SessionView` | 会话、消息投影、候选与运行摘要；窗口重开后重建用 |
| `lingyi:goal:submit` | invoke | `GoalSubmitRequest` → `GoalAcceptance` | 一句话目标 + 模式；探索/工作必须带预算 |
| `lingyi:run:subscribe` | invoke | `{ runId, fromSeq }` → `{ lastSeq }` | 订阅后续事件；`fromSeq` 用于重放 |
| `lingyi:run:snapshot` | invoke | `{ runId }` → `RunSnapshot` | 报告 + 最近事件 + `lastSeq` + `pendingSideEffects`；事件缺口时全量重建 |
| `lingyi:run:evidence` | invoke | `{ runId }` → `RunEvidence` | Trace 最近 20 步的工具结果摘要；展开证据时按需读取，完整内容仍在 artifact |
| `lingyi:run:event` | event | `RunEventBatch` | 运行事件流（04 §4.2 事件表） |
| `lingyi:run:correct` | invoke | `CorrectionRequest` → `CorrectionReceipt` | 运行中纠正；回执标明生效边界 |
| `lingyi:run:stop` | invoke | `{ runId }` → `StopReceipt` | 取消整个 Loop |
| `lingyi:run:interruptStep` | invoke | `{ runId }` → `CancelStepResult` | 「立即中断当前步骤」，返回 04 §4.3 的四种结果 |
| `lingyi:run:pause` | invoke | `{ runId }` → `void` | 暂停并写 checkpoint |
| `lingyi:run:resume` | invoke | `{ runId, fromCheckpoint? }` → `ResumeReceipt` | 缺省 `fromCheckpoint:false` 只解除暂停；`true` 要求从磁盘 checkpoint 重建（活跃运行拒绝）。待确认副作用未清除时错误码 `RUN_RESUME_BLOCKED`，`detail` 含待确认步骤 |
| `lingyi:candidate:get` | invoke | `{ candidateId }` → `CandidateView` | 候选 + 证据可用性 + `publishBlockers` |
| `lingyi:candidate:edit` | invoke | `CandidateEditRequest` → `{ candidateId }` | 卡片内改参数/阈值/超时，生成新 Candidate |
| `lingyi:candidate:publish` | invoke | `{ candidateId, acknowledgedBadges }` → `PublishedRef` | 发布前必须展示「未经 Golden 验证」等徽标并随确认提交 |
| `lingyi:candidate:reject` | invoke | `{ candidateId, reason? }` → `void` | 写入拒绝历史（05 §5.10） |
| `lingyi:auth:respond` | invoke | `AuthorizationDecision` → `AuthReceipt` | 危险动作逐项授权 |
| `lingyi:capability:get` | invoke | `{}` → `CapabilitySnapshot` | 右栏连接与能力 |
| `lingyi:capability:listWindows` | invoke | `WindowFilter?` → `WindowSummary[]` | 窗口选择器 |
| `lingyi:capability:bind` | invoke | `WindowTarget` → `{ jobId }` | 绑定并触发探测；进度走 `capability:event` |
| `lingyi:capability:reprobe` | invoke | `{ reason: 'user_request' \| 'input_anomaly' }` → `{ jobId }` | 用户主动重探测/标记输入异常（PRD §5.1） |
| `lingyi:capability:event` | event | `CapabilityEvent` | 探测进度、窗口丢失、能力状态变化 |
| `lingyi:budget:get` | invoke | `{ runId? }` → `{ policy: BudgetPolicy; snapshot: BudgetSnapshot }` | 右栏预算；缺省取当前运行 |
| `lingyi:schedule:list` | invoke | `{}` → `ScheduleSummary[]` | 右栏定时任务（只读） |
| `lingyi:activity:today` | invoke | `{}` → `ActivitySummary` | 右栏今日活动 |

次级入口必须有完整通道：资产列表/详情/版本/回滚、日志读取、设置读取与写入、调度创建/启停/历史、录制控制与能力绑定失败/取消事件。界面出现入口而无通道时，该入口不得进入首版。

**核心 GUI 载荷**（契约落点：`contracts/ipc.ts`，字段变更须升 `schemaVersion`）：

```ts

type GoalSubmitRequest = {
  sessionId?: string;                          // 缺省新建会话
  text: string;                                // 一句话目标
  mode: RunMode;
  workflowRef?: { id: string; version: string };// rerun 必填
  budget?: BudgetPolicy;                       // explore/work 必填（PRD §9.2）
  windowBindingId?: string;                    // 窗口模式：缺省用当前绑定；work 缺省
};

type GoalAcceptance = {
  sessionId: string;
  messageId: string;
  runId?: string;
  accepted: boolean;
  warnings?: Notice[];                         // 输入方式未验证、模型能力不足等
  code?: string;
};

type CorrectionRequest = { runId: string; text: string; refs?: EvidenceRef[] };

type CorrectionReceipt = {
  accepted: boolean;
  boundary: 'before_input' | 'waiting' | 'after_input';
  effectAt: 'immediate' | 'next_decision' | 'after_verify';
  maxWaitMs?: number;                          // 仅 after_input：当前步骤 timeoutMs 剩余
};

type StopReceipt = {
  stopRequestedAt: string;
  boundary: 'before_input' | 'waiting' | 'after_input';
};

type ResumeReceipt = {
  resumed: boolean;
  pendingSideEffects: PendingSideEffect[];     // 仅成功恢复时返回；阻断由 RUN_RESUME_BLOCKED 表达
};

type AuthorizationDecision = {
  authId: string;                              // 关联 authorization.required 事件
  scope: { runId: string; stepId: string; workflowVersion?: string };
  decision: 'approve_once' | 'deny';
};

type CardRef =
  | { cardType: 'run'; id: string }            // runId
  | { cardType: 'candidate'; id: string }      // candidateId
  | { cardType: 'authorization'; id: string }; // authId

type Notice = {
  severity: 'info' | 'warning' | 'error' | 'privacy';
  code?: string;
  text: string;
  actions?: Array<{ actionId: string; label: string }>;
};

type SessionSummary = {
  sessionId: string;
  title: string;                               // 首条用户目标截断
  mode: RunMode;
  lastRun?: { runId: string; terminal?: TerminalState; at: string };
  updatedAt: string;
};

type RunSummary = {
  runId: string;
  mode: RunMode;
  startedAt: string;
  terminal?: TerminalState;
  reportRef?: string;
  recovery?: RunRecovery;                     // 仅 session:open 的未终止运行
};

type RunRecovery = {
  available: boolean;                         // false 时 blockedReason 给出原因
  resumedFrom?: number;                       // checkpoint.traceSeq
  workflowRef?: WorkflowRef;                  // rerun 执行对象
  pendingSideEffects: PendingSideEffect[];    // 未确认副作用；非空即禁止重建
  blockedReason?:
    | 'pending_side_effect'
    | 'checkpoint_missing'
    | 'checkpoint_invalid'
    | 'mode_unwired';
};

type RunSnapshot = {
  report: RunReport;                           // 运行报告，字段由 03 章定义
  lastSeq: number;
  recent: SequencedRunEvent[];                 // 最近事件，供重放与卡片重建
  pendingSideEffects: PendingSideEffect[];
};

type SessionView = {
  session: SessionSummary;
  items: ConversationItem[];                   // 对话投影（§7.4）
  runs: RunSummary[];
  candidates: CandidateView[];
  activeRun?: RunSnapshot;
};
```

`RunEvent`、`PendingSideEffect`、`CancelStepResult`、`BudgetPolicy/BudgetSnapshot` 一律引用 04 章定义，不在此复制同形类型（契约 §2）；`TerminalState`、`RunState`、`SideEffectLevel`、`EvidenceRef`、`WorkflowCandidate`、`SkillCandidate` 同理引用 04/05 章。`authId` 为 GUI 关联所需的新增字段，04 的 `authorization.required` 事件需补该字段，列入 §7.12 待决 7。

进程重启后没有 `activeRun` 时，`session:open` 对每个未终止运行附 `recovery`。渲染层据此建立「已中断」运行卡：只有 `available && pendingSideEffects.length === 0` 才启用「从检查点重建」；点击发 `run:resume { fromCheckpoint: true }`，收到 `rebuilt` 后显示 `resumedFrom`，之后只应用新分段事件。待确认副作用、缺失/损坏 checkpoint、未接线的 record/replay 在按钮上直接禁用并给出原因，不能等用户点击后才用 `RUN_RESUME_BLOCKED` 拒绝。

**合稿登记**：本章新增 IPC 族成员 `IPC_CHANNEL_UNKNOWN`、`IPC_PAYLOAD_INVALID`、`IPC_RESPONSE_INVALID`、`IPC_INTERNAL_ERROR`，需在 00-CONTRACT §7 登记；通道 schema 在 03 章契约中落成 Zod。

### 7.3 布局与导航

首屏即当前会话：三栏同时可见，不设首页或驾驶舱。

| 区域 | 内容 | 宽度（估算） | 交互 |
|---|---|---|---|
| 左栏 | 顶部搜索；会话列表；可折叠的 Workflow 库；底部「资产 / 版本 / 日志 / 设置」次级入口 | 280px，可拖拽 240–360px | 切换会话不丢运行；搜索同时过滤会话与 Workflow |
| 中栏 | 会话标题栏（目标、游戏窗口 chip、模式）；对话流；底部输入区与模式切换 | 自适应，最小 560px | 卡片内完成结构化操作，不跳页 |
| 右栏 | 连接与能力、当前运行与预算、定时任务、今日活动，四段可折叠 | 320px，可折叠为 48px 图标条 | 状态常驻，不打断对话 |

- **会话列表**：一行显示目标标题（首条用户目标的截断）、模式 chip、最近运行状态点、相对时间。一个会话对应一个目标及其全部 Trace、Candidate 与运行记录（PRD §11.1）。
- **Workflow 库**：折叠区，显示已发布版本与 stale 标记；点击在对话流中插入一条只读系统提示 + 快捷「复跑」按钮（不新增卡片类型）。
- **会话标题栏**：目标全文可展开；右侧显示当前绑定窗口（游戏名/窗口标题截断）与连接状态；窗口未绑定时显示「选择窗口」主按钮。
- **中栏结构**：标题栏 → 可滚动对话流 → 底部模式切换 + 输入框 + 发送。输入框上方固定模式切换，符合 PRD §11.1。
- **右栏**：四段均可折叠，折叠状态持久化；「当前运行」段在运行时自动展开。等待授权、待确认副作用时，右栏显示红色徽标与「跳到卡片」。
- **次级入口**：资产、版本、日志、设置、定时任务管理以覆盖式 Sheet 从右侧滑出，覆盖中栏但不销毁对话流；关闭后回到原滚动位置。首版不做拖拽画布、节点编辑和社区页面（PRD §11.1）。
- **空态**：无会话时中栏显示一句引导与模式说明；无绑定窗口时输入框禁用并指向右栏「选择窗口」；无模型档案时探索模式禁用并说明原因。
- **窄窗**：宽度小于 1200px 时右栏折叠为图标条；小于 900px 时左栏折叠为抽屉（估算断点）。首版按 1440×900 设计基准（估算），不做移动端布局。
- **选择窗口**：从标题栏或右栏打开模态，列出可见窗口（标题、类名、客户区、DPI），按游戏档案优先排序；绑定后在同一模态内显示探测进度与结果，失败时给出原因与可行操作（前台模式需在此明确同意，PRD §8.2）。

### 7.4 对话流

对话流是**可重建的投影**，不是第二份事实源：事实在会话记录、运行报告、Trace 与 Candidate 中；`session:open` 与 `run:snapshot` 能重建全部可见内容。

```ts
type ConversationItem =
  | { kind: 'user_goal'; itemId: string; text: string; mode: RunMode; at: string }
  | { kind: 'user_correction'; itemId: string; text: string; receipt?: CorrectionReceipt; at: string }
  | { kind: 'agent_progress'; itemId: string; runId: string; lines: ProgressLine[]; at: string }
  | { kind: 'agent_conclusion'; itemId: string; runId: string; terminal: TerminalState; summary: string; at: string }
  | { kind: 'card'; itemId: string; cardRef: CardRef; anchorItemId?: string }
  | { kind: 'system_notice'; itemId: string; severity: 'info' | 'warning' | 'error' | 'privacy'; text: string; actions?: Notice['actions']; at: string };

type ProgressLine = {
  at: string;
  text: string;                    // 确定性模板渲染，不是模型自由生成
  detailRef?: { traceId: string; stepId: string; seq: number };
  modelReason?: string;            // 探索模式下模型的一句理由，标注来源「模型理由」
};
```

**消息规则**

| 消息 | 来源 | 渲染规则 |
|---|---|---|
| 用户目标 | `goal:submit` 成功 | 一条用户气泡；同时创建绑定的运行状态卡 |
| 用户纠正 | `run:correct` | 一条用户气泡 + 生效边界 chip（§7.6）；不新建运行卡 |
| Agent 进展 | 运行事件 | 按「一次运行一组」追加行，不逐事件刷气泡；复跑/录制模式下由确定性模板生成，探索模式可附「模型理由」，但理由不代替断言结论 |
| Agent 结论 | `run.ended` + 运行报告 | 终止态摘要：耗时、步骤数、重试次数、模型调用数、诊断入口（PRD §4.2） |
| 卡片 | 事件或候选状态 | 见 §7.5；按 `cardRef` 原位更新，不重复插入 |
| 系统提示 | 能力、隐私、兼容性 | 图标 + 文本 + 可选按钮；不使用纯文本问答代替需要拍板的卡片 |

**卡片插入与更新规则**

| 触发 | 卡片 | 位置 | 更新策略 |
|---|---|---|---|
| 目标被接受、运行开始 | 运行状态卡 | 紧跟目标消息 | 同一 `runId` 只有一张，原位更新到终止态后冻结 |
| 编译/修复/进化产出 `ready_for_review` | Candidate 审查卡 | 追加到运行结论之后 | 同一 `candidateId` 一张；编辑生成新 ID 时显示「由上一候选生成」链 |
| `authorization.required` | 危险动作确认卡 | 追加到当前运行卡之后 | 同一 `authId` 一张；版本变化或运行结束置为失效只读 |
| 修复建议、迁移审查 | Candidate 审查卡（只读变体） | 追加 | 只读徽标明示，禁用发布/运行 |

**流式与顺序**

- 运行事件按 `seq` 排序渲染；出现 `seq` 缺口先入缓冲，一个批次后仍无法补齐则停止应用并请求 `run:snapshot`。
- 探索模式的「模型理由」可按 token 流式追加；确定性事件不做打字机效果，按批次出现即可。
- 长进展组默认只显示最近 3 行（估算）+ 「展开全部」；展开后按步骤时间线展示动作、副作用、断言结果、耗时与帧缩略图。
- 「展开证据」是卡片内联展开（Radix Collapsible），不是路由跳转；帧在展开时才通过 `lingyi-frame://` 拉取。
- 事件流断开：对话流顶部显示「与运行服务的连接中断，正在恢复」；按 `lastSeq` 重连并重放，重放完成前卡片显示「最后已知状态」，不假装仍在实时推进。

### 7.5 三种卡片的技术规格

首版只实现运行状态卡、Candidate 审查卡、危险动作确认卡（PRD §11.1）。工具 Trace 卡、断言结果卡、诊断包卡为 G4 后置；首版以运行卡内「展开证据」替代，诊断包导出只在 GUI 显示入口，实际导出走 CLI（LY-11）。

#### 7.5.1 运行状态卡

**绑定**：运行报告契约 + `run.*` 事件（04 §4.2）；卡片状态可由 `RunSnapshot` 完整重建。

| 字段 | 来源 | 展示 |
|---|---|---|
| 目标与模式 | 目标消息、`run.started` | 标题行：目标摘要 + 模式 chip |
| 执行对象 | `workflowRef` 或「探索」 | `Workflow id@version` 或「模型探索」 |
| 状态 | `run.state` | 七步进度条：探测/观察/决策/校验/执行/验证/记录与终止；终止态替换为结果条 |
| 当前步骤 | `stepId`、决策事件 | 步骤名、第 N 轮、动作类型、副作用等级 |
| 预算 | `budget.updated` / `BudgetSnapshot` | 四条细进度条：步数、时长、token、费用（价目未知显示「—」） |
| 重试与无进展 | `attempt`、`no_progress.detected` | 次数徽标；无进展时显示判定依据字段快照 |
| 纠正待生效 | `CorrectionReceipt` | amber chip + 最长等待时间倒计时 |
| 待确认副作用 | `side_effect.interrupted` / `pendingSideEffect` | 红色阻断条 + 步骤、动作摘要、`possibly_executed` / `unknown` |
| 终止 | `run.ended` | Done/Failed/Aborted/BudgetExhausted + 原因码中文说明 + 后续动作 |

**状态**

| 卡片状态 | 触发 | 可用操作 |
|---|---|---|
| 运行中 | 非终止态 | 停止；更多菜单：立即中断当前步骤、暂停、展开证据、打开 Trace |
| 等待授权 | `authorization.required` | 定位到危险动作卡；停止 |
| 已暂停 | `pause` 成功 | 恢复、停止、展开证据 |
| 待确认副作用 | 不可逆/危险输入已发且中断 | 只读确认实际状态、查看证据、保持阻断；确认前禁止恢复 |
| 已完成/失败/已停止/预算耗尽 | `run.ended` | 再次复跑、生成修复 Candidate（失败时）、展开证据、诊断导出入口 |

**交互细节**

- 「停止」始终可见且不弹确认：停止是安全动作，弹确认只会延迟停手。若停在已发不可逆/危险输入，卡片立即转「待确认副作用」。
- 「立即中断当前步骤」收在更多菜单，执行前弹确认并列出三种边界后果（§7.6 表）。
- 待确认副作用的确认流程：先发起只读观察与断言（不发送输入）。确认已执行 → 账本记为已执行，由用户决定后续计划；确认未执行 → 用户可选择恢复或重试，`dangerous` 重试重新逐项授权；无法判定 → 保持阻断，才显示人工确认选项，要求用户先肉眼核对游戏画面并填写备注，记录为审计事件；不允许直接点「继续」跳过。
- 证据抽屉：最近 20 步（估算上限）时间线，可虚拟化；每行显示动作、副作用、断言通过/失败、耗时、帧缩略图；帧点击全图查看。更早步骤经「打开 Trace」在次级 Sheet 查看。
- 「诊断包导出」只显示说明与 CLI 命令入口，不在 GUI 内执行（PRD §11.1）。

**空态/错误态**：报告尚未生成时显示「运行已结束，报告生成中」；报告缺失显示 `STORE_` 错误码与「打开日志」；帧被清理显示哈希占位与「帧不可用」，不渲染破图。

#### 7.5.2 Candidate 审查卡

**绑定**：`WorkflowCandidate` / `SkillCandidate` schema + 证据包（05 §5.7、§5.10）；`CandidateView` 随卡加载。

```ts
type CandidateView = {
  candidate: WorkflowCandidate | SkillCandidate;   // 05 §5.7 / §5.10
  evidence: Array<EvidenceRef & { available: boolean; frameSha256?: string }>;
  publishBlockers: Array<{ code: string; detail?: string; message: string }>;
};

type CandidateEditRequest = {
  candidateId: string;
  edits: Array<
    | { path: string; op: 'replace'; value: unknown }
    | { path: string; op: 'add' | 'remove'; value?: unknown }
  >;                                               // 路径受下方白名单约束
};
```

| 区块 | 内容 | 交互 |
|---|---|---|
| 头部 | 类型（Workflow/Skill）、来源（编译/修复/进化/迁移）、基准版本 → 新版本、状态 | 版本链可展开 |
| 强制徽标 | 「此候选未经 Golden 评测集验证」（所有候选必显）；「Canary 证据不足」「Canary 证据不足且存在重叠」分列；「只读迁移」 | 徽标点击展开解释 |
| 变更 diff | 步骤增删改、断言、副作用等级变化、`progressFields`、`noProgressWindowSteps`；RFC 6902 渲染为分组表格 | 逐条展开证据 |
| 不确定项 | `uncertainty[]`：回退锚点、歧义断言、可选步骤、动态值 | 链接到对应步骤 |
| 证据 | `evidence[]`：Trace 步骤、帧、用户反馈；帧懒加载 | 卡片内展开，不跳页 |
| 验证 | `validation.runs/passRate/performedAt/status/attempts`；编译报告的拒绝与警告 | 未验证时显示「未验证」；失败/取消/超时显示原因 |
| Canary（Skill） | 证据 Trace 与 Canary Trace 隔离结果；不足 3 条时显示具体类别 | 只读 |
| 发布阻塞 | `publishBlockers[]`：`CANDIDATE_INVALID` 明细、`progress_fields_missing` 子原因、危险步骤未授权 | 点击定位字段 |

**状态与操作**

| 状态 | 可用操作 |
|---|---|
| `draft` / `verifying` | 查看；编辑禁用（编译/验证未完成） |
| `ready_for_review` | 发布、拒绝、编辑参数/阈值/超时（生成新 Candidate） |
| `published` | 只读；显示发布时间与版本；可发起回滚入口 |
| `rejected` | 只读；显示拒绝原因；同一方向再提案受 05 §5.10 相似度拦截 |
| 只读迁移变体 | 只可查看、导出、回滚；发布/运行/调度按钮禁用并注明原因（PRD §6.4） |

**编辑表单**（PRD §11.1 允许在卡片内改步骤参数、阈值和超时）：首版只对 Workflow 候选开放参数默认值、断言阈值、`timeoutMs`、`maxRetries`、`noProgressWindowSteps`、`progressFields` 的确认或修改；不允许改步骤结构、动作类型、脚本或权限字段。Skill 候选的正文修改只能通过进化候选或导入新版本，不在卡片内直接编辑。保存生成新 Candidate，旧候选保留可追溯，卡片显示版本链。主进程按白名单校验 `path`，越界返回 `CANDIDATE_INVALID`。

**发布**：弹确认对话框，列出版本号变化、是否含 `dangerous` 步骤（需逐项授权）、是否含不确定项、Canary 结论，并固定展示「此候选未经 Golden 评测集验证」；点击发布即视为确认当次展示的徽标，`acknowledgedBadges` 记录展示内容供审计，不额外要求逐项勾选。发布按钮在 `publishBlockers` 非空时禁用，禁用原因可见。拒绝须可选择原因或填写备注，写入拒绝历史。

**空态/错误态**：diff 无法解析时显示 `CANDIDATE_INVALID` 原因并保留原始 JSON 折叠视图；证据帧缺失显示哈希占位；候选已被他人（CLI 或另一窗口）处理时置为只读并提示刷新。

#### 7.5.3 危险动作确认卡

**绑定**：`authorization.required` 事件（04 §4.2）+ 危险动作策略契约（PRD §10.1、LY-15）。

```ts
type AuthReceipt = {
  authId: string;
  decision: 'approve_once' | 'deny';
  recordedAt: string;
};
```

| 字段 | 展示 |
|---|---|
| 动作摘要 | 动作类型、目标（锚点/文案）、参数、按键组合 |
| 副作用等级 | `dangerous`（不可逆项按运行时裁定后的等级显示） |
| 所属运行 | 会话、运行、步骤名、来源（探索/复跑/导入包） |
| 版本绑定 | Workflow `id@version`；版本变化即失效 |
| 风险说明 | 为什么归为危险（充值/购买/删除/退会/交易/发送公开消息等规则命中） |
| 范围选项 | 「仅本次执行」「此版本内允许该步骤」「拒绝」 |

**状态**

| 状态 | 表现 |
|---|---|
| 待确认 | 运行停在 Guarding 等待子状态；卡片高亮，右栏红色徽标；不自动超时、不自动拒绝 |
| 已允许 | 卡片收起为一条记录；显示范围与授权时间 |
| 已拒绝 | 本步骤不执行；按 Workflow 失败去向处理，默认安全停止；卡片保留 |
| 已失效 | 版本变化、运行结束或动作摘要不匹配；只读并注明「授权已失效」 |

**规则**

- 授权绑定 Workflow 版本；版本变化后重新确认（PRD §10.1）。
- 已发输入被中断后的 `dangerous` 重试必须重新逐项授权，原授权不沿用（PRD §11.1）；界面在重试前重新弹卡，不复用旧勾选。
- 无人值守运行不显示此卡、也不请求授权，直接拒绝（PRD §11.2）。
- 卡片必须出现在对话流中，不允许只用系统弹窗或右栏徽标代替。

**空态/错误态**：运行已结束而卡片未响应时显示「运行已结束，授权失效」；动作摘要与当前步骤不匹配时拒绝提交并刷新卡片；`authId` 不存在返回 `IPC_PAYLOAD_INVALID`，不猜测目标。

### 7.6 模式切换与运行中交互

**模式切换**固定在输入框上方（PRD §11.1），四选一：

| 模式 | 决策者 | 可用条件 | 输入框占位（示例） | 结束产出 |
|---|---|---|---|---|
| 探索 | 模型 | 窗口已绑定；模型档案 `imageInput` 且 `structuredOutput != text_only`（PRD §9.1）；预算已设置 | 「描述目标，例如：领取每日奖励并完成一次日常」 | Trace → 编译 Candidate |
| 工作 | 模型 | 不要求窗口绑定与游戏档案；工作区允许根已声明；模型档案可用；预算已设置 | 「描述要完成的工作，例如：修好测试脚本并跑通 npm test」 | Trace + 运行报告 |
| 录制 | 人 | 窗口已绑定 | 「先描述目标，开始后你操作，系统记录」 | 人工 Trace |
| 复跑 | Workflow | 已发布 Workflow；环境指纹兼容 | 「选择要复跑的 Workflow」 | 运行报告 |

- 工作模式是 G5 入口（PRD §3.3、LY-24）：同一会话可连续多轮，第 2 轮起把之前轮次的目标与结论作为历史送入模型（§4.9）；切换模式不清空会话历史。
- 工作模式没有窗口，也就没有「绑定窗口」「重新探测」「选择游戏」入口；右栏的能力区显示工作区根与允许根，不显示窗口能力。
- 运行中模式切换禁用，提示「停止本次运行后可切换模式」；输入框保留，但语义变为**纠正**，发送按钮文字改为「发送纠正」。
- 探索模式首次运行时，必须先显示隐私提示：截图会发送到用户配置的模型端点（PRD §10.3）。用户确认后才开始；同一模型档案后续运行以常驻提示条提醒，不再重复弹窗。
- 发送新目标在运行中禁用（避免同一窗口两个 Loop，PRD §5.1）；用户可停止后重发。

**录制模式**：首版按「应用内指令面板」预留——录制控制条提供点击、按键、等待、标记成功、标记失败、标记危险与停止；所有指令经设备层发送并写入 Trace，保证动作结构化（05 §5.5 `RecordedAction`、`UserMark`）。录制期间不调用模型，用户标记用于切分成功段与标注副作用。若最终选择「纯截屏录制 + 事后标注」，编译器无法保证动作结构化，需要另行设计；列入 §7.12 待决 11。

**纠正的边界反馈**（语义来源 04 §4.3；GUI 只做编排与回显，不改变运行时判断）：

| 边界 | 运行状态 | 回执 `effectAt` | 界面文案 | 运行后续 |
|---|---|---|---|---|
| A 未发输入 | Observing / Deciding / Guarding | `immediate` | 「已取消当前计划步骤，纠正将在下一轮采纳」 | 重新观察后继续 |
| B 等待中 | `waitFor` 或加载等待 | `immediate` | 「已结束等待，正在重新观察」 | 继续 |
| C 已发输入 | Verifying | `after_verify` | 「纠正待生效，最长等待 N 秒」 | 等断言成立或 `timeoutMs` 到期，下一轮生效 |
| 立即中断（只读/可逆） | 已发输入 | — | 「当前步骤已中断，正在只读确认状态」 | 重新观察后继续 |
| 立即中断（不可逆/危险） | 已发输入或结果未知 | — | 「已安全停止：该步骤可能已执行，需确认」 | 进入待确认副作用阻断 |

倒计时来自当前步骤 `timeoutMs` 的剩余值，不写死时间；超时后卡面更新为断言结果。每次纠正连同运行、步骤与用户原文写入证据，供 Skill 自进化引用（PRD §11.1、LY-17）。

**「停止」与「立即中断当前步骤」**

| | 停止 | 立即中断当前步骤 |
|---|---|---|
| 作用范围 | 整个 Loop | 当前一步 |
| 入口 | 运行卡主按钮 | 运行卡「更多」菜单 |
| 确认 | 不弹确认；立即执行并显示回执 | 弹确认，列出三种边界后果 |
| 已发输入 | 不撤回；停止后不再发送新输入（NFR-03） | 未发出则取消；已发出标 `interrupted`，后置断言记为未知 |
| 副作用处理 | 不可逆/危险已发 → 账本记待确认并阻断恢复 | 只读/可逆 → 观察后继续；不可逆/危险 → 安全停止并阻断 |
| 结果 | `Aborted` | 视副作用等级：继续运行或 `Aborted`/`Failed` |
| 诊断 | `interrupted` 步进入诊断（LY-21） | 同左 |

**待确认副作用提示条**固定显示在运行卡内与右栏「当前运行」段，文案示例：「步骤 S12 的输入可能已执行，实际状态待确认。确认前不会重试该步骤或执行任何后续副作用步骤。」提供「只读确认实际状态」「查看证据」「保持阻断」三个操作；确认未执行后，`dangerous` 重试需重新逐项授权。

**键盘**：Enter 发送，Shift+Enter 换行；Esc 关闭顶层弹窗/Sheet；卡片内操作全部可 Tab 到达；「停止」提供快捷键（建议 Ctrl+Shift+S，估算），但不作为唯一入口。

### 7.7 右栏

```ts
type CapabilitySnapshot = {
  binding?: { windowTitle: string; windowClass: string; clientArea: ClientArea; dpi: number; windowMode: 'windowed' | 'borderless' };
  probe?: InputProbeResult;                       // 06 §6.1
  cache?: { hit: boolean; keyHash: string; verifiedAt?: string };
  foregroundConsent?: { grantedAt: string; scope: string };
  lastError?: { code: string; detail?: string; message: string };
};

type CapabilityEvent =
  | { type: 'probe.progress'; jobId: string; attempt: ProbeAttempt }
  | { type: 'probe.completed'; jobId: string; result: InputProbeResult }
  | { type: 'window.lost'; code: string };
```

| 段 | 字段 | 数据源 | 操作与空态 |
|---|---|---|---|
| 连接与能力 | 绑定窗口（标题截断、窗口类、客户区、DPI、窗口模式）；输入方式（指针/键盘）与状态；截图方式；缓存命中与验证时间；`AnchoredTouch` 状态；最近探测错误 | `CapabilitySnapshot`、`InputProbeResult`（06 §6.1）、`capability:event` | 「选择窗口」「重新探测」「标记输入异常」；未绑定显示引导；`unverified` 显示「未验证：手动启动前需确认」；`no_accepted_mode` 显示前台模式需用户同意 |
| 当前运行与预算 | 状态、当前步骤、已用/上限（步数、时长、token、费用）、重试数、待授权徽标、待确认副作用 | `run.*`、`budget:get` | 「跳到卡片」；无运行显示「空闲」 |
| 定时任务 | 最近 3 条（估算）：名称、下次时间、上次结果、是否被锁阻止（PRD §11.2） | `schedule:list` | 只读；「管理」打开次级 Sheet；空态显示「暂无定时任务」 |
| 今日活动 | 运行次数、成功/失败/停止、模型调用数、token 与费用估算 | `activity:today` | 只读；费用价目未知显示「—」 |

- 能力状态必须用「图标 + 文字 + 颜色」三重表达，不能只靠颜色。
- 使用 `AnchoredTouch` 时必须在连接段明示：窗口可能短暂置顶并降低不透明度、约 70ms 可见闪烁（PRD §8.2）；探测后未恢复则显示「已停用」及原因。
- 运行中状态常驻右栏，不打断对话（PRD §11.1）；右栏信息是摘要，完整证据仍在运行卡。

### 7.8 状态管理

zustand 按领域切分，store 只保存渲染所需的最小状态；所有跨窗口事实来自 IPC，不把主进程数据复制成第二事实源。

| Store | 内容 | 生命周期 |
|---|---|---|
| `sessionStore` | 会话列表、当前会话、`ConversationItem[]`、草稿 | 会话切换保留；窗口重开经 `session:open` 重建 |
| `runStore` | `Record<runId, RunViewState>`：`phase`、`lastSeq`、`seqBuffer`、当前步骤、预算、待授权 ID、待确认副作用、终止摘要 | 运行期间常驻；终止后保留摘要 |
| `candidateStore` | `Record<candidateId, CandidateView>`、当前打开的候选 | 按需加载；发布/拒绝后更新 |
| `capabilityStore` | `CapabilitySnapshot`、探测任务进度、最近错误 | 全局单例 |
| `uiStore` | 栏宽、Sheet、折叠、虚拟列表滚动锚点、Toast | 本地持久化（仅 UI 偏好） |

```ts
type RunViewState = {
  runId: string;
  phase: RunState;                 // 04 §4.2
  lastSeq: number;                 // 已连续应用的最大 seq
  seqBuffer: Map<number, SequencedRunEvent>;
  currentStep?: { stepId: string; name: string; attempt: number; sideEffect: SideEffectLevel };
  budget?: BudgetSnapshot;
  pendingAuthIds: string[];
  pendingSideEffects: PendingSideEffect[];
  terminal?: { state: TerminalState; errorCode?: string; reportRef?: string };
};
```

**事件归并与重放**

- 事件应用是纯函数：`applyRunEvent(state, event): RunViewState`，按 `(runId, seq)` 幂等；重复事件不重复渲染，乱序事件缓冲到缺口补齐。
- 缺口无法补齐（缓存已淘汰）时调用 `run:snapshot` 全量重建；重建以运行报告为准，卡片按 `runId` 原位替换。
- 窗口重开：`session:open` 恢复会话与卡片骨架；若存在活跃运行，先 `run:snapshot` 取报告、最近事件与 `lastSeq`，再从该 `lastSeq` 订阅后续事件；重建期间显示「恢复中」，快照失败则只读显示最后已知状态。若没有活跃快照但 `runs[]` 有未终止运行，按 `recovery` 建「已中断」卡：可重建时显示「从检查点重建」，待确认副作用或 checkpoint 不可用时禁用并显示原因；重建成功先收起恢复卡，再由新分段的 `run.started` 接管。`runs[]` 里已终止的运行用摘要（含冻结预算）重建只读卡，展开证据时经 `run:evidence` 读 Trace 摘要。
- 用户操作采用「待确认 + 权威回执」：点击停止/中断/纠正后先显示 pending chip，收到回执或事件后才落定；不在本地伪造终止态。
- 帧不进 store：只存 `FrameRef`/`frameSha256`；组件通过 `lingyi-frame://` 加载并交给浏览器 HTTP 缓存与渲染进程 LRU。
- 本地持久化只允许 UI 偏好与会话草稿，不持久化候选、Trace、密钥或模型配置。

### 7.9 中文界面与可访问性

- **语言**：首发简体中文（NFR-09）。所有用户可见文案来自 `renderer/i18n/zh-CN.ts` 的类型化字典，组件内不写裸字符串；错误码经 `code → 中文句子 + detail` 映射，禁止直接显示英文异常或堆栈。产品术语 Workflow、Skill、Trace、Candidate 保留英文并在首次出现处加中文注释，其余按钮、状态、提示全部中文。
- **字体**：系统字体栈 `"Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif`；坐标、哈希、错误码用 `"Cascadia Mono", Consolas, monospace`；不打包第三方字体（许可证与体积风险）。
- **对比度**：正文 ≥ 4.5:1，大字号与组件边界 ≥ 3:1（WCAG AA）；状态色同时配图标与文字；diff 不只靠红绿，增删有 `+/-` 与标签。
- **键盘**：全界面可 Tab 操作；焦点顺序按左栏 → 中栏 → 右栏；弹窗焦点陷阱并在关闭后归还；卡片按钮、下拉、表单可键盘完成；提供快捷键说明面板。
- **读屏**：运行状态变化用 `aria-live="polite"`，危险动作授权与待确认副作用用 `assertive`；卡片使用带标题的 `role="region"`；帧缩略图有替代文本（步骤、时间、断言结果），无文字画面标注「截图」。
- **动效**：尊重 `prefers-reduced-motion`；不添加闪烁、脉冲式警告；进度条动画可关闭。
- **兼容性提示**：Candidate 卡与运行前检查展示 Workflow 声明的分辨率、DPI、语言与 OCR 语言包（NFR-09、PRD §6.1）；不匹配时用中文说明允许/禁止的操作，不把环境不匹配写成 skill 失败。

### 7.10 性能

- **内存**：空闲 RSS ≤ 500MB（PRD §12.1，不含游戏进程，GUI 已启动）。预算分配估算：主进程 ≤ 200MB、渲染进程 ≤ 250MB、GPU/浏览器开销约 50MB；G4 用 `process.getProcessMemoryInfo` 与任务管理器核验并记录。
- **长对话虚拟化**：会话超过 200 项（估算）启用虚拟列表；最近 30 项（估算）始终全量渲染，之外按可变高度测量；卡片离屏后折叠为摘要占位。证据时间线超过 50 行同样虚拟化（估算）。
- **缩略图**：`IntersectionObserver` 懒加载；列表缩略图宽 320px（估算），全图按需；并发解码上限 6（估算）；渲染进程 LRU 缓存 64MB（估算），超限淘汰最早帧；不预加载整段 Trace。
- **事件**：按 §7.2 合批；预算条更新 ≤10Hz（估算）；`run.state` 每次迁移都保留；避免每次事件触发全树重渲染，store 选择器按字段订阅。
- **IPC 载荷**：单批事件序列化后目标 ≤ 256KB（估算）；帧永远走协议，不走 IPC。
- **启动**：窗口先显示骨架再水合，不出现空白窗口；水合完成前禁用发送。
- **稳定性**：监听 `render-process-gone` 与主进程未捕获异常，写本地崩溃记录并提示重启；以 PRD §12.1「100 次运行 0 次崩溃」为验收口径。

### 7.10A v1.1 GUI 闭合规则

- 危险授权首版只允许 `approve_once` 与 `deny`；不提供按 Workflow 版本复用。授权卡绑定 runId、stepId 与动作摘要哈希，提交幂等且可审计。
- `RunEventBatch` 的 seq 在合批后分配；budget 事件合并不得制造 seq 缺口。契约测试覆盖合批后连续性与 snapshot 恢复。
- 资产回滚、设置写入、调度管理、录制指令面板若出现在界面，必须同时具备 IPC 通道、失败/取消事件、重连查询与验收；否则删除入口。
- `capability:bind` 请求包含 GameProfileRef、前台同意与探测目标；窗口枚举默认必须带游戏档案过滤。
- 发布只警告危险步骤，不以“危险步骤未授权”阻断 Candidate 发布；运行前再逐项授权。审查徽标由主进程按 Candidate 状态生成并写审计，渲染进程不得自报已确认。
- 帧协议校验会话/运行作用域或短期 capability token；仅知道哈希不得读取其他会话截图。
- RSS 验收定义进程集合、采样时长、间隔与统计量；崩溃分母只计 Loop 运行，GUI 启停单独统计。

### 7.11 验收映射

| 条目 | 契约字段/界面元素 | 测试钩子或验收脚本 |
|---|---|---|
| LY-12 Chat 为主 GUI | `goal:submit`、`run:event`、`candidate:get`、运行状态卡与 Candidate 卡 | IPC 契约测试（合法/非法载荷、未知通道）；对话项与 `applyRunEvent` 纯函数黄金用例（乱序、重复、缺口）；G4 手动清单：对话内下目标 → 看 Trace → 审 Candidate 全流程不跳页 |
| LY-15 危险动作策略 | 危险动作确认卡、`auth:respond`、待确认副作用提示条 | 注入 `authorization.required` 与 `side_effect.interrupted` 事件，断言卡片状态、阻断恢复、重试需重新授权；未授权时发布/运行按钮禁用 |
| LY-21 Loop 状态机 | 停止/中断/纠正回执、`CancelStepResult` 四态、`interrupted` 诊断入口 | 事件重放用例覆盖三种边界与立即中断；回执与 04 §4.3 枚举一一对应；停止后无新 `action.dispatched` |
| LY-04 预算控制 | 运行卡预算条、`BudgetExhausted` 终止态 | 注入预算事件与终止事件，断言 UI 展示与 Trace 入口；预算耗尽后仍可展开证据 |
| NFR-03 取消时效 | 停止按钮与回执 | 点击停止后 UI 在 2 秒内显示「已停止」，且不再渲染新的 `action.dispatched`；IPC 往返与设备层停发分别计时，设备侧 2 秒停发由 06 章测试覆盖 |
| NFR-09 中文与可访问性 | `zh-CN` 字典、对比度令牌、键盘路径、Candidate 卡与预检中的兼容条件（分辨率/DPI/语言/OCR 语言包） | 字典键完整性测试（无缺失/无英文裸串）；对比度令牌审计；键盘走查清单；读屏手动检查（NVDA 或讲述人）；兼容条件缺失时预检阻断或发布按钮禁用 |
| PRD §12.1 空闲资源 | GUI 进程 | G4 启动后空闲 5 分钟（估算采样时长）采样 RSS，记录到验收报告；超 500MB 阻断发布 |
| PRD §12.1 崩溃 | 崩溃捕获与恢复 | 100 次运行（含 GUI 启停）0 次崩溃的统计口径与记录模板 |

GUI 自动化边界：不把真实设备与真实模型放进 CI（08 章结论）；GUI 用例以 IPC 契约、纯函数 reducer、假数据快照为主，视觉与端到端走 G4 手动脚本。是否引入 Electron 端到端框架见 §7.12 待决 2。

### 7.12 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 关闭窗口与托盘行为 | 影响定时任务能否在窗口关闭后运行、运行中退出是否安全 | 运行中关闭窗口需确认并安全停止；空闲时关闭窗口最小化到托盘，托盘菜单显示运行状态与退出；不做开机自启 | MausBot（产品） |
| 2 | GUI 端到端测试框架 | LY-12 的自动化覆盖程度 | 首版不引入 Playwright；GUI 以 IPC 契约、reducer 与人工脚本验收，引入新依赖须先修订 PRD | 测试发布工程师 + MausBot |
| 3 | 探索预算默认值 | 首次探索体验与成本 | GUI 不写死；首次探索必须显式设置，M1 实测后提供档案预设 | MausBot（结合 04/10 章） |
| 4 | Candidate 卡内可编辑范围 | 审查效率与误操作风险 | 仅参数默认值、断言阈值、`timeoutMs`、`maxRetries`、`noProgressWindowSteps`、`progressFields`；不改步骤结构 | 技能编译器工程师 + MausBot |
| 5 | 右栏定时任务的操作深度 | LY-13 首版交付范围 | 初始建议：右栏只读、GUI 首版不提供写操作。2026-12-11 实现已提供「管理」创建/取消（含 `dangerous` 拒绝），以实现为准；本行保留为决策记录 | 测试发布工程师 + MausBot |
| 6 | 帧与缩略图保留策略 | 证据可用性与磁盘占用 | 由 09 章资产保留策略统一；GUI 不删除帧，缺失时显示哈希占位 | MausBot（09 章） |
| 7 | `authorization.required` 缺少 `authId` | 授权卡与事件的关联、幂等提交 | 在 04 章事件中补 `authId`，并在 03 章 Zod 契约登记 | Agent工程师 + MausBot |
| 8 | 危险动作授权的有效期 | 授权复用与安全边界 | 绑定 Workflow 版本、不设时间过期；版本变化即失效；中断后的 `dangerous` 重试重新逐项授权 | MausBot（安全口径） |
| 9 | 首版是否提供深色主题 | 设计令牌与对比度验收 | 首版仅浅色，深色后置；令牌结构预留两套值 | UI设计师 + MausBot |
| 10 | 托盘常驻与单实例下 CLI 并发的运行锁交互 | 调度、手动启动与 CLI 同时运行 | 运行锁按窗口归属，GUI 与 CLI 冲突时返回 `RUN_ALREADY_ACTIVE` 并在界面说明持有者 | MausBot（03/09 章） |
| 11 | 录制模式的输入采集方式 | 决定 Trace 是否含结构化动作，直接影响编译可行性 | 应用内指令面板（点击/按键/等待/标记），保证 `RecordedAction` 结构化；纯截屏录制只作备选 | MausBot + 技能编译器工程师 |

## 8. 测试、验收与发布

本章回答两个问题：每个 LY/NFR 用什么证据证明；什么条件下允许打开发布标签。依据 PRD v3.0 第 11–14 节与附录 B；模块名、端口名、错误码族以 `00-CONTRACT.md` 为准，测试细节引用 04–07 章。数字只来自 PRD；PRD 未给出的一律标注“估算/待实测”。

### 8.1 测试分层

测试按“契约 → 单元 → 集成 → 端到端 → 真实窗口”五层组织。越往下越快、越便宜，越往上越接近真实、越少跑；CI 只到假环境为止。

| 层 | 运行位置 | 覆盖什么 | 明确不覆盖 | 对应门 |
|---|---|---|---|---|
| 契约测试 | `node --test`，Windows + Ubuntu | `contracts/*` 的 Zod schema 正反用例；`schemaVersion` 升级与拒绝策略；错误码登记表快照；IPC 通道白名单与载荷 schema；Workflow/Trace/Skill/Candidate/DevicePort/RunRequest/RunEvent 的字段约束 | 业务行为、设备与模型、UI | G1 |
| 单元测试 | 同上，纯内存 | Loop 状态机、护栏、断言引擎、Workflow 运行时、编译器、修复/进化、上下文组装与压缩、资产库、调度器、模型响应解析、设备探测策略；全部协作者用替身 | 真实进程、真实文件系统语义、真实图像/OCR 质量 | G1 |
| 集成测试 | 同上，临时目录 + 子进程 CLI | `app/*` 服务层接线：`RunController + MockDevice + FakeModel + AssetStore + EventSink`；CLI 子进程；IPC 主进程处理器；导入导出往返；原子写入与崩溃后重开；日志与 Trace 落盘 | 真实窗口、真实模型端点、真实网络 | G1（CLI 子集被 G2/G3 复用） |
| 端到端（GUI） | `windows-latest`，G4 起 | Electron 内置浏览器视角的完整对话流：下目标 → 运行状态卡 → 停止/立即中断 → Candidate 审查卡 → 发布/拒绝；事件乱序、重复、缺口与窗口重开恢复 | 真实设备、真实模型；像素级视觉走人工 | G4 |
| 真实窗口验证 | 本地 / 干净 Windows VM，人工执行 | G0-0 至 G0-9（06 §6.9）；参考任务 pilot；安装/启动/卸载；真实输入方式与闪烁、高 DPI、窗口状态 | 不进 CI；不能替代自动化测试，也不被自动化替代 | G0 / G4 |

**测试目录**（与 00-CONTRACT §3 的 `test/` 对齐）：

```text
test/contract/      契约与 schema 测试
test/unit/          模块单元测试
test/integration/   接线、CLI、IPC、资产库测试
test/e2e/           GUI 端到端（G4 起）
test/fixtures/      合成帧、Workflow、Skill 包、IPC 载荷、Golden Trace
```

**通用规则**

- CI 中禁止真实游戏窗口、真实模型端点和真实桌面输入；`npm test` 与 G2/G3 必须在无设备、无模型、无网络条件下通过（NFR-02）。
- 所有测试使用注入时钟与确定性帧提供器；禁止依赖真实 `Date.now()`、随机数、网络、文件排序或执行时序。等待类断言使用事件与假定时器，不用固定 `sleep`。
- 每个测试使用独立临时资产库与独立用户数据目录；测试可并行执行，不共享端口、临时文件或全局状态。
- 测试失败即失败；不允许用重试掩盖不稳定。发布前隔离清单必须为空；任何被跳过的用例必须在验收报告中列出并说明原因。
- 真实窗口验证按 PRD 附录 B 单独记录环境（游戏版本、分辨率、语言、输入模式），自动化通过不替代真实窗口记录。

### 8.2 假设备与假模型

NFR-02 要求核心逻辑在无真机、无模型条件下可测。实现方式是“端口替身 + 组合根注入”，不是在生产代码里写测试分支。

**FakeModel** 实现 `ModelPort`（04 §4.8）：

```ts
type FakeModelScript = {
  profile: ModelProfile;                 // 能力、上下文上限、价格
  steps: Array<
    | { kind: 'action'; output: ActOutput }
    | { kind: 'raw'; text: string }       // 原始输出，用于解析失败
    | { kind: 'error'; code: string; afterMs?: number }
  >;
  usagePerCall?: Usage;
};
```

- 按脚本顺序返回结构化 `ActOutput`，记录每次调用的 `DecisionInput`、`callId`、耗时与 usage，供预算、上下文与日志断言。
- 可注入解析失败、超时、鉴权失败、网络失败、能力不符；可返回“自报 done”但故意不成立的动作，用于独立终点断言测试。
- 提供 `assertModelCalls(n)` 与 `assertNeverCalled()`：复跑、Smoke 模式下模型被调用即抛错（LY-07）。

**MockDevice** 实现 `DevicePort`（06 §6.1、§6.8）：

- 注入确定性时钟与帧提供器；帧由 JSON fixture 合成（尺寸、内容、变化时间线可编排），不包含真实游戏画面。
- 记录每次方法调用的时间戳、参数、结果与 `outcome`（`not_sent` / `sent` / `unknown`），供 NFR-03、探测链与输入策略测试断言。
- 覆盖 06 §6.8 的 16 个故障注入点（黑帧、窗口丢失、绑定不匹配、输入方式被拒、发送前后超时、取消、慢截图、帧尺寸变化、无安全探测目标、`anchored_touch` 不可用/不恢复、光标移动、前台未授权、最小化、探测内部失败）。
- `FakeProbeVerifier` 返回预设的探测断言结果；真实断言引擎在独立单测中覆盖。

**确定性**

- 帧、OCR 文本、锚点结果与断言求值输入均由 fixture 固定；测试不依赖真实 OCR 引擎，也不依赖 MaaFramework 初始化。
- 模型适配器与设备适配器的生产实现通过组合根注入；测试构造 fakes，生产构造真实适配器。`core/*` 不感知替身。
- 测试启动时安装网络守卫：除显式标记的本地 mock 传输外，任何出站连接直接失败。
- 时间相关断言（2 秒停发、超时、退避）使用 MockDevice/FakeModel 记录的时间戳与假定时器，不消耗真实时间。

**NFR-02 通过口径**：`npm test`、`npm run accept:compile`、`npm run accept:repair` 在未安装/未启动真实游戏、未配置模型 API Key、无出站网络的机器上全部通过；测试进程不加载 MaaFramework 原生绑定（由 Mock 组合保证，测试另行断言生产适配器未被导入）。

### 8.3 故障注入矩阵

每行都是一条自动化用例（或一组参数化用例）。矩阵覆盖：`progressFields` 缺失/为空/未知/无交集、探测缓存失效、纠正步骤边界、待确认副作用阻断、Skill 门控三类注入、Canary 证据隔离、单一活跃候选、导入包校验失败，以及 04–06 章定义的运行时、模型与设备故障。

| 编号 | 注入点（层 / 方式） | 预期错误码 / 拒绝码 / 事件 | 预期状态 | 断言（自动位置） |
|---|---|---|---|---|
| F-01 | 编译/升级/导入：Workflow 缺 `progressFields` | `CANDIDATE_INVALID` / `progress_fields_missing`，子原因 `missing` | Candidate 被拒；生成只读迁移审查卡（`migration_read_only`）；不发布、不运行、不调度 | 审查卡展示建议字段；资产库无新版本；运行与调度入口禁用（G2） |
| F-02 | 同上：`progressFields: []` | 同上，子原因 `empty` | 同上 | 同上 |
| F-03 | 同上：引用状态账本未知字段 | 同上，子原因 `unknown_field` | 同上 | 未知字段名出现在诊断；审查卡可选字段只来自账本契约 |
| F-04 | 同上：只引用时钟/动画等无关字段 | 同上，子原因 `unrelated` | 同上 | 关联校验按 6.4 的字段交集公式判定失败 |
| F-05 | 同上：`noProgressWindowSteps` 缺失或为 2 / 21 | `CANDIDATE_INVALID` / `progress_config_invalid` | 只读迁移审查；不可运行 | 边界 3 与 20 合法，越界拒绝 |
| F-06 | 导入：`schemaVersion` 高于当前支持 | `CONTRACT_SCHEMA_VERSION_UNSUPPORTED` | 导入直接拒绝，不猜测迁移；已发布资产不变 | 原包不动；无新版本写入 |
| F-07 | 导入：缺失 `schemaVersion` | 按旧包进入只读审查；`progressFields` 不合格时回到 F-01–F-04 的码 | 导入原件不改写，只生成审查卡 | 审查卡为只读；确认后生成新 Candidate |
| F-08 | 导入：`CHECKS.json` 校验和不符 | `STORE_CHECKSUM_MISMATCH` | 导入拒绝；不写入已发布资产 | 目标资产库内容哈希不变 |
| F-09 | Skill 包：结构非法（缺 manifest、非法 permissions、越权字段） | `SKILL_PACKAGE_INVALID` | 安装拒绝；注册表不变 | 旧版本仍可加载；错误详情可审计 |
| F-10 | Skill 版本：同版本不同内容 | `SKILL_VERSION_CONFLICT` | 拒绝覆盖；版本不可变 | 旧版本文件哈希不变 |
| F-11 | 设备：环境指纹 7 个字段任一变化（参数化 7 组） | —（`probe.completed.cacheHit=false`） | 运行前重新探测；不在任务中途探测 | 每组字段各触发一次失效；缓存记录更新为新指纹（G1） |
| F-12 | 设备：连续 2 次复跑首个输入“接口成功但后置断言不成立” | 当前运行 `WORKFLOW_ASSERTION_FAILED`；缓存标记 `suspect` | 当前复跑安全停止；下一次运行前重探测 | 本次运行中途探测点击数为 0；suspect 记录与下次 `cacheHit=false` 可查 |
| F-13 | 设备：无安全且可观察的探测目标 | —（输入方式状态 `unverified`） | 不执行探测点击；要求用户确认或前台模式 | 设备调用日志中探测点击数 0 |
| F-14 | 设备：`AnchoredTouch` 置顶/不透明度未恢复，或被遮挡时异常变化 | —（该游戏档案停用记录） | 停用该输入方式；本次探测不得标记已验证 | 窗口状态前后对比有残留即判失败；闪烁与恢复写入探测日志 |
| F-15 | 设备：截图黑帧 / 绑定层截图异常 | `DEVICE_CAPTURE_FAILED`（detail `black_frame` 等） | 回退下一种截图方式；持续失败运行 `Failed` | 回退路径被调用；Trace 保留 |
| F-16 | 设备：绑定后窗口消失 / PID、类名、启动时间变化 | `DEVICE_WINDOW_LOST` / `DEVICE_BINDING_MISMATCH` | 零新输入；运行 `Failed` | 设备调用日志无后续发送 |
| F-17 | 设备：运行中帧尺寸变化 | `DEVICE_GEOMETRY_UNSUPPORTED`（detail `frame_size_changed`） | 下一步输入前停止 | 不存在按旧尺寸换算后发出的越界坐标 |
| F-18 | 设备：等待中或发送边界调用 `cancel` | `DEVICE_CANCELLED` | 取消返回后零新发送；在途发送记 `unknown` | cancel 与最后一次发送间隔 ≤2000ms（NFR-03） |
| F-19 | 运行时：纠正落在边界 A / B / C（三组） | —（`CancelStepResult`：`cancelled_before_input` / `wait_ended` / `deferred_to_verify_boundary`） | A 不进入 Acting；B 立即结束等待；C 显示“纠正待生效”，等断言或 `timeoutMs` 后在下一轮生效 | 回执枚举与 04 §4.3 一致；A/B 无输入发送 |
| F-20 | 运行时：立即中断已发输入的 `readOnly` / `reversible` 步骤 | 步标记 `interrupted`；后置断言结果记未知 | 只读重观察确认状态后继续 Loop | 不假设断言成立；`interrupted` 不计无进展 |
| F-21 | 运行时：立即中断已发或结果未知的 `irreversible` / `dangerous` 步骤 | `side_effect.interrupted` + `pendingSideEffect`；恢复返回 `RUN_RESUME_BLOCKED` | 安全停止（`Aborted` 或 `Failed`）；确认前禁止重试该步及任何后续副作用步骤 | 后续副作用步骤调用数 0；危险步骤重试重新逐项授权；确认“已执行/未执行/无法确认”三去向均可走 |
| F-22 | 护栏：探索或无人值守执行未授权 `dangerous` 动作 | `AUTHORIZATION_REQUIRED` / `dangerous_step_unconfirmed` | 零输入；等待授权；调度任务不启动 | `guard.rejected` 事件与授权卡记录一致 |
| F-23 | 护栏：动作不在工具白名单 | `MODEL_TOOL_NOT_ALLOWED` / `unknown_tool` | 拒绝本步；零输入 | 白名单外动作从未到达设备层 |
| F-24 | 护栏：坐标越界或锚点不可解析 | `MODEL_ACTION_INVALID` / `coordinate_out_of_bounds`、`anchor_not_found` | 拒绝本步；零输入 | 设备调用数为 0 |
| F-25 | 预算：步数 / 时长 / token / 费用分别耗尽（四组参数化） | `BUDGET_EXCEEDED` / 对应 `detail` | `BudgetExhausted`；Trace 完整保留 | 运行报告终止原因与预算快照一致；Trace 可编译或诊断 |
| F-26 | 恢复：checkpoint 校验不匹配 | `WORKFLOW_CHECKPOINT_MISMATCH` | 恢复被拒；安全停止并保留证据 | 不从错误账本状态继续执行 |
| F-27 | 存储：原子写入期间杀子进程 / 注入 rename 失败 | —（进程级故障） | 重开资产库后已发布版本完整可用 | 旧版本哈希不变；无半成品可见；临时文件不参与读取（NFR-04） |
| F-28 | 运行时：单字段无变化 / 多字段中仅 `progressFields` 全部无变化 / 同动作重复 3 次 | `no_progress.detected` | 复跑 `Failed` 并标 stale；探索先强制换策略一次，仍无进展则 `Failed` | 非 `progressFields` 变化不重置计数；窗口默认 5、范围 3–20；同动作阈值 3 次 |
| F-29 | 运行时：被中断步骤与无进展计数 | —（诊断记录） | `interrupted` 不计入无进展步数，但进入诊断 | 计数不变；诊断含该 `stepId` |
| F-30 | 上下文：达到 70% / 85% 触发压缩，且模型摘要失败（两组） | —（`context.assembled.compressed=true`，`degraded=true`） | 压缩执行；摘要失败退化为确定性裁剪 | 约束层、目标层、状态账本不丢失；关键结论可回溯；近期轨迹层 ≤20% 上限 |
| F-31 | 运行时：模型自报 `done` 但 `goalAssertions` 不成立 | —（拒绝进入 `Done`） | 继续运行或按失败策略停止；终态不是 `Done` | 终点断言独立求值记录存在 |
| F-32 | 模型：连续两次输出无法解析 | `MODEL_PARSE_FAILED` | 第一次失败重试 1 次，仍失败终止 `Failed` | 模型调用恰好 2 次；重试 token 计入预算 |
| F-33 | 模型：超时 / 鉴权失败 / 网络非 2xx / 图片能力不符（四组） | `MODEL_TIMEOUT` / `MODEL_AUTH_FAILED` / `MODEL_REQUEST_FAILED` / `MODEL_CAPABILITY_UNSUPPORTED` | `Failed`；不进入探索 | 错误码映射正确；日志无密钥与完整请求头 |
| F-34 | Skill 门控①：A 分量 0.35/0.30/0.21（总 0.86，`strength=0.3`）对 B 0.15/0.10/0（总 0.25，`strength=0.8`） | —（选择结果与审计日志） | 选中 A；交换两者 `strength` 后结果不变 | 审计可离线复算三项分量、总分与平局路径；未选中 Skill 正文未加载 |
| F-35 | Skill 门控②：与历史被拒候选相似度 >0.80 的新候选；另有 ≤0.80 负对照 | `CANDIDATE_INVALID` / `rejected_direction_repeat` + 命中 Candidate ID（仅 >0.80） | >0.80 整份拦截；≤0.80 放行生成 Candidate | 负对照不被误拦；审计记录相似度与命中 ID |
| F-36 | Skill 门控③：包含 6 处原子编辑的候选 | `CANDIDATE_INVALID` / `edit_budget_exceeded` | 整份拒绝 | 不截断到 4 处、不发布、不生成半成品版本 |
| F-37 | Canary：证据 Trace 与候选池重叠；隔离后不足 3 条 | —（badge `canary_insufficient`；仅靠重叠凑满时为 `canary_insufficient_with_overlap`） | 证据 Trace 整条排除；不足 3 条不下胜负结论 | 有效 Canary 重叠 Trace 数 0；特殊 badge 单独展示，不显示为普通“证据不足” |
| F-38 | Canary：同一 Skill 已有活跃候选时生成新候选 | —（排队记录） | 新候选排队；不运行 Canary、不进入审查 | 审计记录排队原因与跨候选复用 Trace ID 数；活跃候选数 ≤1 |
| F-39 | 进化/修复：缺证据引用或未经用户确认即尝试发布 | `CANDIDATE_INVALID` / `evidence_ref_missing`；发布门拒绝未确认候选 | 不生成新版本；未确认发布计数 0 | 发布审计完整；每个 diff 修改点可追溯到 Trace 步骤或反馈 ID |
| F-40 | 修复/进化作业：尝试驱动设备或修改已发布资产 | —（结构校验/边界拒绝） | 作业只读 Trace，只产出 Candidate；零设备输入 | `DevicePort` 调用数 0；已发布资产哈希不变；未声明动作类型被结构校验拒绝 |
| F-41 | IPC：未知通道 / 非法载荷 | `IPC_CHANNEL_UNKNOWN` / `IPC_PAYLOAD_INVALID` | 主进程拒绝；核心状态不变 | 渲染进程收到结构化错误；无副作用 |
| F-42 | 调度：定时触发与手动启动同时发生 | `RUN_ALREADY_ACTIVE` | 单一 Loop；后到者被拒并留记录 | 设备输入只来自一个运行；记录可查 |
| F-43 | 导入：包内包含 `dangerous` 步骤 | —（导入不运行）；首次运行 `AUTHORIZATION_REQUIRED` | 导入不自动运行、不自动授权 | 逐项授权后才执行；版本变化后重新授权 |

所有行均落在 G1 的 `npm test`，其中 F-01–F-10 与 F-34–F-39 的迁移、编译、Skill 语义部分同时被 G2/G3 的验收脚本复跑。矩阵新增用例时先登记编号，再写测试；不得以“手工验证过”替代自动化用例，真实窗口项除外。

### 8.4 Golden Trace

Golden Trace 是编译等价与回归的基准证据。分两级，避免把真实游戏画面与账号信息带进公开仓库（PRD §10.3）。

| 级别 | 来源 | 存放 | 用途 |
|---|---|---|---|
| `GOLDEN-SYN` | 合成帧生成器按固定种子生成的可重置 UI 场景；人工编写的录制脚本走 `MockDevice` | 仓库 `test/fixtures/golden/` | `npm test`、`accept:compile`、`accept:repair` 的 CI 基准 |
| `GOLDEN-REF` | G0 参考任务的真实人工录制 Trace（PRD §2.2） | 本地/私有证据目录；仓库只存 `manifest` 与哈希索引 | G2/G4 的真实输入验证与 pilot 证据 |

**存储与清单**

```ts
type GoldenTraceManifest = {
  goldenVersion: number;                 // 夹具内容版本，随内容变更递增
  traceId: string;
  source: 'synthetic' | 'reference_recording';
  schemaVersion: number;
  compilerVersion: string;               // 等价判定的作用域
  traceSha256: string;
  frameSha256: string[];                 // 内容寻址帧
  envFingerprint: EnvFingerprint;        // 06 §6.4
  sanitization: 'none' | 'masked';
  expectedExecutableHash: string;        // 该 compilerVersion 下的期望值
};
```

- 目录形态（估算）：`test/fixtures/golden/v<goldenVersion>/`，内含 `trace.json`、`frames/<sha256>.png`、`env.json`、`manifest.json`。
- `GOLDEN-REF` 的原始截帧不入公开仓库；索引记录 `sha256`、录制日期、游戏版本、分辨率、语言与输入模式，原始证据由本地保留并按需提供给审查者。

**版本**

- `goldenVersion` 只随夹具内容变化；`compilerVersion` 是等价判定的作用域（PRD §7.2、05 §5.6）。
- 契约 `schemaVersion` 升级时，Golden Trace 同步迁移并提升 `goldenVersion`；迁移测试与迁移审查卡必须同时更新。
- 期望哈希与夹具同目录保存；禁止在测试运行时自动写入期望值。

**编译等价判定**

- 同一 Trace、同一 `compilerVersion` 与参数下，两次编译的 `executableHash` 必须相同（LY-05）。
- `assist='annotations_only'` 与 `assist='off'` 的可执行哈希必须相同；模型标注只进入 `annotations[]`。
- 篡改 Trace（改坐标、删步骤、改断言）后，哈希必须变化或返回拒绝码；不得静默产出等价 Candidate。

**更新流程**

1. 新增或重录 Trace，完成脱敏与哈希计算；
2. 本地编译两次，确认稳定，记录与旧 Golden 的差异及原因；
3. 由编译器负责人与测试发布工程师共同复核差异；
4. 在独立提交中更新夹具与 `expectedExecutableHash`，提升 `goldenVersion`；
5. Windows 与 Ubuntu 上 `npm test`、`accept:compile` 全绿后合并。

缺陷修复不得在同一提交里静默改写期望哈希；确属预期变化时必须写明理由与影响面。

### 8.5 验收脚本

四个验收脚本全部是跨平台 Node ESM（`node scripts/*.mjs`），不依赖 Unix Shell；路径用 `node:path`，子进程用 `process.execPath`，在 PowerShell、cmd 与 bash 下行为一致。每个脚本：

- 通过时退出码 0，任一用例失败退出码非 0；不允许“警告但通过”；
- 输出机器可读报告 `artifacts/accept/<gate>/report.json` 与摘要 `summary.md`，报告包含 `commit`、`lockfileSha256`、`nodeVersion`、`os`、用例清单、失败详情与证据路径；
- 报告 schema（`AcceptanceReport`）在 `contracts/reports.ts` 登记并随 `schemaVersion` 管理；
- 不访问真实游戏窗口、真实模型或出站网络（G4 的 pilot 证据校验除外，它只读取本地证据文件）。

#### G1：`npm test`

- **前置**：`npm ci` 成功；`.nvmrc`、`engines` 与 `package-lock.json` 一致；无模型 Key、无游戏进程、无网络。
- **步骤**：`npm run lint`（Biome）→ `npm run typecheck`（`tsc --noEmit`，strict + NodeNext）→ `node --test`（契约、单元、集成三层，含 8.3 全矩阵）；Windows 与 Ubuntu 各跑一遍。
- **通过判据**：lint、typecheck 零错误；测试 0 失败、0 原因不明的跳过；矩阵 F-01 至 F-43 对应的自动化用例全部存在且通过；测试报告断言 `MockDevice`/`FakeModel` 生效、生产设备与模型适配器未被导入。
- **证据**：JUnit/TAP 报告、`report.json`、失败用例截图（如有）、覆盖率报告（仅供参考，不作门）。

#### G2：`npm run accept:compile`

- **前置**：G1 全绿；`GOLDEN-SYN` 清单完整且哈希校验通过；本地环境存在 `GOLDEN-REF` 时一并执行。
- **步骤**：对每条 Golden Trace 连续编译两次并比较 `executableHash`；执行 `assist` 开/关对比；对篡改 Trace 断言哈希变化或拒绝码；对迁移夹具（`progressFields` 缺失、为空、未知、无交集、`noProgressWindowSteps` 越界、高版本、缺版本、校验和错误）逐一断言只读迁移审查卡或对应拒绝码；导入导出往返后再次编译。
- **通过判据**：全部等价断言成立；迁移夹具全部进入只读审查，未写入已发布资产、不可运行或调度；拒绝码与 05 §5.6 全表一致；无网络、无模型调用。
- **证据**：`report.json` 记录每条 Trace 的两次 `executableHash`、夹具版本、拒绝码与审查卡徽标；CI 留存。

#### G3：`npm run accept:repair`

- **前置**：G1 全绿；FakeModel 脚本与诊断夹具就绪；Skill 门控用例包就绪。
- **步骤**：注入断言失败 → 生成诊断包 → FakeModel 返回结构化补丁 → 断言修复作业只产出 Candidate、零设备输入、零已发布资产修改；校验修复 Candidate 的 schema 合法且未引入未声明动作类型；执行 Skill 门控三类注入（F-34/F-35/F-36）、Canary 证据隔离（F-37）、单一活跃候选（F-38）与发布阻断（F-39）。
- **通过判据**：PRD 附录 B 的 G3 条件逐条成立；三类门控注入 100% 正确处置；Canary 隔离后不足 3 条时徽标正确；同一 Skill 活跃候选 ≤1；修复与进化候选发布前均通过自动化结构/证据校验，且用户确认未被自动化替代。
- **证据**：每个 Candidate 的 diff、证据引用、门控审计日志、Canary 排除清单与 `report.json`；CI 留存。

#### G4：`npm run accept:pilot`

- **前置**：G0 证据索引完整；G1–G3 全绿；安装包与合规产物已生成；pilot 证据报告（`artifacts/pilot/report.json`）由人工参考任务执行后产出。
- **步骤**：校验 pilot 报告字段与环境记录；按 PRD §12.1 逐项核对阈值（复跑成功率 ≥95%，20 次运行跨 ≥5 个会话；正常复跑模型调用 0；首次生成耗时 ≤30 分钟；修复成功率 ≥80%，10 个注入故障、2 次补丁内通过；崩溃 100 次 0 次；空闲 RSS ≤500MB；压缩后状态召回 ≥95%；输入探测非预期残留 0；死循环注入 100% 停止；待确认副作用后继续执行 0；Canary 重叠 0、活跃候选 ≤1；未确认发布 0；Skill 提案可追溯率 100%）；核对安装包哈希、内容清单与合规记录；执行替换/重新链接证据检查；执行 `DirectML.dll` 不存在检查。
- **通过判据**：所有报告字段齐全且达到阈值；安装包、合规记录与 SBOM 指向同一构建；替换验证证据通过；无高危缺陷（崩溃、数据损坏、密钥泄漏、未授权危险动作、LGPL 违规）；否则退出码非 0。
- **证据**：`report.json`、安装包与哈希、合规记录、SBOM、替换验证记录、pilot 原始报告与人工检查签署。

```ts
type PilotReport = {
  referenceTask: { gameId: string; gameVersion: string; taskId: string; environment: EnvFingerprint };
  rerun: { runs: number; sessions: number; passed: number; modelCalls: number };
  generation: { completed: boolean; elapsedMinutes: number };
  repair: { injectedFaults: number; fixedWithinTwoPatches: number };
  crash: { runs: number; crashes: number };
  resources: { idleRssMb: number };
  compression: { questions: number; correct: number };
  audit: { unconfirmedPublishes: number; traceableSkillCandidates: number; totalSkillCandidates: number };
  verdict: 'pass' | 'fail';
};
```

#### G5：`npm test` 的 work 三轮用例（不新增独立脚本）

- **前置**：G1 全绿；work 契约（§3.9A、§4.9）已实现，FakeModel/MockDevice 可注入；测试不启动真实游戏、不访问网络、不需要模型 Key。
- **状态**：`test/integration/work-session.test.ts` 尚未创建；随 #44 落地后本用例才可执行（当前 main 只有 `checkpoint-resume.test.ts`）。
- **步骤**：在 `test/integration/work-session.test.ts` 用同一 `sessionId` 连跑三轮：① `readFile package.json`；② 由第 1 轮内容决定 `applyPatch` 改 test 脚本；③ `shell npm test` 失败后按尾部断言修一次。
- **通过判据**：全程不调用 `DevicePort`、不绑定窗口也能启动；第 2 轮的 `messages` 含第 1 轮的读取摘要（`HistoryTurn.evidence`，例如第 1 轮读到的 `scripts.test` 值）；历史超预算时 `HistoryLayer.compressed=true` 且 `droppedTurns` 递增；补丁只改目标行（500 行文件改 3 行）；失败尾部出现在 `ToolResult.summary`；`npm run verify` exit 0；CI Windows 与 Ubuntu 双平台绿。
- **证据**：测试报告、`git diff --stat`（只含被测工作区文件）与 verify 输出，附到 PR 与 issue。

G5 不新增 `scripts/accept/*.mjs`：验收对象是 Agent 行为而不是设备能力，PRD §12.2 要求的 `npm run verify` 与双平台 CI 直接复用 G1 的命令。

### 8.6 CI

**触发与阻断**

- `pull_request`、推送到主分支、发布标签（`v*`）都触发完整流水线；发布标签额外执行打包与合规作业。
- 主分支开启必需状态检查；任何必需作业失败都阻止合并与打标签。必需作业不允许 `continue-on-error`。
- 同一分支新提交取消旧的进行中运行；发布标签构建不并发覆盖，同一标签只产出一份制品。

**Node 与工具链**

- `.nvmrc`、`package.json` 的 `engines` 与提交的 `package-lock.json` 固定同一 Node 主版本；CI 用 `actions/setup-node` 的 `node-version-file` 读取 `.nvmrc`，不使用 `lts/*` 之类浮动标签。
- `npm ci` 校验锁文件与 `package.json` 一致；`actions/setup-node` 的 `cache: npm` 只缓存 npm 全局缓存，不缓存 `node_modules`；原生包每次重新安装。
- TypeScript 使用 strict + NodeNext；CI 执行 `tsc --noEmit`。
- Biome 作为唯一 lint/format 工具，`biome ci` 有诊断即失败。

**作业**

| 作业 | Runner | 内容 | 失败影响 |
|---|---|---|---|
| `quality` | ubuntu-latest | `npm ci` → Biome → typecheck → 契约/单元/集成测试 | 阻断合并 |
| `test-windows` | windows-latest | 同上，另跑 Windows 专属路径（原子写入、路径大小写、CLI 子进程） | 阻断合并 |
| `e2e` | 首版不设 | 不引入未批准的 E2E 框架 | — |
| `package` | windows-latest，主分支与标签 | 构建 → electron-builder 打包 → 静默安装/`--smoke`/卸载冒烟 | 阻断标签发布 |
| `compliance` | ubuntu-latest，主分支与标签 | 生成 SBOM、`THIRD_PARTY_NOTICES`、许可证检查、LGPL 记录与实际制品一致性检查 | 阻断标签发布 |
| `release` | 标签 | 汇总以上结果，校验全部通过后产出发布包与哈希 | 任一前置失败则不产出 |

- 每个作业设置超时（估算 30 分钟）；超时按失败处理，不无限等待。
- 测试作业不注入任何密钥；模型行为全部由 FakeModel 提供。发布签名（若后续启用）只存在于 `package`/`release` 作业的受保护环境。
- 建议启用仓库密钥扫描（GitHub secret scanning 或 gitleaks）与 `npm audit` 定时巡检；前者命中即阻断，后者作为安全公告，不单独构成发布门。
- 托管 Windows runner 是非交互环境：不跑真实游戏截图、键鼠与桌面验证；真实窗口验证按 8.1 第 5 层在本地或干净 VM 完成并留证。

### 8.7 打包

**流水线**

`npm run build`（electron-vite）→ `npm run package`（electron-builder，NSIS，Windows x64；PRD §0 仅 Windows 10 1903+ / 11 x64）→ `npm run release:check`（产物清单、哈希、合规与安装冒烟）。

**安装包内容清单**

| 路径 | 内容 | 检查 |
|---|---|---|
| `lingyi.exe` | Electron 主程序 | 存在且可启动 |
| `resources/app.asar` | 应用代码与渲染资源 | 不含 `test/`、fixtures、`.env`、密钥、Trace |
| `resources/app.asar.unpacked/` | 原生模块（Maa 绑定等） | 可加载；文件可替换 |
| `resources/maa/` | 随包分发的 MaaFramework DLL 及原生依赖 | 版本与合规记录一致；逐个哈希登记 |
| `LICENSES/` | GPL-3.0、LGPL-3.0 全文及第三方许可证 | 缺一即发布失败 |
| `THIRD_PARTY_NOTICES.md` | 依赖与原生组件声明 | 与实际制品一致 |
| `LGPL-COMPLIANCE.json` | LGPL 合规记录 | 与实际文件哈希一致 |
| `sbom.cdx.json` | CycloneDX SBOM | 由锁文件与原生组件清单生成 |
| `BUILD-INFO.json` | commit、lockfile 哈希、Node 版本、构建时间 | 与验收报告一致 |

**禁止项**：`DirectML.dll`（除非按 8.8 记录并验证删除后可用）；开发依赖；测试夹具与真实游戏截图；任何密钥或用户数据。

**安装/启动/卸载验收**

- 自动冒烟（`package` 作业）：在干净的 `windows-latest` 上静默安装（NSIS `/S`）→ 运行 `lingyi.exe --smoke`（加载原生模块、读取版本、初始化核心、以 0 退出，不打开游戏窗口）→ 静默卸载 → 断言进程退出、程序文件移除、用户数据目录按文档保留或删除。
- 人工检查（G4）：在干净 Windows 10 1903+ 与 Windows 11 x64 各执行一次图形化安装、首次启动、卸载；记录安装包哈希、系统版本、结果与截图。
- 卸载默认移除程序文件；`%APPDATA%/lingyi` 用户数据是否保留由安装器选项决定并在发布说明写明（估算实现，待产品确认）。
- `resources/maa/` 必须位于可被用户替换的位置；代码签名、哈希或完整性校验不得阻断替换（PRD §14 替换验证）。

### 8.8 许可与合规自动化

NFR-08 与 PRD §14 要求“依赖版本锁定；发布前生成许可证、第三方声明与 LGPL 合规记录，缺失或替换/重新链接验证失败时不得发布”。合规是发布流水线的一部分，不是发布前的手工整理。

**输入**

- `package-lock.json`（npm 依赖）；
- `compliance/native-components.json`（原生组件清单：MaaFramework DLL 及其捆绑的 OpenCV、ONNX Runtime、DirectML、QuickJS、ViGEm 等，逐项记录版本、来源、许可证、哈希与获取方式）；
- `compliance/overrides.json`（人工核对记录：对锁文件中缺少 `license` 字段的包，如 `@maaxyz/maa-node` 及其平台包，登记核实后的许可证、来源与证据文件；没有记录即失败）；
- 安装包与解包目录。

**输出与检查**

| 产物 / 检查 | 内容 | 失败条件 |
|---|---|---|
| `sbom.cdx.json` | 由 npm 内置 `npm sbom`（CycloneDX）生成 npm 依赖，合并原生组件清单 | 生成失败、与锁文件/组件清单不一致 |
| `THIRD_PARTY_NOTICES.md` | 每个生产依赖与原生组件的名称、版本、许可证、来源、版权行 | 任一生产依赖无许可证且无有效人工记录；出现禁止许可证（Commons Clause、AGPL、SSPL、BUSL 等，清单需法务确认） |
| `LICENSES/` | GPL-3.0、LGPL-3.0 全文及各第三方许可证 | 缺失或许可证文本不完整 |
| `LGPL-COMPLIANCE.json` | 见下表字段 | 任一必填字段缺失、与实际制品哈希不一致 |
| `DirectML.dll` 检查 | 安装包内是否存在 | 存在且无例外记录；或例外记录不完整/删除测试证据缺失 |
| 替换/重新链接验证 | 干净安装后替换 Maa DLL 或独立进程二进制，应用可加载、启动并通过核心冒烟 | 替换被签名/哈希/完整性校验阻断；或冒烟失败 |

**LGPL 合规记录字段**（PRD §14、附录 A 的合规要求）

| 字段 | 内容 | 自动核对 |
|---|---|---|
| `maaVersion` | MaaFramework 精确版本与来源（仓库/发布页/绑定版本） | 与安装包内文件版本一致 |
| `distributedFiles` | 实际分发的每个 Maa 文件路径与 sha256 | 逐文件哈希比对安装包 |
| `modified` | 是否修改过 MaaFramework 文件；若修改，附修改内容、变更声明、修改部分源码与构建方法 | 修改标志与源码提供字段联动 |
| `distributionPath` | 首版固定 `bundled_binary` | 与实际安装包一致；`user_installed_runtime` 后置，首版出现即失败 |
| `integrationForm` | `dynamic_link`（DLL）或 `separate_process`（独立进程） | 与启动方式、文件布局一致 |
| `lgplSection4Path` | `4d0`（重新链接材料）或 `4d1`（合适的共享库机制）及理由 | 枚举合法；与动态链接/独立进程组合自洽 |
| `declarations` | 显著声明使用 MaaFramework 且受 LGPL-3.0 约束；随包 GPL/LGPL 文本；界面版权声明含 Maa 版权与许可证位置；不限制修改与调试逆向；Installation Information 是否适用及提供方式 | 文本存在性自动检查；“显著声明”与界面位置人工复核 |
| `sourceProvision` | `bundled_binary` 时：对应精确版本的源码随包位置或许可证允许的获取方式（含书面要约要求）、构建脚本与构建说明；不得只指向最新版 | 路径/要约文件存在；源码包哈希与记录一致 |
| `replacementVerification` | 干净安装环境、替换前后文件哈希、`--smoke` 退出码、日期与操作者 | 证据文件存在且结果通过 |
| `thirdPartyComponents` | Maa 捆绑的其他原生组件与 DirectML 例外记录 | 与 SBOM/声明合并后无遗漏 |

- `bundled_binary` 必须在记录中显式写明“因分发 MaaFramework 二进制而承担源码提供义务”；替换验证只证明接口兼容与重新链接路径，不能替代源码与声明义务。
- `DirectML.dll` 不需要 GPU 加速时不得分发；若必须分发，记录来源、版本、未修改状态、再分发依据与删除说明，并验证删除后核心功能仍可运行。
- 合规记录是工程发布检查，不替代发布前的法律复核；法务意见单独留档。

### 8.9 发布门

阶段门以 PRD §12.2 为准。每个门都分自动检查与人工检查；任一项不通过即不得进入下一阶段或发布。

| 门 | 自动检查 | 人工检查 | 未通过处置 |
|---|---|---|---|
| G0 选型验证 | 证据索引完整性脚本：G0-0 至 G0-9 的证据文件存在、sha256 与索引一致、无真实游戏画面入库 | 06 §6.9 逐条评审：参考任务、截图与输入被断言证明、≥2 种后台方式或前台决定、版本锚定、`AnchoredTouch` 验证或退化、Electron 加载、崩溃捕获、LGPL 草案、探测副作用 0 | 不进入 G2 编译闭环与 G4 发布；回到选型或调整参考任务 |
| G1 运行时 | `npm test`（Windows + Ubuntu）、lint、typecheck 全绿；8.3 矩阵用例齐备 | 抽查故障矩阵与契约覆盖；确认无真实设备/模型依赖 | 不进入 G2 |
| G2 编译闭环 | `npm run accept:compile` 全绿：等价、篡改、迁移审查卡 | 抽查迁移审查卡语义与拒绝码；确认未写入已发布资产 | 不进入 G3 |
| G3 模型闭环 | `npm run accept:repair` 全绿：修复只出 Candidate、三类门控、Canary 隔离、单一活跃候选 | 抽查诊断包、证据引用与候选结构校验；确认自动化未被用户确认替代 | 不进入 G4 |
| G4 试点发布 | `npm run accept:pilot` 全绿；`package` 与 `compliance` 作业通过；替换验证证据通过；DirectML 检查通过 | 干净 Windows 10/11 安装/启动/卸载；中文与可访问性走查；无高危缺陷；LGPL 记录与法律复核；最终许可证确认（PRD §17） | 不发布；修复后重跑全部门 |
| G5 通用 Work | `npm test` 的 work 三轮集成用例（§8.5）+ `npm run verify`；不配置游戏 exe/档案也能启动 work run | 同一 session 三轮人工走查：读 → 改 → 跑并修；确认第 2 轮引用第 1 轮内容、补丁只改目标行、失败尾部可见；`git diff` 只含预期改动 | 不进入 P2 |

**候选发布门**：Workflow 候选的 `validation` 必须是验证执行器写入的逐次复跑证据——`status='passed'`、`runs≥3`、`passRate=1`、`attempts.length≥runs`，且每次 `modelCalls=0`。`validation_missing`、`validation_unverified`（手填数字）、`validation_incomplete`、`validation_failed`、`validation_cancelled`、`validation_timeout` 任一存在即拒绝发布，不提供 skip 分支。GUI 发布前自动执行验证；`candidate:validate:cancel` 只中止本次验证，不改候选内容或已发布资产。

**发布包清单**：安装包、sha256 校验和、SBOM、`THIRD_PARTY_NOTICES`、`LGPL-COMPLIANCE.json`、GPL/LGPL 全文、Maa 对应源码或书面要约、`BUILD-INFO.json`、pilot 与 G0–G3 验收报告。缺任一项，`release` 作业失败。

**阻断规则**：任何门未通过、任何合规产物缺失或与实际制品不一致、任何高危缺陷（崩溃、数据损坏、密钥泄漏、未授权危险动作、LGPL 违规）未关闭，均不得发布；不得用“先发布再补记录”绕过。

### 8.9A v1.1 测试与发布闭合规则

- 每个故障用例标注唯一归属门与复跑门；G1 只保留运行时用例，迁移/编译归 G2，Skill 门控与 Canary 归 G3。G2 退出必须包含参考 Trace 编译后受控复跑、终点断言与模型调用数为 0。
- `GOLDEN-REF` 缺失时 G2 真实参考任务门为未完成，不得以合成 Trace 或可选执行代替；必填用例 skip 使 verdict 失败。
- PilotReport 为每个 PRD §12.1 阈值建立“指标→字段→证据来源”映射，至少覆盖摊销成本、工具调用基线、上下文增长、近期轨迹占比、探测残留、死循环、待确认副作用、Canary、Skill 回归；报告绑定 commit、lockfile、安装包哈希、Maa/绑定版本、游戏与环境版本、生成时间。缺字段、证据过期或构建不一致直接失败。
- 首版打包与合规只做 `bundled_binary`：验证随包替换、源码义务、声明与许可证文本。`user_installed_runtime` 后置，不进入首版构建与验收。Maa 二进制只保留一个规范加载路径。
- DirectML 检查为条件式：无例外记录时必须不存在；有例外记录时验证来源、版本、再分发依据及删除后核心冒烟。
- CI 明确 `package → compliance → release` 的 needs 与 artifact 传递；compliance 检查的必须是同一 Windows 安装包。release 校验同一构建的 G0–G4 证据、pilot、人工签署、最终许可证与合规记录，缺任一项不得产出发布包。
- 原生组件清单由实际安装包扫描生成，不硬编码未证明随包分发的组件。
- MaaFramework 与绑定层版本在 G0 锁定后不追随上游最新版；升级必须重跑输入/截图探测、窗口状态恢复、完整性级别门与 LGPL 记录。
- 参考任务评测以终点状态、关键断言与副作用边界为准，不要求与单条参考 Trace 逐动作一致；其他有效路线不得因动作序列不同被判失败。

### 8.10 验收映射

**LY 条目**

| 需求 | 契约字段 / 测试钩子 | 验收方式 |
|---|---|---|
| LY-01 窗口发现与能力探测 | `MockDevice`、`ProbeCacheKey`、`ProbeCacheRecord`、`InputProbeResult`、窗口状态快照 | `npm test`：F-11–F-14；不支持环境副作用前停止；7 字段逐一失效；退化链生效；G0-1/2/3/4/5/9 真实证据 |
| LY-02 截图、点击、按键与等待 | `Frame`、`InputDispatchResult`、`InputOptions` | `npm test` 各方法语义与三态 `outcome`；G0-1/G0-2 后置断言成立；参考任务 pilot |
| LY-03 人工录制 Trace | `RecordedAction`、`Trace`、`TraceStep`、录制夹具 | `npm test` 录制 → Trace 落盘 → 离线查看帧、动作与结果；G2 使用录制的 `GOLDEN-REF` |
| LY-04 模型探索与预算控制 | `BudgetPolicy`、`BudgetSnapshot`、`run.ended`、`RunReport.modelCalls` | `npm test`：F-25 四类预算参数化，超限进入 `BudgetExhausted` 且 Trace 完整；G3 诊断复用 |
| LY-05 Trace 编译为 Candidate | `Compiler.compile`、`executableHash`、`candidateId` | `npm run accept:compile`：同 Trace 两次编译哈希相同；`assist` 开关不改变可执行哈希；篡改 Trace 哈希变化或拒绝（G2） |
| LY-06 Workflow 断言、分支与重试 | 断言引擎、`onFailure`、`maxRetries`、`no_progress.detected` | `npm test`：F-19/F-28/F-31 及重试/分支用例；故障注入时按策略停止或恢复（G1） |
| LY-07 确定性复跑 | `RunReport.modelCalls`、`decisionSource='workflow'` | `npm test`：复跑期间 FakeModel 被调用即抛错；pilot 报告模型调用 0（G4） |
| LY-08 失败诊断与模型修复 | 诊断包、修复作业、`WorkflowCandidate` | `npm run accept:repair`：注入失败 → 诊断 → 假模型补丁；断言只产出 Candidate、零设备输入（G3） |
| LY-09 Skill 文本加载与相关性 | `SkillRegistry.select`、`RelevanceDecision`、审计字段 | `npm run accept:repair`：F-34；A 0.86 胜 B 0.25；审计可复算；交换 strength 不变；未选中不加载正文（G3） |
| LY-10 资产版本、发布与回滚 | `AssetStore`、版本指针、内容哈希 | `npm test`：发布新版本后一键回滚；旧版本哈希不变；同版本冲突拒绝 |
| LY-11 CLI | `cli/*`、验收脚本子进程 | `npm test`：生成、验证、运行、导入导出 CLI 集成用例；G2/G3 以 CLI 子进程执行 |
| LY-12 Chat 为主的桌面 GUI | IPC 通道清单、`applyRunEvent`、三种卡片 | IPC 契约测试（F-41）；`npm test` 事件重放与 reducer 黄金用例；G4 IPC/reducer 契约测试 + 人工对话流与不跳页检查 |
| LY-13 本地定时运行 | 调度器、运行锁、历史记录 | `npm test`：F-42 重叠被锁阻止并留记录；定时任务不启含 `dangerous` 的 Workflow |
| LY-14 单文件包导入导出 | `import`/`export`、`CHECKS.json`、`migration_read_only` | `npm test` + `accept:compile`：F-06–F-08；校验失败不写入；旧包只生成只读迁移卡（G2/G4） |
| LY-15 危险动作策略 | `AuthorizationRecord`、`PendingSideEffect`、`guard.rejected` | `npm test`：F-21/F-22/F-43；未授权探索/定时拒绝；已发中断后确认前禁止后续副作用（G1） |
| LY-16 本地数据与密钥保护 | 日志字段、Trace 扫描、密钥存储边界 | `npm test` 扫描日志/Trace/资产无密钥；CI 密钥扫描；发布前制品扫描（G1/G4） |
| LY-17 Skill 自进化提案 | `SkillCandidate.evidence`、`AtomicEdit` | `npm run accept:repair`：F-39/F-40；每个修改点可追溯到 Trace 步骤或反馈 ID（G3） |
| LY-18 进化证据与发布门 | `CanaryResult`、活跃候选状态机、三类门控 | `npm run accept:repair`：F-35–F-38；三类注入 100% 正确；Canary 隔离；活跃候选 ≤1（G3） |
| LY-19 上下文分层与预算分配 | `ContextReport.totalTokens`、§4.9 分层预算 | `npm test`：构造超限轨迹，断言每步不超过档案上限；约束层与目标层不被挤出（G1） |
| LY-20 上下文压缩与证据回溯 | `EvidenceRef`、`fetchEvidence`、`ContextReport.compressed` | `npm test`：F-30；同一关键状态问答压缩前后一致；按引用取回原帧成功；pilot 召回 ≥95%（G1/G4） |
| LY-21 Agent Loop 状态机 | `RunEvent` 迁移序列、`RunCheckpoint`、`CancelStepResult` | `npm test`：F-19–F-21、F-26、F-29；三边界、整 Loop 取消、checkpoint 恢复、`interrupted` 诊断（G1） |
| LY-22 无进展与死循环检测 | `progressFields`、`noProgressWindowSteps`、`no_progress.detected` | `npm test`：F-28/F-29；单字段与多字段场景按阈值停止；非进度字段变化不重置；`accept:compile` 覆盖迁移不合格（G1/G2） |
| LY-23 通用执行层 | `HostPort`、`HostPolicy`、`HostAction`、`DESTRUCTIVE_PATTERNS`、`guard.rejected` 的 `path_fence`/`command_policy` | `npm test`：`test/device/host-actions.test.ts` 四类围栏越界、超时、截断、三例拒绝模式、启动允许列表；`test/loop/host-guard.test.ts` 无窗口 `launchApp`、围栏/命令拒绝与 host 派发 |
| LY-24 通用 Work 模式 | `RunMode='work'`、`RunRequest` 条件字段、`DecisionInput.mode`、`DecisionPackage.history`、`LoopRunOptions.history`、`workspace.ready` | `npm test`（待 #44 创建 `test/integration/work-session.test.ts`）：同一 session 三轮（读 `package.json` → 改 test 脚本 → `npm test` 失败后修）；不绑定窗口、不截图即可启动；第 2 轮引用第 1 轮内容；历史超预算先摘要后裁剪（`compressed`、`droppedTurns`）；`npm run verify` + CI 双平台（G5） |
| LY-25 文件编辑原语与内容搜索 | `applyPatch`、`searchFiles`、`readFile.offset/limit`、`DEVICE_PATCH_FAILED`（detail `patch_not_found`/`patch_ambiguous`） | `npm test`：`test/device/host-actions.test.ts` 500 行文件改 3 行只发补丁、符号可定位、行范围读取、四类越界全部拒绝；§5.13（G5） |
| LY-26 工具结果通道 | `ToolResult`、`ToolArtifactRef`、`TrajectoryLayer.toolResult`、读取缓存（`path+offset+limit+maxBytes`） | `npm test`：`test/loop/host-guard.test.ts` 失败尾部（最后断言/堆栈）可见、完整结果落 artifact、重复读取命中 `cache hit`、危险动作逐次授权；§5.13（G5） |

**NFR 条目**

| 需求 | 测试 / 检查项 | 验收方式 |
|---|---|---|
| NFR-01 TypeScript strict 与版本固定 | `tsconfig` strict + NodeNext；`.nvmrc`、`engines`、锁文件一致 | CI `quality` / `test-windows`：typecheck、Biome、`npm ci`（G1） |
| NFR-02 无真机、无模型可测 | FakeModel、MockDevice、网络守卫 | `npm test`、`accept:compile`、`accept:repair` 在无设备/无模型/无网络环境全绿（G1–G3） |
| NFR-03 单步超时与取消后 2 秒停发 | 方法级超时、取消纪元、Mock 调用日志 | `npm test`：F-18/F-21；最后一次发送与 cancel 间隔 ≤2000ms（G1） |
| NFR-04 原子写入与崩溃安全 | `AssetStore` 临时文件 + 原子替换、崩溃注入 | `npm test`：F-27；旧版本哈希不变、无半成品可见（G1） |
| NFR-05 Schema 版本与迁移测试 | `schemaVersion` 校验、迁移审查、`CONTRACT_SCHEMA_VERSION_UNSUPPORTED` | `npm test` + `accept:compile`：F-05–F-07；高版本拒绝、旧包审查（G1/G2） |
| NFR-06 日志字段与脱敏 | `runId`、`stepId`、`errorCode`、`durationMs`、日志扫描 | `npm test` 事件字段断言与密钥扫描；CI 密钥扫描；发布制品扫描（G1/G4） |
| NFR-07 干净 Windows 安装、启动、卸载 | NSIS 静默安装、`--smoke`、卸载；人工干净 VM | `package` 作业自动冒烟；G4 人工 Windows 10/11 检查（G4） |
| NFR-08 依赖锁定与许可证/第三方/LGPL 记录 | `compliance` 作业、SBOM、notices、`LGPL-COMPLIANCE.json`、替换验证 | `npm run compliance:check` 与 `release:check`；任何缺失或不一致使标签发布失败（G4） |
| NFR-09 中文界面与兼容条件 | `zh-CN` 字典完整性、对比度令牌、OCR 语言兼容条件、预检阻断 | `npm test` 字典与预检用例；G4 人工中文/可访问性走查；兼容条件缺失时发布按钮禁用（G1/G4） |

### 8.11 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | Node 精确版本与是否跑多版本矩阵 | NFR-01、CI 成本与稳定性 | 单一主版本，以 pi-ai 1.8.0 的 `engines` 与 G1 首次 `npm ci` 结果为准；`.nvmrc`、`engines`、锁文件三者一致；Windows + Ubuntu 双平台跑同一版本 | MausBot |
| 2 | GUI E2E 框架与 CI 范围（承接 07 §7.12-2） | LY-12 的自动化覆盖、CI 稳定性 | 首版不引入 Playwright；以 IPC/reducer 契约测试和 G4 人工脚本验收 | UI设计师 + MausBot |
| 3 | 安装包与可执行文件是否签名 | 安装信任、SmartScreen 与杀软误报 | 首版不签名，发布说明给出哈希与来源；若要求签名，需采购代码签名证书并加时间戳，另行立项 | 产品 |
| 4 | 真实游戏证据的保存与脱敏 | 合规、隐私、仓库体积 | 仓库只存合成 fixture 与哈希索引；真实截帧/录像存本地或私有证据目录，索引含 sha256、环境、日期；公开发布前复核 | MausBot + 法务合规 |
| 5 | 覆盖率与质量阈值 | 发布门复杂度与团队负担 | 不设全局覆盖率百分比门；以 LY/NFR 行为映射、故障矩阵全绿、四个验收脚本为门；覆盖率报告仅参考 | 产品 |
| 6 | 合规扫描工具与许可证 denylist | NFR-08、法务风险 | npm 内置 `npm sbom` + 自研锁文件检查 + 人工 override 记录；denylist（Commons Clause、AGPL、SSPL、BUSL、无许可证）需法务确认后固化 | 法务合规 + 测试发布工程师 |
| 7 | 验收报告与 `PilotReport` schema 归属 | 自动化可校验性、跨章一致 | 定义在 `contracts/reports.ts` 并纳入 `schemaVersion`；冻结前在 §3.13 登记 | MausBot（03 章） |
| 8 | 崩溃与运行统计口径 | G4 指标可复现 | 一次运行 = 一次 Loop（含 GUI 启停）；崩溃 = 未捕获异常、进程消失或渲染进程崩溃；100 次 = 参考任务与只读任务合计 | 产品 |
| 9 | 托管 Windows runner 上的安装冒烟与 GUI E2E 可行性 | G4 自动化程度 | 先实现 NSIS 静默安装 + `--smoke` + 卸载；若 GUI 无法在 runner 启动，安装冒烟保留、E2E 转人工并记录 | 测试发布工程师 |
| 10 | 公开仓库最终许可证确认（PRD §17） | 首次公开发布合规 | 默认 Apache-2.0；首次公开发布前由产品与法务确认，并在发布门检查根 `LICENSE`、`NOTICE` 与声明一致 | 产品 + 法务合规 |

本章不新增错误码；测试中出现的所有码均已在 00-CONTRACT §7 或 04–07 章登记，冻结前统一复核。

## 9. 存储、配置与可观测性

### 9.1 数据根与目录布局

数据根由 `app` 注入，默认 Electron `app.getPath('userData')`；CLI 使用同一根（可用 `--data-root` 覆盖，仅用于测试与便携模式）。`core/*` 不读环境变量定位路径（§2.12-4）。

```text
<dataRoot>/
  assets/
    profiles/<profileId>/<version>.json          # GameProfile
    workflows/<workflowId>/<version>/workflow.json
    skills/<skillId>/<version>/                  # manifest.json、SKILL.md、assets/、CHECKS.json
    candidates/<candidateId>.json
  blobs/sha256/<aa>/<hash>.png                   # 内容寻址帧，同一帧只存一份
  traces/<traceId>/trace.jsonl                   # 只追加
  probes/<keyHash>.json                          # 探测缓存
  checkpoints/<runId>/<seq>.json
  reports/<runId>/report.json                    # RunReport
  diagnostics/<runId>/                           # 诊断包（失败时）
  tool-results/<runId>/<stepId>/<name>           # 工具结果全量（§5.13，尾部摘要进决策包）
  gui/sessions.json                              # 会话与消息；StoredSession.items 是会话历史的唯一来源（§4.9）
  index/
    assets.json                                  # 资产索引（可重建的缓存）
    versions.json                                # 版本与当前指针
  schedules.json                                 # 本地定时任务
  schedule-history.jsonl                         # 调度历史（只追加）
  locks/                                         # 运行锁
  config.json                                    # 非敏感配置
  secrets.bin                                    # 凭据存储（DPAPI 加密，不经 IPC）
  logs/YYYY-MM-DD.jsonl
  metrics.jsonl                                  # 本地指标（可选开启）
```

规则：

- **文件是真相，索引是缓存**：`index/*` 丢失或损坏时，启动扫描 `assets/`、`traces/`、`reports/` 重建；不得因索引损坏拒绝启动。
- 资产文件不可变；`<id>/<version>` 永不覆盖；当前版本指针只在 `index/versions.json` 中变化（§5.8、LY-10）。
- 帧只按内容哈希存 `blobs/`；Trace、Candidate、报告只存 `FrameRef`/哈希，不内嵌图片（§3.3）。
- 路径校验：任何 `relPath` 必须落在数据根内，拒绝绝对路径、`..`、符号链接逃逸（§7.1、LY-16）。

### 9.2 资产索引与版本指针

```ts
type AssetIndexEntry = {
  schemaVersion: 1;
  assetId: string;
  kind: 'workflow' | 'skill' | 'profile';
  name: string;
  versions: Array<{ version: string; contentHash: ContentHash; createdAt: string; status: 'published' | 'archived' }>;
  currentVersion: string;
  updatedAt: string;
};

type VersionPointer = {
  schemaVersion: 1;
  assetId: string;
  currentVersion: string;
  previousVersion?: string;
  updatedAt: string;
  reason: 'publish' | 'rollback' | 'archive';
};
```

- 发布 = 写入不可变版本目录 → 计算内容哈希 → 原子更新 `versions.json` 与 `assets.json`；任一步失败不得留下“指针指向不存在版本”的状态（§9.3）。
- 回滚 = 切换 `currentVersion`，不删除中间版本；`previousVersion` 用于展示与二次回滚（§5.8、LY-10）。
- 归档 = 状态改 `archived`，从选择候选中排除，历史仍可读、导出、回滚。
- 同一 `assetId@version` 内容哈希不同 → `SKILL_VERSION_CONFLICT`（Workflow 同规则）；同哈希重复发布幂等。

### 9.3 原子写入与崩溃恢复

所有资产、checkpoint、报告、索引写入遵循同一提交协议：

1. 在目标目录创建临时文件 `.tmp-<uuid>`，写入完整内容并 `fsync`。
2. 同卷重命名覆盖目标（Windows `MoveFileEx` 语义；不跨卷）。
3. 更新索引（`assets.json` / `versions.json`）同样走临时文件 + 重命名。
4. 删除临时文件；启动时清理残留 `.tmp-*`。

保证：

- 崩溃不会产生半成品可见文件；旧版本始终可读（NFR-04）。
- 内容寻址 blob 写入幂等：同哈希已存在则跳过；校验和不符 → `STORE_CHECKSUM_MISMATCH`。
- 索引更新失败时，文件仍完整但未登记；下次启动扫描会补登记（文件是真相）。
- checkpoint 保留策略：每个 run 保留最近 3 份 + 最新成功一份；失败运行的最后一 checkpoint 保留供诊断，运行正常结束后按策略清理。
- 写入失败返回 `STORE_ATOMIC_WRITE_FAILED`，不得降级为“内存里先记着”。

### 9.4 配置与密钥

`config.json`（非敏感，Zod 校验，`schemaVersion: 1`）：

```ts
type Config = {
  schemaVersion: 1;
  locale: 'zh-CN';
  modelProfiles: Array<{
    id: string;
    name: string;
    baseUrl: string;
    model: string;
    capabilities: { imageInput: boolean; structuredOutput: 'json_schema' | 'tool_call' | 'text_only'; contextWindowTokens: number; maxOutputTokens: number };
    pricing?: { inputPerMTok: number; outputPerMTok: number; imagePerImage?: number; currency: 'USD' };
  }>;
  defaultModelProfileId?: string;
  budgets: { explore: BudgetPolicy; rerun: BudgetPolicy };
  scheduler: { enabled: boolean; missedPolicy: 'skip' | 'run_once' | 'fail'; retryLimit: number };
  ui: { theme: 'system' | 'light' | 'dark' };
  dataRoot?: string;                        // 仅便携模式；默认不写
};
```

- 优先级：CLI 参数（仅数据根、日志级别等非敏感项）> `config.json` > 内置默认值。模型密钥不参与优先级，只从凭据存储读取。
- 密钥：主进程用 Electron `safeStorage`（Windows DPAPI）加密后写 `secrets.bin`，按 `modelProfileId` 索引；渲染进程与 CLI 输出永远拿不到明文（LY-16）。
- 密钥不得出现在 `config.json`、环境变量、Trace、日志、报告、IPC 响应与错误消息中；测试使用 `FakeModel`，不需要真实密钥（NFR-02）。
- 配置变更走原子写；非法配置拒绝启动并给出字段级错误，不静默回退到默认值。
- `modelProfiles` 的 `baseUrl` 与 `model` 是用户数据，不写死任何厂商；示例配置不包含真实密钥。

### 9.5 日志

- 格式：JSONL，一行一事件；字段固定 `ts`、`level`、`msg`，可选 `runId`、`stepId`、`code`、`detail`、`durationMs`（NFR-06）。
- 分级：`error`、`warn`、`info`、`debug`；默认 `info`；`debug` 只在用户开启时写入。
- 脱敏：键名匹配 `key`、`token`、`secret`、`authorization`、`cookie` 的字段一律替换为 `[redacted]`；模型提示词与截图内容不写日志，只记录 token 数与帧哈希。
- 轮转：按天切分；保留 14 天（估算），单日上限 50 MB（估算），超限丢弃 `debug` 并保留 `error`。
- 日志与 Trace 分离：日志是运维记录，可轮转删除；Trace 是证据，按 §9.8 保留（§2.8、§5.5）。
- 崩溃：主进程未捕获异常写 `logs/crash-<timestamp>.json`，含版本、环境指纹、最近事件序号；不含密钥与完整截图。

### 9.6 运行报告与诊断包

- 每次运行结束写 `reports/<runId>/report.json`（`RunReport`，§3.9），原子提交；GUI 卡片、CLI 与调度历史只读它。
- 失败运行额外写 `diagnostics/<runId>/`：失败步骤、期望与实际断言、前后帧引用、环境指纹、`progressFields` 快照、最近事件、预算消耗、错误码与 detail。
- 诊断包只读消费：修复环节读取它生成 Candidate，不接触设备输入（§4.5、LY-08）。
- 导出：CLI 提供诊断包与 Trace 导出（LY-11）；GUI 只显示导出入口（§7.5）。
- 报告与诊断包不包含密钥；截图以哈希引用，导出时按用户选择是否包含原帧。

### 9.7 调度、运行锁与历史

- `schedules.json` 保存本地定时任务：`{ id, workflowRef, cron/at, missedPolicy, retryLimit, enabled, unattendedAllowed }`；只允许已发布且无人值守资格为真的 Workflow（PRD §11.2）。
- 绑定已发布 Workflow 的任务按 rerun 触发：goal、断言与预算来自 Workflow，执行体是确定性回放（`modelCalls=0`）；加载 `schedules.json` 与每次触发前都重新解析 `workflowRef`，解析失败显式报错，不降级 explore；恢复后的步骤继续受 dangerous/无人值守检查约束。
- 运行锁按窗口绑定键（`gameProfileRef.id + gameProfileRef.version + hwnd + processStartedAt`）建立文件锁，内容含 `runId`、`pid`、`startedAt`；进程存活检查用于清理陈旧锁。
- 调度与手动启动互斥：锁被占返回 `SCHED_LOCK_CONFLICT`，写调度历史，不排队重试（PRD §11.2、LY-13）。
- 错过任务按 `missedPolicy`：`skip` 记一条跳过；`run_once` 补跑一次；`fail` 返回 `SCHED_MISSED_POLICY_REJECTED` 并记历史。
- 含 `dangerous` 步骤的 Workflow 不得无人值守运行；调度器在入队前拒绝并记录（PRD §10.1、§11.2）。
- 历史：`schedule-history.jsonl` 只追加，含任务 id、触发时间、runId、结果、错误码；供右栏“今日活动”读取（§7.7）。

### 9.8 保留、清理与导出

| 对象 | 保留策略 | 依据 |
|---|---|---|
| Trace | 每个游戏档案保留最近 20 次完整 Trace；用户固定或被未决 Candidate/Canary/诊断/待确认副作用引用的不受清理影响 | PRD §7.1、§9.9A |
| 帧 blob | 被保留 Trace、Candidate 证据、已发布 Workflow 模板引用；无引用超过 24h 后清理（估算） | 内容寻址、磁盘可控 |
| Candidate | 未发布候选保留最近 100 个/资产；拒绝历史保留 90 天（估算，供进化相似度拦截） | §5.10 |
| 运行报告 | 保留最近 200 次/游戏档案；更早的只保留汇总计数 | 本地磁盘与审计平衡 |
| 日志 | 14 天（估算） | NFR-06 运维需要 |
| checkpoint | 每个 run 最近 3 份 + 最新；失败 run 保留最后一份 | §9.3 |
| 诊断包 | 随运行报告保留；用户可单独删除 | 修复证据 |

- 清理采用标记-清扫：先扫描所有引用（Trace、Candidate、报告、Workflow 模板、固定项），再删除无引用 blob；清理过程写日志，不删除正在被运行引用的对象。
- 导出：单文件包（zip + `CHECKS.json`）包含资产、版本元数据与校验和，不含密钥、日志、配置中的端点凭据；导入按 §5.8 校验。
- 备份：用户可直接复制数据根；`secrets.bin` 与 DPAPI 绑定当前 Windows 用户，跨机不可解密，备份说明需注明。

### 9.9 可观测性指标

- 本地 `metrics.jsonl`（默认开启、不上传）：运行结果计数、模型调用数与 token、步骤耗时、探测结果与缓存命中、编译拒绝码、Candidate 发布/拒绝数。
- PRD §12.1 的指标从 `RunReport` 与 `PilotReport` 计算，不从日志猜测；口径见 §8.5。
- 不采集遥测、不上传使用数据；用户可关闭 `metrics.jsonl`，不影响功能（PRD §10.3）。
- 诊断所需的最小信息：`runId` 串联日志、Trace、报告与诊断包；任何一条日志都能定位到运行与步骤。

### 9.9A v1.1 存储闭合规则

- 当前版本指针使用每资产独立提交记录或事务日志，索引只作缓存；定义崩溃恢复提交点、孤儿版本处理与对账规则。验收覆盖删除/损坏索引、发布各阶段杀进程后恢复当前版本。
- 保留清理采用引用根保护：未决 Candidate、活跃/排队 Canary、未修复诊断、待确认副作用引用的 Trace、帧、诊断与 checkpoint 不得自动清理；终态后释放。用户强制删除须列出受影响对象并写 tombstone。
- 每类对象定义计数范围、排序键、终态、触发时机与上限；RunReport 以 GameProfileRef 归类。checkpoint、日志、metrics、调度历史、探测缓存与崩溃日志统一保留口径。
- GC 只以 Trace、Workflow、Candidate、RunReport 的已提交引用及 `retention.referencePins`、pendingSideEffect 证据为 rootset 标记；不得仅因扫描到无引用文件就删除。mark 与 delete 之间使用本地单调时钟计量的 grace，sweep 时逐候选重读当前版本指针与 rootset 二次校验，现已可达即跳过。共享帧只删引用不删 blob。
- 已发送但未收到设备宿主完成信号的资产写入请求持有临时 GC 根；直到宿主生命周期终结且引用已提交或明确放弃，才释放临时根。
- writer 通过 `write_guard()` 持有共享建议锁完成 put/ingest/ref 提交；GC sweep 必须取得独占锁，任一共享锁存在时不得清扫。锁机制与 rootset/grace/sweep 二次校验同时保留，任一单点失效不删除 checkpoint 引用帧。
- sessions、audit、feedback、strength-events 定义存储布局、schema、索引与保留期；Trace、Candidate、RunReport 保存 sessionId 等关联键并支持重开恢复。
- 日志 schema 统一字段名与必填性；metrics 配置字段、默认值、轮转与关闭验收明确。
- G0–G4 证据固定根目录、命名、哈希索引与保留期；区分入仓证据、本地私有证据与 CI artifact，发布包只引用同一构建证据。

### 9.10 验收映射

| 需求 | 落点 | 验收 |
|---|---|---|
| NFR-04 原子写入 | §9.3 提交协议、索引重建 | 崩溃注入：旧版本可读、无半成品可见 |
| NFR-05 版本与迁移 | §9.2、§3.15 | 版本指针、迁移与拒绝用例 |
| NFR-06 日志字段与脱敏 | §9.5 | 字段断言 + 密钥扫描 |
| LY-03 录制 Trace | `traces/` 只追加、帧引用 | 录制→落盘→离线查看 |
| LY-10 版本与回滚 | `versions.json`、不可变目录 | 发布/回滚/归档用例 |
| LY-11 CLI | 报告与诊断导出 | CLI 集成用例 |
| LY-16 密钥保护 | `secrets.bin`、脱敏、IPC 边界 | 扫描配置/日志/Trace/报告/IPC |
| PRD §7.1 保留 | 最近 20 次 + 固定项 + 引用保护项 | 跨 20/100 边界的保留与清理测试 |
| PRD §11.2 调度 | 锁、错过策略、无人值守限制 | F-42 与调度用例 |

### 9.11 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 索引采用 JSON 文件还是嵌入式数据库 | 启动扫描成本与并发写 | JSON + 启动重建（不新增依赖）；资产规模超过 1 万条再评估 | MausBot，G2 |
| 2 | 日志保留 14 天、单日 50 MB | 磁盘与排障 | 采用；G4 按真实使用校准 | MausBot + 测试发布工程师 |
| 3 | 拒绝历史保留 90 天 | 进化相似度拦截的有效期 | 采用；可配置 | 技能编译器 + MausBot |
| 4 | 帧 GC 的 24h 宽限期 | 与正在进行的编译/审查竞态 | 采用；清理前检查运行与 Candidate 引用 | MausBot，G2 |
| 5 | `secrets.bin` 跨机迁移 | 用户换机与备份 | 不支持解密迁移；换机重新录入；文档写明 | 产品 |
| 6 | 运行报告保留 200 次 | 审计与磁盘 | 采用；可按游戏档案配置 | 产品 |

## 10. 交付计划、里程碑与风险

### 10.1 阶段与门

阶段只表示开发顺序与依赖，不改变 PRD §3.1 的首版范围；触发停止条件时缩范围或停，不加功能（PRD §0、§12.2）。

| 门 | 目标 | 进入条件 | 退出条件（硬性） | 主要交付 | 负责人 |
|---|---|---|---|---|---|
| G0 选型验证 | 证明设备层与参考任务可行 | PRD v3.0 与 TRD 冻结 §2–§3 | §6.9 的 G0-0 至 G0-9 全部有证据；参考任务可被截图与输入断言证明；≥2 种后台输入方式或明确前台决定；Maa 完整版本锚定；`AnchoredTouch` 验证或退化；Electron 加载 Maa；崩溃捕获；LGPL 草案；探测副作用 0 | G0 证据索引、版本锚定表、参考游戏档案 v0 | 设备工程师 + MausBot |
| G1 运行时 | 无模型、无真机可测的确定性运行时 | G0 通过；`contracts` 与 Mock/Fake 就绪 | `npm test` 全绿（Windows + Ubuntu）；故障矩阵 F-01–F-43；七步状态机、取消三边界、checkpoint、无进展、预算、原子写、密钥保护用例通过 | `core/loop`、`core/runtime`、`core/store`、`device/mock`、`model/fake`、测试基线 | Agent工程师 + 测试发布工程师 |
| G2 编译闭环 | Trace → Candidate 可复现、可迁移 | G1 通过；Golden Trace 就绪 | `npm run accept:compile` 全绿；同一 Trace 两次编译等价；旧包 `progressFields` 不合格只生成只读迁移卡；篡改检测有效 | `core/compiler`、Candidate 审查、迁移流程 | 技能编译器工程师 |
| G3 模型闭环 | 探索与修复只产出 Candidate | G2 通过；假模型脚本与诊断夹具就绪 | `npm run accept:repair` 全绿；修复零设备输入、零已发布资产修改；Skill 三类门控注入 100% 正确；Canary 证据隔离；单一活跃候选 | `core/repair`、`core/evolve`、Skill 注册表与相关性、诊断包 | Agent工程师 + 技能编译器工程师 |
| G4 试点发布 | 可安装、可复跑、合规可发布 | G1–G3 全绿；安装包与合规产物生成 | `npm run accept:pilot` 全绿；PRD §12.1 指标达标；干净 Windows 10/11 安装/启动/卸载；LGPL 记录与实际制品一致；替换/重新链接验证通过；无高危缺陷 | Electron GUI、打包、SBOM、合规记录、pilot 报告 | 测试发布工程师 + UI设计师 + MausBot |

### 10.2 工作分解

| 工作包 | 内容 | 负责人 | 主要章节 | 完成门 |
|---|---|---|---|---|
| 契约与骨架 | `contracts/*`、`package.json`、`tsconfig`、Biome、导入边界、CI 骨架 | MausBot | §2、§3 | G1 前 |
| 运行时 | 七步状态机、护栏、断言引擎、账本、checkpoint、预算、无进展 | Agent工程师 | §4 | G1 |
| 存储与调度 | 资产库、版本指针、原子写、日志、报告、锁与定时 | MausBot | §9 | G1（调度 G2） |
| 设备层 | `DevicePort`、Maa 适配、探测链、窗口状态、Mock | 设备工程师 | §6 | G0/G1 |
| 编译与 Skill | Workflow IR、Trace 编译、Candidate、注册表、相关性、进化 | 技能编译器工程师 | §5 | G2/G3 |
| 修复 | 诊断包 → 修复 Candidate、门控 | Agent工程师 | §4.5、§5.7 | G3 |
| GUI | Electron 壳、IPC、对话流、三种卡片、右栏、状态管理 | UI设计师 | §7 | G4 |
| 测试与发布 | 测试分层、故障矩阵、Golden Trace、验收脚本、CI、打包、合规 | 测试发布工程师 | §8 | G1–G4 |
| 集成与合稿 | 跨模块联调、TRD 维护、待决收敛 | MausBot | 全部 | 持续 |

### 10.3 关键路径与依赖顺序

```text
TRD 冻结 §2–§3
  → G0 设备选型（Maa 形态、探测链、窗口状态、参考任务）
  → contracts + MockDevice/FakeModel + 运行时骨架
  → G1 运行时（状态机、护栏、断言、存储、预算）
  → G2 编译（Trace → Workflow → Candidate、迁移）
  → G3 修复与进化（诊断、门控、Canary）
  → G4 GUI + 打包 + 合规 + pilot
```

并行边界：

- G0 期间 UI设计师可完成 §7 的交互与技术设计、静态原型；不写生产代码，不阻塞设备验证。
- G1 期间测试发布工程师搭 CI、故障矩阵与验收脚本骨架；不等待功能齐全。
- G2 与 G3 的公共部分（Candidate schema、审查卡、证据引用）由 §3 先冻结，避免两边各写一套。

关键依赖：

- `contracts` 不冻结，运行时、编译、GUI 都会返工；§3 是 G1 的前置。
- `DevicePort` 不冻结，运行时无法用 Mock 测试；G0 的接口评审必须先于 G1。
- `Candidate` 与 `RunReport` 不冻结，GUI 卡片与验收脚本无法定稿。

### 10.4 阶段交付物

| 门 | 交付物 | 存放 |
|---|---|---|
| G0 | 证据索引、版本锚定表、参考游戏档案 v0、探测日志、LGPL 草案 | `artifacts/g0/`、`assets/profiles/` |
| G1 | 可运行运行时、Mock/Fake、测试报告、CI 绿 | `src/`、`artifacts/accept/G1/` |
| G2 | 编译器、Golden Trace 清单、迁移夹具、验收报告 | `src/core/compiler/`、`test/golden/`、`artifacts/accept/G2/` |
| G3 | 修复与进化、门控审计、Canary 隔离证据、验收报告 | `src/core/repair/`、`src/core/evolve/`、`artifacts/accept/G3/` |
| G4 | 安装包、SBOM、`THIRD_PARTY_NOTICES`、`LGPL-COMPLIANCE.json`、pilot 报告、用户文档 | `dist/`、`compliance/`、`artifacts/pilot/` |

### 10.5 风险登记

| # | 风险 | 触发信号 | 影响 | 对策 | 负责人 |
|---|---|---|---|---|---|
| R1 | 参考游戏拒绝所有后台输入方式 | G0 探测全部 `no_accepted_mode` | 首版可用性不成立 | 换参考游戏或任务；前台方式需用户同意并明确提示；不得伪装后台可用 | 设备工程师 + 产品 |
| R2 | MaaFramework 版本漂移或 API 变更 | 升级后探测/截图/输入失败 | 缓存失效、运行时不可用 | 完整版本锚定；升级过契约测试与 golden trace；缓存随版本失效（§6.6） | 设备工程师 |
| R3 | LGPL 合规记录与实际制品不一致 | 发布检查字段缺失或哈希不符 | 不能发布 | 合规记录由打包检查生成；替换验证在干净环境执行；缺失即失败（§8.8） | 测试发布工程师 + 法务 |
| R4 | 界面变化导致 Workflow 快速失效 | 复跑断言失败率上升 | 维护成本高、体验差 | 锚点与断言分级；stale 标记；修复闭环只出 Candidate；参考任务选稳定界面 | 技能编译器工程师 |
| R5 | 模型成本或上下文超限 | 探索预算频繁耗尽、单步超限 | 探索不可用或成本高 | 分层决策包与预算；压缩确定性优先；预算四类上限；失败保留 Trace（§4.7、§4.9） | Agent工程师 |
| R6 | 无进展误判或死循环 | 动画/时钟变化掩盖卡死，或正常等待被判无进展 | 误停或空转 | 只看 `progressFields`；等待与 `interrupted` 不计；阈值 3–20 可配（§4.5） | Agent工程师 |
| R7 | 待确认副作用处理错误 | 已发不可逆输入后继续执行 | 账号或资产损失 | 账本 `pendingSideEffect`；确认前阻断；危险步骤逐项授权（§4.3、LY-15） | Agent工程师 + 产品 |
| R8 | 范围蔓延（后置项提前） | 出现 Android、社区、可视化编辑器需求 | 首版延期 | 以 PRD §3.1 为界；后置项只保证接口不封死，不实现 | 产品（MausBot） |
| R9 | GUI 与 CLI 业务逻辑分叉 | 同一操作两端结果不一致 | 维护成本与缺陷 | 单一 `app/*`；GUI 只经 IPC 调用；CLI 进程内复用（§2.5） | MausBot + UI设计师 |
| R10 | 存储损坏或迁移失败 | 启动索引重建失败、旧资产打不开 | 数据丢失 | 文件为真相、索引可重建；原子写；迁移前备份；失败只读不覆盖（§9.3） | MausBot |
| R11 | 模型供应商锁定 | 业务代码出现厂商名/模型名 | 换模型需改代码 | `ModelPort` 隔离；OpenAI 兼容；业务层零厂商名（§4.8） | Agent工程师 |
| R12 | 测试只覆盖假设备，真实窗口未验 | G4 pilot 失败 | 发布受阻 | G0 与 G4 必须真实窗口证据；自动化测试不能替代（PRD 附录 B） | 测试发布工程师 |

### 10.6 跨章阻塞决策汇总

以下决策会阻塞对应阶段，必须先拍板；其余待决见各章末表。

| # | 决策 | 阻塞 | 建议 | 拍板人 |
|---|---|---|---|---|
| D1 | utilityProcess 设备宿主 IPC 与恢复 | G0 结束、G1 设备适配 | GUI 固定 utilityProcess，CLI 等价子进程；G0 验证崩溃恢复 | MausBot + 设备工程师 |
| D2 | `SendMessageWithWindowPos` 与锁定绑定层的实际映射 | G0 探测链 | G0 版本锚定表登记；无等价项则退化为 1→3→4 | 设备工程师 |
| D3 | 只读窗口状态查询适配器 | G0 副作用判据 | 仅只读 Win32 查询，登记为 §14 例外 | MausBot |
| D4 | `GameProfile.probeTargets` 与参考游戏档案 | G0 探测、G1 测试 | 按 §3.5 落地；缺失走 `unverified` | MausBot + 产品 |
| D5 | 控制步骤断言可为空的解释 | G1 契约冻结 | 按 §5.1 矩阵；PRD 下次修订同步 | 产品 |
| D6 | `backoff` 默认值与 `progressFields` 上限 | G1 契约冻结 | 500/×2/8000；`progressFields` ≤8（估算） | 技能编译器 + Agent |
| D7 | Node 精确版本与 CI 矩阵 | G1 CI | 单一主版本，Windows + Ubuntu；以 `pi-ai` 与 `npm ci` 为准 | MausBot |
| D8 | 规范化精度（坐标/时长/阈值） | G2 编译等价 | 4 位 / 100ms / 2 位；Golden Trace 校准 | 技能编译器 + MausBot |
| D9 | 索引 JSON vs 嵌入式数据库 | G2 资产规模 | JSON + 启动重建；超 1 万条再评估 | MausBot |
| D10 | Skill 正文上限与 `taskGoalType` 枚举 | G3 相关性 | 16 KB；枚举 G0 后定 | 产品 + MausBot |
| D11 | GUI E2E 框架 | G4 测试 | 首版不引入；新依赖须先修订 PRD | UI设计师 + 测试发布 |
| D12 | 安装包签名与最终许可证 | G4 发布 | 首版不签名；Apache-2.0 待法务确认 | 产品 + 法务 |
| D13 | 会话历史层的预算与摘要触发 | G5 契约、LY-24 验收 | 历史 10%、轨迹 10%（合计仍为原 20%）；超 3 轮先摘要；70% 预压缩、85% 强制。PRD v3.0 §9.5 已登记第七层，本条关闭 | 产品（MausBot） |

### 10.6A v1.1 唯一门禁与决策登记

- G0–G4 建立唯一门禁表并给每项编号；§8.9、§10.1、§10.7 只引用编号，不再各自增减条件。G0 未通过时可并行的工作与禁止开始的工作分别列明。
- 决策登记使用唯一 ID，记录阻塞门、截止点、负责人、默认值生效规则与状态；各章只引用 ID。已采用默认值标为已决，不在多章重复列待决。
- 参考游戏与参考任务在 G0 选定前保持未定；TRD 不得把候选写成已选定。TRD 冻结、录制输入采集、托盘关闭、许可证 denylist、runner 可行性等阻塞项统一进入登记表。
- CLI 命令表覆盖生成、验证、运行、导入导出与调度，定义参数、JSON 输出与退出码；G2/G3 审查入口明确为 CLI 或最小 GUI，不留含混交付门。

### 10.7 验收映射

| 门 | 自动证据 | 人工证据 |
|---|---|---|
| G0 | G0 证据索引与哈希校验脚本 | §6.9 逐条评审；真实窗口记录 |
| G1 | `npm test`、lint、typecheck、故障矩阵报告 | 抽查契约覆盖与无真实依赖 |
| G2 | `accept:compile` 报告、等价哈希、迁移夹具 | 抽查审查卡语义 |
| G3 | `accept:repair` 报告、门控审计、Canary 隔离 | 抽查诊断包与候选结构 |
| G4 | `accept:pilot`、`package`、`compliance`、`check:gui-package` | 干净安装、中文与可访问性走查、法务复核 |

### 10.8 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 各门的日历排期与人力投入 | 交付节奏 | 不写死日期；按 §10.1 依赖顺序推进，G0 通过后再排后续 | 产品（MausBot） |
| 2 | G0 参考游戏与参考任务的最终选择 | 全部真实证据与 pilot | 由 G0 按 PRD §2.2 标准选定并记录理由 | 产品 + 设备工程师 |
| 3 | 是否在 G2 前引入 CI 夜间真实窗口任务 | 回归速度与机器占用 | 首版不引入；真实窗口只在 G0/G4 人工执行 | 测试发布工程师 |
| 4 | TRD 冻结后 PRD 变更的受理流程 | 范围与契约稳定 | 变更必须同时给出受影响 LY/NFR 与验收调整，否则不受理 | 产品 |

---

## 附录 A：实现状态对照（2026-12-11）

本附录只记录实现状态，不改变 §8 的设计要求；正文与版本号仍为 v1.10。

| 设计位置 | 设计要求 | 当前实现 |
|---|---|---|
| §8.8 `compliance/native-components.json` | 原生组件清单（版本、来源、许可证、哈希、获取方式） | 没有该文件；实际由 `compliance/maa-files.json`（20 个文件清单）与 `compliance/SBOM.json`（CycloneDX，32 components）落地 |
| §8.5 `contracts/reports.ts` | `AcceptanceReport` / `PilotReport` schema | 已实现 `src/contracts/reports.ts`；`compile` / `repair` / `pilot` 写盘前自校验，`npm run check:reports` 纳入 `verify` |
| §8.5 `artifacts/accept/<gate>/report.json` | 报告由 CI 与发布门读取 | 未入库：`artifacts/` 在 `.gitignore`，是本地/CI 产物（`g2/report.json`、`g3/report.json`、`g4/pilot-report.json`） |
| §8.7 `npm run release:check` / `npm run compliance:check` | 单一发布检查命令 | 两个脚本不存在；发布由 `npm run package`（`check:ocr` → `build:gui` → `npm run check:replace` → `compliance` → NSIS → 产物检查）与 `npm run compliance` 组合 |
| §8.7 `npm run build`（electron-vite） | Electron 构建走 electron-vite | 已实现（#56）：`electron.vite.config.ts` 构建 main（`dist/src/main/main.js`）、preload（`dist/preload/main/preload.cjs`）与 renderer（`dist/renderer/app.js`）；`tsc -p tsconfig.build.json` 仅保留 CLI 与 Node 侧模块，旧 `scripts/build/prepare-gui.mjs` 已删除 |
| §7.12 #5 右栏定时任务只读 | 首版 GUI 不提供调度写操作 | 已超出该默认值：右栏「管理」提供创建/取消（`schedule:create/cancel`），含 `dangerous` 的 Workflow 拒绝创建 |
| §5.9 / LY-09 运行期 Skill 加载 | 组合根按相关性选择已发布 Skill，只加载选中正文，审计可复算 | 已实现 `src/core/skill/runtime.ts`：explore 与 rerun 两条组合根注入 `LoopRunOptions.skill`；`<dataRoot>/skill-selection.jsonl` 每次运行追加一行 |
| PRD §14 G4 组件/状态（shadcn、zustand） | shadcn/ui（Radix + Tailwind）、zustand | Radix 基础件（Dialog/DropdownMenu/Tooltip 等）与 zustand 已接入（#59 / #60），见 `docs/ui/GUI-IMPLEMENTATION.md` §5；electron-vite 已接入（#56） |

