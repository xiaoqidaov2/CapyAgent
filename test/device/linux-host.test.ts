import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import process from 'node:process';
import test, { type TestContext } from 'node:test';
import { CapyAgentError, ERROR, type ErrorCode } from '../../src/contracts/errors.js';
import {
  CLIPBOARD_WRITE_LIMIT,
  PATCH_MAX_BYTES,
  SEARCH_MAX_FILE_BYTES,
} from '../../src/contracts/host.js';
import { createLinuxHost } from '../../src/device/linux/host.js';

const linuxTest = process.platform === 'linux' ? test : test.skip;

async function fixture(t: TestContext, allowedExecutables: readonly string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'capy-linux-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    host: createLinuxHost({ workspaceRoot: root, allowedRoots: [root], allowedExecutables }),
  };
}

async function rejectsCode(promise: Promise<unknown>, code: ErrorCode, detail?: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CapyAgentError);
    assert.equal(error.code, code);
    if (detail !== undefined) assert.equal(error.detail, detail);
    return true;
  });
}

linuxTest('shell grants the chosen directory, not the entire authorized root', async (t) => {
  const { host, root } = await fixture(t);
  await host.makeDir({ path: 'job' });
  await writeFile(join(root, 'private'), 'unchanged');
  const result = await host.runShell({
    cwd: 'job',
    command: 'printf yes > here; cat ../private; (printf no > ../private); cat here',
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'yes');
  assert.equal(await readFile(join(root, 'private'), 'utf8'), 'unchanged');
});

linuxTest('shell uses a fenced cwd and reports exit status and bounded real output', async (t) => {
  const { host, root } = await fixture(t);
  const { root: outside } = await fixture(t);
  await host.makeDir({ path: 'nested' });
  const result = await host.runShell({
    cwd: 'nested',
    command: 'pwd; printf 确认 >&2; exit 7',
  });
  assert.equal(result.stdout.trim(), join(root, 'nested'));
  assert.equal(result.stderr, '确认');
  assert.equal(result.exitCode, 7);
  assert.equal(result.timedOut, false);
  assert.equal(result.cancelled, false);

  const noisy = await host.runShell({ command: 'printf "%19000s尾部" x' });
  assert.equal(noisy.exitCode, 0);
  assert.equal(noisy.truncated, true);
  assert.ok(Buffer.byteLength(noisy.stdout) <= 16 * 1024);
  assert.ok(noisy.stdout.endsWith('尾部'));
  await rejectsCode(host.runShell({ cwd: outside, command: 'exit 0' }), ERROR.DEVICE_PATH_ESCAPE);
});

linuxTest(
  'structured argv stays literal, explicit values are retained, and credentials are dropped',
  async (t) => {
    const { host } = await fixture(t, [process.execPath]);
    const text = '$(printf not-a-shell) ; *';
    const result = await host.runProcess({
      exe: basename(process.execPath),
      argv: [
        '-e',
        `const e = process.env; process.stdout.write(JSON.stringify([process.argv[1], e.CAPY_TEST_LABEL, 'CAPY_TEST_API_KEY' in e, 'LD_LIBRARY_PATH' in e]));`,
        text,
      ],
      env: {
        CAPY_TEST_LABEL: 'fixture',
        CAPY_TEST_API_KEY: 'fixture-only',
        LD_LIBRARY_PATH: '/not/a/real/loader/path',
      },
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout), [text, 'fixture', false, false]);
    const limited = await host.runProcess({
      exe: process.execPath,
      argv: ['-e', 'process.stdout.write("prefix-123456789-tail"); process.exitCode = 4'],
      outputLimitBytes: 4,
      fullOutputLimitBytes: 9,
    });
    assert.equal(limited.exitCode, 4);
    assert.equal(limited.stdout, 'tail');
    assert.equal(limited.truncated, true);
    assert.equal(limited.full?.stdout, '6789-tail');
    assert.equal(limited.full?.truncated, true);
    await rejectsCode(
      host.runProcess({ exe: '/bin/sh', argv: ['-c', 'exit 0'] }),
      ERROR.DEVICE_COMMAND_REFUSED,
    );
  },
);

function marker(t: TestContext, root: string, name: string): Promise<string> {
  const ready = Promise.withResolvers<string>();
  const watcher = watch(root, (_event, filename) => {
    if (filename !== name) return;
    void readFile(join(root, name), 'utf8').then(ready.resolve, ready.reject);
  });
  watcher.on('error', ready.reject);
  t.after(() => watcher.close());
  return ready.promise;
}

async function isLive(pid: number) {
  assert.ok(Number.isInteger(pid) && pid > 0);
  const state = await readFile(`/proc/${pid}/stat`, 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      // procfs can lose the task between open() and read().
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      return '';
    },
  );
  return state !== '' && state.charAt(state.lastIndexOf(')') + 2) !== 'Z';
}

