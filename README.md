# 灵弈（LingYi）

灵弈是一个面向游戏界面的 Agent Harness。它不靠模型每一步临场发挥：一次成功操作会被记录成 Trace，编译为带断言的 Workflow，之后由确定性运行时复跑；正常路径不调用模型，模型不在回路里。0.1 只包含编译、复跑与人工审查发布；失败修复与 Skill 自进化不在 0.1 范围内。

当前状态：0.1 候选（Windows x64），尚未发布。核心链路（录制 → 编译 → 确定性复跑）、work 模式与 checkpoint 恢复已在 Windows 11 真机验收；安装包未签名；Windows 10 干净机未走查，端到端延迟已实测（#108：p95 2.62s/步）。

复跑延迟（实测）：10 步设置浏览 Workflow 3 次复跑 p50 2.59s/步、p95 2.62s/步；
单次截图 `captureMs` p50 60ms/p95 80ms，稳定帧等待约 1.05s；模型调用为 0。
详见 `docs/g4-evidence/latency-0.1.md`。

## 0.1 能力（均有代码与验收证据）

- 录制 → 编译：被动钩子记录真实输入为 Trace，`lingyi compile` 生成带断言的 Workflow 候选。
- 确定性复跑：已发布 Workflow 按版本与内容哈希复跑，正常路径 `modelCalls=0`（模型不在回路里）。
- 可回放诊断：动作、断言、模型调用与证据帧落 Trace；事件流可按 `seq` 重放，运行报告落盘。
- 危险动作授权：`shell`、写文件、补丁、删除、移动逐次确认；无人值守遇到危险或未确认步骤直接拒绝。
- work 模式：不绑定游戏窗口，同一会话多轮文件/命令任务，历史进模型；命令行中断后可从 checkpoint 续跑。

完整边界与未纳入项见 [`docs/RELEASE-0.1.md`](docs/RELEASE-0.1.md)。

## 后续（不在 0.1）

- 定时任务复用绑定 Workflow 的 rerun 与危险步骤检查（#106）
- 发布验证改执行器自动复跑，去掉手填 `--runs` / `--pass-rate`（#107）
- 子任务、跨运行长期记忆、MCP/插件（#48）

## 文档

| 文档 | 内容 |
|---|---|
| `docs/archive/` | 历史文档 |
| `docs/PROCESS.md` | 工作流：Issue 驱动、阶段门里程碑、派活与收口约定 |
| `docs/RELEASE-0.1.md` | 0.1 发版说明：能力边界、未纳入项、已知限制与发布前检查 |
| `docs/CHECKPOINT-RESUME.md` | checkpoint 恢复：CLI `--resume`、GUI 回执与完整性校验 |
| `CONTRIBUTING.md` | 贡献指南：分支与提交、PR 门槛、发布与安装走查 |


## 命令

```bash
# 没有游戏窗口也能干活的 work 模式（同一 session 连续多轮）
node dist/src/cli/index.js work --workspace ./my-project --goal "读 package.json 并修好失败的测试" \
  --base-url http://127.0.0.1:8080/v1 --model auto --allow-dangerous

# work 运行被杀后，从最新 checkpoint 续跑（同一 workspace/data-root/session/目标）
node dist/src/cli/index.js work --workspace ./my-project --goal "读 package.json 并修好失败的测试" \
  --base-url http://127.0.0.1:8080/v1 --model auto --allow-dangerous --resume <runId>

npm ci
npm run lint
npm run typecheck
npm test
npm run verify   # lint + typecheck + 边界检查 + 故障矩阵 + 测试 + DirectML 检查（扫描 dist，排在测试的构建之后）
npm run build:gui   # electron-vite 构建 + electron-builder --dir → dist-gui/
npm run package     # NSIS 安装包（Windows x64）
```

## 依赖

依赖按阶段锁定，不一次性铺满：

