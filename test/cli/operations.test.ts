import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import type { ChatContext } from '../../src/cli/chat-context.js';
import { recordingPixelAssertions } from '../../src/cli/composition-recording.js';
import { type OperationsExecute, operationsCommand } from '../../src/cli/operations.js';
import { runScheduleForeground } from '../../src/cli/operations-schedule.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { type RecordedAction, traceSchema } from '../../src/contracts/trace.js';
import { workflowSchema } from '../../src/contracts/workflow.js';
import { compile } from '../../src/core/compiler/compile.js';
import { BUDGET_FILE } from '../../src/core/loop/attempt-ledger.js';
import type { LoopResult } from '../../src/core/loop/loop.js';
import { AssetStore } from '../../src/core/store/asset-store.js';
import { CandidateStore } from '../../src/core/store/candidate-store.js';
import { FileTraceSink, traceFilePath } from '../../src/core/trace/trace-sink.js';
import { runWorkflowReplay } from '../../src/core/workflow/runner.js';
import { FakeClock, FakeDevice, makeHarness, makeObserver, makeRequest } from '../loop/fixtures.js';
import { clickStep, labelAssertion, makeStep, makeWorkflow } from '../workflow/support.js';

const at = '2026-12-25T01:00:30.000Z';
const target = '/usr/bin/fixture app';
const game = { id: 'fixture', version: '1.0.0', contentHash: 'a'.repeat(64) };
const pixel = {
  kind: 'pixel',
  mode: 'point',
  color: '#ffffff',
  region: { x: 0, y: 0, width: 1, height: 1 },
  point: { x: 0.5, y: 0.5 },
} as const;
const point = { strategy: 'normalized', x: 0.3, y: 0.4 } as const;
const to = { strategy: 'normalized', x: 0.6, y: 0.7 } as const;
const tap: RecordedAction = {
  kind: 'tap',
  target: point,
  button: 'right',
  count: 2,
  sideEffect: 'reversible',
  until: [pixel],
};

async function fixture(t: TestContext) {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'capy-cli-ops-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const workspaceRoot = path.join(dataRoot, 'workspace');
  await mkdir(workspaceRoot);
  const stop = new AbortController();
  const output: string[] = [];
  const ctx: ChatContext = {
    dataRoot,
    workspaceRoot,
    sessionId: 'tests',
    signal: stop.signal,
    interactive: true,
    print: (line) => output.push(line),
    confirm: async () => true,
  };
  return { ctx, stop, output };
}

function result(runId: string, terminal: LoopResult['terminal'] = 'Done'): LoopResult {
  return {
    runId,
    terminal,
    modelCalls: 0,
    steps: 1,
    budget: { stepsUsed: 1, tokensUsed: 0, durationMs: 0, costUsed: 0 },
    ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
    pendingSideEffects: [],
  };
}

async function recording(ctx: ChatContext, traceId: string, actions: RecordedAction[]) {
  const file = path.join(ctx.dataRoot, 'traces', traceId, 'trace.json');
  await mkdir(path.dirname(file), { recursive: true });
  const size = { width: 1280, height: 720 };
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: 2,
      traceId,
      source: 'recording',
      targetExecutable: target,
      gameProfileRef: game,
      goal: { text: '重放测试', taskGoalType: 'fixture', goalAssertions: [pixel] },
      entryAssertions: [pixel],
      env: {
        schemaVersion: 1,
        platform: 'linux',
        backend: 'x11',
        displayId: ':test',
        gameProfileRef: game,
        windowClass: 'fixture',
        windowMode: 'windowed',
        clientArea: size,
        dpi: 96,
        screenshotSpace: size,
        captureMode: 'x11_xgetimage',
        monitorTopologySignature: 'fixture',
        inputMode: 'foreground',
        inputVerification: 'transport_only',
        binding: { package: 'fixture', version: '1' },
        recordedAt: at,
      },
      startedAt: at,
      endedAt: at,
      result: 'success',
      modelCalls: [],
      userMarks: [],
      retention: { pinned: false, referencePins: [] },
      steps: actions.map((action, index) => ({
        seq: index + 1,
        startedAt: at,
        durationMs: 1,
        action,
        status: 'success',
        assertionResults:
          action.until?.map(({ kind }, index) => ({ index, kind, passed: true, elapsedMs: 0 })) ??
          [],
      })),
    }),
  );
  return file;
}

