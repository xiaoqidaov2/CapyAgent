# Issue #82 真机走查：work 会话投影

2026-12-11，Windows 10.0.26300，`fix/82-work-session-projection` 打包版
`dist-gui/win-unpacked/CapyAgent.exe`（electron-builder `--dir`），真实 OpenAI 兼容端点
（本机 `127.0.0.1:3425` 转发；API key 只由主进程读取，未在界面或本文出现）。

**隔离环境**：`%TEMP%\capyagent-82-e2e\data`（全新数据根）、
`%TEMP%\capyagent-82-e2e\workspace`（最小 `package.json`，`test` 只打印 `e2e ok`）。
模型预算 12 步；未绑定游戏窗口，只走 work。

## 步骤与结果

| 步骤 | 观察 | 截图 |
|---|---|---|
| 首轮提交「读取 package.json」 | 左栏会话数 1、标题出现、运行卡完成 | `82-first-submit.png` |
| 第二轮同会话提交 | 仍 1 个会话；`sessions.json` 同一 `sessionId` 下 2 个 run | `82-two-rounds.png` |
| 展开证据 | 显示 `step-001 · readFile` 与文件内容摘要，提示“完整结果在 artifact” | `82-reuse-third-round.png` |
| 重启应用 | 左栏仍 1 个会话；两轮已完成运行卡只读重建，展开证据仍可读 | `82-restart-evidence.png` |
| 重启后第三轮提交 | 仍复用 `ses-mxiluifr-1`，run 数 3，左栏状态「已完成」 | `82-reuse-third-round.png` |

重启后 `sessions.json` 摘要：

```json
[
  {
    "sessionId": "ses-mxiluifr-1",
    "runs": 3,
    "runIds": ["run-mxiluifs-1:Done", "run-mxilx9k9-2:Done", "run-mximadwc-1:Done"],
    "lastRun": { "terminal": "Done" }
  }
]
```

## 实现要点

- `applySessionView` 之前把 `sessions` 覆盖为单条后又用旧 state 展开，导致会话列表被清空；
  现改为按 `sessionId` 合并（`updatedAt` 旧的摘要不覆盖新的），并正确设置当前会话。
- 首轮提交后 `session:open` 立即投影；第二次提交由当前 work 会话带 `sessionId` 续用。
- 运行结束先刷新一次会话列表，600ms 后再刷一次，拿到 `finishRun` 落盘后的终止摘要。
- 新增 `capyagent:run:evidence`：只读 Trace，最多最近 20 步，只回 `ToolResult.summary`、
  动作、状态、副作用与耗时；完整 artifact 不进 IPC。
- `session:open` 的 `RunSummary` 对已终止运行附带冻结预算、终止原因与错误码；
  渲染层用它们重建只读卡；未终止运行仍走 #62 的 `recovery` 恢复卡。
- 卡片 `flex-shrink: 0`，避免滚动容器把展开的证据区裁掉。

## 验证

- `npm run verify` exit 0：936 tests pass、lint/typecheck/boundaries/faults/reports/directml 全过。
- `test/renderer/work-session-projection.test.ts`：提交后 `session:open` 过 IPC 契约、左栏/标题可见、
  第二轮复用会话、重启后已完成卡只读且带冻结预算、旧空列表不清会话。
- `test/renderer/run-card.test.ts`：重启卡展开证据显示 `stepId`/`actionKind`/摘要/截断提示。
- `test/renderer/recovery-card.test.ts` 6 例保持通过：未完成运行仍显示恢复卡。
- `npm run build:gui` 产物可启动；`gui-package` 在既有 SBOM 缺口
  （`@floating-ui/core has no node_modules path`）处 exit 1，与 #82 改动无关。
