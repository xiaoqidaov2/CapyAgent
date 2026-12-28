/**
 * 随包分发的生产包清单（单一来源）。
 *
 * `scripts/build/stage-gui.mjs` 按本清单把包复制进暂存目录，
 * `scripts/build/compliance.mjs` 按同一清单生成 SBOM 与第三方声明。
 * 新增运行时依赖时必须同时改这里，否则打包与合规记录会各说各话。
 */
export const RUNTIME_PACKAGES = [
  'zod',
  'partial-json',
  'openai',
  '@maaxyz/maa-node',
  '@maaxyz/maa-node-win32-x64',
  '@earendil-works/pi-ai',
  '@earendil-works/pi-schema',
  '@earendil-works/pi-telemetry',
  // MCP 客户端（src/app/mcp-transport.ts 在主进程静态导入，缺了启动即崩）
  // 及其客户端路径实际加载的传递依赖。cross-spawn 自带嵌套 which/isexe，
  // 随整目录复制，不单独列。
  '@modelcontextprotocol/sdk',
  'ajv',
  'ajv-formats',
  'content-type',
  'cross-spawn',
  'eventsource',
  'eventsource-parser',
  'pkce-challenge',
  'zod-to-json-schema',
  'fast-deep-equal',
  'fast-uri',
  'json-schema-traverse',
  'require-from-string',
  'path-key',
  'shebang-command',
  'shebang-regex',
  // Node MCP 的 JavaScript 语法解析器（@babel/types 仅供类型定义）。
  '@babel/parser',
  // 系统凭据库（src/app/credential-vault.ts 动态导入，缺了填 key 时不可用）。
  // win32 原生包在 Linux 上需 --force --no-save 预装，见打包记录。
  '@napi-rs/keyring',
  '@napi-rs/keyring-win32-x64-msvc',
];
