# [Harness P2] 区分接受计划与授权执行

跟踪：#48（只跟踪，不在 epic 合并实现）。依赖：#44。

## 契约

计划阶段可调查，不可执行产生副作用的操作；接受绑定计划修订号、哈希、目标及权限版本。拒绝和取消立即终止。

## 安全边界

接受计划不是一次性动作授权。每次有副作用的操作仍走精确授权；目标或配置变化使旧确认失效。

## 验收

确认前写入次数为零，确认后仍需独立批准；只执行一次，二次消费失败。覆盖拒绝、过期、取消、版本漂移，核对事件先后。

在仓库根目录执行（Node ≥22.19）：

```sh
npx --no-install tsc -p tsconfig.test.json &&
  node --test dist/test/integration/plan-mode.test.js dist/test/renderer/plan-card.test.js
```
