# Harness 能力基线

一份合格的 agent harness 需要什么、我们现在有什么、缺什么。

这份文件的用途：PRD/TRD 写的是**灵弈这个游戏 agent 的需求**，但没有写清它底下那层**通用 harness** 应该具备什么。缺了那一层，游戏能力再完整也无法自举——一个连程序都启动不了、文件都读不了的 agent，打开游戏还得靠人。

## 1. 能力矩阵

按「一个人要有手有脚」的顺序排列。`有` = 生产调用链可达，且结果对模型可用；`部分` = 执行器/资产层有实现，但生产链路缺一段或模型拿不到可用结果；`缺` = 没有实现。状态按 2026-12-11 的代码复核，不按“有测试”推断“有功能”。

### A. 感知（看见）

| 能力 | 状态 | 说明 |
|---|---|---|
| 截取目标窗口 | 有 | `screenshot`，Maa frame_pool |
| 读窗口状态 | 有 | `queryState`、`queryWindowState` |
| 枚举窗口 | 有 | `listWindows` |
| **读文件** | 有 | `readFile`，允许根内、字节上限 1 MB、`offset`/`limit` 行范围；完整结果落 artifact（允许根内时带 `readPath` 供模型回读），模型拿到头尾保留的摘要 |
| **列目录** | 有 | `listDir`，允许根内、最多 1000 条；完整列表落 artifact |
| **搜索文件内容** | 有 | `searchFiles`，`glob` + 逐行正则，跳过符号链接/二进制/大文件；结果落 artifact |
| **读剪贴板** | 有 | `clipboardRead` |

### B. 执行（动手）

| 能力 | 状态 | 说明 |
|---|---|---|
| 点击/按键（绑定窗口内） | 有 | `tap`/`key`，0–1 相对坐标，后台投递 |
| 拖拽（绑定窗口内） | 有 | `drag` |
| **键盘（系统级，任意窗口）** | 有 | `osKey`（SendKeys，前台，逐次授权） |
| **鼠标（系统级，屏幕绝对坐标）** | 有 | `osClick`（SendInput，前台，逐次授权） |
| **启动程序** | 部分 | `launchApp`，允许列表 + 不经 shell 的参数数组；window 组合根只放游戏可执行文件，CLI `work --allow-executable` 可显式加程序 |
| **执行 shell 命令** | 有 | `shell`，超时 120s、输出各 16 KB、拒绝模式清单；尾部摘要进上下文，全文落 artifact |
| **写文件 / 编辑文件** | 有 | `writeFile` 整文件覆盖；另有 `applyPatch` 精确补丁（未命中/多处匹配拒绝、原子写）、`deletePath`、`movePath`、`makeDir` |
| **写剪贴板** | 有 | `clipboardWrite`，上限 64 K 字符 |

### C. 控制流

| 能力 | 状态 | 说明 |
|---|---|---|
| 七步状态机 | 有 | `Idle→Probing→Observing→Deciding→Guarding→Acting→Verifying` |
| 预算（步/时/token/费用） | 有 | `BudgetMeter` |
| 网络重试 | 有 | 429/5xx/网络错误指数退避 + 抖动，尊重 `Retry-After`；401/403 与 abort 不重试（Issue #47） |
| 无进展检测 | 有 | 窗口 5 步、同动作 3 次 |
| 取消 / 中断 / 纠正 | 有 | `RunController` 三边界 |
| **子任务 / 子 agent** | 缺 | 无法把一段探索交给子流程 |

### D. 记忆与持久化

| 能力 | 状态 | 说明 |
|---|---|---|
| Trace 落盘 | 有 | JSONL 追加 + 内容寻址帧；v2 写入，v1 只读 |
| checkpoint / 恢复 | 有 | CLI explore 与 work 的 `--resume` 均已接生产链（work 校验 workspace 摘要）；GUI 重启重建入口已并入 #62 |
| 多轮会话历史 | 有 | work 同一 session 的历史层（最近 3 轮 + 早期摘要）进 `DecisionPackage.history` 与模型 messages；窗口模式传空层 |
| 上下文压缩 | 有 | 七层份额 + 确定性裁剪；轨迹超窗先由模型压成阶段小结（最多 2 份，失败/空摘要回退确定性裁剪）；历史层超预算先摘要后裁剪（Issue #47） |
| Skill 注册表 / 版本 | 有 | 资产、相关性选择、运行时注入（published 版本 + 审计）；进化/Canary/修复模块未接生产链，0.1 前已移除 |
| **跨运行长期记忆** | 缺 | 每次运行都从零开始 |

### E. 安全

