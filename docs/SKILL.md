# SKILL 规范 v0.1

skill = **可复用的确定性流程** + 前置条件 + 验证规则。它是本项目唯一的核心资产：模型可以换，skill 留下来。

## 生命周期

```
record → compile → verify → publish → reuse → revise
 会话      编译       回放断言    注册表     复用     人工修订
```

1. **record**：Agent 会话录制，产出 trace（帧、动作、时间戳、模型输出）。
2. **compile**：把 trace 压成确定性步骤，模型只保留在 fallback 里。
3. **verify**：发布前由执行器自动复跑 ≥3 次并写 validation，断言全过才允许发布。
4. **publish**：写入注册表，带版本与前置条件。
5. **reuse**：下次同场景直接跑，零模型调用。
6. **revise**：游戏更新导致断言失败 → 标记 stale → 人工重新录制 → 发新版本（0.1 不做自动修复或自进化）。

## 结构

```json
{
  "id": "game.daily_commission",
  "version": "1.2.0",
  "title": "领取每日委托",
  "platform": "android",
  "game": {
    "package": "com.example.game",
    "resolution": [1920, 1080],
    "aspect": "16:9"
  },
  "preconditions": [{ "type": "screen_contains", "text": "委托", "timeout_ms": 5000 }],
  "steps": [
    { "op": "tap", "x": 0.5, "y": 0.82, "wait_ms": 800 },
    { "op": "wait_until", "screen_contains": "完成", "timeout_ms": 30000 },
    { "op": "swipe", "from": [0.8, 0.5], "to": [0.2, 0.5], "duration_ms": 300 }
  ],
  "assertions": [{ "after": 2, "type": "screen_contains", "text": "完成" }],
  "fallback": {
    "model": "any",
    "prompt": "当前界面与预期不符，请判断下一步并只输出一个动作"
  },
  "stats": {
    "replays": 12,
    "pass_rate": 1.0,
    "avg_duration_ms": 18400
  }
}
```

## 硬规则

| 规则                                 | 原因                 |
| ------------------------------------ | -------------------- |
| 坐标一律用**相对值 0–1**             | 分辨率变化不失效     |
| 每步必须带 `timeout_ms`              | 卡死可恢复           |
| 每个 skill 至少一条 `assertion`      | 没有断言就不算验证过 |
| `fallback` 只能有一个模型调用点      | 热路径零成本         |
| `version` 语义化，破坏性变更升 major | 复用方要能锁版本     |
| 游戏包名 + 分辨率写进 `game`         | 前置条件可判定       |

## 运行期加载（PRD §9.3、TRD §5.9）

运行开始前，组合根从本地资产库枚举**当前版本已发布**的 Skill，只读 `manifest.json`，
用确定性相关性排序（游戏 0.35 / 任务类型 0.30 / 词项 0.35，阈值 0.30）选出一份，
再只读取这一份的 `SKILL.md`，按二级标题切成 section 注入决策包。未选中的正文不读取，
也不进入模型 prompt。长度上限仍由决策包装配按 skill 层预算裁剪。

每次选择向 `<dataRoot>/skill-selection.jsonl` 追加一行审计：查询上下文、全部候选的
硬过滤结果与三项分量分、平局路径、`auditId`、选中 section 的 id/标题/内容哈希，以及
本次真正加载过正文的 Skill ID。`auditId` 是 `sha256(规范化 JSON of 决策载荷)`，同一
输入重复选择得到同一串排序与同一 `auditId`。

## 验证规则

- 回放 **≥3 次**，`pass_rate` 必须 1.0 才可 publish；validation 只由发布前执行器写入，审查不能手填。
- 断言失败 → 该版本标记 `stale`，不进注册表。
- 连续 7 天无失败 → 可提升为 `stable`。

## 演进

- 用户会话产生新路径 → compile 成 **candidate** 版本，不覆盖 stable。
- candidate 通过验证后由人工或规则提升。
- 同一 skill 的多个版本并存，按 `version` 锁定。

## 不做

- 不做自然语言步骤（不可验证）。
- 不把模型输出直接存进步骤（不可复现）。
- 不在 skill 里写绝对坐标、窗口标题、进程名。
