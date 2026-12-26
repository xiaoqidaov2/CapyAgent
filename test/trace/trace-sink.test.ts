import assert from 'node:assert/strict';
import { appendFile, readFile } from 'node:fs/promises';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { TraceStep } from '../../src/contracts/trace.js';
import {
  FileTraceSink,
  readTrace,
  replayTo,
  traceFilePath,
} from '../../src/core/trace/trace-sink.js';
import { makeModelCall, makeStep, tempRoot } from './fixtures.js';

test('appends contiguous steps and resumes seq after a simulated crash', async (t) => {
  const file = traceFilePath(await tempRoot(t), 'trace-1');
  const first = await FileTraceSink.open(file);
  assert.equal(first.seq, 0);

  assert.equal(await first.appendStep(makeStep(99)), 1);
  assert.equal(await first.appendStep(makeStep(99)), 2);
  await first.appendModelCall(makeModelCall('call-1'));
  assert.equal(await first.appendStep(makeStep(99)), 3);
  assert.equal(first.seq, 3);

  // Drop the writer without any close step: every append was fsynced already.
  const restarted = await FileTraceSink.open(file);
  assert.equal(restarted.seq, 3);
  assert.equal(await restarted.appendStep(makeStep(99)), 4);

  const steps = await readTrace(file);
  assert.deepEqual(
    steps.map((step) => step.seq),
    [1, 2, 3, 4],
  );
});

test('a model call as the tail does not advance the step seq', async (t) => {
  const file = traceFilePath(await tempRoot(t), 'trace-2');
  const sink = await FileTraceSink.open(file);
  await sink.appendStep(makeStep(1));
  await sink.appendModelCall(makeModelCall('call-2'));

  const restarted = await FileTraceSink.open(file);
  assert.equal(restarted.seq, 1);
  assert.equal(await restarted.appendStep(makeStep(1)), 2);
});

test('recovers from a torn final append without losing committed steps', async (t) => {
  const file = traceFilePath(await tempRoot(t), 'trace-3');
  const sink = await FileTraceSink.open(file);
  await sink.appendStep(makeStep(1));
  await sink.appendStep(makeStep(1));
  await sink.appendStep(makeStep(1));
  await appendFile(file, '{"schemaVersion":1,"type":"step","seq":4');

  const restarted = await FileTraceSink.open(file);
  assert.equal(restarted.seq, 3);
  assert.equal(await restarted.appendStep(makeStep(1)), 4);

  const steps = await readTrace(file);
  assert.deepEqual(
    steps.map((step) => step.seq),
    [1, 2, 3, 4],
  );
  assert.ok((await readFile(file, 'utf8')).endsWith('\n'));
});

test('replayTo returns a prefix and never rewrites the trace', async (t) => {
  const file = traceFilePath(await tempRoot(t), 'trace-4');
  const sink = await FileTraceSink.open(file);
  for (let index = 0; index < 4; index += 1) {
    await sink.appendStep(makeStep(1));
  }

  const replayed = await replayTo(file, 2);
  assert.deepEqual(
    replayed.map((step) => step.seq),
    [1, 2],
  );
  assert.deepEqual(await replayTo(file, 0), []);
  assert.equal((await readTrace(file)).length, 4);

  await assert.rejects(
    replayTo(file, 5),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
  await assert.rejects(
    replayTo(file, -1),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
});

test('a corrupt committed line is an error, not an empty trace', async (t) => {
  const file = traceFilePath(await tempRoot(t), 'trace-5');
  const sink = await FileTraceSink.open(file);
  await sink.appendStep(makeStep(1));
  await appendFile(file, 'not-json\n');

  await assert.rejects(
    readTrace(file),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
  );
});

test('rejects a gap in committed step seq', async (t) => {
  const file = traceFilePath(await tempRoot(t), 'trace-6');
  await FileTraceSink.open(file);
  await appendFile(
    file,
    `${JSON.stringify({ schemaVersion: 1, type: 'step', seq: 2, step: makeStep(2) })}\n`,
  );

  await assert.rejects(
    readTrace(file),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
  );
});

test('an invalid step is rejected before anything is appended', async (t) => {
  const file = traceFilePath(await tempRoot(t), 'trace-7');
  const sink = await FileTraceSink.open(file);
  const invalid: TraceStep = { ...makeStep(1), status: 'bogus' as TraceStep['status'] };

  await assert.rejects(
    sink.appendStep(invalid),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
  );
  assert.equal(sink.seq, 0);
  assert.deepEqual(await readTrace(file), []);
});
