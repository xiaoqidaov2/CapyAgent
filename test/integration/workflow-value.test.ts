import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import type { FrameRef } from '../../src/contracts/common.js';
import type { GameProfileRef } from '../../src/contracts/game.js';
import type { Trace, TraceStep } from '../../src/contracts/trace.js';
import type { Assertion } from '../../src/contracts/workflow.js';
import { compile } from '../../src/core/compiler/compile.js';
import { assessCapture, type CapturePrices } from '../../src/core/compiler/propose.js';
import { runWorkflowReplay } from '../../src/core/workflow/runner.js';
import { makeHarness, makeObserver } from '../loop/fixtures.js';

/**
 * T25 value-gated capture assessment: a one-shot task never proposes a
 * workflow, three repeated verified window segments in one environment compile
 * a bounded draft with positive expected savings, and mixed/unsafe/assertion-
 * incomplete captures are rejected by the deterministic gate.
 */

const GAME: GameProfileRef = {
  id: 'game.demo',
  version: '1.0.0',
  contentHash: 'e'.repeat(64),
};
const T0 = '2026-12-08T07:00:00.000Z';
const PRICES: CapturePrices = {
  baselineTokensPerRun: 1200,
  assistedTokensPerRun: 300,
  generationTokens: 500,
  verificationTokens: 400,
};
const IDENTITY = {
  kind: 'template' as const,
  templateId: 'inventory-updated',
  region: { x: 0, y: 0, width: 1, height: 1 },
  threshold: 0.9,
  ledgerField: 'inventory.count',
};

async function freshRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-workflow-value-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function hashFor(index: number): string {
  return index.toString(16).padStart(64, '0');
}

function frame(sha: string): FrameRef {
  return {
    sha256: sha,
    relPath: `blobs/sha256/${sha.slice(0, 2)}/${sha}.png`,
    width: 960,
    height: 540,
    space: 'screenshot',
    kind: 'full',
    capturedAt: T0,
  };
}

function tapStep(
  seq: number,
  options: {
    sideEffect?: TraceStep['action']['sideEffect'];
    region?: boolean;
    until?: boolean;
  } = {},
): TraceStep {
  return {
    seq,
    startedAt: T0,
    durationMs: 320,
    beforeFrame: frame(hashFor(seq)),
    afterFrame: frame(hashFor(seq + 50)),
    action: {
      kind: 'tap',
      target: {
        strategy: 'normalized',
        x: 0.5,
        y: 0.5,
        ...(options.region === false
          ? {}
          : { region: { x: 0.4, y: 0.45, width: 0.2, height: 0.1 } }),
      },
      ...(options.until === false ? {} : { until: [IDENTITY] }),
      sideEffect: options.sideEffect ?? 'reversible',
      reason: 'tap inventory control',
    },
    assertionResults: [{ index: 0, kind: 'template', passed: true, elapsedMs: 30 }],
    ledgerDiff: { 'inventory.count': { from: 1, to: 0 } },
    status: 'success',
  };
}

function keyStep(
  seq: number,
  options: { until?: boolean; kind?: 'key' | 'acquireWindow' | 'shell' } = {},
): TraceStep {
  const kind = options.kind ?? 'key';
  return {
    seq,
    startedAt: T0,
    durationMs: 180,
    beforeFrame: frame(hashFor(seq)),
    afterFrame: frame(hashFor(seq + 50)),
    action:
      kind === 'shell'
        ? { kind: 'shell', sideEffect: 'dangerous', reason: 'run a shell command' }
        : kind === 'acquireWindow'
          ? { kind: 'acquireWindow', sideEffect: 'reversible', reason: 'switch window' }
          : {
              kind: 'key',
              keys: ['Enter'],
              ...(options.until === false ? {} : { until: [IDENTITY] }),
              sideEffect: 'readOnly',
              reason: 'confirm inventory',
            },
    assertionResults: [{ index: 0, kind: 'template', passed: true, elapsedMs: 20 }],
    status: 'success',
  };
}

