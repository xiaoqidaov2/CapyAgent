#!/usr/bin/env node
/**
 * 打包产物检查（Issue #27、TRD §8.7；Issue #69：渲染内联依赖）。
 *
 * 断言：
 *   1. `app.asar` 里有 pi-ai 与 Maa 绑定的 JS 入口（不是空壳）；
 *   2. `app.asar.unpacked` 里有 MaaFramework.dll 与 MaaNode.node（原生依赖可加载）；
 *   3. 整个 resources/ 下没有 DirectML.dll（合规）。
 *   4. `app.asar` 内的 renderer 模块图清单与 app.js 哈希一致；
 *      SBOM 逐项覆盖清单中的内联包（缺项即失败）。
 *   5. 主进程代码（dist/src，渲染源码除外）静态/动态导入的每个裸包名
 *      都在 asar 的 dist/node_modules 里（2026-12-24 真机因漏
 *      @modelcontextprotocol/sdk 启动即崩，新增此防回归检查）。
 *
 * 用法：node scripts/check/gui-package.mjs [dist-gui] [--sbom <SBOM.json>]
 * 退出码：0 通过，1 任何断言失败，2 路径/IO 错误。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import * as asar from '@electron/asar';
import {
  assertBundleMatchesManifest,
  parseRendererManifest,
  RENDERER_BUNDLE_PATH,
  RENDERER_MANIFEST_PATH,
} from '../build/renderer-manifest.mjs';
import { compareRendererBundle } from './renderer-sbom.mjs';

const EXPECTED_VERSION = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
).version;

const REQUIRED_IN_ASAR = [
  'package.json',
  'dist/node_modules/@earendil-works/pi-ai/dist/index.js',
  'dist/node_modules/@maaxyz/maa-node/dist/index-client.js',
  'dist/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js',
  'dist/node_modules/@napi-rs/keyring/index.js',
  'dist/src/main/main.js',
  'dist/src/app/worker-entry.js',
  'dist/sources/windows/sandbox.cpp',
  'dist/sources/windows/sandbox-files.h',
  'dist/sources/windows/sandbox-process.h',
  'dist/renderer/index.html',
  'dist/renderer/app.js',
  'dist/preload/main/preload.cjs',
];

const REQUIRED_UNPACKED = [
  'dist/src/shared/capyagent-sandbox.exe',
  'dist/node_modules/@maaxyz/maa-node-win32-x64/MaaFramework.dll',
  'dist/node_modules/@maaxyz/maa-node-win32-x64/MaaNode.node',
  'dist/node_modules/@napi-rs/keyring-win32-x64-msvc/keyring.win32-x64-msvc.node',
];

/**
 * 扫 asar 内主进程代码的裸包导入，逐个确认包已随包分发。
 * 渲染源码（dist/src/renderer）由 electron-vite 内联进 app.js，不走 Node 解析，跳过。
 * electron 由运行时提供。计算出的动态模块名（如 keyring）扫不到，靠 REQUIRED_IN_ASAR 钉住。
 */
function checkMainProcessImports(asarPath, entries, problems) {
  const importPattern =
    /^\s*(?:import|export)\s+(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gm;
  const packages = new Map();
  for (const entry of entries) {
    if (!entry.startsWith('dist/src/') || !entry.endsWith('.js')) continue;
    if (entry.startsWith('dist/src/renderer/')) continue;
    const code = asar.extractFile(asarPath, asarEntry(entry)).toString('utf8');
    for (const match of code.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2];
      if (
        specifier === undefined ||
        specifier.startsWith('.') ||
        specifier.startsWith('/') ||
        specifier.startsWith('node:') ||
        specifier === 'electron'
      ) {
        continue;
      }
      const parts = specifier.split('/');
      const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
      if (!packages.has(name)) packages.set(name, entry);
    }
  }
  for (const [name, from] of packages) {
    if (!entries.has(`dist/node_modules/${name}/package.json`)) {
      problems.push(
        `app.asar is missing runtime package ${name} (imported by ${from}); add it to scripts/build/runtime-packages.mjs`,
      );
    }
  }
  return packages.size;
}

/** Install-root files copied by electron-builder extraFiles/extraResources. */
const REQUIRED_INSTALL_FILES = [
  'LICENSE',
  'NOTICE',
  'LICENSES',
  'LICENSES.md',
  'THIRD_PARTY_NOTICES.md',
  'LGPL-COMPLIANCE.json',
  'LGPL-COMPLIANCE.md',
  'replacement-verification.json',
  'sbom.cdx.json',
  'BUILD-INFO.json',
  'resources/maa/README.md',
  'resources/maa/ocr/det.onnx',
  'resources/maa/ocr/rec.onnx',
  'resources/maa/ocr/keys.txt',
  'resources/input-hook/hook.ps1',
];

