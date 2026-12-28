# [Harness P2] 限制跨会话记忆召回范围，验证更正和删除

跟踪：#48（只跟踪，不在 epic 合并实现）。依赖：#44。

## 契约

只召回当前账号、工作区内有效且已确认的条目。列表能追溯来源、证据和到期日；用户可暂停、更正、删除。

## 安全边界

建议未经确认不参与召回，记忆不能提升权限或更改授权版本；最多三条、512 tokens。

## 验收

重启后在同一作用域命中一次，换账号或工作区不命中；过期、删除或被更正的旧记录不再出现。走真实 IPC 保存、列出、遗忘后再重启。

在仓库根目录执行（Node ≥22.19）：

```sh
npx --no-install tsc -p tsconfig.test.json &&
  node --test dist/test/store/memory-store.test.js dist/test/integration/memory.test.js dist/test/renderer/memory-sheet.test.js
```
