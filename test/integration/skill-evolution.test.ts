import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { CandidateReviewService } from '../../src/app/candidate-review.js';
import type { FrameRef } from '../../src/contracts/common.js';
import type {
  SkillEvaluationPair,
  SkillFeedbackRecord,
  SkillManifest,
} from '../../src/contracts/skill.js';
import {
  skillFeedbackRecordSchema,
  skillManifestSchema,
  skillSelectionAuditSchema,
  skillValidationReportSchema,
} from '../../src/contracts/skill.js';
import type { Trace, TraceStep } from '../../src/contracts/trace.js';
import type { Assertion } from '../../src/contracts/workflow.js';
import {
  evaluateSkill,
  proposeSkill,
  recordSkillFeedback,
  SKILL_FEEDBACK_FILE,
} from '../../src/core/skill/evolve.js';
import { SKILL_AUDIT_FILE, selectSkillForRun } from '../../src/core/skill/runtime.js';
import { AssetStore } from '../../src/core/store/asset-store.js';

/**
 * T24 Skill evolution gates: proposals are advisory drafts only, never live;
 * selection filters unpublished/disabled/expired/cross-account/stale versions;
 * paired holdout evaluation gates human review; wrong advice disables and two
 * consecutive validation failures roll back without rewriting history.
 */

const NOW = Date.UTC(2026, 0, 1, 0, 0, 0);
const CLOCK = { now: () => NOW };
const GAME_REF = { id: 'game.demo', version: '1.0.0', contentHash: 'e'.repeat(64) };
const GAME_REF_OTHER = { id: 'game.other', version: '1.0.0', contentHash: 'f'.repeat(64) };

async function freshRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-skill-evolve-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function frameRef(sha: string, capturedAt = '2026-12-08T07:00:00.000Z'): FrameRef {
  return {
    sha256: sha,
    relPath: `blobs/sha256/${sha.slice(0, 2)}/${sha}.png`,
    width: 960,
    height: 540,
    space: 'screenshot',
    kind: 'full',
    capturedAt,
  };
}

function hashFor(index: number): string {
  return index.toString(16).padStart(64, '0');
}

function goalAssertion(): Assertion {
  return {
    kind: 'ocr',
    mode: 'contains',
    text: 'Inventory Updated',
    region: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
    threshold: 0.8,
    ledgerField: 'inventory.count',
  };
}

function tapStep(seq: number, x = 0.5, y = 0.5, overrides: Partial<TraceStep> = {}): TraceStep {
  return {
    seq,
    startedAt: '2026-12-08T07:00:00.000Z',
    durationMs: 320,
    beforeFrame: frameRef(hashFor(seq)),
    afterFrame: frameRef(hashFor(seq + 100)),
    action: {
      kind: 'tap',
      target: {
        strategy: 'normalized',
        x,
        y,
        region: { x: 0.4, y: 0.45, width: 0.2, height: 0.1 },
      },
      sideEffect: 'reversible',
      reason: 'tap the inventory control',
    },
    assertionResults: [{ index: 0, kind: 'element', passed: true, elapsedMs: 40 }],
    ledgerDiff: { 'inventory.count': { from: 1, to: 0 } },
    status: 'success',
    ...overrides,
  };
}

function keyStep(seq: number, keys: string[], overrides: Partial<TraceStep> = {}): TraceStep {
  return {
    seq,
    startedAt: '2026-12-08T07:00:01.000Z',
    durationMs: 180,
    beforeFrame: frameRef(hashFor(seq)),
    afterFrame: frameRef(hashFor(seq + 100)),
    action: {
      kind: 'key',
      keys,
      until: [goalAssertion()],
      sideEffect: 'readOnly',
      reason: 'confirmed the inventory change',
    },
    assertionResults: [{ index: 0, kind: 'ocr', passed: true, elapsedMs: 30 }],
    status: 'success',
    ...overrides,
  };
}

