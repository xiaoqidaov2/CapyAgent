# 贡献指南

灵弈（LingYi）以 Issue 驱动开发，工作流与阶段门见 [`docs/PROCESS.md`](docs/PROCESS.md)，测试与发布标准见本文件「Pull Request」与「发布」两节，门槛以 `npm run verify` 和 CI 为准。0.1 的能力边界与未纳入项见 [`docs/RELEASE-0.1.md`](docs/RELEASE-0.1.md)。

## 开发环境

- Windows 10/11 x64（当前唯一支持平台）。
- Node.js 版本以 [`.nvmrc`](.nvmrc) 为准（22.19.0）。
- 初始化与最低验证：

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run verify   # 提交与合并前的最低门槛
```

`npm run build:gui` 构建未打包目录 `dist-gui/`；`npm run package` 生成 NSIS 安装包（Windows x64）。

## Issue

- 需求、缺陷先开 Issue；模板见 `.github/ISSUE_TEMPLATE/`（bug / task）。
- 正文固定四段：**目标 / 范围 / 验收 / 依赖**。验收写成可执行命令或可观察结果。
- 标题形如 `[Gx] …`；标签至少包含 `gate:Gx`、一个 `area:*`、`type:epic|task`。
- 一个 Issue 只做一件事；跨阶段门的工作拆开。

## 分支与提交

- 分支：`feat/<issue>-<slug>`、`fix/<issue>-<slug>`、`docs/<slug>`。
- 提交信息用 [Conventional Commits](https://www.conventionalcommits.org/)：`type(scope): subject`，常用 `feat` / `fix` / `docs` / `test` / `chore` / `refactor`。
- 不直接向 `main` 推功能提交；文档与流程修正除外。

## Pull Request

- 描述首行写 `Closes #N`，正文说明动机、改动与验证命令。
- 只做 Issue 范围内的事；行为变化必须带测试，修复应能复现原始失败。
- 合并前必须满足：
  1. `npm run verify` 通过；
  2. CI（`windows-latest` / `ubuntu-latest`）全绿；
  3. 至少一次自查（或评审）通过。

## 发布

发布由 [`.github/workflows/release.yml`](.github/workflows/release.yml) 执行，触发方式为推送 `v*` 标签或手动 `workflow_dispatch`：

1. 运行 `npm run verify`、验收脚本与 `npm run check:reports`；
2. `npm run package` 构建 NSIS 安装包；
3. 在干净的 `windows-latest` 上静默安装到 runner 临时目录 → 运行安装版 `灵弈.exe --smoke` → 静默卸载；任一项失败都会让 release job 失败；
4. 证据（`install-walkthrough.json`、安装包 SHA-256、smoke 输出）作为 workflow artifact 保留 30 天。

安装包当前未签名：`.github/workflows/release.yml` 与 `electron-builder.yml` 没有签名步骤，也不读取 `CSC_LINK` / `CSC_KEY_PASSWORD`。仓库不含证书或私钥；接入 Authenticode 时只从 CI secrets 注入，不使用自签或伪造证书。

本地复跑安装走查：

```powershell
npm run package
powershell -ExecutionPolicy Bypass -File scripts/accept/install-walkthrough.ps1
```
