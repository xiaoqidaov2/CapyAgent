# Checkpoint 与恢复运行

CapyAgent 0.2.0 候选支持在进程被杀或重启后，从最新 checkpoint 重建同一个 `runId`，而不是从头重跑。适用 Windows 10/11 x64；恢复门只信任重新观察到的画面与完整账本，不复用旧帧或旧授权。

## 恢复保证

- **先重新观察**：恢复门调用设备截图，再按入口断言校验当前画面；绝不复用 checkpoint 里的旧帧。
- **不重复动作**：`replay`/`rerun` 由 `budget.stepsUsed` 跳过已提交轮次；`explore` 从新观察重新决策，不重发 checkpoint 之前的输入。
- **用量续接**：步数、token、费用从 checkpoint 的账本继续累计；时长扣除暂停时间后从原 `startedAt` 续算，不重置。
- **Trace 新分段**：新进程第一条 Trace 步骤带 `resumedFrom`（checkpoint 的 `traceSeq`），`run.started` 事件同样带 `resumedFrom`；Trace 只追加，不改写。
- **待确认副作用阻断**：`pendingSideEffects` 中存在 `confirmation: "pending"` 时，恢复返回 `RUN_RESUME_BLOCKED`，不截图、不启动、不写 Trace、不重发输入。
- **完整性校验**：checkpoint 的 `schemaVersion`、mode/workflowRef、`ledgerHash`（账本规范化 JSON 的 sha256）与 Trace 连续性必须匹配。账本或 Trace 对不上返回 `STORE_CHECKSUM_MISMATCH`；版本、mode 或 workflowRef 对不上返回 `WORKFLOW_CHECKPOINT_MISMATCH`。两种都在发输入前停止。

每提交一轮都会原子写 `<dataRoot>/checkpoints/<runId>/<seq>.json`，并追加同一轮 Trace；未知版本只读隔离，不在运行中改写。

## CLI

```bash
node dist/src/cli/index.js run --resume <runId> \
  --executable <path> --game-profile <file> \
  --goal <same goal> --goal-assertion <same json> \
  --data-root <same dir> --host-integrity <level>
```

- `--resume <runId>` 必须配合与原运行相同的数据根、目标与断言；否则恢复门因 workflowRef/模式不符或 Trace 缺失而拒绝。
- 计数仅用于展示和对账，不因恢复前的步数、时长、Token 或费用停止任务。
- `mode` 取自 checkpoint（`explore`/`record`/`replay`）；`record`/`replay` 仍需原来的 `--trace-in`。CLI 不重建 `rerun`（由 GUI 解析已发布 Workflow 后重建）。
- 退出码与普通运行一致：`Done` 为 0，其余为 1；错误码打印在 stderr。

### Work 模式

```bash
node dist/src/cli/index.js work --resume <runId> \
  --workspace <same dir> --goal <same goal> --session <same id> \
  --data-root <same dir> --allow-root <same roots> [--allow-dangerous] ...
```

- work checkpoint 没有窗口环境：`envFingerprint` 是 `sha256(stableStringify(workspace))`。恢复门先重新跑工作区预检（允许根存在且可写、`cwd` 在根内），再比较该摘要；不一致返回 `WORKFLOW_CHECKPOINT_MISMATCH`，不进入决策。
- 版本、模式（必须是 `work`）、`ledgerHash`、Trace 连续性与待确认副作用使用同一恢复门；失败时分别返回 `WORKFLOW_CHECKPOINT_MISMATCH`、`STORE_CHECKSUM_MISMATCH` 或 `RUN_RESUME_BLOCKED`，都不追加新的 Trace 步骤。
- `--resume` 必须带原运行的 `--workspace`、`--data-root`、`--session`、允许根与目标；目标与中断轮次不一致返回 `CONTRACT_PARAM_INVALID`。恢复成功会闭合原轮次的会话记录，不新增重复目标项。
- 已用步数、token、费用与时长从 checkpoint 续接。

## GUI

`capyagent:run:resume` 区分两条路径：

| 场景 | 回执 `kind` | 行为 |
| --- | --- | --- |
| 运行仍在内存中且处于 `Paused` | `continued` | 解除暂停锁，从暂停点继续 |
| 进程重启后没有活跃运行 | `rebuilt` | 读磁盘 checkpoint、重新绑定并观察，异步启动新循环 |

`run:resume` 可带 `fromCheckpoint: true` 明确要求重建；活跃运行收到该标志返回 `CONTRACT_PARAM_INVALID`，提示先停止。重建回执带 `resumedFrom`，界面提示「已从检查点重建：续接 Trace #N」。待确认副作用在两条路径都返回 `RUN_RESUME_BLOCKED`。

重启后的 GUI 由 `session:open` 的 `runs[].recovery` 驱动：未终止运行带 `available`、`resumedFrom`、`pendingSideEffects` 与 `blockedReason`。渲染层只在 `available` 且没有待确认副作用时启用「从检查点重建」；没有 checkpoint、checkpoint 损坏、record/replay 未接线都在卡上直接标明并禁用按钮。点击后发 `run:resume { fromCheckpoint: true }`，成功先收起恢复卡并显示续接点，再从新分段的 `run.started` 开始应用事件；同一 `runId` 的重建在途时按钮置忙，不重复派发。

## 证据

- `test/integration/checkpoint-resume.test.ts`（explore）与 `test/integration/work-checkpoint-resume.test.ts`（work）：子进程跑到第 2 步后 `process.exit(23)`；新进程读 checkpoint 恢复并完成，Trace 第 3 步带 `resumedFrom: 2`；恢复后的 `action.dispatched` 只有 `step-003`/`step-004`；篡改账本、pending 副作用、模式/版本不符分别在写 Trace 之前失败并返回对应错误码；work 另测 workspace 指纹不符与 Trace 长度不变。
- `test/cli/work-cli.test.ts`：真实子进程在恢复后只保留一个目标项与一条结论。
- 0.2.0 候选的 T29 场景 W09 会从安装版再次验证崩溃/重启/关窗交错；在 T29 完成前该场景状态为待实测。
