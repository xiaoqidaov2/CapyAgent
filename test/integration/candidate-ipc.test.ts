import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { CandidateReviewService, reviewCandidate } from '../../src/app/candidate-review.js';
import type { ValidationSummary } from '../../src/contracts/candidate.js';
import type { SkillManifest } from '../../src/contracts/skill.js';
import { skillManifestSchema } from '../../src/contracts/skill.js';
import { traceSchema } from '../../src/contracts/trace.js';
import { type CompileOptions, compile } from '../../src/core/compiler/compile.js';
import { AssetStore } from '../../src/core/store/asset-store.js';
import { skillCandidateOf, workflowCandidateOf } from '../../src/core/store/candidate-store.js';

/**
 * T23 unified candidate review/publish transaction tests (RF5, issue #48):
 * both candidate kinds share one lifecycle; publish is human-approved and
 * exact-hash; cancel/publish races leave no slot, duplicate terminal event or
 * extra CURRENT pointer switch.
 */

const TRACE = path.resolve('test/fixtures/golden/v1/trace.json');
const T0 = '2026-12-09T08:00:00.000Z';

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-review-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function compiled(overrides: Partial<CompileOptions> = {}, createdAt = T0) {
  const trace = traceSchema.parse(JSON.parse(await readFile(TRACE, 'utf8')));
  const result = compile(trace, {
    workflowId: 'wf.review',
    workflowName: 'Review fixture',
    version: '1.0.0',
    createdAt,
    confirmedProgressFields: ['quest.stage', 'screen'],
    ...overrides,
  });
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}/${result.detail}`);
  if (!result.ok) throw new Error('unreachable');
  return result.candidate;
}

function passedValidation(runs = 3): ValidationSummary {
  return {
    runs,
    passRate: 1,
    performedAt: T0,
    status: 'passed',
    attempts: Array.from({ length: runs }, (_, index) => ({
      attempt: index + 1,
      runId: `val-${String(index + 1)}`,
      startedAt: T0,
      finishedAt: T0,
      outcome: 'passed' as const,
      terminal: 'Done' as const,
      modelCalls: 0,
      steps: 1,
    })),
  };
}

function failedValidation(): ValidationSummary {
  return {
    runs: 1,
    passRate: 0,
    performedAt: T0,
    status: 'failed',
    attempts: [
      {
        attempt: 1,
        runId: 'val-fail',
        startedAt: T0,
        finishedAt: T0,
        outcome: 'failed',
        terminal: 'Failed',
        modelCalls: 0,
        steps: 1,
      },
    ],
  };
}

async function savedWorkflow(
  root: string,
  version = '1.0.0',
): Promise<{
  store: AssetStore;
  candidateId: string;
  rev: number;
  hash: string;
}> {
  const store = new AssetStore(root, { clock: { now: () => Date.parse(T0) } });
  const candidate = await compiled({ version }, T0);
  await store.saveCandidate(candidate);
  const record = await store.candidates.get(candidate.candidateId);
  return {
    store,
    candidateId: record.candidateId,
    rev: Number(record.rev ?? 1),
    hash: record.contentHash ?? '',
  };
}

async function prepareApproved(root: string, version = '1.0.0') {
  const saved = await savedWorkflow(root, version);
  const service = new CandidateReviewService({ store: saved.store });
  for (const event of [
    { action: 'submit' as const, actor: 'reviewer:ui' },
    { action: 'validate' as const, actor: 'system:validation', validation: passedValidation() },
    { action: 'approve' as const, actor: 'user:42' },
  ]) {
    const receipt = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, event);
    assert.equal(receipt.status, 'accepted', JSON.stringify(receipt));
  }
  return saved;
}

test('both candidate kinds share the review lifecycle and human exact-hash approval', async (t) => {
  const root = await tempRoot(t);
  const saved = await savedWorkflow(root, '1.0.0');
  const service = new CandidateReviewService({ store: saved.store });

  // Direct publish of an unreviewed draft cannot become CURRENT.
  const direct = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'publish',
    actor: 'user:42',
    authorized: true,
  });
  assert.equal(direct.status, 'rejected');
  assert.equal((await saved.store.candidates.get(saved.candidateId)).status, 'draft');

  const submitted = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'submit',
    actor: 'reviewer:ui',
  });
  assert.equal(submitted.status, 'accepted');
  assert.equal((await saved.store.candidates.get(saved.candidateId)).status, 'reviewing');

  const validated = await reviewCandidate(
    saved.candidateId,
    saved.rev,
    saved.hash,
    {
      action: 'validate',
      actor: 'system:validation',
      validation: passedValidation(),
    },
    { store: saved.store },
  );
  assert.equal(validated.status, 'accepted');
  assert.equal((await saved.store.candidates.get(saved.candidateId)).status, 'verified');

  // Validation passing is not consent; system actors cannot approve.
  const systemApproval = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'approve',
    actor: 'system:model',
  });
  assert.equal(systemApproval.status, 'rejected');
  assert.equal((await saved.store.candidates.get(saved.candidateId)).status, 'verified');

  // Stale rev/hash cannot approve or publish.
  const staleHash = await service.reviewCandidate(saved.candidateId, saved.rev, 'f'.repeat(64), {
    action: 'approve',
    actor: 'user:42',
  });
  assert.equal(staleHash.status, 'stale');

  const approved = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'approve',
    actor: 'user:42',
  });
  assert.equal(approved.status, 'accepted');
  assert.equal((await saved.store.candidates.get(saved.candidateId)).status, 'approved');

  const publisher = new CandidateReviewService({ store: saved.store });
  const published = await publisher.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'publish',
    actor: 'user:42',
    authorized: true,
  });
  assert.equal(published.status, 'accepted', JSON.stringify(published));
  const current = await saved.store.get('wf.review');
  assert.equal(current.version, '1.0.0');
  const record = await saved.store.candidates.get(saved.candidateId);
  assert.equal(record.status, 'published');
  assert.equal(record.publishAudit?.version, '1.0.0');

  // Repeating the exact publish joins the committed receipt, not a second job.
  const repeat = await publisher.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'publish',
    actor: 'user:42',
    authorized: true,
  });
  assert.equal(repeat.status, 'accepted');
  assert.deepEqual(publisher.metrics, { activeJobs: 0, terminalEvents: 1, pointerSwitches: 1 });
});

test('validation failure returns to an editable state and rejects cannot publish', async (t) => {
  const root = await tempRoot(t);
  const saved = await savedWorkflow(root, '1.0.0');
  const service = new CandidateReviewService({ store: saved.store });

  await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'submit',
    actor: 'reviewer:ui',
  });
  const failed = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'validate',
    actor: 'system:validation',
    validation: failedValidation(),
  });
  assert.equal(failed.status, 'accepted');
  const afterFailure = await saved.store.candidates.get(saved.candidateId);
  assert.equal(afterFailure.status, 'reviewing');
  assert.equal(afterFailure.validation?.status, 'failed');

  const rejected = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'reject',
    actor: 'reviewer:ui',
    reason: 'wrong anchor',
  });
  assert.equal(rejected.status, 'accepted');
  assert.equal((await saved.store.candidates.get(saved.candidateId)).status, 'rejected');
  const publishRejected = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'publish',
    actor: 'user:42',
    authorized: true,
  });
  assert.equal(publishRejected.status, 'rejected');
});

test('publish cancel four timings never leak slots, duplicate terminal events or switch twice', async (t) => {
  // 1) cancel before the publish request is registered leaves a marker.
  {
    const root = await tempRoot(t);
    const saved = await prepareApproved(root, '1.0.0');
    const service = new CandidateReviewService({ store: saved.store });
    await service.cancel(saved.candidateId);
    const receipt = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
      action: 'publish',
      actor: 'user:42',
      authorized: true,
    });
    assert.equal(receipt.status, 'rejected');
    assert.deepEqual(service.metrics, { activeJobs: 0, terminalEvents: 1, pointerSwitches: 0 });
    assert.equal((await saved.store.candidates.get(saved.candidateId)).status, 'approved');
    await assert.rejects(saved.store.get('wf.review'));
  }

  // 2) cancel arrives after registration but before the job starts.
  {
    const root = await tempRoot(t);
    const saved = await prepareApproved(root, '1.0.0');
    const service = new CandidateReviewService({ store: saved.store });
    const pending = service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
      action: 'publish',
      actor: 'user:42',
      authorized: true,
    });
    const cancel = await service.cancel(saved.candidateId);
    assert.equal(cancel.status, 'rejected');
    const receipt = await pending;
    assert.equal(receipt.status, 'rejected');
    assert.deepEqual(service.metrics, { activeJobs: 0, terminalEvents: 1, pointerSwitches: 0 });
  }

  // 3) cancel during validation stops before writing the immutable asset/pointer.
  {
    const root = await tempRoot(t);
    const saved = await prepareApproved(root, '1.0.0');
    const validationStarted = Promise.withResolvers<void>();
    const validationGate = Promise.withResolvers<ValidationSummary>();
    const service = new CandidateReviewService({
      store: saved.store,
      runValidation: async () => {
        validationStarted.resolve();
        return validationGate.promise;
      },
    });
    const pending = service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
      action: 'publish',
      actor: 'user:42',
      authorized: true,
    });
    await validationStarted.promise;
    const cancel = await service.cancel(saved.candidateId);
    assert.equal(cancel.status, 'rejected');
    validationGate.resolve(passedValidation());
    const receipt = await pending;
    assert.equal(receipt.status, 'rejected');
    assert.deepEqual(service.metrics, { activeJobs: 0, terminalEvents: 1, pointerSwitches: 0 });
    await assert.rejects(saved.store.get('wf.review'));
  }

  // 4) cancel at window close after pointer commit returns committed, not cancelled.
  {
    const root = await tempRoot(t);
    const saved = await prepareApproved(root, '1.0.0');
    const service = new CandidateReviewService({ store: saved.store });
    const published = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
      action: 'publish',
      actor: 'user:42',
      authorized: true,
    });
    assert.equal(published.status, 'accepted');
    const lateCancel = await service.cancel(saved.candidateId);
    assert.equal(lateCancel.status, 'accepted');
    assert.equal(
      lateCancel.status === 'accepted' ? lateCancel.value.candidate.status : '',
      'published',
    );
    assert.deepEqual(service.metrics, { activeJobs: 0, terminalEvents: 1, pointerSwitches: 1 });
    assert.equal((await saved.store.get('wf.review')).version, '1.0.0');
  }
});

test('rollback disables the new version and atomically restores the previous CURRENT', async (t) => {
  const root = await tempRoot(t);
  const first = await prepareApproved(root, '1.0.0');
  const service = new CandidateReviewService({ store: first.store });
  const p1 = await service.reviewCandidate(first.candidateId, first.rev, first.hash, {
    action: 'publish',
    actor: 'user:42',
    authorized: true,
  });
  assert.equal(p1.status, 'accepted');

  const secondSaved = await savedWorkflow(root, '1.0.1');
  const preparer = new CandidateReviewService({ store: secondSaved.store });
  for (const event of [
    { action: 'submit' as const, actor: 'reviewer:ui' },
    { action: 'validate' as const, actor: 'system:validation', validation: passedValidation() },
    { action: 'approve' as const, actor: 'user:42' },
    { action: 'publish' as const, actor: 'user:42', authorized: true },
  ]) {
    const receipt = await preparer.reviewCandidate(
      secondSaved.candidateId,
      secondSaved.rev,
      secondSaved.hash,
      event,
    );
    assert.equal(receipt.status, 'accepted', JSON.stringify(receipt));
  }
  assert.equal((await secondSaved.store.get('wf.review')).version, '1.0.1');

  const rolled = await preparer.reviewCandidate(
    secondSaved.candidateId,
    secondSaved.rev,
    secondSaved.hash,
    { action: 'rollback', actor: 'user:42' },
  );
  assert.equal(rolled.status, 'accepted');
  assert.equal((await secondSaved.store.get('wf.review')).version, '1.0.0');
  assert.equal(
    (await secondSaved.store.candidates.get(secondSaved.candidateId)).status,
    'rolledBack',
  );
  const versions = await secondSaved.store.versions('wf.review');
  assert.equal(versions.find((version) => version.version === '1.0.1')?.status, 'stale');
});

test('skill candidates use the same review/publish path and never workflowCandidateOf', async (t) => {
  const root = await tempRoot(t);
  const store = new AssetStore(root, { clock: { now: () => Date.parse(T0) } });
  const manifest: SkillManifest = skillManifestSchema.parse({
    schemaVersion: 1,
    id: 'skill-review',
    name: 'Review Skill',
    description: 'Advisory steps for review',
    applicableGames: ['game.capyagent.golden-syn'],
    taskGoalTypes: ['open_inventory'],
    tags: ['inventory'],
    keywords: ['open', 'inventory'],
    version: '1.0.0',
    author: 'evolution',
    permissions: 'readOnlyText',
  });
  const record = await store.candidates.saveSkill({
    skillId: manifest.id,
    baseVersion: '1.0.0',
    changeKind: 'create',
    manifest,
    body: '# Review Skill\n\n## Steps\n\nOpen the inventory.',
    sourceRunIds: ['run-skill-1'],
    evidenceRefs: [{ traceId: 'run-skill-1', seq: 1 }],
  });
  assert.equal(record.kind, 'skill');
  assert.throws(() => workflowCandidateOf(record as never), /skill/);
  assert.equal(skillCandidateOf(record as never).candidateType, 'skill');

  const service = new CandidateReviewService({ store });
  const rev = Number(record.rev);
  const submit = await service.reviewCandidate(record.candidateId, rev, record.contentHash, {
    action: 'submit',
    actor: 'reviewer:ui',
  });
  assert.equal(submit.status, 'accepted');
  const validated = await service.reviewCandidate(record.candidateId, rev, record.contentHash, {
    action: 'validate',
    actor: 'system:validation',
    validation: passedValidation(),
  });
  assert.equal(validated.status, 'accepted');
  const approved = await service.reviewCandidate(record.candidateId, rev, record.contentHash, {
    action: 'approve',
    actor: 'user:42',
  });
  assert.equal(approved.status, 'accepted');
  const published = await service.reviewCandidate(record.candidateId, rev, record.contentHash, {
    action: 'publish',
    actor: 'user:42',
    authorized: true,
  });
  assert.equal(published.status, 'accepted', JSON.stringify(published));
  const asset = await store.get('skill-review');
  assert.equal(asset.kind, 'skill');
  assert.equal(asset.version, '1.0.0');
});

test('disabling a published candidate hides its asset version from CURRENT', async (t) => {
  const root = await tempRoot(t);
  const saved = await savedWorkflow(root, '1.0.0');
  const service = new CandidateReviewService({ store: saved.store });
  for (const event of [
    { action: 'submit' as const, actor: 'reviewer:ui' },
    { action: 'validate' as const, actor: 'system:validation', validation: passedValidation() },
    { action: 'approve' as const, actor: 'user:42' },
    { action: 'publish' as const, actor: 'user:42', authorized: true },
  ]) {
    const receipt = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, event);
    assert.equal(receipt.status, 'accepted', JSON.stringify(receipt));
  }
  const disabled = await service.reviewCandidate(saved.candidateId, saved.rev, saved.hash, {
    action: 'disable',
    actor: 'user:42',
    reason: 'regression observed',
  });
  assert.equal(disabled.status, 'accepted');
  assert.equal((await saved.store.candidates.get(saved.candidateId)).status, 'disabled');
  const versions = await saved.store.versions('wf.review');
  assert.equal(versions.find((version) => version.version === '1.0.0')?.status, 'stale');
});
