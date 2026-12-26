import assert from 'node:assert/strict';
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
  spawnSync,
} from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, type TestContext, test } from 'node:test';
import {
  captureLinuxPortalScreenshot,
  detectLinuxDisplay,
  LinuxPortalError,
  moveLinuxPortalPointer,
  probeLinuxPortal,
} from '../../src/device/linux/portal.js';
import { encodeRgbPng } from '../../src/shared/png.js';

const PNG = encodeRgbPng(2, 3, new Uint8Array(18));
const prerequisites =
  process.platform === 'linux' &&
  spawnSync('pkg-config', ['--exists', 'gio-unix-2.0']).status === 0 &&
  spawnSync('cc', ['--version']).status === 0 &&
  spawnSync('dbus-daemon', ['--version']).status === 0;
const native = {
  skip: !prerequisites && 'requires Linux, cc, gio-unix-2.0 development files, and dbus-daemon',
  timeout: 8000,
};
const commandEnv = { PATH: process.env.PATH };
let files: string;
let helperPath: string;
let fixturePath: string;
let imagePath: string;

before(async () => {
  if (!prerequisites) return;
  files = await mkdtemp(join(tmpdir(), 'capy-portal-test-'));
  helperPath = join(files, 'capyagent-portal');
  fixturePath = join(files, 'portal-fixture');
  imagePath = join(files, 'fixture.png');
  const flags = execFileSync('pkg-config', ['--cflags', '--libs', 'gio-unix-2.0'], {
    encoding: 'utf8',
  })
    .trim()
    .split(/\s+/);
  for (const [source, binary] of [
    ['src/device/linux/portal-helper.c', helperPath],
    ['test/device/linux-portal-fixture.c', fixturePath],
  ] as const) {
    execFileSync(
      'cc',
      ['-std=c11', '-Wall', '-Wextra', '-Werror', source, '-o', binary, ...flags],
      {
        env: commandEnv,
        timeout: 4000,
      },
    );
  }
  await writeFile(imagePath, PNG);
  await writeFile(join(files, 'gst-inspect-1.0'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  // Only the codec is faked: the tested helper must hand it the actual restricted
  // descriptor from the portal, and must use the serial instead of a recycled node id.
  await writeFile(
    join(files, 'gst-launch-1.0'),
    `#!${process.execPath}
const fs = require('node:fs');
if (!process.argv.includes('target-object=453') || !process.argv.includes('fd=3') || fs.readFileSync(3, 'utf8') !== 'restricted-remote') {
  process.exit(7);
}
process.stdout.write(Buffer.from('${PNG.toString('base64')}', 'base64'));
`,
    { mode: 0o700 },
  );
});

after(async () => {
  if (files !== undefined) await rm(files, { recursive: true, force: true });
});

function linesFrom(child: ChildProcessWithoutNullStreams) {
  const input = createInterface({ input: child.stdout });
  const output: string[] = [];
  let ended = false;
  input.on('line', (line) => output.push(line));
  input.once('close', () => {
    ended = true;
  });
  return {
    output,
    async until(predicate: (line: string) => boolean): Promise<string> {
      const prior = output.find(predicate);
      if (prior !== undefined) return prior;
      const { promise, resolve, reject } = Promise.withResolvers<string>();
      const onLine = (line: string) => {
        if (!predicate(line)) return;
        input.off('line', onLine);
        input.off('close', onClose);
        resolve(line);
      };
      const onClose = () => {
        input.off('line', onLine);
        reject(new Error(`fixture stopped before event: ${output.join(', ')}`));
      };
      if (ended) onClose();
      else {
        input.on('line', onLine);
        input.once('close', onClose);
      }
      return promise;
    },
  };
}

function cleanupChild(ctx: TestContext, child: ChildProcessWithoutNullStreams): void {
  child.stdin.end();
  child.stderr.resume();
  const closed = once(child, 'close');
  ctx.after(async () => {
    child.kill();
    await closed;
  });
}

async function fixture(ctx: TestContext, scenario: string, image = imagePath) {
  const daemon = spawn('dbus-daemon', ['--session', '--nofork', '--nopidfile', '--print-address'], {
    env: commandEnv,
  });
  cleanupChild(ctx, daemon);
  const address = await linesFrom(daemon).until((line) => line.startsWith('unix:'));
  const env = {
    XDG_SESSION_TYPE: 'wayland',
    DISPLAY: ':19',
    DBUS_SESSION_BUS_ADDRESS: address,
    PATH: files,
  };
  const server = spawn(fixturePath, [scenario, image], { env });
  cleanupChild(ctx, server);
  const events = linesFrom(server);
  await events.until((line) => line === 'ready');
  return { options: { helperPath, env, timeoutMs: 2000 }, events };
}

function hasPortalCode(code: LinuxPortalError['code']): (error: unknown) => boolean {
  return (error) => error instanceof LinuxPortalError && error.code === code;
}

test('session classification never treats a Wayland DISPLAY as an X11 session', {
  // detectLinuxDisplay short-circuits to 'none' off Linux by design.
  skip: process.platform !== 'linux' && 'requires Linux session classification',
}, () => {
  assert.equal(detectLinuxDisplay({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':5' }), 'wayland');
  assert.equal(
    detectLinuxDisplay({ XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':5' }),
    'wayland',
  );
  assert.equal(detectLinuxDisplay({ XDG_SESSION_TYPE: 'tty', DISPLAY: ':5' }), 'none');
  assert.equal(detectLinuxDisplay({ DISPLAY: ':5' }), 'x11');
  assert.equal(detectLinuxDisplay({}), 'none');
});

test('probe on a headless or X11 session does not launch the portal helper', async () => {
  for (const env of [{}, { DISPLAY: ':200' }]) {
    const result = await probeLinuxPortal({ env, helperPath: '/nonexistent/capyagent-portal' });
    assert.equal(result.status, 'not_wayland');
    assert.equal(result.screenshot.available, false);
    assert.equal(result.input.available, false);
  }
});

test(
  'a missing portal executable does not turn an XWayland DISPLAY into a fallback',
  native,
  async () => {
    const result = await probeLinuxPortal({
      env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':5' },
      helperPath: join(files, 'missing'),
    });
    assert.equal(result.status, 'helper_missing');
    assert.equal(result.display, 'wayland');
    assert.equal(result.input.available, false);
  },
);

test('probe distinguishes no session bus from a portal without backends', native, async (ctx) => {
  const absent = await probeLinuxPortal({
    helperPath,
    env: {
      WAYLAND_DISPLAY: 'wayland-0',
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(files, 'no_bus')}`,
    },
  });
  assert.equal(absent.status, 'no_bus');
  const { options } = await fixture(ctx, 'no-backends');
  const unsupported = await probeLinuxPortal(options);
  assert.equal(unsupported.status, 'ok');
  assert.equal(unsupported.screenshot.available, false);
  assert.equal(unsupported.screenCast.available, false);
  assert.equal(unsupported.input.available, false);
});

test(
  'probe reports candidate capabilities without opening any consent request',
  native,
  async (ctx) => {
    const { options, events } = await fixture(ctx, 'accept');
    const result = await probeLinuxPortal(options);
    assert.equal(result.screenshot.available, true);
    assert.equal(result.screenCast.available, true);
    assert.equal(result.input.available, true);
    assert.deepEqual(events.output, ['ready']);
  },
);

test(
  'probe does not offer input when only recycled node IDs are available',
  native,
  async (ctx) => {
    const { options, events } = await fixture(ctx, 'old');
    const result = await probeLinuxPortal(options);
    assert.equal(result.screenshot.available, true);
    assert.equal(result.screenCast.available, true);
    assert.equal(result.input.available, false);
    await assert.rejects(
      moveLinuxPortalPointer({ ...options, interactive: true, x: 1, y: 2 }),
      hasPortalCode('mapping_unavailable'),
    );
    assert.deepEqual(events.output, ['ready']);
  },
);

test(
  'interactive Screenshot accepts a directed Response even before the method reply',
  native,
  async (ctx) => {
    const { options } = await fixture(ctx, 'accept');
    const result = await captureLinuxPortalScreenshot({ ...options, interactive: true });
    assert.equal(result.mimeType, 'image/png');
    assert.deepEqual([result.width, result.height], [2, 3]);
    assert.deepEqual(result.bytes, PNG);
  },
);

test('Screenshot refusal is not treated as success', native, async (ctx) => {
  const { options } = await fixture(ctx, 'deny');
  await assert.rejects(
    captureLinuxPortalScreenshot({ ...options, interactive: true }),
    hasPortalCode('denied'),
  );
});

test(
  'Screenshot refuses a nonlocal URI and a symlink instead of opening them',
  native,
  async (ctx) => {
    const link = join(files, 'linked.png');
    await symlink(imagePath, link);
    const { options: remote } = await fixture(ctx, 'remote-uri');
    const { options: local } = await fixture(ctx, 'accept', link);
    for (const options of [remote, local]) {
      await assert.rejects(
        captureLinuxPortalScreenshot({ ...options, interactive: true }),
        hasPortalCode('invalid_image'),
      );
    }
  },
);

test(
  'Screenshot cancellation closes its pending Request using the original D-Bus caller',
  native,
  async (ctx) => {
    const { options, events } = await fixture(ctx, 'pending');
    const controller = new AbortController();
    const operation = captureLinuxPortalScreenshot({
      ...options,
      interactive: true,
      signal: controller.signal,
    });
    await events.until((line) => line === 'screenshot');
    controller.abort();
    await assert.rejects(operation, hasPortalCode('cancelled'));
    await events.until((line) => line === 'request-closed');
  },
);

test(
  'Screenshot timeout closes its pending Request without granting the capture',
  native,
  async (ctx) => {
    const { options, events } = await fixture(ctx, 'pending');
    await assert.rejects(
      captureLinuxPortalScreenshot({ ...options, interactive: true, timeoutMs: 600 }),
      hasPortalCode('timeout'),
    );
    await events.until((line) => line === 'request-closed');
  },
);

test(
  'pointer-only consent delivers one mapped motion using the selected stream and closes Session',
  native,
  async (ctx) => {
    const { options, events } = await fixture(ctx, 'accept');
    await moveLinuxPortalPointer({ ...options, interactive: true, x: 1, y: 2 });
    await events.until((line) => line === 'session-closed');
    assert.deepEqual(
      events.output.filter((line) => line.startsWith('move:')),
      ['move:52:1:2'],
    );
  },
);

test(
  'pointer rejects an ungranted device, pixel scale mismatch, or off-stream coordinate',
  native,
  async (ctx) => {
    for (const [scenario, x, code] of [
      ['no-pointer', 1, 'denied'],
      ['wrong-size', 1, 'mapping_unavailable'],
      ['accept', 2, 'mapping_unavailable'],
    ] as const) {
      const { options, events } = await fixture(ctx, scenario);
      await assert.rejects(
        moveLinuxPortalPointer({ ...options, interactive: true, x, y: 2 }),
        hasPortalCode(code),
      );
      await events.until((line) => line === 'session-closed');
      assert.equal(
        events.output.some((line) => line.startsWith('move:')),
        false,
      );
    }
  },
);

test('revocation before motion stops the session without dispatch', native, async (ctx) => {
  const { options, events } = await fixture(ctx, 'revoke');
  await assert.rejects(
    moveLinuxPortalPointer({ ...options, interactive: true, x: 1, y: 2 }),
    hasPortalCode('revoked'),
  );
  assert.equal(
    events.output.some((line) => line.startsWith('move:')),
    false,
  );
});

test('an unanswered dispatch is reported as unknown and never retried', native, async (ctx) => {
  const { options, events } = await fixture(ctx, 'pending-move');
  await assert.rejects(
    moveLinuxPortalPointer({ ...options, interactive: true, x: 1, y: 2, timeoutMs: 1300 }),
    hasPortalCode('dispatch_unknown'),
  );
  await events.until((line) => line === 'session-closed');
  assert.deepEqual(
    events.output.filter((line) => line.startsWith('move:')),
    ['move:52:1:2'],
  );
});