function checkInstallRoot(output, environmentVersion, problems) {
  const unpacked = path.join(output, 'win-unpacked');
  for (const required of REQUIRED_INSTALL_FILES) {
    if (!existsSync(path.join(unpacked, ...required.split('/')))) {
      problems.push(`install root is missing ${required}`);
    }
  }
  if (!existsSync(path.join(unpacked, 'resources', 'templates'))) {
    problems.push('install root is missing resources/templates directory');
  }
  const buildInfoPath = path.join(unpacked, 'BUILD-INFO.json');
  if (existsSync(buildInfoPath)) {
    try {
      const info = JSON.parse(readFileSync(buildInfoPath, 'utf8'));
      if (info.version !== EXPECTED_VERSION) {
        problems.push(
          `BUILD-INFO.json version is ${String(info.version)}, expected ${EXPECTED_VERSION}`,
        );
      }
      if (!String(info.product ?? '').includes('CapyAgent')) {
        problems.push(`BUILD-INFO.json product is not CapyAgent: ${String(info.product)}`);
      }
      if (environmentVersion !== undefined && info.version !== environmentVersion) {
        problems.push(
          `BUILD-INFO.json version ${info.version} differs from app.asar ${environmentVersion}`,
        );
      }
    } catch (error) {
      problems.push(`BUILD-INFO.json is not valid JSON: ${error.message}`);
    }
  }
  const sbomPath = path.join(unpacked, 'sbom.cdx.json');
  if (existsSync(sbomPath)) {
    try {
      const sbom = JSON.parse(readFileSync(sbomPath, 'utf8'));
      if (sbom.bomFormat !== 'CycloneDX' || sbom.specVersion !== '1.5') {
        problems.push('install root sbom.cdx.json is not CycloneDX 1.5');
      }
      const version = sbom.metadata?.component?.version;
      if (version !== EXPECTED_VERSION) {
        problems.push(`sbom.cdx.json version is ${String(version)}, expected ${EXPECTED_VERSION}`);
      }
      if (environmentVersion !== undefined && version !== environmentVersion) {
        problems.push(
          `sbom.cdx.json version ${String(version)} differs from app.asar ${environmentVersion}`,
        );
      }
    } catch (error) {
      problems.push(`sbom.cdx.json is not valid JSON: ${error.message}`);
    }
  }
}

// @electron/asar 的 extractFile 在 Windows 上要求反斜杠路径。
const asarEntry = (posixPath) => path.join(...posixPath.split('/'));

function walk(dir, hits) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, hits);
    else if (entry.isFile() && entry.name.toLowerCase() === 'directml.dll') hits.push(full);
  }
}

function parseArgs(argv) {
  let output;
  let sbom;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--sbom') {
      index += 1;
      if (argv[index] === undefined) throw new Error('--sbom requires a path');
      sbom = argv[index];
    } else if (output === undefined) {
      output = arg;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  return { output, sbom };
}

