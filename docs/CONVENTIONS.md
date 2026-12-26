# 项目规范（工程约定）

原则：**用主流、无聊、可被新人一眼看懂的规范**，不自定义流程。本文约束 CapyAgent 0.2.0 及后续版本的代码、测试、文档与发布；阶段门流程见 [`docs/PROCESS.md`](PROCESS.md)，能力与测试映射见 [`docs/HARNESS.md`](HARNESS.md)。

## 1. 语言与类型

- 产品业务、代理循环、CLI、GUI 与测试使用**唯一源码语言 TypeScript（含 TSX）**。
- `strict: true`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes` 已在 `tsconfig` 开启，不按文件放宽。
- 业务代码禁止 `any`；边界数据（配置文件、模型输出、Skill/Workflow、IPC 载荷、持久记录）用 **Zod** 做运行时校验。
- 禁止非空断言 `!`，除非紧跟一行注释说明为什么安全。
- 持久记录统一 `schemaVersion`；修改已有格式必须显式读出旧版再写新版，未知版本只读隔离。

## 2. 格式与静态检查

- **Biome**：lint + format 一个工具，替代 ESLint + Prettier 两套配置。
- CI 跑 `npm run lint`（`biome check .`，只检查）；本地格式化跑 `npm run format`（`biome check --write .`）。
- 依赖方向由 `npm run check:boundaries`（`scripts/check/import-boundaries.mjs`）守卫：`contracts` 不反向依赖实现层；`core` 只用注入端口，不导入 Electron、模型 SDK 或 Windows/Maa 适配；`renderer` 只通过 preload 访问系统能力；`app` 只做组合与调度。

## 3. 测试

- **node:test**（内置，零依赖）；测试文件走 `test/**/*.test.ts`，由 `npm test` 编译到 `dist/test` 后运行。
- 覆盖率用 `node --experimental-test-coverage`，不引第三方。
- 单测不碰真实设备；设备层必须提供 mock，真实 I/O 走手动清单与真机验收（T29）。
- 测试断言用户可见行为：生产调用链可达、结果对模型/消费者可用、失败终态明确；不以“模块可 import”或“定义过工具”通过。
- 新增/修改断言先红后绿；已知故障注入与恢复路径必须保留回归。

## 4. 提交与分支

- **Conventional Commits**：`feat: / fix: / docs: / refactor: / test: / chore:`。
- 主干开发：`main` 保护，分支名 `feat/<issue>-<slug>` / `fix/<issue>-<slug>` / `docs/<slug>`，PR 合并用 squash。
- PR 必须带：改了什么、怎么验的、影响面、证据路径；首行 `Closes #N`。
- 只提交本任务文件；共享契约/组合根文件按任务顺序串行合并。

## 5. 版本与发布

- **SemVer**；版本 `0.2.0`，tag `v0.2.0`，安装包 `CapyAgent-0.2.0-setup.exe`，唯一产品名 **CapyAgent**（不另取中文名，包、命令、IPC 前缀 `capyagent`，不发布 private 包到 npm）。
- `CHANGELOG.md` 按 **Keep a Changelog** 格式，手写，不用生成器。
- 发布物：签名安装包 + 校验和 + SBOM + `THIRD_PARTY_NOTICES.md` + `LGPL-COMPLIANCE.*` + `BUILD-INFO.json` + 验收证据索引，同一 bundle 同源。
- 候选与提升分离：`release.yml` 从受保护 main 的指定 SHA 构建并签名一次；`promote.yml` 只读消费已验候选。签名完成后不再改包；失败候选隔离并撤销资格，不改写已发布历史。
- GUI 构建由 **electron-vite**（`electron.vite.config.ts`）接管 main/preload/renderer；`npm run build:gui` 产出 `dist-gui/`，`npm run package` 产出 NSIS，`npm run verify` 为最低合并门。
- 渲染产物仍是独立的 `<script src>` 文件，不内联、不 eval，CSP 与 `sandbox`/`contextIsolation` 不变。渲染构建同时写出 `dist/renderer/renderer-bundled-packages.json`（实际内联模块图 + `app.js` sha256）；`npm run compliance` 据此生成 SBOM，`check:gui-package` 校验 SBOM 逐项覆盖，缺任一内联包即失败。

