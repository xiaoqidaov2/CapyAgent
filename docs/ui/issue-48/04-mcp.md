# [Harness P2] 验证 MCP 实际调用与插件生命周期钩子

跟踪：#48（只跟踪，不在 epic 合并实现）。依赖：#46（静态工具注册表改造）。

## 契约

注册不启动；只安装与审核版本、目录哈希一致的工具。覆盖 onEnable、beforeRun、beforeTool、afterTool、afterRun 和 onDisable。

## 安全边界

逐次精确授权，钩子只可收紧。结果是不受信输入，不能批准后续操作；凭据只注入绑定服务，清单本身不提供系统隔离。

## 验收

通过 SDK 实际建立 stdio 和本机 HTTPS 连接，验证一次批准、一次拒绝和钩子阻断。校验目录变化、断连、超时和热停用后无自动重试与残留工具。

在仓库根目录执行（Node ≥22.19）：

```sh
npm run build && npx --no-install tsc -p tsconfig.test.json &&
  node --test dist/test/contract/plugin.test.js dist/test/integration/mcp-transport.test.js dist/test/integration/plugin-policy.test.js dist/test/cli/plugins.test.js
```
