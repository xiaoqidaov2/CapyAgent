import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTargetDiscovery } from '../../src/app/target-resolver.js';
import { gestureActions } from '../../src/cli/composition-recording.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  prepareLinuxDesktopLaunch,
  readLinuxProcess,
  readLinuxShortcuts,
} from '../../src/device/linux/targets.js';
import { LinuxRecognizer } from '../../src/device/linux/vision.js';
import { FRAME_MAX_AGE_MS, LinuxX11Device } from '../../src/device/linux/x11.js';

const profile = { id: 'linux-fixture', version: '0.0.0', contentHash: '0'.repeat(64) };
const fixtureDir = resolve('test/device');
const helperSource = resolve('src/device/linux/native/capyagent-x11.c');
const region = { x: 0, y: 0, width: 1, height: 1 };
const foreground = { mode: 'foreground' as const };

function onceLine(child: ChildProcessWithoutNullStreams): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const reader = createInterface({ input: child.stdout });
  const onExit = (code: number | null): void => {
    reader.close();
    reject(new Error(`fixture quit (${code})`));
  };
  child.once('exit', onExit);
  child.once('error', reject);
  reader.once('line', (line) => {
    child.removeListener('exit', onExit);
    child.removeListener('error', reject);
    reader.close();
    resolve(line);
  });
  return promise;
}

function terminate(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  child.once('exit', () => resolve());
  child.kill();
  return promise;
}

const xvfbAvailable =
  process.platform === 'linux' &&
  (() => {
    try {
      execFileSync('pkg-config', ['--exists', 'x11', 'libpng']);
      execFileSync('sh', ['-c', 'command -v Xvfb >/dev/null && command -v cc >/dev/null']);
      return true;
    } catch {
      return false;
    }
  })();

test('headless and Wayland do not execute the X11 helper', async () => {
  for (const env of [{}, { DISPLAY: ':642', WAYLAND_DISPLAY: 'wayland-test' }]) {
    const device = new LinuxX11Device({ env, helperPath: '/not-an-executable' });
    await assert.rejects(device.listWindows({ gameProfileRef: profile }), {
      code: ERROR.ENVIRONMENT_UNSUPPORTED,
      detail: 'x11_session_unavailable',
    });
    await device.close();
  }
});

