import assert from 'node:assert/strict';
import test from 'node:test';
import { runProgressSchema, runReportSchema, runRequestSchema } from '../../src/contracts/run.js';
import { traceSchema } from '../../src/contracts/trace.js';

const HASH = 'a'.repeat(64);
const WORKSPACE = { root: 'C:/work', cwd: 'C:/work', allowedRoots: ['C:/work'] };
const ENV = {
  schemaVersion: 1 as const,
  gameProfileRef: { id: 'game', version: '1.0.0', contentHash: HASH },
  windowClass: 'Game',
  windowMode: 'windowed' as const,
  clientArea: { width: 1280, height: 720 },
  dpi: 96,
  screenshotSpace: { width: 1280, height: 720 },
  captureMode: 'frame_pool' as const,
  displayHandleResolution: 'matched' as const,
  monitorTopologySignature: 'mono',
  contentProtected: false,
  inputMode: 'post_message' as const,
  maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
  piVersion: '1.8.0',
  binding: { package: 'binding', version: '1.0.0' },
  hostIntegrity: 'medium' as const,
  gameIntegrity: 'medium' as const,
  windowsBuild: '26100',
  recordedAt: new Date(0).toISOString(),
};

function workRequest(overrides: Record<string, unknown> = {}): unknown {
  return {
    schemaVersion: 1,
    sessionId: 'session-work',
    mode: 'work',
    goal: { text: 'fix the test' },
    params: {},
    authorizationRefs: [],
    modelProfileId: 'profile',
    ...overrides,
  };
}

test('a work request needs no window fields and rejects them when given', () => {
  assert.equal(runRequestSchema.safeParse(workRequest()).success, true);
  for (const extra of [
    { gameProfileRef: { id: 'g', version: '1', contentHash: HASH } },
    { windowBindingId: 'binding' },
    {
      goalAssertions: [
        {
          kind: 'pixel',
          mode: 'point',
          color: '#000000',
          region: { x: 0, y: 0, width: 1, height: 1 },
          point: { x: 0, y: 0 },
        },
      ],
    },
    { workflowRef: { id: 'w', version: '1', contentHash: HASH } },
  ]) {
    const parsed = runRequestSchema.safeParse(workRequest(extra));
    assert.equal(parsed.success, false, `work accepted ${JSON.stringify(Object.keys(extra))}`);
  }
});

test('a work request requires a model profile and rejects retired limits', () => {
  const { modelProfileId: _ignored, ...withoutModel } = workRequest() as Record<string, unknown>;
  assert.equal(runRequestSchema.safeParse(withoutModel).success, false);
  assert.equal(
    runRequestSchema.safeParse({ ...(workRequest() as object), budget: { maxSteps: 1 } }).success,
    false,
  );
});

test('window requests keep the window fields required', () => {
  const explore = {
    schemaVersion: 1,
    sessionId: 'session',
    mode: 'explore',
    goal: { text: 'open', taskGoalType: 'navigation' },
    params: {},
    authorizationRefs: [],
    modelProfileId: 'profile',
  };
  assert.equal(runRequestSchema.safeParse(explore).success, false);
  assert.equal(
    runRequestSchema.safeParse({
      ...explore,
      gameProfileRef: { id: 'g', version: '1', contentHash: HASH },
      windowBindingId: 'binding',
      goalAssertions: [
        {
          kind: 'pixel',
          mode: 'point',
          color: '#000000',
          region: { x: 0, y: 0, width: 1, height: 1 },
          point: { x: 0, y: 0 },
        },
      ],
    }).success,
    true,
  );
});

function progress(overrides: Record<string, unknown> = {}): unknown {
  return {
    schemaVersion: 2,
    runId: 'run-1',
    sessionId: 'session',
    mode: 'work',
    startedAt: new Date(0).toISOString(),
    state: 'Deciding',
    stepId: 'step-001',
    modelCalls: 1,
    steps: { total: 1, succeeded: 1, failed: 0, interrupted: 0, skipped: 0 },
    budget: { stepsUsed: 1, durationMs: 1, tokensUsed: 1, costUsed: null },
    workspace: WORKSPACE,
    pendingSideEffects: [],
    ...overrides,
  };
}

