# CapyAgent 0.2.0 候选发布说明与证据索引

状态：**0.2.0 候选，未发布**。0.3.0-preview.1 为预览版，发布说明见 GitHub prerelease 页；本文件仍是 0.2.0 的证据索引。本文件说明 0.2.0 的交付范围、证据索引、已知边界与放行条件；不替代 T29 真机验收和 T30 发布记录。适用 Windows 10/11 x64 桌面；其他平台仅做 CI 编译与跨平台测试，不支持桌面运行（见 [`README.md`](../README.md) 的支持矩阵）。

## 0.2.0 交付范围

- **身份与升级**：统一产品名 CapyAgent、包/命令 `capyagent`、版本 `0.2.0`、安装包 `CapyAgent-0.2.0-setup.exe`；数据、凭据与旧 0.1.2 的迁移见 [`docs/MIGRATION-0.2.md`](MIGRATION-0.2.md)。
- **配置与模型**：单一配置入口、系统凭据库与撤销、`GET /models` 真实发现与 `auto`/`pinned` 选择；自定义地址切换时旧响应与旧 Key 不复用。
- **权限与执行**：`observe`/`ask`（默认）/`rules` 三档、逐项确认、精确规则与即时撤销；拒绝、撤销、超时与未知效果不自动重试，无“全部允许”。
- **电脑使用**：窗口探索与回放、无窗口 Work（文件/终端/会话历史）、任务栏/前台输入边界、被动录制钩子；统一执行面共享规则但不共享授权或窗口句柄。
- **恢复与学习**：Checkpoint 重建（先重新观察）、逐次用量账本、上下文估算与分级、Skill 建议性注入与审计、Skill/Workflow 双类候选审查与验证后发布；实际生产消费者状态逐行见 [`docs/HARNESS.md`](HARNESS.md)（未接入生产的项标“未交付”）。
- **发布工程**：资源解析统一（GUI 与安装版 CLI 共用）、安装版分项冒烟、签名候选与提升分离、合规/SBOM/替换验证与证据索引。

不包含且不宣称：操作系统级沙箱（终端/文件约束是应用层护栏，不等于 OS 沙箱）、OTel 导出、G3 自进化自动修复、Android/macOS/Linux 桌面运行、绕过受保护/反作弊应用、与未同条件实测产品的性能或成功率对比。

## 自动化证据索引

下表只登记可重复执行的仓库证据与外部验收证据位置；外部 `E/Tnn` 路径不在仓库中，未产生前状态不得写成通过。`node scripts/check/release-docs.mjs --version 0.2.0` 会校验表头列与本表引用的仓库路径。

| 编号 | 场景 | 证据位置 | 状态 |
| --- | --- | --- | --- |
| A01 | 生产路径可用性与不可用显式失败 | `test/integration/production-paths.test.ts` | 可重复执行 |
| A02 | 分层依赖边界（contracts/core/renderer/app） | `scripts/check/import-boundaries.mjs` | 可重复执行 |
| A03 | 文档命令、链接、支持矩阵与证据索引 | `scripts/check/release-docs.mjs` | 可重复执行 |
| A04 | 现有 GUI 真实服务通道与配置校验 | `test/main/real-service.test.ts` | 可重复执行 |
| A05 | 现有运行配置与首启校验 | `test/main/runtime-config.test.ts` | 可重复执行 |
| A06 | 三档权限拒绝与审批不派发 | `test/loop/authorization-denial.test.ts` | 可重复执行 |
| A07 | 上下文与预算结算 | `test/loop/context.test.ts` | 可重复执行 |
| A08 | Checkpoint 恢复（explore/work） | `test/integration/checkpoint-resume.test.ts` | 可重复执行 |
| A09 | 模型端点、目录与真实请求 | `test/model/runtime.test.ts` | 可重复执行 |
| A10 | 录制/回放与被动钩子 | `test/device/input-recorder.test.ts` | 可重复执行 |
| A11 | Skill 选择与运行注入 | `test/skill/runtime.test.ts` | 可重复执行 |
| A12 | 调度持久化与重启恢复 | `test/main/schedule-service.test.ts` | 可重复执行 |
| A13 | 日志只读围栏 | `test/main/logs-service.test.ts` | 可重复执行 |
| A14 | 文档与能力索引重写 | `docs/HARNESS.md` | 已重写，发布前复核 |
| A15 | 0.2.0 打包资源与安装链门 | `E/T28/resources.json` | 待 T28 产出 |
| A16 | 签名候选与合规清单 | `E/T28/signatures.json` | 待 T28 产出 |
| A17 | G-REVIEW 精确来源映射 | `E/T27/review-source.json` | unavailable（未取得原件，不放行签绿） |
| A18 | 候选/提升包契约与混合包拒绝 | `scripts/check/release-020.mjs` | 可重复执行 |
| A19 | 安装版资源解析与缺失资源显式失败 | `test/integration/resources.test.ts` | 可重复执行 |
| A20 | T29 基准原始数据归约 | `scripts/accept/benchmark-020.mjs` | 可重复执行 |
| A21 | Windows 安装/冒烟/卸载驱动（需签收） | `scripts/accept/windows-020.ps1` | 已交付，待 T29 实测 |
| A22 | 安装走查精确候选与签名核对 | `scripts/accept/install-walkthrough.ps1` | 已交付，待 T28/T29 实机 |