test('trusted desktop entries preserve Linux path case and literal argv, never launch shell syntax or URI substitutions', {
  // .desktop entries, /bin/true fixtures and case-sensitive paths are Linux-only.
  skip: process.platform !== 'linux' && 'requires Linux desktop entries and /bin/true',
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'capy-desktop-entry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entries = join(dir, 'applications');
  await mkdir(entries, { mode: 0o755 });
  const executable = join(dir, 'Fixture');
  const lower = join(dir, 'fixture');
  await copyFile('/bin/true', executable);
  await copyFile('/bin/false', lower);
  const script = join(dir, 'script');
  await writeFile(script, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(
    join(entries, 'script.desktop'),
    `[Desktop Entry]\nType=Application\nName=Script\nExec=${script}\n`,
    { mode: 0o644 },
  );
  await writeFile(
    join(entries, 'interpreter.desktop'),
    '[Desktop Entry]\nType=Application\nName=Interpreter\nExec=/bin/bash -c "exit 0"\n',
    { mode: 0o644 },
  );
  await writeFile(
    join(entries, 'fixture.desktop'),
    `[Desktop Entry]\nType=Application\nName=Fixture App\nExec=${executable} "a b" %% %c\n`,
    { mode: 0o644 },
  );
  await writeFile(
    join(entries, 'lower.desktop'),
    `[Desktop Entry]\nType=Application\nName=Lower App\nExec=${lower}\n`,
    { mode: 0o644 },
  );
  await writeFile(
    join(entries, 'terminal.desktop'),
    `[Desktop Entry]\nType=Application\nName=Terminal\nTerminal=true\nExec=${executable}\n`,
    { mode: 0o644 },
  );
  await writeFile(
    join(entries, 'untrusted.desktop'),
    `[Desktop Entry]\nType=Application\nName=Writable\nExec=${lower}\n`,
  );
  await chmod(join(entries, 'untrusted.desktop'), 0o666);
  await writeFile(
    join(entries, 'missing.desktop'),
    `[Desktop Entry]\nType=Application\nName=Missing\nExec=${executable} %Z\n`,
    { mode: 0o644 },
  );
  await writeFile(
    join(entries, 'path.desktop'),
    `[Desktop Entry]\nType=Application\nName=Changed cwd\nPath=/tmp\nExec=${executable}\n`,
    { mode: 0o644 },
  );
  await writeFile(
    join(entries, 'prefix.desktop'),
    `[Desktop Entry]\nType=Application\nName=Prefix code\nExec=%f ${executable}\n`,
    { mode: 0o644 },
  );
  const facts = await readLinuxShortcuts({ env: { XDG_DATA_HOME: dir, XDG_DATA_DIRS: dir } });
  assert.deepEqual(
    facts.map(({ name, targetPath, argv }) => [name, targetPath, argv]),
    [
      ['Fixture App', executable, ['a b', '%', 'Fixture App']],
      ['Lower App', lower, []],
    ],
  );
});

test('target-scoped pointer data preserves right double-click, drag direction and horizontal scroll, drops interrupted gestures', () => {
  const point = { x: 0.2, y: 0.3 };
  const destination = { x: 0.8, y: 0.7 };
  assert.deepEqual(
    gestureActions(
      [
        { type: 'press', at: 10, ...point, button: 3 },
        { type: 'release', at: 35, ...point, button: 3 },
        { type: 'press', at: 100, ...point, button: 3 },
        { type: 'release', at: 125, ...point, button: 3 },
        { type: 'press', at: 550, ...point, button: 2 },
        { type: 'motion', at: 590, ...destination },
        { type: 'release', at: 630, ...destination, button: 2 },
        { type: 'press', at: 730, ...point, button: 6 },
        { type: 'release', at: 740, ...point, button: 6 },
        { type: 'press', at: 930, ...point, button: 1 },
        { type: 'reset', at: 945 },
        { type: 'release', at: 960, ...point, button: 1 },
      ],
      { width: 1920, height: 1080 },
    ).map(({ action }) => action),
    [
      {
        kind: 'tap',
        target: { strategy: 'normalized', ...point },
        button: 'right',
        count: 2,
        sideEffect: 'dangerous',
      },
      {
        kind: 'drag',
        target: { strategy: 'normalized', ...point },
        to: { strategy: 'normalized', ...destination },
        button: 'middle',
        durationMs: 80,
        sideEffect: 'dangerous',
      },
      {
        kind: 'wheel',
        target: { strategy: 'normalized', ...point },
        axis: 'horizontal',
        steps: -1,
        sideEffect: 'dangerous',
      },
    ],
  );
  assert.deepEqual(
    gestureActions(
      [
        { type: 'press', button: 1, at: 50, ...point },
        { type: 'motion', at: 75, x: 0.5, y: 0.609 },
        { type: 'motion', at: 100, ...destination },
        { type: 'release', button: 1, at: 110, ...destination },
      ],
      { width: 1920, height: 1080 },
    ),
    [],
    'does not flatten a nonlinear drag into a replayable line',
  );
});

test('a disposable Xvfb target reports real pixels and input effects, and fails closed after focus, scale, age or identity changes', {
  skip: !xvfbAvailable && 'requires Xvfb, cc, libX11 and libpng',
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'capy-x11-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { PATH: '/usr/bin:/bin', LANG: 'C', HOME: dir };
  const libs = execFileSync('pkg-config', ['--cflags', '--libs', 'x11', 'libpng'], {
    encoding: 'utf8',
  })
    .trim()
    .split(/\s+/);
  const helperPath = join(dir, 'capyagent-x11');
  const fixturePath = join(dir, 'fixture');
  const compiler = ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror'];
  execFileSync('cc', [...compiler, '-o', helperPath, helperSource, ...libs, '-ldl']);
  execFileSync('cc', [
    ...compiler,
    '-o',
    fixturePath,
    join(fixtureDir, 'linux-desktop-fixture.c'),
    ...libs,
  ]);
  const server = spawn(
    'Xvfb',
    ['-displayfd', '1', '-screen', '0', '400x300x24', '-nolisten', 'tcp'],
    { env },
  );
  const display = `:${await onceLine(server)}`;
  t.after(() => terminate(server));
  const displayEnv = {
    ...env,
    DISPLAY: display,
    XDG_SESSION_TYPE: 'x11',
    XAUTHORITY: join(dir, 'xauth'),
  };
  const fixture = spawn(fixturePath, { env: displayEnv });
  t.after(() => terminate(fixture));
  const xid = await onceLine(fixture);
  let leaseExpires: number | undefined = Date.now() + 60_000;
  const device = new LinuxX11Device({
    env: displayEnv,
    helperPath,
    inputPermit: () => leaseExpires,
  });
  t.after(() => device.close());
  const recognizer = new LinuxRecognizer({ helperPath });
  const windows = await device.listWindows({ gameProfileRef: profile, processName: 'fixture' });
  assert.equal(windows.find((win) => win.hwndHex === xid)?.title, 'Capy Fixture');
  assert.equal(windows.find((win) => win.hwndHex !== xid)?.title, '');
  const binding = await device.bind({ gameProfileRef: profile, hwndHex: xid });
  assert.deepEqual(binding.clientArea, { width: 96, height: 72 });
  assert.equal(binding.pid, fixture.pid);
  const approvedWindow = await device.describe(xid);
  const initialEvidence = await device.screenshot();
  assert.equal(
    (await device.observedFrame(initialEvidence.contentHash, binding)).data,
    initialEvidence.data,
  );
  await assert.rejects(device.observedFrame('f'.repeat(64), binding), {
    code: ERROR.DEVICE_CAPTURE_FAILED,
  });
  leaseExpires = undefined;
  assert.equal((await device.click({ x: 0.5, y: 0.5 }, foreground)).outcome, 'not_sent');
  leaseExpires = Date.now() + 60_000;

  const signal = new AbortController().signal;
  const marker = join(dir, '.launch-fixture');
  const fixturePid = fixture.pid;
  assert.ok(fixturePid);
  const makeDiscovery = (envForEntries: NodeJS.ProcessEnv) =>
    createTargetDiscovery({
      device,
      desktopId: device.desktopId,
      gameProfileRef: profile,
      windows: async () => (await device.windows(signal)).map(({ summary }) => summary),
      async processes() {
        const launchedPid = Number(await readFile(marker, 'utf8').catch(() => '0'));
        const pids = launchedPid > 1 ? [fixturePid, launchedPid] : [fixturePid];
        return (await Promise.all(pids.map(readLinuxProcess))).filter((fact) => fact !== undefined);
      },
      shortcuts: () => readLinuxShortcuts({ env: envForEntries, signal }),
      async windowDetails(hwndHex) {
        const detail = await device.describe(hwndHex, signal);
        const linuxStartTick = detail.nativeIdentity[2];
        return {
          ...detail.summary,
          desktopId: device.desktopId,
          processStartedAt: detail.processStartedAt,
          executablePath: detail.executablePath,
          ...(linuxStartTick === undefined ? {} : { linuxStartTick }),
        };
      },
      linuxLaunch: (launch, signal) =>
        prepareLinuxDesktopLaunch(launch, { workspaceRoot: dir, signal, env: envForEntries }),
    });
  const running = makeDiscovery({ ...displayEnv, XDG_DATA_HOME: dir, XDG_DATA_DIRS: dir });
  const ambiguousApp = await running.discoverTargets(
    { goal: '选择测试窗口', appHint: fixturePath },
    signal,
  );
  assert.equal(ambiguousApp.status, 'ambiguous');
  assert.equal(ambiguousApp.candidates.length, 2);
  assert.equal(ambiguousApp.selected, undefined);
  const ask = async (command: string) => {
    const answer = onceLine(fixture);
    fixture.stdin.write(`${command}\n`);
    return answer;
  };
  const say = async (command: string, expected = command) =>
    assert.equal(await ask(command), expected);
  await say('hide-other');
  const uniqueApp = await running.discoverTargets(
    { goal: '选择测试窗口', appHint: fixturePath },
    signal,
  );
  assert.equal(uniqueApp.selected?.kind, 'window');
  assert.ok(uniqueApp.selected?.id);
  const existing = await running.acquire(uniqueApp.selected.id, {}, signal);
  assert.equal(existing.binding.hwndHex, xid);
  assert.equal(existing.launched, false);
  await say('show-other');
  await assert.rejects(device.observedFrame(initialEvidence.contentHash, binding), {
    code: ERROR.DEVICE_BINDING_MISMATCH,
  });

  const read = async (color: string): Promise<void> => {
    const frame = await device.screenshot();
    assert.equal(frame.mode, 'x11_xgetimage');
    const result = await recognizer.recognize({ kind: 'color', region, color }, frame);
    assert.equal(
      result.kind === 'color' && result.score > 0.95,
      true,
      `expected ${color}: ${JSON.stringify(result)}`,
    );
  };
  const waitRead = async (color: string): Promise<void> => {
    await delay(50);
    await read(color);
  };

  await read('#ff0000');
  await writeFile(
    join(dir, 'marker.png'),
    (await device.screenshot({ region: { x: 0.25, y: 0.25, width: 0.1, height: 0.1 } })).data,
  );
  const templateRecognizer = new LinuxRecognizer({ helperPath, templateRoot: dir });
  const match = await templateRecognizer.recognize(
    { kind: 'template', templateId: 'marker', region, threshold: 1 },
    await device.screenshot(),
  );
  assert.equal(match.hit, true);
  assert.equal(match.box, undefined, 'identical matches do not resolve to an input coordinate');
  assert.equal((await device.click({ x: 0.5, y: 0.5 }, foreground)).outcome, 'sent');
  await waitRead('#00ff00');
  assert.equal((await device.key(['k'], foreground)).outcome, 'sent');
  await waitRead('#0000ff');
  assert.equal((await device.key(['Tab', 'Tab'], foreground)).outcome, 'sent');
  await say('key-order', '+T-T+T-T');
  await read('#0000ff');
  assert.equal((await device.chord(['Tab', 'b'], foreground)).outcome, 'sent');
  await say('key-order', '+T+b-b-T');
  await read('#0000ff');
  assert.equal(
    (
      await device.drag(
        { x: 0.2, y: 0.3 },
        { x: 0.8, y: 0.7 },
        { ...foreground, button: 'right', durationMs: 80 },
      )
    ).outcome,
    'sent',
  );
  await waitRead('#ffff00');
  assert.equal(
    (await device.wheelAt({ x: 0.4, y: 0.5 }, 'horizontal', -1, foreground)).outcome,
    'sent',
  );
  await waitRead('#ffffff');

  assert.equal((await device.probeTransport()).recording, false);
  assert.throws(
    () =>
      device.startRecording({
        deadline: (leaseExpires ?? 0) + 100,
        signal,
        onLine: () => assert.fail('no covering permit'),
      }),
    { code: ERROR.DEVICE_FOREGROUND_NOT_ALLOWED },
  );
  await assert.rejects(
    device.startRecording({
      deadline: Date.now() + 500,
      signal,
      onLine: () => assert.fail('no physical pointer'),
    }).done,
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
      (error.detail === 'x11_record_no_pointer' || error.detail === 'x11_xi'),
  );
  t.diagnostic(
    'Xvfb rejected recording without a physical pointer; live capture and mid-recording revocation not exercised',
  );

  const waitForKeyDown = async () => {
    const deadline = Date.now() + 1000;
    while ((await ask('key-state')) !== 'down') {
      assert.ok(Date.now() < deadline, 'Xvfb did not see the key press');
      await delay(10);
    }
  };
  await say('occlude');
  assert.equal((await device.click({ x: 0.5, y: 0.5 }, foreground)).outcome, 'not_sent');
  await assert.rejects(device.screenshot(), { code: ERROR.DEVICE_CAPTURE_FAILED });
  await say('unocclude');
  await read('#ffffff');
  await say('grab-pointer');
  assert.equal((await device.click({ x: 0.5, y: 0.5 }, foreground)).outcome, 'not_sent');
  await say('ungrab-pointer');
  await read('#ffffff');
  await delay(FRAME_MAX_AGE_MS + 10);
  assert.equal((await device.key(['k'], foreground)).outcome, 'not_sent');
  await read('#ffffff');
  leaseExpires = Date.now() + 200;
  assert.equal((await device.hold('k', 900, foreground)).outcome, 'not_sent');
  await say('key-state', 'up');
  leaseExpires = Date.now() + 60_000;
  const cancel = new AbortController();
  const hold = device.hold('k', 4000, { ...foreground, signal: cancel.signal });
  try {
    await waitForKeyDown();
  } finally {
    cancel.abort();
  }
  assert.equal((await hold).outcome, 'unknown');
  await say('key-state', 'up');
  await read('#0000ff');
  await say('focus-other');
  assert.equal((await device.click({ x: 0.5, y: 0.5 }, foreground)).outcome, 'not_sent');
  await say('focus-target');
  await waitRead('#0000ff');
  leaseExpires = Date.now() - 1;
  assert.equal((await device.key(['k'], foreground)).outcome, 'not_sent');
  leaseExpires = Date.now() + 60_000;
  await waitRead('#0000ff');
  const scaleCancel = new AbortController();
  const scaleHold = device.hold('k', 1400, { ...foreground, signal: scaleCancel.signal });
  try {
    await waitForKeyDown();
    const dpi = await ask('change-dpi');
    if (dpi === 'dpi-changed') {
      assert.deepEqual((await device.describe(xid)).summary.clientArea, binding.clientArea);
      assert.notEqual((await device.describe(xid)).summary.dpi, binding.dpi);
      const result = await scaleHold;
      assert.equal(result.outcome, 'unknown');
      assert.equal(result.errorCode, ERROR.DEVICE_GEOMETRY_UNSUPPORTED);
      await say('key-state', 'up');
      await assert.rejects(device.screenshot(), { code: ERROR.DEVICE_GEOMETRY_UNSUPPORTED });
      await device.bind({ gameProfileRef: profile, hwndHex: xid });
      await read('#0000ff');
    } else {
      assert.equal(dpi, 'dpi-unavailable');
      t.diagnostic('Xvfb RandR server did not allow changes to physical screen size');
    }
  } finally {
    scaleCancel.abort();
    await scaleHold;
  }
  await say('resize');
  await assert.rejects(device.screenshot(), { code: ERROR.DEVICE_GEOMETRY_UNSUPPORTED });
  assert.equal((await device.click({ x: 0.5, y: 0.5 }, foreground)).outcome, 'not_sent');
  await assert.rejects(
    device.bind(
      { gameProfileRef: profile, hwndHex: xid },
      { expectedWindow: approvedWindow, signal },
    ),
    { code: ERROR.DEVICE_BINDING_MISMATCH },
  );
  await device.bind({ gameProfileRef: profile, hwndHex: xid });
  await read('#0000ff');
  await say('spoof-pid');
  assert.equal((await device.key(['k'], foreground)).outcome, 'not_sent');
  await say('restore-pid');
  await device.bind({ gameProfileRef: profile, hwndHex: xid });
  await read('#0000ff');
  await say('template-pattern');
  const pattern = await device.screenshot({
    region: { x: 3.25 / 100, y: 3.25 / 76, width: 1.5 / 100, height: 0.5 / 76 },
  });
  await writeFile(join(dir, 'pair.png'), pattern.data);
  const search = { kind: 'template' as const, templateId: 'pair', region };
  const image = await device.screenshot();
  const ambiguous = await templateRecognizer.recognize({ ...search, threshold: 0.5 }, image);
  assert.equal(ambiguous.hit, true);
  assert.equal(ambiguous.box, undefined);
  const exact = await templateRecognizer.recognize({ ...search, threshold: 1 }, image);
  assert.equal(exact.hit, true);
  assert.equal(exact.box?.x, 0.03);
  await say('destroy');
  await assert.rejects(device.screenshot(), { code: ERROR.DEVICE_WINDOW_LOST });

  const applications = join(dir, 'applications');
  await mkdir(applications, { mode: 0o755 });
  const application = join(dir, 'LaunchedFixture');
  await copyFile(fixturePath, application);
  await chmod(application, 0o755);
  const source = join(applications, 'fixture.desktop');
  const entry = `[Desktop Entry]\nType=Application\nName=Launch Fixture\nExec=${application} --launch-test "literal ; value"\n`;
  await writeFile(source, entry, { mode: 0o644 });
  const envForEntries = { ...displayEnv, XDG_DATA_HOME: dir, XDG_DATA_DIRS: dir };
  const launcher = makeDiscovery(envForEntries);
  const discovered = await launcher.discoverTargets(
    { goal: '打开测试窗口', appHint: application },
    signal,
  );
  assert.equal(discovered.selected?.kind, 'executable');
  const targetId = discovered.selected?.id;
  assert.ok(targetId);
  // The launched fixture is tied to this server's socket; terminating Xvfb causes the app to exit.
  const launchOpts = { timeoutMs: 1200, pollIntervalMs: 25 };
  await assert.rejects(
    launcher.acquire(targetId, { ...launchOpts, confirmLaunch: async () => false }, signal),
    { code: ERROR.AUTHORIZATION_REQUIRED },
  );
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await assert.rejects(
    launcher.acquire(
      targetId,
      {
        ...launchOpts,
        confirmLaunch: async () => {
          await writeFile(source, entry.replace('literal ; value', 'changed'));
          return () => assert.fail('the changed Desktop Entry must not reach dispatch');
        },
      },
      signal,
    ),
    { code: ERROR.DEVICE_BINDING_MISMATCH },
  );
  await writeFile(source, entry);
  const intact = join(dir, 'original');
  const staleExe = await launcher.discoverTargets(
    { goal: '打开测试窗口', appHint: application },
    signal,
  );
  assert.ok(staleExe.selected?.id);
  await assert.rejects(
    launcher.acquire(
      staleExe.selected.id,
      {
        ...launchOpts,
        confirmLaunch: async () => {
          await rename(application, intact);
          await copyFile('/bin/false', application);
          return () => assert.fail('the replaced executable must not reach dispatch');
        },
      },
      signal,
    ),
    { code: ERROR.DEVICE_BINDING_MISMATCH },
  );
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await rename(intact, application);
  const fresh = await launcher.discoverTargets(
    { goal: '打开测试窗口', appHint: application },
    signal,
  );
  assert.ok(fresh.selected?.id);
  const freshId = fresh.selected.id;
  const beforeDisplay = process.env.DISPLAY,
    beforeAuthority = process.env.XAUTHORITY;
  process.env.DISPLAY = display;
  process.env.XAUTHORITY = displayEnv.XAUTHORITY;
  try {
    let checked = false;
    await assert.rejects(
      launcher.acquire(
        freshId,
        {
          ...launchOpts,
          confirmLaunch: async () => () => {
            throw new Error('approval expired at dispatch');
          },
        },
        signal,
      ),
      /approval expired at dispatch/,
    );
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    const acquired = await launcher.acquire(
      freshId,
      {
        ...launchOpts,
        confirmLaunch: async (info) => {
          assert.equal(info.executable, application);
          assert.match(info.exeHash ?? '', /^[a-f0-9]{64}$/u);
          assert.deepEqual(info.args, ['--launch-test', 'literal ; value']);
          return () => {
            assert.equal(checked, false);
            checked = true;
          };
        },
      },
      signal,
    );
    assert.equal(checked, true);
    assert.equal(acquired.launched, true);
    assert.equal(acquired.binding.pid, Number((await readFile(marker, 'utf8')).trim()));
    await assert.rejects(launcher.acquire(freshId, launchOpts, signal), {
      code: ERROR.DEVICE_WINDOW_NOT_FOUND,
    });
  } finally {
    if (beforeDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = beforeDisplay;
    if (beforeAuthority === undefined) delete process.env.XAUTHORITY;
    else process.env.XAUTHORITY = beforeAuthority;
  }
});