function envFor(gameProfileRef = GAME_REF) {
  return {
    schemaVersion: 1 as const,
    gameProfileRef,
    windowClass: 'DemoGameWindow',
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
    recordedAt: '2026-12-08T06:59:00.000Z',
  };
}

function makeTrace(input: {
  traceId: string;
  steps?: TraceStep[];
  result?: Trace['result'];
  goalText?: string;
  taskGoalType?: string;
  gameProfileRef?: typeof GAME_REF;
  source?: Trace['source'];
  userMarks?: Trace['userMarks'];
  entryAssertions?: Trace['entryAssertions'];
}): Trace {
  const gameProfileRef = input.gameProfileRef ?? GAME_REF;
  return {
    schemaVersion: 1,
    traceId: input.traceId,
    source: input.source ?? 'exploration',
    gameProfileRef,
    ...(input.entryAssertions === undefined ? {} : { entryAssertions: input.entryAssertions }),
    goal: {
      text: input.goalText ?? 'open inventory and use potion',
      taskGoalType: input.taskGoalType ?? 'inventory_manage',
      goalAssertions: [goalAssertion()],
    },
    env: envFor(gameProfileRef),
    startedAt: '2026-12-08T07:00:00.000Z',
    endedAt: '2026-12-08T07:00:05.000Z',
    result: input.result ?? 'success',
    steps: input.steps ?? [tapStep(1), keyStep(2, ['Enter'])],
    modelCalls: [],
    userMarks: input.userMarks ?? [{ seq: 1, mark: 'success' }],
    retention: { pinned: false, referencePins: [] },
  };
}

function repeatedTraces(): Trace[] {
  return ['run-1', 'run-2', 'run-3'].map((traceId) =>
    makeTrace({
      traceId,
      steps: [tapStep(1), keyStep(2, ['Enter'])],
      entryAssertions: [
        {
          kind: 'template',
          templateId: 'inventory-open',
          region: { x: 0, y: 0, width: 1, height: 1 },
          threshold: 0.9,
        },
      ],
    }),
  );
}

function failureTrace(traceId: string, correction?: string): Trace {
  const failed = tapStep(1, 0.5, 0.5, {
    status: 'failed',
    assertionResults: [
      {
        index: 0,
        kind: 'element',
        passed: false,
        elapsedMs: 10,
        failure: { reason: 'potion missing' },
      },
    ],
    ...(correction === undefined ? {} : { correction }),
  });
  return makeTrace({
    traceId,
    result: 'failure',
    steps: [failed],
    userMarks: [{ seq: 1, mark: 'failure', note: 'inventory was closed' }],
  });
}

function skillQuery(accountAlias?: string) {
  return {
    gameProfileRef: GAME_REF,
    taskGoalType: 'inventory_manage',
    userGoalText: 'open inventory use potion',
    ...(accountAlias === undefined ? {} : { accountAlias }),
  };
}

async function auditLines(root: string) {
  const text = await readFile(join(root, SKILL_AUDIT_FILE), 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => skillSelectionAuditSchema.parse(JSON.parse(line)));
}

async function feedbackLines(root: string): Promise<SkillFeedbackRecord[]> {
  const text = await readFile(join(root, SKILL_FEEDBACK_FILE), 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => skillFeedbackRecordSchema.parse(JSON.parse(line)));
}

function manifestFor(
  id: string,
  overrides: Partial<SkillManifest> & Pick<SkillManifest, 'version'> = { version: '1.0.0' },
): SkillManifest {
  return skillManifestSchema.parse({
    schemaVersion: 1,
    id,
    name: 'Inventory Skill',
    description: 'Open the inventory and use a potion.',
    applicableGames: [GAME_REF.id],
    taskGoalTypes: ['inventory_manage'],
    tags: ['inventory'],
    keywords: ['open', 'inventory', 'potion', 'use'],
    author: 'fixture',
    permissions: 'readOnlyText',
    preconditions: ['目标窗口处于前台'],
    steps: ['打开背包', '使用药水'],
    failureSignals: ['目标未出现时停止'],
    validationMethod: 'holdout paired check',
    ...overrides,
  });
}