## 安装版 Windows 验收矩阵（T29）

安装验收在 Windows 10/11 x64 交互式普通用户桌面执行，每个网格使用独立快照与同一签名安装器；`E/T29/<os>/<mode>/Wnn/` 存放 `result.json`、`events.jsonl`、`trace-index.json` 与脱敏截图/观察记录。T29 完成前以下场景状态均为**待实测**，不能用单元测试替代。

| 编号 | 场景 | 重点 |
| --- | --- | --- |
| W01 | 安装/升级 | Clean 空系统；Upgrade 先装 0.1.2，原地升级并二次启动，单安装项、快捷方式、内容校验与无重复调度 |
| W02 | 首屏与资源 | 任意 cwd、开始菜单与桌面启动；真实 Maa/OCR/模板/frame/hook 正例与受控缺失负例，资源路径不指向仓库 |
| W03 | 模型与向导 | 自定义兼容服务、真实目录、推荐/覆盖、重启、坏 Key/超时/空列表；旧地址不收到新地址凭据 |
| W04 | 普通桌面冷/热 | README 求和与记事本两例；冷/热启动、逐项授权、租约、验证与最终文件/窗口实读 |
| W05 | 游戏与多账号 | 双实例/同名账号并存、透明与遮挡、歧义仅询问意图、不选句柄 |
| W06 | 输入与录制 | 点击/键/组合/文字/drag/hold/wheel、录制到回放、切焦/取消/杀 worker 后释放按键与租约 |
| W07 | 权限和 Work | 三模式读/写/命令/剪贴板/前台与 MCP 限制；撤权、关窗、换 argv/cwd/主体后零派发 |
| W08 | #48 学习与扩展 | 事实记忆可查可删、计划只读、父子独立证据与预算、MCP 真实结果进入下一轮、断连无僵尸进程 |
| W09 | 故障与恢复 | 未决效果、写尾失败、坏日程、重复 tick、失序回执、启动前取消；无重复外部动作或提前成功 |
| W10 | 学习与回退 | 多轮 Skill 建议、拒绝/批准/回退、实际注入版本；一次性任务不编译；UI 变更时停止 |
| W11 | 机密与合规 | 合成哨兵不出现在日志/配置/截图/错误；Windows DACL 隔离；签名链、SmartScreen、DLL 替换与恢复、许可核对 |
| W12 | 卸载与恢复 | 静默卸载、进程/钩子/快捷方式/卸载项/用户数据核查；重装识别保留数据，隔离快照回退 0.1.2 |

每个网格的回传受限原始证据分别限权保存；公开清单只含脱敏摘要、文件哈希与证据 ID。缺任一报告、SHA 不符、旧版 SBOM、缺签名、关键 skip 或缺校验和均不通过。

## 发布与签名门

1. **候选**：受保护 main 的指定 `candidate_sha` 上执行一次完整构建、验收与签名；首个非零退出即停。签名覆盖应用、卸载程序与最终 NSIS 安装包，发布者证书与时间戳由受保护签名环境提供，不写入仓库，也不向 PR job 开放。
2. **固定产物**：唯一路径 `dist-gui/CapyAgent-0.2.0-setup.exe`（不按“最新 exe”猜测）；安装后核对应用 exe、卸载程序与安装根目录合规文件；签完不再改包。
3. **提升**：只消费已验候选，核对 SHA、签名、清单与校验和后创建 Release；不重新构建。`v*` 标签只校验已批准 tag、SHA 与候选绑定，禁止二次打包或抢先发布。
4. **失败回退**：隔离失败制品并撤销候选资格，保留最后已发布版本与失败证据；修复后生成新 SHA 并重跑整矩阵，不覆盖已有清单，不改写历史审查与发布记录。

## 凭据、日志与隐私

- Key 只在应用内填写，经主进程凭据入口写入系统凭据库或一次性会话内存；不进入 URL、IPC 回显、日志、Trace、提示词或导出证据。
- 导出证据与故障报告只含脱敏摘要、错误码与证据 ID；原始私有记录限权保存（见 [`docs/LOGS.md`](LOGS.md)、[`docs/SETTINGS.md`](SETTINGS.md)）。
- 行为与边界细则见 [`docs/GUI-RUNTIME.md`](GUI-RUNTIME.md)、[`docs/CHECKPOINT-RESUME.md`](CHECKPOINT-RESUME.md)、[`docs/RECORDING.md`](RECORDING.md)、[`docs/SKILL.md`](SKILL.md)。

## 已知边界与回退

- 支持 Windows 10（1903+）/11 x64 交互式桌面；Linux 只验证跨平台代码与测试。
- 受保护内容、独占全屏、DRM/反作弊保护窗口不保证截图或输入可用；不绕过保护、登录或系统权限。
- 同名账号/多实例无法由语义区分时停止并询问意图；用户切走焦点立即停止，不抢回。
- 模型费率、缓存命中或服务端账单未知时显示“未知”，不计入未证实的节省；性能与学习收益以 T29 实测报告为准，不在根目录宣称。
- 外部工具不是 OS 沙箱；升级失败按 [`docs/MIGRATION-0.2.md`](MIGRATION-0.2.md) 断开双写者、切回已核验非敏感快照并重新配置凭据，不恢复旧明文。
