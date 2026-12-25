import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listStoredSessions, restoreSession } from '../../src/app/restore-session.js';
import type { RunCheckpoint } from '../../src/contracts/run.js';
import { AttemptLedger, projectBudgetSnapshot } from '../../src/core/loop/attempt-ledger.js';
import { sha256, stableStringify } from '../../src/core/loop/integrity.js';
import {
  finishWorkRound,
  type WorkSession,
  WorkSessionStore,
} from '../../src/core/session/work-session.js';
import {
  FileActionJournal,
  FileCheckpointStore,
  readTraceTail,
  repairTraceTail,
} from '../../src/core/trace/checkpoint.js';
import { FileTraceSink } from '../../src/core/trace/trace-sink.js';
import {
  ManualClock,
  makeBudget,
  makeCheckpoint,
  makePendingEffect,
  makeStep,
} from '../trace/fixtures.js';

const NOW = '2026-12-23T10:00:00.000Z';

async function tempRoot(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-gui-resume-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function writeGuiSession(
  dataRoot: string,
  sessionId: string,
  runId: string,
  overrides: {
    terminal?: 'Done' | 'Failed' | 'Aborted' | 'BudgetExhausted';
    withConclusion?: boolean;
  } = {},
): Promise<void> {
  const items: unknown[] = [
    { kind: 'user_goal', itemId: 'msg-1', text: 'resume this task', mode: 'explore', at: NOW },
    { kind: 'card', itemId: `card-${runId}`, cardRef: { cardType: 'run', id: runId } },
  ];
  if (overrides.withConclusion === true && overrides.terminal !== undefined) {
    items.push({
      kind: 'agent_conclusion',
      itemId: `concl-${runId}`,
      runId,
      terminal: overrides.terminal,
      summary: 'finished',
      at: NOW,
    });
  }
  const body = {
    schemaVersion: 1,
    updatedAt: NOW,
    sessions: [
      {
        sessionId,
        title: 'resume session',
        mode: 'explore',
        createdAt: NOW,
        updatedAt: NOW,
        items,
        runs: [
          {
            runId,
            mode: 'explore',
            startedAt: NOW,
            ...(overrides.terminal === undefined ? {} : { terminal: overrides.terminal }),
          },
        ],
        runExtras: {
          [runId]: {
            sessionId,
            mode: 'explore',
            startedAt: NOW,
            goalText: 'resume this task',
            ...(overrides.terminal === undefined
              ? {}
              : {
                  terminated: {
                    terminal: overrides.terminal,
                    endedAt: NOW,
                    budget: makeBudget({ stepsUsed: 4 }),
                  },
                }),
          },
        },
      },
    ],
  };
  const file = path.join(dataRoot, 'gui', 'sessions.json');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
}

async function seedTrace(dataRoot: string, runId: string, steps = 2): Promise<string> {
  const tracePath = path.join(dataRoot, 'traces', runId, 'trace.jsonl');
  const sink = await FileTraceSink.open(tracePath);
  for (let index = 1; index <= steps; index += 1) {
    await sink.appendStep(makeStep(index));
  }
  return tracePath;
}

async function seedCheckpoint(
  dataRoot: string,
  runId: string,
  tracePath: string,
  overrides: Partial<RunCheckpoint> = {},
): Promise<RunCheckpoint> {
  const tail = await readTraceTail(tracePath);
  const partial = makeCheckpoint({
    runId,
    mode: 'explore',
    traceSeq: tail.seq,
    budget: makeBudget({ stepsUsed: tail.seq, tokensUsed: 60 }),
    ...overrides,
  });
  const checkpoint = makeCheckpoint({
    ...partial,
    continuity: {
      traceSeq: tail.seq,
      traceBytes: tail.bytes,
      traceSha256: tail.sha256,
      configRev: 3,
      assetVersions: { 'workflow:wf-1': '1.0.0' },
      confirmedLedgerHash: partial.ledgerHash,
    },
    ...(overrides.continuity === undefined ? {} : { continuity: overrides.continuity }),
  });
  await new FileCheckpointStore(dataRoot).write(checkpoint);
  return checkpoint;
}

async function seedLedger(dataRoot: string, runId: string): Promise<RunCheckpoint['budget']> {
  const clock = new ManualClock(1_000);
  const ledger = await AttemptLedger.open({
    runDir: path.join(dataRoot, 'runs', runId),
    clock,
    runId,
  });
  await ledger.recordStep(2);
  return projectBudgetSnapshot(await ledger.snapshot());
}

test('GUI 重启后可恢复未终止运行且预算与账本一致，旧句柄/租约/批准全部丢弃', async (t) => {
  const dataRoot = await tempRoot(t);
  const runId = 'run-gui-ready';
  const tracePath = await seedTrace(dataRoot, runId, 2);
  await writeGuiSession(dataRoot, 'ses-gui-ready', runId);
  const checkpoint = await seedCheckpoint(dataRoot, runId, tracePath);
  const ledgerSpend = await seedLedger(dataRoot, runId);
  const journal = new FileActionJournal(dataRoot);
  await journal.recordIntent({
    runId,
    stepId: 'step-002',
    actionId: 'act-2',
    actionDigest: 'digest-2',
    intent: 'tap confirm',
    sideEffect: 'reversible',
    recordedAt: NOW,
  });
  await journal.recordDispatch(runId, 'act-2', 'sent', { recordedAt: NOW });
  await journal.recordVerification(runId, 'act-2', {
    passed: true,
    assertions: [],
    frameSha256: 'a'.repeat(64),
    recordedAt: NOW,
  });
  // A torn final append must be repaired without losing committed steps.
  await appendFile(tracePath, '{"schemaVersion":2,"type":"step","seq":3', 'utf8');

  const previous = process.env.CAPYAGENT_DATA_ROOT;
  process.env.CAPYAGENT_DATA_ROOT = dataRoot;
  try {
    const view = await restoreSession('ses-gui-ready', runId);
    assert.equal(view.status, 'ready');
    assert.equal(view.available, true);
    assert.equal(view.readOnly, false);
    assert.equal(view.source, 'gui');
    assert.equal(view.resumedFrom, 2);
    assert.equal(view.traceSeq, 2);
    assert.equal(view.tailRepaired, true);
    assert.equal(view.requiresProbe, true);
    assert.deepEqual(view.discarded, { leases: true, handles: true, approvals: true });
    assert.equal(view.pendingSideEffects.length, 0);
    assert.equal(view.pendingActions.length, 0);
    assert.deepEqual(view.restoredSpend, view.ledgerSpend);
    assert.equal(view.restoredSpend?.stepsUsed, ledgerSpend.stepsUsed);
    assert.equal(view.restoredSpend?.tokensUsed, ledgerSpend.tokensUsed);
    assert.deepEqual(view.checkpoint?.seq, checkpoint.seq);
  } finally {
    if (previous === undefined) delete process.env.CAPYAGENT_DATA_ROOT;
    else process.env.CAPYAGENT_DATA_ROOT = previous;
  }
});

test('损坏 checkpoint 只读保全，不覆盖原文件；trace 完整性篡改拒绝恢复', async (t) => {
  const dataRoot = await tempRoot(t);
  const runId = 'run-gui-corrupt';
  await writeGuiSession(dataRoot, 'ses-gui-corrupt', runId);
  const directory = path.join(dataRoot, 'checkpoints', runId);
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, '0.json');
  const corrupt = '{"runId":"run-gui-corrupt","seq":';
  await writeFile(file, corrupt, 'utf8');

  const corruptView = await restoreSession('ses-gui-corrupt', runId, { dataRoot });
  assert.equal(corruptView.status, 'blocked');
  assert.equal(corruptView.available, false);
  assert.equal(corruptView.readOnly, true);
  assert.equal(corruptView.blockedReason, 'checkpoint_invalid');
  assert.equal(corruptView.checkpointPreserved, true);
  assert.equal(
    await readFile(file, 'utf8'),
    corrupt,
    'corrupt checkpoint is preserved byte for byte',
  );

  const tracePath = await seedTrace(dataRoot, runId, 2);
  await seedCheckpoint(dataRoot, runId, tracePath, {
    continuity: {
      traceSeq: 2,
      traceBytes: 1,
      traceSha256: '0'.repeat(64),
      configRev: 1,
      assetVersions: {},
      confirmedLedgerHash: '0'.repeat(64),
    },
  });
  const tampered = await restoreSession('ses-gui-corrupt', runId, { dataRoot });
  assert.equal(tampered.status, 'blocked');
  assert.equal(tampered.readOnly, true);
  assert.ok(
    tampered.blockedReason === 'trace_mismatch' || tampered.blockedReason === 'checkpoint_invalid',
  );
});