function checkSbom(manifest, output, explicitSbom) {
  const problems = [];
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const packagedSbom = path.join(output, 'win-unpacked', 'sbom.cdx.json');
  const repoFallback = path.join(repoRoot, 'compliance', 'SBOM.json');
  const sbomPath =
    explicitSbom === undefined
      ? existsSync(packagedSbom)
        ? packagedSbom
        : existsSync(repoFallback)
          ? repoFallback
          : undefined
      : path.resolve(explicitSbom);

  if (sbomPath === undefined) {
    problems.push('no SBOM found (win-unpacked/sbom.cdx.json or compliance/SBOM.json)');
    return { problems, sbomPath };
  }
  if (!existsSync(sbomPath)) {
    problems.push(`SBOM not found: ${sbomPath}`);
    return { problems, sbomPath };
  }
  let sbom;
  try {
    sbom = JSON.parse(readFileSync(sbomPath, 'utf8'));
  } catch (error) {
    problems.push(`SBOM is not valid JSON (${sbomPath}): ${error.message}`);
    return { problems, sbomPath };
  }
  problems.push(...compareRendererBundle(manifest, sbom).map((problem) => `SBOM: ${problem}`));
  return { problems, sbomPath };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[gui-package] error: ${error.message}`);
    return 2;
  }
  const output = path.resolve(
    options.output ?? path.join(import.meta.dirname, '..', '..', 'dist-gui'),
  );
  const resources = path.join(output, 'win-unpacked', 'resources');
  if (!existsSync(resources)) {
    console.error(`[gui-package] error: packaged resources not found: ${resources}`);
    return 2;
  }

  const problems = [];
  const asarPath = path.join(resources, 'app.asar');
  let manifest;
  if (!existsSync(asarPath)) {
    problems.push('resources/app.asar is missing');
  } else {
    const entries = new Set(
      asar.listPackage(asarPath).map((entry) => entry.replace(/\\/g, '/').replace(/^\//, '')),
    );
    for (const required of REQUIRED_IN_ASAR) {
      if (!entries.has(required)) problems.push(`app.asar is missing ${required}`);
    }
    checkMainProcessImports(asarPath, entries, problems);
    // 渲染产物由 electron-vite 打包后仍必须是独立的 `<script src>`，不能退回内联脚本。
    if (entries.has('dist/renderer/index.html')) {
      const htmlEntry = path.join('dist', 'renderer', 'index.html');
      const html = asar.extractFile(asarPath, htmlEntry).toString('utf8');
      if (!/<script[^>]*\bsrc="\.\/app\.js"/.test(html)) {
        problems.push('dist/renderer/index.html does not load ./app.js via <script src>');
      }
    }
    if (entries.has('package.json')) {
      try {
        const meta = JSON.parse(
          asar.extractFile(asarPath, asarEntry('package.json')).toString('utf8'),
        );
        if (meta.name !== 'capyagent') {
          problems.push(`app.asar package.json name is ${String(meta.name)}, expected capyagent`);
        }
        if (meta.version !== EXPECTED_VERSION) {
          problems.push(
            `app.asar package.json version is ${String(meta.version)}, expected ${EXPECTED_VERSION}`,
          );
        }
      } catch (error) {
        problems.push(`app.asar package.json is not valid JSON: ${error.message}`);
      }
    }
    // Issue #69：清单必须由构建产生，且与包内 app.js 哈希绑定。
    if (!entries.has(RENDERER_MANIFEST_PATH)) {
      problems.push(
        `app.asar is missing ${RENDERER_MANIFEST_PATH}; rebuild the renderer so it records bundled packages`,
      );
    } else {
      try {
        manifest = parseRendererManifest(
          asar.extractFile(asarPath, asarEntry(RENDERER_MANIFEST_PATH)).toString('utf8'),
          `packaged ${RENDERER_MANIFEST_PATH}`,
        );
        assertBundleMatchesManifest(
          manifest,
          asar.extractFile(asarPath, asarEntry(RENDERER_BUNDLE_PATH)),
          `packaged ${RENDERER_BUNDLE_PATH}`,
        );
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
        manifest = undefined;
      }
    }
  }

  let packagedVersion;
  if (existsSync(asarPath)) {
    try {
      const meta = JSON.parse(
        asar.extractFile(asarPath, asarEntry('package.json')).toString('utf8'),
      );
      packagedVersion = typeof meta.version === 'string' ? meta.version : undefined;
    } catch {
      packagedVersion = undefined;
    }
  }
  checkInstallRoot(output, packagedVersion, problems);

  let sbomPath;
  if (manifest !== undefined) {
    const sbomCheck = checkSbom(manifest, output, options.sbom);
    problems.push(...sbomCheck.problems);
    sbomPath = sbomCheck.sbomPath;
  }

  const unpacked = path.join(resources, 'app.asar.unpacked');
  for (const required of REQUIRED_UNPACKED) {
    if (!existsSync(path.join(unpacked, ...required.split('/')))) {
      problems.push(`app.asar.unpacked is missing ${required}`);
    }
  }

  const directMl = [];
  walk(resources, directMl);
  for (const hit of directMl) {
    problems.push(`DirectML.dll must not ship: ${path.relative(resources, hit)}`);
  }

  if (problems.length > 0) {
    console.error(`[gui-package] FAIL — ${problems.length} problem(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    return 1;
  }

  console.log(
    `[gui-package] OK — app.asar has pi-ai + Maa JS, unpacked MaaFramework.dll/MaaNode.node present, no DirectML.dll; SBOM covers ${manifest.packages.length} bundled renderer packages (${sbomPath}).`,
  );
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`[gui-package] error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
