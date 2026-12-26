import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test, { after, before } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { ErrorCode } from '../../src/contracts/errors.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { type HostPolicy, SEARCH_PATTERN_MAX_CHARS } from '../../src/contracts/host.js';
import { WindowsHost, type WindowsHostOptions } from '../../src/device/windows/host-actions.js';

const execFileAsync = promisify(execFile);
let root = '';
let outside = '';
let host: WindowsHost;

async function expectCode(
  promise: Promise<unknown>,
  code: ErrorCode,
  detail?: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CapyAgentError, 'expected a CapyAgentError');
    assert.equal(error.code, code);
    if (detail !== undefined) assert.equal(error.detail, detail);
    return true;
  });
}

function policy(overrides: Partial<HostPolicy> = {}): HostPolicy {
  return {
    allowedRoots: [root],
    cwd: root,
    allowedExecutables: [],
    ...overrides,
  };
}

/** Wait for a process-created marker instead of guessing a startup duration. */
async function waitForFile(target: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await readFile(target, 'utf8');
      return;
    } catch {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${target}`);
      await delay(10);
    }
  }
}

function makeHost(overrides: Partial<HostPolicy> = {}, options: Partial<WindowsHostOptions> = {}) {
  return new WindowsHost({ policy: policy(overrides), ...options });
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'capyagent-host-root-'));
  outside = await mkdtemp(join(tmpdir(), 'capyagent-host-outside-'));
  await writeFile(join(root, 'inside.txt'), 'inside-payload', 'utf8');
  await writeFile(join(outside, 'secret.txt'), 'outside-payload', 'utf8');
  host = makeHost();
});

after(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

/* ------------------------------------------------------------ path fence */

test('path fence: a file inside the allowed root is readable', async () => {
  const result = await host.readFile({ path: join(root, 'inside.txt') });
  assert.equal(result.content, 'inside-payload');
  assert.equal(result.bytes, 14);
  assert.equal(result.truncated, false);
});

test('path fence: a `..` escape is rejected', async () => {
  const escaped = join(root, '..', 'capyagent-host-outside-file.txt');
  await writeFile(escaped, 'escaped', 'utf8');
  await expectCode(
    host.readFile({ path: join(root, '..', '..', 'etc', 'passwd') }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await expectCode(host.readFile({ path: escaped }), ERROR.DEVICE_PATH_ESCAPE, 'out_of_root');
  await rm(escaped, { force: true });
});

test('path fence: an absolute path outside every root is rejected', async () => {
  await expectCode(
    host.readFile({ path: join(outside, 'secret.txt') }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await expectCode(
    host.writeFile({ path: join(outside, 'new.txt'), content: 'x' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await expectCode(host.listDir({ path: outside }), ERROR.DEVICE_PATH_ESCAPE, 'out_of_root');
});

test('path fence: a directory link pointing outside the root is rejected', async (t) => {
  const link = join(root, 'escape-link');
  try {
    // A junction needs no privilege on Windows; a POSIX directory symlink is the
    // closest equivalent.
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') {
      t.skip(`directory links unavailable: ${code}`);
      return;
    }
    throw error;
  }
  await expectCode(
    host.readFile({ path: join(link, 'secret.txt') }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await expectCode(host.listDir({ path: link }), ERROR.DEVICE_PATH_ESCAPE, 'out_of_root');
  await rm(link, { recursive: true, force: true });
});

test('path fence: a device path is rejected before touching the filesystem', async () => {
  await expectCode(
    host.readFile({ path: '\\\\.\\PhysicalDrive0' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await expectCode(
    host.readFile({ path: '\\\\?\\C:\\Windows\\win.ini' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
});

test('path fence: write through a link that points outside is rejected and untouched', async (t) => {
  const target = join(outside, 'write-target.txt');
  await writeFile(target, 'before', 'utf8');
  const link = join(root, 'write-link');
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') {
      t.skip(`directory links unavailable: ${code}`);
      return;
    }
    throw error;
  }
  await expectCode(
    host.writeFile({ path: join(link, 'write-target.txt'), content: 'after' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  assert.equal(await readFile(target, 'utf8'), 'before');
  await rm(link, { recursive: true, force: true });
  await rm(target, { force: true });
});

/* ------------------------------------------------------------------ shell */

// Vary the host process's cwd without changing it for other tests.
async function runShellFrom(processCwd: string, command: string, policyCwd?: string) {
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
import { WindowsHost } from ${JSON.stringify(new URL('../../src/device/windows/host-actions.js', import.meta.url).href)};
const [root, command, cwd] = process.argv.slice(1);
const policy = { allowedRoots: [root], allowedExecutables: [], ...(cwd === undefined ? {} : { cwd }) };
const host = new WindowsHost({ policy });
const outcome = await host.runShell({ command, timeoutMs: 10_000 }).then(
  ({ exitCode, stderr }) => ({ exitCode, stderr }),
  ({ code, detail }) => ({ code, detail }),
);
process.stdout.write(JSON.stringify(outcome));
`,
      '--',
      root,
      command,
      ...(policyCwd === undefined ? [] : [policyCwd]),
    ],
    { cwd: processCwd, timeout: 15_000 },
  );
  return JSON.parse(stdout);
}