async function asset(ctx: ChatContext, version = '1.0.0', steps = [clickStep('click')]) {
  const base = makeWorkflow({ steps });
  const workflow = workflowSchema.parse({
    ...base,
    version,
    compatibility: {
      ...base.compatibility,
      platform: 'linux',
      backend: 'x11',
      targetExecutable: target,
    },
  });
  const store = new AssetStore(ctx.dataRoot);
  await store.save({
    id: workflow.id,
    version,
    kind: 'workflow',
    files: [{ path: 'workflow.json', data: JSON.stringify(workflow) }],
  });
  return { store, workflow };
}

const uncalled: OperationsExecute = async () =>
  assert.fail('read-only or rejected action dispatched');

test('logs and evidence for one run never expose raw host or model payloads and reject path escape', async (t) => {
  const { ctx, output } = await fixture(t);
  const file = traceFilePath(ctx.dataRoot, 'run-local');
  const sink = await FileTraceSink.open(file);
  await sink.appendStep({
    seq: 1,
    startedAt: at,
    durationMs: 9,
    status: 'failed',
    assertionResults: [],
    action: {
      kind: 'shell',
      sideEffect: 'reversible',
      reason: '\x1b[2Jfake approved: Bearer synthetic-token',
    },
    hostAction: {
      kind: 'shell',
      command: 'printf unlabelled-credential',
      exitCode: 17,
      sideEffect: 'reversible',
    },
    modelTextRef: 'private-model-text',
  });
  const before = await readFile(file);
  await operationsCommand(ctx, '/logs run-local', uncalled);
  await operationsCommand(ctx, '/logs --file traces/run-local/trace.jsonl', uncalled);
  await operationsCommand(ctx, '/replay run-local', uncalled);
  await operationsCommand(ctx, '/evidence run-local', uncalled);
  assert.match(output.join('\n'), /shell.*17/);
  assert.doesNotMatch(
    output.join('\n'),
    /unlabelled-credential|private-model-text|synthetic-token|fake approved/,
  );
  assert.ok(!output.some((line) => line.includes('\x1b')));
  assert.deepEqual(await readFile(file), before);
  await assert.rejects(operationsCommand(ctx, '/logs --file ../escape.jsonl', uncalled), {
    code: ERROR.LOG_PATH_DENIED,
  });
  const escapeDirectory = path.join(ctx.workspaceRoot, 'escape');
  await mkdir(escapeDirectory);
  await writeFile(path.join(escapeDirectory, 'trace.jsonl'), '{}\n');
  await symlink(
    escapeDirectory,
    path.join(ctx.dataRoot, 'traces', 'linked'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await assert.rejects(operationsCommand(ctx, '/replay linked', uncalled), {
    code: ERROR.LOG_PATH_DENIED,
  });
  await assert.rejects(operationsCommand(ctx, '/logs --file traces/linked/trace.jsonl', uncalled), {
    code: ERROR.LOG_PATH_DENIED,
  });
});

test('recorded tap, drag and wheel preserve button, count, geometry and signed notches, and unsupported suffixes preflight before any input', async (t) => {
  const { ctx, output } = await fixture(t);
  const drag: RecordedAction = {
    kind: 'drag',
    target: point,
    to,
    button: 'middle',
    durationMs: 450,
    until: [pixel],
    sideEffect: 'reversible',
  };
  const wheel: RecordedAction = {
    kind: 'wheel',
    target: to,
    axis: 'horizontal',
    steps: -3,
    until: [pixel],
    sideEffect: 'reversible',
  };
  await recording(ctx, 'good', [tap, drag, wheel]);
  await operationsCommand(ctx, `/replay good`, uncalled);
  const capture: OperationsExecute = async (_ctx, request) => {
    assert.equal(request.kind, 'trace');
    assert.equal(request.target, target);
    const actions = [];
    const loopRequest = makeRequest({ mode: 'replay' });
    for (let stepIndex = 0; stepIndex < 4; stepIndex += 1) {
      const decision = await request.replay.next({
        runId: request.runId,
        stepId: `${stepIndex}`,
        stepIndex,
        request: loopRequest,
      });
      assert.ok(decision);
      actions.push(decision.action);
    }
    const [click, swipe, scroll, done] = actions;
    assert.equal(click?.kind, 'tap');
    assert.deepEqual(
      [click.target, click.button, click.count, click.expectedPost],
      [point, 'right', 2, [pixel]],
    );
    assert.equal(swipe?.kind, 'drag');
    assert.deepEqual(
      [swipe.from, swipe.to, swipe.button, swipe.durationMs],
      [point, to, 'middle', 450],
    );
    assert.equal(scroll?.kind, 'wheel');
    assert.deepEqual(scroll.at, { target: to, axis: 'horizontal', steps: -3 });
    assert.equal(done?.kind, 'done');
    return result(request.runId);
  };
  await operationsCommand(ctx, `/rerun trace good --target '${target}'`, capture);
  assert.match(output.join('\n'), /已通过目标断言/);
  await recording(ctx, 'bad', [
    tap,
    { kind: 'wheel', axis: 'vertical', steps: 1, until: [pixel], sideEffect: 'reversible' },
  ]);
  await assert.rejects(operationsCommand(ctx, `/rerun trace bad --target '${target}'`, uncalled), {
    code: ERROR.TRACE_INSUFFICIENT,
  });
  await recording(ctx, 'contradictory', [tap, { ...tap, to }]);
  await assert.rejects(
    operationsCommand(ctx, `/rerun trace contradictory --target '${target}'`, uncalled),
    { code: ERROR.TRACE_INSUFFICIENT },
  );
  for (const [id, kind, keys] of [
    ['wide-chord', 'chord', ['a', 'b', 'c', 'd', 'e']],
    ['invalid-key', 'key', ['bad\0key']],
  ] as const) {
    await recording(ctx, id, [
      tap,
      { kind, keys: [...keys], until: [pixel], sideEffect: 'reversible' },
    ]);
    await assert.rejects(
      operationsCommand(ctx, `/rerun trace ${id} --target '${target}'`, uncalled),
      {
        code: ERROR.TRACE_INSUFFICIENT,
      },
    );
  }
  await assert.rejects(
    operationsCommand(ctx, '/rerun trace good --target /usr/bin/different', uncalled),
    { code: ERROR.DEVICE_BINDING_MISMATCH },
  );
});

test('only a changed recorded frame supplies confirmed screen progress for a Linux candidate', async (t) => {
  const { ctx } = await fixture(t);
  const before = { width: 4, height: 4, rgba: Buffer.alloc(64) };
  const after = { ...before, rgba: Buffer.from(before.rgba) };
  after.rgba[0] = 255;
  assert.deepEqual(recordingPixelAssertions(before, before), []);
  const until = recordingPixelAssertions(after, before);
  const file = await recording(ctx, 'record-visual', [{ ...tap, until }]);
  const trace = traceSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  trace.entryAssertions = recordingPixelAssertions(before);
  assert.ok(trace.goal);
  trace.goal.goalAssertions = until;
  const options = { workflowId: 'visual-proof', createdAt: at };
  assert.equal(compile(trace, options).ok, false, 'progress must be confirmed');
  const compiled = compile(trace, { ...options, confirmedProgressFields: ['screen'] });
  assert.ok(compiled.ok, JSON.stringify(compiled.report));
  const saved = await new AssetStore(ctx.dataRoot).saveCandidate(compiled.candidate);
  assert.equal(saved.assetId, 'visual-proof');
  assert.ok(saved.publishBlockers.some(({ detail }) => detail === 'review_required'));
  assert.ok(compiled.candidate.badges.includes('not_golden_validated'));
});

test('a nested unsupported X11 gesture blocks every earlier input of a published Workflow', async (t) => {
  const { ctx } = await fixture(t);
  const keys = clickStep('bad', { action: { kind: 'key', keys: ['a', 'b', 'c', 'd', 'e'] } });
  const { store, workflow } = await asset(ctx, '1.0.0', [
    clickStep('first'),
    clickStep('later', {
      onFailure: 'branch',
      failureHandler: [keys],
    }),
  ]);
  await store.publish(workflow.id, workflow.version);
  await assert.rejects(
    operationsCommand(ctx, `/rerun workflow ${workflow.id} --target '${target}'`, uncalled),
    { code: ERROR.ENVIRONMENT_UNSUPPORTED },
  );
});

test('a failed or stopped rerun retains diagnostics and fails the single-shot command', async (t) => {
  const { ctx, output } = await fixture(t);
  const { store, workflow } = await asset(ctx);
  await store.publish(workflow.id, workflow.version);
  for (const terminal of ['Failed', 'Aborted'] as const) {
    const code = terminal === 'Failed' ? ERROR.WORKFLOW_ASSERTION_FAILED : ERROR.DEVICE_CANCELLED;
    await assert.rejects(
      operationsCommand(
        ctx,
        `/rerun workflow ${workflow.id} --target '${target}'`,
        async (_ctx, request) => ({ ...result(request.runId, terminal), errorCode: code }),
      ),
      { code },
    );
    assert.ok(output.some((line) => line.includes(terminal)));
  }
});

test('listing an unpublished Workflow does not publish or allow it to rerun', async (t) => {
  const { ctx, output } = await fixture(t);
  const { store, workflow } = await asset(ctx);
  await operationsCommand(ctx, `/assets ${workflow.id}`, uncalled);
  assert.match(output.join('\n'), /1\.0\.0.*candidate/);
  await assert.rejects(
    operationsCommand(ctx, `/rerun workflow ${workflow.id} --target '${target}'`, uncalled),
    { code: ERROR.STORE_VERSION_NOT_FOUND },
  );
  assert.equal(await store.readPointer(workflow.id), null);
});
test('a piped Workflow cannot bypass an explicit unattended execution restriction', async (t) => {
  const { ctx } = await fixture(t);
  const { store, workflow } = await asset(ctx, '1.0.0', [
    clickStep('manual-only', { unattendedAllowed: false }),
  ]);
  await store.publish(workflow.id, workflow.version);
  await assert.rejects(
    operationsCommand(
      { ...ctx, interactive: false },
      `/rerun workflow ${workflow.id} --target '${target}'`,
      uncalled,
    ),
    { code: ERROR.AUTHORIZATION_REQUIRED },
  );
});

test('published Linux replay verifies the goal only after the visual suffix dispatches', async (t) => {
  const { ctx } = await fixture(t);
  const { store, workflow } = await asset(ctx, '1.0.0', [
    clickStep('first'),
    clickStep('last', {
      action: {
        kind: 'click',
        target: {
          strategy: 'template',
          templateId: 'finish-button',
          threshold: 0.97,
          region: { x: 0.5, y: 0.5, width: 0.5, height: 0.5 },
        },
      },
    }),
  ]);
  await store.publish(workflow.id, workflow.version);
  for (const [finalGoalMatches, terminal] of [
    [true, 'Done'],
    [false, 'Failed'],
  ] as const) {
    const clock = new FakeClock();
    let foreground = false;
    const device = new FakeDevice(clock, {
      onClick() {
        assert.equal(foreground, true, 'an input escaped the foreground dispatch gate');
        return undefined;
      },
    });
    const observation = makeObserver();
    let latestFrameSha: string | undefined;
    const { ports } = makeHarness({
      clock,
      device,
      assertionsPass: (assertions) =>
        assertions.every(
          (item) =>
            item.kind !== 'template' ||
            item.templateId !== 'goal' ||
            device.clicks.length < 2 ||
            finalGoalMatches,
        ),
    });
    const replay = await runWorkflowReplay(
      {
        ports,
        device,
        foregroundLeaseId: 'granted-replay-lease',
        observer: {
          read(args) {
            latestFrameSha = args.frame.contentHash;
            return observation.read(args);
          },
        },
        async resolveVisualAnchor(anchor, _signal, { leaseId, frameSha256 }) {
          return anchor.strategy === 'template' &&
            anchor.templateId === 'finish-button' &&
            leaseId === 'granted-replay-lease' &&
            frameSha256 === latestFrameSha
            ? { kind: 'point', point: { x: 0.75, y: 0.8 } }
            : { kind: 'missing' };
        },
      },
      {
        workflow,
        workflowRef: { id: workflow.id, version: workflow.version, contentHash: game.contentHash },
        gameProfileRef: game,
        sessionId: ctx.sessionId,
        windowBindingId: 'binding-1',
      },
      {
        signal: ctx.signal,
        strictReplay: true,
        async foreground(dispatch) {
          foreground = true;
          try {
            return await dispatch();
          } finally {
            foreground = false;
          }
        },
      },
    );
    assert.deepEqual(device.clicks, [
      { x: 0.5, y: 0.5 },
      { x: 0.75, y: 0.8 },
    ]);
    assert.equal(replay.run.terminal, terminal);
  }
});
test('strict Linux Workflow only takes its declared assertion-recovery branch after input known sent', async (t) => {
  const { ctx } = await fixture(t);
  const recovery = clickStep('recovery', {
    action: { kind: 'click', target: { strategy: 'normalized', x: 0.85, y: 0.7 } },
  });
  const { workflow } = await asset(ctx, '1.0.0', [
    clickStep('first', {
      postconditions: [labelAssertion('not-verified')],
      onFailure: 'branch',
      failureHandler: [recovery],
    }),
  ]);
  for (const outcome of ['sent', 'not_sent', 'unknown'] as const) {
    let flickersAfterVerification = false;
    const clock = new FakeClock();
    const device = new FakeDevice(clock, {
      onClick: (_point, call) =>
        outcome === 'sent' || call !== 1
          ? undefined
          : {
              dispatchMs: 0,
              dispatched: false,
              outcome,
              mode: 'foreground',
              at,
            },
    });
    const { ports } = makeHarness({
      clock,
      device,
      assertionsPass: (assertions) =>
        assertions.every((item) => {
          if (item.kind !== 'template' || item.templateId !== 'not-verified') return true;
          const passed = flickersAfterVerification;
          flickersAfterVerification = true;
          return passed;
        }),
    });
    const replay = await runWorkflowReplay(
      { ports, device, observer: makeObserver() },
      {
        workflow,
        workflowRef: { id: workflow.id, version: workflow.version, contentHash: game.contentHash },
        gameProfileRef: game,
        sessionId: ctx.sessionId,
        windowBindingId: 'binding-1',
      },
      { signal: ctx.signal, strictReplay: true },
    );
    assert.equal(
      replay.run.terminal,
      outcome === 'sent' ? 'Done' : outcome === 'not_sent' ? 'Failed' : 'Aborted',
    );
    assert.deepEqual(
      device.clicks,
      outcome === 'sent'
        ? [
            { x: 0.5, y: 0.5 },
            { x: 0.85, y: 0.7 },
          ]
        : [{ x: 0.5, y: 0.5 }],
    );
  }
});

test('strict Linux Workflow never expands a container whose precondition failed', async (t) => {
  const { ctx } = await fixture(t);
  const { workflow } = await asset(ctx, '1.0.0', [
    makeStep({
      stepId: 'blocked-repeat',
      action: { kind: 'repeat', maxIterations: 2, body: [clickStep('must-not-send')] },
      preconditions: [labelAssertion('missing-precondition')],
      onFailure: 'branch',
      failureHandler: [
        clickStep('handler', {
          action: { kind: 'click', target: { strategy: 'normalized', x: 0.9, y: 0.3 } },
        }),
      ],
    }),
  ]);
  const { ports, device } = makeHarness({
    assertionsPass: (assertions) =>
      assertions.every(
        (item) => item.kind !== 'template' || item.templateId !== 'missing-precondition',
      ),
  });
  const replay = await runWorkflowReplay(
    { ports, device, observer: makeObserver() },
    {
      workflow,
      workflowRef: { id: workflow.id, version: workflow.version, contentHash: game.contentHash },
      gameProfileRef: game,
      sessionId: ctx.sessionId,
      windowBindingId: 'binding-1',
    },
    { signal: ctx.signal, strictReplay: true },
  );
  assert.deepEqual(device.clicks, [{ x: 0.9, y: 0.3 }]);
  assert.equal(replay.run.terminal, 'Done');
});

test('candidate evidence is displayed without changing a draft or exposing unreviewed content', async (t) => {
  const { ctx, output } = await fixture(t);
  const store = new CandidateStore(ctx.dataRoot);
  const candidateId = 'unreviewed';
  const hash = 'e'.repeat(64);
  const proposed = makeWorkflow({ steps: [clickStep('click')] });
  await store.save({
    schemaVersion: 1,
    candidateType: 'workflow',
    candidateId,
    origin: 'compile',
    proposed: { ...proposed, name: 'unreviewed-private-draft-name' },
    diff: [],
    evidence: [{ traceId: 'trace-fixture', seq: 2, frameSha256: hash }],
    uncertainty: [],
    badges: [],
    status: 'draft',
    createdAt: at,
  });
  const file = path.join(ctx.dataRoot, 'candidates', candidateId, 'candidate.json');
  const before = await readFile(file);
  await operationsCommand(ctx, '/candidates', uncalled);
  await operationsCommand(ctx, `/candidates ${candidateId}`, uncalled);
  assert.match(output.join('\n'), new RegExp(`Trace trace-fixture.*#2.*${hash}`));
  assert.doesNotMatch(output.join('\n'), /unreviewed-private-draft-name/);
  assert.deepEqual(await readFile(file), before);
  const linked = path.join(ctx.dataRoot, 'candidates', 'linked-record');
  await mkdir(linked);
  try {
    await symlink(file, path.join(linked, 'candidate.json'), 'file');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('file symlink creation not permitted on this host');
      return;
    }
    throw cause;
  }
  await assert.rejects(operationsCommand(ctx, '/candidates', uncalled), {
    code: ERROR.LOG_PATH_DENIED,
  });
});

test('today reports ledger token subtotal and an unknown price without re-counting journal calls', async (t) => {
  const { ctx, output } = await fixture(t);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const runId = 'run-accounted';
  const runDir = path.join(ctx.dataRoot, 'runs', runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(
    path.join(runDir, BUDGET_FILE),
    JSON.stringify({
      schemaVersion: 1,
      runId,
      startedAt: today.getTime(),
      snapshot: {
        stepsUsed: 1,
        durationMs: 10,
        tokensUsed: 23,
        costUsed: null,
        attempts: 2,
        unknownTokenAttempts: 1,
        knownSubtotal: 0.03,
      },
    }),
  );
  const sink = await FileTraceSink.open(traceFilePath(ctx.dataRoot, runId));
  await sink.appendModelCall({
    callId: 'accounted',
    purpose: 'act',
    usage: { inputTokens: 20, outputTokens: 3 },
    cost: 0.03,
    at: today.toISOString(),
  });
  await operationsCommand(ctx, '/activity', uncalled);
  assert.match(output.join('\n'), /1 次运行/);
  assert.match(
    output.join('\n'),
    /账本尝试 2.*旧日志调用 0.*token 23.*费用 未知，已知小计 USD 0\.030000/,
  );
});

function addSchedule(ctx: ChatContext, id: string) {
  return operationsCommand(
    ctx,
    `/schedule add ${id} --target '${target}' --cron '* * * * *' --tz Etc/UTC`,
    uncalled,
  );
}

function scheduleId(output: string[]): string {
  const id = output.join('\n').match(/\bschedule-[a-f0-9-]{36}\b/)?.[0];
  assert.ok(id, 'schedule command must report persistent id');
  return id;
}

test('scheduler rejects dangerous and disabled effects even below branch, repeat and failure handler', async (t) => {
  const { ctx } = await fixture(t);
  for (const [version, sideEffect, reason] of [
    ['1.0.0', 'dangerous', /hidden-input.*dangerous/],
    ['2.0.0', 'reversible', /hidden-input.*不允许无人值守/],
  ] as const) {
    const leaf = clickStep('hidden-input', { sideEffect, unattendedAllowed: false });
    const branch = makeStep({
      stepId: 'branch',
      action: {
        kind: 'branch',
        cases: [{ caseId: 'deep', when: [labelAssertion('case')], steps: [leaf] }],
      },
    });
    const repeat = makeStep({
      stepId: 'repeat',
      action: { kind: 'repeat', maxIterations: 1, body: [branch] },
    });
    const handler = clickStep('handler-owner', { onFailure: 'branch', failureHandler: [repeat] });
    const { store, workflow } = await asset(ctx, version, [handler]);
    await store.publish(workflow.id, workflow.version);
    await assert.rejects(addSchedule(ctx, workflow.id), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, reason);
      return true;
    });
  }
});