| 能力 | 状态 | 说明 |
|---|---|---|
| 工具白名单 | 有 | `TOOL_NAMES` 覆盖 7 个游戏动作 + 14 个通用执行动作；work 只开 14 + `done` |
| 危险动作授权 | 有 | `AuthorizationGate`；`shell`/`writeFile`/`applyPatch`/`deletePath`/`movePath` 恒 `dangerous`，`launchApp`/`osClick`/`osKey` 逐次授权 |
| 坐标边界检查 | 有 | 0–1 校验 |
| **文件路径白名单** | 有 | 护栏词法预检 + 执行器 `realpath` 围栏 |
| **shell 命令约束** | 部分 | 超时、输出上限、拒绝模式清单有；清单是 14 条子串匹配，注释自述“兜底不是沙箱” |
| **进程启动约束** | 有 | 可执行文件允许列表、参数不经 shell |

### F. 可观测

| 能力 | 状态 | 说明 |
|---|---|---|
| 事件流（17 类） | 有 | `RunEventBroker` 合批、seq 连续、从 seq 重放 |
| 模型调用记录 | 部分 | 记 callId/purpose/usage（含 cache read/write）/cost/at，另记 cache 模式与状态、估算输入 token；仍无 prompt、response、finish reason，`modelTextRef` 未赋值 |
| 成本 / token 记账 | 有 | `BudgetMeter` 计入 cache read/write；请求 token 按 provider usage 逐模型校准，图像 token 查表（Issue #47） |
| 运行报告 | 有 | `RunReport` + 本地落盘 |
| Host 参数审计 | 缺 | Trace 的 `toRecordedAction` 只留 kind/sideEffect，命令与路径不入审计 |

### G. 装配

| 能力 | 状态 | 说明 |
|---|---|---|
| 模型发现与选择 | **有（本轮新写）** | `src/model/runtime.ts`，`GET {base}/models` |
| 模型调用（OpenAI 兼容） | **有（本轮新写）** | `src/model/port.ts` |
| 配置与凭据 | **有（本轮新写）** | `src/model/config.ts` |
| **组合根（把各层接成可运行程序）** | **有** | `src/app/bootstrap.ts` 与 `src/cli/composition.ts`；`test/app/bootstrap.test.ts`、`test/cli/composition.test.ts` |

## 2. 结论

按 2026-12-11 Phase A 收口后的代码重判，通用执行层的“有 API 但模型用不上”已大部分解决：

- 已补齐：`applyPatch`/删除/移动/`mkdir`/`searchFiles`、`readFile` 行范围、工具结果尾部保留 + artifact + 读取缓存、Skill 运行时注入与审计、CLI checkpoint 恢复、work 模式与多轮历史（#44）、阶段摘要与成本可观测（#47）。
- 仍然缺：子任务/跨运行长期记忆/MCP（#48）。
- 已并入 main：GUI 的 checkpoint 重建入口（#62）、electron-vite（#56）。
- 范围已更新：PRD v3.0 把 work 模式列入 G5；它已实现，不再是“范围外”。

游戏动作集没错，但它是第二层。第一层是「能用这台电脑」——启动程序、跑命令、读写文件、在任意窗口上按键。第一层现在能改真实文件、看得到失败尾部，剩下的断点是“跨轮记住上下文”和“脱离游戏窗口”。

## 3. 两层动作模型

### 第 1 层：通用电脑操作（手和脚）

本表是目标动作模型。当前 `TOOL_NAMES` 已有 14 个通用动作：`launchApp`/`shell`/`readFile`/`writeFile`/`applyPatch`/`deletePath`/`movePath`/`makeDir`/`searchFiles`/`listDir`/`osClick`/`osKey`/`clipboardRead`/`clipboardWrite`。

| 动作 | 参数 | 副作用等级 | 约束 |
|---|---|---|---|
| `launchApp` | 可执行文件、参数、工作目录 | `reversible` | 可执行文件必须在允许列表；不得 shell 注入 |
| `shell` | 命令、cwd、超时 | `dangerous` | 默认需要授权；超时上限；输出尾部保留；拒绝破坏性命令模式 |
| `readFile` | 路径、最大字节、`offset`/`limit` | `readOnly` | 路径必须在允许根下 |
| `writeFile` | 路径、内容 | `dangerous` | 路径必须在允许根下；需要授权 |
| `applyPatch` | 路径、`oldText`、`newText`、`replaceAll` | `dangerous` | 精确匹配；未找到/多处匹配报错；原子写 |
| `deletePath` | 路径 | `dangerous` | 不跟随链接、不删除目录树；逐次授权 |
| `movePath` | `from`、`to` | `dangerous` | 两端都在允许根内；逐次授权 |
| `makeDir` | 路径 | `reversible` | 只建父链 |
| `listDir` | 路径 | `readOnly` | 同上 |
| `searchFiles` | glob、内容正则、路径、上限 | `readOnly` | 跳过二进制/超大文件；结果条数上限 |
| `osClick` | 屏幕绝对坐标 | `reversible` | 坐标必须在某个显示器内 |
| `osKey` | 按键组合 | `reversible` | 需要前台或明确授权 |
| `clipboardRead` | — | `readOnly` | — |
| `clipboardWrite` | 文本 | `reversible` | 长度上限 |