async function seedKillFixture(
  root: string,
  sessionId: string,
  runId: string,
): Promise<{
  journal: FileActionJournal;
  ledgerSpend: RunCheckpoint['budget'];
}> {
  const tracePath = await seedTrace(root, runId, 2);
  await writeGuiSession(root, sessionId, runId);
  await seedCheckpoint(root, runId, tracePath);
  return { journal: new FileActionJournal(root), ledgerSpend: await seedLedger(root, runId) };
}

test('三处终止与待确认副作用门都拒绝重复外部效果', async (t) => {
  // 1) intent persisted, killed before dispatch: provably not sent -> safe resume.
  const rootIntent = await tempRoot(t);
  const { journal: journalIntent, ledgerSpend: spendIntent } = await seedKillFixture(
    rootIntent,
    'ses-kill-intent',
    'run-kill-intent',
  );
  await journalIntent.recordIntent({
    runId: 'run-kill-intent',
    stepId: 'step-002',
    actionId: 'act-intent',
    actionDigest: 'digest-intent',
    intent: 'tap before kill',
    sideEffect: 'dangerous',
    recordedAt: NOW,
  });
  const intentView = await restoreSession('ses-kill-intent', 'run-kill-intent', {
    dataRoot: rootIntent,
  });
  assert.equal(intentView.status, 'ready');
  assert.equal(intentView.available, true);
  assert.deepEqual(
    intentView.recoveredNotSent.map((entry) => entry.actionId),
    ['act-intent'],
  );
  assert.equal(intentView.pendingActions.length, 0);
  assert.equal(
    (await journalIntent.read('run-kill-intent')).find((entry) => entry.actionId === 'act-intent')
      ?.status,
    'not_sent',
  );
  assert.equal(intentView.pendingActions.length, 0, 'no duplicate effect after intent-only crash');
  assert.deepEqual(intentView.restoredSpend, intentView.ledgerSpend);
  assert.equal(intentView.restoredSpend?.stepsUsed, spendIntent.stepsUsed);

  // 2) killed after external call before receipt: outcome unknown -> resume blocked.
  const rootDispatch = await tempRoot(t);
  const { journal: journalDispatch } = await seedKillFixture(
    rootDispatch,
    'ses-kill-dispatch',
    'run-kill-dispatch',
  );
  await journalDispatch.recordIntent({
    runId: 'run-kill-dispatch',
    stepId: 'step-002',
    actionId: 'act-dispatching',
    actionDigest: 'digest-dispatching',
    intent: 'tap then kill before receipt',
    sideEffect: 'irreversible',
    recordedAt: NOW,
  });
  await journalDispatch.recordDispatch('run-kill-dispatch', 'act-dispatching', 'dispatching', {
    recordedAt: NOW,
  });
  const unknownView = await restoreSession('ses-kill-dispatch', 'run-kill-dispatch', {
    dataRoot: rootDispatch,
  });
  assert.equal(unknownView.status, 'blocked');
  assert.equal(unknownView.available, false);
  assert.equal(unknownView.readOnly, true);
  assert.equal(unknownView.blockedReason, 'action_outcome_unknown');
  assert.deepEqual(
    unknownView.pendingActions.map((entry) => entry.actionId),
    ['act-dispatching'],
  );
  assert.equal(unknownView.available ? 1 : 0, 0, 'no duplicate effect when outcome is unknown');

  // 3) killed after verification before conclusion: verified evidence survives; resume continues.
  const rootVerified = await tempRoot(t);
  const { journal: journalVerified, ledgerSpend: spendVerified } = await seedKillFixture(
    rootVerified,
    'ses-kill-verified',
    'run-kill-verified',
  );
  await journalVerified.recordIntent({
    runId: 'run-kill-verified',
    stepId: 'step-002',
    actionId: 'act-verified',
    actionDigest: 'digest-verified',
    intent: 'tap then verify before kill',
    sideEffect: 'reversible',
    recordedAt: NOW,
  });
  await journalVerified.recordDispatch('run-kill-verified', 'act-verified', 'sent', {
    recordedAt: NOW,
  });
  await journalVerified.recordVerification('run-kill-verified', 'act-verified', {
    passed: true,
    assertions: [],
    frameSha256: 'b'.repeat(64),
    recordedAt: NOW,
  });
  const verifiedView = await restoreSession('ses-kill-verified', 'run-kill-verified', {
    dataRoot: rootVerified,
  });
  assert.equal(verifiedView.status, 'ready');
  assert.equal(verifiedView.available, true);
  assert.equal(verifiedView.pendingActions.length, 0);
  assert.equal(verifiedView.resumedFrom, 2);
  assert.equal(verifiedView.pendingSideEffects.length, 0);
  assert.equal(verifiedView.pendingActions.length, 0, 'no duplicate effect after verified crash');
  assert.deepEqual(verifiedView.restoredSpend, verifiedView.ledgerSpend);
  assert.equal(verifiedView.restoredSpend?.stepsUsed, spendVerified.stepsUsed);
  const verifiedEntry = (await journalVerified.read('run-kill-verified')).find(
    (entry) => entry.actionId === 'act-verified',
  );
  assert.equal(verifiedEntry?.status, 'sent');
  assert.equal(verifiedEntry?.verification?.passed, true);

  // 4) pending side effect gate still blocks regardless of journal state.
  await new FileCheckpointStore(rootIntent).write(
    makeCheckpoint({
      runId: 'run-kill-intent',
      mode: 'explore',
      traceSeq: 2,
      pendingSideEffects: [makePendingEffect({ stepId: 'step-002' })],
    }),
  );
  const pendingView = await restoreSession('ses-kill-intent', 'run-kill-intent', {
    dataRoot: rootIntent,
  });
  assert.equal(pendingView.status, 'blocked');
  assert.equal(pendingView.readOnly, true);
  assert.equal(pendingView.blockedReason, 'pending_side_effect');
  assert.equal(pendingView.pendingSideEffects[0]?.stepId, 'step-002');
});

