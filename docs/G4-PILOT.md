# G4 试点发布验收（Pilot）

> **0.1 口径**：本文的 `accept:repair` 与 repair/canary 记录是历史回归项，不属于 0.1 发布门；0.1 不含 G3 自进化门。0.1 的发布口径见 `docs/RELEASE-0.1.md`。

基线：`origin/main` = `08b949f`（2026-12-10），审阅修复、剩余收口与未实现清单合并后为 `60c1509`。§1–§5 是本轮第一次打包（分支
`feat/g4-compliance`，基线 `c00c7b2`）的实测记录，原样保留并标注为历史；当前状态以 §8 为准。
所有数字来自本机实际执行；未执行的项明确标为未执行，不用推断值填充。

环境：Windows 11 专业工作站版 10.0.26300（x64）；Node v25.8.0；Electron 45.6.1；
MaaFramework 5.14.2；游戏 Slay the Spire 2 v0.107.1（Godot，Vulkan）。

## 1. 构建与安装包

```bash
npm ci
npm run package
```

`package` 依次执行：OCR 模型检查（`check:ocr`）→ TypeScript 构建 → preload/renderer →
GUI 暂存 → electron-builder `--dir` → DirectML/asar 检查 → `replace-check` →
合规产物生成 → electron-builder NSIS → 再次 DirectML/asar 检查。

| 项 | 结果 |
|---|---|
| 分支 / 提交（历史） | `feat/g4-compliance` / `f42c177`（合规产物在下一提交落库） |
| `npm run verify`（历史） | 通过：lint、typecheck、边界、DirectML、故障矩阵、**592/592** 测试 |
| NSIS 安装包 | `lingyi-0.1.0-setup.exe` · 147,872,715 bytes · sha256 `143e2d6fa70e9e70649a45f54d5d9da6b795a89c795354af94b5a80ddb05df07` |
| `win-unpacked` 冒烟 | exit 0，Maa 5.14.2 |
| DirectML.dll | 不存在 |
| MaaFramework.dll / MaaNode.node | 存在（`app.asar.unpacked`） |
| 合规文件 | LICENSES/、LICENSES.md、THIRD_PARTY_NOTICES.md、LGPL-COMPLIANCE.json/.md、replacement-verification.json、sbom.cdx.json、BUILD-INFO.json |

## 2. 真机参考任务

`npm run accept:pilot` 使用 `.secrets/base-url` 与 `.secrets/model-key`（不打印），
`--recognizer maa`，在已安装的 Slay the Spire 2 上跑：

```text
goal: Open the settings screen. If it is already open, report done.
assertions: OCR contains "Language" (region 0.2/0.17/0.28/0.12, threshold 0.9)
            pixel #7b1b15 ratio 0.02 (region 0/0.6/0.12/0.2)
budget: max-steps 6, max-duration 240000ms, max-tokens 80000
```

| 检查 | 结果 |
|---|---|
| terminal | **Done**（run-mxgt99wc-1） |
| modelCalls | **1** |
| steps / 预算 | **1 / 6** |
| OCR/模板断言 passed | OCR `Language` passed，confidence **0.996411**；pixel `#7b1b15` passed，ratio 0.1577 |
| trace 记录 | 2 条（1 modelCall + 1 step） |
| tokens / 预算 | 1,380 / 80,000（input 1,288 + output 92） |
| 步骤耗时 / 预算 | 8,761 ms / 240,000 ms |
| 模型成本 | $0.000497（trace modelCall.cost） |
| 帧落盘 | 1 帧，sha256 `6474ca0678bf2add174bb553df9380ab292ae754fd90633eae2f2e703c951545` |

## 3. 安装/卸载走查（本机）

```powershell
powershell -ExecutionPolicy Bypass -File scripts/accept/install-walkthrough.ps1
```

| 检查 | 结果 |
|---|---|
| 静默安装 `/S` | 退出码 0 |
| 默认安装目录 | `%LOCALAPPDATA%\Programs\lingyi`（electron-builder 的 `APP_FILENAME`，不是 productName `灵弈`） |
| 安装目录 `灵弈.exe --smoke` | 退出码 0，`smoke.ok=true`，Maa **5.14.2** |
| 桌面 / 开始菜单快捷方式 | 均创建：`Desktop\灵弈.lnk`、`Start Menu\Programs\灵弈.lnk` |
| 卸载注册项 | `HKCU\...\Uninstall\d3f15ac5-3b69-557a-8e92-5c75885cbbe1`（DisplayName 灵弈，0.1.0） |
| 静默卸载 `/S` | 退出码 0 |
| 程序文件 / 快捷方式 / 注册项清理 | 安装目录、两个快捷方式、卸载注册项均移除 |
| 残留 | 检查时 `%APPDATA%\灵弈` 仍存在；卸载器随后异步删除，最终 `Test-Path` 为 False。最终无残留 |

证据：`artifacts/accept/g4/install-walkthrough.json`（15 项检查，0 失败）。

