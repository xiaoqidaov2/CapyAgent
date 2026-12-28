import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { type CliIO, runCli } from '../../src/cli/index.js';
import { SETTINGS_AUDIT_FILE, SETTINGS_FILE } from '../../src/core/store/settings-store.js';

/**
 * `capyagent settings get|set`（TRD §3.12、§9.4）：与 GUI 共用同一 settings store。
 */

type Captured = { io: CliIO; out: string[]; err: string[] };

function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (line) => out.push(line), err: (line) => err.push(line) } };
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-settings-cli-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function lastJson<T>(output: string[]): T {
  return JSON.parse(output.join('\n')) as T;
}

type SettingsJson = {
  modelProfileName?: string;
  language: string;
};

test('settings get 在缺省时只输出可用配置和语言', async (t) => {
  const root = await tempRoot(t);
  const captured = capture();
  const code = await runCli(['--root', root, 'settings', 'get'], { io: captured.io });
  assert.equal(code, 0, captured.err.join('\n'));
  const view = lastJson<SettingsJson>(captured.out);
  assert.equal(view.language, 'zh-CN');
  assert.equal('defaultBudget' in view, false);
});

test('settings set 全字段写入，settings get 读回同一值，审计 who=cli', async (t) => {
  const root = await tempRoot(t);
  const set = capture();
  const code = await runCli(
    ['--root', root, 'settings', 'set', '--model-profile', '本地模型', '--language', 'zh-CN'],
    { io: set.io },
  );
  assert.equal(code, 0, set.err.join('\n'));
  const written = lastJson<SettingsJson>(set.out);
  assert.equal(written.modelProfileName, '本地模型');

  const got = capture();
  assert.equal(await runCli(['--root', root, 'settings', 'get'], { io: got.io }), 0);
  assert.deepEqual(lastJson<SettingsJson>(got.out), written);

  const stored = JSON.parse(
    await readFile(path.join(root, SETTINGS_FILE), 'utf8'),
  ) as SettingsJson & {
    schemaVersion?: number;
    updatedAt?: string;
  };
  assert.equal(stored.schemaVersion, 2);
  assert.equal(typeof stored.updatedAt, 'string');
  assert.equal(stored.modelProfileName, written.modelProfileName);
  assert.equal('defaultBudget' in stored, false);
  assert.equal(stored.language, written.language);
  const audit = await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8');
  assert.match(audit, /"who":"cli"/);
});

test('settings set 拒绝已删除的限制和端点选项，不能部分写入', async (t) => {
  const root = await tempRoot(t);
  for (const flag of [
    '--max-steps',
    '--max-duration-ms',
    '--max-tokens',
    '--max-cost',
    '--endpoint-id',
    '--allow-loopback',
  ]) {
    const captured = capture();
    assert.equal(
      await runCli(['--root', root, 'settings', 'set', '--model-id', 'new', flag, '100'], {
        io: captured.io,
      }),
      1,
      flag,
    );
  }
  await assert.rejects(readFile(path.join(root, SETTINGS_FILE)), { code: 'ENOENT' });
});

test('settings set 非法版本与空更新退出 1 且不落盘', async (t) => {
  const root = await tempRoot(t);
  for (const argv of [
    ['--expected-rev', 'abc'],
    ['--expected-rev', '-1'],
    ['--language', 'en-US'],
    [],
  ]) {
    const captured = capture();
    const code = await runCli(['--root', root, 'settings', 'set', ...argv], { io: captured.io });
    assert.equal(code, 1, `expected failure for ${argv.join(' ') || '<empty>'}`);
  }
  await assert.rejects(() => readFile(path.join(root, SETTINGS_FILE), 'utf8'), { code: 'ENOENT' });
});

test('settings 未知子命令退出 1', async () => {
  const captured = capture();
  assert.equal(await runCli(['settings', 'explode'], { io: captured.io }), 1);
  assert.match(captured.err.join('\n'), /settings/);
});
