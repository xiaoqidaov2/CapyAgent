# 第三方声明（THIRD_PARTY_NOTICES）

本文件由 `scripts/build/compliance.mjs` 从实际打包暂存目录生成；不要手工编辑。
生成时间：2026-12-26T08:18:46.965Z；源码提交：`a389b58dbe20ee8416d8dc0fbe1db075273b63f1`。

## CapyAgent使用 MaaFramework（LGPL-3.0）

CapyAgent（CapyAgent）v0.3.0-preview.1 随包分发 **MaaFramework v5.14.2** 的未修改二进制
（`MaaFramework.dll`、`MaaToolkit.dll`、`MaaUtils.dll`、各控制单元、`MaaNode.node` 等，
完整清单见 `LGPL-COMPLIANCE.json` 的 `distributedFiles`）。
MaaFramework 受 **GNU Lesser General Public License v3.0** 约束；许可证全文见
`LICENSES/LGPL-3.0.txt`，GPL-3.0 全文见 `LICENSES/GPL-3.0.txt`。
CapyAgent未修改 MaaFramework 源码或二进制；通过其公开 N-API 绑定动态加载 DLL。

### 对应源码的书面要约（LGPL-3.0 §4(d)）

因分发 MaaFramework 二进制，CapyAgent承担提供对应源码的义务。依据 LGPL-3.0 §4(d)，
在此向任何接收者提供 MaaFramework **v5.14.2** 精确版本的完整对应源码：

- 源码归档：<https://github.com/MaaXYZ/MaaFramework/archive/refs/tags/v5.14.2.tar.gz>
- 源码标签：<https://github.com/MaaXYZ/MaaFramework/tree/v5.14.2>
- 绑定包源码：同一仓库的 `@maaxyz/maa-node` 工程（版本 5.14.2）
- 构建说明：上游仓库该标签下的 CMake 工程与 `docs/` 构建文档；CapyAgent不附加补丁

该要约不指向“最新版”，只指向 v5.14.2。获取源码如遇困难，可在项目仓库
<https://github.com/xiaoqidaov2/capyagent/issues> 提出，由维护者提供同版本归档。

### 替换与重新链接

随包 DLL 位于安装目录 `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/`，
是可单独替换的共享库；CapyAgent不做哈希或签名校验来阻止替换。替换步骤与验证证据见
`LGPL-COMPLIANCE.md` 与 `LGPL-COMPLIANCE.json` 的 `replacementVerification`。

## npm 运行时依赖