用户数据目录 `%APPDATA%\灵弈` 由卸载器异步清理；脚本检查时可见，最终复查已不存在。

## 4. LGPL 替换验证

```bash
node scripts/accept/replace-check.mjs
```

在 `dist-gui/win-unpacked` 上：原样冒烟 → 同版本副本替换 → 垃圾字节覆盖（必须失败）
→ 还原。证据：`compliance/replacement-verification.json`。

| 步骤 | 结果 |
|---|---|
| 原样 smoke | exit 0，Maa 5.14.2 |
| 同版本替换 smoke | exit 0，Maa 5.14.2 |
| 垃圾字节 smoke | exit 1，`DEVICE_MAA_LOAD_FAILED` |
| 还原 smoke | exit 0，Maa 5.14.2 |
| 原始 / 替换 sha256 | 相同：`339a933a2c10286acccd9eec4b2bb8d9ae80d25ab3dcb29959322a41f8c318b2` |

## 5. 合规产物

| 文件 | 内容 |
|---|---|
| `compliance/LICENSES.md` | 第三方组件、版本、许可证索引 |
| `compliance/SBOM.json` | CycloneDX 1.5；npm 包 + React + Electron + 原生 DLL + OCR 模型 |
| `compliance/BUILD-INFO.json` | commit、构建时间、Node/Electron/Maa/pi-ai 版本、逐文件 sha256 |
| `compliance/LGPL-COMPLIANCE.json` | TRD §8.8 字段：maaVersion、distributedFiles、modified、distributionPath、integrationForm、lgplSection4Path、declarations、sourceProvision、replacementVerification、thirdPartyComponents |
| `compliance/LGPL-COMPLIANCE.md` | 源码获取、动态链接、替换/重新链接步骤 |
| `compliance/THIRD_PARTY_NOTICES.md` | 随包声明与 Maa 精确版本源码书面要约（生成物） |
| `resources/maa/` | OCR 模型、许可文本、来源与替换说明；ONNX 不入 git |

`resources/maa/` 与 TRD §8.7 的偏差：Maa DLL 不在 `resources/maa/`，而在
`resources/app.asar.unpacked/.../@maaxyz/maa-node-win32-x64/`。原因是绑定只从自己的
包目录加载，复制第二份会产生“替换的是哪一份”的歧义。`resources/maa/` 承载模型、
许可与来源说明；两者都在安装包的 `resources/` 下且可替换。该偏差记录在
`LGPL-COMPLIANCE.md` 第 2 节。

## 6. CI

推分支后只查一次 `gh run list --branch feat/g4-compliance --limit 5`（2026-12-10T00:22Z）：

```text
in_progress   chore(release): record G4 pilot evidence for f42c177   ci   feat/g4-compliance   push   48439163134
```

按约定不等待、不轮询，因此本记录不声称 CI 已绿；Windows 与 Ubuntu 两条 matrix
作业的最终状态以该 run 的 GitHub Actions 页面为准。该 run 覆盖 `d01c35b`（全部代码
与合规产物）；其后仅文档改动。

## 7. 未关闭风险

- ~~冷启动探测时序~~（已修，`f978c6a`）：`window.readiness` 门在 `launched=true` 时先等
  「整版换屏 ≥2 次 + 连续 1.5 s 变化 ≤2% + 非纯色」，再按真实几何重绑后探测；2026-12-10
  冷启动单次跑通 `Done`（settled 10.5 s / 55 次轮询 / rebound=true / OCR passed@0.96）。
  超时只记 `phase=timeout` 并继续探测，不当成功。
- ~~GUI 固定 `recognizer: 'none'`~~（已修，`1a16323`）：`gui-runtime.json` 缺省 `maa`，
  OCR 模型缺失时以 `DEVICE_RECOGNITION_MODEL_MISSING` 显式失败；端口在 finally 释放。
- ~~干净克隆缺少 `resources/maa/ocr` 模型~~（已由 `check:ocr` 拦住）：`npm run package`
  构建前校验 `det.onnx`/`rec.onnx`/`keys.txt` 存在且非空，缺失即非零退出并打印
  `node scripts/dev/fetch-ocr-models.mjs`；不再静默产出 OCR 不可用的安装包。
- ~~模板资产为空~~（已修，`bc1a767`）：模板落在数据根 `<dataRoot>/templates/<id>.png`，
  `lingyi template add|crop|list|remove` 可创建/查看；`resolveRecognitionDirs` 优先数据根。
  2026-12-10 实测：从真实帧裁 120×80 模板 → dry-run `templates 1 registered`；
  模板断言在真实画面 `template:passed@1.00`（`modelCalls=0` 的 replay）。
- 本轮只在 Windows 11 本机做安装走查，未做 Windows 10 干净机与虚拟机验证。
- LGPL 记录是工程检查，不替代发布前法律复核；PRD §17 最终许可证待首次公开发布前确认。
- 上游未给出 `onnxruntime_maa.dll` / `opencv_world4_maa.dll` 的逐项构建说明。

## 8. 最终验收（2026-12-10，`main` 60c1509）