linuxTest(
  'aborting a shell reclaims its same-group child and cannot start a pre-aborted call',
  { timeout: 5000 },
  async (t) => {
    const { host, root } = await fixture(t);
    const controller = new AbortController();
    t.after(() => controller.abort());
    const ready = marker(t, root, 'pid');
    const pending = host.runShell({
      command: 'sleep 20 & pid=$!; printf "%s" "$pid" > pid.tmp; mv pid.tmp pid; wait',
      signal: controller.signal,
    });
    const pid = Number(
      await Promise.race([
        ready,
        pending.then(() => assert.fail('shell exited before creating the marker')),
      ]),
    );
    controller.abort();
    const result = await pending;
    assert.equal(result.exitCode, null);
    assert.equal(result.cancelled, true);
    assert.equal(result.timedOut, false);
    assert.equal(await isLive(pid), false);

    const pre = await host.runShell({
      command: 'printf x > untouched',
      signal: AbortSignal.abort(),
    });
    assert.equal(pre.cancelled, true);
    await assert.rejects(lstat(join(root, 'untouched')), { code: 'ENOENT' });
  },
);

linuxTest(
  'timeout is distinct from cancellation and successful shell exit ends remaining group members',
  { timeout: 5000 },
  async (t) => {
    const { host } = await fixture(t);
    const timeout = await host.runShell({ command: 'sleep 20 & wait', timeoutMs: 50 });
    assert.equal(timeout.exitCode, null);
    assert.equal(timeout.cancelled, false);
    assert.equal(timeout.timedOut, true);

    for (const command of [
      'sleep 20 & printf "%s" "$!"',
      'sleep 20 >/dev/null 2>&1 & printf "%s" "$!"',
    ]) {
      const completed = await host.runShell({ command, timeoutMs: 1500 });
      assert.equal(completed.exitCode, 0);
      assert.equal(completed.timedOut, false);
      assert.equal(await isLive(Number(completed.stdout)), false, command);
    }
  },
);

