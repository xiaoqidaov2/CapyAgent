import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveDefaultHookScript } from '../../src/main/services/real-service.js';

/**
 * 安装版录制钩子的路径解析（`resourcesPath/input-hook/hook.ps1`）。
 *
 * 开发树没有 `process.resourcesPath`；打包后 Electron 注入它，脚本由
 * `electron-builder.yml` 的 extraResources 复制到该目录。解析函数必须优先用
 * 安装包内脚本，缺失时才回退仓库路径。
 */

test('打包产物存在 input-hook/hook.ps1 时优先使用 resourcesPath', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-hook-'));
  try {
    const hookDir = path.join(root, 'input-hook');
    await mkdir(hookDir, { recursive: true });
    const hook = path.join(hookDir, 'hook.ps1');
    await writeFile(hook, '# packaged hook\n', 'utf8');
    assert.equal(resolveDefaultHookScript(root), hook);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resourcesPath 下没有脚本时回退到仓库 resources/input-hook/hook.ps1', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-hook-empty-'));
  try {
    const resolved = resolveDefaultHookScript(root);
    assert.equal(path.basename(resolved), 'hook.ps1');
    assert.equal(path.basename(path.dirname(resolved)), 'input-hook');
    assert.equal(existsSync(resolved), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('没有 resourcesPath（开发树/测试）时仍能解析到仓库脚本', () => {
  const resolved = resolveDefaultHookScript(undefined);
  assert.equal(existsSync(resolved), true);
  assert.equal(path.basename(resolved), 'hook.ps1');
});

test('electron-vite 单文件 main（dist/src/main/main.js）仍能解析到仓库脚本', () => {
  // bundle 比 tsc 布局浅一层：按三层上溯必须命中仓库 resources，而不是越过仓库根。
  const bundledMain = pathToFileURL(
    path.join(process.cwd(), 'dist', 'src', 'main', 'main.js'),
  ).href;
  const resolved = resolveDefaultHookScript(undefined, bundledMain);
  assert.equal(resolved, path.resolve(process.cwd(), 'resources', 'input-hook', 'hook.ps1'));
  assert.equal(existsSync(resolved), true);
});