- G4 证据基线 `08b949f`；2026-12-10 审阅修复、剩余收口与未实现清单的分支已合并到 `60c1509`：IPC 错误透传、GUI 模式门、`file://` 导航围栏、发布门、文档对齐、首启运行配置、构建拆分、外链白名单、asset/settings 通道、验收报告契约、GUI rerun + 前台授权、`queryWindowState` 超时、录制控制、安装包钩子、GUI record/rerun 入口与首帧提示、冷机就绪 30s。
- `npm run verify`（合并后 `60c1509`）：**778 + 3 测试全过**（lint / 三份 typecheck / boundaries / DirectML / fault-matrix / reports）。
- `npm run package`（合并后 `60c1509`）：exit 0；`BUILD-INFO` 记录 `60c1509`、`sourceState: clean`；NSIS 安装包
  `lingyi-0.1.0-setup.exe` 148,029,810 bytes（sha256 `d371087d86f53a016fcecb153eff6d783b425b3073c5b63fe360c941c62760e4`）；
  `check:ocr` 在前；SBOM 32 components；`replace-check` replace→0 / corrupt→1 / restore→0；`win-unpacked/resources/input-hook/hook.ps1` 存在且与仓库一致。历史打包为 `f5d93fe`（合规记录 `5c76118`）。
- 冷启动 `accept:pilot`（游戏未运行，attempt 1 无重试）：**21 PASS · 0 FAIL · 0 SKIP**，
  `launched=true`、readiness settled 15.9 s / 89 次轮询 / 4 次换屏、OCR 0.996、1 步 1 次模型调用、$0.00049。
- pilot 重试逻辑已改为「先杀游戏、再冷启动」，并强制实测了重试分支（attempt 2 launched=true → Done）。
- CI：`08b949f`、`15793bf`、`5c76118` 的 `ci` 均为 Windows + Ubuntu 双平台 success（2026-12-10 用 `gh run list` 核实）。
- 仍余：仅 Windows 11 本机安装走查，Windows 10 干净机/虚拟机未验；LGPL 记录需法务复核；
  GUI 录制入口未接 `record`（CLI 录制已用被动钩子）；拖拽不录；部分动作 replay 报 `TRACE_INSUFFICIENT`。

## 9. 验收报告契约（report.json）

报告是生成物：`artifacts/` 在 `.gitignore` 里，不入库，由脚本或 CI 现场生成。

| 内容 | 位置 |
|---|---|
| G2 / G3 报告 | `artifacts/accept/g2/report.json`、`artifacts/accept/g3/report.json` |
| 报告摘要（人读） | 同目录 `summary.md` |
| G4 报告 | `artifacts/accept/g4/report.json`、`artifacts/accept/g4/pilot-report.json`、`artifacts/pilot/report.json`（三份同一内容） |
| G4 原始证据 | `artifacts/accept/g4/{smoke-product.json,live-summary.json,attempts.jsonl,live/}` |

schema 归属：`src/contracts/reports.ts`。

- `acceptanceReportSchema` 对应 TRD §3.13（`schemaVersion`、`gate`、`commit`、
  `lockfileSha256`、`nodeVersion`、`os`、`startedAt`/`endedAt`、`cases`、`verdict`），
  G0–G3 通用；用例字段是 `{ id, name, status: 'pass'|'fail'|'skip', detail?, evidence? }`。
- `pilotReportSchema` 对应 TRD §8.5：在 `acceptanceReportSchema` 的公共字段之外，
  G4 固定 `gate: 'G4'`，保留 `product`/`installer`/`artifacts` 与三类检查用例；
  PRD §12.1 的 `rerun`/`generation`/`repair`/`crash`/`resources`/`compression`/`audit`
  指标组是可选字段——本轮脚本没实测的不写，禁止用推断值占位。
- 三个脚本写盘前都用对应 schema 自校验，不合法直接退出 2。
- `verdict` 只能由用例推出：任一 `fail` 或 `skip` → `fail`。因此
  `accept:pilot --skip-live` 会写出完整报告但 `verdict=fail`、退出码 1；它是
  本地打包迭代用，不是验收通过。

校验与 CI：

```bash
npm run check:reports   # 扫描 artifacts/accept/*/report.json 与 artifacts/pilot/report.json
```

没有报告时打印 `no reports` 并以 0 退出（干净 checkout 的 `verify` 不受影响）；
有报告但不合法以 1 退出。`verify` 在 `npm test` 之后执行它。`release.yml` 在
`verify` 之后依次跑 `accept:compile`、`check:reports`，再把
`artifacts/accept/**/report.json`、`summary.md`、G4 报告与 `artifacts/pilot/report.json`
上传为 `lingyi-reports-<tag>`；G4 真机报告可能不存在，上传用 `if-no-files-found: warn`，
不因缺单个 gate 失败。G4 真机报告由人工执行 `npm run accept:pilot` 后产出。
其中 `accept:repair`（repair/canary）只作历史回归，**不属于 0.1 发布门**。
