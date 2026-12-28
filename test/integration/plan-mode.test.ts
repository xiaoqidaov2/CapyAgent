import assert from 'node:assert/strict';
import test from 'node:test';
import { EffectAuthorizationService } from '../../src/app/authorization.js';
import { type Effect, type EffectDecision, effectSchema } from '../../src/contracts/effect.js';
import { ERROR } from '../../src/contracts/errors.js';
import { type Receipt, scopeSchema } from '../../src/contracts/execution.js';
import {
  type Plan,
  type PlanDraftInput,
  type PlanEvent,
  planEventSchema,
  planSchema,
} from '../../src/contracts/plan.js';
import {
  type PlanAuthorizationPort,
  type PlanEventSink,
  PlanModeController,
  planEventJsonl,
} from '../../src/core/loop/plan-mode.js';
import type { Clock } from '../../src/core/loop/ports.js';

/**
 * G4 / T18 acceptance: plan mode is read-only investigation with an explicit
 * revision/hash/bound confirmation; accepting is not a dispatch grant and every
 * producing effect still needs T06 exact-effect authorization.
 */

const NOW = Date.UTC(2026, 0, 1, 0, 0, 0);
const clock: Clock = { now: () => NOW };

const TARGET = {
  bindingId: 'binding-1',
  hwndHex: '0x100',
  pid: 4242,
  processStartedAt: '2026-01-01T00:00:00.000Z',
  windowGeneration: 1,
  appId: 'app-a',
};

const SCOPE = scopeSchema.parse({
  workspaceRoots: ['/workspace'],
  appIds: ['app-a'],
  accountAliases: ['acct-a'],
  effects: [
    'readFile',
    'writeFile',
    'launchApp',
    'tap',
    'writeMemory',
    'spawnWorker',
    'pluginCall',
    'publish',
  ],
  networkOrigins: [],
  rev: 3,
});

function draftInput(overrides: Partial<PlanDraftInput> = {}): PlanDraftInput {
  return {
    id: 'plan-1',
    goal: '修复报告中的错误并验证',
    assumptions: ['目标是当前窗口'],
    steps: [
      {
        id: 'inspect',
        dependsOn: [],
        effects: [{ kind: 'readFile', resource: '/workspace/report.md', sideEffect: 'readOnly' }],
        verify: '读到完整报告',
        rollback: '无需回退',
      },
      {
        id: 'fix',
        dependsOn: ['inspect'],
        effects: [
          { kind: 'writeFile', resource: '/workspace/report.md', sideEffect: 'irreversible' },
        ],
        verify: 'npm test 通过',
        rollback: '恢复原文件',
      },
    ],
    evidence: [
      {
        id: 'ev-1',
        summary: '报告第 3 行有错误',
        refs: [{ stepId: 'inspect', seq: 1 }],
      },
    ],
    ...overrides,
  };
}

type Harness = {
  controller: PlanModeController;
  service: EffectAuthorizationService;
  authorization: PlanAuthorizationPort;
  events: PlanEvent[];
  prompts: string[];
  setDecision(decision: EffectDecision): void;
};

function harness(options: { confirmationTimeoutMs?: number } = {}): Harness {
  const events: PlanEvent[] = [];
  const prompts: string[] = [];
  let decision: EffectDecision = 'approve_once';
  const sink: PlanEventSink = {
    emit(event) {
      events.push(event);
    },
  };
  const service = new EffectAuthorizationService({
    mode: 'ask',
    planMode: true,
    scope: SCOPE,
    clock,
    confirm: async (prompt) => {
      prompts.push(prompt.effectId);
      return decision;
    },
  });
  const authorization: PlanAuthorizationPort = {
    authorize: (effect, signal) => service.authorize(effect, signal),
    consume: (grantId, effect) => service.consume(grantId, effect),
    setPlanMode: (enabled) => service.setPlanMode(enabled),
  };
  const controller = new PlanModeController({
    context: { sessionId: 'session-1', target: TARGET, scope: SCOPE, configRev: 7 },
    clock,
    authorization,
    events: sink,
    idFactory: () => 'plan-1',
    confirmationIdFactory: () => `confirm-${events.length + 1}`,
    ...(options.confirmationTimeoutMs === undefined
      ? {}
      : { confirmationTimeoutMs: options.confirmationTimeoutMs }),
  });
  return {
    controller,
    service,
    authorization,
    events,
    prompts,
    setDecision(next) {
      decision = next;
    },
  };
}