linuxTest(
  'detached launch consumes approval only after a valid cwd and executable are pinned',
  { timeout: 5000 },
  async (t) => {
    const { root } = await fixture(t);
    const executable = join(root, 'Allowed');
    await writeFile(
      executable,
      '#!/bin/sh\nprintf "%s" "$1" > launched.tmp\nmv launched.tmp launched\n',
      { mode: 0o700 },
    );
    await copyFile(executable, join(root, 'allowed'));
    const alias = join(root, 'AllowedLink');
    await symlink(executable, alias);
    const host = createLinuxHost({
      workspaceRoot: root,
      allowedRoots: [root],
      allowedExecutables: [alias],
    });

    const identity = await host.executableIdentity({ executable: alias });
    assert.equal(identity.realPath, await realpath(executable));
    assert.match(identity.sha256, /^[a-f0-9]{64}$/);
    let approvals = 0;
    const beforeSpawn = () => {
      approvals += 1;
    };
    await rejectsCode(
      host.launch({ executable: join(root, 'allowed'), beforeSpawn }),
      ERROR.DEVICE_COMMAND_REFUSED,
    );
    await rejectsCode(
      host.launch({ executable: alias, cwd: 'missing', beforeSpawn }),
      ERROR.CONTRACT_PARAM_INVALID,
    );
    await rejectsCode(
      host.launch({ executable: alias, signal: AbortSignal.abort(), beforeSpawn }),
      ERROR.DEVICE_CANCELLED,
    );
    const abort = new AbortController();
    const pending = host.launch({ executable: alias, signal: abort.signal, beforeSpawn });
    abort.abort();
    await rejectsCode(pending, ERROR.DEVICE_CANCELLED);
    assert.equal(approvals, 0);

    const refusal = Object.assign(new Error('approval record missing'), { code: 'ENOENT' });
    await assert.rejects(
      host.launch({
        executable: alias,
        beforeSpawn: () => {
          throw refusal;
        },
      }),
      (error) => error === refusal,
    );
    await assert.rejects(lstat(join(root, 'launched')), { code: 'ENOENT' });

    const ready = marker(t, root, 'launched');
    const launched = await host.launch({ executable: alias, args: ['一个参数 ; *'], beforeSpawn });
    assert.ok(launched.pid !== undefined && launched.pid > 0);
    assert.equal(await ready, '一个参数 ; *');

    await rename(executable, join(root, 'original'));
    await copyFile(join(root, 'allowed'), executable);
    await rejectsCode(
      host.launch({ executable: alias, beforeSpawn }),
      ERROR.DEVICE_COMMAND_REFUSED,
    );
    assert.equal(await readFile(join(root, 'launched'), 'utf8'), '一个参数 ; *');
    assert.equal(approvals, 1);
  },
);

linuxTest(
  'file reads follow only in-root links and writes and moves never follow a link',
  async (t) => {
    const { host, root } = await fixture(t);
    const { root: outside } = await fixture(t);
    await writeFile(join(outside, 'fixture'), 'outside');
    await writeFile(join(root, 'a.txt'), 'inside');
    await symlink(outside, join(root, 'outside-link'));
    await symlink('a.txt', join(root, 'read-alias'));
    assert.equal((await host.readFile({ path: 'read-alias' })).content, 'inside');
    for (const attempt of [
      () => host.readFile({ path: `../${basename(outside)}/fixture` }),
      () => host.readFile({ path: 'outside-link/fixture' }),
      () => host.writeFile({ path: 'outside-link/fixture', content: 'not written' }),
      () => host.writeFile({ path: 'read-alias', content: 'not written' }),
      () => host.movePath({ from: 'a.txt', to: 'outside-link/fixture' }),
    ]) {
      await rejectsCode(attempt(), ERROR.DEVICE_PATH_ESCAPE);
    }
    assert.equal(await readFile(join(outside, 'fixture'), 'utf8'), 'outside');
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'inside');
    assert.deepEqual(await host.deletePath({ path: 'outside-link' }), {
      path: 'outside-link',
      kind: 'link',
    });
    assert.equal(await readFile(join(outside, 'fixture'), 'utf8'), 'outside');
    await rejectsCode(host.deletePath({ path: '.' }), ERROR.DEVICE_PATH_ESCAPE);
  },
);

linuxTest(
  'reads report a byte-limited UTF-8 prefix and independently paginated physical lines',
  async (t) => {
    const { host } = await fixture(t);
    await host.writeFile({ path: 'test.txt', content: '第一段\n第二段\n末\n' });
    const prefix = await host.readFile({ path: 'test.txt', maxBytes: 4 });
    assert.equal(prefix.content, '第');
    assert.equal(prefix.bytes, 3);
    assert.equal(prefix.truncated, true);
    assert.equal(prefix.totalLines, 3);
    const page = await host.readFile({ path: 'test.txt', maxBytes: 4, offset: 2, limit: 1 });
    assert.equal(page.content, '末');
    assert.equal(page.startLine, 3);
    assert.equal(page.endLine, 3);
    assert.equal(page.totalLines, 3);
    assert.equal(page.truncated, true, 'earlier lines are omitted');
    assert.equal((await host.statPath({ path: 'test.txt' })).size, 24);
  },
);