test('runShell defaults to the process cwd inside an allowed root', async () => {
  const cwd = join(root, 'shell-process-cwd');
  await mkdir(cwd);
  assert.deepEqual(await runShellFrom(cwd, 'echo inherited>inherited-cwd.txt'), {
    exitCode: 0,
    stderr: '',
  });
  assert.equal((await readFile(join(cwd, 'inherited-cwd.txt'), 'utf8')).trim(), 'inherited');
  await assert.rejects(readFile(join(root, 'inherited-cwd.txt')), { code: 'ENOENT' });
});

test('runShell rejects a default process cwd outside the allowed roots', async () => {
  assert.deepEqual(await runShellFrom(outside, 'echo rejected>rejected-cwd.txt'), {
    code: ERROR.DEVICE_PATH_ESCAPE,
    detail: 'out_of_root',
  });
  for (const dir of [root, outside]) {
    await assert.rejects(readFile(join(dir, 'rejected-cwd.txt')), { code: 'ENOENT' });
  }
});

test('runShell defaults to a relative policy cwd resolved from the process cwd', async () => {
  const policyCwd = 'shell-policy-cwd';
  await mkdir(join(root, policyCwd));
  assert.deepEqual(await runShellFrom(root, 'echo policy>policy-cwd.txt', policyCwd), {
    exitCode: 0,
    stderr: '',
  });
  assert.equal((await readFile(join(root, policyCwd, 'policy-cwd.txt'), 'utf8')).trim(), 'policy');
});

