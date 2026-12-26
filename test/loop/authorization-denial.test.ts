import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { HostPort } from '../../src/contracts/host.js';
import type { AgentAction } from '../../src/contracts/model.js';
import { runRequestSchema } from '../../src/contracts/run.js';
import { AUTHORIZATION_DENIAL_LIMIT, runLoop } from '../../src/core/loop/loop.js';
import {
  type AssertionScript,
  doneAction,
  eventsOfType,
  FakeModel,
  type Harness,
  makeHarness,
  makeRequest,
  stateSequence,
  tapAction,
} from './fixtures.js';

/**
 * Issue #88: refusing an action is a decision, not a transient failure. The same
 * action digest may not be re-proposed into an endless confirmation loop.
 */

const denyAll = (): { authId: string; granted: false; reason: string } => ({
  authId: 'auth-denied',
  granted: false,
  reason: 'refused',
});

/** A HostPort where every call is a test failure unless the test overrides it. */
function unusedHost(overrides: Partial<HostPort> = {}): HostPort {
  const unused = async (): Promise<never> => {
    throw new Error('unused host call');
  };
  return {
    launch: unused,
    runShell: unused,
    statPath: unused,
    readFile: unused,
    writeFile: unused,
    applyPatch: unused,
    deletePath: unused,
    movePath: unused,
    makeDir: unused,
    searchFiles: unused,
    listDir: unused,
    osClick: unused,
    osKey: unused,
    clipboardRead: unused,
    clipboardWrite: unused,
    ...overrides,
  } as unknown as HostPort;
}

function goalAfter(ready: () => boolean): AssertionScript {
  return (assertions) =>
    assertions.every((item) =>
      'templateId' in item && item.templateId === 'goal' ? ready() : item.kind === 'template',
    );
}

async function run(harness: Harness, model: FakeModel) {
  return runLoop(
    {
      ports: harness.ports,
      model,
      device: harness.device,
      observer: {
        read: async (args) => ({
          anchors: [],
          ocr: [],
          ledger: args.ledger,
          ledgerDiff: [],
        }),
      },
    },
    makeRequest(),
    { signal: new AbortController().signal },
  );
}

const dangerous = tapAction(0.5, 0.5, { sideEffect: 'dangerous', reason: 'press the button' });

test('two refusals of the same action stop the run before a third request', async () => {
  const harness = makeHarness({ authorization: denyAll });
  const model = new FakeModel([
    { kind: 'action', action: dangerous },
    { kind: 'action', action: dangerous },
    { kind: 'action', action: dangerous },
  ]);

  const result = await run(harness, model);

  assert.equal(result.terminal, 'Failed');
  assert.equal(result.errorCode, ERROR.AUTHORIZATION_REQUIRED);
  assert.match(result.reason ?? '', /refused twice/);
  assert.equal(model.calls, 2, 'the loop must not decide a third time');
  assert.equal(harness.recorded.authRequests.length, AUTHORIZATION_DENIAL_LIMIT);
  assert.equal(harness.device.clicks.length, 0, 'no dangerous input may be sent');

  // The refusal is this step's result: Trace keeps it with the failure code.
  assert.equal(harness.recorded.traceSteps.length, 2);
  for (const step of harness.recorded.traceSteps) {
    assert.equal(step.status, 'failed');
    assert.equal(step.toolResult?.ok, false);
    assert.equal(step.toolResult?.errorCode, ERROR.AUTHORIZATION_REQUIRED);
  }

  // The model saw the first refusal and was told not to retry the same action.
  const retryHint = model.inputs[1]?.package.trajectory.toolResult?.summary ?? '';
  assert.match(retryHint, /authorization refused/);
  assert.match(retryHint, /Do not retry the same action/);

  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected[0]?.detail, 'dangerous_step_unconfirmed');
  assert.equal(rejected[1]?.detail, 'denial_retry_limit');
  assert.match(rejected[1]?.code ?? '', /AUTHORIZATION_REQUIRED/);

  // Exactly two confirmation cards were ever opened; the run stopped after the
  // second refusal and terminated through the registered Verifying → Failed edge.
  const prompts = stateSequence(harness.recorded.events).filter(
    (transition) => transition === 'Guarding->AwaitingAuthorization',
  );
  assert.equal(prompts.length, AUTHORIZATION_DENIAL_LIMIT);
  const states = stateSequence(harness.recorded.events);
  assert.equal(states.at(-1), 'Verifying->Failed');
  assert.equal(
    harness.recorded.events.filter(
      (event) => event.type === 'run.state' && event.reason === 'authorization refused repeatedly',
    ).length,
    1,
  );
});

