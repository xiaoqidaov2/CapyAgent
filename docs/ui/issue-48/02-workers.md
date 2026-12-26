# [Harness P2] 验证任务拆分、并行回收与撤销传播

跟踪：#48（只跟踪，不在 epic 合并实现）。依赖：#44。

## 契约

父任务拆分后，每个子任务独立持有受限工具、窗口和工作区租约，回传有证据的结果；报告冲突而不是覆盖。

## 安全边界

权限取父子交集；不能借用审批；环境不传模型密钥。撤销时取消在途请求，封存写入，释放前台输入和文件锁。

## 验收

真实 fork 入口返回可校验结果；并发两项，核对独立用量、结果与生命周期。父级撤销和异常退出后不得有迟到写入或遗留租约。

在仓库根目录执行（Node ≥22.19）：

```sh
npx --no-install tsc -p tsconfig.test.json &&
  node --test dist/test/app/worker-pool.test.js dist/test/app/worker-broker.test.js dist/test/integration/worker-budget.test.js dist/test/integration/worker-leases.test.js dist/test/renderer/worker-tree.test.js
```
