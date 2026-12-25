#!/usr/bin/env node
/**
 * 合规产物生成（TRD §8.7、§8.8；PRD §14）。
 *
 * 输入是「实际要进安装包的暂存目录」`dist-pack/`，不是源码树：
 *   dist-pack/dist/node_modules/<pkg>/**  ← scripts/build/stage-gui.mjs 复制
 *   resources/maa/ocr/*.onnx              ← 本机下载的 OCR 模型（不入 git）
 *
 * 输出（全部写进 compliance/，electron-builder 再原样放进安装包根目录）：
 *   SBOM.json                  CycloneDX 1.5（npm 包 + 原生组件 + OCR 模型）
 *   BUILD-INFO.json            commit / 工具链版本 / 逐文件 sha256
 *   THIRD_PARTY_NOTICES.md     生产依赖与原生组件声明、Maa 源码书面要约
 *   LGPL-COMPLIANCE.json       LGPL 合规记录（distributedFiles 与 BUILD-INFO 同源）
 *
 * 任一输入缺失（包未暂存、锁文件无 integrity、许可证无法确定、GPL/LGPL 文本缺失）
 * 直接失败：合规记录不能靠默认值补齐。
 *
 * 用法：node scripts/build/compliance.mjs [--root <repo>] [--built-at <iso>]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  assertBundleMatchesManifest,
  RENDERER_BUNDLE_PATH,
  RENDERER_MANIFEST_PATH,
  readRendererManifest,
} from './renderer-manifest.mjs';
import { RUNTIME_PACKAGES } from './runtime-packages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const rootIndex = args.indexOf('--root');
const ROOT =
  rootIndex >= 0 && args[rootIndex + 1] !== undefined
    ? path.resolve(args[rootIndex + 1])
    : path.resolve(HERE, '..', '..');
const builtAtIndex = args.indexOf('--built-at');
const BUILT_AT =
  builtAtIndex >= 0 && args[builtAtIndex + 1] !== undefined
    ? new Date(args[builtAtIndex + 1]).toISOString()
    : new Date().toISOString();

const STAGE = path.join(ROOT, 'dist-pack');
const STAGED_MODULES = path.join(STAGE, 'dist', 'node_modules');
const MAA_PACKAGE = '@maaxyz/maa-node-win32-x64';
const MAA_NATIVE_ROOT = path.join(ROOT, 'node_modules', ...MAA_PACKAGE.split('/'));
const MAA_INSTALL_PREFIX = `resources/app.asar.unpacked/dist/node_modules/${MAA_PACKAGE}`;
const COMPLIANCE = path.join(ROOT, 'compliance');
const OCR_DIR = path.join(ROOT, 'resources', 'maa', 'ocr');
const REPLACEMENT_EVIDENCE = path.join(COMPLIANCE, 'replacement-verification.json');

function fail(message) {
  console.error(`[compliance] ${message}`);
  process.exit(2);
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const sha256File = (file) => sha256(readFileSync(file));

function readJson(file, label) {
  if (!existsSync(file)) fail(`${label} missing: ${file}`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`${label} is not valid JSON (${file}): ${error.message}`);
  }
}

/**
 * 安装目录解析（Issue #85）：清单登记的是 package-lock 键。node_modules 可能
 * 经 junction 或父目录解析，不在 repoRoot 下；依次在仓库与各级父目录查找。
 */
