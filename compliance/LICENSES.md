# 第三方组件与许可证（G4）

本文件是人工可读的许可证索引；机器可读记录是同目录的 `SBOM.json`（CycloneDX 1.5）、
`BUILD-INFO.json` 与 `LGPL-COMPLIANCE.json`。版本与哈希从实际打包暂存目录生成，
不手工维护。

## 许可证全文

| 文件 | 适用组件 |
|---|---|
| `LICENSES/GPL-3.0.txt` | GNU GPL v3.0；LGPL-3.0 的基础文本 |
| `LICENSES/LGPL-3.0.txt` | MaaFramework（LGPL-3.0） |
| `LICENSES/Apache-2.0.txt` | PaddleOCR PP-OCRv3 模型、OpenAI SDK、FastDeploy |
| `LICENSES.chromium.html` / `LICENSE.electron.txt`（安装目录） | Electron 及其 Chromium/Node 第三方组件 |

## CapyAgent自有代码

暂定 **Apache-2.0**。PRD §17 规定最终许可证在首次公开发布前确认；本 G4 试点记录
不改变该待决项，也不把“暂定”写成已生效。

## npm 运行时依赖

| 包 | 版本 | 许可证 | 来源 |
|---|---|---|---|
| `zod` | 4.6.7 | MIT | <https://github.com/colinhacks/zod> |
| `partial-json` | 0.1.7 | MIT | <https://github.com/promplate/partial-json-parser-js> |
| `openai` | 7.59.0 | Apache-2.0 | <https://github.com/openai/openai-node> |
| `@earendil-works/pi-ai` | 1.8.0 | MIT | npm 包元数据 |
| `@earendil-works/pi-schema` | 1.8.0 | MIT | npm 包元数据 |
| `@earendil-works/pi-telemetry` | 1.8.0 | MIT | npm 包元数据 |
| `@maaxyz/maa-node` | 5.14.2 | LGPL-3.0（人工核实） | <https://github.com/MaaXYZ/MaaFramework> |
| `@maaxyz/maa-node-win32-x64` | 5.14.2 | LGPL-3.0（人工核实） | 同上 |

渲染进程依赖（`react` 19.3.1、`react-dom` 19.3.1、Dialog/DropdownMenu/Tooltip 等
Radix 包、`zustand`、`class-variance-authority`、`clsx`、`tailwind-merge` 及其
内部依赖）被 Rollup 编译进 `dist/renderer/app.js`，同样计入 SBOM。完整清单以
`SBOM.json` 中带 `capyagent:bundledInto` 属性的组件为准（由构建期模块图生成，不手工
维护）；React/Radix/zustand 等为 MIT，`class-variance-authority` 为 Apache-2.0，
`tslib` 为 0BSD。

`@maaxyz/maa-node` 及平台包在 npm 上**没有** `license` 字段，也没有随包 LICENSE
文件；核实记录与证据在 `compliance/overrides.json`。没有该记录的缺许可证包会使
`npm run package` 直接失败。

## 原生组件（随安装包分发）

| 文件 | 版本 | 许可证 | 上游 |
|---|---|---|---|
| `MaaFramework.dll`、`MaaToolkit.dll`、`MaaUtils.dll`、控制单元、`MaaNode.node` | v5.14.2 | LGPL-3.0 | <https://github.com/MaaXYZ/MaaFramework> |
| `onnxruntime_maa.dll` | Maa 官方包内构建 | MIT | <https://github.com/microsoft/onnxruntime> |
| `opencv_world4_maa.dll` | Maa 官方包内构建 | Apache-2.0 | <https://github.com/opencv/opencv> |
| `fastdeploy_ppocr_maa.dll` | Maa 官方包内构建 | Apache-2.0 | <https://github.com/PaddlePaddle/FastDeploy> |
| `ViGEmClient.dll` | Maa 官方包内构建 | MIT | <https://github.com/nefarius/ViGEmClient> |
| `plugins/MaaPluginDemo.dll` | v5.14.2 | LGPL-3.0 | MaaFramework |

`DirectML.dll` **不分发**：它是 MaaFramework Windows 包的 GPU 推理组件，首版不使用
GPU 加速。打包时排除，`scripts/check/directml.mjs` 与 `scripts/accept/pilot.mjs`
双重检查。

## OCR 模型

`det.onnx`、`rec.onnx`、`keys.txt` 来自
<https://github.com/MaaXYZ/MaaCommonAssets> 的 `OCR/ppocr_v3/zh_cn`（仓库 MIT），
底层为 PaddleOCR PP-OCRv3（Apache-2.0）。ONNX 不入 git，由
`scripts/dev/fetch-ocr-models.mjs` 下载后随安装包分发；逐文件 sha256 见
`BUILD-INFO.json` 的 `runtimeAssets`。

## 构建工具（不分发）

`electron-builder` 26.18.0（MIT）、`@electron/asar` 3.4.1（MIT）、TypeScript 5.9.3
（Apache-2.0）、Biome 2.6.10（MIT）只用于构建，不进入安装包。
