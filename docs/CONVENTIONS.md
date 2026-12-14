# 项目规范（工程约定）

原则：**用主流、无聊、可被新人一眼看懂的规范**，不自定义流程。

## 1. 语言与类型

- TypeScript，`strict: true`，`noUncheckedIndexedAccess`，`exactOptionalPropertyTypes`（已在 tsconfig）。
- 业务代码禁止 `any`；边界数据用 **zod** 做运行时校验（skill 文件、模型输出、配置文件）。
- 禁止非空断言 `!`，除非紧跟一行注释说明为什么安全。

## 2. 格式与静态检查

- **Biome**：lint + format 一个工具，替代 ESLint + Prettier 两套配置。
- CI 跑 `npm run lint`（`biome check .`，只检查）；本地格式化跑 `npm run format`（`biome check --write .`）。

## 3. 测试

- **node:test**（内置，零依赖），与现有 `npm test` 一致。
- 覆盖率用 `node --experimental-test-coverage`，不引第三方。
- 单测不碰真实设备；设备层必须提供 mock，真实 I/O 走手动清单。

## 4. 提交与分支

- **Conventional Commits**：`feat: / fix: / docs: / refactor: / test: / chore:`。
- 主干开发：`main` 保护，功能分支 `feat/xxx`，PR 合并用 squash。
- PR 必须带：改了什么、怎么验的、影响面。

## 5. 版本与发布

- **SemVer**；tag `vX.Y.Z`。
- `CHANGELOG.md` 按 **Keep a Changelog** 格式，手写，不用生成器。
- 发布物：源码 + 校验和 + SBOM + `THIRD_PARTY_NOTICES.md`。
- GUI 构建由 **electron-vite**（`electron.vite.config.ts`）接管 main/preload/renderer；`npm run build:gui` 产出 `dist-gui/`（打包前先按模块图生成 compliance 产物，使包内 SBOM 与 `app.js` 同源），`npm run package` 产出 NSIS。渲染产物仍是独立的 `<script src>` 文件，不内联、不 eval，CSP 与 `sandbox`/`contextIsolation` 不变。渲染构建同时写出 `dist/renderer/renderer-bundled-packages.json`（实际内联模块图 + `app.js` sha256）；清单中的 `path` 是 package-lock 键（最后一个 `node_modules/` 之后的路径），worktree 经 junction 或父目录解析依赖时也成立。`npm run compliance` 据此生成 SBOM，`check:gui-package` 校验 SBOM 逐项覆盖，缺任一内联包即失败。

## 6. 目录与文档

```
docs/
  PRD.md TRD.md HARNESS.md SKILL.md REFERENCES.md CONVENTIONS.md
  archive/                历史 REQUIREMENTS.md、ARCH.md 等
src/{contracts,shared,core,device,model,app,cli,main,renderer}
test/
```

- **ADR**：任何架构级选择（Electron、Maa、Pi、数据库、发布方式）写一条，编号递增，一句话结论 + 理由 + 被否方案。

## 7. 错误与日志

- 错误码常量（`src/contracts/errors.ts` 导出的 `ERROR`），禁止吞异常。
- 日志分级 error/warn/info/debug，默认 info；trace 与截图不写日志文件，单独存。

## 8. 安全与合规

- 密钥只走环境变量；仓库与日志不得出现 key、token、账号。
- CI 开 secret scanning + 依赖许可证扫描（拒绝 Commons Clause / AGPL / SSPL / 无 license）。
- LGPL 依赖保持动态链接，随发布附 notices 与源码获取方式。

## 9. 参考对象

| 方面              | 参考                                      |
| ----------------- | ----------------------------------------- |
| TS 严格配置       | `@total-typescript/tsconfig`              |
| monorepo/包结构   | Pi（`packages/*`，lazy 入口）             |
| Electron 工程结构 | `electron-vite` 模板 + `electron-builder` |
| 文档与 issue 组织 | MaaFramework（中英双文档、issue 模板）    |
| 提交与发布        | Conventional Commits + Keep a Changelog   |
