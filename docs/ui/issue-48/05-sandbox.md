# [Harness P2] 让本地插件与 shell 在操作系统隔离下启动

跟踪：#48（只跟踪，不在 epic 合并实现）。依赖：独立；不依赖其他功能项。

## 契约

Linux 使用 Landlock 与 seccomp，Windows 使用 AppContainer 与 Job Object。已授权命令只可写入受限工作目录；stdio 只读启动所需文件。隔离初始化失败不得启动目标。

## 安全边界

文件、网络、进程和凭据分开检查；仅允许必要的运行时访问，不继承用户密钥。远程 HTTPS 和审核清单不能作为本机隔离证明。

## 验收

在 Linux、Windows 分别对临时目录与本机监听器做允许和拒绝验证，核对目录外文件未改变、子进程不能联网、超时回收、隔离工具缺失时不降级。Windows 同时在安装目录验证。

在仓库根目录执行（Node ≥22.19）：

```sh
npm run build && npx --no-install tsc -p tsconfig.test.json &&
  node --experimental-strip-types --test scripts/check/linux-sandbox.test.mjs scripts/check/windows-sandbox.test.mjs &&
  node --test dist/test/device/linux-host.test.js dist/test/device/host-actions.test.js dist/test/integration/mcp-transport.test.js dist/test/integration/plugin-policy.test.js dist/test/cli/plugins.test.js dist/test/renderer/settings-panel.test.js
```