function envFor(windowClass: string) {
  return {
    schemaVersion: 1 as const,
    gameProfileRef: GAME,
    windowClass,
    windowMode: 'windowed' as const,
    clientArea: { width: 1920, height: 1080 },
    dpi: 96,
    screenshotSpace: { width: 960, height: 540 },
    captureMode: 'frame_pool' as const,
    displayHandleResolution: 'matched' as const,
    monitorTopologySignature: 'mono-1920x1080',
    contentProtected: false,
    inputMode: 'post_message' as const,
    maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
    piVersion: '1.8.0',
    binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
    hostIntegrity: 'medium' as const,
    gameIntegrity: 'medium' as const,
    windowsBuild: '10.0.26100',
    recordedAt: T0,
  };
}

function traceOf(input: {
  traceId: string;
  steps?: TraceStep[];
  windowClass?: string;
  result?: Trace['result'];
  source?: Trace['source'];
  goalAssertions?: Assertion[];
  gameProfileRef?: GameProfileRef;
}): Trace {
  return {
    schemaVersion: 1,
    traceId: input.traceId,
    source: input.source ?? 'exploration',
    gameProfileRef: input.gameProfileRef ?? GAME,
    goal: {
      text: 'open inventory and confirm the update',
      taskGoalType: 'inventory_manage',
      goalAssertions: input.goalAssertions ?? [IDENTITY],
    },
    env: envFor(input.windowClass ?? 'DemoGameWindow'),
    startedAt: T0,
    endedAt: '2026-12-08T07:00:05.000Z',
    result: input.result ?? 'success',
    steps: input.steps ?? [tapStep(1), keyStep(2)],
    modelCalls: [],
    userMarks: [{ seq: 1, mark: 'success' }],
    retention: { pinned: false, referencePins: [] },
  };
}

function workTrace(traceId: string): Trace {
  return {
    schemaVersion: 2,
    traceId,
    source: 'exploration',
    goal: { text: 'create a file', taskGoalType: 'work', goalAssertions: [] },
    workspace: { root: '/workspace', cwd: '/workspace', allowedRoots: ['/workspace'] },
    startedAt: T0,
    endedAt: '2026-12-08T07:00:05.000Z',
    result: 'success',
    steps: [
      {
        seq: 1,
        startedAt: T0,
        durationMs: 100,
        action: { kind: 'writeFile', sideEffect: 'dangerous', reason: 'write file' },
        assertionResults: [],
        status: 'success',
      },
    ],
    modelCalls: [],
    userMarks: [],
    retention: { pinned: false, referencePins: [] },
  };
}

test('one-shot, work, replay and goal-less captures are skipped and never compile', async () => {
  const solo = await assessCapture([traceOf({ traceId: 'solo' })], PRICES);
  assert.equal(solo.decision, 'skip');
  assert.equal(solo.expectedSavings, 0);
  assert.match(solo.reason, /insufficient_repetition/);
  assert.equal(solo.candidate, undefined);

  const two = await assessCapture(
    [traceOf({ traceId: 'two-a' }), traceOf({ traceId: 'two-b' })],
    PRICES,
  );
  assert.equal(two.decision, 'skip');
  assert.equal(two.expectedSavings, 0);
  assert.ok(two.alternatives.some((item) => /Skill \+ ReAct/.test(item)));

  const work = workTrace('work-1');
  const workAssessment = await assessCapture(
    [work, workTrace('work-2'), workTrace('work-3')],
    PRICES,
  );
  assert.equal(workAssessment.decision, 'skip');
  assert.match(workAssessment.reason, /work_or_replay_trace_not_compilable/);
  const workCompile = compile(work, {
    workflowId: 'wf.work',
    createdAt: T0,
    confirmedProgressFields: [],
  });
  assert.equal(workCompile.ok, false);
  if (!workCompile.ok) {
    assert.equal(workCompile.code, 'TRACE_INSUFFICIENT');
    assert.equal(workCompile.detail, 'incomplete');
  }

  const replay = traceOf({ traceId: 'replay-1', source: 'replay' });
  const replayAssessment = await assessCapture([replay, replay, replay], PRICES);
  assert.equal(replayAssessment.decision, 'skip');
  assert.match(replayAssessment.reason, /work_or_replay_trace_not_compilable/);
  const replayCompile = compile(replay, {
    workflowId: 'wf.replay',
    createdAt: T0,
    confirmedProgressFields: ['inventory.count'],
  });
  assert.equal(replayCompile.ok, false);
  if (!replayCompile.ok) {
    assert.equal(replayCompile.code, 'TRACE_INSUFFICIENT');
    assert.equal(replayCompile.detail, 'incomplete');
  }

  const noGoal = traceOf({ traceId: 'no-goal', goalAssertions: [] });
  const noGoalAssessment = await assessCapture([noGoal, noGoal, noGoal], PRICES);
  assert.equal(noGoalAssessment.decision, 'skip');
  assert.match(noGoalAssessment.reason, /goal_not_verified/);
  const noGoalCompile = compile(noGoal, {
    workflowId: 'wf.no-goal',
    createdAt: T0,
    confirmedProgressFields: ['inventory.count'],
  });
  assert.equal(noGoalCompile.ok, false);
  if (!noGoalCompile.ok) {
    assert.equal(noGoalCompile.code, 'TRACE_INSUFFICIENT');
    assert.equal(noGoalCompile.detail, 'goal_not_verified');
  }
});

