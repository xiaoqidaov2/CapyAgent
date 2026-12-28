# LGPL-3.0 合规与替换说明（G4）

本文件说明CapyAgent如何满足 MaaFramework 的 LGPL-3.0 分发义务。机器可读记录是
`LGPL-COMPLIANCE.json`；逐文件哈希在 `BUILD-INFO.json`；第三方声明在
`THIRD_PARTY_NOTICES.md`。

## 1. 分发形式

- 组件：MaaFramework **v5.14.2**（`@maaxyz/maa-node` 5.14.2 的 Windows x64 平台包）
- 形式：`bundled_binary`，随安装包分发未修改的官方二进制
- 链接：`dynamic_link`。`MaaNode.node`（N-API 绑定）在运行时动态加载
  `MaaFramework.dll` 及其同级 DLL；CapyAgent主程序不静态链接 MaaFramework
- 进程：Electron 主进程内加载（`in_process`）
- 修改：无。CapyAgent未改源码、未打补丁、未重编译

## 2. 文件位置

```
<安装目录>/resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/
  MaaFramework.dll
  MaaToolkit.dll
  MaaUtils.dll
  MaaWin32ControlUnit.dll
  ...
  MaaNode.node
```

这是唯一规范加载路径。`resources/maa/` 放 OCR 模型、许可证与来源说明，不再复制
一份 DLL：同一份二进制出现两个位置会让“替换的是哪一份”无法回答。

TRD §8.7 的 `resources/maa/` 行按此实现：模型、许可、来源说明在该目录；Maa 二进制
由 npm 绑定包的 `app.asar.unpacked` 目录承载，二者都在安装包的 `resources/` 下，
且都可被用户替换。

## 3. 许可证文本与声明

| 义务 | 位置 | 状态 |
|---|---|---|
| GPL-3.0 全文 | `LICENSES/GPL-3.0.txt` | 随包 |
| LGPL-3.0 全文 | `LICENSES/LGPL-3.0.txt` | 随包 |
| 使用 MaaFramework 的显著声明 | `THIRD_PARTY_NOTICES.md`、`resources/maa/README.md` | 随包 |
| 不限制修改与调试逆向 | `THIRD_PARTY_NOTICES.md` 明示 | 随包 |
| 界面版权声明 | 运行界面未显示版权声明，该条件不触发（PRD §14 的条件句） | 不适用 |
| Installation Information | 首版不包含 GPL-3.0 覆盖的 User Product 组件 | 不适用 |

## 4. 对应源码（LGPL-3.0 §4(d)）

CapyAgent因分发 MaaFramework 二进制而承担源码提供义务，在此给出**精确版本**的书面要约：

- 源码归档：<https://github.com/MaaXYZ/MaaFramework/archive/refs/tags/v5.14.2.tar.gz>
- 源码标签：<https://github.com/MaaXYZ/MaaFramework/tree/v5.14.2>
- 构建说明：该标签下上游 CMake 工程与 `docs/` 构建文档；CapyAgent不附加补丁
- 获取协助：<https://github.com/xiaoqidaov2/capyagent/issues>

要约只指向 v5.14.2，不指向 `latest`。完整文本见 `THIRD_PARTY_NOTICES.md`。

## 5. 替换验证（可复现）

脚本：`scripts/accept/replace-check.mjs`，在打包产物上执行，不碰源码树。

```bash
npm run package                 # 先产出 dist-gui/win-unpacked 与 NSIS 安装包
node scripts/accept/replace-check.mjs
```

步骤与判据：

1. 原样 `CapyAgent.exe --smoke` → 退出 0，Maa 版本可读；
2. 用 `node_modules/@maaxyz/maa-node-win32-x64/MaaFramework.dll` 同版本副本覆盖
   产物内 DLL → 哈希一致，冒烟仍退出 0；
3. 用同长度垃圾字节覆盖同一路径 → 冒烟**必须失败**（证明运行时确实加载该文件，
   不是静态链接或缓存了别处的副本）；
4. 还原备份 → 冒烟恢复退出 0。

结果写入 `compliance/replacement-verification.json` 并嵌入
`LGPL-COMPLIANCE.json` 的 `replacementVerification`。`npm run accept:pilot`
会核对：记录状态为 `passed`、原始哈希与 `BUILD-INFO.json` 一致、四次冒烟退出码
符合预期。

实际执行结果（2026-12-10，本机 Windows 11 26300；`npm run package`）：

| 步骤 | 退出码 | Maa 版本 |
|---|---|---|
| 原样 | 0 | 5.14.2 |
| 同版本替换 | 0 | 5.14.2 |
| 垃圾字节 | 1（`DEVICE_MAA_LOAD_FAILED`） | — |
| 还原 | 0 | 5.14.2 |

原始与替换副本 sha256 相同：
`339a933a2c10286acccd9eec4b2bb8d9ae80d25ab3dcb29959322a41f8c318b2`。
垃圾字节覆盖后冒烟失败，证明运行时确实加载该路径的 DLL，而不是静态链接或
缓存了别处的副本。原始证据见 `compliance/replacement-verification.json`。

## 6. 未关闭事项

- `onnxruntime_maa.dll`、`opencv_world4_maa.dll` 是否为 MaaFramework 定制构建，
  上游未给出逐项构建说明；当前按“Maa 官方 Windows 包内构建产物”记录，不声称更多。
- 本记录是工程发布检查，不替代发布前法律复核。
- PRD §17 的最终许可证（自有代码 Apache-2.0）仍待首次公开发布前确认。
