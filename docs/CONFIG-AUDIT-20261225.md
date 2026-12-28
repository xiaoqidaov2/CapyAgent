# 配置管理审查（2026-12-25，工作台 T-76 打回）

打回原话：「不够成熟，任然有很多问题等待发现和解决，配置的管理还需要不断的审查和完善」。
原 T-76 只回答了 `unwired` = 缺 `gui-runtime.json`；本轮把配置全链路过了一遍。

## 配置面清单

| 配置面 | 位置 | 写入方 | 消费方 | 校验现状 |
| --- | --- | --- | --- | --- |
| 模型/权限设置 | `<dataRoot>/settings.json` v2 | ConfigAuthority（唯一可写源，rev+审计） | GUI/CLI 共用快照 | 严格：未知字段拒绝、旧 `defaultBudget` 识别剥离、版本不支持只读隔离 |
| 窗口运行配置 | `<dataRoot>/gui-runtime.json` | 运行配置面板 `runtime-config:save`（原子写） | 窗口运行/录制/work 共用字段 | 本轮前宽松（见下），本轮已对齐 settings 严格度 |
| 凭据 | CredentialVault（系统钥匙串/私有文件） | stageModel/ConfigAuthority | 模型调用时按 rev+端点解析 | 明文不进 settings/IPC/日志；`model.apiKey` 旧字段识别剥离 |
| 会话环境变量 | `CAPYAGENT_SESSION_*` | 用户环境 | `loadModelConfig` | 必须与 baseUrl 配对绑定，不回退到新地址 |
| 旧文件 | `model-config.json`、旧 `gui-runtime.json` 模型段 | 无（历史输入） | 迁移入口只读导入 | 不双写；迁移后以 settings v2 为准 |

## 本轮查出并已修（均有回归测试，`test/main/runtime-config.test.ts`、`test/renderer/runtime-config.test.ts`）

1. **加载失败被永久缓存**：`configOrThrow/workConfigOrLoad` 缓存 rejected promise，
   用户按报错补好/改对 `gui-runtime.json` 后同进程仍报「未接线」，必须重启或经面板保存。
   改为失败不缓存，下一次调用直接重试。
2. **未知/拼错字段静默吞**：`modelTimeout` 这类拼写错误不报错、不生效，面板保存时还被
   白名单悄悄删掉并报成功。改为未知字段当场拒绝并定位字段名（`detail`）；
   已退役旧字段 `budget`、`model.endpointId/allowLoopback/apiKey` 仍识别剥离，不误报。
   work 读取同一文件同样拒绝未知字段。
3. **类型写错静默当默认**：`model` 写成字符串被当空对象、`foreground: "yes"` 被当 false。
   改为显式报错定位字段。
4. **`allowRoots: [""]` 静默放宽**：空字符串按相对路径解析成数据根，等于悄悄扩大允许范围。
   改为拒绝空条目。
5. **读错误误报未接线**：权限/IO 错误与真缺文件都报 `unwired`，把人带偏去重填配置。
   改为只有 ENOENT 报未接线，其余报「读取 gui-runtime.json 失败」。
6. **面板保存丢手写限额**：`model.contextWindowTokens/maxOutputTokens` 表单不编辑，
   打开面板保存一次就被删。改为草稿原样保留（同 `taskGoalType` 的保留模式）。

## 仍待后续（未在本轮动，[待确认] 优先级）

- 成功加载的配置仍进程内缓存：手改文件后窗口运行用旧值，须经面板保存或重启才生效
  （`getRuntimeConfig` 读的是新文件，界面与运行可能不一致）。是否改为按 mtime 失效待定。
- `getRuntimeConfig` 的结构化错误只带 code+message，不带字段 `detail`，
  界面无法把错误定位到具体输入框（message 里有字段名）。
- `openRuntimeConfig` 在文件缺失时直接交给系统打开，报错不指引先填面板。
- 配置变更无统一事件：settings 有 rev/审计，gui-runtime 保存只有缓存失效，无变更通知。
