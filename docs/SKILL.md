# Skill 规范与运行时注入

CapyAgent 0.2.0 默认采用 **Skill + ReAct**：Skill 是可复用的只读经验文本，模型按相关性与上下文预算取用；**Workflow** 是经过验证的确定性步骤，复跑不调用模型。一次性任务不强制编译成 Workflow，只有重复、有据且值得复用的片段才进入候选与验证流程。适用 Windows 10/11 x64 候选版。

## Skill 与 Workflow 的边界

| 资产 | 形态 | 执行 | 发布条件 | 消费者 |
| --- | --- | --- | --- | --- |
| Skill | `SKILL.md` 文本 + 清单/静态资源 | 不执行脚本（`permissions: readOnlyText`），由模型阅读 | 版本内容哈希固定；人工审查通过 | `DecisionPackage.skill` |
| Workflow | 确定性步骤、断言与预算 | 运行时回放（`modelCalls=0`） | 验证执行器连续 ≥3 次 rerun 全部通过 + 人工确认徽标 | `runWorkflowReplay` |

Skill 不是热路径上的可执行程序，也不授予权限；它只能建议下一步。Workflow 不承载授权，运行时仍逐项执行权限矩阵与派发前复核。

## 清单与目录

```text
<dataRoot>/assets/<skillId>/<version>/
  manifest.json
  SKILL.md
  CHECKS.json
  <optional static assets>
<dataRoot>/assets/<skillId>/CURRENT
<dataRoot>/assets/<skillId>/index/versions.json
```

`manifest.json`（严格 Zod，`schemaVersion: 1`）：

```json
{
  "schemaVersion": 1,
  "id": "notes.sum-and-verify",
  "name": "求和并读回验证",
  "description": "读取给定文本数字，求和，写入结果文件并读回确认。",
  "applicableGames": ["*"],
  "taskGoalTypes": ["work"],
  "tags": ["file", "arithmetic"],
  "keywords": ["sum", "write", "verify"],
  "version": "1.0.0",
  "author": "local",
  "permissions": "readOnlyText",
  "assets": []
}
```

- `id` 不允许路径分隔与 `..`；版本为 SemVer，同一版本不可覆盖。
- `SKILL.md` 按二级标题（`## `，代码围栏内除外）切成 section；第一个标题前的正文作为首个 section。
- `CHECKS.json` 记录逐文件哈希与包校验和；未知版本或校验失败只读隔离，不进入选择。
- 包内脚本一律不执行；只允许注册的静态文本/图片资源。

## 运行期选择

每次运行开始前，组合根调用一次 `selectSkillForRun`：

1. 枚举当前版本已发布的 Skill，只读 `manifest.json`；
2. 按硬过滤（未发布、归档、权限不符、游戏/任务类型不匹配）排除；
3. 对剩余候选做确定性相关性打分：游戏 0.35 / 任务类型 0.30 / 词项 0.35，阈值 0.30，按固定平局路径排序；
4. 只读取**被选中**那一份的 `SKILL.md`，切成 section 注入 `DecisionPackage.skill`；未选中正文不读取，也不进入模型 prompt；
5. 每次选择向 `<dataRoot>/skill-selection.jsonl` 追加一行审计：查询上下文、全部候选的硬过滤结果与三项分、平局路径、`auditId`（规范化 JSON 的 sha256）、选中 section 的 id/标题/内容哈希与真正加载过正文的 Skill ID。

长度由 `assembleDecisionPackage` 按 skill 层预算（20%）裁剪；没有匹配时 Skill 层为空，循环继续，不伪造经验注入。

## 学习与演进（0.2.0 候选）

- 会话中的重复成功路径、失败原因与用户纠正可被整理成 **Skill 候选**或 **Workflow 候选**；候选默认只进入审查库，不覆盖已发布版本。
- 候选发布前必须经人工审查；Workflow 另需验证执行器自动 rerun ≥3 次且 `passRate=1`；Skill 发布前核对来源、范围与未含敏感内容。
- 一次性任务不自动编译；未验证、未审或来源不明的经验不注入主路径。
- 回退：候选失败或用户拒绝时保留原版本继续服务；已发布版本出错可回退到上一个已核验版本，不静默替换。
- 0.2.0 候选的完整学习/收益实验与 T29 证据见 [`docs/RELEASE-0.2.md`](RELEASE-0.2.md)；在实测前不宣称收益比例。

## 硬规则

| 规则 | 原因 |
| --- | --- |
| 坐标一律用相对值 0–1 | 分辨率变化不失效 |
| Workflow 每步带超时与断言 | 卡死与假成功可恢复、可拒绝 |
| 每个 Workflow 至少一条断言 | 没有断言不算验证过 |
| Skill 只读文本，不执行脚本 | 防止把不可信内容变成执行权限 |
| Skill 与 Workflow 版本不可变 | 复用方要能锁版本、离线复算哈希 |
| 不在 Skill 里写绝对路径、窗口句柄、进程名或密钥 | 避免泄露环境与隐私 |

## 测试

- `test/skill/relevance.test.ts`：硬过滤、三项权重、阈值、平局路径与确定性 `auditId`。
- `test/skill/runtime.test.ts`：只加载选中正文、section 切分、审计追加与未知版本隔离。
- `test/store/candidate-records.test.ts`：候选记录与审查状态更新；发布门不绕过验证。
- `test/integration/memory.test.ts`：事实记忆与 Skill/Workflow 分离治理的联合用例（T26 核对）。