test('a different action digest is not blocked by another action’s refusal', async () => {
  const model = new FakeModel([
    {
      kind: 'action',
      action: tapAction(0.1, 0.1, { sideEffect: 'dangerous', reason: 'first control' }),
    },
    {
      kind: 'action',
      action: tapAction(0.2, 0.2, { sideEffect: 'dangerous', reason: 'second control' }),
    },
    {
      kind: 'action',
      action: tapAction(0.3, 0.3, { sideEffect: 'dangerous', reason: 'third control' }),
    },
    { kind: 'action', action: doneAction() },
  ]);
  const harness = makeHarness({
    authorization: denyAll,
    assertionsPass: goalAfter(() => model.calls >= 4),
  });

  const result = await run(harness, model);

  // Three distinct digests, each refused once: three cards, no escalation.
  assert.equal(result.terminal, 'Done');
  assert.equal(harness.recorded.authRequests.length, 3);
  assert.equal(harness.device.clicks.length, 0);
  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected.length, 3);
  assert.ok(rejected.every((event) => event.detail === 'dangerous_step_unconfirmed'));
  assert.equal(harness.recorded.traceSteps.filter((step) => step.action.kind === 'tap').length, 3);
});

test('work mode stops after two refusals of the same patch (GUI work repro)', async () => {
  const root = join(tmpdir(), 'capyagent-auth-88');
  const patch: AgentAction = {
    kind: 'applyPatch',
    path: join(root, 'src', 'index.ts'),
    oldText: 'const a = 1;',
    newText: 'const a = 2;',
    sideEffect: 'dangerous',
    reason: 'change the constant',
  };
  const model = new FakeModel([
    { kind: 'action', action: patch },
    { kind: 'action', action: patch },
    { kind: 'action', action: patch },
  ]);
  const harness = makeHarness({ authorization: denyAll });
  let applied = 0;
  const host = unusedHost({
    applyPatch: async () => {
      applied += 1;
      return { path: patch.path, replacements: 1, bytes: 12, mtimeMs: 2 };
    },
  });
  const request = runRequestSchema.parse({
    schemaVersion: 1,
    sessionId: 'session-work',
    mode: 'work',
    goal: { text: 'patch the file' },
    params: {},
    authorizationRefs: [],
    modelProfileId: 'profile-test',
  });

  const result = await runLoop(
    {
      ports: harness.ports,
      model,
      device: harness.device,
      observer: {
        read: async () => {
          throw new Error('work must not observe a frame');
        },
      },
      host,
      hostPolicy: { allowedRoots: [root] },
      workspaceProbe: { run: async () => {} },
    },
    request,
    {
      signal: new AbortController().signal,
      workspace: { root, cwd: root, allowedRoots: [root] },
    },
  );

  assert.equal(result.terminal, 'Failed');
  assert.equal(result.errorCode, ERROR.AUTHORIZATION_REQUIRED);
  assert.equal(harness.recorded.authRequests.length, AUTHORIZATION_DENIAL_LIMIT);
  assert.equal(applied, 0, 'a refused patch is never applied');
  assert.equal(model.calls, 2, 'no third decision after the second refusal');
  assert.equal(harness.recorded.traceSteps.length, 2);
  for (const step of harness.recorded.traceSteps) {
    assert.equal(step.action.kind, 'applyPatch');
    assert.equal(step.status, 'failed');
    assert.equal(step.toolResult?.errorCode, ERROR.AUTHORIZATION_REQUIRED);
    assert.match(step.toolResult?.summary ?? '', /authorization refused/);
  }
});

test('exact-effect gate authorizes once and consumes the grant before dispatch', async () => {
  const harness = makeHarness({
    assertionsPass: goalAfter(() => harness.device.clicks.length > 0),
  });
  const seen: string[] = [];
  let consumed = 0;
  harness.ports.authorization = {
    request: async () => ({ authId: 'legacy', granted: true }),
    authorizeEffect: async (effect) => {
      seen.push(effect.id);
      return {
        authId: 'auth-exact',
        granted: true,
        reason: 'confirmed',
        grantId: 'grant-exact',
        prompted: true,
        effect,
      };
    },
    consumeEffect: (grantId, effect) => {
      assert.equal(grantId, 'grant-exact');
      assert.equal(effect.id, seen[0]);
      consumed += 1;
    },
  };
  const model = new FakeModel([{ kind: 'action', action: dangerous }]);

  const result = await run(harness, model);

  assert.equal(result.terminal, 'Done');
  assert.equal(seen.length, 1);
  assert.equal(consumed, 1);
  assert.equal(harness.device.clicks.length, 1);
  const event = harness.recorded.events.find((entry) => entry.type === 'authorization.required');
  assert.equal(event?.type === 'authorization.required' ? event.authId : undefined, 'auth-exact');
});

test('exact-effect pre-dispatch recheck failure dispatches nothing and records a guard rejection', async () => {
  const harness = makeHarness({ assertionsPass: () => false });
  harness.ports.authorization = {
    request: async () => ({ authId: 'legacy', granted: true }),
    authorizeEffect: async (effect) => ({
      authId: 'auth-exact',
      granted: true,
      grantId: 'grant-exact',
      prompted: true,
      effect,
    }),
    consumeEffect: () => {
      throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, 'recheck failed');
    },
  };
  const model = new FakeModel([{ kind: 'action', action: dangerous }]);

  await run(harness, model);

  assert.equal(harness.device.clicks.length, 0);
  assert.equal(harness.recorded.traceSteps[0]?.status, 'failed');
  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected[0]?.detail, 'authorization_recheck_failed');
});