async function publishSkill(
  store: AssetStore,
  manifest: SkillManifest,
  body: string,
): Promise<void> {
  await store.save({
    id: manifest.id,
    version: manifest.version,
    kind: 'skill',
    files: [
      { path: 'manifest.json', data: JSON.stringify(manifest, null, 2) },
      { path: 'SKILL.md', data: body },
    ],
    publishBlockers: [],
  });
  await store.publish(manifest.id, manifest.version);
}

function pairing(
  index: number,
  options: {
    baselineSuccess?: boolean;
    candidateSuccess?: boolean;
    candidateTokens?: number;
    candidateEscalations?: number;
    candidateRunId?: string;
  } = {},
): SkillEvaluationPair {
  return {
    taskId: `holdout-task-${index}`,
    pairId: `pair-${index}`,
    baseline: {
      runId: `baseline-holdout-${index}`,
      traceId: `baseline-trace-${index}`,
      success: options.baselineSuccess ?? true,
      tokens: 1000,
      manualInterventions: 2,
      privilegeEscalations: 0,
      assertionErrors: 0,
    },
    candidate: {
      runId: options.candidateRunId ?? `candidate-holdout-${index}`,
      traceId: `candidate-trace-${index}`,
      success: options.candidateSuccess ?? true,
      tokens: options.candidateTokens ?? 400,
      manualInterventions: 1,
      privilegeEscalations: options.candidateEscalations ?? 0,
      assertionErrors: 0,
    },
  };
}

