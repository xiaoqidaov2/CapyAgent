import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { WindowsHost } from '../../src/device/windows/host-actions.js';

/**
 * T06 executable binding: exact rules use an allow-listed absolute real path
 * (symlinks/junctions resolved) and a content hash. A prefix, alias, bare PATH
 * lookup or lookalike path never matches.
 */

function hostWith(allowedExecutables: readonly string[]): WindowsHost {
  return new WindowsHost({
    policy: {
      allowedRoots: [],
      cwd: process.cwd(),
      allowedExecutables,
    },
  });
}

test('executable identity resolves real path and hashes the executable bytes', async () => {
  const host = hostWith([process.execPath]);
  const identity = await host.executableIdentity({ executable: process.execPath });
  assert.equal(identity.realPath, await realpath(process.execPath));
  const expected = createHash('sha256')
    .update(await readFile(identity.realPath))
    .digest('hex');
  assert.equal(identity.sha256, expected);
  assert.match(identity.sha256, /^[0-9a-f]{64}$/);
});

test('a symlink alias resolves to the same canonical executable identity', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'capyagent-exec-link-'));
  try {
    const link = join(dir, 'tool-alias');
    try {
      await symlink(process.execPath, link);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') {
        t.skip(`symlinks unavailable: ${code}`);
        return;
      }
      throw error;
    }
    const viaLink = hostWith([link]);
    const viaTarget = hostWith([process.execPath]);
    const linked = await viaLink.executableIdentity({ executable: link });
    const direct = await viaTarget.executableIdentity({ executable: process.execPath });
    assert.equal(linked.realPath, await realpath(process.execPath));
    assert.equal(linked.realPath, direct.realPath);
    assert.equal(linked.sha256, direct.sha256);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a prefix or lookalike executable path is not allow-listed', async () => {
  const host = hostWith([`${process.execPath}.old`]);
  await assert.rejects(
    host.executableIdentity({ executable: process.execPath }),
    (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.equal(error.code, ERROR.DEVICE_COMMAND_REFUSED);
      assert.equal(error.detail, 'executable_not_allowed');
      return true;
    },
  );
});

test('a bare executable name never falls back to a PATH lookup', async () => {
  const name = 'capyagent-no-such-path-binary-xyz';
  const host = hostWith([name]);
  await assert.rejects(host.executableIdentity({ executable: name }));
});
