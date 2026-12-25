# 工作流：Issue 驱动

CapyAgent的所有需求、缺陷与阶段门都以 GitHub Issues 为唯一入口；Projects 看板只做视图，不另存需求。

## 看板

- 名称：**CapyAgent · 开发计划**（Projects v2，仓库 `xiaoqidaov2/capyagent`）
- 字段：`Status`（Todo / In Progress / Blocked / Done）、`Gate`（G0–G4）、`Priority`（P0–P2）
- 视图：按 Gate 分组的 Roadmap；按 Status 的看板；`needs:person` 过滤器

## Issue 约定

- 标题：`[G0] …`，方括号内是所属阶段门。
- 正文固定四段：**目标 / 范围 / 验收 / 依赖**。验收必须是可执行的命令或可观察的结果。
- 标签：`gate:Gx` 必填，`area:*` 至少一个，`type:epic|task` 必填；需要人完成的步骤加 `needs:person`。
- 里程碑：与阶段门一一对应（G0–G4）。
- 一个 issue 只做一件事；跨门的工作拆开。

## 派活与收口

1. 派给 bot 之前先建 issue（或复用未关闭的 issue），拿到编号。
2. 任务说明里写 `Issue: #N`，验收直接引用 issue 的验收段。
3. bot 完成后，由我核对文件与测试，把证据（提交哈希、测试输出、产物路径）贴到 issue，再关闭。
4. 未完成或阻塞的留在原 issue，更新评论说明卡点；不新建重复条目。
5. 每个阶段门 issue（`type:epic`）只在该门全部判据勾选后关闭。

## PR

- 分支名 `feat/<issue>-<slug>`、`fix/<issue>-<slug>`。
- PR 描述首行 `Closes #N`；CI 绿、至少一次自查后才合并。
- 不直接向 `main` 推功能提交（文档与流程修正除外）。

## 人工步骤

- 标 `needs:person` 的 issue 只写**最小动作**：点哪个按钮、启动哪个程序、授权什么。
- 完成后在 issue 里回一句结果，我继续后续步骤。
