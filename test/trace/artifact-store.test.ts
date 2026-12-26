import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { toolArtifactRefSchema } from '../../src/contracts/model.js';
import { isInsideAllowedRoots } from '../../src/core/loop/host-guard.js';
import { FileArtifactStore } from '../../src/core/trace/artifact-store.js';
import { WindowsHost } from '../../src/device/windows/host-actions.js';

test('FileArtifactStore writes the full result under the data root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-artifacts-'));
  try {
    const store = new FileArtifactStore(root);
    const content = 'line 1\n'.repeat(2000);
    const ref = await store.put({
      runId: 'run-1',
      stepId: 'step-001',
      name: 'shell.json',
      content,
    });

    assert.equal(ref.relPath, 'tool-results/run-1/step-001/shell.json');
    assert.equal(ref.readPath, undefined);
    assert.equal(ref.bytes, Buffer.byteLength(content, 'utf8'));
    assert.match(ref.sha256, /^[0-9a-f]{64}$/);
    assert.equal(await readFile(join(root, ...ref.relPath.split('/')), 'utf8'), content);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an artifact inside the allowed roots carries a readPath readFile can follow', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-artifacts-read-'));
  try {
    // Work runs default to `<workspace>/.capyagent`, i.e. the data root nests in the root.
    const dataRoot = join(root, '.capyagent');
    await mkdir(dataRoot, { recursive: true });
    const store = new FileArtifactStore(dataRoot, { readableRoots: [root] });
    const content = 'line 1\n'.repeat(2000);
    const ref = await store.put({
      runId: 'run-1',
      stepId: 'step-001',
      name: 'shell.json',
      content,
    });

    assert.equal(toolArtifactRefSchema.safeParse(ref).success, true);
    assert.ok(ref.readPath !== undefined);
    assert.equal(isInsideAllowedRoots(ref.readPath, [root]), true);

    // The same fences the loop runs: lexical guard, then the executor's realpath fence.
    const host = new WindowsHost({
      policy: { allowedRoots: [root], cwd: root, allowedExecutables: [] },
    });
    const read = await host.readFile({ path: ref.readPath });
    assert.equal(read.content, content);
    assert.equal(read.truncated, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an artifact outside the allowed roots is human-readable only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-artifacts-outside-'));
  const other = await mkdtemp(join(tmpdir(), 'capyagent-artifacts-other-'));
  try {
    const store = new FileArtifactStore(other, { readableRoots: [root] });
    const ref = await store.put({
      runId: 'run-1',
      stepId: 'step-001',
      name: 'shell.json',
      content: 'x',
    });
    assert.equal(ref.relPath, 'tool-results/run-1/step-001/shell.json');
    assert.equal(ref.readPath, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test('a link inside the root that escapes it still gets no readPath', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-artifacts-link-'));
  const outside = await mkdtemp(join(tmpdir(), 'capyagent-artifacts-target-'));
  try {
    const link = join(root, 'link');
    // A junction needs no privilege on Windows; a POSIX directory symlink is the same escape.
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    const store = new FileArtifactStore(link, { readableRoots: [root] });
    const ref = await store.put({
      runId: 'run-1',
      stepId: 'step-001',
      name: 'shell.json',
      content: 'x',
    });
    assert.equal(ref.readPath, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('FileArtifactStore refuses a name that could escape the run directory', async () => {
  const store = new FileArtifactStore(tmpdir());
  await assert.rejects(
    store.put({ runId: 'run-1', stepId: 'step-001', name: '../escape.txt', content: 'x' }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
});