### 第 2 层：游戏动作（已有，不变）

`tap` / `key` / `wait` / `queryState` / `screenshot` / `fetchEvidence` / `done`。

区别：第 2 层全部作用于**一个已绑定的窗口**，坐标 0–1 相对截图空间；第 1 层作用于**整台电脑**。

## 4. 安全模型

通用执行能力把攻击面从「一个游戏窗口」扩大到「整台机器」。三条硬规则：

1. **分层授权**：`shell`、`writeFile`、`applyPatch`、`deletePath`、`movePath` 恒为 `dangerous`，每次执行都要授权；`launchApp` 与 `osClick`/`osKey` 默认需要授权，只有在显式配置的无人值守策略下才放行。
2. **路径围栏**：所有文件动作只能落在配置的根目录内；`..` 与绝对路径越界一律拒绝。
3. **命令约束**：`shell` 有超时上限、输出上限、以及一个拒绝模式清单（删除根目录、改权限、关机、改注册表启动项等）。

这三条不是可选项。没有它们的 `shell` 等于把机器交给模型。

## 5. 实施顺序

1. 模型层（本轮已写）——让 agent 真的能被模型驱动。
2. 通用执行层：`launchApp`、`shell`、`readFile`、`writeFile`。**已完成**：14 个通用动作全部实现，护栏预检与执行器围栏接线，`test/device/host-actions.test.ts` 与 `test/loop/host-guard.test.ts` 覆盖。
3. 组合根：一个能真正跑起来的入口（模型 + 设备 + 循环 + 授权）。**已完成**：`src/app/bootstrap.ts`、`src/cli/composition.ts` 与 `test/app/bootstrap.test.ts`、`test/cli/composition.test.ts`。
4. 系统级输入：`osClick` / `osKey`。**执行器已实现**（前台授权回调）；组合根在 `foreground=true` 时向 `WindowsHost` 注入 `foregroundConsent`，缺省/false 仍拒绝前台输入。
5. 让结果对模型可用：**已完成** `readFile` 行范围、工具结果尾部保留 + artifact、`applyPatch`/删除/移动/`mkdir`、`searchFiles`（#46）。
6. checkpoint 生产恢复（#40，CLI explore 已完成）与 Skill 运行时注入（#41，已完成）；GUI 重建入口（#62/#67）与摘要压缩（#47/#71）已完成。
7. work 模式已接 CLI 与 GUI（#44/#64/#72）：无窗口状态机、历史层、文件/命令工具；electron-vite 已迁移（#56/#68）；之后再评估子任务、长期记忆、MCP（#48）。

## 6. 2026-12-11 复核记录

- 旧版把“执行器有测试”写成“有”，已按“生产调用链可达且结果对模型可用”重判；`writeFile`、checkpoint/恢复、上下文压缩、Skill、模型调用记录、工具白名单六行改动。
- 外部审计早期的两条判断已过时：`osClick`/`osKey` 的前台授权已在组合根按 `foreground=true` 注入；工具白名单已覆盖全部 21 个动作，不是“只覆盖游戏动作”。
- **Phase A/B 收口后重判（#40/#41/#43/#44/#46 已合并）**：文件编辑/搜索、工具结果尾部+artifact、Skill 运行时、CLI explore checkpoint、Radix/zustand、work 模式与历史已从“缺/部分”改为“有”；#47 摘要压缩、#56 electron-vite、#67 GUI checkpoint 重建入口、#72 GUI 工作入口随后已并入 main；仍余子任务/长期记忆/MCP（#48）。
- #44（work 模式）：`RunMode=work`、无窗口观察、`workspace.ready`、历史层进 `DecisionPackage`/messages、`TraceStep.hostAction/toolResult`、`lingyi work` CLI；三轮同会话集成测试在 `test/integration/work-session.test.ts`。GUI 工作入口已接（#72）。
- 已收口（#79）：artifact 在运行 `allowedRoots` 内时带绝对 `readPath`，模型可用 `readFile(readPath)` 回读完整结果；不在允许根内不带 `readPath`，仅人类可读。围栏与工具集未变（审计 #58 P2-1）。
- 历史章节的 PRD §x 引用保留；Phase A 前的“无 searchFiles/applyPatch/checkpoint 只写不读”等描述已由上文替换。
