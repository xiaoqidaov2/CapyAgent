import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { type ValidationSummary, workflowCandidateSchema } from '../../src/contracts/candidate.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { traceSchema } from '../../src/contracts/trace.js';
import { type CompileOptions, compile } from '../../src/core/compiler/compile.js';
import { AssetStore } from '../../src/core/store/asset-store.js';
import { CandidateStore, workflowCandidateOf } from '../../src/core/store/candidate-store.js';
import { exportPackage, importPackage } from '../../src/core/store/package-io.js';

/**
 * Candidate 审查记录（Issue #31）：candidate.json 原子落盘、edit/reject/approve 审计、
 * 发布门、发布审计徽标与 F-09/F-10 回归。
 */

const TRACE = path.resolve('test/fixtures/golden/v1/trace.json');
const CREATED_AT = '2026-12-09T08:00:00.000Z';
const LATER = '2026-12-09T09:30:00.000Z';

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-cand-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function compiledCandidate(overrides: Partial<CompileOptions> = {}, createdAt = CREATED_AT) {
  const trace = traceSchema.parse(JSON.parse(await readFile(TRACE, 'utf8')));
  const result = compile(trace, {
    workflowId: 'wf.cand',
    workflowName: 'Candidate fixture',
    version: '1.0.0',
    createdAt,
    confirmedProgressFields: ['quest.stage', 'screen'],
    ...overrides,
  });
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}/${result.detail}`);
  if (!result.ok) throw new Error('unreachable');
  return result.candidate;
}

function storeAt(root: string, iso = CREATED_AT): AssetStore {
  const at = Date.parse(iso);
  return new AssetStore(root, { clock: { now: () => at } });
}

/** 模拟验证执行器写出的逐次证据；发布门只认这种记录。 */
function passedValidation(runs = 3): ValidationSummary {
  return {
    runs,
    passRate: 1,
    performedAt: LATER,
    status: 'passed',
    attempts: Array.from({ length: runs }, (_, index) => ({
      attempt: index + 1,
      runId: `val-run-${index + 1}`,
      startedAt: LATER,
      finishedAt: LATER,
      outcome: 'passed',
      terminal: 'Done',
      modelCalls: 0,
      steps: 2,
      tracePath: `traces/val-run-${index + 1}/trace.jsonl`,
    })),
  };
}

test('candidate.json round-trips with its audit trail and list summary', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const candidate = await compiledCandidate();

  const saved = await store.saveCandidate(candidate);
  const record = await store.candidates.get(candidate.candidateId);

  assert.equal(record.candidateId, candidate.candidateId);
  assert.equal(record.kind, 'workflow');
  assert.equal(record.id, candidate.candidateId);
  assert.equal(record.rev, 1);
  assert.match(record.contentHash ?? '', /^[0-9a-f]{64}$/);
  assert.deepEqual(record.sourceRunIds, ['golden-syn-001']);
  assert.ok((record.evidenceRefs?.length ?? 0) > 0);
  assert.equal(record.status, 'draft');
  assert.equal(record.origin, 'compile');
  assert.equal(record.proposed.id, 'wf.cand');
  assert.equal(record.proposed.version, '1.0.0');
  assert.equal(record.assetRef?.contentHash, saved.contentHash);
  assert.equal(record.publishBlockers.length > 0, true, 'a draft is blocked until reviewed');
  assert.ok(record.publishBlockers.some((blocker) => blocker.detail === 'review_required'));
  assert.equal(
    workflowCandidateSchema.safeParse(workflowCandidateOf(record)).success,
    true,
    'the record projects back to a valid contract candidate',
  );

  const audit = await store.candidates.audit(candidate.candidateId);
  assert.deepEqual(
    audit.map((entry) => entry.action),
    ['created'],
  );

  const summaries = await store.candidates.list({ status: 'draft' });
  assert.deepEqual(
    summaries.map((summary) => summary.candidateId),
    [candidate.candidateId],
  );
  assert.equal(summaries[0]?.blockerCount, record.publishBlockers.length);

  const onDisk = JSON.parse(
    await readFile(path.join(root, 'candidates', candidate.candidateId, 'candidate.json'), 'utf8'),
  );
  assert.equal(onDisk.candidateId, candidate.candidateId);
  assert.equal(onDisk.proposed.version, '1.0.0');
});

test('repeated compile is idempotent even when the compile timestamp changes (F-10 stays per payload)', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const first = await compiledCandidate({}, CREATED_AT);
  const second = await compiledCandidate({}, LATER);
  assert.equal(first.candidateId, second.candidateId);

  const savedFirst = await store.saveCandidate(first);
  const savedSecond = await store.saveCandidate(second);
  assert.equal(savedSecond.contentHash, savedFirst.contentHash);

  const record = await store.candidates.get(first.candidateId);
  assert.equal(record.createdAt, CREATED_AT, 'the first record owns createdAt');
  assert.deepEqual(
    (await store.candidates.audit(first.candidateId)).map((entry) => entry.action),
    ['created'],
    'an idempotent re-save must not append another audit entry',
  );
});

test('same version with different content is rejected and the original version stays intact (F-10)', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const first = await compiledCandidate();
  const saved = await store.saveCandidate(first);

  const different = await compiledCandidate({ confirmedProgressFields: ['quest.stage'] });
  await assert.rejects(
    store.saveCandidate(different),
    (error) => error instanceof CapyAgentError && error.code === ERROR.SKILL_VERSION_CONFLICT,
  );

  const current = await store.get('wf.cand', '1.0.0');
  assert.equal(current.contentHash, saved.contentHash);
  const record = await store.candidates.get(first.candidateId);
  assert.equal(record.status, 'draft');
});

test('an edit creates a child candidate with its parent chain and leaves the parent untouched', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const candidate = await compiledCandidate();
  await store.saveCandidate(candidate);

  const child = await store.candidates.edit(candidate.candidateId, {
    edits: [{ op: 'replace', path: '/steps/0/timeoutMs', value: 5000 }],
    actor: 'reviewer:ui',
    at: LATER,
    note: 'raised the click timeout',
  });

  assert.notEqual(child.candidateId, candidate.candidateId);
  assert.equal(child.parentCandidateId, candidate.candidateId);
  assert.equal(child.kind, 'workflow');
  assert.equal(child.rev, 2);
  assert.equal(child.parentVersion, 1);
  assert.equal(child.status, 'draft');
  assert.equal(child.review, undefined);
  assert.equal(child.validation, undefined);
  assert.equal(child.proposed.steps[0]?.timeoutMs, 5000);
  assert.equal(child.baseRef?.contentHash.length, 64);
  assert.equal(child.proposed.version, '1.0.0');
  assert.ok(child.diff.length > 0, 'the child diff describes the edit');

  const parent = await store.candidates.get(candidate.candidateId);
  assert.equal(parent.status, 'draft');
  assert.equal(parent.proposed.steps[0]?.timeoutMs !== 5000, true);

  const parentAudit = await store.candidates.audit(candidate.candidateId);
  const edited = parentAudit.find((entry) => entry.action === 'edited');
  assert.ok(edited !== undefined);
  assert.equal(edited.toCandidateId, child.candidateId);
  assert.equal(edited.fromCandidateId, candidate.candidateId);
  assert.deepEqual(edited.changes, [{ op: 'replace', path: '/steps/0/timeoutMs', value: 5000 }]);
  assert.equal((await store.candidates.audit(child.candidateId))[0]?.action, 'created');
});

test('illegal edits are rejected and never produce a publishable candidate', async (t) => {
  const root = await tempRoot(t);
  const storeCandidate = new CandidateStore(root, { clock: { now: () => Date.parse(CREATED_AT) } });
  const candidate = await compiledCandidate();
  await storeCandidate.save(candidate);

  for (const editPath of ['/steps/0/action/target/x', '/version', '/permissions']) {
    await assert.rejects(
      storeCandidate.edit(candidate.candidateId, {
        edits: [{ op: 'replace', path: editPath, value: 0.5 }],
        actor: 'reviewer:ui',
      }),
      (error) => error instanceof CapyAgentError && error.code === ERROR.CANDIDATE_INVALID,
      `edit path ${editPath} must be rejected`,
    );
  }

  await assert.rejects(
    storeCandidate.edit(candidate.candidateId, {
      edits: [{ op: 'replace', path: '/steps/0/timeoutMs', value: 0 }],
      actor: 'reviewer:ui',
      at: LATER,
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CANDIDATE_INVALID,
    'an invalid edited workflow must be rejected',
  );

  assert.deepEqual(
    (await storeCandidate.list()).map((summary) => summary.candidateId),
    [candidate.candidateId],
    'a rejected edit must not add a candidate',
  );
  const audit = await storeCandidate.audit(candidate.candidateId);
  assert.match(audit.at(-1)?.note ?? '', /rejected edit/);
});

test('rejecting a candidate records the reason and blocks publishing', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const candidate = await compiledCandidate();
  await store.saveCandidate(candidate);

  const rejected = await store.candidates.reject(candidate.candidateId, {
    actor: 'reviewer:ui',
    reviewerId: 'user:42',
    reason: 'the anchor covers the wrong button',
    at: LATER,
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.review?.reason, 'the anchor covers the wrong button');
  assert.ok(rejected.reviewRef !== undefined);
  assert.ok(rejected.publishBlockers.some((blocker) => blocker.detail === 'candidate_rejected'));

  await assert.rejects(
    store.publish('wf.cand', '1.0.0'),
    (error) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.CANDIDATE_INVALID &&
      error.detail === 'candidate_rejected',
  );
  await assert.rejects(
    store.candidates.edit(candidate.candidateId, {
      edits: [{ op: 'replace', path: '/steps/0/timeoutMs', value: 5000 }],
      actor: 'reviewer:ui',
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CANDIDATE_INVALID,
    'a rejected candidate is read-only',
  );
  assert.deepEqual(
    (await store.candidates.audit(candidate.candidateId)).map((entry) => entry.action),
    ['created', 'rejected', 'blocked'],
    'the blocked publish attempt is recorded too',
  );
});

test('approval needs replay validation before the publish gate opens', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const candidate = await compiledCandidate();
  await store.saveCandidate(candidate);

  const approved = await store.candidates.approve(candidate.candidateId, {
    actor: 'reviewer:ui',
    at: LATER,
  });
  assert.equal(approved.status, 'ready_for_review');
  assert.ok(approved.publishBlockers.some((blocker) => blocker.detail === 'validation_missing'));

  await assert.rejects(
    store.publish('wf.cand', '1.0.0'),
    (error) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.CANDIDATE_INVALID &&
      error.detail === 'validation_missing',
  );

  const verified = await store.candidates.recordValidation(
    candidate.candidateId,
    passedValidation(),
    { actor: 'system:validation', at: LATER },
  );
  assert.deepEqual(verified.publishBlockers, []);

  const published = await store.publish('wf.cand', '1.0.0');
  assert.equal(published.version, '1.0.0');
  assert.equal(published.candidateId, candidate.candidateId);
  assert.equal(published.publishAudit?.version, '1.0.0');
  assert.equal(published.publishAudit?.contentHash, published.contentHash);
  assert.equal(published.publishAudit?.validation?.runs, 3);

  const record = await store.candidates.get(candidate.candidateId);
  assert.equal(record.status, 'published');
  assert.equal(record.publishAudit?.auditId, published.publishAudit?.auditId);
  const current = await store.get('wf.cand', '1.0.0');
  assert.deepEqual(current.publishBlockers, []);
  const served = current.files.find((file) => file.path === 'candidate.json');
  assert.ok(served !== undefined, 'the version serves its candidate.json to the review UI');
  const servedCandidate = workflowCandidateSchema.parse(
    JSON.parse(new TextDecoder().decode(served.data)),
  );
  assert.equal(servedCandidate.candidateId, candidate.candidateId);
  assert.equal(servedCandidate.status, 'published');
  assert.deepEqual(
    (await store.candidates.audit(candidate.candidateId)).map((entry) => entry.action),
    ['created', 'approved', 'blocked', 'validated', 'published'],
  );
});

test('a dangerous step needs explicit per-step acknowledgement in review', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const base = await compiledCandidate();
  const dangerous = workflowCandidateSchema.parse({
    ...base,
    proposed: {
      ...base.proposed,
      steps: base.proposed.steps.map((step, index) =>
        index === 0 ? { ...step, sideEffect: 'dangerous', unattendedAllowed: false } : step,
      ),
    },
    diff: [],
  });
  const stepId = dangerous.proposed.steps[0]?.stepId as string;
  await store.saveCandidate(dangerous);

  const unconfirmed = await store.candidates.approve(dangerous.candidateId, {
    actor: 'reviewer:ui',
    at: LATER,
  });
  assert.ok(
    unconfirmed.publishBlockers.some(
      (blocker) =>
        blocker.code === ERROR.AUTHORIZATION_REQUIRED &&
        blocker.detail === 'dangerous_step_unconfirmed',
    ),
  );

  const confirmed = await store.candidates.approve(dangerous.candidateId, {
    actor: 'reviewer:ui',
    at: LATER,
    acknowledgedDangerousStepIds: [stepId],
  });
  // 危险步骤确认后只剩验证阻塞；执行器逐次证据落库后发布门打开。
  assert.deepEqual(confirmed.publishBlockers, [
    {
      code: ERROR.CANDIDATE_INVALID,
      detail: 'validation_missing',
      message: 'candidate has no replay validation; run the validation executor first',
    },
  ]);
  const verified = await store.candidates.recordValidation(
    dangerous.candidateId,
    passedValidation(),
    { actor: 'system:validation', at: LATER },
  );
  assert.deepEqual(verified.publishBlockers, []);
});

test('a workflow that references process-injection APIs is blocked', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const base = await compiledCandidate();
  const unsafe = workflowCandidateSchema.parse({
    ...base,
    proposed: { ...base.proposed, name: 'ReadProcessMemory helper' },
    diff: [],
  });
  await store.saveCandidate(unsafe);
  const approved = await store.candidates.approve(unsafe.candidateId, {
    actor: 'reviewer:ui',
    at: LATER,
  });
  await store.candidates.recordValidation(unsafe.candidateId, passedValidation(), {
    actor: 'system:validation',
    at: LATER,
  });
  assert.ok(
    approved.publishBlockers.some(
      (blocker) =>
        blocker.code === ERROR.CANDIDATE_INVALID && blocker.detail === 'unsafe_capability',
    ),
  );
  await assert.rejects(
    store.publish('wf.cand', '1.0.0'),
    (error) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.CANDIDATE_INVALID &&
      error.detail === 'unsafe_capability',
  );
});

test('a failed record write leaves no half-written candidate.json or temp file', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const candidate = await compiledCandidate();
  const candidatesDir = path.join(root, 'candidates');
  await mkdir(candidatesDir, { recursive: true });
  // 用一个同名文件占住候选目录，强制 mkdir 失败。
  await writeFile(path.join(candidatesDir, candidate.candidateId), 'occupied');

  await assert.rejects(
    store.candidates.save(candidate),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_ATOMIC_WRITE_FAILED,
  );

  const entries = await readdir(candidatesDir);
  assert.equal(
    entries.some((entry) => entry.includes('.tmp-')),
    false,
  );
  assert.deepEqual(await store.candidates.list(), []);
  await assert.rejects(
    store.candidates.get(candidate.candidateId),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_VERSION_NOT_FOUND,
  );
});

test('rollback keeps the published audit badge and package export includes it', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const first = await compiledCandidate();
  await store.saveCandidate(first);
  await store.candidates.approve(first.candidateId, {
    actor: 'reviewer:ui',
    at: LATER,
  });
  await store.candidates.recordValidation(first.candidateId, passedValidation(), {
    actor: 'system:validation',
    at: LATER,
  });
  await store.publish('wf.cand', '1.0.0');

  const next = await compiledCandidate({ version: '1.0.1' }, LATER);
  assert.notEqual(next.candidateId, first.candidateId);
  await store.saveCandidate(next);
  await store.candidates.approve(next.candidateId, {
    actor: 'reviewer:ui',
    at: LATER,
  });
  await store.candidates.recordValidation(next.candidateId, passedValidation(), {
    actor: 'system:validation',
    at: LATER,
  });
  await store.publish('wf.cand', '1.0.1');

  const rolled = await store.rollback('wf.cand', '1.0.0');
  assert.equal(rolled.version, '1.0.0');
  assert.equal(rolled.publishAudit?.version, '1.0.0');

  const badge = await store.readPublishAudit('wf.cand', '1.0.1');
  assert.equal(badge?.version, '1.0.1', 'rollback must not delete the newer audit badge');

  const files = await store.exportFiles('wf.cand', '1.0.0');
  const auditFile = files.find((file) => file.path === 'publish-audit.json');
  assert.ok(auditFile !== undefined, 'the exported package must include the audit badge');
  const exported = exportPackage('wf.cand', '1.0.0', files);
  const imported = importPackage(exported.bytes);
  assert.equal(imported.result.ok, true);
  assert.ok(imported.files.some((file) => file.path === 'publish-audit.json'));
  const parsedAudit = JSON.parse(
    new TextDecoder().decode(
      imported.files.find((file) => file.path === 'publish-audit.json')?.data,
    ),
  );
  assert.equal(parsedAudit.version, '1.0.0');
  assert.equal(parsedAudit.contentHash, rolled.contentHash);
});

test('a migration candidate stays read-only: no approve, no edit, no publish', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const candidate = await compiledCandidate({ origin: 'migration' });
  await store.saveCandidate(candidate);

  await assert.rejects(
    store.candidates.approve(candidate.candidateId, { actor: 'reviewer:ui', at: LATER }),
    (error) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.CANDIDATE_INVALID &&
      error.detail === 'migration_read_only',
  );
  await assert.rejects(
    store.candidates.edit(candidate.candidateId, {
      edits: [{ op: 'replace', path: '/steps/0/timeoutMs', value: 5000 }],
      actor: 'reviewer:ui',
    }),
    (error) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.CANDIDATE_INVALID &&
      error.detail === 'migration_read_only',
  );
  await assert.rejects(
    store.publish('wf.cand', '1.0.0'),
    (error) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.CANDIDATE_INVALID &&
      error.detail === 'migration_read_only',
  );
});

test('a malformed candidate record fails list instead of being treated as missing', async (t) => {
  const root = await tempRoot(t);
  const store = storeAt(root);
  const candidate = await compiledCandidate();
  await store.saveCandidate(candidate);
  await writeFile(
    path.join(root, 'candidates', candidate.candidateId, 'candidate.json'),
    '{ not json',
    'utf8',
  );

  await assert.rejects(
    store.candidates.list(),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_CHECKSUM_MISMATCH,
  );
});
