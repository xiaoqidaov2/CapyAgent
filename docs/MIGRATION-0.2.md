# CapyAgent 0.2.0 改名、安装升级与数据迁移

灵弈 / LingYi 自 0.2.0 起更名为 **CapyAgent**（不取中文名）。仓库、应用名、安装包名、IPC 通道前缀、环境变量、帧协议、图标与界面文案统一使用 CapyAgent；旧名只保留在历史记录与一次性导入代码中。

## 0.1.2 已核实身份（来自发布制品，不是按名称猜测）

以下信息来自 GitHub Release `v0.1.2` 的真实制品与发布提交 `605be384c2b62c5dc5eb5bb1fbcc1d81a2c6cb0a`：

| 项目 | 0.1.2 实际值 | 核实方式 |
| --- | --- | --- |
| 发布页 | `https://github.com/xiaoqidaov2/CapyAgent/releases/tag/v0.1.2` | `gh release view v0.1.2 -R xiaoqidaov2/CapyAgent --json tagName,assets,url` |
| Windows 安装包 | `lingyi-0.1.2-setup.exe`，148,325,892 字节 | 发布资产下载；`sha256sum` 一致 |
| 安装包 SHA-256 | `5d28a1eb5f754d1484886f08e437436b249d0e8987e1749bcd5c661f2b23e53a` | 下载后本地 `sha256sum` 与 Release digest 一致 |
| `BUILD-INFO.json` SHA-256 | `8cd5b3a844ab0c2ffc476ceaf933db942617da139e7608431604661e93aa0c77` | 同上 |
| 产品名 / 版本 | `灵弈 (LingYi)` / `0.1.2` | `BUILD-INFO.json`；安装器 PE `ProductName=灵弈`、`ProductVersion=0.1.2` |
| 包名 / CLI | `lingyi` / `lingyi`（`dist/src/cli/index.js`） | 安装包内 `resources/app.asar` 的 `package.json` |
| 应用 ID | `com.lingyi.gui` | 发布提交里的 `electron-builder.yml` |
| NSIS GUID | `d3f15ac5-3b69-557a-8e92-5c75885cbbe1` | `UUID.v5('com.lingyi.gui', ELECTRON_BUILDER_NS_UUID)`；与 G4 真机卸载键一致 |
| 卸载注册键 | `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\d3f15ac5-3b69-557a-8e92-5c75885cbbe1` | G4 安装走查记录 |
| 默认安装目录 | `%LOCALAPPDATA%\Programs\lingyi` | G4 安装走查 |
| 快捷方式 | `Desktop\灵弈.lnk`、`Start Menu\Programs\灵弈.lnk` | G4 安装走查 |
| 可执行文件 | `灵弈.exe` | 安装包内 `灵弈.exe` 与 G4 走查 |
| 数据根 | `%APPDATA%\灵弈\data`（`app.getPath('userData')/data`） | 0.1.2 `main.js` 的 `defaultDataRoot()`；旧环境变量 `LINGYI_DATA_ROOT` 可覆盖 |
| Electron profile | `%APPDATA%\灵弈`（含 `Local Storage`） | 旧 `onboarding.js` / `App.js` 的 `lingyi.onboarding.complete`、`lingyi.workspace` |
| 旧环境变量 | `LINGYI_DATA_ROOT`、`LINGYI_API_KEY`、`LINGYI_SECRETS_DIR` 等 | 0.1.2 安装包内 `dist/src/main/main.js` 与 CLI |
| 旧帧协议 / IPC | `lingyi-frame://` / `lingyi:*` | 0.1.2 安装包内 `main.js` 与渲染代码 |
| 旧密钥文件 | `<dataRoot>/.secrets/model-key` | 0.1.2 配置/密钥实现 |

**真机门状态**：真实 Windows 普通用户 VM 上的安装升级与 `uninstallEntries === 1` 复核 **尚未执行（外部环境不可用，明确阻断升级门，不伪造结果）**。本仓库只验证了发布制品的下载、摘要、安装器/asar 元数据以及确定性迁移测试；真机结论必须由 T29/T30 在隔离 Windows VM 上补录。

## 0.2.0 命名对照

| 旧 | 新 |
| --- | --- |
| 灵弈 / LingYi | CapyAgent |
| 包名 `lingyi` / 仓库 `xiaoqidaov2/lingyi` | `capyagent` / `xiaoqidaov2/CapyAgent` |
| 安装包 `lingyi-<version>-setup.exe` | `CapyAgent-<version>-setup.exe` |
| 可执行文件 / 快捷方式 / 卸载显示名 `灵弈` | `CapyAgent` |
| IPC 通道 `lingyi:*` | `capyagent:*` |
| 帧协议 `lingyi-frame://` | `capyagent-frame://` |
| 环境变量 `LINGYI_*` | `CAPYAGENT_*` |
| 数据根 `%APPDATA%\灵弈\data` | `%APPDATA%\CapyAgent\data` |
| 本地完成/工作区标记 `lingyi.onboarding.complete`、`lingyi.workspace` | `capyagent.onboarding.complete`、`capyagent.workspace` |

旧 GitHub 地址保留在文档与发布记录中。旧 URL 到新仓库的实际 HTTP 跳转状态码须在 T30 用真实请求记录，例如：

```bash
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' https://github.com/xiaoqidaov2/lingyi
gh api -i /repos/xiaoqidaov2/lingyi | head -20
```

本版不预先承诺未实测的 301/302 状态码。

## 安装与升级（NSIS）