## 6. 目录与文档

```
docs/
  PRD.md TRD.md HARNESS.md SKILL.md REFERENCES.md CONVENTIONS.md PROCESS.md
  GUI-RUNTIME.md SETTINGS.md LOGS.md CHECKPOINT-RESUME.md RECORDING.md
  RELEASE-0.2.md MIGRATION-0.2.md
  archive/                历史 REQUIREMENTS.md、ARCH.md 等（只读）
src/{contracts,shared,core,device,model,app,cli,main,renderer}
test/
scripts/{build,check,accept,dev,g0,golden}
```

- **ADR**：任何架构级选择（Electron、Maa、Pi、发布方式、语言）写一条，编号递增，一句话结论 + 理由 + 被否方案。
- 当前文档面向 0.2.0 读者：首句说明能做什么、适用系统与限制；错误写原因和下一步；不保留旧入口、失效命令或历史 SHA 作为当前指令。历史稿保留原时间与定位。
- 文档门 `node scripts/check/release-docs.mjs --version 0.2.0` 校验命令入口、内部链接、支持矩阵、HARNESS 九列与证据索引列。

## 7. 错误与日志

- 错误码常量（`src/contracts/errors.ts` 导出的 `ERROR`），禁止吞异常；IPC 只返回稳定码、可恢复性与脱敏建议。
- 日志分级 error/warn/info/debug，默认 info；trace 与截图不写日志文件，单独存。运行日志写 `<dataRoot>/logs/runtime.jsonl`，只含白名单字段，不写密钥、完整命令/路径、提示词或原始异常。
- 凭据只在主进程凭据入口读取与提交，永不进入 IPC、日志、Trace、提示词或导出证据。

## 8. 安全与合规

- 密钥只走系统凭据库或显式会话环境变量；仓库与日志不得出现 key、token、账号明文。
- 三档权限 `observe` / `ask`（默认）/ `rules`，没有“全放行”；拒绝、撤销、超时、未知效果不自动重试；记忆和插件不能授予权限。
- CI 开依赖审计与许可证扫描（拒绝 Commons Clause / AGPL / SSPL / 无 license）；LGPL 依赖保持动态链接，随发布附 notices 与源码获取方式，并提供可复现的替换验证。
- 签名证书与私钥只在受保护签名环境；PR job 不接触签名材料。原始私有验收记录限权保存，公开只出脱敏摘要、哈希与证据 ID。

## 9. 参考对象

| 方面 | 参考 |
| --- | --- |
| TS 严格配置 | `@total-typescript/tsconfig` |
| monorepo/包结构 | Pi（`packages/*`，lazy 入口） |
| Electron 工程结构 | `electron-vite` 模板 + `electron-builder` |
| 文档与 issue 组织 | MaaFramework（中英双文档、issue 模板） |
| 提交与发布 | Conventional Commits + Keep a Changelog |

## 10. 架构决策记录（ADR）

### ADR-001：分层端口与统一执行面

- **结论**：保留 Loop、护栏、断言、Trace、Candidate 与确定性回放；所有入口共享同一套执行规则，`contracts` 只含类型/常量/Zod，`core` 只依赖注入端口，`app` 做组合与调度，`device`/`model` 为薄适配，`cli`/`main` 为组合根。
- **理由**：授权、预算、取消与恢复只有一份实现；GUI、CLI、Work 与子代理不会各自长出一套权限逻辑；`scripts/check/import-boundaries.mjs` 把边界变成可执行检查。
- **被否方案**：复制一套 Work 引擎或在前端/插件内实现授权；会导致权限与状态双写，测试无法证明真实路径。