test('repeatedHoldCompiles: three verified same-environment segments compile a bounded draft with savings', async (t) => {
  const traces = ['hold-1', 'hold-2', 'hold-3'].map((traceId) => traceOf({ traceId }));
  const assessment = await assessCapture(traces, PRICES);
  assert.equal(assessment.decision, 'workflow', assessment.reason);
  assert.equal(assessment.expectedSavings, 3 * (1200 - 300) - 500 - 400);
  assert.ok(assessment.segment !== undefined);
  assert.equal(assessment.segment.runId, 'hold-1');
  assert.equal(assessment.segment.firstSeq, 1);
  assert.equal(assessment.segment.lastSeq, 2);
  assert.match(assessment.segment.targetFingerprint, /^[0-9a-f]{64}$/);
  assert.ok(assessment.segment.entryAssertions.length > 0);
  assert.ok(assessment.segment.goalAssertions.length > 0);
  assert.deepEqual(assessment.segment.progressFields, ['inventory.count']);
  assert.ok(assessment.alternatives.length > 0);
  assert.ok(assessment.evidence !== undefined);
  assert.equal(assessment.evidence.repetitions, 3);
  assert.equal(assessment.evidence.traceHashes.length, 3);
  assert.equal(
    assessment.evidence.traceHashes.every((item) => /^[0-9a-f]{64}$/.test(item.sha256)),
    true,
  );
  assert.deepEqual(assessment.evidence.range, { runId: 'hold-1', firstSeq: 1, lastSeq: 2 });
  assert.equal(assessment.evidence.environment.gameProfileRef.id, GAME.id);
  assert.match(assessment.evidence.environment.envFingerprint, /^[0-9a-f]{64}$/);

  const candidate = assessment.candidate;
  assert.ok(candidate !== undefined);
  assert.equal(candidate.origin, 'evolution');
  assert.equal(candidate.proposed.progressFields[0], 'inventory.count');
  assert.ok(candidate.evidence.some((ref) => ref.traceId === 'hold-1' && ref.seq === 1));
  assert.ok(candidate.evidence.some((ref) => ref.traceId === 'hold-1' && ref.seq === 2));
  assert.ok(candidate.proposed.steps.length > 0);

  // The proposed workflow replays deterministically with zero model calls.
  const harness = makeHarness({ assertionsPass: () => true });
  const result = await runWorkflowReplay(
    {
      ports: harness.ports,
      device: harness.device,
      observer: makeObserver() as unknown as Parameters<typeof runWorkflowReplay>[0]['observer'],
    },
    {
      workflow: candidate.proposed,
      workflowRef: {
        id: candidate.proposed.id,
        version: candidate.proposed.version,
        contentHash: 'a'.repeat(64),
      },
      sessionId: 'session-value',
      windowBindingId: 'binding-1',
      gameProfileRef: GAME,
    },
    { signal: new AbortController().signal },
  );
  assert.equal(result.run.terminal, 'Done');
  assert.equal(result.run.modelCalls, 0);
  assert.equal(harness.recorded.modelCalls.length, 0);
  assert.equal(harness.device.clicks.length, 1);
  assert.equal(result.gate.kind, 'done');

  // Evidence artifacts: decision / replay / savings.
  const root = await freshRoot(t);
  await writeFile(join(root, 'decision.json'), JSON.stringify(assessment, null, 2));
  await writeFile(
    join(root, 'replay.json'),
    JSON.stringify(
      {
        terminal: result.run.terminal,
        modelCalls: result.run.modelCalls,
        actions: result.replay.actions,
        executedStepIds: result.replay.executedStepIds,
        gate: result.gate,
      },
      null,
      2,
    ),
  );
  await writeFile(
    join(root, 'savings.json'),
    JSON.stringify(
      {
        expectedSavings: assessment.expectedSavings,
        repetitions: assessment.evidence.repetitions,
        prices: PRICES,
        formula:
          'N*(baselineTokensPerRun-assistedTokensPerRun)-generationTokens-verificationTokens',
      },
      null,
      2,
    ),
  );
  const decisionSaved = JSON.parse(await readFile(join(root, 'decision.json'), 'utf8'));
  const replaySaved = JSON.parse(await readFile(join(root, 'replay.json'), 'utf8'));
  const savingsSaved = JSON.parse(await readFile(join(root, 'savings.json'), 'utf8'));
  assert.equal(decisionSaved.decision, 'workflow');
  assert.equal(replaySaved.modelCalls, 0);
  assert.equal(savingsSaved.expectedSavings, assessment.expectedSavings);

  // Without positive expected savings the deterministic gate recommends Skill + ReAct.
  const uneconomical = await assessCapture(traces, {
    baselineTokensPerRun: 1200,
    assistedTokensPerRun: 1100,
    generationTokens: 500,
    verificationTokens: 400,
  });
  assert.equal(uneconomical.decision, 'skill');
  assert.equal(uneconomical.expectedSavings, -600);
  assert.equal(uneconomical.candidate, undefined);
  assert.match(uneconomical.reason, /workflow_not_cost_effective/);
});