let effectSeq = 0;
function makeEffect(overrides: Partial<Effect> = {}): Effect {
  effectSeq += 1;
  return effectSchema.parse({
    id: `effect-${effectSeq}`,
    runId: 'run-1',
    agentId: 'agent-1',
    stepId: 'step-1',
    kind: 'writeFile',
    resource: '/workspace/report.md',
    normalizedArgsHash: 'a'.repeat(64),
    scopeRev: SCOPE.rev,
    risk: 'irreversible',
    expiresAt: new Date(NOW + 300_000).toISOString(),
    workspace: '/workspace',
    cwdRealPath: '/workspace',
    intent: 'apply the approved step',
    ...overrides,
  });
}

async function toReview(controller: PlanModeController, plan: Plan): Promise<Plan> {
  const receipt = await controller.transition(plan.id, plan.rev, plan.hash, 'review');
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.status === 'accepted' ? receipt.value.status : '', 'reviewing');
  return receipt.status === 'accepted' ? receipt.value : plan;
}

async function toAccepted(controller: PlanModeController, plan: Plan): Promise<Plan> {
  const reviewing = plan.status === 'reviewing' ? plan : await toReview(controller, plan);
  const receipt = await controller.transition(
    reviewing.id,
    reviewing.rev,
    reviewing.hash,
    'accept',
  );
  assert.equal(receipt.status, 'accepted');
  if (receipt.status !== 'accepted') throw new Error('accept failed');
  assert.equal(receipt.value.status, 'accepted');
  return receipt.value;
}

test('approvedPlanIsNotGrant: plan states deny every producing action before T06', async () => {
  const h = harness();
  const plan = h.controller.createDraft(draftInput());
  assert.equal(plan.status, 'draft');
  assert.equal(h.service.policy.isPlanMode, true, 'draft pins T06 read-only');

  const read = makeEffect({ kind: 'readFile', resource: '/workspace/report.md', risk: 'readOnly' });
  const readResult = await h.controller.authorizeDispatch(read, new AbortController().signal);
  assert.equal(readResult.allowed, true, 'read-only investigation is allowed');
  assert.equal(h.prompts.length, 0);

  const producing = [
    makeEffect({ kind: 'writeFile', resource: '/workspace/report.md' }),
    makeEffect({ kind: 'launchApp', resource: 'report-tool', risk: 'reversible' }),
    makeEffect({ kind: 'tap', resource: 'window:0x100', risk: 'dangerous' }),
    makeEffect({ kind: 'writeMemory', resource: 'memory:note', risk: 'reversible' }),
    makeEffect({ kind: 'spawnWorker', resource: 'worker:helper', risk: 'irreversible' }),
    makeEffect({ kind: 'pluginCall', resource: 'plugin:formatter', risk: 'irreversible' }),
    makeEffect({ kind: 'publish', resource: 'release:0.2.0', risk: 'irreversible' }),
  ];
  for (const effect of producing) {
    const result = await h.controller.authorizeDispatch(effect, new AbortController().signal);
    assert.equal(result.allowed, false, `${effect.kind} must not dispatch while drafting`);
    assert.equal(result.reason, 'plan_not_confirmed');
    assert.equal(h.prompts.length, 0, `${effect.kind} must be denied before asking T06`);
  }

  const drafted = h.controller.get('plan-1');
  assert.ok(drafted);
  const reviewing = await toReview(h.controller, drafted);
  for (const effect of producing) {
    const result = await h.controller.authorizeDispatch(effect, new AbortController().signal);
    assert.equal(result.allowed, false, `${effect.kind} must not dispatch while reviewing`);
  }
  assert.equal(h.prompts.length, 0);
  assert.equal(h.service.policy.isPlanMode, true);

  // Old revision/hash confirmation fails.
  const staleAccept = await h.controller.transition(
    'plan-1',
    reviewing.rev - 1,
    reviewing.hash,
    'accept',
  );
  assert.equal(staleAccept.status, 'stale');
  assert.equal(staleAccept.code, ERROR.STORE_CHECKSUM_MISMATCH);

  const accepted = await toAccepted(h.controller, reviewing);
  assert.equal(accepted.status, 'accepted');
  assert.equal(
    h.service.policy.isPlanMode,
    false,
    'accepted plan unlocks T06 prompts, not authority',
  );

  // First write after acceptance still opens a T06 prompt.
  h.setDecision('approve_once');
  const firstWrite = makeEffect({ planApproved: true, authorizationRef: 'old-grant' });
  const firstResult = await h.controller.authorizeDispatch(
    firstWrite,
    new AbortController().signal,
  );
  assert.equal(firstResult.allowed, true);
  assert.equal(h.prompts.length, 1, 'the first write still asks T06 even with planApproved claim');
  assert.equal(
    firstResult.allowed && firstResult.started,
    true,
    'first authorized dispatch starts execution',
  );
  assert.equal(h.controller.get('plan-1')?.status, 'executing');

  // T06 deny still blocks the next write and does not dispatch it.
  h.setDecision('deny');
  const denied = await h.controller.authorizeDispatch(
    makeEffect({ kind: 'writeFile', resource: '/workspace/other.md' }),
    new AbortController().signal,
  );
  assert.equal(denied.allowed, false);
  assert.equal(h.prompts.length, 2);
});

