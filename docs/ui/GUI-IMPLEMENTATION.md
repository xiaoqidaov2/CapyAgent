# CapyAgent GUI · 首版实现对照（G1 / Issue #14；#42 次级入口）

- 依据：`docs/ui/DESIGN.md` v0.2、`docs/TRD.md` v1.10 §7、`docs/PRD.md` v2.9 §11.1、§14。
- 范围：三栏壳、三张卡片、IPC 白名单与 preload、令牌落地。示例数据仅用于评审，不接真实设备与模型。
- 状态：v0.2 实现说明；次级入口（资产/版本/日志/设置）与左栏 Workflow 列表见 §7。与设计稿的差异见 §5。

## 1. 文件落点

| 关注点 | 文件 |
|---|---|
| 主进程（窗口、安全默认值、单实例锁） | `src/main/main.ts` |
| IPC 路由（白名单注册 + 入口/出口校验） | `src/main/ipc/router.ts`、`src/main/ipc/validate.ts` |
| preload（contextBridge，只暴露白名单） | `src/main/preload.ts` |
| 首版示例服务与数据 | `src/main/services/demo-service.ts`、`demo-fixtures.ts` |
| 三栏壳 | `src/renderer/App.tsx` |
| 三张卡片 | `components/RunCard.tsx`、`CandidateCard.tsx`、`ConfirmCard.tsx` |
| 对话流、输入区、右栏、弹窗 | `components/Conversation.tsx`、`Composer.tsx`、`RightRail.tsx`、`Dialogs.tsx` |
| shadcn 基础件 | `components/ui/{button,badge,toggle-group,dialog,dropdown-menu,tooltip}.tsx` |
| Portaled DOM 测试 | `test/renderer/{jsdom-env,dom-setup,dom}.ts`、`test/renderer/*-dom.test.ts` |
| 状态容器 | `state/gui-store.ts`（zustand）、`state/app-reducer.ts`（纯 reducer） |
| 状态归并（纯函数） | `state/gui-reducer.ts` + 既有 `state/stores.ts`、`state/apply-run-event.ts` |
| 左栏与联合搜索 | `components/LeftRail.tsx`、`state/rail-filter.ts` |
| 次级入口 Sheet | `components/Sheet.tsx`、`AssetSheet.tsx`、`SettingsSheet.tsx`、`LogsSheet.tsx` |
| 日志只读读取（围栏 / 上限） | `src/core/logs/log-reader.ts` |
| 令牌 | `styles/tokens.css`（值）、`styles/app.css`（组件皮肤） |
| 文案 | `i18n/zh-CN.ts` |

## 2. 令牌对照