linuxTest(
  'exact patch rejects ambiguous and oversized edits without modifying the file',
  async (t) => {
    const { host, root } = await fixture(t);
    await host.writeFile({ path: 'script', content: 'old\nold\n' });
    await chmod(join(root, 'script'), 0o750);
    await rejectsCode(
      host.applyPatch({ path: 'script', oldText: 'old', newText: 'new' }),
      ERROR.DEVICE_PATCH_FAILED,
      'patch_ambiguous',
    );
    await rejectsCode(
      host.applyPatch({
        path: 'script',
        oldText: 'old',
        newText: 'x'.repeat(PATCH_MAX_BYTES),
        replaceAll: true,
      }),
      ERROR.DEVICE_PATCH_FAILED,
      'patch_too_large',
    );
    assert.equal(await readFile(join(root, 'script'), 'utf8'), 'old\nold\n');
    const patched = await host.applyPatch({
      path: 'script',
      oldText: 'old',
      newText: '$&',
      replaceAll: true,
    });
    assert.equal(patched.replacements, 2);
    assert.equal(patched.bytes, 6);
    assert.equal(await readFile(join(root, 'script'), 'utf8'), '$&\n$&\n');
    assert.equal((await lstat(join(root, 'script'))).mode & 0o777, 0o750);
  },
);

linuxTest('aborting during file preparation prevents all pending mutations', async (t) => {
  const { host, root } = await fixture(t);
  await writeFile(join(root, 'original'), 'before');
  await host.makeDir({ path: 'empty' });
  const mutations: ((signal: AbortSignal) => Promise<unknown>)[] = [
    (signal) => host.writeFile({ path: 'created', content: 'after', signal }),
    (signal) => host.writeFile({ path: 'original', content: 'after', signal }),
    (signal) => host.applyPatch({ path: 'original', oldText: 'before', newText: 'after', signal }),
    (signal) => host.movePath({ from: 'original', to: 'moved', signal }),
    (signal) => host.deletePath({ path: 'original', signal }),
    (signal) => host.deletePath({ path: 'empty', signal }),
    (signal) => host.makeDir({ path: 'new/nested', signal }),
  ];
  for (const mutate of mutations) {
    const controller = new AbortController();
    const pending = mutate(controller.signal);
    controller.abort();
    await rejectsCode(pending, ERROR.DEVICE_CANCELLED);
  }
  assert.equal(await readFile(join(root, 'original'), 'utf8'), 'before');
  assert.equal((await lstat(join(root, 'empty'))).isDirectory(), true);
  assert.deepEqual((await readdir(root)).sort(), ['empty', 'original']);
});

linuxTest(
  'directory listing is bounded and move and delete refuse accidental overwrite or recursive removal',
  async (t) => {
    const { host, root } = await fixture(t);
    assert.equal((await host.makeDir({ path: 'z/nested' })).created, true);
    assert.equal((await host.makeDir({ path: 'z/nested' })).created, false);
    await host.writeFile({ path: 'b', content: '57' });
    await host.writeFile({ path: 'a', content: '荟' });
    const page = await host.listDir({ path: '.', maxEntries: 1 });
    assert.equal(page.truncated, true);
    assert.deepEqual(
      page.entries.map(({ name, kind, bytes }) => ({ name, kind, bytes })),
      [{ name: 'a', kind: 'file', bytes: 3 }],
    );
    await rejectsCode(host.movePath({ from: 'a', to: 'b' }), ERROR.CONTRACT_PARAM_INVALID);
    await rejectsCode(host.deletePath({ path: 'z' }), ERROR.CONTRACT_PARAM_INVALID);
    assert.equal(await readFile(join(root, 'a'), 'utf8'), '荟');
    assert.equal(await readFile(join(root, 'b'), 'utf8'), '57');
    assert.deepEqual(await host.movePath({ from: 'a', to: 'z/nested/a' }), {
      from: 'a',
      to: 'z/nested/a',
    });
    assert.equal((await host.readFile({ path: 'z/nested/a' })).content, '荟');
    assert.equal((await host.deletePath({ path: 'z/nested/a' })).kind, 'file');
    assert.equal((await host.deletePath({ path: 'z/nested' })).kind, 'directory');
  },
);

