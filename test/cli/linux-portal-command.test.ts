import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { ChatContext } from '../../src/cli/chat-context.js';
import { portalCommand } from '../../src/cli/composition-portal.js';
import { LinuxPortalError } from '../../src/device/linux/portal.js';
import { encodeRgbPng } from '../../src/shared/png.js';

const PNG = encodeRgbPng(2, 3, new Uint8Array(18));
type PortalOperations = NonNullable<Parameters<typeof portalCommand>[2]>;

async function context(t: TestContext, interactive = true) {
  const temp = await mkdtemp(join(tmpdir(), 'capy-portal-cli-'));
  t.after(async () => rm(temp, { recursive: true, force: true }));
  const controller = new AbortController();
  const output: string[] = [];
  const asks: string[] = [];
  const ctx: ChatContext = {
    dataRoot: temp,
    workspaceRoot: temp,
    sessionId: 'test-session',
    signal: controller.signal,
    interactive,
    print(line) {
      output.push(line);
    },
    async confirm(prompt) {
      asks.push(prompt);
      return true;
    },
  };
  return { controller, ctx, output, asks };
}

const unexpected: PortalOperations = {
  probe() {
    assert.fail('unexpected probe');
  },
  capture() {
    assert.fail('unexpected capture');
  },
  move() {
    assert.fail('unexpected input');
  },
};

test('/portal capture and control in a pipe never reach either consent or the compositor', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { ctx, output } = await context(t, false);
  const noTty = {
    ...ctx,
    async confirm() {
      assert.fail('unexpected consent prompt');
    },
  };
  assert.equal(await portalCommand(noTty, '/portal capture screen.png', unexpected), true);
  assert.equal(await portalCommand(noTty, '/portal control 1 2', unexpected), true);
  assert.equal(await portalCommand(ctx, '/portal-other', unexpected), false);
  assert.equal(output.length, 2);
  for (const message of output) assert.match(message, /交互/);
});

test('/portal capture writes the exact consented image once with owner-only permissions', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { ctx, asks, output } = await context(t);
  let requests = 0;
  const operations: PortalOperations = {
    ...unexpected,
    async capture(request) {
      assert.equal(request.interactive, true);
      assert.equal(request.signal, ctx.signal);
      assert.match(asks[0] ?? '', /屏幕.*桌面/);
      requests += 1;
      return { mimeType: 'image/png', bytes: PNG, width: 2, height: 3 };
    },
  };
  const line = '/portal capture 中文 截图.png';
  assert.equal(await portalCommand(ctx, line, operations), true);
  assert.equal(await portalCommand(ctx, line, operations), true);
  const file = join(ctx.workspaceRoot, '中文 截图.png');
  assert.deepEqual(await readFile(file), PNG);
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.equal(requests, 1, 'do not open a new desktop dialog for an existing file');
  assert.match(output.at(-1) ?? '', /已存在|覆盖/);
});

test('/portal capture refuses symlink parent escape without asking the compositor', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { ctx, output, asks } = await context(t);
  const outside = await mkdtemp(join(tmpdir(), 'capy-portal-outside-'));
  t.after(async () => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(ctx.workspaceRoot, 'outside'));
  await portalCommand(ctx, '/portal capture outside/private.png', unexpected);
  assert.deepEqual(asks, []);
  assert.match(output[0] ?? '', /工作区/);
  await assert.rejects(lstat(join(outside, 'private.png')), { code: 'ENOENT' });
});

test('/portal capture does not overwrite a file created while the system dialog is open', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { ctx, output } = await context(t);
  const file = join(ctx.workspaceRoot, 'race.png');
  const operations: PortalOperations = {
    ...unexpected,
    async capture() {
      await writeFile(file, 'existing');
      return { mimeType: 'image/png', bytes: PNG, width: 2, height: 3 };
    },
  };
  await portalCommand(ctx, '/portal capture race.png', operations);
  assert.equal(await readFile(file, 'utf8'), 'existing');
  assert.match(output.at(-1) ?? '', /覆盖/);
});

test('/portal control only forwards freshly approved explicit motion and preserves uncertainty', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { ctx, asks, output } = await context(t);
  const original = '/portal control 17 40';
  await portalCommand({ ...ctx, confirm: async () => false }, original, unexpected);
  await portalCommand(ctx, '/portal control 17 40 click', unexpected);
  let requests = 0;
  const operations: PortalOperations = {
    ...unexpected,
    async move({ interactive, signal, x, y }) {
      requests += 1;
      assert.deepEqual([interactive, signal, x, y], [true, ctx.signal, 17, 40]);
      assert.match(asks.at(-1) ?? '', /显示器.*不点击/);
      throw new LinuxPortalError('dispatch_unknown');
    },
  };
  await portalCommand(ctx, original, operations);
  assert.equal(requests, 1);
  assert.match(output.at(-1) ?? '', /未知.*不要.*重试/);
});

test('cancelled foreground confirmation cannot be applied to /portal capture', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { ctx, controller } = await context(t);
  await portalCommand(
    {
      ...ctx,
      async confirm() {
        controller.abort();
        return true;
      },
    },
    '/portal capture cancelled.png',
    unexpected,
  );
  await assert.rejects(lstat(join(ctx.workspaceRoot, 'cancelled.png')), { code: 'ENOENT' });
});