| 包 | 版本 | 引入阶段 | 用途 |
|---|---|---|---|
| `zod` | 4.6.7 | G1 | 跨模块契约校验 |
| `@maaxyz/maa-node` | 5.14.2 | G0 | 设备层 MaaFramework 绑定（LGPL-3.0） |
| `@earendil-works/pi-ai` | 1.8.0 | G3 | 模型适配层（MIT） |
| `react` / `react-dom` | 19.3.1 | G4 | 渲染层 |
| `@radix-ui/react-dialog` / `react-dropdown-menu` / `react-tooltip` / `react-slot` / `react-toggle-group` | 1.3.4 / 2.2.4 / 1.4.4 / 1.5.3 / 1.2.4 | G4 | shadcn/ui 基础件（Radix） |
| `zustand` | 5.1.0 | G4 | 渲染进程状态容器 |
| `electron` | 45.6.1 | G4 | 桌面壳（开发依赖） |
| `electron-vite` / `vite` | 5.0.0 / 7.3.8 | G4 | main/preload/renderer 构建（开发依赖） |
| `electron-builder` | 26.18.0 | G4 | NSIS 打包（开发依赖） |

shadcn/ui（Radix）与 zustand 已接入；构建由 `electron-vite`（`electron.vite.config.ts`）统一接管 main/preload/renderer：渲染层打包成单文件 `dist/renderer/app.js`，仍由 `<script src>` 加载（ES 模块脚本，不内联、不 eval），CSP 与 `sandbox`/`contextIsolation` 不变；preload 产出 `dist/preload/main/preload.cjs`（CJS），main 产出 `dist/src/main/main.js`。`tsc -p tsconfig.build.json` 仍负责 CLI 与 Node 侧模块。`@maaxyz/maa-node` 未声明包级许可证，核实记录在 `compliance/overrides.json`；其 Windows 包内含 `DirectML.dll`，发布打包时必须排除。

## 结构

```text
src/contracts/     Zod schema 与类型，跨模块唯一来源
src/core/          运行时循环、编译、Workflow 复跑、会话、上下文、调度、Skill 相关性注入、Trace、护栏、存储
src/device/        DevicePort、Maa 宿主客户端、探测、Mock
src/model/         ModelPort、OpenAI 兼容适配器、FakeModel
src/app/           应用服务层（GUI 与 CLI 共用）
src/main/          Electron 主进程
src/renderer/      React 界面
src/cli/           命令行入口
test/              app / cli / compiler / contract / device / fixtures / g0 / loop / main / model / probe / renderer / scheduler / skill / store / trace / verify / workflow
scripts/           验收与合规脚本
resources/maa/     运行时二进制目录（不提交二进制）
compliance/        原生组件与许可证记录
```


## 约束

- 只支持窗口化或无边框的 UI 型游戏；首版 Windows 10/11。
- 不注入进程、不读内存、不改包、不做账号托管。
- 跨模块数据先定义 Zod 契约；错误码只在 `contracts/errors.ts` 登记。
- 设备层只经 MaaFramework；不引入第二套设备库、通用 Agent 框架或通用工作流引擎。

## 贡献与发布

- 贡献约定见 [`CONTRIBUTING.md`](CONTRIBUTING.md)；Issue 模板见 `.github/ISSUE_TEMPLATE/`（bug / task，固定目标 / 范围 / 验收 / 依赖）。
- 发布由 [`.github/workflows/release.yml`](.github/workflows/release.yml) 在 `v*` 标签或手动触发：verify 与验收 → NSIS 打包 → 静默安装 → 安装版 `灵弈.exe --smoke` → 静默卸载，任一失败即阻断发布；证据随 workflow artifact 保留。
- 安装包当前未签名：`release.yml` 与 `electron-builder.yml` 没有签名步骤，也不读取 `CSC_LINK` / `CSC_KEY_PASSWORD`。仓库不含证书或私钥；接入 Authenticode 时只从 CI secrets 注入，不使用自签或伪造证书。

## 许可

自有代码 Apache-2.0，全文见根目录 `LICENSE`，第三方组件声明见 `NOTICE` 与 `compliance/THIRD_PARTY_NOTICES.md`；首次公开发布前仍需法务确认。
