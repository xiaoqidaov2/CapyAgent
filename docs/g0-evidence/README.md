# G0 选型验证结论

参考游戏：**杀戮尖塔2 / Slay the Spire 2 v0.107.1**（Godot 4，单机回合制卡牌）
窗口：`Engine` 类，客户区 1922×1080，截图空间 1281×720，DPI 96
启动：`launch_vulkan.bat`（`--rendering-driver vulkan`）

**D3D12 在本机 R9 200（2 GB 显存）上必崩**：`DXGI_ERROR_DEVICE_HUNG` / `0x887a0006`。Vulkan 正常。

## 逐项结果

| 项 | 状态 | 结论 |
|---|---|---|
| G0-0 参考任务 | ✅ | 单机回合制，满足 PRD §2.2 七条 |
| G0-1 截图有效 | ✅ | `frame_pool`，1281×720，约 250 ms，界面切换哈希改变 |
| G0-2 点击 + 后置断言 | ✅ | 主菜单 → 设置 → 返回；战斗内点牌 → 点敌人，能量 3→2、手牌 5→4、敌人 46→40 |
| G0-3 ≥2 种后台输入 | ✅ | `post_message`、`send_message_with_window_pos` 均被接受且零副作用 |
| G0-4 版本锚定 | ✅ | Maa v5.14.2 / 绑定 5.14.2，四段可读 |
| G0-5 anchored_touch | ✅ | 可用但改动 z_order/layered/opacity，不作首选 |
| G0-6 Electron 打包 | ✅ | 2026-12-09 Issue #27 补齐：`win-unpacked/CapyAgent.exe --smoke` 加载 Maa 5.14.2 / pi-ai 1.8.0，退出码 0（`G0-6.json`） |
| G0-7 进程退出捕获 | ✅ | 窗口消失映射 `DEVICE_WINDOW_LOST`；宿主崩溃隔离推迟到 G1 |
| G0-8 LGPL 草案 | ✅ | `compliance/maa-files.json` 为 20 个文件清单（含 `DirectML.dll`，已排除分发）；`compliance/LGPL-COMPLIANCE.json` 的 `distributedFiles` 为 18 |
| G0-9 探测副作用 | ✅ | 前两种方式零副作用，光标未移动 |

**10 项通过，0 推迟，0 失败。**

## 三条必须带入后续阶段的实测结论

1. **出牌需要前台输入。** 选中卡牌后游戏在右侧弹出放大预览，正好盖住敌人；后台点击落在预览上等于取消选择。后台 `post_message` 只适用于菜单、地图、End Turn 这类无遮挡目标。
2. **焦点只对前台模式是前置条件。** 焦点被其他窗口占用时后台 `post_message` 仍能送达；把焦点当作所有方式的门槛会误报 `not_sent`，Loop 重试会重复输入。依据见 `focus-guard.json`（Issue #20 的 A/B 观察）。
3. **发送前必须检查目标遮挡。** 同进程 UI（预览层、弹窗）遮挡目标时，后台点击失效。

以上三条已写入 TRD §6.4。

## 裁定的待决项

**设备宿主形态（TRD §6.11-1）**：G0 采用**进程内原生绑定**，`utilityProcess` 推迟到 G1 有 Electron 壳时再拆。

理由：已实测跑通的 `WindowsDevice` 就是进程内形态；为一个还不存在的壳提前拆进程只会放大 G0 失败面。代价是 G0-6 与宿主崩溃隔离当时顺延到 G1，已在证据里标注。

**G0-6 已补齐（2026-12-09，Issue #27）**：`win-unpacked/CapyAgent.exe --smoke` 加载 Maa 5.14.2 / pi-ai 1.8.0，退出码 0；`docs/g0-evidence/G0-6.json` 状态为 `passed`。

## 证据

`docs/g0-evidence/`：`G0-0.json` … `G0-9.json`、`game-profile.json`、`probe-result.json`、`probe-modes.json`、`focus-guard.json`、`summary.json`。

原始截图不入库（含游戏画面），仅保留哈希与结论。