linuxTest(
  'search matches nested paths and real line numbers but skips links, large files, and binary data',
  async (t) => {
    const { host, root } = await fixture(t);
    const { root: outside } = await fixture(t);
    await host.makeDir({ path: 'sub' });
    await host.writeFile({ path: 'sub/match.txt', content: 'other\n 内容 15\r\nother\n' });
    await host.writeFile({ path: 'sub/invalid.txt', content: 'AG1vY2s=', encoding: 'base64' });
    await writeFile(join(root, 'sub', 'large.txt'), '内容 16');
    await truncate(join(root, 'sub', 'large.txt'), 1024 * 1024);
    await writeFile(join(outside, 'else.txt'), '内容 17');
    await symlink(join(outside, 'else.txt'), join(root, 'sub', 'else.txt'));
    const result = await host.searchFiles({
      path: '.',
      glob: '**/*.txt',
      pattern: '^\\s*内容 \\d+',
    });
    assert.deepEqual(result.matches, [{ path: 'sub/match.txt', line: 2, text: '内容 15' }]);
    assert.equal(result.filesSkipped, 3);
    assert.equal(result.truncated, false);
    await rejectsCode(
      host.searchFiles({ path: '.', pattern: '[' }),
      ERROR.CONTRACT_PARAM_INVALID,
      'search_pattern',
    );
  },
);

linuxTest('binary files consume the same search read budget as text files', async (t) => {
  const { host, root } = await fixture(t);
  for (let index = 0; index < 65; index += 1) {
    const path = join(root, `binary-${index}`);
    await writeFile(path, '');
    await truncate(path, SEARCH_MAX_FILE_BYTES);
  }
  const result = await host.searchFiles({ path: '.', pattern: 'marker' });
  assert.deepEqual(result.matches, []);
  assert.ok(result.filesSkipped > 0);
  assert.equal(result.truncated, true, 'the binary data exceeds the aggregate read budget');
});

linuxTest(
  'no display means clipboard is unavailable and global mouse/keyboard remain denied',
  async (t) => {
    const keys = ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE'] as const;
    for (const key of keys) {
      const previous = process.env[key];
      delete process.env[key];
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    const { host } = await fixture(t);
    await rejectsCode(host.clipboardRead(), ERROR.DEVICE_INPUT_UNAVAILABLE);
    await rejectsCode(host.clipboardWrite({ text: '不应写入' }), ERROR.DEVICE_INPUT_UNAVAILABLE);
    await rejectsCode(
      host.clipboardWrite({ text: 'x'.repeat(CLIPBOARD_WRITE_LIMIT + 1) }),
      ERROR.CONTRACT_PARAM_INVALID,
    );
    await rejectsCode(host.osClick({ x: 0, y: 0 }), ERROR.DEVICE_FOREGROUND_NOT_ALLOWED);
    await rejectsCode(host.osKey({ keys: ['enter'] }), ERROR.DEVICE_FOREGROUND_NOT_ALLOWED);

    process.env.XDG_SESSION_TYPE = 'wayland';
    process.env.DISPLAY = ':0';
    await assert.rejects(host.clipboardRead(), { message: /Wayland/ });
  },
);