test('revisions, old hashes and scope/config/target drift invalidate confirmation', async () => {
  const h = harness();
  const draft = h.controller.createDraft(draftInput());
  const accepted = await toAccepted(h.controller, draft);
  const oldRev = accepted.rev;
  const oldHash = accepted.hash;
  assert.equal(accepted.confirmation?.rev, oldRev);
  assert.equal(accepted.confirmation?.hash, oldHash);

  // Editing any field generates a new rev and drops the old confirmation.
  const revised = await h.controller.revise('plan-1', oldRev, oldHash, {
    goal: '只修改报告并重新运行测试',
    steps: [
      {
        id: 'fix',
        dependsOn: [],
        effects: [
          { kind: 'writeFile', resource: '/workspace/report.md', sideEffect: 'irreversible' },
        ],
        verify: 'npm test 通过',
        rollback: 'git checkout report.md',
      },
    ],
  });
  assert.equal(revised.status, 'accepted');
  if (revised.status !== 'accepted') throw new Error('revise failed');
  const next = revised.value;
  assert.equal(next.rev, oldRev + 1);
  assert.notEqual(next.hash, oldHash);
  assert.equal(next.status, 'draft');
  assert.equal(next.confirmation, undefined);
  assert.equal(h.service.policy.isPlanMode, true);

  // Confirming against the old revision/hash always fails.
  const stale = await h.controller.transition('plan-1', oldRev, oldHash, 'accept');
  assert.equal(stale.status, 'stale');
  assert.equal(stale.code, ERROR.STORE_CHECKSUM_MISMATCH);

  // Old confirmation-bearing effect cannot dispatch without a fresh exact accept.
  const deniedBeforeReview = await h.controller.authorizeDispatch(
    makeEffect(),
    new AbortController().signal,
  );
  assert.equal(deniedBeforeReview.allowed, false);
  assert.equal(h.prompts.length, 0);

  // Re-review and accept the new revision.
  const acceptedNext = await toAccepted(h.controller, next);
  assert.equal(acceptedNext.rev, next.rev);
  assert.equal(acceptedNext.confirmation?.hash, next.hash);

  // Window/target drift invalidates and occupies a new draft revision.
  h.controller.setTarget({ ...TARGET, bindingId: 'binding-2', pid: 5555 });
  const afterTarget = h.controller.get('plan-1');
  assert.equal(afterTarget?.status, 'draft');
  assert.equal(afterTarget?.confirmation, undefined);
  assert.equal(afterTarget?.rev, next.rev + 1);
  assert.notEqual(afterTarget?.hash, acceptedNext.hash);
  const targetDenied = await h.controller.authorizeDispatch(
    makeEffect(),
    new AbortController().signal,
  );
  assert.equal(targetDenied.allowed, false);

  // Scope drift invalidates again.
  assert.ok(afterTarget);
  const acceptedTarget = await toAccepted(h.controller, afterTarget);
  const newScope = scopeSchema.parse({
    ...SCOPE,
    workspaceRoots: [...SCOPE.workspaceRoots, '/workspace/extra'],
    rev: SCOPE.rev + 1,
  });
  h.service.setScope(newScope);
  h.controller.setScope(newScope);
  const afterScope = h.controller.get('plan-1');
  assert.equal(afterScope?.status, 'draft');
  assert.equal(afterScope?.confirmation, undefined);
  assert.equal(afterScope?.rev, acceptedTarget.rev + 1);
  assert.equal(afterScope?.binding.scope.rev, newScope.rev);
  const scopeDenied = await h.controller.authorizeDispatch(
    makeEffect(),
    new AbortController().signal,
  );
  assert.equal(scopeDenied.allowed, false);

  // Config revision drift invalidates again.
  assert.ok(afterScope);
  const acceptedScope = await toAccepted(h.controller, afterScope);
  h.controller.setConfigRev(8);
  const afterConfig = h.controller.get('plan-1');
  assert.equal(afterConfig?.status, 'draft');
  assert.equal(afterConfig?.confirmation, undefined);
  assert.equal(afterConfig?.rev, acceptedScope.rev + 1);
  assert.equal(afterConfig?.binding.configRev, 8);
  assert.equal(
    (await h.controller.authorizeDispatch(makeEffect(), new AbortController().signal)).allowed,
    false,
  );
  assert.equal(h.prompts.length, 0);

  // Recovery keeps the draft/evidence but never restores confirmation or grant.
  const restoreHarness = harness();
  const restored = restoreHarness.controller.restore(acceptedScope);
  assert.equal(restored.status, 'draft');
  assert.equal(restored.rev, acceptedScope.rev + 1);
  assert.equal(restored.confirmation, undefined);
  assert.deepEqual(restored.steps, acceptedScope.steps);
  assert.deepEqual(restored.evidence, acceptedScope.evidence);
  assert.equal(restoreHarness.service.policy.isPlanMode, true);
  const restoreDenied = await restoreHarness.controller.authorizeDispatch(
    makeEffect(),
    new AbortController().signal,
  );
  assert.equal(restoreDenied.allowed, false);
  assert.equal(restoreHarness.prompts.length, 0);

  // Contract rejects cyclic step graphs.
  assert.throws(() =>
    h.controller.createDraft(
      draftInput({
        id: 'plan-cycle',
        steps: [
          { id: 'a', dependsOn: ['b'], effects: [], verify: 'v', rollback: 'r' },
          { id: 'b', dependsOn: ['a'], effects: [], verify: 'v', rollback: 'r' },
        ],
      }),
    ),
  );
});