### ADR-002：唯一源码语言 TypeScript 与薄适配边界（单语言评估）

- **结论**：产品业务、代理、CLI、GUI 与测试的唯一源码语言是 **TypeScript（含 TSX）**，沿用 strict、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、Zod 与 Biome。拒绝另起 Python/Rust/C++ 业务守护进程；也不为“全 TS”重写 MaaFramework、Electron 或系统入口。JS 构建/验收脚本、PowerShell 被动钩子与安装走查、NSIS 和第三方 native 只作薄适配，其中的权限、状态与归并决策留在 TypeScript。
- **裁决标准与实测对照**：

| 标准 | 裁决 | 依据 |
| --- | --- | --- |
| 类型与契约可复用 | TypeScript 胜出 | IPC/Zod 契约、Trace/Checkpoint 与 Report 类型在 CLI/GUI/测试共用同一份 `src/contracts`；跨语言进程需重复定义并生成桥接 |
| Windows 能力可达 | TS + 薄适配足够 | Electron 主进程可直接加载 `@maaxyz/maa-node` N-API 绑定、`@napi-rs/keyring` 与 `spawn` 绝对程序；PowerShell 只保留被动低级钩子与安装走查，不承载业务策略 |
| 安装体积与 ABI | 不新增运行时 | TypeScript 编译为 JS 随 Electron 内置 Node 运行；新增 Python/Rust 守护进程会引入额外运行时/ABI 匹配与升级负担；Maa/Electron 保持既有 native 产物 |
| 升级与维护成本 | 单语言更低 | 一套 `tsconfig`/Biome/`node:test`/Zod 与锁文件；不维护第二套依赖、打包与签名链 |
| 故障隔离 | 需要时用进程/线程边界，不用语言分裂 | 子代理/worker 与被动钩子用受控子进程或 worker 进程隔离；权限与预算仍由主进程 TypeScript 决策 |
| 许可 | 合规风险最小 | 不引入新语言运行时或其第三方库；现有 MaaFramework LGPL 动态链接与 Pi/React 许可不变 |
| 实测延迟 | 现有路径满足 | 模型调用与截图是主要耗时；TypeScript 控制面不构成瓶颈，现有延迟证据见 `docs/g4-evidence/latency-0.1.md`，0.2.0 配对实验在 T29 生成，未实测前不宣称收益 |

- **分类清单**（`git ls-files 'src/*' 'scripts/*' 'resources/input-hook/*'`，2026-12-23 基线共 208 个文件；新增 TypeScript 文件归同一类）：

| 类别 | 扩展名 | 数量 | 归属与边界 | 负责人 | 边界测试 |
| --- | --- | --- | --- | --- | --- |
| 产品、代理、CLI、GUI、测试 | `.ts` / `.tsx` | 143 / 29 | `src/**`、`test/**`；唯一业务源码语言 | 各功能负责人 | `npm test`、`npm run check:boundaries` |
| 构建/合规/验收脚本 | `.mjs` | 27 | `scripts/{build,check,accept,dev,g0,golden}`；只做构建、打包、校验与证据采集，不实现运行期策略 | 发布与构建 | `node --test scripts/check/*.test.mjs`、`test/cli/*` |
| CommonJS 构建钩子 | `.cjs` | 1 | `scripts/build/before-build.cjs`；仅让 electron-builder 跳过未安装可选 Provider 的依赖树校验 | 构建 | `npm run package` |
| 被动输入钩子 | `.ps1` | 1 | `resources/input-hook/hook.ps1`；只观察目标窗口的前台键鼠并写 JSONL，不注入、不决策 | 设备/录制 | `test/device/input-events.test.ts`、`test/device/input-recorder.test.ts` |
| 安装走查 | `.ps1` | 1 | `scripts/accept/install-walkthrough.ps1`；静默安装/冒烟/卸载与证据落盘 | 发布验收 | `test/integration/resources.test.ts`、T29 走查 |
| 验收目标窗口 | `.cs` | 1 | `resources/input-hook/record-target.cs`；只用于录制验收的真实 Win32 窗口，不进入产品运行时 | 测试夹具 | `test/device/input-recorder.test.ts` |
| 渲染样式与壳 | `.css` / `.html` | 3 / 1 | `src/renderer/styles/*`、`src/renderer/index.html`；只做展示与 CSP | 前端 | `test/renderer/contrast.test.ts`、`test/renderer/menu-dom.test.ts` |
| 静态品牌图 | `.png` | 1 | `src/renderer/assets/capy-logo.png`；由 T02 清单生成 | 品牌/前端 | `test/renderer/brand.test.ts` |

