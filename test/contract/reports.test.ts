import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  acceptanceReportSchema,
  pilotReportSchema,
  reportCaseSchema,
  verdictOf,
} from '../../src/contracts/reports.js';

const sha = 'a'.repeat(64);
const environment = JSON.parse(
  readFileSync(path.resolve('test/fixtures/golden/v1/env.json'), 'utf8'),
);

const acceptanceReport = {
  schemaVersion: 1 as const,
  gate: 'G2' as const,
  commit: 'decaebc',
  lockfileSha256: sha,
  nodeVersion: 'v22.19.0',
  os: 'win32-x64',
  startedAt: '2026-12-10T10:00:00.000Z',
  endedAt: '2026-12-10T10:00:05.000Z',
  cases: [
    { id: 'compile-equivalence', name: 'compile-equivalence', status: 'pass' as const },
    { id: 'expected-hash', name: 'expected-hash', status: 'pass' as const, detail: sha },
  ],
  verdict: 'pass' as const,
};

test('acceptance report accepts the §3.13 shape', () => {
  assert.deepEqual(acceptanceReportSchema.parse(acceptanceReport), acceptanceReport);
  assert.equal(
    acceptanceReportSchema.safeParse({
      ...acceptanceReport,
      cases: [
        {
          id: 'live.trace',
          name: 'live.trace',
          status: 'pass',
          detail: '2 records',
          evidence: 'artifacts/accept/g4/live/trace.jsonl',
        },
      ],
    }).success,
    true,
  );
});

test('acceptance report rejects missing provenance fields', () => {
  for (const field of ['commit', 'lockfileSha256', 'nodeVersion', 'os', 'startedAt', 'endedAt']) {
    const missing = { ...acceptanceReport } as Record<string, unknown>;
    delete missing[field];
    assert.equal(acceptanceReportSchema.safeParse(missing).success, false, field);
  }
  assert.equal(
    acceptanceReportSchema.safeParse({ ...acceptanceReport, schemaVersion: 2 }).success,
    false,
  );
  assert.equal(
    acceptanceReportSchema.safeParse({ ...acceptanceReport, gate: 'G5' }).success,
    false,
  );
  assert.equal(
    acceptanceReportSchema.safeParse({ ...acceptanceReport, lockfileSha256: 'ABC' }).success,
    false,
  );
});

test('acceptance report rejects an unknown case status and extra fields', () => {
  assert.equal(reportCaseSchema.safeParse({ id: 'a', name: 'a', status: 'PASS' }).success, false);
  assert.equal(reportCaseSchema.safeParse({ id: 'a', name: 'a', status: 'ok' }).success, false);
  assert.equal(
    reportCaseSchema.safeParse({ id: 'a', name: 'a', status: 'pass', ok: true }).success,
    false,
  );
  assert.equal(
    acceptanceReportSchema.safeParse({
      ...acceptanceReport,
      cases: [
        { id: 'a', name: 'a', status: 'pass' },
        { id: 'a', name: 'b', status: 'pass' },
      ],
    }).success,
    false,
  );
});

test('acceptance report rejects a verdict that contradicts the cases', () => {
  assert.equal(verdictOf([{ status: 'pass' }, { status: 'pass' }]), 'pass');
  assert.equal(verdictOf([{ status: 'pass' }, { status: 'skip' }]), 'fail');
  assert.equal(verdictOf([{ status: 'fail' }]), 'fail');

  assert.equal(
    acceptanceReportSchema.safeParse({
      ...acceptanceReport,
      cases: [{ id: 'a', name: 'a', status: 'fail' }],
      verdict: 'pass',
    }).success,
    false,
  );
  assert.equal(
    acceptanceReportSchema.safeParse({
      ...acceptanceReport,
      cases: [{ id: 'a', name: 'a', status: 'skip' }],
      verdict: 'pass',
    }).success,
    false,
  );
  assert.equal(
    acceptanceReportSchema.safeParse({ ...acceptanceReport, verdict: 'fail' }).success,
    false,
  );
});

test('acceptance report rejects an endedAt before startedAt', () => {
  assert.equal(
    acceptanceReportSchema.safeParse({
      ...acceptanceReport,
      startedAt: '2026-12-10T10:00:05.000Z',
      endedAt: '2026-12-10T10:00:00.000Z',
    }).success,
    false,
  );
});

const pilotReport = {
  schemaVersion: 1 as const,
  gate: 'G4' as const,
  commit: '302b8cf',
  lockfileSha256: sha,
  nodeVersion: 'v22.19.0',
  os: 'win32-x64',
  startedAt: '2026-12-10T10:00:00.000Z',
  endedAt: '2026-12-10T10:05:00.000Z',
  product: 'dist-gui/win-unpacked',
  installer: 'dist-gui/capyagent-0.1.0-setup.exe',
  artifacts: ['artifacts/accept/g4/live-summary.json'],
  cases: [
    { id: 'package.smoke', name: 'package.smoke', status: 'pass' as const, detail: 'exit 0' },
    { id: 'live.terminal', name: 'live.terminal', status: 'pass' as const, detail: 'Done' },
  ],
  verdict: 'pass' as const,
};

test('pilot report accepts the script output plus optional §8.5 metrics', () => {
  assert.deepEqual(pilotReportSchema.parse(pilotReport), pilotReport);
  assert.equal(
    pilotReportSchema.safeParse({
      ...pilotReport,
      installer: null,
      referenceTask: {
        gameId: 'game.demo',
        gameVersion: '1.0.0',
        taskId: 'open-settings',
        environment,
      },
      rerun: { runs: 20, sessions: 5, passed: 19, modelCalls: 0 },
      generation: { completed: true, elapsedMinutes: 12 },
      repair: { injectedFaults: 10, fixedWithinTwoPatches: 8 },
      crash: { runs: 100, crashes: 0 },
      resources: { idleRssMb: 420 },
      compression: { questions: 40, correct: 39 },
      audit: { unconfirmedPublishes: 0, traceableSkillCandidates: 5, totalSkillCandidates: 5 },
    }).success,
    true,
  );
});

test('pilot report requires G4, cases and a consistent verdict', () => {
  assert.equal(pilotReportSchema.safeParse({ ...pilotReport, gate: 'G2' }).success, false);
  assert.equal(pilotReportSchema.safeParse({ ...pilotReport, cases: [] }).success, false);
  assert.equal(
    pilotReportSchema.safeParse({
      ...pilotReport,
      cases: [{ id: 'live.reference-run', name: 'live.reference-run', status: 'skip' }],
    }).success,
    false,
  );
  assert.equal(
    pilotReportSchema.safeParse({
      ...pilotReport,
      cases: [{ id: 'live.reference-run', name: 'live.reference-run', status: 'skip' }],
      verdict: 'fail',
    }).success,
    true,
  );
});