test('refusal, deny, timeout and abort cancel the plan and stop dispatch', async () => {
  for (const outcome of ['reject', 'deny', 'timeout', 'abort'] as const) {
    const h = harness();
    const draft = h.controller.createDraft(draftInput());
    const reviewing = await toReview(h.controller, draft);

    let receipt: Receipt<Plan>;
    if (outcome === 'timeout') {
      receipt = await h.controller.requestConfirmation(
        reviewing.id,
        reviewing.rev,
        reviewing.hash,
        () => new Promise(() => undefined),
        { timeoutMs: 10 },
      );
    } else if (outcome === 'abort') {
      const abort = new AbortController();
      const pending = h.controller.requestConfirmation(
        reviewing.id,
        reviewing.rev,
        reviewing.hash,
        () => new Promise(() => undefined),
        { signal: abort.signal, timeoutMs: 5_000 },
      );
      abort.abort();
      receipt = await pending;
    } else {
      receipt = await h.controller.requestConfirmation(
        reviewing.id,
        reviewing.rev,
        reviewing.hash,
        async () => outcome,
      );
    }
    assert.equal(receipt.status, 'rejected', `${outcome} is rejected`);
    const cancelled = h.controller.get('plan-1');
    assert.equal(cancelled?.status, 'cancelled', `${outcome} cancels the plan`);
    assert.equal(cancelled?.confirmation, undefined);
    assert.equal(h.service.policy.isPlanMode, true);
    assert.equal(
      h.controller
        .events()
        .some(
          (event) =>
            event.type === 'confirmation_denied' ||
            event.type === 'rejected' ||
            event.type === 'confirmation_timeout' ||
            event.type === 'confirmation_aborted',
        ),
      true,
      `${outcome} leaves a visible receipt`,
    );
    const denied = await h.controller.authorizeDispatch(makeEffect(), new AbortController().signal);
    assert.equal(denied.allowed, false, `${outcome} stops subsequent dispatch`);
    assert.equal(h.prompts.length, 0, 'cancelled plans never reach T06 authorization');
  }
});