| 包 | 版本 | 许可证 | purl |
|---|---|---|---|
| `zod` | 4.6.7 | MIT | pkg:npm/zod@4.6.7 |
| `partial-json` | 0.1.7 | MIT | pkg:npm/partial-json@0.1.7 |
| `openai` | 7.59.0 | Apache-2.0 | pkg:npm/openai@7.59.0 |
| `@maaxyz/maa-node` | 5.14.2 | LGPL-3.0 | pkg:npm/%40maaxyz/maa-node@5.14.2 |
| `@maaxyz/maa-node-win32-x64` | 5.14.2 | LGPL-3.0 | pkg:npm/%40maaxyz/maa-node-win32-x64@5.14.2 |
| `@earendil-works/pi-ai` | 1.8.0 | MIT | pkg:npm/%40earendil-works/pi-ai@1.8.0 |
| `@earendil-works/pi-schema` | 1.8.0 | MIT | pkg:npm/%40earendil-works/pi-schema@1.8.0 |
| `@earendil-works/pi-telemetry` | 1.8.0 | MIT | pkg:npm/%40earendil-works/pi-telemetry@1.8.0 |
| `@modelcontextprotocol/sdk` | 1.32.3 | MIT | pkg:npm/%40modelcontextprotocol/sdk@1.32.3 |
| `ajv` | 8.20.0 | MIT | pkg:npm/ajv@8.20.0 |
| `ajv-formats` | 3.0.1 | MIT | pkg:npm/ajv-formats@3.0.1 |
| `content-type` | 1.0.5 | MIT | pkg:npm/content-type@1.0.5 |
| `cross-spawn` | 7.1.2 | MIT | pkg:npm/cross-spawn@7.1.2 |
| `eventsource` | 3.0.7 | MIT | pkg:npm/eventsource@3.0.7 |
| `eventsource-parser` | 3.1.1 | MIT | pkg:npm/eventsource-parser@3.1.1 |
| `pkce-challenge` | 5.0.2 | MIT | pkg:npm/pkce-challenge@5.0.2 |
| `zod-to-json-schema` | 3.25.2 | ISC | pkg:npm/zod-to-json-schema@3.25.2 |
| `fast-deep-equal` | 3.1.3 | MIT | pkg:npm/fast-deep-equal@3.1.3 |
| `fast-uri` | 3.1.9 | BSD-3-Clause | pkg:npm/fast-uri@3.1.9 |
| `json-schema-traverse` | 1.0.0 | MIT | pkg:npm/json-schema-traverse@1.0.0 |
| `require-from-string` | 2.0.2 | MIT | pkg:npm/require-from-string@2.0.2 |
| `path-key` | 3.1.1 | MIT | pkg:npm/path-key@3.1.1 |
| `shebang-command` | 2.0.0 | MIT | pkg:npm/shebang-command@2.0.0 |
| `shebang-regex` | 3.0.0 | MIT | pkg:npm/shebang-regex@3.0.0 |
| `@babel/parser` | 7.29.18 | MIT | pkg:npm/%40babel/parser@7.29.18 |
| `@napi-rs/keyring` | 2.1.3 | MIT | pkg:npm/%40napi-rs/keyring@2.1.3 |
| `@napi-rs/keyring-win32-x64-msvc` | 2.1.3 | MIT | pkg:npm/%40napi-rs/keyring-win32-x64-msvc@2.1.3 |

Electron 45.6.1（MIT）随包分发；其 Chromium/Node 第三方许可证见安装目录
`LICENSES.chromium.html` 与 `LICENSE.electron.txt`。

## 渲染进程内联依赖

以下 npm 包由 Rollup 编译进 `dist/renderer/app.js`（单文件，安装包内不保留独立
包目录）。清单来自构建期模块图，bundle sha256 为
`d4c8f089024e4f169c10edba077a2b8107ca0d26a13be670c9b8cc1959d2acc9`；逐项版本、许可证与哈希见 `SBOM.json`
中带 `capyagent:bundledInto` 属性的组件。