test('终态运行只读恢复，不生成第二条终态；Work 结论落盘重试幂等', async (t) => {
  const dataRoot = await tempRoot(t);
  const runId = 'run-gui-terminal';
  await writeGuiSession(dataRoot, 'ses-gui-terminal', runId, {
    terminal: 'Done',
    withConclusion: true,
  });
  const file = path.join(dataRoot, 'gui', 'sessions.json');
  const before = await readFile(file, 'utf8');
  const first = await restoreSession('ses-gui-terminal', runId, { dataRoot });
  const second = await restoreSession('ses-gui-terminal', runId, { dataRoot });
  assert.equal(first.status, 'terminal');
  assert.equal(first.terminal, 'Done');
  assert.equal(first.readOnly, true);
  assert.equal(first.available, false);
  assert.equal(second.terminal, 'Done');
  assert.equal(
    await readFile(file, 'utf8'),
    before,
    'restoring a terminal run does not append a terminal',
  );

  const store = new WorkSessionStore(dataRoot);
  const base: WorkSession = {
    sessionId: 'ses-work-terminal',
    title: 'work',
    createdAt: NOW,
    updatedAt: NOW,
    items: [{ kind: 'user_goal', itemId: 'm1', text: 'do work', at: NOW }],
    runs: [],
    runExtras: {},
  };
  const once = finishWorkRound(base, {
    runId: 'run-work-terminal',
    startedAt: NOW,
    terminal: 'Done',
    summary: 'done',
    tracePath: 'traces/run-work-terminal/trace.jsonl',
    endedAt: NOW,
  });
  await store.save(once);
  // Retry with a different terminal must keep the first terminal and item unique.
  const retried = finishWorkRound(once, {
    runId: 'run-work-terminal',
    startedAt: NOW,
    terminal: 'Failed',
    summary: 'duplicate',
    endedAt: NOW,
  });
  await store.save(retried);
  const reloaded = await store.load('ses-work-terminal');
  assert.ok(reloaded !== undefined);
  assert.equal(
    reloaded.items.filter(
      (item) => item.kind === 'agent_conclusion' && item.runId === 'run-work-terminal',
    ).length,
    1,
  );
  assert.equal(reloaded.runs.filter((run) => run.runId === 'run-work-terminal').length, 1);
  assert.equal(reloaded.runs[0]?.terminal, 'Done');
});