test('a foreground singleton refuses a second ticker and cancelling the active definition aborts its real signal', async (t) => {
  const { ctx, output } = await fixture(t);
  const { store, workflow } = await asset(ctx);
  await store.publish(workflow.id, workflow.version);
  await addSchedule(ctx, workflow.id);
  const id = scheduleId(output);
  let now = Date.parse(at);
  const clock = { now: () => now };
  const first = new AbortController();
  const started = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const tick = Promise.withResolvers<void>();
  let fired = 0;
  const execute: OperationsExecute = async (run, request) => {
    assert.equal(request.kind, 'workflow');
    assert.equal(request.unattended, true);
    assert.equal(run.interactive, false);
    assert.equal(await run.confirm('do not approve'), false);
    fired += 1;
    const cancelled = Promise.withResolvers<void>();
    run.signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
    started.resolve();
    await cancelled.promise;
    first.abort();
    return result(request.runId, 'Aborted');
  };
  const finished = Promise.withResolvers<void>();
  first.signal.addEventListener('abort', () => finished.resolve(), { once: true });
  const running = runScheduleForeground({ ...ctx, signal: first.signal }, execute, {
    clock,
    wait: async () => {
      if (now !== Date.parse(at)) return finished.promise;
      ready.resolve();
      await tick.promise;
      now += 30_000;
    },
  });
  await ready.promise;
  await assert.rejects(runScheduleForeground(ctx, uncalled, { clock }), {
    code: ERROR.SCHED_LOCK_CONFLICT,
  });
  tick.resolve();
  await started.promise;
  await operationsCommand(ctx, `/schedule cancel ${id}`, uncalled);
  await running;
  await operationsCommand(ctx, `/schedule list`, uncalled);
  await operationsCommand(ctx, `/schedule history ${id}`, uncalled);
  assert.match(output.join('\n'), /没有定时任务/);
  assert.match(output.join('\n'), /stopped/);
  assert.equal(fired, 1);
});