| 包 | 版本 | 许可证 | purl |
|---|---|---|---|
| `@floating-ui/core` | 1.8.0 | MIT | pkg:npm/%40floating-ui/core@1.8.0 |
| `@floating-ui/dom` | 1.8.0 | MIT | pkg:npm/%40floating-ui/dom@1.8.0 |
| `@floating-ui/react-dom` | 2.1.9 | MIT | pkg:npm/%40floating-ui/react-dom@2.1.9 |
| `@floating-ui/utils` | 0.2.12 | MIT | pkg:npm/%40floating-ui/utils@0.2.12 |
| `@radix-ui/react-arrow` | 1.1.20 | MIT | pkg:npm/%40radix-ui/react-arrow@1.1.20 |
| `@radix-ui/react-collection` | 1.2.3 | MIT | pkg:npm/%40radix-ui/react-collection@1.2.3 |
| `@radix-ui/react-compose-refs` | 1.1.7 | MIT | pkg:npm/%40radix-ui/react-compose-refs@1.1.7 |
| `@radix-ui/react-context` | 1.3.2 | MIT | pkg:npm/%40radix-ui/react-context@1.3.2 |
| `@radix-ui/react-dialog` | 1.3.4 | MIT | pkg:npm/%40radix-ui/react-dialog@1.3.4 |
| `@radix-ui/react-direction` | 1.2.2 | MIT | pkg:npm/%40radix-ui/react-direction@1.2.2 |
| `@radix-ui/react-dismissable-layer` | 1.2.4 | MIT | pkg:npm/%40radix-ui/react-dismissable-layer@1.2.4 |
| `@radix-ui/react-dropdown-menu` | 2.2.4 | MIT | pkg:npm/%40radix-ui/react-dropdown-menu@2.2.4 |
| `@radix-ui/react-focus-guards` | 1.2.2 | MIT | pkg:npm/%40radix-ui/react-focus-guards@1.2.2 |
| `@radix-ui/react-focus-scope` | 1.3.4 | MIT | pkg:npm/%40radix-ui/react-focus-scope@1.3.4 |
| `@radix-ui/react-id` | 1.1.6 | MIT | pkg:npm/%40radix-ui/react-id@1.1.6 |
| `@radix-ui/react-menu` | 2.2.4 | MIT | pkg:npm/%40radix-ui/react-menu@2.2.4 |
| `@radix-ui/react-popper` | 1.4.3 | MIT | pkg:npm/%40radix-ui/react-popper@1.4.3 |
| `@radix-ui/react-portal` | 1.2.3 | MIT | pkg:npm/%40radix-ui/react-portal@1.2.3 |
| `@radix-ui/react-presence` | 1.1.13 | MIT | pkg:npm/%40radix-ui/react-presence@1.1.13 |
| `@radix-ui/react-primitive` | 2.2.3 | MIT | pkg:npm/%40radix-ui/react-primitive@2.2.3 |
| `@radix-ui/react-roving-focus` | 1.2.4 | MIT | pkg:npm/%40radix-ui/react-roving-focus@1.2.4 |
| `@radix-ui/react-slot` | 1.5.3 | MIT | pkg:npm/%40radix-ui/react-slot@1.5.3 |
| `@radix-ui/react-toggle` | 1.2.4 | MIT | pkg:npm/%40radix-ui/react-toggle@1.2.4 |
| `@radix-ui/react-toggle-group` | 1.2.4 | MIT | pkg:npm/%40radix-ui/react-toggle-group@1.2.4 |
| `@radix-ui/react-tooltip` | 1.4.4 | MIT | pkg:npm/%40radix-ui/react-tooltip@1.4.4 |
| `@radix-ui/react-use-callback-ref` | 1.1.7 | MIT | pkg:npm/%40radix-ui/react-use-callback-ref@1.1.7 |
| `@radix-ui/react-use-controllable-state` | 1.3.3 | MIT | pkg:npm/%40radix-ui/react-use-controllable-state@1.3.3 |
| `@radix-ui/react-use-effect-event` | 0.0.7 | MIT | pkg:npm/%40radix-ui/react-use-effect-event@0.0.7 |
| `@radix-ui/react-use-is-hydrated` | 0.1.5 | MIT | pkg:npm/%40radix-ui/react-use-is-hydrated@0.1.5 |
| `@radix-ui/react-use-layout-effect` | 1.1.6 | MIT | pkg:npm/%40radix-ui/react-use-layout-effect@1.1.6 |
| `@radix-ui/react-use-size` | 1.1.7 | MIT | pkg:npm/%40radix-ui/react-use-size@1.1.7 |
| `@radix-ui/react-visually-hidden` | 1.2.16 | MIT | pkg:npm/%40radix-ui/react-visually-hidden@1.2.16 |
| `@radix-ui/utils` | 0.0.5 | MIT | pkg:npm/%40radix-ui/utils@0.0.5 |
| `class-variance-authority` | 0.7.1 | Apache-2.0 | pkg:npm/class-variance-authority@0.7.1 |
| `clsx` | 2.1.1 | MIT | pkg:npm/clsx@2.1.1 |
| `detect-node-es` | 1.1.0 | MIT | pkg:npm/detect-node-es@1.1.0 |
| `get-nonce` | 1.0.1 | MIT | pkg:npm/get-nonce@1.0.1 |
| `react` | 19.3.1 | MIT | pkg:npm/react@19.3.1 |
| `react-dom` | 19.3.1 | MIT | pkg:npm/react-dom@19.3.1 |
| `react-remove-scroll` | 2.7.2 | MIT | pkg:npm/react-remove-scroll@2.7.2 |
| `react-remove-scroll-bar` | 2.3.9 | MIT | pkg:npm/react-remove-scroll-bar@2.3.9 |
| `react-style-singleton` | 2.2.3 | MIT | pkg:npm/react-style-singleton@2.2.3 |
| `scheduler` | 0.28.0 | MIT | pkg:npm/scheduler@0.28.0 |
| `tailwind-merge` | 3.7.3 | MIT | pkg:npm/tailwind-merge@3.7.3 |
| `tslib` | 2.9.1 | 0BSD | pkg:npm/tslib@2.9.1 |
| `use-callback-ref` | 1.3.3 | MIT | pkg:npm/use-callback-ref@1.3.3 |
| `use-sidecar` | 1.1.3 | MIT | pkg:npm/use-sidecar@1.1.3 |
| `zod` | 4.6.7 | MIT | pkg:npm/zod@4.6.7 |
| `zustand` | 5.1.0 | MIT | pkg:npm/zustand@5.1.0 |