test('cross-window, unknown-effect and postcondition-missing captures are rejected by the gate and compiler', async () => {
  const crossWindow = ['w-1', 'w-2', 'w-3'].map((traceId) =>
    traceOf({ traceId, windowClass: `DemoWindow-${traceId}` }),
  );
  const cross = await assessCapture(crossWindow, PRICES);
  assert.equal(cross.decision, 'skip');
  assert.match(cross.reason, /cross_window_or_environment_mismatch/);

  const unknownEffect = ['u-1', 'u-2', 'u-3'].map((traceId) =>
    traceOf({ traceId, steps: [tapStep(1, { sideEffect: 'dangerous' })] }),
  );
  const unknown = await assessCapture(unknownEffect, PRICES);
  assert.equal(unknown.decision, 'skip');
  assert.match(unknown.reason, /unsafe_or_unknown_effect/);

  const missingPost = ['p-1', 'p-2', 'p-3'].map((traceId) =>
    traceOf({ traceId, steps: [keyStep(1, { until: false })] }),
  );
  const missing = await assessCapture(missingPost, PRICES);
  assert.equal(missing.decision, 'skip');
  assert.match(missing.reason, /postcondition_missing/);

  const directMissing = compile(
    traceOf({ traceId: 'direct-missing', steps: [keyStep(1, { until: false })] }),
    {
      workflowId: 'wf.missing',
      createdAt: T0,
      confirmedProgressFields: ['inventory.count'],
    },
  );
  assert.equal(directMissing.ok, false);
  if (!directMissing.ok) {
    assert.equal(directMissing.code, 'CANDIDATE_INVALID');
    assert.equal(directMissing.detail, 'postcondition_missing');
  }

  const crossCompile = compile(
    traceOf({ traceId: 'direct-cross', steps: [keyStep(1, { kind: 'acquireWindow' })] }),
    { workflowId: 'wf.cross', createdAt: T0, confirmedProgressFields: ['inventory.count'] },
  );
  assert.equal(crossCompile.ok, false);
  if (!crossCompile.ok) {
    assert.equal(crossCompile.code, 'TRACE_INSUFFICIENT');
    assert.equal(crossCompile.detail, 'ambiguous_segment');
  }

  const hostCompile = compile(
    traceOf({ traceId: 'direct-host', steps: [keyStep(1, { kind: 'shell' })] }),
    { workflowId: 'wf.host', createdAt: T0, confirmedProgressFields: ['inventory.count'] },
  );
  assert.equal(hostCompile.ok, false);
  if (!hostCompile.ok) {
    assert.equal(hostCompile.code, 'TRACE_INSUFFICIENT');
    assert.equal(hostCompile.detail, 'state_not_repeatable');
  }
});
