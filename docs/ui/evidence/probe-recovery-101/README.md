# Issue #101 锁屏真机复测：探测后执行 recover

- 分支 `fix/101-probe-recovery`，基线 `origin/main` `e306f2f`，证据提交前的代码提交 `7fd05aa`。
- 构建：`npm run build` exit 0（2026-12-11 20:01 +08:00 前完成）；运行
  `electron dist/src/main/main.js --remote-debugging-port=9333`，数据根
  `%TEMP%\capyagent-101-e2e\data`（隔离）。
- 锁屏：Windows 10.0.26300，会话 1 全程 `WTSSessionInfoEx` `state=0 flags=1`
  （`lock-state.txt`）；未解锁、未发送 Ctrl+Alt+Del、未改动用户桌面。
- 目标：Slay the Spire 2 v0.107.1（`--rendering-driver opengl3`，窗口类 `Engine`），
  识别器 `none`（只用像素断言），`modelTimeoutMs: 120000`。
- 驱动：渲染进程 CDP 调用与界面相同的 `window.capyagent.invoke` 通道；没有在锁屏桌面上
  点击，也没有伪造页面状态。

## 结论

| 项 | 结果 | 关键证据 |
|---|---|---|
| 1. 主菜单 → GUI 绑定探测 → 恢复回主菜单 | **通过** | 探测 `verified` / `post_message`；`recovery = {attempted: true, recovered: true, strategy: "restore_click"}`；探测后手动截图红色返回箭头比例 0（主菜单） |
| 2. 运行 probe 从主菜单开始 | **通过** | `run-mxixm2dx-1` 的 `probe.completed` 同样带 `restore_click` 恢复成功；`post_message` 单次 accepted |
| 3. 模型点击 Settings 成功 | **通过** | 模型 `tap (0.394, 0.796)` → `action.dispatched` → `verify.completed` `observedChange: true`；运行以 `Done` 结束（goal assertion 由运行时判定为 true） |
| 4. 运行结束后的画面 | **通过** | `game-settings-after-model.png` 的 `#7b1b15` 比例 0.446（设置页左缘返回箭头） |

## 复现步骤与数据

1. 19:47:39 启动游戏，主菜单；帧 `ef94dcd782a69b954d468a3e0c1663caa2941b9551163ec2769d85b43b9d7266`。
2. 19:57:13 绑定窗口 `0x00E00B8E`（pid 11448），GUI 探测：
   - before `86f8e317…`（主菜单），after `37e2d031…`（设置页，红色返回箭头出现）；
   - `recovery` 恢复点击 `restorePoint (0.046, 0.727)`，点击后画面再次变化，
     `recovered: true`；
   - 恢复后独立截图 `game-main-menu-after-bind.png`：红色箭头比例 0。
3. 19:57:55 提交运行 `run-mxixm2dx-1`（explore，1 步预算 2 步）：
   - `probe.completed` 的 recovery 同为 `restore_click: recovered`；
   - 11:58:59 模型返回 `tap`，目标 `(0.394, 0.796)`；
   - 11:59:00 `action.dispatched`，11:59:02 `verify.completed` `observedChange: true`；
   - 11:59:02 `run.ended` `terminal: "Done"`，`steps: {total: 1, succeeded: 1}`，
     `modelCalls: 1`，`budget.durationMs: 66168`。
4. 运行结束后截取 `game-settings-after-model.png`：设置页；红色箭头比例 0.446。

## 调试记录（非代码失败）

第一次运行 `run-mxixbzny-1` 使用了错误的 goal assertion 点 `(0.05, 0.2)`，设置页实际
红色箭头在 `(0.046, 0.727)` 一带，断言始终 false，运行按 2 步预算结束（`BudgetExhausted`）。
把 goal assertion 改成与探测目标相同的 ratio 区域（`x 0..0.09, y 0.66..0.76, ratio 0.02`）
后，`run-mxixm2dx-1` 一次通过。该失败来自测试配置，不是 #101 的恢复逻辑；证据只采用
修正后的运行。

## 文件

- `probe-bind.json`：GUI 绑定探测结果（含 recovery、前后帧哈希、attempts）。
- `run-events.json`：`run-mxixm2dx-1` 的报告与 19 条事件。
- `runtime-config.json`：隔离数据根的 `gui-runtime.json`（密钥只含路径，不含内容）。
- `game-main-menu-after-bind.png`：绑定探测恢复后仍在主菜单。
- `game-settings-after-model.png`：模型点击 Settings 后运行结束时的设置页。
- `lock-state.txt`、`build-info.txt`。

## 未验证 / 限制

- 桌面级截图在锁屏下是 DWM 的旧帧，未用作证据；本次证据是游戏窗口帧（`frame_pool`）
  与主进程 IPC 返回。
- 未在 GUI 窗口内点击（锁屏）；能力读取、绑定与运行提交都走渲染进程 IPC。
- 运行只证明“从主菜单探测成功 + 模型打开 Settings”，未验证后续完整任务目标。