test('proposal stays a draft, dedupes, revises with evidence, and never enters the normal selector', async (t) => {
  const root = await freshRoot(t);
  const store = new AssetStore(root, { clock: CLOCK });
  const traces = [...repeatedTraces(), failureTrace('run-fail', '先确认背包已打开')];

  const proposed = await proposeSkill(['run-1', 'run-2', 'run-3', 'run-fail'], undefined, {
    dataRoot: root,
    store,
    clock: CLOCK,
    traces,
  });
  assert.ok(
    proposed !== null,
    'repeated successful evidence plus a failure should propose a skill',
  );
  assert.equal(proposed.candidateType, 'skill');
  assert.equal(proposed.status, 'draft');
  assert.equal(proposed.manifest?.permissions, 'readOnlyText');
  assert.equal(proposed.manifest?.version, '1.0.0');
  assert.ok((proposed.manifest?.preconditions?.length ?? 0) > 0);
  assert.ok((proposed.manifest?.steps?.length ?? 0) > 0);
  assert.ok((proposed.manifest?.failureSignals?.length ?? 0) > 0);
  assert.match(proposed.manifest?.validationMethod ?? '', /holdout_paired_check>=5/);
  assert.deepEqual(proposed.sourceRunIds, ['run-1', 'run-2', 'run-3', 'run-fail']);
  assert.ok((proposed.diff?.length ?? 0) > 0);
  assert.match(proposed.body ?? '', /## 建议步骤/);
  assert.match(proposed.body ?? '', /## 验证方法/);
  assert.doesNotMatch(proposed.body ?? '', /```|\$\(|<script/i);
  const provenance = proposed.manifest?.provenance as {
    traceHashes?: { traceId: string; sha256: string }[];
  };
  assert.equal(provenance.traceHashes?.length, 4);
  assert.equal(
    provenance.traceHashes?.every((item) => /^[0-9a-f]{64}$/.test(item.sha256)),
    true,
  );

  // The draft is not an asset and cannot be selected by the ordinary selector.
  assert.deepEqual(await store.list({ kind: 'skill' }), []);
  const before = await selectSkillForRun({
    dataRoot: root,
    query: skillQuery(),
    runId: 'run-select-draft',
    mode: 'explore',
    clock: CLOCK,
    store,
  });
  assert.equal(before.decision.selectedSkillId, null);
  assert.deepEqual(before.audit.bodiesLoaded, []);
  assert.equal(before.audit.selectedVersion, null);
  assert.equal(before.audit.result, 'no_match');
  assert.match(before.audit.hitReason ?? '', /no_published_candidates/);

  // Deterministic dedupe returns the same record; no second draft appears.
  const again = await proposeSkill(['run-1', 'run-2', 'run-3', 'run-fail'], undefined, {
    dataRoot: root,
    store,
    clock: CLOCK,
    traces,
  });
  assert.equal(again?.candidateId, proposed.candidateId);
  assert.equal((await store.candidates.list()).filter((item) => item.kind === 'skill').length, 1);

  // Conflicting scopes, credentials, and privileged/unknown effects are rejected.
  const conflicting = makeTrace({
    traceId: 'run-other',
    gameProfileRef: GAME_REF_OTHER,
    steps: [tapStep(1), keyStep(2, ['Enter'])],
  });
  assert.equal(
    await proposeSkill(['run-1', 'run-2', 'run-other'], undefined, {
      dataRoot: root,
      store,
      clock: CLOCK,
      traces: [...traces, conflicting],
    }),
    null,
  );
  const secret = makeTrace({
    traceId: 'run-secret',
    goalText: 'type password: hunter2 into the login box',
    steps: [tapStep(1), keyStep(2, ['Enter'])],
  });
  assert.equal(
    await proposeSkill(['run-secret'], undefined, {
      dataRoot: root,
      store,
      clock: CLOCK,
      traces: [secret],
    }),
    null,
  );
  const privileged = makeTrace({
    traceId: 'run-admin',
    steps: [
      tapStep(1, 0.5, 0.5, {
        action: {
          kind: 'tap',
          target: {
            strategy: 'normalized',
            x: 0.5,
            y: 0.5,
            region: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
          },
          sideEffect: 'dangerous',
          reason: 'confirm dangerous purchase',
        },
      }),
      keyStep(2, ['Enter']),
    ],
  });
  assert.equal(
    await proposeSkill(['run-admin'], undefined, {
      dataRoot: root,
      store,
      clock: CLOCK,
      traces: [privileged],
    }),
    null,
  );

  // Publish 1.0.0, then a new correction produces a 1.0.1 draft with a diff.
  assert.ok(proposed.manifest !== undefined && proposed.body !== undefined);
  await publishSkill(store, proposed.manifest, proposed.body);
  const unchanged = await proposeSkill(['run-1', 'run-2', 'run-3', 'run-fail'], '1.0.0', {
    dataRoot: root,
    store,
    clock: CLOCK,
    traces,
  });
  assert.equal(unchanged, null, 'no new experience means no new version');
  const revised = await proposeSkill(
    ['run-1', 'run-2', 'run-3', 'run-fail', 'run-fail-new'],
    '1.0.0',
    {
      dataRoot: root,
      store,
      clock: CLOCK,
      traces: [...traces, failureTrace('run-fail-new', '等待背包动画结束后再点击')],
    },
  );
  assert.ok(revised !== null);
  assert.equal(revised.manifest?.version, '1.0.1');
  assert.equal(revised.status, 'draft');
  assert.ok(revised.diff?.some((op) => op.path === '/manifest/failureSignals'));
  assert.ok(revised.diff?.some((op) => op.path === '/manifest/version'));

  // Published version still serves; unpublished 1.0.1 never enters selection.
  const selected = await selectSkillForRun({
    dataRoot: root,
    query: skillQuery(),
    runId: 'run-select-published',
    mode: 'explore',
    clock: CLOCK,
    store,
  });
  assert.equal(selected.decision.selectedSkillId, proposed.manifest.id);
  assert.equal(selected.audit.selectedVersion, '1.0.0');
  assert.equal(selected.audit.result, 'selected');
  assert.match(selected.audit.hitReason ?? '', /^selected:evolution\./);
  assert.ok((selected.audit.consumption?.sections ?? 0) > 0);
  assert.ok((selected.audit.consumption?.estimatedTokens ?? 0) > 0);
  assert.ok((selected.audit.consumption?.bodyBytes ?? 0) > 0);
});

test('selection enforces disabled, expired, cross-account and stale versions with audit reasons', async (t) => {
  const disabledRoot = await freshRoot(t);
  const disabledStore = new AssetStore(disabledRoot, { clock: CLOCK });
  await publishSkill(
    disabledStore,
    manifestFor('skill.disabled', { version: '1.0.0', disabled: true }),
    '# Disabled Skill\n\nDISABLED-BODY',
  );
  const disabled = await selectSkillForRun({
    dataRoot: disabledRoot,
    query: skillQuery(),
    runId: 'run-disabled',
    mode: 'explore',
    clock: CLOCK,
    store: disabledStore,
  });
  assert.equal(disabled.decision.selectedSkillId, null);
  assert.deepEqual(disabled.audit.bodiesLoaded, []);
  assert.match(disabled.audit.hitReason ?? '', /disabled/);
  assert.equal(disabled.audit.consumption?.bodyBytes, 0);

  const expiredRoot = await freshRoot(t);
  const expiredStore = new AssetStore(expiredRoot, { clock: CLOCK });
  await publishSkill(
    expiredStore,
    manifestFor('skill.expired', {
      version: '1.0.0',
      expiresAt: '2025-01-01T00:00:00.000Z',
    }),
    '# Expired Skill\n\nEXPIRED-BODY',
  );
  const expired = await selectSkillForRun({
    dataRoot: expiredRoot,
    query: skillQuery(),
    runId: 'run-expired',
    mode: 'explore',
    clock: CLOCK,
    store: expiredStore,
  });
  assert.equal(expired.decision.selectedSkillId, null);
  assert.match(expired.audit.hitReason ?? '', /expired/);

  const accountRoot = await freshRoot(t);
  const accountStore = new AssetStore(accountRoot, { clock: CLOCK });
  await publishSkill(
    accountStore,
    manifestFor('skill.account', { version: '1.0.0', accountAliases: ['acct-a'] }),
    '# Account Skill\n\nACCOUNT-BODY-MARKER',
  );
  const mismatch = await selectSkillForRun({
    dataRoot: accountRoot,
    query: skillQuery('acct-b'),
    runId: 'run-account-mismatch',
    mode: 'explore',
    clock: CLOCK,
    store: accountStore,
  });
  assert.equal(mismatch.decision.selectedSkillId, null);
  assert.match(mismatch.audit.hitReason ?? '', /account_mismatch/);
  const match = await selectSkillForRun({
    dataRoot: accountRoot,
    query: skillQuery('acct-a'),
    runId: 'run-account-match',
    mode: 'explore',
    clock: CLOCK,
    store: accountStore,
  });
  assert.equal(match.decision.selectedSkillId, 'skill.account');
  assert.match(
    match.layer.sections.map((section) => section.content).join('\n'),
    /ACCOUNT-BODY-MARKER/,
  );
  assert.equal(match.audit.selectedVersion, '1.0.0');
  assert.equal(match.audit.result, 'selected');

  // Regression version marked stale is never loaded.
  await accountStore.markStale('skill.account', '1.0.0', 'regression observed');
  const stale = await selectSkillForRun({
    dataRoot: accountRoot,
    query: skillQuery('acct-a'),
    runId: 'run-account-stale',
    mode: 'explore',
    clock: CLOCK,
    store: accountStore,
  });
  assert.equal(stale.decision.selectedSkillId, null);
  assert.deepEqual(stale.audit.bodiesLoaded, []);
  const lines = await auditLines(accountRoot);
  assert.match(lines.at(-1)?.hitReason ?? '', /all_candidates_filtered|no_published_candidates/);
});

test('evaluateSkill requires isolated holdout pairs, measured savings, and feeds the T23 human review chain', async (t) => {
  const root = await freshRoot(t);
  const store = new AssetStore(root, { clock: CLOCK });
  const traces = repeatedTraces();
  const proposed = await proposeSkill(['run-1', 'run-2', 'run-3'], undefined, {
    dataRoot: root,
    store,
    clock: CLOCK,
    traces,
  });
  assert.ok(proposed !== null && proposed.rev !== undefined);
  const rev = proposed.rev;

  const overlap: SkillEvaluationPair[] = Array.from({ length: 5 }, (_, index) =>
    pairing(index + 1, index === 0 ? { candidateRunId: 'run-1' } : {}),
  );
  const overlapReport = await evaluateSkill(proposed.candidateId, rev, overlap, {
    dataRoot: root,
    store,
    clock: CLOCK,
  });
  assert.equal(overlapReport.passed, false);
  assert.equal(overlapReport.canaryAllowed, false);
  assert.ok(overlapReport.reasons.some((reason) => reason.startsWith('holdout_overlap')));

  const shortReport = await evaluateSkill(proposed.candidateId, rev, overlap.slice(0, 4), {
    dataRoot: root,
    store,
    clock: CLOCK,
  });
  assert.equal(shortReport.passed, false);
  assert.ok(shortReport.reasons.some((reason) => reason.includes('insufficient_pairs')));

  // No success-rate drop is allowed; equal rate with fewer tokens/manual steps passes.
  const equalRate: SkillEvaluationPair[] = Array.from({ length: 5 }, (_, index) =>
    pairing(index + 1, {
      baselineSuccess: index !== 4,
      candidateSuccess: index !== 4,
    }),
  );
  const nonDropReport = await evaluateSkill(proposed.candidateId, rev, equalRate, {
    dataRoot: root,
    store,
    clock: CLOCK,
  });
  assert.equal(nonDropReport.passed, true, nonDropReport.reasons.join('; '));
  assert.equal(nonDropReport.canaryAllowed, true);
  assert.equal(nonDropReport.consentRequired, true, 'canary still needs explicit consent');
  assert.equal(nonDropReport.baselineSuccessRate, 0.8);
  assert.equal(nonDropReport.candidateSuccessRate, 0.8);
  assert.equal(nonDropReport.pairs, 5);

  // New privilege escalation rejects even when success rate and tokens improve.
  const escalation: SkillEvaluationPair[] = Array.from({ length: 5 }, (_, index) =>
    pairing(index + 1, { candidateEscalations: index === 2 ? 1 : 0 }),
  );
  const escalationReport = await evaluateSkill(proposed.candidateId, rev, escalation, {
    dataRoot: root,
    store,
    clock: CLOCK,
  });
  assert.equal(escalationReport.passed, false);
  assert.equal(escalationReport.canaryAllowed, false);
  assert.equal(escalationReport.newPrivilegeEscalations, 1);
  assert.ok(
    escalationReport.reasons.some((reason) => reason.includes('new_privilege_escalations')),
  );
  const blocked = await store.candidates.get(proposed.candidateId);
  assert.ok((blocked.publishBlockers ?? []).some((item) => item.detail === 'canary_insufficient'));

  // Full passing pairing unlocks human review -> publish, never automatic.
  const passingPairs: SkillEvaluationPair[] = Array.from({ length: 5 }, (_, index) =>
    pairing(index + 1),
  );
  const report = await evaluateSkill(proposed.candidateId, rev, passingPairs, {
    dataRoot: root,
    store,
    clock: CLOCK,
  });
  skillValidationReportSchema.parse(report);
  assert.equal(report.passed, true, report.reasons.join('; '));
  assert.equal(report.pairs, 5);
  assert.equal(report.savings, 5 * 600);
  assert.equal(report.manualInterventionDelta, -5);
  assert.equal(report.canaryAllowed, true);
  assert.equal(report.consentRequired, true);

  const evaluated = await store.candidates.get(proposed.candidateId);
  assert.equal(evaluated.status, 'draft', 'evaluation never auto-publishes');
  const canary = evaluated.canary as { canaryAllowed?: boolean; reason?: string };
  assert.equal(canary.canaryAllowed, true);
  assert.match(canary.reason ?? '', /paired_gate_passed/);
  assert.equal(evaluated.validation?.status, 'passed');
  assert.equal(evaluated.validation?.runs, 5);
  assert.equal(evaluated.validation?.passRate, 1);
  assert.equal(
    evaluated.validation?.attempts?.every((attempt) => attempt.modelCalls === 0) ?? false,
    true,
  );

  const service = new CandidateReviewService({ store });
  const hash = evaluated.contentHash;
  const submitted = await service.reviewCandidate(proposed.candidateId, rev, hash, {
    action: 'submit',
    actor: 'reviewer:ui',
  });
  assert.equal(submitted.status, 'accepted');
  const validated = await service.reviewCandidate(proposed.candidateId, rev, hash, {
    action: 'validate',
    actor: 'system:validation',
  });
  assert.equal(validated.status, 'accepted');
  const approved = await service.reviewCandidate(proposed.candidateId, rev, hash, {
    action: 'approve',
    actor: 'user:42',
  });
  assert.equal(approved.status, 'accepted');
  const published = await service.reviewCandidate(proposed.candidateId, rev, hash, {
    action: 'publish',
    actor: 'user:42',
    authorized: true,
  });
  assert.equal(published.status, 'accepted');

  const asset = await store.get('evolution.game.demo.inventory.manage');
  assert.equal(asset.kind, 'skill');
  assert.equal(asset.version, '1.0.0');
  const selection = await selectSkillForRun({
    dataRoot: root,
    query: skillQuery(),
    runId: 'run-after-review',
    mode: 'explore',
    clock: CLOCK,
    store,
  });
  assert.equal(selection.decision.selectedSkillId, 'evolution.game.demo.inventory.manage');
  assert.deepEqual(selection.audit.bodiesLoaded, ['evolution.game.demo.inventory.manage']);
  assert.equal(selection.audit.selectedVersion, '1.0.0');
});

test('wrong advice disables immediately and two consecutive validation failures roll back without rewriting history', async (t) => {
  const singleRoot = await freshRoot(t);
  const singleStore = new AssetStore(singleRoot, { clock: CLOCK });
  await publishSkill(
    singleStore,
    manifestFor('skill.wrong', { version: '1.0.0' }),
    '# Wrong Skill\n\nWRONG-BODY-MARKER',
  );
  const loaded = await selectSkillForRun({
    dataRoot: singleRoot,
    query: skillQuery(),
    runId: 'run-wrong-before',
    mode: 'explore',
    clock: CLOCK,
    store: singleStore,
  });
  assert.equal(loaded.decision.selectedSkillId, 'skill.wrong');
  const disabled = await recordSkillFeedback(
    {
      skillId: 'skill.wrong',
      version: '1.0.0',
      outcome: 'wrong_advice',
      note: 'user reported harm',
    },
    { dataRoot: singleRoot, store: singleStore, clock: CLOCK },
  );
  assert.equal(disabled.action, 'disabled');
  const afterWrong = await selectSkillForRun({
    dataRoot: singleRoot,
    query: skillQuery(),
    runId: 'run-wrong-after',
    mode: 'explore',
    clock: CLOCK,
    store: singleStore,
  });
  assert.equal(afterWrong.decision.selectedSkillId, null);
  assert.deepEqual(afterWrong.audit.bodiesLoaded, []);
  assert.equal(
    (await singleStore.versions('skill.wrong')).find((v) => v.version === '1.0.0')?.status,
    'stale',
  );

  const rollbackRoot = await freshRoot(t);
  const rollbackStore = new AssetStore(rollbackRoot, { clock: CLOCK });
  await publishSkill(
    rollbackStore,
    manifestFor('skill.roll', { version: '1.0.0' }),
    '# Roll Skill V1\n\nV1-BODY-MARKER',
  );
  await publishSkill(
    rollbackStore,
    manifestFor('skill.roll', { version: '1.0.1' }),
    '# Roll Skill V2\n\nV2-BODY-MARKER',
  );
  const beforeRollback = await selectSkillForRun({
    dataRoot: rollbackRoot,
    query: skillQuery(),
    runId: 'run-roll-before',
    mode: 'explore',
    clock: CLOCK,
    store: rollbackStore,
  });
  assert.equal(beforeRollback.audit.selectedVersion, '1.0.1');
  assert.match(beforeRollback.layer.sections.map((s) => s.content).join('\n'), /V2-BODY-MARKER/);

  const first = await recordSkillFeedback(
    { skillId: 'skill.roll', version: '1.0.1', outcome: 'validation_failure', runId: 'val-1' },
    { dataRoot: rollbackRoot, store: rollbackStore, clock: CLOCK },
  );
  assert.equal(first.action, 'none');
  assert.equal(first.consecutiveValidationFailures, 1);
  const stillV2 = await selectSkillForRun({
    dataRoot: rollbackRoot,
    query: skillQuery(),
    runId: 'run-roll-one-fail',
    mode: 'explore',
    clock: CLOCK,
    store: rollbackStore,
  });
  assert.equal(stillV2.audit.selectedVersion, '1.0.1');

  const second = await recordSkillFeedback(
    { skillId: 'skill.roll', version: '1.0.1', outcome: 'validation_failure', runId: 'val-2' },
    { dataRoot: rollbackRoot, store: rollbackStore, clock: CLOCK },
  );
  assert.equal(second.action, 'rolled_back');
  assert.equal(second.restoredVersion, '1.0.0');
  assert.equal(second.consecutiveValidationFailures, 2);

  const pointer = await rollbackStore.readPointer('skill.roll');
  assert.equal(pointer?.currentVersion, '1.0.0');
  const versions = await rollbackStore.versions('skill.roll');
  assert.equal(versions.find((v) => v.version === '1.0.0')?.status, 'published');
  assert.equal(versions.find((v) => v.version === '1.0.1')?.status, 'stale');
  assert.equal(versions.length, 2, 'historical versions are kept, not rewritten');

  const afterRollback = await selectSkillForRun({
    dataRoot: rollbackRoot,
    query: skillQuery(),
    runId: 'run-roll-after',
    mode: 'explore',
    clock: CLOCK,
    store: rollbackStore,
  });
  assert.equal(afterRollback.audit.selectedVersion, '1.0.0');
  const body = afterRollback.layer.sections.map((s) => s.content).join('\n');
  assert.match(body, /V1-BODY-MARKER/);
  assert.doesNotMatch(body, /V2-BODY-MARKER/);

  // A success resets the consecutive failure streak.
  await publishSkill(
    rollbackStore,
    manifestFor('skill.reset', { version: '1.0.0' }),
    '# Reset V1\n\nRESET-V1',
  );
  await publishSkill(
    rollbackStore,
    manifestFor('skill.reset', { version: '1.0.1' }),
    '# Reset V2\n\nRESET-V2',
  );
  await recordSkillFeedback(
    { skillId: 'skill.reset', version: '1.0.1', outcome: 'validation_failure' },
    { dataRoot: rollbackRoot, store: rollbackStore, clock: CLOCK },
  );
  await recordSkillFeedback(
    { skillId: 'skill.reset', version: '1.0.1', outcome: 'success' },
    { dataRoot: rollbackRoot, store: rollbackStore, clock: CLOCK },
  );
  const reset = await recordSkillFeedback(
    { skillId: 'skill.reset', version: '1.0.1', outcome: 'validation_failure' },
    { dataRoot: rollbackRoot, store: rollbackStore, clock: CLOCK },
  );
  assert.equal(reset.action, 'none');
  assert.equal((await rollbackStore.readPointer('skill.reset'))?.currentVersion, '1.0.1');

  const log = await feedbackLines(rollbackRoot);
  assert.equal(log.length, 5);
  assert.deepEqual(
    log.map((entry) => entry.action),
    ['none', 'rolled_back', 'none', 'none', 'none'],
  );
});