## 原生组件

| 文件 | 版本 | 许可证 | 安装包内路径 |
|---|---|---|---|
| `fastdeploy_ppocr_maa.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/fastdeploy_ppocr_maa.dll` |
| `MaaAdbControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaAdbControlUnit.dll` |
| `MaaAgentClient.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaAgentClient.dll` |
| `MaaAgentServer.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaAgentServer.dll` |
| `MaaCustomControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaCustomControlUnit.dll` |
| `MaaFramework.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaFramework.dll` |
| `MaaGamepadControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaGamepadControlUnit.dll` |
| `MaaNode.node` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaNode.node` |
| `MaaNodeServer.node` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaNodeServer.node` |
| `MaaRecordControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaRecordControlUnit.dll` |
| `MaaReplayControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaReplayControlUnit.dll` |
| `MaaToolkit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaToolkit.dll` |
| `MaaUtils.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaUtils.dll` |
| `MaaWin32ControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaWin32ControlUnit.dll` |
| `onnxruntime_maa.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/onnxruntime_maa.dll` |
| `opencv_world4_maa.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/opencv_world4_maa.dll` |
| `MaaPluginDemo.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/plugins/MaaPluginDemo.dll` |
| `ViGEmClient.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/ViGEmClient.dll` |

其中 `onnxruntime_maa.dll` 来自 ONNX Runtime（MIT），`opencv_world4_maa.dll` 来自
OpenCV（Apache-2.0），`fastdeploy_ppocr_maa.dll` 来自 FastDeploy/PaddleOCR（Apache-2.0），
`ViGEmClient.dll` 来自 ViGEmClient（MIT）；均为 MaaFramework 官方 Windows 包内构建产物。

`DirectML.dll` 是 MaaFramework Windows 包的 GPU 推理组件，**不分发**；
打包时由 `files: !**/DirectML.dll` 排除，并由 `scripts/check/directml.mjs` 与
`scripts/accept/pilot.mjs` 复核。

## OCR 模型

| 文件 | 版本 | 许可证 | 安装包内路径 |
|---|---|---|---|
| `det.onnx` | ppocr_v3/zh_cn | Apache-2.0 | `resources/maa/ocr/det.onnx` |
| `keys.txt` | ppocr_v3/zh_cn | Apache-2.0 | `resources/maa/ocr/keys.txt` |
| `rec.onnx` | ppocr_v3/zh_cn | Apache-2.0 | `resources/maa/ocr/rec.onnx` |

模型来自 <https://github.com/MaaXYZ/MaaCommonAssets>（MIT）的 `OCR/ppocr_v3/zh_cn`，
底层为 PaddleOCR PP-OCRv3 模型（Apache-2.0）。ONNX 文件不入 git，由
`scripts/dev/fetch-ocr-models.mjs` 下载后随安装包分发。

## 自有代码

CapyAgent自有代码暂定 Apache-2.0（PRD §17：最终许可证在首次公开发布前确认）。
本声明不改变该待决项。