- **未列入 `git ls-files` 的薄层与第三方**：`build/installer.nsh`（NSIS 安装器脚本，仅路径/卸载键迁移，发布负责人，T29 W01/W12 验证）；`node_modules` 内的第三方 native（`@maaxyz/maa-node` 的 `MaaFramework.dll`/`MaaNode.node`，LGPL 动态链接，合规与替换验证由 `scripts/accept/replace-check.mjs` / `scripts/build/compliance.mjs` 负责）；Electron 运行时本身。它们都不是自研业务语言，也不承载授权/预算决策。
- **门槛**：零重复业务策略、零未登记运行时；新脚本如包含权限、状态归并或调度判断，必须移回 TypeScript 并在此表登记。
- **被否方案**：Python/Rust/C++ 业务守护进程或为“全 TS”重写 Maa/Electron/系统入口；会扩大安装体积、ABI 与许可面，并破坏“一个执行规则来源”。

### ADR-003：Electron + React/Radix/Zustand 渲染层

- **结论**：主进程通过 preload 暴露白名单 IPC，渲染层只经 `capyagent:*` 通道调用服务；React + Radix/CVA/clsx/tailwind-merge + Zustand，无 Node/Electron 直接访问。
- **理由**：CSP、`sandbox`、`contextIsolation` 与类型化 IPC 契约可同时由 `test/renderer/ipc-router.test.ts` 校验。
- **被否方案**：在渲染进程直接读文件或起进程；破坏隔离与可测试性。

### ADR-004：设备与识别复用 MaaFramework，输入保留两条受控路径

- **结论**：Win32 截图、识别与后台输入走 `@maaxyz/maa-node` 薄接口；Host 受控宿主动作（`launchApp`/`shell`/文件编辑/前台输入）保留为独立端口，两者都经过授权门、前台判定与派发前复核。
- **理由**：不自研通用 Win32 采集/注入栈，也不做触摸伪装；危险动作的授权与执行规则只实现一次。
- **被否方案**：删除 Host 路径或扩展为通用注入引擎；前者会丢失文件/终端/启动能力，后者扩大越权面。

### ADR-005：不可变签名候选与两段式发布

- **结论**：`release.yml` 从受保护 main 的指定 SHA 构建一次并签名；`promote.yml` 只核验并提升同一候选，不构建；`v*` 标签只做绑定校验。
- **理由**：签名后改包会让已验 SHA、安装包与证据脱节；两段式让签名环境不执行 PR 代码，失败候选可撤销而不改写历史。
- **被否方案**：在 tag workflow 里直接构建并发布；无法防止二次打包、抢先发布或 PR 代码进入签名环境。

### ADR-006：持久化显式版本与恢复门

- **结论**：新持久记录用严格 Zod + `schemaVersion:1`；旧格式先显式解旧版再写新版；`executionV1` 独立子对象承载执行授权；未知版本只读隔离。恢复运行先重新观察、核对账本/Trace 连续性，再决定是否派发。
- **理由**：崩溃、重启与升级是常态；旧 Trace 可读但不能获得授权能力，待确认副作用在恢复前阻断。
- **被否方案**：隐式升级或把旧字段重新解释为新语义；会让旧证据获得新权限并破坏可回放性。
