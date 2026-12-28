import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { FileCheckpointStore } from '../../src/core/trace/checkpoint.js';
import { makeBudget, makeCheckpoint, tempRoot } from './fixtures.js';

test('writes and reads the newest checkpoint for a run', async (t) => {
  const root = await tempRoot(t);
  const store = new FileCheckpointStore(root);
  assert.equal(await store.read('run-1'), null);

  const first = makeCheckpoint();
  await store.write(first);
  assert.deepEqual(await store.read('run-1'), first);

  const second = makeCheckpoint({ seq: 8, budget: makeBudget({ stepsUsed: 4 }) });
  await store.write(second);
  assert.deepEqual(await store.read('run-1'), second);

  const entries = await readdir(path.join(root, 'checkpoints', 'run-1'));
  assert.deepEqual(entries.sort(), ['7.json', '8.json']);
});

test('keeps only the newest three checkpoints per run', async (t) => {
  const store = new FileCheckpointStore(await tempRoot(t));
  for (const seq of [1, 2, 3, 4, 5]) {
    await store.write(makeCheckpoint({ seq }));
  }

  const directory = path.join(store.root, 'checkpoints', 'run-1');
  assert.deepEqual((await readdir(directory)).sort(), ['3.json', '4.json', '5.json']);
  assert.equal((await store.read('run-1'))?.seq, 5);
});

test('a corrupt checkpoint throws instead of returning null', async (t) => {
  const root = await tempRoot(t);
  const store = new FileCheckpointStore(root);
  const directory = path.join(root, 'checkpoints', 'run-1');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, '7.json'), '{"runId":');

  await assert.rejects(
    store.read('run-1'),
    (error) => error instanceof CapyAgentError && error.code === ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
  );
});

test('a half-written tmp file never affects the committed checkpoint', async (t) => {
  const root = await tempRoot(t);
  const store = new FileCheckpointStore(root);
  const checkpoint = makeCheckpoint();
  await store.write(checkpoint);

  const directory = path.join(root, 'checkpoints', 'run-1');
  await writeFile(path.join(directory, '8.json.tmp-crashed'), '{"partial":');

  assert.deepEqual(await store.read('run-1'), checkpoint);

  const next = makeCheckpoint({ seq: 9 });
  await store.write(next);
  assert.deepEqual(await store.read('run-1'), next);
});

test('rejects run ids that would escape the checkpoint directory', async (t) => {
  const store = new FileCheckpointStore(await tempRoot(t));

  await assert.rejects(
    store.read('../escape'),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
  await assert.rejects(
    store.write(makeCheckpoint({ runId: 'a/b' })),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
});

test('rejects a checkpoint that violates the contract before writing', async (t) => {
  const store = new FileCheckpointStore(await tempRoot(t));

  await assert.rejects(
    store.write({ ...makeCheckpoint(), runId: '' }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
  );
});
