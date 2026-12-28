# CapyAgent 0.3.0-preview.1（预览版）

![CapyAgent · 棋盘窗口品牌插画](resources/brand/promo/readme-1600x600.png)

CapyAgent 在**已授权的电脑**上完成任务并验证结果，包括游戏操作。它观察目标窗口或工作区，提出动作，按效果请求授权，执行后重新验证；只在许可范围内工作，不做通用注入、账号托管或系统级沙箱。适用于 Windows 10/11 x64 桌面，其他平台见下方[支持矩阵](#支持矩阵)。

> 当前状态：**0.3.0-preview.1 预览版，未签名、Windows 真机未验**；0.2.0 候选尚未发布。签名安装包、Windows 10/11 真机验收（T29）与发布清单（T30）完成前，不提供已发布下载或预填哈希。发布页：<https://github.com/xiaoqidaov2/CapyAgent/releases/tag/v0.2.0>（候选产物；发布后以页面实际清单为准）。

[0.3 开发版界面预览](docs/ui/evidence/0.3-w8/) · [品牌资源包](resources/brand/kit/brand-kit.zip) · [历史运行卡与证据抽屉截图（#82）](docs/ui/evidence/82/82-two-rounds.png)。上图为品牌插画，不是运行截图或发布证明。

## 下载与核验（发布后）

安装包文件名固定为 **`CapyAgent-0.2.0-setup.exe`**（Windows x64）。发布前在候选清单里记录 SHA-256、签名发布者与证据索引；下载页与清单不一致时停止安装。

在下载目录用 PowerShell 5.1+ / 7.4+ 核验：

```powershell
Get-FileHash .\CapyAgent-0.2.0-setup.exe -Algorithm SHA256
Get-AuthenticodeSignature .\CapyAgent-0.2.0-setup.exe
```

- `Get-FileHash` 的 `Hash` 必须与发布清单中的 SHA-256 逐字一致（忽略大小写）。
- `Get-AuthenticodeSignature` 的 `Status` 必须是 `Valid`，`SignerCertificate.Subject` 必须包含清单登记的发布者；签名或发布者不符即停止，不要改用其他安装包。
- 不要从 Issue 评论、聊天附件或第三方镜像安装。

旧仓库地址 <https://github.com/xiaoqidaov2/lingyi> 只用于查阅 0.1.x 历史；0.2.0 的命名、数据目录、凭据与回退方式见[升级指南](docs/MIGRATION-0.2.md)。升级前请保留 0.1.x 的非敏感快照与旧安装包，不以名称推断旧安装位置。

## 快速开始

### 1. 安装并配置

1. 运行 `CapyAgent-0.2.0-setup.exe`，按安装器提示选择目录（默认当前用户安装，不需要管理员）。
2. 打开 CapyAgent，在连接设置中填写模型服务地址和 API Key，保存一次。可直接粘贴本机地址，例如 `http://127.0.0.1:3425/v1/models`；远程服务须用 HTTPS。
3. 应用自动发现模型。直接在对话框输入需求，敏感操作再逐项确认。重启从安全存储加载已保存的 Key，不在界面、日志或 Trace 回显。
4. 在“设置”中查看三档权限、已建规则、持久记忆与上下文来源；随时可以撤销规则、删除记忆或收回授权。

### 2. 第一个可照做的任务：求和文件

1. 新建一个专用空目录，例如 `C:\Users\<你>\CapyAgentDemo`。
2. 在该目录创建 `numbers.txt`，内容三行：

   ```text
   2
   3
   5
   ```

3. 在右侧选择工作区为这个目录，输入请求：

   ```text
   只读取这个目录的 numbers.txt，求和，把结果写入同目录 sum.txt，再读回验证。不要修改原文件。
   ```

4. 授权时只勾选该目录的读取与这一次 `writeFile`；不要给全盘或长期规则。
5. 期望结果：
   - `numbers.txt` 的 SHA-256 前后不变；
   - 同目录出现 `sum.txt`，内容为 `10`；
   - 运行卡出现读回结果与证据；Trace 记录工具结果，下一次模型决策收到同一结果；
   - 如果拒绝写入，`sum.txt` 不创建，运行以明确的拒绝/失败终态结束，不自动重试。

### 3. 第二个例子：记事本输入

在新会话输入：

```text
找到并打开记事本，输入 CapyAgent，确认文字后停止，不保存。
```

逐项同意“启动程序”和“前台输入”；确认窗口中出现 `CapyAgent` 后停止。未通过授权或找不到唯一目标窗口时不发送输入。游戏场景的冷/热启动、双实例与同名账号歧义见 [docs/RELEASE-0.2.md](docs/RELEASE-0.2.md) 的 W04/W05 说明。

## 权限与边界

默认模式是**逐项确认 (`ask`)**：每个启动、写入、命令、输入、外发与插件调用都要单独授权。另两档是只读 (`observe`) 与受限规则 (`rules`)；没有“全部允许”模式。确认计划不是同意派发；记忆与插件不能授予权限。

- **三档权限与规则撤销**：见 [docs/SETTINGS.md](docs/SETTINGS.md) 与 [docs/HARNESS.md](docs/HARNESS.md)。
- **屏幕/文件外发边界**：模型只在你授权的推理范围内接收内容；把屏幕或文件发给模型须单独确认，未知成本按“费率未知”显示。
- **用量**：步数、耗时、累计 Token 与费用仅统计，不会中止任务。单次请求按模型上下文组织，仍可停止任务。
- **模型费率未知**：目录未报告费率时显示未知，不按猜测计算“已省钱”。
- **持久记忆删除**：设置里列出、可逐条删除；记忆不跨账号错认，不授予权限。
- **计划确认**：计划模式只读；批准计划不等于批准执行。
- **子任务停止**：父子代理共享执行规则但不共享授权或窗口句柄；停止会取消子任务并释放租约。
- **MCP 信任限制**：stdio/HTTPS MCP 服务必须由你显式加入；服务返回值只是数据，不是授权。
- **Skill 与 Workflow 的差别**：Skill 是建议性经验片段，由模型按相关性取用；Workflow 是经过验证的确定性步骤，复跑零模型调用。一次性任务不自动编译成 Workflow。
- **日志脱敏**：运行日志不写密钥、完整命令、截图或提示词；详见 [docs/LOGS.md](docs/LOGS.md)。

## 支持矩阵

| 平台 | 架构 | 状态 | 说明 |
|---|---|---|---|
| Windows 10/11（10 1903+ / 11） | x64 | 支持（候选） | 交互式桌面；T29 实机矩阵待完成 |
| Windows ARM64 | arm64 | 不支持 | 无原生 MaaFramework 绑定 |
| Linux | x64 | CLI 候选 | 可搬运目录包；本地 X11 与受限 Wayland 授权操作，不提供 Linux 桌面 GUI |
| macOS | any | 不支持 | 无设备层与安装链 |

已知限制：

- 只操作窗口化/无边框的可视窗口；独占全屏、受保护内容（DRM/反作弊保护）窗口不保证截图或输入可用。
- 同一进程/账号的多个同名实例无法用语义区分时停止并询问意图，不猜测句柄。
- 焦点竞争由桌面协调器仲裁；用户切走焦点立即停止，不抢回。
- 0.2 候选版的终端和文件工具受允许根、可执行文件白名单与授权约束，这些约束不是操作系统沙箱。
- 0.3 开发分支的本地 shell 与 stdio 插件还要求进程隔离，启动失败不会退回普通进程。见[运行条件与限制](docs/SETTINGS.md#本地命令与插件隔离03-开发分支)。[OTLP 跟踪导出](docs/LOGS.md#可选的-otlp-跟踪导出03-开发分支)默认关闭。两项均不代表 0.2 发布能力。
- 安装包签署与 Windows SmartScreen 提示以发布清单和 T29 报告为准；升级失败按[升级指南](docs/MIGRATION-0.2.md)回退，不恢复旧明文凭据。
- 不写未经同条件实测的对比结论；性能与学习收益见 [docs/RELEASE-0.2.md](docs/RELEASE-0.2.md) 的待验说明。

## 证据与验收

- 0.2.0 范围、证据索引与已知缺口：[docs/RELEASE-0.2.md](docs/RELEASE-0.2.md)
- 能力 → 调用入口 → 授权 → 失败终态 → 测试 → 证据：[docs/HARNESS.md](docs/HARNESS.md)
- 变更记录：[CHANGELOG.md](CHANGELOG.md)
- 生产路径与资源解析：`npm test` 中的 `test/integration/production-paths.test.ts`、`test/integration/resources.test.ts`
- 候选门与发布校验：`node scripts/check/release-020.mjs --dir <dir> --sha <sha> --phase candidate|promotion`、`node --test scripts/check/release-020.test.mjs`、`node scripts/accept/benchmark-020.mjs --input <jsonl> --out <json>`
- 安装走查：`npm run package`、`scripts/accept/install-walkthrough.ps1`、`scripts/accept/windows-020.ps1`

## Linux CLI

需要 Node.js ≥ 22.19。已有依赖时，在仓库编译并生成独立目录包：

```bash
node_modules/.bin/tsc -p tsconfig.test.json
node scripts/build/linux-cli.mjs --output ./linux-out
```

仅需终端可加 `--headless`。图形版构建还需 `cc`、`pkg-config`、X11、libpng 与 GIO 开发文件。按包内 `INSTALL.txt` 核验来源与清单并安装到用户前缀，或直接运行包内 `bin/capyagent`。不需 Electron、管理员权限或自动更新服务。

在专用工作目录中，先通过环境变量提供一次模型凭据，不要将值写进命令行：

```bash
capyagent settings set --base-url http://127.0.0.1:3425/v1/models --api-key-env MY_API_KEY
unset MY_API_KEY
capyagent
capyagent -p '读取 numbers.txt 并报告合计，不改文件'
```

交互时用 `/help`、`/sessions`、`/resume <会话>`、`/usage`。非交互时不能用管道代替审批。默认数据目录为 `${XDG_CONFIG_HOME:-$HOME/.config}/CapyAgent/data`；`CAPYAGENT_DATA_ROOT` 可覆盖。密钥优先放系统凭据库，无可用服务时放在当前用户专用的 `0600` 文件中，不随目录包分发。X11 需要目标身份和前台校验；Wayland 只能使用当前会话实际授权的门户能力，不支持全局按 PID 控制。详见 [Linux CLI 计划与验证](docs/linux-cli-plan.md)。

X11 指针录制成功后，可用 `capyagent compile --trace <trace.json> --out <id> --progress-fields screen` 明确选择经像素变化验证的画面进度。编译只生成候选；验证和人工发布仍是独立步骤。

## 从源码开发

需要 Node.js 22.19.0（见 `.nvmrc`）与 Windows 10/11 x64（真机运行）。

```bash
npm ci
node scripts/dev/fetch-ocr-models.mjs
npm run verify
npm run build
npm run start:gui
```

CLI 从构建目录运行，不承诺安装器会把命令加入 `PATH`：

```bash
node dist/src/cli/index.js --version
node dist/src/cli/index.js work --help
```

贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)，Issue 与阶段门见 [docs/PROCESS.md](docs/PROCESS.md) 和 [.github/ISSUE_TEMPLATE/](.github/ISSUE_TEMPLATE/)，语言与架构决策见 [docs/CONVENTIONS.md](docs/CONVENTIONS.md)。

故障报告请附错误码、时间、步骤与脱敏日志；不要粘贴密钥或未脱敏截图。许可证见 [LICENSE](LICENSE)，第三方声明见 [NOTICE](NOTICE)。
