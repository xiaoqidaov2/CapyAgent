# Changelog

本文件按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 手写，版本遵循 [SemVer](https://semver.org/lang/zh-CN/)。产品名统一为 CapyAgent；0.1.x 历史条目中的旧仓库地址与命名只作历史记录。

## [0.2.0] - 未发布候选

0.2.0 仍处于候选阶段：Windows 10/11 真机矩阵（T29）与签名发布（T30）完成前不发布。已合入的主干改动与尚待核验的范围见 [`docs/RELEASE-0.2.md`](docs/RELEASE-0.2.md) 与 [`docs/HARNESS.md`](docs/HARNESS.md)。

### Added

- 执行契约与 IPC 基线：`ExecutionRef`/`Receipt`/`Scope` 契约、精确通道清单、preload 白名单、双向 Zod 与逐通道正反例。
- 品牌与界面：CapyAgent 图标与六种空态、无原生菜单栏、模型发现/选择与上下文来源显示、三步首启向导。
- 配置与凭据：单一配置入口与凭据引用；系统凭据库、撤销与迁移说明（`docs/MIGRATION-0.2.md`）；旧 `.secrets/model-key` 只作人工确认的迁移输入。
- 权限与安全：`observe` / `ask`（默认）/ `rules` 三档权限、精确规则与撤销；计划模式只读；逐项确认不会因批准计划而跳过。
- 运行与恢复：运行生命周期与控制回执、调度持久化、日志只读通道与 `logs/runtime.jsonl`、逐次模型用量账本、上下文估算/压缩与分级、跨运行资源租约与桌面协调。
- Work 与输入：统一执行面（终端/文件/应用/窗口）、目标语义解析与歧义停止、录制/回放与被动钩子、Work 会话历史与 `work --resume`。
- 学习与扩展：Skill 运行时选择与审计、双类候选（Skill/Workflow）审查与验证后发布；事实记忆、子代理、MCP/插件治理按 [`docs/HARNESS.md`](docs/HARNESS.md) 的生产消费者状态逐行登记，未接入生产路径前标“未交付”。
- 发布工程：`src/app/resources.ts` 统一资源解析（GUI 与安装版 CLI 共用）、安装版分项冒烟、`scripts/check/release-020.mjs` 候选/提升校验与测试、`scripts/accept/windows-020.ps1`、`scripts/accept/benchmark-020.mjs`、`promote.yml` 提升工作流与 CI 的 0.2 检查门。
- 文档：重写 `README.md`、`CONTRIBUTING.md` 与 `docs/{CONVENTIONS,HARNESS,GUI-RUNTIME,SETTINGS,LOGS,CHECKPOINT-RESUME,RECORDING,SKILL}.md`，新增 `docs/RELEASE-0.2.md` 与本文件；单语言决策记入 `docs/CONVENTIONS.md` ADR-002，附 `git ls-files` 分类清单。

### Changed

- 产品名、包名、IPC 前缀、环境变量、帧协议与数据目录统一为 CapyAgent / `capyagent` / `CAPYAGENT_*` / `capyagent-frame://` / `CapyAgent`；旧仓库地址由 GitHub 重定向，旧安装与凭据按迁移说明处理。
- 模型发现读取端点的 `GET /models` 并按回报能力排序，不再用内置模板冒充服务端能力；切换地址或 Key 时淘汰旧响应。
- 安装包固定为 `CapyAgent-0.2.0-setup.exe`，发布拆为“候选（构建 + 签名 + 验证）”与“提升（只验证并发布）”两段，签后不再改包。
- 打包资源从 `process.resourcesPath` 解析，与启动 cwd 无关；缺失打包资源显式报错，不回退开发树。

### Fixed

- 修复历史版本中首启向导用本地定时器替代连通性校验、模型发现请求携带 Key、`App.tsx` 残留旧选择器与 `.secrets/model-key` 直写等问题（对应 0.2.0 基线五个用户报告）。
- 运行中止/设备取消后的迟到拒绝不再成为未处理拒绝导致主进程退出；授权拒绝、超时、撤销与未知效果不自动重试。
- 恢复运行先重新观察并校验账本/Trace 连续性；待确认副作用返回 `RUN_RESUME_BLOCKED`，不重发旧输入。

### Security

- 日志、Trace、错误与导出证据不包含密钥、完整命令/路径、提示词或原始异常堆栈；凭据只由主进程凭据入口读取。
- 高风险动作（组合 shell、解释器脚本、提权、破坏性写、剪贴板外发、未知插件、前台输入）不可被无人值守或精确规则放行。
- 发布签名只在受保护签名环境执行，PR job 不接触证书/私钥；失败候选隔离并撤销资格，不改写已发布历史。

## [0.1.2] - 2026-12-12

- 发布前收尾：确定性 Workflow 复跑、候选发布前 ≥3 次自动验证、调度绑定 Workflow 恢复、checkpoint 恢复（explore/work）、电子构建与 SBOM 清单。
- 已知缺口：不含子任务、跨会话记忆、MCP/插件；安装包未签名，仅覆盖 Windows 11 + 单端点真机走查。

## [0.1.1] - 2026-12-11

- Work 模式、同会话多轮历史、文件/命令工具与工具结果尾部保留 + artifact 回读。
- 录制/编译/回放与危险动作授权；阶段摘要与成本可观测。

## [0.1.0] - 2026-12-10

- 首个可运行版本：Loop、护栏、断言、Trace、Candidate、Workflow 回放与 Windows 设备适配。