现行颜色、字号与几何见 [DESIGN.md §2](DESIGN.md#2-设计令牌)，实际值由 `src/renderer/styles/tokens.css` 提供。`test/renderer/contrast.test.ts` 核对令牌与正文/边界对比度。

动效：`prefers-reduced-motion` 下动画与过渡时长归零（§8）。

## 3. 三张卡片的事件绑定

渲染进程只用既有纯函数 `applyRunEvent()` 折叠事件；下表是「哪个 `RunEvent` 改哪张卡的哪个字段」。`apply-run-event.ts` 已有测试覆盖幂等/缺口语义，本表只列界面可见结果。

| RunEvent | 运行状态卡 | Candidate 卡 | 危险动作确认卡 |
|---|---|---|---|
| `session:open.runs[].recovery` | 未终止运行建「已中断」卡：显示开始时间与 `resumedFrom`；`available` 且无待确认副作用时出现「从检查点重建」 | — | 已有 live 快照的 run 不覆盖 |
| `run.started` | 新建卡：状态「运行中」、执行对象（`id@version` 或「模型探索」）、模式徽标、累计用量归零（费用 `null` → 「—」）；重建分段显示「续接 Trace #N」并收起恢复卡 | — | — |
| `probe.completed` / `context.assembled` | 无可见变化（阶段由 `run.state` 推进） | — | — |
| `run.state` | 七步进度条下标推进；`Paused`/`AwaitingAuthorization`/`CorrectionPending`/`PendingSideEffectConfirmation` 不推进，保留最后主阶段 | — | — |
| `observe.completed` | 记录 `lastFrameSha256`（证据区显示当前帧哈希） | — | — |
| `decision.ready` | 当前步骤行：`stepId`、动作类型、副作用等级、第 N 次尝试；动作摘要缓存供危险卡使用 | — | — |
| `guard.rejected` | 护栏拒绝计数（证据区） | — | — |
| `authorization.required` | 状态转「等待授权」，停止入口保留 | — | **建卡**：按 `authId` 唯一；动作摘要（来自同 `stepId` 的 `decision.ready`）、`dangerous` 徽标、版本绑定、`aria-live="assertive"` |
| `action.dispatched` | 当前步骤标「已发送输入」 | — | — |
| `verify.completed` | 当前步骤尝试次数取权威值；失败计数 +1 | — | — |
| `no_progress.detected` | 黄色提示条：窗口步数与重复次数 | — | — |
| `side_effect.interrupted` | 红色阻断条替换进度条：步骤号 + 「确认前不会重试」；`canConfirmSideEffect` 置真 | — | — |
| `checkpoint.written` / `budget.updated` | 原位更新累计步数、时长、Token 和费用，不设任务上限 | — | — |
| `model.called` | 模型调用计数 | — | — |
| `run.ended` | 冻结：终止态徽标 + 原因码 + 报告入口；停止消失，出现「再次复跑 / 生成修复 Candidate / 诊断导出」 | — | **失效**：待确认卡转「授权已失效 · 运行已结束」，按钮禁用 |

Candidate 卡不是 `RunEvent` 驱动，而是 `CandidateView` 驱动：

| 输入 | 卡片字段 |
|---|---|
| `candidate:get` / `session:open` 的 `candidates[]` | 头部类型/来源/版本链/状态；`badges` 逐项徽标；`proposed.steps` 中 `dangerous` 计数；`diff` 分组（`+ ~ !`）；`evidence[]` 可用性；`validation` 通过率；`uncertainty.length` |
| `publishBlockers[]` 非空 | 发布按钮禁用 + 阻塞明细可见 |
| `candidate:publish` 回执 | 转「已发布」只读 + 发布时间；`canRerun` 打开 |
| `candidate:reject` 回执 | 转「已拒绝」只读 + 拒绝原因 |
| `candidate:edit` 回执 | 旧卡标「由新候选生成」，新卡随后由 `candidate:get` 填充 |

危险卡状态机：`pending → approved | denied | invalid`。`invalid` 由状态层在 `run.ended`、版本变化、摘要不匹配时置入；组件只显示原因，不自行推断。

## 4. IPC 与安全

- 通道：`IPC_INVOKE_CHANNELS` 36 条全部注册（另有 2 条事件通道），注册函数由 `main.ts` 传 `ipcMain.handle`；`CHANNEL_METHOD` 的类型保证每个通道都有服务落点。
- 入口：`validateInvokeRequest()`（通道白名单 + `ipcRequestSchema` + 通道 request schema）；出口：`validateInvokeResponse()`（`ipcResultSchema` + response schema）。
- 失败一律回契约错误信封；异常只记主进程日志，响应里不带堆栈（NFR-06）。
- preload：`contextIsolation: true`、`sandbox: true`；不暴露 `ipcRenderer`；通道清单用 type-only 的通道名做双向穷尽检查，契约增删通道会编译失败。
- 窗口：`nodeIntegration: false`、`webSecurity: true`、拒绝外部导航与新窗口、拒绝权限请求；CSP 写在 `index.html`（`connect-src 'none'`）。
- 渲染进程只 import React/react-dom、shadcn 基础件、zustand 与 type-only contracts；`import-boundaries` 检查全部源码文件 0 违规。

## 5. 与设计稿的差异（实现决定）

本表同时登记 PRD/TRD 明确要求、但实现尚未落地的项；未在此表出现的差异按缺陷处理。

| # | 设计稿 / 要求 | 实现 | 原因与状态 |
|---|---|---|---|
| 1 | 组件映射 shadcn/ui（Radix + Tailwind）；PRD §14 列为 G4 组件 | **已迁移（#43 阶段 B）**：Dialog（发布/中断/编辑、运行配置、定时任务、窗口选择）、DropdownMenu（运行卡「更多」）、Tooltip（标题栏与运行卡图标按钮）改用 Radix 基础件；Button/Badge/ToggleGroup 此前已迁；Sheet 仍是手写侧栏（非模态 Dialog） | Radix/CVA/clsx/tailwind-merge 自 #56 起由 electron-vite（Vite/Rollup）在构建期打包，不再依赖手写模块注册表；Portaled 内容用 jsdom + react-dom/client 测试（`test/renderer/dom.ts`），覆盖打开、焦点陷阱、Esc、键盘导航与焦点归还。Radix 的 `use-layout-effect` 在模块求值时读取 `document`，DOM 测试必须先 import `dom-setup.ts`。令牌与 v0.2 像素不变 |
| 2 | 卡片视觉 | 8px 圆角 + 1px 描边；无阴影 | 仅 Sheet、Dialog、Menu 等浮层用轻阴影 |
| 3 | 自绘 36px 标题条 | 不画标题条，中栏标题栏 48px 是应用内容 | TRD §7.1 使用系统原生标题栏 |
| 4 | 右栏可折叠 48px | 断点与折叠宽度按令牌实现，折叠状态由 `uiStore.rightCollapsed` 控制 | 与 §3.1 一致 |
| 5 | 资产/版本/日志/设置 Sheet；PRD §11.1 要求它们作为次级入口从左栏或右栏进入 | **已实现（#42）**：左栏底部四个入口；资产/版本双栏 Sheet、设置 Sheet、只读日志 Sheet。资产/版本复用 `asset:list/versions`，设置复用 `settings:get/set`，日志新增 `logs:list/read`（路径围栏 + 1 MiB 上限 + 行数上限） | 四态（加载/失败/空/成功）与重试齐备；日志无清空/写入通道。`docs/LOGS.md` 记录围栏与上限 |
| 6 | 帧缩略图 | 证据区显示缩略图 | `capyagent-frame://` 已落地；Candidate 证据与运行卡当前帧都走协议 URL，缺失时仍显示哈希占位 |
| 7 | 录制控制条 | 已实现：模式切换、录制条（recordingId / Trace / 首帧提示）、停止回执、刷新恢复（`components/RecordingBar.tsx`） | TRD §7.12 #11 已定稿并接线 |
| 8 | 状态管理 zustand；PRD §14 与 TRD §7.8 均指定 | **已迁移（#43 阶段 C）**：`state/gui-store.ts` 的 zustand store 持有 `GuiAppState`，`state/app-reducer.ts` 保留原 `AppAction` 与纯 reducer；`App` 只订阅 `store.app` / `store.dispatch`，不再持有 `useReducer` | 行为与旧容器一致（`test/renderer/gui-store.test.ts` 逐步对照 reducer）；变更动作保持原引用，订阅者不重渲染。跨窗口事实仍只来自 IPC，store 不复制主进程数据成第二事实源 |
| 9 | 构建 electron-vite；PRD §14 与 TRD §8.7 均指定 | **已实现（#56）**：`electron.vite.config.ts` 接管 main（`dist/src/main/main.js`，ESM 单文件）、preload（`dist/preload/main/preload.cjs`，CJS）与 renderer（`dist/renderer/index.html` + `app.js` + `assets/*.css`）；`scripts/build/prepare-gui.mjs` 与手写模块注册表删除，Tailwind 仅保留 `scripts/build/tailwind.mjs` 生成 utilities | `npm run build` = `tsc`（CLI/Node 侧）+ Tailwind + `electron-vite build`；`build:gui`/`package`/`dev:gui`/`start:gui` 路径与行为不变。渲染层仍是独立 `<script src>`（ES 模块脚本），不 eval；CSP 与 `sandbox`/`contextIsolation` 未改 |
| 10 | 左栏「会话与 Workflow 列表、搜索」；PRD §11.1 明确要求 | **已实现（#42）**：左栏列出已发布且为当前版本的 Workflow（id@version），搜索框同时过滤会话与 Workflow；点击 Workflow 进入复跑并选中该版本 | 只读取 `asset:list` + `asset:versions`，渲染层不补造条目；失败显示错误与重试 |

## 6. 复现

```bash
npm run verify      # lint + typecheck(3 份 tsconfig) + boundaries + directml + node --test
npm run build:gui   # electron-vite 构建 → electron-builder --dir → dist-gui/
npm run dev:gui     # 构建后用真实服务启动窗口（示例数据用 npm run dev:gui:demo）
```

- `electron.vite.config.ts`：main → `dist/src/main/main.js`（ESM，`repoRoot` 仍由 `dist/src/main` 上溯三层）；preload → `dist/preload/main/preload.cjs`（`sandbox: true` 只接受 CJS）；renderer → `dist/renderer/index.html` + `app.js` + `assets/*.css`。
- 渲染层由 Vite/Rollup 打包成单文件，`index.html` 仍是 `<script src="./app.js">`（ES 模块脚本；不内联、不 eval）。源码入口为 `src/renderer/index.html` 的 `./main.tsx`，CSS 依次为 `styles/tokens.css`、`styles/app.css`、`styles/tailwind.generated.css`（Tailwind CLI 生成，构建中间物）。
- 旧 `scripts/build/prepare-gui.mjs` 的模块注册表与 preload/CSS 手工复制已删除；`tsconfig.build.json` 不再产出 `src/main/main.ts` 与 `src/renderer/**`，两份 `tsconfig.*` 仅用于 typecheck。
- 示例数据经主进程出口 Zod 校验，因此也是「渲染层看到的载荷」的形状证明。

## 7. G4 手动走查：次级入口与左栏（Issue #42）

前置：`npm run dev:gui:demo`（示例数据）或真实服务并至少有一个已发布 Workflow。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 点左栏「资产」 | Sheet 从右滑出；列为真实资产（id、类型、当前版本、状态）；点一行，右栏加载该资产版本与状态 |
| 2 | 点左栏「版本」 | 同一个 Sheet 打开并显示版本栏；选资产后版本列表可见「当前」标记 |
| 3 | 断开主进程或删掉数据根后重开资产 Sheet | 显示错误码与「重试」，不显示「资产库为空」；恢复后重试出真实列表 |
| 4 | 点左栏「日志」 | 列出 `settings-audit.jsonl`、Trace 等登记文件；选中后显示末尾行；顶部「只读」，没有清空按钮 |
| 5 | 在数据根放一个 >1 MiB 的 `skill-selection.jsonl`，读取它 | 返回 `LOG_FILE_TOO_LARGE`；不在界面伪造截断成功 |
| 6 | 点左栏「设置」 | 查看界面语言、当前模型与模型能力；通过「设置模型服务」连接，不回显已保存的密钥 |
| 7 | 设置 Sheet 点「取消」后重开 | 未保存的修改不落盘，重开显示旧值 |
| 8 | 搜索框输入 `boss` | 会话与 Workflow 同时过滤；无匹配时分别显示「没有匹配的会话 / Workflow」 |
| 9 | 只点键盘：Tab 遍历左栏四个入口与 Workflow 行，Enter 打开 | 四个入口均可到达；Workflow 行可激活 |
| 10 | Sheet 打开后按 Esc | Sheet 关闭，焦点回到打开它的入口按钮；再按 Tab 从该按钮继续 |
| 11 | Sheet 打开后连续 Tab / Shift+Tab | 焦点在面板内循环，不跑到背景对话流 |

G4 复跑时把本表 #1–#11 的截图与结果贴到 Issue #42。

## 8. G4 手动走查：重启后从 checkpoint 重建（Issue #62）

前置：真实服务已跑到至少第 2 步并写过 checkpoint；`gui/sessions.json` 里该 run 没有 terminal。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 直接杀 GUI 进程后重启 | 会话恢复，原运行卡以「已中断」出现，显示开始时间与「从检查点重建」 |
| 2 | 观察卡头 | 有 checkpoint 时显示「续接 Trace #N」；按钮可用 |
| 3 | 点击「从检查点重建」 | 按钮变「正在重建…」并禁用；回执后出现「已从检查点重建：续接 Trace #N」 |
| 4 | 观察新分段 | 卡片转「运行中」；`run.started` 带 `resumedFrom`；已提交步骤不重复出现 `action.dispatched` |
| 5 | 在 checkpoint 留一个 `confirmation:"pending"` 的副作用后重启 | 卡头显示「待确认副作用」，按钮禁用，正文列出步骤号与「确认前不能重建」 |
| 6 | 删除该 run 的 checkpoint 目录后重启 | 按钮禁用，原因「没有找到可用的检查点」 |
| 7 | 双击重建按钮 / 键盘连续 Enter | 只发一次 `run:resume`；第二次点击被在途锁挡住 |

## 9. G5 工作区入口（Issue #44 的 GUI 部分）

工作模式不绑定游戏窗口，也不产生截图：输入框上方出现工作区选择器，运行卡只显示
工作区路径与工具结果证据。工作区路径不进 `RunRequest`；`goal:submit` 带上
`workspaceRoot`，由主进程按运行期同一套允许根/路径围栏组装 `WorkspaceContext`。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 模式切到「工作」 | 输入框上方出现工作区路径、选择目录与校验按钮；不显示「未绑定窗口」警告 |
| 2 | 未选工作区或路径未通过校验时输入目标 | 提交按钮禁用；选择器给出「目录不存在 / 不是文件夹 / 不可写 / 不是绝对路径」之一 |
| 3 | 点「选择目录」并选一个可写目录 | 路径回填并通过校验，显示「可用」；提交按钮可用 |
| 4 | 输入目标并发送 | 同一对话流插入 work 运行卡；卡头显示「工作区任务」与工作区路径；无窗口信息与截图 |
| 5 | 运行结束后在同一会话再发一轮 | 复用同一 work 会话；第二轮模型上下文包含第一轮目标、结论与工具摘要 |
| 6 | 运行中停止 | 运行卡转「已停止」；工作区路径保留，可继续下一轮 |
| 7 | 直接填一个不存在的绝对路径后点发送 | 服务层以 `workspace_unavailable` 拒绝，界面显示工作区不可用；不创建会话记录 |
| 8 | 重启进程后打开中断的 work 运行 | 恢复卡明确「工作运行暂不支持从检查点重建」，按钮禁用 |

实现位置：选择器 `src/renderer/components/WorkspacePicker.tsx`；提交载荷
`src/renderer/state/rerun-workflows.ts`；主进程校验与 work 执行器接线
`src/main/services/real-service.ts`；IPC 通道 `capyagent:workspace:check`、
`capyagent:workspace:choose`（只回路径，不读目录内容）。