test('Work 会话恢复重做工作区预检，会话列表跨重启可读', async (t) => {
  const dataRoot = await tempRoot(t);
  const workspaceRoot = path.join(dataRoot, 'workspace');
  await mkdir(workspaceRoot, { recursive: true });
  const workspace = { root: workspaceRoot, cwd: workspaceRoot, allowedRoots: [workspaceRoot] };
  const digest = sha256(stableStringify(workspace));
  const runId = 'run-work-restore';
  const tracePath = await seedTrace(dataRoot, runId, 2);
  const tail = await readTraceTail(tracePath);
  const partial = makeCheckpoint({
    runId,
    mode: 'work',
    traceSeq: 2,
    envFingerprint: digest,
    budget: makeBudget({ stepsUsed: 2, tokensUsed: 30 }),
  });
  await new FileCheckpointStore(dataRoot).write(
    makeCheckpoint({
      ...partial,
      continuity: {
        traceSeq: tail.seq,
        traceBytes: tail.bytes,
        traceSha256: tail.sha256,
        configRev: 1,
        assetVersions: {},
        confirmedLedgerHash: partial.ledgerHash,
      },
    }),
  );
  const store = new WorkSessionStore(dataRoot);
  await store.save({
    sessionId: 'ses-work-restore',
    title: 'work restore',
    createdAt: NOW,
    updatedAt: NOW,
    items: [{ kind: 'user_goal', itemId: 'm1', text: 'read files', at: NOW }],
    runs: [{ runId, startedAt: NOW }],
    runExtras: { [runId]: { startedAt: NOW } },
  });
  await writeGuiSession(dataRoot, 'ses-gui-list', 'run-gui-list');

  let probes = 0;
  const view = await restoreSession('ses-work-restore', runId, {
    dataRoot,
    workspace,
    probe: {
      run: async () => {
        probes += 1;
      },
    },
  });
  assert.equal(view.status, 'ready');
  assert.equal(view.source, 'work');
  assert.equal(view.mode, 'work');
  assert.equal(view.resumedFrom, 2);
  assert.equal(probes, 1, 'restore re-runs the workspace precheck instead of reusing cached state');

  const wrong = await restoreSession('ses-work-restore', runId, {
    dataRoot,
    workspace: { ...workspace, cwd: path.join(workspaceRoot, 'other') },
  });
  assert.equal(wrong.status, 'blocked');
  assert.equal(wrong.blockedReason, 'workspace_mismatch');

  const sessions = await listStoredSessions({ dataRoot });
  assert.ok(
    sessions.some(
      (session) => session.sessionId === 'ses-work-restore' && session.source === 'work',
    ),
  );
  assert.ok(
    sessions.some((session) => session.sessionId === 'ses-gui-list' && session.source === 'gui'),
  );
});

test('尾部修复只删除撕裂字节而不改写已提交 Trace', async (t) => {
  const dataRoot = await tempRoot(t);
  const runId = 'run-gui-tail';
  const tracePath = await seedTrace(dataRoot, runId, 2);
  const committed = await readFile(tracePath);
  await appendFile(tracePath, '{"torn":', 'utf8');
  await writeGuiSession(dataRoot, 'ses-gui-tail', runId);
  await seedCheckpoint(dataRoot, runId, tracePath);

  assert.equal(await repairTraceTail(tracePath), true);
  assert.deepEqual(await readFile(tracePath), committed);
});