- 新包 `appId=com.capyagent.gui`、`productName=CapyAgent`、产物 `CapyAgent-0.2.0-setup.exe`。
- `nsis.guid` 固定为已核实的旧安装标识 `d3f15ac5-3b69-557a-8e92-5c75885cbbe1`，原位升级复用同一卸载键，真机安装后应只有一个卸载项。
- 保留按用户安装范围（`perMachine: false`）与用户安装目录选择（`allowToChangeInstallationDirectory: true`），`deleteAppDataOnUninstall: false` 保留用户数据。
- `build/installer.nsh` 只在 `$INSTDIR\灵弈.exe` 确实存在时清理旧快捷方式/旧可执行文件，不删除无关文件，也不删除旧数据根。
- 若旧包无法原位升级：先制作并校验旧数据根的非敏感快照，再调用原卸载器并安装新包；任一步失败恢复原二进制与非敏感数据，最终仍需在真机确认只有一个安装项。
- 旧包真机升级路径（W01/W12）仍需 T29/T30 在 Windows VM 执行并留存证据。

## 首次启动数据迁移

主进程在服务打开数据根之前执行迁移，并同时锁定旧、新数据根：

- 新数据根：显式 `CAPYAGENT_DATA_ROOT`（或 CLI `--root`）优先；否则 GUI 与 CLI 共同解析 `%APPDATA%/CapyAgent/data`（GUI 启动先固定 Electron userData 到 `%APPDATA%/CapyAgent`，CLI 不导入 Electron）。
- 旧数据根必须显式提供或来自已核实的旧坐标 `%APPDATA%/灵弈/data`（`CAPYAGENT_LEGACY_DATA_ROOT` 可指定显式路径）；不会把新名字替换成旧名字来猜路径。
- 记录文件 `<newRoot>/migration-v2.json` 保存来源标识、条目数、非敏感校验值、状态（`staged`、`verified`、`committed`、`recovered`、`conflict`）与重入点；中断后重启从重入点继续，已提交且来源指纹不变时重复启动不改变非敏感哈希。
- 迁移内容按实际路径处理：`settings.json`、模型选择、`gui`/`work` 会话、`traces/`、`frames/`/`recordings/`/`tool-results/` 证据、`checkpoints/`、`assets/`（含 `CURRENT` 与索引）、`candidates/`、工作区引用、`schedules.json`/`schedule-history.jsonl`、审计与首次完成标记。
- 转换规则：`settings.json` v1 显式解码为 v2；旧权限规则清空并恢复逐项确认；旧 `credentialRef` 不继承；旧检查点里的未决副作用不会被新版本当作已确认动作继续执行；`schedules.json` 改名为 `schedules.pending-review.json`，复核后才可激活。
- `lingyi.onboarding.complete`、`lingyi.workspace`、旧环境名与旧帧/IPC 名称只在导入时转换；新运行路径只接受 `CAPYAGENT_*`、`capyagent:*`、`capyagent-frame://`、`capyagent.onboarding.complete`、`capyagent.workspace`。
- 旧 Electron profile 只复制 `Local Storage` 子树到新 profile（不复制缓存、Cookie 或整个 profile）；导入后一次性把旧本地键转换为新键。新 profile 已有本地存储时并列保留，不覆盖。
- 迁移前生成清单，暂存后重新校验哈希，再逐文件原子切换；目标已存在且内容不同的文件不覆盖，旧内容隔离到 `<newRoot>/recovery/<migrationId>/...` 并在报告中显示恢复入口，迁移状态为 `conflict`。
- 旧数据根生成去敏只读备份 `<newRoot>/migration-backup/<migrationId>/`（文件与目录只读，永不包含 `.secrets`）。

### 旧 `.secrets/model-key` 导入

- `.secrets` 不进入暂存区、新数据根或只读备份；旧密钥不会被静默带入新版本。
- 只有主进程在用户确认后，才可将旧密钥导入**已匹配端点**的系统凭据库：先识别旧 `model-config.json`/`gui-runtime.json`/`settings.json` 的端点，写入新配置与 vault，再回读 vault 并核对配置快照；成功后才删除旧明文。
- 导入失败、回读不一致、配置提交失败或旧明文删除失败时，保留受限旧原件且迁移状态明确为 `conflict`（重入点 `legacy-secret`），不会报告成功。
- 用户拒绝导入时可选择删除旧密钥并稍后在设置中重连；旧明文不会被默默保留使用。若端点无法匹配（缺少旧模型配置），同样阻断导入。
- 真机与真实 Windows Credential Manager 的导入回读、ACL/卸载场景仍需 T29/T30 实测。

## 回退

1. 停止 0.1.x 与 0.2.0 两版写入者。
2. 用 `<newRoot>/migration-backup/<migrationId>/` 的已核验非敏感只读快照恢复到旧版数据根；旧版不读取新版新增记录，新增记录另行封存。
3. 旧版本需要重新配置凭据；备份与迁移记录都不含旧明文密钥。
4. 回退完成后重新启动 0.1.x，确认数据与凭据状态；升级门与回退演练结论在 T29/T30 补录。

## 验证与证据

- 单元测试：`main/upgrade`（双次启动哈希一致、中文路径、冲突隔离、中断恢复、旧密钥导入/拒绝/阻断、命名与 CLI 版本）、`main/runtime-config`、`cli/cli`。
- 构建后验证：`node dist/src/cli/index.js --version` 输出 `0.2.0`。
- 验收证据目录（不入库）：`artifacts/accept/0.2.0/<commit>/T04/upgrade/{identity.json,inventory.json,restore.json}`。
- 历史文档（`docs/archive/`、`docs/RELEASE-0.1.md`、AUDIT/G4 记录）保留旧名作为历史证据，不参与改名。
