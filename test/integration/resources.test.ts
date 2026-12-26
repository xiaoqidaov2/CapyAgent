import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { resolveResources } from '../../src/app/resources.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';

/**
 * T28 resource resolution (differentCwd):
 *   - packaged GUI/CLI resolve under process.resourcesPath from TEMP, a cwd with
 *     spaces/中文, and a shortcut-like launch directory;
 *   - removing a packaged template directory (even with a valid dev checkout and
 *     a decoy cwd/resources tree) fails explicitly instead of falling back;
 *   - development mode requires an explicit devRoot.
 */

async function buildPackagedTree(root: string): Promise<void> {
  await mkdir(path.join(root, 'maa', 'ocr'), { recursive: true });
  await mkdir(path.join(root, 'templates'), { recursive: true });
  await mkdir(path.join(root, 'input-hook'), { recursive: true });
  await writeFile(path.join(root, 'maa', 'README.md'), '# maa\n', 'utf8');
  await writeFile(path.join(root, 'templates', 'sample.json'), '{}\n', 'utf8');
  await writeFile(path.join(root, 'input-hook', 'hook.ps1'), '# hook\n', 'utf8');
}

async function withCwd<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await run();
  } finally {
    process.chdir(previous);
  }
}

function readProcessResourcesPath(): string | undefined {
  const value: unknown = Reflect.get(process, 'resourcesPath');
  return typeof value === 'string' ? value : undefined;
}

function withProcessResourcesPath<T>(value: string, run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  Object.defineProperty(process, 'resourcesPath', {
    value,
    configurable: true,
    writable: true,
  });
  try {
    return run();
  } finally {
    if (descriptor === undefined) {
      Reflect.deleteProperty(process, 'resourcesPath');
    } else {
      Object.defineProperty(process, 'resourcesPath', descriptor);
    }
  }
}

test('differentCwd: packaged resources resolve under process.resourcesPath from TEMP, a 中文/space cwd and a shortcut directory', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'capyagent-resources-'));
  try {
    const packagedRoot = path.join(base, 'Program Files', 'CapyAgent 中文', 'resources');
    await buildPackagedTree(packagedRoot);

    const tempCwd = await mkdtemp(path.join(tmpdir(), 'capyagent-cwd-'));
    const spacedCwd = path.join(base, '带 空格 的目录');
    const shortcutDir = path.join(base, 'Desktop', '快捷方式');
    await mkdir(spacedCwd, { recursive: true });
    await mkdir(shortcutDir, { recursive: true });
    await writeFile(path.join(shortcutDir, 'CapyAgent.lnk'), 'shortcut placeholder\n', 'utf8');
    // Decoy development-looking tree in cwd: a packaged launch must ignore it.
    await mkdir(path.join(shortcutDir, 'resources', 'templates'), { recursive: true });
    await writeFile(path.join(shortcutDir, 'resources', 'templates', 'DECOY.json'), '{}\n');

    const cwds = [tmpdir(), tempCwd, spacedCwd, shortcutDir];
    try {
      for (const cwd of cwds) {
        await withCwd(cwd, async () => {
          const resolved = withProcessResourcesPath(
            readProcessResourcesPath() ?? packagedRoot,
            () => {
              const resourcesPath = readProcessResourcesPath() ?? packagedRoot;
              assert.equal(resourcesPath, packagedRoot);
              const value = resolveResources({
                packaged: true,
                resourcesPath,
                devRoot: path.resolve('.'), // must be ignored when packaged
              });
              assert.equal(value.root, resourcesPath);
              return value;
            },
          );
          assert.equal(resolved.root, packagedRoot);
          assert.equal(resolved.maa, path.join(packagedRoot, 'maa'));
          assert.equal(resolved.ocr, path.join(packagedRoot, 'maa', 'ocr'));
          assert.equal(resolved.templates, path.join(packagedRoot, 'templates'));
          assert.equal(resolved.hook, path.join(packagedRoot, 'input-hook', 'hook.ps1'));
          assert.equal(
            resolved.workers,
            path.join(packagedRoot, 'app.asar', 'dist', 'src', 'app', 'worker-entry.js'),
          );
          assert.notEqual(resolved.templates, path.join(cwd, 'resources', 'templates'));
        });
      }
    } finally {
      await rm(tempCwd, { recursive: true, force: true });
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('a removed packaged templates directory is an explicit resource error, never a dev fallback', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'capyagent-resources-missing-'));
  const previous = process.cwd();
  try {
    const packagedRoot = path.join(base, 'resources');
    await buildPackagedTree(packagedRoot);
    const decoyCwd = path.join(base, 'workspace');
    // A decoy cwd with a valid-looking resources tree must not be used.
    await buildPackagedTree(path.join(decoyCwd, 'resources'));
    await rm(path.join(packagedRoot, 'templates'), { recursive: true, force: true });

    process.chdir(decoyCwd);
    assert.throws(
      () =>
        resolveResources({
          packaged: true,
          resourcesPath: packagedRoot,
          devRoot: path.resolve('.'), // valid decoy dev root, still ignored
        }),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.code, ERROR.ENVIRONMENT_UNSUPPORTED);
        assert.equal(error.detail, 'resource_missing');
        assert.match(error.message, /templates/);
        assert.ok(error.message.includes(packagedRoot));
        return true;
      },
    );
    // The decoy is untouched and still exists; only the packaged copy failed.
    assert.ok(existsSync(path.join(decoyCwd, 'resources', 'templates')));
  } finally {
    process.chdir(previous);
    await rm(base, { recursive: true, force: true });
  }
});

test('packaged resolution rejects a missing hook script and missing resourcesPath', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'capyagent-resources-hook-'));
  try {
    const packagedRoot = path.join(base, 'resources');
    await buildPackagedTree(packagedRoot);
    await rm(path.join(packagedRoot, 'input-hook'), { recursive: true, force: true });
    assert.throws(
      () => resolveResources({ packaged: true, resourcesPath: packagedRoot }),
      (error: unknown) =>
        error instanceof CapyAgentError &&
        error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
        /input hook|hook\.ps1/.test(error.message),
    );
    assert.throws(
      () => resolveResources({ packaged: true }),
      (error: unknown) =>
        error instanceof CapyAgentError &&
        error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
        /resourcesPath/.test(error.message),
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('development mode requires an explicit devRoot and shares the same layout', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'capyagent-resources-dev-'));
  try {
    await buildPackagedTree(path.join(base, 'resources'));
    assert.throws(
      () => resolveResources({ packaged: false }),
      (error: unknown) =>
        error instanceof CapyAgentError &&
        error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
        /devRoot/.test(error.message),
    );
    const resolved = resolveResources({ packaged: false, devRoot: base });
    assert.equal(resolved.root, path.join(base, 'resources'));
    assert.equal(resolved.maa, path.join(base, 'resources', 'maa'));
    assert.equal(resolved.ocr, path.join(base, 'resources', 'maa', 'ocr'));
    assert.equal(resolved.templates, path.join(base, 'resources', 'templates'));
    assert.equal(resolved.hook, path.join(base, 'resources', 'input-hook', 'hook.ps1'));
    assert.equal(resolved.workers, path.join(base, 'dist', 'src', 'app', 'worker-entry.js'));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