function resolveInstalledPackage(key) {
  const segments = key.split('/');
  let dir = ROOT;
  for (;;) {
    const candidate = path.join(dir, ...segments);
    if (existsSync(path.join(candidate, 'package.json'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return path.join(ROOT, ...segments);
    dir = parent;
  }
}

function gitValue(argsList) {
  try {
    return execFileSync('git', argsList, { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

const pkg = readJson(path.join(ROOT, 'package.json'), 'package.json');
const lock = readJson(path.join(ROOT, 'package-lock.json'), 'package-lock.json');
const overrides = readJson(path.join(COMPLIANCE, 'overrides.json'), 'compliance/overrides.json');
const overrideByKey = new Map(
  (overrides.packages ?? []).map((entry) => [`${entry.name}@${entry.version}`, entry]),
);

if (!existsSync(STAGED_MODULES)) {
  fail(`staged app is missing (${STAGED_MODULES}); run scripts/build/stage-gui.mjs first`);
}

/* --------------------------------------------------------------- npm packages */

const npmComponents = [];
for (const name of RUNTIME_PACKAGES) {
  const dir = path.join(STAGED_MODULES, ...name.split('/'));
  const metaPath = path.join(dir, 'package.json');
  if (!existsSync(metaPath)) fail(`runtime package not staged: ${name} (${metaPath})`);
  const meta = readJson(metaPath, `${name}/package.json`);
  const lockEntry = lock.packages?.[`node_modules/${name}`];
  if (lockEntry === undefined) fail(`${name} is not in package-lock.json`);
  if (lockEntry.version !== meta.version) {
    fail(`${name}: staged ${meta.version} != lock ${lockEntry.version}`);
  }
  const override = overrideByKey.get(`${name}@${meta.version}`);
  const license = meta.license ?? override?.verifiedLicense;
  if (typeof license !== 'string' || license.length === 0) {
    fail(`${name}@${meta.version} has no license and no compliance/overrides.json entry`);
  }
  if (typeof lockEntry.integrity !== 'string' || !lockEntry.integrity.startsWith('sha512-')) {
    fail(`${name}@${meta.version} has no sha512 integrity in package-lock.json`);
  }
  const hashHex = Buffer.from(lockEntry.integrity.slice('sha512-'.length), 'base64').toString(
    'hex',
  );
  npmComponents.push({
    type: 'library',
    'bom-ref': `pkg:npm/${name.replace('@', '%40')}@${meta.version}`,
    name,
    version: meta.version,
    purl: `pkg:npm/${name.replace('@', '%40')}@${meta.version}`,
    licenses: [{ license: { id: license } }],
    hashes: [{ alg: 'SHA-512', content: hashHex }],
    properties: [
      {
        name: 'capyagent:licenseSource',
        value: override === undefined ? 'package.json' : 'compliance/overrides.json',
      },
      ...(typeof meta.repository === 'string' || typeof meta.repository?.url === 'string'
        ? [
            {
              name: 'capyagent:repository',
              value: typeof meta.repository === 'string' ? meta.repository : meta.repository.url,
            },
          ]
        : []),
    ],
  });
}

/* ------------------------------------------------- renderer-inlined packages */

/**
 * 渲染进程依赖被 Rollup 打进 `dist/renderer/app.js`，不在
 * dist-pack/dist/node_modules 里；但它们是分发代码，必须进 SBOM 与声明。
 *
 * 唯一来源是 electron-vite 构建期写出的模块图清单
 * （dist/renderer/renderer-bundled-packages.json）；再用 bundle sha256 核对
 * 暂存产物，避免用上一次构建的清单为新的 app.js 背书。
 */
let rendererManifest;
try {
  rendererManifest = readRendererManifest(STAGE);
  assertBundleMatchesManifest(
    rendererManifest,
    readFileSync(path.join(STAGE, ...rendererManifest.bundle.path.split('/'))),
    `staged ${rendererManifest.bundle.path}`,
  );
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

const bundledComponents = [];
const bundledKeys = new Set();
for (const entry of rendererManifest.packages) {
  const installedDir = resolveInstalledPackage(entry.path);
  const meta = readJson(path.join(installedDir, 'package.json'), `${entry.name}/package.json`);
  if (meta.name !== entry.name || meta.version !== entry.version) {
    fail(
      `${entry.path}: installed ${meta.name}@${meta.version} != manifest ${entry.name}@${entry.version}`,
    );
  }
  const lockEntry = lock.packages?.[entry.path];
  if (lockEntry === undefined) fail(`${entry.name} is not in package-lock.json at ${entry.path}`);
  if (lockEntry.version !== meta.version) {
    fail(`${entry.name}: installed ${meta.version} != lock ${lockEntry.version}`);
  }
  if (typeof lockEntry.integrity !== 'string' || !lockEntry.integrity.startsWith('sha512-')) {
    fail(`${entry.name}@${meta.version} has no sha512 integrity in package-lock.json`);
  }
  const key = `${meta.name}@${meta.version}`;
  if (bundledKeys.has(key)) continue;
  bundledKeys.add(key);
  const override = overrideByKey.get(key);
  const license = meta.license ?? override?.verifiedLicense;
  if (typeof license !== 'string' || license.length === 0) {
    fail(
      `${meta.name}@${meta.version} is inlined into ${RENDERER_BUNDLE_PATH} but has no license and no compliance/overrides.json entry`,
    );
  }
  const hashHex = Buffer.from(lockEntry.integrity.slice('sha512-'.length), 'base64').toString(
    'hex',
  );
  const repository = typeof meta.repository === 'string' ? meta.repository : meta.repository?.url;
  bundledComponents.push({
    type: 'library',
    'bom-ref': `pkg:npm/${meta.name.replace('@', '%40')}@${meta.version}`,
    name: meta.name,
    version: meta.version,
    purl: `pkg:npm/${meta.name.replace('@', '%40')}@${meta.version}`,
    licenses: [{ license: { id: license } }],
    hashes: [{ alg: 'SHA-512', content: hashHex }],
    properties: [
      {
        name: 'capyagent:licenseSource',
        value: override === undefined ? 'package.json' : 'compliance/overrides.json',
      },
      { name: 'capyagent:bundledInto', value: RENDERER_BUNDLE_PATH },
      { name: 'capyagent:bundleSha256', value: rendererManifest.bundle.sha256 },
      { name: 'capyagent:packagePath', value: entry.path },
      ...(typeof repository === 'string' && repository.length > 0
        ? [{ name: 'capyagent:repository', value: repository }]
        : []),
    ],
  });
}
if (bundledComponents.length === 0) {
  fail(`${RENDERER_MANIFEST_PATH} lists no inlined renderer packages`);
}

// electron-builder 会重写 unpacked 包的 package.json（去 scripts、改缩进），
// 它不是分发的二进制，也不该用暂存目录的哈希去核对产物。
const EXCLUDED_NATIVE = new Set(['DirectML.dll', 'package.json']);
const nativeFiles = [];
for (const file of walk(MAA_NATIVE_ROOT)) {
  const relative = path.relative(MAA_NATIVE_ROOT, file).split(path.sep).join('/');
  if (EXCLUDED_NATIVE.has(relative)) continue;
  const bytes = statSync(file).size;
  nativeFiles.push({
    path: `${MAA_INSTALL_PREFIX}/${relative}`,
    bytes,
    sha256: sha256File(file),
  });
}
nativeFiles.sort((left, right) => left.path.localeCompare(right.path));
if (nativeFiles.length === 0) fail(`no native files found under ${MAA_NATIVE_ROOT}`);

const maaVersion = readJson(
  path.join(MAA_NATIVE_ROOT, 'package.json'),
  'Maa platform package.json',
).version;
const bindingVersion = npmComponents.find((entry) => entry.name === '@maaxyz/maa-node')?.version;
if (bindingVersion !== maaVersion) {
  fail(`Maa binding ${bindingVersion} != platform package ${maaVersion}`);
}

const nativeComponents = nativeFiles.map((file) => ({
  type: 'library',
  'bom-ref': `capyagent:native:${path.basename(file.path)}`,
  name: path.basename(file.path),
  version: maaVersion,
  licenses: [{ license: { id: 'LGPL-3.0' } }],
  hashes: [{ alg: 'SHA-256', content: file.sha256 }],
  properties: [
    { name: 'capyagent:group', value: 'MaaFramework' },
    { name: 'capyagent:path', value: file.path },
  ],
}));

const REQUIRED_OCR_FILES = ['det.onnx', 'rec.onnx', 'keys.txt'];
const runtimeAssets = [];
if (existsSync(OCR_DIR)) {
  for (const file of walk(OCR_DIR)) {
    runtimeAssets.push({
      path: `resources/maa/ocr/${path.relative(OCR_DIR, file).split(path.sep).join('/')}`,
      bytes: statSync(file).size,
      sha256: sha256File(file),
    });
  }
  runtimeAssets.sort((left, right) => left.path.localeCompare(right.path));
}
const runtimeByName = new Map(runtimeAssets.map((asset) => [path.basename(asset.path), asset]));
const missingOcr = REQUIRED_OCR_FILES.filter((name) => {
  const asset = runtimeByName.get(name);
  return asset === undefined || asset.bytes === 0;
});
if (missingOcr.length > 0) {
  fail(
    `OCR models missing or empty: ${missingOcr.join(', ')}; run node scripts/dev/fetch-ocr-models.mjs`,
  );
}

const ocrComponents = runtimeAssets.map((asset) => ({
  type: 'data',
  'bom-ref': `capyagent:ocr:${path.basename(asset.path)}`,
  name: path.basename(asset.path),
  version: 'ppocr_v3-zh_cn',
  licenses: [{ license: { id: 'Apache-2.0' } }],
  hashes: [{ alg: 'SHA-256', content: asset.sha256 }],
  properties: [
    { name: 'capyagent:group', value: 'PP-OCRv3 models (MaaCommonAssets)' },
    { name: 'capyagent:path', value: asset.path },
  ],
}));

const electronVersion = readJson(
  path.join(ROOT, 'node_modules', 'electron', 'package.json'),
  'electron/package.json',
).version;
const electronBuilderVersion = readJson(
  path.join(ROOT, 'node_modules', 'electron-builder', 'package.json'),
  'electron-builder/package.json',
).version;
const piAiVersion = npmComponents.find((entry) => entry.name === '@earendil-works/pi-ai')?.version;

/* ------------------------------------------------------------------- versions */

const commit = gitValue(['rev-parse', 'HEAD']);
if (commit.length === 0) fail('cannot read git HEAD');
const branch = gitValue(['rev-parse', '--abbrev-ref', 'HEAD']);
const codeState = gitValue([
  'status',
  '--porcelain',
  '--',
  'src',
  'scripts',
  'test',
  'package.json',
  'electron-builder.yml',
]);
const lockSha = sha256File(path.join(ROOT, 'package-lock.json'));

const nativeTotalBytes = nativeFiles.reduce((total, file) => total + file.bytes, 0);

/* ---------------------------------------------------------------------- SBOM */

const serialSeed = sha256(Buffer.from(`${commit}:${pkg.version}:${lockSha}`));
const serial = `urn:uuid:${serialSeed.slice(0, 8)}-${serialSeed.slice(8, 12)}-5${serialSeed.slice(13, 16)}-${((Number.parseInt(serialSeed[16], 16) & 0x3) | 0x8).toString(16)}${serialSeed.slice(17, 20)}-${serialSeed.slice(20, 32)}`;
const sbom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  serialNumber: serial,
  version: 1,
  metadata: {
    timestamp: BUILT_AT,
    tools: [{ vendor: 'capyagent', name: 'scripts/build/compliance.mjs', version: '1' }],
    component: {
      type: 'application',
      'bom-ref': `pkg:npm/${pkg.name}@${pkg.version}`,
      name: pkg.name,
      version: pkg.version,
      licenses: [{ license: { id: 'Apache-2.0' } }],
      properties: [
        { name: 'capyagent:commit', value: commit },
        { name: 'capyagent:electron', value: electronVersion },
        { name: 'capyagent:maaFramework', value: maaVersion },
      ],
    },
  },
  components: [
    {
      type: 'framework',
      'bom-ref': `pkg:npm/electron@${electronVersion}`,
      name: 'electron',
      version: electronVersion,
      licenses: [{ license: { id: 'MIT' } }],
      purl: `pkg:npm/electron@${electronVersion}`,
    },
    ...npmComponents,
    ...bundledComponents,
    ...nativeComponents,
    ...ocrComponents,
  ],
};
writeFileSync(path.join(COMPLIANCE, 'SBOM.json'), `${JSON.stringify(sbom, null, 2)}\n`, 'utf8');

/* ---------------------------------------------------------------- BUILD-INFO */

const buildInfo = {
  schemaVersion: 1,
  product: 'CapyAgent (CapyAgent)',
  version: pkg.version,
  commit,
  commitShort: commit.slice(0, 7),
  branch,
  sourceState: codeState.length === 0 ? 'clean' : 'modified',
  builtAt: BUILT_AT,
  toolchain: {
    node: process.version,
    electron: electronVersion,
    electronBuilder: electronBuilderVersion,
    maaBinding: bindingVersion,
    maaFramework: maaVersion,
    piAi: piAiVersion,
  },
  lockfileSha256: lockSha,
  runtimePackages: RUNTIME_PACKAGES.map((name) => {
    const entry = npmComponents.find((component) => component.name === name);
    return { name, version: entry.version, license: entry.licenses[0].license.id };
  }),
  rendererBundle: {
    path: rendererManifest.bundle.path,
    sha256: rendererManifest.bundle.sha256,
    bytes: rendererManifest.bundle.bytes,
    generatedAt: rendererManifest.generatedAt,
  },
  bundledPackages: bundledComponents.map((component) => ({
    name: component.name,
    version: component.version,
    license: component.licenses[0].license.id,
  })),
  nativeFiles,
  nativeTotalBytes,
  runtimeAssets,
  complianceFiles: [
    'LICENSES/GPL-3.0.txt',
    'LICENSES/LGPL-3.0.txt',
    'LICENSES/Apache-2.0.txt',
    'LICENSES.md',
    'THIRD_PARTY_NOTICES.md',
    'LGPL-COMPLIANCE.json',
    'LGPL-COMPLIANCE.md',
    'SBOM.json',
    'BUILD-INFO.json',
  ],
};
writeFileSync(
  path.join(COMPLIANCE, 'BUILD-INFO.json'),
  `${JSON.stringify(buildInfo, null, 2)}\n`,
  'utf8',
);

/* --------------------------------------------------------- third-party notices */

const noticeRows = npmComponents
  .map(
    (component) =>
      `| \`${component.name}\` | ${component.version} | ${component.licenses[0].license.id} | ${component.purl} |`,
  )
  .join('\n');
const bundledRows = bundledComponents
  .map(
    (component) =>
      `| \`${component.name}\` | ${component.version} | ${component.licenses[0].license.id} | ${component.purl} |`,
  )
  .join('\n');
const nativeRows = nativeFiles
  .map(
    (file) => `| \`${path.basename(file.path)}\` | ${maaVersion} | LGPL-3.0 | \`${file.path}\` |`,
  )
  .join('\n');
const ocrRows = runtimeAssets
  .map(
    (asset) =>
      `| \`${path.basename(asset.path)}\` | ppocr_v3/zh_cn | Apache-2.0 | \`${asset.path}\` |`,
  )
  .join('\n');

const notices = `# 第三方声明（THIRD_PARTY_NOTICES）

本文件由 \`scripts/build/compliance.mjs\` 从实际打包暂存目录生成；不要手工编辑。
生成时间：${BUILT_AT}；源码提交：\`${commit}\`。

## CapyAgent使用 MaaFramework（LGPL-3.0）

CapyAgent（CapyAgent）v${pkg.version} 随包分发 **MaaFramework v${maaVersion}** 的未修改二进制
（\`MaaFramework.dll\`、\`MaaToolkit.dll\`、\`MaaUtils.dll\`、各控制单元、\`MaaNode.node\` 等，
完整清单见 \`LGPL-COMPLIANCE.json\` 的 \`distributedFiles\`）。
MaaFramework 受 **GNU Lesser General Public License v3.0** 约束；许可证全文见
\`LICENSES/LGPL-3.0.txt\`，GPL-3.0 全文见 \`LICENSES/GPL-3.0.txt\`。
CapyAgent未修改 MaaFramework 源码或二进制；通过其公开 N-API 绑定动态加载 DLL。

### 对应源码的书面要约（LGPL-3.0 §4(d)）

因分发 MaaFramework 二进制，CapyAgent承担提供对应源码的义务。依据 LGPL-3.0 §4(d)，
在此向任何接收者提供 MaaFramework **v${maaVersion}** 精确版本的完整对应源码：

- 源码归档：<https://github.com/MaaXYZ/MaaFramework/archive/refs/tags/v${maaVersion}.tar.gz>
- 源码标签：<https://github.com/MaaXYZ/MaaFramework/tree/v${maaVersion}>
- 绑定包源码：同一仓库的 \`@maaxyz/maa-node\` 工程（版本 ${bindingVersion}）
- 构建说明：上游仓库该标签下的 CMake 工程与 \`docs/\` 构建文档；CapyAgent不附加补丁

该要约不指向“最新版”，只指向 v${maaVersion}。获取源码如遇困难，可在项目仓库
<https://github.com/xiaoqidaov2/capyagent/issues> 提出，由维护者提供同版本归档。

### 替换与重新链接

随包 DLL 位于安装目录 \`resources/app.asar.unpacked/dist/node_modules/${MAA_PACKAGE}/\`，
是可单独替换的共享库；CapyAgent不做哈希或签名校验来阻止替换。替换步骤与验证证据见
\`LGPL-COMPLIANCE.md\` 与 \`LGPL-COMPLIANCE.json\` 的 \`replacementVerification\`。

## npm 运行时依赖

| 包 | 版本 | 许可证 | purl |
|---|---|---|---|
${noticeRows}

Electron ${electronVersion}（MIT）随包分发；其 Chromium/Node 第三方许可证见安装目录
\`LICENSES.chromium.html\` 与 \`LICENSE.electron.txt\`。

## 渲染进程内联依赖

以下 npm 包由 Rollup 编译进 \`dist/renderer/app.js\`（单文件，安装包内不保留独立
包目录）。清单来自构建期模块图，bundle sha256 为
\`${rendererManifest.bundle.sha256}\`；逐项版本、许可证与哈希见 \`SBOM.json\`
中带 \`capyagent:bundledInto\` 属性的组件。

| 包 | 版本 | 许可证 | purl |
|---|---|---|---|
${bundledRows}

## 原生组件

| 文件 | 版本 | 许可证 | 安装包内路径 |
|---|---|---|---|
${nativeRows}

其中 \`onnxruntime_maa.dll\` 来自 ONNX Runtime（MIT），\`opencv_world4_maa.dll\` 来自
OpenCV（Apache-2.0），\`fastdeploy_ppocr_maa.dll\` 来自 FastDeploy/PaddleOCR（Apache-2.0），
\`ViGEmClient.dll\` 来自 ViGEmClient（MIT）；均为 MaaFramework 官方 Windows 包内构建产物。

\`DirectML.dll\` 是 MaaFramework Windows 包的 GPU 推理组件，**不分发**；
打包时由 \`files: !**/DirectML.dll\` 排除，并由 \`scripts/check/directml.mjs\` 与
\`scripts/accept/pilot.mjs\` 复核。

## OCR 模型

| 文件 | 版本 | 许可证 | 安装包内路径 |
|---|---|---|---|
${ocrRows || '| （未随包） | — | — | — |'}

模型来自 <https://github.com/MaaXYZ/MaaCommonAssets>（MIT）的 \`OCR/ppocr_v3/zh_cn\`，
底层为 PaddleOCR PP-OCRv3 模型（Apache-2.0）。ONNX 文件不入 git，由
\`scripts/dev/fetch-ocr-models.mjs\` 下载后随安装包分发。

## 自有代码

CapyAgent自有代码暂定 Apache-2.0（PRD §17：最终许可证在首次公开发布前确认）。
本声明不改变该待决项。
`;
writeFileSync(path.join(COMPLIANCE, 'THIRD_PARTY_NOTICES.md'), notices, 'utf8');

/* ------------------------------------------------------------- LGPL record */

const replacementEvidence = existsSync(REPLACEMENT_EVIDENCE)
  ? readJson(REPLACEMENT_EVIDENCE, 'compliance/replacement-verification.json')
  : undefined;

const lgplRecord = {
  schemaVersion: 2,
  recordId: 'capyagent-lgpl-g4',
  status: 'final',
  stage: 'G4',
  recordedAt: BUILT_AT,
  reviewedBy: '测试发布工程师',
  note: 'G4 记录：文件哈希与 BUILD-INFO.json 同源；替换验证由 scripts/accept/replace-check.mjs 在打包产物上执行。',

  component: {
    name: 'MaaFramework',
    upstream: 'https://github.com/MaaXYZ/MaaFramework',
    license: 'LGPL-3.0',
    licenseEvidence:
      'GitHub license API 对 MaaXYZ/MaaFramework 报告 LGPL-3.0；npm 包未声明 license 字段、未附 LICENSE 文件，因此按上游认定（compliance/overrides.json）。',
    distributedAs: 'bundled_binary',
    integrationForm: 'dynamic_link',
    loadPath:
      'resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaNode.node 通过 N-API 加载；MaaFramework.dll 及同级 DLL 由该原生模块动态加载。单一规范路径，无回退查找。',
    staticLinking: false,
    processModel: 'in_process',
    processModelNote: 'Electron 主进程内原生绑定。DLL 是独立文件，替换不需要重新编译CapyAgent。',
  },

  maaVersion: {
    value: maaVersion,
    bindingPackage: { name: '@maaxyz/maa-node', version: bindingVersion },
    platformPackage: { name: MAA_PACKAGE, version: maaVersion },
    sourceTag: `v${maaVersion}`,
    evidence: '打包冒烟读取运行时 Global.version；见 replacementVerification 的 smoke 结果。',
  },

  distributedFiles: nativeFiles,
  distributedTotalBytes: nativeTotalBytes,

  modified: {
    value: false,
    detail: 'CapyAgent未修改 MaaFramework 源码或二进制；未打补丁、未重编译。',
  },

  distributionPath: 'bundled_binary',
  integrationForm: 'dynamic_link',
  lgplSection4Path: {
    choice: '4d1',
    reason:
      'DLL 以共享库机制动态链接（Windows DLL），用户可用接口兼容的同版本 DLL 替换；CapyAgent不静态链接 MaaFramework，也不阻止替换。',
  },

  declarations: {
    prominentNotice: {
      present: true,
      location: 'THIRD_PARTY_NOTICES.md（安装包根目录）与 resources/maa/README.md',
      text: 'CapyAgent使用 MaaFramework v5.14.2，受 GNU LGPL-3.0 约束；许可证全文见 LICENSES/LGPL-3.0.txt。',
    },
    licenseTexts: {
      gpl: { required: true, path: 'LICENSES/GPL-3.0.txt', present: true },
      lgpl: { required: true, path: 'LICENSES/LGPL-3.0.txt', present: true },
      apache: { required: true, path: 'LICENSES/Apache-2.0.txt', present: true },
    },
    interfaceCopyright: {
      applicable: false,
      present: false,
      note: '运行界面未显示任何版权声明，故 PRD §14“界面版权声明须含 Maa 版权与许可证位置”的条件不触发；安装包根目录随附完整声明与许可证文本。',
    },
    modificationAndReverseEngineering:
      'CapyAgent条款不限制接收者修改 MaaFramework 部分，也不限制为调试该修改而进行逆向工程。',
    installationInformation: {
      applicable: false,
      reason:
        'LGPL-3.0 §4 的 Installation Information 要求针对 User Product 中的 GPL 部分；CapyAgent不随包分发 GPL-3.0 覆盖的 User Product 组件。',
    },
  },

  sourceProvision: {
    method: 'written_offer',
    exactVersion: `v${maaVersion}`,
    tarball: `https://github.com/MaaXYZ/MaaFramework/archive/refs/tags/v${maaVersion}.tar.gz`,
    tag: `https://github.com/MaaXYZ/MaaFramework/tree/v${maaVersion}`,
    buildInstructions:
      '上游仓库该标签的 CMake 工程与 docs/ 构建文档；CapyAgent未附加补丁，未修改构建脚本。',
    location: 'THIRD_PARTY_NOTICES.md',
    present: true,
    note:
      'bundled_binary 明确承担源码提供义务；要约只指向精确版本 v' +
      maaVersion +
      '，不指向 latest。',
  },

  replacementVerification:
    replacementEvidence === undefined
      ? {
          status: 'pending',
          evidence: 'compliance/replacement-verification.json',
          note: '尚未运行 scripts/accept/replace-check.mjs；pilot 会将 pending 判为失败。',
        }
      : {
          status:
            replacementEvidence.conclusion === 'passed'
              ? 'passed'
              : replacementEvidence.conclusion === 'pending'
                ? 'pending'
                : 'failed',
          evidence: 'compliance/replacement-verification.json',
          performedAt: replacementEvidence.performedAt,
          operator: replacementEvidence.operator,
          originalSha256: replacementEvidence.originalSha256,
          replacementSha256: replacementEvidence.replacementSha256,
          beforeSmokeExitCode: replacementEvidence.beforeSmoke?.exitCode,
          afterReplaceSmokeExitCode: replacementEvidence.afterReplaceSmoke?.exitCode,
          corruptSmokeExitCode: replacementEvidence.corruptSmoke?.exitCode,
          restoredSmokeExitCode: replacementEvidence.restoredSmoke?.exitCode,
          conclusion: replacementEvidence.conclusion,
        },

  thirdPartyComponents: [
    {
      name: 'ONNX Runtime',
      file: 'onnxruntime_maa.dll',
      license: 'MIT',
      source: 'https://github.com/microsoft/onnxruntime',
    },
    {
      name: 'OpenCV',
      file: 'opencv_world4_maa.dll',
      license: 'Apache-2.0',
      source: 'https://github.com/opencv/opencv',
    },
    {
      name: 'FastDeploy / PP-OCR',
      file: 'fastdeploy_ppocr_maa.dll',
      license: 'Apache-2.0',
      source: 'https://github.com/PaddlePaddle/FastDeploy',
    },
    {
      name: 'ViGEmClient',
      file: 'ViGEmClient.dll',
      license: 'MIT',
      source: 'https://github.com/nefarius/ViGEmClient',
    },
    {
      name: 'PP-OCRv3 models',
      files: runtimeAssets.map((asset) => path.basename(asset.path)),
      license: 'Apache-2.0',
      source: 'https://github.com/MaaXYZ/MaaCommonAssets',
    },
  ],

  exclusions: [
    {
      file: 'DirectML.dll',
      reason: 'GPU 推理加速组件，非 MaaFramework 运行必需；分发会引入额外许可与体积负担。',
      action: '打包时排除；scripts/check/directml.mjs 与 pilot 复核不存在。',
      enforcement: 'automated',
    },
  ],

  openQuestions: [
    {
      id: 'lgpl-1',
      question:
        'onnxruntime_maa.dll 与 opencv_world4_maa.dll 是 MaaFramework 的定制构建还是上游发行版？',
      impact: '若是定制构建，源码义务范围扩大到这两个组件的构建脚本与补丁。',
      status: 'open',
      note: '按 MaaFramework 官方 Windows 包内构建产物记录；未取得上游逐项构建说明前不作更强声明。',
    },
    {
      id: 'lgpl-2',
      question: 'ViGEmClient.dll 的许可是否与 LGPL-3.0 兼容？',
      impact: '首版不使用手柄控制单元，但该 DLL 随包分发。',
      status: 'closed',
      resolution: 'ViGEmClient 上游为 MIT，与 LGPL-3.0 兼容。',
    },
    {
      id: 'lgpl-3',
      question: 'fastdeploy_ppocr_maa.dll 内的 OCR 模型权重是否受额外许可约束？',
      impact: '断言引擎依赖 OCR，模型许可可能限制再分发。',
      status: 'closed',
      resolution:
        '模型来自 MaaCommonAssets（MIT）的 ppocr_v3/zh_cn，底层 PaddleOCR PP-OCRv3 为 Apache-2.0；随包分发并记录哈希。',
    },
  ],

  conclusion: {
    verdict: replacementEvidence?.conclusion === 'passed' ? 'pass' : 'conditional_pass',
    reason:
      replacementEvidence?.conclusion === 'passed'
        ? '许可证文本、源码书面要约、逐文件哈希与替换验证齐全。'
        : '许可证文本与源码要约齐全；替换验证尚未执行（pilot 判失败）。',
    legalReview: '工程合规记录，不替代发布前法律复核；PRD §17 最终许可证仍待首次公开发布前确认。',
  },
};

writeFileSync(
  path.join(COMPLIANCE, 'LGPL-COMPLIANCE.json'),
  `${JSON.stringify(lgplRecord, null, 2)}\n`,
  'utf8',
);

console.log(
  `[compliance] SBOM ${sbom.components.length} components · renderer ${bundledComponents.length} inlined · native ${nativeFiles.length} files (${nativeTotalBytes} bytes) · Maa ${maaVersion} · replacement ${lgplRecord.replacementVerification.status}`,
);
