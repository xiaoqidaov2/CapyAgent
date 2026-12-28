#!/usr/bin/env node
/**
 * GUI 打包暂存目录（Issue #27）。
 *
 * 本工作区的 `node_modules` 是指向另一棵安装树的 junction，electron-builder 的
 * 文件遍历不会跟随它，且 pi-ai 的 package.json 声明了本机未安装的可选 Provider，
 * 依赖树校验会失败。这里把「运行时真正需要的」文件复制成一份真实的 app 目录：
 *
 *   dist-pack/dist/**                    编译产物
 *   dist-pack/dist/node_modules/<pkg>/** 显式列出的生产包（不是整棵依赖树）
 *   dist-pack/package.json               去掉 dependencies，避免 electron-builder
 *                                        再按依赖树去校验未安装的可选 Provider
 *
 * 暂存目录每次构建重建，不是提交物。
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { RUNTIME_PACKAGES as PACKAGES } from './runtime-packages.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const stage = path.join(repoRoot, 'dist-pack');

async function main() {
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });

  await cp(path.join(repoRoot, 'dist'), path.join(stage, 'dist'), {
    recursive: true,
    dereference: true,
  });

  // The executable is built into dist/src/shared. Ship its matching native sources too.
  await cp(
    path.join(repoRoot, 'src/device/windows/native'),
    path.join(stage, 'dist/sources/windows'),
    {
      recursive: true,
    },
  );

  for (const name of PACKAGES) {
    const from = path.join(repoRoot, 'node_modules', ...name.split('/'));
    // 放在 dist/node_modules：Node 的模块解析会从 dist/src/main 逐级向上找到它；
    // electron-builder 的 files 匹配器对 app 根下的 node_modules 有硬编码排除。
    const to = path.join(stage, 'dist', 'node_modules', ...name.split('/'));
    await cp(from, to, { recursive: true, dereference: true });
  }

  const meta = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  if (meta.name !== 'capyagent') {
    throw new Error(`package.json name must be capyagent, got ${String(meta.name)}`);
  }
  if (
    typeof meta.version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(meta.version)
  ) {
    throw new Error(`package.json version is not SemVer: ${String(meta.version)}`);
  }
  const staged = {
    name: meta.name,
    version: meta.version,
    private: true,
    type: meta.type,
    main: meta.main,
    productName: 'CapyAgent',
    dependencies: {},
  };
  await writeFile(path.join(stage, 'package.json'), `${JSON.stringify(staged, null, 2)}\n`, 'utf8');

  console.log(
    `[stage-gui] CapyAgent ${meta.version}: ${PACKAGES.length} packages → ${path.relative(repoRoot, stage)}`,
  );
}

try {
  await main();
} catch (error) {
  console.error(`[stage-gui] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
