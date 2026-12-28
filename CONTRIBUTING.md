# 贡献指南

CapyAgent 以 Issue 驱动开发：先写可执行的失败断言，再改生产路径，最后附证据提交。阶段门与看板规则见 [`docs/PROCESS.md`](docs/PROCESS.md)，语言与架构约束见 [`docs/CONVENTIONS.md`](docs/CONVENTIONS.md)，能力与测试对应见 [`docs/HARNESS.md`](docs/HARNESS.md)。

## 环境

- Windows 10/11 x64 用于真机运行、录制与安装验收；Linux（Ubuntu）只跑跨平台编译与单测。
- Node.js 版本以 [`.nvmrc`](.nvmrc) 为准（22.19.0），不要用全局 TypeScript 或旧 `dist` 代替编译。
- 初始化与最低验证：

```bash
npm ci
node scripts/dev/fetch-ocr-models.mjs
npm run verify
npm run build
```

`npm run verify` 包含 Biome、类型检查、依赖边界、故障矩阵、单元/集成测试与报告校验。打包相关命令：`npm run build:gui`（`dist-gui/win-unpacked`）、`npm run package`（NSIS 安装包 `dist-gui/CapyAgent-0.2.0-setup.exe`）、`npm run check:gui-package`、`npm run check:directml`、`npm run check:ocr`。

## Issue

- 需求与缺陷先建 Issue；模板在 [`.github/ISSUE_TEMPLATE/task.yml`](.github/ISSUE_TEMPLATE/task.yml) 与 [`.github/ISSUE_TEMPLATE/bug.yml`](.github/ISSUE_TEMPLATE/bug.yml)。
- 正文固定四段：**目标 / 范围 / 验收 / 依赖**。验收写成可执行命令或可观察结果；用户报告作为失败证据，不要求用户重演。
- 一个 Issue 只做一件事；跨阶段门的工作拆开。发布候选用 tag/分支保护区分，不靠口头约定。

## 分支与提交

- 分支名：`feat/<issue>-<slug>`、`fix/<issue>-<slug>`、`docs/<slug>`。
- 提交信息用 Conventional Commits：`feat(scope): …`、`fix(scope): …`、`docs: …`、`test: …`、`chore: …`。
- 只提交本 Issue 的文件；共享的契约/组合根文件按任务顺序串行合并，不另建平行入口。
- 不直接向 `main` 推功能提交；保护分支与必需检查见 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)。

## Pull Request

- 描述首行写 `Closes #N`，正文说明动机、改动、验证命令与风险。
- 行为变化必须带对应断言；新增测试先证明失败，再修到通过；修复后回归原失败路径。
- 合并前必须满足：

  1. `npm run verify` 通过；
  2. `node --test scripts/check/release-020.test.mjs` 与 `node scripts/check/release-docs.mjs --version 0.2.0` 通过；
  3. CI（`windows-latest` / `ubuntu-latest`）全绿，TAP 中无关键 skip，重试单独列出；目录链接权限对照输出在 CI artifact 中；
  4. `npm run check:boundaries` 通过；
  5. 至少一次自查或评审通过，证据路径与提交 SHA 对应。

- 不要提交密钥、证书、私钥、`node_modules/`、`dist/`、`artifacts/` 或用户数据；日志与截图必须脱敏。

## 发布与回退

发布由受保护的工作流分两段执行：

1. **候选**（`.github/workflows/release.yml`）：从受保护 main 的指定候选 SHA 构建一次，在干净 Windows runner 上运行 `npm run verify`、`npm run package`、安装/冒烟/卸载走查，并由受保护签名环境为应用、卸载程序与最终安装包签名。签名完成后不再改包；同一 SHA 的安装包、合规产物与验收证据作为一个不可变候选。
2. **提升**（`promote.yml`）：只消费已验候选，由受保护环境核对 SHA、签名与清单后创建/更新 Release；不重新构建、不在 PR 中运行、不接受来自 PR 的代码进入签名环境。

`v*` 标签只校验已批准的 tag、SHA 与候选绑定，禁止二次打包或抢先发布。发布不出门槛时隔离失败制品并撤销候选资格，保留最后已发布版本；不要改写历史或覆盖已发布清单。

本地复跑打包与走查（需要先下载 OCR 模型）：

```powershell
npm run package
powershell -ExecutionPolicy Bypass -File scripts/accept/install-walkthrough.ps1 `
  -Installer dist-gui/CapyAgent-0.2.0-setup.exe `
  -InstallDir "$env:RUNNER_TEMP\capyagent-install" `
  -OutFile artifacts/accept/g4/install-walkthrough.json
```

签名只在受保护签名环境执行；仓库与 PR 不保存证书、私钥或 `CSC_LINK` 明文。合规产物（`compliance/` 与安装根目录的 `LICENSE`、`NOTICE`、`LICENSES/`、`THIRD_PARTY_NOTICES.md`、SBOM、LGPL 记录）必须与同一个 bundle 同源，缺项即失败，详见 [`docs/RELEASE-0.2.md`](docs/RELEASE-0.2.md)。