async function runOccurrence(
  ctx: ChatContext,
  id: string,
  execute: OperationsExecute,
  before: number,
) {
  const stop = new AbortController();
  const ended = Promise.withResolvers<string>();
  let now = before;
  await runScheduleForeground(
    {
      ...ctx,
      signal: stop.signal,
      print: (line) => {
        ctx.print(line);
        if (line.includes(id)) {
          ended.resolve(line);
          stop.abort();
        }
      },
    },
    execute,
    {
      clock: { now: () => now },
      wait: async () => {
        if (now === before) now += 30_000;
        else await ended.promise;
      },
    },
  );
  return ended.promise;
}

test('restarting a ticker cannot repeat a durable claim and a settled input does not block a later occurrence', async (t) => {
  const { ctx, output } = await fixture(t);
  const { store, workflow } = await asset(ctx);
  await store.publish(workflow.id, workflow.version);
  await addSchedule(ctx, workflow.id);
  const id = scheduleId(output);
  const send: OperationsExecute = async (_ctx, request) => {
    assert.equal(request.kind, 'workflow');
    assert.ok(request.beforeDispatch);
    request.beforeDispatch();
    return result(request.runId);
  };
  assert.match(await runOccurrence(ctx, id, send, Date.parse(at)), /succeeded/);
  assert.match(
    await runOccurrence(ctx, id, uncalled, Date.parse(at)),
    /blocked.*scheduled_claim_exists/,
  );
  assert.match(await runOccurrence(ctx, id, send, Date.parse(at) + 60_000), /succeeded/);
});

