# Harness 能力与生产路径

这份文件回答一个问题：**某项能力从哪个入口进入、谁授权、谁执行、结果给谁用、失败停在哪里、由哪条测试与哪个安装场景证明。** 没有生产使用者的能力只能写“未交付”，不能以“模块可 import”或“定义过工具”算作交付。

读取方式：一行一条能力，列为 `能力 → 调用入口 → 授权 → 实际执行者 → 消费者 → 失败终态 → 测试 → 安装场景 → 证据`。测试路径必须存在；安装场景 `Wnn` 的实测证据归 T29，安装前只在 `E/T` 外置目录产生，不把计划写成已通过。

| 能力 | 调用入口 | 授权 | 实际执行者 | 消费者 | 失败终态 | 测试 | 安装场景 | 证据 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 窗口探索运行（意图→模型→动作→验证） | `capyagent run`；GUI `capyagent:goal:submit` | 三档权限；危险动作逐项确认；前台输入须显式允许 | `runComposition` → `runLoop` → `WindowsDevice`/`WindowsHost` | 下一轮模型工具结果、运行卡、Trace/Report | `Failed`/`Cancelled` + 错误码（`DEVICE_WINDOW_NOT_FOUND`/`DEVICE_RECOGNITION_MODEL_MISSING` 等） | `test/cli/composition.test.ts` | W02/W04 | `docs/RELEASE-0.2.md` |
| 无窗口 Work 运行（文件/命令/会话） | `capyagent work`；GUI `goal:submit`（mode=`work`） | 默认逐项确认；拒绝后不重试；`--unattended` 拒绝危险动作 | `runWorkComposition` → `WindowsHost` | 模型工具结果、同会话历史、Trace | `Failed`/`Cancelled` + `AUTHORIZATION_REQUIRED` 等 | `test/integration/work-session.test.ts` | W04/W07 | `docs/RELEASE-0.2.md` |
| 人工录制（被动钩子）与编译 | `capyagent record`；`capyagent compile` | 人工操作，不调用模型；只记目标窗口前台事件 | `resources/input-hook/hook.ps1` → `InputRecorder` → `compile` | `trace.jsonl`、`trace.json`、Workflow 候选 | `ENVIRONMENT_UNSUPPORTED`/`TRACE_INSUFFICIENT`/`DEVICE_CAPTURE_FAILED` | `test/device/input-recorder.test.ts` | W06 | `docs/RECORDING.md` |
| 确定性回放与复跑 | `capyagent run --mode replay`；`runWorkflowReplayComposition`；GUI `rerun` | 复跑不含模型调用；危险步骤仍逐项授权 | `runWorkflowReplay` → `WindowsDevice` | 运行卡、Trace（`modelCalls=0`） | `TRACE_INSUFFICIENT`/`WORKFLOW_CHECKPOINT_MISMATCH` | `test/workflow/no-model-calls.test.ts` | W10 | `docs/RELEASE-0.2.md` |
| Checkpoint 恢复 | `capyagent run --resume`；`capyagent work --resume`；GUI `capyagent:run:resume` | 先重新观察；待确认副作用阻断；不重发旧输入 | `src/core/trace/resume.ts` 恢复门 → 新循环 | 新分段 Trace、会话与运行卡 | `RUN_RESUME_BLOCKED`/`STORE_CHECKSUM_MISMATCH`/`WORKFLOW_CHECKPOINT_MISMATCH` | `test/integration/checkpoint-resume.test.ts` | W09 | `docs/CHECKPOINT-RESUME.md` |
| 模型目录发现与真实选模 | GUI `capyagent:model:discover`；`createModelRuntime()` | Key 只在主进程读取；切换地址/Key 不复用旧响应 | `src/model/runtime.ts`、`src/model/port.ts` | 向导、设置页、运行循环 | `MODEL_REQUEST_FAILED`/`CONTRACT_PARAM_INVALID` | `test/model/runtime.test.ts` | W03 | `docs/GUI-RUNTIME.md` |
| 三档权限与授权回执 | GUI `capyagent:auth:respond`；`PolicyAuthorizationGate` | `observe`/`ask`（默认）/`rules`；拒绝、超时、撤销不重试 | `src/app/authorization.ts`、`src/core/loop/host-guard.ts` | 运行卡、设备/宿主动作执行器 | `AUTHORIZATION_REQUIRED`；拒绝/超时终态不派发 | `test/loop/authorization-denial.test.ts` | W07 | `docs/SETTINGS.md` |
| 设置与资产只读通道 | GUI `capyagent:settings:get/set`、`capyagent:asset:list/get/versions` | `who` 由服务端固定；Demo 拒绝写；请求不含路径/密钥 | `SettingsStore`、`AssetStore`、路由层 | 设置页、资产 Sheet、CLI `settings` | `CONTRACT_PARAM_INVALID`/`STORE_VERSION_NOT_FOUND` | `test/main/asset-settings-service.test.ts` | W03 | `docs/SETTINGS.md` |
| 日志只读通道 | GUI `capyagent:logs:list/read` | 仅登记路径、只读、文件上限与路径围栏 | `src/core/logs/log-reader.ts` | 日志 Sheet | `LOG_PATH_DENIED`/`LOG_FILE_TOO_LARGE`/`LOG_FILE_NOT_FOUND` | `test/main/logs-service.test.ts` | W09 | `docs/LOGS.md` |
| 定时任务与重启恢复 | GUI `capyagent:schedule:list/create/cancel`；`schedules.json` | 创建时校验无人值守违规；冲突不排队不重试 | `src/core/scheduler/scheduler.ts`、`RealGuiService` | 日程列表、运行卡、调度历史 | `RUN_ALREADY_ACTIVE`/`AUTHORIZATION_REQUIRED` | `test/main/schedule-service.test.ts` | W09 | `docs/GUI-RUNTIME.md` |
| 运行配置与首启向导 | GUI `capyagent:runtime-config:get/save`；向导、设置面板 | 保存前 Zod + 档案校验；密钥不出主进程；Demo 拒绝保存 | `RealGuiService` 配置解析与原子写 | 向导、设置面板、下一次运行 | `CONTRACT_PARAM_INVALID`（`detail` 指字段） | `test/main/runtime-config.test.ts` | W03 | `docs/GUI-RUNTIME.md` |
| 双类候选审查与发布门 | `capyagent review`/`publish`；GUI `capyagent:candidate:*` | 人工审查 + 验证执行器 ≥3 次 rerun；阻塞项未清不发布 | `CandidateStore`、`PublishGate`、`candidate-validation` | 资产库、候选卡、已发布 Workflow/Skill | 发布阻塞项（`validation_failed` 等）保持候选 | `test/app/candidate-validation.test.ts` | W10 | `docs/SKILL.md` |
| Skill 运行时注入与选择审计 | 组合根 `selectSkillForRun`；`skill-selection.jsonl` | 只读已发布当前版本；未选中正文不读取；模型不能授权 | `src/core/skill/runtime.ts`、`relevance.ts` | `DecisionPackage.skill` 与下一次模型输入 | 无匹配时为空 Skill 层并记审计，不影响循环 | `test/skill/runtime.test.ts` | W10 | `docs/SKILL.md` |
| 资源解析与安装版冒烟 | `resolveResources`（GUI/安装版 CLI）；`CapyAgent.exe --smoke` | 只读 `resourcesPath`/显式 `devRoot`；缺失资源报错不回退 | `src/app/resources.ts`；安装检查 `scripts/check/gui-package.mjs` | 识别运行时、模板、被动钩子、worker 入口、安装证据 | `ENVIRONMENT_UNSUPPORTED/resource_missing`；冒烟任一分项失败 exit 1 | `test/integration/resources.test.ts` | W02 | `docs/RELEASE-0.2.md` |
| 候选与提升发布门 | `scripts/check/release-020.mjs`；`release.yml`/`promote.yml` | 受保护签名/提升环境；校验 SHA、矩阵、SBOM、签名与校验和 | `scripts/accept/windows-020.ps1`、`scripts/accept/install-walkthrough.ps1` | 发布候选目录与 GitHub Release | 错 SHA/缺报告/旧 SBOM/缺签名/关键 skip/缺清单/校验和不符 exit 1 | `scripts/check/release-020.test.mjs` | W01/W11/W12 | `docs/RELEASE-0.2.md` |
| 事实记忆（跨会话） | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 |
| 子代理与父子资源租约 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 |
| MCP 接入与插件策略 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 | 未交付 |

## 说明

- “未交付”行没有生产消费者：相关模块即使已在源码或测试中出现，也不代表安装版用户可以从意图走到可用结果；等其生产调用链、授权与失败终态接入后，再改为实际入口并补测试/安装场景。
- 测试路径是仓库相对路径，由 `node scripts/check/release-docs.mjs --version 0.2.0` 逐行检查存在性。
- 安装场景编号（W01–W12）与证据格式见 [`docs/RELEASE-0.2.md`](RELEASE-0.2.md)；T29 之前不把任何 Wnn 标为通过。
- 架构与分层约束见 [`docs/CONVENTIONS.md`](CONVENTIONS.md)；具体功能边界见 [`docs/GUI-RUNTIME.md`](GUI-RUNTIME.md)、[`docs/SETTINGS.md`](SETTINGS.md)、[`docs/LOGS.md`](LOGS.md)、[`docs/CHECKPOINT-RESUME.md`](CHECKPOINT-RESUME.md)、[`docs/RECORDING.md`](RECORDING.md)、[`docs/SKILL.md`](SKILL.md)。