test('runShell fences its cwd and a child cannot read outside that directory', async () => {
  await expectCode(host.runShell({ cwd: outside, command: 'echo nope' }), ERROR.DEVICE_PATH_ESCAPE);
  await expectCode(
    makeHost({ cwd: outside }).runShell({ command: 'echo nope' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  const cwd = 'shell-explicit-cwd';
  await mkdir(join(root, cwd));
  const result = await host.runShell({
    cwd,
    command: `"${process.execPath}" -e "const fs=require('node:fs');fs.writeFileSync('local','ok');try{fs.readFileSync(process.argv[1]);process.exit(9)}catch(e){process.stdout.write(e.code)}" "${join(outside, 'secret.txt')}"`,
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /^(EACCES|EPERM)$/u);
  assert.equal(await readFile(join(root, cwd, 'local'), 'utf8'), 'ok');
});

test('runShell returns exit code and stdout', async () => {
  const result = await host.runShell({
    command: `"${process.execPath}" -e "process.stdout.write('hello')"`,
    timeoutMs: 20_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'hello');
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
});

test('runShell reports a non-zero exit code', async () => {
  const result = await host.runShell({
    command: `"${process.execPath}" -e "process.exit(7)"`,
    timeoutMs: 20_000,
  });
  assert.equal(result.exitCode, 7);
  assert.equal(result.timedOut, false);
});

test('runShell kills a command at the timeout and flags timedOut', async () => {
  const started = Date.now();
  const result = await host.runShell({
    command: `"${process.execPath}" -e "setTimeout(() => {}, 60000)"`,
    timeoutMs: 300,
  });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 10_000, 'timeout must not wait for the full command');
});

test('runShell truncates output at the policy limit and flags truncated', async () => {
  const tiny = makeHost({ outputLimitBytes: 32 });
  const result = await tiny.runShell({
    command: `"${process.execPath}" -e "process.stdout.write('x'.repeat(200))"`,
    timeoutMs: 20_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.length, 32);
  assert.equal(result.truncated, true);
});

test('runShell truncation keeps the tail and redacts credentials', async () => {
  const tiny = makeHost({ outputLimitBytes: 96 });
  const result = await tiny.runShell({
    command: `"${process.execPath}" -e "process.stdout.write('x'.repeat(200)+'TAIL API_KEY=supersecret')"`,
    timeoutMs: 20_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.truncated, true);
  assert.ok(result.stdout.length <= 96);
  assert.match(result.stdout, /TAIL/);
  assert.ok(!result.stdout.includes('supersecret'));
  assert.match(result.stdout, /API_KEY=\[redacted\]/);
});

test('runShell cancellation stops the owned command and reports cancelled', async () => {
  const ready = join(root, 'shell-cancel-ready.txt');
  const marker = join(root, 'shell-cancel-marker.txt');
  await rm(ready, { force: true });
  await rm(marker, { force: true });
  const controller = new AbortController();
  const pending = host.runShell({
    command: `"${process.execPath}" -e "require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(() => require('node:fs').writeFileSync(process.argv[2], 'late'), 800)" "${ready}" "${marker}"`,
    timeoutMs: 20_000,
    signal: controller.signal,
  });
  await waitForFile(ready);
  controller.abort();
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
  await assert.rejects(readFile(marker, 'utf8'));
});

/* ------------------------------------------------------- structured process */

test('runProcess passes argv separately, sanitizes env and redacts output', async () => {
  const script = join(root, 'inspector.cjs');
  await writeFile(
    script,
    `console.log(JSON.stringify({argv:process.argv.slice(2),safe:process.env.CAPY_SAFE_TEST??null,leaked:process.env.API_TOKEN??null}));\n`,
    'utf8',
  );
  const allowed = makeHost({ allowedExecutables: [process.execPath] });
  const result = await allowed.runProcess({
    exe: process.execPath,
    argv: [script, 'a b', '"quoted"'],
    cwd: root,
    env: { CAPY_SAFE_TEST: 'ok', API_TOKEN: 'super-secret-token' },
    timeoutMs: 20_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.cancelled, false);
  const parsed = JSON.parse(result.stdout) as {
    argv: string[];
    safe: string | null;
    leaked: string | null;
  };
  assert.deepEqual(parsed.argv, ['a b', '"quoted"']);
  assert.equal(parsed.safe, 'ok');
  assert.equal(parsed.leaked, null);
  const redacted = await allowed.runProcess({
    exe: process.execPath,
    argv: ['-e', "process.stdout.write('Authorization: Bearer supersecretoauth')"],
    cwd: root,
    timeoutMs: 20_000,
  });
  assert.equal(redacted.exitCode, 0);
  assert.ok(!redacted.stdout.includes('supersecretoauth'));
  assert.match(redacted.stdout, /Bearer \[redacted\]/);
});

test('runProcess keeps a 16 KiB tail preview and a bounded full output', async () => {
  const allowed = makeHost({ allowedExecutables: [process.execPath] });
  const result = await allowed.runProcess({
    exe: process.execPath,
    argv: ['-e', "process.stdout.write('x'.repeat(20000)+'PROCESS_TAIL')"],
    cwd: root,
    outputLimitBytes: 64,
    timeoutMs: 20_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.truncated, true);
  assert.ok(result.stdout.length <= 64);
  assert.ok(result.stdout.endsWith('PROCESS_TAIL'));
  assert.equal(result.full?.stdout.endsWith('PROCESS_TAIL'), true);
  assert.ok((result.full?.stdout.length ?? 0) > 64);
});

test('runProcess timeout kills the owned grandchild process and reports timeout', async () => {
  const allowed = makeHost({ allowedExecutables: [process.execPath] });
  const pidFile = join(root, 'grandchild-timeout.pid');
  const spawner = join(root, 'spawner.cjs');
  await writeFile(
    spawner,
    `const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(process.argv[2],String(c.pid));setInterval(()=>{},1000);\n`,
    'utf8',
  );
  await rm(pidFile, { force: true });
  const result = await allowed.runProcess({
    exe: process.execPath,
    argv: [spawner, pidFile],
    cwd: root,
    timeoutMs: 250,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.cancelled, false);
  assert.ok(result.durationMs < 10_000);
  const grandchild = Number(await readFile(pidFile, 'utf8'));
  assert.ok(grandchild > 0);
  let alive = true;
  for (let attempt = 0; attempt < 50 && alive; attempt += 1) {
    try {
      process.kill(grandchild, 0);
      await delay(20);
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, 'grandchild must be reclaimed with the owned process tree');
});

test('runProcess signal cancellation reclaims the tree and pre-abort spawns nothing', async () => {
  const allowed = makeHost({ allowedExecutables: [process.execPath] });
  const preMarker = join(root, 'pre-abort-marker.txt');
  await rm(preMarker, { force: true });
  const pre = await allowed.runProcess({
    exe: process.execPath,
    argv: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(preMarker)},'x')`],
    cwd: root,
    signal: AbortSignal.abort(),
    timeoutMs: 20_000,
  });
  assert.equal(pre.cancelled, true);
  await assert.rejects(readFile(preMarker, 'utf8'));

  const pidFile = join(root, 'grandchild-abort.pid');
  const spawner = join(root, 'spawner-abort.cjs');
  await writeFile(
    spawner,
    `const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(process.argv[2],String(c.pid));setInterval(()=>{},1000);\n`,
    'utf8',
  );
  await rm(pidFile, { force: true });
  const controller = new AbortController();
  const pending = allowed.runProcess({
    exe: process.execPath,
    argv: [spawner, pidFile],
    cwd: root,
    signal: controller.signal,
    timeoutMs: 20_000,
  });
  await waitForFile(pidFile);
  controller.abort();
  const result = await pending;
  assert.equal(result.cancelled, true);
  const grandchild = Number(await readFile(pidFile, 'utf8'));
  let alive = true;
  for (let attempt = 0; attempt < 50 && alive; attempt += 1) {
    try {
      process.kill(grandchild, 0);
      await delay(20);
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false);
});

test('runProcess refuses unallowlisted executables and cwd outside the roots', async () => {
  const allowed = makeHost({ allowedExecutables: [process.execPath] });
  await expectCode(
    allowed.runProcess({ exe: '/bin/sh', argv: ['-c', 'echo nope'], cwd: root }),
    ERROR.DEVICE_COMMAND_REFUSED,
    'executable_not_allowed',
  );
  await expectCode(
    allowed.runProcess({ exe: process.execPath, argv: ['-e', '0'], cwd: outside }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
});

test('runShell clamps a timeout above the ceiling instead of rejecting', async () => {
  const result = await host.runShell({
    command: `"${process.execPath}" -e "process.stdout.write('ok')"`,
    timeoutMs: 10_000_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'ok');
});

test('runShell refuses destructive patterns without executing them', async () => {
  for (const command of [
    'rm -rf /',
    'shutdown /s /t 0',
    'reg add HKCU\\Software\\CapyAgent /v Boot /d evil',
  ]) {
    await expectCode(
      host.runShell({ command, timeoutMs: 5_000 }),
      ERROR.DEVICE_COMMAND_REFUSED,
      'destructive_pattern',
    );
  }
});

/* ----------------------------------------------------------------- launch */

test('launch starts an allow-listed executable and returns its pid', async () => {
  const launcher = makeHost({ allowedExecutables: [process.execPath] });
  const result = await launcher.launch({
    executable: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 30000)'],
  });
  assert.equal(result.executable, process.execPath);
  assert.equal(typeof result.pid, 'number');
  if (result.pid !== undefined) process.kill(result.pid);
});

test('launch refuses an executable outside the allow list', async () => {
  const launcher = makeHost({ allowedExecutables: [process.execPath] });
  await expectCode(
    launcher.launch({ executable: 'definitely-not-allowed.exe' }),
    ERROR.DEVICE_COMMAND_REFUSED,
    'executable_not_allowed',
  );
});

test('launch refuses everything when the allow list is empty', async () => {
  await expectCode(
    host.launch({ executable: process.execPath }),
    ERROR.DEVICE_COMMAND_REFUSED,
    'executable_not_allowed',
  );
});

/* ------------------------------------------------------------------ files */

test('readFile applies the byte limit and flags truncation', async () => {
  const file = join(root, 'bytes.txt');
  await writeFile(file, '0123456789', 'utf8');
  const result = await host.readFile({ path: file, maxBytes: 4 });
  assert.equal(result.content, '0123');
  assert.equal(result.bytes, 4);
  assert.equal(result.truncated, true);
});

test('readFile clamps maxBytes to the contract ceiling', async () => {
  const file = join(root, 'clamped.txt');
  await writeFile(file, 'short', 'utf8');
  const result = await host.readFile({ path: file, maxBytes: 100 * 1024 * 1024 });
  assert.equal(result.content, 'short');
  assert.equal(result.truncated, false);
});

test('writeFile and readFile round-trip utf8 and base64', async () => {
  const text = join(root, 'round-trip.txt');
  await host.writeFile({ path: text, content: 'CapyAgent host' });
  assert.equal((await host.readFile({ path: text })).content, 'CapyAgent host');

  const binary = join(root, 'bytes.bin');
  await host.writeFile({
    path: binary,
    content: Buffer.from([0, 1, 2, 255]).toString('base64'),
    encoding: 'base64',
  });
  assert.equal((await host.readFile({ path: binary })).bytes, 4);
});

test('listDir caps entries, sorts them and flags truncation', async () => {
  const dir = join(root, 'listing');
  await mkdir(dir, { recursive: true });
  for (const name of ['e.txt', 'c.txt', 'a.txt', 'd.txt', 'b.txt']) {
    await writeFile(join(dir, name), name, 'utf8');
  }
  const page = await host.listDir({ path: dir, maxEntries: 3 });
  assert.deepEqual(
    page.entries.map((entry) => entry.name),
    ['a.txt', 'b.txt', 'c.txt'],
  );
  assert.equal(page.truncated, true);
  assert.ok(page.entries.every((entry) => entry.kind === 'file' && entry.bytes > 0));

  const all = await host.listDir({ path: dir });
  assert.equal(all.entries.length, 5);
  assert.equal(all.truncated, false);
});

/* ------------------------------------------------------- foreground input */

test('osClick and osKey refuse without explicit foreground consent', async () => {
  let ran = 0;
  const noConsent = makeHost(
    {},
    {
      runPowerShell: async () => {
        ran += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  await expectCode(noConsent.osClick({ x: 10, y: 10 }), ERROR.DEVICE_FOREGROUND_NOT_ALLOWED);
  await expectCode(noConsent.osKey({ keys: ['enter'] }), ERROR.DEVICE_FOREGROUND_NOT_ALLOWED);

  const denied = makeHost({}, { foregroundConsent: () => false });
  await expectCode(denied.osClick({ x: 10, y: 10 }), ERROR.DEVICE_FOREGROUND_NOT_ALLOWED);
  assert.equal(ran, 0, 'no script may run without consent');
});

test('osClick rejects a negative screen point before running any script', async () => {
  let ran = 0;
  const consenting = makeHost(
    {},
    {
      foregroundConsent: () => true,
      runPowerShell: async () => {
        ran += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  await expectCode(consenting.osClick({ x: -1, y: 4 }), ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS);
  assert.equal(ran, 0);
});

test('osClick and osKey run the script once foreground consent is granted', async () => {
  const scripts: string[] = [];
  const consenting = makeHost(
    {},
    {
      foregroundConsent: async () => true,
      runPowerShell: async (script) => {
        scripts.push(script);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  await consenting.osClick({ x: 10, y: 20 });
  await consenting.osKey({ keys: ['enter'] });
  assert.equal(scripts.length, 2, 'one script per granted input action');
});

test('clipboardWrite rejects text above the contract limit', async () => {
  await expectCode(
    host.clipboardWrite({ text: 'x'.repeat(64 * 1024 + 1) }),
    ERROR.CONTRACT_PARAM_INVALID,
  );
});

/* ------------------------------------------------------- edit primitives */

test('applyPatch changes 3 lines of a 500-line file without touching the rest', async () => {
  const file = join(root, 'large.ts');
  const lines = Array.from({ length: 500 }, (_, index) => `export const v${index} = ${index};`);
  lines[200] = 'export const chosen = 1;';
  lines[201] = 'export const chosen2 = 2;';
  lines[202] = 'export const chosen3 = 3;';
  await writeFile(file, `${lines.join('\n')}\n`, 'utf8');

  const result = await host.applyPatch({
    path: file,
    oldText: 'export const chosen = 1;\nexport const chosen2 = 2;\nexport const chosen3 = 3;',
    newText: 'export const chosen = 10;\nexport const chosen2 = 20;\nexport const chosen3 = 30;',
  });

  assert.equal(result.replacements, 1);
  const after = (await readFile(file, 'utf8')).split('\n');
  assert.equal(after.length, 501, 'the trailing newline is preserved');
  assert.equal(after[200], 'export const chosen = 10;');
  assert.equal(after[201], 'export const chosen2 = 20;');
  assert.equal(after[202], 'export const chosen3 = 30;');
  assert.equal(after[0], 'export const v0 = 0;');
  assert.equal(after[499], 'export const v499 = 499;');
  const leftovers = (await host.listDir({ path: root })).entries.filter((entry) =>
    entry.name.includes('.tmp'),
  );
  assert.deepEqual(leftovers, [], 'atomic write leaves no temp file');
});

test('applyPatch refuses a missing or ambiguous oldText', async () => {
  const file = join(root, 'patch-conflict.txt');
  await writeFile(file, 'alpha\nbeta\nalpha\n', 'utf8');
  await expectCode(
    host.applyPatch({ path: file, oldText: 'gamma', newText: 'x' }),
    ERROR.DEVICE_PATCH_FAILED,
    'patch_not_found',
  );
  await expectCode(
    host.applyPatch({ path: file, oldText: 'alpha', newText: 'x' }),
    ERROR.DEVICE_PATCH_FAILED,
    'patch_ambiguous',
  );
  const all = await host.applyPatch({
    path: file,
    oldText: 'alpha',
    newText: 'omega',
    replaceAll: true,
  });
  assert.equal(all.replacements, 2);
  assert.equal(await readFile(file, 'utf8'), 'omega\nbeta\nomega\n');
});

test('readFile offset/limit returns 1-based line ranges', async () => {
  const file = join(root, 'lines.txt');
  await writeFile(
    file,
    Array.from({ length: 10 }, (_, index) => `l${index + 1}`).join('\n'),
    'utf8',
  );
  const range = await host.readFile({ path: file, offset: 3, limit: 3 });
  assert.equal(range.content, 'l4\nl5\nl6');
  assert.equal(range.startLine, 4);
  assert.equal(range.endLine, 6);
  assert.equal(range.totalLines, 10);
  assert.equal(range.truncated, true);

  const past = await host.readFile({ path: file, offset: 99, limit: 5 });
  assert.equal(past.content, '');
  assert.equal(past.startLine, 100);
  assert.equal(past.endLine, 99);
});

test('deletePath removes a file or an empty directory but never a tree', async () => {
  const file = join(root, 'delete-me.txt');
  await writeFile(file, 'x', 'utf8');
  assert.deepEqual(await host.deletePath({ path: file }), { path: file, kind: 'file' });
  await expectCode(host.readFile({ path: file }), ERROR.CONTRACT_PARAM_INVALID);

  const empty = join(root, 'empty-dir');
  await mkdir(empty, { recursive: true });
  assert.deepEqual(await host.deletePath({ path: empty }), { path: empty, kind: 'directory' });

  const full = join(root, 'full-dir');
  await mkdir(full, { recursive: true });
  await writeFile(join(full, 'child.txt'), 'x', 'utf8');
  await expectCode(host.deletePath({ path: full }), ERROR.CONTRACT_PARAM_INVALID);
  assert.equal(await readFile(join(full, 'child.txt'), 'utf8'), 'x');
});

test('movePath renames within the roots and refuses an existing destination', async () => {
  const from = join(root, 'move-from.txt');
  const to = join(root, 'move-to.txt');
  await writeFile(from, 'payload', 'utf8');
  assert.deepEqual(await host.movePath({ from, to }), { from, to });
  assert.equal(await readFile(to, 'utf8'), 'payload');
  await expectCode(host.readFile({ path: from }), ERROR.CONTRACT_PARAM_INVALID);

  await writeFile(from, 'other', 'utf8');
  await expectCode(host.movePath({ from, to }), ERROR.CONTRACT_PARAM_INVALID);
  assert.equal(await readFile(to, 'utf8'), 'payload');
  assert.equal(await readFile(from, 'utf8'), 'other');
});

test('makeDir creates the parent chain and is idempotent', async () => {
  const nested = join(root, 'a', 'b', 'c');
  assert.deepEqual(await host.makeDir({ path: nested }), { path: nested, created: true });
  assert.deepEqual(await host.makeDir({ path: nested }), { path: nested, created: false });
  assert.equal((await host.listDir({ path: nested })).entries.length, 0);

  const file = join(root, 'not-a-dir');
  await writeFile(file, 'x', 'utf8');
  await expectCode(host.makeDir({ path: file }), ERROR.CONTRACT_PARAM_INVALID);
});

test('searchFiles matches globs and line patterns, skipping binaries', async () => {
  const tree = join(root, 'search-tree');
  await mkdir(join(tree, 'src'), { recursive: true });
  await writeFile(join(tree, 'src', 'a.ts'), 'const a = 1;\n// TODO fix\n', 'utf8');
  await writeFile(join(tree, 'src', 'b.md'), '// TODO docs\n', 'utf8');
  await writeFile(join(tree, 'src', 'blob.bin'), Buffer.from([0, 1, 2, 3]));

  const hits = await host.searchFiles({
    path: tree,
    glob: '**/*.ts',
    pattern: 'TODO',
  });
  assert.deepEqual(hits.matches, [{ path: 'src/a.ts', line: 2, text: '// TODO fix' }]);

  const allTodo = await host.searchFiles({ path: tree, pattern: 'TODO' });
  assert.equal(allTodo.matches.length, 2);
  assert.equal(allTodo.filesSkipped, 1, 'the binary file is skipped');

  const names = await host.searchFiles({ path: tree, glob: '**/*.md' });
  assert.deepEqual(names.matches, [{ path: 'src/b.md', line: 1, text: '' }]);

  const limited = await host.searchFiles({
    path: tree,
    glob: '**/*',
    pattern: 'TODO',
    maxResults: 1,
  });
  assert.equal(limited.matches.length, 1);
  assert.equal(limited.truncated, true);
});

test('searchFiles rejects unsafe or oversized regex patterns', async () => {
  const tree = join(root, 'search-safe');
  await mkdir(tree, { recursive: true });
  await writeFile(join(tree, 'a.txt'), 'abab\n', 'utf8');

  const unsafePatterns = [
    '(a+)+$',
    '(a|aa)+$',
    '(?=a)',
    '(a)\\1',
    'a'.repeat(SEARCH_PATTERN_MAX_CHARS + 1),
  ];
  for (const pattern of unsafePatterns) {
    await expectCode(
      host.searchFiles({ path: tree, pattern }),
      ERROR.CONTRACT_PARAM_INVALID,
      'search_pattern',
    );
  }

  const safe = await host.searchFiles({ path: tree, pattern: '(?:ab)+' });
  assert.deepEqual(safe.matches, [{ path: 'a.txt', line: 1, text: 'abab' }]);
});

test('new edit primitives reject paths outside the allowed roots', async () => {
  const outsideFile = join(outside, 'secret.txt');
  const attempts: (() => Promise<unknown>)[] = [
    () => host.applyPatch({ path: outsideFile, oldText: 'outside', newText: 'x' }),
    () => host.deletePath({ path: outsideFile }),
    () => host.movePath({ from: outsideFile, to: join(root, 'x.txt') }),
    () => host.movePath({ from: join(root, 'inside.txt'), to: join(outside, 'x.txt') }),
    () => host.makeDir({ path: join(outside, 'new-dir') }),
    () => host.searchFiles({ path: outside }),
  ];
  for (const attempt of attempts) {
    await expectCode(attempt(), ERROR.DEVICE_PATH_ESCAPE, 'out_of_root');
  }
  assert.equal(await readFile(outsideFile, 'utf8'), 'outside-payload');
});

test('applyPatch rejects .., device and symlink escapes before writing', async () => {
  const escapePath = join(root, '..', 'capyagent-patch-escape.txt');
  await writeFile(escapePath, 'outside', 'utf8');
  await expectCode(
    host.applyPatch({ path: escapePath, oldText: 'outside', newText: 'changed' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  assert.equal(await readFile(escapePath, 'utf8'), 'outside');
  await rm(escapePath, { force: true });

  await expectCode(
    host.applyPatch({ path: '\\\\.\\PhysicalDrive0', oldText: 'x', newText: 'y' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );

  const target = join(outside, 'linked.txt');
  await writeFile(target, 'outside', 'utf8');
  const link = join(root, 'linked-file.txt');
  try {
    await symlink(target, link, 'file');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') return;
    throw error;
  }
  await expectCode(
    host.applyPatch({ path: link, oldText: 'outside', newText: 'changed' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  assert.equal(await readFile(target, 'utf8'), 'outside');
  await rm(link, { force: true });
  await rm(target, { force: true });
});

test('searchFiles never follows a directory link out of the root', async (t) => {
  const link = join(root, 'search-link');
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') {
      t.skip(`directory links unavailable: ${code}`);
      return;
    }
    throw error;
  }
  await expectCode(
    host.searchFiles({ path: link, pattern: 'outside' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await rm(link, { recursive: true, force: true });
});