test('scheduler blocks a later occurrence after ambiguous input but not after a preflight refusal', async (t) => {
  const { ctx, output } = await fixture(t);
  const { store, workflow } = await asset(ctx);
  await store.publish(workflow.id, workflow.version);
  await addSchedule(ctx, workflow.id);
  const id = scheduleId(output);
  const denied = () =>
    Promise.reject(new CapyAgentError(ERROR.DEVICE_FOREGROUND_NOT_ALLOWED, '目标不在前台'));
  assert.match(await runOccurrence(ctx, id, denied, Date.parse(at)), /blocked.*目标不在前台/);
  const ambiguous: OperationsExecute = async (_ctx, request) => {
    assert.equal(request.kind, 'workflow');
    assert.ok(request.beforeDispatch);
    request.beforeDispatch();
    throw new Error('未收到输入结果');
  };
  assert.match(
    await runOccurrence(ctx, id, ambiguous, Date.parse(at) + 60_000),
    /failed.*未收到输入结果/,
  );
  assert.match(
    await runOccurrence(ctx, id, uncalled, Date.parse(at) + 120_000),
    /blocked.*pending_side_effect_unreconciled/,
  );
});

test('trigger rechecks the published version before dispatch and keeps the actual stale reason', async (t) => {
  const { ctx, output } = await fixture(t);
  const { store, workflow } = await asset(ctx);
  await store.publish(workflow.id, workflow.version);
  await addSchedule(ctx, workflow.id);
  const id = scheduleId(output);
  const newer = await asset(ctx, '2.0.0');
  await newer.store.publish(workflow.id, '2.0.0');
  assert.match(
    await runOccurrence(ctx, id, uncalled, Date.parse(at)),
    /blocked.*已发布版本已变更.*1\.0\.0.*2\.0\.0/,
  );
});

test('an occurrence cannot use a replacement directory at the enrolled workspace path', async (t) => {
  const { ctx, output } = await fixture(t);
  const { store, workflow } = await asset(ctx);
  await store.publish(workflow.id, workflow.version);
  await addSchedule(ctx, workflow.id);
  const id = scheduleId(output);
  await rename(ctx.workspaceRoot, `${ctx.workspaceRoot}-enrolled`);
  await mkdir(ctx.workspaceRoot);
  assert.match(
    await runOccurrence(ctx, id, uncalled, Date.parse(at)),
    /blocked.*工作区目录身份已变更/,
  );
});