test('work progress and reports carry the workspace and never window fields', () => {
  assert.equal(runProgressSchema.safeParse(progress()).success, true);
  assert.equal(runProgressSchema.safeParse(progress({ workspace: undefined })).success, false);
  assert.equal(
    runProgressSchema.safeParse(
      progress({ gameProfileRef: { id: 'g', version: '1', contentHash: HASH } }),
    ).success,
    false,
  );
  assert.equal(runProgressSchema.safeParse(progress({ envFingerprint: ENV })).success, false);

  const report: Record<string, unknown> = {
    ...(progress() as Record<string, unknown>),
    terminal: 'Done',
    traceRef: { traceId: 'run-1', path: 'traces/run-1/trace.jsonl' },
  };
  delete report.stepId;
  assert.equal(runReportSchema.safeParse(report).success, true);
  assert.equal(runReportSchema.safeParse({ ...report, schemaVersion: 1 }).success, false);
});

test('window progress keeps schema v1 readable and v2 conditional', () => {
  const v1 = {
    schemaVersion: 1,
    runId: 'run-1',
    sessionId: 'session',
    mode: 'explore',
    gameProfileRef: { id: 'game', version: '1.0.0', contentHash: HASH },
    startedAt: new Date(0).toISOString(),
    state: 'Deciding',
    stepId: 'step-001',
    modelCalls: 1,
    steps: { total: 1, succeeded: 1, failed: 0, interrupted: 0, skipped: 0 },
    budget: { stepsUsed: 1, durationMs: 1, tokensUsed: 1, costUsed: null },
    envFingerprint: ENV,
    pendingSideEffects: [],
  };
  assert.equal(runProgressSchema.safeParse(v1).success, true);
  assert.equal(runProgressSchema.safeParse({ ...v1, workspace: WORKSPACE }).success, false);
});

function workTrace(overrides: Record<string, unknown> = {}): unknown {
  return {
    schemaVersion: 2,
    traceId: 'trace-work',
    source: 'exploration',
    goal: { text: 'fix', taskGoalType: 'work', goalAssertions: [] },
    workspace: WORKSPACE,
    startedAt: new Date(0).toISOString(),
    result: 'success',
    steps: [
      {
        seq: 1,
        startedAt: new Date(0).toISOString(),
        durationMs: 1,
        action: { kind: 'readFile', sideEffect: 'readOnly', reason: 'read' },
        assertionResults: [],
        hostAction: { kind: 'readFile', path: 'package.json', sideEffect: 'readOnly' },
        toolResult: {
          stepId: 'step-001',
          actionKind: 'readFile',
          ok: true,
          summary: 'package.json',
          truncated: false,
        },
        status: 'success',
      },
    ],
    modelCalls: [],
    userMarks: [],
    retention: { pinned: false, referencePins: [] },
    ...overrides,
  };
}

test('work traces have no frames or window identity; a frame is rejected', () => {
  assert.equal(traceSchema.safeParse(workTrace()).success, true);
  const frame = {
    sha256: HASH,
    relPath: 'frames/a.png',
    width: 1,
    height: 1,
    space: 'screenshot',
    kind: 'full',
    capturedAt: new Date(0).toISOString(),
  };
  const step = (workTrace() as { steps: Record<string, unknown>[] }).steps[0] ?? {};
  assert.equal(
    traceSchema.safeParse(workTrace({ steps: [{ ...step, beforeFrame: frame }] })).success,
    false,
  );
  assert.equal(
    traceSchema.safeParse(
      workTrace({ gameProfileRef: { id: 'g', version: '1', contentHash: HASH } }),
    ).success,
    false,
  );
  assert.equal(traceSchema.safeParse(workTrace({ env: ENV })).success, false);
});

test('v1 traces stay readable with window fields, and v2 window traces require them', () => {
  const v1: Record<string, unknown> = {
    ...(workTrace() as Record<string, unknown>),
    schemaVersion: 1,
    gameProfileRef: { id: 'g', version: '1', contentHash: HASH },
    env: ENV,
  };
  delete v1.workspace;
  assert.equal(traceSchema.safeParse(v1).success, true);
  delete v1.env;
  assert.equal(traceSchema.safeParse(v1).success, false);
});