test('plan events JSONL verifies revisions and the first approval moment', async () => {
  const h = harness();
  const draft = h.controller.createDraft(draftInput());
  const accepting = await h.controller.requestConfirmation(
    draft.id,
    draft.rev,
    draft.hash,
    async () => {
      const reviewed = await h.controller.transition(draft.id, draft.rev, draft.hash, 'review');
      assert.equal(reviewed.status, 'accepted');
      return 'accept';
    },
  );
  // requestConfirmation requires reviewing before prompting; review first then confirm.
  assert.equal(accepting.status, 'rejected');

  const fresh = h.controller.createDraft(draftInput({ id: 'plan-2' }));
  const reviewing = await toReview(h.controller, fresh);
  const accepted = await h.controller.requestConfirmation(
    reviewing.id,
    reviewing.rev,
    reviewing.hash,
    async () => 'accept',
  );
  assert.equal(accepted.status, 'accepted');
  if (accepted.status !== 'accepted') throw new Error('confirm failed');
  assert.equal(accepted.value.status, 'accepted');

  h.setDecision('approve_once');
  const executed = await h.controller.authorizeDispatch(makeEffect(), new AbortController().signal);
  assert.equal(executed.allowed, true);

  const lines = h.events.map(planEventJsonl);
  assert.equal(
    lines.every((line) => line.endsWith('\n')),
    true,
  );
  const parsed = lines.map((line) => planEventSchema.parse(JSON.parse(line) as unknown));
  const plan2Events = parsed.filter((event) => event.planId === 'plan-2');
  const acceptedEvent = plan2Events.find((event) => event.type === 'accepted');
  assert.ok(acceptedEvent);
  assert.equal(acceptedEvent.rev, reviewing.rev);
  assert.equal(acceptedEvent.hash, reviewing.hash);
  assert.ok(acceptedEvent.confirmationId);
  assert.equal(acceptedEvent.at, new Date(NOW).toISOString());
  assert.ok(plan2Events.find((event) => event.type === 'execution_started'));
  assert.equal(parsed.filter((event) => event.type === 'accepted').length, 1);
  assert.equal(JSON.stringify(JSON.parse(lines.at(-1) ?? '{}')).includes('schemaVersion'), true);
});

test('plan schema rejects tampered confirmation bindings', async () => {
  const h = harness();
  const draft = h.controller.createDraft(draftInput());
  const accepted = await toAccepted(h.controller, draft);
  const tampered: Plan = {
    ...accepted,
    binding: { ...accepted.binding, configRev: accepted.binding.configRev + 1 },
  };
  assert.throws(() => planSchema.parse(tampered));
  const wrongStatus: Plan = { ...accepted, status: 'draft' };
  assert.throws(() => planSchema.parse(wrongStatus));
});
